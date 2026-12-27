import { afterEach, describe, expect, test } from "bun:test";
import { MEMORY_LIMITS } from "../../shared/memory-notes";
import { createPgliteDatabase } from "../src/db/client";
import { createMemoryNotes } from "../src/memory-notes/service";

const OWNER = "user_tidy_scan_1";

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

describe("整理记忆前全量遍历 (N3.4)", () => {
  test("a group older than the per-user write cap is still found and merged", async () => {
    const { handle, notes } = await setup();
    // 写入上限 perUser 是 3000，但存量可以超过它（老数据 / 导入 / 上限下调前）。
    // 此前整理带着 LIMIT 3000，最老的这两条会落在窗口之外，永远合并不了。
    const over = MEMORY_LIMITS.perUser;
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_memory_notes
         (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
       SELECT 'mem_' || lpad(g::text, 8, '0'), $1, 'note', 'filler-' || g, '填充内容 ' || g,
              NULL, NULL, false, 'private',
              now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval
       FROM generate_series(1, $2) g`,
      [OWNER, over],
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_memory_notes
         (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
       VALUES
         ('mem_aaaaaaa1', $1, 'note', '常去的咖啡馆', '用户常去湖滨的咖啡馆', NULL, NULL, false, 'private', now() - interval '3 days', now() - interval '3 days'),
         ('mem_aaaaaaa2', $1, 'note', '常去的咖啡馆', '用户常去湖滨的咖啡馆', NULL, NULL, false, 'private', now() - interval '4 days', now() - interval '4 days')`,
      [OWNER],
    );

    const preview = await notes.previewDream(OWNER);
    const group = preview.groups.find((g) => g.ids.includes("mem_aaaaaaa1"));
    expect(group).toBeDefined();
    expect(group?.count).toBe(2);
    expect(group?.ids).toEqual(["mem_aaaaaaa1", "mem_aaaaaaa2"]);

    const result = await notes.dream(OWNER, preview.token);
    expect(result.mergedCount).toBeGreaterThanOrEqual(1);
    expect(result.totalRemaining).toBe(over + 1); // 3000 填充 + 2 合并为 1 组
  });

  test("the oldest notes are inside the plan (not cut off by the write cap)", async () => {
    const { handle, notes } = await setup();
    const over = MEMORY_LIMITS.perUser;
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_memory_notes
         (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
       SELECT 'mem_' || lpad(g::text, 8, '0'), $1, 'note', 'filler-' || g, '填充内容 ' || g,
              NULL, NULL, false, 'private',
              now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval
       FROM generate_series(1, $2) g`,
      [OWNER, over],
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_memory_notes
         (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
       VALUES
         ('mem_ccccccc1', $1, 'note', '最老的主题', '最老的内容 A', NULL, NULL, false, 'private', now() - interval '9 days', now() - interval '9 days'),
         ('mem_ccccccc2', $1, 'note', '最老的主题', '最老的内容 B', NULL, NULL, false, 'private', now() - interval '10 days', now() - interval '10 days')`,
      [OWNER],
    );
    const preview = await notes.previewDream(OWNER);
    const oldest = preview.groups.filter((g) => g.ids.includes("mem_ccccccc2"));
    expect(oldest).toHaveLength(1);
    expect(oldest[0]?.count).toBe(2);
    // 之前的 LIMIT 3000 会把这两条（最老）整个截掉，预览里根本没有它们（只剩填充的单条组，不构成合并组）
    expect(preview.groups).toHaveLength(1);
  });
});
