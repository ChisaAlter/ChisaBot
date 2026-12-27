import { afterEach, describe, expect, test } from "bun:test";
import { createPgliteDatabase } from "../src/db/client";
import { createMemoryNotes } from "../src/memory-notes/service";

const OWNER = "user_forget_1";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

async function setup() {
  const handle = await createPgliteDatabase("pglite://memory");
  closers.push(handle.close);
  const notes = createMemoryNotes(handle.db, { timeZone: "Asia/Shanghai" });
  await notes.ensure();
  return { handle, notes };
}

describe("忘掉记忆的 7 天撤销窗口 (N3.3)", () => {
  test("forget keeps an undo backup and undo restores the notes verbatim", async () => {
    const { notes } = await setup();
    const first = await notes.create(
      OWNER,
      { kind: "note", content: "用户喜欢喝龙井茶" },
      null,
    );
    const second = await notes.create(
      OWNER,
      { kind: "preference", subject: "饮品", content: "工作日午饭后喝美式" },
      null,
    );

    const result = await notes.remove(OWNER, [first.note.id, second.note.id]);
    expect(result.removed.length).toBe(2);
    expect(result.batchId).toMatch(/^forget_[a-f0-9]{20}$/);

    // 真删语义不变：删完搜索不到
    expect(await notes.search(OWNER, "龙井")).toHaveLength(0);

    // 最近一次忘掉可查
    const last = await notes.lastForgot(OWNER);
    expect(last?.batchId).toBe(result.batchId ?? "");
    expect(last?.count).toBe(2);

    const undo = await notes.undoForgot(OWNER, null);
    expect(undo.restored).toBe(2);
    expect(undo.skipped).toBe(0);

    // 原文原样回来（同一个 id、同样的内容与主题）
    const hits = await notes.search(OWNER, "龙井");
    expect(hits.map((hit) => hit.id)).toContain(first.note.id);
    const prefHits = await notes.search(OWNER, "美式");
    expect(prefHits.map((hit) => hit.id)).toContain(second.note.id);
    expect(prefHits.find((hit) => hit.id === second.note.id)?.subject).toBe(
      "饮品",
    );
  });

  test("undo with an explicit batch id and a second forget replacing the slot", async () => {
    const { notes } = await setup();
    const a = await notes.create(
      OWNER,
      { kind: "note", content: "用户住在杭州西湖区" },
      null,
    );
    const firstForget = await notes.remove(OWNER, [a.note.id]);
    expect(firstForget.batchId).toBeTruthy();

    const b = await notes.create(
      OWNER,
      { kind: "note", content: "用户养了一只橘猫" },
      null,
    );
    const secondForget = await notes.remove(OWNER, [b.note.id]);
    expect(secondForget.batchId).toBeTruthy();
    expect(secondForget.batchId).not.toBe(firstForget.batchId);

    // 最近的批量被替换：默认撤销只恢复第二次
    const undoLatest = await notes.undoForgot(OWNER, null);
    expect(undoLatest.restored).toBe(1);
    expect(undoLatest.batchId).toBe(secondForget.batchId ?? "");

    // 第一次的批次已被「每人只留最近一次」清掉
    const undoFirst = await notes.undoForgot(OWNER, firstForget.batchId);
    expect(undoFirst.restored).toBe(0);
    expect(undoFirst.batchId).toBeNull();
  });

  test("undo is scoped to the owner and rejects malformed batch ids", async () => {
    const { notes } = await setup();
    const mine = await notes.create(
      OWNER,
      { kind: "note", content: "用户对花生过敏" },
      null,
    );
    const forget = await notes.remove(OWNER, [mine.note.id]);

    // 别人拿这个 batchId 抢不走
    const stolen = await notes.undoForgot("user_other", forget.batchId);
    expect(stolen.restored).toBe(0);
    expect(stolen.batchId).toBeNull();

    const malformed = await notes.undoForgot(OWNER, "not-a-batch");
    expect(malformed.restored).toBe(0);
    expect(malformed.batchId).toBeNull();

    // 本人仍可正常恢复
    const own = await notes.undoForgot(OWNER, forget.batchId);
    expect(own.restored).toBe(1);
  });

  test("a backup older than 7 days is no longer undoable", async () => {
    const { handle, notes } = await setup();
    const created = await notes.create(
      OWNER,
      { kind: "note", content: "用户的工作邮箱是 work@example.com" },
      null,
    );
    const forget = await notes.remove(OWNER, [created.note.id]);
    expect(forget.batchId).toBeTruthy();
    await handle.db.$client.unsafe(
      "UPDATE chisabot_memory_forget_backups SET created_at = now() - interval '8 days' WHERE owner_user_id = $1",
      [OWNER],
    );
    const undo = await notes.undoForgot(OWNER, null);
    expect(undo.restored).toBe(0);
    expect(undo.batchId).toBeNull();
    expect(await notes.lastForgot(OWNER)).toBeNull();
  });

  test("undo restores visibility and essential flags when they were set", async () => {
    const { notes } = await setup();
    const created = await notes.create(
      OWNER,
      { kind: "note", content: "用户每次对话都需要提醒带降压药" },
      null,
    );
    await notes.setEssential(OWNER, created.note.id, true);
    const forget = await notes.remove(OWNER, [created.note.id]);
    expect(forget.batchId).toBeTruthy();

    const undo = await notes.undoForgot(OWNER, forget.batchId);
    expect(undo.restored).toBe(1);
    const hits = await notes.search(OWNER, "降压药");
    const restored = hits.find((hit) => hit.id === created.note.id);
    expect(restored?.essential).toBe(true);
  });
});
