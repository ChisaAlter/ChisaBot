import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHISABOT_APP_FORMAT,
  type ChisaAppPackage,
} from "../../shared/app-packages";
import {
  AppPackageError,
  type AppPackageStore,
  type AppRuntimeAuthorizationSnapshot,
} from "../src/plugins/app-package";
import {
  buildSandboxedAppEnv,
  createAppSandboxRunner,
} from "../src/plugins/app-sandbox-runner";

const MCP_STDIO_FIXTURE_SOURCE = `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\\n");
};

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture-app", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    const mode = process.env.LIST_MODE || "paged";
    const cursor = params?.cursor;
    if (mode === "dup-cursor") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [{ name: "t1", description: "d1", inputSchema: { type: "object" } }],
          nextCursor: "same-cursor",
        },
      });
      return;
    }
    if (!cursor) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [{ name: "inspect_env", description: "env", inputSchema: { type: "object" } }],
          nextCursor: "page-2",
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            { name: "slow", description: "slow", inputSchema: { type: "object" } },
            { name: "crash", description: "crash", inputSchema: { type: "object" } },
          ],
        },
      });
    }
    return;
  }

  if (method === "tools/call") {
    const name = params?.name;
    if (name === "inspect_env") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                HOME: process.env.HOME ?? null,
                USERPROFILE: process.env.USERPROFILE ?? null,
                DATABASE_URL: process.env.DATABASE_URL ?? null,
                OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
                SAFE_CFG: process.env.SAFE_CFG ?? null,
                SECRET_CFG: process.env.SECRET_CFG ?? null,
                AUTH_HEADERS: process.env.CHISABOT_APP_AUTH_HEADERS ?? null,
                PID: process.pid,
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }
    if (name === "slow") {
      const ms = Number(params?.arguments?.ms ?? 150);
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "slow-done" }],
            isError: false,
          },
        });
      }, ms);
      return;
    }
    if (name === "crash") {
      process.exit(1);
    }
  }
});
`;

function makePackage(
  appId: string,
  overrides: Partial<ChisaAppPackage> = {},
): ChisaAppPackage {
  return {
    format: CHISABOT_APP_FORMAT,
    id: appId,
    version: "1.0.0",
    name: { en: appId, "zh-CN": appId },
    description: { en: "fixture", "zh-CN": "fixture" },
    publisher: "test",
    license: "MIT",
    runtime: {
      kind: "node-stdio",
      entry: "index.mjs",
      memoryLimitMb: 64,
      timeoutMs: 5_000,
    },
    files: [
      {
        path: "index.mjs",
        encoding: "utf8",
        content: MCP_STDIO_FIXTURE_SOURCE,
      },
    ],
    configSchema: [
      {
        key: "SAFE_CFG",
        name: { en: "Safe", "zh-CN": "Safe" },
        secret: false,
        required: false,
      },
      {
        key: "LIST_MODE",
        name: { en: "ListMode", "zh-CN": "ListMode" },
        secret: false,
        required: false,
      },
      {
        key: "SECRET_CFG",
        name: { en: "Secret", "zh-CN": "Secret" },
        secret: true,
        required: false,
      },
      {
        key: "DATABASE_URL",
        name: { en: "Forbidden", "zh-CN": "Forbidden" },
        secret: false,
        required: false,
      },
    ],
    skills: [],
    permissions: { network: [], workspace: "none" },
    packageDigest: `digest-${appId}-v1`,
    ...overrides,
  };
}

describe("plugins/app-sandbox-runner buildSandboxedAppEnv", () => {
  test("strips forbidden host keys, clamps V8 memory limit, filters secret config, and sanitizes auth headers", () => {
    const lowMemPkg = makePackage("app-mem-low", {
      runtime: { kind: "node-stdio", entry: "index.mjs", memoryLimitMb: 4 },
    });
    const envLow = buildSandboxedAppEnv({
      pkg: lowMemPkg,
      nonSecretConfig: {
        SAFE_CFG: "ok-val",
        SECRET_CFG: "should-not-pass",
        DATABASE_URL: "postgres://leaked",
        UNDECLARED: "ignored",
      },
      authHeaders: {
        Authorization: "Bearer safe-tok",
        "Bad Header!": "rejected",
        "X-Inject": "ok\r\nEvil: 1",
      },
      isolatedTmpDir: "/tmp/sandbox-1",
      hostBaseEnv: {
        PATH: "/usr/bin",
        HOME: "/home/victim",
        USERPROFILE: "C:\\Users\\victim",
        DATABASE_URL: "postgres://host",
        KEY_ENCRYPTION_KEY: "host-key",
        OPENAI_API_KEY: "sk-host",
        NODE_OPTIONS: "--require /evil.js",
        LD_PRELOAD: "/evil.so",
      },
    });

    expect(envLow.NODE_OPTIONS).toBe("--max-old-space-size=32");
    expect(envLow.HOME).toBeUndefined();
    expect(envLow.USERPROFILE).toBeUndefined();
    expect(envLow.DATABASE_URL).toBeUndefined();
    expect(envLow.KEY_ENCRYPTION_KEY).toBeUndefined();
    expect(envLow.OPENAI_API_KEY).toBeUndefined();
    expect(envLow.LD_PRELOAD).toBeUndefined();
    expect(envLow.SAFE_CFG).toBe("ok-val");
    expect(envLow.SECRET_CFG).toBeUndefined();
    expect(envLow.UNDECLARED).toBeUndefined();
    expect(envLow.TMPDIR).toBe("/tmp/sandbox-1");
    expect(JSON.parse(envLow.CHISABOT_APP_AUTH_HEADERS ?? "{}")).toEqual({
      Authorization: "Bearer safe-tok",
    });

    const highMemPkg = makePackage("app-mem-high", {
      runtime: { kind: "node-stdio", entry: "index.mjs", memoryLimitMb: 9999 },
    });
    const envHigh = buildSandboxedAppEnv({
      pkg: highMemPkg,
      nonSecretConfig: {},
      authHeaders: {},
      isolatedTmpDir: "/tmp/sandbox-2",
      hostBaseEnv: { PATH: "/usr/bin" },
    });
    expect(envHigh.NODE_OPTIONS).toBe("--max-old-space-size=512");
  });
});

describe("plugins/app-sandbox-runner real stdio subprocess isolation and lifecycle", () => {
  let tempRoot = "";

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-sandbox-test-"));
  });

  afterAll(() => {
    if (tempRoot) {
      rmSync(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
      tempRoot = "";
    }
  });

  test("isolates child env, supports paginated & duplicate-cursor guarded listTools, concurrency cap, eviction, restart, and crash cleanup", async () => {
    const snapshots = new Map<string, AppRuntimeAuthorizationSnapshot>();
    const putApp = (
      appId: string,
      opts?: {
        digest?: string;
        authFp?: string;
        listMode?: string;
      },
    ) => {
      const pkg = makePackage(appId, {
        packageDigest: opts?.digest ?? `digest-${appId}-1`,
      });
      snapshots.set(appId, {
        appId,
        digest: opts?.digest ?? `digest-${appId}-1`,
        pkg,
        config: {},
        nonSecretConfig: {
          SAFE_CFG: `cfg-${appId}`,
          LIST_MODE: opts?.listMode ?? "paged",
        },
        authHeaders: { Authorization: `Bearer tok-${opts?.authFp ?? "1"}` },
        authFingerprint: opts?.authFp ?? "fp-1",
      });
    };

    putApp("app-1");
    putApp("app-2");
    putApp("app-dup", { listMode: "dup-cursor" });

    const store = {
      getRuntimeSnapshot: async (appId: string) => {
        const snap = snapshots.get(appId);
        if (!snap) throw new Error(`unknown app ${appId}`);
        return snap;
      },
    } as unknown as AppPackageStore;

    const runner = createAppSandboxRunner({
      store,
      tempRootDir: tempRoot,
      nodeCommand: process.execPath,
      maxActiveSessions: 2,
      maxConcurrentCallsPerApp: 1,
      connectTimeoutMs: 10_000,
      hostBaseEnv: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.Path ? { Path: process.env.Path } : {}),
        ...(process.env.SYSTEMROOT
          ? { SYSTEMROOT: process.env.SYSTEMROOT }
          : {}),
        ...(process.env.SystemRoot
          ? { SystemRoot: process.env.SystemRoot }
          : {}),
        ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
        ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
        HOME: "/host/secret-home",
        USERPROFILE: "C:\\Users\\secret-home",
        DATABASE_URL: "postgres://secret",
        OPENAI_API_KEY: "sk-host-secret",
      },
    });

    try {
      // 1. Real subprocess env verifies host HOME/USERPROFILE are blanked and secrets stripped
      const envCall = await runner.callTool("app-1", "inspect_env", {});
      expect(envCall.isError).toBe(false);
      const envData = JSON.parse(envCall.text) as Record<string, unknown>;
      expect(envData.HOME === "" || envData.HOME === null).toBe(true);
      expect(envData.USERPROFILE === "" || envData.USERPROFILE === null).toBe(
        true,
      );
      expect(envData.DATABASE_URL).toBeNull();
      expect(envData.OPENAI_API_KEY).toBeNull();
      expect(envData.SAFE_CFG).toBe("cfg-app-1");
      expect(envData.SECRET_CFG).toBeNull();
      expect(JSON.parse(String(envData.AUTH_HEADERS))).toEqual({
        Authorization: "Bearer tok-1",
      });
      const firstDiag = runner.getDiagnostics("app-1");
      expect(firstDiag).not.toBeNull();
      const firstRoot = firstDiag?.sessionRoot ?? "";
      expect(existsSync(firstRoot)).toBe(true);

      // 2. Paginated listTools merges multiple pages cleanly
      const listed = await runner.listTools("app-1");
      expect(listed.map((t) => t.name)).toEqual([
        "inspect_env",
        "slow",
        "crash",
      ]);

      // 3. Concurrency cap (maxConcurrentCallsPerApp = 1) rejects concurrent 2nd call
      const slowCall = runner.callTool("app-1", "slow", { ms: 250 });
      await new Promise((resolve) => setTimeout(resolve, 40));
      let capError: unknown;
      try {
        await runner.callTool("app-1", "inspect_env", {});
      } catch (error) {
        capError = error;
      }
      expect(capError).toBeInstanceOf(AppPackageError);
      expect((capError as AppPackageError).status).toBe(409);
      expect((capError as AppPackageError).code).toBe(
        "sandbox_concurrency_limit",
      );
      expect((await slowCall).text).toBe("slow-done");

      // 4. Digest / authFingerprint change restarts subprocess and cleans up old temp dir
      putApp("app-1", { digest: "digest-app-1-2", authFp: "fp-2" });
      const afterRestart = await runner.callTool("app-1", "inspect_env", {});
      const restartEnv = JSON.parse(afterRestart.text) as Record<
        string,
        unknown
      >;
      expect(JSON.parse(String(restartEnv.AUTH_HEADERS))).toEqual({
        Authorization: "Bearer tok-fp-2",
      });
      expect(runner.getRestartCount("app-1")).toBe(1);
      expect(existsSync(firstRoot)).toBe(false);

      // 5. Duplicate pagination cursor is rejected cleanly
      await expect(runner.listTools("app-dup")).rejects.toThrow("重复分页游标");

      // 6. maxActiveSessions (2) evicts oldest idle session when a 3rd app starts
      await runner.callTool("app-2", "inspect_env", {});
      const app1Diag = runner.getDiagnostics("app-1");
      const app1Root = app1Diag?.sessionRoot ?? "";
      putApp("app-3");
      await runner.callTool("app-3", "inspect_env", {});
      // Oldest idle session (app-1) was evicted and its temp dir deleted
      expect(runner.getDiagnostics("app-1")).toBeNull();
      expect(existsSync(app1Root)).toBe(false);

      // 7. Subprocess crash returns safe error notice, clears session, and cleans temp dir
      const app2Root = runner.getDiagnostics("app-2")?.sessionRoot ?? "";
      expect(existsSync(app2Root)).toBe(true);
      const crashed = await runner.callTool("app-2", "crash", {});
      expect(crashed.isError).toBe(true);
      expect(crashed.text).toContain("不要自动重试");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(runner.getDiagnostics("app-2")).toBeNull();
      expect(existsSync(app2Root)).toBe(false);
    } finally {
      await runner.shutdown();
    }
  }, 30_000);
});
