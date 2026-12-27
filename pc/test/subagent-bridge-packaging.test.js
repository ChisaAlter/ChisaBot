"use strict";

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createSubagentBridge,
} = require("../src/agent-runtime/subagent-bridge");

/**
 * 打包形态相对路径假设的回归测试（R4-4.3，OpenBot #41947 同类）。
 *
 * OpenBot 的事故形态：构建产物布局变化（PDF reader 进了 chunks/、worker 留在 out/main/），
 * 按相对路径找 worker 的假设静默失效，worker 永远启动不了。
 * ChisaBot 的同构面：MCP stdio 桥脚本在打包后位于 app.asar 内部——外部 CLI 的 node 进程
 * 无法读取 asar 内文件，所以 subagent-bridge 必须先把它提取到 asar 外的临时目录。
 * 这条提取链断了的形态和 OpenBot 一模一样：桥服务起来了，配置发出去了，
 * 外部 agent 的 MCP 子进程却永远启动不了，而且没有任何报错指向真正的原因。
 */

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

describe("subagent-bridge asar extraction (packaged-shape regression)", () => {
  it("extracts the stdio script out of an .asar path so an external node process can read it", async () => {
    // 构造一个假的 asar 内路径：文件真实存在（Electron 主进程能读 asar），路径里带 .asar。
    const fixtureRoot = makeTempDir("cb-asar-fixture-");
    const asarLikeDir = path.join(
      fixtureRoot,
      "app.asar",
      "src",
      "agent-runtime",
    );
    fs.mkdirSync(asarLikeDir, { recursive: true });
    const scriptSource = path.join(asarLikeDir, "subagent-mcp-stdio.js");
    const scriptBody = '"use strict";\n// fixture stdio bridge script\n';
    fs.writeFileSync(scriptSource, scriptBody);

    const bridge = await createSubagentBridge({
      taskId: "packaging-test",
      depth: 0,
      maxDepth: 3,
      mcpStdioScript: scriptSource,
      onSubcall: async () => ({}),
    });
    try {
      assert.ok(bridge, "bridge should be created at depth 0");
      // 关键断言：交给外部 CLI 的 scriptPath 绝不能再指向 .asar 内部。
      assert.equal(
        bridge.scriptPath.includes(".asar"),
        false,
        `scriptPath must be outside the asar, got: ${bridge.scriptPath}`,
      );
      // 提取出来的文件必须是真实文件且内容逐字节一致——外部 node 进程按这个路径读它。
      assert.equal(fs.existsSync(bridge.scriptPath), true);
      assert.equal(fs.readFileSync(bridge.scriptPath, "utf8"), scriptBody);
      // 提取文件带 0600 权限（与 bridgeFile 同级，避免令牌/内容被同机其他用户读走）。
      const mode = fs.statSync(bridge.scriptPath).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      await bridge.close();
    }
  });

  it("keeps a non-asar script path as-is without extraction", async () => {
    const fixtureRoot = makeTempDir("cb-plain-script-");
    const scriptSource = path.join(fixtureRoot, "subagent-mcp-stdio.js");
    fs.writeFileSync(scriptSource, "// plain dev script\n");

    const bridge = await createSubagentBridge({
      taskId: "packaging-test-plain",
      depth: 0,
      maxDepth: 3,
      mcpStdioScript: scriptSource,
      onSubcall: async () => ({}),
    });
    try {
      assert.ok(bridge);
      assert.equal(bridge.scriptPath, scriptSource);
    } finally {
      await bridge.close();
    }
  });

  it("the shipped MCP_STDIO_SCRIPT defaults to a sibling file that actually exists", () => {
    // 这条断言防的是 OpenBot 形态的另一半：源码树里脚本被挪走/改名而引用没跟上，
    // dev 下 everything fine（没人真跑外部 CLI），打包后桥永远起不来。
    const {
      MCP_STDIO_SCRIPT,
    } = require("../src/agent-runtime/subagent-bridge");
    assert.equal(
      fs.existsSync(MCP_STDIO_SCRIPT),
      true,
      `MCP_STDIO_SCRIPT missing: ${MCP_STDIO_SCRIPT}`,
    );
    assert.equal(path.basename(MCP_STDIO_SCRIPT), "subagent-mcp-stdio.js");
  });
});
