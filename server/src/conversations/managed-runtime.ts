import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DshHostClient } from "../../../runtime/dsh/src/client.mjs";
import type { DshPassiveHealthView } from "../../../shared/agent-core";
import type { DshRuntimeTarget } from "../agents/dsh-runtime";
import {
  defaultRuntimeEnvironment,
  pickSubprocessEnvironment,
} from "../config";
import {
  type DshInstallationResult,
  inspectDshInstallation,
  loadDshClientModule,
  loadDshReadinessModule,
  resolveDshRuntimeEntry,
} from "./dsh-module-loader";

export { inspectDshInstallation, resolveDshRuntimeEntry };

export const MIN_DSH_NODE_VERSION = "24.9.0" as const;

export class DshUnavailableError extends Error {
  readonly code = "core_dsh_unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "DshUnavailableError";
  }
}

export type ManagedDshNodeProbe = {
  binary: string;
  version: string | null;
  supported: boolean;
  checkedAt: string;
  error?: string;
};

export type ManagedDshProbeResult = DshPassiveHealthView & {
  ok: boolean;
  historyReadable?: boolean;
  checkedSessions?: number;
  code?: "core_dsh_unavailable";
};

export type DshExpectedManifest = {
  protocol: number;
  runtimeVersion: string;
};

export function parseNodeVersion(
  raw: string | null | undefined,
): { major: number; minor: number; patch: number; version: string } | null {
  if (!raw) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    return null;
  }
  return { major, minor, patch, version: `v${major}.${minor}.${patch}` };
}

export function isSupportedDshNodeVersion(
  raw: string | null | undefined,
): boolean {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  if (parsed.major !== 24) return parsed.major > 24;
  if (parsed.minor !== 9) return parsed.minor > 9;
  return parsed.patch >= 0;
}

export function resolveDshNodeBinary(
  options: {
    node?: string;
    environment?: Record<string, string | undefined>;
  } = {},
): string {
  const env = options.environment ?? defaultRuntimeEnvironment();
  const explicit = options.node?.trim();
  if (explicit) return explicit;
  const fromEnv = env.CHISABOT_DSH_NODE?.trim();
  if (fromEnv) return fromEnv;
  return "node";
}

// Finder 启动时 PATH 往往只包含系统目录。桌面端由 local-server 管理器显式注入 CHISABOT_DSH_NODE
// （Electron 二进制的 Node 模式），该值优先于这里的兜底独立 Node 路径。
function desktopNodeFallbacks(
  env: Record<string, string | undefined>,
): string[] {
  if (process.platform !== "darwin" || env.CHISABOT_DESKTOP_LOCAL !== "true") {
    return [];
  }
  return [
    ...(env.HOME && isAbsolute(env.HOME)
      ? [join(env.HOME, ".local/bin/node")]
      : []),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/opt/homebrew/opt/node@24/bin/node",
    "/usr/local/opt/node@24/bin/node",
  ];
}

export async function readExpectedDshManifest(
  entryPath: string | null,
): Promise<DshExpectedManifest | undefined> {
  if (!entryPath) return undefined;
  try {
    const pkgPath = resolve(dirname(entryPath), "../package.json");
    const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
    };
    const runtimeVersion = parsed.dependencies?.["@deepseek-ai/dsh"];
    if (typeof runtimeVersion === "string" && runtimeVersion.trim()) {
      return { protocol: 1, runtimeVersion: runtimeVersion.trim() };
    }
  } catch {
    // Ignore unreadable manifest and let readiness fall back when available.
  }
  return undefined;
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export type DshNodeProbeInvocation = {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
};

/**
 * DSH Host 与其 Node 版本探测统一走 Electron 内置 Node 模式（`ELECTRON_RUN_AS_NODE=1`）：
 * 对 Electron 二进制（`ChisaBot.exe`）执行 `-v` 才返回内置 Node 版本而非拉起壳；普通 `node` 忽略该变量。
 */
export function buildDshNodeProbeInvocation(
  nodeBin: string,
  baseEnv: Record<string, string | undefined> = process.env,
): DshNodeProbeInvocation {
  return {
    command: nodeBin,
    args: ["-v"],
    env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" },
  };
}

function defaultExecNodeVersion(
  nodeBin: string,
): Promise<{ version: string | null; error?: string }> {
  const invocation = buildDshNodeProbeInvocation(nodeBin);
  return new Promise((resolveProbe) => {
    execFile(
      invocation.command,
      invocation.args,
      {
        timeout: 5000,
        windowsHide: true,
        env: invocation.env,
      },
      (err, stdout) => {
        if (err) {
          resolveProbe({
            version: null,
            error: `未检测到可用的 Node.js 运行时（DSH 执行内核需要 Node.js >= ${MIN_DSH_NODE_VERSION}）。`,
          });
          return;
        }
        const raw = String(stdout ?? "").trim();
        resolveProbe({ version: raw || null });
      },
    );
  });
}

/** One persistent Host home per account. Model credentials arrive only with an authenticated run. */
export function createManagedDshRuntimes(options: {
  root: string;
  gatewayUrl: string;
  node?: string;
  runtimeEntry?: string;
  baseDir?: string;
  environment?: Record<string, string | undefined>;
  /** 仅限单测自定义目录注入模块加载器，与 dsh-module-loader 共享同一验证边界。 */
  loadModule?: (filePath: string) => Promise<unknown>;
  probeNode?: (
    nodeBin: string,
  ) => Promise<{ version: string | null; error?: string }>;
}) {
  const pending = new Map<string, Promise<DshRuntimeTarget>>();
  const env = options.environment ?? defaultRuntimeEnvironment();
  const nodeBin = resolveDshNodeBinary({
    node: options.node,
    environment: env,
  });
  const fallbacks =
    options.node?.trim() || env.CHISABOT_DSH_NODE?.trim()
      ? []
      : desktopNodeFallbacks(env);
  const nodeProbeImpl = options.probeNode ?? defaultExecNodeVersion;
  let cachedNodeProbe: ManagedDshNodeProbe | null = null;
  let inflightNodeProbe: Promise<ManagedDshNodeProbe> | null = null;

  function inspectInstallation(): DshInstallationResult {
    return inspectDshInstallation({
      baseDir: options.baseDir,
      runtimeEntry: options.runtimeEntry,
      environment: env,
      loadModule: options.loadModule,
    });
  }

  function resolveEntry(): string | null {
    const installation = inspectInstallation();
    return installation.ok ? installation.entryPath : null;
  }

  function isCurrentProcessNodeBinary(): boolean {
    if (!process.execPath || !process.versions?.node) return false;
    const isWin = process.platform === "win32";
    const norm = (value: string) => (isWin ? value.toLowerCase() : value);
    if (norm(nodeBin) === norm(process.execPath)) return true;
    const looksLikePath =
      nodeBin.includes("/") || nodeBin.includes("\\") || nodeBin.includes(":");
    return (
      looksLikePath &&
      norm(resolve(nodeBin)) === norm(resolve(process.execPath))
    );
  }

  /**
   * 纯内存读取已有 Node 版本证据（绝不 spawn 子进程）：
   * - 若已由 `probe()` 或真实启动缓存过，直接复用缓存；
   * - 若 `nodeBin === process.execPath`，直接读取当前进程 `process.versions.node`；
   * - 否则返回 `null`（外部 Node 版本留待显式 `probe()` 或首次 DSH 启动校验）。
   */
  function readPassiveNodeProbe(): ManagedDshNodeProbe | null {
    if (cachedNodeProbe) return cachedNodeProbe;
    if (!isCurrentProcessNodeBinary()) return null;
    const parsed = parseNodeVersion(process.versions.node);
    if (!parsed) return null;
    const supported = isSupportedDshNodeVersion(parsed.version);
    return {
      binary: nodeBin,
      version: parsed.version,
      supported,
      checkedAt: new Date().toISOString(),
      ...(supported
        ? {}
        : {
            error: `当前 Node.js 版本（${parsed.version}）低于 DSH 执行内核所需的 ${MIN_DSH_NODE_VERSION}，请升级 Node.js 后重试。`,
          }),
    };
  }

  async function probeBinary(binary: string): Promise<ManagedDshNodeProbe> {
    const checkedAt = new Date().toISOString();
    const raw = await nodeProbeImpl(binary).catch(() => ({
      version: null,
      error: undefined,
    }));
    const version = parseNodeVersion(raw.version)?.version ?? null;
    const supported = isSupportedDshNodeVersion(version);
    const result = { binary, version, supported, checkedAt };
    if (supported) return result;
    return {
      ...result,
      error: version
        ? `当前 Node.js 版本（${version}）低于 DSH 执行内核所需的 ${MIN_DSH_NODE_VERSION}，请升级 Node.js 后重试。`
        : (raw.error ??
          `未检测到可用的 Node.js 运行时（DSH 执行内核需要 Node.js >= ${MIN_DSH_NODE_VERSION}）。`),
    };
  }

  async function checkNodeVersion(
    opts: { refresh?: boolean } = {},
  ): Promise<ManagedDshNodeProbe> {
    if (!opts.refresh && cachedNodeProbe) return cachedNodeProbe;
    if (!opts.refresh && inflightNodeProbe) return inflightNodeProbe;
    const task = (async (): Promise<ManagedDshNodeProbe> => {
      let result = await probeBinary(nodeBin);
      for (const binary of fallbacks) {
        if (result.supported) break;
        if (!existsSync(binary)) continue;
        const alternative = await probeBinary(binary);
        if (alternative.supported || (!result.version && alternative.version)) {
          result = alternative;
        }
      }
      cachedNodeProbe = result;
      return result;
    })().finally(() => {
      if (inflightNodeProbe === task) inflightNodeProbe = null;
    });
    inflightNodeProbe = task;
    return task;
  }

  function homeFor(ownerUserId: string) {
    const folder = Buffer.from(ownerUserId, "utf8").toString("base64url");
    const home = resolve(options.root, folder);
    const connectionFile = join(home, "connection.json");
    return { folder, home, connectionFile };
  }

  async function inspectRunningConnection(
    connectionFile: string,
    ownerUserId: string,
  ): Promise<{
    version: string;
    protocol: number;
    sessions: number;
    runningTurns: number;
  } | null> {
    if (!existsSync(connectionFile)) return null;
    let client: DshHostClient | undefined;
    try {
      const connection = JSON.parse(await readFile(connectionFile, "utf8")) as {
        endpoint?: unknown;
      };
      if (typeof connection.endpoint !== "string" || !connection.endpoint) {
        return null;
      }
      const endpoint = connection.endpoint;
      const health = await withAbortTimeout(2000, async (signal) => {
        const { DshHostClient: Client } = await loadDshClientModule({
          baseDir: options.baseDir,
          runtimeEntry: options.runtimeEntry,
          environment: env,
          loadModule: options.loadModule,
        });
        client = await Client.connect(endpoint, { signal });
        return client.health(signal);
      });
      if (
        !health.ok ||
        health.ownerUserId !== ownerUserId ||
        health.protocol !== 1
      ) {
        throw new Error("Managed DSH runtime identity mismatch.");
      }
      const sessions = Array.isArray(health.sessions) ? health.sessions : [];
      return {
        version: health.version,
        protocol: health.protocol,
        sessions: sessions.length,
        runningTurns: sessions.filter((session) => session.state !== "idle")
          .length,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Managed DSH runtime identity mismatch."
      ) {
        throw error;
      }
      return null;
    } finally {
      await client?.close();
    }
  }

  async function check(connectionFile: string, ownerUserId: string) {
    const running = await inspectRunningConnection(connectionFile, ownerUserId);
    return running !== null;
  }

  async function start(ownerUserId: string): Promise<DshRuntimeTarget> {
    const { folder, home, connectionFile } = homeFor(ownerUserId);
    const target = { id: `managed:${folder}`, ownerUserId, connectionFile };
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (await check(connectionFile, ownerUserId)) return target;

    const installation = inspectInstallation();
    if (!installation.ok) {
      throw new DshUnavailableError(installation.error);
    }
    const source = installation.entryPath;
    let nodeProbe = await checkNodeVersion({ refresh: false });
    if (!nodeProbe.supported) {
      nodeProbe = await checkNodeVersion({ refresh: true });
    }
    if (!nodeProbe.supported) {
      throw new DshUnavailableError(
        nodeProbe.error ??
          `DSH 执行内核需要 Node.js >= ${MIN_DSH_NODE_VERSION}。`,
      );
    }
    // 启动 Host 子进程前先校验并装载客户端模块导出，杜绝模块损坏时遗留孤儿 Host 进程。
    try {
      await loadDshClientModule({
        baseDir: options.baseDir,
        runtimeEntry: options.runtimeEntry,
        environment: env,
        loadModule: options.loadModule,
      });
    } catch (loadErr) {
      throw new DshUnavailableError(
        loadErr instanceof Error
          ? loadErr.message
          : "DSH 运行时客户端模块无法加载，请检查安装包完整性。",
      );
    }

    await writeFile(
      join(home, "chisabot.json"),
      JSON.stringify({
        ownerUserId,
        port: 0,
        providers: {},
        gatewayUrl: options.gatewayUrl,
      }),
      { mode: 0o600 },
    );
    const environment = pickSubprocessEnvironment(
      [
        "PATH",
        "Path",
        "SystemRoot",
        "WINDIR",
        "HOME",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
      ],
      { CHISABOT_DSH_HOME: home, ELECTRON_RUN_AS_NODE: "1" },
    );
    // Runtime lifetime outlives a web-server observer. The private home/token is the reconnect path.
    const log = await open(join(home, "host.log"), "a", 0o600);
    const child = spawn(nodeProbe.binary, ["--expose-internals", source], {
      cwd: home,
      env: environment,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    await log.close();
    let error: Error | undefined;
    child.once("error", (value) => {
      error = value;
    });
    child.unref();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (error) throw error;
      if (child.exitCode !== null)
        throw new Error(`DSH Host exited during startup (${child.exitCode}).`);
      if (await check(connectionFile, ownerUserId)) return target;
      await delay(250);
    }
    child.kill();
    throw new Error("DSH Host did not become ready within 30 seconds.");
  }

  function targetFor(ownerUserId: string): Promise<DshRuntimeTarget> {
    if (!ownerUserId || ownerUserId.length > 256)
      return Promise.reject(new Error("Invalid runtime owner."));
    let task = pending.get(ownerUserId);
    if (!task) {
      task = start(ownerUserId).finally(() => pending.delete(ownerUserId));
      pending.set(ownerUserId, task);
    }
    return task;
  }

  /**
   * 被动健康检查：绝不调用 `targetFor()`、绝不 `execFile(nodeBin, ["-v"])` 或拉起任何子进程。
   * 仅读取已验证安装布局、内存缓存（或同进程 `process.versions.node`）与已有 `connection.json`，
   * 可安全用于 `GET /api/settings/agent-core` 与 `/api/admin/health`。
   */
  async function inspectPassive(
    ownerUserId?: string,
  ): Promise<DshPassiveHealthView> {
    const installation = inspectInstallation();
    const runtimeEntryFound = installation.ok;
    const passiveNode = readPassiveNodeProbe();

    if (runtimeEntryFound && ownerUserId && ownerUserId.length <= 256) {
      const { connectionFile } = homeFor(ownerUserId);
      try {
        const running = await inspectRunningConnection(
          connectionFile,
          ownerUserId,
        );
        if (running) {
          return {
            status: "ready",
            nodeVersion: passiveNode?.version ?? null,
            nodeSupported: passiveNode ? passiveNode.supported : true,
            runtimeEntryFound: true,
            running: true,
            version: running.version,
            protocol: running.protocol,
            sessions: running.sessions,
            runningTurns: running.runningTurns,
            checkedAt: new Date().toISOString(),
          };
        }
      } catch {
        return {
          status: "unavailable",
          nodeVersion: passiveNode?.version ?? null,
          nodeSupported: passiveNode ? passiveNode.supported : false,
          runtimeEntryFound: true,
          running: false,
          checkedAt: new Date().toISOString(),
          error: "检测到异常的 DSH 运行时身份，请检查对应账号的 Host 日志。",
        };
      }
    }

    if (!installation.ok) {
      return {
        status: "unavailable",
        nodeVersion: passiveNode?.version ?? null,
        nodeSupported: passiveNode ? passiveNode.supported : false,
        runtimeEntryFound: false,
        running: false,
        checkedAt: passiveNode?.checkedAt ?? null,
        error: installation.error,
      };
    }

    if (passiveNode && !passiveNode.supported) {
      return {
        status: "unavailable",
        nodeVersion: passiveNode.version,
        nodeSupported: false,
        runtimeEntryFound: true,
        running: false,
        checkedAt: passiveNode.checkedAt,
        error:
          passiveNode.error ??
          `DSH 执行内核需要 Node.js >= ${MIN_DSH_NODE_VERSION}。`,
      };
    }

    return {
      status: "standby",
      nodeVersion: passiveNode?.version ?? null,
      nodeSupported: passiveNode ? passiveNode.supported : true,
      runtimeEntryFound: true,
      running: false,
      checkedAt: passiveNode?.checkedAt ?? null,
    };
  }

  /**
   * 显式主动探测（仅由 `POST /api/settings/agent-core/dsh/probe` 触发）：
   * 校验单一安装描述符、刷新 Node 版本校验、先装载 readiness 模块再按需通过 `targetFor()` 拉起并校验 DSH Host。
   */
  async function probe(
    ownerUserId: string,
    probeOptions: { recentSessionId?: string | null } = {},
  ): Promise<ManagedDshProbeResult> {
    const installation = inspectInstallation();
    const nodeProbe = await checkNodeVersion({ refresh: true });

    if (!installation.ok) {
      return {
        ok: false,
        status: "unavailable",
        code: "core_dsh_unavailable",
        nodeVersion: nodeProbe.version,
        nodeSupported: nodeProbe.supported,
        runtimeEntryFound: false,
        running: false,
        checkedAt: nodeProbe.checkedAt,
        error: installation.error,
      };
    }

    if (!nodeProbe.supported) {
      return {
        ok: false,
        status: "unavailable",
        code: "core_dsh_unavailable",
        nodeVersion: nodeProbe.version,
        nodeSupported: false,
        runtimeEntryFound: true,
        running: false,
        checkedAt: nodeProbe.checkedAt,
        error:
          nodeProbe.error ??
          `DSH 执行内核需要 Node.js >= ${MIN_DSH_NODE_VERSION}。`,
      };
    }

    try {
      // 先校验并装载 readiness 模块，再启动/连接 DSH Host，杜绝模块加载失败前提前拉起子进程。
      const [{ inspectDshRuntime }, expected] = await Promise.all([
        loadDshReadinessModule({
          baseDir: options.baseDir,
          runtimeEntry: options.runtimeEntry,
          environment: env,
          loadModule: options.loadModule,
        }),
        readExpectedDshManifest(installation.entryPath),
      ]);
      const target = await targetFor(ownerUserId);
      const health = await withAbortTimeout(7000, (signal) =>
        inspectDshRuntime({
          target,
          ownerUserId,
          sessionIds: probeOptions.recentSessionId
            ? [probeOptions.recentSessionId]
            : [],
          expected,
          signal,
        }),
      );
      return {
        ok: true,
        status: "ready",
        nodeVersion: nodeProbe.version,
        nodeSupported: true,
        runtimeEntryFound: true,
        running: true,
        version: health.version,
        protocol: health.protocol,
        sessions: health.sessions,
        runningTurns: health.running,
        historyReadable: true,
        checkedSessions: health.watermarks.length,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        ok: false,
        status: "unavailable",
        code: "core_dsh_unavailable",
        nodeVersion: nodeProbe.version,
        nodeSupported: nodeProbe.supported,
        runtimeEntryFound: true,
        running: false,
        checkedAt: new Date().toISOString(),
        error:
          error instanceof DshUnavailableError
            ? error.message
            : "DSH 执行内核或会话存储暂时不可用，请检查对应账号的 Host 日志。",
      };
    }
  }

  return {
    targetFor,
    resolveEntry,
    checkNodeVersion,
    inspectPassive,
    probe,
  };
}

export type ManagedDshRuntimes = ReturnType<typeof createManagedDshRuntimes>;
