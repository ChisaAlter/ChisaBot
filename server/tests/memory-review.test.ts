import { afterEach, describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase } from "../src/db/client";
import {
  buildMemoryReviewPrompt,
  buildReviewTranscript,
  getMemoryReviewConfig,
  listEnabledMemoryReviewOwners,
  parseMemoryReviewActions,
  type ReviewNoteRow,
  setMemoryReviewConfig,
} from "../src/memory-notes/review";
import { createRuntimeMemoryReviewSweep } from "../src/memory-notes/review-runtime";
import { createMemoryReviewSweep } from "../src/memory-notes/review-sweep";
import { createMemoryNotes } from "../src/memory-notes/service";
import type { TidySql } from "../src/memory-notes/tidy";

const ACTOR_ID = "user_review_1";

const requireTestUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  c,
  next,
) => {
  c.set("actor", {
    id: ACTOR_ID,
    role: "user",
    email: "review@example.com",
    name: "Review User",
  } as AppVariables["actor"]);
  await next();
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

async function setupEnv() {
  const handle = await createPgliteDatabase("pglite://memory");
  closers.push(handle.close);
  const db = handle.db;
  const sql = db.$client;
  const notes = createMemoryNotes(db, { timeZone: "Asia/Shanghai" });
  await notes.ensure();
  return { db, sql, notes, tidySql: sql as unknown as TidySql };
}

function noteRow(
  overrides: Partial<ReviewNoteRow> & { id: string },
): ReviewNoteRow {
  return {
    owner_user_id: ACTOR_ID,
    kind: "note",
    subject: null,
    content: "内容",
    context: null,
    agent_id: null,
    visibility: "private",
    shared: false,
    created_at: new Date("2026-12-01T00:00:00.000Z"),
    updated_at: new Date("2026-12-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("memory review config and routes", () => {
  test("defaults to disabled with a 30 minute threshold and persists clamped config", async () => {
    const { sql, notes } = await setupEnv();
    expect(await getMemoryReviewConfig(sql, ACTOR_ID)).toEqual({
      enabled: false,
      idleMinutes: 30,
    });
    expect(await listEnabledMemoryReviewOwners(sql)).toEqual([]);

    const saved = await setMemoryReviewConfig(sql, ACTOR_ID, {
      enabled: true,
      idleMinutes: 15,
    });
    expect(saved).toEqual({ enabled: true, idleMinutes: 15 });
    expect(await listEnabledMemoryReviewOwners(sql)).toEqual([
      { ownerUserId: ACTOR_ID, idleMinutes: 15 },
    ]);

    expect(
      (await setMemoryReviewConfig(sql, ACTOR_ID, { idleMinutes: 1 }))
        .idleMinutes,
    ).toBe(5);
    expect(
      (await setMemoryReviewConfig(sql, ACTOR_ID, { idleMinutes: 99_999 }))
        .idleMinutes,
    ).toBe(1440);

    const app = notes.routes(requireTestUser);
    const getRes = await app.request("/review");
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      config: { enabled: boolean; idleMinutes: number };
      last: unknown;
    };
    expect(getBody.config).toEqual({ enabled: true, idleMinutes: 1440 });
    expect(getBody.last).toBeNull();

    const putRes = await app.request("/review/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false, idleMinutes: 60 }),
    });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as { config: unknown }).config).toEqual({
      enabled: false,
      idleMinutes: 60,
    });

    const badRes = await app.request("/review/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idleMinutes: 1 }),
    });
    expect(badRes.status).toBe(400);
  });
});

describe("memory review prompt and action parsing", () => {
  test("builds a bounded transcript window and prompt with existing notes", () => {
    const messages = [
      { id: "m1", role: "system", content: "系统提示" },
      { id: "chisabot:memory-recall", role: "user", content: "召回" },
      { id: "m2", role: "user", content: "我搬到杭州了" },
      {
        id: "m3",
        role: "assistant",
        content: [{ type: "text", text: "好的" }],
      },
      { id: "m4", role: "user", content: "以后叫我阿明" },
    ];
    const first = buildReviewTranscript(messages, 0, 1000);
    expect(first.transcript).toContain("用户：我搬到杭州了");
    expect(first.transcript).toContain("助手：好的");
    expect(first.transcript).not.toContain("系统提示");
    expect(first.transcript).not.toContain("召回");
    expect(first.nextIndex).toBe(5);

    const partial = buildReviewTranscript(messages, 0, 20);
    expect(partial.transcript.length).toBeLessThanOrEqual(20);
    expect(partial.nextIndex).toBeLessThan(5);

    const notes = [
      noteRow({
        id: "mem_aaaaaaaa",
        kind: "profile",
        subject: "称呼",
        content: "用户叫小明",
      }),
    ];
    const prompt = buildMemoryReviewPrompt({
      notes,
      transcript: first.transcript,
    });
    expect(prompt).toContain("[mem_aaaaaaaa]");
    expect(prompt).toContain("用户叫小明");
    expect(prompt).toContain("用户：我搬到杭州了");
    expect(prompt).toContain('"actions"');
  });

  test("parses add/update/delete actions, rejects secrets and unknown ids, and caps actions", () => {
    const notes = [
      noteRow({
        id: "mem_aaaaaaaa",
        kind: "profile",
        subject: "称呼",
        content: "用户叫小明",
      }),
      noteRow({
        id: "mem_bbbbbbbb",
        kind: "person",
        subject: "老王",
        content: "同事",
      }),
    ];
    const raw = `\`\`\`json
    {"actions":[
      {"op":"add","kind":"preference","content":"喜欢喝龙井"},
      {"op":"update","id":"mem_aaaaaaaa","content":"用户叫阿明，住在杭州"},
      {"op":"delete","id":"mem_bbbbbbbb"},
      {"op":"add","kind":"note","content":"密码是 secret123456"},
      {"op":"update","id":"mem_missing","content":"x"},
      {"op":"add","kind":"preference","content":"喜欢喝龙井"},
      {"op":"add","kind":"person","content":"缺少主题"},
      {"op":"add","kind":"note","content":"重复内容"},
      {"op":"add","kind":"note","content":"重复内容"}
    ]}
    \`\`\``;
    const parsed = parseMemoryReviewActions(raw, notes);
    expect(parsed.actions).toEqual([
      { op: "add", kind: "preference", content: "喜欢喝龙井" },
      {
        op: "update",
        id: "mem_aaaaaaaa",
        kind: "profile",
        subject: "称呼",
        content: "用户叫阿明，住在杭州",
        context: null,
      },
      { op: "delete", id: "mem_bbbbbbbb" },
      { op: "add", kind: "note", content: "重复内容" },
    ]);
    expect(parsed.skipped.some((reason) => reason.includes("密码"))).toBe(true);
    expect(parsed.skipped.some((reason) => reason.includes("不存在"))).toBe(
      true,
    );
    expect(parsed.skipped.some((reason) => reason.includes("缺少主题"))).toBe(
      true,
    );
    expect(parsed.skipped.some((reason) => reason.includes("重复"))).toBe(true);

    const invalid = parseMemoryReviewActions("not json at all", notes);
    expect(invalid.actions).toEqual([]);
    expect(invalid.skipped[0]).toContain("JSON");

    const many = parseMemoryReviewActions(
      JSON.stringify({
        actions: Array.from({ length: 15 }, (_, index) => ({
          op: "add",
          kind: "note",
          content: `事实 ${index}`,
        })),
      }),
      notes,
    );
    expect(many.actions).toHaveLength(10);
    expect(many.skipped.some((reason) => reason.includes("上限"))).toBe(true);
  });
});

describe("memory review sweep, apply, and undo", () => {
  test("reviews idle threads with a mock LLM, applies JSON actions, advances the watermark, and undoes the batch", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, {
      enabled: true,
      idleMinutes: 5,
    });
    const profile = await notes.create(
      ACTOR_ID,
      {
        kind: "profile",
        subject: "称呼",
        content: "用户叫小明",
      },
      null,
    );
    const preference = await notes.create(
      ACTOR_ID,
      {
        kind: "preference",
        content: "喜欢喝美式",
      },
      null,
    );
    const person = await notes.create(
      ACTOR_ID,
      {
        kind: "person",
        subject: "老王",
        content: "同事",
      },
      null,
    );

    const now = Date.parse("2026-12-24T00:00:00.000Z");
    const messages = [
      { id: "m1", role: "user", content: "我搬到杭州了，以后叫我阿明" },
      { id: "m2", role: "assistant", content: "好的阿明" },
    ];
    const prompts: string[] = [];
    let llmReply = JSON.stringify({
      actions: [
        {
          op: "update",
          id: profile.note.id,
          content: "用户叫阿明，住在杭州",
        },
        { op: "add", kind: "preference", content: "喜欢喝龙井" },
        { op: "delete", id: person.note.id },
      ],
    });
    let idleCalls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => now,
      listIdleThreads: async (ownerUserId, idleMinutes) => {
        idleCalls += 1;
        expect(ownerUserId).toBe(ACTOR_ID);
        expect(idleMinutes).toBe(5);
        return [
          {
            id: "thread-1",
            agentId: "bot-1",
            messages,
            updatedAt: new Date(now),
          },
        ];
      },
      complete: async (prompt) => {
        prompts.push(prompt);
        return llmReply;
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });

    const first = await sweep.runOnce();
    expect(first.reviewed).toEqual(["thread-1"]);
    expect(first.applied).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("用户：我搬到杭州了，以后叫我阿明");
    expect(prompts[0]).toContain(profile.note.id);

    const after = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(after.find((note) => note.id === profile.note.id)?.content).toBe(
      "用户叫阿明，住在杭州",
    );
    expect(after.some((note) => note.content === "喜欢喝龙井")).toBe(true);
    expect(after.some((note) => note.id === person.note.id)).toBe(false);
    expect(after.some((note) => note.id === preference.note.id)).toBe(true);

    const last = await notes.lastReview(ACTOR_ID);
    expect(last).not.toBeNull();
    if (!last) return;
    expect(last.addedCount).toBe(1);
    expect(last.updatedCount).toBe(1);
    expect(last.deletedCount).toBe(1);
    expect(last.changes).toHaveLength(3);
    expect(last.summary).toContain("新增 1 条");
    expect((await notes.listReviews(ACTOR_ID)).length).toBe(1);

    // Same messages are not reviewed again.
    const second = await sweep.runOnce();
    expect(second.reviewed).toEqual([]);
    expect(prompts).toHaveLength(1);

    // A new message triggers another review; empty actions create no batch.
    // （带「以后」复用指令信号，否则零 token 门禁会跳过 LLM 调用。）
    messages.push({
      id: "m3",
      role: "user",
      content: "以后喝咖啡别加糖",
    });
    llmReply = JSON.stringify({ actions: [] });
    const third = await sweep.runOnce();
    expect(third.reviewed).toEqual(["thread-1"]);
    expect(third.applied).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect((await notes.listReviews(ACTOR_ID)).length).toBe(1);

    // Undo restores the first batch exactly.
    const undone = await notes.undoReview(ACTOR_ID, last.batchId);
    expect(undone).toEqual({ restored: 3, skipped: 0 });
    const restored = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(restored.find((note) => note.id === profile.note.id)?.content).toBe(
      "用户叫小明",
    );
    expect(restored.some((note) => note.content === "喜欢喝龙井")).toBe(false);
    expect(restored.find((note) => note.id === person.note.id)?.content).toBe(
      "同事",
    );
    expect(await notes.lastReview(ACTOR_ID)).toBeNull();
    expect(await notes.undoReview(ACTOR_ID, last.batchId)).toEqual({
      restored: 0,
      skipped: 0,
    });
    expect(idleCalls).toBeGreaterThanOrEqual(3);
  });

  test("undo skips notes that drifted after the review", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [
        {
          id: "thread-drift",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "我喜欢猫" }],
          updatedAt: new Date(),
        },
      ],
      complete: async () =>
        JSON.stringify({
          actions: [{ op: "add", kind: "preference", content: "喜欢猫" }],
        }),
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });
    const report = await sweep.runOnce();
    expect(report.applied).toHaveLength(1);
    const batch = await notes.lastReview(ACTOR_ID);
    expect(batch).not.toBeNull();
    if (!batch) return;
    const added = batch.changes[0];
    expect(added?.op).toBe("add");
    if (!added) return;
    await notes.update(ACTOR_ID, added.noteId, { content: "喜欢猫和狗" });

    const undone = await notes.undoReview(ACTOR_ID, batch.batchId);
    expect(undone).toEqual({ restored: 0, skipped: 1 });
    const rows = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(rows.find((note) => note.id === added.noteId)?.content).toBe(
      "喜欢猫和狗",
    );
  });

  test("failed LLM calls keep the watermark, record the error, and back off before retrying", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    let now = Date.parse("2026-12-24T00:00:00.000Z");
    let calls = 0;
    let reply = "";
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => now,
      retryMs: 30 * 60_000,
      listIdleThreads: async () => [
        {
          id: "thread-fail",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "记住我喜欢茶" }],
          updatedAt: new Date(now),
        },
      ],
      complete: async () => {
        calls += 1;
        if (calls === 1) throw new Error("model unavailable");
        return reply;
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });

    const failed = await sweep.runOnce();
    expect(failed.failed).toEqual(["thread-fail"]);
    expect(calls).toBe(1);
    const state = await sql.unsafe<
      Array<{ reviewed_message_count: number; last_error: string | null }>
    >(
      "SELECT reviewed_message_count, last_error FROM chisabot_memory_review_state WHERE owner_user_id = $1 AND thread_id = $2",
      [ACTOR_ID, "thread-fail"],
    );
    expect(state[0]?.reviewed_message_count).toBe(0);
    expect(state[0]?.last_error).toContain("model unavailable");

    // Backoff: no new call before 30 minutes.
    now += 29 * 60_000;
    expect((await sweep.runOnce()).failed).toEqual([]);
    expect(calls).toBe(1);

    // Invalid JSON is treated as a failure and does not advance the watermark.
    now += 60_000;
    reply = "not json";
    const badJson = await sweep.runOnce();
    expect(badJson.failed).toEqual(["thread-fail"]);
    expect(calls).toBe(2);

    // After another backoff window, a valid reply succeeds.
    now += 30 * 60_000;
    reply = JSON.stringify({
      actions: [{ op: "add", kind: "preference", content: "喜欢茶" }],
    });
    const ok = await sweep.runOnce();
    expect(ok.reviewed).toEqual(["thread-fail"]);
    expect(ok.applied).toHaveLength(1);
    expect(calls).toBe(3);
    const rows = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(rows.some((note) => note.content === "喜欢茶")).toBe(true);
  });

  test("runtime sweep reads idle primary threads from chisabot_local_threads and applies actions", async () => {
    const { db, sql, notes } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, {
      enabled: true,
      idleMinutes: 5,
    });
    await sql.unsafe(`
      CREATE TABLE chisabot_local_threads (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        messages jsonb NOT NULL DEFAULT '[]'::jsonb,
        run_id text,
        archived boolean NOT NULL DEFAULT false,
        thread_kind text NOT NULL DEFAULT 'primary',
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, updated_at)
       VALUES ($1, $2, 'bot-1', $3::jsonb, now() - interval '10 minutes')`,
      [
        "thread-idle",
        ACTOR_ID,
        JSON.stringify([{ id: "m1", role: "user", content: "我喜欢喝乌龙茶" }]),
      ],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, updated_at)
       VALUES ($1, $2, 'bot-1', $3::jsonb, now() - interval '1 minute')`,
      [
        "thread-busy",
        ACTOR_ID,
        JSON.stringify([{ id: "m1", role: "user", content: "还在聊" }]),
      ],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, run_id, updated_at)
       VALUES ($1, $2, 'bot-1', $3::jsonb, 'run-1', now() - interval '10 minutes')`,
      [
        "thread-running",
        ACTOR_ID,
        JSON.stringify([{ id: "m1", role: "user", content: "运行中" }]),
      ],
    );
    const sweep = createRuntimeMemoryReviewSweep({
      database: db,
      memoryNotes: notes,
      memoryReviewModel: async () =>
        JSON.stringify({
          actions: [{ op: "add", kind: "preference", content: "喜欢喝乌龙茶" }],
        }),
    });
    const report = await sweep.runOnce();
    expect(report.reviewed).toEqual(["thread-idle"]);
    expect(report.applied).toHaveLength(1);
    const rows = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(rows.some((note) => note.content === "喜欢喝乌龙茶")).toBe(true);
  });

  test("disabled owners are never swept and the memory_review_undo tool restores the last batch", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    let idleCalls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => {
        idleCalls += 1;
        return [];
      },
      complete: async () => '{"actions":[]}',
    });
    const report = await sweep.runOnce();
    expect(report.owners).toBe(0);
    expect(idleCalls).toBe(0);

    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    const batch = await notes.applyReview(ACTOR_ID, {
      agentId: "bot-1",
      threadId: "thread-tool",
      actions: [{ op: "add", kind: "preference", content: "喜欢散步" }],
    });
    expect(batch).not.toBeNull();
    const tools = notes.tools(ACTOR_ID, "bot-1");
    const undo = tools.find((tool) => tool.name === "memory_review_undo");
    expect(undo).toBeDefined();
    const result = String(await undo?.execute({}));
    expect(result).toContain("已恢复自动复盘前的 1 条记忆");
    const rows = await notes.search(ACTOR_ID, "", undefined, 50);
    expect(rows.some((note) => note.content === "喜欢散步")).toBe(false);
  });
});

describe("memory review zero-token signal gate (DS-Bot #4184)", () => {
  test("signal detection covers correction, friction, and reusable instruction", async () => {
    const { detectReviewSignals, transcriptSignals, mergeSignalCarry, nextSignalCarry } = await import(
      "../src/memory-notes/review"
    );
    expect(detectReviewSignals("你搞错了，不是这个意思")).toContain("correction");
    expect(detectReviewSignals("怎么又失败了，太慢了")).toContain("friction");
    expect(detectReviewSignals("以后叫我阿明")).toContain("reusable");
    expect(detectReviewSignals("今天天气不错")).toEqual([]);

    const transcript = "助手：好的\n用户：今天天气不错\n用户：谢谢";
    expect(transcriptSignals(transcript)).toEqual([]);
    const withSignal = "用户：记住我喜欢龙井";
    expect(transcriptSignals(withSignal)).toContain("reusable");

    // mergeSignalCarry：无新信号时并入携带证据；有信号时原样通过。
    const merged = mergeSignalCarry({
      transcript: "用户：今天天气不错",
      signals: [],
      carry: { kinds: ["correction"], excerpt: "用户：你弄错了", windowCount: 1 },
    });
    expect(merged.signals).toContain("correction");
    expect(merged.transcript).toContain("上一窗口的未完成证据");
    expect(merged.transcript).toContain("你弄错了");

    const ownSignal = mergeSignalCarry({
      transcript: "用户：以后叫我阿明",
      signals: ["reusable"],
      carry: { kinds: ["correction"], excerpt: "x", windowCount: 1 },
    });
    expect(ownSignal.transcript).toBe("用户：以后叫我阿明");

    // nextSignalCarry：有信号无产出则滚动携带（最多 3 窗），有产出则清空。
    expect(
      nextSignalCarry({
        signals: ["reusable"],
        transcript: "用户：以后叫我阿明",
        producedActions: true,
        prior: null,
      }),
    ).toBeNull();
    const first = nextSignalCarry({
      signals: ["reusable"],
      transcript: "用户：以后叫我阿明",
      producedActions: false,
      prior: null,
    });
    expect(first?.windowCount).toBe(1);
    const fourth = nextSignalCarry({
      signals: ["reusable"],
      transcript: "x",
      producedActions: false,
      prior: { kinds: ["reusable"], excerpt: "x", windowCount: 3 },
    });
    expect(fourth).toBeNull();
  });

  test("pure chit-chat windows skip the LLM call entirely and still advance the watermark", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    let calls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [
        {
          id: "thread-chitchat",
          agentId: "bot-1",
          messages: [
            { id: "m1", role: "user", content: "今天天气不错" },
            { id: "m2", role: "assistant", content: "是啊" },
            { id: "m3", role: "user", content: "嗯嗯" },
          ],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        calls += 1;
        return '{"actions":[]}';
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });
    const report = await sweep.runOnce();
    expect(report.gated).toEqual(["thread-chitchat"]);
    expect(report.reviewed).toEqual([]);
    expect(calls).toBe(0);
    // Watermark advanced: the same window is not re-examined on later sweeps.
    const state = await sql.unsafe<
      Array<{ reviewed_message_count: number }>
    >(
      "SELECT reviewed_message_count FROM chisabot_memory_review_state WHERE owner_user_id = $1 AND thread_id = $2",
      [ACTOR_ID, "thread-chitchat"],
    );
    expect(state[0]?.reviewed_message_count).toBe(3);
    expect((await sweep.runOnce()).gated).toEqual([]);
  });

  test("signalCarry merges unconsumed evidence from a prior window into a chit-chat window", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    const messages = [
      { id: "m1", role: "user", content: "以后叫我阿明" },
    ];
    let calls = 0;
    const prompts: string[] = [];
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [
        {
          id: "thread-carry",
          agentId: "bot-1",
          messages: [...messages],
          updatedAt: new Date(),
        },
      ],
      complete: async (prompt) => {
        calls += 1;
        prompts.push(prompt);
        // First window: signal present but LLM finds nothing actionable.
        return '{"actions":[]}';
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });

    const first = await sweep.runOnce();
    expect(first.reviewed).toEqual(["thread-carry"]);
    expect(calls).toBe(1);
    // Evidence was unconsumed (no actions) so it is carried.
    const stateRow = await sql.unsafe<Array<{ signal_carry: unknown }>>(
      "SELECT signal_carry FROM chisabot_memory_review_state WHERE owner_user_id = $1 AND thread_id = $2",
      [ACTOR_ID, "thread-carry"],
    );
    expect(stateRow[0]?.signal_carry).not.toBeNull();

    // A chit-chat-only second window would be gated on its own, but the carry is merged in
    // and forces one more LLM pass that includes the earlier evidence.
    messages.push({ id: "m2", role: "user", content: "哈哈好的" });
    const second = await sweep.runOnce();
    expect(second.reviewed).toEqual(["thread-carry"]);
    expect(second.gated).toEqual([]);
    expect(calls).toBe(2);
    expect(prompts[1]).toContain("上一窗口的未完成证据");
    expect(prompts[1]).toContain("以后叫我阿明");
  });

  test("consumed evidence clears the carry so later chit-chat windows are gated again", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, ACTOR_ID, { enabled: true });
    const messages = [
      { id: "m1", role: "user", content: "记住我喜欢喝龙井" },
    ];
    const reply = JSON.stringify({
      actions: [{ op: "add", kind: "preference", content: "喜欢喝龙井" }],
    });
    let calls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [
        {
          id: "thread-consume",
          agentId: "bot-1",
          messages: [...messages],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        calls += 1;
        return reply;
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
    });
    await sweep.runOnce();
    expect(calls).toBe(1);
    const stateRow = await sql.unsafe<Array<{ signal_carry: unknown }>>(
      "SELECT signal_carry FROM chisabot_memory_review_state WHERE owner_user_id = $1 AND thread_id = $2",
      [ACTOR_ID, "thread-consume"],
    );
    expect(stateRow[0]?.signal_carry ?? null).toBeNull();

    messages.push({ id: "m2", role: "user", content: "嗯嗯好的" });
    const second = await sweep.runOnce();
    expect(second.gated).toEqual(["thread-consume"]);
    expect(calls).toBe(1);
  });
});
