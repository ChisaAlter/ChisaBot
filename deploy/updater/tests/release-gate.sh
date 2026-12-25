#!/bin/bash
# release-gate.sh 测试：GO / HOLD / WAIT 语义、退出码与状态文件。
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-release-gate-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-release-gate-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
  rm -rf -- "$ROOT"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$ROOT/bin"
cat > "$ROOT/bin/docker" <<'SH'
#!/bin/sh
case "$*" in
  *Health.Status*) printf '%s' "${FIXTURE_HEALTH:-healthy}" ;;
  *State.Running*) printf '%s' "${FIXTURE_RUNNING:-true}" ;;
  *RestartCount*) printf '%s' "${FIXTURE_RESTARTS:-0}" ;;
  *) exit 1 ;;
esac
SH
cat > "$ROOT/bin/curl" <<'SH'
#!/bin/sh
[ "${FIXTURE_CURL_FAIL:-0}" = 1 ] && exit 7
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H|--max-time) shift 2 ;;
    -s|-sS) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */api/admin/health) body=${FIXTURE_ADMIN_BODY:-'{"ok":true}'}; code=${FIXTURE_ADMIN_CODE:-200} ;;
  */api/version) body=${FIXTURE_VERSION_BODY:-'{"version":"1.2.3","buildId":"new"}'}; code=${FIXTURE_VERSION_CODE:-200} ;;
  */health) body=${FIXTURE_HEALTH_BODY:-'{"status":"ok"}'}; code=${FIXTURE_HEALTH_CODE:-200} ;;
  *) body=''; code=200 ;;
esac
[ -z "$out" ] || printf '%s' "$body" > "$out"
printf '%s' "$code"
SH
chmod +x "$ROOT/bin/docker" "$ROOT/bin/curl"

LAST_RC=0
LAST_OUT=""
LAST_U=""
run_gate() {
  local name=$1
  shift
  LAST_U="$ROOT/$name/updater"
  LAST_OUT="$ROOT/$name/out.log"
  mkdir -p "$LAST_U" "$ROOT/$name/compose"
  printf 'COMPOSE_DIR=%s\nCONTAINER=fixture\nLOCAL_URL=http://127.0.0.1:3001\n' "$ROOT/$name/compose" > "$LAST_U/config.env"
  local health_body=${FIXTURE_HEALTH_BODY:-'{"status":"ok"}'}
  local version_body=${FIXTURE_VERSION_BODY:-'{"version":"1.2.3","buildId":"new"}'}
  local admin_body=${FIXTURE_ADMIN_BODY:-'{"ok":true}'}
  LAST_RC=0
  env -i PATH="$ROOT/bin:/usr/bin:/bin" HOME="$ROOT" TMPDIR="$ROOT" CHISABOT_UPDATER_HOME="$LAST_U" \
    FIXTURE_HEALTH="${FIXTURE_HEALTH:-healthy}" \
    FIXTURE_RUNNING="${FIXTURE_RUNNING:-true}" \
    FIXTURE_RESTARTS="${FIXTURE_RESTARTS:-0}" \
    FIXTURE_HEALTH_CODE="${FIXTURE_HEALTH_CODE:-200}" \
    FIXTURE_HEALTH_BODY="$health_body" \
    FIXTURE_VERSION_CODE="${FIXTURE_VERSION_CODE:-200}" \
    FIXTURE_VERSION_BODY="$version_body" \
    FIXTURE_ADMIN_CODE="${FIXTURE_ADMIN_CODE:-200}" \
    FIXTURE_ADMIN_BODY="$admin_body" \
    FIXTURE_CURL_FAIL="${FIXTURE_CURL_FAIL:-0}" \
    bash "$UPDATER/release-gate.sh" "$@" > "$LAST_OUT" 2>&1 || LAST_RC=$?
}

assert_gate() {
  local name=$1 expected_rc=$2 expected_result=$3
  [ "$LAST_RC" = "$expected_rc" ] || { cat "$LAST_OUT" >&2; echo "FAIL $name: exit $LAST_RC expected $expected_rc" >&2; exit 1; }
  grep -Fxq "::gate:: $expected_result" "$LAST_OUT" || { cat "$LAST_OUT" >&2; echo "FAIL $name: missing ::gate:: $expected_result" >&2; exit 1; }
  local state="$LAST_U/spool/state/release-gate.json"
  [ -f "$state" ] || { echo "FAIL $name: missing state file" >&2; exit 1; }
  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(d.result===process.argv[2]?0:1)' "$state" "$expected_result" \
    || { cat "$state" >&2; echo "FAIL $name: state result mismatch" >&2; exit 1; }
  printf 'PASS %-16s result=%s exit=%s\n' "$name" "$expected_result" "$LAST_RC"
}

run_gate go --build new --window 0 --interval 1 --min-samples 1
assert_gate go 0 GO

run_gate wait-once --build new --once
assert_gate wait-once 2 WAIT

run_gate wait-samples --build new --window 1 --interval 1 --min-samples 3
assert_gate wait-samples 2 WAIT

run_gate go-window --build new --window 2 --interval 1 --min-samples 2
assert_gate go-window 0 GO
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(d.samples>=2?0:1)' "$LAST_U/spool/state/release-gate.json" \
  || { echo "FAIL go-window: expected at least 2 samples" >&2; exit 1; }

FIXTURE_HEALTH=unhealthy run_gate hold-container --build new --window 0 --min-samples 1
assert_gate hold-container 1 HOLD

FIXTURE_RESTARTS=1 run_gate hold-restarts --build new --window 0 --min-samples 1
assert_gate hold-restarts 1 HOLD

FIXTURE_HEALTH_CODE=500 run_gate hold-health --build new --window 0 --min-samples 1
assert_gate hold-health 1 HOLD

FIXTURE_VERSION_BODY='{"version":"1.2.3","buildId":"old"}' run_gate hold-version --build new --window 0 --min-samples 1
assert_gate hold-version 1 HOLD

FIXTURE_ADMIN_BODY='{"ok":false}' run_gate hold-aggregate --build new --window 0 --min-samples 1
assert_gate hold-aggregate 1 HOLD

FIXTURE_CURL_FAIL=1 run_gate hold-curl --build new --window 0 --min-samples 1
assert_gate hold-curl 1 HOLD

run_gate invalid-window --window nope
[ "$LAST_RC" = 64 ] || { cat "$LAST_OUT" >&2; echo "FAIL invalid-window: exit $LAST_RC expected 64" >&2; exit 1; }
printf 'PASS %-16s exit=%s\n' invalid-window "$LAST_RC"
