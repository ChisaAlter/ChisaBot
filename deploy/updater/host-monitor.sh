#!/bin/bash
# Host checks and a persisted observation for the existing notification sweep.
# Reuse the account timer; never restart or repair services here.
set -uo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
CERT_OVERRIDE=${CHISABOT_MONITOR_CERT_FILE:-}
# shellcheck source=/dev/null
if ! . "$U/config.env" 2>/dev/null; then
  printf '%s\n' '{"type":"host-monitor","check":"config","ok":false,"state":"unreadable"}'
  exit 1
fi
# A systemd drop-in Environment= must win over the blank template value in config.env.
[ -z "$CERT_OVERRIDE" ] || CHISABOT_MONITOR_CERT_FILE=$CERT_OVERRIDE
export U CONTAINER COMPOSE_DIR
RESULT=0
ROWS=""
record() {
  printf '%s\n' "$1"
  ROWS+="$1"$'\n'
}
emit() {
  record "$(printf '{"type":"host-monitor","check":"%s","ok":%s,"state":"%s"}' "$1" "$2" "$3")"
  [ "$2" = true ] || RESULT=1
}

# Check the API separately: a working Host must not disguise a dead API process.
# /health is readiness (DB ping); /api/admin/health adds DSH/computer/Magpie checks.
LOCAL_CALLER=""
if [ -f "${COMPOSE_DIR:-}/.env" ]; then
  LOCAL_CALLER=$(grep -E '^[[:space:]]*CHISABOT_GATEWAY_SECRET=' "${COMPOSE_DIR}/.env" | head -1 | sed 's/^[^=]*=//' | tr -d '\r' | sed 's/^["'\'']//;s/["'\'']$//')
fi
HDR_CALLER=()
if [ -n "$LOCAL_CALLER" ]; then HDR_CALLER=(-H "X-ChisaBot-Local-Caller: ${LOCAL_CALLER}"); fi
HTTP=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "${LOCAL_URL:-http://127.0.0.1:3001}/health" 2>/dev/null) || HTTP=000
AGG_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "${HDR_CALLER[@]:0}" "${LOCAL_URL:-http://127.0.0.1:3001}/api/admin/health" 2>/dev/null) || AGG_CODE=000
AGG_OK=0
case "$AGG_CODE" in 200) AGG_OK=1 ;; 401|403) AGG_OK=1 ;; esac
if [ "$HTTP" = 200 ] && [ "$AGG_OK" = 1 ]; then
  emit app true ready
else
  emit app false unavailable
  # 启动卡死识别（借鉴 OpenBot #41615）：容器已经在跑、但监听口超时没起来 —— 说明不是
  # 「服务挂了」而是「启动中卡住」（典型：迁移在主线程跑、内部回填卡锁）。区分这两者对诊断很重要，
  # 因为「正在 running 但端口一直没起」的容器，docker 的 restart=unless-stopped 不会重启它；
  # 进程内的 startup watchdog（server/src/index.ts，默认 5 分钟）到点会 exit 7，让重启链路动起来。
  STARTED_AT=$(docker inspect -f '{{.State.StartedAt}}' "${CONTAINER:-chisabot-zh}" 2>/dev/null || echo "")
  STATE_STATUS=$(docker inspect -f '{{.State.Status}}' "${CONTAINER:-chisabot-zh}" 2>/dev/null || echo "")
  if [ "$STATE_STATUS" = "running" ] && [ -n "$STARTED_AT" ]; then
    STARTED_SEC=$(date -u -d "$STARTED_AT" +%s 2>/dev/null || echo 0)
    NOW_SEC=$(date -u +%s)
    STALL_LIMIT=${CHISABOT_MONITOR_STARTUP_STALL_SEC:-600}
    if [ "$STARTED_SEC" -gt 0 ] && [ $((NOW_SEC - STARTED_SEC)) -gt "$STALL_LIMIT" ]; then
      record "$(printf '{"type":"host-monitor","check":"startup-stall","ok":false,"state":"stuck","runningSeconds":%s,"limitSeconds":%s}' "$((NOW_SEC - STARTED_SEC))" "$STALL_LIMIT")"
      RESULT=1
    fi
  fi
fi

# A persisted reader marks an established DSH deployment even if the API container is stopped.
if [ -s "${COMPOSE_DIR:-}/.dsh-reader.json" ]; then DSH=1
else
  # shellcheck disable=SC2016  # $U is exported and expanded inside child bash -c
  DSH=$(timeout 20 bash -c '. "$U/dsh-release.sh"; dsh_enabled' 2>/dev/null) || DSH=unknown
fi
case "$DSH" in
  1)
    # shellcheck disable=SC2016  # $U is exported and expanded inside child bash -c
    if timeout 60 bash -c '. "$U/dsh-release.sh"; dsh_available && dsh_readiness' >/dev/null 2>&1; then
      emit dsh true ready
    else emit dsh false unavailable; fi
    # shellcheck disable=SC2016  # $U is exported and expanded inside child bash -c
    SIGNALS=$(timeout 20 bash -c '. "$U/dsh-release.sh"; dsh_ops signals' 2>/dev/null)
    SIGNALS_EXIT=$?
    if [[ "$SIGNALS" = \{*\} ]]; then
      if grep -q '"ok":null' <<<"$SIGNALS"; then OK=null
      elif [ "$SIGNALS_EXIT" = 0 ]; then OK=true
      else OK=false; RESULT=1; fi
      record "$(printf '{"type":"host-monitor","check":"assistant","ok":%s,"details":%s}' "$OK" "$SIGNALS")"
    else emit assistant false unreadable; fi ;;
  0)
    emit dsh true not_selected
    record '{"type":"host-monitor","check":"assistant","ok":null,"state":"not_selected"}' ;;
  *) emit dsh false unreadable ;;
esac

# backup-state owns artifact/age/offsite semantics; do not infer health from directory presence.
BACKUP=$(timeout 15 bash "$U/complete-backup.sh" --status 2>/dev/null)
BACKUP_EXIT=$?
if [[ "$BACKUP" = \{*\} ]]; then
  if [ "$BACKUP_EXIT" = 0 ]; then OK=true; else OK=false; RESULT=1; fi
  record "$(printf '{"type":"host-monitor","check":"backup","ok":%s,"details":%s}' "$OK" "$BACKUP")"
else emit backup false unreadable; fi

LIMIT=${CHISABOT_MONITOR_DISK_PERCENT:-80}
if [[ "$LIMIT" =~ ^([1-9][0-9]?|100)$ ]]; then
  DISK_PATHS="/ /var/lib/docker ${U} ${COMPOSE_DIR:-} ${CHISABOT_FULL_BACKUP_DIR:-/opt/chisabot-backups/full}"
  for m in $(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "${CONTAINER:-chisabot-zh}" 2>/dev/null || true); do
    DISK_PATHS="$DISK_PATHS $m"
  done
  WORST=0 DETAILS=""
  # shellcheck disable=SC2086  # DISK_PATHS is a space-separated list; split intentionally
  for p in $(printf '%s\n' $DISK_PATHS | sort -u); do
    [ -e "$p" ] || continue
    USED=$(df -P "$p" 2>/dev/null | awk 'END {value=$(NF-1); gsub(/%/, "", value); print value}')
    [[ "$USED" =~ ^[0-9]+$ ]] || continue
    DETAILS="${DETAILS:+$DETAILS,}\"$p\":$USED"
    [ "$USED" -gt "$WORST" ] && WORST=$USED
  done
  if [ "$WORST" -gt 0 ]; then
    if [ "$WORST" -lt "$LIMIT" ]; then OK=true; else OK=false; RESULT=1; fi
    record "$(printf '{"type":"host-monitor","check":"disk","ok":%s,"usedPercent":%s,"limitPercent":%s,"mounts":{%s}}' "$OK" "$WORST" "$LIMIT" "$DETAILS")"
  else emit disk false unreadable; fi
else emit disk false invalid_config; fi

# Set this to the active gateway certificate, not a copied or test certificate.
CERT=${CHISABOT_MONITOR_CERT_FILE:-}
DAYS=${CHISABOT_MONITOR_CERT_DAYS:-14}
if [ -z "$CERT" ]; then record '{"type":"host-monitor","check":"certificate","ok":null,"state":"unconfigured"}'
elif ! [[ "$DAYS" =~ ^[1-9][0-9]*$ ]] || [ "$DAYS" -gt 365 ]; then emit certificate false invalid_config
elif ! openssl x509 -in "$CERT" -noout >/dev/null 2>&1; then emit certificate false unreadable
elif openssl x509 -in "$CERT" -noout -checkend "$((DAYS * 86400))" >/dev/null 2>&1; then emit certificate true ready
else emit certificate false expiring; fi

# No webhook secrets or sending code on the host. The API consumes this observation through
# its existing read-only updater mount and uses the configured owner's durable delivery ledger.
if ! printf '%s' "$ROWS" | CHISABOT_MONITOR_NOTIFY_OWNER="${CHISABOT_MONITOR_NOTIFY_OWNER:-}" \
  "${CHISABOT_DSH_NODE:-node}" "$U/host-monitor-state.mjs" "$U/spool/state/host-monitor.json"; then
  emit observation false unwritable
fi
exit "$RESULT"
