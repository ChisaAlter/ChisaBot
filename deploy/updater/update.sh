#!/bin/bash
# ChisaBot 宿主机更新程序：一次更新（docs/online-update.md）。
#
# 由 chisabot-updater.py 以 root 调用（管理后台 → 系统更新 → 更新 / 一键完整更新）。手动运行请用
# request.sh（走同一个队列，页面上看得到进度和历史）；直接运行本脚本只用于演练：
#   update.sh --job <id> --target <40 位提交> [--full | --code-only] [--dry-run] [--build-only] [--tag <镜像标签>]
#
#   （默认）      自动：依赖 / 底座没变 → 快速更新（只替换代码层）；变了 → 完整构建。
#   --full        强制完整构建（仓库根目录的 Dockerfile 从头构建：装依赖、构建前端、构建镜像）。
#   --code-only   只做快速更新；依赖变了就停下（旧行为）。
#   --dry-run     备份、构建，然后在切换之前停下（不动正在运行的容器）。
#   --build-only  只构建镜像（不备份、不切换），给手动部署用。
#   --tag         镜像标签；默认 auto-<UTC 时间>-<提交前 7 位>。
#
# 步骤（每步打印 "::step:: <key>"，key 与 shared/system-update.ts 的 UPDATE_STEPS / FULL_UPDATE_STEPS 一致）：
#   快速：prepare → deps → backup → frontend → image → swap → health → done
#   完整：prepare → deps → backup → build → load → swap → health → done
# 先打印 "::mode:: code|full"；最后一行一定是 "::result:: succeeded|failed|rolled_back"（被中断时由 trap 写 failed）。
#
# 快速更新：FROM 底座（BASE_IMAGE），只覆盖 app/dist、browser-extension/dist、server/{src,drizzle,scripts}、shared、examples/zh-CN、
# agent-computer/src 和 build-info.json，层数固定（127 层上限）。依赖（bun.lock、package.json）、Dockerfile、docker/
# 有变化时做不了 —— 自动转为完整构建。
# 完整构建：docker buildx 的 docker-container 构建器（chisabot-builder，内存上限 FULL_BUILD_MEMORY，有层缓存），
# 从 ubuntu 起按仓库 Dockerfile 构建，层数约 40；成功上线后它成为新的底座（base.env、base-deps.sha256、
# 依赖树 deps-<标签>/），之后的代码改动又走快速更新。
# 内存紧的机器：构建期间停掉 PROTO_CONTAINERS，结束后（含失败）恢复。
set -uo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
# shellcheck source=/dev/null
. "$U/config.env"
# 完整构建上线后写的底座（覆盖 config.env 里的 BASE_IMAGE / NODE_MODULES_BASE）。
# shellcheck source=/dev/null
[ -f "$U/base.env" ] && . "$U/base.env"
# shellcheck source=compose-image.sh
. "$U/compose-image.sh"
# shellcheck source=pg-compat.sh
. "$U/pg-compat.sh"
# shellcheck source=dsh-release.sh
. "$U/dsh-release.sh"
IMAGE_MODE=$(image_mode)
FULL_BUILD_MEMORY=${FULL_BUILD_MEMORY:-6g}
FULL_BUILDER=${FULL_BUILDER:-chisabot-builder}
# 同时跑的构建步骤数：冷缓存时多个阶段会并行（apt、bun install、vite），一起超过内存上限。
FULL_BUILD_PARALLELISM=${FULL_BUILD_PARALLELISM:-2}
BUILD_CACHE_MAX=${BUILD_CACHE_MAX:-20gb}
KEEP_IMAGES=${KEEP_IMAGES:-5}
KEEP_BACKUPS=${KEEP_BACKUPS:-5}
# A retained alias of the same image is not an independent rollback candidate.
[[ "$KEEP_IMAGES" =~ ^[0-9]+$ ]] && [ "$KEEP_IMAGES" -ge 3 ] || KEEP_IMAGES=3
[[ "$KEEP_BACKUPS" =~ ^[0-9]+$ ]] && [ "$KEEP_BACKUPS" -ge 1 ] || KEEP_BACKUPS=5
BACKUP_NODE=${CHISABOT_DSH_NODE:-node}
BACKUP_STATE_AVAILABLE=1
command -v "$BACKUP_NODE" >/dev/null 2>&1 || BACKUP_STATE_AVAILABLE=0
backup_state() {
  if [ "$BACKUP_STATE_AVAILABLE" = 1 ]; then "$BACKUP_NODE" "$U/backup-state.mjs" "$@"
  else echo '（宿主未安装 Node，保留现有更新备份且跳过自动轮换；完整 DSH 备份需要其既有 Node 运行时）' >&2; fi
}
mv_replace_file() {
  if mv --version >/dev/null 2>&1; then mv -fT "$1" "$2"; else [ ! -d "$2" ] && mv -f "$1" "$2"; fi
}
AUTH_WEB_SYNCED=0
AUTH_WEB_BACKUP=""
sync_auth_web() {
  local src="$B/src/deploy/public/auth-web" dest="$COMPOSE_DIR/public/auth-web" f
  [ -d "$src" ] || return 0
  AUTH_WEB_BACKUP=""
  [ ! -d "$BK/config/auth-web" ] || AUTH_WEB_BACKUP="$BK/config/auth-web"
  mkdir -p "$dest" || return 1
  AUTH_WEB_SYNCED=1
  (cd "$src" && find . -type f -print0) | while IFS= read -r -d '' f; do
    mkdir -p "$dest/$(dirname "$f")" || exit 1
    cp -p "$src/$f" "$dest/$f.new.$$" && chmod 0644 "$dest/$f.new.$$" && mv -f "$dest/$f.new.$$" "$dest/$f" || exit 1
  done
}
# shellcheck disable=SC2317,SC2329  # Invoked indirectly via trap EXIT; shellcheck cannot model trap after exit 0
restore_auth_web() {
  [ "$AUTH_WEB_SYNCED" = 1 ] || return 0
  [ -n "${COMPOSE_DIR:-}" ] || return 1
  local dest="$COMPOSE_DIR/public/auth-web"
  if [ -n "$AUTH_WEB_BACKUP" ] && [ -d "$AUTH_WEB_BACKUP" ]; then
    rm -rf "$dest" && cp -a "$AUTH_WEB_BACKUP" "$dest" || return 1
  else
    rm -rf "$dest" || return 1
  fi
  AUTH_WEB_SYNCED=0
}

JOB="" TARGET="" DRY=0 BUILD_ONLY=0 TAG="" MODE_REQ=auto
while [ $# -gt 0 ]; do
  case "$1" in
    --job) JOB="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --tag) TAG="$2"; shift 2 ;;
    --full) MODE_REQ=full; shift ;;
    --code-only) MODE_REQ=code; shift ;;
    *) echo "未知参数 $1"; exit 64 ;;
  esac
done

RESULT=failed
PROTO_STOPPED=""
DSH_ADMISSION_HELD=0
SWAP_PHASE=preparing
FULL_BUILDER_USED=0
BK=""
BK_STATE=""
AUTH_STOPPED_FOR_BACKUP=0
RB=""
RB_TMP=""
B=""
resume_proto() {
  if [ -n "$PROTO_STOPPED" ]; then
    for c in $PROTO_STOPPED; do docker start "$c" >/dev/null 2>&1 && echo "原型沙箱 $c 已恢复"; done
    PROTO_STOPPED=""
  fi
}
pause_proto() {
  for c in $PROTO_CONTAINERS; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = "true" ]; then
      docker stop "$c" >/dev/null 2>&1 && PROTO_STOPPED="$PROTO_STOPPED $c" && echo "构建期间暂停原型沙箱 $c"
    fi
  done
}
# shellcheck disable=SC2317,SC2329  # Invoked indirectly via trap EXIT; shellcheck cannot model trap after exit 0
finish() {
  if [ "$SWAP_PHASE" = configured ]; then
    restore || echo "::error:: 旧配置恢复失败，正在运行的容器未切换"
  fi
  resume_proto
  if [ "$AUTH_STOPPED_FOR_BACKUP" = 1 ]; then
    docker start "$AUTH_C" >/dev/null 2>&1 || true
    AUTH_STOPPED_FOR_BACKUP=0
  fi
  if [ "$FULL_BUILDER_USED" = 1 ]; then
    docker buildx stop "$FULL_BUILDER" >/dev/null 2>&1 || true
  fi
  if [ "$DSH_ADMISSION_HELD" = 1 ] && [ "$SWAP_PHASE" != switching ]; then
    dsh_release_admission "$JOB" || echo "::error:: DSH 接纳仍暂停，请检查持久卷中的 .maintenance 后恢复"
  elif [ "$DSH_ADMISSION_HELD" = 1 ]; then
    echo "::error:: 应用或账号运行时切换未确认，保留 .maintenance；核对镜像和账号容器后恢复"
  fi
  if [ -n "${BK:-}" ] && [ "$BK_STATE" = pending ] && [ "$SWAP_PHASE" = preparing ]; then
    backup_state fail "$BK" "aborted-before-swap" >/dev/null 2>&1 || true
    backup_state prune "$U/backups" update "$KEEP_BACKUPS" >/dev/null 2>&1 || true
  fi
  [ -z "$RB_TMP" ] || rm -f -- "$RB_TMP"
  if [ "$RESULT" != succeeded ]; then
    restore_auth_web || echo "::error:: 登录页资源恢复失败，请从备份 ${BK:-$U/backups} 手动恢复"
  fi
  if [ -n "$B" ]; then
    [ ! -d "$B" ] || rm -rf "$B"
    [ "$RESULT" = succeeded ] || [ ! -d "$U/deps-$TAG.partial" ] || rm -rf "$U/deps-$TAG.partial"
  fi
  echo "::result:: $RESULT"
}
trap finish EXIT
trap 'echo "::error:: 被中断"; exit 130' INT TERM

step() { echo "::step:: $1"; echo "[$(date '+%H:%M:%S')] $2"; }
fail() { echo "::error:: $*"; exit 2; }
G() { git --git-dir="$U/mirror.git" "$@"; }

case "$JOB" in ''|*[!A-Za-z0-9_-]*) fail "任务 id 无效" ;; esac
case "$TARGET" in *[!0-9a-f]*|'') fail "目标提交无效" ;; esac
[ ${#TARGET} -eq 40 ] || fail "目标提交必须是 40 位"

exec 9>"$U/update.lock" || fail "无法打开更新锁"
flock -n 9 || fail "已经有一个更新或回滚在进行"
START_TS=$(date +%s)
B="$U/build" # Only the lock owner can remove the shared build directory.

# ---------- prepare ----------
step prepare "准备：目标 ${TARGET:0:7}"
G cat-file -e "${TARGET}^{commit}" 2>/dev/null || fail "本机镜像里没有提交 ${TARGET:0:7}"
MAIN=$(G rev-parse refs/heads/main) || fail "本机镜像里没有 main"
if [ "$TARGET" != "$MAIN" ] && ! G merge-base --is-ancestor "$TARGET" "$MAIN"; then
  fail "提交 ${TARGET:0:7} 不在 main 上"
fi
bash "$U/verify-release.sh" "$TARGET" || fail "发布校验未通过：${TARGET:0:7} 未通过签名/清单校验，未备份或切换"
if [ "$BUILD_ONLY" != 1 ]; then
  dsh_require_source_tools "$TARGET" || fail "目标源码不能承载当前 DSH 部署，未备份或切换"
fi
CUR_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$CONTAINER" 2>/dev/null) || fail "找不到正在运行的容器 $CONTAINER"
CUR_TAG=${CUR_IMAGE##*:}
[ -n "$TAG" ] || TAG="auto-$(date -u +%Y%m%d%H%M)-${TARGET:0:7}"
case "$TAG" in *[!A-Za-z0-9._-]*) fail "镜像标签无效" ;; esac
NEW_IMAGE="$IMAGE_REPO:$TAG"
[ "$NEW_IMAGE" != "$CUR_IMAGE" ] || fail "新镜像标签和当前一样"
echo "当前 $CUR_IMAGE → 新 $NEW_IMAGE"
echo "::from:: $CUR_IMAGE"
echo "::to:: $NEW_IMAGE"

# ---------- deps ----------
step deps "检查依赖与底座"
FP=$(bash "$U/deps-fingerprint.sh" "$TARGET") || fail "无法计算依赖指纹"
BASE_FP=$(cat "$U/base-deps.sha256" 2>/dev/null)
MODE=code
WHY=""
if [ "$MODE_REQ" = full ]; then
  MODE=full WHY="手动要求完整构建"
elif [ "$FP" != "$BASE_FP" ]; then
  MODE=full WHY="依赖（bun.lock / package.json）或 Dockerfile / docker/ 有变化"
elif [ -z "${BASE_IMAGE:-}" ] || ! docker image inspect "$BASE_IMAGE" >/dev/null 2>&1; then
  MODE=full WHY="底座镜像 ${BASE_IMAGE:-（未配置）} 不存在"
elif [ ! -d "${NODE_MODULES_BASE:-/nonexistent}" ]; then
  MODE=full WHY="依赖树 ${NODE_MODULES_BASE:-（未配置）} 不存在"
fi
if [ "$MODE" = full ] && [ "$MODE_REQ" = code ]; then
  fail "这次更新需要完整构建（${WHY}），但指定了 --code-only"
fi
echo "::mode:: $MODE"
if [ "$MODE" = full ]; then
  echo "完整构建：$WHY"
  docker buildx version >/dev/null 2>&1 || fail "没有 docker buildx（完整构建需要 Docker 的 buildx 插件）"
  NEED_KB=12000000
else
  echo "依赖未变，底座 ${BASE_IMAGE}：快速更新"
  NEED_KB=2500000
fi
DISK_PATHS="/var/lib/docker $U"
for p in "$U/backups" "${CHISABOT_FULL_BACKUP_DIR:-/opt/chisabot-backups/full}"; do
  while [ ! -e "$p" ] && [ "$p" != / ] && [ "$p" != . ]; do p=$(dirname "$p"); done
  DISK_PATHS="$DISK_PATHS $p"
done
for m in $(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$CONTAINER" 2>/dev/null || true); do
  DISK_PATHS="$DISK_PATHS $m"
done
for disk_path in $DISK_PATHS; do
  [ -e "$disk_path" ] || continue
  AVAIL_KB=$(df -Pk "$disk_path" | awk 'NR==2{print $4}')
  [ "${AVAIL_KB:-0}" -gt "$NEED_KB" ] || fail "磁盘 $disk_path 剩余不足 $((NEED_KB/1000000)) GB（$((AVAIL_KB/1024)) MB），先清理再更新"
done

# ---------- backup ----------
BK=""
BK_STATE=""
if [ "$BUILD_ONLY" = 1 ] || [ "$DRY" = 1 ]; then
  step backup "演练/只构建模式：跳过备份"
else
  step backup "备份数据库与 compose"
  pg_require_compatible_client >/dev/null \
    || fail "PostgreSQL 客户端与服务器版本不兼容：镜像内置 pg_dump 16/17/18，无法备份更高主版本的服务器。升级 ChisaBot 镜像或使用匹配版本的客户端后重试。"
  BK="$U/backups/$(date -u +%Y%m%dT%H%M%SZ)-$JOB"
  mkdir -p "$BK/config" || fail "无法创建更新备份目录"
  chmod 0700 "$BK" "$BK/config" || fail "无法设置更新备份权限"
  backup_state begin "$BK" update || fail "无法登记更新备份"
  BK_STATE=pending
  cp -p "$COMPOSE_DIR/$COMPOSE_FILE" "$BK/compose.yaml" || fail "复制 compose 失败"
  [ ! -f "$COMPOSE_DIR/.env" ] || cp -p "$COMPOSE_DIR/.env" "$BK/config/deploy.env" || fail "复制部署 .env 失败"
  [ ! -f "$COMPOSE_DIR/public/auth/config.json" ] || cp -p "$COMPOSE_DIR/public/auth/config.json" "$BK/config/auth-config.json" || fail "复制认证配置失败"
  [ ! -d "$COMPOSE_DIR/public/auth-web" ] || cp -a "$COMPOSE_DIR/public/auth-web" "$BK/config/auth-web" || fail "复制登录页资源失败"
  for f in nginx.generated.conf nginx.conf; do
    [ ! -f "$COMPOSE_DIR/public/$f" ] || cp -p "$COMPOSE_DIR/public/$f" "$BK/config/$f" || fail "复制网关配置失败"
  done
  [ ! -f "$COMPOSE_DIR/magpie.compose.yaml" ] || cp -p "$COMPOSE_DIR/magpie.compose.yaml" "$BK/config/magpie-compose.yaml" || fail "复制 Magpie compose 失败"
  if [ -n "${MAGPIE_DIR:-}" ] && [ -f "$MAGPIE_DIR/compose.yaml" ]; then
    cp -p "$MAGPIE_DIR/compose.yaml" "$BK/config/magpie-compose.yaml" || fail "复制 Magpie compose 失败"
  fi
  if [ -n "${MAGPIE_DIR:-}" ] && [ -f "$MAGPIE_DIR/private/magpie.env" ]; then
    cp -p "$MAGPIE_DIR/private/magpie.env" "$BK/config/magpie.env" || fail "复制 Magpie 配置失败"
  fi
  CONTAINERS=("$CONTAINER")
  for c in "${CHISABOT_BACKUP_AUTH_CONTAINER:-chisabot-web-auth}" "${CHISABOT_BACKUP_GATEWAY_CONTAINER:-chisabot-public-gateway}"; do
    docker inspect "$c" >/dev/null 2>&1 && CONTAINERS+=("$c")
  done
  docker inspect "${CONTAINERS[@]}" > "$BK/config/containers.json" || fail "记录容器配置失败"
  echo "$CUR_IMAGE" > "$BK/image.txt" || fail "记录旧镜像失败"
  echo "::backup:: $BK"
fi

if ! rm -rf "$B" || ! mkdir -p "$B/src"; then fail "无法准备构建目录"; fi
G archive "$TARGET" | tar -x -C "$B/src" || fail "导出源码失败"
if [ "$BUILD_ONLY" != 1 ] && [ "$DRY" != 1 ] && [ "$(image_mode)" = env ]; then
  # shellcheck source=../pin-resources.sh
  . "$B/src/deploy/pin-resources.sh"
  pin_existing_resources "$COMPOSE_DIR/.env" "$CONTAINER" || fail "无法保留现有部署资源"
fi
VERSION=$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$B/src/package.json" | head -n 1)
BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ "$MODE" = full ]; then
  # ---------- build（完整）----------
  step build "完整构建：安装依赖、构建前端、构建镜像（限内存 ${FULL_BUILD_MEMORY}）"
  # 构建器的设置（内存上限、并行数）变了就重建它（层缓存随之清空）。
  printf '[worker.oci]\n  max-parallelism = %s\n' "$FULL_BUILD_PARALLELISM" > "$U/buildkitd.toml"
  WANT="memory=$FULL_BUILD_MEMORY parallelism=$FULL_BUILD_PARALLELISM"
  if docker buildx inspect "$FULL_BUILDER" >/dev/null 2>&1 && [ "$(cat "$U/.builder-config" 2>/dev/null)" != "$WANT" ]; then
    echo "构建器设置变了（$(cat "$U/.builder-config" 2>/dev/null || echo 旧) → ${WANT}），重建 $FULL_BUILDER"
    docker buildx rm "$FULL_BUILDER" >/dev/null 2>&1 || true
  fi
  if ! docker buildx inspect "$FULL_BUILDER" >/dev/null 2>&1; then
    FULL_BUILDER_USED=1
    docker buildx create --name "$FULL_BUILDER" --driver docker-container --buildkitd-config "$U/buildkitd.toml" \
      --driver-opt "memory=$FULL_BUILD_MEMORY,memory-swap=$FULL_BUILD_MEMORY" --bootstrap >/dev/null 2>&1 \
      || fail "无法创建构建器 $FULL_BUILDER"
    echo "$WANT" > "$U/.builder-config"
    echo "已创建构建器 ${FULL_BUILDER}（内存上限 ${FULL_BUILD_MEMORY}，无 swap；同时最多 $FULL_BUILD_PARALLELISM 步）"
  else
    FULL_BUILDER_USED=1
    docker buildx inspect --bootstrap "$FULL_BUILDER" >/dev/null 2>&1 || fail "构建器 $FULL_BUILDER 启动失败"
  fi
  pause_proto
  BLOG="$U/jobs/$JOB.build.log"
  BARGS=(--builder "$FULL_BUILDER" --progress=plain
    --build-arg "VITE_CHISABOT_BUILD_ID=$TAG" --build-arg "VITE_MAGPIE_MANAGEMENT_URL=${VITE_MAGPIE_MANAGEMENT_URL:-}"
    --build-arg "CHISABOT_VERSION=${VERSION:-0.0.0}" --build-arg "CHISABOT_COMMIT=$TARGET" --build-arg "CHISABOT_BUILD=$TAG"
    --build-arg "CHISABOT_BUILT_AT=$BUILT_AT" --build-arg "CHISABOT_IMAGE=$NEW_IMAGE")
  # 进度：完整日志进 jobs/<任务>.build.log，页面上只显示每一步的开头和结果。
  docker buildx build "${BARGS[@]}" --target chisabot -t "$NEW_IMAGE" --load "$B/src" 2>&1 \
    | tee "$BLOG" | awk '
        # fflush()：Ubuntu 的 awk 是 mawk，管道里会攒到几 KB 才写，页面上的日志就停住不动。
        /^#[0-9]+ \[[^]]+\] / { sub(/^#[0-9]+ /, ""); if (!seen[$0]++) { print substr($0, 1, 160); fflush() } next }
        /^#[0-9]+ (DONE|CACHED|ERROR)/ { next }
        /^#[0-9]+ (exporting to (docker|oci) image format|exporting layers|sending tarball)/ { if (!loading++) { print "::step:: load"; print "导出并导入镜像到 Docker"; fflush() } next }
        /ERROR:|error:|failed to solve/ { print substr($0, 1, 300); fflush() }'
  CODE=${PIPESTATUS[0]}
  if [ "$CODE" != 0 ]; then
    echo "构建日志（最后 25 行，完整的在 ${BLOG}）："
    grep -v '^#[0-9]* \(sha256\|extracting\|transferring\)' "$BLOG" | tail -n 25 | cut -c1-300
    if grep -q 'cannot allocate memory\|ResourceExhausted\|signal: killed\|exit code: 137' "$BLOG"; then
      fail "完整构建内存不够（FULL_BUILD_MEMORY=${FULL_BUILD_MEMORY}）：在 config.env 调大它或调小 FULL_BUILD_PARALLELISM，再点一次"
    fi
    fail "完整构建失败（docker buildx 退出码 ${CODE}）"
  fi
  step load "导入完成，检查镜像"
  docker image inspect "$NEW_IMAGE" >/dev/null 2>&1 || fail "镜像 $NEW_IMAGE 没有导入 Docker"
  [ "$(docker image inspect -f '{{index .Config.Labels "chisabot.commit"}}' "$NEW_IMAGE")" = "$TARGET" ] \
    || fail "新镜像的 chisabot.commit 标签不对"
  # 之后的快速更新用的依赖树（含 vite 等开发依赖）；只用缓存，几秒钟。失败只影响下一次是否还要完整构建。
  rm -rf "$U/deps-$TAG.partial" && mkdir -p "$U/deps-$TAG.partial"
  if docker buildx build "${BARGS[@]}" --target updater-deps --output "type=local,dest=$U/deps-$TAG.partial/out" "$B/src" >>"$BLOG" 2>&1 \
    && tar -xf "$U/deps-$TAG.partial/out/node_modules.tar" -C "$U/deps-$TAG.partial" && rm -rf "$U/deps-$TAG.partial/out" \
    && [ -d "$U/deps-$TAG.partial/node_modules" ]; then
    echo "依赖树已导出（之后的代码更新不必重装依赖）"
  else
    rm -rf "$U/deps-$TAG.partial"
    echo "（依赖树导出失败：下次更新仍会完整构建）"
  fi
  resume_proto
  LAYERS=$(docker image inspect -f '{{len .RootFS.Layers}}' "$NEW_IMAGE")
  [ "$LAYERS" -lt 110 ] || fail "新镜像有 $LAYERS 层，太接近 127 层上限"
  echo "镜像 $NEW_IMAGE 构建完成（$LAYERS 层，$(( $(date +%s) - START_TS )) 秒）"
  echo "::image:: $NEW_IMAGE"
else
  # ---------- frontend（快速）----------
  step frontend "构建前端（限内存 ${BUILD_MEMORY}）"
  cp -al "$NODE_MODULES_BASE" "$B/src/node_modules" || fail "准备 node_modules 失败"
  # 完整构建导出的依赖树里还有各工作区自己的 node_modules（bun 的 isolated 布局），一起硬链接过来。
  NM_ROOT=$(dirname "$NODE_MODULES_BASE")
  if [ -f "$NM_ROOT/.chisabot-deps" ]; then
    (cd "$NM_ROOT" && find . -path ./node_modules -prune -o -name node_modules -type d -print -prune) | while read -r d; do
      mkdir -p "$B/src/$(dirname "$d")" && cp -al "$NM_ROOT/$d" "$B/src/$d"
    done
  fi
  printf '{"version":"%s","commit":"%s","buildId":"%s","builtAt":"%s","image":"%s"}\n' \
    "${VERSION:-0.0.0}" "$TARGET" "$TAG" "$BUILT_AT" "$NEW_IMAGE" > "$B/build-info.json"
  pause_proto
  docker run --rm --memory "$BUILD_MEMORY" --memory-swap "$BUILD_MEMORY" --network none \
    -v "$B/src:/src" -e VITE_CHISABOT_BUILD_ID="$TAG" -e VITE_MAGPIE_MANAGEMENT_URL="${VITE_MAGPIE_MANAGEMENT_URL:-}" \
    --entrypoint sh "$CUR_IMAGE" -c '
cd /src || exit 1
bun browser-extension/scripts/build.mjs || exit 1
bun scripts/generate-app-config.ts || exit 1
# routeTree.gen.ts 由 vite 的 TanStack Router 插件在构建时重新生成。
cd app && rm -rf dist || exit 1
V=node_modules/vite/bin/vite.js
[ -f "$V" ] || V=../$V
NODE_OPTIONS=--max-old-space-size=2800 node "$V" build > /tmp/vite.log 2>&1
code=$?
grep -v "^dist\|^ *dist" /tmp/vite.log | tail -n 12
exit $code
' || fail "前端构建失败"
  resume_proto
  [ -f "$B/src/app/dist/index.html" ] || fail "前端构建没有产出 index.html"
  if [ ! -s "$B/src/browser-extension/dist/chisabot-chrome-extension.zip" ] ||
    [ ! -s "$B/src/browser-extension/dist/manifest.json" ]; then
    fail "浏览器扩展安装包或清单未生成"
  fi
  grep -rqF "$TAG" "$B/src/app/dist/assets" || fail "前端产物里没有构建号 $TAG"
  echo "前端构建完成"

  # ---------- image（快速）----------
  step image "构建镜像 ${NEW_IMAGE}（底座 ${BASE_IMAGE}）"
  C="$B/ctx"
  mkdir -p "$C/app" "$C/server" "$C/examples" "$C/agent-computer"
  cp -a "$B/src/app/dist" "$C/app/dist"
  mkdir -p "$C/browser-extension"
  cp -a "$B/src/browser-extension/dist" "$C/browser-extension/dist" || fail "复制浏览器扩展失败"
  cp -a "$B/src/server/src" "$B/src/server/drizzle" "$B/src/server/scripts" "$C/server/"
  cp -a "$B/src/shared" "$C/shared"
  cp -a "$B/src/examples/zh-CN" "$C/examples/zh-CN"
  cp -a "$B/src/agent-computer/src" "$C/agent-computer/src"
  mkdir -p "$C/pc/src"
  cp -a "$B/src/pc/src/agent-runtime" "$C/pc/src/agent-runtime"
  mkdir -p "$C/runtime/dsh"
  cp -a "$B/src/runtime/dsh/src" "$C/runtime/dsh/src"
  cp -p "$B/src/runtime/dsh/package.json" "$B/src/runtime/dsh/package-lock.json" "$C/runtime/dsh/"
  mkdir -p "$C/deploy"
  cp -a "$B/src/deploy/dsh" "$C/deploy/dsh"
  cp -p "$B/build-info.json" "$C/build-info.json"
  sed -e "s#@BASE_IMAGE@#$BASE_IMAGE#" -e "s#@COMMIT@#$TARGET#g" -e "s#@TAG@#$TAG#g" -e "s#@VERSION@#${VERSION:-0.0.0}#g" \
    "$U/Dockerfile.update" > "$C/Dockerfile" || fail "生成 Dockerfile 失败"
  docker build -q -t "$NEW_IMAGE" "$C" || fail "镜像构建失败"
  LAYERS=$(docker image inspect -f '{{len .RootFS.Layers}}' "$NEW_IMAGE")
  [ "$LAYERS" -lt 120 ] || fail "新镜像有 $LAYERS 层，太接近 127 层上限：需要完整构建（--full）"
  echo "镜像 $NEW_IMAGE 构建完成（$LAYERS 层）"
  echo "::image:: $NEW_IMAGE"
fi

# Reject an incompatible built candidate before admission is paused or a full snapshot is started.
if [ "$BUILD_ONLY" != 1 ]; then
  dsh_require_compatible_image "$NEW_IMAGE" || fail "候选镜像不能读取现有会话，当前服务未切换"
  if [ "$(dsh_enabled || echo 0)" = 1 ]; then
    CURRENT_COMPAT=$(dsh_ops compatibility 2>/dev/null || true)
    CANDIDATE_COMPAT=$(docker run --rm --network none --entrypoint cat "$NEW_IMAGE" /app/deploy/dsh/runtime-compat.json 2>/dev/null || true)
    if [ -n "$CURRENT_COMPAT" ] && [ -n "$CANDIDATE_COMPAT" ] \
      && ! "${CHISABOT_DSH_NODE:-node}" "$U/reader-compatibility.mjs" "$CANDIDATE_COMPAT" "$CURRENT_COMPAT" >/dev/null 2>&1; then
      if [ "${CHISABOT_ALLOW_IRREVERSIBLE_READER_UPGRADE:-0}" != 1 ]; then
        fail "候选版本提升会话读取器要求，旧镜像无法读取新格式，自动回滚不可用。确认已做完整备份后设置 CHISABOT_ALLOW_IRREVERSIBLE_READER_UPGRADE=1 再更新；恢复步骤见 docs/ops/restore-runbook.md"
      fi
      echo "警告：候选版本提升会话读取器要求，自动回滚不可用；已确认继续（恢复见 docs/ops/restore-runbook.md）"
    fi
  fi
fi

if [ "$BUILD_ONLY" = 1 ] || [ "$DRY" = 1 ]; then
  [ "$DRY" = 1 ] && echo "::dry-run:: 在切换前停下；正在运行的仍是 $CUR_IMAGE"
  step "done" "完成（未切换，用时 $(( $(date +%s) - START_TS )) 秒）"
  rm -rf "$B"
  [ -d "$U/deps-$TAG.partial" ] && echo "依赖树留在 $U/deps-$TAG.partial（未启用）"
  RESULT=succeeded
  exit 0
fi

# ---------- drain ----------
# 切换会重启应用容器，正在跑的那一轮会被拦腰截断（2026-10-16「模型老断」：15:37 一次部署打断了用户正在装 Node.js
# 的那一轮，DESIGN.md §89）。构建可能要好几分钟，期间用户又发了消息；所以在真正切换前再等一次：没有正在回答的
# 对话（线程锁）才切。最多等 DRAIN_SECONDS（默认 900 秒），到点还没空就照样切——重启后应用会把被打断的那一轮
# 补完（工具结果 + 说明原因的 RUN_ERROR），聊天里写清楚是服务重启，不会说成模型的错。DRAIN_SECONDS=0 关掉。
DRAIN_SECONDS=${DRAIN_SECONDS:-900}
DSH_ENABLED=$(dsh_enabled) || fail "无法读取 DSH 部署状态"
if [ "$DSH_ENABLED" = 1 ]; then
  dsh_accounts_check || fail "DSH 账号部署配置不完整，保持旧镜像"
  dsh_hold_admission "$JOB" || fail "无法暂停新执行：检查已有 .maintenance 记录"
  DSH_ADMISSION_HELD=1
fi
busy_threads() {
  docker exec "$CONTAINER" sh -c '
    database_url=$(cat /run/s6/container_environment/DATABASE_URL)
    psql "$database_url" -Atc "select (select count(*) from chisabot_local_threads where lock_expires_at > now()) + (select count(*) from chisabot_tool_operations where status = '\''dispatching'\'')"
  '
}
if [ "$DRAIN_SECONDS" -gt 0 ] 2>/dev/null || [ "$DSH_ADMISSION_HELD" = 1 ]; then
  step drain "等正在回答的对话结束再切换（最多 $DRAIN_SECONDS 秒）"
  WAITED=0 RETRIES=0
  while :; do
    N=$(busy_threads) || N=''
    if [ "$DSH_ADMISSION_HELD" = 1 ]; then
      [[ "$N" =~ ^[0-9]+$ ]] || fail "无法读取活动对话，保持旧镜像"
      DSH_BUSY=$(dsh_ops busy) || fail "无法读取 DSH 执行状态，保持旧镜像"
      [[ "$DSH_BUSY" =~ ^[0-9]+$ ]] || fail "DSH 活动数量无效，保持旧镜像"
      N=$((N + DSH_BUSY))
      [ "$N" = 0 ] || [ "$WAITED" -lt "$DRAIN_SECONDS" ] || fail "DSH 执行尚未完成，已取消切换"
    elif ! [[ "$N" =~ ^[0-9]+$ ]]; then
      RETRIES=$((RETRIES + 1))
      [ "$RETRIES" -lt 3 ] || fail "无法读取活动对话，保持旧镜像"
      echo "读不到对话状态，重试（$RETRIES/3）…"
      sleep 5; WAITED=$((WAITED + 5)); continue
    fi
    [ "$N" = 0 ] && { [ "$WAITED" -gt 0 ] && echo "对话都已结束（等了 $WAITED 秒）"; break; }
    [ "$WAITED" -ge "$DRAIN_SECONDS" ] && { echo "注意：等了 $WAITED 秒仍有 $N 个对话在回答，照常切换（重启后会把被打断的那一轮补完）"; break; }
    [ $((WAITED % 60)) = 0 ] && echo "还有 $N 个对话在回答，等它们结束…（已等 $WAITED 秒）"
    sleep 5; WAITED=$((WAITED + 5))
  done
fi

if ! mkdir -p "$BK/cutover" || ! chmod 0700 "$BK/cutover"; then fail "无法建立切换备份目录"; fi
if [ "$DSH_ADMISSION_HELD" = 1 ]; then
  dsh_snapshot "$BK/cutover" || fail "DSH 日志与数据库备份未完成，保持旧镜像"
  for v in profiles workspace; do
    VSRC=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"/$v\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER") || fail "无法读取 $v 卷"
    if [ -z "$VSRC" ] || [ ! -d "$VSRC" ] || ! tar czf "$BK/cutover/$v-volume.tgz" -C "$VSRC" .; then fail "$v 卷备份失败"; fi
  done
  dsh_require_compatible_image "$NEW_IMAGE" || fail "新镜像不能读取现有 DSH 日志，保持旧镜像"
else
  pg_dump_to "$BK/cutover/chisabot.dump" \
    || fail "pg_dump 失败"
  [ -s "$BK/cutover/chisabot.dump" ] || fail "数据库备份是空的"
  for v in profiles workspace; do
    VSRC=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"/$v\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER") || fail "无法读取 $v 卷"
    if [ -z "$VSRC" ] || [ ! -d "$VSRC" ] || ! tar czf "$BK/cutover/$v-volume.tgz" -C "$VSRC" .; then fail "$v 卷备份失败"; fi
  done
fi
AUTH_C="${CHISABOT_BACKUP_AUTH_CONTAINER:-chisabot-web-auth}"
if docker inspect "$AUTH_C" >/dev/null 2>&1; then
  AUTH_WAS_RUNNING=0
  if [ "$(docker inspect -f '{{.State.Running}}' "$AUTH_C" 2>/dev/null || true)" = true ]; then
    AUTH_WAS_RUNNING=1
    docker stop --time 30 "$AUTH_C" >/dev/null || fail "停止认证服务失败"
    AUTH_STOPPED_FOR_BACKUP=1
  fi
  AUTH_DATA=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/auth-data"}}{{.Source}}{{end}}{{end}}' "$AUTH_C" 2>/dev/null || true)
  if [ -z "$AUTH_DATA" ] || [ ! -d "$AUTH_DATA" ] || ! tar czf "$BK/auth-data.tgz" -C "$AUTH_DATA" .; then
    [ "$AUTH_WAS_RUNNING" != 1 ] || docker start "$AUTH_C" >/dev/null 2>&1 || true
    fail "auth-data 备份失败"
  fi
  if [ "$AUTH_WAS_RUNNING" = 1 ]; then
    docker start "$AUTH_C" >/dev/null || fail "启动认证服务失败"
    AUTH_STOPPED_FOR_BACKUP=0
  fi
fi

REQUIRED="compose.yaml,config/containers.json,image.txt,cutover/profiles-volume.tgz,cutover/workspace-volume.tgz"
if [ "$DSH_ADMISSION_HELD" = 1 ] && [ -n "${CHISABOT_DSH_ACCOUNTS_CONFIG:-}" ]; then
  REQUIRED="$REQUIRED,cutover/accounts/chisabot.dump"
elif [ "$DSH_ADMISSION_HELD" = 1 ]; then
  REQUIRED="$REQUIRED,cutover/chisabot.dump,cutover/dsh-volume.tgz"
else
  REQUIRED="$REQUIRED,cutover/chisabot.dump"
fi
if docker inspect "$AUTH_C" >/dev/null 2>&1; then REQUIRED="$REQUIRED,auth-data.tgz"; fi
backup_state complete "$BK" --require "$REQUIRED" || fail "更新备份不完整，保持旧镜像"
BK_STATE=complete

# ---------- swap ----------
step swap "切换到 $NEW_IMAGE"
# 网关从 $COMPOSE_DIR/public/auth-web 直接提供登录页等静态资源：同步新提交里的仓库文件，部署特有文件保留不动。
sync_auth_web || fail "同步登录页资源失败"
RB="$COMPOSE_DIR/rollback-to-$CUR_TAG.sh"
RB_TMP=$(mktemp "$RB.XXXXXX") || fail "无法创建回滚脚本"
if ! sed -e "s#@NEW@#$NEW_IMAGE#g" -e "s#@NEW_TAG@#$TAG#g" -e "s#@PREV@#$CUR_IMAGE#g" -e "s#@JOB@#$JOB#g" \
  -e "s#@UPDATER_HOME@#$U#g" \
  -e "s#@COMPOSE_DIR@#$COMPOSE_DIR#g" -e "s#@COMPOSE_FILE@#$COMPOSE_FILE#g" -e "s#@PROJECT@#$PROJECT#g" \
  -e "s#@SERVICE@#$SERVICE#g" -e "s#@CONTAINER@#$CONTAINER#g" \
  -e "s#@LOCAL_URL@#${LOCAL_URL:-http://127.0.0.1:3001}#g" -e "s#@PUBLIC_HEALTH_URL@#${PUBLIC_HEALTH_URL:-}#g" "$U/rollback.template.sh" > "$RB_TMP" \
  || [ ! -s "$RB_TMP" ] || ! sh -n "$RB_TMP" || ! chmod 755 "$RB_TMP" || ! mv_replace_file "$RB_TMP" "$RB"; then
  fail "写回滚脚本失败"
fi
RB_TMP=""
echo "回滚脚本 $RB"
echo "::rollback:: $RB"
swap_image() {
  local -a RECREATE=()
  local DRIFT
  flock -w 60 8 || fail "拿不到 $COMPOSE_DIR/.deploy.lock"
  if [ "$IMAGE_MODE" = env ]; then
    printf '%s\n' "$CUR_IMAGE" > ".image.before-$TAG" || fail "保存旧镜像信息失败"
    # 仓库自带的 compose.yaml 不改，镜像写进同目录 .env 的 CHISABOT_IMAGE。
    # shellcheck disable=SC2317,SC2329  # Invoked by finish() on swap failure
    restore() { set_image "$CUR_IMAGE"; }
  else
    cp -p "$COMPOSE_FILE" "$COMPOSE_FILE.before-$TAG" || fail "保存旧 compose 失败"
    # shellcheck disable=SC2317,SC2329  # Invoked by finish() on swap failure
    restore() { cp -p "$COMPOSE_FILE.before-$TAG" "$COMPOSE_FILE"; }
  fi
  # EXIT also restores the prior config on INT/TERM while the deploy lock is held.
  SWAP_PHASE=configured
  set_image "$NEW_IMAGE" || fail "无法写入新镜像配置"
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" config --quiet || fail "新镜像配置校验失败"
  # CB-100：默认网络（名字 / 子网）和正在运行的容器不一致时强制重建，否则 up 会失败或把容器留在旧网络上。
  if DRIFT=$(compose_network_drift); then
    echo "网络配置变了（${DRIFT}）：使用 --force-recreate"
    RECREATE=(--force-recreate)
  fi
  dsh_prepare_candidate_reader "$NEW_IMAGE" || fail "无法持久保存候选读取器要求，未启动候选"
  # Set in the parent shell, immediately before the first command that can change running containers.
  SWAP_PHASE=switching
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d --no-deps --pull never "${RECREATE[@]:0}" --wait --wait-timeout 240 "$SERVICE" || return 10
  if [ "$DSH_ENABLED" = 1 ]; then dsh_accounts_replace "$NEW_IMAGE" || return 11; fi
  return 0
}
pushd "$COMPOSE_DIR" >/dev/null || fail "无法打开 compose 目录"
swap_image 8>.deploy.lock
SWAP=$?
popd >/dev/null || fail "无法返回更新目录"
[ "$SWAP_PHASE" = switching ] || fail "尚未启动候选容器"

# ---------- health ----------
step health "健康检查"
OK=0
if [ "$SWAP" = 0 ] && bash "$U/health.sh" "$NEW_IMAGE" "$TAG"; then
  OK=1
fi
if [ "$OK" != 1 ]; then
  if [ "$SWAP" = 11 ]; then
    echo "::error:: DSH 账号运行时替换失败（退出码 ${SWAP}，非健康检查失败）；仅在 $CUR_IMAGE 满足持久读取器要求时回滚"
  elif [ "$SWAP" != 0 ]; then
    echo "::error:: 新版本容器切换失败（退出码 ${SWAP}，未进入健康检查）；仅在 $CUR_IMAGE 满足持久读取器要求时回滚"
  else
    echo "::error:: 新版本健康检查没通过；仅在 $CUR_IMAGE 满足持久读取器要求时回滚"
  fi
  docker logs --tail 15 "$CONTAINER" 2>&1 | cut -c1-240 | sed 's/^/  容器日志 | /'
  if sh "$RB" && bash "$U/health.sh" "$CUR_IMAGE" ""; then
    SWAP_PHASE=healthy
    echo "已回滚到 $CUR_IMAGE"
    RESULT=rolled_back
    exit 3
  fi
  echo "::error:: 自动回滚被兼容门槛阻止或未恢复健康；保持接纳暂停，使用兼容当前读取器的镜像恢复（回滚脚本 ${RB}，备份 ${BK:-无}）"
  exit 4
fi

# ---------- release gate（可选，默认关闭且不阻塞） ----------
if [ "${CHISABOT_RELEASE_GATE:-0}" = 1 ]; then
  if [ -f "$U/release-gate.sh" ]; then
    echo "[$(date '+%H:%M:%S')] 发布后健康观察（${CHISABOT_RELEASE_GATE_WINDOW:-300} 秒）"
    GATE_LOG="$U/jobs/$JOB.gate.log"
    bash "$U/release-gate.sh" --build "$TAG" 2>&1 | tee "$GATE_LOG" | sed 's/^/发布健康门 | /'
    GATE_RC=${PIPESTATUS[0]}
    GATE_RESULT=$(sed -n 's/^::gate:: //p' "$GATE_LOG" | tail -n 1)
    if [ "$GATE_RESULT" = HOLD ] && [ "${CHISABOT_RELEASE_GATE_ENFORCE:-0}" = 1 ]; then
      echo "::error:: 发布后健康门 HOLD（退出码 ${GATE_RC}）；回滚到 $CUR_IMAGE"
      if sh "$RB" && bash "$U/health.sh" "$CUR_IMAGE" ""; then
        SWAP_PHASE=healthy
        echo "已回滚到 $CUR_IMAGE"
        RESULT=rolled_back
        exit 3
      fi
      echo "::error:: 自动回滚被兼容门槛阻止或未恢复健康；保持接纳暂停，使用兼容当前读取器的镜像恢复（回滚脚本 ${RB}，备份 ${BK:-无}）"
      exit 4
    fi
    if [ "$GATE_RESULT" != GO ]; then
      echo "发布后健康门结果 ${GATE_RESULT:-未知}（非阻塞；设置 CHISABOT_RELEASE_GATE_ENFORCE=1 可在 HOLD 时自动回滚）"
    fi
  else
    echo "警告：CHISABOT_RELEASE_GATE=1 但 $U/release-gate.sh 未安装，跳过发布后健康观察"
  fi
fi

if [ -f "$U/isolate-sidecar-app.sh" ]; then
  CHISABOT_APP_CONTAINER="$CONTAINER" sh "$U/isolate-sidecar-app.sh" --apply \
    || echo "警告：侧车隔离规则重刷失败，请手动执行 sh $U/isolate-sidecar-app.sh --apply" >&2
fi

SWAP_PHASE=healthy

# ---------- done ----------
if [ "$MODE" = full ]; then
  # 新镜像成为之后快速更新的底座。
  if [ -d "$U/deps-$TAG.partial/node_modules" ]; then
    touch "$U/deps-$TAG.partial/.chisabot-deps"
    rm -rf "$U/deps-$TAG" && mv "$U/deps-$TAG.partial" "$U/deps-$TAG"
    {
      echo "# 由 update.sh 在完整构建 $TAG 上线后写入（docs/online-update.md）；覆盖 config.env 的同名项。"
      echo "BASE_IMAGE=$NEW_IMAGE"
      echo "NODE_MODULES_BASE=$U/deps-$TAG/node_modules"
      echo "BASE_COMMIT=$TARGET"
    } > "$U/base.env.tmp" && mv "$U/base.env.tmp" "$U/base.env"
    echo "$FP" > "$U/base-deps.sha256.tmp" && mv "$U/base-deps.sha256.tmp" "$U/base-deps.sha256"
    BASE_IMAGE=$NEW_IMAGE
    echo "新底座 ${NEW_IMAGE}（之后依赖不变的更新走快速更新）"
    # 只留现在和上一份依赖树。
    find "$U" -mindepth 1 -maxdepth 1 -type d -name 'deps-*' ! -name '*.partial' -printf '%T@ %p\n' 2>/dev/null \
      | sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r rm -rf
  else
    echo "（没有依赖树，底座不变；下次更新仍会完整构建）"
  fi
  docker buildx prune --builder "$FULL_BUILDER" -f --max-used-space "$BUILD_CACHE_MAX" >/dev/null 2>&1 \
    || docker buildx prune --builder "$FULL_BUILDER" -f --keep-storage "$BUILD_CACHE_MAX" >/dev/null 2>&1 || true
  docker buildx stop "$FULL_BUILDER" >/dev/null 2>&1 || true
  FULL_BUILDER_USED=0
fi
# 更新程序自己也跟着升级（新提交里的 deploy/updater/）：只换脚本，守护进程空闲时自动重新加载。失败不影响这次更新。
if [ -f "$B/src/deploy/updater/install.sh" ]; then
  if bash "$B/src/deploy/updater/install.sh" --scripts-only 2>&1 | sed 's/^/更新程序 | /'; then :; fi
fi
# deploy/start.sh 部署的（env 模式）：仓库检出没有本地改动、能快进时快进到这次的提交，和正在运行的版本保持一致
# （下次手动 start.sh 用的 compose.yaml 也是新的）。归 root 的检出才动，失败只记一行。
REPO_DIR=$(dirname "$COMPOSE_DIR")
if [ "$IMAGE_MODE" = env ] && [ -d "$REPO_DIR/.git" ] && [ "$(stat -c %u "$REPO_DIR" 2>/dev/null || stat -f %u "$REPO_DIR")" = 0 ]; then
  if [ -z "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ] \
    && git -C "$REPO_DIR" fetch -q "$U/mirror.git" "$TARGET" 2>/dev/null \
    && git -C "$REPO_DIR" merge -q --ff-only "$TARGET" >/dev/null 2>&1; then
    echo "仓库 $REPO_DIR 已快进到 ${TARGET:0:7}"
  else
    echo "（仓库 $REPO_DIR 有本地改动或不能快进，没有同步；需要时手动 git pull）"
  fi
fi
step "done" "完成：$NEW_IMAGE 已上线（用时 $(( $(date +%s) - START_TS )) 秒）"
echo "::duration:: $(( $(date +%s) - START_TS ))"
rm -rf "$B"
# 只保留最近 KEEP_IMAGES 个一键更新镜像；不动正在用的、上一版（回滚目标）、底座和手动发布的 glass-* 等。
docker images --format '{{.Repository}}:{{.Tag}} {{.CreatedAt}}' "$IMAGE_REPO" | awk '$1 ~ /:auto-/' | sort -k2 -r | awk '{print $1}' \
  | {
  retained_ids=""
  retained_count=0
  while read -r img; do
    image_id=$(docker image inspect -f '{{.Id}}' "$img" 2>/dev/null) || continue
    case " $retained_ids " in *" $image_id "*) continue ;; esac
    if [ "$retained_count" -lt "$KEEP_IMAGES" ]; then
      retained_ids="${retained_ids:+$retained_ids }$image_id"
      retained_count=$((retained_count + 1))
      continue
    fi
    if [ "$img" != "$NEW_IMAGE" ] && [ "$img" != "$CUR_IMAGE" ] && [ "$img" != "${BASE_IMAGE:-}" ] && docker rmi "$img" >/dev/null 2>&1; then
      echo "清理旧镜像 $img"
    fi
  done
}
backup_state prune "$U/backups" update "$KEEP_BACKUPS" \
  || echo '（备份保留检查未通过，未清理未知或受保护目录）' >&2
# Keep updater job logs bounded and rotate the append-only audit log.
find "$U/jobs" -maxdepth 1 -type f -name '*.log' -mtime +30 -delete 2>/dev/null || true
# shellcheck disable=SC2012  # Job log names come from validated job ids ([A-Za-z0-9_-]), so ls parsing is safe
ls -1t "$U/jobs"/*.log 2>/dev/null | tail -n +51 | xargs -r rm -f -- 2>/dev/null || true
if [ -f "$U/audit.log" ]; then
  AUDIT_KB=$(du -k "$U/audit.log" 2>/dev/null | awk '{print $1}')
  if [ "${AUDIT_KB:-0}" -gt 10240 ]; then
    mv -f "$U/audit.log" "$U/audit.log.1" 2>/dev/null || true
    : > "$U/audit.log"
  fi
fi
docker image prune -f >/dev/null 2>&1
RESULT=succeeded
exit 0
