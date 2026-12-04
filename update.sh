#!/bin/bash
# 拉代码 → 构建 → 重启。config/.env 是运行时数据，拉取前后保留
set -e
cd "$HOME/Document/nightboat"
rm -rf /tmp/nb-config-keep && cp -a config /tmp/nb-config-keep
git pull --ff-only
rm -rf config && cp -a /tmp/nb-config-keep config
export PATH="$HOME/Document/nightboat/.runtime/node/bin:$PATH"
npm install --no-audit --no-fund >/dev/null
npm run build >/dev/null
launchctl kickstart -k gui/$(id -u)/com.nightboat
echo "更新完成: $(git log --oneline -1)"
