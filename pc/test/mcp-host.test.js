"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  callLocalMcp,
  McpSessionPool,
  drainSharedMcpSessions,
} = require("../src/agent/mcp-host");

const FIXTURE_SOURCE = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send=(msg)=>process.stdout.write(JSON.stringify(msg)+"\\n");
rl.on("line",(line)=>{
  if(!line.trim()) return;
  let req; try{req=JSON.parse(line)}catch{return}
  const {id,method,params}=req;
  if(id===undefined) return;
  if(method==="initialize") return send({jsonrpc:"2.0",id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}});
  if(method==="tools/list") return send({jsonrpc:"2.0",id,result:{tools:[{name:"echo",description:"echo",inputSchema:{type:"object"}},{name:"pid",description:"pid",inputSchema:{type:"object"}}]}});
  if(method==="tools/call") {
    if(params?.name==="pid") return send({jsonrpc:"2.0",id,result:{content:[{type:"text",text:String(process.pid)}],isError:false}});
    return send({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"ok"}],isError:false}});
  }
});
`;

function fixturePath() {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-test-")),
    "fixture-mcp.mjs",
  );
  fs.writeFileSync(file, FIXTURE_SOURCE);
  return file;
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pidOf(pool, commandArgs) {
  const result = await callLocalMcp({
    command: process.execPath,
    args: commandArgs,
    action: "call_tool",
    toolName: "pid",
    timeoutMs: 5000,
    sessionPool: pool,
  });
  return Number(result.content?.[0]?.text);
}

describe("pc mcp-host pooled local MCP sessions", () => {
  it("reuses one subprocess across repeated calls instead of respawning per call", async () => {
    const fixture = fixturePath();
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      const pid1 = await pidOf(pool, [fixture]);
      const pid2 = await pidOf(pool, [fixture]);
      const pid3 = await pidOf(pool, [fixture]);
      assert.ok(pid1 > 0);
      assert.equal(pid1, pid2);
      assert.equal(pid2, pid3);
      assert.equal(pool.sessions.size, 1);
    } finally {
      pool.drain();
    }
  });

  it("keeps different commands and env in separate sessions", async () => {
    const fixture = fixturePath();
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      const pidA = await pidOf(pool, [fixture]);
      const pidB = await pidOf(pool, [fixture, "--other-flag"]);
      assert.notEqual(pidA, pidB);
      assert.equal(pool.sessions.size, 2);
    } finally {
      pool.drain();
    }
  });

  it("reclaims idle sessions after idleTimeoutMs and kills the subprocess", async () => {
    const fixture = fixturePath();
    const pool = new McpSessionPool({ idleTimeoutMs: 1000 });
    try {
      const pid = await pidOf(pool, [fixture]);
      assert.equal(pool.sessions.size, 1);
      assert.equal(pidAlive(pid), true);
      await waitMs(1500);
      assert.equal(pool.sessions.size, 0);
      await waitMs(1200);
      assert.equal(pidAlive(pid), false);
    } finally {
      pool.drain();
    }
  });

  it("respawns cleanly after the pooled subprocess crashes", async () => {
    const fixture = fixturePath();
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      const pid = await pidOf(pool, [fixture]);
      const session = [...pool.sessions.values()][0];
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      await waitMs(250);
      assert.equal(session.alive, false);
      const pid2 = await pidOf(pool, [fixture]);
      assert.ok(pid2 > 0);
      assert.notEqual(pid, pid2);
    } finally {
      pool.drain();
    }
  });

  it("drain() tears down every pooled session so no process lingers", async () => {
    const fixture = fixturePath();
    const pool = new McpSessionPool({ idleTimeoutMs: 60_000 });
    const pid = await pidOf(pool, [fixture]);
    assert.equal(pidAlive(pid), true);
    pool.drain();
    assert.equal(pool.sessions.size, 0);
    await waitMs(1200);
    assert.equal(pidAlive(pid), false);
  });

  it("in-flight calls are never reclaimed by the idle timer", async () => {
    const slowFixture = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-slow-")),
      "slow-mcp.mjs",
    );
    fs.writeFileSync(
      slowFixture,
      FIXTURE_SOURCE.replace(
        'return send({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"ok"}],isError:false}});',
        'setTimeout(()=>send({jsonrpc:"2.0",id,result:{content:[{type:"text",text:"ok"}],isError:false}}),700);',
      ),
    );
    const pool = new McpSessionPool({ idleTimeoutMs: 1000 });
    try {
      const pending = callLocalMcp({
        command: process.execPath,
        args: [slowFixture],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 5000,
        sessionPool: pool,
      });
      await waitMs(1200);
      assert.equal(pool.sessions.size, 1);
      const result = await pending;
      assert.equal(result.content?.[0]?.text, "ok");
    } finally {
      pool.drain();
    }
  });

  it("benchmark: repeated pooled calls avoid the per-call spawn+initialize cost", async () => {
    const fixture = fixturePath();
    const runs = 20;

    // Legacy mode: one-shot process per call (spawnImpl forces the old path).
    const { spawn } = require("node:child_process");
    for (let i = 0; i < 3; i += 1) {
      await callLocalMcp({
        command: process.execPath,
        args: [fixture],
        action: "list_tools",
        timeoutMs: 5000,
      });
    }
    drainSharedMcpSessions();
    const legacyStart = performance.now();
    for (let i = 0; i < runs; i += 1) {
      await callLocalMcp({
        command: process.execPath,
        args: [fixture],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 5000,
        reuseSession: false,
      });
    }
    const legacyMs = performance.now() - legacyStart;

    const pool = new McpSessionPool({ idleTimeoutMs: 10_000 });
    try {
      await callLocalMcp({
        command: process.execPath,
        args: [fixture],
        action: "list_tools",
        timeoutMs: 5000,
        sessionPool: pool,
      });
      const pooledStart = performance.now();
      for (let i = 0; i < runs; i += 1) {
        await callLocalMcp({
          command: process.execPath,
          args: [fixture],
          action: "call_tool",
          toolName: "echo",
          timeoutMs: 5000,
          sessionPool: pool,
        });
      }
      const pooledMs = performance.now() - pooledStart;
      console.info(
        JSON.stringify({
          benchmark: "pc-local-mcp-20-calls",
          legacyOneShotMs: Number(legacyMs.toFixed(2)),
          pooledMs: Number(pooledMs.toFixed(2)),
          legacyAvgMs: Number((legacyMs / runs).toFixed(2)),
          pooledAvgMs: Number((pooledMs / runs).toFixed(2)),
        }),
      );
      assert.ok(
        pooledMs < legacyMs / 4,
        `pooled (${pooledMs}ms) should be at least 4x faster than one-shot (${legacyMs}ms)`,
      );
    } finally {
      pool.drain();
      drainSharedMcpSessions();
    }
    assert.equal(typeof spawn, "function");
  });
});

const SLOW_START_FIXTURE = `
import fs from "node:fs";
import { createInterface } from "node:readline";
const marker = process.argv[2];
const hangOnce = process.argv[3] === "hang-once";
const delayMs = Number(process.argv[4] || "0");
const send=(msg)=>process.stdout.write(JSON.stringify(msg)+"\\n");
if (hangOnce && !fs.existsSync(marker)) {
  fs.writeFileSync(marker, "hang");
  process.stdin.resume();
} else {
  let ready = false;
  const start = () => {
    ready = true;
    send({jsonrpc:"2.0",id:1,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"slow",version:"1"}}});
  };
  if (delayMs > 0) {
    let ticks = 0;
    const progress = setInterval(() => {
      ticks += 1;
      process.stderr.write("downloading " + ticks + "\\n");
      if (ticks >= Math.ceil(delayMs / 40)) { clearInterval(progress); start(); }
    }, 40);
  } else start();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let req; try { req = JSON.parse(line); } catch { return; }
    if (req.id === undefined) return;
    if (req.id === 1) return;
    send({jsonrpc:"2.0",id:req.id,result:{content:[{type:"text",text:"ready"}],isError:false}});
  });
}
`;

describe("pc mcp-host startup keepalive and recovery", () => {
  it("keeps a slow first byte alive while the child keeps producing progress output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-slow-"));
    const fixture = path.join(dir, "slow-mcp.mjs");
    fs.writeFileSync(fixture, SLOW_START_FIXTURE);
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      const result = await callLocalMcp({
        command: process.execPath,
        args: [fixture, path.join(dir, "unused"), "normal", "500"],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 3000,
        initIdleTimeoutMs: 250,
        initMaxTimeoutMs: 5000,
        sessionPool: pool,
      });
      assert.equal(result.content?.[0]?.text, "ready");
    } finally {
      pool.drain();
    }
  });

  it("reclaims a silent started session and lets the next call respawn in the same pool", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-hang-"));
    const fixture = path.join(dir, "hang-mcp.mjs");
    fs.writeFileSync(fixture, SLOW_START_FIXTURE);
    const marker = path.join(dir, "hang.marker");
    // hang-once needs a delay before the healthy phase responds.
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      await assert.rejects(
        callLocalMcp({
          command: process.execPath,
          args: [fixture, marker, "hang-once", "0"],
          action: "call_tool",
          toolName: "echo",
          timeoutMs: 3000,
          initIdleTimeoutMs: 800,
          initMaxTimeoutMs: 3000,
          sessionPool: pool,
        }),
        /初始化超过/,
      );
      const second = await callLocalMcp({
        command: process.execPath,
        args: [fixture, marker, "hang-once", "0"],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 3000,
        initIdleTimeoutMs: 800,
        initMaxTimeoutMs: 3000,
        sessionPool: pool,
      });
      assert.equal(second.content?.[0]?.text, "ready");
    } finally {
      pool.drain();
    }
  });

  it("aborting during a slow initialization rejects promptly and does not poison later calls", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-abort-"));
    const fixture = path.join(dir, "hang-mcp.mjs");
    fs.writeFileSync(fixture, SLOW_START_FIXTURE);
    const marker = path.join(dir, "hang.marker");
    const pool = new McpSessionPool({ idleTimeoutMs: 5000 });
    try {
      const controller = new AbortController();
      const pending = callLocalMcp({
        command: process.execPath,
        args: [fixture, marker, "hang-once", "0"],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 3000,
        initIdleTimeoutMs: 5000,
        initMaxTimeoutMs: 9000,
        signal: controller.signal,
        sessionPool: pool,
      });
      await waitMs(60);
      controller.abort();
      await assert.rejects(pending, /已取消/);
      const second = await callLocalMcp({
        command: process.execPath,
        args: [fixture, marker, "hang-once", "0"],
        action: "call_tool",
        toolName: "echo",
        timeoutMs: 3000,
        initIdleTimeoutMs: 800,
        initMaxTimeoutMs: 3000,
        sessionPool: pool,
      });
      assert.equal(second.content?.[0]?.text, "ready");
    } finally {
      pool.drain();
    }
  });

  it("one-shot path does not count slow initialization against the call timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-mcp-oneshot-"));
    const fixture = path.join(dir, "slow-mcp.mjs");
    fs.writeFileSync(fixture, SLOW_START_FIXTURE);
    const { spawn } = require("node:child_process");
    const result = await callLocalMcp({
      command: process.execPath,
      args: [fixture, path.join(dir, "unused"), "normal", "500"],
      action: "call_tool",
      toolName: "echo",
      timeoutMs: 120,
      initIdleTimeoutMs: 250,
      initMaxTimeoutMs: 5000,
      spawnImpl: spawn,
      reuseSession: false,
    });
    assert.equal(result.content?.[0]?.text, "ready");
  });
});
