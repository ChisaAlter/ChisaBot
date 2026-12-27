import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createSideThreadStore,
  type SideQuestionInput,
  readRunningTurnProgress,
} from "../src/conversations/side-threads";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase } from "../src/db/pglite-client";

/**
 * 对照 OpenBot #40323（侧问带当前回合进展）：
 * 主对话正在跑一轮时，侧边问答的指令带上这一轮已经做到哪了（工具调用数、最近步骤、已写出的片段），
 * 主对话空闲时不注入这一节。摘要纯规则聚合，不调用模型。
 */
const OWNER_ID = "user-side-progress";
const BOT_ID = "bot-side-progress";

describe("side question carries the running turn's progress", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30000);

  afterAll(async () => {
    await handle.close();
  });

  async function seedThread(threadId: string): Promise<void> {
    const sql = handle.db.$client;
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (
         id, owner_user_id, agent_id, name, messages, state, thread_kind
       ) VALUES ($1, $2, $3, $4, $5::text::jsonb, '{}'::jsonb, 'primary')`,
      [
        threadId,
        OWNER_ID,
        BOT_ID,
        "进度测试",
        JSON.stringify([
          { id: "u-1", role: "user", content: "帮我查下长会话虚拟化" },
          { id: "a-1", role: "assistant", content: "好，我去查一下。" },
        ]),
      ],
    );
  }

  async function markRunning(
    threadId: string,
    runId: string,
    events: readonly unknown[],
  ): Promise<void> {
    const sql = handle.db.$client;
    await sql.unsafe(
      `UPDATE chisabot_local_threads
       SET run_id = $2, lock_expires_at = now() + interval '60 seconds'
       WHERE id = $1`,
      [threadId, runId],
    );
    for (const event of events) {
      await sql.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, event)
         VALUES ($1, $2, $3::text::jsonb)`,
        [threadId, runId, JSON.stringify(event)],
      );
    }
  }

  async function releaseRunning(threadId: string): Promise<void> {
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads
       SET lock_expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [threadId],
    );
  }

  test("injects tool progress of the active run into the side-answer instruction", async () => {
    const threadId = `th-side-progress-${Date.now()}`;
    const runId = `run-side-progress-${Date.now()}`;
    await seedThread(threadId);
    await markRunning(threadId, runId, [
      {
        type: "TOOL_CALL_START",
        toolCallId: "call-1",
        toolCallName: "web_search",
      },
      {
        type: "TOOL_CALL_START",
        toolCallId: "call-2",
        toolCallName: "web_fetch",
      },
      { type: "TOOL_CALL_RESULT", toolCallId: "call-1", content: "{}" },
      {
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "a-2",
        delta: "正在核对第二篇文档",
      },
    ]);

    const captured: SideQuestionInput[] = [];
    const store = createSideThreadStore(handle.db, {
      askSideQuestion: async (input) => {
        captured.push(input);
        return { replyText: "还在查文档。" };
      },
    });
    const created = await store.create({
      ownerUserId: OWNER_ID,
      parentThreadId: threadId,
    });
    await store.ask(OWNER_ID, created.id, "它现在做到哪了？");

    const instruction = captured[0]?.instruction ?? "";
    expect(instruction).toContain("主对话当前回合进展");
    expect(instruction).toContain("已调用工具 2 次");
    expect(instruction).toContain("web_search");
    expect(instruction).toContain("web_fetch");
    expect(instruction).toContain("正在核对第二篇文档");
    // 创建时的快照摘要也带上当时的进展。
    expect(created.contextDigest).toContain("创建侧问时主对话正在跑的一轮");
    await releaseRunning(threadId);
  });

  test("omits the progress section once the parent is idle", async () => {
    const threadId = `th-side-idle-${Date.now()}`;
    await seedThread(threadId);
    await releaseRunning(threadId);

    const captured: SideQuestionInput[] = [];
    const store = createSideThreadStore(handle.db, {
      askSideQuestion: async (input) => {
        captured.push(input);
        return { replyText: "主对话没有在跑。" };
      },
    });
    const created = await store.create({
      ownerUserId: OWNER_ID,
      parentThreadId: threadId,
    });
    await store.ask(OWNER_ID, created.id, "它在忙什么？");

    expect(captured[0]?.instruction ?? "").not.toContain("主对话当前回合进展");
    expect(created.contextDigest).not.toContain("主对话正在跑的一轮");
  });

  test("readRunningTurnProgress returns empty string when nothing is running", async () => {
    const threadId = `th-side-none-${Date.now()}`;
    await seedThread(threadId);
    expect(await readRunningTurnProgress(handle.db, threadId)).toBe("");
  });
});
