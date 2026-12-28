#!/bin/bash
# install-updater.sh 与更新验签链路测试：
#  - install-updater.sh --check 能发现已安装目录缺少/改动了 release-gate.sh、verify-release.sh、
#    verify-release.mjs、install-memory-guard.sh；
#  - install.sh --scripts-only 会安装这些脚本；
#  - update.sh 在发布校验失败或 verify-release.sh 缺失时 fail-closed，不备份、不切换；
#  - chisabot-updater.py 在发布清单签名不符时给出 releaseError。
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
DEPLOY=$(cd "$UPDATER/.." && pwd -P)
REPO=$(cd "$DEPLOY/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-install-updater-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-install-updater-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
  rm -rf -- "$ROOT"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() { echo "FAIL $*" >&2; exit 1; }

PY=""
for candidate in python3 python python3.12; do
  if command -v "$candidate" >/dev/null 2>&1 \
    && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' 2>/dev/null; then
    PY=$(command -v "$candidate")
    break
  fi
done

mkdir -p "$ROOT/bin" "$ROOT/units" "$ROOT/compose"
cat > "$ROOT/bin/systemctl" <<'SH'
#!/bin/sh
case "$*" in
  is-active*) echo active ;;
  *) exit 0 ;;
esac
SH
cat > "$ROOT/bin/docker" <<'SH'
#!/bin/sh
exit 1
SH
chmod +x "$ROOT/bin/systemctl" "$ROOT/bin/docker"

INSTALLED_FILES="compose-image.sh dsh-release.sh pg-compat.sh accounts-release.mjs backup-state.mjs backup-config.mjs complete-backup.sh host-monitor.sh host-monitor-state.mjs update.sh request.sh rollback.sh health.sh post-deploy-smoke.sh release-gate.sh smoke.sh deps-fingerprint.sh rollback.template.sh git-askpass.sh magpie.sh verify-release.sh verify-release.mjs chisabot-updater.py Dockerfile.update install.sh chisabot-backup.service chisabot-backup.timer logrotate.chisabot-updater"

setup_installed() {
  local u=$1
  mkdir -p "$u"
  for f in $INSTALLED_FILES; do
    cp "$UPDATER/$f" "$u/$f"
  done
  cp "$DEPLOY/magpie.compose.yaml" "$u/magpie.compose.yaml"
  cp "$REPO/scripts/ops/isolate-sidecar-app.sh" "$u/isolate-sidecar-app.sh"
  cp "$REPO/scripts/ops/monitor-instance.mjs" "$u/monitor-instance.mjs"
  cp "$REPO/scripts/ops/install-memory-guard.sh" "$u/install-memory-guard.sh"
  cp "$DEPLOY/dsh/reader-compatibility.mjs" "$u/reader-compatibility.mjs"
  cp "$DEPLOY/dsh/accounts.mjs" "$u/accounts.mjs"
  printf 'COMPOSE_DIR=%s\nPUBLIC_HEALTH_URL=https://example.test/login\n' "$ROOT/compose" > "$u/config.env"
}

run_check() {
  local u=$1 out=$2 rc=0
  env -i PATH="$ROOT/bin:/usr/bin:/bin" HOME="$ROOT" \
    CHISABOT_UPDATER_HOME="$u" CHISABOT_SYSTEMD_UNIT_DIR="$ROOT/units" \
    sh "$DEPLOY/install-updater.sh" --check > "$out" 2>&1 || rc=$?
  return "$rc"
}

U="$ROOT/installed"
setup_installed "$U"
run_check "$U" "$ROOT/check-ok.log" || { cat "$ROOT/check-ok.log" >&2; fail "baseline --check should be up to date"; }
grep -Fq '已是最新' "$ROOT/check-ok.log" || fail "baseline --check missing up-to-date message"
echo "PASS install-updater-check-up-to-date"

for missing in release-gate.sh verify-release.sh verify-release.mjs install-memory-guard.sh; do
  cp "$U/$missing" "$ROOT/$missing.good"
  rm "$U/$missing"
  rc=0
  run_check "$U" "$ROOT/check-missing.log" || rc=$?
  [ "$rc" = 10 ] || { cat "$ROOT/check-missing.log" >&2; fail "missing $missing: exit $rc expected 10"; }
  grep -Fq "$missing" "$ROOT/check-missing.log" || { cat "$ROOT/check-missing.log" >&2; fail "missing $missing not reported"; }
  cp "$ROOT/$missing.good" "$U/$missing"
  echo "PASS install-updater-detects-missing-$missing"
done

printf '\n# stale\n' >> "$U/verify-release.sh"
rc=0
run_check "$U" "$ROOT/check-stale.log" || rc=$?
[ "$rc" = 10 ] || { cat "$ROOT/check-stale.log" >&2; fail "stale verify-release.sh: exit $rc expected 10"; }
grep -Fq 'verify-release.sh' "$ROOT/check-stale.log" || { cat "$ROOT/check-stale.log" >&2; fail "stale verify-release.sh not reported"; }
cp "$UPDATER/verify-release.sh" "$U/verify-release.sh"
echo "PASS install-updater-detects-stale-verify-release"

if [ -n "$PY" ]; then
  U2="$ROOT/install-scripts"
  mkdir -p "$U2" "$ROOT/install-units" "$ROOT/install-logrotate"
  printf 'COMPOSE_DIR=%s\n' "$ROOT/compose" > "$U2/config.env"
  env -i PATH="$ROOT/bin:/usr/bin:/bin" HOME="$ROOT" \
    CHISABOT_UPDATER_HOME="$U2" CHISABOT_SYSTEMD_UNIT_DIR="$ROOT/install-units" \
    CHISABOT_LOGROTATE_DIR="$ROOT/install-logrotate" CHISABOT_PYTHON="$PY" \
    bash "$UPDATER/install.sh" --scripts-only > "$ROOT/install-scripts.log" 2>&1 \
    || { cat "$ROOT/install-scripts.log" >&2; fail "install.sh --scripts-only failed"; }
  for f in release-gate.sh verify-release.sh verify-release.mjs install-memory-guard.sh; do
    [ -f "$U2/$f" ] || fail "install.sh --scripts-only did not install $f"
  done
  echo "PASS install-scripts-installs-verification-scripts"
fi

# update.sh fail-closed：没有配置任何发布校验信任根时拒绝更新，不备份、不切换。
FAIL_U="$ROOT/fail-closed/updater"
FAIL_COMPOSE="$ROOT/fail-closed/compose"
FAIL_BIN="$ROOT/fail-closed/bin"
mkdir -p "$FAIL_U" "$FAIL_COMPOSE" "$FAIL_BIN"
cp "$UPDATER"/{update.sh,compose-image.sh,pg-compat.sh,dsh-release.sh,verify-release.sh,verify-release.mjs} "$FAIL_U/"
printf '#!/bin/sh\nexit 0\n' > "$FAIL_BIN/flock"
chmod +x "$FAIL_BIN/flock"
printf 'COMPOSE_DIR=%s\nCOMPOSE_FILE=compose.yaml\nCONTAINER=fixture\nPROJECT=fixture\nSERVICE=app\nIMAGE_REPO=local/fake\n' "$FAIL_COMPOSE" > "$FAIL_U/config.env"
printf '    image: local/fake:old\n' > "$FAIL_COMPOSE/compose.yaml"
git init -q --bare "$FAIL_U/mirror.git"
git init -q "$ROOT/fail-closed/work"
git -C "$ROOT/fail-closed/work" config user.email test@example.invalid
git -C "$ROOT/fail-closed/work" config user.name test
printf 'hello\n' > "$ROOT/fail-closed/work/a.txt"
git -C "$ROOT/fail-closed/work" add a.txt
git -C "$ROOT/fail-closed/work" commit -q -m init
TARGET=$(git -C "$ROOT/fail-closed/work" rev-parse HEAD)
git -C "$ROOT/fail-closed/work" push -q "$FAIL_U/mirror.git" HEAD:refs/heads/main

run_update_fail_closed() {
  local log=$1 rc=0
  env -i PATH="$FAIL_BIN:/usr/bin:/bin" HOME="$ROOT" TMPDIR="$ROOT" CHISABOT_UPDATER_HOME="$FAIL_U" \
    bash "$FAIL_U/update.sh" --job job1 --target "$TARGET" --tag new --code-only > "$log" 2>&1 || rc=$?
  [ "$rc" = 2 ] || { cat "$log" >&2; fail "update.sh exit $rc expected 2"; }
  grep -Fq '发布校验未通过' "$log" || { cat "$log" >&2; fail "update.sh missing verification failure message"; }
  [ "$(tail -n 1 "$log")" = '::result:: failed' ] || { cat "$log" >&2; fail "update.sh wrong final result"; }
  [ ! -e "$FAIL_U/backups" ] || fail "update.sh created backups before verification"
  [ ! -e "$FAIL_U/swapped" ] || fail "update.sh swapped before verification"
}

run_update_fail_closed "$ROOT/update-no-trust-root.log"
echo "PASS update-fail-closed-missing-trust-root"

rm "$FAIL_U/verify-release.sh"
run_update_fail_closed "$ROOT/update-missing-verify.log"
echo "PASS update-fail-closed-missing-verify-release"

if [ -n "$PY" ] && command -v node >/dev/null 2>&1 && command -v openssl >/dev/null 2>&1; then
  PY_ROOT="$ROOT/updater-py"
  mkdir -p "$PY_ROOT/releases"
  printf 'COMPOSE_DIR=%s\nCONTAINER=fixture\nGITHUB_FETCH=off\nRELEASE_PUBKEY_FILE=%s\n' "$FAIL_COMPOSE" "$PY_ROOT/release-pubkey.pem" > "$PY_ROOT/config.env"
  git init -q --bare "$PY_ROOT/mirror.git"
  git -C "$ROOT/fail-closed/work" tag -f v1.2.3
  git -C "$ROOT/fail-closed/work" push -q "$PY_ROOT/mirror.git" HEAD:refs/heads/main refs/tags/v1.2.3
  node - "$PY_ROOT" "$TARGET" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [root, commit] = process.argv.slice(2);
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
fs.writeFileSync(`${root}/release-pubkey.pem`, publicKey.export({ format: "pem", type: "spki" }));
const manifest = {
  commit,
  imageDigest: `sha256:${"a".repeat(64)}`,
  publishedAt: "2026-01-01T00:00:00Z",
  tag: "v1.2.3",
  version: "1.2.3",
};
const payload = JSON.stringify(manifest);
const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString("base64");
fs.writeFileSync(
  `${root}/releases/v1.2.3.json`,
  JSON.stringify({ ...manifest, signature }, null, 2),
);
NODE
  "$PY" - "$PY_ROOT" "$UPDATER/chisabot-updater.py" <<'PYEOF'
import json, os, runpy, sys
root, updater_path = sys.argv[1:3]
os.environ["CHISABOT_UPDATER_HOME"] = root
Updater = runpy.run_path(updater_path)["Updater"]
info = Updater().resolve_target()
assert info["releaseError"] is None, info
assert info["releaseVerified"] is True, info
manifest_path = os.path.join(root, "releases", "v1.2.3.json")
with open(manifest_path) as f:
    manifest = json.load(f)
manifest["version"] = "9.9.9"
with open(manifest_path, "w") as f:
    json.dump(manifest, f)
tampered = Updater().resolve_target()
assert tampered["releaseError"], tampered
updater = Updater()
updater.poll_job = lambda: None
updater.busy = lambda: False
updater.lock_held = lambda: False
updater.refresh = lambda: None
updater.snapshot = {"main": tampered["commit"], "releaseError": tampered["releaseError"]}
rejected = []
updater.reject = lambda req, reason: rejected.append(reason)
updater.handle({"id": "req1", "action": "update", "actor": "test"})
assert rejected and u"发布清单校验失败" in rejected[0], rejected
assert updater.child is None, "update must not start when releaseError is set"
print("PASS updater-python-release-manifest-fail-closed")
PYEOF
fi

echo "PASS install-updater and verification fail-closed"
