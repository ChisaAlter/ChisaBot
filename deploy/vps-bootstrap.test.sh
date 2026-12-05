#!/bin/sh
# deploy/vps-bootstrap.sh 离线自测脚本（POSIX sh，零真实 Docker/网络副作用）
set -eu

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="${REPO_ROOT}/deploy/vps-bootstrap.sh"

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/chisa-vps-bootstrap-test.XXXXXX")
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT INT TERM

PASS=0
FAIL=0

ok() {
  PASS=$((PASS + 1))
  printf 'PASS: %s\n' "$1"
}

fail() {
  FAIL=$((FAIL + 1))
  printf 'FAIL: %s\n' "$1" >&2
}

assert_contains() {
  _haystack=$1
  _needle=$2
  _label=$3
  if printf '%s' "$_haystack" | grep -F -- "$_needle" >/dev/null 2>&1; then
    ok "$_label"
  else
    fail "$_label (expected substring: $_needle)"
  fi
}

assert_not_contains() {
  _haystack=$1
  _needle=$2
  _label=$3
  if printf '%s' "$_haystack" | grep -F -- "$_needle" >/dev/null 2>&1; then
    fail "$_label (forbidden substring found: $_needle)"
  else
    ok "$_label"
  fi
}

# ── 1) 语法与可执行权限 ──────────────────────────────────────────────────
sh -n "$SCRIPT" && ok "sh -n deploy/vps-bootstrap.sh passes" || fail "sh -n failed"
[ -x "$SCRIPT" ] && ok "deploy/vps-bootstrap.sh is executable" || fail "script not executable"

# ── 2) 非法参数与禁止明文 CLI 密钥检查 ──────────────────────────────────
for _bad in \
  "--admin-password=secret123" \
  "--api-key=sk-12345" \
  "--mode=invalid" \
  "--dir=relative/path" \
  "--dir=/opt/../etc/chisabot" \
  "--https-port=70000" \
  "--mode=domain" \
  "--mode=domain --domain=https://bad.example.com" \
  "--mode=domain --domain=localhost"
do
  set +e
  # shellcheck disable=SC2086
  _out=$(sh "$SCRIPT" --non-interactive $_bad </dev/null 2>&1)
  _rc=$?
  set -e
  if [ "$_rc" -ne 0 ]; then
    ok "rejects bad args: $_bad"
  else
    fail "should have rejected bad args: $_bad (output: $_out)"
  fi
done

# ── 构造隔离的模拟工具链（docker / curl / install / sudo）与本地测试仓库 ─
MOCK_BIN="${TMP_ROOT}/bin"
mkdir -p "$MOCK_BIN"
DOCKER_LOG="${TMP_ROOT}/docker.log"
: > "$DOCKER_LOG"

cat > "${MOCK_BIN}/docker" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${CHISA_TEST_DOCKER_LOG}"
case "${1:-}" in
  --version)
    echo "Docker version 27.1.0, build mock"
    exit 0
    ;;
  info)
    exit 0
    ;;
  compose)
    shift
    case "$*" in
      *version*)
        echo "Docker Compose version v2.29.0"
        exit 0
        ;;
      *)
        exit 0
        ;;
    esac
    ;;
  run)
    # 模拟 certbot 容器创建证书（优先使用 --cert-name，回退 -d）
    case "$*" in
      *certbot/certbot*)
        _cert_mount=""
        _prev=""
        _domain=""
        _cert_name=""
        for _a in "$@"; do
          if [ "$_prev" = "-v" ]; then
            _cert_mount=${_a%%:*}
          elif [ "$_prev" = "-d" ]; then
            _domain=$_a
          elif [ "$_prev" = "--cert-name" ]; then
            _cert_name=$_a
          fi
          _prev=$_a
        done
        _live_name=${_cert_name:-$_domain}
        if [ -n "$_cert_mount" ] && [ -n "$_live_name" ]; then
          mkdir -p "${_cert_mount}/live/${_live_name}"
          printf 'MOCK-CERT\n' > "${_cert_mount}/live/${_live_name}/fullchain.pem"
          printf 'MOCK-KEY\n' > "${_cert_mount}/live/${_live_name}/privkey.pem"
        fi
        exit 0
        ;;
      *--entrypoint*/usr/local/bin/bun*)
        # 读取 stdin 密码并解析显式 --env KEY=VAL，模拟容器内 bun 哈希流程
        _pw=$(cat)
        if [ -z "$_pw" ]; then
          echo "empty password on stdin" >&2
          exit 1
        fi
        _auth_src=""
        _auth_user="${CHISABOT_AUTH_USER:-}"
        _pub_origin="${CHISABOT_PUBLIC_ORIGIN:-}"
        _prev=""
        for _a in "$@"; do
          if [ "$_prev" = "--env" ]; then
            case "$_a" in
              CHISABOT_AUTH_USER=*) _auth_user=${_a#CHISABOT_AUTH_USER=} ;;
              CHISABOT_PUBLIC_ORIGIN=*) _pub_origin=${_a#CHISABOT_PUBLIC_ORIGIN=} ;;
            esac
          fi
          case "$_a" in
            type=bind,source=*,target=/auth)
              _tmp=${_a#type=bind,source=}
              _auth_src=${_tmp%,target=/auth}
              ;;
          esac
          _prev=$_a
        done
        if [ -z "$_auth_src" ]; then
          echo "missing /auth mount" >&2
          exit 1
        fi
        if [ -z "$_auth_user" ] || [ -z "$_pub_origin" ]; then
          echo "missing explicit --env CHISABOT_AUTH_USER or CHISABOT_PUBLIC_ORIGIN" >&2
          exit 1
        fi
        printf '{"username":"%s","passwordHash":"$argon2id$mock","publicOrigin":"%s"}\n' \
          "$_auth_user" "$_pub_origin" > "${_auth_src}/config.json"
        chmod 640 "${_auth_src}/config.json"
        exit 0
        ;;
    esac
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
EOF
chmod +x "${MOCK_BIN}/docker"

cat > "${MOCK_BIN}/curl" <<'EOF'
#!/bin/sh
set -eu
_url=""
for _a in "$@"; do
  case "$_a" in
    http://*|https://*) _url=$_a ;;
  esac
done
case "$_url" in
  http://127.0.0.1:3001/health)
    printf '{"status":"ok"}\n'
    exit 0
    ;;
  http://127.0.0.1:3001/api/version)
    printf '{"version":"0.1.99","buildId":"test-build","commit":"abc1234def5678"}\n'
    exit 0
    ;;
  http://127.0.0.1:3002/_internal/health)
    printf '{"ok":true}\n'
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
EOF
chmod +x "${MOCK_BIN}/curl"

# 避免测试中触碰宿主机真实的 sudo
cat > "${MOCK_BIN}/sudo" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod +x "${MOCK_BIN}/sudo"

# 创建模拟远端安装目录的模板构建函数
make_fake_install_dir() {
  _target=$1
  mkdir -p "${_target}/deploy/public/auth" "${_target}/deploy/public/auth-web/brand"
  cp "${REPO_ROOT}/deploy/friend.env.example" "${_target}/deploy/friend.env.example"
  cp "${REPO_ROOT}/deploy/compose.yaml" "${_target}/deploy/compose.yaml"
  cp "${REPO_ROOT}/deploy/public/nginx.conf" "${_target}/deploy/public/nginx.conf"
  cp "${REPO_ROOT}/deploy/public/render-nginx.sh" "${_target}/deploy/public/render-nginx.sh"
  cp "${REPO_ROOT}/deploy/public/compose.yaml" "${_target}/deploy/public/compose.yaml"
  printf 'console.log("auth");\n' > "${_target}/deploy/public/auth/server.ts"
  printf '<html>login</html>\n' > "${_target}/deploy/public/auth-web/login.html"
  printf '<svg/>\n' > "${_target}/deploy/public/auth-web/brand/logo.svg"
  # 刻意先设为严格权限 0600/0700，验证脚本会将其修复为容器可读的 0644/0755
  chmod 600 "${_target}/deploy/public/auth/server.ts" "${_target}/deploy/public/auth-web/login.html" "${_target}/deploy/public/auth-web/brand/logo.svg"
  chmod 700 "${_target}/deploy/public/auth" "${_target}/deploy/public/auth-web" "${_target}/deploy/public/auth-web/brand"
  chmod +x "${_target}/deploy/public/render-nginx.sh"
  printf '{\n  "version": "0.1.99"\n}\n' > "${_target}/package.json"
  # 模拟 start.sh：校验 .env 存在、compose 仅绑 127.0.0.1:3001
  cat > "${_target}/deploy/start.sh" <<'EOS'
#!/bin/sh
set -eu
cd "$(dirname "$0")"
test -f .env
grep -q '127\.0\.0\.1:3001:3001' compose.yaml
echo "mock start.sh ok"
EOS
  chmod +x "${_target}/deploy/start.sh"
}

export CHISA_TEST_DOCKER_LOG="$DOCKER_LOG"
TEST_PATH="${MOCK_BIN}:${PATH}"

# ── 3) ssh-tunnel 首次非交互部署 + stdin 密钥注入 + 零泄露检查 ───────────
INSTALL_1="${TMP_ROOT}/install-ssh"
make_fake_install_dir "$INSTALL_1"
MODEL_SECRET='sk-test-secret/with#special&chars\end'

OUT_1=$(printf 'CHISA_SECRET_MODEL_API_KEY=%s\n' "$MODEL_SECRET" | \
  PATH="$TEST_PATH" sh "$SCRIPT" \
    --mode=ssh-tunnel \
    --dir="$INSTALL_1" \
    --provider=openai \
    --base-url=https://api.example.test/v1 \
    --model=gpt-4o-mini \
    --non-interactive 2>&1)

for _stage in preflight docker repo env app gateway health; do
  assert_contains "$OUT_1" "::CHISA_STEP::${_stage}::start::" "ssh-tunnel emits ${_stage} start"
  assert_contains "$OUT_1" "::CHISA_STEP::${_stage}::ok::" "ssh-tunnel emits ${_stage} ok"
done
assert_contains "$OUT_1" '::CHISA_RESULT::{"ok":true,"accessMode":"ssh-tunnel","endpoint":"http://127.0.0.1:3001","version":"0.1.99","commit":"abc1234def5678"}' "ssh-tunnel emits structured CHISA_RESULT JSON"
assert_not_contains "$OUT_1" "$MODEL_SECRET" "ssh-tunnel never leaks MODEL_API_KEY in output"

# 检查 .env 权限与内容
ENV_1="${INSTALL_1}/deploy/.env"
[ -f "$ENV_1" ] && ok "ssh-tunnel creates deploy/.env" || fail "missing deploy/.env"
_perm=$(stat -c '%a' "$ENV_1" 2>/dev/null || printf '600')
[ "$_perm" = "600" ] && ok "deploy/.env has mode 600" || fail "deploy/.env expected mode 600, got $_perm"

_gen_kek=$(sed -n 's/^KEY_ENCRYPTION_KEY=//p' "$ENV_1" | tail -n 1)
[ -n "$_gen_kek" ] && ok "KEY_ENCRYPTION_KEY generated when empty" || fail "KEY_ENCRYPTION_KEY empty"

_stored_api_key=$(sed -n 's/^OPENAI_API_KEY=//p' "$ENV_1" | tail -n 1)
if [ "$_stored_api_key" = "$MODEL_SECRET" ]; then
  ok "OPENAI_API_KEY preserves literal special characters safely"
else
  fail "OPENAI_API_KEY mismatch: got '$_stored_api_key'"
fi

# ── 4) 二次运行绝不覆盖已有 KEY_ENCRYPTION_KEY 与不删除卷 ────────────────
PRESERVED_KEK="KEEP_THIS_EXACT_EXISTING_KEY_ENCRYPTION_KEY_123456=="
printf 'KEY_ENCRYPTION_KEY=%s\nTRUSTED_ORIGINS=http://localhost:3001,http://127.0.0.1:3001\nCHISABOT_SINGLE_USER=true\n' \
  "$PRESERVED_KEK" > "$ENV_1"
chmod 600 "$ENV_1"
: > "$DOCKER_LOG"

OUT_2=$(PATH="$TEST_PATH" sh "$SCRIPT" --mode=ssh-tunnel --dir="$INSTALL_1" --non-interactive </dev/null 2>&1)
_after_kek=$(sed -n 's/^KEY_ENCRYPTION_KEY=//p' "$ENV_1" | tail -n 1)
if [ "$_after_kek" = "$PRESERVED_KEK" ]; then
  ok "re-run preserves existing KEY_ENCRYPTION_KEY untouched"
else
  fail "KEY_ENCRYPTION_KEY was overwritten: got '$_after_kek'"
fi
assert_contains "$OUT_2" "::CHISA_STEP::preflight::warn::" "re-run warns about existing install preservation"
assert_not_contains "$(cat "$DOCKER_LOG")" "volume rm" "re-run never deletes Docker volumes"

# ── 5) 拒绝 0.0.0.0:3001 或裸 3001:3001 暴露 ─────────────────────────────
INSTALL_BAD="${TMP_ROOT}/install-bad-bind"
make_fake_install_dir "$INSTALL_BAD"
sed -i 's/127\.0\.0\.1:3001:3001/0.0.0.0:3001:3001/' "${INSTALL_BAD}/deploy/compose.yaml"
set +e
OUT_BAD=$(PATH="$TEST_PATH" sh "$SCRIPT" --mode=ssh-tunnel --dir="$INSTALL_BAD" --non-interactive </dev/null 2>&1)
RC_BAD=$?
set -e
[ "$RC_BAD" -ne 0 ] && ok "refuses compose.yaml binding 0.0.0.0:3001" || fail "should refuse 0.0.0.0 bind"
assert_contains "$OUT_BAD" "::CHISA_STEP::env::error::" "0.0.0.0 refusal emits env error step"

# ── 6) domain 模式（existing 证书 + stdin 密码 + auth/config.json 保护） ─
INSTALL_DOM="${TMP_ROOT}/install-domain"
make_fake_install_dir "$INSTALL_DOM"
CERT_DIR_1="${TMP_ROOT}/certs-existing"
mkdir -p "${CERT_DIR_1}/live/chat.example.test"
printf 'CERT\n' > "${CERT_DIR_1}/live/chat.example.test/fullchain.pem"
printf 'KEY\n' > "${CERT_DIR_1}/live/chat.example.test/privkey.pem"
: > "$DOCKER_LOG"

ADMIN_PW='MySuperSecretAdmin#Pass2026!'
OUT_DOM=$(printf 'CHISA_SECRET_ADMIN_PASSWORD=%s\n' "$ADMIN_PW" | \
  PATH="$TEST_PATH" sh "$SCRIPT" \
    --mode=domain \
    --dir="$INSTALL_DOM" \
    --domain=chat.example.test \
    --https-port=8443 \
    --tls=existing \
    --cert-dir="$CERT_DIR_1" \
    --admin-user=owner \
    --non-interactive 2>&1)

assert_contains "$OUT_DOM" '::CHISA_RESULT::{"ok":true,"accessMode":"domain","endpoint":"https://chat.example.test:8443","version":"0.1.99","commit":"abc1234def5678"}' "domain mode emits correct HTTPS CHISA_RESULT"
assert_not_contains "$OUT_DOM" "$ADMIN_PW" "domain mode never leaks admin password in output"
assert_not_contains "$(cat "$DOCKER_LOG")" "$ADMIN_PW" "domain mode never passes admin password in docker CLI args"
[ -f "${INSTALL_DOM}/deploy/public/auth/config.json" ] && ok "domain mode creates auth/config.json" || fail "missing auth/config.json"
[ -d "${INSTALL_DOM}/deploy/public/auth-data" ] && ok "domain mode creates auth-data dir" || fail "missing auth-data"
[ -f "${INSTALL_DOM}/deploy/public/magpie-private.conf" ] && ok "domain mode creates magpie-private.conf" || fail "missing magpie-private.conf"
[ -f "${INSTALL_DOM}/deploy/public/nginx.generated.conf" ] && ok "domain mode runs render-nginx.sh" || fail "missing nginx.generated.conf"
assert_contains "$(cat "${INSTALL_DOM}/deploy/public/nginx.generated.conf")" "https://chat.example.test:8443" "rendered nginx.generated.conf targets configured domain and port"
assert_contains "$(cat "$DOCKER_LOG")" "-p chisabot-public" "domain mode starts chisabot-public compose stack"

# 二次 domain 运行不得覆盖既有 auth/config.json
printf '{"username":"preserved","passwordHash":"$argon2id$orig","publicOrigin":"https://chat.example.test:8443"}\n' \
  > "${INSTALL_DOM}/deploy/public/auth/config.json"
OUT_DOM_2=$(PATH="$TEST_PATH" sh "$SCRIPT" \
  --mode=domain \
  --dir="$INSTALL_DOM" \
  --domain=chat.example.test \
  --https-port=8443 \
  --tls=existing \
  --cert-dir="$CERT_DIR_1" \
  --non-interactive </dev/null 2>&1)
assert_contains "$(cat "${INSTALL_DOM}/deploy/public/auth/config.json")" '"username":"preserved"' "domain re-run preserves existing auth/config.json"
assert_contains "$OUT_DOM_2" "::CHISA_STEP::gateway::warn::" "domain re-run warns about preserving auth/config.json"

# ── 7) domain 模式 letsencrypt 自动触发 certbot 容器 ─────────────────────
INSTALL_LE="${TMP_ROOT}/install-le"
make_fake_install_dir "$INSTALL_LE"
CERT_DIR_LE="${TMP_ROOT}/certs-le"
: > "$DOCKER_LOG"

OUT_LE=$(printf 'CHISA_SECRET_ADMIN_PASSWORD=%s\n' "$ADMIN_PW" | \
  PATH="$TEST_PATH" sh "$SCRIPT" \
    --mode=domain \
    --dir="$INSTALL_LE" \
    --domain=le.example.test \
    --https-port=443 \
    --tls=letsencrypt \
    --cert-dir="$CERT_DIR_LE" \
    --admin-user=admin \
    --non-interactive 2>&1)
assert_contains "$(cat "$DOCKER_LOG")" "certbot/certbot certonly --standalone" "letsencrypt mode runs certbot container when cert missing"
assert_contains "$OUT_LE" '::CHISA_RESULT::{"ok":true,"accessMode":"domain","endpoint":"https://le.example.test","version":"0.1.99","commit":"abc1234def5678"}' "port 443 endpoint omits :443 cleanly"

# ── 8) 额外安全边界：裸端口 3001:3001、缺失已有证书、非交互缺管理员密码 ─
INSTALL_BARE="${TMP_ROOT}/install-bare-port"
make_fake_install_dir "$INSTALL_BARE"
sed -i 's/127\.0\.0\.1:3001:3001/3001:3001/' "${INSTALL_BARE}/deploy/compose.yaml"
set +e
OUT_BARE=$(PATH="$TEST_PATH" sh "$SCRIPT" --mode=ssh-tunnel --dir="$INSTALL_BARE" --non-interactive </dev/null 2>&1)
RC_BARE=$?
set -e
[ "$RC_BARE" -ne 0 ] && ok "refuses bare host port publish 3001:3001" || fail "should refuse bare 3001:3001"
assert_contains "$OUT_BARE" "::CHISA_STEP::env::error::" "bare port refusal emits env error step"

INSTALL_NOCERT="${TMP_ROOT}/install-nocert"
make_fake_install_dir "$INSTALL_NOCERT"
set +e
OUT_NOCERT=$(printf 'CHISA_SECRET_ADMIN_PASSWORD=%s\n' "$ADMIN_PW" | \
  PATH="$TEST_PATH" sh "$SCRIPT" \
    --mode=domain \
    --dir="$INSTALL_NOCERT" \
    --domain=nocert.example.test \
    --tls=existing \
    --cert-dir="${TMP_ROOT}/missing-certs" \
    --non-interactive 2>&1)
RC_NOCERT=$?
set -e
[ "$RC_NOCERT" -ne 0 ] && ok "fails when --tls=existing cert files are missing" || fail "should fail when existing cert missing"
assert_contains "$OUT_NOCERT" "::CHISA_STEP::gateway::error::" "missing cert emits gateway error step"

INSTALL_NOPW="${TMP_ROOT}/install-nopw"
make_fake_install_dir "$INSTALL_NOPW"
set +e
OUT_NOPW=$(PATH="$TEST_PATH" sh "$SCRIPT" \
  --mode=domain \
  --dir="$INSTALL_NOPW" \
  --domain=chat.example.test \
  --tls=existing \
  --cert-dir="$CERT_DIR_1" \
  --non-interactive </dev/null 2>&1)
RC_NOPW=$?
set -e
[ "$RC_NOPW" -ne 0 ] && ok "fails when --mode=domain --non-interactive lacks admin password" || fail "should fail without admin password"
assert_contains "$OUT_NOPW" "::CHISA_STEP::gateway::error::" "missing password emits gateway error step"

# ── 9) 文件权限矩阵：容器可读非机密资源 vs 机密文件严格权限 ────────────
assert_mode() {
  _path=$1
  _expected=$2
  _label=$3
  _actual=$(stat -c '%a' "$_path")
  if [ "$_actual" = "$_expected" ]; then
    ok "$_label (mode $_actual)"
  else
    fail "$_label (expected $_expected, got $_actual)"
  fi
}

assert_mode "${INSTALL_DOM}/deploy/.env" "600" "domain deploy/.env stays 0600"
assert_mode "${INSTALL_DOM}/deploy/public/magpie-private.conf" "600" "magpie-private.conf stays 0600"
assert_mode "${INSTALL_DOM}/deploy/public/auth/config.json" "640" "auth/config.json stays 0640"
assert_mode "${INSTALL_DOM}/deploy/public/auth-data" "700" "auth-data stays 0700"
assert_mode "${INSTALL_DOM}/deploy/public/auth" "755" "auth dir is 0755 for uid 1002"
assert_mode "${INSTALL_DOM}/deploy/public/auth/server.ts" "644" "auth/server.ts is 0644 for uid 1002"
assert_mode "${INSTALL_DOM}/deploy/public/auth-web" "755" "auth-web dir is 0755 for nginx"
assert_mode "${INSTALL_DOM}/deploy/public/auth-web/login.html" "644" "auth-web/login.html is 0644 for nginx"
assert_mode "${INSTALL_DOM}/deploy/public/auth-web/brand" "755" "auth-web/brand dir is 0755 for nginx"
assert_mode "${INSTALL_DOM}/deploy/public/auth-web/brand/logo.svg" "644" "auth-web/brand/logo.svg is 0644 for nginx"
assert_mode "${INSTALL_DOM}/deploy/public/nginx.generated.conf" "644" "nginx.generated.conf is 0644 for nginx"

# ── 10) 真实 git clone 走 umask 022，检出文件对容器非 root 可读 ──────────
SRC_GIT="${TMP_ROOT}/local-git-repo"
make_fake_install_dir "$SRC_GIT"
chmod 644 "${SRC_GIT}/deploy/public/auth/server.ts" "${SRC_GIT}/deploy/public/auth-web/login.html"
chmod 755 "${SRC_GIT}/deploy/public/auth" "${SRC_GIT}/deploy/public/auth-web"
(
  cd "$SRC_GIT"
  git init -q -b main
  git config user.email "test@chisabot.invalid"
  git config user.name "Test"
  git add .
  git commit -q -m "init"
)
CLONE_DIR="${TMP_ROOT}/cloned-install"
PATH="$TEST_PATH" sh "$SCRIPT" \
  --mode=ssh-tunnel \
  --dir="$CLONE_DIR" \
  --repo="$SRC_GIT" \
  --branch=main \
  --non-interactive </dev/null >/dev/null 2>&1
assert_mode "${CLONE_DIR}/deploy/compose.yaml" "644" "git clone creates world-readable 0644 files under umask 022"
assert_mode "${CLONE_DIR}/deploy" "755" "git clone creates 0755 directories under umask 022"
assert_mode "${CLONE_DIR}/deploy/.env" "600" "git clone deploy/.env still strictly 0600"

# ── 11) letsencrypt --cert-name != --domain 正确传递 --cert-name ─────────
INSTALL_CN="${TMP_ROOT}/install-certname"
make_fake_install_dir "$INSTALL_CN"
CERT_DIR_CN="${TMP_ROOT}/certs-cn"
: > "$DOCKER_LOG"
printf 'CHISA_SECRET_ADMIN_PASSWORD=%s\n' "$ADMIN_PW" | \
  PATH="$TEST_PATH" sh "$SCRIPT" \
    --mode=domain \
    --dir="$INSTALL_CN" \
    --domain=alt.example.test \
    --cert-name=custom-cert-name \
    --https-port=8443 \
    --tls=letsencrypt \
    --cert-dir="$CERT_DIR_CN" \
    --non-interactive >/dev/null 2>&1
assert_contains "$(cat "$DOCKER_LOG")" "--cert-name custom-cert-name -d alt.example.test" "letsencrypt passes explicit --cert-name to certbot"
[ -f "${CERT_DIR_CN}/live/custom-cert-name/fullchain.pem" ] && ok "certbot writes cert under custom --cert-name" || fail "missing custom --cert-name cert"

# ── 12) 非 root 免密 sudo 用户（DOCKER_SUDO=sudo）全链路可用 ──────────────
SUDO_BIN="${TMP_ROOT}/sudo-bin"
mkdir -p "$SUDO_BIN"
SUDO_LOG="${TMP_ROOT}/sudo.log"
: > "$SUDO_LOG"
export CHISA_TEST_SUDO_LOG="$SUDO_LOG"

cat > "${SUDO_BIN}/sudo" <<'EOF'
#!/bin/sh
set -eu
if [ "${1:-}" = "-n" ] && [ "${2:-}" = "true" ]; then
  exit 0
fi
printf '%s\n' "$*" >> "${CHISA_TEST_SUDO_LOG}"
if [ "${1:-}" = "install" ]; then
  # 非 root 测试环境忽略 -o/-g 属主变更，仅建目录设权限
  _dir=""
  for _a in "$@"; do _dir=$_a; done
  mkdir -p "$_dir"
  chmod 700 "$_dir"
  exit 0
fi
CHISA_VIA_SUDO=1 exec "$@"
EOF
chmod +x "${SUDO_BIN}/sudo"

# 模拟 docker socket 仅 root/sudo 可访问（无 CHISA_VIA_SUDO 时 docker info 失败）
cat > "${SUDO_BIN}/docker" <<'EOF'
#!/bin/sh
set -eu
if [ "${CHISA_VIA_SUDO:-0}" != "1" ] && [ "${1:-}" = "info" ]; then
  exit 1
fi
exec "${CHISA_MOCK_DOCKER_ORIG}" "$@"
EOF
chmod +x "${SUDO_BIN}/docker"
export CHISA_MOCK_DOCKER_ORIG="${MOCK_BIN}/docker"

INSTALL_SUDO="${TMP_ROOT}/install-sudo"
make_fake_install_dir "$INSTALL_SUDO"
CERT_DIR_SUDO="${TMP_ROOT}/certs-sudo"
mkdir -p "${CERT_DIR_SUDO}/live/sudo.example.test"
printf 'CERT\n' > "${CERT_DIR_SUDO}/live/sudo.example.test/fullchain.pem"
printf 'KEY\n' > "${CERT_DIR_SUDO}/live/sudo.example.test/privkey.pem"

OUT_SUDO=$(printf 'CHISA_SECRET_ADMIN_PASSWORD=%s\n' "$ADMIN_PW" | \
  PATH="${SUDO_BIN}:${MOCK_BIN}:${PATH}" sh "$SCRIPT" \
    --mode=domain \
    --dir="$INSTALL_SUDO" \
    --domain=sudo.example.test \
    --https-port=8443 \
    --tls=existing \
    --cert-dir="$CERT_DIR_SUDO" \
    --admin-user=sudoadmin \
    --non-interactive 2>&1)

assert_contains "$OUT_SUDO" '::CHISA_RESULT::{"ok":true,"accessMode":"domain","endpoint":"https://sudo.example.test:8443"' "DOCKER_SUDO=sudo domain deploy succeeds end-to-end"
assert_contains "$(cat "$SUDO_LOG")" "docker compose --env-file" "DOCKER_SUDO=sudo prefixes docker compose"
assert_contains "$(cat "$SUDO_LOG")" "sh ${INSTALL_SUDO}/deploy/start.sh" "DOCKER_SUDO=sudo prefixes deploy/start.sh"
assert_contains "$(cat "${INSTALL_SUDO}/deploy/public/auth/config.json")" '"username":"sudoadmin"' "sudo docker run receives explicit --env CHISABOT_AUTH_USER"
assert_not_contains "$(cat "$SUDO_LOG")" "$ADMIN_PW" "sudo invocation log never contains admin password"

printf '\nSummary: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
