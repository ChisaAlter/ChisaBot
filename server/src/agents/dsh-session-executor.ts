/**
 * 共享 DSH Host 会话执行器（供 `DshRuntimeAgent` 与 `DshSubagentRunner` 共同复用）。
 *
 * 职责：
 * 1. 验证并获取/重连归属同一 `ownerUserId` 的 `DshHostClient`（复用 `sharedDshClientPool`）；
 * 2. 签发并幂等回收 Tool Gateway capability token；
 * 3. 统一构造模型代理连接配置、工具 JSON Schema 与多模态 user content；
 * 4. 统一消费 `client.follow()` 持久/实时帧并驱动 `DshEventProjection` 与 `client.wait()` 收敛；
 * 5. 统一执行 `stop` 与 `release`，确保断开连接不被误判为会话回收完成，且避免 Bun 裸 `AbortSignal.timeout` 挂起陷阱。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { z } from "zod";
import type {
  DshBindingInput,
  DshEvent,
  DshHostClient,
  DshModelChoice,
} from "../../../runtime/dsh/src/client.mjs";
import { LOCAL_AGENT_RESULT_MARKER } from "../../../shared/local-agents";
import type { AuditInitiator } from "../audit";
import { sharedDshClientPool } from "../conversations/dsh-client-pool";
import {
  DshEventProjection,
  type DshLiveFrame,
  type DshTurnReason,
  isSteerCutReason,
} from "../conversations/dsh-events";
import { loadDshClientModule } from "../conversations/dsh-module-loader";
import type {
  createDshToolGateway,
  DshToolRegistration,
} from "../conversations/tool-gateway";
import type { GrantedTool } from "../plugins/tools";
import { markUntrusted } from "../untrusted-content";

export type DshRuntimeTarget = {
  id: string;
  ownerUserId: string;
  connectionFile: string;
};

/** 首包看门狗默认值（多模型 2 分钟切备，单模型 ×4 = 8 分钟上限），避免上游半开静默挂死。 */
export const DEFAULT_DSH_FIRST_OUTPUT_MS = 120_000;

export const DSH_SETTLEMENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "assistant/message",
  "assistant/attempt",
  "tool/call",
  "tool/result",
  "turn/end",
  "user/message",
  "plugin:chisabot/waiting",
  "plugin:chisabot/loop-stop",
]);

export type DshHealthResponse = Awaited<ReturnType<DshHostClient["health"]>>;

export type DshExtendedHealthSession = {
  sessionId: string;
  runId: string;
  state: string;
  stopped: boolean;
  waiting?: Record<string, unknown>;
  pendingInbox?: number;
  steerCutPending?: boolean;
};

export type DshVerifiedHostConnection = {
  client: DshHostClient;
  endpoint: string;
  health: DshHealthResponse;
};

/**
 * Bun 定时器陷阱安全包装：使用 `AbortController` + `setTimeout` + `.unref?.()`，
 * 避免裸 `AbortSignal.timeout()` 作为唯一活跃定时器时测试进程挂起。
 */
export function createDshTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`DSH request timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

export function dshSessionHasActiveWork(
  session: DshExtendedHealthSession | undefined,
): boolean {
  return Boolean(
    session &&
      !session.stopped &&
      (session.state !== "idle" ||
        Boolean(session.waiting) ||
        (session.pendingInbox ?? 0) > 0 ||
        session.steerCutPending === true),
  );
}

function isSubagentOrWorkerDeliveryMessage(
  message: Message,
  text: string,
): boolean {
  const id = typeof message.id === "string" ? message.id : "";
  return (
    id.startsWith("local-agent-result-") ||
    id.startsWith("worker-result-") ||
    text.includes(LOCAL_AGENT_RESULT_MARKER) ||
    text.includes("⟦chisabot:worker-result:")
  );
}

export function toDshUserContent(
  messages: readonly Message[],
): Parameters<DshHostClient["prompt"]>[0]["content"] {
  const content: Parameters<DshHostClient["prompt"]>[0]["content"] = [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      const text = isSubagentOrWorkerDeliveryMessage(message, message.content)
        ? markUntrusted(message.content, "subagent delivery result")
        : message.content;
      content.push({ type: "text", text });
    } else {
      for (const part of Array.isArray(message.content)
        ? message.content
        : []) {
        if (part.type === "text") {
          const text = isSubagentOrWorkerDeliveryMessage(message, part.text)
            ? markUntrusted(part.text, "subagent delivery result")
            : part.text;
          content.push({ type: "text", text });
        } else if (part.type === "image") {
          const source = part.source as unknown as Record<string, unknown>;
          const data =
            typeof source.data === "string"
              ? source.data
              : source.type === "data" && typeof source.value === "string"
                ? source.value
                : undefined;
          if (!data) {
            throw new Error(
              "Image attachment was not resolved by the authorized host loader.",
            );
          }
          const match = /^data:([^;]+);base64,(.*)$/s.exec(data);
          content.push({
            type: "image",
            mediaType: match?.[1] ?? String(source.mimeType ?? "image/png"),
            data: match?.[2] ?? data,
          });
        } else {
          throw new Error(
            `The attachment type ${part.type} requires a host content projection before DSH admission.`,
          );
        }
      }
    }
  }
  return content;
}

export function toDshToolDefinitions(
  tools: readonly GrantedTool[],
): DshBindingInput["tools"] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: z.toJSONSchema(tool.parameters, { io: "input" }),
  }));
}

export function buildDshModelConnectionConfig(input: {
  toolGatewayUrl: string;
  capability: string;
  provider: "openai" | "anthropic";
  baseUrl: string;
  plan?: { provider: string; endpoint: URL };
  models: Record<string, unknown>[];
}): NonNullable<DshBindingInput["connection"]> {
  const isAnthropicDirect = input.provider === "anthropic" && !input.plan;
  return {
    api: isAnthropicDirect ? "anthropic-messages" : "openai-completions",
    // Anthropic's SDK appends /v1/messages; OpenAI's SDK appends /chat/completions.
    baseURL: `${input.toolGatewayUrl.replace(/\/$/, "")}/model${isAnthropicDirect ? "" : "/v1"}`,
    apiKey: input.capability,
    modelProxy: true,
    target: {
      provider: input.plan?.provider ?? input.provider,
      baseUrl: input.plan
        ? `${input.plan.endpoint.origin}${input.plan.endpoint.pathname}`
        : input.baseUrl,
    },
    models: input.models,
  };
}

/** 从 `target.connectionFile` 获取并验证 `DshHostClient` 的归属与协议版本。 */
export async function acquireVerifiedDshHost(input: {
  target: DshRuntimeTarget;
  actorId: string;
}): Promise<DshVerifiedHostConnection> {
  if (input.target.ownerUserId !== input.actorId) {
    throw new Error("DSH runtime owner does not match the request.");
  }
  const parsed = JSON.parse(
    await readFile(input.target.connectionFile, "utf8"),
  ) as { endpoint: string };
  const client = await sharedDshClientPool.acquire(parsed.endpoint);
  try {
    const health = client.lastHealth ?? (await client.health());
    if (health.ownerUserId !== input.actorId || health.protocol !== 1) {
      throw new Error("DSH owner or plugin protocol does not match.");
    }
    return { client, endpoint: parsed.endpoint, health };
  } catch (error) {
    await sharedDshClientPool.invalidate(client);
    throw error;
  }
}

/** 断线重连并严格核对 Host generation 与 ownerUserId，防止旧代次续跑。 */
export async function reconnectVerifiedDshHost(input: {
  target: DshRuntimeTarget;
  actorId: string;
  expectedGeneration: string;
  getCurrentClient: () => DshHostClient;
  setCurrentClient: (client: DshHostClient, endpoint: string) => void;
  signal: AbortSignal;
  maxDurationMs?: number;
  onReconnecting?: () => void;
  onHostRestarted?: (current: DshHealthResponse) => Promise<void> | void;
  onReconnectTimeout?: () => Promise<void> | void;
}): Promise<boolean> {
  input.onReconnecting?.();
  let backoffMs = 250;
  const startedAt = Date.now();
  while (!input.signal.aborted) {
    if (
      input.maxDurationMs !== undefined &&
      Date.now() - startedAt > input.maxDurationMs
    ) {
      await input.onReconnectTimeout?.();
      throw new Error(
        "执行内核持续不可达，本轮按未完成收尾。已完成的操作保留；未确认的操作需要核对后再继续。",
      );
    }
    try {
      // Host 重启可能轮换启动令牌，必须重读 connectionFile 且绝不复用旧 cookie。
      const address = JSON.parse(
        await readFile(input.target.connectionFile, "utf8"),
      ) as { endpoint: string };
      const { DshHostClient: Client } = await loadDshClientModule();
      const next = await Client.connect(address.endpoint);
      let current: DshHealthResponse;
      try {
        current = await next.health();
      } catch (healthError) {
        await next.close().catch(() => {});
        throw healthError;
      }
      if (
        current.generation !== input.expectedGeneration ||
        current.ownerUserId !== input.actorId
      ) {
        await sharedDshClientPool.invalidate(next);
        await input.onHostRestarted?.(current);
        throw new Error(
          "DSH_HOST_RESTARTED: 运行内核已重启，这一轮需要恢复核对。",
        );
      }
      const old = input.getCurrentClient();
      input.setCurrentClient(next, address.endpoint);
      await sharedDshClientPool.invalidate(old);
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("DSH_HOST_RESTARTED:")
      ) {
        throw error;
      }
      try {
        await delay(backoffMs, undefined, { signal: input.signal });
      } catch {
        return false;
      }
      backoffMs = Math.min(backoffMs * 2, 5000);
    }
  }
  return false;
}

/** 签发并幂等管理 Tool Gateway capability token。 */
export function registerDshGatewayCapability(
  gateway: ReturnType<typeof createDshToolGateway>,
  registration: DshToolRegistration,
): { capability: string; close: () => void } {
  const registered = gateway.register(registration);
  let closed = false;
  return {
    capability: registered.capability,
    close: () => {
      if (closed) return;
      closed = true;
      registered.close();
    },
  };
}

/** 发送停止指令到 DSH Host（单次执行内可由调用方缓存 promise 去重）。 */
export async function sendDshStop(input: {
  client?: DshHostClient;
  sessionId?: string;
  runId: string;
  timeoutMs?: number;
}): Promise<boolean> {
  if (!input.client || !input.sessionId) return false;
  const timeout = createDshTimeoutSignal(input.timeoutMs ?? 10_000);
  try {
    const res = await input.client.stop(
      input.sessionId,
      input.runId,
      timeout.signal,
    );
    return res.accepted === true;
  } finally {
    timeout.dispose();
  }
}

/**
 * 释放 DSH 会话占用并按连接健康度归还或销毁连接池句柄。
 * 返回 `released` 明确告知调用方 Host 是否确认完成会话回收（断连绝不误判为已清理）。
 */
export async function releaseDshSessionAndClient(input: {
  client?: DshHostClient;
  endpoint?: string;
  sessionId?: string;
  runId: string;
  settled: boolean;
  aborted: boolean;
  releaseTimeoutMs?: number;
}): Promise<{ released: boolean }> {
  let released = false;
  if (input.settled && input.client && input.sessionId) {
    const timeout = createDshTimeoutSignal(input.releaseTimeoutMs ?? 10_000);
    try {
      const res = await input.client.release(
        input.sessionId,
        input.runId,
        timeout.signal,
      );
      released = res?.released === true;
    } catch {
      released = false;
    } finally {
      timeout.dispose();
    }
  }
  if (input.client) {
    if (
      input.settled &&
      !input.aborted &&
      input.endpoint &&
      input.client.isConnected
    ) {
      sharedDshClientPool.release(input.endpoint, input.client);
    } else {
      await sharedDshClientPool.invalidate(input.client);
    }
  }
  return { released };
}

export type PendingChildDisposal = {
  target: DshRuntimeTarget;
  actorId: string;
  sessionId: string;
  runId: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  journalPath: string;
  createdAt: number;
  updatedAt: number;
};

const MAX_PENDING_DISPOSAL_RETRIES = 12;
const PENDING_DISPOSAL_JOURNAL_FILENAME = "pending-child-disposals.json";
const pendingChildDisposals = new Map<string, PendingChildDisposal>();
const loadedDisposalJournals = new Set<string>();
const journalWriteQueues = new Map<string, Promise<void>>();
let pendingDisposalTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDisposalSweepRunning = false;

function disposalKey(targetId: string, sessionId: string): string {
  return `${targetId}:${sessionId}`;
}

function disposalJournalPathForConnection(connectionFile: string): string {
  return path.join(
    path.dirname(path.resolve(connectionFile)),
    PENDING_DISPOSAL_JOURNAL_FILENAME,
  );
}

async function persistDisposalJournal(journalPath: string): Promise<void> {
  const prev = journalWriteQueues.get(journalPath) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const items = [...pendingChildDisposals.values()].filter(
        (item) => item.journalPath === journalPath,
      );
      await mkdir(path.dirname(journalPath), { recursive: true, mode: 0o700 });
      const tmp = `${journalPath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: 1, items }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmp, journalPath);
    });
  journalWriteQueues.set(journalPath, next);
  await next;
}

/** 从指定目录加载跨重启持久化的待销毁 DSH 一次性子会话记录。 */
export async function loadPendingDshChildDisposals(
  journalDir: string,
): Promise<number> {
  const journalPath = path.join(
    path.resolve(journalDir),
    PENDING_DISPOSAL_JOURNAL_FILENAME,
  );
  loadedDisposalJournals.add(journalPath);
  let parsed: { items?: unknown } | null = null;
  try {
    parsed = JSON.parse(await readFile(journalPath, "utf8")) as {
      items?: unknown;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    return 0;
  }
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  let loaded = 0;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<PendingChildDisposal>;
    if (
      !item.target?.id ||
      !item.target.connectionFile ||
      !item.target.ownerUserId ||
      typeof item.actorId !== "string" ||
      typeof item.sessionId !== "string" ||
      typeof item.runId !== "string"
    ) {
      continue;
    }
    const key = disposalKey(item.target.id, item.sessionId);
    if (!pendingChildDisposals.has(key)) {
      pendingChildDisposals.set(key, {
        target: item.target,
        actorId: item.actorId,
        sessionId: item.sessionId,
        runId: item.runId,
        attempts:
          typeof item.attempts === "number" && item.attempts >= 0
            ? item.attempts
            : 0,
        maxAttempts:
          typeof item.maxAttempts === "number" && item.maxAttempts > 0
            ? item.maxAttempts
            : MAX_PENDING_DISPOSAL_RETRIES,
        lastError: typeof item.lastError === "string" ? item.lastError : null,
        journalPath,
        createdAt:
          typeof item.createdAt === "number" ? item.createdAt : Date.now(),
        updatedAt:
          typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
      });
      loaded += 1;
    }
  }
  if (loaded > 0) schedulePendingDisposalRetry(1_500);
  return loaded;
}

/** 仅供测试/运维核验当前内存与持久化待销毁项。 */
export function listPendingDshChildDisposals(): PendingChildDisposal[] {
  return [...pendingChildDisposals.values()].map((item) => ({ ...item }));
}

/** 仅供测试清理内存缓存（不删磁盘日志，便于模拟进程重启后重新加载）。 */
export function resetPendingDshChildDisposalMemoryCache(): void {
  if (pendingDisposalTimer !== undefined) {
    clearTimeout(pendingDisposalTimer);
    pendingDisposalTimer = undefined;
  }
  pendingChildDisposals.clear();
  loadedDisposalJournals.clear();
}

function schedulePendingDisposalRetry(delayMs = 1_500): void {
  if (pendingDisposalTimer !== undefined) return;
  const hasRetryable = [...pendingChildDisposals.values()].some(
    (item) => item.attempts < item.maxAttempts,
  );
  if (!hasRetryable) return;
  pendingDisposalTimer = setTimeout(() => {
    pendingDisposalTimer = undefined;
    void retryPendingDshChildDisposals().catch(() => {});
  }, delayMs);
  pendingDisposalTimer.unref?.();
}

/**
 * 重试此前未能即时确认持久化销毁的一次性 DSH 子会话句柄。
 * - 支持加载指定目录的持久化日志以跨重启恢复；
 * - 只有 Host 明确确证磁盘已删除或 `ENOENT` 时才移出持久日志；
 * - 仍有未确证且未超限项时自动以指数退避安排下一轮有界扫描。
 */
export async function retryPendingDshChildDisposals(options?: {
  journalDirs?: readonly string[];
}): Promise<{
  attempted: number;
  confirmed: number;
  remaining: number;
  exhausted: number;
}> {
  if (options?.journalDirs?.length) {
    for (const dir of options.journalDirs) {
      await loadPendingDshChildDisposals(dir);
    }
  }
  if (pendingDisposalSweepRunning) {
    const remaining = pendingChildDisposals.size;
    const exhausted = [...pendingChildDisposals.values()].filter(
      (i) => i.attempts >= i.maxAttempts,
    ).length;
    return { attempted: 0, confirmed: 0, remaining, exhausted };
  }
  pendingDisposalSweepRunning = true;
  let attempted = 0;
  let confirmed = 0;
  const touchedJournals = new Set<string>();
  try {
    for (const [key, item] of [...pendingChildDisposals.entries()]) {
      if (item.attempts >= item.maxAttempts) continue;
      attempted += 1;
      item.attempts += 1;
      item.updatedAt = Date.now();
      touchedJournals.add(item.journalPath);
      const outcome = await disposeDshChildSessionAndClient({
        target: item.target,
        actorId: item.actorId,
        sessionId: item.sessionId,
        runId: item.runId,
        settled: true,
        aborted: false,
        maxAttempts: 2,
        enqueueRetryOnFailure: false,
      });
      if (outcome.disposed) {
        pendingChildDisposals.delete(key);
        confirmed += 1;
      } else {
        item.lastError = outcome.error ?? item.lastError ?? "disposal_unconfirmed";
      }
    }
    for (const jp of touchedJournals) {
      await persistDisposalJournal(jp).catch(() => {});
    }
  } finally {
    pendingDisposalSweepRunning = false;
  }

  const retryableItems = [...pendingChildDisposals.values()].filter(
    (i) => i.attempts < i.maxAttempts,
  );
  if (retryableItems.length > 0) {
    const minAttempts = Math.min(...retryableItems.map((i) => i.attempts));
    const nextDelay = Math.min(30_000, 1_500 * 2 ** Math.min(4, minAttempts));
    schedulePendingDisposalRetry(nextDelay);
  }

  return {
    attempted,
    confirmed,
    remaining: pendingChildDisposals.size,
    exhausted: [...pendingChildDisposals.values()].filter(
      (i) => i.attempts >= i.maxAttempts,
    ).length,
  };
}

/**
 * 一次性 DSH 子会话专用持久化销毁：
 * 优先调用 Host 的 `dispose` 路由彻底驱逐内存句柄并删除持久化 JSONL 目录，
 * 支持有界重试与断线重连确认；若在有界重试内仍未确认销毁，将待回收项持久化落盘并按有界指数退避推进到确证终态。
 */
export async function disposeDshChildSessionAndClient(input: {
  client?: DshHostClient;
  endpoint?: string;
  target?: DshRuntimeTarget;
  actorId?: string;
  sessionId?: string;
  runId: string;
  settled: boolean;
  aborted: boolean;
  disposeTimeoutMs?: number;
  maxAttempts?: number;
  enqueueRetryOnFailure?: boolean;
}): Promise<{ disposed: boolean; removedDisk: boolean; error?: string | null }> {
  let disposed = false;
  let removedDisk = false;
  let lastError: string | null = null;
  let activeClient = input.client;
  let activeEndpoint = input.endpoint;
  const maxAttempts = Math.max(1, Math.min(5, input.maxAttempts ?? 3));

  if (input.target?.connectionFile) {
    const journalPath = disposalJournalPathForConnection(
      input.target.connectionFile,
    );
    if (!loadedDisposalJournals.has(journalPath)) {
      await loadPendingDshChildDisposals(path.dirname(journalPath)).catch(
        () => 0,
      );
    }
  }

  if (input.sessionId) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!activeClient && input.target && input.actorId) {
        try {
          const host = await acquireVerifiedDshHost({
            target: input.target,
            actorId: input.actorId,
          });
          activeClient = host.client;
          activeEndpoint = host.endpoint;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          activeClient = undefined;
        }
      }
      if (!activeClient) {
        if (attempt < maxAttempts) {
          await delay(attempt * 120);
          continue;
        }
        break;
      }
      const timeout = createDshTimeoutSignal(input.disposeTimeoutMs ?? 10_000);
      try {
        const res = await activeClient.dispose(
          input.sessionId,
          input.runId,
          timeout.signal,
        );
        if (res?.disposed === true) {
          disposed = true;
          removedDisk = res.removedDisk === true;
          lastError = null;
          break;
        }
        lastError = "Host did not confirm disposable session removal.";
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // 若远端仍在收尾或连接抖动，先尽力 stop 并按退避重试确认持久化销毁。
        await sendDshStop({
          client: activeClient,
          sessionId: input.sessionId,
          runId: input.runId,
          timeoutMs: 3_000,
        }).catch(() => {});
        if (
          activeClient &&
          !activeClient.isConnected &&
          input.target &&
          input.actorId
        ) {
          await sharedDshClientPool.invalidate(activeClient);
          activeClient = undefined;
          activeEndpoint = undefined;
        }
      } finally {
        timeout.dispose();
      }
      if (attempt < maxAttempts) {
        await delay(attempt * 150);
      }
    }
  }

  if (activeClient) {
    if (
      disposed &&
      input.settled &&
      !input.aborted &&
      activeEndpoint &&
      activeClient.isConnected
    ) {
      sharedDshClientPool.release(activeEndpoint, activeClient);
    } else {
      await sharedDshClientPool.invalidate(activeClient);
    }
  }

  if (
    disposed &&
    input.sessionId &&
    input.target &&
    pendingChildDisposals.has(disposalKey(input.target.id, input.sessionId))
  ) {
    const key = disposalKey(input.target.id, input.sessionId);
    const existing = pendingChildDisposals.get(key);
    pendingChildDisposals.delete(key);
    if (existing) {
      await persistDisposalJournal(existing.journalPath).catch(() => {});
    }
  }

  if (
    !disposed &&
    input.sessionId &&
    input.target &&
    input.actorId &&
    input.enqueueRetryOnFailure !== false
  ) {
    const key = disposalKey(input.target.id, input.sessionId);
    const journalPath = disposalJournalPathForConnection(
      input.target.connectionFile,
    );
    const existing = pendingChildDisposals.get(key);
    const now = Date.now();
    pendingChildDisposals.set(key, {
      target: input.target,
      actorId: input.actorId,
      sessionId: input.sessionId,
      runId: input.runId,
      attempts: existing?.attempts ?? 0,
      maxAttempts: existing?.maxAttempts ?? MAX_PENDING_DISPOSAL_RETRIES,
      lastError,
      journalPath,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    await persistDisposalJournal(journalPath).catch(() => {});
    schedulePendingDisposalRetry(1_500);
  }

  return { disposed, removedDisk, error: lastError };
}

export type DshFollowConsumerOptions = {
  sessionId: string;
  projection: DshEventProjection;
  signal: AbortSignal;
  getClient: () => DshHostClient;
  reconnect: () => Promise<void>;
  onSnapshotApplied?: (followedClient: DshHostClient) => void;
  onDurableEvent?: (event: DshEvent) => void;
  onProjectionUnrecoverable: (error: Error) => Promise<void> | void;
  onFatalError: (error: unknown) => void;
  maxProjectionFailures?: number;
};

/**
 * 共享 `follow()` 流式帧消费循环：处理 `snapshot`、`event` 与 `assistant-stream` 帧、
 * 持久事件补齐、投影异常计数与透明断线重连。
 */
export async function consumeDshFollowStream(
  options: DshFollowConsumerOptions,
): Promise<void> {
  const maxProjectionFailures = options.maxProjectionFailures ?? 3;
  let projectionFailures = 0;

  while (!options.signal.aborted) {
    try {
      const followedClient = options.getClient();
      for await (const frame of followedClient.follow(
        options.sessionId,
        options.signal,
      )) {
        if (frame.type === "snapshot") {
          if (frame.cursor > options.projection.cursor) {
            const missing = await followedClient.eventsAfter(
              options.sessionId,
              options.projection.cursor,
              frame.cursor,
              options.signal,
            );
            for (const record of missing.records) {
              options.projection.durable(record.event);
              options.onDurableEvent?.(record.event);
            }
          }
          options.projection.restoreLive(frame.assistantStream);
          options.onSnapshotApplied?.(followedClient);
        } else if (frame.type === "event") {
          // 连续的非结算事件直接即时投影，结算事件通过 eventsAfter 校验持久落盘。
          if (frame.event.seq > options.projection.cursor) {
            if (
              frame.event.seq === options.projection.cursor + 1 &&
              !DSH_SETTLEMENT_EVENT_TYPES.has(frame.event.type)
            ) {
              options.projection.durable(frame.event);
              options.onDurableEvent?.(frame.event);
            } else {
              const missing = await followedClient.eventsAfter(
                options.sessionId,
                options.projection.cursor,
                frame.event.seq,
                options.signal,
              );
              for (const record of missing.records) {
                options.projection.durable(record.event);
                options.onDurableEvent?.(record.event);
              }
            }
          }
        } else {
          options.projection.live(frame.frame as DshLiveFrame);
        }
      }
      if (!options.signal.aborted) {
        throw new Error("DSH observation disconnected.");
      }
    } catch (error) {
      if (options.signal.aborted) return;
      if (
        error instanceof Error &&
        /DSH.*(gap|chunk|stream|settlement|prefix|baseline)|settled DSH/i.test(
          error.message,
        )
      ) {
        projectionFailures++;
        if (projectionFailures >= maxProjectionFailures) {
          const fatal = new Error(
            "DSH 输出协议无法恢复，已停止这一轮。已完成的操作保留，请查看运行记录。",
          );
          await options.onProjectionUnrecoverable(fatal);
          return;
        }
      }
      try {
        await options.reconnect();
      } catch (failure) {
        options.onFatalError(failure);
        return;
      }
    }
  }
}

export type DshIsolatedSessionOptions = {
  target: DshRuntimeTarget;
  gateway: ReturnType<typeof createDshToolGateway>;
  toolGatewayUrl: string;
  actorId: string;
  botId: string;
  threadId: string;
  runId: string;
  systemPrompt: string;
  taskPrompt: string;
  tools: readonly GrantedTool[];
  connection: {
    provider: "openai" | "anthropic";
    baseUrl: string;
    model: string;
    plan?: { provider: string; endpoint: URL };
  };
  models: Array<{
    id: string;
    contextWindow: number;
    maxTokens: number;
    input: string[];
  }>;
  primary: DshModelChoice;
  fallbacks?: DshModelChoice[];
  contextWindow: number;
  modelProxy: (body: unknown, signal: AbortSignal) => Promise<Response>;
  initiator?: AuditInitiator;
  signal: AbortSignal;
  timeoutMs?: number;
  onEvent?: (event: BaseEvent) => void;
};

export type DshIsolatedSessionResult = {
  sessionId: string;
  runId: string;
  ok: boolean;
  aborted: boolean;
  released: boolean;
  summary: string;
  error: string | null;
  reason: DshTurnReason | undefined;
  usage: Record<string, unknown> | undefined;
  messages: Message[];
};

function extractFinalAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (typeof msg.content === "string" && msg.content.trim()) {
      return msg.content.trim();
    }
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter((part) => part.type === "text" && "text" in part)
        .map((part) => String((part as { text: unknown }).text))
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

/**
 * 在隔离的私有 DSH child session 中执行一次完整任务（不触碰父线程租约与 `ConversationBindings`），
 * 专供 `builtin:dsh` 子代理执行器使用。
 */
export async function runIsolatedDshSession(
  options: DshIsolatedSessionOptions,
): Promise<DshIsolatedSessionResult> {
  const sessionId = randomUUID();
  const bindingId = randomUUID();
  const requestId = `subagent:${options.runId}:${randomUUID().slice(0, 8)}`;
  const toolAbort = new AbortController();
  const followAbort = new AbortController();
  const internalAbort = new AbortController();
  let client: DshHostClient | undefined;
  let endpoint: string | undefined;
  let capability: { capability: string; close: () => void } | undefined;
  let settled = false;
  let stopping: Promise<boolean> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const stopSession = () => {
    if (!internalAbort.signal.aborted) {
      internalAbort.abort(options.signal.reason ?? new Error("已停止"));
    }
    if (!toolAbort.signal.aborted) {
      toolAbort.abort(internalAbort.signal.reason);
    }
    if (client) {
      stopping ??= sendDshStop({
        client,
        sessionId,
        runId: options.runId,
      }).catch(() => {
        stopping = undefined;
        return false;
      });
    }
    return stopping;
  };

  const onOuterAbort = () => {
    void stopSession();
  };
  options.signal.addEventListener("abort", onOuterAbort, { once: true });
  if (options.signal.aborted) onOuterAbort();

  if (options.timeoutMs && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      void stopSession();
    }, options.timeoutMs);
    timeoutTimer.unref?.();
  }

  let projection: DshEventProjection | undefined;
  let streamError: unknown;
  let cleanupPromise: Promise<boolean> | undefined;

  const cleanup = (): Promise<boolean> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onOuterAbort);
      followAbort.abort();
      capability?.close();
      toolAbort.abort();
      // 即使在异常或停止路径，也先 stop 再持久化销毁一次性子会话（含内存驱逐与磁盘 JSONL 目录清理）。
      if (!settled && client) {
        await sendDshStop({ client, sessionId, runId: options.runId }).catch(
          () => {},
        );
        settled = true;
      }
      if (!client) {
        // Host 尚未连上、未创建远端会话，无持久化句柄需要回收。
        return true;
      }
      const disposeOutcome = await disposeDshChildSessionAndClient({
        client,
        endpoint,
        target: options.target,
        actorId: options.actorId,
        sessionId,
        runId: options.runId,
        settled,
        aborted: internalAbort.signal.aborted,
      });
      if (!disposeOutcome.disposed) {
        await options.gateway.abandonRun(options.runId).catch(() => {});
      }
      return disposeOutcome.disposed;
    })();
    return cleanupPromise;
  };

  try {
    if (internalAbort.signal.aborted) {
      throw new Error(timedOut ? "DSH 子代理执行超时。" : "DSH 子代理已停止。");
    }

    const host = await acquireVerifiedDshHost({
      target: options.target,
      actorId: options.actorId,
    });
    client = host.client;
    endpoint = host.endpoint;
    const expectedGeneration = host.health.generation;

    const syntheticInput: RunAgentInput = {
      threadId: options.threadId,
      runId: options.runId,
      state: {},
      messages: [
        {
          id: requestId,
          role: "user",
          content: options.taskPrompt,
        },
      ],
      tools: [],
      context: [],
      forwardedProps: {
        chisabotExecutionRole: "subagent",
      },
    };

    const identity = {
      sessionId,
      runId: options.runId,
      threadId: options.threadId,
      botId: options.botId,
      actorId: options.actorId,
      revision: 1,
      generation: expectedGeneration,
    };

    capability = registerDshGatewayCapability(options.gateway, {
      bindingId,
      identity,
      input: syntheticInput,
      tools: options.tools,
      signal: toolAbort.signal,
      supportsImages: false,
      modelProxy: options.modelProxy,
      continuationMessages: async (throughSeq) => {
        if (!projection || !client) {
          throw new Error("The DSH subagent observer is not ready.");
        }
        const missing = await client.eventsAfter(
          sessionId,
          projection.cursor,
          throughSeq,
          toolAbort.signal,
        );
        for (const record of missing.records) {
          projection.durable(record.event);
        }
        return projection.snapshot();
      },
      ...(options.initiator ? { initiator: options.initiator } : {}),
    });

    const request: DshBindingInput = {
      ...identity,
      prompt: options.systemPrompt,
      toolCapability: capability.capability,
      steering: false,
      disposable: true,
      model: {
        primary: options.primary,
        ...(options.fallbacks?.length ? { fallbacks: options.fallbacks } : {}),
        firstOutputMs: DEFAULT_DSH_FIRST_OUTPUT_MS,
        contextWindow: options.contextWindow,
      },
      connection: buildDshModelConnectionConfig({
        toolGatewayUrl: options.toolGatewayUrl,
        capability: capability.capability,
        provider: options.connection.provider,
        baseUrl: options.connection.baseUrl,
        plan: options.connection.plan,
        models: options.models,
      }),
      tools: toDshToolDefinitions(options.tools),
    };

    if (internalAbort.signal.aborted) {
      throw new Error(timedOut ? "DSH 子代理执行超时。" : "DSH 子代理已停止。");
    }

    await client.bind(request);
    const page = await client.eventsAfter(sessionId, -1);

    const activeProjection = new DshEventProjection(
      sessionId,
      (event) => options.onEvent?.(event),
      syntheticInput.messages,
      new Set([requestId]),
    );
    projection = activeProjection;
    activeProjection.baseline(page.records, page.cursor);

    let openedResolve!: () => void;
    let openedReject!: (err: unknown) => void;
    const opened = new Promise<void>((resolve, reject) => {
      openedResolve = resolve;
      openedReject = reject;
    });

    let reconnecting: Promise<void> | undefined;
    const reconnect = () =>
      (reconnecting ??= (async () => {
        await reconnectVerifiedDshHost({
          target: options.target,
          actorId: options.actorId,
          expectedGeneration,
          getCurrentClient: () => {
            if (!client) throw new Error("DSH client unavailable.");
            return client;
          },
          setCurrentClient: (nextClient, nextEndpoint) => {
            client = nextClient;
            endpoint = nextEndpoint;
          },
          signal: followAbort.signal,
          maxDurationMs: 60_000,
        });
      })().finally(() => {
        reconnecting = undefined;
      }));

    const observing = consumeDshFollowStream({
      sessionId,
      projection: activeProjection,
      signal: followAbort.signal,
      getClient: () => {
        if (!client) throw new Error("DSH client unavailable.");
        return client;
      },
      reconnect,
      onSnapshotApplied: () => openedResolve(),
      onProjectionUnrecoverable: async (fatal) => {
        streamError = fatal;
        await stopSession();
        openedReject(fatal);
      },
      onFatalError: (err) => {
        streamError = err;
        openedReject(err);
      },
    });

    await opened;

    if (internalAbort.signal.aborted) {
      throw new Error(timedOut ? "DSH 子代理执行超时。" : "DSH 子代理已停止。");
    }

    await client.prompt({
      sessionId,
      requestId,
      mode: "queue",
      content: toDshUserContent(syntheticInput.messages),
    });

    let idleProbes = 0;
    for (;;) {
      if (streamError) throw streamError;
      let waitRes: { reason: string };
      try {
        if (internalAbort.signal.aborted) {
          await stopSession();
        }
        waitRes = await client.wait(sessionId, {
          timeoutMs: 10_000,
          afterSeq: activeProjection.cursor,
        });
      } catch {
        if (streamError) throw streamError;
        await reconnect();
        waitRes = { reason: "timeout" };
      }
      if (waitRes.reason === "timeout") {
        let sawTurnEnd = false;
        try {
          const catchup = await client.eventsAfter(
            sessionId,
            activeProjection.cursor,
          );
          for (const record of catchup.records) {
            if (record.event.seq > activeProjection.cursor) {
              activeProjection.durable(record.event);
              if (record.event.type === "turn/end") sawTurnEnd = true;
            }
          }
        } catch {
          // 下一次 wait/reconnect 接管
        }
        if (sawTurnEnd) break;
        let alive = true;
        try {
          const status = await client.health();
          const s = status.sessions.find((x) => x.sessionId === sessionId) as
            | DshExtendedHealthSession
            | undefined;
          alive = dshSessionHasActiveWork(s);
        } catch {
          // 探活失败继续等待
        }
        if (alive) {
          idleProbes = 0;
        } else {
          idleProbes += 1;
          if (idleProbes >= 2) break;
        }
        continue;
      }
      break;
    }

    if (internalAbort.signal.aborted) {
      await options.gateway.whenIdle(options.threadId, options.runId);
    }

    const finalCatchup = await client
      .eventsAfter(sessionId, activeProjection.cursor)
      .catch(() => ({ cursor: activeProjection.cursor, records: [] }));
    for (const record of finalCatchup.records) {
      if (record.event.seq > activeProjection.cursor) {
        activeProjection.durable(record.event);
      }
    }

    settled = true;
    followAbort.abort();
    await observing;
    if (streamError) throw streamError;

    const messages = activeProjection.snapshot();
    const summary = extractFinalAssistantText(messages);
    const reason = activeProjection.lastReason;
    const aborted =
      internalAbort.signal.aborted ||
      (reason?.kind === "aborted" && !isSteerCutReason(reason));
    const failed =
      !aborted && (reason?.kind === "error" || reason?.kind === "interrupted");

    const released = await cleanup();
    const disposalUnconfirmed = !released;
    return {
      sessionId,
      runId: options.runId,
      ok: !aborted && !failed && !disposalUnconfirmed,
      aborted,
      released,
      summary,
      error: aborted
        ? timedOut
          ? "DSH 子代理执行超时，已停止。"
          : "DSH 子代理已停止。"
        : failed
          ? (reason?.error?.message ?? "DSH 子代理执行中断。")
          : disposalUnconfirmed
            ? "DSH 一次性子会话未能确认持久化销毁，已保留回收重试并阻止标记完成。"
            : null,
      reason,
      usage: activeProjection.usage,
      messages,
    };
  } finally {
    await cleanup();
  }
}
