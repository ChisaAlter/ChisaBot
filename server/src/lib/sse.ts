import type { BaseEvent } from "@ag-ui/client";
import type { Observable, Subscription } from "rxjs";
import { publicErrorMessage } from "../public-error";
import { readRateLimitSettings } from "../rate-limit";
import { logger } from "./logger";
import { sanitizeWireEvent } from "./wire-events";

const DEFAULT_MAX_EVENTS = 512;
const DEFAULT_MAX_BYTES = 512_000;
const DEFAULT_RETENTION_MS = 60_000;
const DEFAULT_MAX_HUBS = 128;
const DEFAULT_MAX_LIFETIME_MS = 30 * 60_000;
const DEFAULT_MAX_COALESCE_DELAY_MS = 50;
export const SSE_HEARTBEAT_MS = 15_000;
export const SSE_KEEPALIVE = ": keepalive\n\n";
export const SSE_CACHE_CONTROL = "no-cache, no-transform";
const KEEPALIVE_INTERVAL_MS = SSE_HEARTBEAT_MS;

export type SseReplayEvent = {
  id: number;
  data: string;
  bytes: number;
};

export type SseReplayFailureReason =
  | "invalid_cursor"
  | "future_cursor"
  | "expired"
  | "not_found"
  | "evicted";

export type SseReplayBufferOptions = {
  maxEvents?: number;
  maxBytes?: number;
  retentionMs?: number;
  maxHubs?: number;
  maxLifetimeMs?: number;
  maxCoalesceDelayMs?: number;
  now?: () => number;
};

export type SseReplayCursorResult =
  | { ok: true; cursor: number }
  | { ok: false; reason: SseReplayFailureReason };

export type SseReplayLookupResult =
  | { ok: true; events: readonly SseReplayEvent[] }
  | { ok: false; reason: SseReplayFailureReason };

export type SseReplayHubLookup =
  | { ok: true; hub: SseReplayHub }
  | { ok: false; reason: SseReplayFailureReason };

export function parseLastEventId(
  raw: string | null | undefined,
): number | null | "invalid" {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return "invalid";
  return value;
}

export function commandReplayKey(
  ownerId: string,
  threadId: string,
  commandId: string,
): string {
  return JSON.stringify(["command", ownerId, threadId, commandId]);
}

export function sseDeltaKey(event: BaseEvent): string | null {
  const fields = event as BaseEvent & {
    messageId?: string;
    toolCallId?: string;
    delta?: string;
  };
  if (typeof fields.delta !== "string") return null;
  if (event.type === "TEXT_MESSAGE_CONTENT") {
    return `text:${fields.messageId ?? ""}`;
  }
  if (event.type === "REASONING_MESSAGE_CONTENT") {
    return `reasoning:${fields.messageId ?? ""}`;
  }
  if (event.type === "TOOL_CALL_ARGS") {
    return `tool:${fields.toolCallId ?? ""}`;
  }
  return null;
}

export function sseHeaders(
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  return {
    "content-type": "text/event-stream",
    "cache-control": SSE_CACHE_CONTROL,
    "x-accel-buffering": "no",
    ...extraHeaders,
  };
}

/** One SSE frame: optional id/event lines followed by one data line per input line. */
export function sseEvent(
  data: string,
  options?: { id?: number | string; event?: string },
): string {
  let frame = "";
  if (options?.id !== undefined) frame += `id: ${options.id}\n`;
  if (options?.event) frame += `event: ${options.event}\n`;
  for (const line of data.split(/\r?\n/)) frame += `data: ${line}\n`;
  return `${frame}\n`;
}

export function sseComment(text: string): string {
  return `: ${text}\n\n`;
}

export function sseResyncResponse(
  reason: SseReplayFailureReason,
  extraHeaders?: Record<string, string>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          sseEvent(
            JSON.stringify({
              type: "CUSTOM",
              name: "chisabot.resync_required",
              value: { reason },
            }),
          ),
        ),
      );
      controller.close();
    },
  });
  return new Response(stream, { headers: sseHeaders(extraHeaders) });
}

/** Bounded, monotonically numbered replay buffer for one SSE stream. */
export class SseReplayBuffer {
  private events: SseReplayEvent[] = [];
  private head = 0;
  private nextId = 1;
  private totalBytes = 0;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly maxEvents = DEFAULT_MAX_EVENTS,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new Error("maxEvents must be a positive integer");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("maxBytes must be a positive integer");
    }
  }

  get latestId(): number {
    return this.nextId - 1;
  }

  get earliestId(): number {
    return this.events.length > this.head
      ? (this.events[this.head] as SseReplayEvent).id
      : this.nextId;
  }

  get size(): number {
    return this.events.length - this.head;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  append(data: string): SseReplayEvent {
    const id = this.nextId++;
    const bytes = this.encoder.encode(data).length;
    const event: SseReplayEvent = { id, data, bytes };
    this.events.push(event);
    this.totalBytes += bytes;
    this.trim();
    return event;
  }

  private trim(): void {
    while (
      this.events.length - this.head > this.maxEvents ||
      (this.totalBytes > this.maxBytes && this.events.length - this.head > 1)
    ) {
      const evicted = this.events[this.head];
      if (!evicted) break;
      this.head++;
      this.totalBytes -= evicted.bytes;
    }
    if (this.head > 64 && this.head * 2 > this.events.length) {
      this.events = this.events.slice(this.head);
      this.head = 0;
    }
  }

  get(id: number): SseReplayEvent | undefined {
    const earliest = this.earliestId;
    if (id < earliest || id > this.latestId) return undefined;
    return this.events[this.head + (id - earliest)];
  }

  validateCursor(lastEventId: number | null): SseReplayCursorResult {
    const latest = this.latestId;
    const earliest = this.earliestId;
    if (lastEventId === null) {
      if (earliest > 1) return { ok: false, reason: "expired" };
      return { ok: true, cursor: 1 };
    }
    if (!Number.isSafeInteger(lastEventId) || lastEventId < 0) {
      return { ok: false, reason: "invalid_cursor" };
    }
    if (lastEventId > latest) {
      return { ok: false, reason: "future_cursor" };
    }
    if (lastEventId < earliest - 1) {
      return { ok: false, reason: "expired" };
    }
    return { ok: true, cursor: lastEventId + 1 };
  }

  replayAfter(lastEventId: number | null): SseReplayLookupResult {
    const check = this.validateCursor(lastEventId);
    if (!check.ok) return check;
    const start = this.head + Math.max(0, check.cursor - this.earliestId);
    return { ok: true, events: this.events.slice(start) };
  }

  clear(): void {
    this.events = [];
    this.head = 0;
    this.totalBytes = 0;
  }
}

type SubscriberController = ReadableStreamDefaultController<Uint8Array>;

export class SseReplaySubscriber {
  private cursor = 0;
  private closed = false;
  private pumping = false;
  private keepalive: ReturnType<typeof setInterval> | undefined;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly hub: SseReplayHub,
    private readonly controller: SubscriberController,
    lastEventId: number | null,
  ) {
    const check = hub.validateCursor(lastEventId);
    if (!check.ok) {
      this.sendResync(check.reason);
      return;
    }
    this.cursor = check.cursor;
    this.keepalive = setInterval(() => {
      if (this.closed) return;
      if (this.isBackpressured) return;
      try {
        this.controller.enqueue(this.encoder.encode(SSE_KEEPALIVE));
      } catch {
        this.close();
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepalive.unref?.();
    hub.addSubscriber(this);
    this.pump();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isBackpressured(): boolean {
    return (
      this.controller.desiredSize !== null && this.controller.desiredSize <= 0
    );
  }

  pump(): void {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        if (this.hub.isDisposed) {
          this.sendResync("evicted");
          return;
        }
        if (this.cursor < this.hub.earliestId) {
          this.sendResync("expired");
          return;
        }
        if (this.cursor > this.hub.latestId) {
          if (this.hub.isCompleted) this.close();
          return;
        }
        if (this.isBackpressured) return;
        const event = this.hub.eventAt(this.cursor);
        if (!event) {
          this.sendResync("expired");
          return;
        }
        // Advance before enqueue: a synchronous pull() triggered by enqueue
        // must never observe the same cursor and emit the event twice.
        this.cursor = event.id + 1;
        try {
          this.controller.enqueue(
            this.encoder.encode(`id: ${event.id}\ndata: ${event.data}\n\n`),
          );
        } catch {
          this.close();
          return;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  pull(): void {
    if (this.closed) return;
    this.hub.onSubscriberPull();
    this.pump();
  }

  cancel(): void {
    this.close();
  }

  sendResync(reason: SseReplayFailureReason): void {
    if (this.closed) return;
    try {
      this.controller.enqueue(
        this.encoder.encode(
          `data: ${JSON.stringify({
            type: "CUSTOM",
            name: "chisabot.resync_required",
            value: { reason },
          })}\n\n`,
        ),
      );
    } catch {
      /* stream already closed */
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepalive);
    this.hub.removeSubscriber(this);
    try {
      this.controller.close();
    } catch {
      /* stream already closed */
    }
  }
}

export type SseReplayHubOptions = SseReplayBufferOptions & {
  key: string;
  ownerId: string;
  threadId: string;
  source: Observable<BaseEvent>;
  retainAfterLastSubscriber?: boolean;
  onDispose?: (hub: SseReplayHub) => void;
};

/**
 * One live SSE stream shared by every connection that subscribes to the same run/command.
 * The source subscription stays alive while a registered hub waits for a reconnect, and the
 * bounded buffer lets a reconnecting client resume from Last-Event-ID without a full snapshot.
 */
export class SseReplayHub {
  readonly key: string;
  readonly ownerId: string;
  readonly threadId: string;
  private readonly buffer: SseReplayBuffer;
  private readonly retentionMs: number;
  private readonly maxLifetimeMs: number;
  private readonly maxCoalesceDelayMs: number;
  private readonly now: () => number;
  private readonly retainAfterLastSubscriber: boolean;
  private readonly onDispose?: (hub: SseReplayHub) => void;
  private readonly subscribers = new Set<SseReplaySubscriber>();
  private readonly pendingDeltas = new Map<
    string,
    BaseEvent & { delta: string }
  >();
  private sourceSubscription: Subscription | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushDelay = 0;
  private disposeTimer: ReturnType<typeof setTimeout> | undefined;
  private lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  private completed = false;
  private completedAt: number | undefined;
  private disposed = false;

  constructor(options: SseReplayHubOptions) {
    this.key = options.key;
    this.ownerId = options.ownerId;
    this.threadId = options.threadId;
    this.buffer = new SseReplayBuffer(options.maxEvents, options.maxBytes);
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
    this.maxCoalesceDelayMs =
      options.maxCoalesceDelayMs ?? DEFAULT_MAX_COALESCE_DELAY_MS;
    this.now = options.now ?? Date.now;
    this.retainAfterLastSubscriber = options.retainAfterLastSubscriber ?? true;
    this.onDispose = options.onDispose;
    this.lifetimeTimer = setTimeout(() => {
      if (!this.completed) this.dispose("evicted");
    }, this.maxLifetimeMs);
    this.lifetimeTimer.unref?.();
    this.sourceSubscription = options.source.subscribe({
      next: (event) => this.enqueue(event),
      error: (error) => {
        if (this.disposed) return;
        this.flushPendingDeltas();
        this.commit({
          type: "RUN_ERROR",
          code: "CONVERSATION_FAILED",
          message: publicErrorMessage(error),
        } as BaseEvent);
        this.complete();
      },
      complete: () => {
        if (this.disposed) return;
        this.flushPendingDeltas();
        this.complete();
      },
    });
  }

  get latestId(): number {
    return this.buffer.latestId;
  }

  get earliestId(): number {
    return this.buffer.earliestId;
  }

  get isCompleted(): boolean {
    return this.completed;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get bufferedEventCount(): number {
    return this.buffer.size;
  }

  get bufferedBytes(): number {
    return this.buffer.bytes;
  }

  get completedAtMs(): number | undefined {
    return this.completedAt;
  }

  get isExpired(): boolean {
    return (
      this.completed &&
      this.completedAt !== undefined &&
      this.now() - this.completedAt > this.retentionMs
    );
  }

  validateCursor(lastEventId: number | null): SseReplayCursorResult {
    return this.buffer.validateCursor(lastEventId);
  }

  replayAfter(lastEventId: number | null): SseReplayLookupResult {
    return this.buffer.replayAfter(lastEventId);
  }

  eventAt(id: number): SseReplayEvent | undefined {
    return this.buffer.get(id);
  }

  addSubscriber(subscriber: SseReplaySubscriber): void {
    this.subscribers.add(subscriber);
    this.clearDisposeTimer();
  }

  removeSubscriber(subscriber: SseReplaySubscriber): void {
    this.subscribers.delete(subscriber);
    if (this.disposed) return;
    if (this.subscribers.size > 0) return;
    if (!this.retainAfterLastSubscriber) {
      this.dispose("evicted");
      return;
    }
    if (this.completed) this.scheduleDisposeAfterRetention();
  }

  onSubscriberPull(): void {
    if (this.pendingDeltas.size === 0) return;
    if (this.hasBackpressuredSubscriber()) return;
    this.scheduleFlush(0);
  }

  private enqueue(event: BaseEvent): void {
    if (this.disposed || this.completed) return;
    const deltaKey = sseDeltaKey(event);
    if (deltaKey !== null) {
      const deltaText = (event as BaseEvent & { delta: string }).delta;
      const existing = this.pendingDeltas.get(deltaKey);
      if (existing) {
        existing.delta += deltaText;
      } else {
        this.pendingDeltas.set(deltaKey, {
          ...(event as BaseEvent & { delta: string }),
        });
      }
      this.scheduleFlush();
      return;
    }
    this.flushPendingDeltas();
    this.commit(event);
  }

  private scheduleFlush(delayOverride?: number): void {
    const delay =
      delayOverride ??
      (this.hasBackpressuredSubscriber() ? this.maxCoalesceDelayMs : 0);
    if (this.flushTimer !== undefined) {
      if (delay >= this.flushDelay) return;
      clearTimeout(this.flushTimer);
    }
    this.flushDelay = delay;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushDelay = 0;
      this.flushPendingDeltas();
    }, delay);
    this.flushTimer.unref?.();
  }

  private flushPendingDeltas(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushDelay = 0;
    if (this.pendingDeltas.size === 0) return;
    const pending = [...this.pendingDeltas.values()];
    this.pendingDeltas.clear();
    for (const event of pending) this.commit(event, false);
    this.notifySubscribers();
  }

  private commit(event: BaseEvent, notify = true): void {
    if (this.disposed) return;
    const data = JSON.stringify(sanitizeWireEvent(event));
    this.buffer.append(data);
    if (notify) this.notifySubscribers();
  }

  private notifySubscribers(): void {
    for (const subscriber of [...this.subscribers]) subscriber.pump();
  }

  private hasBackpressuredSubscriber(): boolean {
    for (const subscriber of this.subscribers) {
      if (subscriber.isBackpressured) return true;
    }
    return false;
  }

  private complete(): void {
    if (this.completed || this.disposed) return;
    this.flushPendingDeltas();
    this.completed = true;
    this.completedAt = this.now();
    if (this.lifetimeTimer !== undefined) {
      clearTimeout(this.lifetimeTimer);
      this.lifetimeTimer = undefined;
    }
    this.notifySubscribers();
    if (this.subscribers.size === 0) this.scheduleDisposeAfterRetention();
  }

  private scheduleDisposeAfterRetention(): void {
    if (this.disposed || !this.completed || this.completedAt === undefined)
      return;
    this.clearDisposeTimer();
    const remaining = this.retentionMs - (this.now() - this.completedAt);
    if (remaining <= 0) {
      this.maybeDispose();
      return;
    }
    this.disposeTimer = setTimeout(() => {
      this.disposeTimer = undefined;
      this.maybeDispose();
    }, remaining);
    this.disposeTimer.unref?.();
  }

  private maybeDispose(): void {
    if (this.disposed) return;
    if (this.subscribers.size > 0) return;
    if (!this.completed || !this.isExpired) {
      this.scheduleDisposeAfterRetention();
      return;
    }
    this.dispose("expired");
  }

  private clearDisposeTimer(): void {
    if (this.disposeTimer === undefined) return;
    clearTimeout(this.disposeTimer);
    this.disposeTimer = undefined;
  }

  dispose(reason: SseReplayFailureReason): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.clearDisposeTimer();
    if (this.lifetimeTimer !== undefined) {
      clearTimeout(this.lifetimeTimer);
      this.lifetimeTimer = undefined;
    }
    this.sourceSubscription?.unsubscribe();
    this.sourceSubscription = undefined;
    this.pendingDeltas.clear();
    for (const subscriber of [...this.subscribers]) {
      subscriber.sendResync(reason === "expired" ? "expired" : "evicted");
    }
    this.subscribers.clear();
    this.buffer.clear();
    this.onDispose?.(this);
  }
}

export class SseReplayRegistry {
  private readonly hubs = new Map<string, SseReplayHub>();
  private readonly options: SseReplayBufferOptions;

  constructor(options: SseReplayBufferOptions = {}) {
    this.options = options;
  }

  get size(): number {
    return this.hubs.size;
  }

  getOrCreate(input: {
    key: string;
    ownerId: string;
    threadId: string;
    source: Observable<BaseEvent>;
  }): SseReplayHub {
    this.prune();
    const existing = this.hubs.get(input.key);
    if (existing) {
      if (
        !existing.isDisposed &&
        !existing.isExpired &&
        existing.ownerId === input.ownerId &&
        existing.threadId === input.threadId
      ) {
        return existing;
      }
      if (
        existing.ownerId !== input.ownerId ||
        existing.threadId !== input.threadId
      ) {
        return new SseReplayHub({
          ...this.options,
          ...input,
          retainAfterLastSubscriber: false,
        });
      }
      existing.dispose("expired");
    }
    const hub = new SseReplayHub({
      ...this.options,
      ...input,
      onDispose: (disposed) => {
        if (this.hubs.get(input.key) === disposed) this.hubs.delete(input.key);
      },
    });
    this.hubs.set(input.key, hub);
    this.enforceCapacity();
    return hub;
  }

  lookup(key: string, ownerId: string, threadId: string): SseReplayHubLookup {
    this.prune();
    const hub = this.hubs.get(key);
    if (!hub) return { ok: false, reason: "not_found" };
    if (hub.ownerId !== ownerId || hub.threadId !== threadId) {
      return { ok: false, reason: "not_found" };
    }
    if (hub.isDisposed) {
      this.hubs.delete(key);
      return { ok: false, reason: "not_found" };
    }
    if (hub.isExpired) {
      hub.dispose("expired");
      return { ok: false, reason: "expired" };
    }
    return { ok: true, hub };
  }

  private prune(): void {
    for (const [key, hub] of this.hubs) {
      if (hub.isDisposed) {
        this.hubs.delete(key);
      } else if (hub.isExpired && hub.subscriberCount === 0) {
        hub.dispose("expired");
      }
    }
  }

  private enforceCapacity(): void {
    const maxHubs = this.options.maxHubs ?? DEFAULT_MAX_HUBS;
    if (this.hubs.size <= maxHubs) return;
    const candidates = [...this.hubs.values()].sort((a, b) => {
      const aDone = a.isCompleted ? 0 : 1;
      const bDone = b.isCompleted ? 0 : 1;
      if (aDone !== bDone) return aDone - bDone;
      return (a.completedAtMs ?? 0) - (b.completedAtMs ?? 0);
    });
    for (const hub of candidates) {
      if (this.hubs.size <= maxHubs) break;
      if (hub.subscriberCount > 0) continue;
      hub.dispose("evicted");
    }
    for (const hub of candidates) {
      if (this.hubs.size <= maxHubs) break;
      hub.dispose("evicted");
    }
  }
}

export type SseStreamController = {
  readonly closed: boolean;
  readonly signal: AbortSignal;
  writeRaw(text: string): boolean;
  send(
    data: string,
    options?: { id?: number | string; event?: string },
  ): boolean;
  comment(text: string): boolean;
  close(): void;
  error(error: unknown): void;
  onAbort(listener: () => void): () => void;
};

export type SseStreamOptions = {
  signal?: AbortSignal;
  heartbeatMs?: number;
  heartbeatText?: string;
  headers?: Record<string, string>;
  onCancel?: (reason?: unknown) => void;
  onClose?: () => void;
  start: (stream: SseStreamController) => void | Promise<void>;
};

/**
 * One shared SSE response builder: standard headers, heartbeat comments, abort/cancel cleanup.
 * Routes supply the payload loop; the helper owns the stream lifecycle so no endpoint forgets
 * to clear its timer or release resources when the client disconnects.
 */
export function createSseResponse(options: SseStreamOptions): Response {
  const encoder = new TextEncoder();
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS;
  const heartbeatText = options.heartbeatText ?? SSE_KEEPALIVE;
  const abort = new AbortController();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const abortListeners = new Set<() => void>();
  let closeNotified = false;

  const cleanup = (reason: unknown, cancelled: boolean) => {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (cancelled) abort.abort(reason);
    for (const listener of [...abortListeners]) {
      try {
        listener();
      } catch (error) {
        logger.warn("sse abort listener failed", error);
      }
    }
    abortListeners.clear();
    if (!closeNotified) {
      closeNotified = true;
      try {
        options.onClose?.();
      } catch (error) {
        logger.warn("sse close handler failed", error);
      }
    }
    if (cancelled) {
      try {
        options.onCancel?.(reason);
      } catch (error) {
        logger.warn("sse cancel handler failed", error);
      }
    }
  };

  const onExternalAbort = () => {
    cleanup(options.signal?.reason, true);
    try {
      streamController?.close();
    } catch {
      /* already closed */
    }
  };

  const writeRaw = (text: string): boolean => {
    if (closed || !streamController) return false;
    try {
      streamController.enqueue(encoder.encode(text));
      return true;
    } catch {
      cleanup(undefined, true);
      return false;
    }
  };

  const controller: SseStreamController = {
    get closed() {
      return closed;
    },
    get signal() {
      return abort.signal;
    },
    writeRaw,
    send(data, sendOptions) {
      return writeRaw(sseEvent(data, sendOptions));
    },
    comment(text) {
      return writeRaw(sseComment(text));
    },
    close() {
      if (closed) return;
      cleanup(undefined, false);
      try {
        streamController?.close();
      } catch {
        /* already closed */
      }
    },
    error(error) {
      if (closed) return;
      cleanup(error, true);
      try {
        streamController?.error(error);
      } catch {
        /* already closed */
      }
    },
    onAbort(listener) {
      if (closed || abort.signal.aborted) {
        listener();
        return () => {};
      }
      abortListeners.add(listener);
      return () => abortListeners.delete(listener);
    },
  };

  const stream = new ReadableStream<Uint8Array>({
    start(streamCtl) {
      streamController = streamCtl;
      if (options.signal?.aborted) {
        onExternalAbort();
        return;
      }
      options.signal?.addEventListener("abort", onExternalAbort, {
        once: true,
      });
      if (heartbeatMs > 0) {
        heartbeat = setInterval(() => {
          if (closed || !streamController) return;
          if (
            streamController.desiredSize !== null &&
            streamController.desiredSize <= 0
          )
            return;
          try {
            streamController.enqueue(encoder.encode(heartbeatText));
          } catch {
            cleanup(undefined, true);
          }
        }, heartbeatMs);
        heartbeat.unref?.();
      }
      try {
        const started = options.start(controller);
        if (started instanceof Promise) {
          started.catch((error) => {
            logger.warn("sse stream failed", error);
            controller.error(error);
          });
        }
      } catch (error) {
        logger.warn("sse stream failed", error);
        controller.error(error);
      }
    },
    cancel(reason) {
      cleanup(reason, true);
      try {
        streamController?.close();
      } catch {
        /* already closed */
      }
    },
  });
  return new Response(stream, { headers: sseHeaders(options.headers) });
}

export function createReplaySseResponse(options: {
  hub: SseReplayHub;
  lastEventId: number | null;
  headers?: Record<string, string>;
}): Response {
  let subscriber: SseReplaySubscriber | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      subscriber = new SseReplaySubscriber(
        options.hub,
        controller,
        options.lastEventId,
      );
    },
    pull() {
      subscriber?.pull();
    },
    cancel() {
      subscriber?.cancel();
    },
  });
  return new Response(stream, { headers: sseHeaders(options.headers) });
}

export type SseConnectionLimiter = {
  tryAcquire(principal: string): (() => void) | null;
  activeCount(principal?: string): number;
  totalCount(): number;
};

export function createSseConnectionLimiter(options?: {
  maxPerPrincipal?: number;
  maxTotal?: number;
}): SseConnectionLimiter {
  const settings = readRateLimitSettings();
  const maxPerPrincipal =
    options?.maxPerPrincipal ?? settings.maxSsePerPrincipal;
  const maxTotal = options?.maxTotal ?? settings.maxSseTotal;
  const byPrincipal = new Map<string, number>();
  let total = 0;
  return {
    tryAcquire(principal: string) {
      if (maxPerPrincipal <= 0 && maxTotal <= 0) return () => {};
      const key = principal.trim() || "anonymous";
      const current = byPrincipal.get(key) ?? 0;
      if (maxPerPrincipal > 0 && current >= maxPerPrincipal) return null;
      if (maxTotal > 0 && total >= maxTotal) return null;
      byPrincipal.set(key, current + 1);
      total += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total = Math.max(0, total - 1);
        const next = (byPrincipal.get(key) ?? 1) - 1;
        if (next <= 0) byPrincipal.delete(key);
        else byPrincipal.set(key, next);
      };
    },
    activeCount(principal?: string) {
      if (principal === undefined) return total;
      return byPrincipal.get(principal.trim() || "anonymous") ?? 0;
    },
    totalCount() {
      return total;
    },
  };
}

export const sseConnections = createSseConnectionLimiter();
