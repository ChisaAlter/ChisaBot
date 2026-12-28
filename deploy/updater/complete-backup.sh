#!/bin/bash
# Reuse the updater's maintenance, drain and DSH snapshot contracts for a full private-instance backup.
# run: complete-backup.sh [--status [--require-offsite]]; install this as the existing daily timer's ExecStart.
set -euo pipefail
umask 077
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
. "$U/config.env"
# shellcheck source=pg-compat.sh
. "$U/pg-compat.sh"
# shellcheck source=dsh-release.sh
. "$U/dsh-release.sh"
NODE=${CHISABOT_DSH_NODE:-node}
ROOT=${CHISABOT_FULL_BACKUP_DIR:-/opt/chisabot-backups/full}
MAX_AGE=${CHISABOT_BACKUP_MAX_AGE_HOURS:-30}
if [ "${1:-}" = --status ]; then
  shift
  [ -z "${CHISABOT_BACKUP_RESTIC_ENV:-}" ] || set -- --require-offsite "$@"
  exec "$NODE" "$U/backup-state.mjs" status "$ROOT" "$MAX_AGE" "$@"
fi
[ $# = 0 ] || { echo 'Expected --status [--require-offsite] or no arguments' >&2; exit 64; }
AUTH=${CHISABOT_BACKUP_AUTH_CONTAINER:-chisabot-web-auth}
GATEWAY=${CHISABOT_BACKUP_GATEWAY_CONTAINER:-chisabot-public-gateway}
MAGPIE_DIR=${MAGPIE_DIR:-/opt/magpie}
KEEP_DAILY=${CHISABOT_BACKUP_KEEP_DAILY:-7}
KEEP_WEEKLY=${CHISABOT_BACKUP_KEEP_WEEKLY:-4}
PENDING_MAX_AGE=${CHISABOT_BACKUP_PENDING_MAX_AGE_HOURS:-24}
case "$ROOT" in /*) ;; *) echo 'Full backup directory must be absolute' >&2; exit 2 ;; esac
case "$ROOT" in /|/opt|/var|/var/lib|"$U"|"$U/backups"|"$COMPOSE_DIR") echo 'Full backups need a dedicated directory' >&2; exit 2 ;; esac
case "$AUTH:$GATEWAY:$CONTAINER" in *[!A-Za-z0-9_.:-]*) echo 'Invalid container name' >&2; exit 2 ;; esac
case "$KEEP_DAILY:$KEEP_WEEKLY:$MAX_AGE:$PENDING_MAX_AGE" in *[!0-9:]*) echo 'Invalid retention/age setting' >&2; exit 2 ;; esac
if [ -n "${CHISABOT_BACKUP_RESTIC_ENV:-}" ]; then
  command -v restic >/dev/null || { echo 'Configured offsite backup requires installed restic' >&2; exit 2; }
  [ -r "$CHISABOT_BACKUP_RESTIC_ENV" ] || { echo 'Restic environment file is unreadable' >&2; exit 2; }
fi
exec 9>"$U/update.lock"
flock -n 9 || { echo 'An update, rollback or backup is already running' >&2; exit 73; }
exec 8>"$COMPOSE_DIR/.deploy.lock"
flock -w 60 8 || { echo 'Deployment lock is busy' >&2; exit 73; }

JOB="full-backup-$(date -u +%Y%m%dT%H%M%SZ)-$$"
DEST="$ROOT/$JOB"
HELD=0 API_STOPPED=0 COMPUTER_STOPPED=0 AUTH_STOPPED=0 RECOVERY_REQUIRED=0
BACKUP_STARTED=0 BACKUP_COMPLETED=0
DSH_ENABLED=$(dsh_enabled) || { echo 'Unable to determine DSH deployment state' >&2; exit 1; }
AUTH_PRESENT=0 AUTH_WAS_RUNNING=0 GATEWAY_PRESENT=0
if docker inspect "$AUTH" >/dev/null 2>&1; then
  AUTH_PRESENT=1
  [ "$(docker inspect -f '{{.State.Running}}' "$AUTH" 2>/dev/null || true)" = true ] && AUTH_WAS_RUNNING=1
fi
docker inspect "$GATEWAY" >/dev/null 2>&1 && GATEWAY_PRESENT=1

mount_source() {
  docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Source}}{{end}}{{end}}" "$1" 2>/dev/null || true
}
dir_kb() {
  if [ -z "$1" ] || [ ! -d "$1" ]; then echo 0; return; fi
  timeout 60 du -sk "$1" 2>/dev/null | awk '{print $1}' || echo 0
}
disk_preflight() {
  local total=0 path kb avail need
  for path in \
    "$(mount_source "$CONTAINER" /var/lib/postgresql)" \
    "$(mount_source "$CONTAINER" /workspace)" \
    "$(mount_source "$CONTAINER" /profiles)"; do
    kb=$(dir_kb "$path"); total=$((total + kb))
  done
  if [ "$DSH_ENABLED" = 1 ]; then
    local dsh_root
    dsh_root=$(docker exec "$CONTAINER" sh -c 'cat /run/s6/container_environment/CHISABOT_DSH_ROOT 2>/dev/null || printenv CHISABOT_DSH_ROOT' 2>/dev/null || true)
    [ -n "$dsh_root" ] && { kb=$(dir_kb "$(mount_source "$CONTAINER" "$dsh_root")"); total=$((total + kb)); }
  fi
  if [ "$AUTH_PRESENT" = 1 ]; then
    kb=$(dir_kb "$(mount_source "$AUTH" /auth-data)"); total=$((total + kb))
  fi
  if [ -d "$MAGPIE_DIR" ]; then
    kb=$(dir_kb "$MAGPIE_DIR"); total=$((total + kb))
  fi
  # Keep 20% headroom plus a 256 MB floor for manifests, logs and filesystem metadata.
  need=$(( total * 12 / 10 + 262144 ))
  mkdir -p "$ROOT"
  chmod 0700 "$ROOT"
  avail=$(df -Pk "$ROOT" | awk 'NR==2{print $4}')
  if [ "${avail:-0}" -lt "$need" ]; then
    echo "Insufficient disk space for full backup: need $((need / 1024)) MB, available $(( ${avail:-0} / 1024 )) MB at $ROOT" >&2
    return 1
  fi
}
restore_services() {
  local failed=0
  if [ "$COMPUTER_STOPPED" = 1 ]; then
    docker exec "$CONTAINER" /command/s6-svc -u /run/service/computer && \
      docker exec "$CONTAINER" /command/s6-svwait -u -t 30000 /run/service/computer && COMPUTER_STOPPED=0 || failed=1
  fi
  if [ "$AUTH_STOPPED" = 1 ]; then docker start "$AUTH" >/dev/null && AUTH_STOPPED=0 || failed=1; fi
  if [ "$API_STOPPED" = 1 ]; then
    docker exec "$CONTAINER" /command/s6-svc -u /run/service/api && \
      docker exec "$CONTAINER" /command/s6-svwait -u -t 30000 /run/service/api && API_STOPPED=0 || failed=1
  fi
  [ "$failed" = 0 ] || return 1
  for _ in $(seq 1 30); do
    if curl --fail --silent --max-time 3 "${LOCAL_URL:-http://127.0.0.1:3001}/health" >/dev/null \
      && { [ "$AUTH_WAS_RUNNING" != 1 ] || [ "$(docker inspect -f '{{.State.Health.Status}}' "$AUTH" 2>/dev/null || true)" = healthy ]; }; then return 0; fi
    sleep 1
  done
  return 1
}
finish() {
  local status=$?
  trap - EXIT
  if [ "$RECOVERY_REQUIRED" = 1 ]; then
    if restore_services && { [ "$DSH_ENABLED" != 1 ] || dsh_readiness; }; then RECOVERY_REQUIRED=0; else status=1; fi
  fi
  if [ "$HELD" = 1 ]; then
    if [ "$RECOVERY_REQUIRED" = 0 ]; then
      dsh_release_admission "$JOB" || status=1
    else
      echo 'Service recovery failed; maintenance remains held. Restore API/computer/auth before releasing it.' >&2
    fi
  fi
  if [ "$BACKUP_STARTED" = 1 ] && [ "$BACKUP_COMPLETED" != 1 ]; then
    "$NODE" "$U/backup-state.mjs" fail "$DEST" "backup-failed-exit-$status" >/dev/null 2>&1 || true
    "$NODE" "$U/backup-state.mjs" prune "$ROOT" full "$KEEP_DAILY" "$KEEP_WEEKLY" "$PENDING_MAX_AGE" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM

if [ "$DSH_ENABLED" = 1 ]; then dsh_accounts_check || exit 1; fi
if [ "$AUTH_PRESENT" = 1 ]; then
  AUTH_DATA=$(mount_source "$AUTH" /auth-data)
  if [ -z "$AUTH_DATA" ] || [ ! -d "$AUTH_DATA" ]; then echo 'Authentication database mount is missing' >&2; exit 1; fi
fi
disk_preflight || exit 1
pg_require_compatible_client >/dev/null \
  || { echo 'PostgreSQL client/server version mismatch: the image bundles pg_dump 16/17/18; upgrade the image or use a matching client.' >&2; exit 1; }
# Capture configuration as restricted files, never stdout. Container identities/secret env remain inside this batch.
mkdir -p "$DEST/config"
chmod 0700 "$ROOT" "$DEST" "$DEST/config"
"$NODE" "$U/backup-state.mjs" begin "$DEST" full
BACKUP_STARTED=1
CONTAINERS=("$CONTAINER")
[ "$AUTH_PRESENT" = 1 ] && CONTAINERS+=("$AUTH")
[ "$GATEWAY_PRESENT" = 1 ] && CONTAINERS+=("$GATEWAY")
docker inspect "${CONTAINERS[@]}" > "$DEST/config/containers.json"
cp -p "$U/config.env" "$DEST/config/updater.env"
[ ! -f "$U/base.env" ] || cp -p "$U/base.env" "$DEST/config/updater-base.env"
if [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ]; then cp -p "$CHISABOT_DSH_ACCOUNTS_CONFIG" "$DEST/config/dsh-accounts.json"; fi
EXTRA=${CHISABOT_BACKUP_EXTRA_PATHS:-'[]'}
# Validate configuration coverage before taking services down; capture those paths after auth is stopped.
"$NODE" "$U/backup-config.mjs" "$DEST/config" "$COMPOSE_DIR" "$EXTRA" --check
if [ "$DSH_ENABLED" = 1 ]; then
  dsh_hold_admission "$JOB"
  HELD=1
  dsh_wait_idle
fi
RECOVERY_REQUIRED=1 API_STOPPED=1
docker exec "$CONTAINER" /command/s6-svc -d /run/service/api
docker exec "$CONTAINER" /command/s6-svwait -d -t 30000 /run/service/api
# Embedded browser profiles are live databases; close their owning process before archiving them.
if docker exec "$CONTAINER" /command/s6-svstat -u /run/service/computer 2>/dev/null | grep -x true >/dev/null; then
  COMPUTER_STOPPED=1
  docker exec "$CONTAINER" /command/s6-svc -d /run/service/computer
  docker exec "$CONTAINER" /command/s6-svwait -d -t 30000 /run/service/computer
fi
if [ "$AUTH_WAS_RUNNING" = 1 ]; then
  AUTH_STOPPED=1
  docker stop --time 30 "$AUTH" >/dev/null
fi
mkdir -p "$DEST/cutover"
if [ "$DSH_ENABLED" = 1 ]; then
  dsh_snapshot "$DEST/cutover"
else
  pg_dump_to "$DEST/cutover/chisabot.dump"
  [ -s "$DEST/cutover/chisabot.dump" ] || { echo 'Database dump is empty' >&2; exit 1; }
fi
for volume in workspace profiles; do
  source=$(mount_source "$CONTAINER" "/$volume")
  if [ -z "$source" ] || [ ! -d "$source" ]; then echo "Required $volume mount is missing" >&2; exit 1; fi
  tar czf "$DEST/$volume-volume.tgz" -C "$source" .
done
if [ "$AUTH_PRESENT" = 1 ]; then
  [ -f "$AUTH_DATA/sessions.sqlite" ] || { echo 'Authentication database is missing' >&2; exit 1; }
  tar czf "$DEST/auth-data.tgz" -C "$AUTH_DATA" .
fi
if [ -d "$MAGPIE_DIR" ]; then
  tar czf "$DEST/magpie.tgz" -C "$(dirname "$MAGPIE_DIR")" "$(basename "$MAGPIE_DIR")"
fi
# Preserve the actual deployment files, including the login config and bind-mounted key/certificate paths.
# The deploy tree is explicit; extra absolute paths are a JSON array in config.env, e.g. certificate/config roots.
"$NODE" "$U/backup-config.mjs" "$DEST/config" "$COMPOSE_DIR" "$EXTRA"
docker exec "$CONTAINER" cat /app/build-info.json > "$DEST/build-info.json"
if dsh_available; then
  dsh_ops compatibility > "$DEST/runtime-compat.json"
else
  printf '{"kernel":"non-dsh"}\n' > "$DEST/runtime-compat.json"
fi
printf '{"dsh":%s,"auth":%s,"gateway":%s,"magpie":%s}\n' \
  "$([ "$DSH_ENABLED" = 1 ] && echo true || echo false)" \
  "$([ "$AUTH_PRESENT" = 1 ] && echo true || echo false)" \
  "$([ "$GATEWAY_PRESENT" = 1 ] && echo true || echo false)" \
  "$([ -d "$MAGPIE_DIR" ] && echo true || echo false)" > "$DEST/scope.json"
restore_services || { echo 'Backup captured but service recovery failed' >&2; exit 1; }
if [ "$DSH_ENABLED" = 1 ]; then dsh_readiness; fi
RECOVERY_REQUIRED=0
if [ "$HELD" = 1 ]; then dsh_release_admission "$JOB"; HELD=0; fi
REQUIRED="config/containers.json,config/paths.json,workspace-volume.tgz,profiles-volume.tgz,build-info.json,runtime-compat.json,scope.json"
if [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ]; then
  REQUIRED="$REQUIRED,cutover/accounts/chisabot.dump"
elif [ "$DSH_ENABLED" = 1 ]; then
  REQUIRED="$REQUIRED,cutover/chisabot.dump,cutover/dsh-volume.tgz"
else
  REQUIRED="$REQUIRED,cutover/chisabot.dump"
fi
[ "$AUTH_PRESENT" != 1 ] || REQUIRED="$REQUIRED,auth-data.tgz"
"$NODE" "$U/backup-state.mjs" complete "$DEST" --require "$REQUIRED"
BACKUP_COMPLETED=1

# Offsite transfer is deliberately after service restoration. Restic encrypts using its ordinary private env/file credentials.
if [ -n "${CHISABOT_BACKUP_RESTIC_ENV:-}" ]; then
  (
    set -a
    # shellcheck source=/dev/null
    . "$CHISABOT_BACKUP_RESTIC_ENV"
    set +a
    case "${RESTIC_REPOSITORY:-}" in sftp:*|s3:*|b2:*|azure:*|gs:*|rclone:*|rest:*) ;; *) echo 'Offsite repository must be remote' >&2; exit 2 ;; esac
    restic backup --json --tag chisabot-full -- "$DEST" > "$ROOT/.$JOB-restic.jsonl" 2> "$ROOT/.$JOB-restic-errors.log" \
      || { echo 'Offsite copy failed; local backup is retained. See the private Restic error log.' >&2; exit 1; }
  )
  "$NODE" "$U/backup-state.mjs" offsite-receipt "$DEST" "$ROOT/.$JOB-restic.jsonl"
  rm "$ROOT/.$JOB-restic.jsonl" "$ROOT/.$JOB-restic-errors.log"
else
  echo 'Local backup complete; offsite storage is not configured.'
fi
"$NODE" "$U/backup-state.mjs" prune "$ROOT" full "$KEEP_DAILY" "$KEEP_WEEKLY" "$PENDING_MAX_AGE"
"$NODE" "$U/backup-state.mjs" status "$ROOT" "$MAX_AGE"
