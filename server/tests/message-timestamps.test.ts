import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  defaultApplyEvents,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import {
  MessageSchema,
  RunAgentInputSchema,
  TextMessageStartEventSchema,
} from "@ag-ui/core/schemas";
import { from, lastValueFrom, Observable, toArray } from "rxjs";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../shared/message-timestamp";
import { createConversationCommands } from "../src/conversations/commands";
import { createDatabase, type Database } from "../src/db/client";
import {
  applyAssistantTimestamps,
  closeInterruptedRun,
  createLocalConversations,
  prepareConversationMessages,
  stampTurnInputMessages,
} from "../src/local-conversations";
import {
  createMessageTimestamps,
  messageTimestampsFor,
} from "../src/message-timestamps";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

type FakeSqlCall = { sql: string; params: unknown[] };

function createMockDatabase(
  handler: (sql: string, params: unknown[]) => unknown[] | Promise<unknown[]>,
): { database: Database; calls: FakeSqlCall[] } {
  const calls: FakeSqlCall[] = [];
  const client = {
    async unsafe<T = unknown[]>(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return (await handler(sql, params)) as T;
    },
    async begin<T>(fn: (tx: typeof client) => Promise<T>): Promise<T> {
      return fn(client);
    },
  };
  return {
    database: { $client: client } as unknown as Database,
    calls,
  };
}

class FixedEventsAgent extends AbstractAgent {
  constructor(private readonly events: readonly BaseEvent[]) {
    super();
  }

  run() {
    return new Observable<BaseEvent>((subscriber) => {
      for (const event of this.events) subscriber.next(event);
      subscriber.complete();
    });
  }
}

describe("AG-UI protocol compatibility for metadata.createdAt", () => {
  test("RunAgentInputSchema, MessageSchema and TextMessageStartEventSchema preserve metadata.createdAt without stripping", () => {
    const iso = "2026-12-01T15:30:00.000Z";
    const userMessage = {
      id: "u-proto-1",
      role: "user" as const,
      content: "你好",
      metadata: { createdAt: iso },
    };
    const parsedMessage = MessageSchema.parse(userMessage);
    expect(readMessageCreatedAt(parsedMessage)).toBe(iso);

    const parsedInput = RunAgentInputSchema.parse({
      threadId: "th-proto",
      runId: "run-proto",
      state: {},
      messages: [userMessage],
      tools: [],
      context: [],
      forwardedProps: {},
    });
    expect(readMessageCreatedAt(parsedInput.messages[0])).toBe(iso);

    const parsedStart = TextMessageStartEventSchema.parse({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "a-proto-1",
      role: "assistant",
      metadata: { createdAt: iso },
    });
    expect(readMessageCreatedAt(parsedStart)).toBe(iso);
  });

  test("@ag-ui/client defaultApplyEvents merges TEXT_MESSAGE_START.metadata.createdAt onto assistant message on first frame", async () => {
    const iso = "2026-12-01T15:31:00.000Z";
    const agent = new FixedEventsAgent([]);
    const events: BaseEvent[] = [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "a-live-1",
        role: "assistant",
        metadata: { createdAt: iso },
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "a-live-1",
        delta: "收到",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "a-live-1",
      } as BaseEvent,
    ];
    let latest: Message[] = [];
    await new Promise<void>((resolve, reject) =>
      defaultApplyEvents(
        {
          threadId: "th-live",
          runId: "run-live",
          messages: [],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        from(events),
        agent,
        [],
      ).subscribe({
        next: (change) => {
          if (change.messages) latest = change.messages;
        },
        error: reject,
        complete: resolve,
      }),
    );
    expect(latest).toHaveLength(1);
    expect(latest[0]?.id).toBe("a-live-1");
    expect(readMessageCreatedAt(latest[0])).toBe(iso);
  });
});

describe("stampTurnInputMessages & prepareConversationMessages invariants", () => {
  test("stamps incoming and visible with identical server timestamp so normal user messages never enter privateIds", () => {
    const oldIso = "2026-11-30T10:00:00.000Z";
    const clientSkewedIso = "2099-01-01T00:00:00.000Z";
    const serverIso = "2026-12-01T15:40:00.000Z";
    const inboxIso = "2026-12-01T15:39:00.000Z";

    const stored: Message[] = [
      withMessageCreatedAt(
        { id: "u-old", role: "user", content: "old" } as Message,
        oldIso,
      ),
    ];
    const incoming: Message[] = [
      {
        id: "u-old",
        role: "user",
        content: "old",
        metadata: { createdAt: "2000-01-01T00:00:00.000Z" },
      } as Message,
      {
        id: "u-new",
        role: "user",
        content: "fresh",
        metadata: { createdAt: clientSkewedIso },
      } as Message,
      {
        id: "u-inbox",
        role: "user",
        content: "from inbox",
      } as Message,
    ];
    // 模拟 persistedInputMessages 与 incoming 不是同一数组引用且缺少 metadata 的场景
    const visible: Message[] = [
      { id: "u-old", role: "user", content: "old" } as Message,
      { id: "u-new", role: "user", content: "fresh" } as Message,
      { id: "u-inbox", role: "user", content: "from inbox" } as Message,
    ];
    const canonicalInbox = new Map<string, Message>([
      [
        "u-inbox",
        withMessageCreatedAt(
          { id: "u-inbox", role: "user", content: "from inbox" } as Message,
          inboxIso,
        ),
      ],
    ]);

    const stamped = stampTurnInputMessages(stored, incoming, visible, {
      canonicalInbox,
      now: () => serverIso,
    });

    // 已落库消息保持原样；新消息改为服务端权威时间；收件箱消息保留入队时间
    expect(readMessageCreatedAt(stamped.incoming[1])).toBe(serverIso);
    expect(readMessageCreatedAt(stamped.visible[1])).toBe(serverIso);
    expect(readMessageCreatedAt(stamped.incoming[2])).toBe(inboxIso);
    expect(readMessageCreatedAt(stamped.visible[2])).toBe(inboxIso);

    const prepared = prepareConversationMessages(
      stored,
      stamped.incoming,
      stamped.visible,
    );
    expect(readMessageCreatedAt(prepared.visible[0])).toBe(oldIso);
    expect(readMessageCreatedAt(prepared.visible[1])).toBe(serverIso);
    expect(readMessageCreatedAt(prepared.visible[2])).toBe(inboxIso);

    // 验证 u-new / u-inbox 不会被误判进 privateIds 导致事件被过滤
    const passEvent = prepared.event({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "u-new",
      role: "user",
    } as BaseEvent);
    expect(passEvent).toBeDefined();
    const passInbox = prepared.event({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "u-inbox",
      role: "user",
    } as BaseEvent);
    expect(passInbox).toBeDefined();
  });

  test("applyAssistantTimestamps attaches TEXT_MESSAGE_START timestamps only to matching assistant rows", () => {
    const iso = "2026-12-01T15:45:00.000Z";
    const userMsg: Message = { id: "u1", role: "user", content: "q" };
    const botMsg: Message = { id: "a1", role: "assistant", content: "ans" };
    const otherBot: Message = { id: "a2", role: "assistant", content: "other" };
    const map = new Map([["a1", iso]]);

    const stamped = applyAssistantTimestamps([userMsg, botMsg, otherBot], map);
    expect(stamped[0]).toBe(userMsg);
    expect(readMessageCreatedAt(stamped[1])).toBe(iso);
    expect(stamped[2]).toBe(otherBot);
    // 再次应用相同时间戳保持原引用
    expect(applyAssistantTimestamps(stamped, map)).toBe(stamped);
  });
});

describe("commands.accept idempotency with frozen optimistic metadata.createdAt", () => {
  test("same commandId retry with identical payload returns alreadyAccepted without 409; changed payload returns 409", async () => {
    const savedPayloads = new Map<string, string>();
    const { database } = createMockDatabase((sql, params) => {
      if (sql.includes("INSERT INTO chisabot_conversation_commands")) {
        const key = `${params[0]}:${params[1]}`;
        if (savedPayloads.has(key)) return [];
        savedPayloads.set(key, String(params[5]));
        return [
          {
            thread_id: params[0],
            command_id: params[1],
            run_id: params[2],
            execution_run_id: null,
            owner_user_id: params[3],
            bot_id: params[4],
            input: JSON.parse(String(params[6])),
            status: "accepted",
          },
        ];
      }
      if (sql.includes("SELECT *,payload=$4::text::jsonb AS matches")) {
        const key = `${params[0]}:${params[1]}`;
        const matches = savedPayloads.get(key) === String(params[3]);
        return [
          {
            thread_id: params[0],
            command_id: params[1],
            run_id: "run-1",
            execution_run_id: null,
            owner_user_id: params[2],
            bot_id: params[4],
            input: {},
            status: "accepted",
            matches,
          },
        ];
      }
      return [];
    });

    const commands = createConversationCommands(database);
    const frozenOptimistic: RunAgentInput = {
      threadId: "th-idem",
      runId: "r-client",
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages: [
        {
          id: "cmd-1",
          role: "user",
          content: "hello",
          metadata: { createdAt: "2026-12-01T15:50:00.000Z" },
        } as Message,
      ],
    };

    const first = await commands.accept("user-1", "bot-1", frozenOptimistic);
    expect(first.alreadyAccepted).toBe(false);

    const retry = await commands.accept("user-1", "bot-1", frozenOptimistic);
    expect(retry.alreadyAccepted).toBe(true);

    const mutatedTimestamp: RunAgentInput = {
      ...frozenOptimistic,
      messages: [
        {
          id: "cmd-1",
          role: "user",
          content: "hello",
          metadata: { createdAt: "2026-12-01T15:50:05.000Z" },
        } as Message,
      ],
    };
    await expect(
      commands.accept("user-1", "bot-1", mutatedTimestamp),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("createMessageTimestamps zero-migration backfill & cache", () => {
  test("short-circuits with 0 SQL when all user/assistant messages already carry valid metadata.createdAt", async () => {
    const { database, calls } = createMockDatabase(() => []);
    const store = createMessageTimestamps(database);
    const messages = [
      withMessageCreatedAt(
        { id: "u1", role: "user", content: "hi" },
        "2026-12-01T10:00:00.000Z",
      ),
      { id: "t1", role: "tool", content: "ok", toolCallId: "tc1" },
      withMessageCreatedAt(
        { id: "a1", role: "assistant", content: "hello" },
        "2026-12-01T10:00:01.000Z",
      ),
    ];
    const annotated = await store.annotateMessages("th-zero", messages);
    expect(calls).toHaveLength(0);
    expect(annotated).toEqual(messages);
  });

  test("backfills assistant from TEXT_MESSAGE_START, user from RUN_STARTED / inbox / commands, leaves unknown empty, and caches results", async () => {
    const a1Iso = "2026-12-01T08:00:05.000Z";
    const u1Iso = "2026-12-01T08:00:00.000Z";
    const uInboxIso = "2026-12-01T08:01:00.000Z";
    const uCmdIso = "2026-12-01T08:02:00.000Z";

    const { database, calls } = createMockDatabase((sql, params) => {
      const ids = JSON.parse(String(params[1])) as string[];
      if (sql.includes("TEXT_MESSAGE_START")) {
        return ids.includes("a1")
          ? [{ message_id: "a1", created_at: new Date(a1Iso) }]
          : [];
      }
      if (sql.includes("RUN_STARTED")) {
        return ids.includes("u1")
          ? [{ message_id: "u1", created_at: new Date(u1Iso) }]
          : [];
      }
      if (sql.includes("FROM chisabot_thread_inbox")) {
        return ids.includes("u-inbox")
          ? [{ message_id: "u-inbox", created_at: new Date(uInboxIso) }]
          : [];
      }
      if (sql.includes("FROM chisabot_conversation_commands")) {
        return ids.includes("u-cmd")
          ? [{ message_id: "u-cmd", created_at: new Date(uCmdIso) }]
          : [];
      }
      return [];
    });

    const store = createMessageTimestamps(database);
    const raw = [
      { id: "u1", role: "user", content: "first" },
      { id: "a1", role: "assistant", content: "reply" },
      { id: "u-inbox", role: "user", content: "steer" },
      { id: "u-cmd", role: "user", content: "command-only" },
      { id: "u-unknown", role: "user", content: "legacy without event" },
      { id: "a-unknown", role: "assistant", content: "legacy assistant" },
    ];

    const first = await store.annotateMessages("th-backfill", raw);
    expect(readMessageCreatedAt(first[0])).toBe(u1Iso);
    expect(readMessageCreatedAt(first[1])).toBe(a1Iso);
    expect(readMessageCreatedAt(first[2])).toBe(uInboxIso);
    expect(readMessageCreatedAt(first[3])).toBe(uCmdIso);
    // 找不到事件时严格留空，绝不造假时间
    expect(readMessageCreatedAt(first[4])).toBeUndefined();
    expect(readMessageCreatedAt(first[5])).toBeUndefined();
    expect(calls.length).toBe(4);

    // 二次读取全部命中进程内缓存，0 SQL
    const second = await store.annotateMessages("th-backfill", raw);
    expect(calls.length).toBe(4);
    expect(second).toEqual(first);
    expect(store.cacheSize()).toBe(6);

    // 同一 database 实例复用 WeakMap 单例
    expect(messageTimestampsFor(database)).toBe(messageTimestampsFor(database));
  });

  test("transient DB error does not fail read and does not poison cache with miss", async () => {
    let fail = true;
    const recoveredIso = "2026-12-01T09:00:00.000Z";
    const { database } = createMockDatabase(() => {
      if (fail) throw new Error("connection reset");
      return [{ message_id: "a-retry", created_at: new Date(recoveredIso) }];
    });

    const store = createMessageTimestamps(database);
    const messages = [{ id: "a-retry", role: "assistant", content: "hi" }];

    const first = await store.annotateMessages("th-err", messages);
    expect(readMessageCreatedAt(first[0])).toBeUndefined();
    expect(store.cacheSize()).toBe(0);

    fail = false;
    const second = await store.annotateMessages("th-err", messages);
    expect(readMessageCreatedAt(second[0])).toBe(recoveredIso);
  });

  test("closeInterruptedRun injects event created_at onto replayed assistant messages", async () => {
    const eventTime = "2026-12-01T11:22:33.444Z";
    let savedMessages: Message[] = [];
    const { database } = createMockDatabase((sql, params) => {
      if (sql.includes("FROM chisabot_tool_operations")) return [];
      if (sql.includes("FROM chisabot_local_threads WHERE id=$1")) {
        return [
          {
            id: "th-mock-crash",
            owner_user_id: "u1",
            agent_id: "bot1",
            name: null,
            archived: false,
            run_id: null,
            lock_expires_at: null,
            created_at: new Date(eventTime),
            updated_at: new Date(eventTime),
            snapshot_sequence: 0,
            messages: [
              withMessageCreatedAt(
                { id: "u-pre", role: "user", content: "hi" } as Message,
                "2026-12-01T11:22:30.000Z",
              ),
            ],
            state: {},
          },
        ];
      }
      if (
        sql.includes(
          "SELECT sequence,event,created_at FROM chisabot_local_events",
        )
      ) {
        return [
          {
            sequence: 1,
            event: {
              type: EventType.RUN_STARTED,
              threadId: "th-mock-crash",
              runId: "run-mock-crash",
            },
            created_at: new Date(eventTime),
          },
          {
            sequence: 2,
            event: {
              type: EventType.TEXT_MESSAGE_START,
              messageId: "a-mock-crash",
              role: "assistant",
            },
            created_at: new Date(eventTime),
          },
          {
            sequence: 3,
            event: {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: "a-mock-crash",
              delta: "中断前的半截输出",
            },
            created_at: new Date(eventTime),
          },
        ];
      }
      if (sql.includes("INSERT INTO chisabot_local_events")) {
        return [
          {
            sequence: 4,
            event: JSON.parse(String(params[2])),
            created_at: new Date("2026-12-01T11:23:00.000Z"),
          },
        ];
      }
      if (sql.includes("UPDATE chisabot_local_threads SET messages=$2")) {
        savedMessages = JSON.parse(String(params[1])) as Message[];
        return [];
      }
      return [];
    });

    const closed = await closeInterruptedRun(
      database,
      "th-mock-crash",
      "run-mock-crash",
    );
    expect(closed).toBe(true);
    const recovered = savedMessages.find((m) => m.id === "a-mock-crash");
    expect(recovered).toBeDefined();
    expect(readMessageCreatedAt(recovered)).toBe(eventTime);
  });
});

const url = process.env.TEST_DATABASE_URL ? testDatabaseUrl() : null;
describe.skipIf(!url)("message timestamps PostgreSQL integration", () => {
  const database = url ? createDatabase(url, TEST_POOL) : (null as never);
  const owner = `ts-user-${randomUUID().slice(0, 8)}`;
  const agentId = `ts-bot-${randomUUID().slice(0, 8)}`;
  const createdThreads: string[] = [];
  let backend: Awaited<ReturnType<typeof createLocalConversations>>;

  beforeAll(async () => {
    backend = await createLocalConversations(database);
  });

  afterAll(async () => {
    for (const threadId of createdThreads) {
      await database.$client.unsafe(
        "DELETE FROM chisabot_conversation_commands WHERE thread_id = $1",
        [threadId],
      );
      await database.$client.unsafe(
        "DELETE FROM chisabot_thread_inbox WHERE thread_id = $1",
        [threadId],
      );
      await database.$client.unsafe(
        "DELETE FROM chisabot_thread_inbox_control WHERE thread_id = $1",
        [threadId],
      );
      await database.$client.unsafe(
        "DELETE FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
    }
  });

  test("TEXT_MESSAGE_START streaming timestamp matches persisted chisabot_local_threads.messages and commands.accept retries cleanly", async () => {
    const threadId = `th-ts-live-${randomUUID().slice(0, 8)}`;
    createdThreads.push(threadId);
    await backend.client.getOrCreateThread({
      threadId,
      userId: owner,
      agentId,
    });

    const userMessageId = `u-${randomUUID().slice(0, 8)}`;
    const assistantMessageId = `a-${randomUUID().slice(0, 8)}`;
    const input: RunAgentInput = {
      threadId,
      runId: `run-${randomUUID().slice(0, 8)}`,
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages: [
        {
          id: userMessageId,
          role: "user",
          content: "测一下时间戳",
          metadata: { createdAt: "2020-01-01T00:00:00.000Z" },
        } as Message,
      ],
    };

    const firstAccept = await backend.commands.accept(owner, agentId, input);
    const secondAccept = await backend.commands.accept(owner, agentId, input);
    expect(firstAccept.alreadyAccepted).toBe(false);
    expect(secondAccept.alreadyAccepted).toBe(true);

    const agent = new FixedEventsAgent([
      {
        type: EventType.RUN_STARTED,
        threadId,
        runId: firstAccept.record.run_id,
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: assistantMessageId,
        role: "assistant",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: assistantMessageId,
        delta: "时间戳已同步",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_END,
        messageId: assistantMessageId,
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId,
        runId: firstAccept.record.run_id,
      } as BaseEvent,
    ]);

    const emitted = await lastValueFrom(
      backend.runner
        .run({
          threadId,
          agent,
          input: { ...input, runId: firstAccept.record.run_id },
        })
        .pipe(toArray()),
    );

    const startEvent = emitted.find(
      (event) => event.type === EventType.TEXT_MESSAGE_START,
    );
    const streamedCreatedAt = readMessageCreatedAt(startEvent);
    expect(streamedCreatedAt).toBeDefined();

    const [row] = await database.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    const savedUser = row?.messages.find((m) => m.id === userMessageId);
    const savedAssistant = row?.messages.find(
      (m) => m.id === assistantMessageId,
    );
    // 用户消息落库使用服务端权威时间而非客户端 2020 乐观值
    expect(readMessageCreatedAt(savedUser)).toBeDefined();
    expect(readMessageCreatedAt(savedUser)).not.toBe(
      "2020-01-01T00:00:00.000Z",
    );
    // 助手消息流式下发与落库时间戳严格一致
    expect(readMessageCreatedAt(savedAssistant)).toBe(streamedCreatedAt);
  });

  test("closeInterruptedRun replays event created_at onto interrupted assistant message", async () => {
    const threadId = `th-ts-crash-${randomUUID().slice(0, 8)}`;
    const runId = `run-crash-${randomUUID().slice(0, 8)}`;
    createdThreads.push(threadId);
    await backend.client.getOrCreateThread({
      threadId,
      userId: owner,
      agentId,
    });
    const eventTime = "2026-12-01T11:22:33.444Z";
    await database.$client.unsafe(
      "UPDATE chisabot_local_threads SET snapshot_sequence = 0 WHERE id = $1",
      [threadId],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'interrupted')",
      [threadId, runId],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)",
      [
        threadId,
        runId,
        JSON.stringify({ type: EventType.RUN_STARTED, threadId, runId }),
        eventTime,
      ],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)",
      [
        threadId,
        runId,
        JSON.stringify({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "a-crash-1",
          role: "assistant",
        }),
        eventTime,
      ],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)",
      [
        threadId,
        runId,
        JSON.stringify({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "a-crash-1",
          delta: "半截回复",
        }),
        eventTime,
      ],
    );

    const closed = await closeInterruptedRun(database, threadId, runId);
    expect(closed).toBe(true);
    const [row] = await database.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    const recovered = row?.messages.find((m) => m.id === "a-crash-1");
    expect(readMessageCreatedAt(recovered)).toBe(eventTime);
  });

  test("legacy messages backfill MIN(created_at) across repeated RUN_STARTED, inbox fallback, and leave missing empty", async () => {
    const threadId = `th-ts-legacy-${randomUUID().slice(0, 8)}`;
    createdThreads.push(threadId);
    await backend.client.getOrCreateThread({
      threadId,
      userId: owner,
      agentId,
    });
    const t1 = "2026-11-20T08:00:00.000Z";
    const t2 = "2026-11-20T08:05:00.000Z";
    const tBot = "2026-11-20T08:00:10.000Z";
    const tInbox = "2026-11-20T08:02:00.000Z";

    // 插入两轮 RUN_STARTED，均携带 u-legacy-1，验证严格取 MIN(created_at) = t1
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, 'r1', $2::text::jsonb, $3::timestamptz)",
      [
        threadId,
        JSON.stringify({
          type: EventType.RUN_STARTED,
          input: {
            messages: [{ id: "u-legacy-1", role: "user", content: "q1" }],
          },
        }),
        t1,
      ],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, 'r2', $2::text::jsonb, $3::timestamptz)",
      [
        threadId,
        JSON.stringify({
          type: EventType.RUN_STARTED,
          input: {
            messages: [{ id: "u-legacy-1", role: "user", content: "q1" }],
          },
        }),
        t2,
      ],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at) VALUES ($1, 'r1', $2::text::jsonb, $3::timestamptz)",
      [
        threadId,
        JSON.stringify({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "a-legacy-1",
          role: "assistant",
        }),
        tBot,
      ],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_thread_inbox (thread_id, id, owner_user_id, message, status, created_at) VALUES ($1, 'u-legacy-inbox', $2, $3::text::jsonb, 'answered', $4::timestamptz)",
      [
        threadId,
        owner,
        JSON.stringify({ id: "u-legacy-inbox", role: "user", content: "插话" }),
        tInbox,
      ],
    );

    const store = createMessageTimestamps(database);
    const out = await store.annotateMessages(threadId, [
      { id: "u-legacy-1", role: "user", content: "q1" },
      { id: "a-legacy-1", role: "assistant", content: "a1" },
      { id: "u-legacy-inbox", role: "user", content: "插话" },
      { id: "u-no-event", role: "user", content: "no event" },
    ]);

    expect(readMessageCreatedAt(out[0])).toBe(t1);
    expect(readMessageCreatedAt(out[1])).toBe(tBot);
    expect(readMessageCreatedAt(out[2])).toBe(tInbox);
    expect(readMessageCreatedAt(out[3])).toBeUndefined();
  });
});
