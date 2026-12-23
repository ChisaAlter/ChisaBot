"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  canonicalizeManifest,
  signManifest,
  verifyManifest,
} = require("../scripts/sign-server-release");

describe("PLAT-06 server release manifest signing", () => {
  test("canonical JSON is key-sorted and excludes signature", () => {
    const manifest = {
      tag: "v0.1.225",
      version: "0.1.225",
      commit: "a".repeat(40),
      signature: "ignored",
    };
    assert.equal(
      canonicalizeManifest(manifest).toString("utf8"),
      `{"commit":"${"a".repeat(40)}","tag":"v0.1.225","version":"0.1.225"}`,
    );
  });

  test("Ed25519 signature verifies and tampering fails", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const manifest = {
      version: "0.1.225",
      tag: "v0.1.225",
      commit: "b".repeat(40),
      channel: "stable",
      imageDigest: `sha256:${"c".repeat(64)}`,
      publishedAt: "2026-12-24T00:00:00.000Z",
    };
    const signed = signManifest(manifest, privateKey.export({ type: "pkcs8", format: "pem" }));
    const pubPem = publicKey.export({ type: "spki", format: "pem" });
    assert.equal(verifyManifest(signed, pubPem), true);
    assert.equal(verifyManifest({ ...signed, commit: "d".repeat(40) }, pubPem), false);
    assert.equal(verifyManifest({ ...signed, signature: "" }, pubPem), false);
  });

  test("CLI writes a signed manifest that verifies with the public key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-release-manifest-"));
    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
      const keyPath = path.join(dir, "release-key.pem");
      const pubPath = path.join(dir, "release-pubkey.pem");
      const outPath = path.join(dir, "release.json");
      fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
      fs.writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }));
      const script = path.join(__dirname, "..", "scripts", "sign-server-release.js");
      const { execFileSync } = require("node:child_process");
      execFileSync(
        process.execPath,
        [
          script,
          "--out", outPath,
          "--key", keyPath,
          "--tag", "v0.1.225",
          "--version", "0.1.225",
          "--commit", "e".repeat(40),
          "--image-digest", `sha256:${"f".repeat(64)}`,
        ],
        { encoding: "utf8" },
      );
      const manifest = JSON.parse(fs.readFileSync(outPath, "utf8"));
      assert.equal(manifest.tag, "v0.1.225");
      assert.equal(verifyManifest(manifest, fs.readFileSync(pubPath, "utf8")), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
