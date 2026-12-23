#!/bin/bash
# 服务端更新发布校验：在 update.sh 备份/构建/切换之前，确认目标提交来自可信发布者。
#
# 用法：verify-release.sh <40 位提交>
# 环境变量（config.env 或调用环境）：
#   CHISABOT_UPDATE_VERIFY=required|warn|off   默认 required（校验失败拒绝更新）
#   CHISABOT_UPDATE_ALLOWED_SIGNERS=<file>     SSH 签名 allowed_signers（git verify-commit）
#   CHISABOT_UPDATE_GNUPGHOME=<dir>            GPG keyring（git verify-commit）
#   CHISABOT_UPDATE_MANIFEST=<file>            Ed25519 签名发布清单（默认 $U/release-manifest.json）
#   CHISABOT_UPDATE_KEYS=<file>                发布公钥表（默认 $U/release-keys.json）
#
# 默认信任根放在 /opt/chisabot-updater（root 所有），不随仓库更新；攻击者即使推送 main，
# 也无法伪造受信签名或替换本机信任根。未配置任何信任根时默认拒绝更新。
set -uo pipefail
U=${CHISABOT_UPDATER_HOME:-/opt/chisabot-updater}
MIRROR="$U/mirror.git"
TARGET=${1:-}
MODE=${CHISABOT_UPDATE_VERIFY:-required}
MODE=$(printf '%s' "$MODE" | tr '[:upper:]' '[:lower:]')

warn() { echo "发布校验 | 警告：$*" >&2; }
fail() { echo "发布校验 | 失败：$*" >&2; exit 1; }

case "$TARGET" in *[!0-9a-f]*|'') fail "目标提交无效" ;; esac
[ ${#TARGET} -eq 40 ] || fail "目标提交必须是 40 位"
git --git-dir="$MIRROR" cat-file -e "${TARGET}^{commit}" 2>/dev/null \
  || fail "本机镜像里没有提交 ${TARGET:0:7}"

if [ "$MODE" = off ] || [ "$MODE" = 0 ] || [ "$MODE" = false ]; then
  warn "已按 CHISABOT_UPDATE_VERIFY=$MODE 跳过发布校验（仅建议本地演练使用）"
  exit 0
fi
if [ "$MODE" != required ] && [ "$MODE" != warn ]; then
  fail "CHISABOT_UPDATE_VERIFY 只能是 required / warn / off，当前是 $MODE"
fi

TREE=$(git --git-dir="$MIRROR" rev-parse "${TARGET}^{tree}" 2>/dev/null) \
  || fail "无法读取目标树摘要"

REASON=""
VERIFIED=""

# 1) 提交签名：SSH allowed_signers 或 GPG keyring。
SIGNERS=${CHISABOT_UPDATE_ALLOWED_SIGNERS:-$U/allowed_signers}
GNUPG_HOME=${CHISABOT_UPDATE_GNUPGHOME:-$U/gnupg}
if [ -f "$SIGNERS" ]; then
  if git --git-dir="$MIRROR" -c gpg.ssh.allowedSignersFile="$SIGNERS" \
    verify-commit --raw "$TARGET" >/dev/null 2>&1; then
    VERIFIED="SSH 提交签名（$SIGNERS）"
  else
    REASON="SSH 提交签名校验未通过（$SIGNERS）"
  fi
fi
if [ -z "$VERIFIED" ] && [ -d "$GNUPG_HOME" ]; then
  if GNUPGHOME="$GNUPG_HOME" git --git-dir="$MIRROR" \
    verify-commit --raw "$TARGET" >/dev/null 2>&1; then
    VERIFIED="GPG 提交签名（$GNUPG_HOME）"
  else
    REASON="${REASON:+$REASON；}GPG 提交签名校验未通过（$GNUPG_HOME）"
  fi
fi

# 2) Ed25519 签名发布清单（commit + tree + version）。
MANIFEST=${CHISABOT_UPDATE_MANIFEST:-$U/release-manifest.json}
KEYS=${CHISABOT_UPDATE_KEYS:-$U/release-keys.json}
if [ -z "$VERIFIED" ] && [ -f "$MANIFEST" ] && [ -f "$KEYS" ]; then
  if ! command -v node >/dev/null 2>&1; then
    REASON="${REASON:+$REASON；}宿主机没有 node，无法校验 Ed25519 发布清单"
  elif node "$U/verify-release.mjs" "$TARGET" "$TREE" "$MANIFEST" "$KEYS" >/dev/null 2>&1; then
    VERIFIED="Ed25519 发布清单（$MANIFEST）"
  else
    REASON="${REASON:+$REASON；}Ed25519 发布清单校验未通过（$MANIFEST）"
  fi
fi

if [ -n "$VERIFIED" ]; then
  echo "发布校验通过：${TARGET:0:7}（$VERIFIED）"
  exit 0
fi

if [ -z "$REASON" ]; then
  REASON="没有配置任何发布校验信任根"
fi
REASON="$REASON。请配置 CHISABOT_UPDATE_ALLOWED_SIGNERS / CHISABOT_UPDATE_GNUPGHOME / CHISABOT_UPDATE_MANIFEST+CHISABOT_UPDATE_KEYS，或显式设置 CHISABOT_UPDATE_VERIFY=off（不推荐）"

if [ "$MODE" = warn ]; then
  warn "$REASON"
  exit 0
fi
fail "$REASON"
