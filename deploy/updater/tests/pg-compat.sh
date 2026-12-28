#!/bin/bash
# pg-compat.sh tests: mock psql/pg_dump versions and verify client selection and errors.
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-pg-compat-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-pg-compat-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
  rm -rf -- "$ROOT"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$ROOT/bin" "$ROOT/clients/16/bin" "$ROOT/clients/17/bin" "$ROOT/clients/18/bin"
for v in 16 17 18; do
  cat > "$ROOT/clients/$v/bin/pg_dump" <<SH
#!/bin/sh
echo "pg_dump-$v \$*"
SH
  chmod +x "$ROOT/clients/$v/bin/pg_dump"
done
cat > "$ROOT/bin/psql" <<'SH'
#!/bin/sh
[ -n "${MOCK_SERVER_MAJOR:-}" ] || exit 1
echo "${MOCK_SERVER_MAJOR}"
SH
chmod +x "$ROOT/bin/psql"
cat > "$ROOT/bin/docker" <<'SH'
#!/bin/sh
# Execute the container-side sh -c payload locally with the mock clients.
[ "$1" = exec ] || exit 90
shift
[ "$1" = fixture ] || exit 91
shift
[ "$1" = sh ] && [ "$2" = -c ] || exit 92
script=$3
shift 3
exec sh -c "$script" "$@"
SH
chmod +x "$ROOT/bin/docker"

# shellcheck source=../pg-compat.sh
. "$UPDATER/pg-compat.sh"
CONTAINER=fixture
export PATH="$ROOT/bin:/usr/bin:/bin"
export CHISABOT_PG_CLIENT_ROOT="$ROOT/clients"
export DATABASE_URL="postgres://mock/chisabot"

run_major() {
  MOCK_SERVER_MAJOR=$1 bash -c '. "$1"; CONTAINER=fixture; pg_dump_to "$2"' _ "$UPDATER/pg-compat.sh" "$ROOT/dump"
}

for pair in "16 pg_dump-16" "17 pg_dump-17" "18 pg_dump-18" "15 pg_dump-18"; do
  read -r major client <<< "$pair"
  export MOCK_SERVER_MAJOR="$major"
  run_major "$major" >/dev/null
  out=$(cat "$ROOT/dump")
  case "$out" in
    "$client"*) ;;
    *) echo "FAIL server $major selected: $out (expected $client)" >&2; exit 1 ;;
  esac
  echo "PASS server-$major-selects-$client"
done

MOCK_SERVER_MAJOR=17 bash -c '. "$1"; CONTAINER=fixture; pg_require_compatible_client' _ "$UPDATER/pg-compat.sh" >/dev/null
echo "PASS preflight-17"

if MOCK_SERVER_MAJOR=19 bash -c '. "$1"; CONTAINER=fixture; pg_require_compatible_client' _ "$UPDATER/pg-compat.sh" > "$ROOT/out" 2>&1; then
  echo "FAIL server 19 accepted" >&2; exit 1
fi
grep -Fq 'PostgreSQL server major 19 is newer than the bundled pg_dump clients (16/17/18)' "$ROOT/out" \
  || { cat "$ROOT/out" >&2; echo "FAIL server 19 error message" >&2; exit 1; }
echo "PASS server-19-refused"

if MOCK_SERVER_MAJOR=19 bash -c '. "$1"; CONTAINER=fixture; pg_dump_to "$2"' _ "$UPDATER/pg-compat.sh" "$ROOT/dump19" > "$ROOT/out" 2>&1; then
  echo "FAIL server 19 dump accepted" >&2; exit 1
fi
grep -Fq 'PostgreSQL server major 19 is newer' "$ROOT/out" || { cat "$ROOT/out" >&2; echo "FAIL server 19 dump error" >&2; exit 1; }
[ ! -s "$ROOT/dump19" ] || { echo "FAIL server 19 wrote a dump" >&2; exit 1; }
echo "PASS server-19-dump-refused"

if MOCK_SERVER_MAJOR='' bash -c '. "$1"; CONTAINER=fixture; pg_require_compatible_client' _ "$UPDATER/pg-compat.sh" > "$ROOT/out" 2>&1; then
  echo "FAIL unreadable server version accepted" >&2; exit 1
fi
grep -Fq 'cannot read the PostgreSQL server version' "$ROOT/out" || { cat "$ROOT/out" >&2; echo "FAIL unreadable version error" >&2; exit 1; }
echo "PASS unreadable-version-refused"
