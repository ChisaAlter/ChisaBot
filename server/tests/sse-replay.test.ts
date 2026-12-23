import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable, Subject } from "rxjs";
import type { AgentActor } from "../src/agents/profile-types";
import {
  createConversationRoutes,
  eventStream,
} from "../src/conversations/routes";
import {
  commandReplayKey,
  parseLastEventId,
  SseReplayBuffer,
  SseReplayHub,
  SseReplayRegistry,
  SseReplaySubscriber,
} from "../src/conversations/sse-replay";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createLocalConversations } from "../src/local-conversations";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!predicate(text)) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

function highestEventId(text: string): number {
  let highest = 0;
  for (const match of text.matchAll(/(?:^|\n)id: (\d+)\n/g)) {
    highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

describe("SSE replay buffer and eventStream", () => {
  test("buffer assigns monotonic ids, bounds events/bytes, and replays suffixes", () => {
    const buffer = new SseReplayBuffer(3, 10_000);
    for (let i = 0; i < 5; i += 1) buffer.append(JSON.stringify({ i }));
    expect(buffer.latestId).toBe(5);
    expect(buffer.earliestId).toBe(3);
    expect(buffer.size).toBe(3);
    expect(buffer.replayAfter(2)).toEqual({
      ok: true,
      events: [
        { id: 3, data: JSON.stringify({ i: 2 }), bytes: 7 },
        { id: 4, data: JSON.stringify({ i: 3 }), bytes: 7 },
        { id: 5, data: JSON.stringify({ i: 4 }), bytes: 7 },
      ],
    });
    expect(buffer.replayAfter(1)).toEqual({ ok: false, reason: "expired" });
    expect(buffer.replayAfter(5)).toEqual({ ok: true, events: [] });
    expect(buffer.replayAfter(6)).toEqual({
      ok: false,
      reason: "future_cursor",
    });
    expect(buffer.replayAfter(-1)).toEqual({
      ok: false,
      reason: "invalid_cursor",
    });

    const byteBounded = new SseReplayBuffer(100, 10);
    byteBounded.append("1234567890");
    byteBounded.append("abcdefghij");
    expect(byteBounded.size).toBe(1);
    expect(byteBounded.earliestId).toBe(2);
    expect(byteBounded.latestId).toBe(2);
  });

  test("parseLastEventId accepts non-negative integers and rejects malformed cursors", () => {
    expect(parseLastEventId(null)).toBeNull();
    expect(parseLastEventId(undefined)).toBeNull();
    expect(parseLastEventId("")).toBeNull();
    expect(parseLastEventId("0")).toBe(0);
    expect(parseLastEventId(" 42 ")).toBe(42);
    expect(parseLastEventId("-1")).toBe("invalid");
    expect(parseLastEventId("abc")).toBe("invalid");
    expect(parseLastEventId("1.5")).toBe("invalid");
    expect(parseLastEventId("999999999999999999999999")).toBe("invalid");
  });

  test("reconnect with Last-Event-ID replays missed events including coalesced deltas", async () => {
    const registry = new SseReplayRegistry({ retentionMs: 5_000 });
    const source = new Subject<BaseEvent>();
    const key = commandReplayKey("owner-1", "thread-1", "cmd-1");
    const first = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: null,
      },
    });
    const reader = first.body?.getReader();
    if (!reader) throw new Error("expected response body");
    source.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-1",
      role: "assistant",
    } as BaseEvent);
    const firstText = await readUntil(reader, (text) => text.includes("id: 1"));
    expect(firstText).toContain("TEXT_MESSAGE_START");
    await reader.cancel();

    source.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-1",
      delta: "hel",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-1",
      delta: "lo",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m-1",
    } as BaseEvent);
    source.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    } as BaseEvent);
    source.complete();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const replay = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: "1",
      },
    });
    const replayText = await replay.text();
    expect(replayText).not.toContain("id: 1\n");
    expect(replayText).toContain("id: 2\n");
    expect(replayText).toContain("id: 3\n");
    expect(replayText).toContain("id: 4\n");
    expect(replayText).toContain('"delta":"hello"');
    expect(replayText).toContain("TEXT_MESSAGE_END");
    expect(replayText).toContain("RUN_FINISHED");
  });

  test("expired retention and evicted cursors both signal resync_required", async () => {
    const expiredRegistry = new SseReplayRegistry({ retentionMs: 10 });
    const expiredSource = new Subject<BaseEvent>();
    const expiredKey = commandReplayKey("owner-1", "thread-1", "cmd-expired");
    const first = eventStream(expiredSource, undefined, {
      replay: {
        registry: expiredRegistry,
        key: expiredKey,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: null,
      },
    });
    const reader = first.body?.getReader();
    if (!reader) throw new Error("expected response body");
    expiredSource.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-exp",
      role: "assistant",
    } as BaseEvent);
    await readUntil(reader, (text) => text.includes("id: 1"));
    await reader.cancel();
    expiredSource.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-exp",
    } as BaseEvent);
    expiredSource.complete();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const expiredReplay = eventStream(expiredSource, undefined, {
      replay: {
        registry: expiredRegistry,
        key: expiredKey,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: "1",
      },
    });
    const expiredText = await expiredReplay.text();
    expect(expiredText).toContain("chisabot.resync_required");
    expect(expiredText).toMatch(/not_found|expired/);

    const evictedRegistry = new SseReplayRegistry({
      maxEvents: 2,
      retentionMs: 5_000,
    });
    const evictedSource = new Subject<BaseEvent>();
    const evictedKey = commandReplayKey("owner-1", "thread-1", "cmd-evicted");
    const evictedFirst = eventStream(evictedSource, undefined, {
      replay: {
        registry: evictedRegistry,
        key: evictedKey,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: null,
      },
    });
    const evictedReader = evictedFirst.body?.getReader();
    if (!evictedReader) throw new Error("expected response body");
    evictedSource.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-evict",
      role: "assistant",
    } as BaseEvent);
    await readUntil(evictedReader, (text) => text.includes("id: 1"));
    await evictedReader.cancel();
    for (let i = 0; i < 3; i += 1) {
      evictedSource.next({
        type: EventType.CUSTOM,
        name: "chisabot.test",
        value: { i },
      } as BaseEvent);
    }
    const evictedReplay = eventStream(evictedSource, undefined, {
      replay: {
        registry: evictedRegistry,
        key: evictedKey,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: "1",
      },
    });
    const evictedText = await evictedReplay.text();
    expect(evictedText).toContain("chisabot.resync_required");
    expect(evictedText).toContain("expired");
  });

  test("replay lookup is isolated by owner and thread", async () => {
    const registry = new SseReplayRegistry({ retentionMs: 5_000 });
    const source = new Subject<BaseEvent>();
    const key = commandReplayKey("owner-a", "thread-a", "cmd-a");
    const first = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-a",
        threadId: "thread-a",
        lastEventId: null,
      },
    });
    const reader = first.body?.getReader();
    if (!reader) throw new Error("expected response body");
    source.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-a",
      role: "assistant",
    } as BaseEvent);
    await readUntil(reader, (text) => text.includes("id: 1"));
    await reader.cancel();
    source.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-a",
      delta: "secret",
    } as BaseEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(registry.lookup(key, "owner-b", "thread-a")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(registry.lookup(key, "owner-a", "thread-b")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(registry.lookup(key, "owner-a", "thread-a").ok).toBe(true);

    const wrongOwner = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-b",
        threadId: "thread-a",
        lastEventId: "1",
      },
    });
    const wrongOwnerText = await wrongOwner.text();
    expect(wrongOwnerText).toContain("chisabot.resync_required");
    expect(wrongOwnerText).not.toContain("secret");
  });

  test("invalid and future cursors signal resync_required", async () => {
    const registry = new SseReplayRegistry({ retentionMs: 5_000 });
    const source = new Subject<BaseEvent>();
    const key = commandReplayKey("owner-1", "thread-1", "cmd-cursor");
    const first = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: null,
      },
    });
    const reader = first.body?.getReader();
    if (!reader) throw new Error("expected response body");
    source.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-cursor",
      role: "assistant",
    } as BaseEvent);
    await readUntil(reader, (text) => text.includes("id: 1"));
    await reader.cancel();

    const invalid = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: "not-a-number",
      },
    });
    expect(await invalid.text()).toContain("invalid_cursor");

    const future = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: "99",
      },
    });
    expect(await future.text()).toContain("future_cursor");
  });
});

class SteppedTextAgent extends AbstractAgent {
  constructor(
    private readonly chunks: readonly string[],
    private readonly delayMs: number,
  ) {
    super({ agentId: "bot-sse-replay" });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      let cancelled = false;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const messageId = `asst-${randomUUID()}`;
      let at = 0;
      const emit = (event: BaseEvent, delay: number) => {
        timers.push(
          setTimeout(() => {
            if (!cancelled) subscriber.next(event);
          }, delay),
        );
      };
      emit(
        {
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent,
        at,
      );
      at += this.delayMs;
      emit(
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        } as BaseEvent,
        at,
      );
      for (const chunk of this.chunks) {
        at += this.delayMs;
        emit(
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: chunk,
          } as BaseEvent,
          at,
        );
      }
      at += this.delayMs;
      emit({ type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent, at);
      at += this.delayMs;
      emit(
        {
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent,
        at,
      );
      timers.push(
        setTimeout(() => {
          if (!cancelled) subscriber.complete();
        }, at + 1),
      );
      return () => {
        cancelled = true;
        for (const timer of timers) clearTimeout(timer);
      };
    });
  }

  override clone(): SteppedTextAgent {
    return new SteppedTextAgent(this.chunks, this.delayMs);
  }
}

describe("conversation routes SSE replay integration", () => {
  const OWNER_A: AgentActor = { id: "user-sse-a", role: "user" };
  const OWNER_B: AgentActor = { id: "user-sse-b", role: "user" };
  const BOT = "bot-sse-replay";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await handle.db.insert(users).values([
      {
        id: OWNER_A.id,
        email: "user-sse-a@chisabot.local",
        name: "SSE A",
      },
      {
        id: OWNER_B.id,
        email: "user-sse-b@chisabot.local",
        name: "SSE B",
      },
    ]);
  }, 30_000);

  afterAll(async () => {
    await handle?.close();
    handle = null;
  });

  test("reconnect with Last-Event-ID fills missed events and rejects cross-user reads", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const backend = await createLocalConversations(handle.db);
    let currentActor: AgentActor = OWNER_A;
    const routes = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () =>
          new SteppedTextAgent(["chunk-1", "chunk-2", "chunk-3"], 15),
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => currentActor,
    });

    const threadId = `thread-sse-${randomUUID()}`;
    const messageId = `msg-sse-${randomUUID()}`;
    const response = await routes.request(
      `/api/conversations/${threadId}/commands`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({
          agentId: BOT,
          input: {
            threadId,
            runId: `run-${randomUUID()}`,
            state: {},
            messages: [{ id: messageId, role: "user", content: "hello" }],
            tools: [],
            context: [],
          },
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-chisabot-command-id")).toBe(messageId);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected SSE body");
    const firstText = await readUntil(reader, (text) => text.includes("id: 1"));
    const lastSeenId = highestEventId(firstText);
    expect(lastSeenId).toBeGreaterThanOrEqual(1);
    await reader.cancel();

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (!(await backend.runner.isRunning({ threadId }))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    const replayResponse = await routes.request(
      `/api/conversations/${threadId}/events`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "Last-Event-ID": String(lastSeenId),
        },
        body: JSON.stringify({ commandId: messageId }),
      },
    );
    expect(replayResponse.status).toBe(200);
    const replayText = await replayResponse.text();
    expect(replayText).toContain("chunk-1");
    expect(replayText).toContain("chunk-2");
    expect(replayText).toContain("chunk-3");
    expect(replayText).toContain("RUN_FINISHED");
    for (const match of replayText.matchAll(/(?:^|\n)id: (\d+)\n/g)) {
      expect(Number(match[1])).toBeGreaterThan(lastSeenId);
    }

    currentActor = OWNER_B;
    const crossUser = await routes.request(
      `/api/conversations/${threadId}/events`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "Last-Event-ID": String(lastSeenId),
        },
        body: JSON.stringify({ commandId: messageId }),
      },
    );
    expect(crossUser.status).toBe(404);
    expect(await crossUser.text()).not.toContain("chunk-1");
  }, 20_000);
});

describe("SSE replay subscriber reentrancy", () => {
  test("synchronous pull() from enqueue never emits the same event id twice", () => {
    const source = new Subject<BaseEvent>();
    const hub = new SseReplayHub({
      key: "reentrant-key",
      ownerId: "owner-1",
      threadId: "thread-1",
      source,
    });
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    let subscriber: SseReplaySubscriber | undefined;
    let reentering = false;
    const controller = {
      get desiredSize() {
        return 1;
      },
      enqueue(chunk: Uint8Array) {
        chunks.push(decoder.decode(chunk));
        // Mirrors Bun's HTTP stream: enqueue synchronously triggers pull().
        if (reentering) return;
        reentering = true;
        try {
          subscriber?.pull();
        } finally {
          reentering = false;
        }
      },
      close() {},
    } as unknown as ReadableStreamDefaultController<Uint8Array>;
    subscriber = new SseReplaySubscriber(hub, controller, null);

    source.next({
      type: EventType.RUN_STARTED,
      threadId: "thread-1",
      runId: "run-1",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-1",
      role: "assistant",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-1",
      delta: "hello",
    } as BaseEvent);
    source.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    } as BaseEvent);

    const ids = chunks.map((chunk) => {
      const match = /^id: (\d+)\n/.exec(chunk);
      return match ? Number(match[1]) : null;
    });
    expect(ids).toEqual([1, 2, 3, 4]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(
      chunks.filter((chunk) => chunk.includes('"RUN_STARTED"')),
    ).toHaveLength(1);
    expect(
      chunks.filter((chunk) => chunk.includes('"RUN_FINISHED"')),
    ).toHaveLength(1);

    subscriber.close();
    hub.dispose("evicted");
  });

  test("eventStream emits each event id exactly once", async () => {
    const registry = new SseReplayRegistry({ retentionMs: 5_000 });
    const source = new Subject<BaseEvent>();
    const key = commandReplayKey("owner-1", "thread-1", "cmd-unique");
    const response = eventStream(source, undefined, {
      replay: {
        registry,
        key,
        ownerId: "owner-1",
        threadId: "thread-1",
        lastEventId: null,
      },
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected response body");
    source.next({
      type: EventType.RUN_STARTED,
      threadId: "thread-1",
      runId: "run-1",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-1",
      role: "assistant",
    } as BaseEvent);
    source.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-1",
      delta: "hello",
    } as BaseEvent);
    source.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    } as BaseEvent);
    source.complete();

    const text = await readUntil(reader, (value) =>
      value.includes("RUN_FINISHED"),
    );
    await reader.cancel();
    const ids = [...text.matchAll(/(?:^|\n)id: (\d+)\n/g)].map((match) =>
      Number(match[1]),
    );
    expect(ids).toEqual([1, 2, 3, 4]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(text.match(/"RUN_STARTED"/g)).toHaveLength(1);
    expect(text.match(/"RUN_FINISHED"/g)).toHaveLength(1);
  });
});
