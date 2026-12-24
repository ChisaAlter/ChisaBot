#!/bin/bash
# PostgreSQL client/server compatibility for host backup and restore scripts.
# Source after CONTAINER is set. The app image bundles PostgreSQL 16, 17 and 18
# clients; a server newer than the newest bundled client is refused with an
# explicit error instead of failing later inside pg_dump.

pg_compat_script() {
  cat <<'SH'
root=${CHISABOT_PG_CLIENT_ROOT:-/usr/lib/postgresql}
mode=${1:-dump}
url=$(cat /run/s6/container_environment/DATABASE_URL 2>/dev/null || printenv DATABASE_URL 2>/dev/null || true)
if [ -z "$url" ]; then
  echo "chisabot-pg-compat: DATABASE_URL is not set in the container" >&2
  exit 2
fi
major=$(psql "$url" -X -qAt -v ON_ERROR_STOP=1 -c "select current_setting('server_version_num')::int / 10000" 2>/dev/null | tr -d '[:space:]')
case "$major" in
  ''|*[!0-9]*)
    echo "chisabot-pg-compat: cannot read the PostgreSQL server version; check DATABASE_URL and connectivity" >&2
    exit 2
    ;;
esac
pick() {
  bin=$1
  for v in "$major" 18 17 16; do
    case "$v" in ''|*[!0-9]*) continue ;; esac
    if [ "$v" -ge "$major" ] && [ -x "$root/$v/bin/$bin" ]; then
      echo "$root/$v/bin/$bin"
      return 0
    fi
  done
  return 1
}
if [ "$mode" = --check ]; then
  if pick pg_dump >/dev/null; then
    echo "PostgreSQL server major $major is supported by the bundled pg_dump clients (16/17/18)."
    exit 0
  fi
  echo "PostgreSQL server major $major is newer than the bundled pg_dump clients (16/17/18). Upgrade the ChisaBot image or use a matching client." >&2
  exit 3
fi
dump=$(pick pg_dump) || {
  echo "PostgreSQL server major $major is newer than the bundled pg_dump clients (16/17/18). Upgrade the ChisaBot image or use a matching client." >&2
  exit 3
}
exec "$dump" -Fc "$url"
SH
}

pg_require_compatible_client() {
  docker exec "$CONTAINER" sh -c "$(pg_compat_script)" sh --check
}

pg_dump_to() {
  local dest=$1
  docker exec "$CONTAINER" sh -c "$(pg_compat_script)" sh > "$dest"
}
