#!/bin/sh
# Production nginx ↔ repo template sync (v0.1.34).
#
# Prevents silent drift (e.g. missing X-ChisaBot-Local-Caller clears) between
# deploy/public/nginx.conf and the live gateway conf on the host.
#
# Usage (from repo root or any cwd):
#   sh scripts/ops/sync-nginx.sh --check-repo          # CI / pre-merge: template + render round-trip
#   sh scripts/ops/sync-nginx.sh --check                # host: live conf must clear Local-Caller
#   sh scripts/ops/sync-nginx.sh --apply                # host: render → backup → install → nginx -t → reload
#   sh scripts/ops/sync-nginx.sh --apply --dry-run      # render + validate only (no write / reload)
#
# Env:
#   CHISABOT_PUBLIC_DIR   live gateway public dir (default /opt/chisabot-zh/public)
#   CHISABOT_REPO         repo root with deploy/public/nginx.conf (default: discovered)
#   CHISABOT_GATEWAY      gateway container (default chisabot-public-gateway)
#   CHISABOT_NGINX_CONF   Compose config path relative to CHISABOT_PUBLIC_DIR
#   CHISABOT_NGINX_LIVE   explicit host path for legacy installations
#   ENV_FILE              for render-nginx.sh (default $PUBLIC_DIR/../.env)
#
# Exit 0 = green. Non-zero = drift / validate fail — do not ignore (apply-or-fail).
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
REPO=${CHISABOT_REPO:-$ROOT}
PUBLIC_DIR=${CHISABOT_PUBLIC_DIR:-/opt/chisabot-zh/public}
GATEWAY=${CHISABOT_GATEWAY:-chisabot-public-gateway}
MODE=check-repo
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --check-repo) MODE=check-repo; shift ;;
    --check) MODE=check; shift ;;
    --apply) MODE=apply; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "sync-nginx: unknown arg $1" >&2; exit 64 ;;
  esac
done

fail() { printf 'sync-nginx: FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'sync-nginx: ok: %s\n' "$*"; }

TEMPLATE="$REPO/deploy/public/nginx.conf"
RENDER="$REPO/deploy/public/render-nginx.sh"
test -f "$TEMPLATE" || fail "missing template $TEMPLATE"
test -f "$RENDER" || fail "missing $RENDER"

if [ "$MODE" != check-repo ]; then
  ENV_FILE=${ENV_FILE:-$PUBLIC_DIR/../.env}
  selected=${CHISABOT_NGINX_CONF:-}
  if [ -z "$selected" ] && [ -f "$ENV_FILE" ]; then
    selected=$(sed -n 's/^CHISABOT_NGINX_CONF=//p' "$ENV_FILE" | tail -1 | tr -d '"'"'"' \r')
  fi
  case "$selected" in
    /*) LIVE=$selected ;;
    '') LIVE="$PUBLIC_DIR/nginx.conf"
        if [ ! -f "$LIVE" ]; then LIVE="$PUBLIC_DIR/nginx.generated.conf"; fi ;;
    *) LIVE="$PUBLIC_DIR/${selected#./}" ;;
  esac
  LIVE=${CHISABOT_NGINX_LIVE:-$LIVE}
fi

assert_local_caller_clears() {
  conf=$1
  label=$2
  test -f "$conf" || fail "missing $label ($conf)"
  passes=$(grep -Ec '^[[:space:]]*proxy_pass[[:space:]]+http://(127\.0\.0\.1:3001|chisabot_api)([/;]|$)' "$conf" || true)
  clears=$(grep -c 'proxy_set_header X-ChisaBot-Local-Caller "";' "$conf" || true)
  [ "$passes" -ge 6 ] || fail "$label has too few app proxy_pass to :3001/chisabot_api ($passes < 6)"
  [ "$clears" -ge "$passes" ] || fail "$label Local-Caller clears ($clears) < app proxies ($passes) — template drifted or live conf stale"
  ok "$label Local-Caller cleared on $passes app proxies"
}

assert_security_markers() {
  conf=$1
  label=$2
  for needle in \
    'proxy_set_header X-ChisaBot-Local-Caller "";' \
    'auth_request /_chisabot/auth-check;' \
    'location ^~ /api/devices/agent/' \
    'location ^~ /api/im/onebot/' \
    'location = /downloads/pc/latest.json {' \
    'location ^~ /p/'
  do
    grep -F "$needle" "$conf" >/dev/null || fail "$label missing marker: $needle"
  done
  ok "$label security markers present"
}

# Exercise the same renderer in CI and on the host. Never render in the checkout.
render() {
  tmpd=$(mktemp -d)
  trap 'rm -f "$tmpd/nginx.conf" "$tmpd/render-nginx.sh" "$tmpd/nginx.generated.conf" "$tmpd/nginx.generated.conf.tmp"; rmdir "$tmpd"' EXIT
  trap 'exit 130' INT TERM
  cp "$TEMPLATE" "$tmpd/nginx.conf"
  cp "$RENDER" "$tmpd/render-nginx.sh"
  ENV_FILE="$ENV_FILE" sh "$tmpd/render-nginx.sh" || fail "render-nginx.sh failed"
  out="$tmpd/nginx.generated.conf"
  assert_local_caller_clears "$out" "rendered"
  assert_security_markers "$out" "rendered"
}

case "$MODE" in
  check-repo)
    assert_local_caller_clears "$TEMPLATE" "repo template"
    assert_security_markers "$TEMPLATE" "repo template"
    export CHISABOT_DOMAIN=ci.example.test CHISABOT_CERT_NAME=ci.example.test
    export CHISABOT_HTTPS_PORT=8443 CHISABOT_MAGPIE_PORT=2053
    ENV_FILE=/dev/null
    render
    grep -F 'server_name ci.example.test;' "$out" >/dev/null \
      || fail "synthetic render lost server_name"
    ok "check-repo ALL GREEN"
    ;;
  check)
    assert_local_caller_clears "$LIVE" "live $LIVE"
    assert_security_markers "$LIVE" "live $LIVE"
    t_clears=$(grep -c 'proxy_set_header X-ChisaBot-Local-Caller "";' "$TEMPLATE" || true)
    l_clears=$(grep -c 'proxy_set_header X-ChisaBot-Local-Caller "";' "$LIVE" || true)
    [ "$l_clears" -ge "$t_clears" ] || fail "live Local-Caller clears ($l_clears) < template ($t_clears) — run: sh scripts/ops/sync-nginx.sh --apply"
    ok "check ALL GREEN (live matches template Local-Caller floor)"
    ;;
  apply)
    test -d "$PUBLIC_DIR" || fail "PUBLIC_DIR missing: $PUBLIC_DIR (set CHISABOT_PUBLIC_DIR)"
    case "$LIVE" in
      "$PUBLIC_DIR/nginx.generated.conf"|"$PUBLIC_DIR/nginx.conf") ;;
      *) fail "cannot install to unmanaged nginx config $LIVE" ;;
    esac
    # Prefer CHISABOT_DOMAIN from ENV_FILE; else derive from live nginx (<PROD_HOST> often has domain only in conf).
    if [ -z "${CHISABOT_DOMAIN:-}" ] && ! grep -q '^CHISABOT_DOMAIN=.' "$ENV_FILE" 2>/dev/null; then
      live_probe=$LIVE
      test -f "$live_probe" || fail "no CHISABOT_DOMAIN in env and no live nginx at $live_probe"
      D=$(grep -E '^[[:space:]]*server_name[[:space:]]+' "$live_probe" | head -1 | awk '{print $2}' | tr -d ';')
      [ -n "$D" ] || fail "could not parse server_name from $live_probe"
      P=$(grep -E '^[[:space:]]*listen[[:space:]]+[0-9]+[[:space:]]+ssl' "$live_probe" | head -1 | awk '{print $2}')
      M=$(grep -E '^[[:space:]]*listen[[:space:]]+[0-9]+[[:space:]]+ssl' "$live_probe" | sed -n '2p' | awk '{print $2}')
      P=${P:-8443}; M=${M:-2053}
      export CHISABOT_DOMAIN="$D" CHISABOT_HTTPS_PORT="$P" CHISABOT_MAGPIE_PORT="$M" CHISABOT_CERT_NAME="$D"
      ENV_FILE=/dev/null
      ok "derived domain=$D ports=$P/$M from live nginx"
    fi
    render
    if [ "$DRY" = 1 ]; then
      ok "dry-run: would install to $LIVE (nginx -t + reload skipped)"
      exit 0
    fi
    stamp=$(date +%Y%m%d%H%M%S)
    if [ -f "$LIVE" ]; then
      cp -a "$LIVE" "$LIVE.bak-nginx-sync-$stamp"
      ok "backed up $LIVE → $(basename "$LIVE").bak-nginx-sync-$stamp"
    fi
    cp "$out" "$LIVE"
    ok "installed rendered conf → $LIVE"
    if docker inspect "$GATEWAY" >/dev/null 2>&1; then
      docker exec "$GATEWAY" nginx -t || fail "nginx -t failed — restore bak-nginx-sync-$stamp"
      docker exec "$GATEWAY" nginx -s reload || fail "nginx reload failed"
      ok "gateway $GATEWAY: nginx -t + reload"
    else
      ok "gateway container $GATEWAY not running — conf written; start gateway to pick up"
    fi
    assert_local_caller_clears "$LIVE" "post-apply"
    ok "apply ALL GREEN"
    ;;
  *) fail "unknown mode $MODE" ;;
esac
