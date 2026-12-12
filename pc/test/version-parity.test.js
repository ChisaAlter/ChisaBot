"use strict";

const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check-version-parity.mjs");

const tempRoots = [];
let checkVersionParity;

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function createManifestFixture(overrides = {}) {
  const dir = makeTempDir("chisabot-version-parity-");
  const baseVersion = overrides.version ?? "0.1.220";
  const rootVersion =
    "rootVersion" in overrides ? overrides.rootVersion : baseVersion;
  const pcVersion =
    "pcVersion" in overrides ? overrides.pcVersion : baseVersion;
  const lockVersion =
    "lockVersion" in overrides ? overrides.lockVersion : baseVersion;
  const lockRootPkgVersion =
    "lockRootPkgVersion" in overrides
      ? overrides.lockRootPkgVersion
      : baseVersion;
  const extVersion =
    "extVersion" in overrides ? overrides.extVersion : baseVersion;
  const androidVersionName =
    "androidVersionName" in overrides
      ? overrides.androidVersionName
      : baseVersion;
  const androidVersionCode =
    "androidVersionCode" in overrides ? overrides.androidVersionCode : "400";

  writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "chisabot", version: rootVersion }, null, 2),
  );
  writeFile(
    path.join(dir, "pc", "package.json"),
    JSON.stringify({ name: "chisabot-pc", version: pcVersion }, null, 2),
  );
  writeFile(
    path.join(dir, "pc", "package-lock.json"),
    JSON.stringify(
      {
        name: "chisabot-pc",
        version: lockVersion,
        lockfileVersion: 3,
        packages: {
          "": {
            name: "chisabot-pc",
            version: lockRootPkgVersion,
          },
        },
      },
      null,
      2,
    ),
  );
  writeFile(
    path.join(dir, "browser-extension", "manifest.json"),
    JSON.stringify(
      { manifest_version: 3, name: "ChisaBot", version: extVersion },
      null,
      2,
    ),
  );

  const gradleLines = ["android {", "    defaultConfig {"];
  if (androidVersionCode !== null) {
    gradleLines.push(
      `        versionCode = ${androidVersionCode} // monotonic`,
    );
  }
  if (androidVersionName !== null) {
    gradleLines.push(`        versionName = "${androidVersionName}"`);
  }
  gradleLines.push("    }", "}");
  writeFile(
    path.join(dir, "android", "app", "build.gradle.kts"),
    `${gradleLines.join("\n")}\n`,
  );

  return dir;
}

before(async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  checkVersionParity = mod.checkVersionParity;
});

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-version-parity", () => {
  test("passes when all five manifests match", () => {
    const dir = createManifestFixture({
      version: "0.2.5",
      androidVersionCode: "405",
    });
    const res = checkVersionParity({ rootDir: dir });
    assert.equal(res.ok, true);
    assert.equal(res.version, "0.2.5");
    assert.equal(res.versionCode, 405);
    assert.deepEqual(res.errors, []);
  });

  test("ignores internal workspace packages pinned to another version", () => {
    const dir = createManifestFixture({ version: "0.1.220" });
    for (const pkg of [
      "app/package.json",
      "server/package.json",
      "agent-computer/package.json",
      "runtime/dsh/package.json",
    ]) {
      writeFile(
        path.join(dir, pkg),
        JSON.stringify({ name: pkg, version: "0.1.152" }),
      );
    }
    const res = checkVersionParity({ rootDir: dir });
    assert.equal(res.ok, true);
    assert.equal(res.version, "0.1.220");
  });

  test("passes on the real repository manifests", () => {
    const res = checkVersionParity({ rootDir: REPO_ROOT });
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
    assert.match(res.version, /^\d+\.\d+\.\d+$/);
    assert.equal(
      Number.isInteger(res.versionCode) && res.versionCode > 0,
      true,
    );
  });

  for (const [name, overrides, expectedMention] of [
    [
      "root package.json drift",
      { rootVersion: "0.1.219" },
      "package.json=0.1.219",
    ],
    [
      "pc/package.json drift",
      { pcVersion: "0.1.219" },
      "pc/package.json=0.1.219",
    ],
    [
      "pc/package-lock.json top-level version drift",
      { lockVersion: "0.1.219" },
      "pc/package-lock.json=0.1.219",
    ],
    [
      'pc/package-lock.json packages[""].version drift',
      { lockRootPkgVersion: "0.1.219" },
      'pc/package-lock.json#packages[""]=0.1.219',
    ],
    [
      "browser-extension/manifest.json drift",
      { extVersion: "0.1.192" },
      "browser-extension/manifest.json=0.1.192",
    ],
    [
      "android/app/build.gradle.kts versionName drift",
      { androidVersionName: "0.1.219" },
      "android/app/build.gradle.kts=0.1.219",
    ],
  ]) {
    test(`fails on ${name}`, () => {
      const dir = createManifestFixture(overrides);
      const res = checkVersionParity({ rootDir: dir });
      assert.equal(res.ok, false);
      assert.equal(res.version, null);
      assert.ok(
        res.errors.some((e) => e.includes(expectedMention)),
        `expected error mentioning ${expectedMention}, got: ${res.errors.join(" | ")}`,
      );
    });
  }

  test("fails on invalid semver format", () => {
    const dir = createManifestFixture({ extVersion: "0.1.220-beta.1" });
    const res = checkVersionParity({ rootDir: dir });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) =>
        e.includes("browser-extension/manifest.json#version"),
      ),
    );
  });

  test("fails on missing or non-positive android versionCode", () => {
    const missingCodeDir = createManifestFixture({ androidVersionCode: null });
    const missingRes = checkVersionParity({ rootDir: missingCodeDir });
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.errors.some((e) => e.includes("versionCode")));

    const zeroCodeDir = createManifestFixture({ androidVersionCode: "0" });
    const zeroRes = checkVersionParity({ rootDir: zeroCodeDir });
    assert.equal(zeroRes.ok, false);
    assert.ok(zeroRes.errors.some((e) => e.includes("versionCode")));

    const negCodeDir = createManifestFixture({ androidVersionCode: "-5" });
    const negRes = checkVersionParity({ rootDir: negCodeDir });
    assert.equal(negRes.ok, false);
    assert.ok(negRes.errors.some((e) => e.includes("versionCode")));
  });

  test("validates optional --tag match and mismatch", () => {
    const dir = createManifestFixture({ version: "0.1.220" });

    const matched = checkVersionParity({ rootDir: dir, tag: "v0.1.220" });
    assert.equal(matched.ok, true);
    assert.equal(matched.version, "0.1.220");

    const mismatched = checkVersionParity({ rootDir: dir, tag: "v0.1.221" });
    assert.equal(mismatched.ok, false);
    assert.ok(
      mismatched.errors.some(
        (e) => e.includes("v0.1.221") && e.includes("v0.1.220"),
      ),
    );

    const noPrefix = checkVersionParity({ rootDir: dir, tag: "0.1.220" });
    assert.equal(noPrefix.ok, false);
  });

  test("CLI exits 0 on parity, 1 with ::error:: on mismatch, 2 on bad args", () => {
    const okDir = createManifestFixture({ version: "0.1.220" });
    const okRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--tag", "v0.1.220"],
      { cwd: okDir, encoding: "utf8" },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /version parity ok: 0\.1\.220/);

    const badDir = createManifestFixture({ extVersion: "0.1.192" });
    const failRun = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: badDir,
      encoding: "utf8",
    });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /^::error::check-version-parity:/m);
    assert.match(failRun.stderr, /browser-extension\/manifest\.json=0\.1\.192/);

    const badArgsRun = spawnSync(process.execPath, [SCRIPT_PATH, "--unknown"], {
      cwd: okDir,
      encoding: "utf8",
    });
    assert.equal(badArgsRun.status, 2);
  });
});
