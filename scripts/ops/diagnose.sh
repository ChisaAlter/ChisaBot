#!/bin/bash
# Build a redacted support bundle for ChisaBot (docs/ops/observability.md).
# Usage: diagnose.sh [output-dir]
set -euo pipefail
umask 077
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
[ ! -f "$U/config.env" ] || . "$U/config.env"
CONTAINER=${CONTAINER:-chisabot-zh}
LOCAL_URL=${LOCAL_URL:-http://127.0.0.1:3001}
OUT_DIR=${1:-/tmp}
mkdir -p "$OUT_DIR"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/chisabot-support.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
redact() {
  sed -E \
    -e 's/sk-[A-Za-z0-9_-]{8,}/[REDACTED]/g' \
    -e 's/Bearer [A-Za-z0-9._-]+/Bearer [REDACTED]/g' \
    -e 's/((KEY|SECRET|TOKEN|PASSWORD|PASS|DATABASE_URL|WEBHOOK)[A-Za-z0-9_]*=)[^[:space:]]+/\1[REDACTED]/Ig'
}
LOCAL_CALLER=""
if [ -f "${COMPOSE_DIR:-}/.env" ]; then
  LOCAL_CALLER=$(grep -E '^[[:space:]]*CHISABOT_GATEWAY_SECRET=' "${COMPOSE_DIR}/.env" | head -1 | sed 's/^[^=]*=//' | tr -d '\r' | sed 's/^["'\'']//;s/["'\'']$//')
fi
HDR_CALLER=()
[ -z "$LOCAL_CALLER" ] || HDR_CALLER=(-H "X-ChisaBot-Local-Caller: $LOCAL_CALLER")

{
  echo "generatedAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "hostname=$(hostname 2>/dev/null || echo unknown)"
  echo "uname=$(uname -a 2>/dev/null || true)"
  echo "updaterHome=$U"
  echo "container=$CONTAINER"
} > "$WORK/summary.txt"

curl -sS --max-time 10 "$LOCAL_URL/api/version" 2>/dev/null | redact > "$WORK/version.json" || true
curl -sS --max-time 10 "$LOCAL_URL/health" 2>/dev/null | redact > "$WORK/health.json" || true
curl -sS --max-time 20 "${HDR_CALLER[@]:0}" "$LOCAL_URL/api/admin/health" 2>/dev/null | redact > "$WORK/admin-health.json" || true
curl -sS --max-time 10 "${HDR_CALLER[@]:0}" "$LOCAL_URL/metrics" 2>/dev/null | redact > "$WORK/metrics.txt" || true

docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.Status}}' 2>/dev/null | redact > "$WORK/containers.txt" || true
docker inspect -f '{{.Name}} image={{.Config.Image}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} restarts={{.RestartCount}}' "$CONTAINER" 2>/dev/null | redact > "$WORK/app-container.txt" || true
docker logs --tail 300 "$CONTAINER" 2>&1 | redact > "$WORK/app-logs-tail.txt" || true
df -P 2>/dev/null | redact > "$WORK/disk.txt" || true
free -m 2>/dev/null | redact > "$WORK/memory.txt" || true

systemctl --no-pager status chisabot-updater 2>&1 | head -n 40 | redact > "$WORK/updater-service.txt" || true
systemctl --no-pager list-timers --all chisabot-backup.timer chisabot-updater.timer 2>&1 | redact > "$WORK/timers.txt" || true
if [ -x "$U/complete-backup.sh" ] || [ -f "$U/complete-backup.sh" ]; then
  bash "$U/complete-backup.sh" --status 2>&1 | redact > "$WORK/backup-status.json" || true
fi
if [ -f "$U/host-monitor.sh" ]; then
  bash "$U/host-monitor.sh" 2>&1 | redact > "$WORK/host-monitor.jsonl" || true
fi
if [ -f "$U/audit.log" ]; then
  tail -n 100 "$U/audit.log" | redact > "$WORK/updater-audit-tail.jsonl" || true
fi
if [ -f "$U/config.env" ]; then
  sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$U/config.env" | sort > "$WORK/config-keys.txt" || true
fi
if [ -f "${COMPOSE_DIR:-}/.env" ]; then
  sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$COMPOSE_DIR/.env" | sort > "$WORK/deploy-env-keys.txt" || true
fi
if [ -f "$U/dsh-release.sh" ]; then
  # shellcheck source=/dev/null
  . "$U/dsh-release.sh" 2>/dev/null || true
  if command -v dsh_available >/dev/null 2>&1 && dsh_available; then
    dsh_ops compatibility 2>/dev/null | redact > "$WORK/dsh-compat.json" || true
  fi
fi

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
ARCHIVE="$OUT_DIR/chisabot-support-$STAMP.tar.gz"
tar czf "$ARCHIVE" -C "$WORK" .
chmod 0600 "$ARCHIVE"
echo "Support bundle written: $ARCHIVE"
