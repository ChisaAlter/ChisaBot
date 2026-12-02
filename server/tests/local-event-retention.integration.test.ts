import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { EventType, type Message } from "@ag-ui/client";
import postgres from "postgres";
import { readMessageCreatedAt } from "../../shared/message-timestamp";
import {
  LOCAL_EVENTS_SWEEP_LOCK,
  sweepLocalEvents,
} from "../src/audit-retention";
import { createDatabase } from "../src/db/client";
import { createLocalConversations } from "../src/local-conversations";
import { createMessageTimestamps } from "../src/message-timestamps";
import { truncateThread } from "../src/thread-truncate";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * CB-031 PostgreSQL 集成测试：验证两阶段「先具化 CB-160 时间戳、再安全裁剪」线程级事务、
 * 6 重空闲与崩溃 tail 守卫、`FOR UPDATE SKIP LOCKED` 非阻塞语义、下游元数据读点完整性、
 * `truncateThread` 兼容性、重复 sweep 幂等性以及部分索引存在性。
 */

const databaseUrl = testDatabaseUrl();
const database = createDatabase(databaseUrl, TEST_POOL);

const owner = `cb031-user-${randomUUID().slice(0, 8)}`;
const agentId = `cb031-bot-${randomUUID().slice(0, 8)}`;
const createdThreads: string[] = [];
let backend: Awaited<ReturnType<typeof createLocalConversations>>;

beforeAll(async () => {
  backend = await createLocalConversations(database);
});

afterEach(async () => {
  for (const threadId of createdThreads.splice(0)) {
    await database.$client.unsafe(
      "DELETE FROM chisabot_conversation_commands WHERE thread_id = $1",
      [threadId],
    );
    await database.$client.unsafe(
      "DELETE FROM chisabot_dsh_runs WHERE thread_id = $1",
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
      "DELETE FROM chisabot_thread_truncations WHERE thread_id = $1",
      [threadId],
    );
    await database.$client.unsafe(
      "DELETE FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
  }
});

afterAll(async () => {
  await database.$client.close();
});

async function insertEvent(
  threadId: string,
  runId: string,
  event: Record<string, unknown>,
  createdAtIso: string,
): Promise<bigint> {
  const rows = await database.$client.unsafe<{ sequence: string }[]>(
    `INSERT INTO chisabot_local_events (thread_id, run_id, event, created_at)
     VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)
     RETURNING sequence::text AS sequence`,
    [threadId, runId, JSON.stringify(event), createdAtIso],
  );
  const seq = rows[0]?.sequence;
  if (!seq) throw new Error("failed to insert test event");
  return BigInt(seq);
}

function daysAgoIso(days: number, plusMs = 0): string {
  return new Date(Date.now() - days * 86_400_000 + plusMs).toISOString();
}

async function seedThreeOldRuns(threadId: string) {
  createdThreads.push(threadId);
  await backend.client.getOrCreateThread({ threadId, userId: owner, agentId });

  const t1User = daysAgoIso(30, 0);
  const tInbox = daysAgoIso(30, 2_000);
  const tCmd = daysAgoIso(30, 3_000);
  const t1Bot = daysAgoIso(30, 5_000);
  const t1Done = daysAgoIso(30, 10_000);
  const t2User = daysAgoIso(25, 0);
  const t2Bot = daysAgoIso(25, 5_000);
  const t2Done = daysAgoIso(25, 10_000);
  const t3User = daysAgoIso(20, 0);
  const t3Bot = daysAgoIso(20, 5_000);
  const t3Done = daysAgoIso(20, 10_000);
  const pinnedUpdatedAt = t3Done;

  for (const [runId, status, createdAt] of [
    ["r1", "stopped", t1User],
    ["r2", "finished", t2User],
    ["r3", "finished", t3User],
  ] as const) {
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status, created_at, finished_at)
       VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz)`,
      [threadId, runId, status, createdAt],
    );
  }

  // Run 1（将被裁剪中间事件）：带 stopped 状态与 fallback 元数据
  await insertEvent(
    threadId,
    "r1",
    {
      type: EventType.RUN_STARTED,
      threadId,
      runId: "r1",
      input: { messages: [{ id: "u1", role: "user", content: "第一轮" }] },
    },
    t1User,
  );
  await insertEvent(
    threadId,
    "r1",
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "a1",
      role: "assistant",
    },
    t1Bot,
  );
  await insertEvent(
    threadId,
    "r1",
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "a1",
      delta: "第一轮回复",
    },
    t1Bot,
  );
  await insertEvent(
    threadId,
    "r1",
    { type: EventType.TEXT_MESSAGE_END, messageId: "a1" },
    t1Done,
  );
  await insertEvent(
    threadId,
    "r1",
    {
      type: EventType.RUN_FINISHED,
      threadId,
      runId: "r1",
      metadata: {
        modelFallback: {
          from: "openai/gpt-primary",
          to: "openai/gpt-backup",
          reason: "quota",
        },
      },
    },
    t1Done,
  );

  // Run 2（keepRuns=2 保护）
  await insertEvent(
    threadId,
    "r2",
    {
      type: EventType.RUN_STARTED,
      threadId,
      runId: "r2",
      input: { messages: [{ id: "u2", role: "user", content: "第二轮" }] },
    },
    t2User,
  );
  await insertEvent(
    threadId,
    "r2",
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "a2",
      role: "assistant",
    },
    t2Bot,
  );
  await insertEvent(
    threadId,
    "r2",
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "a2",
      delta: "第二轮回复",
    },
    t2Bot,
  );
  await insertEvent(
    threadId,
    "r2",
    { type: EventType.RUN_FINISHED, threadId, runId: "r2" },
    t2Done,
  );

  // Run 3（keepRuns=2 保护，且含 usage 供 contextReading 读取）
  await insertEvent(
    threadId,
    "r3",
    {
      type: EventType.RUN_STARTED,
      threadId,
      runId: "r3",
      input: { messages: [{ id: "u3", role: "user", content: "第三轮" }] },
    },
    t3User,
  );
  await insertEvent(
    threadId,
    "r3",
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "a3",
      role: "assistant",
    },
    t3Bot,
  );
  await insertEvent(
    threadId,
    "r3",
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "a3",
      delta: "第三轮回复",
    },
    t3Bot,
  );
  const lastSeq = await insertEvent(
    threadId,
    "r3",
    {
      type: EventType.RUN_FINISHED,
      threadId,
      runId: "r3",
      metadata: {
        contextUsage: { inputTokens: 123, outputTokens: 45 },
      },
    },
    t3Done,
  );

  // 补充 inbox 与 command 来源的缺失时间戳老消息
  await database.$client.unsafe(
    `INSERT INTO chisabot_thread_inbox (thread_id, id, owner_user_id, message, status, created_at)
     VALUES ($1, 'u-inbox', $2, $3::text::jsonb, 'answered', $4::timestamptz)`,
    [
      threadId,
      owner,
      JSON.stringify({ id: "u-inbox", role: "user", content: "插话" }),
      tInbox,
    ],
  );
  await database.$client.unsafe(
    `INSERT INTO chisabot_conversation_commands
       (thread_id, command_id, run_id, owner_user_id, bot_id, payload, input, status, created_at)
     VALUES ($1, 'u-cmd', 'r-cmd', $2, $3, '{}'::jsonb, '{}'::jsonb, 'settled', $4::timestamptz)`,
    [threadId, owner, agentId, tCmd],
  );

  const messages: Message[] = [
    { id: "u1", role: "user", content: "第一轮" },
    { id: "u-inbox", role: "user", content: "插话" },
    { id: "u-cmd", role: "user", content: "命令补录" },
    { id: "u-orphan", role: "user", content: "无事件老消息" },
    { id: "a1", role: "assistant", content: "第一轮回复" },
    { id: "u2", role: "user", content: "第二轮" },
    { id: "a2", role: "assistant", content: "第二轮回复" },
    { id: "u3", role: "user", content: "第三轮" },
    { id: "a3", role: "assistant", content: "第三轮回复" },
  ];

  await database.$client.unsafe(
    `UPDATE chisabot_local_threads
     SET messages = $2::text::jsonb,
         snapshot_sequence = $3::bigint,
         updated_at = $4::timestamptz
     WHERE id = $1`,
    [threadId, JSON.stringify(messages), String(lastSeq), pinnedUpdatedAt],
  );

  return {
    lastSeq,
    pinnedUpdatedAt,
    t1User,
    t1Bot,
    t2User,
    t2Bot,
    t3User,
    t3Bot,
    tInbox,
    tCmd,
  };
}

describe("CB-031 local event retention PostgreSQL integration", () => {
  test("0072 partial index exists on chisabot_local_events", async () => {
    const rows = await database.$client.unsafe<
      { indexname: string; indexdef: string }[]
    >(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE tablename = 'chisabot_local_events'
         AND indexname = 'chisabot_local_events_prunable_created_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain("created_at");
    expect(rows[0]?.indexdef).toContain("thread_id");
    expect(rows[0]?.indexdef).toContain("RUN_STARTED");
  });

  test("materializes CB-160 timestamps before pruning, keeps updated_at unchanged, preserves keepRuns/lifecycle/max(sequence), and is idempotent", async () => {
    const threadId = `th-cb031-ok-${randomUUID().slice(0, 8)}`;
    const seeded = await seedThreeOldRuns(threadId);

    const first = await sweepLocalEvents(databaseUrl, 14, { keepRuns: 2 });
    expect(first.deleted).toBeGreaterThanOrEqual(3);
    expect(first.materializedTimestamps).toBeGreaterThanOrEqual(8);

    // 1. r1 中间事件已删，r1 生命周期行完整保留，r2/r3 全部保留，max(sequence) 不回退
    const remainingEvents = await database.$client.unsafe<
      { sequence: string; run_id: string; type: string }[]
    >(
      `SELECT sequence::text AS sequence, run_id, event->>'type' AS type
       FROM chisabot_local_events
       WHERE thread_id = $1
       ORDER BY chisabot_local_events.sequence ASC`,
      [threadId],
    );
    const r1Types = remainingEvents
      .filter((e) => e.run_id === "r1")
      .map((e) => e.type);
    expect(r1Types).toEqual([EventType.RUN_STARTED, EventType.RUN_FINISHED]);
    expect(
      remainingEvents.filter((e) => e.run_id === "r2").map((e) => e.type),
    ).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_FINISHED,
    ]);
    expect(
      remainingEvents.filter((e) => e.run_id === "r3").map((e) => e.type),
    ).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_FINISHED,
    ]);
    const afterMaxSeq = BigInt(
      remainingEvents[remainingEvents.length - 1]?.sequence ?? "0",
    );
    expect(afterMaxSeq).toBe(seeded.lastSeq);

    // 2. chisabot_local_threads.messages 已具化精确时间戳，updated_at 严格未变
    const [threadRow] = await database.$client.unsafe<
      { messages: Message[]; updated_at: Date }[]
    >("SELECT messages, updated_at FROM chisabot_local_threads WHERE id = $1", [
      threadId,
    ]);
    expect(threadRow).toBeDefined();
    if (!threadRow) throw new Error("expected thread row");
    expect(new Date(threadRow.updated_at).toISOString()).toBe(
      seeded.pinnedUpdatedAt,
    );
    const byId = new Map(threadRow.messages.map((m) => [m.id, m]));
    expect(readMessageCreatedAt(byId.get("u1"))).toBe(seeded.t1User);
    expect(readMessageCreatedAt(byId.get("a1"))).toBe(seeded.t1Bot);
    expect(readMessageCreatedAt(byId.get("u-inbox"))).toBe(seeded.tInbox);
    expect(readMessageCreatedAt(byId.get("u-cmd"))).toBe(seeded.tCmd);
    // 查不到事件的消息严格留空，绝不伪造
    expect(readMessageCreatedAt(byId.get("u-orphan"))).toBeUndefined();

    // 3. 清空 LRU（新建实例）后读取时间戳 100% 一致
    const freshTimestamps = createMessageTimestamps(database);
    const annotated = await freshTimestamps.annotateMessages(
      threadId,
      threadRow.messages,
    );
    const annotatedById = new Map(annotated.map((m) => [m.id, m]));
    expect(readMessageCreatedAt(annotatedById.get("a1"))).toBe(seeded.t1Bot);
    expect(readMessageCreatedAt(annotatedById.get("u1"))).toBe(seeded.t1User);
    expect(readMessageCreatedAt(annotatedById.get("u-orphan"))).toBeUndefined();

    // 4. 下游元数据读点（stoppedTurns / fallbackTurns / lastSentAt / contextReading）与 truncateThread 均正常
    const threadUrl = `http://localhost/api/conversations/threads/${encodeURIComponent(threadId)}`;
    const stoppedResponse = await backend.handle(
      new Request(`${threadUrl}/stopped`),
      owner,
    );
    expect(stoppedResponse?.status).toBe(200);
    const stoppedJson = (await stoppedResponse?.json()) as {
      userMessageIds?: string[];
    };
    expect(stoppedJson.userMessageIds).toContain("u1");

    const fallbacksResponse = await backend.handle(
      new Request(`${threadUrl}/fallbacks`),
      owner,
    );
    expect(fallbacksResponse?.status).toBe(200);
    const fallbacksJson = (await fallbacksResponse?.json()) as {
      turns?: Array<{ userMessageId: string; to: string }>;
    };
    expect(
      fallbacksJson.turns?.some(
        (t) => t.userMessageId === "u1" && t.to === "openai/gpt-backup",
      ),
    ).toBe(true);

    const contextResponse = await backend.handle(
      new Request(`${threadUrl}/context`),
      owner,
    );
    expect(contextResponse?.status).toBe(200);
    const contextJson = (await contextResponse?.json()) as {
      context?: { tokens: number; source: string } | null;
    };
    expect(contextJson.context?.source).toBe("measured");
    expect(contextJson.context?.tokens).toBe(168);

    const sentAtResponse = await backend.handle(
      new Request(`${threadUrl}/sent-at`),
      owner,
    );
    expect(sentAtResponse?.status).toBe(200);
    const sentAtJson = (await sentAtResponse?.json()) as {
      userMessageId: string | null;
      at: string | null;
    };
    expect(sentAtJson.userMessageId).toBe("u3");
    expect(sentAtJson.at).toBe(seeded.t3User);

    // 5. 重复 sweep 完全幂等（0 行再删，0 时间戳重写）
    const second = await sweepLocalEvents(databaseUrl, 14, { keepRuns: 2 });
    expect(second.deleted).toBe(0);
    expect(second.materializedTimestamps).toBe(0);

    // 6. 从已裁剪中间事件的第 1 轮执行 truncateThread 依然成功
    const truncated = await truncateThread(database, {
      threadId,
      ownerUserId: owner,
      fromMessageId: "u1",
      mode: "resend",
    });
    expect(truncated.kept).toBe(0);
    expect(truncated.removed).toContain("u1");
  });

  test("skips threads failing any of the 6 idle/crash-tail guards or locked by another transaction without blocking", async () => {
    const cases: Array<{
      name: string;
      mutate: (threadId: string, lastSeq: bigint) => Promise<void>;
    }> = [
      {
        name: "missing snapshot_sequence",
        mutate: async (threadId) => {
          await database.$client.unsafe(
            "UPDATE chisabot_local_threads SET snapshot_sequence = NULL WHERE id = $1",
            [threadId],
          );
        },
      },
      {
        name: "active lease (run_id IS NOT NULL)",
        mutate: async (threadId) => {
          await database.$client.unsafe(
            "UPDATE chisabot_local_threads SET run_id = 'r-live', lock_expires_at = now() + interval '5 minutes' WHERE id = $1",
            [threadId],
          );
        },
      },
      {
        name: "active chisabot_local_runs",
        mutate: async (threadId) => {
          await database.$client.unsafe(
            "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, 'r-active', 'running')",
            [threadId],
          );
        },
      },
      {
        name: "active chisabot_dsh_runs (waiting)",
        mutate: async (threadId) => {
          await database.$client.unsafe(
            `INSERT INTO chisabot_dsh_runs
               (thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision, generation, baseline, input, status)
             VALUES ($1, 'r-dsh', $2, $3, 's1', 1, 'g1', 0, '{}'::jsonb, 'waiting')`,
            [threadId, owner, agentId],
          );
        },
      },
      {
        name: "pending chisabot_conversation_commands",
        mutate: async (threadId) => {
          await database.$client.unsafe(
            `INSERT INTO chisabot_conversation_commands
               (thread_id, command_id, run_id, owner_user_id, bot_id, payload, input, status)
             VALUES ($1, 'cmd-pending', 'r-cmd-pending', $2, $3, '{}'::jsonb, '{}'::jsonb, 'queued')`,
            [threadId, owner, agentId],
          );
        },
      },
      {
        name: "unsnapshotted crash tail (sequence > snapshot_sequence)",
        mutate: async (threadId, lastSeq) => {
          await database.$client.unsafe(
            "UPDATE chisabot_local_threads SET snapshot_sequence = $2::bigint WHERE id = $1",
            [threadId, String(lastSeq - 1n)],
          );
        },
      },
    ];

    for (const guardCase of cases) {
      const threadId = `th-cb031-guard-${randomUUID().slice(0, 8)}`;
      const seeded = await seedThreeOldRuns(threadId);
      await guardCase.mutate(threadId, seeded.lastSeq);

      const beforeRows = await database.$client.unsafe<{ count: string }[]>(
        "SELECT count(*)::text AS count FROM chisabot_local_events WHERE thread_id = $1",
        [threadId],
      );
      await sweepLocalEvents(databaseUrl, 14, { keepRuns: 2 });
      const afterRows = await database.$client.unsafe<{ count: string }[]>(
        "SELECT count(*)::text AS count FROM chisabot_local_events WHERE thread_id = $1",
        [threadId],
      );
      expect(afterRows[0]?.count).toBe(beforeRows[0]?.count);

      // 跳过时也不应改写 messages
      const [row] = await database.$client.unsafe<{ messages: Message[] }[]>(
        "SELECT messages FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      expect(readMessageCreatedAt(row?.messages[0])).toBeUndefined();
    }

    // FOR UPDATE SKIP LOCKED：前台事务持锁时 sweeper 立即跳过不阻塞
    const lockedThread = `th-cb031-locked-${randomUUID().slice(0, 8)}`;
    await seedThreeOldRuns(lockedThread);
    const holder = postgres(databaseUrl, { max: 1 });
    try {
      const beforeRows = await database.$client.unsafe<{ count: string }[]>(
        "SELECT count(*)::text AS count FROM chisabot_local_events WHERE thread_id = $1",
        [lockedThread],
      );
      await holder.begin(async (tx) => {
        await tx`SELECT id FROM chisabot_local_threads WHERE id = ${lockedThread} FOR UPDATE`;
        const startedAt = Date.now();
        await sweepLocalEvents(databaseUrl, 14, { keepRuns: 2 });
        expect(Date.now() - startedAt).toBeLessThan(3_000);
      });
      const afterRows = await database.$client.unsafe<{ count: string }[]>(
        "SELECT count(*)::text AS count FROM chisabot_local_events WHERE thread_id = $1",
        [lockedThread],
      );
      expect(afterRows[0]?.count).toBe(beforeRows[0]?.count);
    } finally {
      await holder.end({ timeout: 5 }).catch(() => undefined);
    }
  });

  test("returns deleted: null when another server holds LOCAL_EVENTS_SWEEP_LOCK", async () => {
    const threadId = `th-cb031-lock-${randomUUID().slice(0, 8)}`;
    await seedThreeOldRuns(threadId);
    const otherServer = postgres(databaseUrl, { max: 1 });
    try {
      const [lock] = await otherServer`
        SELECT pg_try_advisory_lock(${LOCAL_EVENTS_SWEEP_LOCK}) AS held
      `;
      expect(lock?.held).toBe(true);
      const result = await sweepLocalEvents(databaseUrl, 14, { keepRuns: 2 });
      expect(result).toEqual({ deleted: null });
    } finally {
      await otherServer.end({ timeout: 5 }).catch(() => undefined);
    }
  });
});
