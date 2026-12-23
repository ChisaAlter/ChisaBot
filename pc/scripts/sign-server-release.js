#!/usr/bin/env node
"use strict";
/**
 * 服务端发布清单 release.json 的生成、Ed25519 签名与校验（PLAT-06）。
 * 与 deploy/updater/chisabot-updater.py 的 canonical_manifest_bytes 保持同一规范化规则：
 * 去掉 signature 字段，键排序，无空格，UTF-8。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function canonicalizeManifest(manifest) {
  const payload = {};
  for (const key of Object.keys(manifest).sort()) {
    if (key === "signature") continue;
    payload[key] = manifest[key];
  }
  return Buffer.from(JSON.stringify(payload), "utf8");
}

function signManifest(manifest, privateKeyPem) {
  const payload = canonicalizeManifest(manifest);
  const signature = crypto.sign(null, payload, privateKeyPem).toString("base64");
  return { ...manifest, signature };
}

function verifyManifest(manifest, publicKeyPem) {
  if (!manifest || typeof manifest.signature !== "string" || !manifest.signature) {
    return false;
  }
  const payload = canonicalizeManifest(manifest);
  try {
    return crypto.verify(
      null,
      payload,
      publicKeyPem,
      Buffer.from(manifest.signature, "base64"),
    );
  } catch {
    return false;
  }
}

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}

function main(argv) {
  if (argv.includes("--verify")) {
    const manifestPath = argValue(argv, "--manifest");
    const pubkeyPath = argValue(argv, "--pubkey");
    if (!manifestPath || !pubkeyPath) throw new Error("--verify 需要 --manifest 与 --pubkey");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const ok = verifyManifest(manifest, fs.readFileSync(pubkeyPath, "utf8"));
    console.log(ok ? "release manifest signature ok" : "release manifest signature INVALID");
    return ok ? 0 : 1;
  }
  const out = argValue(argv, "--out");
  const keyPath = argValue(argv, "--key");
  const tag = argValue(argv, "--tag");
  const version = argValue(argv, "--version") || tag.replace(/^v/, "");
  const commit = argValue(argv, "--commit");
  const imageDigest = argValue(argv, "--image-digest");
  const image = argValue(argv, "--image") || "";
  const channel = argValue(argv, "--channel") || "stable";
  const publishedAt = argValue(argv, "--published-at") || new Date().toISOString();
  if (!out || !keyPath || !tag || !commit) {
    throw new Error("用法：--out release.json --key <ed25519.pem> --tag vX.Y.Z --commit <sha> [--image-digest sha256:...] [--image ref]");
  }
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`非法标签：${tag}`);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`非法 commit：${commit}`);
  if (imageDigest && !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
    throw new Error(`非法 imageDigest：${imageDigest}`);
  }
  const manifest = {
    version,
    tag,
    commit,
    channel,
    publishedAt,
    ...(imageDigest ? { imageDigest } : {}),
    ...(image ? { image } : {}),
  };
  const signed = signManifest(manifest, fs.readFileSync(keyPath, "utf8"));
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(signed, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(signed, null, 2));
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`sign-server-release 失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { canonicalizeManifest, signManifest, verifyManifest };
