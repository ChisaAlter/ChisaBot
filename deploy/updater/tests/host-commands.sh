#!/usr/bin/env bash
# Run the shipped command-line entry points against an isolated queue and mirror.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../.." && pwd -P)
parent=$(cd "${TMPDIR:-/tmp}" && pwd -P)
root=$(mktemp -d "$parent/chisabot-host.XXXXXXXX")
cleanup() {
  for child in $(jobs -pr); do
    kill "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  done
  [[ $root = "$parent"/chisabot-host.???????? && ! -L $root && "$(cd "$root" && pwd -P)" = "$root" ]] || return 1
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
cd "$repo"
mkdir -p "$root"/{bin,spool/requests,spool/state,compose}
export CHISABOT_UPDATER_HOME="$root" CHISABOT_UPDATER_DIR="$root"
export CHISABOT_COMPOSE_DIR="$root/compose" CHISABOT_IMAGE_REPO=local/test
export PATH="$root/bin:$PATH"
git init --bare -q "$root/mirror.git"
export GIT_ALTERNATE_OBJECT_DIRECTORIES
GIT_ALTERNATE_OBJECT_DIRECTORIES=$(git rev-parse --path-format=absolute --git-path objects)
head=$(git rev-parse HEAD)
git --git-dir="$root/mirror.git" update-ref refs/heads/main "$head"

expect_exit() {
  local expected=$1 actual=0
  shift
  "$@" > "$root/output" 2>&1 || actual=$?
  if [[ $expected != "$actual" ]]; then
    cat "$root/output" >&2
    echo "Expected $expected, got $actual: $*" >&2
    exit 1
  fi
}
request=deploy/updater/request.sh
expect_exit 1 sh "$request" update-exact 0000000000000000000000000000000000000000
[[ -z $(ls -A "$root/spool/requests") ]]
for outcome in succeeded rejected; do
  sh "$request" update-exact "$head" > "$root/output" 2>&1 &
  pid=$!
  python3 - "$root" "$head" "$outcome" <<'PY'
import json, pathlib, sys, time
root = pathlib.Path(sys.argv[1]) / "spool"
for _ in range(100):
    path = next((root / "requests").glob("*.json"), None)
    if path:
        break
    time.sleep(.05)
assert path
req = json.loads(path.read_text())
assert req["action"] == "update" and req["expectCommit"] == sys.argv[2]
path.unlink()
history = [{"id":"other-job", "status":"succeeded", "commit":sys.argv[2]},
           {"id":req["id"], "status":sys.argv[3], "commit":sys.argv[2]}]
tmp = root / "state/new"
tmp.write_text(json.dumps({"history":history}))
tmp.replace(root / "state/state.json")
PY
  rc=0
  wait "$pid" || rc=$?
  [[ "$outcome:$rc" = succeeded:0 || "$outcome:$rc" = rejected:1 ]]
done

cat > "$root/bin/docker" <<'SH'
#!/bin/sh
case "$*" in
  'image inspect '*) exit 0 ;;
  'exec '*chisabot_local_threads*) echo 0 ;;
  'exec test-gateway nginx -t'|'exec test-gateway nginx -s reload')
    echo "$*" >> "$CHISABOT_UPDATER_HOME/gateway-commands" ;;
  *State.Health.Status*) cat "$CHISABOT_UPDATER_HOME/live" ;;
  'inspect '*) echo local/test:current ;;
  *) exit 90 ;;
esac
SH
printf '#!/bin/sh\nexit 0\n' > "$root/bin/curl"
chmod +x "$root/bin/"*
printf 'exit 0\n' > "$root/post-deploy-smoke.sh"
cp "$request" "$root/request.sh"
cp deploy/updater/compose-image.sh "$root/"
cutback=(sh scripts/ops/cutback.sh --execute --tag target)
expect_exit 4 "${cutback[@]}"
[[ -z $(ls -A "$root/spool/requests") ]]
printf 'exit 0\n' > "$root/compose/rollback-to-target.sh"
echo 'local/test:other healthy' > "$root/live"
expect_exit 5 "${cutback[@]}"
echo 'local/test:target unhealthy' > "$root/live"
expect_exit 5 "${cutback[@]}"
echo 'local/test:target healthy' > "$root/live"
expect_exit 0 "${cutback[@]}"
grep -Fxq 'CUTBACK_DONE local/test:target' "$root/output"

# Script creation precedes the swap. The newest script need not be the predecessor.
printf 'exit 1\n' > "$root/compose/rollback-to-wrong.sh"
expect_exit 4 sh scripts/ops/cutback.sh
echo '    image: local/test:target' > "$root/compose/compose.yaml.before-current"
expect_exit 0 sh scripts/ops/cutback.sh
grep -Fxq 'target:   local/test:target' "$root/output"
echo 'local/test:missing' > "$root/compose/.image.before-current"
expect_exit 4 sh scripts/ops/cutback.sh

# Exercise the entire serial command with an offline mirror and local queue.
export CHISABOT_DEPLOY_LOCK="$root/deploy.lock" CHISABOT_REPO_OPS="$root"
export CHISABOT_SYNC_NGINX=skip CHISABOT_ISOLATE_SIDECAR=skip
if ! command -v flock >/dev/null; then
  printf '#!/bin/sh\nexit 0\n' > "$root/bin/flock"
  chmod +x "$root/bin/flock"
fi
echo GITHUB_FETCH=off > "$root/config.env"
echo 'old healthy' > "$root/live"
sh scripts/ops/deploy-serial.sh "${head:0:10}" test > "$root/output" 2>&1 &
pid=$!
python3 - "$root" "$head" <<'PY'
import json, os, pathlib, runpy, sys, time
root = pathlib.Path(sys.argv[1])
os.environ["CHISABOT_UPDATER_HOME"] = str(root)
updater = runpy.run_path("deploy/updater/chisabot-updater.py")["Updater"]()
spool = root / "spool"
def take(action):
    for _ in range(200):
        path = next((spool / "requests").glob("*.json"), None)
        if path:
            req = json.loads(path.read_text())
            assert req["action"] == action
            path.unlink()
            return req
        time.sleep(.05)
    raise AssertionError("No request for " + action)
def publish():
    tmp = spool / "state/new"
    tmp.write_text(json.dumps(updater.internal))
    tmp.replace(spool / "state/state.json")
take("check")
updater.internal["source"] = updater.fetch()
assert updater.internal["source"]["kind"] == "mirror"
publish()
job = take("update")
assert job["expectCommit"] == sys.argv[2]
job["targetCommit"] = job["expectCommit"]
updater.add_history(job, "succeeded")
(root / "live").write_text(sys.argv[2] + " healthy\n")
publish()
PY
wait "$pid" || { cat "$root/output"; exit 1; }
grep -Fxq "DEPLOYED $head" "$root/output"

init=docker/s6/scripts/postgres-init.sh
export DATABASE_URL=postgresql://localhost/isolated
expect_exit 0 env EMBEDDED_POSTGRES=off sh "$init"
expect_exit 1 env EMBEDDED_POSTGRES=on sh "$init"
expect_exit 1 env EMBEDDED_POSTGRES=off DATABASE_URL= sh "$init"

export CHISABOT_PUBLIC_DIR="$root/public" ENV_FILE="$root/.env" CHISABOT_GATEWAY=test-gateway
mkdir "$CHISABOT_PUBLIC_DIR"
cp deploy/public/nginx.conf "$CHISABOT_PUBLIC_DIR/"
unset CHISABOT_NGINX_LIVE CHISABOT_NGINX_CONF CHISABOT_DOMAIN CHISABOT_REPO
printf 'CHISABOT_DOMAIN=host.example.test\nCHISABOT_NGINX_CONF=./nginx.generated.conf\n' > "$ENV_FILE"
sync=scripts/ops/sync-nginx.sh
expect_exit 0 sh "$sync" --check-repo
expect_exit 1 sh "$sync" --check
expect_exit 0 sh "$sync" --apply
grep -Fq 'server_name host.example.test;' "$CHISABOT_PUBLIC_DIR/nginx.generated.conf"
cmp deploy/public/nginx.conf "$CHISABOT_PUBLIC_DIR/nginx.conf"
printf 'exec test-gateway nginx -t\nexec test-gateway nginx -s reload\n' | cmp - "$root/gateway-commands"
expect_exit 0 sh "$sync" --check
echo "PASS pinned updates, serial deployment, rollback target, database selection and gateway rendering"
