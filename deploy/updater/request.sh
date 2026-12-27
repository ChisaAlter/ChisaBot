#!/bin/sh
# 在宿主机上排一个更新请求（和 管理后台 → 系统更新 的按钮走同一个队列；docs/online-update.md）。
# 进度、日志、历史都会出现在页面上，也写进 audit.log。手动直接运行 update.sh 的话页面看不到。
#
#   request.sh check                  从 GitHub 拉 main，刷新「待更新提交」
#   request.sh update [--full]        更新到本机镜像 main 的最新提交；依赖变了自动完整构建，--full 强制完整构建
#   request.sh update-exact <sha>     只更新到指定的 main 头，等待该请求成功
#   request.sh update-force           同 update，但解除「回滚后 hold」（确认上次失败是环境性故障时用）
#   request.sh rollback               回滚到上一版
#   request.sh magpie                 更新自托管 Magpie 网关到镜像标签的当前版本（原地重建，失败自动回退）
#   request.sh status                 打印当前任务（步骤、最后几行日志）
#   request.sh smoke                  跑部署后烟雾（含 Local-Caller；不排队更新）
#
# 环境变量 ACTOR=<名字> 写进历史（默认 host:<用户>）。
set -eu
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
REQ="$U/spool/requests"
STATE="$U/spool/state/state.json"
ACTION=${1:-}
MODE=""
PIN=""
[ "${2:-}" = "--full" ] && MODE=full
FORCE=""
case "$ACTION" in
  update-exact)
    ACTION=update
    PIN=${2:?expected full commit}
    case "$PIN" in *[!0-9a-f]*) exit 64 ;; esac
    [ "${#PIN}" = 40 ] || exit 64 ;;
  update-force)
    # 回滚后 hold 的人工解除：确认上次失败是环境性故障时，强制重新部署同一个提交。
    ACTION=update
    FORCE=1 ;;
  check|update|rollback|magpie) ;;
  smoke)
    EXPECT=""
    # shellcheck source=/dev/null
    . "$U/config.env"
    # TAG optional: pass current buildId when known
    if [ -n "${2:-}" ]; then
      bash "$U/post-deploy-smoke.sh" "$2"
    else
      bash "$U/post-deploy-smoke.sh"
    fi
    exit $?
    ;;
  status)
    PY=$(command -v python3 || command -v python2 || echo false)
    "$PY" - "$STATE" <<'PY' 2>/dev/null || cat "$STATE"
from __future__ import print_function
import json, sys
s = json.load(open(sys.argv[1]))
j = s.get("job") or {}
print("current:", (s.get("current") or {}).get("image"), "| behind:", s.get("behind"), "| needs full:", s.get("depsChanged"))
print("job:", j.get("id"), j.get("action"), j.get("mode"), j.get("status"), "step:", j.get("step"), j.get("error") or "")
for line in (j.get("log") or [])[-12:]:
    print("  ", line)
PY
    exit 0 ;;
  *) echo "用法：$0 check | update [--full] | update-exact <sha> | update-force | rollback | magpie | status | smoke" >&2; exit 64 ;;
esac
ID="$ACTION-host-$(date -u +%Y%m%d%H%M%S)-$$"
ACTOR=$(printf %s "${ACTOR:-host:$(id -un)}" | tr -cd "A-Za-z0-9_.:@-" | cut -c1-60)
EXPECT=""
if [ "$ACTION" = update ]; then
  EXPECT=$(git --git-dir="$U/mirror.git" rev-parse refs/heads/main)
  if [ -n "$PIN" ] && [ "$EXPECT" != "$PIN" ]; then
    echo "main 已变更，未提交更新请求。期望 ${PIN}，实际 $EXPECT" >&2
    exit 1
  fi
fi
TMP="$REQ/.$ID.tmp"
printf '{"id":"%s","action":"%s","actor":"%s"%s%s%s}\n' "$ID" "$ACTION" "$ACTOR" \
  "${EXPECT:+,\"expectCommit\":\"$EXPECT\"}" "${MODE:+,\"mode\":\"$MODE\"}" \
  "${FORCE:+,\"forceRedeploy\":true}" > "$TMP"
chown 1002:1002 "$TMP" 2>/dev/null || true
mv "$TMP" "$REQ/$ID.json"
echo "已排队 ${ID}（$ACTION${MODE:+ $MODE}）。看进度：$0 status，或打开 管理后台 → 系统更新"
if [ -n "$PIN" ]; then
  python3 - "$STATE" "$ID" "$PIN" <<'PY'
import json, sys, time
state, request, target = sys.argv[1:]
deadline = time.monotonic() + 1800
while time.monotonic() < deadline:
    try:
        with open(state, encoding="utf-8") as stream:
            history = json.load(stream).get("history", [])
    except FileNotFoundError:
        history = []
    for job in history:
        if job["id"] == request:
            if job["status"] == "succeeded" and job.get("commit") == target:
                sys.exit(0)
            sys.exit(f"{request}: {job['status']} {job.get('error', '')}")
    time.sleep(2)
sys.exit(f"{request}: 未在 30 分钟内确认更新结果")
PY
fi
