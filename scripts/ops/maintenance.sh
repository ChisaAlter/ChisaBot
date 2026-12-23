#!/bin/bash
# Inspect or clear the DSH admission maintenance marker (.maintenance).
# Usage: maintenance.sh status | clear [--yes]
set -euo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
[ ! -f "$U/config.env" ] || . "$U/config.env"
# shellcheck source=dsh-release.sh
[ ! -f "$U/dsh-release.sh" ] || . "$U/dsh-release.sh"
CONTAINER=${CONTAINER:-chisabot-zh}
ACTION=${1:-status}
shift || true
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 64 ;;
  esac
done
dsh_root() {
  docker exec "$CONTAINER" sh -c 'cat /run/s6/container_environment/CHISABOT_DSH_ROOT 2>/dev/null || printenv CHISABOT_DSH_ROOT' 2>/dev/null \
    || docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" 2>/dev/null | sed -n 's/^CHISABOT_DSH_ROOT=//p' | tail -n 1
}
ROOT=$(dsh_root || true)
[ -n "$ROOT" ] || { echo 'CHISABOT_DSH_ROOT is not configured on the container' >&2; exit 2; }
HOST_ROOT=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$ROOT\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER" 2>/dev/null || true)
read_marker() {
  if [ -n "$HOST_ROOT" ] && [ -f "$HOST_ROOT/.maintenance" ]; then cat "$HOST_ROOT/.maintenance"; return 0; fi
  docker exec "$CONTAINER" sh -c 'cat "${CHISABOT_DSH_ROOT:?}/.maintenance" 2>/dev/null' 2>/dev/null || return 1
}
case "$ACTION" in
  status)
    if content=$(read_marker); then
      echo "maintenance marker present: $content"
      if [ -n "$HOST_ROOT" ] && [ -f "$HOST_ROOT/.maintenance" ]; then
        mtime=$(stat -c %Y "$HOST_ROOT/.maintenance" 2>/dev/null || echo 0)
        now=$(date +%s)
        echo "ageSeconds=$((now - mtime)) staleAfterSeconds=${CHISABOT_MAINTENANCE_STALE_SECONDS:-600}"
      fi
      exit 0
    fi
    echo "no maintenance marker"
    ;;
  clear)
    if ! read_marker >/dev/null; then echo "no maintenance marker"; exit 0; fi
    if [ "$ASSUME_YES" != 1 ]; then
      printf 'Remove the maintenance marker? New turns will be admitted. Type CLEAR to continue: '
      read -r answer
      [ "$answer" = CLEAR ] || { echo 'Cancelled.' >&2; exit 1; }
    fi
    if [ -n "$HOST_ROOT" ] && [ -f "$HOST_ROOT/.maintenance" ]; then
      rm -f "$HOST_ROOT/.maintenance"
    else
      docker exec "$CONTAINER" sh -c 'rm -f "${CHISABOT_DSH_ROOT:?}/.maintenance"'
    fi
    echo "maintenance marker cleared"
    ;;
  *) echo 'Usage: maintenance.sh status | clear [--yes]' >&2; exit 64 ;;
esac
