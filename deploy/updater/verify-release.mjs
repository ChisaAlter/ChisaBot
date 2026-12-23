#!/usr/bin/env node
/**
 * 校验服务端发布清单的 Ed25519 签名（deploy/updater/verify-release.sh 调用）。
 *
 * 用法：node verify-release.mjs <target-commit> <target-tree> <manifest.json> <keys.json>
 * 清单格式：
 *   {
 *     "scheme": "chisabot-server-release/v1",
 *     "commit": "<40 位 hex>",
 *     "tree": "<40 位 hex>",
 *     "version": "0.1.225",
 *     "signature": "<keyId>:<base64>"
 *   }
 * 签名消息（UTF-8，固定顺序，结尾换行）：
 *   chisabot-server-release/v1
 *   commit=<commit>
 *   tree=<tree>
 *   version=<version>
 *
 * 公钥表格式与 PC 端 pc/src/update-keys.json 相同：{ "keys": [{ "keyId", "publicKey" }] }。
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const SCHEME = "chisabot-server-release/v1";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX40 = /^[0-9a-f]{40}$/;
const SIG_RE = /^([0-9a-f]{8}):([A-Za-z0-9+/]{86}==)$/;

function fail(message) {
  console.error(`发布清单校验失败：${message}`);
  process.exit(1);
}

function text(value, name) {
  if (typeof value !== "string" || !value || /[\r\n]/.test(value)) {
    fail(`清单字段 ${name} 缺失或含换行`);
  }
  return value;
}

function parseKeys(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    fail(`公钥表不是合法 JSON：${error.message}`);
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.keys)) {
    fail("公钥表缺少 keys 数组");
  }
  const keys = new Map();
  for (const entry of data.keys) {
    if (!entry || typeof entry !== "object") fail("公钥表含无效项");
    const publicKey = entry.publicKey;
    if (typeof publicKey !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(publicKey)) {
      fail("公钥不是 32 字节 base64");
    }
    const rawKey = Buffer.from(publicKey, "base64");
    if (rawKey.length !== 32) fail("公钥不是 32 字节");
    const keyId = createHash("sha256").update(rawKey).digest("hex").slice(0, 8);
    if (entry.keyId !== undefined && entry.keyId !== keyId) {
      fail(`公钥表 keyId ${entry.keyId} 与公钥算出的 ${keyId} 不一致`);
    }
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
      format: "der",
      type: "spki",
    });
    keys.set(keyId, key);
  }
  return keys;
}

const [target, tree, manifestPath, keysPath] = process.argv.slice(2);
if (!target || !tree || !manifestPath || !keysPath) {
  fail("用法：verify-release.mjs <target> <tree> <manifest> <keys>");
}
if (!HEX40.test(target) || !HEX40.test(tree)) {
  fail("目标提交或树摘要不是 40 位 hex");
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  fail(`读不出发布清单 ${manifestPath}：${error.message}`);
}
if (!manifest || typeof manifest !== "object") fail("发布清单为空");
if (manifest.scheme !== SCHEME) fail(`发布清单 scheme 不是 ${SCHEME}`);
const commit = text(manifest.commit, "commit");
const manifestTree = text(manifest.tree, "tree");
const version = text(manifest.version, "version");
if (commit !== target) fail(`清单 commit ${commit} 与目标提交 ${target} 不一致`);
if (manifestTree !== tree) fail(`清单 tree ${manifestTree} 与目标树 ${tree} 不一致`);

const match = SIG_RE.exec(String(manifest.signature ?? "").trim());
if (!match) fail("发布清单缺少合法签名（应为 <keyId>:<base64>）");
const [, keyId, signatureBase64] = match;
const signature = Buffer.from(signatureBase64, "base64");
if (signature.length !== 64) fail("Ed25519 签名长度不是 64 字节");

let keys;
try {
  keys = parseKeys(readFileSync(keysPath, "utf8"));
} catch (error) {
  fail(`读不出公钥表 ${keysPath}：${error.message}`);
}
const key = keys.get(keyId);
if (!key) fail(`签名密钥 ${keyId} 不在公钥表里`);

const message = Buffer.from(
  `${[SCHEME, `commit=${commit}`, `tree=${manifestTree}`, `version=${version}`].join("\n")}\n`,
  "utf8",
);
if (!verify(null, message, key, signature)) fail("发布清单签名不符");
console.log(`发布清单校验通过：commit ${commit}（keyId ${keyId}）`);
