"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  buildAsarFixture,
  parseProbeJson,
  resolveElectronBinary,
  smokePackagedRuntime,
} = require("../scripts/smoke-packaged-runtime");

/**
 * 打包产物形态冒烟的回归测试（RELEASE-SHAPE-SMOKE）。
 *
 * 对照 dev 永远测不到、release 才暴露的崩溃面（DS-Bot #4694 同类）：
 * - asar 内 CJS/ESM 解析链在 Electron Node 模式（ELECTRON_RUN_AS_NODE=1）下必须可用；
 * - 宿主 NODE_OPTIONS=--permission 等运行时注入必须被 fork 边界剥离，否则打包服务端启动即崩。
 *
 * 集成冒烟需要本机存在 Electron 二进制与 @electron/asar（npm ci 后具备）；
 * 缺二进制时跳过集成部分（CI 的 pc-build job 显式跳过二进制下载，由 release 流水线承担端到端验证），
 * 纯逻辑单元断言（夹具结构、探针解析）始终运行。
 */
function electronBinaryAvailable() {
  try {
    const bin = resolveElectronBinary();
    return typeof bin === "string" && fs.existsSync(bin);
  } catch {
    return false;
  }
}

describe("scripts/smoke-packaged-runtime.js fixture & probe parsing", () => {
  it("buildAsarFixture materializes the three packaged-shape entry forms", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-smoke-fixture-"));
    try {
      const appDir = buildAsarFixture(dir);
      for (const rel of [
        "main.js",
        "spawned.mjs",
        "worker-extract.mjs",
        "package.json",
        "sub/helper.cjs",
        "sub/mod.mjs",
        "sub/pkg.json",
        "runtime/dsh/src/client.mjs",
        "runtime/dsh/src/readiness.mjs",
        "agent-runtime/stdio-worker-fixture.js",
        "local-server/server.mjs",
        "local-server/runtime/dsh/src/client.mjs",
        "local-server/runtime/dsh/src/readiness.mjs",
        "local-server/runtime/dsh/worker.cjs",
        "expose-internals.mjs",
      ]) {
        assert.ok(
          fs.existsSync(path.join(appDir, rel)) &&
            fs.statSync(path.join(appDir, rel)).size > 0,
          `fixture missing ${rel}`,
        );
      }
      // 服务端入口形态必须与真实 server.mjs 启动关键路径同形：
      // createRequire(import.meta.url) + readFileSync(package.json) + 动态 import ./runtime/dsh/src/*.mjs。
      const spawned = fs.readFileSync(path.join(appDir, "spawned.mjs"), "utf8");
      assert.match(spawned, /createRequire\(import\.meta\.url\)/);
      assert.match(spawned, /readFileSync\(join\(here, "sub", "pkg\.json"\)/);
      assert.match(spawned, /import\("\.\/runtime\/dsh\/src\/client\.mjs"\)/);
      assert.match(
        spawned,
        /import\("\.\/runtime\/dsh\/src\/readiness\.mjs"\)/,
      );
      // 主进程形态必须覆盖 asar 内 CJS require 与动态 ESM import 两条链。
      const main = fs.readFileSync(path.join(appDir, "main.js"), "utf8");
      assert.match(main, /require\("\.\/sub\/helper\.cjs"\)/);
      assert.match(main, /import\("\.\/sub\/mod\.mjs"\)/);
      // 打包后的 local-server 布局必须覆盖：asar 内普通文件 stat/realpath、dsh 动态 import、
      // 从 asar 向上解析兄弟 resources/node_modules 原生引擎包、worker 线程从 asar 引导。
      const localServer = fs.readFileSync(
        path.join(appDir, "local-server", "server.mjs"),
        "utf8",
      );
      assert.match(localServer, /statSync\(selfPath\)\.isFile\(\)/);
      assert.match(localServer, /realpathSync\(selfPath\)/);
      assert.match(
        localServer,
        /import\("\.\/runtime\/dsh\/src\/client\.mjs"\)/,
      );
      assert.match(
        localServer,
        /import\("\.\/runtime\/dsh\/src\/readiness\.mjs"\)/,
      );
      assert.match(
        localServer,
        /localRequire\.resolve\("@chisabot-smoke\/upward\/package\.json"\)/,
      );
      assert.match(
        localServer,
        /new Worker\(new URL\("\.\/runtime\/dsh\/worker\.cjs", import\.meta\.url\)/,
      );
      assert.match(localServer, /"asar-stat:ok"/);
      assert.match(localServer, /"upward-resolve:ok"/);
      assert.match(localServer, /"asar-worker:ok"/);
      // --expose-internals 探针必须覆盖 DSH Host 补丁依赖的 5 个 Node 内部模块。
      const exposeProbe = fs.readFileSync(
        path.join(appDir, "expose-internals.mjs"),
        "utf8",
      );
      for (const id of [
        "internal/modules/esm/loader",
        "internal/modules/cjs/loader",
        "internal/modules/helpers",
        "internal/modules/esm/utils",
        "internal/modules/esm/resolve",
      ]) {
        assert.equal(exposeProbe.includes(id), true, `probe missing ${id}`);
      }
      assert.match(exposeProbe, /createRequire\(import\.meta\.url\)/);
      assert.match(exposeProbe, /requireFromHere\(id\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parseProbeJson reads the last JSON array line and ignores noise", () => {
    assert.deepEqual(parseProbeJson('noise\n["a:ok","b:ok"]\n'), [
      "a:ok",
      "b:ok",
    ]);
    assert.deepEqual(parseProbeJson('["x:FAIL:bad"]'), ["x:FAIL:bad"]);
    assert.equal(parseProbeJson("not json"), null);
    assert.equal(parseProbeJson(""), null);
    assert.equal(parseProbeJson('{"not":"array"}'), null);
  });
});

describe("scripts/smoke-packaged-runtime.js packaged-shape integration", () => {
  it("runs the packaged-shape smoke end to end when the Electron binary exists", {
    skip:
      !electronBinaryAvailable() &&
      "Electron binary not installed (ELECTRON_SKIP_BINARY_DOWNLOAD)",
  }, () => {
    // 真实跑一遍完整冒烟：asar 打包 + ELECTRON_RUN_AS_NODE 基线双入口 + NODE_OPTIONS 注入对照。
    // 任何一环失败都代表 release 产物形态不可用——这正是 dev 环境测不到的那类崩溃。
    const result = smokePackagedRuntime();
    assert.ok(result && typeof result.electronVersion === "string");
  });
});
