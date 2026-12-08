"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const genUpdateKey = require("../scripts/gen-update-key");
const shellFp = require("../scripts/shell-fingerprint");
const signUpdate = require("../scripts/sign-update");
const shellRefresh = require("../src/shell-refresh");
const updateSig = require("../src/update-signature");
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

function createPcFixture(root) {
  const pcRoot = path.join(root, "pc");
  for (const sub of ["build/icons", "assets", "src"]) {
    fs.mkdirSync(path.join(pcRoot, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(pcRoot, "build/icon.ico"), Buffer.from("ico-v1"));
  fs.writeFileSync(
    path.join(pcRoot, "build/icons/chisabot-111111.ico"),
    Buffer.from("sc-v1"),
  );
  fs.writeFileSync(
    path.join(pcRoot, "build/installer.nsh"),
    "!macro customInstall\n!macroend\n",
  );
  fs.writeFileSync(path.join(pcRoot, "assets/icon.png"), Buffer.from("png-v1"));
  fs.writeFileSync(path.join(pcRoot, "src/main.js"), "module.exports = 1;\n");

  const pkg = {
    name: "chisabot-pc",
    version: "0.1.200",
    main: "src/main.js",
    productName: "ChisaBot",
    dependencies: { "electron-updater": "6.8.9" },
    devDependencies: { electron: "35.0.0", "electron-builder": "26.0.0" },
    build: {
      appId: "app.chisabot.pc",
      asar: true,
      win: { target: "nsis" },
      nsis: { oneClick: false },
      electronLanguages: ["zh-CN", "en-US"],
      extraResources: [
        { from: "build-stage/local-server/core", to: "local-server" },
      ],
      files: ["src/**"],
      publish: [{ provider: "generic", url: "https://example.com/updates/" }],
    },
  };
  fs.writeFileSync(
    path.join(pcRoot, "package.json"),
    `${JSON.stringify(pkg, null, 2)}\n`,
  );
  return { pcRoot, pkg };
}

function manifestYaml({ version, fileName, sha512, size }) {
  return [
    `version: ${version}`,
    "files:",
    `  - url: ${fileName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-12-08T00:00:00.000Z'",
    "",
  ].join("\n");
}

describe("PC previous -> current self-update chain", () => {
  test("gen-update-key creates offline Ed25519 key and blocks in-repo / overwrite", () => {
    const tmp = makeTempDir("chisabot-update-key-");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const errs = [];
    const logs = [];
    const io = { repo, log: (l) => logs.push(l), error: (l) => errs.push(l) };

    assert.equal(
      genUpdateKey.main(["--out", path.join(repo, "leak.pem")], io),
      2,
    );
    assert.match(errs[0] || "", /拒绝把私钥写进仓库目录/);

    const pem = path.join(tmp, "offline-key.pem");
    assert.equal(
      genUpdateKey.main(["--out", pem, "--label", "primary"], io),
      0,
    );
    const entry = JSON.parse(logs.at(-1));
    assert.equal(entry.keyId, updateSig.keyIdOf(entry.publicKey));
    assert.equal(updateSig.parseKeys({ keys: [entry] }).has(entry.keyId), true);
    assert.equal(genUpdateKey.main(["--out", pem], io), 2);
  });

  test("shell-fingerprint ignores extraResources/publish, reacts to win/nsis/asar & src", () => {
    const tmp = makeTempDir("chisabot-shell-fp-");
    const { pcRoot, pkg } = createPcFixture(tmp);
    const prev = shellFp.compute(pcRoot);
    const writePkg = (p) =>
      fs.writeFileSync(path.join(pcRoot, "package.json"), JSON.stringify(p));

    const nonShell = structuredClone(pkg);
    nonShell.version = "0.1.201";
    nonShell.build.extraResources.push({ from: "extra", to: "extra" });
    nonShell.build.publish = [
      { provider: "generic", url: "https://cdn.example.com/" },
    ];
    nonShell.build.files.push("assets/**");
    writePkg(nonShell);
    const afterNonShell = shellFp.compute(pcRoot);
    assert.equal(afterNonShell.hash, prev.hash);
    assert.equal(afterNonShell.clientHash, prev.clientHash);

    fs.writeFileSync(path.join(pcRoot, "src/main.js"), "module.exports = 2;\n");
    const afterCode = shellFp.compute(pcRoot);
    assert.equal(afterCode.hash, prev.hash);
    assert.notEqual(afterCode.clientHash, prev.clientHash);

    const mutations = [
      (p) => {
        p.build.asar = false;
      },
      (p) => {
        p.build.win = { target: "nsis", icon: "build/icon2.ico" };
      },
      (p) => {
        p.build.nsis = { oneClick: true };
      },
    ];
    for (const mutate of mutations) {
      const next = structuredClone(nonShell);
      mutate(next);
      writePkg(next);
      assert.notEqual(shellFp.compute(pcRoot).hash, prev.hash);
    }
  });

  test("previous -> current stamping, Ed25519 sign/verify & tamper rejection", async () => {
    const tmp = makeTempDir("chisabot-update-chain-");
    const pemPath = path.join(tmp, "release.pem");
    const logs = [];
    const code = genUpdateKey.main(["--out", pemPath, "--label", "rel"], {
      repo: path.join(tmp, "repo"),
      log: (l) => logs.push(l),
      error: () => {},
    });
    assert.equal(code, 0);
    const keyEntry = JSON.parse(logs.at(-1));
    const keysFile = path.join(tmp, "update-keys.json");
    fs.writeFileSync(keysFile, JSON.stringify({ keys: [keyEntry] }));
    const loaded = updateSig.loadKeys(keysFile);
    assert.equal(loaded.enforce, true);

    const prevFp = shellFp.compute(
      createPcFixture(path.join(tmp, "prev")).pcRoot,
    );
    const currRoot = createPcFixture(path.join(tmp, "curr")).pcRoot;
    fs.writeFileSync(
      path.join(currRoot, "src/main.js"),
      "module.exports = 'cur';\n",
    );
    const currFp = shellFp.compute(currRoot);
    assert.equal(currFp.hash, prevFp.hash);
    assert.notEqual(currFp.clientHash, prevFp.clientHash);

    const dist = path.join(tmp, "dist");
    fs.mkdirSync(dist, { recursive: true });
    const fileName = "ChisaBot-Setup-0.1.201.exe";
    const installer = path.join(dist, fileName);
    const bytes = Buffer.from("chisabot-installer-payload-v201");
    fs.writeFileSync(installer, bytes);
    const sha512 = crypto.createHash("sha512").update(bytes).digest("base64");

    const base = manifestYaml({
      version: "0.1.201",
      fileName,
      sha512,
      size: bytes.length,
    });
    const stamped = shellFp.stampYaml(base, {
      hash: currFp.hash,
      clientHash: currFp.clientHash,
    });
    const info = {
      version: "0.1.201",
      path: fileName,
      sha512,
      files: [{ url: fileName, sha512, size: bytes.length }],
      chisabotShell: currFp.hash,
      chisabotClient: currFp.clientHash,
      fullInstall: false,
    };
    const sig = updateSig.signManifest(info, fs.readFileSync(pemPath, "utf8"));
    fs.writeFileSync(
      path.join(dist, "latest.yml"),
      signUpdate.writeSignature(stamped, sig),
    );

    const signedInfo = { ...info, [updateSig.SIG_FIELD]: sig };
    const ok = await updateSig.verifyDownloadedUpdate({
      info: signedInfo,
      file: installer,
      keys: loaded.keys,
    });
    assert.equal(ok.keyId, keyEntry.keyId);

    for (const [name, tamper] of Object.entries(signUpdate.TAMPERS)) {
      assert.throws(
        () => updateSig.verifyManifest(tamper(signedInfo), loaded.keys),
        (err) => err instanceof updateSig.UpdateSignatureError,
        name,
      );
    }
    const flip = sig.slice(-4, -3) === "A" ? "B" : "A";
    const badSig = `${sig.slice(0, -4)}${flip}${sig.slice(-3)}`;
    assert.throws(
      () =>
        updateSig.verifyManifest(
          { ...signedInfo, [updateSig.SIG_FIELD]: badSig },
          loaded.keys,
        ),
      (e) => e.code === "ERR_SIGNATURE_MISMATCH",
    );
    await assert.rejects(
      () =>
        updateSig.verifyDownloadedUpdate({
          info: signedInfo,
          file: installer,
          keys: loaded.keys,
          hashFile: (f) => updateSig.sha512File(f, { flipFirstByte: true }),
        }),
      (e) => e.code === "ERR_HASH_MISMATCH",
    );
  });

  test("shell-refresh missing-fingerprint fallback & fullInstall vs incremental vs web-only", () => {
    const tmp = makeTempDir("chisabot-shell-refresh-");
    assert.deepEqual(
      shellRefresh.loadFingerprints(path.join(tmp, "absent.json")),
      {
        shellHash: "",
        clientHash: "",
      },
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "", last: "" }),
      false,
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "aaaa1111", last: "" }),
      true,
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "aaaa1111", last: "aaaa1111" }),
      false,
    );

    const local = { localShell: "s1", localClient: "c1" };
    const cases = [
      [{ chisabotShell: "s2", chisabotClient: "c2" }, local, true, true],
      [{ chisabotShell: "s1", chisabotClient: "c2" }, local, false, true],
      [{ chisabotShell: "s1", chisabotClient: "c1" }, local, false, false],
      [{ chisabotShell: "s1" }, local, false, true],
      [
        { chisabotShell: "s1", chisabotClient: "c1" },
        { localShell: "s1", localClient: "" },
        false,
        true,
      ],
    ];
    for (const [remote, cur, wantFull, wantDl] of cases) {
      assert.equal(
        updater.requiresFullInstall(remote, cur.localShell),
        wantFull,
      );
      assert.equal(updater.requiresClientDownload(remote, cur), wantDl);
    }
  });
});
