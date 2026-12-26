#!/bin/sh
# Migrations, for the embedded database only.
#
# An external database is somebody else's release process: two replicas starting together would
# race, and a failed migration should stop a deploy rather than leave a half-migrated database
# serving. An embedded one has exactly one process and no deploy pipeline, so doing it here is the
# difference between the container working and the operator reading a runbook.
#
# 启动卡死 watchdog（借鉴 OpenBot #41615）：迁移在主线程跑、内部有搜索回填等长任务；
# 卡死时这个 oneshot 永远不结束，api 服务永远起不来，容器看上去在跑其实死了。
# 用 timeout 包住整个迁移：超过上限还没完就非零退出，s6 会按既定策略重启，
# 容器编排层（docker restart=unless-stopped）也能从容器退出看到「启动失败」这个真实信号。
set -eu
[ "${EMBEDDED_POSTGRES:-off}" = "on" ] || exit 0
cd /app/server
export HOME=/home/apiuser
# `scripts/migrate.ts`, not `drizzle-kit`. The CLI is a development dependency and needs esbuild to
# read its TypeScript config, which `bun install --production` leaves out of this image: asked to
# migrate here it exits 1 without printing why, and the container comes up against an empty database.
#
# 默认上限 15 分钟：覆盖大数据库首次回填 + 慢盘，仍有界；可用 CHISABOT_MIGRATE_TIMEOUT_SEC 调整。
# timeout 退出码 124 = 超时，非 124 = 迁移自己的退出码，都按非零对待。
TIMEOUT_SEC=${CHISABOT_MIGRATE_TIMEOUT_SEC:-900}
if command -v timeout >/dev/null 2>&1; then
  exec timeout --kill-after=10s "$TIMEOUT_SEC" \
    s6-setuidgid apiuser /usr/local/bin/bun scripts/migrate.ts
else
  exec s6-setuidgid apiuser /usr/local/bin/bun scripts/migrate.ts
fi
