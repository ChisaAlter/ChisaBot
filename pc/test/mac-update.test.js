"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const macUpdate = require("../src/mac-update");
const updater = require("../src/updater");

const tempRoots = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function writeApp(root, name, { version, bundleId, executable = "ChisaBot", marker = "old" }) {
  const appPath = path.join(root, `${name}.app`);
  const contents = path.join(appPath, "Contents");
  const macos = path.join(contents, "MacOS");
  fs.mkdirSync(macos, { recursive: true });
  fs.writeFileSync(
    path.join(contents, "Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: bundleId,
      CFBundleShortVersionString: version,
      CFBundleExecutable: executable,
    }),
  );
  const execPath = path.join(macos, executable);
  fs.writeFileSync(execPath, marker);
  fs.chmodSync(execPath, 0o755);
  fs.writeFileSync(path.join(appPath, "marker.txt"), marker);
  return { appPath, execPath };
}

function makeMacUpdaterHarness({
  signed = true,
  feedUrl = "https://updates.example.com/",
  manifest = {
    version: "0.1.230",
    path: "ChisaBot-0.1.230-mac.zip",
    sha512: "abc",
  },
  zipBytes = Buffer.from("fake-mac-zip"),
  sumsText,
  sumsStatus = 200,
  extract,
  readPlist,
  verifyCodesign,
  atomicReplace,
  currentVersion = "0.1.220",
  currentBundleId = "cn.ayase.chisabot.pc",
} = {}) {
  const root = makeTempDir("chisabot-mac-update-");
  const { appPath, execPath } = writeApp(root, "ChisaBot", {
    version: currentVersion,
    bundleId: currentBundleId,
    marker: "old",
  });
  const zipHash = sha256Hex(zipBytes);
  const sums =
    sumsText === undefined
      ? `${zipHash}  ChisaBot-0.1.230-mac.zip\n`
      : sumsText;
  const states = [];
  const available = [];
  const downloaded = [];
  const rejected = [];
  const relaunched = [];
  const quitCalls = [];
  const fetchCalls = [];
  const fetchImpl = async (url) => {
    fetchCalls.push(String(url));
    if (String(url).endsWith("/SHA256SUMS") || String(url).endsWith("/SHA256SUMS.txt")) {
      if (sumsStatus !== 200) return new Response("", { status: sumsStatus });
      return new Response(sums, { status: 200 });
    }
    if (String(url).endsWith("/ChisaBot-0.1.230-mac.zip")) {
      return new Response(zipBytes, {
        status: 200,
        headers: { "content-length": String(zipBytes.length) },
      });
    }
    return new Response("not found", { status: 404 });
  };
  const defaultExtract = ({ extractDir }) => {
    const staged = path.join(extractDir, "ChisaBot.app");
    const macos = path.join(staged, "Contents", "MacOS");
    fs.mkdirSync(macos, { recursive: true });
    fs.writeFileSync(
      path.join(staged, "Contents", "Info.plist"),
      JSON.stringify({
        CFBundleIdentifier: currentBundleId,
        CFBundleShortVersionString: manifest.version,
        CFBundleExecutable: "ChisaBot",
      }),
    );
    fs.writeFileSync(path.join(macos, "ChisaBot"), "new");
    fs.chmodSync(path.join(macos, "ChisaBot"), 0o755);
    fs.writeFileSync(path.join(staged, "marker.txt"), "new");
  };
  const defaultAtomicReplace = ({ appPath: target, stagedApp, backupPath }) => {
    fs.renameSync(target, backupPath);
    fs.renameSync(stagedApp, target);
  };
  const u = updater.createUpdater({
    autoUpdater: null,
    feedUrl,
    currentVersion,
    isPackaged: true,
    platform: "darwin",
    execPath,
    productName: "ChisaBot",
    macInPlace: true,
    fetchManifest: async () => manifest,
    fetchImpl,
    spawnSync: () =>
      signed
        ? {
            status: 0,
            stdout:
              "Signature size=4096\nAuthority=Developer ID Application: Test\nTeamIdentifier=TEAM123\n",
            stderr: "",
          }
        : { status: 0, stdout: "Signature=adhoc\n", stderr: "" },
    macUpdateDeps: {
      extract: extract || defaultExtract,
      readPlist:
        readPlist ||
        ((plistPath) => JSON.parse(fs.readFileSync(plistPath, "utf8"))),
      verifyCodesign:
        verifyCodesign ||
        (() => ({
          stable: true,
          teamIdentifier: "TEAM123",
          authorities: ["Developer ID Application: Test"],
        })),
      atomicReplace: atomicReplace || defaultAtomicReplace,
      relaunch: (target) => relaunched.push(target),
    },
    spawn: (cmd, args) => {
      relaunched.push({ cmd, args });
    },
    quitApp: () => quitCalls.push(true),
    onState: (state) => states.push(state),
    onAvailable: (version, meta) => available.push({ version, meta }),
    onDownloaded: (version) => downloaded.push(version),
    onRejected: (info) => rejected.push(info),
    logger: { info: () => {}, warn: () => {} },
  });
  return {
    root,
    appPath,
    execPath,
    u,
    states,
    available,
    downloaded,
    rejected,
    relaunched,
    quitCalls,
    fetchCalls,
  };
}

describe("mac-update helpers", () => {
  test("parseSha256Sums and findSha256ForFile validate lines and reject traversal", () => {
    const hash = "a".repeat(64);
    const sums = macUpdate.parseSha256Sums(
      [
        `# comment`,
        `${hash}  ChisaBot-0.1.230-mac.zip`,
        `${"b".repeat(64)} *ChisaBot-0.1.230-arm64-mac.zip`,
        `${"c".repeat(64)}  ../evil.zip`,
        `${"d".repeat(64)}  sub/dir.zip`,
        "not-a-hash  file.zip",
      ].join("\n"),
    );
    assert.equal(sums.get("ChisaBot-0.1.230-mac.zip"), hash);
    assert.equal(sums.get("ChisaBot-0.1.230-arm64-mac.zip"), "b".repeat(64));
    assert.equal(sums.has("../evil.zip"), false);
    assert.equal(sums.has("sub/dir.zip"), false);
    assert.equal(macUpdate.findSha256ForFile(sumsText(), "ChisaBot-0.1.230-mac.zip"), hash);
    assert.equal(macUpdate.findSha256ForFile(sumsText(), "../evil.zip"), "");
  });

  test("resolveMacAppBundle accepts writable .app and rejects translocation/non-bundle", () => {
    const ok = macUpdate.resolveMacAppBundle(
      "/Applications/ChisaBot.app/Contents/MacOS/ChisaBot",
      { access: () => {} },
    );
    assert.equal(ok.eligible, true);
    assert.equal(ok.appPath, "/Applications/ChisaBot.app");

    const translocated = macUpdate.resolveMacAppBundle(
      "/private/var/folders/x/AppTranslocation/abc/d/ChisaBot.app/Contents/MacOS/ChisaBot",
      { access: () => {} },
    );
    assert.equal(translocated.eligible, false);
    assert.equal(translocated.reason, "translocated");

    const notBundle = macUpdate.resolveMacAppBundle("/usr/local/bin/node", {
      access: () => {},
    });
    assert.equal(notBundle.eligible, false);
    assert.equal(notBundle.reason, "not-bundle");

    const notWritable = macUpdate.resolveMacAppBundle(
      "/Applications/ChisaBot.app/Contents/MacOS/ChisaBot",
      {
        access: () => {
          throw new Error("EACCES");
        },
      },
    );
    assert.equal(notWritable.eligible, false);
    assert.equal(notWritable.reason, "not-writable");
  });

  test("verifyExtractedBundle validates plist, executable, and codesign", () => {
    const root = makeTempDir("chisabot-mac-verify-");
    const extractDir = path.join(root, "extracted");
    const staged = path.join(extractDir, "ChisaBot.app");
    const macos = path.join(staged, "Contents", "MacOS");
    fs.mkdirSync(macos, { recursive: true });
    fs.writeFileSync(
      path.join(staged, "Contents", "Info.plist"),
      JSON.stringify({
        CFBundleIdentifier: "cn.ayase.chisabot.pc",
        CFBundleShortVersionString: "0.1.230",
        CFBundleExecutable: "ChisaBot",
      }),
    );
    fs.writeFileSync(path.join(macos, "ChisaBot"), "bin");
    fs.chmodSync(path.join(macos, "ChisaBot"), 0o755);
    const readPlist = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
    const ok = macUpdate.verifyExtractedBundle({
      extractDir,
      expectedVersion: "0.1.230",
      expectedBundleId: "cn.ayase.chisabot.pc",
      readPlist,
      verifyCodesign: () => ({ stable: true }),
    });
    assert.equal(ok.appPath, staged);

    assert.throws(
      () =>
        macUpdate.verifyExtractedBundle({
          extractDir,
          expectedVersion: "0.1.231",
          expectedBundleId: "cn.ayase.chisabot.pc",
          readPlist,
          verifyCodesign: () => ({ stable: true }),
        }),
      (error) => error.code === "ERR_PLIST",
    );
    assert.throws(
      () =>
        macUpdate.verifyExtractedBundle({
          extractDir,
          expectedVersion: "0.1.230",
          expectedBundleId: "com.evil.app",
          readPlist,
          verifyCodesign: () => ({ stable: true }),
        }),
      (error) => error.code === "ERR_PLIST",
    );
    assert.throws(
      () =>
        macUpdate.verifyExtractedBundle({
          extractDir,
          expectedVersion: "0.1.230",
          expectedBundleId: "cn.ayase.chisabot.pc",
          readPlist,
          verifyCodesign: () => {
            throw new macUpdate.MacUpdateError("ERR_CODESIGN", "bad signature");
          },
        }),
      (error) => error.code === "ERR_CODESIGN",
    );
  });

  test("swapAppBundle swaps atomically, removes backup, and rolls back on failure", () => {
    const root = makeTempDir("chisabot-mac-swap-");
    const appPath = path.join(root, "ChisaBot.app");
    const stagedApp = path.join(root, "staged", "ChisaBot.app");
    fs.mkdirSync(appPath, { recursive: true });
    fs.writeFileSync(path.join(appPath, "marker.txt"), "old");
    fs.mkdirSync(stagedApp, { recursive: true });
    fs.writeFileSync(path.join(stagedApp, "marker.txt"), "new");

    const result = macUpdate.swapAppBundle({
      appPath,
      stagedApp,
      backupPath: path.join(root, "ChisaBot.app.backup-1"),
      platform: "linux",
    });
    assert.equal(result.removedBackup, true);
    assert.equal(fs.readFileSync(path.join(appPath, "marker.txt"), "utf8"), "new");
    assert.equal(fs.existsSync(result.backupPath), false);

    // Failure during second rename rolls back the original app.
    const root2 = makeTempDir("chisabot-mac-swap-fail-");
    const appPath2 = path.join(root2, "ChisaBot.app");
    const stagedApp2 = path.join(root2, "staged", "ChisaBot.app");
    fs.mkdirSync(appPath2, { recursive: true });
    fs.writeFileSync(path.join(appPath2, "marker.txt"), "old");
    fs.mkdirSync(stagedApp2, { recursive: true });
    fs.writeFileSync(path.join(stagedApp2, "marker.txt"), "new");
    let renameCount = 0;
    const failingFs = {
      ...fs,
      renameSync: (from, to) => {
        renameCount += 1;
        if (renameCount === 2) throw new Error("disk full");
        return fs.renameSync(from, to);
      },
    };
    assert.throws(
      () =>
        macUpdate.swapAppBundle({
          appPath: appPath2,
          stagedApp: stagedApp2,
          backupPath: path.join(root2, "ChisaBot.app.backup-1"),
          fsImpl: failingFs,
          platform: "linux",
        }),
      (error) => error.code === "ERR_SWAP",
    );
    assert.equal(fs.readFileSync(path.join(appPath2, "marker.txt"), "utf8"), "old");
    assert.equal(fs.existsSync(path.join(root2, "ChisaBot.app.backup-1")), false);

    // Failure inside atomic replace leaves the original app untouched.
    const root3 = makeTempDir("chisabot-mac-swap-atomic-fail-");
    const appPath3 = path.join(root3, "ChisaBot.app");
    const stagedApp3 = path.join(root3, "staged", "ChisaBot.app");
    fs.mkdirSync(appPath3, { recursive: true });
    fs.writeFileSync(path.join(appPath3, "marker.txt"), "old");
    fs.mkdirSync(stagedApp3, { recursive: true });
    fs.writeFileSync(path.join(stagedApp3, "marker.txt"), "new");
    assert.throws(
      () =>
        macUpdate.swapAppBundle({
          appPath: appPath3,
          stagedApp: stagedApp3,
          backupPath: path.join(root3, "ChisaBot.app.backup-1"),
          atomicReplace: () => {
            throw new Error("replaceItemAtURL failed");
          },
        }),
      (error) => error.code === "ERR_SWAP",
    );
    assert.equal(fs.readFileSync(path.join(appPath3, "marker.txt"), "utf8"), "old");
  });

  test("recoverInterruptedSwap restores backup when target is missing", () => {
    const root = makeTempDir("chisabot-mac-recover-");
    const appPath = path.join(root, "ChisaBot.app");
    const backupPath = path.join(root, "ChisaBot.app.backup-1");
    fs.mkdirSync(backupPath, { recursive: true });
    fs.writeFileSync(path.join(backupPath, "marker.txt"), "old");
    assert.equal(macUpdate.recoverInterruptedSwap({ appPath, backupPath }), true);
    assert.equal(fs.existsSync(appPath), true);
    assert.equal(fs.existsSync(backupPath), false);
  });
});

describe("updater macOS in-place update flow", () => {
  test("unsigned or unconfigured builds safely disable in-place updates with a prompt", async () => {
    const unsigned = makeMacUpdaterHarness({ signed: false });
    assert.equal(unsigned.u.supported, false);
    assert.equal(unsigned.u.state.disabledReason, "unsigned");
    assert.match(unsigned.u.state.disabledMessage, /未使用开发者证书签名/);
    const unsignedState = await unsigned.u.check();
    assert.equal(unsignedState.status, "available");
    assert.equal(unsignedState.manualInstall, true);
    assert.match(unsignedState.disabledMessage, /未使用开发者证书签名/);

    const unconfigured = makeMacUpdaterHarness({ feedUrl: "" });
    assert.equal(unconfigured.u.supported, false);
    assert.equal(unconfigured.u.state.disabledReason, "unconfigured");
    const state = await unconfigured.u.check();
    assert.equal(state.disabledReason, "unconfigured");
    assert.match(state.disabledMessage, /未配置更新源/);
  });

  test("signed build without SHA256SUMS disables in-place update and prompts manual download", async () => {
    const h = makeMacUpdaterHarness({ sumsStatus: 404 });
    assert.equal(h.u.supported, true);
    const state = await h.u.check();
    assert.equal(state.status, "available");
    assert.equal(state.manualInstall, true);
    assert.equal(state.macUpdateDisabled, "sha256sums-missing");
    assert.match(state.disabledMessage, /SHA256SUMS/);
    assert.equal(h.available.length, 1);
    assert.equal(h.available[0].meta.manualInstall, true);
    assert.equal(h.available[0].meta.reason, "sha256sums-missing");
  });

  test("downloads, verifies SHA256SUMS, extracts, validates plist/codesign, and swaps on install", async () => {
    const h = makeMacUpdaterHarness();
    const state = await h.u.check();
    assert.equal(state.status, "downloaded");
    assert.equal(state.version, "0.1.230");
    assert.equal(h.downloaded.length, 1);
    assert.equal(h.rejected.length, 0);
    // Not swapped until install is requested.
    assert.equal(fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"), "old");
    assert.ok(h.fetchCalls.some((url) => url.endsWith("/SHA256SUMS")));
    assert.ok(h.fetchCalls.some((url) => url.endsWith("/ChisaBot-0.1.230-mac.zip")));

    assert.equal(h.u.install(), true);
    assert.equal(fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"), "new");
    assert.equal(h.relaunched.length, 1);
    assert.equal(h.relaunched[0], h.appPath);
    assert.equal(h.quitCalls.length, 1);
    const leftovers = fs
      .readdirSync(h.root)
      .filter((name) => name.startsWith(".chisabot-update-") || name.includes(".backup-"));
    assert.deepEqual(leftovers, []);
  });

  test("SHA-256 mismatch rejects the archive and cleans staging", async () => {
    const h = makeMacUpdaterHarness({
      sumsText: `${"0".repeat(64)}  ChisaBot-0.1.230-mac.zip\n`,
    });
    const state = await h.u.check();
    assert.equal(state.status, "error");
    assert.match(state.error, /SHA-256/);
    assert.equal(h.rejected.length, 1);
    assert.equal(h.rejected[0].code, "ERR_SHA256");
    assert.equal(h.downloaded.length, 0);
    const leftovers = fs
      .readdirSync(h.root)
      .filter((name) => name.startsWith(".chisabot-update-"));
    assert.deepEqual(leftovers, []);
  });

  test("codesign failure rejects the extracted bundle", async () => {
    const h = makeMacUpdaterHarness({
      verifyCodesign: () => {
        throw new macUpdate.MacUpdateError("ERR_CODESIGN", "signature mismatch");
      },
    });
    const state = await h.u.check();
    assert.equal(state.status, "error");
    assert.match(state.error, /signature mismatch/);
    assert.equal(h.rejected[0].code, "ERR_CODESIGN");
    assert.equal(h.downloaded.length, 0);
  });

  test("swap failure rolls back and reports ERR_SWAP", async () => {
    const h = makeMacUpdaterHarness({
      atomicReplace: () => {
        throw new Error("replaceItemAtURL failed");
      },
    });
    const state = await h.u.check();
    assert.equal(state.status, "downloaded");
    assert.equal(h.u.install(), false);
    assert.equal(h.u.state.status, "error");
    assert.equal(h.rejected.at(-1).code, "ERR_SWAP");
    assert.equal(fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"), "old");
    assert.equal(h.relaunched.length, 0);
  });

  test("installOnQuit swaps without relaunching", async () => {
    const h = makeMacUpdaterHarness();
    await h.u.check();
    assert.equal(h.u.installOnQuit(), true);
    assert.equal(fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"), "new");
    assert.equal(h.relaunched.length, 0);
    assert.equal(h.quitCalls.length, 0);
  });
});

function sumsText() {
  return `${"a".repeat(64)}  ChisaBot-0.1.230-mac.zip\n`;
}
