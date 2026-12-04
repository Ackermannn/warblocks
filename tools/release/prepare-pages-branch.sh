#!/usr/bin/env bash
# prepare-pages-branch.sh
# 在隔离的临时 worktree 上构造 gh-pages 孤儿分支，只含运行所需最小集合：
#   index.html、js/、.nojekyll
# 不触碰 master 的工作区，不提交 master。
# 用法：在仓库根目录执行  bash tools/release/prepare-pages-branch.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

BASE_REF="master"
WORKTREE="$(mktemp -d -t wb-pages-XXXXXX)"
trap 'git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" 2>/dev/null || true' EXIT

echo "[1/5] 基于 $BASE_REF 建隔离 worktree：$WORKTREE"
git worktree add --detach "$WORKTREE" "$BASE_REF"

echo "[2/5] 在 worktree 内切孤儿分支 gh-pages"
git -C "$WORKTREE" checkout --orphan gh-pages

echo "[3/5] 清出非发布文件（保留 index.html 与 js/）"
git -C "$WORKTREE" rm -rf --cached .
cd "$WORKTREE"
# 磁盘上只留下 .git、index.html、js
find . -mindepth 1 -maxdepth 1 \
  ! -name '.git' ! -name 'index.html' ! -name 'js' \
  -exec rm -rf {} +
# .nojekyll：阻止 Jekyll 以 _ 前缀吞路径（本仓库当前无 _ 前缀目录，按规范保留）
: > .nojekyll

echo "[4/5] 暂存最小发布集合并提交"
git add index.html js .nojekyll
git -c user.name="release" -c user.email="release@localhost" \
  commit -m "release: gh-pages 静态产物（自 $(git rev-parse --short master)）"

echo "[5/5] 发布树清单："
git ls-tree -r --name-only gh-pages

echo
echo "=== 推送命令（组织者执行）==="
echo "git -C \"$WORKTREE\" push origin gh-pages"
# 保留 worktree 供推送：跳过退出时的清理
trap - EXIT
echo
echo "WORKTREE=$WORKTREE"
