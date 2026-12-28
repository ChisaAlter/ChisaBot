#!/bin/sh
# PRD-P0-02 residual: block Magpie / other shared-Docker-net sidecars from
# *initiating* TCP to the app admin port. App -> Magpie (:3425 / :3430) stays
# open; replies ride ESTABLISHED. Host scrape 127.0.0.1:3001 is untouched
# (does not traverse DOCKER-USER).
#
#   sh scripts/ops/isolate-sidecar-app.sh --apply    # idempotent (needs root + iptables)
#   sh scripts/ops/isolate-sidecar-app.sh --check    # rules present for every live peer
#   sh scripts/ops/isolate-sidecar-app.sh --verify   # live probe Magpie!-App + App->Magpie
#   sh scripts/ops/isolate-sidecar-app.sh remove
#
# Env:
#   CHISABOT_APP_CONTAINER   default chisabot-zh
#   CHISABOT_APP_PORT        default 3001
#   CHISABOT_ISOLATE_NETWORKS  optional comma list; default = every user network the app is on
#   CHISABOT_MAGPIE_CONTAINER  default magpie (for --verify)
#
# Reboot: DOCKER-USER rules are ephemeral - enable deploy/magpie-isolate.service
# (or re-run --apply from deploy-serial / start.sh). See docs/deploy.md.
set -eu

APP=${CHISABOT_APP_CONTAINER:-chisabot-zh}
PORT=${CHISABOT_APP_PORT:-3001}
MAGPIE=${CHISABOT_MAGPIE_CONTAINER:-magpie}
COMMENT=chisabot-sidecar-iso
MODE=${1:-}

case "$MODE" in
  --apply|apply) MODE=apply ;;
  --check|check) MODE=check ;;
  --verify|verify) MODE=verify ;;
  remove|--remove) MODE=remove ;;
  -h|--help|help|"")
    sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    printf 'isolate-sidecar-app: unknown mode %s (want --apply|--check|--verify|remove)\n' "$MODE" >&2
    exit 2
    ;;
esac

fail() { printf 'isolate-sidecar-app: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok: %s\n' "$*"; }

command -v docker >/dev/null 2>&1 || fail "need docker"
# systemd / 精简 PATH 经常不含 sbin，iptables 却装在 /usr/sbin。
if ! command -v iptables >/dev/null 2>&1; then
  for dir in /usr/sbin /sbin /usr/local/sbin /usr/bin /bin; do
    if [ -x "$dir/iptables" ]; then
      PATH="$dir:$PATH"
      break
    fi
  done
fi
command -v iptables >/dev/null 2>&1 || fail "need iptables (not in PATH, /usr/sbin or /sbin)"

# Same-bridge traffic only hits DOCKER-USER when br_netfilter is on.
ensure_bridge_nf() {
  if [ "$(id -u)" != 0 ]; then
    fail "br_netfilter/sysctl need root"
  fi
  if [ ! -e /proc/sys/net/bridge/bridge-nf-call-iptables ]; then
    modprobe br_netfilter 2>/dev/null || fail "modprobe br_netfilter failed (same-bridge DROP needs it)"
  fi
  [ -e /proc/sys/net/bridge/bridge-nf-call-iptables ] || fail "br_netfilter sysctl missing after modprobe"
  cur=$(cat /proc/sys/net/bridge/bridge-nf-call-iptables)
  if [ "$cur" != 1 ]; then
    sysctl -w net.bridge.bridge-nf-call-iptables=1 >/dev/null
    sysctl -w net.bridge.bridge-nf-call-ip6tables=1 >/dev/null
  fi
  # Persist across reboot (idempotent drop-in).
  if [ -d /etc/sysctl.d ]; then
    cat > /etc/sysctl.d/99-chisabot-sidecar-iso.conf <<'SYSCTL'
# ChisaBot PRD-P0-02: same-bridge sidecar DROP via DOCKER-USER needs br_netfilter.
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
SYSCTL
  fi
  # Ensure module on boot when systemd-modules-load is available.
  if [ -d /etc/modules-load.d ]; then
    printf 'br_netfilter\n' > /etc/modules-load.d/chisabot-sidecar-iso.conf
  fi
  ok "br_netfilter on (bridge-nf-call-iptables=1)"
}

if ! docker inspect "$APP" >/dev/null 2>&1; then
  if [ "$MODE" = check ] || [ "$MODE" = verify ]; then
    ok "app container $APP not running - skip"
    exit 0
  fi
  fail "app container $APP not found (start ChisaBot first)"
fi

# Collect user networks the app is on into $NETS (newline-separated).
NETS=""
if [ -n "${CHISABOT_ISOLATE_NETWORKS:-}" ]; then
  NETS=$(printf '%s' "$CHISABOT_ISOLATE_NETWORKS" | tr ',' '\n' | sed '/^$/d')
else
  NETS=$(docker inspect -f '{{range $k, $_ := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$APP" | while IFS= read -r n; do
    case "$n" in bridge|host|none|"") continue ;; *) printf '%s\n' "$n" ;; esac
  done)
fi

app_ip_on() {
  docker inspect -f "{{(index .NetworkSettings.Networks \"$1\").IPAddress}}" "$APP" 2>/dev/null | tr -d '\r'
}

# Write peer lines "name ip" for network $1 to stdout.
peers_on() {
  docker network inspect -f '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}' "$1" 2>/dev/null \
    | while IFS= read -r line; do
        name=${line%% *}
        addr=${line#* }
        ip=${addr%%/*}
        if [ -z "$name" ] || [ -z "$ip" ]; then continue; fi
        [ "$name" = "$APP" ] && continue
        printf '%s %s\n' "$name" "$ip"
      done
}

net_runtime_owner() {
  docker network inspect -f '{{if .Labels}}{{index .Labels "chisabot.runtime-owner"}}{{end}}' "$1" 2>/dev/null | tr -d '\r'
}

# Per-account DSH runtimes (deploy/dsh/accounts.mjs) sit on dedicated point-to-point
# networks labelled chisabot.runtime-owner=<owner> and must call back into
# http://chisabot-api:$PORT/api/internal/dsh-tools for host tools and model gateways.
# Sidecars (magpie, new-api, etc.) never carry matching runtime-owner + runtime-family labels.
is_authorized_runtime_peer() {
  r_net=$1
  r_peer=$2
  r_net_owner=$(net_runtime_owner "$r_net")
  case "$r_net_owner" in ""|"<no value>") return 1 ;; esac
  r_peer_owner=$(docker inspect -f '{{if .Config.Labels}}{{index .Config.Labels "chisabot.runtime-owner"}}{{end}}' "$r_peer" 2>/dev/null | tr -d '\r') || return 1
  r_peer_family=$(docker inspect -f '{{if .Config.Labels}}{{index .Config.Labels "chisabot.runtime-family"}}{{end}}' "$r_peer" 2>/dev/null | tr -d '\r') || return 1
  case "$r_peer_family" in ""|"<no value>") return 1 ;; esac
  [ "$r_peer_owner" = "$r_net_owner" ]
}

rule_exists() { iptables -t filter -C DOCKER-USER "$@" 2>/dev/null; }

rule_add() {
  rule_exists "$@" && return 0
  iptables -t filter -I DOCKER-USER "$@"
}

rule_del() {
  while rule_exists "$@"; do
    iptables -t filter -D DOCKER-USER "$@" || break
  done
}

prune_stale_rules() {
  keep_drops=$1
  keep_returns=$2
  rules_snapshot=$(iptables -t filter -S DOCKER-USER 2>/dev/null || true)
  [ -n "$rules_snapshot" ] || return 0
  printf '%s\n' "$rules_snapshot" | while IFS= read -r rline; do
    case "$rline" in
      *"--comment $COMMENT"*|*"--comment \"$COMMENT\""*) ;;
      *) continue ;;
    esac
    old_dst=$(printf '%s\n' "$rline" | sed -n 's/.* -d \([0-9.]*\)\(\/32\)\{0,1\} .*/\1/p')
    [ -n "$old_dst" ] || continue
    case "$rline" in
      *" -j DROP")
        old_src=$(printf '%s\n' "$rline" | sed -n 's/.* -s \([0-9.]*\)\(\/32\)\{0,1\} .*/\1/p')
        old_dport=$(printf '%s\n' "$rline" | sed -n 's/.* --dport \([0-9]*\) .*/\1/p')
        if [ -z "$old_src" ] || [ "$old_dport" != "$PORT" ]; then continue; fi
        if ! printf '%s\n' "$keep_drops" | grep -Fxq "$old_src $old_dst"; then
          rule_del -s "$old_src" -d "$old_dst" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP
          ok "pruned stale DROP $old_src -> $old_dst:$PORT"
        fi
        ;;
      *" -j RETURN")
        if ! printf '%s\n' "$keep_returns" | grep -Fxq "$old_dst"; then
          rule_del -d "$old_dst" -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment "$COMMENT" -j RETURN
          ok "pruned stale RETURN for $old_dst"
        fi
        ;;
    esac
  done
}

apply_or_remove() {
  action=$1
  active_drops=""
  active_returns=""
  if [ -z "$NETS" ]; then
    prune_stale_rules "" ""
    ok "no user networks on $APP - nothing to isolate"
    return 0
  fi
  while IFS= read -r net; do
    [ -n "$net" ] || continue
    app_ip=$(app_ip_on "$net")
    case "$app_ip" in
      [0-9]*.[0-9]*.[0-9]*.[0-9]*) ;;
      *) continue ;;
    esac
    net_peers=$(peers_on "$net")
    has_sidecar=0
    if [ -n "$net_peers" ]; then
      while IFS= read -r pline; do
        [ -n "$pline" ] || continue
        peer_name=${pline%% *}
        peer_ip=${pline#* }
        if is_authorized_runtime_peer "$net" "$peer_name"; then
          rule_del -s "$peer_ip" -d "$app_ip" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP
          if [ "$action" = apply ]; then
            ok "ALLOW $peer_name($peer_ip) -> $APP($app_ip):$PORT on $net (account runtime)"
          fi
          continue
        fi
        has_sidecar=1
        if [ "$action" = apply ]; then
          active_drops="${active_drops}${peer_ip} ${app_ip}
"
          rule_add -s "$peer_ip" -d "$app_ip" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP
          ok "DROP $peer_name($peer_ip) -> $APP($app_ip):$PORT on $net"
        else
          rule_del -s "$peer_ip" -d "$app_ip" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP
          ok "removed DROP $peer_name -> $APP:$PORT on $net"
        fi
      done <<EOF
$net_peers
EOF
    fi
    if [ "$action" = apply ] && [ "$has_sidecar" = 1 ]; then
      active_returns="${active_returns}${app_ip}
"
      rule_add -d "$app_ip" -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment "$COMMENT" -j RETURN
    else
      rule_del -d "$app_ip" -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment "$COMMENT" -j RETURN
    fi
  done <<EOF
$NETS
EOF
  prune_stale_rules "$active_drops" "$active_returns"
  ok "$action done (comment=$COMMENT port=$PORT)"
}

check_rules() {
  if [ -e /proc/sys/net/bridge/bridge-nf-call-iptables ]; then
    nf=$(cat /proc/sys/net/bridge/bridge-nf-call-iptables)
    [ "$nf" = 1 ] || fail "bridge-nf-call-iptables=$nf (need 1 or same-bridge DROP is a no-op) — run --apply"
  else
    fail "br_netfilter not loaded — run --apply"
  fi
  peers_seen=0
  missing=0
  if [ -z "$NETS" ]; then
    ok "no user networks on $APP - isolation N/A"
    return 0
  fi
  while IFS= read -r net; do
    [ -n "$net" ] || continue
    app_ip=$(app_ip_on "$net")
    case "$app_ip" in
      [0-9]*.[0-9]*.[0-9]*.[0-9]*) ;;
      *) continue ;;
    esac
    net_peers=$(peers_on "$net")
    has_sidecar=0
    if [ -n "$net_peers" ]; then
      while IFS= read -r pline; do
        [ -n "$pline" ] || continue
        peer_name=${pline%% *}
        peer_ip=${pline#* }
        if is_authorized_runtime_peer "$net" "$peer_name"; then
          if rule_exists -s "$peer_ip" -d "$app_ip" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP; then
            printf 'unexpected DROP blocking account runtime %s(%s) -> %s:%s on %s\n' "$peer_name" "$peer_ip" "$APP" "$PORT" "$net" >&2
            missing=$((missing + 1))
          else
            ok "runtime allowed: $peer_name -> $APP:$PORT ($net)"
          fi
          continue
        fi
        has_sidecar=1
        peers_seen=$((peers_seen + 1))
        if ! rule_exists -s "$peer_ip" -d "$app_ip" -p tcp --dport "$PORT" -m comment --comment "$COMMENT" -j DROP; then
          printf 'missing DROP %s(%s) -> %s:%s on %s\n' "$peer_name" "$peer_ip" "$APP" "$PORT" "$net" >&2
          missing=$((missing + 1))
        else
          ok "rule present: $peer_name -> $APP:$PORT ($net)"
        fi
      done <<EOF
$net_peers
EOF
    fi
    if [ "$has_sidecar" = 1 ]; then
      if ! rule_exists -d "$app_ip" -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment "$COMMENT" -j RETURN; then
        printf 'missing ESTABLISHED RETURN for app %s on %s\n' "$app_ip" "$net" >&2
        missing=$((missing + 1))
      fi
    fi
  done <<EOF
$NETS
EOF
  [ "$missing" = 0 ] || fail "$missing isolation rule(s) missing or misconfigured - run: sh scripts/ops/isolate-sidecar-app.sh --apply"
  if [ "$peers_seen" = 0 ]; then
    ok "no sidecar peers on app networks - isolation N/A"
    return 0
  fi
  ok "all $peers_seen sidecar->app:$PORT DROP rules present"
}

verify_runtime_reachability() {
  [ -n "${NETS:-}" ] || return 0
  while IFS= read -r net; do
    [ -n "$net" ] || continue
    app_ip=$(app_ip_on "$net")
    case "$app_ip" in
      [0-9]*.[0-9]*.[0-9]*.[0-9]*) ;;
      *) continue ;;
    esac
    net_peers=$(peers_on "$net")
    [ -n "$net_peers" ] || continue
    while IFS= read -r pline; do
      [ -n "$pline" ] || continue
      peer_name=${pline%% *}
      is_authorized_runtime_peer "$net" "$peer_name" || continue
      if out=$(docker exec "$peer_name" /usr/local/bin/node -e "fetch('http://$app_ip:$PORT/health',{signal:AbortSignal.timeout(3000)}).then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(e=>{console.error(String(e));process.exit(1)})" 2>&1); then
        ok "Runtime $peer_name->$APP($app_ip):$PORT/health reachable (HTTP $(printf '%s' "$out" | head -1))"
      else
        printf '%s\n' "$out" >&2
        fail "Runtime $peer_name->$APP($app_ip):$PORT/health blocked or unreachable"
      fi
    done <<EOF
$net_peers
EOF
  done <<EOF
$NETS
EOF
}

verify_live() {
  check_rules
  if command -v verify_runtime_reachability >/dev/null 2>&1; then
    verify_runtime_reachability
  fi
  if ! docker inspect "$MAGPIE" >/dev/null 2>&1; then
    ok "Magpie container $MAGPIE not running - skip live probe"
    return 0
  fi
  probe_exit=0
  probe_http=$(docker exec "$MAGPIE" curl --noproxy '*' -sS --connect-timeout 2 --max-time 3 \
    -o /dev/null -w '%{http_code}' "http://$APP:$PORT/api/version") || probe_exit=$?
  case "$probe_exit:$probe_http" in
    7:000|28:000) ok "Magpie!-$APP:$PORT (connection refused or timed out)" ;;
    0:*|*:[1-5][0-9][0-9]) fail "Magpie can still reach $APP:$PORT (HTTP $probe_http) - isolation not effective" ;;
    *) fail "Magpie isolation probe failed (curl/exec exit $probe_exit); isolation was not verified" ;;
  esac
  if out=$(docker exec "$APP" node -e "fetch('http://magpie:3425/v1/models').then(r=>{console.log(r.status);process.exit(0)}).catch(e=>{console.error(String(e));process.exit(1)})" 2>&1); then
    ok "App->magpie:3425 still reachable (HTTP $(printf '%s' "$out" | head -1))"
  else
    printf '%s\n' "$out" >&2
    fail "App->magpie:3425 broken - isolation must not break Magpie↔ChisaBot model path"
  fi
}

case "$MODE" in
  apply) ensure_bridge_nf; apply_or_remove apply ;;
  remove) apply_or_remove remove ;;
  check) check_rules ;;
  verify) verify_live ;;
esac

printf '\nisolate-sidecar-app: %s ALL GREEN\n' "$MODE"
