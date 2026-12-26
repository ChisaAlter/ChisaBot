"use strict";

/**
 * 覆盖「新版二进制崩溃保留旧版」（OpenBot #41645 借鉴）：
 * probeManagedBinaryRuns 必须区分「跑得起」与「跑不起（crash/非零/超时）」，
 * 而不是只看文件存在或 SHA-512 通过。
 */
const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  probeManagedBinaryRuns,
  enqueueInstallForToolsDir,
} = require("../src/agent-runtime/antigravity-managed");

const tempRoots = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function writeExecutable(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, "utf8");
  fs.chmodSync(file, 0o755);
  return file;
}

test("probeManagedBinaryRuns: 正常打印版本 → ok", async () => {
  if (process.platform === "win32") return;
  const dir = makeTempDir("agy-probe-ok-");
  const bin = writeExecutable(
    dir,
    "agy",
    '#!/bin/sh\necho "antigravity 1.2.3"\nexit 0\n',
  );
  const result = await probeManagedBinaryRuns(bin, { timeoutMs: 3000 });
  assert.equal(result.ok, true);
  assert.equal(result.detail, null);
});

test("probeManagedBinaryRuns: 二进制非零退出 → not ok", async () => {
  if (process.platform === "win32") return;
  const dir = makeTempDir("agy-probe-fail-");
  const bin = writeExecutable(
    dir,
    "agy",
    '#!/bin/sh\necho "segfault" >&2\nexit 139\n',
  );
  const result = await probeManagedBinaryRuns(bin, { timeoutMs: 3000 });
  assert.equal(result.ok, false);
  assert.match(String(result.detail || ""), /segfault|139|exit/i);
});

test("probeManagedBinaryRuns: 二进制永不退出 → 超时 → not ok", async () => {
  if (process.platform === "win32") return;
  const dir = makeTempDir("agy-probe-hang-");
  const bin = writeExecutable(dir, "agy", "#!/bin/sh\nsleep 30\n");
  const started = Date.now();
  const result = await probeManagedBinaryRuns(bin, { timeoutMs: 800 });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.ok(elapsed < 10_000, `probe should bail out near timeout, took ${elapsed}ms`);
});

test("probeManagedBinaryRuns: 不存在的路径 → not ok", async () => {
  if (process.platform === "win32") return;
  const dir = makeTempDir("agy-probe-missing-");
  const result = await probeManagedBinaryRuns(path.join(dir, "no-such-bin"), {
    timeoutMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.ok(result.detail);
});

test("enqueueInstallForToolsDir: 同一 toolsDir 串行，失败不阻塞后续", async () => {
  const events = [];
  const dir = "/tmp/agy-test-toolsdir";
  const slow = enqueueInstallForToolsDir(dir, async () => {
    events.push("slow:start");
    await new Promise((resolve) => setTimeout(resolve, 80));
    events.push("slow:end");
    return "slow";
  });
  const failing = enqueueInstallForToolsDir(dir, async () => {
    events.push("fail:start");
    throw new Error("boom");
  });
  const fast = enqueueInstallForToolsDir(dir, async () => {
    events.push("fast:start");
    return "fast";
  });
  const slowResult = await slow;
  await assert.rejects(failing, /boom/);
  const fastResult = await fast;
  assert.equal(slowResult, "slow");
  assert.equal(fastResult, "fast");
  // 关键约束：slow 必须先完成，fast 才能开始；failing 中间出错不影响 fast。
  const slowEnd = events.indexOf("slow:end");
  const fastStart = events.indexOf("fast:start");
  assert.ok(slowEnd >= 0 && fastStart > slowEnd, `events: ${events.join(",")}`);
});

test("enqueueInstallForToolsDir: 不同 toolsDir 不互相阻塞", async () => {
  const events = [];
  const slow = enqueueInstallForToolsDir("/tmp/agy-test-dir-a", async () => {
    events.push("a:start");
    await new Promise((resolve) => setTimeout(resolve, 100));
    events.push("a:end");
  });
  const fast = enqueueInstallForToolsDir("/tmp/agy-test-dir-b", async () => {
    events.push("b:start");
    events.push("b:end");
  });
  await Promise.all([slow, fast]);
  // b 不必等 a 结束 —— 锁跟着资源走。
  const aEnd = events.indexOf("a:end");
  const bStart = events.indexOf("b:start");
  assert.ok(bStart < aEnd, `expected b to start before a finished, events: ${events.join(",")}`);
});
