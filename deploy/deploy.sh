#!/usr/bin/env bash
# 发布 Nightboat：解包 → 装依赖 → 构建 → 切 current → 重启 → 探活
# 用法：sudo bash deploy/deploy.sh <源码包.tgz>
set -euo pipefail

APP_DIR=/opt/nightboat
SERVICE=nightboat
TARBALL="${1:?用法: deploy.sh <nightboat-src.tgz>}"
[[ -f "$TARBALL" ]] || { echo "找不到发布包: $TARBALL" >&2; exit 1; }
[[ $(id -u) -eq 0 ]] || { echo "需要 root: sudo bash $0 $TARBALL" >&2; exit 1; }

RELEASE="$APP_DIR/releases/$(date -u +%Y%m%d-%H%M%S)"
mkdir -p "$RELEASE"
tar xzf "$TARBALL" -C "$RELEASE" 2>/dev/null || tar xzf "$TARBALL" -C "$RELEASE"

cd "$RELEASE"
npm install --no-audit --no-fund >/dev/null
npm run build

# 配置是数据：放在 shared/config，首次部署时从发布包播种
CONFIG_DIR="$APP_DIR/shared/config"
if [[ ! -d "$CONFIG_DIR" ]]; then
  mkdir -p "$CONFIG_DIR"
  cp -a "$RELEASE"/config/. "$CONFIG_DIR"/
fi
chown -R cloth:cloth "$CONFIG_DIR"

ln -sfn "$RELEASE" "$APP_DIR/current"
chown -R cloth:cloth "$APP_DIR/releases" "$APP_DIR"

systemctl restart "$SERVICE"
for _ in $(seq 1 30); do
  if systemctl is-active --quiet "$SERVICE"; then
    echo "部署成功: $(basename "$RELEASE")"
    exit 0
  fi
  sleep 1
done

echo "!! 服务未起来，查看 journalctl -u $SERVICE" >&2
exit 1
