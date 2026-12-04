#!/bin/bash
# 更新：拉最新代码（强制对齐 origin）→ 恢复运行时配置 → 构建 → 重启
set -e
cd "$HOME/Document/nightboat"
rm -rf /tmp/nb-config-keep
mv config /tmp/nb-config-keep
cp .env /tmp/nb-env-keep 2>/dev/null || true
git fetch origin -q
git reset --hard origin/master -q
rm -rf config && mv /tmp/nb-config-keep config
[ -f /tmp/nb-env-keep ] && cp /tmp/nb-env-keep .env
export PATH="$HOME/Document/nightboat/.runtime/node/bin:$PATH"
npm install --no-audit --no-fund >/dev/null
npm run build >/dev/null
launchctl kickstart -k gui/$(id -u)/com.nightboat
echo "更新完成: $(git log --oneline -1)"
