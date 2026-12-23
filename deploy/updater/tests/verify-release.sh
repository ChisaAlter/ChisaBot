#!/bin/bash
# 发布校验脚本测试：真实 git 仓库 + Ed25519 签名清单 +（可用时）SSH 签名提交。
set -euo pipefail
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
UPDATER=$(cd "$HERE/.." && pwd -P)
PARENT=$(cd "${TMPDIR:-/tmp}" && (pwd -W 2>/dev/null || pwd -P))
ROOT=$(mktemp -d "$PARENT/chisabot-verify-test.XXXXXXXX")
cleanup() {
  case "$ROOT" in */chisabot-verify-test.*) rm -rf -- "$ROOT" ;; esac
}
trap cleanup EXIT
trap 'exit 130' INT TERM

cp "$UPDATER/verify-release.mjs" "$ROOT/verify-release.mjs"
git init -q --bare "$ROOT/mirror.git"
WORK="$ROOT/work"
git init -q "$WORK"
git -C "$WORK" config user.email test@example.invalid
git -C "$WORK" config user.name test
printf 'hello\n' > "$WORK/a.txt"
git -C "$WORK" add a.txt
git -C "$WORK" commit -q -m init
TARGET=$(git -C "$WORK" rev-parse HEAD)
TREE=$(git -C "$WORK" rev-parse 'HEAD^{tree}')
git -C "$WORK" push -q "$ROOT/mirror.git" HEAD:refs/heads/main

node - "$ROOT" "$TARGET" "$TREE" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [root, target, tree] = process.argv.slice(2);
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
const publicKeyB64 = rawPub.toString("base64");
const keyId = crypto.createHash("sha256").update(rawPub).digest("hex").slice(0, 8);
fs.writeFileSync(
  `${root}/release-keys.json`,
  JSON.stringify({ keys: [{ keyId, publicKey: publicKeyB64, label: "test" }] }, null, 2),
);
const version = "0.1.225";
const message = `chisabot-server-release/v1\ncommit=${target}\ntree=${tree}\nversion=${version}\n`;
const signature = crypto.sign(null, Buffer.from(message), privateKey).toString("base64");
fs.writeFileSync(
  `${root}/release-manifest.json`,
  JSON.stringify(
    {
      scheme: "chisabot-server-release/v1",
      commit: target,
      tree,
      version,
      signature: `${keyId}:${signature}`,
    },
    null,
    2,
  ),
);
NODE

run_verify() {
  CHISABOT_UPDATER_HOME="$ROOT" CHISABOT_UPDATE_VERIFY="${1:-required}" \
    bash "$UPDATER/verify-release.sh" "$TARGET"
}

run_verify required >/dev/null
echo "PASS manifest-valid"

cp "$ROOT/release-manifest.json" "$ROOT/manifest.good"
node -e 'const fs=require("fs");const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,"utf8"));m.commit="0".repeat(40);fs.writeFileSync(p,JSON.stringify(m))' "$ROOT/release-manifest.json"
if run_verify required >/dev/null 2>&1; then echo "FAIL tampered-commit accepted" >&2; exit 1; fi
echo "PASS manifest-tampered-commit"

cp "$ROOT/manifest.good" "$ROOT/release-manifest.json"
node -e 'const fs=require("fs");const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,"utf8"));m.signature=m.signature.slice(0,9)+"A"+m.signature.slice(10);fs.writeFileSync(p,JSON.stringify(m))' "$ROOT/release-manifest.json"
if run_verify required >/dev/null 2>&1; then echo "FAIL tampered-signature accepted" >&2; exit 1; fi
echo "PASS manifest-tampered-signature"

rm -f "$ROOT/release-manifest.json" "$ROOT/release-keys.json"
if run_verify required >/dev/null 2>&1; then echo "FAIL missing-trust-root accepted" >&2; exit 1; fi
echo "PASS missing-trust-root-rejected"
run_verify off >/dev/null
echo "PASS explicit-off"
run_verify warn >/dev/null 2>&1
echo "PASS warn-mode"

if command -v ssh-keygen >/dev/null 2>&1; then
  ssh-keygen -q -t ed25519 -N '' -f "$ROOT/sign_key"
  echo "test@example.invalid $(cat "$ROOT/sign_key.pub")" > "$ROOT/allowed_signers"
  git -C "$WORK" -c gpg.format=ssh -c user.signingkey="$ROOT/sign_key" \
    commit -q --allow-empty -S -m "signed release"
  TARGET=$(git -C "$WORK" rev-parse HEAD)
  git -C "$WORK" push -q "$ROOT/mirror.git" HEAD:refs/heads/main
  run_verify required >/dev/null
  echo "PASS ssh-signed-commit"
fi
