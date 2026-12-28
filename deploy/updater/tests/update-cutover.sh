#!/bin/bash
# Run with bash deploy/updater/tests/update-cutover.sh [browser-extension/dist].
# Only the Docker/Git/host edges are replaced. The updater, compose writer, DSH fence
# and generated rollback all run as shipped against a private deployment directory.
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-update-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-update-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
  rm -rf -- "$ROOT"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir "$ROOT/bin" "$ROOT/extension"
for cmd in docker git flock curl chown chmod mv node bun; do
  cp "$HERE/fixture-command.sh" "$ROOT/bin/$cmd"
  chmod +x "$ROOT/bin/$cmd"
done
ZIP=chisabot-chrome-extension.zip
if [ "$#" = 1 ]; then
  cp "$1/$ZIP" "$1/manifest.json" "$ROOT/extension/"
else
  printf 'target extension content\n' > "$ROOT/extension/$ZIP"
  printf '{"manifest_version":3,"version":"1.2.3"}\n' > "$ROOT/extension/manifest.json"
fi
TARGET=0123456789012345678901234567890123456789
fail() { cat "$U/log" >&2; echo "FAIL $scenario: $*" >&2; exit 1; }
check() {
  local scenario=$1 expected=$2 marker=$3 service=$4 result=$5 mode=${6:-compose} rc=0
  local U="$ROOT/$scenario" S="$ROOT/$scenario/compose"
  mkdir -p "$U"/{deps/node_modules,dsh,source,build,backups,jobs,volume,compose,image/browser-extension/dist}
  cp "$UPDATER"/{update.sh,rollback.sh,compose-image.sh,dsh-release.sh,pg-compat.sh,rollback.template.sh,Dockerfile.update,verify-release.sh,verify-release.mjs,release-gate.sh} "$U/"
  echo 'test@example.invalid ssh-ed25519 AAAA' > "$U/allowed_signers"
  printf 'prior\n' > "$U/image/browser-extension/dist/$ZIP"
  touch "$U/image/browser-extension/dist/old-only.js" "$U/build/in-use"
  echo 'local/fake:old' > "$U/running"
  echo 'prior rollback' > "$S/rollback-to-old.sh"
  case "$scenario" in
    occupied) echo 'other-job' > "$U/dsh/.maintenance" ;;
    generate) rm "$U/rollback.template.sh" ;;
    invalid) echo 'if then' > "$U/rollback.template.sh" ;;
  esac
  mkdir -p "$U/source"/{app,server/{src,scripts,drizzle},pc/src/agent-runtime,deploy/dsh,deploy/public/auth-web/brand,shared,examples/zh-CN,agent-computer/src,runtime/dsh/src}
  touch "$U/source/runtime/dsh"/{package,package-lock}.json
  printf '{\n  "version": "1.2.3"\n}\n' > "$U/source/package.json"
  printf 'new login\n' > "$U/source/deploy/public/auth-web/login.html"
  printf 'new css\n' > "$U/source/deploy/public/auth-web/login.css"
  printf 'new logo\n' > "$U/source/deploy/public/auth-web/brand/logo.png"
  mkdir -p "$S/public/auth-web/brand"
  printf 'old login\n' > "$S/public/auth-web/login.html"
  printf 'old css\n' > "$S/public/auth-web/login.css"
  printf 'old logo\n' > "$S/public/auth-web/brand/logo.png"
  printf '{"keep":true}\n' > "$S/public/auth-web/config.json"
  if [ "$mode" = env ]; then
    # shellcheck disable=SC2016  # Literal Docker Compose variable placeholder
    echo '    image: ${CHISABOT_IMAGE:-none}' > "$S/compose.yaml"
    printf 'CHISABOT_IMAGE=local/fake:old\nEXTRA=untouched\n' > "$S/.env"
    echo 'pin_existing_resources() { :; }' > "$U/source/deploy/pin-resources.sh"
  else
    echo '    image: local/fake:old' > "$S/compose.yaml"
  fi
  echo fingerprint > "$U/base-deps.sha256"
  echo 'echo fingerprint' > "$U/deps-fingerprint.sh"
  cat > "$U/config.env" <<'CONFIG'
export UPDATER_PID=$$
COMPOSE_DIR="$U/compose"
COMPOSE_FILE=compose.yaml
CONTAINER=fixture
PROJECT=fixture
SERVICE=app
IMAGE_REPO=local/fake
BASE_IMAGE=local/fake:base
NODE_MODULES_BASE="$U/deps/node_modules"
PROTO_CONTAINERS=''
BUILD_MEMORY=1g
DRAIN_SECONDS=0
CONFIG
  cat > "$U/health.sh" <<'HEALTH'
set -eu
[ "$(cat "$CHISABOT_UPDATER_HOME/running")" = "$1" ] || exit 1
case "$SCENARIO:$1" in
  health:local/fake:new|rollback:*|unhealthy:*) exit 1 ;;
esac
HEALTH
  local -a command=(bash "$U/update.sh" --job job1 --target "$TARGET" --tag new --code-only)
  if [[ $scenario = manual-* ]]; then
    echo '    image: local/fake:previous' > "$S/compose.yaml.before-old"
    command=(bash "$U/rollback.sh" --job job1)
    rm "$U/build/in-use"; rmdir "$U/build"
  fi
  local -a gate_env=()
  case "$scenario" in
    gate-*) gate_env=(CHISABOT_RELEASE_GATE=1 CHISABOT_RELEASE_GATE_ENFORCE=1 CHISABOT_RELEASE_GATE_WINDOW=0 CHISABOT_RELEASE_GATE_INTERVAL=1 CHISABOT_RELEASE_GATE_MIN_SAMPLES=1) ;;
  esac
  env -i PATH="$ROOT/bin:/usr/bin:/bin" TMPDIR="$ROOT" CHISABOT_UPDATER_HOME="$U" \
    CHISABOT_DSH_ROOT="$U/dsh" CANDIDATE="$ROOT/extension" SCENARIO="$scenario" REVISION="$TARGET" \
    ${gate_env[@]+"${gate_env[@]}"} \
    "${command[@]}" > "$U/log" 2>&1 || rc=$?
  if [[ $scenario = manual-* ]]; then [ -e "$U/held" ] || fail 'did not exercise held fence'; fi
  [ "$rc" = "$expected" ] || fail "exit $rc, expected $expected"
  [ "$(tail -n 1 "$U/log")" = "::result:: $result" ] || fail 'wrong final result'
  [ "$(cat "$U/running")" = "local/fake:$service" ] || fail "wrong running image"
  if [ "$marker" = none ]; then
    [ ! -e "$U/dsh/.maintenance" ] || fail 'admission still fenced'
  else
    fence=$(cat "$U/dsh/.maintenance")
    case "$fence" in
      \{*) fence=$(printf '%s' "$fence" | sed -n 's/.*"job":"\([^"]*\)".*/\1/p') ;;
    esac
    [ "$fence" = "$marker" ] || fail 'wrong fence owner'
  fi
  if [ "$scenario" = locked ]; then
    [ -f "$U/build/in-use" ] || fail 'removed the active job build'
  else
    [ ! -e "$U/build" ] || fail 'left build directory behind'
  fi
  if [[ $expected = 2 && $scenario != manual-up || $expected = 130 ]]; then
    [ ! -e "$U/swapped" ] || fail 'swapped before preparation succeeded'
    if [ "$mode" = env ]; then
      if ! grep -Fxq 'CHISABOT_IMAGE=local/fake:old' "$S/.env" || ! grep -Fxq EXTRA=untouched "$S/.env"; then
        fail 'changed environment'
      fi
    else
      grep -Fxq '    image: local/fake:old' "$S/compose.yaml" || fail 'changed compose'
    fi
    [ "$(cat "$S/public/auth-web/login.html")" = 'old login' ] || fail 'changed auth-web before swap'
  fi
  case "$scenario" in
    config|reader|deploy-lock|replaced)
      [ -e "$U/held" ] || fail 'did not exercise held fence' ;;
    generate|invalid|chmod|publish)
      [ -e "$U/held" ] || fail 'did not exercise held fence'
      [ "$(cat "$S/rollback-to-old.sh")" = 'prior rollback' ] || fail 'replaced usable rollback'
      if compgen -G "$S/rollback-to-old.sh.*" >/dev/null; then fail 'leaked partial rollback'; fi ;;
    success|gate-go)
      cmp "$U/image/browser-extension/dist/$ZIP" "$ROOT/extension/$ZIP" || fail 'delivered stale ZIP'
      cmp "$U/image/browser-extension/dist/manifest.json" "$ROOT/extension/manifest.json" || fail 'delivered stale manifest'
      [ ! -e "$U/image/browser-extension/dist/old-only.js" ] || fail 'retained obsolete extension file'
      cmp "$S/public/auth-web/login.html" "$U/source/deploy/public/auth-web/login.html" || fail 'did not sync login.html'
      cmp "$S/public/auth-web/login.css" "$U/source/deploy/public/auth-web/login.css" || fail 'did not sync login.css'
      cmp "$S/public/auth-web/brand/logo.png" "$U/source/deploy/public/auth-web/brand/logo.png" || fail 'did not sync brand asset'
      [ "$(cat "$S/public/auth-web/config.json")" = '{"keep":true}' ] || fail 'overwrote deployment auth-web file'
      backup=""
      for backup_candidate in "$U"/backups/*-job1/config/auth-web; do
        if [ -d "$backup_candidate" ]; then backup=$backup_candidate; break; fi
      done
      if [ -z "$backup" ] || [ "$(cat "$backup/login.html")" != 'old login' ]; then fail 'did not back up old auth-web files'; fi
      if env -i PATH="$ROOT/bin:/usr/bin:/bin" TMPDIR="$ROOT" CHISABOT_UPDATER_HOME="$U" \
        CHISABOT_DSH_ROOT="$U/dsh" SCENARIO="$scenario" FAIL_READER=yes \
        sh "$S/rollback-to-old.sh" >> "$U/log" 2>&1; then fail 'accepted incompatible rollback reader'; fi
      [ ! -e "$U/dsh/.maintenance" ] || fail 'generated rollback left admission paused'
      grep -Fxq '    image: local/fake:new' "$S/compose.yaml" || fail 'generated rollback changed compose before checking reader'
      ;;
    health|up|gate-hold)
      grep -Fxq ROLLBACK_DONE "$U/log" || fail 'rollback did not run'
      [ "$(cat "$S/public/auth-web/login.html")" = 'old login' ] || fail 'did not restore auth-web after rollback'
      [ "$(cat "$S/public/auth-web/config.json")" = '{"keep":true}' ] || fail 'lost deployment auth-web file on rollback'
      ;;
  esac
  if [[ $scenario = gate-* ]]; then
    [ -f "$U/spool/state/release-gate.json" ] || fail 'missing release gate state'
  fi
  printf 'PASS %-12s exit=%s result=%s active=%s fence=%s\n' "$scenario" "$rc" "$result" "$service" "$marker"
}
POSIX_SH=
if command -v dash >/dev/null 2>&1; then
  POSIX_SH='dash'
elif [ -z "$(sh -c 'printf %s "${BASH_VERSION:-}"' 2>/dev/null)" ]; then
  POSIX_SH='sh'
fi

render_rollback() {
  local template=$1 output=$2 updater=$3 compose=$4 public=${5:-}
  sed -e "s#@NEW@#local/fake:new#g" -e "s#@NEW_TAG@#new#g" -e "s#@PREV@#local/fake:old#g" -e "s#@JOB@#job1#g" \
    -e "s#@UPDATER_HOME@#$updater#g" -e "s#@COMPOSE_DIR@#$compose#g" -e "s#@COMPOSE_FILE@#compose.yaml#g" \
    -e "s#@PROJECT@#fixture#g" -e "s#@SERVICE@#app#g" -e "s#@CONTAINER@#fixture#g" \
    -e "s#@LOCAL_URL@#http://127.0.0.1:3001#g" -e "s#@PUBLIC_HEALTH_URL@#$public#g" "$template" > "$output"
}

check_template_syntax() {
  local out="$ROOT/template-syntax.sh"
  render_rollback "$UPDATER/rollback.template.sh" "$out" /opt/chisabot-updater /opt/chisabot "https://public.example.test/login"
  if [ -n "$POSIX_SH" ]; then
    "$POSIX_SH" -n "$out" || { echo "FAIL template-syntax: $POSIX_SH -n rejected rollback template" >&2; exit 1; }
    printf 'PASS %-12s %s -n\n' template-syntax "$POSIX_SH"
  else
    printf 'PASS %-12s skipped (no POSIX sh)\n' template-syntax
  fi
}

check_public_health() {
  local scenario=public-health U="$ROOT/public-health/updater" S="$ROOT/public-health/compose"
  local bin="$ROOT/public-health/bin" log="$ROOT/public-health/curl.log" ca="$ROOT/public-health/ca.pem"
  local shell=${POSIX_SH:-sh} run public_line
  mkdir -p "$U" "$S" "$bin"
  : > "$U/config.env"
  cat > "$U/dsh-release.sh" <<'DSH'
dsh_require_compatible_image() { return 0; }
dsh_enabled() { echo 0; }
dsh_accounts_check() { return 0; }
dsh_prepare_candidate_reader() { return 0; }
dsh_readiness() { return 0; }
dsh_accounts_replace() { return 0; }
dsh_hold_admission() { return 0; }
dsh_wait_idle() { return 0; }
dsh_release_admission() { return 0; }
DSH
  printf '#!/bin/sh\nexit 0\n' > "$bin/docker"
  cat > "$bin/curl" <<'CURL'
#!/bin/sh
printf '%s\n' "$*" >> "$CURL_LOG"
exit 0
CURL
  chmod +x "$bin/docker" "$bin/curl"
  printf 'test ca\n' > "$ca"
  render_rollback "$UPDATER/rollback.template.sh" "$S/rollback-to-old.sh" "$U" "$S" "https://public.example.test/login"
  for run in without-ca with-ca; do
    printf '    image: local/fake:new\n' > "$S/compose.yaml"
    : > "$log"
    if [ "$run" = with-ca ]; then
      env -i PATH="$bin:/usr/bin:/bin" CURL_LOG="$log" CHISABOT_PUBLIC_CA_FILE="$ca" \
        "$shell" "$S/rollback-to-old.sh" > "$ROOT/public-health/$run.log" 2>&1 \
        || { cat "$ROOT/public-health/$run.log" >&2; echo "FAIL $scenario: $run rollback failed" >&2; exit 1; }
    else
      env -i PATH="$bin:/usr/bin:/bin" CURL_LOG="$log" \
        "$shell" "$S/rollback-to-old.sh" > "$ROOT/public-health/$run.log" 2>&1 \
        || { cat "$ROOT/public-health/$run.log" >&2; echo "FAIL $scenario: $run rollback failed" >&2; exit 1; }
    fi
    grep -Fxq ROLLBACK_DONE "$ROOT/public-health/$run.log" || { cat "$ROOT/public-health/$run.log" >&2; echo "FAIL $scenario: $run missing ROLLBACK_DONE" >&2; exit 1; }
    grep -Fq 'http://127.0.0.1:3001/health' "$log" || { cat "$log" >&2; echo "FAIL $scenario: $run skipped local health check" >&2; exit 1; }
    [ "$(grep -Fc 'https://public.example.test/login' "$log")" = 1 ] || { cat "$log" >&2; echo "FAIL $scenario: $run did not run public health check once" >&2; exit 1; }
    public_line=$(grep -F 'https://public.example.test/login' "$log")
    if [ "$run" = with-ca ]; then
      case "$public_line" in
        *"--cacert $ca"*) ;;
        *) cat "$log" >&2; echo "FAIL $scenario: $run omitted --cacert" >&2; exit 1 ;;
      esac
    else
      case "$public_line" in
        *--cacert*) cat "$log" >&2; echo "FAIL $scenario: $run passed --cacert without CA file" >&2; exit 1 ;;
      esac
    fi
  done
  printf 'PASS %-12s %s public health curl\n' "$scenario" "$shell"
}

check_template_syntax
check_public_health
check locked   2 none old failed
check unsigned 2 none old failed
check missing  2 none old failed
check occupied 2 other-job old failed
check replaced 2 other-job old failed
check chown    2 none old failed
for scenario in generate invalid chmod publish deploy-lock config reader; do
  check "$scenario" 2 none old failed
done
check manual-lock 2 none old failed
check manual-reader 2 none old failed
check manual-up 2 job1 old failed
check manual-ok 0 none previous succeeded
check interrupt 130 none old failed env
check up        3 none old rolled_back
check health    3 none old rolled_back env
check rollback  4 job1 new failed
check unhealthy 4 job1 old failed
check gate-go   0 none new succeeded
check gate-hold 3 none old rolled_back
check success   0 none new succeeded
