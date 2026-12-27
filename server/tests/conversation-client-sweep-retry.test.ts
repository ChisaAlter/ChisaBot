import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { EventType, type Message } from "@ag-ui/client";
import type { RecoveryPersistenceRetry } from "../src/conversations/recovery-persistence-retry";
import { createRecoveryPersistenceRetry } from "../src/conversations/recovery-persistence-retry";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createLocalConversations } from "../src/local-conversations";
import { LocalConversationClient } from "../src/local-conversations/conversation-client";
import { ConversationStore } from "../src/local-conversations/conversation-store";

/**
 * R4-2.3（OpenBot #41967 同类）行为回归 · sweep 路径：
 * sweepExpiredLocks 把过期 running run 标成 interrupted 后，下一轮 sweep SQL 不再匹配——
 * closeInterruptedRun 的保存（收尾事件 + 消息快照）若失败一次不重试，就是永久丢失，
 * 侧线程永远停在「Thinking」。这里验证：每条 run 的 close 都经 persistenceRetry，
 * 且失败时按 2s 起步的退避排入后台重试直到保存成功。
 */

let dbHandle: PgliteDatabaseHandle;

beforeAll(async () => {
  dbHandle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: join(import.meta.dir, "..", "drizzle"),
  });
  // createLocalConversations 建齐对话线程/run/events 表（ensure 内幂等）
  await createLocalConversations(dbHandle.db);
  await ensureAllRuntimeTables(dbHandle.db.$client);
}, 60_000);

afterAll(async () => {
  await dbHandle.close();
});

async function seedExpiredRunningRun(threadId: string, runId: string) {
  const store = new ConversationStore(dbHandle.db);
  const client = new LocalConversationClient(store);
  await client.getOrCreateThread({
    threadId,
    userId: "user-sweep-retry",
    agentId: "bot-sweep-retry",
  });
  const userMsg: Message = {
    id: `u-${randomUUID()}`,
    role: "user",
    content: "run tool",
  };
  await dbHandle.db.$client.unsafe(
    `UPDATE chisabot_local_threads
     SET run_id = $2, lock_expires_at = now() - interval '5 minutes', messages = $3::text::jsonb
     WHERE id = $1`,
    [threadId, runId, JSON.stringify([userMsg])],
  );
  await dbHandle.db.$client.unsafe(
    `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'running')`,
    [threadId, runId],
  );
  await dbHandle.db.$client.unsafe(
    `INSERT INTO chisabot_local_events (thread_id, run_id, event)
     VALUES ($1, $2, $3::text::jsonb)`,
    [
      threadId,
      runId,
      JSON.stringify({ type: EventType.RUN_STARTED, threadId, runId }),
    ],
  );
}

describe("conversation-client sweepExpiredLocks persistence retry (R4-2.3)", () => {
  test("sweep closes each expired interrupted run through the persistence retry, and a failing close is queued for backoff retry until saved", async () => {
    const threadId = `thread-sweep-retry-${randomUUID()}`;
    const runId = `run-sweep-retry-${randomUUID()}`;
    await seedExpiredRunningRun(threadId, runId);

    // spy 包装：记录每次 persistUntilSaved 调用；内部仍用真重试器 + 假时钟。
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const inner = createRecoveryPersistenceRetry({
      schedule: (fn, delayMs) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
    const persistCalls: Array<{ key: string; action: string }> = [];
    const spyRetry: RecoveryPersistenceRetry = {
      persistUntilSaved(input) {
        persistCalls.push({ key: input.key, action: input.action });
        return inner.persistUntilSaved(input);
      },
      pendingCount: () => inner.pendingCount(),
    };

    const store = new ConversationStore(dbHandle.db);
    const client = new LocalConversationClient(store, spyRetry);

    const swept = await client.sweepExpiredLocks();
    expect(swept.runs).toBeGreaterThanOrEqual(1);

    // close 动作经过了重试器，key 按 run 去重
    expect(
      persistCalls.some(
        (c) =>
          c.key === `close-interrupted-run:${runId}` &&
          c.action === "close-interrupted-run",
      ),
    ).toBe(true);

    // 首次即成功（真实 PGlite 无故障）：收尾事件落库，零重试排队
    const events = await dbHandle.db.$client.unsafe<
      { event: { type: string } }[]
    >(
      "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2",
      [threadId, runId],
    );
    expect(events.some((row) => row.event.type === EventType.RUN_ERROR)).toBe(
      true,
    );
    expect(scheduled).toHaveLength(0);
  });

  test("a close that throws on first attempt enters the 2s-start backoff queue rather than being dropped", async () => {
    const threadId = `thread-sweep-fail-${randomUUID()}`;
    const runId = `run-sweep-fail-${randomUUID()}`;
    await seedExpiredRunningRun(threadId, runId);

    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const inner = createRecoveryPersistenceRetry({
      schedule: (fn, delayMs) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });

    // 注入首次必败的故障（数据库锁/连接抖动类），验证接线语义：
    // sweep 的 closed 计数不含首次失败这条，且 2s 起步的重试已排入。
    let injectedFailures = 0;
    const store = new ConversationStore(dbHandle.db);
    const client = new LocalConversationClient(store, {
      persistUntilSaved(input) {
        const originalRun = input.run;
        return inner.persistUntilSaved({
          ...input,
          run: async () => {
            if (injectedFailures < 1) {
              injectedFailures += 1;
              throw new Error("database is locked");
            }
            return originalRun();
          },
        });
      },
      pendingCount: () => inner.pendingCount(),
    });

    const swept = await client.sweepExpiredLocks();
    expect(swept.runs).toBeGreaterThanOrEqual(1);
    // 首次失败：closed 不计这条
    expect(swept.closed).toBe(0);
    // 但 2s 重试已排入
    expect(scheduled.length).toBeGreaterThan(0);
    expect(scheduled[0]?.delayMs).toBe(2_000);

    // 推进重试：第二次不再注入失败，真实 close 跑通，收尾事件落库
    const batch = scheduled.splice(0, scheduled.length);
    for (const item of batch) item.fn();
    await new Promise((r) => setTimeout(r, 20));

    const events = await dbHandle.db.$client.unsafe<
      { event: { type: string } }[]
    >(
      "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2",
      [threadId, runId],
    );
    expect(events.some((row) => row.event.type === EventType.RUN_ERROR)).toBe(
      true,
    );
    expect(inner.pendingCount()).toBe(0);
  });
});
