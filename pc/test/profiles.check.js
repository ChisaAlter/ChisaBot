"use strict";
/**
 * 多环境配置文件（config.js）与本地服务端打包/校验（stage-local-server.js、shell-fingerprint.js）单测。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createConfig,
  DEFAULT_LOCAL_PORT,
  DEFAULT_TUNNEL_PORT_START,
} = require("../src/config");
const {
  stageLocalServer,
  verifyLocalServerDir,
  META_NAME,
} = require("../scripts/stage-local-server");
const fp = require("../scripts/shell-fingerprint");

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeFakeSafeStorage({ available = true, backend = "dpapi" } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => {
      const s = buf.toString("utf8");
      if (!s.startsWith("enc:")) throw new Error("bad ciphertext");
      return s.slice(4);
    },
  };
}

test("legacy single-server config.json auto-migrates into a legacyPartition cloud-https profile", () => {
  withTempDir("cb-prof-mig-", (dir) => {
    const safeStorage = makeFakeSafeStorage();
    const encTok = safeStorage
      .encryptString("cbd_legacy_tok")
      .toString("base64");
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        serverUrl: "https://bot.example.com:8443",
        username: "alice",
        remember: true,
        deviceId: "dev_legacy",
        deviceName: "Workstation",
        tokenEnc: encTok,
        tokenPlain: "",
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") fs.chmodSync(cfgPath, 0o600);

    const cfg = createConfig({ dir, safeStorage });
    const active = cfg.getActiveProfile();
    assert.ok(active, "应自动迁移并激活旧服务器配置");
    assert.equal(active.id, "vps:default");
    assert.equal(active.kind, "cloud-https");
    assert.equal(active.legacyPartition, true);
    assert.equal(active.serverUrl, "https://bot.example.com:8443");
    assert.equal(active.username, "alice");
    assert.equal(active.deviceId, "dev_legacy");
    assert.equal(active.name, "bot.example.com:8443");
    assert.equal(cfg.getToken(), "cbd_legacy_tok");
    assert.equal(cfg.getProfileToken("vps:default"), "cbd_legacy_tok");
    assert.equal(cfg.listProfiles().length, 1);
  });
});

test("fresh install starts with empty activeProfileId and zero profiles", () => {
  withTempDir("cb-prof-fresh-", (dir) => {
    const cfg = createConfig({ dir, safeStorage: makeFakeSafeStorage() });
    assert.equal(cfg.get().activeProfileId, "");
    assert.equal(cfg.getActiveProfile(), null);
    assert.deepEqual(cfg.listProfiles(), []);
    assert.equal(cfg.get().localServer.preferredPort, DEFAULT_LOCAL_PORT);
  });
});

test("upsertProfile, setActiveProfile, token/ssh secret encryption, tunnel port allocation, and deleteProfile", () => {
  withTempDir("cb-prof-crud-", (dir) => {
    const safeStorage = makeFakeSafeStorage();
    const cfg = createConfig({ dir, safeStorage });

    // 1. 创建本地模式与两个 SSH VPS 环境 + 一个 HTTPS 环境
    const localProf = cfg.upsertProfile({
      id: "local",
      kind: "local",
      name: "本机运行",
    });
    assert.equal(localProf.id, "local");
    assert.equal(localProf.kind, "local");

    const ssh1 = cfg.upsertProfile({
      kind: "cloud-ssh",
      name: "东京节点",
      ssh: {
        host: "203.0.113.10",
        port: 2222,
        username: "ubuntu",
        authMethod: "key",
        privateKeyPath: "/home/u/.ssh/id_ed25519",
        hostKeySha256: "SHA256:abc123",
      },
    });
    assert.match(ssh1.id, /^vps:/);
    assert.equal(ssh1.preferredLocalPort, DEFAULT_TUNNEL_PORT_START);

    const ssh2 = cfg.upsertProfile({
      kind: "cloud-ssh",
      name: "新加坡节点",
      ssh: { host: "203.0.113.20", username: "root", authMethod: "password" },
    });
    assert.equal(ssh2.preferredLocalPort, DEFAULT_TUNNEL_PORT_START + 1);

    const https1 = cfg.upsertProfile({
      id: "vps:prod",
      kind: "cloud-https",
      name: "生产站点",
      serverUrl: "https://prod.example.com",
      username: "admin",
    });
    assert.equal(https1.id, "vps:prod");

    // 2. 分别保存各环境的设备令牌与 SSH 密钥（均走 safeStorage 加密）
    assert.equal(cfg.setProfileToken("local", "tok_local"), true);
    assert.equal(cfg.setProfileToken("vps:prod", "tok_prod"), true);
    assert.equal(cfg.setProfileSshSecret(ssh1.id, "key-passphrase-1"), true);
    assert.equal(cfg.setProfileSshSecret(ssh2.id, "root-pw-2"), true);

    assert.equal(cfg.getProfileToken("local"), "tok_local");
    assert.equal(cfg.getProfileToken("vps:prod"), "tok_prod");
    assert.equal(cfg.getProfileSshSecret(ssh1.id), "key-passphrase-1");
    assert.equal(cfg.getProfileSshSecret(ssh2.id), "root-pw-2");

    // 落盘 JSON 中不应出现明文秘密
    const diskText = fs.readFileSync(path.join(dir, "config.json"), "utf8");
    assert.ok(!diskText.includes("tok_local"));
    assert.ok(!diskText.includes("tok_prod"));
    assert.ok(!diskText.includes("key-passphrase-1"));
    assert.ok(!diskText.includes("root-pw-2"));

    // 3. upsertProfile 更新名称不丢失已有 token / ssh secret
    cfg.upsertProfile({ id: ssh1.id, name: "东京主节点" });
    assert.equal(cfg.getProfileSshSecret(ssh1.id), "key-passphrase-1");
    assert.equal(
      cfg.listProfiles().find((p) => p.id === ssh1.id).preferredLocalPort,
      DEFAULT_TUNNEL_PORT_START,
    );

    // 4. 切换激活环境：顶层 serverUrl / getToken 同步更新
    cfg.setActiveProfile("vps:prod");
    assert.equal(cfg.get().serverUrl, "https://prod.example.com");
    assert.equal(cfg.getToken(), "tok_prod");

    cfg.setActiveProfile("local");
    assert.equal(cfg.get().activeProfileId, "local");
    assert.equal(cfg.get().serverUrl, "");
    assert.equal(cfg.getToken(), "tok_local");

    // 未知环境 ID 报错
    assert.throws(() => cfg.setActiveProfile("vps:missing"), /找不到运行环境/);

    // 5. 不能删除 local，可删除其他云端环境
    assert.equal(cfg.deleteProfile("local"), false);
    assert.equal(cfg.deleteProfile(ssh2.id), true);
    assert.equal(cfg.deleteProfile(ssh2.id), false);

    // 6. 重新加载持久化验证
    const reloaded = createConfig({ dir, safeStorage });
    assert.equal(reloaded.getActiveProfile().id, "local");
    assert.equal(reloaded.getToken(), "tok_local");
    assert.equal(reloaded.getProfileToken("vps:prod"), "tok_prod");
    assert.equal(reloaded.getProfileSshSecret(ssh1.id), "key-passphrase-1");
  });
});

test("getOrCreateLocalMasterKey generates a base64 32-byte key once, encrypts with safeStorage, and persists across reloads", () => {
  withTempDir("cb-prof-mkey-", (dir) => {
    const safeStorage = makeFakeSafeStorage();
    const cfg1 = createConfig({ dir, safeStorage });
    const key1 = cfg1.getOrCreateLocalMasterKey();
    assert.equal(Buffer.from(key1, "base64").length, 32);
    assert.equal(Buffer.from(key1, "base64").toString("base64"), key1);
    assert.equal(cfg1.getOrCreateLocalMasterKey(), key1);

    const disk = JSON.parse(
      fs.readFileSync(path.join(dir, "config.json"), "utf8"),
    );
    assert.ok(disk.localServer.encryptionKeyEnc.length > 0);
    assert.equal(disk.localServer.encryptionKeyPlain, "");
    assert.ok(!JSON.stringify(disk).includes(key1));

    const cfg2 = createConfig({ dir, safeStorage });
    assert.equal(cfg2.getOrCreateLocalMasterKey(), key1);
  });
});

test("stageLocalServer stages and verifies both PGlite 0.6.x and legacy WASM layouts, and shell-fingerprint ignores build-stage", () => {
  withTempDir("cb-stage-srv-", (root) => {
    const repo = path.join(root, "repo");
    const entry = path.join(repo, "server", "src", "desktop-entry.ts");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "console.log('entry');\n");
    fs.mkdirSync(path.join(repo, "server", "drizzle", "meta"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repo, "server", "drizzle", "meta", "_journal.json"),
      JSON.stringify({ entries: [] }),
    );
    fs.writeFileSync(
      path.join(repo, "server", "drizzle", "0000_init.sql"),
      "SELECT 1;\n",
    );
    fs.mkdirSync(path.join(repo, "examples", "zh-CN"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "examples", "zh-CN", "agents.yaml"),
      "agents: []\n",
    );
    fs.mkdirSync(path.join(repo, "deploy"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "deploy", "vps-bootstrap.sh"),
      "#!/bin/sh\necho ok\n",
    );

    // 模拟 @electric-sql/pglite@0.6.1 + @electric-sql/pglite-pgvector@0.1.1
    const pgliteDir = path.join(
      repo,
      "node_modules",
      "@electric-sql",
      "pglite",
    );
    fs.mkdirSync(path.join(pgliteDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pgliteDir, "package.json"),
      JSON.stringify({ name: "@electric-sql/pglite", version: "0.6.1" }),
    );
    for (const f of [
      "pglite.wasm",
      "pglite.data",
      "initdb.wasm",
      "pglite.js",
    ]) {
      fs.writeFileSync(path.join(pgliteDir, "dist", f), "stub");
    }
    const vecDir = path.join(
      repo,
      "node_modules",
      "@electric-sql",
      "pglite-pgvector",
    );
    fs.mkdirSync(path.join(vecDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(vecDir, "package.json"),
      JSON.stringify({
        name: "@electric-sql/pglite-pgvector",
        version: "0.1.1",
      }),
    );
    fs.writeFileSync(path.join(vecDir, "dist", "index.js"), "export {};\n");
    fs.writeFileSync(path.join(vecDir, "dist", "vector.tar.gz"), "stub-vec");

    // 模拟 Bun 隔离 .bun 布局下的 css-tree + 传递依赖 mdn-data / source-map-js
    const bunCssParent = path.join(
      repo,
      "node_modules",
      ".bun",
      "css-tree@3.2.1",
      "node_modules",
    );
    const cssTreeReal = path.join(bunCssParent, "css-tree");
    fs.mkdirSync(path.join(cssTreeReal, "data"), { recursive: true });
    fs.mkdirSync(path.join(cssTreeReal, "lib"), { recursive: true });
    fs.writeFileSync(
      path.join(cssTreeReal, "package.json"),
      JSON.stringify({
        name: "css-tree",
        version: "3.2.1",
        dependencies: { "mdn-data": "2.27.1", "source-map-js": "1.2.2" },
      }),
    );
    fs.writeFileSync(path.join(cssTreeReal, "data", "patch.json"), "{}");
    fs.writeFileSync(path.join(cssTreeReal, "lib", "index.js"), "export {};\n");
    const mdnDir = path.join(bunCssParent, "mdn-data");
    fs.mkdirSync(path.join(mdnDir, "css"), { recursive: true });
    fs.writeFileSync(
      path.join(mdnDir, "package.json"),
      JSON.stringify({ name: "mdn-data", version: "2.27.1" }),
    );
    fs.writeFileSync(path.join(mdnDir, "css", "properties.json"), "{}");
    const smDir = path.join(bunCssParent, "source-map-js");
    fs.mkdirSync(smDir, { recursive: true });
    fs.writeFileSync(
      path.join(smDir, "package.json"),
      JSON.stringify({ name: "source-map-js", version: "1.2.2" }),
    );
    fs.symlinkSync(
      path.join(repo, "node_modules", ".bun", "css-tree@3.2.1", "node_modules", "css-tree"),
      path.join(repo, "node_modules", "css-tree"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const targetDir = path.join(root, "build-stage", "local-server");
    const staged = stageLocalServer({
      repoRoot: repo,
      entryPath: entry,
      targetDir,
      version: "0.1.216",
      buildImpl: ({ outfile }) => {
        fs.writeFileSync(outfile, "export const ok = true;\n");
      },
    });
    assert.equal(staged.meta.version, "0.1.216");
    assert.equal(staged.meta.pgliteVersion, "0.6.1");
    assert.equal(staged.meta.pgvectorVersion, "0.1.1");
    assert.equal(staged.meta.cssTreeVersion, "3.2.1");
    assert.equal(staged.meta.migrationCount, 1);
    assert.ok(fs.existsSync(path.join(targetDir, META_NAME)));
    assert.ok(
      fs.existsSync(
        path.join(targetDir, "node_modules", "css-tree", "data", "patch.json"),
      ),
    );
    assert.ok(
      fs.existsSync(
        path.join(targetDir, "node_modules", "css-tree", "lib", "index.js"),
      ),
    );
    assert.ok(
      fs.existsSync(
        path.join(
          targetDir,
          "node_modules",
          "mdn-data",
          "css",
          "properties.json",
        ),
      ),
    );
    assert.ok(
      fs.existsSync(
        path.join(targetDir, "node_modules", "source-map-js", "package.json"),
      ),
    );

    const verified = verifyLocalServerDir(targetDir);
    assert.equal(verified.pgliteLayout, "pglite-0.6");
    assert.equal(verified.migrationCount, 1);

    // 删除 css-tree/data/patch.json 后校验必须失败
    const patchFile = path.join(
      targetDir,
      "node_modules",
      "css-tree",
      "data",
      "patch.json",
    );
    fs.rmSync(patchFile);
    assert.throws(() => verifyLocalServerDir(targetDir), /css-tree/);
    fs.writeFileSync(patchFile, "{}");

    // 删除 vector.tar.gz 后校验必须失败
    fs.rmSync(
      path.join(
        targetDir,
        "node_modules",
        "@electric-sql",
        "pglite-pgvector",
        "dist",
        "vector.tar.gz",
      ),
    );
    assert.throws(() => verifyLocalServerDir(targetDir), /vector\.tar\.gz/);

    // 校验 shell-fingerprint 忽略 build-stage 目录
    const pcCopy = path.join(root, "pc-fp");
    fs.mkdirSync(path.join(pcCopy, "src"), { recursive: true });
    fs.mkdirSync(path.join(pcCopy, "build"), { recursive: true });
    fs.mkdirSync(path.join(pcCopy, "assets"), { recursive: true });
    for (const rel of [
      "package.json",
      "build/icon.ico",
      "build/installer.nsh",
      "assets/icon.png",
    ]) {
      fs.copyFileSync(path.join(__dirname, "..", rel), path.join(pcCopy, rel));
    }
    fs.writeFileSync(path.join(pcCopy, "src", "main.js"), "// main\n");
    const before = fp.compute(pcCopy);
    fs.mkdirSync(path.join(pcCopy, "src", "build-stage"), { recursive: true });
    fs.writeFileSync(
      path.join(pcCopy, "src", "build-stage", "dummy.mjs"),
      "export default 1;\n",
    );
    const after = fp.compute(pcCopy);
    assert.equal(after.hash, before.hash);
    assert.equal(after.clientHash, before.clientHash);
  });
});

test("vps-wizard and main.js enforce pinned TOFU, start-before-commit local mode, migration cleanup, and SSH fingerprint save guard", () => {
  const wizardSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "ui", "vps-wizard.js"),
    "utf8",
  );
  const mainSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "main.js"),
    "utf8",
  );

  // 1. 部署阶段严禁 trustNewHostKey: true，且编辑 host/port 必须作废预检与指纹
  const deployStartBlock = wizardSrc.slice(
    wizardSrc.indexOf('$("startDeployBtn").addEventListener('),
    wizardSrc.indexOf('$("cancelDeployBtn").addEventListener('),
  );
  assert.ok(deployStartBlock.includes("if (!trustedHostKeySha256)"));
  assert.ok(
    deployStartBlock.includes("readSshConn({ trustNewHostKey: false })"),
  );
  assert.ok(!deployStartBlock.includes("trustNewHostKey: true"));
  assert.ok(
    wizardSrc.includes(
      '$("sshHost").addEventListener("input", invalidatePreflightState)',
    ),
  );
  assert.ok(
    wizardSrc.includes(
      '$("sshPort").addEventListener("input", invalidatePreflightState)',
    ),
  );

  // 2. startLocalMode 必须先 await mgr.start() 成功后再 commit activeProfileId="local"
  const startLocalBlock = mainSrc.slice(
    mainSrc.indexOf("async function startLocalMode("),
    mainSrc.indexOf("async function activateSshProfile("),
  );
  assert.ok(
    startLocalBlock.indexOf("await mgr.start()") <
      startLocalBlock.indexOf('config.setActiveProfile("local")'),
  );

  // 3. handleMigrationSummary 必须在 finally 中停止临时启动的 localServerManager
  const migSumBlock = mainSrc.slice(
    mainSrc.indexOf("async function handleMigrationSummary("),
    mainSrc.indexOf("async function handleRunMigration("),
  );
  assert.ok(
    migSumBlock.includes("finally") &&
      migSumBlock.includes("localServerManager?.stop?.()"),
  );

  // 4. vps:save-profile 必须校验 cloud-ssh 主机指纹且不为 cloud-https 落盘 adminPassword
  const saveBlock = mainSrc.slice(
    mainSrc.indexOf('handleLocal("vps:save-profile"'),
    mainSrc.indexOf('handleLocal("migration:summary"'),
  );
  assert.ok(saveBlock.includes("if (!sshFingerprint)"));
  const upsertSlice = saveBlock.slice(
    saveBlock.indexOf("config.upsertProfile("),
    saveBlock.indexOf("if (typeof dataIn.sshSecret"),
  );
  assert.ok(!upsertSlice.includes("adminPassword"));
});

test("pc/package.json extraResources maps local-server/node_modules explicitly past electron-builder root node_modules filter", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8"),
  );
  const extra = Array.isArray(pkg?.build?.extraResources)
    ? pkg.build.extraResources
    : [];
  const serverRoot = extra.find(
    (entry) =>
      entry &&
      entry.from === "build-stage/local-server" &&
      entry.to === "local-server",
  );
  const hasServerNodeModules = extra.some(
    (entry) =>
      entry &&
      entry.from === "build-stage/local-server/node_modules" &&
      entry.to === "local-server/node_modules",
  );
  const hasDshNodeModules = extra.some(
    (entry) =>
      entry &&
      entry.from === "build-stage/local-server/runtime/dsh/node_modules" &&
      entry.to === "local-server/runtime/dsh/node_modules",
  );
  assert.ok(serverRoot, "extraResources 必须包含 build-stage/local-server");
  const rootFilters = Array.isArray(serverRoot.filter) ? serverRoot.filter : [];
  assert.ok(
    rootFilters.includes("!node_modules/**") &&
      rootFilters.includes("!runtime/dsh/node_modules/**"),
    "build-stage/local-server 必须显式排除 node_modules 与 runtime/dsh/node_modules，避免 Windows 下并发重复拷贝引发 EBUSY",
  );
  assert.ok(
    hasServerNodeModules,
    "extraResources 必须显式映射 build-stage/local-server/node_modules，绕开 electron-builder 对根 node_modules 的过滤",
  );
  assert.ok(
    hasDshNodeModules,
    "extraResources 必须显式映射 build-stage/local-server/runtime/dsh/node_modules",
  );
});
