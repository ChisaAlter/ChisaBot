#!/bin/sh
# ChisaBot VPS 一键部署引导脚本（POSIX sh）
# 复用 deploy/friend.env.example、deploy/start.sh、deploy/public/render-nginx.sh、deploy/public/compose.yaml 规范。
# 安全原则：
# - 严禁回显任何密码或 API Key，严禁通过 CLI 参数传递敏感凭据（--non-interactive 经 stdin 传入，交互模式用 stty -echo 读取）。
# - 严禁覆盖已有 deploy/.env 中的 KEY_ENCRYPTION_KEY，严禁删除/重建已有 Docker 数据卷。
# - 应用容器端口严格绑定 127.0.0.1:3001，绝不暴露 0.0.0.0:3001；公网访问必须经 deploy/public HTTPS 登录网关。
set -eu
umask 077

# ── 默认参数 ─────────────────────────────────────────────────────────────
MODE="ssh-tunnel"
INSTALL_DIR="/opt/chisabot"
REPO_URL="https://github.com/ChisaAlter/ChisaBot.git"
BRANCH="main"
DOMAIN=""
HTTPS_PORT="8443"
TLS_MODE="letsencrypt"
CERT_DIR="/etc/letsencrypt"
CERT_NAME=""
ADMIN_USER="admin"
ADMIN_USER_EXPLICIT=0
PROVIDER=""
BASE_URL=""
MODEL=""
NON_INTERACTIVE=0

# 仅保存在内存中、绝不打印/落日志的敏感输入
SECRET_ADMIN_PASSWORD=""
SECRET_MODEL_API_KEY=""

CURRENT_STAGE="preflight"
TTY_ECHO_DISABLED=0
SUDO=""
DOCKER_SUDO=""

# ── 结构化输出与退出清理 ─────────────────────────────────────────────────
emit_step() {
  _stage=$1
  _status=$2
  shift 2
  _msg=$(printf '%s' "$*" | tr '\r\n' '  ')
  printf '::CHISA_STEP::%s::%s::%s\n' "$_stage" "$_status" "$_msg"
}

json_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS = "" }
    {
      if (NR > 1) printf "\\n"
      s = $0
      gsub(/\\/, "\\\\", s)
      gsub(/"/, "\\\"", s)
      gsub(/\t/, "\\t", s)
      gsub(/\r/, "", s)
      printf "%s", s
    }
  '
}

cleanup_tty() {
  if [ "$TTY_ECHO_DISABLED" = 1 ] && [ -r /dev/tty ]; then
    stty echo </dev/tty 2>/dev/null || true
    TTY_ECHO_DISABLED=0
  fi
}

trap cleanup_tty EXIT INT TERM

fail_step() {
  emit_step "$CURRENT_STAGE" "error" "$*"
  printf 'vps-bootstrap [%s]: %s\n' "$CURRENT_STAGE" "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: sh vps-bootstrap.sh [OPTIONS]

Options:
  --mode=ssh-tunnel|domain        Access mode (default: ssh-tunnel)
  --dir=/opt/chisabot             Target install directory (default: /opt/chisabot)
  --repo=<git-url>                Repository URL (default: https://github.com/ChisaAlter/ChisaBot.git)
  --branch=<branch>               Git branch (default: main)
  --domain=<fqdn>                 Public FQDN (required when --mode=domain)
  --https-port=<port>             Public HTTPS gateway port (default: 8443)
  --tls=letsencrypt|existing      TLS certificate strategy (default: letsencrypt)
  --cert-dir=/etc/letsencrypt     Certificate root directory (default: /etc/letsencrypt)
  --cert-name=<name>              Certificate live directory name (default: --domain)
  --admin-user=<user>             Web gateway admin username (default: admin)
  --provider=openai|anthropic     Optional initial model provider
  --base-url=<url>                Optional initial model base URL
  --model=<id>                    Optional initial model ID
  --non-interactive               Read CHISA_SECRET_ADMIN_PASSWORD / CHISA_SECRET_MODEL_API_KEY from stdin
  -h, --help                      Show this help message

Security note:
  Never pass passwords or API keys as CLI flags.
  In --non-interactive mode, send CHISA_SECRET_ADMIN_PASSWORD=... / CHISA_SECRET_MODEL_API_KEY=... via stdin.
EOF
}

# ── 参数解析（支持 --k=v 与 --k v） ──────────────────────────────────────
require_opt_val() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    fail_step "参数 $1 缺少取值"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode=*) MODE=${1#--mode=} ;;
    --mode) require_opt_val "$@"; MODE=$2; shift ;;
    --dir=*) INSTALL_DIR=${1#--dir=} ;;
    --dir) require_opt_val "$@"; INSTALL_DIR=$2; shift ;;
    --repo=*) REPO_URL=${1#--repo=} ;;
    --repo) require_opt_val "$@"; REPO_URL=$2; shift ;;
    --branch=*) BRANCH=${1#--branch=} ;;
    --branch) require_opt_val "$@"; BRANCH=$2; shift ;;
    --domain=*) DOMAIN=${1#--domain=} ;;
    --domain) require_opt_val "$@"; DOMAIN=$2; shift ;;
    --https-port=*) HTTPS_PORT=${1#--https-port=} ;;
    --https-port) require_opt_val "$@"; HTTPS_PORT=$2; shift ;;
    --tls=*) TLS_MODE=${1#--tls=} ;;
    --tls) require_opt_val "$@"; TLS_MODE=$2; shift ;;
    --cert-dir=*) CERT_DIR=${1#--cert-dir=} ;;
    --cert-dir) require_opt_val "$@"; CERT_DIR=$2; shift ;;
    --cert-name=*) CERT_NAME=${1#--cert-name=} ;;
    --cert-name) require_opt_val "$@"; CERT_NAME=$2; shift ;;
    --admin-user=*) ADMIN_USER=${1#--admin-user=}; ADMIN_USER_EXPLICIT=1 ;;
    --admin-user) require_opt_val "$@"; ADMIN_USER=$2; ADMIN_USER_EXPLICIT=1; shift ;;
    --provider=*) PROVIDER=${1#--provider=} ;;
    --provider) require_opt_val "$@"; PROVIDER=$2; shift ;;
    --base-url=*) BASE_URL=${1#--base-url=} ;;
    --base-url) require_opt_val "$@"; BASE_URL=$2; shift ;;
    --model=*) MODEL=${1#--model=} ;;
    --model) require_opt_val "$@"; MODEL=$2; shift ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    -h|--help) usage; exit 0 ;;
    --admin-password|--admin-password=*|--password|--password=*|--api-key|--api-key=*|--model-api-key|--model-api-key=*)
      fail_step "出于安全要求，禁止通过命令行参数传递密码或 API Key；请使用交互提示或 --non-interactive + stdin 传入"
      ;;
    *)
      fail_step "未知参数：$1"
      ;;
  esac
  shift
done

# ── 参数合法性校验 ───────────────────────────────────────────────────────
has_ctrl_or_space() {
  case "$1" in
    *[[:space:]]*) return 0 ;;
  esac
  _cleaned=$(printf '%s' "$1" | tr -d '\000-\037\177')
  [ "$_cleaned" != "$1" ]
}

case "$MODE" in
  ssh-tunnel|domain) ;;
  *) fail_step "--mode 仅支持 ssh-tunnel 或 domain，当前为：$MODE" ;;
esac

case "$INSTALL_DIR" in
  /*) ;;
  *) fail_step "--dir 必须是绝对路径，当前为：$INSTALL_DIR" ;;
esac
case "$INSTALL_DIR" in
  *".."*|*[!a-zA-Z0-9_./-]*) fail_step "--dir 包含非法字符或路径穿越：$INSTALL_DIR" ;;
esac

if [ -z "$REPO_URL" ] || has_ctrl_or_space "$REPO_URL"; then
  fail_step "--repo 地址格式无效"
fi
case "$REPO_URL" in
  https://*|http://*|git@*|file://*|/*) ;;
  *) fail_step "--repo 必须是合法的 Git 仓库地址" ;;
esac

case "$BRANCH" in
  ""|-*|*[!a-zA-Z0-9_./-]*) fail_step "--branch 名称格式无效：$BRANCH" ;;
esac

case "$HTTPS_PORT" in
  ""|*[!0-9]*) fail_step "--https-port 必须是 1-65535 的整数：$HTTPS_PORT" ;;
esac
if [ "$HTTPS_PORT" -lt 1 ] || [ "$HTTPS_PORT" -gt 65535 ]; then
  fail_step "--https-port 超出范围（1-65535）：$HTTPS_PORT"
fi

case "$TLS_MODE" in
  letsencrypt|existing) ;;
  *) fail_step "--tls 仅支持 letsencrypt 或 existing，当前为：$TLS_MODE" ;;
esac

case "$CERT_DIR" in
  /*) ;;
  *) fail_step "--cert-dir 必须是绝对路径：$CERT_DIR" ;;
esac
case "$CERT_DIR" in
  *".."*|*[!a-zA-Z0-9_./-]*) fail_step "--cert-dir 包含非法字符或路径穿越：$CERT_DIR" ;;
esac

if [ "$MODE" = "domain" ]; then
  DOMAIN=$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]')
  if [ -z "$DOMAIN" ]; then
    fail_step "--mode=domain 时必须指定 --domain=<fqdn>"
  fi
  case "$DOMAIN" in
    *[!a-z0-9.-]*|.*|*.|-*|*-|*..*)
      fail_step "--domain 格式无效（需为合法域名，不含协议与端口）：$DOMAIN"
      ;;
  esac
  case "$DOMAIN" in
    *.*) ;;
    *) fail_step "--domain 必须是完整的 FQDN 域名：$DOMAIN" ;;
  esac
  if [ "${#DOMAIN}" -gt 253 ]; then
    fail_step "--domain 长度超过 253 字符"
  fi
  if [ -z "$CERT_NAME" ]; then
    CERT_NAME="$DOMAIN"
  fi
  case "$CERT_NAME" in
    ""|*".."*|*[!a-zA-Z0-9_.-]*) fail_step "--cert-name 格式无效：$CERT_NAME" ;;
  esac
  if [ -z "$ADMIN_USER" ] || [ "${#ADMIN_USER}" -gt 64 ] || has_ctrl_or_space "$ADMIN_USER"; then
    fail_step "--admin-user 格式无效"
  fi
  case "$ADMIN_USER" in
    *[\"\'\\]*) fail_step "--admin-user 包含非法引号或转义字符" ;;
  esac
fi

if [ -n "$PROVIDER" ]; then
  case "$PROVIDER" in
    openai|anthropic) ;;
    *) fail_step "--provider 仅支持 openai 或 anthropic，当前为：$PROVIDER" ;;
  esac
fi

if [ -n "$BASE_URL" ]; then
  if has_ctrl_or_space "$BASE_URL"; then
    fail_step "--base-url 包含空白或控制字符"
  fi
  case "$BASE_URL" in
    http://*|https://*) ;;
    *) fail_step "--base-url 必须以 http:// 或 https:// 开头" ;;
  esac
fi

if [ -n "$MODEL" ]; then
  if [ "${#MODEL}" -gt 200 ] || has_ctrl_or_space "$MODEL"; then
    fail_step "--model 格式无效（不能含空白或控制字符且不超过 200 字符）"
  fi
fi

# ── 读取非交互 stdin 凭据（绝不打印） ────────────────────────────────────
if [ "$NON_INTERACTIVE" = 1 ] && [ ! -t 0 ]; then
  while IFS= read -r _secret_line || [ -n "$_secret_line" ]; do
    _secret_line=$(printf '%s' "$_secret_line" | tr -d '\r')
    case "$_secret_line" in
      CHISA_SECRET_ADMIN_PASSWORD=*)
        SECRET_ADMIN_PASSWORD=${_secret_line#CHISA_SECRET_ADMIN_PASSWORD=}
        ;;
      CHISA_SECRET_MODEL_API_KEY=*)
        SECRET_MODEL_API_KEY=${_secret_line#CHISA_SECRET_MODEL_API_KEY=}
        ;;
    esac
  done
  _secret_line=""
fi

# ── 交互式安全输入辅助（仅当未使用 --non-interactive 且存在 /dev/tty） ──
prompt_secret() {
  _var_name=$1
  _prompt_text=$2
  if [ "$NON_INTERACTIVE" = 1 ]; then
    return 0
  fi
  if [ ! -r /dev/tty ]; then
    return 1
  fi
  printf '%s' "$_prompt_text" >/dev/tty
  stty -echo </dev/tty
  TTY_ECHO_DISABLED=1
  _val=""
  IFS= read -r _val </dev/tty || true
  stty echo </dev/tty
  TTY_ECHO_DISABLED=0
  printf '\n' >/dev/tty
  _val=$(printf '%s' "$_val" | tr -d '\r')
  eval "$_var_name=\$_val"
  _val=""
  return 0
}

prompt_line() {
  _var_name=$1
  _prompt_text=$2
  if [ "$NON_INTERACTIVE" = 1 ] || [ ! -r /dev/tty ]; then
    return 1
  fi
  printf '%s' "$_prompt_text" >/dev/tty
  _val=""
  IFS= read -r _val </dev/tty || true
  _val=$(printf '%s' "$_val" | tr -d '\r')
  if [ -n "$_val" ]; then
    eval "$_var_name=\$_val"
  fi
  _val=""
  return 0
}

# ── .env 安全读写工具（绝不 source .env，绝不经 argv 传递密钥） ──────────
env_value() {
  _file=$1
  _key=$2
  [ -f "$_file" ] || return 0
  sed -n "s/^${_key}=//p" "$_file" 2>/dev/null | tail -n 1 | tr -d '\r"\047'
}

set_env_var() {
  _file=$1
  _key=$2
  _val=$3
  _tmp="${_file}.tmp.$$"
  (
    umask 077
    CHISA_ENV_KEY="$_key" CHISA_ENV_VAL="$_val" awk '
      BEGIN {
        key = ENVIRON["CHISA_ENV_KEY"]
        val = ENVIRON["CHISA_ENV_VAL"]
        prefix = key "="
        plen = length(prefix)
        replaced = 0
      }
      substr($0, 1, plen) == prefix {
        if (!replaced) {
          print prefix val
          replaced = 1
        }
        next
      }
      { print }
      END {
        if (!replaced) {
          print prefix val
        }
      }
    ' "$_file" > "$_tmp"
  )
  chmod 600 "$_tmp"
  mv "$_tmp" "$_file"
}

fill_secret_if_empty() {
  _file=$1
  _key=$2
  _cur=$(env_value "$_file" "$_key")
  if [ -n "$_cur" ]; then
    return 0
  fi
  _gen=$(openssl rand -base64 32 | tr -d '\r\n')
  set_env_var "$_file" "$_key" "$_gen"
  _gen=""
}

check_compose_loopback() {
  _f=$1
  [ -f "$_f" ] || return 0
  if grep -E '^[[:space:]]*-[[:space:]]*"?0\.0\.0\.0:' "$_f" >/dev/null 2>&1; then
    fail_step "$_f 将端口绑定到 0.0.0.0，已拒绝；应用内部端口必须严格绑定 127.0.0.1"
  fi
  if grep -E '^[[:space:]]*-[[:space:]]*"?\[::' "$_f" >/dev/null 2>&1; then
    fail_step "$_f 将端口绑定到 [::]，已拒绝；应用内部端口必须严格绑定 127.0.0.1"
  fi
  if grep -E '^[[:space:]]*-[[:space:]]*"?[0-9]+:[0-9]+("|$|/)' "$_f" >/dev/null 2>&1; then
    fail_step "$_f 含无主机绑定的端口映射（如 3001:3001），已拒绝；必须写成 127.0.0.1:端口:端口"
  fi
}

validate_loopback_trusted_origins() {
  _origins=$1
  if [ -z "$_origins" ]; then
    fail_step "TRUSTED_ORIGINS 为空；单用户后端必须仅允许 loopback http（http://localhost:3001,http://127.0.0.1:3001）"
  fi
  _old_ifs=$IFS
  IFS=,
  for _origin in $_origins; do
    _origin=$(printf '%s' "$_origin" | tr -d ' \r')
    [ -n "$_origin" ] || continue
    case "$_origin" in
      http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*)
        ;;
      *)
        IFS=$_old_ifs
        fail_step "单用户后端 TRUSTED_ORIGINS 仅允许 loopback http，已拒绝：$_origin"
        ;;
    esac
  done
  IFS=$_old_ifs
}

extract_json_string() {
  printf '%s' "$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

# ── Stage 1: preflight ───────────────────────────────────────────────────
CURRENT_STAGE="preflight"
emit_step "preflight" "start" "正在检查服务器系统环境、权限与磁盘空间…"

OS_NAME=$(uname -s 2>/dev/null || printf 'unknown')
ARCH_NAME=$(uname -m 2>/dev/null || printf 'unknown')
if [ "$OS_NAME" != "Linux" ]; then
  fail_step "当前系统为 ${OS_NAME}，VPS 部署脚本仅支持 Linux 服务器"
fi

if [ "$(id -u)" = "0" ]; then
  SUDO=""
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  SUDO="sudo"
else
  SUDO=""
  emit_step "preflight" "warn" "当前非 root 且无免密 sudo；若缺少系统依赖或需修改系统权限可能失败"
fi

# 检查基础命令
MISSING_TOOLS=""
for _cmd in curl git openssl awk sed; do
  if ! command -v "$_cmd" >/dev/null 2>&1; then
    MISSING_TOOLS="${MISSING_TOOLS} ${_cmd}"
  fi
done
if [ -n "$MISSING_TOOLS" ]; then
  if [ "$(id -u)" = "0" ] || [ -n "$SUDO" ]; then
    if command -v apt-get >/dev/null 2>&1; then
      $SUDO apt-get update -qq >/dev/null 2>&1 || true
      $SUDO apt-get install -y -qq ca-certificates curl git openssl gawk sed >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      $SUDO dnf install -y -q ca-certificates curl git openssl gawk sed >/dev/null 2>&1 || true
    elif command -v yum >/dev/null 2>&1; then
      $SUDO yum install -y -q ca-certificates curl git openssl gawk sed >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      $SUDO apk add --no-cache ca-certificates curl git openssl gawk sed >/dev/null 2>&1 || true
    fi
  fi
  for _cmd in curl git openssl awk sed; do
    command -v "$_cmd" >/dev/null 2>&1 || fail_step "缺少必要命令：${_cmd}"
  done
fi

# 检查内存（仅预警）与磁盘空闲
MEM_MB=0
if [ -r /proc/meminfo ]; then
  _mem_kb=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || printf '0')
  case "$_mem_kb" in
    *[!0-9]*|"") _mem_kb=0 ;;
  esac
  MEM_MB=$((_mem_kb / 1024))
  if [ "$MEM_MB" -gt 0 ] && [ "$MEM_MB" -lt 1536 ]; then
    emit_step "preflight" "warn" "服务器物理内存仅 ${MEM_MB} MiB，建议至少 2 GiB 或开启 swap 以保证镜像构建稳定"
  fi
fi

_check_path="$INSTALL_DIR"
while [ ! -d "$_check_path" ] && [ "$_check_path" != "/" ]; do
  _check_path=$(dirname "$_check_path")
done
_avail_kb=$(df -Pk "$_check_path" 2>/dev/null | awk 'NR==2 { print $4 }' || printf '0')
case "$_avail_kb" in
  *[!0-9]*|"") _avail_kb=0 ;;
esac
DISK_FREE_GB=$((_avail_kb / 1048576))
if [ "$_avail_kb" -gt 0 ] && [ "$DISK_FREE_GB" -lt 2 ]; then
  fail_step "目标磁盘可用空间不足（仅 ${DISK_FREE_GB} GiB，至少需要 2 GiB）"
elif [ "$_avail_kb" -gt 0 ] && [ "$DISK_FREE_GB" -lt 6 ]; then
  emit_step "preflight" "warn" "目标磁盘可用空间偏小（${DISK_FREE_GB} GiB），建议预留至少 8 GiB"
fi

if [ -f "${INSTALL_DIR}/deploy/.env" ]; then
  emit_step "preflight" "warn" "检测到已有安装（${INSTALL_DIR}/deploy/.env），将保留原有加密密钥与 Docker 数据卷"
fi

emit_step "preflight" "ok" "环境检查通过（Linux/${ARCH_NAME}，可用磁盘约 ${DISK_FREE_GB} GiB）"

# ── Stage 2: docker ──────────────────────────────────────────────────────
CURRENT_STAGE="docker"
emit_step "docker" "start" "正在检查 Docker Engine 与 Compose v2…"

if ! command -v docker >/dev/null 2>&1; then
  emit_step "docker" "warn" "未检测到 Docker，正在通过官方脚本安装 Docker Engine…"
  if [ "$(id -u)" != "0" ] && [ -z "$SUDO" ]; then
    fail_step "未安装 Docker 且当前无 root/sudo 权限，请先手动安装 Docker Engine 与 Compose v2"
  fi
  curl -fsSL https://get.docker.com | $SUDO sh || fail_step "Docker 自动安装失败"
fi

if docker info >/dev/null 2>&1; then
  DOCKER_SUDO=""
elif [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then
  DOCKER_SUDO="$SUDO"
else
  if command -v systemctl >/dev/null 2>&1 && { [ "$(id -u)" = "0" ] || [ -n "$SUDO" ]; }; then
    $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  if docker info >/dev/null 2>&1; then
    DOCKER_SUDO=""
  elif [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then
    DOCKER_SUDO="$SUDO"
  else
    fail_step "Docker 守护进程不可用或当前用户无访问权限"
  fi
fi

if ! $DOCKER_SUDO docker compose version >/dev/null 2>&1; then
  fail_step "未检测到 Docker Compose v2（docker compose version 失败），请安装 docker-compose-plugin"
fi

DOCKER_VER=$($DOCKER_SUDO docker --version 2>/dev/null | head -n 1 | tr '\r\n' '  ')
emit_step "docker" "ok" "Docker 与 Compose 已就绪（${DOCKER_VER}）"

# ── Stage 3: repo ────────────────────────────────────────────────────────
CURRENT_STAGE="repo"
emit_step "repo" "start" "正在同步 ChisaBot 源码仓库到 ${INSTALL_DIR}…"

# 源码目录与非机密资源必须使用 022 掩码（0755/0644），避免容器内非 root 用户（apiuser/pwuser/nginx）触发 EACCES/403
(
  umask 022
  _parent_dir=$(dirname "$INSTALL_DIR")
  if [ ! -d "$_parent_dir" ]; then
    if ! mkdir -p "$_parent_dir" 2>/dev/null; then
      if [ -n "$SUDO" ]; then
        $SUDO mkdir -p "$_parent_dir" || fail_step "无法创建父目录：$_parent_dir"
      else
        fail_step "无法创建父目录：$_parent_dir"
      fi
    fi
  fi

  if [ -d "${INSTALL_DIR}/.git" ]; then
    _repo_sudo=""
    if [ ! -w "$INSTALL_DIR" ] && [ -n "$SUDO" ]; then
      _repo_sudo="$SUDO"
    fi
    if $_repo_sudo git -C "$INSTALL_DIR" diff --quiet 2>/dev/null && $_repo_sudo git -C "$INSTALL_DIR" diff --cached --quiet 2>/dev/null; then
      if $_repo_sudo git -C "$INSTALL_DIR" fetch origin "$BRANCH" >/dev/null 2>&1; then
        $_repo_sudo git -C "$INSTALL_DIR" checkout "$BRANCH" >/dev/null 2>&1 || true
        $_repo_sudo git -C "$INSTALL_DIR" merge --ff-only "origin/${BRANCH}" >/dev/null 2>&1 \
          || emit_step "repo" "warn" "已有仓库分支无法 fast-forward，已保留当前检出版本"
      else
        emit_step "repo" "warn" "无法从远端拉取更新，将使用本地已有仓库源码"
      fi
    else
      emit_step "repo" "warn" "检测到 ${INSTALL_DIR} 有未提交改动，已保留本地代码不覆盖"
    fi
  elif [ -d "$INSTALL_DIR" ] && [ -f "${INSTALL_DIR}/deploy/compose.yaml" ]; then
    emit_step "repo" "warn" "目录 ${INSTALL_DIR} 已存在源码（非 git 仓库），将直接使用现有文件"
  else
    if [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
      fail_step "目标目录 ${INSTALL_DIR} 非空且不是 ChisaBot 仓库，请更换 --dir"
    fi
    if [ ! -d "$INSTALL_DIR" ] && [ ! -w "$_parent_dir" ]; then
      if [ -n "$SUDO" ]; then
        $SUDO mkdir -p "$INSTALL_DIR" || fail_step "无法创建目标目录：${INSTALL_DIR}"
        $SUDO chown "$(id -u):$(id -g)" "$INSTALL_DIR" || fail_step "无法设置目录属主：${INSTALL_DIR}"
      else
        fail_step "目标父目录不可写且无 sudo 权限：${_parent_dir}"
      fi
    fi
    git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR" \
      || fail_step "克隆仓库失败（${REPO_URL} / ${BRANCH}）"
  fi
) || exit 1

for _req_file in "deploy/compose.yaml" "deploy/friend.env.example" "deploy/start.sh"; do
  [ -f "${INSTALL_DIR}/${_req_file}" ] || fail_step "仓库缺少关键文件：${_req_file}"
done

emit_step "repo" "ok" "源码仓库已就绪（${INSTALL_DIR}）"

# ── Stage 4: env ─────────────────────────────────────────────────────────
CURRENT_STAGE="env"
emit_step "env" "start" "正在准备 deploy/.env 与安全默认配置…"

DEPLOY_DIR="${INSTALL_DIR}/deploy"
ENV_FILE="${DEPLOY_DIR}/.env"

if [ ! -f "$ENV_FILE" ]; then
  cp "${DEPLOY_DIR}/friend.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
else
  chmod 600 "$ENV_FILE" 2>/dev/null || true
fi

# 仅为空时生成 KEY_ENCRYPTION_KEY —— 绝不覆盖已有密钥！
fill_secret_if_empty "$ENV_FILE" "KEY_ENCRYPTION_KEY"

# 校验安全默认：单用户 + loopback TRUSTED_ORIGINS + 127.0.0.1:3001
if [ -z "$(env_value "$ENV_FILE" "CHISABOT_SINGLE_USER")" ]; then
  set_env_var "$ENV_FILE" "CHISABOT_SINGLE_USER" "true"
fi
if [ -z "$(env_value "$ENV_FILE" "TRUSTED_ORIGINS")" ]; then
  set_env_var "$ENV_FILE" "TRUSTED_ORIGINS" "http://localhost:3001,http://127.0.0.1:3001"
fi
validate_loopback_trusted_origins "$(env_value "$ENV_FILE" "TRUSTED_ORIGINS")"

check_compose_loopback "${DEPLOY_DIR}/compose.yaml"
check_compose_loopback "${DEPLOY_DIR}/magpie.compose.yaml"
if ! grep -E '127\.0\.0\.1:3001:3001' "${DEPLOY_DIR}/compose.yaml" >/dev/null 2>&1; then
  fail_step "deploy/compose.yaml 未将应用端口严格绑定到 127.0.0.1:3001:3001"
fi

# 可选模型初始配置
EFFECTIVE_PROVIDER="$PROVIDER"
if [ -n "$PROVIDER" ]; then
  set_env_var "$ENV_FILE" "BOT_PROVIDER" "$PROVIDER"
else
  EFFECTIVE_PROVIDER=$(env_value "$ENV_FILE" "BOT_PROVIDER")
  EFFECTIVE_PROVIDER=${EFFECTIVE_PROVIDER:-openai}
fi

if [ -n "$MODEL" ]; then
  set_env_var "$ENV_FILE" "BOT_MODEL" "$MODEL"
fi

if [ -n "$BASE_URL" ]; then
  if [ "$EFFECTIVE_PROVIDER" = "anthropic" ]; then
    set_env_var "$ENV_FILE" "ANTHROPIC_BASE_URL" "$BASE_URL"
  else
    set_env_var "$ENV_FILE" "OPENAI_BASE_URL" "$BASE_URL"
  fi
fi

# 交互模式下如已指定模型且未提供 API Key 且 .env 里尚无 Key，允许用户安全输入（留空跳过）
if [ "$NON_INTERACTIVE" = 0 ] && [ -z "$SECRET_MODEL_API_KEY" ] && { [ -n "$PROVIDER" ] || [ -n "$MODEL" ]; }; then
  _key_field="OPENAI_API_KEY"
  [ "$EFFECTIVE_PROVIDER" = "anthropic" ] && _key_field="ANTHROPIC_API_KEY"
  if [ -z "$(env_value "$ENV_FILE" "$_key_field")" ] && [ -r /dev/tty ]; then
    prompt_secret SECRET_MODEL_API_KEY "模型 API Key（留空跳过，可稍后在网页设置中配置）: " || true
  fi
fi

if [ -n "$SECRET_MODEL_API_KEY" ]; then
  if [ "$EFFECTIVE_PROVIDER" = "anthropic" ]; then
    set_env_var "$ENV_FILE" "ANTHROPIC_API_KEY" "$SECRET_MODEL_API_KEY"
  else
    set_env_var "$ENV_FILE" "OPENAI_API_KEY" "$SECRET_MODEL_API_KEY"
  fi
  SECRET_MODEL_API_KEY=""
fi

# 域名模式下写入网关相关非机密参数
if [ "$MODE" = "domain" ]; then
  set_env_var "$ENV_FILE" "CHISABOT_DOMAIN" "$DOMAIN"
  set_env_var "$ENV_FILE" "CHISABOT_HTTPS_PORT" "$HTTPS_PORT"
  set_env_var "$ENV_FILE" "CHISABOT_CERT_DIRECTORY" "$CERT_DIR"
  set_env_var "$ENV_FILE" "CHISABOT_CERT_NAME" "$CERT_NAME"
  set_env_var "$ENV_FILE" "CHISABOT_NGINX_CONF" "./nginx.generated.conf"
fi

emit_step "env" "ok" "deploy/.env 已就绪（权限 600，已保留既有加密密钥）"

# ── Stage 5: app ─────────────────────────────────────────────────────────
CURRENT_STAGE="app"
emit_step "app" "start" "正在构建并启动 ChisaBot 主服务容器（首次构建约需数分钟）…"

# 复用 deploy/start.sh：自动执行 pin-resources.sh（保留已有卷和网络）、构建镜像、绑定 127.0.0.1:3001、安装更新器
(cd "$INSTALL_DIR" && $DOCKER_SUDO sh "${DEPLOY_DIR}/start.sh") || fail_step "主服务构建或启动失败（deploy/start.sh 返回非零）"

emit_step "app" "ok" "ChisaBot 主服务已启动（仅监听 127.0.0.1:3001）"

# ── Stage 6: gateway ─────────────────────────────────────────────────────
CURRENT_STAGE="gateway"
file_exists_priv() {
  [ -f "$1" ] || { [ -n "$SUDO" ] && $SUDO test -f "$1"; }
}
dir_exists_priv() {
  [ -d "$1" ] || { [ -n "$SUDO" ] && $SUDO test -d "$1"; }
}

if [ "$MODE" = "ssh-tunnel" ]; then
  emit_step "gateway" "start" "SSH 隧道模式：保持纯本地 loopback 访问，不开放公网端口"
  emit_step "gateway" "ok" "SSH 隧道模式无需 HTTPS 网关（127.0.0.1:3001 已就绪）"
else
  emit_step "gateway" "start" "正在配置公网 HTTPS 登录网关（${DOMAIN}:${HTTPS_PORT}）…"

  PUBLIC_DIR="${DEPLOY_DIR}/public"
  [ -f "${PUBLIC_DIR}/render-nginx.sh" ] || fail_step "缺少 deploy/public/render-nginx.sh"
  [ -f "${PUBLIC_DIR}/compose.yaml" ] || fail_step "缺少 deploy/public/compose.yaml"

  if [ "$HTTPS_PORT" = "443" ]; then
    PUBLIC_ORIGIN="https://${DOMAIN}"
  else
    PUBLIC_ORIGIN="https://${DOMAIN}:${HTTPS_PORT}"
  fi

  CERT_LIVE_DIR="${CERT_DIR}/live/${CERT_NAME}"
  CERT_FULLCHAIN="${CERT_LIVE_DIR}/fullchain.pem"
  CERT_PRIVKEY="${CERT_LIVE_DIR}/privkey.pem"

  # 6a) DNS / 证书检查与签发
  if [ "$TLS_MODE" = "existing" ]; then
    if ! file_exists_priv "$CERT_FULLCHAIN" || ! file_exists_priv "$CERT_PRIVKEY"; then
      fail_step "未找到已有证书文件：${CERT_FULLCHAIN} 或 ${CERT_PRIVKEY}"
    fi
  else
    # letsencrypt 模式：若证书尚不存在，先做 DNS 预检再通过 certbot 容器申请
    if ! file_exists_priv "$CERT_FULLCHAIN" || ! file_exists_priv "$CERT_PRIVKEY"; then
      _dns_ok=0
      if command -v getent >/dev/null 2>&1 && getent ahosts "$DOMAIN" >/dev/null 2>&1; then
        _dns_ok=1
      elif command -v nslookup >/dev/null 2>&1 && nslookup "$DOMAIN" >/dev/null 2>&1; then
        _dns_ok=1
      elif command -v dig >/dev/null 2>&1 && [ -n "$(dig +short "$DOMAIN" 2>/dev/null || true)" ]; then
        _dns_ok=1
      fi
      if [ "$_dns_ok" = 0 ]; then
        emit_step "gateway" "warn" "DNS 预检未能解析 ${DOMAIN}，将继续尝试申请 Let's Encrypt 证书；请确保 A/AAAA 记录已指向本机"
      fi

      if ! dir_exists_priv "$CERT_DIR"; then
        (
          umask 022
          mkdir -p "$CERT_DIR" 2>/dev/null || { [ -n "$SUDO" ] && $SUDO mkdir -p "$CERT_DIR"; }
        ) || fail_step "无法创建证书目录：${CERT_DIR}"
      fi
      $DOCKER_SUDO docker run --rm -p 80:80 \
        -v "${CERT_DIR}:/etc/letsencrypt" \
        certbot/certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email \
        --cert-name "$CERT_NAME" \
        -d "$DOMAIN" \
        || fail_step "Let's Encrypt 证书签发失败（请检查域名解析与 80 端口是否可达）"

      if ! file_exists_priv "$CERT_FULLCHAIN" || ! file_exists_priv "$CERT_PRIVKEY"; then
        fail_step "Certbot 执行完成但未生成预期证书：${CERT_FULLCHAIN}"
      fi
    else
      emit_step "gateway" "warn" "检测到已有证书（${CERT_LIVE_DIR}），直接复用不重复签发"
    fi
  fi

  # 6b) 确保非机密网关静态资源与 auth 入口对容器非 root 用户（1002 / nginx）可读，同时严格保护机密文件权限
  chmod 755 "$PUBLIC_DIR" "${PUBLIC_DIR}/auth" 2>/dev/null || true
  if [ -f "${PUBLIC_DIR}/auth/server.ts" ]; then chmod 644 "${PUBLIC_DIR}/auth/server.ts" 2>/dev/null || true; fi
  if [ -f "${PUBLIC_DIR}/cache-no-store.conf" ]; then chmod 644 "${PUBLIC_DIR}/cache-no-store.conf" 2>/dev/null || true; fi
  if [ -f "${PUBLIC_DIR}/security-headers.conf" ]; then chmod 644 "${PUBLIC_DIR}/security-headers.conf" 2>/dev/null || true; fi
  if [ -d "${PUBLIC_DIR}/auth-web" ]; then
    find "${PUBLIC_DIR}/auth-web" -type d -exec chmod 755 {} + 2>/dev/null || true
    find "${PUBLIC_DIR}/auth-web" -type f -exec chmod 644 {} + 2>/dev/null || true
  fi

  # 初始化 auth-data（1002:1002 0700）与 auth/config.json（Argon2id，0:1002 0640）
  if [ "$(id -u)" = "0" ] || [ -n "$SUDO" ]; then
    $SUDO install -d -o 1002 -g 1002 -m 700 "${PUBLIC_DIR}/auth-data" \
      || fail_step "无法创建 ${PUBLIC_DIR}/auth-data"
  else
    mkdir -p "${PUBLIC_DIR}/auth-data"
    chmod 700 "${PUBLIC_DIR}/auth-data"
  fi

  AUTH_CONFIG="${PUBLIC_DIR}/auth/config.json"
  if file_exists_priv "$AUTH_CONFIG"; then
    emit_step "gateway" "warn" "检测到已有 ${AUTH_CONFIG}，保持原管理员账号与密码不变（避免既有会话失效）"
    SECRET_ADMIN_PASSWORD=""
  else
    if [ "$NON_INTERACTIVE" = 0 ] && [ "$ADMIN_USER_EXPLICIT" = 0 ] && [ -r /dev/tty ]; then
      prompt_line ADMIN_USER "管理员账号（默认 ${ADMIN_USER}）: " || true
    fi
    if [ -z "$SECRET_ADMIN_PASSWORD" ]; then
      if [ "$NON_INTERACTIVE" = 1 ]; then
        fail_step "--mode=domain 首次部署需通过 stdin 提供 CHISA_SECRET_ADMIN_PASSWORD"
      fi
      prompt_secret SECRET_ADMIN_PASSWORD "管理员登录密码: " || fail_step "无法交互式读取管理员密码，请使用 --non-interactive 并通过 stdin 传入 CHISA_SECRET_ADMIN_PASSWORD"
    fi
    if [ -z "$SECRET_ADMIN_PASSWORD" ]; then
      fail_step "管理员登录密码不能为空"
    fi

    CHISABOT_AUTH_IMAGE=$(env_value "$ENV_FILE" "CHISABOT_IMAGE")
    CHISABOT_AUTH_IMAGE=${CHISABOT_AUTH_IMAGE:-local/chisabot:latest}
    GW_SECRET_PRESENT=0
    if [ -n "$(env_value "$ENV_FILE" "CHISABOT_GATEWAY_SECRET")" ]; then
      GW_SECRET_PRESENT=1
    fi

    # 与 docs/deploy.md 保持一致：显式传非机密 --env KEY=VAL（避免 sudo env_reset 丢失）、经 stdin 传密、容器内 Bun 计算 Argon2id 并设 0:1002 / 0640
    printf '%s' "$SECRET_ADMIN_PASSWORD" | $DOCKER_SUDO docker run --rm -i --user 0:0 \
      --entrypoint /usr/local/bin/bun \
      --env "CHISABOT_AUTH_USER=${ADMIN_USER}" \
      --env "CHISABOT_PUBLIC_ORIGIN=${PUBLIC_ORIGIN}" \
      --env "CHISABOT_HAS_IDENTITY_SECRET=${GW_SECRET_PRESENT}" \
      --mount "type=bind,source=${PUBLIC_DIR}/auth,target=/auth" \
      --mount "type=bind,source=${ENV_FILE},target=/tmp/chisabot.env,readonly" \
      "$CHISABOT_AUTH_IMAGE" -e '
        const fs = require("node:fs");
        const password = await new Response(Bun.stdin).text();
        const username = process.env.CHISABOT_AUTH_USER || "";
        const origin = process.env.CHISABOT_PUBLIC_ORIGIN || "";
        if (!username || username.length > 64 || !password || password.length > 1024 || new URL(origin).protocol !== "https:") {
          throw new Error("Invalid authentication input");
        }
        const cfg = {
          username,
          passwordHash: await Bun.password.hash(password, { algorithm: "argon2id" }),
          publicOrigin: new URL(origin).origin,
        };
        if (process.env.CHISABOT_HAS_IDENTITY_SECRET === "1") {
          const envText = fs.readFileSync("/tmp/chisabot.env", "utf8");
          const m = envText.match(/^CHISABOT_GATEWAY_SECRET=(.*)$/m);
          const sec = m ? m[1].trim().replace(/^["'\'']|["'\'']$/g, "") : "";
          if (sec.length >= 32) {
            cfg.identitySecret = sec;
          }
        }
        await Bun.write("/auth/config.json", JSON.stringify(cfg));
        fs.chownSync("/auth/config.json", 0, 1002);
        fs.chmodSync("/auth/config.json", 0o640);
      ' || fail_step "初始化 deploy/public/auth/config.json 失败"
    SECRET_ADMIN_PASSWORD=""
  fi

  # 6c) 创建默认空 magpie-private.conf（若不存在，权限严格保持 0600）
  MAGPIE_PRIV="${PUBLIC_DIR}/magpie-private.conf"
  if [ ! -f "$MAGPIE_PRIV" ]; then
    (umask 077; printf 'proxy_set_header Cookie "";\n' > "$MAGPIE_PRIV")
    chmod 600 "$MAGPIE_PRIV"
  fi

  # 6d) 在 umask 022 下渲染 Nginx 配置（0644，确保 nginx 工作进程可读）并启动公网网关
  (
    umask 022
    ENV_FILE="$ENV_FILE" \
    CHISABOT_DOMAIN="$DOMAIN" \
    CHISABOT_HTTPS_PORT="$HTTPS_PORT" \
    CHISABOT_CERT_NAME="$CERT_NAME" \
    sh "${PUBLIC_DIR}/render-nginx.sh"
  ) || fail_step "render-nginx.sh 渲染网关配置失败"
  chmod 644 "${PUBLIC_DIR}/nginx.generated.conf" 2>/dev/null || true

  $DOCKER_SUDO docker compose --env-file "$ENV_FILE" -p chisabot-public -f "${PUBLIC_DIR}/compose.yaml" config --quiet \
    || fail_step "deploy/public/compose.yaml 配置校验失败"
  $DOCKER_SUDO docker compose --env-file "$ENV_FILE" -p chisabot-public -f "${PUBLIC_DIR}/compose.yaml" run --rm --no-deps gateway nginx -t \
    || fail_step "Nginx 网关配置测试失败（nginx -t）"
  $DOCKER_SUDO docker compose --env-file "$ENV_FILE" -p chisabot-public -f "${PUBLIC_DIR}/compose.yaml" up -d --wait \
    || fail_step "HTTPS 登录网关启动失败"

  emit_step "gateway" "ok" "HTTPS 登录网关已就绪（${PUBLIC_ORIGIN}）"
fi

# ── Stage 7: health ──────────────────────────────────────────────────────
CURRENT_STAGE="health"
emit_step "health" "start" "正在检查 ChisaBot 服务健康状态…"

HEALTH_OK=0
_attempt=0
while [ "$_attempt" -lt 15 ]; do
  if curl -fsS --max-time 5 http://127.0.0.1:3001/health >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  _attempt=$((_attempt + 1))
  sleep 2
done
[ "$HEALTH_OK" = 1 ] || fail_step "主服务健康检查超时（http://127.0.0.1:3001/health 不可达）"

if [ "$MODE" = "domain" ]; then
  curl -fsS --max-time 5 http://127.0.0.1:3002/_internal/health >/dev/null 2>&1 \
    || fail_step "登录网关认证服务健康检查失败（http://127.0.0.1:3002/_internal/health）"
fi

VERSION_BODY=$(curl -fsS --max-time 5 http://127.0.0.1:3001/api/version 2>/dev/null || printf '')
APP_VERSION=$(extract_json_string "$VERSION_BODY" "version")
APP_COMMIT=$(extract_json_string "$VERSION_BODY" "commit")

if [ -z "$APP_VERSION" ] && [ -f "${INSTALL_DIR}/package.json" ]; then
  APP_VERSION=$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "${INSTALL_DIR}/package.json" | head -n 1)
fi
if [ -z "$APP_COMMIT" ] && [ -d "${INSTALL_DIR}/.git" ]; then
  APP_COMMIT=$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || printf '')
fi

if [ "$MODE" = "domain" ]; then
  if [ "$HTTPS_PORT" = "443" ]; then
    ENDPOINT="https://${DOMAIN}"
  else
    ENDPOINT="https://${DOMAIN}:${HTTPS_PORT}"
  fi
else
  ENDPOINT="http://127.0.0.1:3001"
fi

emit_step "health" "ok" "服务健康检查通过（${ENDPOINT}）"

printf '::CHISA_RESULT::{"ok":true,"accessMode":"%s","endpoint":"%s","version":"%s","commit":"%s"}\n' \
  "$(json_escape "$MODE")" \
  "$(json_escape "$ENDPOINT")" \
  "$(json_escape "$APP_VERSION")" \
  "$(json_escape "$APP_COMMIT")"
