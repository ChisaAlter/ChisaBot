/**
 * AI 自研微应用严格隔离 `node-stdio` MCP 沙箱运行态管理器：
 *
 * 超越 ProkBot 明文 env 裸跑的硬隔离措施：
 * 1. 强制校验 `approvedDigest === currentDigest`、`installed && enabled`，草稿或未重审升级永不启动；
 * 2. 清空全部继承环境变量，仅传白名单 `PATH` / 独立 `TMPDIR` / `NODE_OPTIONS`（内存上限）+ 本应用声明的非密配置；
 * 3. `OAUTH_CLIENT_SECRET` 等密文永不进普通环境变量，仅由 Host 托管并按需刷新后通过受限 `CHISABOT_APP_AUTH_HEADERS` 注入，
 *    一旦 OAuth 令牌刷新或摘要/配置变更，立即优雅重启子进程并回收旧临时目录；
 * 4. 绑定进程内存上限、单次调用超时、并发上限、空闲自动回收与退出清理（零临时目录泄漏）。
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  type ChisaAppPackage,
  DEFAULT_APP_MEMORY_LIMIT_MB,
  DEFAULT_APP_TIMEOUT_MS,
  MAX_APP_MEMORY_LIMIT_MB,
  MAX_APP_TIMEOUT_MS,
  MIN_APP_MEMORY_LIMIT_MB,
  MIN_APP_TIMEOUT_MS,
} from "../../../shared/app-packages";
import { readAppSandboxBaseEnv } from "../config";
import type { ToolImagePart } from "../conversations/tool-images";
import {
  AppPackageError,
  type AppPackageStore,
  type AppRuntimeAuthorizationSnapshot,
  validateSafePackagePath,
} from "./app-package";
import type { ListedTool, McpCallResult } from "./mcp";
import { resultText } from "./mcp";

const MAX_SANDBOX_PAGES = 20;
const MAX_SANDBOX_TOOLS = 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ACTIVE_SESSIONS = 16;
const DEFAULT_MAX_CONCURRENT_CALLS_PER_APP = 4;
const DEFAULT_MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_000;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

const SANDBOX_FORBIDDEN_HOST_KEYS: ReadonlySet<string> = new Set([
  "DATABASE_URL",
  "KEY_ENCRYPTION_KEY",
  "BETTER_AUTH_SECRET",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "COMPOSIO_API_KEY",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SHELL",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
]);

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * 构建严格白名单隔离环境变量：
 * - 拒绝所有继承自宿主环境的密钥、凭据、HOME/USERPROFILE、LD_PRELOAD 与宿主 NODE_OPTIONS；
 * - 仅允许白名单 PATH、隔离 TMPDIR/TEMP/TMP、绑定内存上限的 NODE_OPTIONS、应用声明的非密配置，
 *   以及经校验的 Host 托管 OAuth 请求头（CHISABOT_APP_AUTH_HEADERS）。
 */
export function buildSandboxedAppEnv(input: {
  pkg: ChisaAppPackage;
  nonSecretConfig: Record<string, string>;
  authHeaders: Record<string, string>;
  isolatedTmpDir: string;
  hostBaseEnv?: Record<string, string>;
  nodePath?: string;
}): Record<string, string> {
  const hostSource = input.hostBaseEnv ?? readAppSandboxBaseEnv();
  const env: Record<string, string> = {};

  // 1. 仅复制最小白名单宿主变量，再次防御过滤任何非白名单键
  const pathVal = hostSource.PATH ?? hostSource.Path;
  if (typeof pathVal === "string" && pathVal.length > 0) {
    env.PATH = pathVal;
  }
  if (process.platform === "win32") {
    const sysRoot = hostSource.SYSTEMROOT ?? hostSource.SystemRoot;
    if (typeof sysRoot === "string" && sysRoot.length > 0) {
      env.SYSTEMROOT = sysRoot;
    }
    const comSpec = hostSource.COMSPEC ?? hostSource.ComSpec;
    if (typeof comSpec === "string" && comSpec.length > 0) {
      env.COMSPEC = comSpec;
    }
  }

  // 2. 强制将临时目录指向本次会话专属隔离目录
  env.TMPDIR = input.isolatedTmpDir;
  env.TEMP = input.isolatedTmpDir;
  env.TMP = input.isolatedTmpDir;

  // 3. 绑定 V8 内存上限，剥离任何外部注入的 --require / --import / --inspect
  const memoryLimitMb =
    input.pkg.runtime.kind === "node-stdio"
      ? clampInt(
          input.pkg.runtime.memoryLimitMb ?? DEFAULT_APP_MEMORY_LIMIT_MB,
          MIN_APP_MEMORY_LIMIT_MB,
          MAX_APP_MEMORY_LIMIT_MB,
        )
      : DEFAULT_APP_MEMORY_LIMIT_MB;
  env.NODE_OPTIONS = `--max-old-space-size=${memoryLimitMb}`;

  if (input.nodePath?.trim()) {
    env.NODE_PATH = input.nodePath.trim();
  }

  // 4. 仅注入本应用 configSchema 中显式声明的非密配置项
  const allowedNonSecretKeys = new Set(
    input.pkg.configSchema
      .filter((field) => !field.secret)
      .map((field) => field.key),
  );
  for (const [key, value] of Object.entries(input.nonSecretConfig)) {
    if (!allowedNonSecretKeys.has(key)) continue;
    if (SANDBOX_FORBIDDEN_HOST_KEYS.has(key.toUpperCase())) continue;
    if (typeof value !== "string" || value.includes("\0")) continue;
    env[key] = value;
  }

  // 5. 注入 Host 托管 OAuth / 认证请求头（严格校验头名与值，不含任何明文 clientSecret/refreshToken）
  const sanitizedHeaders: Record<string, string> = {};
  for (const [headerName, headerValue] of Object.entries(input.authHeaders)) {
    if (
      HEADER_NAME_RE.test(headerName) &&
      typeof headerValue === "string" &&
      !/[\r\n\0]/.test(headerValue)
    ) {
      sanitizedHeaders[headerName] = headerValue;
    }
  }
  if (Object.keys(sanitizedHeaders).length > 0) {
    env.CHISABOT_APP_AUTH_HEADERS = JSON.stringify(sanitizedHeaders);
  }

  env.CHISABOT_APP_ID = input.pkg.id;
  env.CHISABOT_APP_DIGEST = input.pkg.packageDigest;
  if (input.pkg.permissions.network.length > 0) {
    env.CHISABOT_APP_NETWORK_ORIGINS = JSON.stringify(
      input.pkg.permissions.network,
    );
  }

  return env;
}

/**
 * 不继承 `getDefaultEnvironment()` 的严格隔离 stdio MCP 传输层：
 * 直接通过 `child_process.spawn(..., { env, shell: false })` 精确控制子进程环境。
 */
class SandboxedStdioTransport implements Transport {
  private processRef: ChildProcessWithoutNullStreams | null = null;
  private readonly readBuffer = new ReadBuffer();
  private pendingStdoutBytes = 0;
  private readonly maxStdoutBufferBytes: number;
  private stderrText = "";
  private closed = false;
  /**
   * 资源回收/强制终止原因（借鉴 OpenBot #41067）：超 stdout 缓冲上限等强制 kill 必须让
   * agent/用户知道真正原因，而不是只剩一句莫名超时。close() 是正常回收，不改写此字段。
   */
  private killReason: string | null = null;

  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  constructor(
    private readonly params: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      maxStdoutBufferBytes?: number;
    },
  ) {
    this.maxStdoutBufferBytes =
      params.maxStdoutBufferBytes ?? DEFAULT_MAX_STDOUT_BUFFER_BYTES;
  }

  get pid(): number | null {
    return this.processRef?.pid ?? null;
  }

  get recentStderr(): string {
    return this.stderrText;
  }

  /**
   * 进程非正常退出/被强制回收的原因说明（若有）：优先显式 killReason，
   * 其次 stderr 里的 V8 内存不足证据；正常 close() 返回 null。
   */
  get terminationNotice(): string | null {
    if (this.killReason) return this.killReason;
    if (/heap out of memory|out of memory|JavaScript heap|allocation failed/i.test(this.stderrText)) {
      return "沙箱微应用子进程因内存不足（V8 heap out of memory）退出，属于资源上限强制回收";
    }
    return null;
  }

  async start(): Promise<void> {
    if (this.processRef) {
      throw new Error("SandboxedStdioTransport already started.");
    }
    this.closed = false;
    this.pendingStdoutBytes = 0;
    return new Promise((resolveStart, rejectStart) => {
      let settled = false;
      // 全平台显式置空 HOME/USERPROFILE 等宿主目录键，防止子进程（尤其 Windows 下 Bun spawn 或库回退）窥探宿主用户目录
      const spawnEnv: Record<string, string> = {
        HOME: "",
        USERPROFILE: "",
        HOMEDRIVE: "",
        HOMEPATH: "",
        APPDATA: "",
        LOCALAPPDATA: "",
        ...this.params.env,
      };
      const child = spawn(this.params.command, this.params.args, {
        cwd: this.params.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: process.platform === "win32",
      });
      this.processRef = child;

      child.on("error", (error) => {
        if (!settled) {
          settled = true;
          rejectStart(error);
        }
        this.onerror?.(error);
      });

      child.on("spawn", () => {
        if (!settled) {
          settled = true;
          resolveStart();
        }
      });

      child.on("close", () => {
        this.processRef = null;
        this.closed = true;
        this.pendingStdoutBytes = 0;
        this.onclose?.();
      });

      child.stdin.on("error", (error) => {
        if (!this.closed) this.onerror?.(error);
      });

      child.stdout.on("data", (chunk: Buffer) => {
        try {
          if (this.pendingStdoutBytes + chunk.length > this.maxStdoutBufferBytes) {
            this.killReason = `沙箱微应用子进程 stdout 未决缓冲超过上限（${this.maxStdoutBufferBytes} 字节），已被强制终止（防 OOM 资源回收）`;
            throw new Error(
              `沙箱子进程 stdout 未决缓冲超过上限（${this.maxStdoutBufferBytes} 字节），已强制终止防 OOM。`,
            );
          }
          const lastNewline = chunk.lastIndexOf(0x0a);
          this.pendingStdoutBytes += chunk.length;
          this.readBuffer.append(chunk);
          for (;;) {
            const msg = this.readBuffer.readMessage();
            if (msg === null) break;
            this.onmessage?.(msg);
          }
          if (lastNewline >= 0) {
            this.pendingStdoutBytes = chunk.length - (lastNewline + 1);
          }
        } catch (error) {
          this.pendingStdoutBytes = 0;
          this.readBuffer.clear();
          this.onerror?.(
            error instanceof Error ? error : new Error(String(error)),
          );
          void this.close().catch(() => {});
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const piece = chunk.toString("utf8");
        this.stderrText = (this.stderrText + piece).slice(-MAX_STDERR_CHARS);
      });
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.processRef;
    if (!child?.stdin.writable) {
      throw new Error("沙箱应用子进程未连接或已退出。");
    }
    const serialized = serializeMessage(message);
    return new Promise((resolveSend, rejectSend) => {
      child.stdin.write(serialized, (err) => {
        if (err) rejectSend(err);
        else resolveSend();
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.processRef;
    this.processRef = null;
    if (!child) {
      this.readBuffer.clear();
      return;
    }

    const exited = new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.killed) {
        resolveExit();
        return;
      }
      child.once("close", () => resolveExit());
    });

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    await Promise.race([
      exited,
      new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, 800);
        timer.unref?.();
      }),
    ]);

    if (child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([
        exited,
        new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 1200);
          timer.unref?.();
        }),
      ]);
    }

    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await Promise.race([
        exited,
        new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 500);
          timer.unref?.();
        }),
      ]);
    }

    this.readBuffer.clear();
  }
}

async function materializeSandboxDirectory(
  rootParent: string,
  pkg: ChisaAppPackage,
): Promise<{
  sessionRoot: string;
  appDir: string;
  tmpDir: string;
  entryAbsPath: string;
}> {
  if (pkg.runtime.kind !== "node-stdio") {
    throw new AppPackageError(
      `应用 "${pkg.id}" 运行时为 ${pkg.runtime.kind}，不是 node-stdio 沙箱进程。`,
      400,
    );
  }
  const sessionRoot = resolve(
    rootParent,
    `chisabot-app-${pkg.id}-${pkg.packageDigest.slice(0, 12)}-${randomUUID()}`,
  );
  const appDir = join(sessionRoot, "app");
  const tmpDir = join(sessionRoot, "tmp");

  try {
    await mkdir(appDir, { recursive: true, mode: 0o700 });
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });

    const writtenFiles: string[] = [];
    let hasPackageJson = false;

    for (const file of pkg.files) {
      const safe = validateSafePackagePath(file.path);
      if (!safe.ok || !safe.path) {
        throw new AppPackageError(
          safe.reason ?? `拒绝落盘非法路径：${file.path}`,
          400,
        );
      }
      if (safe.path === "package.json") hasPackageJson = true;
      const dest = resolve(appDir, safe.path);
      const rel = relative(appDir, dest);
      if (rel.startsWith("..") || rel.includes("..")) {
        throw new AppPackageError(`拒绝越界路径落盘：${file.path}`, 400);
      }
      const parentDir = dirname(dest);
      await mkdir(parentDir, { recursive: true, mode: 0o700 });
      const parentStat = await lstat(parentDir);
      if (parentStat.isSymbolicLink()) {
        throw new AppPackageError("沙箱目录出现符号链接，已拒绝落盘。", 400);
      }
      const bytes = Buffer.from(file.content, file.encoding);
      await writeFile(dest, bytes, { mode: 0o600 });
      writtenFiles.push(dest);
    }

    if (!hasPackageJson) {
      const pkgJsonPath = join(appDir, "package.json");
      await writeFile(pkgJsonPath, '{"type":"module"}\n', { mode: 0o600 });
      writtenFiles.push(pkgJsonPath);
    }

    // POSIX 下将源码文件收紧为只读，防止子进程篡改自身入口代码
    if (process.platform !== "win32") {
      for (const filePath of writtenFiles) {
        await chmod(filePath, 0o444).catch(() => {});
      }
    }

    const entryAbsPath = resolve(appDir, pkg.runtime.entry);
    const entryRel = relative(appDir, entryAbsPath);
    if (entryRel.startsWith("..") || entryRel.includes("..")) {
      throw new AppPackageError("沙箱入口路径越界。", 400);
    }

    return { sessionRoot, appDir, tmpDir, entryAbsPath };
  } catch (error) {
    await rm(sessionRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function cleanupSandboxDirectory(sessionRoot: string): Promise<void> {
  await rm(sessionRoot, { recursive: true, force: true }).catch(() => {});
}

type ActiveSandboxSession = {
  sessionId: string;
  appId: string;
  digest: string;
  authFingerprint: string;
  client: Client;
  transport: SandboxedStdioTransport;
  sessionRoot: string;
  appDir: string;
  tmpDir: string;
  timeoutMs: number;
  inFlight: number;
  drainWaiters: Array<() => void>;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
};

function isCallerAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error) {
    if (error.name === "AbortError") return true;
    const code = (error as { code?: unknown }).code;
    if (code === "ABORT_ERR") return true;
  }
  return false;
}

export type AppSandboxSessionDiagnostics = {
  appId: string;
  sessionId: string;
  pid: number | null;
  digest: string;
  authFingerprint: string;
  sessionRoot: string;
  inFlight: number;
  restartCount: number;
};

export type AppSandboxRunnerOptions = {
  store: AppPackageStore;
  /** 沙箱临时工作目录父路径，默认使用系统 tmpdir。 */
  tempRootDir?: string;
  /** 启动子进程的运行时路径，默认锁定当前 `process.execPath` 避免 PATH 劫持。 */
  nodeCommand?: string;
  /** 可选宿主基础环境变量注入（测试隔离用）。 */
  hostBaseEnv?: Record<string, string>;
  /** 可选只读 NODE_PATH，用于解析共享只读依赖而不在沙箱内建任何 symlink。 */
  nodePath?: string;
  /** 空闲会话回收时间，默认 5 分钟。 */
  idleTimeoutMs?: number;
  /** 启动握手超时，默认 15 秒。 */
  connectTimeoutMs?: number;
  /** 全局最大同时存活沙箱进程数，默认 16。 */
  maxActiveSessions?: number;
  /** 单应用最大并发调用数，默认 4。 */
  maxConcurrentCallsPerApp?: number;
  /** 子进程 stdout 单条/未决缓冲最大字节数，默认 16 MiB 防 OOM。 */
  maxStdoutBufferBytes?: number;
  /** 可选 MCP 返回图片提取校验器（由 mcp-enhancements 接入）。 */
  extractImages?: (content: unknown) => ToolImagePart[];
};

export function createAppSandboxRunner(options: AppSandboxRunnerOptions) {
  const tempRootDir = options.tempRootDir ?? tmpdir();
  const nodeCommand = options.nodeCommand ?? process.execPath;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const maxActiveSessions =
    options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS;
  const maxConcurrentCallsPerApp =
    options.maxConcurrentCallsPerApp ?? DEFAULT_MAX_CONCURRENT_CALLS_PER_APP;
  const maxStdoutBufferBytes =
    options.maxStdoutBufferBytes ?? DEFAULT_MAX_STDOUT_BUFFER_BYTES;

  const sessions = new Map<string, ActiveSandboxSession>();
  const lifecycleLocks = new Map<string, Promise<unknown>>();
  const restartCounts = new Map<string, number>();

  function withAppLock<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    const prev = lifecycleLocks.get(appId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    lifecycleLocks.set(appId, next);
    void next
      .finally(() => {
        if (lifecycleLocks.get(appId) === next) {
          lifecycleLocks.delete(appId);
        }
      })
      .catch(() => {});
    return next;
  }

  async function destroySession(session: ActiveSandboxSession): Promise<void> {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (sessions.get(session.appId) === session) {
      sessions.delete(session.appId);
    }
    try {
      await session.client.close();
    } catch {
      // ignore close errors
    }
    try {
      await session.transport.close();
    } catch {
      // ignore close errors
    }
    await cleanupSandboxDirectory(session.sessionRoot);
  }

  function resetIdleTimer(session: ActiveSandboxSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }
    session.lastUsedAt = Date.now();
    const timer = setTimeout(() => {
      if (session.inFlight > 0) {
        resetIdleTimer(session);
        return;
      }
      void withAppLock(session.appId, async () => {
        if (sessions.get(session.appId) === session && session.inFlight === 0) {
          await destroySession(session);
        }
      });
    }, idleTimeoutMs);
    timer.unref?.();
    session.idleTimer = timer;
  }

  async function evictOldestIdleSessionIfFull(): Promise<void> {
    if (sessions.size < maxActiveSessions) return;
    const candidates = [...sessions.values()]
      .filter((s) => s.inFlight === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const victim = candidates[0];
    if (!victim) {
      throw new AppPackageError(
        `当前活跃沙箱进程数已达上限（${maxActiveSessions}），请稍后重试。`,
        409,
        "sandbox_capacity_exceeded",
      );
    }
    await destroySession(victim);
  }

  function releaseInFlight(session: ActiveSandboxSession): void {
    session.inFlight = Math.max(0, session.inFlight - 1);
    if (session.inFlight === 0 && session.drainWaiters.length > 0) {
      const waiters = session.drainWaiters.splice(0, session.drainWaiters.length);
      for (const wake of waiters) wake();
    }
  }

  async function waitForSessionDrain(
    session: ActiveSandboxSession,
    maxWaitMs: number,
  ): Promise<boolean> {
    if (session.inFlight === 0) return true;
    await Promise.race([
      new Promise<void>((resolveWait) => {
        session.drainWaiters.push(resolveWait);
      }),
      new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, maxWaitMs);
        timer.unref?.();
      }),
    ]);
    return session.inFlight === 0;
  }

  async function ensureSessionLocked(
    snapshot: AppRuntimeAuthorizationSnapshot,
  ): Promise<ActiveSandboxSession> {
    const existing = sessions.get(snapshot.appId);
    if (existing) {
      const sameDigest = existing.digest === snapshot.digest;
      const sameAuth = existing.authFingerprint === snapshot.authFingerprint;
      const alive = existing.transport.pid !== null;
      if (sameDigest && sameAuth && alive) {
        resetIdleTimer(existing);
        return existing;
      }
      // OAuth 令牌刷新、配置变更或版本切换：等待在途调用排空（inFlight === 0）后再优雅重启子进程
      if (alive && existing.inFlight > 0) {
        const drained = await waitForSessionDrain(
          existing,
          Math.min(existing.timeoutMs, 5_000),
        );
        if (!drained && existing.transport.pid !== null) {
          throw new AppPackageError(
            `应用 "${snapshot.appId}" 正在等待在途调用结束后切换凭据或版本，请稍后重试。`,
            409,
            "sandbox_restarting",
          );
        }
      }
      await destroySession(existing);
      restartCounts.set(
        snapshot.appId,
        (restartCounts.get(snapshot.appId) ?? 0) + 1,
      );
    }

    await evictOldestIdleSessionIfFull();

    const materialized = await materializeSandboxDirectory(
      tempRootDir,
      snapshot.pkg,
    );
    const env = buildSandboxedAppEnv({
      pkg: snapshot.pkg,
      nonSecretConfig: snapshot.nonSecretConfig,
      authHeaders: snapshot.authHeaders,
      isolatedTmpDir: materialized.tmpDir,
      hostBaseEnv: options.hostBaseEnv,
      nodePath: options.nodePath,
    });

    const transport = new SandboxedStdioTransport({
      command: nodeCommand,
      args: [materialized.entryAbsPath],
      cwd: materialized.appDir,
      env,
      maxStdoutBufferBytes,
    });
    const client = new Client({
      name: "chisabot-app-sandbox",
      version: "1.0.0",
    });

    const timeoutMs =
      snapshot.pkg.runtime.kind === "node-stdio"
        ? clampInt(
            snapshot.pkg.runtime.timeoutMs ?? DEFAULT_APP_TIMEOUT_MS,
            MIN_APP_TIMEOUT_MS,
            MAX_APP_TIMEOUT_MS,
          )
        : DEFAULT_APP_TIMEOUT_MS;

    try {
      await client.connect(transport, { timeout: connectTimeoutMs });
    } catch (error) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      await cleanupSandboxDirectory(materialized.sessionRoot);
      const stderrTail = transport.recentStderr.trim().slice(0, 300);
      throw new AppPackageError(
        `应用 "${snapshot.appId}" 沙箱启动或 MCP 握手失败：${error instanceof Error ? error.message : String(error)}${stderrTail ? `（stderr: ${stderrTail}）` : ""}`,
        400,
        "sandbox_start_failed",
      );
    }

    const session: ActiveSandboxSession = {
      sessionId: randomUUID(),
      appId: snapshot.appId,
      digest: snapshot.digest,
      authFingerprint: snapshot.authFingerprint,
      client,
      transport,
      sessionRoot: materialized.sessionRoot,
      appDir: materialized.appDir,
      tmpDir: materialized.tmpDir,
      timeoutMs,
      inFlight: 0,
      drainWaiters: [],
      lastUsedAt: Date.now(),
      idleTimer: null,
      startedAt: Date.now(),
    };

    // 保留并串联 MCP SDK 内部 onclose 回调，避免子进程崩溃退出时在途 RPC 永久挂死到超时
    const prevOnClose = transport.onclose;
    transport.onclose = () => {
      try {
        prevOnClose?.();
      } catch {
        // ignore sdk close callback error
      }
      if (sessions.get(session.appId) === session) {
        sessions.delete(session.appId);
        if (session.idleTimer) {
          clearTimeout(session.idleTimer);
          session.idleTimer = null;
        }
        void cleanupSandboxDirectory(session.sessionRoot);
      }
    };

    sessions.set(snapshot.appId, session);
    resetIdleTimer(session);
    return session;
  }

  /** 在 app 锁内原子获取会话并校验/递增 inFlight，杜绝并发检查与淘汰/重启竞态。 */
  async function acquireSessionForCall(
    snapshot: AppRuntimeAuthorizationSnapshot,
  ): Promise<ActiveSandboxSession> {
    return withAppLock(snapshot.appId, async () => {
      const session = await ensureSessionLocked(snapshot);
      if (session.inFlight >= maxConcurrentCallsPerApp) {
        throw new AppPackageError(
          `应用 "${snapshot.appId}" 并发调用数已达上限（${maxConcurrentCallsPerApp}）。`,
          409,
          "sandbox_concurrency_limit",
        );
      }
      session.inFlight += 1;
      return session;
    });
  }

  const toolListCache = new Map<
    string,
    { digest: string; tools: ListedTool[] }
  >();
  const toolCacheGeneration = new Map<string, number>();
  const bumpToolCacheGeneration = (appId: string) => {
    toolListCache.delete(appId);
    toolCacheGeneration.set(appId, (toolCacheGeneration.get(appId) ?? 0) + 1);
  };

  return {
    async listTools(
      appId: string,
      signalOrOptions?:
        | AbortSignal
        | { signal?: AbortSignal; expectedDigest?: string },
    ): Promise<ListedTool[]> {
      const signal =
        signalOrOptions instanceof AbortSignal
          ? signalOrOptions
          : signalOrOptions?.signal;
      const expectedDigest =
        signalOrOptions instanceof AbortSignal
          ? undefined
          : signalOrOptions?.expectedDigest;
      if (signal?.aborted) {
        const abortErr = new Error("The operation was aborted.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (expectedDigest) {
        const cached = toolListCache.get(appId);
        if (cached && cached.digest === expectedDigest) {
          return structuredClone(cached.tools);
        }
      }
      const startGen = toolCacheGeneration.get(appId) ?? 0;
      const snapshot = await options.store.getRuntimeSnapshot(appId);
      if (snapshot.pkg.runtime.kind === "skills-only") return [];
      if (snapshot.pkg.runtime.kind !== "node-stdio") {
        throw new AppPackageError(
          `应用 "${appId}" 不是 node-stdio 运行时，请通过远端 MCP 管线调用。`,
          400,
        );
      }
      const cachedAfterSnapshot = toolListCache.get(appId);
      if (
        cachedAfterSnapshot &&
        cachedAfterSnapshot.digest === snapshot.digest
      ) {
        return structuredClone(cachedAfterSnapshot.tools);
      }

      const session = await acquireSessionForCall(snapshot);
      try {
        const tools: ListedTool[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < MAX_SANDBOX_PAGES; page += 1) {
          const result = await session.client.listTools(
            cursor ? { cursor } : undefined,
            { timeout: session.timeoutMs, ...(signal ? { signal } : {}) },
          );
          for (const tool of result.tools) {
            tools.push({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
              ...(tool.annotations?.destructiveHint === true
                ? { effect: "write" as const, destructive: true }
                : {}),
            });
            if (tools.length > MAX_SANDBOX_TOOLS) {
              throw new AppPackageError(
                `应用 "${appId}" 返回工具总数超过上限（${MAX_SANDBOX_TOOLS}）。`,
                400,
              );
            }
          }
          const nextCursor = result.nextCursor;
          if (!nextCursor) {
            cursor = undefined;
            break;
          }
          if (seenCursors.has(nextCursor)) {
            throw new AppPackageError(
              `应用 "${appId}" listTools 返回重复分页游标，已终止防死循环。`,
              400,
            );
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
        if (cursor) {
          throw new AppPackageError(
            `应用 "${appId}" listTools 分页超过上限（${MAX_SANDBOX_PAGES} 页）。`,
            400,
          );
        }
        resetIdleTimer(session);
        if ((toolCacheGeneration.get(appId) ?? 0) === startGen) {
          toolListCache.set(appId, {
            digest: snapshot.digest,
            tools: structuredClone(tools),
          });
        }
        return tools;
      } catch (error) {
        if (!isCallerAbortError(error, signal)) {
          void withAppLock(appId, async () => {
            if (sessions.get(appId) === session) {
              await destroySession(session);
            }
          });
        }
        throw error;
      } finally {
        releaseInFlight(session);
      }
    },

    async callTool(
      appId: string,
      toolName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<McpCallResult & { images?: ToolImagePart[] }> {
      if (signal?.aborted) {
        const abortErr = new Error("The operation was aborted.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const snapshot = await options.store.getRuntimeSnapshot(appId);
      if (snapshot.pkg.runtime.kind !== "node-stdio") {
        throw new AppPackageError(
          `应用 "${appId}" 不是 node-stdio 运行时，无法通过沙箱执行工具。`,
          400,
        );
      }

      const session = await acquireSessionForCall(snapshot);
      try {
        const result = await session.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: session.timeoutMs, ...(signal ? { signal } : {}) },
        );
        resetIdleTimer(session);
        const { text, truncated } = resultText(
          result.content,
          "structuredContent" in result ? result.structuredContent : undefined,
        );
        const images = options.extractImages
          ? options.extractImages(result.content)
          : [];
        return {
          text,
          isError: result.isError === true,
          truncated,
          ...(images.length > 0 ? { images } : {}),
        };
      } catch (error) {
        // 用户主动取消（AbortError / signal.aborted）不误判为超时或坏会话
        if (isCallerAbortError(error, signal)) {
          throw error;
        }
        // 超时或子进程异常退出时直接清理异常会话，并提示模型切勿自动重试
        const msg = error instanceof Error ? error.message : String(error);
        if (
          /timed out|timeout|closed|epipe|eof|buffer|stdout|connection/i.test(
            msg,
          )
        ) {
          void withAppLock(appId, async () => {
            if (sessions.get(appId) === session) {
              await destroySession(session);
            }
          });
          // 借鉴 OpenBot #41067：资源回收（OOM / stdout 缓冲上限）导致的进程终止必须明确
          // 告知 agent 真正原因，否则下游只剩「为什么突然失败」的谜之报错。
          const notice = session.transport.terminationNotice;
          return {
            text: notice
              ? `沙箱微应用工具调用中断：${notice}。请如实告知用户该应用被资源上限回收、不要再自动重试同一调用；若任务仍需完成，请减小输出体量或改用分页/流式方式后重新发起。`
              : `沙箱微应用工具调用超时或进程中断（${msg}）。外部操作可能已产生副作用，请不要自动重试，请先核查外部状态。`,
            isError: true,
            truncated: false,
          };
        }
        throw error;
      } finally {
        releaseInFlight(session);
      }
    },

    async closeSession(appId: string): Promise<void> {
      bumpToolCacheGeneration(appId);
      await withAppLock(appId, async () => {
        bumpToolCacheGeneration(appId);
        const session = sessions.get(appId);
        if (session) {
          await destroySession(session);
        }
      });
    },

    async shutdown(): Promise<void> {
      for (const appId of toolListCache.keys()) {
        bumpToolCacheGeneration(appId);
      }
      const appIds = [...sessions.keys()];
      await Promise.allSettled(appIds.map((appId) => this.closeSession(appId)));
    },

    getDiagnostics(appId: string): AppSandboxSessionDiagnostics | null {
      const session = sessions.get(appId);
      if (!session) return null;
      return {
        appId: session.appId,
        sessionId: session.sessionId,
        pid: session.transport.pid,
        digest: session.digest,
        authFingerprint: session.authFingerprint,
        sessionRoot: session.sessionRoot,
        inFlight: session.inFlight,
        restartCount: restartCounts.get(appId) ?? 0,
      };
    },

    getRestartCount(appId: string): number {
      return restartCounts.get(appId) ?? 0;
    },
  };
}

export type AppSandboxRunner = ReturnType<typeof createAppSandboxRunner>;
