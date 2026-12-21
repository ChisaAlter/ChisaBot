import { resolve as resolvePath } from "node:path";

/**
 * Per-resource exclusive write lock registry guarding concurrent execution between
 * a demoted background worker (Task A) and a foreground main-thread run (Task B).
 *
 * Resource key namespaces:
 * - `computer:<envId>:fs`
 * - `computer:<envId>:browser`
 * - `device:<deviceId>:cwd:<normalizedPath>`
 * - `device:<deviceId>:gui`
 */

export type ResourceLockOwnerKind = "main_run" | "worker";

export type ResourceLockHolder = {
  readonly resourceKey: string;
  readonly ownerKind: ResourceLockOwnerKind;
  readonly ownerId: string;
  readonly threadId: string;
  readonly acquiredAtMs: number;
};

export type ResourceLockLease = {
  readonly holder: ResourceLockHolder;
  readonly released: boolean;
  release(): void;
};

export type AcquireWriteLockInput = {
  readonly resourceKey: string;
  readonly ownerKind: ResourceLockOwnerKind;
  readonly ownerId: string;
  readonly threadId: string;
};

export type TryAcquireWriteResult =
  | { readonly acquired: true; readonly lease: ResourceLockLease }
  | { readonly acquired: false; readonly conflict: ResourceLockHolder };

export type AcquireWriteWaitOptions = AcquireWriteLockInput & {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

export type AcquireWriteWaitResult =
  | { readonly acquired: true; readonly lease: ResourceLockLease }
  | {
      readonly acquired: false;
      readonly reason: "timeout" | "aborted";
      readonly conflict: ResourceLockHolder | null;
    };

export function normalizeResourcePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  const normalized = trimmed ? resolvePath(trimmed) : "";
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function computerFsResourceKey(environmentId: string): string {
  return `computer:${environmentId.trim()}:fs`;
}

export function computerBrowserResourceKey(environmentId: string): string {
  return `computer:${environmentId.trim()}:browser`;
}

export function deviceCwdResourceKey(deviceId: string, cwd: string): string {
  return `device:${deviceId.trim()}:cwd:${normalizeResourcePath(cwd)}`;
}

export function deviceGuiResourceKey(deviceId: string): string {
  return `device:${deviceId.trim()}:gui`;
}

type InternalLeaseRecord = {
  holder: ResourceLockHolder;
  refCount: number;
};

type PendingWaiter = {
  input: AcquireWriteLockInput;
  resolve: (result: AcquireWriteWaitResult) => void;
  cleanup: () => void;
  settled: boolean;
};

export type RuntimeResourceLockRegistry = {
  tryAcquireWrite(input: AcquireWriteLockInput): TryAcquireWriteResult;
  acquireWriteWait(
    options: AcquireWriteWaitOptions,
  ): Promise<AcquireWriteWaitResult>;
  checkConflicts(
    resourceKeys: readonly string[],
    excludeOwnerId?: string,
  ): ResourceLockHolder[];
  transferOwner(
    resourceKey: string,
    fromOwnerId: string,
    nextOwner: Omit<AcquireWriteLockInput, "resourceKey">,
  ): ResourceLockLease | null;
  releaseByOwner(ownerId: string): number;
  getHolder(resourceKey: string): ResourceLockHolder | null;
  listActiveLocks(): ResourceLockHolder[];
};

const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

export function createRuntimeResourceLockRegistry(): RuntimeResourceLockRegistry {
  const active = new Map<string, InternalLeaseRecord>();
  const waiters = new Map<string, PendingWaiter[]>();

  const makeLease = (
    resourceKey: string,
    holder: ResourceLockHolder,
  ): ResourceLockLease => {
    let released = false;
    return {
      get holder() {
        return holder;
      },
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        releaseOneRef(resourceKey, holder.ownerId);
      },
    };
  };

  const pumpNextWaiter = (resourceKey: string) => {
    if (active.has(resourceKey)) return;
    const queue = waiters.get(resourceKey);
    if (!queue || queue.length === 0) {
      waiters.delete(resourceKey);
      return;
    }
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next || next.settled) continue;
      next.settled = true;
      next.cleanup();
      const holder: ResourceLockHolder = {
        resourceKey,
        ownerKind: next.input.ownerKind,
        ownerId: next.input.ownerId,
        threadId: next.input.threadId,
        acquiredAtMs: Date.now(),
      };
      active.set(resourceKey, { holder, refCount: 1 });
      if (queue.length === 0) waiters.delete(resourceKey);
      next.resolve({
        acquired: true,
        lease: makeLease(resourceKey, holder),
      });
      return;
    }
    waiters.delete(resourceKey);
  };

  const releaseOneRef = (resourceKey: string, ownerId: string) => {
    const record = active.get(resourceKey);
    if (!record || record.holder.ownerId !== ownerId) return;
    record.refCount -= 1;
    if (record.refCount <= 0) {
      active.delete(resourceKey);
      pumpNextWaiter(resourceKey);
    }
  };

  const tryAcquireWrite = (
    input: AcquireWriteLockInput,
  ): TryAcquireWriteResult => {
    const key = input.resourceKey.trim();
    if (!key) {
      throw new Error("resourceKey is required");
    }
    const existing = active.get(key);
    if (existing) {
      if (existing.holder.ownerId === input.ownerId) {
        existing.refCount += 1;
        return {
          acquired: true,
          lease: makeLease(key, existing.holder),
        };
      }
      return {
        acquired: false,
        conflict: existing.holder,
      };
    }
    const holder: ResourceLockHolder = {
      resourceKey: key,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      threadId: input.threadId,
      acquiredAtMs: Date.now(),
    };
    active.set(key, { holder, refCount: 1 });
    return {
      acquired: true,
      lease: makeLease(key, holder),
    };
  };

  const acquireWriteWait = async (
    options: AcquireWriteWaitOptions,
  ): Promise<AcquireWriteWaitResult> => {
    const key = options.resourceKey.trim();
    if (!key) {
      throw new Error("resourceKey is required");
    }
    if (options.signal?.aborted) {
      return {
        acquired: false,
        reason: "aborted",
        conflict: active.get(key)?.holder ?? null,
      };
    }
    const immediate = tryAcquireWrite({
      resourceKey: key,
      ownerKind: options.ownerKind,
      ownerId: options.ownerId,
      threadId: options.threadId,
    });
    if (immediate.acquired) {
      return immediate;
    }
    const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    if (timeoutMs === 0) {
      return {
        acquired: false,
        reason: "timeout",
        conflict: immediate.conflict,
      };
    }
    return new Promise<AcquireWriteWaitResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const queue = waiters.get(key) ?? [];
      const removeFromQueue = (target: PendingWaiter) => {
        const list = waiters.get(key);
        if (!list) return;
        const idx = list.indexOf(target);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) waiters.delete(key);
      };
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        removeFromQueue(waiter);
        resolve({
          acquired: false,
          reason: "aborted",
          conflict: active.get(key)?.holder ?? null,
        });
      };
      const waiter: PendingWaiter = {
        input: {
          resourceKey: key,
          ownerKind: options.ownerKind,
          ownerId: options.ownerId,
          threadId: options.threadId,
        },
        resolve,
        settled: false,
        cleanup: () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          options.signal?.removeEventListener("abort", onAbort);
        },
      };
      timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        removeFromQueue(waiter);
        resolve({
          acquired: false,
          reason: "timeout",
          conflict: active.get(key)?.holder ?? null,
        });
      }, timeoutMs);
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      waiters.set(key, queue);
    });
  };

  const checkConflicts = (
    resourceKeys: readonly string[],
    excludeOwnerId?: string,
  ): ResourceLockHolder[] => {
    const conflicts: ResourceLockHolder[] = [];
    const seen = new Set<string>();
    for (const rawKey of resourceKeys) {
      const key = rawKey.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const record = active.get(key);
      if (!record) continue;
      if (excludeOwnerId && record.holder.ownerId === excludeOwnerId) continue;
      conflicts.push(record.holder);
    }
    return conflicts;
  };

  const transferOwner = (
    resourceKey: string,
    fromOwnerId: string,
    nextOwner: Omit<AcquireWriteLockInput, "resourceKey">,
  ): ResourceLockLease | null => {
    const key = resourceKey.trim();
    const record = active.get(key);
    if (!record || record.holder.ownerId !== fromOwnerId) return null;
    const holder: ResourceLockHolder = {
      resourceKey: key,
      ownerKind: nextOwner.ownerKind,
      ownerId: nextOwner.ownerId,
      threadId: nextOwner.threadId,
      acquiredAtMs: Date.now(),
    };
    // Preserve continuous mutual exclusion during handoff without waking waiters.
    active.set(key, { holder, refCount: 1 });
    return makeLease(key, holder);
  };

  const releaseByOwner = (ownerId: string): number => {
    const keysToRelease: string[] = [];
    for (const [key, record] of active.entries()) {
      if (record.holder.ownerId === ownerId) {
        keysToRelease.push(key);
      }
    }
    for (const key of keysToRelease) {
      active.delete(key);
      pumpNextWaiter(key);
    }
    return keysToRelease.length;
  };

  const getHolder = (resourceKey: string): ResourceLockHolder | null => {
    return active.get(resourceKey.trim())?.holder ?? null;
  };

  const listActiveLocks = (): ResourceLockHolder[] => {
    return [...active.values()].map((record) => record.holder);
  };

  return {
    tryAcquireWrite,
    acquireWriteWait,
    checkConflicts,
    transferOwner,
    releaseByOwner,
    getHolder,
    listActiveLocks,
  };
}
