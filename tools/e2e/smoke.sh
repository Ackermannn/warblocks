#!/usr/bin/env bash
#
# smoke.sh —— 验收侧一条命令冒烟（不替代 tools/selftest.js）。
# 覆盖：
#   A. 静态检查：无 Math.random 真实调用、无 ES module、无 http(s) 外链
#   B. 逻辑自检：node tools/selftest.js
#   C. 复现性探针：node tools/e2e/repro.js
#   D. headless 双视口截图 + 未捕获异常扫描（390×844 / 1280×800）
#   E. 运行时布局探针：滚动溢出判定；格子边长/热区尺寸仅记录，布局联调未齐前不硬判失败
#
# 退出码：任一硬性检查失败返回 1；布局告警只打印不阻断。
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

CHROMIUM="${CHROMIUM_BIN:-/usr/local/bin/chromium}"
SHOTS="$ROOT/tools/e2e/shots"
mkdir -p "$SHOTS"

FAIL=0
warn() { echo "  [warn] $*"; }
fail() { echo "  [FAIL] $*"; FAIL=1; }

echo "============================================================"
echo " A. 静态检查（js/ 与 index.html）"
echo "============================================================"

# A1. Math.random 真实调用（带左括号才算调用；注释里的字样不算）
if grep -rnE "Math\.random\s*\(" js/ index.html; then
  fail "发现 Math.random() 真实调用（契约 §0.7 禁止）"
else
  echo "  ✓ 无 Math.random() 真实调用"
fi

# A2. 不使用 ES module（file:// 下会被跨域策略拦掉）
if grep -rnE 'type="module"|type='"'"'module'"'"'' js/ index.html; then
  fail "发现 type=\"module\"（契约 §0.2 禁止）"
else
  echo "  ✓ 无 type=\"module\""
fi

# A3. 不引用任何 http(s) 外链资源
if grep -rnE "https?://" js/ index.html; then
  fail "发现 http(s) 外链（契约 §0.3 禁止）"
else
  echo "  ✓ 无 http(s) 外链资源"
fi

echo
echo "============================================================"
echo " B. 逻辑自检 node tools/selftest.js"
echo "============================================================"
if node tools/selftest.js; then
  echo "  ✓ selftest 全部通过"
else
  fail "selftest 存在失败条目（见上方输出）"
fi

echo
echo "============================================================"
echo " C. 复现性探针 node tools/e2e/repro.js"
echo "============================================================"
if node tools/e2e/repro.js; then
  echo "  ✓ 复现性探针全部通过"
else
  fail "复现性探针存在失败条目"
fi

echo
echo "============================================================"
echo " D. headless 双视口截图与异常扫描"
echo "============================================================"

shoot() {
  local w="$1" h="$2" tag="$3"
  local shot="$SHOTS/${tag}.png"
  local log="$SHOTS/log-${tag}.txt"
  "$CHROMIUM" --headless=new --disable-gpu --no-sandbox \
    --enable-logging=stderr --v=0 \
    --window-size="${w},${h}" --virtual-time-budget=2500 \
    --screenshot="$shot" "file://$ROOT/index.html" 2>"$log"

  if [ -s "$shot" ]; then
    echo "  ✓ 截图 $tag（${w}×${h}）：$shot"
  else
    fail "截图 $tag 未产出"
  fi

  # 只收页面 CONSOLE 未捕获异常；过滤浏览器自身的 GPU/dbus/font 噪音
  local errs
  errs=$(grep "CONSOLE" "$log" | grep -iE "uncaught|typeerror|referenceerror|syntaxerror|rangeerror" || true)
  if [ -n "$errs" ]; then
    fail "$tag 存在未捕获异常："
    echo "$errs" | sed 's/^/      /'
  else
    echo "  ✓ $tag 控制台无未捕获异常"
  fi
}

shoot 390 844 390x844
shoot 1280 800 1280x800

echo
echo "============================================================"
echo " E. 运行时布局探针（old headless + CDP）"
echo "============================================================"

probe_viewport() {
  local w="$1" h="$2" tag="$3" port="$4"
  local profile="/tmp/wb-cdp-$port"
  rm -rf "$profile"
  "$CHROMIUM" --headless=old --disable-gpu --no-sandbox \
    --user-data-dir="$profile" \
    --remote-debugging-port="$port" \
    --window-size="${w},${h}" \
    "file://$ROOT/index.html" >/dev/null 2>&1 &
  local pid=$!

  # 轮询 /json/list 等 page target 就绪
  local ready=0
  for _ in $(seq 1 25); do
    if curl -s "http://127.0.0.1:$port/json/list" | grep -q '"type": "page"'; then ready=1; break; fi
    sleep 0.3
  done

  if [ "$ready" -ne 1 ]; then
    fail "$tag CDP page target 未就绪"
    kill "$pid" 2>/dev/null
    rm -rf "$profile" 2>/dev/null || true
    return
  fi

  local out
  out=$(node tools/e2e/probe.cjs "$port" "$w" "$h" 2>/dev/null)
  kill "$pid" 2>/dev/null
  rm -rf "$profile" 2>/dev/null || true

  if [ -z "$out" ]; then
    fail "$tag 探针无输出"
    return
  fi
  echo "  [$tag] $out"

  # 硬性判定：文档/页面不得出现滚动溢出
  local sw sh cw ch
  sw=$(echo "$out"  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j.metrics.doc.scrollW)})")
  sh=$(echo "$out"  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j.metrics.doc.scrollH)})")
  cw=$(echo "$out"  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j.metrics.doc.clientW)})")
  ch=$(echo "$out"  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j.metrics.doc.clientH)})")

  if [ -n "$sw" ] && [ "$sw" -gt "$cw" ]; then fail "$tag 横向溢出：scrollW=$sw > clientW=$cw"; else echo "  ✓ $tag 无横向滚动溢出"; fi
  if [ -n "$sh" ] && [ "$sh" -gt "$ch" ]; then fail "$tag 纵向溢出：scrollH=$sh > clientH=$ch"; else echo "  ✓ $tag 无纵向滚动溢出"; fi

  # 棋盘几何包含与热区：格子边长取自 render.geo.cell（单一来源，天然正方形）
  local cell fitsX fitsY
  cell=$(echo "$out" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const b=j.metrics.board;console.log(b&&b.cell!=null?b.cell:'NA')})")
  fitsX=$(echo "$out" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const b=j.metrics.board;console.log(b?b.fitsX:'NA')})")
  fitsY=$(echo "$out" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const b=j.metrics.board;console.log(b?b.fitsY:'NA')})")
  if [ "$fitsX" = "false" ]; then fail "$tag 棋盘横向超出画布（右/左被裁）"; else echo "  ✓ $tag 棋盘横向落在画布内"; fi
  if [ "$fitsY" = "false" ]; then fail "$tag 棋盘纵向超出画布（上/下被裁）"; else echo "  ✓ $tag 棋盘纵向落在画布内"; fi
  local cellOk
  cellOk=$(echo "$out" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const b=j.metrics.board;console.log(b&&b.cell!=null?b.cell>=28:'NA')})")
  if [ "$cellOk" = "false" ]; then fail "$tag 格内热区 $cell px < 28 CSS px"; else echo "  ✓ $tag 格内热区 $cell CSS px（口径 ≥28）"; fi
  warn "$tag 棋盘 ${cell}px/格，几何包含待表现体在真实 390×844 / 1280×800 视口下复核"
}

probe_viewport 390 844 390x844 9361
probe_viewport 1280 800 1280x800 9362

echo
echo "============================================================"
if [ "$FAIL" -eq 0 ]; then
  echo " 冒烟结论：硬性检查全部通过（布局告警见上方 warn）"
  exit 0
else
  echo " 冒烟结论：存在失败项，见上方 [FAIL]"
  exit 1
fi
