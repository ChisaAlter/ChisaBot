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

  test("package size budget rejects oversized installers and foreign unpacked engines", () => {
    const dist = makeTempDir("chisabot-budget-");
    fs.writeFileSync(path.join(dist, "ChisaBot-0.1.225-x64-setup.exe"), Buffer.alloc(1024 * 1024));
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

    const unpacked = path.join(dist, "win-unpacked");
    const scope = path.join(
      unpacked,
      "resources",
      "local-server",
      "runtime",
      "dsh",
      "node_modules",
      "@deepseek-ai",
    );
    writeFile(path.join(scope, "libreoffice-kit-win32-x64", "package.json"), "{}");
    writeFile(path.join(scope, "libreoffice-kit-darwin-arm64", "package.json"), "{}");
    const violations = checkBudget.checkUnpackedDirs(dist);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /libreoffice-kit-darwin-arm64/);
  });
});
