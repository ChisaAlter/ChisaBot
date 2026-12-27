"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const macUpdate = require("../src/mac-update");
const rollback = require("../src/update-rollback");
const updateSignature = require("../src/update-signature");
const updater = require("../src/updater");
const { createUpdateController } = require("../src/main/update-controller");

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

function writeApp(
  root,
  name,
  { version, bundleId, marker, reads = 1, writes = 1 },
) {
  const appPath = path.join(root, `${name}.app`);
  const contents = path.join(appPath, "Contents");
  const macos = path.join(contents, "MacOS");
  const localServer = path.join(contents, "Resources", "local-server");
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(localServer, { recursive: true });
  fs.writeFileSync(
    path.join(contents, "Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: bundleId,
      CFBundleShortVersionString: version,
      CFBundleExecutable: "ChisaBot",
    }),
  );
  const execPath = path.join(macos, "ChisaBot");
  fs.writeFileSync(execPath, `#!/bin/sh\necho ${marker}\n`);
  fs.chmodSync(execPath, 0o755);
  fs.writeFileSync(path.join(appPath, "marker.txt"), marker);
  fs.writeFileSync(
    path.join(localServer, "server.mjs"),
    `// fixture bundle\nvar DATA_FORMAT = { writes: ${writes}, reads: ${reads} };\n`,
  );
  return { appPath, execPath };
}

function packDirectory(root) {
  const files = [];
  const visit = (dir, relBase) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(full, rel);
      } else {
        files.push({
          path: rel,
          mode: fs.statSync(full).mode & 0o777,
          content: fs.readFileSync(full).toString("base64"),
        });
      }
    }
  };
  visit(root, "");
  return Buffer.from(JSON.stringify({ app: path.basename(root), files }));
}

function unpackDirectory(archivePath, extractDir) {
  const parsed = JSON.parse(fs.readFileSync(archivePath, "utf8"));
  for (const file of parsed.files) {
    const dest = path.join(extractDir, parsed.app, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(file.content, "base64"));
    if (file.mode) fs.chmodSync(dest, file.mode);
  }
}

function archiveApp({ appPath, archivePath }) {
  fs.writeFileSync(archivePath, packDirectory(appPath));
}

function extractArchive({ archivePath, extractDir }) {
  unpackDirectory(archivePath, extractDir);
}

function makeRollbackFixture({
  currentVersion = "0.1.230",
  oldVersion = "0.1.220",
  currentMarker = "new",
  oldMarker = "old",
  dataFormatMarker = {
    format: 1,
    writtenBy: currentVersion,
    writtenAt: "2026-12-27T00:00:00.000Z",
  },
  reads = 1,
  writes = 1,
  oldReads = reads,
  oldWrites = writes,
  pending = true,
  verifyCodesign,
  atomicReplace,
} = {}) {
  const root = makeTempDir("chisabot-rollback-");
  const current = writeApp(root, "ChisaBot", {
    version: currentVersion,
    bundleId: "cn.ayase.chisabot.pc",
    marker: currentMarker,
    reads,
    writes,
  });
  const oldSourceRoot = path.join(root, "old-src");
  const old = writeApp(oldSourceRoot, "ChisaBot", {
    version: oldVersion,
    bundleId: "cn.ayase.chisabot.pc",
    marker: oldMarker,
    reads: oldReads,
    writes: oldWrites,
  });
  const rollbackDir = path.join(root, "user-data", "update-rollback");
  const markerPath = path.join(
    root,
    "user-data",
    "local-server",
    "pgdata",
    "data-format.json",
  );
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  if (dataFormatMarker) {
    fs.writeFileSync(markerPath, JSON.stringify(dataFormatMarker));
  }
  const userDataFile = path.join(
    root,
    "user-data",
    "local-server",
    "pgdata",
    "chat-data.txt",
  );
  fs.writeFileSync(userDataFile, "do not touch\n");
  if (pending) {
    rollback.saveRollbackPayload({
      rollbackDir,
      appPath: old.appPath,
      version: oldVersion,
      bundleId: "cn.ayase.chisabot.pc",
      dataFormat: { reads: oldReads, writes: oldWrites },
      archiveApp,
      fsImpl: fs,
    });
  }
  const states = [];
  const rejected = [];
  const relaunched = [];
  const quitCalls = [];
  const codeSignCalls = [];
  const defaultAtomicReplace = ({ appPath: target, stagedApp, backupPath }) => {
    fs.renameSync(target, backupPath);
    fs.renameSync(stagedApp, target);
  };
  const u = updater.createUpdater({
    autoUpdater: null,
    feedUrl: "https://updates.example.com/",
    fallbackFeed: "",
    currentVersion,
    isPackaged: true,
    platform: "darwin",
    execPath: current.execPath,
    productName: "ChisaBot",
    macInPlace: true,
    rollbackDir,
    dataFormatMarkerPath: markerPath,
    fetchManifest: async () => null,
    fetchImpl: async () => new Response("", { status: 404 }),
    spawnSync: () => ({
      status: 0,
      stdout:
        "Signature size=4096\nAuthority=Developer ID Application: Test\nTeamIdentifier=TEAM123\n",
      stderr: "",
    }),
    macUpdateDeps: {
      readPlist: (plistPath) => JSON.parse(fs.readFileSync(plistPath, "utf8")),
      verifyCodesign: (args) => {
        codeSignCalls.push(args);
        if (verifyCodesign) return verifyCodesign(args);
        return {
          stable: true,
          teamIdentifier: "TEAM123",
          authorities: ["Developer ID Application: Test"],
        };
      },
      atomicReplace: atomicReplace || defaultAtomicReplace,
      relaunch: (target) => relaunched.push(target),
    },
    rollbackDeps: {
      archiveApp,
      extract: extractArchive,
    },
    spawn: (cmd, args) => relaunched.push({ cmd, args }),
    quitApp: () => quitCalls.push(true),
    onState: (state) => states.push(state),
    onRejected: (info) => rejected.push(info),
    logger: { info: () => {}, warn: () => {} },
  });
  return {
    root,
    appPath: current.appPath,
    oldAppPath: old.appPath,
    rollbackDir,
    markerPath,
    userDataFile,
    u,
    states,
    rejected,
    relaunched,
    quitCalls,
    codeSignCalls,
  };
}

function makeUpdateHarness({
  currentVersion = "0.1.220",
  nextVersion = "0.1.230",
  dataFormatMarker = {
    format: 1,
    writtenBy: currentVersion,
    writtenAt: "2026-12-27T00:00:00.000Z",
  },
  reads = 1,
  writes = 1,
  atomicReplace,
} = {}) {
  const root = makeTempDir("chisabot-rollback-update-");
  const bundleId = "cn.ayase.chisabot.pc";
  const current = writeApp(root, "ChisaBot", {
    version: currentVersion,
    bundleId,
    marker: "old",
    reads,
    writes,
  });
  const rollbackDir = path.join(root, "user-data", "update-rollback");
  const markerPath = path.join(
    root,
    "user-data",
    "local-server",
    "pgdata",
    "data-format.json",
  );
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  if (dataFormatMarker)
    fs.writeFileSync(markerPath, JSON.stringify(dataFormatMarker));
  const userDataFile = path.join(
    root,
    "user-data",
    "local-server",
    "pgdata",
    "chat-data.txt",
  );
  fs.writeFileSync(userDataFile, "keep-me\n");
  const zipBytes = Buffer.from("fake-mac-update-zip");
  const zipName = `ChisaBot-${nextVersion}-mac.zip`;
  const records = { states: [], rejected: [], relaunched: [], quitCalls: [] };
  const defaultAtomicReplace = ({ appPath: target, stagedApp, backupPath }) => {
    fs.renameSync(target, backupPath);
    fs.renameSync(stagedApp, target);
  };
  const u = updater.createUpdater({
    autoUpdater: null,
    feedUrl: "https://updates.example.com/",
    currentVersion,
    isPackaged: true,
    platform: "darwin",
    execPath: current.execPath,
    productName: "ChisaBot",
    macInPlace: true,
    rollbackDir,
    dataFormatMarkerPath: markerPath,
    fetchManifest: async () => ({
      version: nextVersion,
      path: zipName,
      sha512: "abc",
    }),
    fetchImpl: async (url) => {
      if (String(url).endsWith("/SHA256SUMS")) {
        return new Response(`${sha256Hex(zipBytes)}  ${zipName}\n`, {
          status: 200,
        });
      }
      if (String(url).endsWith(`/${zipName}`)) {
        return new Response(zipBytes, {
          status: 200,
          headers: { "content-length": String(zipBytes.length) },
        });
      }
      return new Response("", { status: 404 });
    },
    spawnSync: () => ({
      status: 0,
      stdout:
        "Signature size=4096\nAuthority=Developer ID Application: Test\nTeamIdentifier=TEAM123\n",
      stderr: "",
    }),
    macUpdateDeps: {
      extract: ({ extractDir }) => {
        const staged = writeApp(extractDir, "ChisaBot", {
          version: nextVersion,
          bundleId,
          marker: "new",
          reads,
          writes,
        });
        void staged;
      },
      readPlist: (plistPath) => JSON.parse(fs.readFileSync(plistPath, "utf8")),
      verifyCodesign: () => ({
        stable: true,
        teamIdentifier: "TEAM123",
        authorities: ["Developer ID Application: Test"],
      }),
      atomicReplace: atomicReplace || defaultAtomicReplace,
      relaunch: (target) => records.relaunched.push(target),
    },
    rollbackDeps: {
      archiveApp,
      extract: extractArchive,
    },
    spawn: (cmd, args) => records.relaunched.push({ cmd, args }),
    quitApp: () => records.quitCalls.push(true),
    onState: (state) => records.states.push(state),
    onRejected: (info) => records.rejected.push(info),
    logger: { info: () => {}, warn: () => {} },
  });
  return {
    root,
    appPath: current.appPath,
    rollbackDir,
    markerPath,
    userDataFile,
    u,
    ...records,
  };
}

describe("desktop safe rollback", () => {
  test("successful update keeps a verified rollback payload; explicit rollback swaps atomically and preserves userData", async () => {
    const h = makeUpdateHarness();
    const beforeUserData = fs.readFileSync(h.userDataFile, "utf8");
    const state = await h.u.check();
    assert.equal(state.status, "downloaded");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.equal(h.u.install(), true);
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.deepEqual(
      fs.readdirSync(h.root).filter((name) => name.includes(".backup-")),
      [],
    );

    const pending = rollback.readPendingRollback({
      rollbackDir: h.rollbackDir,
    });
    assert.equal(pending.manifest.version, "0.1.220");
    assert.equal(pending.manifest.dataFormat.reads, 1);
    assert.equal(fs.readFileSync(h.userDataFile, "utf8"), beforeUserData);

    // 普通退出不交换回退载荷
    assert.equal(h.u.installOnQuit(), false);
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.ok(rollback.readPendingRollback({ rollbackDir: h.rollbackDir }));

    // 新版本启动后仍能看到可回退旧版本，但未确认时绝不交换
    const next = updater.createUpdater({
      autoUpdater: null,
      feedUrl: "https://updates.example.com/",
      currentVersion: "0.1.230",
      isPackaged: true,
      platform: "darwin",
      execPath: path.join(h.appPath, "Contents", "MacOS", "ChisaBot"),
      productName: "ChisaBot",
      macInPlace: true,
      rollbackDir: h.rollbackDir,
      dataFormatMarkerPath: h.markerPath,
      fetchManifest: async () => null,
      fetchImpl: async () => new Response("", { status: 404 }),
      spawnSync: () => ({
        status: 0,
        stdout:
          "Signature size=4096\nAuthority=Developer ID Application: Test\nTeamIdentifier=TEAM123\n",
        stderr: "",
      }),
      macUpdateDeps: {
        readPlist: (plistPath) =>
          JSON.parse(fs.readFileSync(plistPath, "utf8")),
        verifyCodesign: () => ({
          stable: true,
          teamIdentifier: "TEAM123",
          authorities: ["Developer ID Application: Test"],
        }),
        atomicReplace: ({ appPath: target, stagedApp, backupPath }) => {
          fs.renameSync(target, backupPath);
          fs.renameSync(stagedApp, target);
        },
      },
      rollbackDeps: { archiveApp, extract: extractArchive },
      logger: { info: () => {}, warn: () => {} },
    });
    const status = next.rollbackStatus();
    assert.equal(status.available, true);
    assert.equal(status.version, "0.1.220");
    assert.equal(status.compatible, true);
    assert.equal(status.currentFormat, 1);
    assert.equal(status.targetReads, 1);

    const unconfirmed = await next.rollback();
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.code, "ERR_ROLLBACK_CONFIRM");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );

    const result = await next.rollback({ confirmed: true, relaunch: false });
    assert.equal(result.ok, true);
    assert.equal(result.version, "0.1.220");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.equal(fs.readFileSync(h.userDataFile, "utf8"), beforeUserData);
    assert.equal(
      rollback.readPendingRollback({ rollbackDir: h.rollbackDir }),
      null,
    );
    assert.deepEqual(
      fs.readdirSync(h.root).filter((name) => name.includes(".backup-")),
      [],
    );
  });

  test("rollback rejects tampered archive bytes fail-closed without swapping", async () => {
    const h = makeRollbackFixture();
    const pending = rollback.readPendingRollback({
      rollbackDir: h.rollbackDir,
    });
    const original = fs.readFileSync(pending.archivePath);
    const tampered = Buffer.from(original);
    tampered[0] ^= 0xff;
    fs.writeFileSync(pending.archivePath, tampered);

    const result = await h.u.rollback({ confirmed: true, relaunch: false });
    assert.equal(result.ok, false);
    assert.equal(result.code, "ERR_ROLLBACK_HASH");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.equal(h.relaunched.length, 0);
    assert.equal(h.rejected.at(-1).code, "ERR_ROLLBACK_HASH");
    assert.ok(rollback.readPendingRollback({ rollbackDir: h.rollbackDir }));
  });

  test("archive and extract helpers use ditto flags and fail closed on command errors", () => {
    const calls = [];
    const runCommand = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "", stderr: "" };
    };
    macUpdate.archiveAppBundle({
      appPath: "/Applications/ChisaBot.app",
      archivePath: "/tmp/payload.zip",
      runCommand,
    });
    macUpdate.extractAppArchive({
      archivePath: "/tmp/payload.zip",
      extractDir: "/tmp/extracted",
      runCommand,
    });
    assert.equal(calls[0].cmd, "/usr/bin/ditto");
    assert.deepEqual(calls[0].args, [
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      "/Applications/ChisaBot.app",
      "/tmp/payload.zip",
    ]);
    assert.deepEqual(calls[1].args, [
      "-x",
      "-k",
      "--noqtn",
      "/tmp/payload.zip",
      "/tmp/extracted",
    ]);
    assert.throws(
      () =>
        macUpdate.archiveAppBundle({
          appPath: "/Applications/ChisaBot.app",
          archivePath: "/tmp/payload.zip",
          runCommand: () => ({ status: 1, stdout: "", stderr: "disk full" }),
        }),
      (error) =>
        error.code === "ERR_ARCHIVE" && /disk full/.test(error.message),
    );
    assert.throws(
      () =>
        macUpdate.extractAppArchive({
          archivePath: "/tmp/payload.zip",
          extractDir: "/tmp/extracted",
          runCommand: () => ({ status: 1, stdout: "", stderr: "bad zip" }),
        }),
      (error) => error.code === "ERR_EXTRACT" && /bad zip/.test(error.message),
    );
  });

  test("rollback manifest Ed25519 signature verifies and rejects tampering", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = updateSignature.rawPublicKey(publicKey);
    const keyId = updateSignature.keyIdOf(rawPub.toString("base64"));
    const keys = new Map([[keyId, { key: publicKey }]]);
    const manifest = {
      scheme: rollback.SCHEME,
      id: "signed-manifest-1",
      version: "0.1.221",
      bundleId: "cn.ayase.chisabot.pc",
      sha256: "a".repeat(64),
      archiveName: rollback.ARCHIVE_NAME,
      size: 1024,
      createdAt: "2026-12-27T00:00:00.000Z",
      dataFormat: { reads: 1, writes: 1 },
    };
    manifest.signature = `${keyId}:${crypto
      .sign(
        null,
        Buffer.from(rollback.canonicalManifestMessage(manifest), "utf8"),
        privateKey,
      )
      .toString("base64")}`;
    assert.equal(rollback.verifyManifestSignature(manifest, keys).keyId, keyId);
    assert.throws(
      () =>
        rollback.verifyManifestSignature(
          { ...manifest, version: "0.1.222" },
          keys,
        ),
      (error) => error.code === "ERR_ROLLBACK_SIGNATURE",
    );
    assert.throws(
      () =>
        rollback.verifyManifestSignature(
          { ...manifest, signature: undefined },
          keys,
          { requireSigned: true },
        ),
      (error) => error.code === "ERR_ROLLBACK_SIGNATURE",
    );
  });

  test("rollback rejects a tampered signed manifest and codesign failure fail-closed", async () => {
    const h = makeRollbackFixture({ pending: false });
    const oldSourceRoot = path.join(h.root, "signed-old");
    const old = writeApp(oldSourceRoot, "ChisaBot", {
      version: "0.1.219",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "old",
      reads: 1,
      writes: 1,
    });
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = updateSignature.rawPublicKey(publicKey);
    const keyId = updateSignature.keyIdOf(rawPub.toString("base64"));
    const keys = new Map([[keyId, { key: publicKey }]]);
    const staged = rollback.stageRollbackPayload({
      rollbackDir: h.rollbackDir,
      appPath: old.appPath,
      version: "0.1.219",
      bundleId: "cn.ayase.chisabot.pc",
      dataFormat: { reads: 1, writes: 1 },
      archiveApp,
      fsImpl: fs,
    });
    const signature = crypto
      .sign(
        null,
        Buffer.from(rollback.canonicalManifestMessage(staged.manifest), "utf8"),
        privateKey,
      )
      .toString("base64");
    const manifest = { ...staged.manifest, signature: `${keyId}:${signature}` };
    rollback.publishRollbackPayload({
      rollbackDir: h.rollbackDir,
      manifest,
      fsImpl: fs,
    });
    const pointerFile = rollback.pointerPath(h.rollbackDir);
    const signed = JSON.parse(fs.readFileSync(pointerFile, "utf8"));
    signed.signature = `${signed.signature.slice(0, 9)}A${signed.signature.slice(10)}`;
    fs.writeFileSync(pointerFile, JSON.stringify(signed));

    const signResult = await h.u.rollback({
      confirmed: true,
      relaunch: false,
      keys,
    });
    // createUpdater 没有配置更新公钥时，带签名的清单同样必须 fail-closed
    assert.equal(signResult.ok, false);
    assert.equal(signResult.code, "ERR_ROLLBACK_SIGNATURE");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );

    // 恢复一个无签名的有效载荷，验证 codesign 失败拒绝
    const h2 = makeRollbackFixture({
      verifyCodesign: () => {
        throw new macUpdate.MacUpdateError(
          "ERR_CODESIGN",
          "codesign verify failed",
        );
      },
    });
    const codeResult = await h2.u.rollback({
      confirmed: true,
      relaunch: false,
    });
    assert.equal(codeResult.ok, false);
    assert.equal(codeResult.code, "ERR_CODESIGN");
    assert.equal(
      fs.readFileSync(path.join(h2.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.equal(h2.relaunched.length, 0);
    assert.equal(
      rollback.readPendingRollback({ rollbackDir: h2.rollbackDir }).manifest
        .version,
      "0.1.220",
    );
  });

  test("rollback blocks when old version cannot read current data format and gives backup guidance", async () => {
    const h = makeRollbackFixture({
      dataFormatMarker: {
        format: 2,
        writtenBy: "0.1.230",
        writtenAt: "2026-12-27T00:00:00.000Z",
      },
    });
    const markerBefore = fs.readFileSync(h.markerPath, "utf8");
    const userBefore = fs.readFileSync(h.userDataFile, "utf8");
    const status = h.u.rollbackStatus();
    assert.equal(status.available, true);
    assert.equal(status.compatible, false);
    assert.equal(status.code, "ERR_DATA_FORMAT");
    assert.match(status.reason, /备份/);
    assert.match(status.reason, /0\.1\.220/);

    const result = await h.u.rollback({ confirmed: true, relaunch: false });
    assert.equal(result.ok, false);
    assert.equal(result.code, "ERR_DATA_FORMAT");
    assert.match(result.reason, /备份/);
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.equal(fs.readFileSync(h.markerPath, "utf8"), markerBefore);
    assert.equal(fs.readFileSync(h.userDataFile, "utf8"), userBefore);
    assert.ok(rollback.readPendingRollback({ rollbackDir: h.rollbackDir }));
  });

  test("rollback blocks unknown target data format fail-closed", async () => {
    const h = makeRollbackFixture({ pending: false });
    const oldSourceRoot = path.join(h.root, "unknown-format");
    const old = writeApp(oldSourceRoot, "ChisaBot", {
      version: "0.1.221",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "old",
      reads: 1,
      writes: 1,
    });
    fs.rmSync(
      path.join(
        old.appPath,
        "Contents",
        "Resources",
        "local-server",
        "server.mjs",
      ),
      { force: true },
    );
    rollback.saveRollbackPayload({
      rollbackDir: h.rollbackDir,
      appPath: old.appPath,
      version: "0.1.221",
      bundleId: "cn.ayase.chisabot.pc",
      archiveApp,
      fsImpl: fs,
    });
    const status = h.u.rollbackStatus();
    assert.equal(status.available, true);
    assert.equal(status.compatible, false);
    assert.equal(status.code, "ERR_DATA_FORMAT_UNKNOWN");
    const result = await h.u.rollback({ confirmed: true, relaunch: false });
    assert.equal(result.ok, false);
    assert.equal(result.code, "ERR_DATA_FORMAT_UNKNOWN");
    assert.match(result.reason, /备份/);
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
  });

  test("atomic swap failure preserves the current app and leaves pending rollback recoverable", async () => {
    const h = makeRollbackFixture({
      atomicReplace: () => {
        throw new Error("replaceItemAtURL failed");
      },
    });
    const result = await h.u.rollback({ confirmed: true, relaunch: false });
    assert.equal(result.ok, false);
    assert.equal(result.code, "ERR_SWAP");
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.equal(
      fs.readFileSync(
        path.join(h.appPath, "Contents", "MacOS", "ChisaBot"),
        "utf8",
      ),
      "#!/bin/sh\necho new\n",
    );
    assert.equal(h.relaunched.length, 0);
    assert.deepEqual(
      fs
        .readdirSync(h.root)
        .filter(
          (name) =>
            name.includes(".chisabot-rollback-") || name.includes(".backup-"),
        ),
      [],
    );
    assert.ok(rollback.readPendingRollback({ rollbackDir: h.rollbackDir }));
  });

  test("failed update swap keeps the previous pending rollback instead of overwriting it", async () => {
    const h = makeUpdateHarness({
      atomicReplace: () => {
        throw new Error("replaceItemAtURL failed");
      },
    });
    const previousRoot = path.join(h.root, "previous-src");
    const previous = writeApp(previousRoot, "ChisaBot", {
      version: "0.1.210",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "previous",
    });
    rollback.saveRollbackPayload({
      rollbackDir: h.rollbackDir,
      appPath: previous.appPath,
      version: "0.1.210",
      bundleId: "cn.ayase.chisabot.pc",
      dataFormat: { reads: 1, writes: 1 },
      archiveApp,
      fsImpl: fs,
    });
    await h.u.check();
    assert.equal(h.u.install(), false);
    assert.equal(
      fs.readFileSync(path.join(h.appPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.equal(
      rollback.readPendingRollback({ rollbackDir: h.rollbackDir }).manifest
        .version,
      "0.1.210",
    );
  });

  test("updater startup restores an interrupted swap backup before deciding in-place update eligibility", () => {
    const root = makeTempDir("chisabot-rollback-startup-");
    const app = writeApp(root, "ChisaBot", {
      version: "0.1.220",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "old",
    });
    const backupPath = `${app.appPath}.backup-rollback-crash`;
    fs.renameSync(app.appPath, backupPath);
    assert.equal(fs.existsSync(app.appPath), false);
    const u = updater.createUpdater({
      autoUpdater: null,
      feedUrl: "https://updates.example.com/",
      currentVersion: "0.1.220",
      isPackaged: true,
      platform: "darwin",
      execPath: app.execPath,
      productName: "ChisaBot",
      macInPlace: true,
      fetchManifest: async () => null,
      fetchImpl: async () => new Response("", { status: 404 }),
      spawnSync: (_cmd, args) => {
        const target = args[args.length - 1];
        return fs.existsSync(target)
          ? {
              status: 0,
              stdout:
                "Signature size=4096\nAuthority=Developer ID Application: Test\nTeamIdentifier=TEAM123\n",
              stderr: "",
            }
          : { status: 1, stdout: "", stderr: "not found" };
      },
      macUpdateDeps: {
        readPlist: (plistPath) =>
          JSON.parse(fs.readFileSync(plistPath, "utf8")),
      },
      logger: { info: () => {}, warn: () => {} },
    });
    assert.equal(fs.existsSync(app.appPath), true);
    assert.equal(
      fs.readFileSync(path.join(app.appPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.equal(u.supported, true);
    assert.equal(u.state.macInPlace, true);
  });

  test("interrupted fallback swap recovers to a complete old or new app on restart", () => {
    const root = makeTempDir("chisabot-rollback-crash-");
    const oldApp = writeApp(root, "ChisaBot", {
      version: "0.1.220",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "old",
    });
    const stagedRoot = path.join(root, "stage");
    const stagedApp = writeApp(stagedRoot, "ChisaBot", {
      version: "0.1.230",
      bundleId: "cn.ayase.chisabot.pc",
      marker: "new",
    });
    const backupPath = `${oldApp.appPath}.backup-rollback-crash`;

    // 模拟掉电/被 kill：旧 app 已挪到备份，新 app 还没换入目标。
    fs.renameSync(oldApp.appPath, backupPath);
    assert.equal(fs.existsSync(oldApp.appPath), false);
    assert.equal(
      macUpdate.recoverInterruptedSwap({
        appPath: oldApp.appPath,
        backupPath,
      }),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(oldApp.appPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.equal(fs.existsSync(backupPath), false);
    assert.ok(
      fs
        .statSync(path.join(oldApp.appPath, "Contents", "MacOS", "ChisaBot"))
        .isFile(),
    );
    assert.equal(
      JSON.parse(
        fs.readFileSync(
          path.join(oldApp.appPath, "Contents", "Info.plist"),
          "utf8",
        ),
      ).CFBundleShortVersionString,
      "0.1.220",
    );

    // 模拟掉电/被 kill：旧 app 先挪到备份，新 app 已原子换入；启动后目标是完整的新版。
    fs.renameSync(oldApp.appPath, backupPath);
    fs.renameSync(stagedApp.appPath, oldApp.appPath);
    assert.equal(
      macUpdate.recoverInterruptedSwap({
        appPath: oldApp.appPath,
        backupPath,
      }),
      false,
    );
    assert.equal(
      fs.readFileSync(path.join(oldApp.appPath, "marker.txt"), "utf8"),
      "new",
    );
    assert.equal(
      fs.readFileSync(path.join(backupPath, "marker.txt"), "utf8"),
      "old",
    );
    assert.ok(
      fs
        .statSync(path.join(oldApp.appPath, "Contents", "MacOS", "ChisaBot"))
        .isFile(),
    );
  });
});

function createRollbackControllerHarness({
  status = {
    available: true,
    version: "0.1.220",
    compatible: true,
    currentFormat: 1,
    targetReads: 1,
    reason: "",
  },
  dialogResponse = 1,
  rollbackResult = { ok: true, version: "0.1.220" },
} = {}) {
  const audits = [];
  const dialogs = [];
  const rollbackCalls = [];
  const notifications = [];
  class FakeBrowserWindow {
    constructor() {
      this.visible = false;
      this.destroyed = false;
      this.events = new Map();
      this.sent = [];
      this.focused = 0;
      this.shown = 0;
      this.webContents = {
        send: (channel, payload) => this.sent.push({ channel, payload }),
        setWindowOpenHandler: () => {},
      };
    }
    loadFile() {}
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return false;
    }
    show() {
      this.visible = true;
      this.shown += 1;
    }
    showInactive() {
      this.visible = true;
    }
    focus() {
      this.focused += 1;
    }
    close() {
      this.destroyed = true;
      this.visible = false;
      this.events.get("closed")?.();
    }
    on(event, fn) {
      this.events.set(event, fn);
    }
    once(event, fn) {
      this.events.set(event, fn);
    }
    setMenu() {}
    getBounds() {
      return { x: 0, y: 0, width: 420, height: 320 };
    }
    setBounds() {}
    setContentSize() {}
  }
  class FakeNotification {
    constructor(opts) {
      this.opts = opts;
      this.shown = false;
      notifications.push(this);
    }
    static isSupported() {
      return true;
    }
    on() {}
    show() {
      this.shown = true;
    }
  }
  const configData = { autoUpdate: true };
  const fakeUpdater = {
    feedUrl: "https://updates.example.com",
    state: {
      status: "idle",
      version: "",
      fullInstall: false,
      manualInstall: false,
    },
    schedule() {},
    stop() {},
    check() {
      return this.state;
    },
    install() {},
    rollbackStatus: () => status,
    rollback: async (options) => {
      rollbackCalls.push(options);
      return rollbackResult;
    },
  };
  const ctx = {
    electron: {
      app: { isPackaged: false },
      BrowserWindow: FakeBrowserWindow,
      Notification: FakeNotification,
      dialog: {
        showMessageBox: async (opts) => {
          dialogs.push(opts);
          return { response: dialogResponse };
        },
      },
      nativeTheme: { shouldUseDarkColors: false },
      screen: {
        getPrimaryDisplay: () => ({
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
        }),
        getDisplayMatching: () => ({
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
        }),
      },
      shell: { openExternal: () => {} },
    },
    deps: {
      buildConfig: {
        resolveManualDownloadUrl: () => "https://updates.example.com/download",
        resolveFeedDetail: () => ({
          url: "https://updates.example.com",
          source: "default",
        }),
        resolveFeed: () => "https://updates.example.com",
      },
      windowChrome: {
        updateWindowOptions: () => ({}),
        frameQuery: () => ({}),
      },
    },
    BUILD: {},
    ROOT_DIR: path.resolve(__dirname, "../src"),
    UI: path.resolve(__dirname, "../src/ui"),
    WINDOW_ICON: "",
    SHELL_HASH: "s1",
    CLIENT_HASH: "c1",
    pkg: { version: "0.1.230", productName: "ChisaBot", build: {} },
    windows: { chat: null },
    updateWindow: null,
    quitting: false,
    config: {
      peek: () => configData,
      set: (patch) => Object.assign(configData, patch),
      getActiveProfile: () => ({ id: "p1", kind: "local" }),
      appendAudit: (entry) => audits.push(entry),
      flushSync: () => {},
      flushAuditSync: () => {},
    },
    trayController: { refreshTray: () => {} },
    getUpdaterMod: () => ({
      createUpdater: () => fakeUpdater,
    }),
    getUpdatePlacementMod: () => ({
      computeUpdateWindowBounds: () => ({
        x: 100,
        y: 100,
        width: 420,
        height: 320,
      }),
    }),
    isServerUrl: () => false,
  };
  const controller = createUpdateController(ctx);
  controller.startUpdater();
  return { ctx, controller, fakeUpdater, audits, dialogs, rollbackCalls };
}

describe("rollback confirmation gate in main process", () => {
  test("cancel in the native confirmation dialog never swaps the rollback payload", async () => {
    const h = createRollbackControllerHarness({ dialogResponse: 1 });
    try {
      const result = await h.controller.requestRollback();
      assert.equal(result.ok, false);
      assert.equal(result.cancelled, true);
      assert.equal(h.rollbackCalls.length, 0);
      assert.equal(h.dialogs.length, 1);
      assert.equal(h.dialogs[0].type, "question");
      assert.match(h.dialogs[0].message, /0\.1\.220/);
      assert.match(h.dialogs[0].message, /0\.1\.230/);
      assert.match(h.dialogs[0].detail, /数据兼容性/);
      assert.match(h.dialogs[0].detail, /不会清空或降级覆盖/);
      assert.equal(h.audits.at(-1).outcome, "cancelled");
    } finally {
      h.controller.stopTimersForQuit();
    }
  });

  test("explicit confirm invokes updater.rollback({ confirmed: true }) and audits the outcome", async () => {
    const h = createRollbackControllerHarness({ dialogResponse: 0 });
    try {
      const result = await h.controller.requestRollback();
      assert.equal(result.ok, true);
      assert.deepEqual(h.rollbackCalls, [{ confirmed: true }]);
      assert.equal(h.dialogs.length, 1);
      assert.deepEqual(h.dialogs[0].buttons, ["重启回退", "取消"]);
      assert.equal(h.dialogs[0].defaultId, 1);
      assert.ok(
        h.audits.some(
          (entry) =>
            entry.operation === "update_rollback" &&
            entry.outcome === "confirmed",
        ),
      );
      assert.ok(
        h.audits.some(
          (entry) =>
            entry.operation === "update_rollback" &&
            entry.outcome === "succeeded",
        ),
      );
    } finally {
      h.controller.stopTimersForQuit();
    }
  });

  test("incompatible data format blocks rollback before confirmation and shows backup guidance", async () => {
    const reason =
      "当前数据格式为 2，旧版本 0.1.220 最多只能读取 1，回退会读坏数据，已阻止。请先备份数据目录 /tmp/pgdata，再升级回能读取该格式的版本，或从升级前的备份恢复；不要用旧版本打开或写入数据。";
    const h = createRollbackControllerHarness({
      status: {
        available: true,
        version: "0.1.220",
        compatible: false,
        currentFormat: 2,
        targetReads: 1,
        code: "ERR_DATA_FORMAT",
        reason,
      },
    });
    try {
      const result = await h.controller.requestRollback();
      assert.equal(result.ok, false);
      assert.equal(result.code, "ERR_DATA_FORMAT");
      assert.equal(h.rollbackCalls.length, 0);
      assert.equal(h.dialogs.length, 1);
      assert.equal(h.dialogs[0].type, "warning");
      assert.match(h.dialogs[0].detail, /备份/);
      assert.equal(h.audits.at(-1).outcome, "blocked");
    } finally {
      h.controller.stopTimersForQuit();
    }
  });
});
