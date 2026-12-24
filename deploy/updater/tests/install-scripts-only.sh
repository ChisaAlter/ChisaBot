#!/bin/bash
# install.sh --scripts-only 测试：替换脚本时也按 CHISABOT_BACKUP_TIMER 启用/禁用 chisabot-backup.timer。
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-install-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-install-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
  rm -rf -- "$ROOT"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

PY=""
for candidate in python3 python python3.12; do
  if command -v "$candidate" >/dev/null 2>&1 \
    && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' 2>/dev/null; then
    PY=$(command -v "$candidate")
    break
  fi
done
[ -n "$PY" ] || { echo "SKIP install-scripts-only: no usable Python" >&2; exit 0; }

mkdir -p "$ROOT/bin"
cat > "$ROOT/bin/systemctl" <<'SH'
#!/bin/sh
echo "$*" >> "$SYSTEMCTL_LOG"
case "$*" in
  *'enable --now chisabot-backup.timer'*) [ "${FAIL_ENABLE:-0}" != 1 ] ;;
  *) exit 0 ;;
esac
SH
chmod +x "$ROOT/bin/systemctl"

run_case() {
  local name=$1 timer=$2 fail=${3:-0} observer=${4:-unset} rc=0
  local U="$ROOT/$name" units="$ROOT/$name-units" log="$ROOT/$name-systemctl.log" out="$ROOT/$name.log"
  mkdir -p "$U" "$units" "$ROOT/$name-logrotate"
  if [ "$timer" = unset ]; then
    printf 'COMPOSE_DIR=/opt/chisabot-zh\n' > "$U/config.env"
  else
    printf 'COMPOSE_DIR=/opt/chisabot-zh\nCHISABOT_BACKUP_TIMER=%s\n' "$timer" > "$U/config.env"
  fi
  if [ "$observer" != unset ]; then
    printf 'CHISABOT_OBSERVER_TIMER=%s\n' "$observer" >> "$U/config.env"
  fi
  : > "$log"
  env -i PATH="$ROOT/bin:/usr/bin:/bin" HOME="$ROOT" PYTHONUTF8=1 \
    CHISABOT_UPDATER_HOME="$U" CHISABOT_SYSTEMD_UNIT_DIR="$units" \
    CHISABOT_LOGROTATE_DIR="$ROOT/$name-logrotate" CHISABOT_PYTHON="$PY" \
    SYSTEMCTL_LOG="$log" FAIL_ENABLE="$fail" \
    bash "$UPDATER/install.sh" --scripts-only > "$out" 2>&1 || rc=$?
  [ "$rc" = 0 ] || { cat "$out" >&2; echo "FAIL $name: exit $rc" >&2; exit 1; }
  [ -f "$units/chisabot-backup.timer" ] || { echo "FAIL $name: timer unit not installed" >&2; exit 1; }
  [ -f "$units/chisabot-backup.service" ] || { echo "FAIL $name: service unit not installed" >&2; exit 1; }
  [ -f "$units/chisabot-observer.timer" ] || { echo "FAIL $name: observer timer unit not installed" >&2; exit 1; }
  [ -f "$units/chisabot-observer.service" ] || { echo "FAIL $name: observer service unit not installed" >&2; exit 1; }
  [ -f "$U/monitor-instance.mjs" ] || { echo "FAIL $name: monitor-instance.mjs not installed" >&2; exit 1; }
  grep -Fq "ExecStart=" "$units/chisabot-observer.service" || { echo "FAIL $name: observer service missing ExecStart" >&2; exit 1; }
  grep -Fq "$U/monitor-instance.mjs" "$units/chisabot-observer.service" || { echo "FAIL $name: observer service path not rendered" >&2; exit 1; }
  grep -Fxq 'daemon-reload' "$log" || { echo "FAIL $name: units changed without daemon-reload" >&2; exit 1; }
}

run_case on on
grep -Fxq 'enable --now chisabot-backup.timer' "$ROOT/on-systemctl.log" || { echo "FAIL on: timer not enabled" >&2; exit 1; }
grep -Fq 'daily full backup timer enabled' "$ROOT/on.log" || { echo "FAIL on: missing enabled message" >&2; exit 1; }
grep -Fxq 'enable --now chisabot-observer.timer' "$ROOT/on-systemctl.log" || { echo "FAIL on: observer timer not enabled by default" >&2; exit 1; }
echo "PASS scripts-only-timer-on"

run_case default unset
grep -Fxq 'enable --now chisabot-backup.timer' "$ROOT/default-systemctl.log" || { echo "FAIL default: timer not enabled by default" >&2; exit 1; }
grep -Fxq 'enable --now chisabot-observer.timer' "$ROOT/default-systemctl.log" || { echo "FAIL default: observer timer not enabled by default" >&2; exit 1; }
echo "PASS scripts-only-timer-default-on"

run_case off off
grep -Fxq 'disable --now chisabot-backup.timer' "$ROOT/off-systemctl.log" || { echo "FAIL off: timer not disabled" >&2; exit 1; }
grep -Fq 'CHISABOT_BACKUP_TIMER=off: daily full backup timer disabled' "$ROOT/off.log" || { echo "FAIL off: missing disabled message" >&2; exit 1; }
echo "PASS scripts-only-timer-off"

run_case observer-off on 0 off
grep -Fxq 'disable --now chisabot-observer.timer' "$ROOT/observer-off-systemctl.log" || { echo "FAIL observer-off: observer timer not disabled" >&2; exit 1; }
grep -Fq 'CHISABOT_OBSERVER_TIMER=off: host observer timer disabled' "$ROOT/observer-off.log" || { echo "FAIL observer-off: missing disabled message" >&2; exit 1; }
echo "PASS scripts-only-observer-timer-off"

run_case fail on 1
grep -Fq 'warning: could not enable chisabot-backup.timer' "$ROOT/fail.log" || { echo "FAIL fail: missing warning" >&2; exit 1; }
echo "PASS scripts-only-timer-warning"
