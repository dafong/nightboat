#!/usr/bin/env bash
# 配置双远端：一次 git push 同时推到内网 GitLab 和 GitHub
# 用法：bash scripts/setup-remotes.sh
set -euo pipefail

GITLAB="https://sc.happyelements.net/xinlei.fan/nightboat.git"
GITHUB_SSH="git@github.com:dafong/nightboat.git"

git remote remove origin 2>/dev/null || true
git remote add origin "$GITLAB"

# origin 的 fetch 走 GitLab，push 同时走两个
git config --unset-all remote.origin.pushurl 2>/dev/null || true
git remote set-url --add --push origin "$GITLAB"
git remote set-url --add --push origin "$GITHUB_SSH"

# 便于单独 fetch GitHub
git remote remove github 2>/dev/null || true
git remote add github "$GITHUB_SSH"

echo "已配置："
git remote -v
echo
echo "以后直接 git push origin master 即可同时推两个远端。"
