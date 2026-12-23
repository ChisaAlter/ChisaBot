import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const accounts = fileURLToPath(new URL("../accounts.mjs", import.meta.url));
const stubClient = `export class DshHostClient {
  static async connect() {
    if (process.env.STUB_SCENARIO === "connect-failure")
      throw new Error("connect ECONNREFUSED 127.0.0.1:1");
    return new DshHostClient();
  }
  async health() {
    return {
      ok: true,
      ownerUserId: "owner-1",
      protocol: 1,
      version: "1.0.0",
      generation: "gen-1",
      sessions: [{ sessionId: "s1", state: "idle" }],
    };
  }
  async events(sessionId) {
    if (process.env.STUB_SCENARIO === "events-timeout")
      throw new Error("The operation was aborted due to timeout");
    const missing = (process.env.STUB_MISSING ?? "")
      .split(",")
      .filter(Boolean);
    if (missing.includes(sessionId))
      throw new Error(\`session "\${sessionId}" not found\`);
    return { cursor: 42, records: [], hasMore: false };
  }
  async close() {}
}
`;

let tempDirectory;
let stateDirectory;
let clientModule;
let healthProgram;

before(async () => {
  tempDirectory = await mkdtemp(join(tmpdir(), "chisabot-accounts-health-"));
  stateDirectory = join(tempDirectory, "state");
  await mkdir(stateDirectory);
  await writeFile(
    join(stateDirectory, "connection.json"),
    JSON.stringify({ endpoint: "http://127.0.0.1:1" }),
  );
  await writeFile(
    join(stateDirectory, "chisabot.json"),
    JSON.stringify({ ownerUserId: "owner-1" }),
  );
  clientModule = join(tempDirectory, "stub-client.mjs");
  await writeFile(clientModule, stubClient);
  healthProgram = (
    await execute(process.execPath, [accounts, "health-program"], {
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trimEnd();
});

after(async () => {
  await rm(tempDirectory, { recursive: true, force: true });
});

function runHealthProgram(input, environment = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", healthProgram], {
      env: { ...process.env, ...environment },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(
      JSON.stringify({
        sessionIds: input.sessionIds,
        clientModule,
        stateDirectory,
      }),
    );
  });
}

test("missing sessions are recorded as missing watermarks and do not fail the snapshot", async () => {
  const result = await runHealthProgram(
    { sessionIds: ["s1", "missing-1", "s2"] },
    { STUB_MISSING: "missing-1" },
  );
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.health.ownerUserId, "owner-1");
  assert.equal(output.health.running, 0);
  assert.deepEqual(output.watermarks, [
    { sessionId: "s1", cursor: 42 },
    { sessionId: "missing-1", cursor: null, missing: true },
    { sessionId: "s2", cursor: 42 },
  ]);
});

test("all missing sessions still produce a complete watermark list", async () => {
  const result = await runHealthProgram(
    { sessionIds: ["missing-1", "missing-2"] },
    { STUB_MISSING: "missing-1,missing-2" },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).watermarks, [
    { sessionId: "missing-1", cursor: null, missing: true },
    { sessionId: "missing-2", cursor: null, missing: true },
  ]);
});

test("connection failures still fail closed", async () => {
  const result = await runHealthProgram(
    { sessionIds: ["s1"] },
    { STUB_SCENARIO: "connect-failure" },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout.trim(), "");
});

test("non-missing session errors still fail closed", async () => {
  const result = await runHealthProgram(
    { sessionIds: ["s1"] },
    { STUB_SCENARIO: "events-timeout" },
  );
  assert.equal(result.code, 1);
  assert.equal(result.stdout.trim(), "");
});
