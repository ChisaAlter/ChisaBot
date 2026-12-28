#!/bin/sh
# 宿主内存护卫（借鉴 OpenBot #41630 的真实 outage）：cron / 备份 / 观察器失控时先死它们，
# 不能让 systemd-oomd 默认按进程大小挑到 chisabot 容器或 updater 主守护。
#
# 用法（root，由 deploy/updater/install.sh 调用；也可手动）：
#   sh scripts/ops/install-memory-guard.sh           # 安装 / 升级 drop-in
#   sh scripts/ops/install-memory-guard.sh --remove  # 撤掉
#
# 只对装了 cron.service 的宿主写 drop-in；其他宿主静默跳过。
set -eu

SYSTEMD_DIR=${CHISABOT_SYSTEMD_UNIT_DIR:-/etc/systemd/system}
DROPIN_DIR="$SYSTEMD_DIR/cron.service.d"
DROPIN_FILE="$DROPIN_DIR/50-chisabot-memory-guard.conf"

if [ "${1:-}" = "--remove" ]; then
  if [ -f "$DROPIN_FILE" ]; then
    rm -f "$DROPIN_FILE"
    rmdir "$DROPIN_DIR" 2>/dev/null || true
    if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload 2>/dev/null || true; fi
    echo "removed $DROPIN_FILE"
  else
    echo "nothing to remove"
  fi
  exit 0
fi

# 没有 cron.service 的宿主（用 cronie/crond 或根本没装 cron）不动。
if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemctl missing; skipping cron memory guard"
  exit 0
fi
if ! systemctl cat cron.service >/dev/null 2>&1; then
  echo "cron.service not present; skipping cron memory guard"
  exit 0
fi

mkdir -p "$DROPIN_DIR"
TMP="$DROPIN_FILE.new.$$"
cat > "$TMP" <<'EOF'
# Installed by ChisaBot scripts/ops/install-memory-guard.sh.
# 借鉴 OpenBot #41630：宿主内存被 cron job 填满时，systemd-oomd 默认按进程大小挑，
# 容易杀到根本吃不了多少内存的主服务。把 cron 自身内存压紧、OOM 分抬高：
# 谁吃内存谁死，主服务（ChisaBot 容器 / chisabot-updater）不再是首选受害者。
[Service]
MemoryHigh=512M
MemoryMax=1G
OOMScoreAdjust=900
EOF
chmod 0644 "$TMP"
mv -f "$TMP" "$DROPIN_FILE"
systemctl daemon-reload 2>/dev/null || true
echo "installed $DROPIN_FILE"
