#!/bin/bash
# 发布后健康门（docs/deploy.md）：在观察窗口内采样健康指标，给出 GO / HOLD / WAIT。
# 默认不阻塞更新流程：update.sh 只在 CHISABOT_RELEASE_GATE=1 时调用；HOLD 时只有
# CHISABOT_RELEASE_GATE_ENFORCE=1 才自动回滚。也可以独立运行做发布后观察：
#   release-gate.sh [--build <buildId>] [--window <秒>] [--interval <秒>] [--min-samples <n>] [--once]
# 退出码：0=GO，1=HOLD，2=WAIT，64=参数或配置错误。
set -uo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
[ ! -f "$U/config.env" ] || . "$U/config.env"
LOCAL_URL=${LOCAL_URL:-http://127.0.0.1:3001}
CONTAINER=${CONTAINER:-chisabot-zh}
COMPOSE_DIR=${COMPOSE_DIR:-/opt/chisabot-zh}
WINDOW=${CHISABOT_RELEASE_GATE_WINDOW:-300}
INTERVAL=${CHISABOT_RELEASE_GATE_INTERVAL:-30}
MIN_SAMPLES=${CHISABOT_RELEASE_GATE_MIN_SAMPLES:-2}
BUILD=""
ONCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --build|--window|--interval|--min-samples)
      [ $# -ge 2 ] || { echo "release-gate: $1 需要一个值" >&2; exit 64; }
      case "$1" in
        --build) BUILD=$2 ;;
        --window) WINDOW=$2 ;;
        --interval) INTERVAL=$2 ;;
        --min-samples) MIN_SAMPLES=$2 ;;
      esac
      shift 2 ;;
    --once) ONCE=1; shift ;;
    *) echo "release-gate: 未知参数 $1" >&2; exit 64 ;;
  esac
done
[[ "$WINDOW" =~ ^[0-9]+$ ]] || { echo "release-gate: --window 必须是非负整数" >&2; exit 64; }
[[ "$INTERVAL" =~ ^[1-9][0-9]*$ ]] || { echo "release-gate: --interval 必须是正整数" >&2; exit 64; }
[[ "$MIN_SAMPLES" =~ ^[1-9][0-9]*$ ]] || { echo "release-gate: --min-samples 必须是正整数" >&2; exit 64; }

LOCAL_CALLER=""
if [ -f "${COMPOSE_DIR}/.env" ]; then
  LOCAL_CALLER=$(grep -E '^[[:space:]]*CHISABOT_GATEWAY_SECRET=' "${COMPOSE_DIR}/.env" | head -1 | sed 's/^[^=]*=//' | tr -d '\r' | sed 's/^["'\'']//;s/["'\'']$//')
fi
HDR_CALLER=()
[ -z "$LOCAL_CALLER" ] || HDR_CALLER=(-H "X-ChisaBot-Local-Caller: ${LOCAL_CALLER}")

TMP=$(mktemp -d "${TMPDIR:-/tmp}/cb-release-gate.XXXXXX") || exit 64
trap 'rm -rf "$TMP"' EXIT

S_HEALTH=unknown
S_RUNNING=unknown
S_RESTARTS=unknown
S_HEALTH_CODE=000
S_VERSION_CODE=000
S_ADMIN_CODE=000
SAMPLE_FAILURES=()

sample() {
  SAMPLE_FAILURES=()
  S_HEALTH=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null) || S_HEALTH=unknown
  S_RUNNING=$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null) || S_RUNNING=unknown
  S_RESTARTS=$(docker inspect -f '{{.RestartCount}}' "$CONTAINER" 2>/dev/null) || S_RESTARTS=unknown
  [ "$S_HEALTH" = healthy ] || SAMPLE_FAILURES+=("container-health:$S_HEALTH")
  [ "$S_RUNNING" = true ] || SAMPLE_FAILURES+=("container-running:$S_RUNNING")
  if ! [[ "$S_RESTARTS" =~ ^[0-9]+$ ]] || [ "$S_RESTARTS" != 0 ]; then
    SAMPLE_FAILURES+=("container-restarts:$S_RESTARTS")
  fi

  S_HEALTH_CODE=$(curl -s -o "$TMP/health.json" -w '%{http_code}' --max-time 10 "$LOCAL_URL/health" 2>/dev/null) || S_HEALTH_CODE=000
  [ "$S_HEALTH_CODE" = 200 ] || SAMPLE_FAILURES+=("health-http:$S_HEALTH_CODE")
  if [ "$S_HEALTH_CODE" = 200 ]; then
    grep -q '"status":"ok"' "$TMP/health.json" 2>/dev/null || SAMPLE_FAILURES+=("health-status")
  fi

  S_VERSION_CODE=$(curl -s -o "$TMP/version.json" -w '%{http_code}' --max-time 10 "$LOCAL_URL/api/version" 2>/dev/null) || S_VERSION_CODE=000
  [ "$S_VERSION_CODE" = 200 ] || SAMPLE_FAILURES+=("version-http:$S_VERSION_CODE")
  if [ "$S_VERSION_CODE" = 200 ]; then
    grep -q '"version"' "$TMP/version.json" 2>/dev/null || SAMPLE_FAILURES+=("version-missing")
    grep -q '"buildId"' "$TMP/version.json" 2>/dev/null || SAMPLE_FAILURES+=("build-missing")
    if [ -n "$BUILD" ]; then
      grep -Fq "\"buildId\":\"$BUILD\"" "$TMP/version.json" 2>/dev/null || SAMPLE_FAILURES+=("build-mismatch")
    fi
  fi

  S_ADMIN_CODE=$(curl -s -o "$TMP/admin-health.json" -w '%{http_code}' --max-time 20 "${HDR_CALLER[@]:0}" "$LOCAL_URL/api/admin/health" 2>/dev/null) || S_ADMIN_CODE=000
  case "$S_ADMIN_CODE" in
    200)
      if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("ok") is True else 1)' "$TMP/admin-health.json" 2>/dev/null \
          || SAMPLE_FAILURES+=("aggregate-not-ok")
      else
        grep -qE '"ok"[[:space:]]*:[[:space:]]*true' "$TMP/admin-health.json" 2>/dev/null \
          || SAMPLE_FAILURES+=("aggregate-not-ok")
      fi ;;
    401|403)
      if [ -n "$LOCAL_CALLER" ]; then SAMPLE_FAILURES+=("aggregate-auth:$S_ADMIN_CODE"); fi ;;
    *) SAMPLE_FAILURES+=("aggregate-http:$S_ADMIN_CODE") ;;
  esac
}

START=$(date +%s)
SAMPLES=0
FAILURES=()
RESULT=""
REASON=""
while :; do
  SAMPLES=$((SAMPLES + 1))
  sample
  echo "[release-gate] sample $SAMPLES: container=$S_HEALTH running=$S_RUNNING restarts=$S_RESTARTS health=$S_HEALTH_CODE version=$S_VERSION_CODE aggregate=$S_ADMIN_CODE"
  if [ "${#SAMPLE_FAILURES[@]}" -gt 0 ]; then
    REASON=$(IFS=,; echo "${SAMPLE_FAILURES[*]}")
    FAILURES+=("$REASON")
    echo "[release-gate] sample $SAMPLES failures: $REASON"
    RESULT=HOLD
    break
  fi
  if [ "$ONCE" = 1 ]; then
    RESULT=WAIT
    REASON="observation-window-incomplete"
    break
  fi
  NOW=$(date +%s)
  ELAPSED=$((NOW - START))
  if [ "$ELAPSED" -ge "$WINDOW" ]; then
    if [ "$SAMPLES" -ge "$MIN_SAMPLES" ]; then
      RESULT=GO
      REASON="healthy-window-complete"
    else
      RESULT=WAIT
      REASON="insufficient-samples:$SAMPLES/$MIN_SAMPLES"
    fi
    break
  fi
  SLEEP=$INTERVAL
  REMAIN=$((WINDOW - ELAPSED))
  [ "$SLEEP" -le "$REMAIN" ] || SLEEP=$REMAIN
  sleep "$SLEEP"
done

FINISHED=$(date +%s)
BUILD_JSON=$(printf '%s' "$BUILD" | tr -d '"\\')
FAILURES_JSON=""
for failure in ${FAILURES[@]+"${FAILURES[@]}"}; do
  FAILURES_JSON="${FAILURES_JSON:+$FAILURES_JSON,}\"$failure\""
done
STATE_DIR="$U/spool/state"
STATE_FILE="$STATE_DIR/release-gate.json"
if mkdir -p "$STATE_DIR" 2>/dev/null; then
  TMP_STATE="$STATE_FILE.new.$$"
  if cat > "$TMP_STATE" <<JSON
{
  "result": "$RESULT",
  "reason": "$REASON",
  "build": "$BUILD_JSON",
  "windowSeconds": $WINDOW,
  "intervalSeconds": $INTERVAL,
  "samples": $SAMPLES,
  "minSamples": $MIN_SAMPLES,
  "startedAt": $START,
  "finishedAt": $FINISHED,
  "signals": {
    "container": "$S_HEALTH",
    "running": "$S_RUNNING",
    "restarts": "$S_RESTARTS",
    "healthHttp": "$S_HEALTH_CODE",
    "versionHttp": "$S_VERSION_CODE",
    "aggregateHttp": "$S_ADMIN_CODE"
  },
  "failures": [$FAILURES_JSON]
}
JSON
  then
    mv -f "$TMP_STATE" "$STATE_FILE" 2>/dev/null || rm -f "$TMP_STATE"
  else
    rm -f "$TMP_STATE"
    echo "[release-gate] warn: 无法写入状态文件 $STATE_FILE" >&2
  fi
else
  echo "[release-gate] warn: 无法创建状态目录 $STATE_DIR" >&2
fi

echo "[release-gate] result: $RESULT ($REASON)"
echo "::gate-reason:: $REASON"
echo "::gate:: $RESULT"
case "$RESULT" in
  GO) exit 0 ;;
  HOLD) exit 1 ;;
  *) exit 2 ;;
esac
