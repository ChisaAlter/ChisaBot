#!/usr/bin/env node
"use strict";
/**
 * PC 打包产物形态冒烟（RELEASE-SHAPE-SMOKE）：在真实 Electron 二进制 + asar 打包形态下，
 * 验证 dev 环境测不到、只有 release 产物才暴露的关键路径。
 *
 * 背景（同类事故 DS-Bot #4694）：打包 asar + Node 24 下，任何改变模块/文件解析语义的运行时注入
 * （`NODE_OPTIONS=--permission`、preload 二进制、以及 asar 内 ESM 动态 import 链断裂）都只会在
 * 安装到用户机器后的 release 形态崩溃——dev 环境（`electron .` 未打 asar、宿主 env 干净）永远测不到。
 *
 * 本脚本复现 release 形态的关键路径并逐项断言：
 *   1. asar 内 CJS 主入口 `require` 相对模块 + 动态 `import()` asar 内 `.mjs`（ELECTRON_RUN_AS_NODE=1）；
 *   2. asar 内 ESM 服务端入口形态：`createRequire(import.meta.url)` + `readFileSync` 同级 package.json
 *      + 动态 `import("./runtime/dsh/src/*.mjs")`（与 dsh-module-loader 的 "local" 分支同形）；
 *   3. asar 内 `local-server/` 打包布局（server.mjs + runtime/dsh）：`statSync`/`realpathSync` 普通文件校验、
 *      从 asar 向上解析兄弟目录 `resources/node_modules` 的包（libreoffice-kit 原生引擎同款查找）、
 *      以及 `new Worker(new URL("./worker.cjs", import.meta.url))` 从 asar 内引导 worker；
 *   3.5 Electron Node 模式 `--expose-internals`：验证 DSH Host 补丁（dsh-app-boot internalModules）
 *      依赖的 5 个 Node 内部模块在真实 Electron 45 下可从 asar 内用 createRequire(...)(...) 加载；
 *   4. 宿主注入面：`NODE_OPTIONS=--permission` 必须让关键路径失败（证明风险真实存在、冒烟不是空转），
 *      且不带 NODE_OPTIONS 时同一路径必须通过（证明剥离策略有效时产物可用）。
 *
 * 用法：
 *   node scripts/smoke-packaged-runtime.js            跑全部冒烟
 *   node scripts/smoke-packaged-runtime.js --print    只打印 Electron/Node 版本信息后退出 0
 *
 * 退出码非 0 即打包形态不可用；任何一步失败都会带出现象与修复提示。
 */
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function fail(message) {
  console.error(`smoke-packaged-runtime: FAIL: ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`smoke-packaged-runtime ok: ${message}`);
}

/** 解析 Electron 可执行文件路径（require("electron") 在 npm 包中返回二进制路径字符串）。 */
function resolveElectronBinary() {
  let resolved;
  try {
    resolved = require("electron");
  } catch (error) {
    fail(
      `无法解析 electron 包（先运行 npm ci）：${error?.message || String(error)}`,
    );
  }
  if (typeof resolved !== "string" || !resolved) {
    fail(
      "require('electron') 未返回二进制路径字符串（在 Electron 运行时内调用？）。",
    );
  }
  if (!fs.existsSync(resolved)) {
    fail(
      `Electron 二进制不存在：${resolved}（安装脚本被跳过？可运行 node node_modules/electron/install.js）`,
    );
  }
  return resolved;
}

/** 解析 asar 打包工具入口（@electron/asar 随 electron-builder 传递安装）。 */
function resolveAsarBin() {
  try {
    return require.resolve("@electron/asar/bin/asar.js");
  } catch (error) {
    fail(
      `无法解析 @electron/asar（electron-builder 依赖链缺失？）：${error?.message || String(error)}`,
    );
  }
}

/**
 * 构造最小 asar 夹具，逐字节复现真实产物的三类加载形态：
 * - main.js（CJS 主进程入口形态）：require 相对 .cjs + 动态 import .mjs；
 * - spawned.mjs（打包服务端 server.mjs 形态）：createRequire + readFileSync(package.json)
 *   + 动态 import ./runtime/dsh/src/{client,readiness}.mjs（与 dsh-module-loader "local" 分支同形）；
 * - runtime/dsh/src/*.mjs：与真 runtime 相同的 createRequire(import.meta.url) 顶层模式。
 */
function buildAsarFixture(fixtureDir) {
  const appDir = path.join(fixtureDir, "app");
  const subDir = path.join(appDir, "sub");
  const dshSrcDir = path.join(appDir, "runtime", "dsh", "src");
  const bridgeDir = path.join(appDir, "agent-runtime");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(dshSrcDir, { recursive: true });
  fs.mkdirSync(bridgeDir, { recursive: true });

  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify({
      name: "smoke-fixture",
      main: "main.js",
      version: "1.0.0",
    }),
  );

  fs.writeFileSync(
    path.join(appDir, "main.js"),
    `"use strict";
const results = [];
try { require("./sub/helper.cjs"); results.push("asar-cjs-require:ok"); }
catch (error) { results.push("asar-cjs-require:FAIL:" + error.message); }
import("./sub/mod.mjs").then(
  () => {
    results.push("asar-esm-dynamic-import:ok");
    console.log(JSON.stringify(results));
    process.exit(results.some((r) => r.includes("FAIL")) ? 1 : 0);
  },
  (error) => {
    results.push("asar-esm-dynamic-import:FAIL:" + error.message);
    console.log(JSON.stringify(results));
    process.exit(1);
  },
);
`,
  );

  fs.writeFileSync(path.join(subDir, "helper.cjs"), "module.exports = 1;\n");
  fs.writeFileSync(
    path.join(subDir, "pkg.json"),
    JSON.stringify({ name: "probe" }),
  );
  fs.writeFileSync(
    path.join(subDir, "mod.mjs"),
    `import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const localRequire = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "pkg.json"), "utf8"));
if (pkg.name !== "probe") throw new Error("asar pkg.json read mismatch");
export const ok = true;
`,
  );

  // spawned.mjs：与打包后 local-server/server.mjs 启动关键路径同形。
  fs.writeFileSync(
    path.join(appDir, "spawned.mjs"),
    `import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const localRequire = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
JSON.parse(readFileSync(join(here, "sub", "pkg.json"), "utf8"));
const results = [];
try {
  const client = await import("./runtime/dsh/src/client.mjs");
  results.push(typeof client.DshHostClient === "function" ? "dsh-client-import:ok" : "dsh-client-import:missing-export");
} catch (error) { results.push("dsh-client-import:FAIL:" + error.message); }
try {
  const readiness = await import("./runtime/dsh/src/readiness.mjs");
  results.push(typeof readiness.inspectDshRuntime === "function" ? "dsh-readiness-import:ok" : "dsh-readiness-import:missing-export");
} catch (error) { results.push("dsh-readiness-import:FAIL:" + error.message); }
console.log(JSON.stringify(results));
process.exit(results.some((r) => r.includes("FAIL") || r.includes("missing")) ? 1 : 0);
`,
  );

  fs.writeFileSync(
    path.join(dshSrcDir, "client.mjs"),
    `import { createRequire } from "node:module";
const localRequire = createRequire(import.meta.url);
export class DshHostClient {}
export function expandActiveAttempt() {}
`,
  );
  fs.writeFileSync(
    path.join(dshSrcDir, "readiness.mjs"),
    `export function inspectDshRuntime() { return { ok: true }; }
`,
  );

  /*
   * worker-extract.mjs：与 subagent-bridge.js 的 asar→外部提取链同形。
   *
   * OpenBot #41947 的形态：构建产物布局变化后，「按相对路径找 worker」的假设静默失效——
   * 宿主进程（Electron 主进程，能读 asar）一切正常，被交给外部 node 进程的路径却指向
   * asar 内部，worker 永远启动不了。这里复现整条链的每一步并逐项断言：
   *   1. 主进程侧 readFileSync 能读出 asar 内的脚本（Electron 的 asar 补丁只在 Electron 运行时存在）；
   *   2. 提取落盘到 asar 外临时目录后，内容逐字节一致；
   *   3. 提取后的路径不再含 .asar——这是外部进程能读到它的前提。
   */
  fs.writeFileSync(
    path.join(bridgeDir, "stdio-worker-fixture.js"),
    `"use strict";\n// fixture: stands in for subagent-mcp-stdio.js inside the asar\nmodule.exports = 1;\n`,
  );

  /*
   * local-server/ 打包布局（与 pc/package.json win.files/mac.files 的 app.asar/local-server 同形）：
   * - server.mjs 与 runtime/dsh/src/{client,readiness}.mjs 同级（dsh-module-loader 动态 import）；
   * - worker.cjs 通过 new URL("./worker.cjs", import.meta.url) 从 asar 内引导 worker 线程；
   * - 从 asar 内向上解析兄弟目录 resources/node_modules 的包（libreoffice-kit 原生引擎同款查找）。
   */
  const localServerDir = path.join(appDir, "local-server");
  const localDshSrcDir = path.join(localServerDir, "runtime", "dsh", "src");
  fs.mkdirSync(localDshSrcDir, { recursive: true });
  fs.writeFileSync(
    path.join(localDshSrcDir, "client.mjs"),
    `import { createRequire } from "node:module";
const localRequire = createRequire(import.meta.url);
export class DshHostClient {}
export function expandActiveAttempt() {}
`,
  );
  fs.writeFileSync(
    path.join(localDshSrcDir, "readiness.mjs"),
    `export function inspectDshRuntime() { return { ok: true }; }
`,
  );
  fs.writeFileSync(
    path.join(localServerDir, "runtime", "dsh", "worker.cjs"),
    `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
parentPort.postMessage(workerData.value * workerData.value);
`,
  );
  fs.writeFileSync(
    path.join(localServerDir, "server.mjs"),
    `import { createRequire } from "node:module";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
const localRequire = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const results = [];
try {
  const selfPath = join(here, "server.mjs");
  results.push(statSync(selfPath).isFile() ? "asar-stat:ok" : "asar-stat:FAIL:not-file");
  results.push(realpathSync(selfPath).length > 0 ? "asar-realpath:ok" : "asar-realpath:FAIL:empty");
} catch (error) { results.push("asar-stat:FAIL:" + error.message); }
try {
  const client = await import("./runtime/dsh/src/client.mjs");
  results.push(typeof client.DshHostClient === "function" ? "dsh-client-import:ok" : "dsh-client-import:missing-export");
} catch (error) { results.push("dsh-client-import:FAIL:" + error.message); }
try {
  const readiness = await import("./runtime/dsh/src/readiness.mjs");
  results.push(typeof readiness.inspectDshRuntime === "function" ? "dsh-readiness-import:ok" : "dsh-readiness-import:missing-export");
} catch (error) { results.push("dsh-readiness-import:FAIL:" + error.message); }
try {
  const resolved = localRequire.resolve("@chisabot-smoke/upward/package.json");
  const expected = join("resources", "node_modules", "@chisabot-smoke", "upward", "package.json");
  results.push(resolved.endsWith(expected) ? "upward-resolve:ok" : "upward-resolve:FAIL:" + resolved);
  results.push(readFileSync(resolved, "utf8").includes("chisabot-smoke-upward") ? "upward-read:ok" : "upward-read:FAIL:content");
} catch (error) { results.push("upward-resolve:FAIL:" + error.message); }
try {
  const worker = new Worker(new URL("./runtime/dsh/worker.cjs", import.meta.url), { workerData: { value: 7 } });
  const value = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code !== 0) reject(new Error("worker exit " + code)); });
  });
  results.push(value === 49 ? "asar-worker:ok" : "asar-worker:FAIL:" + value);
} catch (error) { results.push("asar-worker:FAIL:" + error.message); }
console.log(JSON.stringify(results));
process.exit(results.some((r) => r.includes("FAIL") || r.includes("missing")) ? 1 : 0);
`,
  );
  // expose-internals.mjs：验证 Electron Node 模式 --expose-internals 下 DSH Host 补丁依赖的 5 个内部模块。
  fs.writeFileSync(
    path.join(appDir, "expose-internals.mjs"),
    `import { createRequire } from "node:module";
const requireFromHere = createRequire(import.meta.url);
const ids = [
  "internal/modules/esm/loader",
  "internal/modules/cjs/loader",
  "internal/modules/helpers",
  "internal/modules/esm/utils",
  "internal/modules/esm/resolve",
];
const results = [];
for (const id of ids) {
  try {
    const mod = requireFromHere(id);
    results.push(mod && typeof mod === "object" ? id + ":ok" : id + ":FAIL:empty");
  } catch (error) {
    results.push(id + ":FAIL:" + (error.code || error.message));
  }
}
console.log(JSON.stringify(results));
process.exit(results.some((r) => r.includes("FAIL")) ? 1 : 0);
`,
  );

  fs.writeFileSync(
    path.join(appDir, "worker-extract.mjs"),
    `import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const results = [];
const insideAsar = join(here, "agent-runtime", "stdio-worker-fixture.js");
let body = "";
try {
  body = readFileSync(insideAsar, "utf8");
  results.push(body.length > 0 ? "asar-readfile:ok" : "asar-readfile:FAIL:empty");
} catch (error) {
  results.push("asar-readfile:FAIL:" + error.message);
}
try {
  const tempDir = mkdtempSync(join(tmpdir(), "smoke-extract-"));
  const extracted = join(tempDir, "stdio-worker-fixture.js");
  writeFileSync(extracted, body, { mode: 0o600 });
  const reread = readFileSync(extracted, "utf8");
  results.push(reread === body ? "extract-roundtrip:ok" : "extract-roundtrip:FAIL:content-mismatch");
  results.push(extracted.includes(".asar") ? "extract-outside-asar:FAIL:still-inside" : "extract-outside-asar:ok");
} catch (error) {
  results.push("extract-roundtrip:FAIL:" + error.message);
}
console.log(JSON.stringify(results));
process.exit(results.some((r) => r.includes("FAIL")) ? 1 : 0);
`,
  );

  return appDir;
}

function packAsar(asarBin, appDir, outFile) {
  execFileSync(process.execPath, [asarBin, "pack", appDir, outFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
    fail(`asar 打包失败或产物为空：${outFile}`);
  }
}

/**
 * 在 ELECTRON_RUN_AS_NODE=1 形态下运行 asar 内入口，返回 { status, stdout, stderr }。
 * extraEnv 用于注入宿主环境变量复现穿透场景。
 */
function runAsarEntry(
  electronBin,
  entryInsideAsar,
  { extraEnv = {}, extraArgs = [], timeoutMs = 20_000 } = {},
) {
  const env = {
    ...process.env,
    ...extraEnv,
    ELECTRON_RUN_AS_NODE: "1",
  };
  return spawnSync(electronBin, [...extraArgs, entryInsideAsar], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
}

function parseProbeJson(stdout) {
  const line = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("[") && l.endsWith("]"))
    .pop();
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function assertProbeOk(result, label) {
  if (result.error) {
    fail(`${label}：进程启动错误 ${result.error.message}`);
  }
  if (typeof result.status !== "number") {
    fail(
      `${label}：进程未正常退出（signal=${result.signal || "unknown"}）\nstderr: ${String(result.stderr || "").slice(0, 400)}`,
    );
  }
  const entries = parseProbeJson(result.stdout);
  if (!entries) {
    fail(
      `${label}：未输出探针结果（exit=${result.status}）\nstdout: ${String(result.stdout || "").slice(0, 300)}\nstderr: ${String(result.stderr || "").slice(0, 300)}`,
    );
  }
  const failed = entries.filter(
    (item) => item.includes("FAIL") || item.includes("missing"),
  );
  if (result.status !== 0 || failed.length > 0) {
    fail(
      `${label}：探针失败 ${failed.join(", ") || `(exit=${result.status})`}\n` +
        `这复现的是打包形态特有的崩溃：asar 内 ESM/CJS 解析链在 Electron Node 模式下断裂。\n` +
        `stderr: ${String(result.stderr || "").slice(0, 300)}`,
    );
  }
  return entries;
}

function smokePackagedRuntime({ printOnly = false } = {}) {
  const electronBin = resolveElectronBinary();
  const asarBin = resolveAsarBin();

  const versionProbe = spawnSync(electronBin, ["--version"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: 10_000,
  });
  const electronVersion = String(versionProbe.stdout || "").trim();
  ok(
    `Electron 二进制可用（${electronVersion || "version-unknown"}，内置 Node 24.x）：${electronBin}`,
  );

  if (printOnly) return { electronVersion };

  const fixtureDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "chisabot-packaged-smoke-"),
  );
  try {
    const resourcesDir = path.join(fixtureDir, "resources");
    fs.mkdirSync(resourcesDir, { recursive: true });
    const upwardDir = path.join(
      resourcesDir,
      "node_modules",
      "@chisabot-smoke",
      "upward",
    );
    fs.mkdirSync(upwardDir, { recursive: true });
    fs.writeFileSync(
      path.join(upwardDir, "package.json"),
      JSON.stringify({
        name: "chisabot-smoke-upward",
        version: "1.0.0",
        main: "index.js",
      }),
    );
    fs.writeFileSync(path.join(upwardDir, "index.js"), "module.exports = 1;\n");
    const appDir = buildAsarFixture(fixtureDir);
    const asarPath = path.join(resourcesDir, "app.asar");
    packAsar(asarBin, appDir, asarPath);
    ok(`asar 夹具打包完成：${asarPath}`);

    // 1. 打包形态基线：asar 内 CJS 主入口 + 动态 ESM import（ELECTRON_RUN_AS_NODE=1）。
    const mainResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "main.js"),
    );
    const mainEntries = assertProbeOk(
      mainResult,
      "asar 内主进程入口形态（CJS require + 动态 ESM import）",
    );
    ok(`asar 主进程入口形态通过：${mainEntries.join(", ")}`);

    // 2. 打包形态基线：asar 内 ESM 服务端入口 + dsh 式动态 import 链（server.mjs 同形）。
    const serverResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "spawned.mjs"),
    );
    const serverEntries = assertProbeOk(
      serverResult,
      "asar 内服务端入口形态（createRequire + dsh 动态 import 链）",
    );
    ok(`asar 服务端入口形态通过：${serverEntries.join(", ")}`);

    // 2.5 worker 提取链形态（subagent-mcp-stdio 同形，OpenBot #41947 的教训）：
    //     主进程读 asar 内 worker 脚本 → 提取到 asar 外 → 外部进程按该路径读它。
    //     任何一环断裂，外部 agent 的 MCP 子进程永远启动不了，而宿主侧毫无迹象。
    const extractResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "worker-extract.mjs"),
    );
    const extractEntries = assertProbeOk(
      extractResult,
      "asar worker 提取链形态（readFileSync → 提取落盘 → asar 外重读）",
    );
    ok(`asar worker 提取链形态通过：${extractEntries.join(", ")}`);

    // 2.75 local-server 打包布局（app.asar/local-server/server.mjs）：
    //      statSync/realpathSync、dsh 动态 import 链、向上解析 resources/node_modules 包、worker 线程引导。
    const localServerResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "local-server", "server.mjs"),
    );
    const localServerEntries = assertProbeOk(
      localServerResult,
      "asar 内 local-server 打包布局（stat/realpath + 向上解析 + worker）",
    );
    ok(`asar local-server 布局通过：${localServerEntries.join(", ")}`);

    // 2.8 Electron Node 模式 --expose-internals：DSH Host 补丁（dsh-app-boot internalModules）依赖的
    //     5 个 Node 内部模块必须能从 asar 内用 createRequire(...)(...) 加载。
    const exposeResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "expose-internals.mjs"),
      { extraArgs: ["--expose-internals"] },
    );
    const exposeEntries = assertProbeOk(
      exposeResult,
      "Electron Node 模式 --expose-internals 内部模块加载（dsh-app-boot 补丁依赖）",
    );
    ok(`Electron --expose-internals 内部模块加载通过：${exposeEntries.join(", ")}`);

    // 3. 注入面对照：NODE_OPTIONS=--permission 必须让同一路径失败。
    //    若此处不失败，说明 Node/Electron 行为变化使风险模型失效，冒烟脚本本身需要重估。
    const hostileResult = runAsarEntry(
      electronBin,
      path.join(asarPath, "spawned.mjs"),
      {
        extraEnv: { NODE_OPTIONS: "--permission" },
      },
    );
    const hostileOutput = `${hostileResult.stdout || ""}\n${hostileResult.stderr || ""}`;
    const hostileFailed =
      hostileResult.status !== 0 ||
      /ERR_ACCESS_DENIED|Access to this API has been restricted/.test(
        hostileOutput,
      );
    if (!hostileFailed) {
      fail(
        "宿主注入面对照未复现崩溃：NODE_OPTIONS=--permission 下打包服务端入口仍然成功。\n" +
          "这意味着风险模型已变化（Node 可能不再解析 NODE_OPTIONS 中的 --permission），\n" +
          "必须重新评估 buildLocalServerChildEnv 的剥离名单与本冒烟脚本的断言。",
      );
    }
    ok(
      "宿主注入面对照符合预期：NODE_OPTIONS=--permission 使打包服务端入口立即崩溃" +
        "（证实 dev 测不到、release 才崩的风险真实存在，HOST env 剥离是必须项）",
    );

    ok("全部打包产物形态冒烟通过。");
    return { electronVersion };
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    smokePackagedRuntime({ printOnly: process.argv.includes("--print") });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

module.exports = {
  smokePackagedRuntime,
  resolveElectronBinary,
  buildAsarFixture,
  runAsarEntry,
  parseProbeJson,
};
