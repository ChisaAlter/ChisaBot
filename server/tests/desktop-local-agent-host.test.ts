/**
 * 桌面本地模式（`desktop-local`）Lazy DSH、单权威本机宿主、工作区显式授权与
 * Runtime 安全/打包回归测试（固化 Slice B3 全部核心契约）。
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { defaultCapabilities } from "../../shared/devices";
import {
  createDshActiveProbe,
  createDshHealthMonitor,
  createDshPassiveInspector,
  dshPassiveViewToHealthCheck,
} from "../src/agents/dsh-health";
import {
  inspectDshInstallation,
  loadDshClientModule,
  loadDshReadinessModule,
  resolveDshSrcDir,
} from "../src/conversations/dsh-module-loader";
import {
  createManagedDshRuntimes,
  DshUnavailableError,
  isSupportedDshNodeVersion,
  parseNodeVersion,
  resolveDshRuntimeEntry,
} from "../src/conversations/managed-runtime";
import { createDeviceHub } from "../src/devices/hub";
import type { DeviceRecord } from "../src/devices/store";
import { createServerAgentHost } from "../src/local-agents/server-host";

const requireCjs = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dir, "../..");

function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T>;
function withTempDir<T>(prefix: string, fn: (dir: string) => T): T;
function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => T | Promise<T>,
): T | Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const cleanup = () => {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {
      // Windows 短暂句柄释放延迟下尽力清理，不遮蔽测试断言结果。
    }
  };
  try {
    const out = fn(dir);
    if (out && typeof (out as Promise<T>).finally === "function") {
      return (out as Promise<T>).finally(cleanup);
    }
    cleanup();
    return out;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function makeLocalDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev_local_1",
    ownerUserId: "u_local",
    name: "本机桌面",
    platform: "win32",
    osVersion: null,
    hostname: "LOCAL-PC",
    arch: "x64",
    clientVersion: "0.1.216",
    capabilities: defaultCapabilities(),
    allowedRoots: [],
    paused: false,
    revoked: false,
    lastSeenAt: null,
    lastIp: null,
    createdAt: new Date().toISOString(),
    botIds: [],
    lastUsedBy: null,
    tokenHash: "hash",
    ...overrides,
  };
}

describe("Lazy DSH runtime entry resolution, Node >=24.9.0 probe & passive/active health", () => {
  test("parses semver and enforces Node >= 24.9.0", () => {
    expect(parseNodeVersion("v24.9.0\n")).toEqual({
      major: 24,
      minor: 9,
      patch: 0,
      version: "v24.9.0",
    });
    expect(isSupportedDshNodeVersion("v24.9.0")).toBe(true);
    expect(isSupportedDshNodeVersion("v24.22.3")).toBe(true);
    expect(isSupportedDshNodeVersion("v25.0.0")).toBe(true);
    expect(isSupportedDshNodeVersion("v24.8.9")).toBe(false);
    expect(isSupportedDshNodeVersion("v22.14.0")).toBe(false);
    expect(isSupportedDshNodeVersion(null)).toBe(false);
    expect(isSupportedDshNodeVersion("not-a-version")).toBe(false);
  });

  test("resolves runtime entry consistently across canonical explicit, staged, and repo layouts and rejects dirs/mismatched baseDir/incomplete installs (B#14 & B2#3)", () => {
    const repoStart = path.join(REPO_ROOT, "runtime", "dsh", "src", "start.mjs");
    // 真实加载器基准目录（仓库布局）下，显式 CHISABOT_DSH_RUNTIME_ENTRY 与默认解析必须一致通过
    expect(
      resolveDshRuntimeEntry({
        environment: { CHISABOT_DSH_RUNTIME_ENTRY: repoStart },
      }),
    ).toBe(repoStart);
    expect(resolveDshRuntimeEntry({ environment: {} })).toBe(repoStart);

    withTempDir("cb-dsh-entry-", (root) => {
      const stageDir = path.join(root, "local-server");
      const stagedSrc = path.join(stageDir, "runtime", "dsh", "src");
      const stagedStart = path.join(stagedSrc, "start.mjs");
      mkdirSync(stagedSrc, { recursive: true });
      writeFileSync(stagedStart, "export {};\n");
      writeFileSync(path.join(stagedSrc, "client.mjs"), "export {};\n");
      writeFileSync(path.join(stagedSrc, "readiness.mjs"), "export {};\n");

      // B2#3：自定义 temp baseDir 未提供 loadModule 时与静态 import 实际基准不一致，必须一致拒绝
      const mismatchNoLoader = inspectDshInstallation({
        baseDir: stageDir,
        environment: {},
      });
      expect(mismatchNoLoader.ok).toBe(false);
      if (!mismatchNoLoader.ok) {
        expect(mismatchNoLoader.reason).toBe("unsupported_explicit_layout");
      }
      expect(
        resolveDshRuntimeEntry({ baseDir: stageDir, environment: {} }),
      ).toBeNull();

      // 提供测试 DI loadModule 时，自定义 baseDir 标准布局被一致接受
      const dummyLoader = async () => ({});
      expect(
        resolveDshRuntimeEntry({
          baseDir: stageDir,
          environment: { CHISABOT_DSH_RUNTIME_ENTRY: stagedStart },
          loadModule: dummyLoader,
        }),
      ).toBe(stagedStart);
      expect(
        resolveDshRuntimeEntry({
          baseDir: stageDir,
          environment: {},
          loadModule: dummyLoader,
        }),
      ).toBe(stagedStart);

      // B2#3：同名目录冒充 readiness.mjs（isFile() 为 false）必须被一致拒绝
      const dirSpoofBase = path.join(root, "dir-spoof-stage");
      const dirSpoofSrc = path.join(dirSpoofBase, "runtime", "dsh", "src");
      mkdirSync(path.join(dirSpoofSrc, "readiness.mjs"), { recursive: true });
      writeFileSync(path.join(dirSpoofSrc, "start.mjs"), "export {};\n");
      writeFileSync(path.join(dirSpoofSrc, "client.mjs"), "export {};\n");
      const spoofResult = inspectDshInstallation({
        baseDir: dirSpoofBase,
        environment: {},
        loadModule: dummyLoader,
      });
      expect(spoofResult.ok).toBe(false);
      if (!spoofResult.ok) {
        expect(spoofResult.reason).toBe("missing_module");
      }

      // 非标准外部目录的 CHISABOT_DSH_RUNTIME_ENTRY 必须被解析器与加载器一致拒绝（杜绝解析通过而加载必炸）
      const nonStandardStart = path.join(root, "custom-dsh", "src", "start.mjs");
      mkdirSync(path.dirname(nonStandardStart), { recursive: true });
      writeFileSync(nonStandardStart, "export {};\n");
      writeFileSync(
        path.join(path.dirname(nonStandardStart), "client.mjs"),
        "export {};\n",
      );
      writeFileSync(
        path.join(path.dirname(nonStandardStart), "readiness.mjs"),
        "export {};\n",
      );
      const nonStandardResult = inspectDshInstallation({
        environment: { CHISABOT_DSH_RUNTIME_ENTRY: nonStandardStart },
      });
      expect(nonStandardResult.ok).toBe(false);
      if (!nonStandardResult.ok) {
        expect(nonStandardResult.reason).toBe("unsupported_explicit_layout");
      }
      expect(
        resolveDshRuntimeEntry({
          environment: { CHISABOT_DSH_RUNTIME_ENTRY: nonStandardStart },
        }),
      ).toBeNull();

      // 缺少 client.mjs / readiness.mjs 的残缺安装必须一致判定不可用
      const incompleteBase = path.join(root, "incomplete-stage");
      const incompleteStart = path.join(
        incompleteBase,
        "runtime",
        "dsh",
        "src",
        "start.mjs",
      );
      mkdirSync(path.dirname(incompleteStart), { recursive: true });
      writeFileSync(incompleteStart, "export {};\n");
      const incompleteResult = inspectDshInstallation({
        baseDir: incompleteBase,
        environment: {},
        loadModule: dummyLoader,
      });
      expect(incompleteResult.ok).toBe(false);
      if (!incompleteResult.ok) {
        expect(incompleteResult.reason).toBe("missing_module");
      }
      expect(
        resolveDshRuntimeEntry({
          baseDir: incompleteBase,
          environment: {},
          loadModule: dummyLoader,
        }),
      ).toBeNull();

      expect(
        resolveDshRuntimeEntry({
          baseDir: path.join(root, "empty-stage"),
          environment: {},
          loadModule: dummyLoader,
        }),
      ).toBeNull();
    });
  });

  test("inspectPassive never spawns Node probe on cold cache; only probe/start checks external Node and caches it (B#13 & B#14)", async () => {
    await withTempDir("cb-dsh-lazy-", async (root) => {
      const stageDir = path.join(root, "local-server");
      const stagedSrc = path.join(stageDir, "runtime", "dsh", "src");
      mkdirSync(stagedSrc, { recursive: true });
      writeFileSync(path.join(stagedSrc, "start.mjs"), "export {};\n");
      writeFileSync(path.join(stagedSrc, "client.mjs"), "export {};\n");
      writeFileSync(path.join(stagedSrc, "readiness.mjs"), "export {};\n");
      const stubLoadModule = async (filePath: string) =>
        filePath.endsWith("client.mjs")
          ? { DshHostClient: () => {}, expandActiveAttempt: () => {} }
          : { inspectDshRuntime: async () => ({ ok: true }) };

      let probeCount = 0;
      let nodeVersion = "v22.12.0";
      const managed = createManagedDshRuntimes({
        root: path.join(root, "dsh-data"),
        gatewayUrl: "http://127.0.0.1:18431/api/internal/dsh-tools",
        baseDir: stageDir,
        environment: {},
        loadModule: stubLoadModule,
        probeNode: async () => {
          probeCount += 1;
          return { version: nodeVersion };
        },
      });

      // 冷缓存被动巡检严禁触发 probeNode / execFile(node, ["-v"])
      const first = await managed.inspectPassive("u1");
      const second = await managed.inspectPassive("u1");
      expect(probeCount).toBe(0);
      expect(first.status).toBe("standby");
      expect(first.running).toBe(false);
      expect(first.nodeVersion).toBeNull();
      expect(first.nodeSupported).toBe(true);
      expect(first.runtimeEntryFound).toBe(true);
      expect(first.checkedAt).toBeNull();
      expect(second.status).toBe("standby");

      // 显式 probe 触发并缓存外部 Node 版本校验；Node < 24.9.0 时立返 core_dsh_unavailable 不拉起子进程
      const active = await managed.probe("u1");
      expect(probeCount).toBe(1);
      expect(active.ok).toBe(false);
      expect(active.status).toBe("unavailable");
      expect(active.code).toBe("core_dsh_unavailable");
      expect(active.nodeSupported).toBe(false);
      expect(active.nodeVersion).toBe("v22.12.0");
      expect(active.running).toBe(false);

      // probe 缓存写入后，被动巡检直接复用内存缓存，仍零次调用 probeNode
      const cachedPassive = await managed.inspectPassive("u1");
      expect(probeCount).toBe(1);
      expect(cachedPassive.status).toBe("unavailable");
      expect(cachedPassive.nodeVersion).toBe("v22.12.0");
      expect(cachedPassive.nodeSupported).toBe(false);

      // targetFor 在不满足 Node >= 24.9.0 时立即抛 DshUnavailableError（不等待 30s）
      const startMs = Date.now();
      let caught: unknown = null;
      try {
        await managed.targetFor("u1");
      } catch (err) {
        caught = err;
      }
      expect(Date.now() - startMs).toBeLessThan(2000);
      expect(caught).toBeInstanceOf(DshUnavailableError);
      expect((caught as DshUnavailableError).code).toBe("core_dsh_unavailable");

      // 当 node === process.execPath 时，被动巡检直接读取 process.versions.node，同样零 spawn
      let sameProcProbeCount = 0;
      const sameProcManaged = createManagedDshRuntimes({
        root: path.join(root, "dsh-data-same"),
        gatewayUrl: "http://127.0.0.1:18431/api/internal/dsh-tools",
        node: process.execPath,
        baseDir: stageDir,
        environment: {},
        loadModule: stubLoadModule,
        probeNode: async () => {
          sameProcProbeCount += 1;
          return { version: "v24.22.3" };
        },
      });
      const sameProcView = await sameProcManaged.inspectPassive("u1");
      expect(sameProcProbeCount).toBe(0);
      expect(sameProcView.nodeVersion).toBe(
        parseNodeVersion(process.versions.node)?.version ?? null,
      );

      // 非标准 CHISABOT_DSH_RUNTIME_ENTRY 在被动巡检、probe 与 targetFor 中保持一致失败，且绝不拉起 Host
      const nonStandardStart = path.join(root, "custom-dsh", "src", "start.mjs");
      mkdirSync(path.dirname(nonStandardStart), { recursive: true });
      writeFileSync(nonStandardStart, "export {};\n");
      writeFileSync(
        path.join(path.dirname(nonStandardStart), "client.mjs"),
        "export {};\n",
      );
      writeFileSync(
        path.join(path.dirname(nonStandardStart), "readiness.mjs"),
        "export {};\n",
      );
      nodeVersion = "v24.22.3";
      const nonStdManaged = createManagedDshRuntimes({
        root: path.join(root, "dsh-data-nonstd"),
        gatewayUrl: "http://127.0.0.1:18431/api/internal/dsh-tools",
        environment: { CHISABOT_DSH_RUNTIME_ENTRY: nonStandardStart },
        probeNode: async () => ({ version: nodeVersion }),
      });
      const nonStdPassive = await nonStdManaged.inspectPassive("u1");
      expect(nonStdPassive.status).toBe("unavailable");
      expect(nonStdPassive.runtimeEntryFound).toBe(false);
      const nonStdProbe = await nonStdManaged.probe("u1");
      expect(nonStdProbe.ok).toBe(false);
      expect(nonStdProbe.code).toBe("core_dsh_unavailable");
      expect(nonStdProbe.running).toBe(false);
      await expect(nonStdManaged.targetFor("u1")).rejects.toThrow(
        DshUnavailableError,
      );
    });
  });

  test("dsh-health strictly separates passive ops/settings inspection from active probe", async () => {
    let activeInvocations = 0;
    const standbyView = {
      status: "standby" as const,
      nodeVersion: "v24.22.3",
      nodeSupported: true,
      runtimeEntryFound: true,
      running: false,
      checkedAt: new Date().toISOString(),
    };
    const monitor = createDshHealthMonitor({
      managed: {
        inspectPassive: async () => standbyView,
        probe: async () => {
          activeInvocations += 1;
          return {
            ...standbyView,
            ok: true,
            status: "ready" as const,
            running: true,
            version: "0.2.2-rc.1",
            protocol: 1,
          };
        },
      },
    });

    const passive = await monitor.inspectPassive("u1");
    expect(passive.status).toBe("standby");
    expect(activeInvocations).toBe(0);

    const ops = await monitor.opsHealthCheck("u1");
    expect(ops.ok).toBe(true);
    expect(ops.status).toBe("standby");
    expect(activeInvocations).toBe(0);

    const probed = await monitor.probeActive("u1");
    expect(probed.status).toBe("ready");
    expect(probed.running).toBe(true);
    expect(activeInvocations).toBe(1);

    expect(
      dshPassiveViewToHealthCheck({
        ...standbyView,
        status: "unavailable",
        nodeSupported: false,
        error: "需要 Node >= 24.9.0",
      }).ok,
    ).toBe(false);
    expect((await createDshPassiveInspector({})(undefined)).status).toBe(
      "unavailable",
    );
    expect((await createDshActiveProbe({})("u1")).status).toBe("unavailable");
  });
});

describe("single authoritative local host & explicit workspace roots", () => {
  test("createServerAgentHost returns null when runtime loader is unavailable (no fake online host)", () => {
    expect(
      createServerAgentHost({
        onMessage: () => {},
        loadRuntime: () => null,
      }),
    ).toBeNull();
  });

  test("desktop-local hub never silently persists hello.suggestedRoots, preserving approved roots", async () => {
    let desktopSeedCalls = 0;
    const freshLocal = makeLocalDevice({ allowedRoots: [] });
    const desktopHub = createDeviceHub({
      desktopLocal: true,
      store: {
        get: async () => freshLocal,
        touch: async () => {},
        update: async () => freshLocal,
        audit: async () => "a1",
        finishAudit: async () => {},
        seedRoots: async () => {
          desktopSeedCalls += 1;
          return true;
        },
      },
    });
    const conn = desktopHub.attach(freshLocal, { send() {}, close() {} }, null);
    await conn.onMessage(
      JSON.stringify({
        type: "hello",
        suggestedRoots: [
          "C:\\Users\\alice\\Desktop",
          "C:\\Users\\alice\\Documents",
          "C:\\Users\\alice\\Downloads",
        ],
        clientVersion: "0.1.216",
      }),
    );
    expect(desktopSeedCalls).toBe(0);
    expect(freshLocal.allowedRoots).toEqual([]);

    // 通过 CHISABOT_DESKTOP_LOCAL 环境变量同样自动禁止静默扩权
    const envDesktopHub = createDeviceHub({
      environment: { CHISABOT_DESKTOP_LOCAL: "true" },
      store: {
        get: async () => freshLocal,
        touch: async () => {},
        update: async () => freshLocal,
        audit: async () => "a2",
        finishAudit: async () => {},
        seedRoots: async () => {
          desktopSeedCalls += 1;
          return true;
        },
      },
    });
    const envConn = envDesktopHub.attach(
      freshLocal,
      { send() {}, close() {} },
      null,
    );
    await envConn.onMessage(
      JSON.stringify({
        type: "hello",
        suggestedRoots: ["C:\\Users\\alice\\Desktop"],
        clientVersion: "0.1.216",
      }),
    );
    expect(desktopSeedCalls).toBe(0);

    // 已有用户显式批准目录完整保留
    const approvedLocal = makeLocalDevice({
      allowedRoots: ["C:\\Work\\ApprovedRepo"],
    });
    const approvedHub = createDeviceHub({
      desktopLocal: true,
      store: {
        get: async () => approvedLocal,
        touch: async () => {},
        update: async () => approvedLocal,
        audit: async () => "a3",
        finishAudit: async () => {},
        seedRoots: async () => {
          desktopSeedCalls += 1;
          return true;
        },
      },
    });
    const approvedConn = approvedHub.attach(
      approvedLocal,
      { send() {}, close() {} },
      null,
    );
    await approvedConn.onMessage(
      JSON.stringify({
        type: "hello",
        suggestedRoots: ["C:\\Users\\alice\\Desktop"],
        clientVersion: "0.1.216",
      }),
    );
    expect(desktopSeedCalls).toBe(0);
    expect(approvedLocal.allowedRoots).toEqual(["C:\\Work\\ApprovedRepo"]);

    // 非 desktop-local 模式保持原有 seedRoots 行为
    let serverSeedCalls = 0;
    const remotePc = makeLocalDevice({ id: "dev_remote", allowedRoots: [] });
    const serverHub = createDeviceHub({
      desktopLocal: false,
      store: {
        get: async () => remotePc,
        touch: async () => {},
        update: async () => remotePc,
        audit: async () => "a4",
        finishAudit: async () => {},
        seedRoots: async () => {
          serverSeedCalls += 1;
          return true;
        },
      },
    });
    const remoteConn = serverHub.attach(
      remotePc,
      { send() {}, close() {} },
      null,
    );
    await remoteConn.onMessage(
      JSON.stringify({
        type: "hello",
        suggestedRoots: ["C:\\Users\\alice\\Desktop"],
        clientVersion: "0.1.216",
      }),
    );
    expect(serverSeedCalls).toBe(1);
  });
});

describe("PC runtime security hardening, local-server manager & DSH staging", () => {
  test("acp-client blocks empty/pathless locations in workspace profile and honors strictResume: true", async () => {
    const { runAcpSession } = requireCjs(
      "../../pc/src/agent-runtime/acp-client.js",
    ) as {
      runAcpSession: (opts: Record<string, unknown>) => Promise<{
        exitCode: number;
        summary: string;
        isError: boolean;
        resumeFailed?: boolean;
        promptSubmitted?: boolean;
        stderrTail: string;
        sessionId: string | null;
      }>;
    };

    await withTempDir("cb-acp-sec-", async (root) => {
      const workdir = path.join(root, "ws");
      mkdirSync(path.join(workdir, "src"), { recursive: true });
      writeFileSync(
        path.join(workdir, "src", "app.js"),
        "export const x = 1;\n",
      );

      const fakeAcp = path.join(root, "fake-acp.cjs");
      writeFileSync(
        fakeAcp,
        `
const readline = require("node:readline");
const mode = process.env.FAKE_ACP_MODE || "perm";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let reqId = 100;
const pending = new Map();
function askClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "fake-acp", version: "1.0" } } });
  }
  if (msg.method === "session/load" || msg.method === "thread/resume") {
    return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session expired" } });
  }
  if (msg.method === "session/new") {
    if (mode === "strict_resume") process.stderr.write("UNEXPECTED_SESSION_NEW\\n");
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-new-1" } });
  }
  if (msg.method === "session/prompt") {
    if (mode === "strict_resume") process.stderr.write("UNEXPECTED_SESSION_PROMPT\\n");
    if (mode === "perm") {
      const r1 = await askClient("session/request_permission", {
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: { title: "empty-locations", kind: "edit", locations: [] },
      });
      const r2 = await askClient("session/request_permission", {
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: { title: "missing-path", kind: "edit", locations: [{}] },
      });
      const r3 = await askClient("session/request_permission", {
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: { title: "valid-in-scope", kind: "edit", locations: [{ path: "src/app.js" }] },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify([r1.outcome.optionId, r2.outcome.optionId, r3.outcome.optionId]) },
          },
        },
      });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      );

      const nodeExec = process.platform === "win32" ? "node.exe" : "node";
      const approvalTitles: string[] = [];
      const permRes = await runAcpSession({
        file: nodeExec,
        args: [fakeAcp],
        env: { ...process.env, FAKE_ACP_MODE: "perm" },
        workdir,
        roots: [workdir],
        profile: "workspace",
        prompt: "verify locations",
        approve: async (_op: string, title: string) => {
          approvalTitles.push(title);
          return false;
        },
        emit: () => {},
      });
      expect(permRes.exitCode).toBe(0);
      expect(permRes.promptSubmitted).toBe(true);
      expect(approvalTitles).toEqual(["empty-locations", "missing-path"]);
      expect(JSON.parse(permRes.summary)).toEqual(["deny", "deny", "allow"]);

      const strictEvents: Array<{
        kind: string;
        text: string;
        meta?: Record<string, unknown>;
      }> = [];
      const strictRes = await runAcpSession({
        file: nodeExec,
        args: [fakeAcp],
        env: { ...process.env, FAKE_ACP_MODE: "strict_resume" },
        workdir,
        roots: [workdir],
        profile: "workspace",
        prompt: "incremental follow-up",
        resumeSessionId: "sess-missing-42",
        strictResume: true,
        emit: (
          kind: string,
          text: string,
          _step?: string,
          meta?: Record<string, unknown>,
        ) => {
          strictEvents.push({ kind, text, meta });
        },
      });
      expect(strictRes.exitCode).toBe(1);
      expect(strictRes.isError).toBe(true);
      expect(strictRes.resumeFailed).toBe(true);
      expect(strictRes.promptSubmitted).toBe(false);
      expect(strictRes.sessionId).toBeNull();
      expect(strictRes.stderrTail).not.toContain("UNEXPECTED_SESSION_NEW");
      expect(strictRes.stderrTail).not.toContain("UNEXPECTED_SESSION_PROMPT");
      const resumeEvt = strictEvents.find(
        (e) => e.kind === "session_resume_failed",
      );
      expect(resumeEvt).toBeDefined();
      expect(resumeEvt?.meta?.promptSubmitted).toBe(false);
      expect(JSON.parse(resumeEvt?.text ?? "{}").promptSubmitted).toBe(false);
    });
  });

  test("local-server manager sets CHISABOT_DSH_ROOT and persists high-entropy local encryption key over IPC", async () => {
    const { createLocalServerManager, ensureLocalKeyEncryptionKey } =
      requireCjs("../../pc/src/local-server/manager.js") as {
        createLocalServerManager: (opts: Record<string, unknown>) => {
          start: () => Promise<{ port: number }>;
          stop: () => Promise<void>;
        };
        ensureLocalKeyEncryptionKey: (keyPath: string) => Promise<string>;
      };

    await withTempDir("cb-lsm-b3-", async (root) => {
      const userDataDir = path.join(root, "userData");
      const devRoot = path.join(root, "repo", "pc");
      const stageDir = path.join(devRoot, "build-stage", "local-server");
      mkdirSync(path.join(stageDir, "drizzle"), { recursive: true });
      mkdirSync(path.join(stageDir, "examples", "zh-CN"), { recursive: true });
      mkdirSync(path.join(stageDir, "runtime", "dsh", "src"), {
        recursive: true,
      });
      writeFileSync(path.join(stageDir, "server.mjs"), "// fake\n");
      writeFileSync(
        path.join(stageDir, "runtime", "dsh", "src", "start.mjs"),
        "// fake dsh\n",
      );

      const deliveredKeys: string[] = [];
      const capturedEnvs: Array<Record<string, string | undefined>> = [];

      const mgr = createLocalServerManager({
        userDataDir,
        devRoot,
        preferredPort: 19651,
        portRangeEnd: 19660,
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: (
          _entry: string,
          _args: string[],
          opts: { env: Record<string, string | undefined> },
        ) => {
          capturedEnvs.push(opts.env);
          const child = new EventEmitter() as EventEmitter & {
            pid: number;
            exitCode: number | null;
            killed: boolean;
            connected: boolean;
            stdout: PassThrough;
            stderr: PassThrough;
            send: (msg: Record<string, unknown>) => boolean;
            kill: () => boolean;
          };
          child.pid = 7777;
          child.exitCode = null;
          child.killed = false;
          child.connected = true;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.send = (msg) => {
            if (msg.type === "init") {
              deliveredKeys.push(String(msg.keyEncryptionKey ?? ""));
              queueMicrotask(() =>
                child.emit("message", {
                  type: "ready",
                  port: Number(opts.env.PORT),
                  version: "0.1.216",
                }),
              );
            }
            if (msg.type === "shutdown") {
              child.exitCode = 0;
              child.connected = false;
              queueMicrotask(() => child.emit("exit", 0, null));
            }
            return true;
          };
          child.kill = () => true;
          return child;
        },
      });

      await mgr.start();
      await mgr.stop();
      await mgr.start();
      await mgr.stop();

      expect(deliveredKeys).toHaveLength(2);
      expect(deliveredKeys[0]).toBe(deliveredKeys[1]);
      expect(Buffer.from(deliveredKeys[0] ?? "", "base64").length).toBe(32);

      const keyFile = path.join(
        userDataDir,
        "local-server",
        "key-encryption.key",
      );
      expect(existsSync(keyFile)).toBe(true);
      expect(await ensureLocalKeyEncryptionKey(keyFile)).toBe(deliveredKeys[0]);

      const env0 = capturedEnvs[0] ?? {};
      expect(env0.CHISABOT_DSH_ROOT).toBe(
        path.join(userDataDir, "local-server", "dsh"),
      );
      expect(env0.CHISABOT_DSH_RUNTIME_ENTRY).toBe(
        path.join(stageDir, "runtime", "dsh", "src", "start.mjs"),
      );
      expect(env0.KEY_ENCRYPTION_KEY).toBeUndefined();
      expect(env0.CHISABOT_KEY_ENCRYPTION_KEY).toBeUndefined();
      expect(JSON.stringify(env0)).not.toContain(deliveredKeys[0] ?? "___");
    });
  });

  test("stage-local-server stages runtime/dsh cleanly and pc/package.json maps extraResources", () => {
    const { stageLocalServer, verifyLocalServerDir } = requireCjs(
      "../../pc/scripts/stage-local-server.js",
    ) as {
      stageLocalServer: (opts: Record<string, unknown>) => {
        meta: { dshRuntime?: { dshVersion?: string } };
      };
      verifyLocalServerDir: (
        dir: string,
        opts?: { requireDshRuntime?: boolean },
      ) => { hasDshRuntime: boolean; dshVersion?: string };
    };

    withTempDir("cb-stage-dsh-", (root) => {
      const repo = path.join(root, "repo");
      const entry = path.join(repo, "server", "src", "desktop-entry.ts");
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "export {};\n");
      mkdirSync(path.join(repo, "server", "drizzle", "meta"), {
        recursive: true,
      });
      writeFileSync(
        path.join(repo, "server", "drizzle", "meta", "_journal.json"),
        JSON.stringify({ entries: [] }),
      );
      writeFileSync(
        path.join(repo, "server", "drizzle", "0000_init.sql"),
        "SELECT 1;\n",
      );
      mkdirSync(path.join(repo, "examples", "zh-CN"), { recursive: true });
      writeFileSync(
        path.join(repo, "examples", "zh-CN", "agents.yaml"),
        "agents: []\n",
      );
      mkdirSync(path.join(repo, "deploy"), { recursive: true });
      writeFileSync(
        path.join(repo, "deploy", "vps-bootstrap.sh"),
        "#!/bin/sh\n",
      );

      const pgliteDir = path.join(
        repo,
        "node_modules",
        "@electric-sql",
        "pglite",
      );
      mkdirSync(path.join(pgliteDir, "dist"), { recursive: true });
      writeFileSync(
        path.join(pgliteDir, "package.json"),
        JSON.stringify({ name: "@electric-sql/pglite", version: "0.6.1" }),
      );
      writeFileSync(path.join(pgliteDir, "dist", "pglite.wasm"), "w");
      writeFileSync(path.join(pgliteDir, "dist", "pglite.data"), "d");

      const vecDir = path.join(
        repo,
        "node_modules",
        "@electric-sql",
        "pglite-pgvector",
      );
      mkdirSync(path.join(vecDir, "dist"), { recursive: true });
      writeFileSync(
        path.join(vecDir, "package.json"),
        JSON.stringify({
          name: "@electric-sql/pglite-pgvector",
          version: "0.1.1",
        }),
      );
      writeFileSync(path.join(vecDir, "dist", "vector.tar.gz"), "v");

      const cssDir = path.join(repo, "node_modules", "css-tree");
      mkdirSync(path.join(cssDir, "data"), { recursive: true });
      writeFileSync(
        path.join(cssDir, "package.json"),
        JSON.stringify({
          name: "css-tree",
          version: "3.2.1",
          dependencies: { "mdn-data": "2.27.1" },
        }),
      );
      writeFileSync(path.join(cssDir, "data", "patch.json"), "{}");
      const mdnDir = path.join(repo, "node_modules", "mdn-data");
      mkdirSync(mdnDir, { recursive: true });
      writeFileSync(
        path.join(mdnDir, "package.json"),
        JSON.stringify({ name: "mdn-data", version: "2.27.1" }),
      );

      const dshDir = path.join(repo, "runtime", "dsh");
      mkdirSync(path.join(dshDir, "src"), { recursive: true });
      writeFileSync(
        path.join(dshDir, "src", "start.mjs"),
        "console.log('dsh');\n",
      );
      writeFileSync(
        path.join(dshDir, "package.json"),
        JSON.stringify({
          name: "@chisabot/dsh-runtime",
          version: "0.1.152",
          dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
          devDependencies: { typescript: "5.9.3" },
        }),
      );
      writeFileSync(
        path.join(dshDir, "package-lock.json"),
        JSON.stringify({
          packages: {
            "node_modules/@deepseek-ai/dsh": { version: "0.2.2-rc.1" },
            "node_modules/typescript": { version: "5.9.3", dev: true },
          },
        }),
      );
      mkdirSync(path.join(dshDir, "node_modules", "@deepseek-ai", "dsh"), {
        recursive: true,
      });
      writeFileSync(
        path.join(
          dshDir,
          "node_modules",
          "@deepseek-ai",
          "dsh",
          "package.json",
        ),
        JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }),
      );
      mkdirSync(path.join(dshDir, "node_modules", "typescript"), {
        recursive: true,
      });
      writeFileSync(
        path.join(dshDir, "node_modules", "typescript", "package.json"),
        JSON.stringify({ name: "typescript", version: "5.9.3" }),
      );

      const targetDir = path.join(root, "stage", "local-server");
      const staged = stageLocalServer({
        repoRoot: repo,
        entryPath: entry,
        targetDir,
        version: "0.1.216",
        includeDshRuntime: true,
        buildImpl: ({ outfile }: { outfile: string }) =>
          writeFileSync(outfile, "export {};\n"),
      });
      expect(staged.meta.dshRuntime?.dshVersion).toBe("0.2.2-rc.1");
      expect(
        existsSync(path.join(targetDir, "runtime", "dsh", "src", "start.mjs")),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            targetDir,
            "runtime",
            "dsh",
            "node_modules",
            "@deepseek-ai",
            "dsh",
            "package.json",
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(targetDir, "runtime", "dsh", "node_modules", "typescript"),
        ),
      ).toBe(false);

      const verified = verifyLocalServerDir(targetDir, {
        requireDshRuntime: true,
      });
      expect(verified.hasDshRuntime).toBe(true);
      expect(verified.dshVersion).toBe("0.2.2-rc.1");

      rmSync(path.join(targetDir, "runtime", "dsh", "src", "start.mjs"));
      expect(() =>
        verifyLocalServerDir(targetDir, { requireDshRuntime: true }),
      ).toThrow(/start\.mjs/);
    });

    // 校验 pc/package.json extraResources 显式映射 runtime/dsh/node_modules
    const pcPkg = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "pc", "package.json"), "utf8"),
    ) as { build?: { extraResources?: Array<{ from?: string; to?: string }> } };
    const extra = pcPkg.build?.extraResources ?? [];
    expect(
      extra.some(
        (item) =>
          item.from === "build-stage/local-server/runtime/dsh/node_modules" &&
          item.to === "local-server/runtime/dsh/node_modules",
      ),
    ).toBe(true);

    // B#1 & B2#1：校验 release.yml 与 build-pc-mac 按目标 OS/Arch 组装并验包 DSH 原生依赖（绝不跨 OS 复用 Linux koffi）
    const releaseYml = readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const localServerJobMatch =
      /local-server-bundle:[\s\S]*?(?=\n {2}pc:)/.exec(releaseYml);
    expect(localServerJobMatch).not.toBeNull();
    const localServerJob = localServerJobMatch?.[0] ?? "";
    expect(localServerJob).toMatch(/node-version:\s*24\b/);
    const dshInstallIdx = localServerJob.indexOf(
      "npm --prefix runtime/dsh ci --omit=dev",
    );
    const stageIdx = localServerJob.indexOf(
      "node pc/scripts/stage-local-server.js",
    );
    expect(dshInstallIdx).toBeGreaterThan(-1);
    expect(stageIdx).toBeGreaterThan(dshInstallIdx);

    const winPcJobMatch = /\n {2}pc:[\s\S]*?(?=\n {2}# macOS|\n {2}pc-mac:)/.exec(
      releaseYml,
    );
    expect(winPcJobMatch).not.toBeNull();
    const winPcJob = winPcJobMatch?.[0] ?? "";
    expect(winPcJob).toMatch(/node-version:\s*24\b/);
    expect(winPcJob).toContain("--os=win32 --cpu=x64");
    expect(winPcJob).toContain(
      "--stage-dsh-only --target build-stage/local-server --target-platform win32 --target-arch x64",
    );
    expect(winPcJob).toContain(
      "--verify-dir dist/win-unpacked/resources/local-server --target-platform win32 --target-arch x64",
    );

    const macActionYml = readFileSync(
      path.join(REPO_ROOT, ".github", "actions", "build-pc-mac", "action.yml"),
      "utf8",
    );
    expect(macActionYml).toMatch(/node-version:\s*24\b/);
    expect(macActionYml).toContain("--os=darwin --cpu=arm64");
    expect(macActionYml).toContain("--os=darwin --cpu=x64");
    expect(macActionYml).toContain("--stage-dsh-only");
    expect(macActionYml).toContain("--merge-dsh-native");
    expect(macActionYml).toContain("--target-platform darwin --target-arch arm64");
    expect(macActionYml).toContain("--target-platform darwin --target-arch x64");

    // 校验 verifyLocalServerDir 严格拦截跨 OS 缺失目标原生可选依赖（koffi）
    const {
      verifyLocalServerDir: verifyTargetDeps,
      stageDshRuntimeOnly,
      buildWinCmdInvocation,
    } = requireCjs("../../pc/scripts/stage-local-server.js") as {
      verifyLocalServerDir: (
        dir: string,
        opts?: {
          requireDshRuntime?: boolean;
          targetPlatform?: string;
          targetArch?: string;
        },
      ) => { hasDshRuntime: boolean };
      stageDshRuntimeOnly: (opts: Record<string, unknown>) => {
        hasDshRuntime: boolean;
      };
      buildWinCmdInvocation: (
        file: string,
        args: string[],
      ) => { file: string; args: string[]; windowsVerbatimArguments: boolean };
    };
    withTempDir("cb-stage-native-", (root) => {
      const repo = path.join(root, "repo");
      const target = path.join(root, "stage", "local-server");
      mkdirSync(path.join(target, "node_modules", "@electric-sql", "pglite", "dist"), {
        recursive: true,
      });
      writeFileSync(path.join(target, "server.mjs"), "export {};\n");
      writeFileSync(
        path.join(target, "chisabot-local-server-meta.json"),
        JSON.stringify({ version: "0.1.216", dshRuntime: { dshVersion: "0.2.2-rc.1" } }),
      );
      writeFileSync(
        path.join(target, "node_modules", "@electric-sql", "pglite", "dist", "pglite.wasm"),
        "w",
      );
      writeFileSync(
        path.join(target, "node_modules", "@electric-sql", "pglite", "dist", "pglite.data"),
        "d",
      );
      mkdirSync(path.join(target, "node_modules", "@electric-sql", "pglite-pgvector", "dist"), {
        recursive: true,
      });
      writeFileSync(
        path.join(
          target,
          "node_modules",
          "@electric-sql",
          "pglite-pgvector",
          "dist",
          "vector.tar.gz",
        ),
        "v",
      );
      mkdirSync(path.join(target, "node_modules", "css-tree", "data"), { recursive: true });
      writeFileSync(
        path.join(target, "node_modules", "css-tree", "package.json"),
        JSON.stringify({ name: "css-tree", version: "3.2.1" }),
      );
      writeFileSync(
        path.join(target, "node_modules", "css-tree", "data", "patch.json"),
        "{}",
      );
      mkdirSync(path.join(target, "node_modules", "mdn-data"), { recursive: true });
      writeFileSync(path.join(target, "node_modules", "mdn-data", "package.json"), "{}");
      mkdirSync(path.join(target, "drizzle", "meta"), { recursive: true });
      writeFileSync(path.join(target, "drizzle", "meta", "_journal.json"), "{}");
      writeFileSync(path.join(target, "drizzle", "0000.sql"), "SELECT 1;");
      mkdirSync(path.join(target, "examples", "zh-CN"), { recursive: true });
      writeFileSync(path.join(target, "examples", "zh-CN", "agents.yaml"), "agents: []");
      mkdirSync(path.join(target, "deploy"), { recursive: true });
      writeFileSync(path.join(target, "deploy", "vps-bootstrap.sh"), "#!/bin/sh\n");

      const dshSrc = path.join(repo, "runtime", "dsh");
      mkdirSync(path.join(dshSrc, "src"), { recursive: true });
      writeFileSync(path.join(dshSrc, "src", "start.mjs"), "export {};\n");
      writeFileSync(
        path.join(dshSrc, "package.json"),
        JSON.stringify({
          name: "@chisabot/dsh-runtime",
          version: "0.1.152",
          dependencies: { "@deepseek-ai/dsh": "0.2.2-rc.1" },
        }),
      );
      mkdirSync(path.join(dshSrc, "node_modules", "@deepseek-ai", "dsh"), {
        recursive: true,
      });
      writeFileSync(
        path.join(dshSrc, "node_modules", "@deepseek-ai", "dsh", "package.json"),
        "{}",
      );
      mkdirSync(path.join(dshSrc, "node_modules", "koffi"), { recursive: true });
      writeFileSync(
        path.join(dshSrc, "node_modules", "koffi", "package.json"),
        JSON.stringify({
          name: "koffi",
          optionalDependencies: {
            "@koromix/koffi-linux-x64": "3.1.1",
            "@koromix/koffi-win32-x64": "3.1.1",
            "@koromix/koffi-darwin-arm64": "3.1.1",
            "@koromix/koffi-darwin-x64": "3.1.1",
          },
        }),
      );
      mkdirSync(path.join(dshSrc, "node_modules", "@koromix", "koffi-linux-x64"), {
        recursive: true,
      });
      writeFileSync(
        path.join(dshSrc, "node_modules", "@koromix", "koffi-linux-x64", "package.json"),
        "{}",
      );

      // 仅含 linux-x64 原生包时，linux 校验通过，win32-x64 必须失败
      stageDshRuntimeOnly({
        repoRoot: repo,
        targetDir: target,
        targetPlatform: "linux",
        targetArch: "x64",
      });
      expect(() =>
        verifyTargetDeps(target, {
          requireDshRuntime: true,
          targetPlatform: "win32",
          targetArch: "x64",
        }),
      ).toThrow(/@koromix\/koffi-win32-x64/);

      // 叠加合并 win32-x64 原生包后，两目标均通过
      mkdirSync(path.join(dshSrc, "node_modules", "@koromix", "koffi-win32-x64"), {
        recursive: true,
      });
      writeFileSync(
        path.join(dshSrc, "node_modules", "@koromix", "koffi-win32-x64", "package.json"),
        "{}",
      );
      stageDshRuntimeOnly({
        repoRoot: repo,
        targetDir: target,
        targetPlatform: "win32",
        targetArch: "x64",
        mergeNativeOnly: true,
      });
      expect(
        verifyTargetDeps(target, {
          requireDshRuntime: true,
          targetPlatform: "win32",
          targetArch: "x64",
        }).hasDshRuntime,
      ).toBe(true);

      // B2#7：Windows .cmd shim 与参数同时含空格时，外层双引号 + windowsVerbatimArguments 正确执行
      const cmdSpec = buildWinCmdInvocation(
        "C:\\Program Files\\npm\\bun.cmd",
        ["build", "C:\\My Worktree\\desktop-entry.ts"],
      );
      expect(cmdSpec.windowsVerbatimArguments).toBe(true);
      expect(cmdSpec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(cmdSpec.args[3]?.startsWith('"')).toBe(true);
      expect(cmdSpec.args[3]?.endsWith('"')).toBe(true);
      if (process.platform === "win32") {
        const shimDir = path.join(root, "dir with spaces");
        const argPath = path.join(root, "work tree", "target file.txt");
        const outPath = path.join(root, "out (1)", "server.mjs");
        mkdirSync(shimDir, { recursive: true });
        const echoJs = path.join(shimDir, "echo-argv.js");
        const shim = path.join(shimDir, "bun shim.cmd");
        writeFileSync(
          echoJs,
          "console.log(JSON.stringify(process.argv.slice(2)));\n",
        );
        writeFileSync(
          shim,
          `@echo off\r\n"${process.execPath}" "%~dp0echo-argv.js" %*\r\n`,
        );
        const expectedArgv = ["build", argPath, "--outfile", outPath];
        const realInv = buildWinCmdInvocation(shim, expectedArgv);
        const out = execFileSync(realInv.file, realInv.args, {
          encoding: "utf8",
          windowsHide: true,
          windowsVerbatimArguments: realInv.windowsVerbatimArguments,
        });
        expect(JSON.parse(out.trim())).toEqual(expectedArgv);
      }
    });
  });

  test("CLI agent path keeps promptSubmitted: true across non-zero exit and timeout/abort with valid external resume ID (B#5 & B2#2)", async () => {
    const { createAgentRuntime } = requireCjs(
      "../../pc/src/agent-runtime/index.js",
    ) as {
      createAgentRuntime: (opts: {
        send: (msg: Record<string, unknown>) => boolean;
      }) => {
        handle: (msg: Record<string, unknown>) => boolean;
        stopAll: () => void;
      };
    };

    await withTempDir("cb-cli-b5-", async (root) => {
      const workdir = path.join(root, "ws");
      mkdirSync(workdir, { recursive: true });
      const argsLog = path.join(root, "argv.json");
      const fakeCliScript = path.join(root, "fake-claude.cjs");
      writeFileSync(
        fakeCliScript,
        `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nif (process.env.FAKE_HANG === "1") { setTimeout(() => process.exit(0), 60000); } else { process.stderr.write("API error: conversation expired before first chunk\\n"); process.exit(1); }\n`,
      );
      const isWin = process.platform === "win32";
      const fakeClaudeBin = path.join(
        root,
        isWin ? "fake-claude.cmd" : "fake-claude",
      );
      writeFileSync(
        fakeClaudeBin,
        isWin
          ? `@echo off\r\n"${process.execPath}" "${fakeCliScript}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" "$@"\n`,
        { mode: 0o755 },
      );
      const sent: Array<Record<string, unknown>> = [];
      const runtime = createAgentRuntime({
        send: (m) => {
          sent.push(m);
          return true;
        },
      });
      try {
        // 1. 使用真实合法外部会话 ID（不以 sess- 开头），验证确实传入 --resume 且非零退出报 promptSubmitted: true
        runtime.handle({
          type: "agent_run",
          taskId: "task-cli-b5-1",
          agent: "custom",
          prompt: "follow-up prompt",
          cwd: workdir,
          profile: "workspace",
          isolation: "none",
          network: false,
          roots: [workdir],
          skipPermissions: false,
          builtinModel: { kind: "server" },
          containerImage: "x",
          timeoutMs: 15_000,
          sessionId: "claude-thread-99",
          strictResume: true,
          instance: {
            id: "inst-claude-cli",
            slug: "claude-cli",
            name: "Claude CLI",
            driver: "claude",
            config: {
              commandPath: fakeClaudeBin,
              extraArgs: [],
              stdinPrompt: true,
            },
            env: {},
          },
        });
        const deadline = Date.now() + 10_000;
        while (
          !sent.some(
            (m) => m.type === "agent_done" && m.taskId === "task-cli-b5-1",
          ) &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 30));
        }
        const done = sent.find(
          (m) => m.type === "agent_done" && m.taskId === "task-cli-b5-1",
        );
        expect(done).toBeDefined();
        expect(done?.ok).toBe(false);
        expect(done?.promptSubmitted).toBe(true);
        expect(done?.resumeFailed).toBeUndefined();
        expect(
          sent.some(
            (m) =>
              m.type === "agent_event" && m.kind === "session_resume_failed",
          ),
        ).toBe(false);
        const passedArgs = JSON.parse(readFileSync(argsLog, "utf8")) as string[];
        expect(passedArgs).toContain("--resume");
        expect(passedArgs).toContain("claude-thread-99");

        // 2. B2#2：CLI 启动后超时/abort 走异常分支时，agent_done 仍须保留 promptSubmitted: true
        runtime.handle({
          type: "agent_run",
          taskId: "task-cli-b5-timeout",
          agent: "custom",
          prompt: "timeout prompt",
          cwd: workdir,
          profile: "workspace",
          isolation: "none",
          network: false,
          roots: [workdir],
          skipPermissions: false,
          builtinModel: { kind: "server" },
          containerImage: "x",
          timeoutMs: 250,
          sessionId: "claude-thread-99",
          strictResume: true,
          instance: {
            id: "inst-claude-cli",
            slug: "claude-cli",
            name: "Claude CLI",
            driver: "claude",
            config: {
              commandPath: fakeClaudeBin,
              extraArgs: [],
              stdinPrompt: true,
            },
            env: { FAKE_HANG: "1" },
          },
        });
        const deadline2 = Date.now() + 10_000;
        while (
          !sent.some(
            (m) => m.type === "agent_done" && m.taskId === "task-cli-b5-timeout",
          ) &&
          Date.now() < deadline2
        ) {
          await new Promise((r) => setTimeout(r, 30));
        }
        const timedOutDone = sent.find(
          (m) => m.type === "agent_done" && m.taskId === "task-cli-b5-timeout",
        );
        expect(timedOutDone).toBeDefined();
        expect(timedOutDone?.ok).toBe(false);
        expect(timedOutDone?.promptSubmitted).toBe(true);
      } finally {
        runtime.stopAll();
      }
    });
  });

  test("formal desktop entry fails closed on unreadable legacy enc, atomically migrates & cleans async config, blocks parent junctions, and strips mixed-case secret env (B#16, B2#4-6, PRE#8)", async () => {
    const { createConfig } = requireCjs("../../pc/src/config.js") as {
      createConfig: (opts: Record<string, unknown>) => {
        getOrCreateLocalMasterKey: () => string;
        inspectLegacyLocalMasterKey: () => {
          status: string;
          key: string | null;
          error?: string;
        };
        readLegacyLocalMasterKey: () => string | null;
        clearLegacyLocalMasterKey: (opts?: { expectedKey?: string }) => boolean;
        clearLegacyLocalMasterKeyAsync: (opts?: {
          expectedKey?: string;
        }) => Promise<boolean>;
      };
    };
    const { ensureLocalKeyEncryptionKey, createLocalServerManager } =
      requireCjs("../../pc/src/local-server/manager.js") as {
        ensureLocalKeyEncryptionKey: (
          keyPath: string,
          opts?: Record<string, unknown>,
        ) => Promise<string>;
        createLocalServerManager: (opts: Record<string, unknown>) => {
          start: () => Promise<{ port: number }>;
          stop: () => Promise<void>;
        };
      };

    // 校验正式入口 pc/src/main.js 使用 inspectLegacyLocalMasterKey + clearLegacyLocalMasterKeyAsync
    const mainSrc = readFileSync(
      path.join(REPO_ROOT, "pc", "src", "main.js"),
      "utf8",
    );
    const localMgrBlock =
      /function ensureLocalServerManager\(\)[\s\S]*?\n {2}return localServerManager;\r?\n\}/.exec(
        mainSrc,
      );
    expect(localMgrBlock).not.toBeNull();
    expect(localMgrBlock?.[0]).not.toContain("getOrCreateLocalMasterKey");
    expect(localMgrBlock?.[0]).toContain("inspectLegacyLocalMasterKey");
    expect(localMgrBlock?.[0]).toContain("clearLegacyLocalMasterKeyAsync");

    await withTempDir("cb-key-mig-b16-", async (root) => {
      // 1. B2#4：旧配置只有 encryptionKeyEnc 但 safeStorage 临时不可用时必须 fail-closed，绝不生成新密钥或清空旧密文！
      const originalKey = Buffer.alloc(32, 0x42).toString("base64");
      const encBlob = Buffer.from(`enc:${originalKey}`, "utf8").toString(
        "base64",
      );
      const lockedDir = path.join(root, "locked-userData");
      mkdirSync(lockedDir, { recursive: true, mode: 0o700 });
      const lockedConfigPath = path.join(lockedDir, "config.json");
      writeFileSync(
        lockedConfigPath,
        JSON.stringify(
          {
            localServer: {
              preferredPort: 18431,
              encryptionKeyEnc: encBlob,
              encryptionKeyPlain: "",
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      if (process.platform !== "win32") {
        chmodSync(lockedConfigPath, 0o600);
      }
      const cfgLocked = createConfig({
        dir: lockedDir,
        asyncSave: true,
        safeStorage: { isEncryptionAvailable: () => false },
      });
      const lockedKeyFile = path.join(
        lockedDir,
        "local-server",
        "key-encryption.key",
      );
      await expect(
        ensureLocalKeyEncryptionKey(lockedKeyFile, {
          anchorRoot: lockedDir,
          legacyKeyProvider: () => cfgLocked.inspectLegacyLocalMasterKey(),
          onLegacyMigrated: (k: string) =>
            cfgLocked.clearLegacyLocalMasterKeyAsync({ expectedKey: k }),
        }),
      ).rejects.toThrow(/无法解密历史本地加密主密钥/);
      expect(existsSync(lockedKeyFile)).toBe(false);
      const stillPreserved = JSON.parse(
        readFileSync(path.join(lockedDir, "config.json"), "utf8"),
      ) as { localServer: { encryptionKeyEnc: string } };
      expect(stillPreserved.localServer.encryptionKeyEnc).toBe(encBlob);

      // safeStorage 恢复后，必须无损迁移原密钥并通过 asyncSave 确认落盘清理旧字段（B2#5）
      const cfgUnlocked = createConfig({
        dir: lockedDir,
        asyncSave: true,
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s: string) => Buffer.from(`enc:${s}`, "utf8"),
          decryptString: (b: Buffer) => b.toString("utf8").replace(/^enc:/, ""),
        },
      });
      const recovered = await ensureLocalKeyEncryptionKey(lockedKeyFile, {
        anchorRoot: lockedDir,
        legacyKeyProvider: () => cfgUnlocked.inspectLegacyLocalMasterKey(),
        onLegacyMigrated: (k: string) =>
          cfgUnlocked.clearLegacyLocalMasterKeyAsync({ expectedKey: k }),
      });
      expect(recovered).toBe(originalKey);
      expect(readFileSync(lockedKeyFile, "utf8").trim()).toBe(originalKey);
      // 确认无残留 .tmp 文件且 asyncSave 配置已在磁盘彻底清除旧字段
      expect(
        readdirSync(path.join(lockedDir, "local-server")).filter((n) =>
          n.endsWith(".tmp"),
        ),
      ).toEqual([]);
      const cleanedUnlocked = JSON.parse(
        readFileSync(path.join(lockedDir, "config.json"), "utf8"),
      ) as {
        localServer: { encryptionKeyEnc: string; encryptionKeyPlain: string };
      };
      expect(cleanedUnlocked.localServer.encryptionKeyEnc).toBe("");
      expect(cleanedUnlocked.localServer.encryptionKeyPlain).toBe("");

      // 2. B2#6：父目录 local-server 为符号链接/Windows junction 时必须拒绝
      const juncUserData = path.join(root, "junction-userData");
      const externalTarget = path.join(root, "outside-dir");
      mkdirSync(juncUserData, { recursive: true });
      mkdirSync(externalTarget, { recursive: true });
      symlinkSync(
        externalTarget,
        path.join(juncUserData, "local-server"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(
        ensureLocalKeyEncryptionKey(
          path.join(juncUserData, "local-server", "key-encryption.key"),
          { anchorRoot: juncUserData },
        ),
      ).rejects.toThrow(/符号链接|目录联接/);

      // 3. 无 safeStorage 时直接调用 getOrCreateLocalMasterKey 也绝不向 config.json 写入 encryptionKeyPlain
      const noSafeDir = path.join(root, "no-safestorage");
      mkdirSync(noSafeDir, { recursive: true });
      const cfgNoSafe = createConfig({
        dir: noSafeDir,
        safeStorage: { isEncryptionAvailable: () => false },
      });
      const keyNoSafe = cfgNoSafe.getOrCreateLocalMasterKey();
      expect(Buffer.from(keyNoSafe, "base64").length).toBe(32);
      const noSafeKeyFile = path.join(
        noSafeDir,
        "local-server",
        "key-encryption.key",
      );
      expect(readFileSync(noSafeKeyFile, "utf8").trim()).toBe(keyNoSafe);
      const cfgNoSafeReloaded = createConfig({
        dir: noSafeDir,
        safeStorage: { isEncryptionAvailable: () => false },
      });
      expect(cfgNoSafeReloaded.getOrCreateLocalMasterKey()).toBe(keyNoSafe);
      if (existsSync(path.join(noSafeDir, "config.json"))) {
        const disk = JSON.parse(
          readFileSync(path.join(noSafeDir, "config.json"), "utf8"),
        ) as { localServer?: { encryptionKeyPlain?: string } };
        expect(disk.localServer?.encryptionKeyPlain ?? "").toBe("");
      }

      // 4. PRE#8：混合大小写秘密环境变量在子进程 env 中必须全部剥离
      const prevMixed1 = process.env.key_encryption_key;
      const prevMixed2 = process.env.Chisabot_Key_Encryption_Key;
      const prevMixed3 = process.env.chisabot_desktop_local_token;
      process.env.key_encryption_key = "leak-lower";
      process.env.Chisabot_Key_Encryption_Key = "leak-mixed";
      process.env.chisabot_desktop_local_token = "leak-token";
      try {
        const envUserData = path.join(root, "env-strip-userData");
        const devRoot = path.join(root, "env-strip-pc");
        const stageDir = path.join(devRoot, "build-stage", "local-server");
        mkdirSync(path.join(stageDir, "drizzle"), { recursive: true });
        mkdirSync(path.join(stageDir, "examples", "zh-CN"), {
          recursive: true,
        });
        writeFileSync(path.join(stageDir, "server.mjs"), "// fake\n");
        let childEnv: Record<string, string | undefined> = {};
        const mgr = createLocalServerManager({
          userDataDir: envUserData,
          devRoot,
          preferredPort: 19681,
          portRangeEnd: 19690,
          fetchImpl: async () => ({ ok: true, status: 200 }),
          forkImpl: (
            _e: string,
            _a: string[],
            opts: { env: Record<string, string | undefined> },
          ) => {
            childEnv = opts.env;
            const child = new EventEmitter() as EventEmitter & {
              pid: number;
              exitCode: number | null;
              killed: boolean;
              connected: boolean;
              stdout: PassThrough;
              stderr: PassThrough;
              send: (msg: Record<string, unknown>) => boolean;
              kill: () => boolean;
            };
            child.pid = 8888;
            child.exitCode = null;
            child.killed = false;
            child.connected = true;
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.send = (msg) => {
              if (msg.type === "init") {
                queueMicrotask(() =>
                  child.emit("message", {
                    type: "ready",
                    port: Number(opts.env.PORT),
                    version: "0.1.216",
                  }),
                );
              }
              if (msg.type === "shutdown") {
                child.exitCode = 0;
                child.connected = false;
                queueMicrotask(() => child.emit("exit", 0, null));
              }
              return true;
            };
            child.kill = () => true;
            return child;
          },
        });
        await mgr.start();
        await mgr.stop();
        const upperKeys = Object.keys(childEnv).map((k) => k.toUpperCase());
        expect(upperKeys).not.toContain("KEY_ENCRYPTION_KEY");
        expect(upperKeys).not.toContain("CHISABOT_KEY_ENCRYPTION_KEY");
        expect(upperKeys).not.toContain("CHISABOT_DESKTOP_LOCAL_TOKEN");
      } finally {
        if (prevMixed1 === undefined) delete process.env.key_encryption_key;
        else process.env.key_encryption_key = prevMixed1;
        if (prevMixed2 === undefined)
          delete process.env.Chisabot_Key_Encryption_Key;
        else process.env.Chisabot_Key_Encryption_Key = prevMixed2;
        if (prevMixed3 === undefined)
          delete process.env.chisabot_desktop_local_token;
        else process.env.chisabot_desktop_local_token = prevMixed3;
      }
    });
  });
});

function walkServerTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walkServerTsFiles(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function findForbiddenDshRuntimeImports(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const hits: string[] = [];

  // 1. 非 `import type` / `export type` 的静态导入与再导出（覆盖单行与多行块导入）
  for (const match of withoutComments.matchAll(
    /(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s*)?["'][^"']*runtime\/dsh\/src\/[^"']*["']/g,
  )) {
    hits.push(match[0].trim());
  }

  // 2. 字面量动态 `import("...runtime/dsh/src/...")`（会被 bun build 静态内联）
  for (const match of withoutComments.matchAll(
    /\bimport\s*\(\s*["'`][^"'`]*runtime\/dsh\/src\/[^"'`]*["'`]\s*\)/g,
  )) {
    hits.push(match[0].trim());
  }

  // 3. 字面量 `require("...runtime/dsh/src/...")`
  for (const match of withoutComments.matchAll(
    /\brequire\s*\(\s*["'`][^"'`]*runtime\/dsh\/src\/[^"'`]*["'`]\s*\)/g,
  )) {
    hits.push(match[0].trim());
  }

  return hits;
}

describe("dsh-module-loader permanent anti-inline boundary guard", () => {
  test("server/src contains zero non-type static or literal runtime/dsh/src imports outside dsh-module-loader and stage-local-server externalizes them", () => {
    const serverSrcRoot = path.join(REPO_ROOT, "server", "src");
    const loaderRel = "server/src/conversations/dsh-module-loader.ts";
    const offenders: string[] = [];
    for (const file of walkServerTsFiles(serverSrcRoot)) {
      const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
      const content = readFileSync(file, "utf8");
      if (rel === loaderRel) {
        // 唯一合法动态加载出口：禁止静态值导入/require，只允许静态字面量动态 import() 且必须配套 --external。
        const withoutComments = content
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*$/gm, "");
        for (const match of withoutComments.matchAll(
          /(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s*)?["'][^"']*runtime\/dsh\/src\/[^"']*["']/g,
        )) {
          offenders.push(`${rel}: ${match[0].trim()}`);
        }
        for (const match of withoutComments.matchAll(
          /\brequire\s*\(\s*["'`][^"'`]*runtime\/dsh\/src\/[^"'`]*["'`]\s*\)/g,
        )) {
          offenders.push(`${rel}: ${match[0].trim()}`);
        }
        continue;
      }
      const violations = findForbiddenDshRuntimeImports(content);
      for (const hit of violations) {
        offenders.push(`${rel}: ${hit}`);
      }
    }
    expect(offenders).toEqual([]);

    // 强制校验 stage-local-server.js 显式 --external 覆盖 client.mjs 与 readiness.mjs，绝不回退内联。
    const { EXTERNAL_PACKAGES } = requireCjs(
      "../../pc/scripts/stage-local-server.js",
    ) as { EXTERNAL_PACKAGES: string[] };
    expect(EXTERNAL_PACKAGES).toContain("*/runtime/dsh/src/client.mjs");
    expect(EXTERNAL_PACKAGES).toContain("*/runtime/dsh/src/readiness.mjs");

    // 负向校准：单行/多行静态值导入、副作用导入、再导出、字面量动态 import() 与 require() 必须全部命中
    expect(
      findForbiddenDshRuntimeImports(
        'import { DshHostClient } from "../../../runtime/dsh/src/client.mjs";',
      ),
    ).toHaveLength(1);
    expect(
      findForbiddenDshRuntimeImports(
        'import {\n  DshHostClient,\n  expandActiveAttempt,\n} from "../../../runtime/dsh/src/client.mjs";',
      ),
    ).toHaveLength(1);
    expect(
      findForbiddenDshRuntimeImports(
        'import "../../../runtime/dsh/src/start.mjs";',
      ),
    ).toHaveLength(1);
    expect(
      findForbiddenDshRuntimeImports(
        'export { DshHostClient } from "../../../runtime/dsh/src/client.mjs";',
      ),
    ).toHaveLength(1);
    expect(
      findForbiddenDshRuntimeImports(
        'const m = await import("../../../runtime/dsh/src/readiness.mjs");',
      ),
    ).toHaveLength(1);
    expect(
      findForbiddenDshRuntimeImports(
        'const m = require("../../../runtime/dsh/src/client.mjs");',
      ),
    ).toHaveLength(1);

    // 正向校准：单行/多行纯 `import type` 与运行时路径候选字符串必须放行
    expect(
      findForbiddenDshRuntimeImports(`
        import type { DshHostClient } from "../../../runtime/dsh/src/client.mjs";
        import type {
          DshHostClient as Client2,
          expandActiveAttempt,
        } from "../../../runtime/dsh/src/client.mjs";
        export type { DshHostClient as Client } from "../../../runtime/dsh/src/client.mjs";
        const candidate = resolve(dir, "runtime/dsh/src/start.mjs");
      `),
    ).toEqual([]);
  });

  test("dsh-module-loader resolves repo/staged/explicit srcDir and dynamically loads client & readiness modules", async () => {
    const repoSrcDir = resolveDshSrcDir({ environment: {} });
    expect(repoSrcDir).toBe(path.join(REPO_ROOT, "runtime", "dsh", "src"));
    expect(existsSync(path.join(repoSrcDir ?? "", "start.mjs"))).toBe(true);
    expect(existsSync(path.join(repoSrcDir ?? "", "client.mjs"))).toBe(true);
    expect(existsSync(path.join(repoSrcDir ?? "", "readiness.mjs"))).toBe(true);

    const [clientMod, readinessMod] = await Promise.all([
      loadDshClientModule({ environment: {} }),
      loadDshReadinessModule({ environment: {} }),
    ]);
    expect(typeof clientMod.DshHostClient).toBe("function");
    expect(typeof clientMod.expandActiveAttempt).toBe("function");
    expect(typeof readinessMod.inspectDshRuntime).toBe("function");

    await withTempDir("cb-dsh-loader-", async (root) => {
      const stagedBase = path.join(root, "local-server");
      const stagedSrc = path.join(stagedBase, "runtime", "dsh", "src");
      mkdirSync(stagedSrc, { recursive: true });
      writeFileSync(path.join(stagedSrc, "start.mjs"), "export {};\n");
      writeFileSync(path.join(stagedSrc, "client.mjs"), "export {};\n");
      writeFileSync(path.join(stagedSrc, "readiness.mjs"), "export {};\n");
      // 自定义 temp baseDir 必须配 DI loadModule，未提供时解析器与加载器一致拒绝（B2#3）
      expect(resolveDshSrcDir({ baseDir: stagedBase, environment: {} })).toBeNull();
      expect(
        resolveDshSrcDir({
          baseDir: stagedBase,
          environment: {},
          loadModule: async () => ({}),
        }),
      ).toBe(stagedSrc);

      // 非标准路径只有在显式测试 DI `loadModule` 存在时才允许；生产路径必须拒绝非标准目录
      const customEntry = path.join(root, "custom-dsh", "src", "start.mjs");
      mkdirSync(path.dirname(customEntry), { recursive: true });
      writeFileSync(customEntry, "export {};\n");
      writeFileSync(
        path.join(path.dirname(customEntry), "client.mjs"),
        "export {};\n",
      );
      writeFileSync(
        path.join(path.dirname(customEntry), "readiness.mjs"),
        "export {};\n",
      );
      expect(
        resolveDshSrcDir({
          baseDir: path.join(root, "empty"),
          environment: { CHISABOT_DSH_RUNTIME_ENTRY: customEntry },
        }),
      ).toBeNull();
      expect(
        resolveDshSrcDir({
          baseDir: path.join(root, "empty"),
          environment: { CHISABOT_DSH_RUNTIME_ENTRY: customEntry },
          loadModule: async () => ({}),
        }),
      ).toBe(path.dirname(customEntry));
      await expect(
        loadDshClientModule({
          baseDir: path.join(root, "empty"),
          environment: { CHISABOT_DSH_RUNTIME_ENTRY: customEntry },
        }),
      ).rejects.toThrow(/非标准 DSH 目录布局/);

      await expect(
        loadDshClientModule({
          baseDir: path.join(root, "missing"),
          environment: {},
        }),
      ).rejects.toThrow(/未找到 DSH 运行时入口文件/);
    });
  });
});
