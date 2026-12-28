#!/bin/bash
# 管理后台 → 系统更新 → 回滚到上一版（docs/online-update.md）。
# 「上一版」= 当前镜像上线前的 compose（compose.yaml.before-<当前标签>，手动发布和一键更新都会留下它）。
# 用法：rollback.sh --job <id>
set -uo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
. "$U/config.env"
# shellcheck source=compose-image.sh
. "$U/compose-image.sh"
# shellcheck source=dsh-release.sh
. "$U/dsh-release.sh"
JOB=""
[ "${1:-}" = "--job" ] && JOB="${2:-}"
RESULT=failed
DSH_ADMISSION_HELD=0
SWAP_PHASE=preparing
# shellcheck disable=SC2317,SC2329  # Invoked indirectly via trap EXIT; shellcheck cannot model trap after exit 0
finish() {
  if [ "$SWAP_PHASE" = configured ]; then
    restore || echo "::error:: 旧配置恢复失败，正在运行的容器未切换"
  fi
  if [ "$DSH_ADMISSION_HELD" = 1 ] && [ "$SWAP_PHASE" != switching ]; then
    dsh_release_admission "$JOB" || echo "::error:: DSH 接纳仍暂停，请检查 .maintenance 后恢复"
  elif [ "$DSH_ADMISSION_HELD" = 1 ]; then
    echo "::error:: 回滚尚未确认应用和账号容器就绪，保留 .maintenance"
  fi
  echo "::result:: $RESULT"
}
trap finish EXIT
trap 'echo "::error:: 被中断"; exit 130' INT TERM
step() { echo "::step:: $1"; echo "[$(date '+%H:%M:%S')] $2"; }
fail() { echo "::error:: $*"; exit 2; }
case "$JOB" in ''|*[!A-Za-z0-9_-]*) fail "任务 id 无效" ;; esac
exec 9>"$U/update.lock" || fail "无法打开更新锁"
flock -n 9 || fail "已经有一个更新或回滚在进行"

step prepare "准备回滚"
CUR_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$CONTAINER" 2>/dev/null) || fail "找不到容器 $CONTAINER"
CUR_TAG=${CUR_IMAGE##*:}
BEFORE="$COMPOSE_DIR/$COMPOSE_FILE.before-$CUR_TAG"
PREV=$(previous_image "$CUR_TAG")
[ -n "$PREV" ] || fail "没有 $CUR_TAG 上线前的记录（compose.before / .image.before），无法确定上一版"
docker image inspect "$PREV" >/dev/null 2>&1 || fail "上一版镜像 $PREV 已经不在了"
echo "::from:: $CUR_IMAGE"
echo "::to:: $PREV"
echo "$CUR_IMAGE → $PREV"
dsh_require_compatible_image "$PREV" || fail "上一版不支持现有 DSH 历史，未切换"
DSH_ENABLED=$(dsh_enabled) || fail "无法读取 DSH 部署状态"
if [ "$DSH_ENABLED" = 1 ]; then
  dsh_accounts_check || fail "DSH 账号部署配置不完整，未切换"
  dsh_hold_admission "$JOB" || fail "无法暂停新的执行，未切换"
  DSH_ADMISSION_HELD=1
  dsh_wait_idle || fail "DSH 执行未结束，未切换"
fi

step swap "切换到 $PREV"
rollback_image() {
  local -a RECREATE=()
  local DRIFT
  flock -w 60 8 || fail "拿不到 $COMPOSE_DIR/.deploy.lock"
  dsh_require_compatible_image "$PREV" || fail "上一版不兼容，未切换"
  if [ "$(image_mode)" = env ]; then
    # shellcheck disable=SC2317,SC2329  # Invoked by finish() on swap failure
    restore() { set_image "$CUR_IMAGE"; }
    SWAP_PHASE=configured
    set_image "$PREV" || fail "无法写入回滚镜像配置"
  else
    ORIGINAL="$COMPOSE_FILE.rolledback-$CUR_TAG-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -p "$COMPOSE_FILE" "$ORIGINAL" || fail "保存当前 compose 失败"
    # shellcheck disable=SC2317,SC2329  # Invoked by finish() on swap failure
    restore() { cp -p "$ORIGINAL" "$COMPOSE_FILE"; }
    SWAP_PHASE=configured
    if ! cp -p "$BEFORE" "$COMPOSE_FILE" || ! grep -q "image: $PREV\$" "$COMPOSE_FILE"; then
      fail "无法写入回滚配置"
    fi
  fi
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" config --quiet || fail "回滚配置校验失败"
  if DRIFT=$(compose_network_drift); then
    echo "网络配置变了（${DRIFT}）：使用 --force-recreate"
    RECREATE=(--force-recreate)
  fi
  dsh_prepare_candidate_reader "$PREV" || fail "无法保存回滚读取器要求，未切换"
  SWAP_PHASE=switching
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d --no-deps --pull never "${RECREATE[@]:0}" --wait --wait-timeout 180 "$SERVICE" || fail "回滚容器启动失败"
  if [ "$DSH_ENABLED" = 1 ]; then dsh_accounts_replace "$PREV" || fail "回滚账号运行时失败"; fi
}
pushd "$COMPOSE_DIR" >/dev/null || fail "无法打开 compose 目录"
rollback_image 8>.deploy.lock || fail "无法打开部署锁"
popd >/dev/null || fail "无法返回更新目录"

step health "健康检查"
bash "$U/health.sh" "$PREV" "" || fail "回滚后健康检查没通过"
if [ -f "$U/isolate-sidecar-app.sh" ]; then
  CHISABOT_APP_CONTAINER="$CONTAINER" sh "$U/isolate-sidecar-app.sh" --apply \
    || echo "警告：回滚后侧车隔离规则重刷失败，请手动执行 sh $U/isolate-sidecar-app.sh --apply" >&2
fi
SWAP_PHASE=healthy
step "done" "已回滚到 $PREV"
RESULT=succeeded
exit 0
