#!/bin/bash
# Restore a completed full backup batch onto this host (docs/ops/restore-runbook.md).
# Usage: restore-backup.sh --batch <dir> [--check] [--yes] [--skip-auth] [--no-start]
# --check validates the manifest and artifact sizes without touching Docker or data.
set -euo pipefail
umask 077
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
[ ! -f "$U/config.env" ] || . "$U/config.env"
# shellcheck source=dsh-release.sh
[ ! -f "$U/dsh-release.sh" ] || . "$U/dsh-release.sh"
NODE=${CHISABOT_DSH_NODE:-node}
BATCH="" CHECK_ONLY=0 ASSUME_YES=0 SKIP_AUTH=0 NO_START=0
while [ $# -gt 0 ]; do
  case "$1" in
    --batch) BATCH=${2:-}; shift 2 ;;
    --check) CHECK_ONLY=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --skip-auth) SKIP_AUTH=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 64 ;;
    *) [ -z "$BATCH" ] || { echo 'Only one backup batch may be supplied' >&2; exit 64; }; BATCH=$1; shift ;;
  esac
done
[ -n "$BATCH" ] || { echo 'Supply --batch <absolute directory of a completed full backup>' >&2; exit 64; }
case "$BATCH" in /*|[A-Za-z]:[\\/]*) ;; *) echo 'Backup batch path must be absolute' >&2; exit 64 ;; esac
[ -d "$BATCH" ] && [ ! -L "$BATCH" ] || { echo 'Backup batch must be a real directory' >&2; exit 64; }
[ -s "$BATCH/backup-manifest.json" ] && [ ! -L "$BATCH/backup-manifest.json" ] || { echo 'Backup manifest is missing' >&2; exit 64; }

# Validate the manifest and every artifact before touching any service or volume.
"$NODE" - "$BATCH" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const base = path.resolve(process.argv[2]);
const manifest = JSON.parse(fs.readFileSync(path.join(base, "backup-manifest.json"), "utf8"));
if (manifest.owner !== "chisabot-updater" || manifest.kind !== "full" || manifest.state !== "complete") {
  throw new Error("Not a completed full backup batch");
}
if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
  throw new Error("Backup manifest has no artifacts");
}
for (const artifact of manifest.artifacts) {
  const target = path.resolve(base, artifact.name);
  if (!target.startsWith(base + path.sep)) throw new Error("Artifact escapes backup directory");
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== artifact.bytes || stat.size === 0) {
    throw new Error(`Artifact missing or size mismatch: ${artifact.name}`);
  }
}
console.log(JSON.stringify({ completedAt: manifest.completedAt, artifacts: manifest.artifacts.length }));
NODE

if [ "$CHECK_ONLY" = 1 ]; then
  echo "Backup batch verified: $BATCH"
  exit 0
fi
[ -f "$U/config.env" ] || { echo "Updater config not found: $U/config.env" >&2; exit 2; }
[ -f "$U/dsh-release.sh" ] || { echo "Updater helper not found: $U/dsh-release.sh" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo 'Restore requires root (sudo bash scripts/ops/restore-backup.sh ...)' >&2; exit 3; }
if [ "$ASSUME_YES" != 1 ]; then
  printf 'This will overwrite the live database, volumes and deployment config from %s.\nType RESTORE to continue: ' "$BATCH"
  read -r answer
  [ "$answer" = RESTORE ] || { echo 'Restore cancelled.' >&2; exit 1; }
fi
exec 9>"$U/update.lock"
flock -n 9 || { echo 'An update, rollback or backup is already running' >&2; exit 73; }
exec 8>"$COMPOSE_DIR/.deploy.lock"
flock -w 60 8 || { echo 'Deployment lock is busy' >&2; exit 73; }

CONTAINER=${CONTAINER:-chisabot-zh}
AUTH=${CHISABOT_BACKUP_AUTH_CONTAINER:-chisabot-web-auth}
MAGPIE_DIR=${MAGPIE_DIR:-/opt/magpie}
MAGPIE_CONTAINER=${MAGPIE_CONTAINER:-magpie}
RESTORE_JOB="restore-$(date -u +%Y%m%dT%H%M%SZ)-$"
SCOPE_DSH=""
if [ -s "$BATCH/scope.json" ]; then
  SCOPE_DSH=$("$NODE" -e 'const s=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.dsh?"1":"0")' "$BATCH/scope.json" 2>/dev/null || true)
fi
if [ -n "$SCOPE_DSH" ]; then DSH_ENABLED=$SCOPE_DSH; else DSH_ENABLED=$(dsh_enabled || echo 0); fi
AUTH_PRESENT=0
docker inspect "$AUTH" >/dev/null 2>&1 && AUTH_PRESENT=1
HELD=0 RESTORE_OK=0
mount_source() {
  docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Source}}{{end}}{{end}}" "$1" 2>/dev/null || true
}
clear_dir() {
  local dir=$1
  [ -n "$dir" ] && [ -d "$dir" ] || { echo "Missing restore target: $dir" >&2; return 1; }
  find "$dir" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
}
restore_tar() {
  local archive=$1 target=$2
  [ -s "$archive" ] || { echo "Missing archive: $archive" >&2; return 1; }
  clear_dir "$target"
  tar xzf "$archive" -C "$target"
}
finish() {
  local status=$?
  trap - EXIT
  if [ "$status" != 0 ]; then
    echo "Restore failed (exit $status). Services may be stopped and maintenance remains held." >&2
    echo "Inspect the error, fix the cause, then rerun or clear the marker with scripts/ops/maintenance.sh clear." >&2
  elif [ "$HELD" = 1 ]; then
    dsh_release_admission "$RESTORE_JOB" || echo 'Warning: could not release maintenance marker; clear it with scripts/ops/maintenance.sh clear.' >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM

if [ "$DSH_ENABLED" = 1 ]; then
  if docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx true; then
    dsh_hold_admission "$RESTORE_JOB" || { echo 'Could not pause admission for restore (active maintenance marker?)' >&2; exit 1; }
    HELD=1
  else
    dsh_root=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" 2>/dev/null | sed -n 's/^CHISABOT_DSH_ROOT=//p' | tail -n 1)
    [ -n "$dsh_root" ] || dsh_root=/var/lib/chisabot-dsh
    dsh_source=$(mount_source "$CONTAINER" "$dsh_root")
    if [ -n "$dsh_source" ] && [ -d "$dsh_source" ]; then
      boot_id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)
      printf '{"job":"%s","pid":%s,"hostBootId":"%s","startedAt":"%s"}
' "$RESTORE_JOB" "$" "$boot_id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dsh_source/.maintenance"
      chown 1002:1002 "$dsh_source/.maintenance" 2>/dev/null || true
      HELD=1
    fi
  fi
fi

echo "Stopping application and authentication services..."
docker stop --time 30 "$CONTAINER" >/dev/null 2>&1 || true
if [ "$AUTH_PRESENT" = 1 ]; then docker stop --time 30 "$AUTH" >/dev/null 2>&1 || true; fi
if docker inspect "$MAGPIE_CONTAINER" >/dev/null 2>&1; then docker stop --time 30 "$MAGPIE_CONTAINER" >/dev/null 2>&1 || true; fi

echo "Restoring workspace and profiles volumes..."
for volume in workspace profiles; do
  source=$(mount_source "$CONTAINER" "/$volume")
  restore_tar "$BATCH/$volume-volume.tgz" "$source"
done

if [ "$DSH_ENABLED" = 1 ]; then
  echo "Restoring DSH runtime data..."
  if [ -s "$BATCH/cutover/accounts/accounts.json" ]; then
    "$NODE" - "$BATCH/cutover/accounts/accounts.json" <<'NODE' > "$BATCH/.accounts-restore.tsv"
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const account of data.accounts ?? []) {
  if (typeof account.volume !== "string" || typeof account.archive !== "string") continue;
  console.log(`${account.volume}\t${account.archive}`);
}
NODE
    while IFS=$'\t' read -r volume archive; do
      [ -n "$volume" ] || continue
      mountpoint=$(docker volume inspect -f '{{.Mountpoint}}' "$volume" 2>/dev/null || true)
      restore_tar "$BATCH/cutover/accounts/$archive" "$mountpoint"
    done < "$BATCH/.accounts-restore.tsv"
    rm -f "$BATCH/.accounts-restore.tsv"
  else
    dsh_root=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" 2>/dev/null | sed -n 's/^CHISABOT_DSH_ROOT=//p' | tail -n 1)
    [ -n "$dsh_root" ] || dsh_root=/var/lib/chisabot-dsh
    restore_tar "$BATCH/cutover/dsh-volume.tgz" "$(mount_source "$CONTAINER" "$dsh_root")"
  fi
fi

if [ "$AUTH_PRESENT" = 1 ] && [ "$SKIP_AUTH" != 1 ]; then
  if [ -s "$BATCH/auth-data.tgz" ]; then
    echo "Restoring authentication data..."
    auth_data=$(mount_source "$AUTH" /auth-data)
    restore_tar "$BATCH/auth-data.tgz" "$auth_data"
  else
    echo "Warning: backup has no auth-data.tgz; keeping existing authentication data." >&2
  fi
fi

if [ -s "$BATCH/config/paths.json" ]; then
  echo "Restoring deployment configuration..."
  "$NODE" - "$BATCH/config/paths.json" <<'NODE' > "$BATCH/.config-restore.tsv"
const fs = require("node:fs");
const records = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const record of records) {
  if (typeof record.originalPath !== "string" || typeof record.archive !== "string") continue;
  console.log(`${record.originalPath}\t${record.archive}`);
}
NODE
  while IFS=$'\t' read -r original archive; do
    [ -n "$original" ] || continue
    mkdir -p "$(dirname "$original")"
    tar xzf "$BATCH/config/$archive" -C "$(dirname "$original")"
  done < "$BATCH/.config-restore.tsv"
  rm -f "$BATCH/.config-restore.tsv"
fi

if [ -s "$BATCH/magpie.tgz" ]; then
  echo "Restoring Magpie configuration and data..."
  mkdir -p "$(dirname "$MAGPIE_DIR")"
  tar xzf "$BATCH/magpie.tgz" -C "$(dirname "$MAGPIE_DIR")"
fi

echo "Restoring database..."
docker start "$CONTAINER" >/dev/null
docker exec "$CONTAINER" /command/s6-svc -d /run/service/api >/dev/null 2>&1 || true
docker exec "$CONTAINER" /command/s6-svc -d /run/service/computer >/dev/null 2>&1 || true
for _ in $(seq 1 60); do
  if docker exec "$CONTAINER" sh -c 'pg_isready -d "$(cat /run/s6/container_environment/DATABASE_URL)"' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$CONTAINER" sh -c 'pg_isready -d "$(cat /run/s6/container_environment/DATABASE_URL)"' >/dev/null 2>&1 \
  || { echo 'Database did not become ready for restore' >&2; exit 1; }
DUMP="$BATCH/cutover/chisabot.dump"
[ -s "$DUMP" ] || DUMP="$BATCH/cutover/accounts/chisabot.dump"
[ -s "$DUMP" ] || { echo 'Backup has no database dump' >&2; exit 1; }
docker exec -i "$CONTAINER" sh -c '
  root=${CHISABOT_PG_CLIENT_ROOT:-/usr/lib/postgresql}
  restore=""
  for v in 18 17 16; do
    if [ -x "$root/$v/bin/pg_restore" ]; then restore="$root/$v/bin/pg_restore"; break; fi
  done
  [ -n "$restore" ] || { echo "No pg_restore client found under $root" >&2; exit 1; }
  exec "$restore" --clean --if-exists --no-owner --no-privileges --exit-on-error -d "$(cat /run/s6/container_environment/DATABASE_URL)"
' < "$DUMP"

if [ "$NO_START" != 1 ]; then
  echo "Starting services..."
  docker exec "$CONTAINER" /command/s6-svc -u /run/service/computer >/dev/null 2>&1 || true
  docker exec "$CONTAINER" /command/s6-svc -u /run/service/api >/dev/null 2>&1 || true
  if [ "$AUTH_PRESENT" = 1 ]; then docker start "$AUTH" >/dev/null; fi
  if docker inspect "$MAGPIE_CONTAINER" >/dev/null 2>&1; then docker start "$MAGPIE_CONTAINER" >/dev/null 2>&1 || true; fi
  for _ in $(seq 1 60); do
    if curl --fail --silent --max-time 3 "${LOCAL_URL:-http://127.0.0.1:3001}/health" >/dev/null; then break; fi
    sleep 1
  done
  curl --fail --silent --max-time 3 "${LOCAL_URL:-http://127.0.0.1:3001}/health" >/dev/null \
    || { echo 'Application health check failed after restore' >&2; exit 1; }
  if [ "$DSH_ENABLED" = 1 ]; then dsh_readiness || { echo 'DSH readiness failed after restore' >&2; exit 1; }; fi
fi
RESTORE_OK=1
echo "Restore complete from $BATCH"
