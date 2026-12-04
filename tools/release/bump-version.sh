#!/usr/bin/env bash
# bump-version.sh —— 版本号唯一回填入口。
# 仓库根 VERSION 文件是唯一来源；本脚本据此同步两处派生值，禁止手改：
#   1. index.html 里 11 个脚本的 ?v=<版本>（缓存失效号）
#   2. js/config.js 的 CONFIG.version（浏览器可读副本，供设置面板版本小字展示）
# 用法：先改根目录 VERSION，再在仓库根执行  bash tools/release/bump-version.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

VERSION="$(tr -d '[:space:]' < VERSION)"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "✗ VERSION 不是三段式语义版本（x.y.z）：$VERSION" >&2
  exit 1
fi

# 1. index.html：把所有 ?v=... 统一刷成 VERSION（路径与加载顺序不变）。
html="index.html"
count="$(grep -o '?v=[^"&]*' "$html" | wc -l | tr -d '[:space:]')"
sed -i -E "s/\?v=[^\"&]*/?v=${VERSION}/g" "$html"
echo "[1/2] $html：$count 处 ?v= 已回填为 $VERSION"

# 2. config.js：CONFIG.version 与 VERSION 对齐。
cfg="js/config.js"
sed -i -E "s/version: '[^']*'/version: '${VERSION}'/" "$cfg"
echo "[2/2] $cfg：CONFIG.version 已回填为 $VERSION"

# 自检：index.html 里 ?v= 去重后只剩一个值，且与 VERSION 一致。
distinct="$(grep -o '?v=[^"&]*' "$html" | sort -u | sed 's/?v=//' | tr -d '[:space:]')"
if [[ "$distinct" != "$VERSION" ]]; then
  echo "✗ index.html 版本号未对齐：[$distinct] != [$VERSION]" >&2
  exit 1
fi
echo "✓ 版本号三处一致：VERSION=$VERSION"
