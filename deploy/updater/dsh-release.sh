#!/bin/bash
# Shared deployment contract. The same API uid, environment and durable volumes are used by health and rollback.
# shellcheck source=pg-compat.sh
[ ! -f "${U:-}/pg-compat.sh" ] || . "$U/pg-compat.sh"
dsh_exec() {
  # docker exec does not inherit s6's service PATH; with-contenv itself needs execline's ifelse.
  docker exec -e PATH=/command:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    "$CONTAINER" /command/with-contenv "$@"
}

dsh_ops() {
  dsh_exec /command/s6-setuidgid apiuser /usr/local/bin/bun /app/deploy/dsh/ops.ts "$1"
}

dsh_available() {
  docker exec "$CONTAINER" test -f /app/deploy/dsh/ops.ts
}

dsh_external_targets_directory() {
  # shellcheck disable=SC2016  # Expanded inside container /bin/sh
  dsh_exec /bin/sh -c 'if [ -n "${CHISABOT_DSH_TARGETS_FILE:-}" ]; then dirname "$CHISABOT_DSH_TARGETS_FILE"; fi'
}

dsh_accounts_check() {
  local targets
  targets=$(dsh_external_targets_directory) || return 1
  if [ -z "$targets" ]; then
    [ -z "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ] || { echo 'Account updater config set but API has no external targets.' >&2; return 1; }
    return 0
  fi
  [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ] || { echo 'External DSH targets need CHISABOT_DSH_ACCOUNTS_CONFIG for coordinated release.' >&2; return 1; }
  "${CHISABOT_DSH_NODE:-node}" "${U:?}/accounts-release.mjs" check "$CHISABOT_DSH_ACCOUNTS_CONFIG" "$CONTAINER" "$targets"
}

dsh_accounts_replace() {
  local image=$1 targets
  dsh_accounts_check || return 1
  [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ] || return 0
  dsh_require_compatible_image "$image" || return 1
  targets=$(dsh_external_targets_directory) || return 1
  CHISABOT_ACCOUNTS_LOCK_WAIT="${CHISABOT_ACCOUNTS_LOCK_WAIT:-120}" \
    "${CHISABOT_DSH_NODE:-node}" "${U:?}/accounts-release.mjs" replace "$CHISABOT_DSH_ACCOUNTS_CONFIG" "$CONTAINER" "$targets" "$image"
}

dsh_enabled() {
  if [ -n "${COMPOSE_DIR:-}" ] && [ -s "$COMPOSE_DIR/.dsh-reader.json" ]; then printf '1\n'
  elif dsh_available; then dsh_ops enabled
  else printf '0\n'; fi
}

# Fail known pre-DSH source before backup/build. The built-image reader comparison remains authoritative.
dsh_require_source_tools() {
  local target=$1 path enabled
  enabled=$(dsh_enabled) || return 1
  [ "$enabled" = 1 ] || return 0
  for path in runtime/dsh/package.json runtime/dsh/package-lock.json deploy/dsh/compatibility.mjs \
    deploy/dsh/ops.ts deploy/updater/dsh-release.sh server/src/agents/dsh-runtime.ts; do
    git --git-dir="${U:?}/mirror.git" cat-file -e "$target:$path" 2>/dev/null || {
      echo 'The selected source predates this DSH deployment. Publish the migrated source before updating.' >&2
      return 1
    }
  done
}

dsh_stop_heartbeat() {
  if [ -n "${DSH_HEARTBEAT_PID:-}" ]; then
    kill "$DSH_HEARTBEAT_PID" 2>/dev/null || true
    wait "$DSH_HEARTBEAT_PID" 2>/dev/null || true
    DSH_HEARTBEAT_PID=""
  fi
}

dsh_hold_admission() {
  local owner=$1 boot_id started_at stale root host_root
  dsh_available || return 1
  boot_id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)
  started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  stale=${CHISABOT_MAINTENANCE_STALE_SECONDS:-600}
  case "$stale" in ''|*[!0-9]*) stale=600 ;; esac
  # shellcheck disable=SC2016  # Expanded inside container /bin/sh
  dsh_exec /bin/sh -c '
    set -eu
    root=${CHISABOT_DSH_ROOT:?}
    marker="$root/.maintenance"
    now=$(date +%s)
    stale=$5
    if [ -f "$marker" ]; then
      content=$(cat "$marker" 2>/dev/null || true)
      mtime=$(stat -c %Y "$marker" 2>/dev/null || echo 0)
      age=$((now - mtime))
      stale_marker=0
      case "$content" in
        \{*)
          marker_boot=$(printf "%s" "$content" | sed -n "s/.*\"hostBootId\":\"\([^\"]*\)\".*/\1/p")
          if [ -n "$marker_boot" ] && [ -n "$3" ] && [ "$marker_boot" != "$3" ]; then stale_marker=1; fi
          ;;
      esac
      if [ "$age" -gt "$stale" ]; then stale_marker=1; fi
      if [ "$stale_marker" = 1 ]; then rm -f "$marker"; else exit 1; fi
    fi
    umask 077
    (set -C; printf "{\"job\":\"%s\",\"pid\":%s,\"hostBootId\":\"%s\",\"startedAt\":\"%s\"}\n" "$1" "$2" "$3" "$4" > "$marker") || exit 1
    if ! chown apiuser:apiuser "$marker"; then
      if [ "$(cat "$marker" 2>/dev/null || true)" = "$1" ] || grep -q "\"job\":\"$1\"" "$marker" 2>/dev/null; then rm -f "$marker"; fi
      exit 1
    fi
  ' -- "$owner" "$$" "$boot_id" "$started_at" "$stale" || return 1
  # shellcheck disable=SC2016  # Intentionally expanded by the inner /bin/sh
  root=$(dsh_exec /bin/sh -c 'printf "%s" "${CHISABOT_DSH_ROOT:?}"' 2>/dev/null || true)
  host_root=""
  if [ -n "$root" ]; then
    host_root=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$root\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER" 2>/dev/null || true)
  fi
  if [ -n "$host_root" ] && [ -f "$host_root/.maintenance" ]; then
    ( while kill -0 $$ 2>/dev/null; do touch "$host_root/.maintenance" 2>/dev/null || exit 0; sleep 30; done ) &
    DSH_HEARTBEAT_PID=$!
  else
    ( while kill -0 $$ 2>/dev/null; do docker exec "$CONTAINER" sh -c 'touch "${CHISABOT_DSH_ROOT:?}/.maintenance"' >/dev/null 2>&1 || exit 0; sleep 30; done ) &
    DSH_HEARTBEAT_PID=$!
  fi
}

dsh_release_admission() {
  local owner=$1
  dsh_stop_heartbeat
  dsh_available || return 1
  # shellcheck disable=SC2016  # Expanded inside container /bin/sh
  dsh_exec /bin/sh -c '
    set -eu
    marker=${CHISABOT_DSH_ROOT:?}/.maintenance
    [ -f "$marker" ] || exit 0
    if [ "$(cat "$marker")" = "$1" ] || grep -q "\"job\":\"$1\"" "$marker" 2>/dev/null; then rm "$marker"; else exit 1; fi
  ' -- "$owner"
}

dsh_readiness() {
  if dsh_available; then dsh_ops health; return $?; fi
  local kernel
  kernel=$(docker exec "$CONTAINER" sh -c 'cat /run/s6/container_environment/CHISABOT_AGENT_KERNEL 2>/dev/null || printenv CHISABOT_AGENT_KERNEL') || kernel=''
  if [ "$kernel" = dsh ]; then echo 'DSH readiness tooling is missing' >&2; return 1; fi
  return 0
}

dsh_wait_idle() {
  local waited=0 limit=${DRAIN_SECONDS:-900} count
  while :; do
    count=$(dsh_ops busy) || return 1
    [[ "$count" =~ ^[0-9]+$ ]] || return 1
    [ "$count" = 0 ] && return 0
    [ "$waited" -lt "$limit" ] || { echo 'DSH executions are still active; rollback cancelled.' >&2; return 1; }
    sleep 5
    waited=$((waited + 5))
  done
}

dsh_record_reader() {
  local enabled observed
  enabled=$(dsh_enabled) || return 1
  [ "$enabled" = 1 ] || return 0
  observed=$(dsh_ops compatibility) || return 1
  dsh_record_reader_floor "$observed"
}

dsh_record_reader_floor() (
  local observed=$1
  umask 077
  exec 7>"${COMPOSE_DIR:?}/.dsh-reader.lock"
  flock -w 60 7 || return 1
  "${CHISABOT_DSH_NODE:-node}" "${U:?}/reader-compatibility.mjs" --record "$COMPOSE_DIR/.dsh-reader.json" "$observed"
)

# Commit the candidate requirement before its container can run migrations. Even a failed
# readiness check leaves this floor in place; rollback must use a reader that can read that schema.
dsh_prepare_candidate_reader() {
  local image=$1 enabled candidate
  enabled=$(dsh_enabled) || return 1
  [ "$enabled" = 1 ] || return 0
  dsh_require_compatible_image "$image" || return 1
  candidate=$(docker run --rm --network none --entrypoint cat "$image" /app/deploy/dsh/runtime-compat.json) || return 1
  dsh_record_reader_floor "$candidate"
}

# A code rollback keeps the live database and DSH volume. Never restore a pre-release dump automatically.
dsh_require_compatible_image() {
  local target=$1 count current candidate
  if [ -n "${COMPOSE_DIR:-}" ] && [ -s "$COMPOSE_DIR/.dsh-reader.json" ]; then
    # This survives an exited/unstartable candidate container, when docker exec cannot query PG.
    current=$(cat "$COMPOSE_DIR/.dsh-reader.json") || return 1
  else
    dsh_available || return 0
    count=$(dsh_ops bindings) || return 1
    [ "$count" = 0 ] && return 0
    current=$(dsh_ops compatibility) || return 1
  fi
  candidate=$(docker run --rm --network none --entrypoint cat "$target" /app/deploy/dsh/runtime-compat.json) || {
    echo 'The target image cannot read existing DSH conversations; use the compatible rollback image.' >&2; return 1;
  }
  "${CHISABOT_DSH_NODE:-node}" "${U:?}/reader-compatibility.mjs" "$current" "$candidate" || {
    echo 'The target native DSH format differs or its product reader is older. A compatible reader is required.' >&2; return 1;
  }
}

dsh_snapshot() {
  local destination=$1 root source
  dsh_available || return 0
  dsh_accounts_check || return 1
  if [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ]; then
    CHISABOT_ACCOUNTS_LOCK_WAIT=60 "${CHISABOT_DSH_NODE:-node}" "${U:?}/accounts.mjs" snapshot "$CHISABOT_DSH_ACCOUNTS_CONFIG" "$destination/accounts" || return 1
    dsh_record_reader || return 1
    return 0
  fi
  # A selected DSH deployment must use a persisted root; no path guessing or empty backup is accepted.
  root=$(docker exec "$CONTAINER" sh -c 'cat /run/s6/container_environment/CHISABOT_DSH_ROOT 2>/dev/null || printenv CHISABOT_DSH_ROOT') || return 1
  [ -n "$root" ] || { echo 'CHISABOT_DSH_ROOT is missing' >&2; return 1; }
  source=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$root\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER") || return 1
  [ -d "$source" ] || { echo 'DSH storage must be a mounted persistent directory before release.' >&2; return 1; }
  dsh_ops snapshot > "$destination/dsh-watermarks.json" || return 1
  dsh_record_reader || return 1
  tar czf "$destination/dsh-volume.tgz" --exclude='./.maintenance' -C "$source" . || return 1
  pg_dump_to "$destination/chisabot.dump" || return 1
  [ -s "$destination/chisabot.dump" ] && [ -s "$destination/dsh-volume.tgz" ]
}
