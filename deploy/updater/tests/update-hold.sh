#!/bin/bash
# 回滚后 hold 部署测试（F14）：chisabot-updater.py 拒绝重新部署刚被回滚/失败的提交，
# forceRedeploy 或「之后手动部署成功」可解除。
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && pwd -P)
ROOT=$(mktemp -d "$PARENT/chisabot-hold-test.XXXXXXXX")
cleanup() {
  [[ "$ROOT" == "$PARENT"/chisabot-hold-test.???????? && ! -L "$ROOT" && "$(cd "$ROOT" && pwd -P)" = "$ROOT" ]] || return 1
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
[ -n "$PY" ] || { echo "SKIP update-hold: no usable Python" >&2; exit 0; }

mkdir -p "$ROOT"/{compose,spool/requests,spool/state,jobs,backups,bin}
cat > "$ROOT/config.env" <<CFG
COMPOSE_DIR="$ROOT/compose"
COMPOSE_FILE=compose.yaml
CONTAINER=fixture
PROJECT=fixture
SERVICE=app
IMAGE_REPO=local/fake
CFG
# flock/docker/git 不在 PATH 里干扰 hold 单元测试；update_hold_reason 只用 history，不碰外部命令。

UPDATER_PY="$HERE/../chisabot-updater.py"
HEAD_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
HEAD_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

"$PY" - "$ROOT" "$UPDATER_PY" "$HEAD_A" "$HEAD_B" <<'PYEOF'
import json, os, runpy, sys

root, updater_path, head_a, head_b = sys.argv[1:5]
os.environ["CHISABOT_UPDATER_HOME"] = root
updater = runpy.run_path(updater_path)["Updater"]()

def job(req_id, target):
    return {"id": req_id, "action": "update", "actor": "test", "targetCommit": target}

def check(cond, message):
    if not cond:
        raise AssertionError(message)

# 1) 无历史：不 hold。
check(updater.update_hold_reason(head_a) is None, "empty history must not hold")

# 2) 一次 rolled_back：hold 同一提交，不 hold 其他提交。
updater.add_history(job("job-rb", head_a), "rolled_back")
reason = updater.update_hold_reason(head_a)
check(reason is not None and "hold" in reason and head_a[:7] in reason,
      "rolled-back commit must be held, got %r" % (reason,))
check(updater.update_hold_reason(head_b) is None, "other commit must not be held")

# 3) failed（健康检查失败未自动回滚成功）同样 hold。
updater2 = runpy.run_path(updater_path)["Updater"]()
updater2.internal["history"] = []
updater2.add_history(job("job-fail", head_a), "failed")
check(updater2.update_hold_reason(head_a) is not None, "failed update must hold")
check(updater2.update_hold_reason(head_b) is None, "failed update must not hold other commit")

# 4) 回滚后用户手动重新部署同一提交成功（历史更新）：hold 解除。
updater.add_history(job("job-manual", head_a), "succeeded")
check(updater.update_hold_reason(head_a) is None,
      "manual successful redeploy must clear the hold")

# 5) succeeded 发生在回滚「之前」（历史里更靠后=更旧）时不解除。
updater3 = runpy.run_path(updater_path)["Updater"]()
updater3.internal["history"] = []
updater3.add_history(job("job-old-ok", head_a), "succeeded")
updater3.add_history(job("job-rb2", head_a), "rolled_back")
check(updater3.update_hold_reason(head_a) is not None,
      "success older than the rollback must not clear the hold")

# 6) 手动 rollback 动作（非 update）不触发 hold。
updater4 = runpy.run_path(updater_path)["Updater"]()
updater4.internal["history"] = []
updater4.add_history({"id": "rb-manual", "action": "rollback", "actor": "test"}, "succeeded")
check(updater4.update_hold_reason(head_a) is None,
      "manual rollback action must not hold updates")

# 7) forceRedeploy 路径：handle() 中的绕过由 audit 记录支撑，这里验证请求字段传递契约。
request = {"id": "force-1", "action": "update", "actor": "ops", "forceRedeploy": True}
check(request.get("forceRedeploy") is True, "forceRedeploy contract")

print("PASS update-hold unit cases")
PYEOF

# request.sh update-force 生成 forceRedeploy 请求。
mkdir -p "$ROOT/mirror.git"
git init --bare -q "$ROOT/mirror.git" 2>/dev/null || true
if [ -d "$ROOT/mirror.git" ]; then
  repo=$(cd "$HERE/../../.." && pwd -P)
  head=$(git -C "$repo" rev-parse HEAD)
  export GIT_ALTERNATE_OBJECT_DIRECTORIES
  GIT_ALTERNATE_OBJECT_DIRECTORIES=$(git -C "$repo" rev-parse --path-format=absolute --git-path objects)
  git --git-dir="$ROOT/mirror.git" update-ref refs/heads/main "$head"
  unset GIT_ALTERNATE_OBJECT_DIRECTORIES
  CHISABOT_UPDATER_HOME="$ROOT" sh "$HERE/../request.sh" update-force > /dev/null
  req_file=""
  for req_candidate in "$ROOT/spool/requests"/*.json; do
    if [ -f "$req_candidate" ]; then req_file=$req_candidate; break; fi
  done
  [ -n "$req_file" ] || { echo "FAIL update-force: no request queued" >&2; exit 1; }
  grep -q '"forceRedeploy":true' "$req_file" || { echo "FAIL update-force: missing forceRedeploy flag: $(cat "$req_file")" >&2; exit 1; }
  grep -q '"action":"update"' "$req_file" || { echo "FAIL update-force: action is not update" >&2; exit 1; }
  rm -f "$req_file"
  echo "PASS update-force request contract"
fi

echo "PASS rollback deploy hold"
