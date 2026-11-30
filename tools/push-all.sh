#!/usr/bin/env bash
# 双远端推送（AtomGit + GitHub）。
#
# 为什么需要它：两个远端的凭据是独立的（AtomGit 有 stored credential，GitHub 走
# PAT），`git push --all` 不能一次带两个 remote。写死两条命令比记口诀可靠。
#
# 用法：
#   tools/push-all.sh              # 推 master 到两个远端
#   tools/push-all.sh --dry-run    # 只显示将要推什么
#   tools/push-all.sh 11eee63      # 推指定 ref
#
# 退出码：任一端失败即非 0；但**已成功的一端不回滚**——
# 两个平台出现短暂不一致是正常状态，下次重跑会补齐。
set -uo pipefail

REF="${1:-master}"
[[ "$REF" == --dry-run ]] && { DRY=--dry-run; REF=master; } || DRY=""

cd "$(dirname "$0")/.." || exit 1

fail=0
for remote in origin github; do
  if ! git remote get-url "$remote" >/dev/null 2>&1; then
    echo "❌ 缺少远程 $remote"
    fail=1; continue
  fi
  url=$(git remote get-url "$remote")
  echo "==> $remote  ($url)"
  # 必须先落盘再 sed：`git push | sed` 的退出码是 sed 的，永远 0。
  # 这类"管道吃掉退出码"在本仓库已出过一次事故（npm test | tail）。
  out=$(git push $DRY -u "$remote" "refs/heads/$REF:refs/heads/$REF" 2>&1)
  rc=$?
  printf '%s\n' "$out" | sed 's/^/    /'
  if [ $rc -eq 0 ]; then
    echo "    ✅ $remote 完成"
  else
    echo "    ❌ $remote 失败"
    fail=1
  fi
done

exit $fail
