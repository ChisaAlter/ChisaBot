#!/bin/sh
# 并行开发时的串行部署（在部署宿主机上以 root 运行）：
#   sh deploy-serial.sh <期望的 main 提交前缀> [WHO]
# - flock /run/cb-deploy.lock：同一时间只一个人 / worker 部署（拿不到锁就排队，最多 40 分钟）
# - 等 updater 没有在跑的任务、没有排队的请求、线程锁 = 0
# - request.sh check → 确认 main 头与期望提交一致 → request.sh update-exact → 核对镜像
# - 退出码 0 表示期望提交已上线且容器健康
# 说明见 docs/deploy.md。只走 updater 队列，从不直接调用 update.sh。
set -u
WANT=${1:?commit prefix}; WHO=${2:-hark-worker}
case "$WANT" in *[!0-9a-fA-F]*) echo "Invalid commit prefix" >&2; exit 2 ;; esac
U=${CHISABOT_UPDATER_HOME:-${CHISABOT_UPDATER_DIR:-/opt/chisabot-updater}}
APP=${CHISABOT_APP_CONTAINER:-chisabot-zh}
exec 9>"${CHISABOT_DEPLOY_LOCK:-/run/cb-deploy.lock}"
flock -w 2400 9 || { echo "DEPLOY-LOCK TIMEOUT"; exit 3; }
echo "[$(date -u +%T)] lock held by $WHO for $WANT"
st() { python3 -c 'import json,sys;print((json.load(open(sys.argv[1])).get("job") or {}).get("status") or "")' "$U/spool/state/state.json" 2>/dev/null; }
busy() { s=$(st); [ "$s" = running ] || [ "$s" = queued ] || ls "$U"/spool/requests/*.json >/dev/null 2>&1; }
locks() {
  docker exec "$APP" sh -c '
    database_url=$(cat /run/s6/container_environment/DATABASE_URL)
    psql "$database_url" -Atc "select count(*) from chisabot_local_threads where lock_expires_at > now()"
  '
}
for _ in $(seq 1 240); do busy || break; sleep 10; done
if busy; then echo "UPDATER BUSY TIMEOUT" >&2; exit 3; fi

# Wave 10 §1.1：静默排空握手（POST /api/internal/quiesce），
# 拒接新回合进入并等待在途 runningTurns === 0（带上限超时；旧版本无此端点时优雅降级）。
# 默认不在 check / 构建前提前触发（CHISABOT_SERIAL_PRE_QUIESCE=0），
# 避免长构建或前置校验失败让旧容器提前拒接；停机排空与 .maintenance 门控统一由 update.sh 在 swap 前一刻执行。
quiesce_app() {
  q_timeout=${CHISABOT_QUIESCE_TIMEOUT_S:-120}
  q_url=${CHISABOT_INTERNAL_URL:-http://127.0.0.1:3001}
  q_strict=${CHISABOT_QUIESCE_STRICT:-0}
  q_is_strict=0
  if [ "$q_strict" = 1 ] || [ "$q_strict" = true ]; then
    q_is_strict=1
  fi

  case "$q_timeout" in
    ''|*[!0-9]*)
      echo "[$(date -u +%T)] quiesce error: CHISABOT_QUIESCE_TIMEOUT_S must be an integer in [0,600]"
      [ "$q_is_strict" = 1 ] && return 1
      q_timeout=120
      ;;
    *)
      if [ "$q_timeout" -gt 600 ]; then
        echo "[$(date -u +%T)] quiesce error: CHISABOT_QUIESCE_TIMEOUT_S=$q_timeout exceeds 600s limit"
        [ "$q_is_strict" = 1 ] && return 1
        q_timeout=600
      fi
      ;;
  esac

  case "$q_url" in
    http://*|https://*) ;;
    *)
      echo "[$(date -u +%T)] quiesce error: invalid CHISABOT_INTERNAL_URL"
      [ "$q_is_strict" = 1 ] && return 1
      return 0
      ;;
  esac

  q_token=${CHISABOT_INTERNAL_TOKEN:-${CHISABOT_QUIESCE_TOKEN:-}}
  if [ -z "$q_token" ]; then
    q_token=$(docker exec "$APP" sh -c 'cat /run/s6/container_environment/CHISABOT_INTERNAL_TOKEN 2>/dev/null || cat /run/s6/container_environment/CHISABOT_QUIESCE_TOKEN 2>/dev/null' 2>/dev/null || true)
  fi
  if [ -z "$q_token" ]; then
    if [ "$q_is_strict" = 1 ]; then
      echo "[$(date -u +%T)] quiesce failed in strict mode: no CHISABOT_INTERNAL_TOKEN configured"
      return 1
    fi
    echo "[$(date -u +%T)] quiesce skipped: no CHISABOT_INTERNAL_TOKEN configured (fallback to thread locks)"
    return 0
  fi

  q_nl=$(printf '\n_')
  q_nl=${q_nl%_}
  q_cr=$(printf '\r')
  case "$q_token" in
    *"$q_nl"*|*"$q_cr"*)
      echo "[$(date -u +%T)] quiesce error: CHISABOT_INTERNAL_TOKEN must not contain CR/LF"
      [ "$q_is_strict" = 1 ] && return 1
      return 0
      ;;
  esac

  echo "[$(date -u +%T)] requesting graceful quiesce (timeout=${q_timeout}s) via $APP"
  # 令牌仅通过 stdin 管道进入 curl -K -，绝不拼接到 sh -c 或出现在宿主机/容器 ps 命令行参数中。
  q_res=$(
    printf '%s\n' "$q_token" \
      | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/header = "Authorization: Bearer /; s/$/"/' \
      | docker exec -i -e Q_URL="$q_url" -e Q_TIMEOUT="$q_timeout" "$APP" sh -c '
          max_time=$((Q_TIMEOUT + 15))
          timeout_ms=$((Q_TIMEOUT * 1000))
          curl -sS --max-time "$max_time" -w "\n%{http_code}" \
            -X POST -H "Content-Type: application/json" \
            -K - \
            -d "{\"timeoutMs\":$timeout_ms}" \
            "${Q_URL%/}/api/internal/quiesce"
        ' 2>/dev/null || true
  )
  q_code=$(printf '%s\n' "$q_res" | tail -n 1)
  q_body=$(printf '%s\n' "$q_res" | sed '$d')
  case "$q_code" in
    200)
      echo "[$(date -u +%T)] quiesce drained cleanly: $q_body"
      return 0
      ;;
    404)
      echo "[$(date -u +%T)] quiesce endpoint not present on running build (404) — graceful fallback to thread locks"
      return 0
      ;;
    409)
      echo "[$(date -u +%T)] quiesce timed out with turns still active: $q_body"
      [ "$q_is_strict" = 1 ] && return 1
      return 0
      ;;
    *)
      echo "[$(date -u +%T)] quiesce probe returned HTTP ${q_code:-unreachable}"
      [ "$q_is_strict" = 1 ] && return 1
      echo "[$(date -u +%T)] graceful fallback to thread locks"
      return 0
      ;;
  esac
}

if [ "${CHISABOT_SERIAL_PRE_QUIESCE:-0}" = 1 ] || [ "${CHISABOT_SERIAL_PRE_QUIESCE:-0}" = true ]; then
  quiesce_app || { echo "QUIESCE FAILED IN STRICT MODE"; exit 4; }
fi
for _ in $(seq 1 120); do [ "$(locks)" = 0 ] && break; sleep 10; done
[ "$(locks)" = 0 ] || { echo "THREAD LOCKS STILL >0, giving up"; exit 4; }
export CHISABOT_UPDATER_HOME="$U"
last_fetch() {
  python3 -c 'import json,sys; s=json.load(open(sys.argv[1])).get("source") or {}; print(s.get("fetchedAt") or "")' "$U/spool/state/state.json" 2>/dev/null
}
previous_fetch=$(last_fetch)
refreshed=""
ACTOR=$WHO sh "$U/request.sh" check || exit 5
for _ in $(seq 1 60); do
  refreshed=$(last_fetch)
  if [ -n "$refreshed" ] && [ "$refreshed" != "$previous_fetch" ] && ! busy; then break; fi
  sleep 5
done
if [ -z "$refreshed" ] || [ "$refreshed" = "$previous_fetch" ] || busy; then
  echo "未确认镜像仓刷新完成或有其他任务仍在运行" >&2
  exit 5
fi
python3 -c 'import json,sys; sys.exit(json.load(open(sys.argv[1]))["source"].get("error") or 0)' "$U/spool/state/state.json" || exit 5
HEAD=$(git --git-dir="$U/mirror.git" rev-parse --verify -q "$WANT^{commit}") ||
  { echo "提交不存在或前缀不唯一 $WANT" >&2; exit 5; }
MAIN=$(git --git-dir="$U/mirror.git" rev-parse refs/heads/main) || exit 5
[ "$HEAD" = "$MAIN" ] || { echo "期望 ${HEAD}，当前 main 为 ${MAIN}，未部署" >&2; exit 5; }
running_revision() { docker inspect -f '{{index .Config.Labels "chisabot.commit"}} {{.State.Health.Status}}' "$APP"; }
if [ "$(running_revision)" != "$HEAD healthy" ]; then
  ACTOR=$WHO sh "$U/request.sh" update-exact "$HEAD" || exit 6
fi
[ "$(running_revision)" = "$HEAD healthy" ] || { echo "未确认目标提交健康运行" >&2; exit 6; }
# v0.1.34: nginx template sync — never silent-drift Local-Caller clears.
# Default: --check live conf (apply-or-fail). Set CHISABOT_SYNC_NGINX=apply to render+reload from repo template.
SYNC_NGINX=${CHISABOT_SYNC_NGINX:-check}
REPO_OPS=${CHISABOT_REPO_OPS:-}
# ops scripts must match the deployed commit: extract them from the deploy mirror
# instead of relying on hand-maintained host checkouts — /opt/chisabot-src rotted
# at a month-old commit and its stale sync-nginx.sh false-alarmed every deploy.
if [ -z "$REPO_OPS" ]; then
  SYNC_SRC=/opt/chisabot-ops/repo-sync
  rm -rf "$SYNC_SRC.new"
  mkdir -p "$SYNC_SRC.new"
  if git --git-dir="$U/mirror.git" archive "$HEAD" scripts/ops deploy/public deploy/magpie-isolate.service | tar -x -C "$SYNC_SRC.new" && [ -f "$SYNC_SRC.new/scripts/ops/sync-nginx.sh" ]; then
    rm -rf "$SYNC_SRC"
    mv "$SYNC_SRC.new" "$SYNC_SRC"
    REPO_OPS=$SYNC_SRC
  else
    rm -rf "$SYNC_SRC.new"
    echo "无法同步 $HEAD 的运维脚本" >&2
    exit 7
  fi
fi
HERE_OPS=$(CDPATH='' cd -- "$(dirname "$0")/../.." 2>/dev/null && pwd) || HERE_OPS=""
if [ -n "$REPO_OPS" ] && [ -f "$REPO_OPS/scripts/ops/sync-nginx.sh" ]; then
  case "$SYNC_NGINX" in
    apply|1|yes)
      echo "[$(date -u +%T)] sync-nginx --apply"
      sh "$REPO_OPS/scripts/ops/sync-nginx.sh" --apply || { echo "NGINX SYNC APPLY FAILED"; exit 7; }
      ;;
    skip|0|no) echo "[$(date -u +%T)] sync-nginx skipped (CHISABOT_SYNC_NGINX=$SYNC_NGINX)" ;;
    *)
      echo "[$(date -u +%T)] sync-nginx --check"
      sh "$REPO_OPS/scripts/ops/sync-nginx.sh" --check || { echo "NGINX DRIFT — run: CHISABOT_SYNC_NGINX=apply sh deploy-serial … or sh scripts/ops/sync-nginx.sh --apply"; exit 7; }
      ;;
  esac
else
  echo "[$(date -u +%T)] sync-nginx script not found — skipped (install repo ops scripts on host)"
fi

# v0.1.39: Magpie/sidecar -> app:3001 isolation (PRD-P0-02). apply-or-fail + live verify.
# Set CHISABOT_ISOLATE_SIDECAR=skip to skip (not recommended on <PROD_HOST>).
ISOLATE=${CHISABOT_ISOLATE_SIDECAR:-apply}
ISO_SH=""
for cand in "$REPO_OPS/scripts/ops/isolate-sidecar-app.sh" /opt/chisabot-ops/isolate-sidecar-app.sh "$HERE_OPS/scripts/ops/isolate-sidecar-app.sh"; do
  if [ -n "$cand" ] && [ -f "$cand" ]; then ISO_SH=$cand; break; fi
done
# Prefer copy into /opt/chisabot-ops when we have a repo script (durable across updater rebuilds of app image)
if [ -n "$ISO_SH" ] && [ -d /opt/chisabot-ops ] &&
   [ "$ISOLATE" != skip ] && [ "$ISOLATE" != 0 ] && [ "$ISOLATE" != no ]; then
  dest=/opt/chisabot-ops/isolate-sidecar-app.sh
  if [ "$ISO_SH" != "$dest" ]; then
    cp -f "$ISO_SH" "$dest"
  fi
  chmod +x "$dest"
  ISO_SH=$dest
  if [ -f "$REPO_OPS/deploy/magpie-isolate.service" ] || [ -f /opt/chisabot-src/deploy/magpie-isolate.service ]; then
    unit=${REPO_OPS:+$REPO_OPS/deploy/magpie-isolate.service}
    [ -f "$unit" ] || unit=/opt/chisabot-src/deploy/magpie-isolate.service
    if [ -f "$unit" ] && command -v systemctl >/dev/null 2>&1; then
      cp -f "$unit" /etc/systemd/system/chisabot-magpie-isolate.service
      systemctl daemon-reload
      systemctl enable chisabot-magpie-isolate.service >/dev/null 2>&1 || true
    fi
  fi
fi
if [ -n "$ISO_SH" ]; then
  case "$ISOLATE" in
    skip|0|no) echo "[$(date -u +%T)] isolate-sidecar skipped (CHISABOT_ISOLATE_SIDECAR=$ISOLATE)" ;;
    *)
      echo "[$(date -u +%T)] isolate-sidecar --apply + --verify"
      sh "$ISO_SH" --apply || { echo "SIDECAR ISOLATE APPLY FAILED"; exit 8; }
      sh "$ISO_SH" --verify || { echo "SIDECAR ISOLATE VERIFY FAILED (Magpie still reaches app, or App->Magpie broken)"; exit 8; }
      ;;
  esac
else
  echo "[$(date -u +%T)] isolate-sidecar-app.sh not found — skipped (install scripts/ops on host)"
fi
echo "DEPLOYED $HEAD"; exit 0
