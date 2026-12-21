import { useCallback, useSyncExternalStore } from "react";
import { currentDraftFileAccount } from "@/lib/chat/ui-memory";
import { registerEnvironmentResetHook } from "@/lib/deployment/reset-environment-state";

export const THREAD_REASONING_EFFORTS = [
  "default",
  "none",
  "low",
  "medium",
  "high",
] as const;

export type ThreadReasoningEffort = (typeof THREAD_REASONING_EFFORTS)[number];

export type ThreadReasoningOverride = {
  readonly reasoningEffort?: ThreadReasoningEffort;
};

export type ForwardedReasoningOverride = {
  readonly reasoningEffort: ThreadReasoningEffort;
};

export type ThreadReasoningEffortOption = {
  readonly value: ThreadReasoningEffort;
  readonly shortLabel: string;
  readonly label: string;
  readonly description: string;
  /** 微型刻度点亮格数（0..3），default 为跟随态。 */
  readonly ticks: 0 | 1 | 2 | 3;
};

export const THREAD_REASONING_EFFORT_OPTIONS: readonly ThreadReasoningEffortOption[] =
  [
    {
      value: "default",
      shortLabel: "默认",
      label: "跟随模型默认",
      description: "按当前模型或路由的默认策略自动决定",
      ticks: 0,
    },
    {
      value: "none",
      shortLabel: "极快",
      label: "关闭或极快",
      description: "跳过深度推理，以最快速度直接回复",
      ticks: 0,
    },
    {
      value: "low",
      shortLabel: "低",
      label: "轻度思考",
      description: "简短梳理要点，兼顾响应速度与准确度",
      ticks: 1,
    },
    {
      value: "medium",
      shortLabel: "中",
      label: "均衡思考",
      description: "多步分析与权衡，适合常规编程与推理",
      ticks: 2,
    },
    {
      value: "high",
      shortLabel: "高",
      label: "深度思考",
      description: "充分推演复杂架构、难题排障与严谨证明",
      ticks: 3,
    },
  ] as const;

export const EMPTY_THREAD_REASONING_OVERRIDE: ThreadReasoningOverride =
  Object.freeze({});

const STORAGE_PREFIX = "chisabot-thread-reasoning-overrides:v1:";
const MAX_STORED_THREADS = 120;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

type StoredOverrideEntry = {
  readonly snapshot: ThreadReasoningOverride;
  readonly updatedAt: number;
};

type AccountBucket = Map<string, StoredOverrideEntry>;

const bucketsByAccount = new Map<string, AccountBucket>();
const listenersByThread = new Map<string, Set<() => void>>();
const globalListeners = new Set<() => void>();

let explicitOverrideAccountId: string | null = null;
let syncedAuthAccountId: string | null = null;

export function isThreadReasoningEffort(
  value: unknown,
): value is ThreadReasoningEffort {
  return (
    typeof value === "string" &&
    (THREAD_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

export function getThreadReasoningEffortOption(
  effort: ThreadReasoningEffort | undefined,
): ThreadReasoningEffortOption {
  const normalized = effort ?? "default";
  return (
    THREAD_REASONING_EFFORT_OPTIONS.find((item) => item.value === normalized) ??
    THREAD_REASONING_EFFORT_OPTIONS[0]
  );
}

export function newTopicThreadKey(agentId: string): string {
  return `new:${agentId}`;
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function storageKeyForAccount(accountKey: string): string {
  return `${STORAGE_PREFIX}${JSON.stringify(accountKey)}`;
}

export function resolveThreadReasoningAccount(
  explicitAccountId?: string | null,
): string {
  if (typeof explicitAccountId === "string" && explicitAccountId.trim()) {
    return explicitAccountId.trim();
  }
  if (explicitOverrideAccountId) {
    return explicitOverrideAccountId;
  }
  if (syncedAuthAccountId) {
    return syncedAuthAccountId;
  }
  const draftAccount = currentDraftFileAccount();
  if (draftAccount?.trim()) {
    return draftAccount.trim();
  }
  return "__default__";
}

function notifyAllListeners(): void {
  for (const listener of [...globalListeners]) listener();
  for (const set of listenersByThread.values()) {
    for (const listener of [...set]) listener();
  }
}

function notifyThreadListeners(threadId: string): void {
  for (const listener of [...globalListeners]) listener();
  const set = listenersByThread.get(threadId);
  if (!set) return;
  for (const listener of [...set]) listener();
}

/** 显式切换覆盖存储所属账号（多账号隔离测试或账号切换钩子调用）。 */
export function setThreadReasoningAccount(accountId: string | null): void {
  const normalized =
    typeof accountId === "string" && accountId.trim() ? accountId.trim() : null;
  if (explicitOverrideAccountId === normalized) return;
  explicitOverrideAccountId = normalized;
  notifyAllListeners();
}

/** 从认证上下文同步当前登录用户 ID（当未显式调用 setDraftFileAccount 时作为账号隔离兜底）。 */
export function syncThreadReasoningAccount(
  accountId: string | null | undefined,
): void {
  const normalized =
    typeof accountId === "string" && accountId.trim() ? accountId.trim() : null;
  if (syncedAuthAccountId === normalized) return;
  const before = resolveThreadReasoningAccount();
  syncedAuthAccountId = normalized;
  const after = resolveThreadReasoningAccount();
  if (before !== after) {
    notifyAllListeners();
  }
}

function normalizeEffort(
  reasoningEffort: ThreadReasoningEffort | undefined,
): ThreadReasoningEffort | undefined {
  return reasoningEffort &&
    isThreadReasoningEffort(reasoningEffort) &&
    reasoningEffort !== "default"
    ? reasoningEffort
    : undefined;
}

function snapshotFor(
  effort: ThreadReasoningEffort | undefined,
): ThreadReasoningOverride {
  const clean = normalizeEffort(effort);
  return clean
    ? Object.freeze({ reasoningEffort: clean })
    : EMPTY_THREAD_REASONING_OVERRIDE;
}

function loadBucket(accountKey: string): AccountBucket {
  const cached = bucketsByAccount.get(accountKey);
  if (cached) return cached;

  const bucket: AccountBucket = new Map();
  bucketsByAccount.set(accountKey, bucket);

  const storage = getLocalStorage();
  if (!storage) return bucket;

  try {
    const raw = storage.getItem(storageKeyForAccount(accountKey));
    if (!raw) return bucket;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return bucket;
    }
    const now = Date.now();
    const entries: Array<[string, StoredOverrideEntry]> = [];
    for (const [threadId, item] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!threadId || !item || typeof item !== "object" || Array.isArray(item))
        continue;
      const record = item as {
        reasoningEffort?: unknown;
        updatedAt?: unknown;
      };
      const updatedAt =
        typeof record.updatedAt === "number" &&
        Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : now;
      if (now - updatedAt > TTL_MS) continue;
      const effort = isThreadReasoningEffort(record.reasoningEffort)
        ? record.reasoningEffort
        : undefined;
      const snapshot = snapshotFor(effort);
      if (snapshot === EMPTY_THREAD_REASONING_OVERRIDE) continue;
      entries.push([threadId, { snapshot, updatedAt }]);
    }
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [threadId, entry] of entries.slice(0, MAX_STORED_THREADS)) {
      bucket.set(threadId, entry);
    }
  } catch {
    // 忽略损坏的本机缓存，保持内存可用。
  }
  return bucket;
}

function persistBucket(accountKey: string, bucket: AccountBucket): void {
  const storage = getLocalStorage();
  if (!storage) return;

  try {
    if (bucket.size === 0) {
      storage.removeItem(storageKeyForAccount(accountKey));
      return;
    }
    const sorted = [...bucket.entries()]
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_STORED_THREADS);
    if (sorted.length < bucket.size) {
      bucket.clear();
      for (const [k, v] of sorted) bucket.set(k, v);
    }
    const serialized: Record<
      string,
      {
        reasoningEffort: ThreadReasoningEffort;
        updatedAt: number;
      }
    > = {};
    for (const [threadId, entry] of sorted) {
      if (!entry.snapshot.reasoningEffort) continue;
      serialized[threadId] = {
        reasoningEffort: entry.snapshot.reasoningEffort,
        updatedAt: entry.updatedAt,
      };
    }
    storage.setItem(
      storageKeyForAccount(accountKey),
      JSON.stringify(serialized),
    );
  } catch {
    // 存储配额不足时保留内存态不抛错。
  }
}

export function hasActiveThreadReasoningOverride(
  override: ThreadReasoningOverride | null | undefined,
): boolean {
  if (!override) return false;
  return Boolean(
    override.reasoningEffort && override.reasoningEffort !== "default",
  );
}

export function getThreadReasoningOverride(
  threadId: string | undefined,
  accountId?: string | null,
): ThreadReasoningOverride {
  if (!threadId) return EMPTY_THREAD_REASONING_OVERRIDE;
  const accountKey = resolveThreadReasoningAccount(accountId);
  const bucket = loadBucket(accountKey);
  return bucket.get(threadId)?.snapshot ?? EMPTY_THREAD_REASONING_OVERRIDE;
}

export function setThreadReasoningOverride(
  threadId: string | undefined,
  reasoningEffort: ThreadReasoningEffort | null | undefined,
  accountId?: string | null,
): ThreadReasoningOverride {
  if (!threadId) return EMPTY_THREAD_REASONING_OVERRIDE;
  const accountKey = resolveThreadReasoningAccount(accountId);
  const bucket = loadBucket(accountKey);
  const current =
    bucket.get(threadId)?.snapshot ?? EMPTY_THREAD_REASONING_OVERRIDE;
  const nextSnapshot = snapshotFor(reasoningEffort ?? undefined);
  if (current.reasoningEffort === nextSnapshot.reasoningEffort) {
    return current;
  }

  if (nextSnapshot === EMPTY_THREAD_REASONING_OVERRIDE) {
    bucket.delete(threadId);
  } else {
    bucket.set(threadId, { snapshot: nextSnapshot, updatedAt: Date.now() });
  }
  persistBucket(accountKey, bucket);
  notifyThreadListeners(threadId);
  return nextSnapshot;
}

export function clearThreadReasoningOverride(
  threadId: string | undefined,
  accountId?: string | null,
): void {
  setThreadReasoningOverride(threadId, null, accountId);
}

/**
 * 将 `/channel/new` 新话题页按 `new:<agentId>` 暂存的单会话思考深度原子沿用到新建会话 `targetThreadId`。
 * 若目标会话已有覆盖或不存在新话题暂存覆盖，则保持原样不污染已有会话。
 */
export function adoptNewTopicReasoningOverride(
  agentId: string | undefined,
  targetThreadId: string | undefined,
  accountId?: string | null,
): ThreadReasoningOverride {
  if (!agentId || !targetThreadId) return EMPTY_THREAD_REASONING_OVERRIDE;
  const seedKey = newTopicThreadKey(agentId);
  if (targetThreadId === seedKey) {
    return getThreadReasoningOverride(seedKey, accountId);
  }
  const accountKey = resolveThreadReasoningAccount(accountId);
  const bucket = loadBucket(accountKey);
  const existing = bucket.get(targetThreadId);
  if (existing) {
    return existing.snapshot;
  }
  const seeded = bucket.get(seedKey);
  if (!seeded) {
    return EMPTY_THREAD_REASONING_OVERRIDE;
  }
  bucket.delete(seedKey);
  bucket.set(targetThreadId, {
    snapshot: seeded.snapshot,
    updatedAt: Date.now(),
  });
  persistBucket(accountKey, bucket);
  notifyThreadListeners(seedKey);
  notifyThreadListeners(targetThreadId);
  return seeded.snapshot;
}

export function toForwardedReasoningOverride(
  override: ThreadReasoningOverride | null | undefined,
): ForwardedReasoningOverride | null {
  if (!override || !hasActiveThreadReasoningOverride(override)) {
    return null;
  }
  const reasoningEffort: ThreadReasoningEffort =
    override.reasoningEffort &&
    isThreadReasoningEffort(override.reasoningEffort)
      ? override.reasoningEffort
      : "default";
  return { reasoningEffort };
}

export function subscribeThreadReasoningOverride(
  threadId: string | undefined,
  listener: () => void,
): () => void {
  if (!threadId) {
    globalListeners.add(listener);
    return () => {
      globalListeners.delete(listener);
    };
  }
  let set = listenersByThread.get(threadId);
  if (!set) {
    set = new Set();
    listenersByThread.set(threadId, set);
  }
  set.add(listener);
  return () => {
    const bucket = listenersByThread.get(threadId);
    bucket?.delete(listener);
    if (bucket && bucket.size === 0) {
      listenersByThread.delete(threadId);
    }
  };
}

/** 零抖动订阅指定会话的思考深度覆盖；无关会话变化绝不触发当前组件重渲。 */
export function useThreadReasoningOverride(
  threadId: string | undefined,
  accountId?: string | null,
): ThreadReasoningOverride {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeThreadReasoningOverride(threadId, listener),
    [threadId],
  );
  return useSyncExternalStore(
    subscribe,
    () => getThreadReasoningOverride(threadId, accountId),
    () => EMPTY_THREAD_REASONING_OVERRIDE,
  );
}

export function resetThreadReasoningOverridesInMemory(): void {
  bucketsByAccount.clear();
  explicitOverrideAccountId = null;
  syncedAuthAccountId = null;
  notifyAllListeners();
}

export function resetAllThreadReasoningOverridesForTest(): void {
  const storage = getLocalStorage();
  if (storage) {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key?.startsWith(STORAGE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        storage.removeItem(key);
      }
    } catch {
      // 忽略无存储环境。
    }
  }
  resetThreadReasoningOverridesInMemory();
}

registerEnvironmentResetHook(resetThreadReasoningOverridesInMemory);
