/**
 * Pure per-thread coalesced stream flush scheduler.
 *
 * - Foreground (`isThreadVisible(threadId) && !document.hidden`): 30ms (~30Hz)
 *   frame-aligned coalescing (prevents 60–144Hz bursts from saturating React).
 * - Background (`!isThreadVisible(threadId) || document.hidden`): 250ms timer
 *   throttle (~4Hz) so hidden KeepAliveStage tabs advance state without starving
 *   the foreground channel.
 * - Boundary events (`flushThreadNow`): 0ms synchronous drain preserving exact
 *   event ordering.
 * - Tab return (`false -> true` via `setThreadVisibility` or `visibilitychange`):
 *   immediate foreground catch-up flush.
 */

export const FOREGROUND_FLUSH_MS = 30;
export const BACKGROUND_FLUSH_MS = 250;

export type StreamFlushReason =
  | "frame"
  | "background"
  | "immediate"
  | "visibility";

export type StreamFlushObserver = (
  threadId: string,
  reason: StreamFlushReason,
  callbackCount: number,
  durationMs?: number,
) => void;

type FlushEntry = {
  pending: Set<() => void>;
  timerId: ReturnType<typeof setTimeout> | null;
  rafId: number | null;
  microtaskQueued: boolean;
  scheduledMode: "none" | "foreground" | "background";
  lastFlushAt: number;
};

const threadVisibility = new Map<string, boolean>();
const threadEntries = new Map<string, FlushEntry>();
let visibilityListenerInstalled = false;
let flushObserver: StreamFlushObserver | null = null;

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function getOrCreateEntry(threadId: string): FlushEntry {
  let entry = threadEntries.get(threadId);
  if (!entry) {
    entry = {
      pending: new Set(),
      timerId: null,
      rafId: null,
      microtaskQueued: false,
      scheduledMode: "none",
      lastFlushAt: Number.NEGATIVE_INFINITY,
    };
    threadEntries.set(threadId, entry);
  }
  return entry;
}

function cancelScheduled(entry: FlushEntry): void {
  if (entry.timerId !== null) {
    clearTimeout(entry.timerId);
    entry.timerId = null;
  }
  if (entry.rafId !== null) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(entry.rafId);
    }
    entry.rafId = null;
  }
  entry.microtaskQueued = false;
  entry.scheduledMode = "none";
}

function runFlush(threadId: string, reason: StreamFlushReason): void {
  const entry = threadEntries.get(threadId);
  if (!entry) return;
  cancelScheduled(entry);
  if (reason === "frame" && isThreadInBackground(threadId)) {
    if (entry.pending.size > 0) scheduleEntry(threadId, entry);
    return;
  }
  if (entry.pending.size === 0) {
    if (reason === "immediate" || reason === "visibility") {
      entry.lastFlushAt = Number.NEGATIVE_INFINITY;
    }
    return;
  }
  const callbacks = [...entry.pending];
  entry.pending.clear();
  if (reason === "frame" || reason === "background") {
    entry.lastFlushAt = nowMs();
  } else {
    entry.lastFlushAt = Number.NEGATIVE_INFINITY;
  }
  const observeStart = flushObserver ? nowMs() : 0;
  let firstError: unknown;
  let hasError = false;
  for (const callback of callbacks) {
    try {
      callback();
    } catch (err) {
      if (!hasError) {
        hasError = true;
        firstError = err;
      }
    }
  }
  if (flushObserver) {
    flushObserver(threadId, reason, callbacks.length, nowMs() - observeStart);
  }
  if (hasError) throw firstError;
}

function scheduleEntry(threadId: string, entry: FlushEntry): void {
  if (isThreadInBackground(threadId)) {
    if (entry.scheduledMode === "background" && entry.timerId !== null) return;
    cancelScheduled(entry);
    entry.scheduledMode = "background";
    entry.timerId = setTimeout(
      () => runFlush(threadId, "background"),
      BACKGROUND_FLUSH_MS,
    );
    return;
  }
  if (entry.scheduledMode === "foreground") return;
  cancelScheduled(entry);
  entry.scheduledMode = "foreground";
  const elapsed = nowMs() - entry.lastFlushAt;
  if (elapsed >= FOREGROUND_FLUSH_MS) {
    if (typeof requestAnimationFrame === "function") {
      entry.rafId = requestAnimationFrame(() => runFlush(threadId, "frame"));
      return;
    }
    entry.microtaskQueued = true;
    queueMicrotask(() => {
      if (!entry.microtaskQueued) return;
      runFlush(threadId, "frame");
    });
    return;
  }
  const wait = Math.max(1, FOREGROUND_FLUSH_MS - elapsed);
  entry.timerId = setTimeout(() => runFlush(threadId, "frame"), wait);
}

function handleVisibilityChange(): void {
  const hidden = isDocumentHidden();
  let firstError: unknown;
  let hasError = false;
  for (const [threadId, entry] of [...threadEntries]) {
    if (entry.pending.size === 0) continue;
    try {
      if (!hidden && isThreadVisible(threadId)) {
        runFlush(threadId, "visibility");
      } else if (hidden && entry.scheduledMode === "foreground") {
        scheduleEntry(threadId, entry);
      }
    } catch (err) {
      if (!hasError) {
        hasError = true;
        firstError = err;
      }
    }
  }
  if (hasError) throw firstError;
}

function ensureVisibilityListener(): void {
  if (visibilityListenerInstalled) return;
  if (typeof document === "undefined" || !document.addEventListener) return;
  document.addEventListener("visibilitychange", handleVisibilityChange);
  visibilityListenerInstalled = true;
}

/** Optional lightweight observer hook for telemetry (e.g. M7). */
export function setStreamFlushObserver(
  observer: StreamFlushObserver | null,
): void {
  flushObserver = observer;
}

/** Unregistered threads default to visible so non-KeepAlive callers work cleanly. */
export function isThreadVisible(threadId: string): boolean {
  return threadVisibility.get(threadId) ?? true;
}

export function isThreadInBackground(threadId: string): boolean {
  return !isThreadVisible(threadId) || isDocumentHidden();
}

/** Registers or updates thread visibility (for `KeepAliveStage`). */
export function setThreadVisibility(threadId: string, visible: boolean): void {
  if (!threadId) return;
  ensureVisibilityListener();
  const prev = isThreadVisible(threadId);
  threadVisibility.set(threadId, visible);
  if (!prev && visible) {
    flushForegroundThread(threadId);
    return;
  }
  if (prev && !visible) {
    const entry = threadEntries.get(threadId);
    if (entry && entry.pending.size > 0 && entry.scheduledMode === "foreground") {
      scheduleEntry(threadId, entry);
    }
  }
}

/** Queues a callback onto the thread's unified foreground/background flush slot. */
export function scheduleThreadFlush(
  threadId: string,
  callback: () => void,
): void {
  if (!threadId) return;
  ensureVisibilityListener();
  const entry = getOrCreateEntry(threadId);
  entry.pending.add(callback);
  scheduleEntry(threadId, entry);
}

/** Removes a single callback from a thread's pending flush set without affecting peers. */
export function cancelThreadFlushCallback(
  threadId: string,
  callback: () => void,
): void {
  const entry = threadEntries.get(threadId);
  if (!entry) return;
  entry.pending.delete(callback);
  if (entry.pending.size === 0) {
    cancelScheduled(entry);
  }
}

/** Immediately drains all pending callbacks for `threadId` (0ms boundary flush). */
export function flushThreadNow(threadId: string): void {
  if (!threadId) return;
  runFlush(threadId, "immediate");
}

/** Immediately drains pending callbacks when the thread is visible in the foreground. */
export function flushForegroundThread(threadId: string): void {
  if (!threadId || isThreadInBackground(threadId)) return;
  runFlush(threadId, "visibility");
}

/** Immediately drains every thread with pending flush callbacks. */
export function flushAll(): void {
  let firstError: unknown;
  let hasError = false;
  for (const threadId of [...threadEntries.keys()]) {
    try {
      runFlush(threadId, "immediate");
    } catch (err) {
      if (!hasError) {
        hasError = true;
        firstError = err;
      }
    }
  }
  if (hasError) throw firstError;
}

/** Clears scheduler and visibility state when a thread session is evicted/aborted. */
export function clearThreadFlushState(threadId: string): void {
  if (!threadId) return;
  const entry = threadEntries.get(threadId);
  if (entry) {
    cancelScheduled(entry);
    entry.pending.clear();
    threadEntries.delete(threadId);
  }
  threadVisibility.delete(threadId);
}

/** Resets all module state for isolated unit tests. */
export function resetStreamFlushForTest(): void {
  for (const entry of threadEntries.values()) {
    cancelScheduled(entry);
    entry.pending.clear();
  }
  threadEntries.clear();
  threadVisibility.clear();
  flushObserver = null;
  if (
    visibilityListenerInstalled &&
    typeof document !== "undefined" &&
    document.removeEventListener
  ) {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  }
  visibilityListenerInstalled = false;
}
