"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const stageLocalServer = require("../scripts/stage-local-server");
const envUtils = require("../src/lib/env-utils");
const processUtils = require("../src/lib/process-utils");

const PC_ROOT = path.resolve(__dirname, "..");
const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(filePath, content = "ok") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function populateLocalServerFixture(rootDir, { layout }) {
  const coreDir =
    layout === "staged-flat" ? path.join(rootDir, "core") : rootDir;
  const serverDepsDir =
    layout === "staged-flat"
      ? path.join(rootDir, "server-deps")
      : path.join(rootDir, "node_modules");
  const dshCoreDir = path.join(coreDir, "runtime", "dsh");
  const dshDepsDir =
    layout === "staged-flat"
      ? path.join(rootDir, "dsh-deps")
      : path.join(dshCoreDir, "node_modules");

  writeFile(path.join(coreDir, "server.mjs"), "export default {};\n");
  writeFile(
    path.join(coreDir, stageLocalServer.META_NAME),
    JSON.stringify({
      version: "0.1.216",
      dshRuntime: { version: "0.1.0", dshVersion: "1.0.0" },
    }),
  );
  writeFile(
    path.join(serverDepsDir, "@electric-sql", "pglite", "dist", "pglite.wasm"),
    "wasm",
  );
  writeFile(
    path.join(serverDepsDir, "@electric-sql", "pglite", "dist", "pglite.data"),
    "data",
  );
  writeFile(
    path.join(
      serverDepsDir,
      "@electric-sql",
      "pglite-pgvector",
      "dist",
      "vector.tar.gz",
    ),
    "vec",
  );
  writeFile(
    path.join(serverDepsDir, "css-tree", "package.json"),
    JSON.stringify({ name: "css-tree", version: "3.2.1" }),
  );
  writeFile(path.join(serverDepsDir, "css-tree", "data", "patch.json"), "{}");
  writeFile(
    path.join(serverDepsDir, "mdn-data", "package.json"),
    JSON.stringify({ name: "mdn-data", version: "2.0.0" }),
  );
  writeFile(
    path.join(coreDir, "drizzle", "meta", "_journal.json"),
    JSON.stringify({ entries: [] }),
  );
  writeFile(path.join(coreDir, "drizzle", "0000_init.sql"), "SELECT 1;\n");
  writeFile(
    path.join(coreDir, "examples", "zh-CN", "tenant.yaml"),
    "name: test\n",
  );
  writeFile(path.join(coreDir, "deploy", "vps-bootstrap.sh"), "#!/bin/sh\n");

  writeFile(path.join(dshCoreDir, "src", "start.mjs"), "console.log('dsh');\n");
  writeFile(
    path.join(dshCoreDir, "package.json"),
    JSON.stringify({
      name: "dsh-runtime",
      version: "0.1.0",
      dependencies: { "@deepseek-ai/dsh": "1.0.0" },
    }),
  );
  writeFile(
    path.join(dshDepsDir, "@deepseek-ai", "dsh", "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "1.0.0" }),
  );
  return { coreDir, serverDepsDir, dshCoreDir, dshDepsDir };
}

describe("stage-local-server verifyLocalServerDir layouts & regression guard", () => {
  test("a declared companion extension must have a matching manifest and nonempty ZIP", () => {
    const root = makeTempDir("cb-extension-");
    populateLocalServerFixture(root, { layout: "staged-flat" });
    const core = path.join(root, "core");
    const metaPath = path.join(core, stageLocalServer.META_NAME);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    writeFile(metaPath, JSON.stringify({ ...meta, hasBrowserExtension: true }));
    const verify = () => stageLocalServer.verifyLocalServerDir(root, { targetPlatform: "win32", targetArch: "x64" });
    const manifest = path.join(core, "extension", "manifest.json");
    writeFile(manifest, JSON.stringify({ version: "0.0.1", manifest_version: 3 }));
    assert.throws(verify, /扩展清单版本/);
    writeFile(manifest, JSON.stringify({ version: meta.version, manifest_version: 3 }));
    const zip = path.join(core, "extension", "chisabot-chrome-extension.zip");
    writeFile(zip, "");
    assert.throws(verify, /扩展安装包为空/);
    writeFile(zip, "fixture");
    assert.equal(verify().version, meta.version);
  });
  test("verifies staged-flat layout and rejects nested core/node_modules regression", () => {
    const root = makeTempDir("chisabot-stage-flat-");
    const { coreDir, dshCoreDir } = populateLocalServerFixture(root, {
      layout: "staged-flat",
    });

    const result = stageLocalServer.verifyLocalServerDir(root, {
      requireDshRuntime: true,
    });
    assert.equal(result.layout, "staged-flat");
    assert.equal(result.version, "0.1.216");
    assert.equal(result.hasDshRuntime, true);

    // Injecting nested core/node_modules must fail to guard against Windows EBUSY.
    const nestedCoreNm = path.join(coreDir, "node_modules");
    fs.mkdirSync(nestedCoreNm, { recursive: true });
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(root, {
          requireDshRuntime: true,
        }),
      /禁止嵌套 node_modules/,
    );
    fs.rmSync(nestedCoreNm, { recursive: true, force: true });

    // Injecting nested core/runtime/dsh/node_modules must also fail.
    const nestedDshNm = path.join(dshCoreDir, "node_modules");
    fs.mkdirSync(nestedDshNm, { recursive: true });
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(root, {
          requireDshRuntime: true,
        }),
      /禁止嵌套 node_modules/,
    );
  });

  test("verifies packaged layout and catches missing critical runtime files", () => {
    const root = makeTempDir("chisabot-stage-pkg-");
    const { serverDepsDir } = populateLocalServerFixture(root, {
      layout: "packaged",
    });

    const result = stageLocalServer.verifyLocalServerDir(root, {
      requireDshRuntime: true,
    });
    assert.equal(result.layout, "packaged");
    assert.equal(result.pgliteLayout, "pglite-0.6");
    assert.equal(result.migrationCount, 1);

    fs.rmSync(path.join(serverDepsDir, "css-tree", "data", "patch.json"));
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(root, {
          requireDshRuntime: true,
        }),
      /css-tree/,
    );
  });

  test("prunes dsh-experimental-inspector/lib/devtools during staging and enforces Windows MAX_PATH budget", () => {
    const repo = makeTempDir("chisabot-dsh-prune-repo-");
    const stageRoot = path.join(makeTempDir("chisabot-dsh-prune-out-"), "local-server");
    populateLocalServerFixture(stageRoot, { layout: "staged-flat" });

    // Construct a minimal runtime/dsh source tree containing the 210-char DevTools description file.
    const dshRoot = path.join(repo, "runtime", "dsh");
    writeFile(path.join(dshRoot, "src", "start.mjs"), "console.log('dsh');\n");
    writeFile(
      path.join(dshRoot, "package.json"),
      JSON.stringify({
        name: "@chisabot/dsh-runtime",
        version: "0.1.0",
        dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
      }),
    );
    writeFile(
      path.join(dshRoot, "node_modules", "@deepseek-ai", "dsh", "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }),
    );
    const inspectorRoot = path.join(
      dshRoot,
      "node_modules",
      "@deepseek-ai",
      "dsh-experimental-inspector",
    );
    writeFile(
      path.join(inspectorRoot, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh-experimental-inspector", version: "0.2.2-rc.1" }),
    );
    writeFile(path.join(inspectorRoot, "lib", "index.js"), "export default {};\n");
    writeFile(
      path.join(
        inspectorRoot,
        "lib",
        "devtools",
        "models",
        "issues_manager",
        "descriptions",
        "selectElementAccessibilityInteractiveContentAttributesSelectDescendant.md",
      ),
      "# long devtools description\n",
    );

    const verified = stageLocalServer.stageDshRuntimeOnly({
      repoRoot: repo,
      targetDir: stageRoot,
      targetPlatform: "win32",
      targetArch: "x64",
    });
    assert.equal(verified.hasDshRuntime, true);
    assert.equal(
      verified.maxPackagedRelativePathLength <= stageLocalServer.MAX_PACKAGED_RELATIVE_PATH_LEN,
      true,
    );

    const stagedInspector = path.join(
      stageRoot,
      "dsh-deps",
      "@deepseek-ai",
      "dsh-experimental-inspector",
    );
    assert.equal(fs.existsSync(path.join(stagedInspector, "package.json")), true);
    assert.equal(fs.existsSync(path.join(stagedInspector, "lib", "index.js")), true);
    assert.equal(fs.existsSync(path.join(stagedInspector, "lib", "devtools")), false);

    // Re-injecting a >185-char packaged relative path must be rejected by verifyLocalServerDir.
    writeFile(
      path.join(
        stagedInspector,
        "lib",
        "devtools",
        "models",
        "issues_manager",
        "descriptions",
        "selectElementAccessibilityInteractiveContentAttributesSelectDescendant.md",
      ),
      "# regression\n",
    );
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "win32",
        }),
      /MAX_PATH/,
    );
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "darwin",
        }),
      /应裁剪的无用目录/,
    );
  });

  test("applies darwin POSIX path budget for macOS .app native deps while still rejecting unpruned devtools", () => {
    const stageRoot = path.join(
      makeTempDir("chisabot-darwin-budget-"),
      "local-server",
    );
    populateLocalServerFixture(stageRoot, { layout: "staged-flat" });

    // Replicate the 207-char @deepseek-ai/libreoffice-kit-darwin-arm64 macOS .app bundle path.
    const macAppFile = path.join(
      stageRoot,
      "dsh-deps",
      "@deepseek-ai",
      "libreoffice-kit-darwin-arm64",
      "program",
      "LibreOfficeDev.app",
      "Contents",
      "Resources",
      "config",
      "soffice.cfg",
      "modules",
      "simpress",
      "popupmenu",
      "pagepanecanvasmaster.xml",
    );
    writeFile(macAppFile, "<menu/>\n");

    const darwinResult = stageLocalServer.verifyLocalServerDir(stageRoot, {
      requireDshRuntime: true,
      targetPlatform: "darwin",
      targetArch: "arm64",
    });
    assert.equal(darwinResult.hasDshRuntime, true);
    assert.equal(
      darwinResult.maxPackagedRelativePathLength >
        stageLocalServer.MAX_PACKAGED_RELATIVE_PATH_LEN,
      true,
    );

    // Windows verification must still strictly reject the 207-char path under MAX_PATH.
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "win32",
          targetArch: "x64",
        }),
      /MAX_PATH/,
    );

    // Darwin must still reject unpruned PRUNED_DSH_SUBTREES even when under 512 chars.
    writeFile(
      path.join(
        stageRoot,
        "dsh-deps",
        "@deepseek-ai",
        "dsh-experimental-inspector",
        "lib",
        "devtools",
        "index.js",
      ),
      "export {};\n",
    );
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "darwin",
          targetArch: "arm64",
        }),
      /应裁剪的无用目录/,
    );
  });
});

describe("prepare-release-build --configure --dry-run", () => {
  test("produces generic and custom dry-run configuration without mutating files", () => {
    const scriptPath = path.join(
      PC_ROOT,
      "scripts",
      "prepare-release-build.js",
    );

    const genericOut = execFileSync(
      process.execPath,
      [
        scriptPath,
        "--configure",
        "--dry-run",
        "--flavor",
        "generic",
        "--repo",
        "ChisaAlter/ChisaBot",
      ],
      { cwd: PC_ROOT, encoding: "utf8" },
    );
    const genericCfg = JSON.parse(genericOut);
    assert.equal(genericCfg.mode, "configure");
    assert.equal(genericCfg.dryRun, true);
    assert.equal(genericCfg.flavor, "generic");
    assert.deepEqual(genericCfg.buildConfig, {
      serverUrl: "",
      updateFeed: "",
      githubRepo: "ChisaAlter/ChisaBot",
    });
    assert.equal(
      genericCfg.publishUrl,
      "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
    );

    const customOut = execFileSync(
      process.execPath,
      [
        scriptPath,
        "--configure",
        "--dry-run",
        "--flavor",
        "custom",
        "--repo",
        "Corp/Bot",
        "--server-url",
        "https://bot.corp.test",
        "--pc-feed",
        "https://dl.corp.test/pc///",
      ],
      { cwd: PC_ROOT, encoding: "utf8" },
    );
    const customCfg = JSON.parse(customOut);
    assert.equal(customCfg.buildConfig.serverUrl, "https://bot.corp.test");
    assert.equal(customCfg.publishUrl, "https://dl.corp.test/pc/");
  });
});

describe("env-utils & process-utils contracts", () => {
  test("env-utils handles case-insensitive env lookup/delete/canonical set and ~ expansion", () => {
    const env = { Path: "C:\\Tools", userprofile: '"C:\\Users\\Alice"' };
    const opts = { alwaysCaseInsensitive: true };

    assert.equal(
      envUtils.getOwnEnvCaseInsensitive(env, "PATH", opts),
      "C:\\Tools",
    );
    assert.equal(envUtils.hasOwnEnvCaseInsensitive(env, "path", opts), true);

    envUtils.setEnvCanonical(env, "PATH", "C:\\Bin", opts);
    assert.equal("Path" in env, false);
    assert.equal(env.PATH, "C:\\Bin");

    envUtils.deleteEnvCaseInsensitive(env, "path", opts);
    assert.equal(envUtils.hasOwnEnvCaseInsensitive(env, "PATH", opts), false);

    assert.equal(envUtils.stripWrappingQuotes('  "hello"  '), "hello");
    const fakeHome = path.resolve(os.tmpdir(), "chisabot-fake-home");
    const homeEnv = { USERPROFILE: fakeHome, HOME: fakeHome };
    assert.equal(envUtils.getHomeDir(homeEnv), fakeHome);
    assert.equal(envUtils.expandHomeWithEnv("~", homeEnv), fakeHome);
    assert.equal(
      envUtils.expandHomeWithEnv("~/sub/dir", homeEnv),
      path.resolve(fakeHome, "sub/dir"),
    );
  });

  test("process-utils safely escapes Windows .cmd commands and injection metacharacters", () => {
    assert.equal(processUtils.quoteWinCmdToken("--version"), "--version");
    assert.equal(processUtils.quoteWinCmdToken("foo/bar.js"), "foo/bar.js");

    const injected = processUtils.quoteWinCmdToken('a"&calc.exe|%SECRET%');
    // Double-escaped ^ prevents cmd.exe from breaking quotes, chaining commands, or expanding %SECRET%.
    assert.match(injected, /\^\^\^"/);
    assert.match(injected, /\^\^\^&/);
    assert.match(injected, /\^\^\^\|/);
    assert.match(injected, /\^\^\^%/);

    const escapedCmd = processUtils.escapeWinCmdCommand(
      "C:\\Program Files\\bun (1).cmd\r\n",
    );
    assert.equal(escapedCmd.includes("\n"), false);
    assert.match(escapedCmd, /\^ /);
    assert.match(escapedCmd, /\^\(/);

    const inv = processUtils.buildWinCmdInvocation(
      "C:\\Program Files\\bun.cmd",
      ["--version", "hello & world"],
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    );
    assert.equal(inv.file, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(inv.windowsVerbatimArguments, true);
    assert.deepEqual(inv.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(inv.args[3].startsWith('"'), true);
    assert.equal(inv.args[3].endsWith('"'), true);
  });
});

describe("verify-desktop-staging CLI --extension-dir forwarding and validation", () => {
  const verifyScript = path.resolve(
    __dirname,
    "..",
    "..",
    "scripts",
    "verify-desktop-staging.mjs",
  );

  test("parseArgs accepts optional --extension-dir and rejects missing or flag-like values", async () => {
    const { pathToFileURL } = require("node:url");
    const mod = await import(pathToFileURL(verifyScript).href);

    const withoutFlag = mod.parseArgs([
      "--target-platform",
      "linux",
      "--target-arch",
      "x64",
    ]);
    assert.equal(withoutFlag.extensionDir, "");
    assert.equal(withoutFlag.targetPlatform, "linux");
    assert.equal(withoutFlag.targetArch, "x64");

    const withFlag = mod.parseArgs([
      "--target-platform",
      "linux",
      "--target-arch",
      "x64",
      "--extension-dir",
      "browser-extension/dist",
    ]);
    assert.equal(withFlag.extensionDir, "browser-extension/dist");

    assert.throws(
      () => mod.parseArgs(["--extension-dir"]),
      /Missing value for --extension-dir/,
    );
    assert.throws(
      () => mod.parseArgs(["--extension-dir", "--target-arch", "x64"]),
      /Missing value for --extension-dir/,
    );
    assert.throws(
      () => mod.parseArgs(["--extension-dir", "   "]),
      /Missing value for --extension-dir/,
    );
    assert.throws(
      () => mod.parseArgs(["--unknown-flag"]),
      /Unknown argument/,
    );

    const resolved = mod.resolveExtensionDir("browser-extension");
    assert.equal(
      resolved,
      path.resolve(__dirname, "..", "..", "browser-extension"),
    );
  });

  test("CLI fails fast with non-zero exit when --extension-dir lacks a value", () => {
    const { spawnSync } = require("node:child_process");
    const res = spawnSync(
      process.execPath,
      [verifyScript, "--extension-dir"],
      { encoding: "utf8" },
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr || "", /Missing value for --extension-dir/);
  });
});

describe("PLAT-07 native engine pruning and package size budget", () => {
  const checkBudget = require("../scripts/check-package-budget");

  function populateNativeEngineFixture(repo, stageRoot) {
    populateLocalServerFixture(stageRoot, { layout: "staged-flat" });
    const dshRoot = path.join(repo, "runtime", "dsh");
    writeFile(path.join(dshRoot, "src", "start.mjs"), "console.log('dsh');\n");
    writeFile(
      path.join(dshRoot, "package.json"),
      JSON.stringify({
        name: "@chisabot/dsh-runtime",
        version: "0.1.0",
        dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
      }),
    );
    const scope = path.join(dshRoot, "node_modules", "@deepseek-ai");
    writeFile(
      path.join(scope, "dsh", "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }),
    );
    for (const pkg of [
      "libreoffice-kit-win32-x64",
      "libreoffice-kit-darwin-arm64",
      "libreoffice-kit-wasm",
    ]) {
      writeFile(
        path.join(scope, pkg, "package.json"),
        JSON.stringify({ name: `@deepseek-ai/${pkg}`, version: "0.1.5" }),
      );
      writeFile(path.join(scope, pkg, "engine.bin"), "engine");
    }
  }

  test("staging keeps only the target platform native engine and drops wasm fallback", () => {
    const repo = makeTempDir("chisabot-native-repo-");
    const stageRoot = path.join(makeTempDir("chisabot-native-out-"), "local-server");
    populateNativeEngineFixture(repo, stageRoot);

    stageLocalServer.stageDshRuntimeOnly({
      repoRoot: repo,
      targetDir: stageRoot,
      targetPlatform: "win32",
      targetArch: "x64",
    });
    const scope = path.join(stageRoot, "dsh-deps", "@deepseek-ai");
    assert.equal(fs.existsSync(path.join(scope, "libreoffice-kit-win32-x64")), true);
    assert.equal(fs.existsSync(path.join(scope, "libreoffice-kit-darwin-arm64")), false);
    assert.equal(fs.existsSync(path.join(scope, "libreoffice-kit-wasm")), false);

    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "darwin",
          targetArch: "arm64",
        }),
      /非目标架构原生包/,
    );
  });

  function populateInstalledLayout(
    dist,
    { platform = "win32", arch = "x64" } = {},
  ) {
    const unpacked = path.join(dist, "win-unpacked");
    const resources = path.join(unpacked, "resources");
    writeFile(path.join(resources, "app.asar"), "asar");
    writeFile(
      path.join(
        resources,
        "app.asar.unpacked",
        "local-server",
        "node_modules",
        "node-pty",
        "prebuilds",
        `${platform}-${arch}`,
        "pty.node",
      ),
      "native",
    );
    const nativeDir = path.join(
      resources,
      "node_modules",
      "@deepseek-ai",
      `libreoffice-kit-${platform}-${arch}`,
    );
    writeFile(path.join(nativeDir, "package.json"), "{}");
    writeFile(path.join(nativeDir, "prebuilds.json"), "{}");
    return unpacked;
  }

  test("package size budget rejects oversized installers and foreign unpacked engines", () => {
    const dist = makeTempDir("chisabot-budget-");
    fs.writeFileSync(
      path.join(dist, "ChisaBot-0.1.225-x64-setup.exe"),
      Buffer.alloc(1024 * 1024),
    );
    const ok = checkBudget.checkDistDir(dist, {
      budgets: { setup: 2, portableZip: 2, dmg: 2, macZip: 2 },
    });
    assert.equal(ok.violations.length, 0);
    assert.equal(ok.results[0].kind, "setup");

    const tooBig = checkBudget.checkDistDir(dist, {
      budgets: { setup: 0.5, portableZip: 2, dmg: 2, macZip: 2 },
    });
    assert.equal(tooBig.violations.length, 1);
    assert.match(tooBig.violations[0], /超出预算/);

    const unpacked = populateInstalledLayout(dist);
    assert.deepEqual(checkBudget.checkUnpackedDirs(dist), []);

    const scope = path.join(
      unpacked,
      "resources",
      "node_modules",
      "@deepseek-ai",
    );
    writeFile(
      path.join(scope, "libreoffice-kit-darwin-arm64", "package.json"),
      "{}",
    );
    const violations = checkBudget.checkUnpackedDirs(dist);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /libreoffice-kit-darwin-arm64/);
  });

  test("installed layout check enforces app.asar, unpacked budget, native engine and loose file count", () => {
    const dist = makeTempDir("chisabot-layout-");
    const unpacked = populateInstalledLayout(dist);
    const baseline = checkBudget.checkInstalledLayout(unpacked, "win32", "x64");
    assert.deepEqual(baseline.violations, []);
    assert.equal(
      baseline.totalFiles <= checkBudget.INSTALLED_FILE_BUDGETS.win32,
      true,
    );

    const legacyDir = path.join(unpacked, "resources", "local-server");
    writeFile(path.join(legacyDir, "server.mjs"), "export default {};\n");
    assert.match(
      checkBudget
        .checkInstalledLayout(unpacked, "win32", "x64")
        .violations.join("\n"),
      /残留旧平铺目录 resources\/local-server/,
    );
    fs.rmSync(legacyDir, { recursive: true, force: true });

    const unpackedDir = path.join(unpacked, "resources", "app.asar.unpacked");
    for (let i = 0; i < 41; i += 1) {
      writeFile(path.join(unpackedDir, "extra", `native-${i}.node`), "native");
    }
    assert.match(
      checkBudget
        .checkInstalledLayout(unpacked, "win32", "x64")
        .violations.join("\n"),
      /app\.asar\.unpacked 松散文件 42 个，超出预算 40/,
    );
    fs.rmSync(path.join(unpackedDir, "extra"), {
      recursive: true,
      force: true,
    });

    const nativeDir = path.join(
      unpacked,
      "resources",
      "node_modules",
      "@deepseek-ai",
      "libreoffice-kit-win32-x64",
    );
    fs.rmSync(path.join(nativeDir, "prebuilds.json"));
    assert.match(
      checkBudget
        .checkInstalledLayout(unpacked, "win32", "x64")
        .violations.join("\n"),
      /缺少外置 LibreOffice 原生引擎/,
    );
    writeFile(path.join(nativeDir, "prebuilds.json"), "{}");

    fs.rmSync(path.join(unpacked, "resources", "app.asar"));
    assert.match(
      checkBudget
        .checkInstalledLayout(unpacked, "win32", "x64")
        .violations.join("\n"),
      /缺少 resources\/app\.asar/,
    );
    writeFile(path.join(unpacked, "resources", "app.asar"), "asar");

    for (let i = 0; i < 900; i += 1) {
      writeFile(
        path.join(unpacked, "resources", "extra", `loose-${i}.txt`),
        "x",
      );
    }
    assert.match(
      checkBudget
        .checkInstalledLayout(unpacked, "win32", "x64")
        .violations.join("\n"),
      /安装后松散文件总数 \d+ 个，超出预算 880/,
    );
  });
});

describe("node-pty native pruning (target platform/arch prebuilds, no .pdb)", () => {
  test("shouldPruneNodePtyEntry keeps only target prebuilds/conpty and drops every .pdb", () => {
    const prune = stageLocalServer.shouldPruneNodePtyEntry;
    assert.equal(
      prune("node-pty/prebuilds/win32-x64/pty.node", "win32", "x64"),
      false,
    );
    assert.equal(prune("node-pty/prebuilds/win32-x64", "win32", "x64"), false);
    assert.equal(
      prune("node-pty/prebuilds/win32-arm64/pty.node", "win32", "x64"),
      true,
    );
    assert.equal(
      prune("node-pty/prebuilds/darwin-arm64/pty.node", "win32", "x64"),
      true,
    );
    assert.equal(
      prune("node-pty/prebuilds/linux-x64/pty.node", "win32", "x64"),
      true,
    );
    assert.equal(
      prune(
        "node-pty/third_party/conpty/1.20.1/win10-x64/conpty.dll",
        "win32",
        "x64",
      ),
      false,
    );
    assert.equal(
      prune(
        "node-pty/third_party/conpty/1.20.1/win10-arm64/conpty.dll",
        "win32",
        "x64",
      ),
      true,
    );
    assert.equal(
      prune(
        "node-pty/third_party/conpty/1.20.1/win10-x64/conpty.dll",
        "darwin",
        "arm64",
      ),
      true,
    );
    assert.equal(
      prune("node-pty/build/Release/pty.node.pdb", "win32", "x64"),
      true,
    );
    assert.equal(
      prune("node-pty/build/Release/pty.node", "win32", "x64"),
      false,
    );
  });

  test("staging prunes foreign node-pty binaries and debug symbols for win32/x64 and darwin/arm64", () => {
    const buildRepo = () => {
      const repo = makeTempDir("chisabot-pty-repo-");
      const dshRoot = path.join(repo, "runtime", "dsh");
      writeFile(
        path.join(dshRoot, "src", "start.mjs"),
        "console.log('dsh');\n",
      );
      writeFile(
        path.join(dshRoot, "package.json"),
        JSON.stringify({
          name: "@chisabot/dsh-runtime",
          version: "0.1.0",
          dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
        }),
      );
      writeFile(
        path.join(
          dshRoot,
          "node_modules",
          "@deepseek-ai",
          "dsh",
          "package.json",
        ),
        JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }),
      );
      const pty = path.join(dshRoot, "node_modules", "node-pty");
      writeFile(
        path.join(pty, "package.json"),
        JSON.stringify({ name: "node-pty", version: "1.1.0" }),
      );
      for (const dir of [
        "win32-x64",
        "win32-arm64",
        "darwin-arm64",
        "darwin-x64",
        "linux-x64",
      ]) {
        writeFile(path.join(pty, "prebuilds", dir, "pty.node"), "native");
      }
      for (const dir of ["win10-x64", "win10-arm64", "win10-x86"]) {
        writeFile(
          path.join(pty, "third_party", "conpty", "1.20.1", dir, "conpty.dll"),
          "dll",
        );
      }
      writeFile(path.join(pty, "build", "Release", "pty.node"), "native");
      writeFile(path.join(pty, "build", "Release", "pty.node.pdb"), "symbols");
      return repo;
    };

    const winStage = path.join(
      makeTempDir("chisabot-pty-win-"),
      "local-server",
    );
    populateLocalServerFixture(winStage, { layout: "staged-flat" });
    stageLocalServer.stageDshRuntimeOnly({
      repoRoot: buildRepo(),
      targetDir: winStage,
      targetPlatform: "win32",
      targetArch: "x64",
    });
    const stagedWinPty = path.join(winStage, "dsh-deps", "node-pty");
    assert.equal(
      fs.existsSync(
        path.join(stagedWinPty, "prebuilds", "win32-x64", "pty.node"),
      ),
      true,
    );
    for (const dir of [
      "win32-arm64",
      "darwin-arm64",
      "darwin-x64",
      "linux-x64",
    ]) {
      assert.equal(
        fs.existsSync(path.join(stagedWinPty, "prebuilds", dir)),
        false,
      );
    }
    assert.equal(
      fs.existsSync(
        path.join(
          stagedWinPty,
          "third_party",
          "conpty",
          "1.20.1",
          "win10-x64",
          "conpty.dll",
        ),
      ),
      true,
    );
    for (const dir of ["win10-arm64", "win10-x86"]) {
      assert.equal(
        fs.existsSync(
          path.join(stagedWinPty, "third_party", "conpty", "1.20.1", dir),
        ),
        false,
      );
    }
    assert.equal(
      fs.existsSync(path.join(stagedWinPty, "build", "Release", "pty.node")),
      true,
    );
    assert.equal(
      fs.existsSync(
        path.join(stagedWinPty, "build", "Release", "pty.node.pdb"),
      ),
      false,
    );

    const macStage = path.join(
      makeTempDir("chisabot-pty-mac-"),
      "local-server",
    );
    populateLocalServerFixture(macStage, { layout: "staged-flat" });
    stageLocalServer.stageDshRuntimeOnly({
      repoRoot: buildRepo(),
      targetDir: macStage,
      targetPlatform: "darwin",
      targetArch: "arm64",
    });
    const stagedMacPty = path.join(macStage, "dsh-deps", "node-pty");
    assert.equal(
      fs.existsSync(
        path.join(stagedMacPty, "prebuilds", "darwin-arm64", "pty.node"),
      ),
      true,
    );
    for (const dir of ["win32-x64", "win32-arm64", "darwin-x64", "linux-x64"]) {
      assert.equal(
        fs.existsSync(path.join(stagedMacPty, "prebuilds", dir)),
        false,
      );
    }
    for (const dir of ["win10-x64", "win10-arm64", "win10-x86"]) {
      assert.equal(
        fs.existsSync(
          path.join(stagedMacPty, "third_party", "conpty", "1.20.1", dir),
        ),
        false,
      );
    }
    assert.equal(
      fs.existsSync(
        path.join(stagedMacPty, "build", "Release", "pty.node.pdb"),
      ),
      false,
    );
  });
});

describe("verifyPackagedLocalServer (app.asar + app.asar.unpacked + external native engine)", () => {
  const asar = require("@electron/asar");
  const dshPatches = require("../../runtime/dsh/scripts/apply-dsh-patches.cjs");

  function writePatchedDshAppBoot(core, { patched = true, version = dshPatches.DSH_APP_BOOT_VERSION } = {}) {
    const bootDir = path.join(
      core,
      "runtime",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh-app-boot",
    );
    writeFile(
      path.join(bootDir, "package.json"),
      JSON.stringify({ name: dshPatches.DSH_APP_BOOT_PACKAGE, version }),
    );
    for (const rel of dshPatches.DSH_APP_BOOT_PATCH_FILES) {
      writeFile(
        path.join(bootDir, ...rel.split("/")),
        `// fixture ${rel}\n${patched ? dshPatches.DSH_APP_BOOT_REPLACEMENT : dshPatches.DSH_APP_BOOT_ANCHOR}\n`,
      );
    }
    return bootDir;
  }

  function populateAsarSource(asarSrc, { mutate } = {}) {
    const core = path.join(asarSrc, "local-server");
    writeFile(path.join(core, "server.mjs"), "export default {};\n");
    writeFile(
      path.join(core, stageLocalServer.META_NAME),
      JSON.stringify({
        version: "0.1.226",
        migrationCount: 1,
        dshRuntime: { version: "0.1.0", dshVersion: "1.0.0" },
      }),
    );
    writeFile(
      path.join(core, "drizzle", "meta", "_journal.json"),
      JSON.stringify({ entries: [{ tag: "0000_init" }] }),
    );
    writeFile(path.join(core, "drizzle", "0000_init.sql"), "SELECT 1;\n");
    writeFile(
      path.join(core, "examples", "zh-CN", "tenant.yaml"),
      "name: test\n",
    );
    writeFile(path.join(core, "deploy", "vps-bootstrap.sh"), "#!/bin/sh\n");
    writeFile(
      path.join(core, "runtime", "dsh", "src", "start.mjs"),
      "console.log('dsh');\n",
    );
    writeFile(
      path.join(core, "runtime", "dsh", "src", "client.mjs"),
      "export {};\n",
    );
    writeFile(
      path.join(core, "runtime", "dsh", "src", "readiness.mjs"),
      "export {};\n",
    );
    writeFile(
      path.join(core, "runtime", "dsh", "package.json"),
      JSON.stringify({
        name: "dsh-runtime",
        version: "0.1.0",
        dependencies: { "@deepseek-ai/dsh": "1.0.0" },
      }),
    );
    writeFile(
      path.join(
        core,
        "runtime",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh",
        "package.json",
      ),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "1.0.0" }),
    );
    writePatchedDshAppBoot(core);
    writeFile(
      path.join(
        core,
        "node_modules",
        "@electric-sql",
        "pglite",
        "dist",
        "pglite.wasm",
      ),
      "wasm",
    );
    writeFile(
      path.join(
        core,
        "node_modules",
        "@electric-sql",
        "pglite",
        "dist",
        "pglite.data",
      ),
      "data",
    );
    writeFile(
      path.join(
        core,
        "node_modules",
        "@electric-sql",
        "pglite-pgvector",
        "dist",
        "vector.tar.gz",
      ),
      "vec",
    );
    writeFile(
      path.join(core, "node_modules", "css-tree", "package.json"),
      JSON.stringify({ name: "css-tree", version: "3.2.1" }),
    );
    writeFile(
      path.join(core, "node_modules", "css-tree", "data", "patch.json"),
      "{}",
    );
    writeFile(
      path.join(core, "node_modules", "mdn-data", "package.json"),
      JSON.stringify({ name: "mdn-data", version: "2.0.0" }),
    );
    writeFile(
      path.join(
        core,
        "node_modules",
        "node-pty",
        "prebuilds",
        "win32-x64",
        "pty.node",
      ),
      "native",
    );
    writeFile(
      path.join(
        core,
        "runtime",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh",
        "native.node",
      ),
      "native",
    );
    if (mutate) mutate(core);
  }

  async function buildResources(
    root,
    { platform = "win32", arch = "x64", mutate } = {},
  ) {
    const asarSrc = path.join(root, "asar-src");
    populateAsarSource(asarSrc, { mutate });
    const resources = path.join(root, "resources");
    fs.mkdirSync(resources, { recursive: true });
    await asar.createPackageWithOptions(
      asarSrc,
      path.join(resources, "app.asar"),
      {
        unpack: "**/*.node",
      },
    );
    const nativePkg = stageLocalServer.nativeEnginePackageFor(platform, arch);
    const nativeDir = path.join(
      resources,
      "node_modules",
      ...nativePkg.split("/"),
    );
    writeFile(
      path.join(nativeDir, "package.json"),
      JSON.stringify({ name: nativePkg, version: "0.1.5" }),
    );
    writeFile(
      path.join(nativeDir, "prebuilds.json"),
      JSON.stringify({
        status: "built",
        platform: `${platform}-${arch}`,
        version: "0.1.5",
        engine: {
          executable:
            platform === "win32"
              ? "bin/libreoffice-kit.exe"
              : "bin/libreoffice-kit",
          programDirectory: "program",
        },
      }),
    );
    writeFile(
      path.join(
        nativeDir,
        "bin",
        platform === "win32" ? "libreoffice-kit.exe" : "libreoffice-kit",
      ),
      "engine",
    );
    writeFile(path.join(nativeDir, "program", "soffice.bin"), "bin");
    return resources;
  }

  const verify = (resources, targetPlatform = "win32", targetArch = "x64") =>
    stageLocalServer.verifyPackagedLocalServer(resources, {
      targetPlatform,
      targetArch,
    });

  test("accepts a real asar package with unpacked native binaries and an external LibreOffice engine", async () => {
    const root = makeTempDir("chisabot-packaged-ok-");
    const resources = await buildResources(root);
    const result = verify(resources);
    assert.equal(result.version, "0.1.226");
    assert.equal(result.migrationCount, 1);
    assert.equal(result.unpackedFiles, 2);
    assert.equal(result.nativeEngine, "@deepseek-ai/libreoffice-kit-win32-x64");
    assert.equal(result.dshVersion, "1.0.0");
    assert.equal(result.asarEntries > 10, true);

    const macRoot = makeTempDir("chisabot-packaged-mac-");
    const macResources = await buildResources(macRoot, {
      platform: "darwin",
      arch: "arm64",
    });
    const macResult = verify(macResources, "darwin", "arm64");
    assert.equal(
      macResult.nativeEngine,
      "@deepseek-ai/libreoffice-kit-darwin-arm64",
    );
  });

  test("rejects missing asar entries, migration mismatch and foreign native engine inside asar", async () => {
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-noserver-"), {
            mutate: (core) => fs.rmSync(path.join(core, "server.mjs")),
          }),
        ),
      /app\.asar 缺少 local-server\/server\.mjs/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-nosql-"), {
            mutate: (core) =>
              fs.rmSync(path.join(core, "drizzle", "0000_init.sql")),
          }),
        ),
      /drizzle 目录不含任何 \.sql 迁移文件/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-mismatch-"), {
            mutate: (core) => {
              const metaPath = path.join(core, stageLocalServer.META_NAME);
              const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
              writeFile(
                metaPath,
                JSON.stringify({ ...meta, migrationCount: 2 }),
              );
            },
          }),
        ),
      /迁移数量不一致：meta=2，实际=1/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-foreign-"), {
            mutate: (core) => {
              writeFile(
                path.join(
                  core,
                  "runtime",
                  "dsh",
                  "node_modules",
                  "@deepseek-ai",
                  "libreoffice-kit-darwin-arm64",
                  "package.json",
                ),
                JSON.stringify({
                  name: "@deepseek-ai/libreoffice-kit-darwin-arm64",
                }),
              );
            },
          }),
        ),
      /app\.asar 内不应包含 LibreOffice 原生引擎目录/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-missingdep-"), {
            mutate: (core) => {
              fs.rmSync(
                path.join(
                  core,
                  "runtime",
                  "dsh",
                  "node_modules",
                  "@deepseek-ai",
                  "dsh",
                  "package.json",
                ),
              );
            },
          }),
        ),
      /app\.asar 缺少 local-server\/runtime\/dsh\/node_modules\/@deepseek-ai\/dsh\/package\.json/,
    );
  });

  test("rejects external native engine problems, legacy flat directory and unpacked violations", async () => {
    const root = makeTempDir("chisabot-pkg-engine-");
    const resources = await buildResources(root);
    const nativeDir = path.join(
      resources,
      "node_modules",
      "@deepseek-ai",
      "libreoffice-kit-win32-x64",
    );
    const prebuildsPath = path.join(nativeDir, "prebuilds.json");
    const originalPrebuilds = fs.readFileSync(prebuildsPath, "utf8");

    fs.rmSync(prebuildsPath);
    assert.throws(
      () => verify(resources),
      /resources 缺少 LibreOffice 原生引擎包/,
    );
    writeFile(
      prebuildsPath,
      JSON.stringify({ ...JSON.parse(originalPrebuilds), status: "pending" }),
    );
    assert.throws(
      () => verify(resources),
      /prebuilds\.json 状态不是 built：pending/,
    );
    writeFile(
      prebuildsPath,
      JSON.stringify({
        ...JSON.parse(originalPrebuilds),
        platform: "darwin-arm64",
      }),
    );
    assert.throws(() => verify(resources), /平台不匹配：darwin-arm64/);
    writeFile(
      prebuildsPath,
      JSON.stringify({ ...JSON.parse(originalPrebuilds), version: "9.9.9" }),
    );
    assert.throws(() => verify(resources), /版本不一致/);
    writeFile(prebuildsPath, originalPrebuilds);
    fs.rmSync(path.join(nativeDir, "bin", "libreoffice-kit.exe"));
    assert.throws(
      () => verify(resources),
      /缺少可执行文件：bin\/libreoffice-kit\.exe/,
    );
    writeFile(path.join(nativeDir, "bin", "libreoffice-kit.exe"), "engine");
    fs.rmSync(path.join(nativeDir, "program"), {
      recursive: true,
      force: true,
    });
    assert.throws(() => verify(resources), /缺少 UNO 资源目录：program/);
    writeFile(path.join(nativeDir, "program", "soffice.bin"), "bin");
    assert.equal(verify(resources).version, "0.1.226");

    const legacyDir = path.join(resources, "local-server");
    writeFile(path.join(legacyDir, "server.mjs"), "export default {};\n");
    assert.throws(
      () => verify(resources),
      /resources\/local-server 旧平铺目录不应存在/,
    );
    fs.rmSync(legacyDir, { recursive: true, force: true });

    const unpackedDir = path.join(resources, "app.asar.unpacked");
    const unpackedPty = path.join(
      unpackedDir,
      "local-server",
      "node_modules",
      "node-pty",
      "prebuilds",
      "win32-x64",
      "pty.node",
    );
    fs.renameSync(unpackedPty, `${unpackedPty}.bak`);
    assert.throws(
      () => verify(resources),
      /app\.asar\.unpacked 缺少应按 asarUnpack 解包的文件：local-server\/node_modules\/node-pty\/prebuilds\/win32-x64\/pty\.node/,
    );
    fs.renameSync(`${unpackedPty}.bak`, unpackedPty);

    writeFile(path.join(unpackedDir, "stray.txt"), "stray");
    assert.throws(
      () => verify(resources),
      /app\.asar\.unpacked 含非 asarUnpack 规则的松散文件：stray\.txt/,
    );
    fs.rmSync(path.join(unpackedDir, "stray.txt"));

    for (let i = 0; i < 40; i += 1) {
      writeFile(
        path.join(unpackedDir, "local-server", "extra", `x-${i}.node`),
        "native",
      );
    }
    assert.throws(
      () => verify(resources),
      /app\.asar\.unpacked 松散文件 42 个，超出预算 40/,
    );
  });

  test("rejects an unpatched or version-mismatched dsh-app-boot inside app.asar", async () => {
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-boot-unpatched-"), {
            mutate: (core) => writePatchedDshAppBoot(core, { patched: false }),
          }),
        ),
      /app\.asar 内 @deepseek-ai\/dsh-app-boot\/lib\/index\.js 未应用或损坏 ChisaBot Electron Node 模式补丁（marker=0）/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-boot-version-"), {
            mutate: (core) => writePatchedDshAppBoot(core, { version: "0.2.3" }),
          }),
        ),
      /app\.asar 内 @deepseek-ai\/dsh-app-boot 版本不匹配：期望 0\.2\.2-rc\.1，实际 0\.2\.3/,
    );
    await assert.rejects(
      async () =>
        verify(
          await buildResources(makeTempDir("chisabot-pkg-boot-worker-"), {
            mutate: (core) => {
              fs.rmSync(
                path.join(
                  core,
                  "runtime",
                  "dsh",
                  "node_modules",
                  "@deepseek-ai",
                  "dsh-app-boot",
                  "lib",
                  "worker",
                  "profile-resolution-bootstrap.js",
                ),
              );
            },
          }),
        ),
      /app\.asar 缺少 local-server\/runtime\/dsh\/node_modules\/@deepseek-ai\/dsh-app-boot\/lib\/worker\/profile-resolution-bootstrap\.js/,
    );
  });

  test("rejects a resources directory without a valid app.asar", () => {
    const resources = makeTempDir("chisabot-pkg-noasar-");
    assert.throws(() => verify(resources), /缺少有效的 app\.asar/);
  });

  test("asar API 入参使用平台原生分隔符、listPackage 条目归一为 /（Windows 回归）", () => {
    const toAsarPath = stageLocalServer.toAsarPath;
    assert.equal(
      toAsarPath("local-server/extension/manifest.json", "\\"),
      "local-server\\extension\\manifest.json",
    );
    assert.equal(
      toAsarPath("/local-server/extension/manifest.json", "\\"),
      "local-server\\extension\\manifest.json",
    );
    assert.equal(
      toAsarPath("local-server\\extension\\manifest.json", "\\"),
      "local-server\\extension\\manifest.json",
    );
    assert.equal(
      toAsarPath("local-server/server.mjs", "\\"),
      "local-server\\server.mjs",
    );
    assert.equal(
      toAsarPath("local-server/extension/manifest.json", "/"),
      "local-server/extension/manifest.json",
    );
    assert.equal(
      stageLocalServer.normalizeAsarEntry("\\local-server\\extension\\manifest.json"),
      "local-server/extension/manifest.json",
    );
    assert.equal(
      stageLocalServer.normalizeAsarEntry("/local-server/server.mjs"),
      "local-server/server.mjs",
    );

    const calls = [];
    const fakeAsar = {
      extractFile: (archive, rel) => {
        calls.push([archive, rel]);
        return Buffer.from("{}");
      },
    };
    stageLocalServer.extractAsarFile(
      fakeAsar,
      "C:\\app\\resources\\app.asar",
      "local-server/extension/manifest.json",
      "\\",
    );
    stageLocalServer.extractAsarFile(
      fakeAsar,
      "/app/resources/app.asar",
      "local-server/extension/manifest.json",
      "/",
    );
    assert.deepEqual(calls, [
      [
        "C:\\app\\resources\\app.asar",
        "local-server\\extension\\manifest.json",
      ],
      ["/app/resources/app.asar", "local-server/extension/manifest.json"],
    ]);
  });

  test("verifyPackagedLocalServer 在 Windows 分隔符下对每个 extractFile 入参都用原生分隔符", async () => {
    const path = require("node:path");
    const root = makeTempDir("chisabot-packaged-winsep-");
    const resources = await buildResources(root, {
      mutate: (core) => {
        const metaPath = path.join(core, stageLocalServer.META_NAME);
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        writeFile(
          metaPath,
          JSON.stringify({ ...meta, hasBrowserExtension: true }),
        );
        writeFile(
          path.join(core, "extension", "manifest.json"),
          JSON.stringify({ manifest_version: 3, version: meta.version }),
        );
        writeFile(
          path.join(core, "extension", "chisabot-chrome-extension.zip"),
          "zip-fixture",
        );
      },
    });

    const originalSep = path.sep;
    const originalExtract = asar.extractFile;
    const seen = [];
    asar.extractFile = function chisabotSpyExtractFile(archive, rel, ...rest) {
      seen.push(rel);
      path.sep = originalSep;
      try {
        return originalExtract.call(
          this,
          archive,
          rel.split("\\").join(originalSep),
          ...rest,
        );
      } finally {
        path.sep = "\\";
      }
    };
    path.sep = "\\";
    try {
      const result = verify(resources);
      assert.equal(result.version, "0.1.226");
      assert.equal(result.unpackedFiles, 2);
    } finally {
      path.sep = originalSep;
      asar.extractFile = originalExtract;
    }

    assert.deepEqual(seen, [
      `local-server\\${stageLocalServer.META_NAME}`,
      "local-server\\extension\\manifest.json",
      "local-server\\extension\\chisabot-chrome-extension.zip",
      "local-server\\runtime\\dsh\\package.json",
      "local-server\\runtime\\dsh\\node_modules\\@deepseek-ai\\dsh-app-boot\\package.json",
      "local-server\\runtime\\dsh\\node_modules\\@deepseek-ai\\dsh-app-boot\\lib\\index.js",
      "local-server\\runtime\\dsh\\node_modules\\@deepseek-ai\\dsh-app-boot\\lib\\worker\\profile-resolution-bootstrap.js",
    ]);
    for (const rel of seen) {
      assert.equal(rel.includes("/"), false, `expected native separators: ${rel}`);
    }
  });
});

describe("installer speed build contract (package.json, NSIS hook, installer.nsh, CI)", () => {
  const repoRoot = path.resolve(PC_ROOT, "..");
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PC_ROOT, "package.json"), "utf8"),
  );
  const hook = require("../scripts/nsis-build-hook.cjs");
  const installerNsh = fs.readFileSync(
    path.join(PC_ROOT, "build", "installer.nsh"),
    "utf8",
  );

  test("package.json routes local-server/DSH into app.asar and only externalizes the native engine", () => {
    assert.equal(pkg.build.beforeBuild, "./scripts/nsis-build-hook.cjs");
    assert.equal(pkg.build.asar.smartUnpack, false);
    assert.deepEqual(pkg.build.asarUnpack, [
      "**/*.node",
      "**/*.dll",
      "**/*.exe",
      "**/node_modules/@vscode/ripgrep-*/bin/rg",
      "**/spawn-helper",
    ]);
    assert.equal(pkg.build.nsis.selectPerMachineByDefault, false);
    assert.equal(pkg.build.nsis.perMachine, false);
    assert.equal(pkg.build.nsis.include, "build/installer.nsh");

    for (const platform of ["win", "mac"]) {
      const files = pkg.build[platform].files;
      assert.equal(files.length, 3);
      assert.deepEqual(
        files.map((set) => set.to),
        [
          "local-server",
          "local-server/node_modules",
          "local-server/runtime/dsh/node_modules",
        ],
      );
      assert.deepEqual(
        files.map((set) => set.from.replace(/\$\{arch\}\//g, "")),
        [
          "build-stage/local-server/core",
          "build-stage/local-server/server-deps",
          "build-stage/local-server/dsh-deps",
        ],
      );
      const dshFilters = files[2].filter;
      assert.equal(dshFilters.includes("**/*"), true);
      for (const os of ["win32", "darwin", "linux"]) {
        assert.equal(
          dshFilters.includes(`!@deepseek-ai/libreoffice-kit-${os}-*/**`),
          true,
        );
      }
      const extra = pkg.build[platform].extraResources;
      assert.equal(extra[0].to, "icons");
      assert.match(
        extra[1].to,
        platform === "win"
          ? /^node_modules\/@deepseek-ai\/libreoffice-kit-win32-x64$/
          : /^node_modules\/@deepseek-ai\/libreoffice-kit-darwin-\$\{arch\}$/,
      );
      assert.equal(extra.length, 2);
      assert.equal(
        extra.some((item) => String(item.to).includes("local-server")),
        false,
      );
    }
  });

  test("hook patches the real electron-builder templates fail-closed and writes adapted includes", async () => {
    const templatesDir = hook.resolveTemplatesDir();
    const installTemplate = fs.readFileSync(
      path.join(templatesDir, "installSection.nsh"),
      "utf8",
    );
    const assistedTemplate = fs.readFileSync(
      path.join(templatesDir, "assistedInstaller.nsh"),
      "utf8",
    );

    const patchedInstall = hook.patchInstallSection(installTemplate);
    assert.match(patchedInstall, /!macroundef extractUsing7za/);
    assert.match(
      patchedInstall,
      /!macro extractUsing7za FILE[\s\S]*Nsis7z::Extract "\$\{FILE\}"/,
    );
    assert.match(
      patchedInstall,
      /!macro extractUsing7za FILE[\s\S]*\$\{If\} \$chisabotProgressBar != 0[\s\S]*GetFunctionAddress \$R9 chisabotExtractProgress[\s\S]*Nsis7z::ExtractWithCallback "\$\{FILE\}" \$R9[\s\S]*\$\{Else\}[\s\S]*Nsis7z::Extract "\$\{FILE\}"/,
    );
    assert.match(patchedInstall, /!insertmacro chisabotVerifyExtracted/);
    assert.match(patchedInstall, /!insertmacro chisabotPrepareProgress/);
    assert.equal(
      /CopyFiles|7z-out|extractUsing7za\b.*unzip/i.test(
        patchedInstall.replace(/!macroundef extractUsing7za/, ""),
      ),
      false,
    );
    assert.equal(
      patchedInstall.includes("!insertmacro installApplicationFiles"),
      true,
    );
    assert.equal(patchedInstall.includes("Nsis7z::ExtractWithCallback"), true);
    const templateInstallerInclude = fs.readFileSync(
      path.join(templatesDir, "include", "installer.nsh"),
      "utf8",
    );
    const templateExtractInclude = fs.readFileSync(
      path.join(templatesDir, "include", "extractAppPackage.nsh"),
      "utf8",
    );
    assert.equal(
      templateInstallerInclude.includes('!include "extractAppPackage.nsh"'),
      true,
    );
    assert.equal(
      /!macro extractUsing7za FILE[\s\S]*?CopyFiles/.test(
        templateExtractInclude,
      ),
      true,
    );
    assert.equal(
      patchedInstall.indexOf("chisabotStageConfigure") <
        patchedInstall.indexOf("!insertmacro registryAddInstallInfo"),
      true,
    );

    const patchedAssisted = hook.patchAssistedInstaller(assistedTemplate);
    assert.equal(
      patchedAssisted.match(
        /MUI_PAGE_CUSTOMFUNCTION_SHOW chisabotInstFilesShow/g,
      ).length,
      1,
    );
    assert.match(
      patchedAssisted,
      /!ifndef BUILD_UNINSTALLER\s+!define MUI_PAGE_CUSTOMFUNCTION_SHOW chisabotInstFilesShow\s+!endif\s+!insertmacro MUI_PAGE_INSTFILES/,
    );

    assert.throws(
      () => hook.patchInstallSection("no anchors here"),
      /锚点不唯一或缺失/,
    );
    assert.throws(
      () =>
        hook.patchAssistedInstaller(
          "!insertmacro MUI_PAGE_INSTFILES\n!insertmacro MUI_PAGE_INSTFILES",
        ),
      /锚点不唯一或缺失/,
    );
    assert.throws(() => hook.replaceOnce("a", "b", "c", "label"), /label/);

    const outDir = makeTempDir("chisabot-nsis-hook-");
    const installerTemplate = fs.readFileSync(
      path.join(templatesDir, "installer.nsi"),
      "utf8",
    );
    const adapted = await hook.adaptFinalScript({ outDir }, installerTemplate);
    const patchedDir = path.join(outDir, ".nsis-chisabot");
    assert.equal(
      adapted.includes(
        `!include "${path.join(patchedDir, "installSection.nsh")}"`,
      ),
      true,
    );
    assert.equal(
      adapted.includes(
        `!include "${path.join(patchedDir, "assistedInstaller.nsh")}"`,
      ),
      true,
    );
    assert.equal(adapted.includes('!include "installSection.nsh"'), false);
    assert.equal(adapted.includes('!include "assistedInstaller.nsh"'), false);
    assert.equal(
      fs.readFileSync(path.join(patchedDir, "installSection.nsh"), "utf8"),
      patchedInstall,
    );
    assert.equal(
      fs.readFileSync(path.join(patchedDir, "assistedInstaller.nsh"), "utf8"),
      patchedAssisted,
    );

    hook.installNsisTemplatePatch();
    const {
      NsisTarget,
    } = require("app-builder-lib/out/targets/nsis/NsisTarget.js");
    const once = NsisTarget.prototype.computeFinalScript;
    hook.installNsisTemplatePatch();
    assert.equal(NsisTarget.prototype.computeFinalScript, once);
    assert.equal(
      NsisTarget.prototype[Symbol.for("chisabot.pc.nsisBuildHook.patched")],
      true,
    );
  });

  test("installer.nsh keeps the single per-user default, progress glue, cross-mode cleanup and flush constants", () => {
    assert.match(installerNsh, /!include "LogicLib\.nsh"/);
    assert.match(installerNsh, /!include "WinMessages\.nsh"/);
    for (const symbol of [
      "Function chisabotInstFilesShow",
      "!macro chisabotPrepareProgress",
      "!macro chisabotSetStageText TEXT",
      "!macro chisabotVerifyExtracted",
      "!macro chisabotResolveInstallMode",
      "Function chisabotCrossModeCleanupPage",
      "!insertmacro setInstallModePerUser",
      "!insertmacro setInstallModePerAllUsers",
    ]) {
      assert.equal(installerNsh.includes(symbol), true, `missing ${symbol}`);
    }
    assert.equal(installerNsh.includes("Nsis7z::ExtractWithCallback"), true);
    assert.equal(installerNsh.includes("nsDialogs::CreateTimer"), false);
    // 进度条句柄：CreateWindowExW 的 .r0 输出在 $0（不是 $R0 对话框句柄），必须把 $0 存入
    // $chisabotProgressBar；否则后续 PBM_SETRANGE32 / PBM_SETPOS / 隐藏原控件都作用在对话框上。
    assert.match(
      installerNsh,
      /CreateWindowExW\(i 0, w "msctls_progress32", w "", i \$1, i \$2, i \$3, i \$4, i \$5, p \$R0, p 1005, p 0, p 0\) p \.r0'\s+StrCpy \$chisabotProgressBar \$0/,
    );
    assert.equal(
      installerNsh.includes("StrCpy $chisabotProgressBar $R0"),
      false,
    );
    assert.equal(installerNsh.includes("33333"), false);
    // 可见替代控件范围 0..30000 并置 0；终态 customInstall 置满 30000。
    assert.match(
      installerNsh,
      /SendMessage \$chisabotProgressBar \$\{PBM_SETRANGE32\} 0 30000/,
    );
    assert.match(
      installerNsh,
      /SendMessage \$chisabotProgressBar \$\{PBM_SETPOS\} 0 0/,
    );
    assert.match(
      installerNsh,
      /StrCpy \$chisabotProgressValue 30000\s+SendMessage \$chisabotProgressBar \$\{PBM_SETRANGE32\} 0 30000\s+SendMessage \$chisabotProgressBar \$\{PBM_SETPOS\} 30000 0/,
    );
    // 原控件 1004 改名 1010 隐藏；不得再把替代控件改名 1004（Windows GetDlgItem 仍可能命中旧控件）。
    assert.match(
      installerNsh,
      /System::Call 'user32::SetWindowLongW\(p \$1, i -12, i 1010\)'\s+ShowWindow \$1 0/,
    );
    assert.equal(
      installerNsh.includes(
        "SetWindowLongW(p $chisabotProgressBar, i -12, i 1004)",
      ),
      false,
    );
    // 回调：Pop completed/total → Int64Op 映射到 0..30000 → 仅在更大时写可见控件（单调不回跳）。
    assert.match(installerNsh, /Function chisabotExtractProgress\s+Pop \$R8\s+Pop \$R9/);
    assert.match(
      installerNsh,
      /Function chisabotExtractProgress[\s\S]*?System::Int64Op \$R8 \* 30000[\s\S]*?Pop \$R7[\s\S]*?System::Int64Op \$R7 \/ \$R9[\s\S]*?Pop \$R7[\s\S]*?\$\{If\} \$R7 > \$chisabotProgressValue\s+StrCpy \$chisabotProgressValue \$R7\s+SendMessage \$chisabotProgressBar \$\{PBM_SETPOS\} \$chisabotProgressValue 0/,
    );
    assert.equal(
      installerNsh.includes("SHChangeNotify(i 0x2000, i 0x2000"),
      false,
    );
    assert.equal(
      installerNsh.includes("SHChangeNotify(i 0x08000000, i 0x1000"),
      false,
    );
    assert.match(
      installerNsh,
      /SHChangeNotify\(i 0x2000, i 0x3005, w "\$\{LINK\}", i 0\)/,
    );
    assert.match(
      installerNsh,
      /SHChangeNotify\(i 0x08000000, i 0x3000, i 0, i 0\)/,
    );
    assert.match(installerNsh, /Exec '"\$SYSDIR\\ie4uinit\.exe" -show'/);
    assert.equal(installerNsh.includes("ClearIconCache"), false);
    assert.equal(installerNsh.includes("ShellExecuteExW"), false);
    assert.match(
      installerNsh,
      /ExecShellWait "runas" "\$R1\\\$\{UNINSTALL_FILENAME\}" '\/S \/allusers _\?=\$R1' SW_HIDE/,
    );
    // High IL（已提权）直接 ExecWait 静默卸载，不调用 runas；仅 Medium 交互走 runas 提权。
    assert.match(
      installerNsh,
      /\$\{If\} \$\{UAC_IsAdmin\}\s+ClearErrors\s+ExecWait '"\$R1\\\$\{UNINSTALL_FILENAME\}" \/S \/allusers _\?=\$R1' \$0[\s\S]*?\$\{If\} \$\{Errors\}[\s\S]*?\$\{If\} \$0 != "0"[\s\S]*?\$\{Else\}\s+ClearErrors\s+ExecShellWait "runas"/,
    );
    // 旧卸载器非 0 退出码 / 启动失败 / HKLM 键残留都走失败提示并记录日志，不卡页。
    assert.match(
      installerNsh,
      /DetailPrint "ChisaBot cross-mode cleanup: old uninstaller exit code=\$0"/,
    );
    assert.match(
      installerNsh,
      /ReadRegStr \$R2 HKLM "\$\{UNINSTALL_REGISTRY_KEY\}" "UninstallString"\s+\$\{If\} \$R2 != ""[\s\S]*?ReadRegStr \$R2 HKLM "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"/,
    );
    assert.match(
      installerNsh,
      /DetailPrint "ChisaBot cross-mode cleanup: old per-machine installation removed"\s+Abort/,
    );
    // 所有 MessageBox 必须有 /SD（/S 静默下绝不永久阻塞）；失败提示包含原因/退出码。
    for (const line of installerNsh.split("\n")) {
      if (!line.includes("MessageBox ")) continue;
      assert.match(line, /\/SD (IDOK|IDNO)/, `MessageBox missing /SD: ${line.trim()}`);
    }
    assert.match(
      installerNsh,
      /MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(chisabotCrossModeFailed\)\$\\r\$\\n\$R2" \/SD IDOK/,
    );
    for (const lang of ["LANG_SIMPCHINESE", "LANG_ENGLISH"]) {
      for (const key of [
        "chisabotStageExtract",
        "chisabotStageConfigure",
        "chisabotStageFinish",
        "chisabotExtractFailed",
        "chisabotCrossModeConfirm",
        "chisabotCrossModeFailed",
        "chisabotCrossModeFailedLaunch",
        "chisabotCrossModeFailedExitCode",
        "chisabotCrossModeFailedKey",
      ]) {
        assert.match(
          installerNsh,
          new RegExp(`LangString ${key} \\$\\{${lang}\\}`),
        );
      }
    }
    assert.equal(installerNsh.match(/!macro customInit\b/g).length, 1);
    assert.equal(
      installerNsh.match(/!insertmacro chisabotResolveInstallMode/g).length,
      1,
    );

    // 纯净环境（HKCU/HKLM 都无安装）首屏文案必须是「全新安装」：交互式默认分支不得硬写
    // $hasPerUserInstallation/$hasPerMachineInstallation=1，必须保留按真实注册表检测出的值。
    assert.match(installerNsh, /!macro chisabotDetectExistingInstalls/);
    assert.match(
      installerNsh,
      /!macro chisabotDetectExistingInstalls[\s\S]*?StrCpy \$hasPerMachineInstallation "0"[\s\S]*?StrCpy \$hasPerUserInstallation "0"[\s\S]*?ReadRegStr \$R1 HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation[\s\S]*?ReadRegStr \$R1 HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/,
    );
    assert.match(
      installerNsh,
      /!insertmacro setInstallModePerUser\s+chisabotResolveModeDone:/,
    );
    assert.equal(
      installerNsh.match(/StrCpy \$hasPerUserInstallation "1"/g).length,
      2,
      "只有真实检测到 HKCU 安装（检测宏 + 静默 HKCU 分支）才置 hasPerUserInstallation=1",
    );
    assert.equal(
      installerNsh.match(/StrCpy \$hasPerMachineInstallation "1"/g).length,
      3,
      "只有真实检测到 HKLM 安装（检测宏 + 静默分支）或静默 /allusers 强制提权才置 hasPerMachineInstallation=1",
    );
    assert.match(
      installerNsh,
      /!insertmacro setInstallModePerAllUsers\s+!insertmacro chisabotDetectExistingInstalls\s+\$\{if\} \$\{Silent\}\s+StrCpy \$hasPerMachineInstallation "1"\s+\$\{endIf\}\s+Goto chisabotResolveModeDone/,
    );
    assert.match(
      installerNsh,
      /!insertmacro setInstallModePerUser\s+!insertmacro chisabotDetectExistingInstalls\s+StrCpy \$hasPerMachineInstallation "0"\s+Goto chisabotResolveModeDone/,
    );
    assert.match(
      installerNsh,
      /!insertmacro setInstallModePerUser\s+StrCpy \$hasPerMachineInstallation "0"\s+StrCpy \$hasPerUserInstallation "0"\s+Goto chisabotResolveModeDone/,
    );
  });

  test("CI verifies packaged resources for win/mac and smokes both installer modes", () => {
    const release = fs.readFileSync(
      path.join(repoRoot, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const macAction = fs.readFileSync(
      path.join(repoRoot, ".github", "actions", "build-pc-mac", "action.yml"),
      "utf8",
    );
    const smoke = fs.readFileSync(
      path.join(PC_ROOT, "scripts", "smoke-windows-installer.ps1"),
      "utf8",
    );
    assert.equal(
      release.includes(
        "node scripts/stage-local-server.js --verify-packaged dist/win-unpacked/resources --target-platform win32 --target-arch x64",
      ),
      true,
    );
    assert.equal(
      release.includes(
        "smoke-windows-installer.ps1 -Installer (Get-ChildItem dist/*-setup.exe | Select-Object -First 1).FullName -Mode currentuser",
      ),
      true,
    );
    assert.equal(
      release.includes(
        "smoke-windows-installer.ps1 -Installer (Get-ChildItem dist/*-setup.exe | Select-Object -First 1).FullName -Mode allusers",
      ),
      true,
    );
    assert.equal(
      macAction.includes(
        "node scripts/stage-local-server.js --verify-packaged dist/mac-arm64/ChisaBot.app/Contents/Resources --target-platform darwin --target-arch arm64",
      ),
      true,
    );
    assert.equal(
      macAction.includes(
        "node scripts/stage-local-server.js --verify-packaged dist/mac/ChisaBot.app/Contents/Resources --target-platform darwin --target-arch x64",
      ),
      true,
    );
    assert.match(smoke, /ValidateSet\("currentuser", "allusers"\)/);
    assert.match(smoke, /dc7472ad-6d9e-53b4-9573-caff95c8eec5/);
    assert.match(smoke, /"\/S", "\/\$Mode", "\/D=\$installDir"/);
    assert.match(smoke, /Unexpected install registry key in \$otherHive/);
    assert.match(smoke, /UninstallString missing \/\$Mode/);
    assert.match(smoke, /Install registry key still present after uninstall/);
  });
});

describe("DSH install patches during staging (dsh-app-boot Electron Node mode)", () => {
  const dshPatches = require("../../runtime/dsh/scripts/apply-dsh-patches.cjs");

  function buildDshPatchRepo() {
    const repo = makeTempDir("chisabot-dsh-patch-repo-");
    const dshRoot = path.join(repo, "runtime", "dsh");
    writeFile(path.join(dshRoot, "src", "start.mjs"), "console.log('dsh');\n");
    writeFile(
      path.join(dshRoot, "package.json"),
      JSON.stringify({
        name: "@chisabot/dsh-runtime",
        version: "0.1.0",
        dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
      }),
    );
    writeFile(
      path.join(dshRoot, "node_modules", "@deepseek-ai", "dsh", "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }),
    );
    const bootDir = path.join(
      dshRoot,
      "node_modules",
      "@deepseek-ai",
      "dsh-app-boot",
    );
    writeFile(
      path.join(bootDir, "package.json"),
      JSON.stringify({
        name: dshPatches.DSH_APP_BOOT_PACKAGE,
        version: dshPatches.DSH_APP_BOOT_VERSION,
      }),
    );
    for (const rel of dshPatches.DSH_APP_BOOT_PATCH_FILES) {
      writeFile(
        path.join(bootDir, ...rel.split("/")),
        `// source ${rel}\n${dshPatches.DSH_APP_BOOT_ANCHOR}\n\treturn {};\n}\n`,
      );
    }
    return repo;
  }

  test("staging applies the patch to the staged copy and verifyLocalServerDir fails closed when it is missing", () => {
    const repo = buildDshPatchRepo();
    const stageRoot = path.join(makeTempDir("chisabot-dsh-patch-stage-"), "local-server");
    populateLocalServerFixture(stageRoot, { layout: "staged-flat" });

    stageLocalServer.stageDshRuntimeOnly({
      repoRoot: repo,
      targetDir: stageRoot,
      targetPlatform: "win32",
      targetArch: "x64",
    });
    const stagedBoot = path.join(
      stageRoot,
      "dsh-deps",
      "@deepseek-ai",
      "dsh-app-boot",
    );
    for (const rel of dshPatches.DSH_APP_BOOT_PATCH_FILES) {
      const source = fs.readFileSync(
        path.join(stagedBoot, ...rel.split("/")),
        "utf8",
      );
      assert.equal(
        source.split(dshPatches.DSH_APP_BOOT_PATCH_MARKER).length - 1,
        1,
      );
      assert.equal(source.includes(dshPatches.DSH_APP_BOOT_ANCHOR), false);
      assert.match(source, /loadBuiltin\("internal\/modules\/esm\/loader"\)/);
    }
    assert.equal(
      stageLocalServer.verifyLocalServerDir(stageRoot, {
        requireDshRuntime: true,
        targetPlatform: "win32",
        targetArch: "x64",
      }).hasDshRuntime,
      true,
    );
    // 幂等：再次应用不改变内容
    const before = fs.readFileSync(
      path.join(stagedBoot, "lib", "index.js"),
      "utf8",
    );
    assert.equal(
      stageLocalServer.applyStagedDshPatches(path.join(stageRoot, "dsh-deps")),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(stagedBoot, "lib", "index.js"), "utf8"),
      before,
    );

    // 暂存产物未打补丁（如被手工替换回上游文件）时 verify-dir 必须失败
    writeFile(
      path.join(stagedBoot, "lib", "worker", "profile-resolution-bootstrap.js"),
      `// reverted\n${dshPatches.DSH_APP_BOOT_ANCHOR}\n\treturn {};\n}\n`,
    );
    assert.throws(
      () =>
        stageLocalServer.verifyLocalServerDir(stageRoot, {
          requireDshRuntime: true,
          targetPlatform: "win32",
          targetArch: "x64",
        }),
      /@deepseek-ai\/dsh-app-boot\/lib\/worker\/profile-resolution-bootstrap\.js 未应用或损坏 ChisaBot Electron Node 模式补丁/,
    );
    assert.equal(
      stageLocalServer.applyStagedDshPatches(path.join(stageRoot, "dsh-deps")),
      true,
    );
    assert.equal(
      stageLocalServer.verifyLocalServerDir(stageRoot, {
        requireDshRuntime: true,
        targetPlatform: "win32",
        targetArch: "x64",
      }).hasDshRuntime,
      true,
    );
  });

  test("staging fails closed when dsh-app-boot anchors drift", () => {
    const repo = buildDshPatchRepo();
    const bootIndex = path.join(
      repo,
      "runtime",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh-app-boot",
      "lib",
      "index.js",
    );
    writeFile(bootIndex, "// upstream changed internalModules\n");
    const stageRoot = path.join(makeTempDir("chisabot-dsh-patch-drift-"), "local-server");
    populateLocalServerFixture(stageRoot, { layout: "staged-flat" });
    assert.throws(
      () =>
        stageLocalServer.stageDshRuntimeOnly({
          repoRoot: repo,
          targetDir: stageRoot,
          targetPlatform: "win32",
          targetArch: "x64",
        }),
      /锚点不唯一或缺失（预期恰好 1 处，实际 0 处）/,
    );
  });
});
