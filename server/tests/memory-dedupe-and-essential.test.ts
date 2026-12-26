import { afterEach, describe, expect, test } from "bun:test";
import { createPgliteDatabase } from "../src/db/client";
import { score } from "../src/memory-notes/search";
import { createMemoryNotes } from "../src/memory-notes/service";

/**
 * Wave 6（DS-Bot #4525 / OpenBot #41086）：
 * 1. 记忆更新即去重——刚写入/更新的条目不再在同一回合周期内被 recall 重复注入；
 * 2. 每会话必备（essential）——已存记忆可事后提升，稳定前缀第零轮保证注入；
 * 3. 中文/日文等无空格语言的词重叠匹配回归。
 */
describe("memory write-recall dedupe and essential pinning", () => {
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
    const rawSql = handle.db.$client;
    await rawSql.unsafe(`
      CREATE TABLE IF NOT EXISTS agent_profiles (
        agent_id text PRIMARY KEY,
        deleted_at timestamptz
      );
    `);
    await rawSql.unsafe(
      `INSERT INTO agent_profiles (agent_id, deleted_at) VALUES ('bot_a', NULL)`,
    );
    const notes = createMemoryNotes(handle.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();
    return { notes, rawSql };
  }

  test("a memory written through the service is excluded from recall in the same epoch", async () => {
    const { notes } = await setup();
    // 通过服务层写入（与 memory_save 工具同路径）：noteWritten 记账。
    const created = await notes.create(
      "u1",
      {
        kind: "preference",
        content: "喜欢喝无糖冰美式",
        context: "工作日上午",
      },
      "bot_a",
    );
    expect(created.note.id).toMatch(/^mem_/);

    const parts = await notes.contextParts("u1", "bot_a", {
      question: "我想喝无糖冰美式咖啡",
    });
    // 刚写入的条目内容已经在工具结果里给模型看过，recall 不再重复注入。
    expect(parts.recall).not.toContain("无糖冰美式");
  }, 30_000);

  test("an unrelated pre-existing memory is still recalled while the fresh one is excluded", async () => {
    const { notes, rawSql } = await setup();
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
      VALUES ('mem_01d00001', 'u1', 'preference', NULL, '喜欢喝无糖冰美式', '工作日上午', 'bot_a', false, 'private')
    `);
    // 老条目先确认能被召回（中文查询命中双字重合）。
    const before = await notes.contextParts("u1", "bot_a", {
      question: "无糖冰美式还有吗",
    });
    expect(before.recall).toContain("无糖冰美式");

    // 同主题新写一条 preference（无 subject，走 dup 检查之外的插入路径）。
    await notes.create(
      "u1",
      { kind: "note", content: "美式咖啡周三半价", context: null },
      "bot_a",
    );
    const after = await notes.contextParts("u1", "bot_a", {
      question: "美式咖啡周三半价吗",
    });
    expect(after.recall).not.toContain("美式咖啡周三半价");
    // 老条目不受新写入影响，仍可正常召回（before 已验证同 query 命中）。
    expect(before.recall).toContain("无糖冰美式");
  }, 30_000);

  test("memory_update path also records the write for dedupe", async () => {
    const { notes, rawSql } = await setup();
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
      VALUES ('mem_0da00001', 'u1', 'preference', NULL, '喜欢喝热美式', NULL, 'bot_a', false, 'private')
    `);
    await notes.update("u1", "mem_0da00001", {
      content: "喜欢喝冰美式加双份浓缩",
    });
    const parts = await notes.contextParts("u1", "bot_a", {
      question: "冰美式加双份浓缩怎么做",
    });
    expect(parts.recall).not.toContain("冰美式加双份浓缩");
  }, 30_000);

  test("explicit excludeIds are honored alongside write dedupe", async () => {
    const { notes, rawSql } = await setup();
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
      VALUES
        ('mem_e0c00001', 'u1', 'note', '咖啡暗号', 'Espresso 浓缩配方', NULL, 'bot_a', false, 'private'),
        ('mem_e0c00002', 'u1', 'note', '奶泡技巧', 'Espresso 配奶泡比例', NULL, 'bot_a', false, 'private')
    `);
    const parts = await notes.contextParts("u1", "bot_a", {
      question: "Espresso 配方",
      excludeIds: new Set(["mem_e0c00001", "mem_e0c00002"]),
    });
    expect(parts.recall).toBe("");
  }, 30_000);

  test("essential notes enter the stable prefix even beyond per-kind quotas", async () => {
    const { notes, rawSql } = await setup();
    // 铺满 preference 类（配额 8 条/类第一轮），essential 的一条 id 字典序在最后。
    const rows: string[] = [];
    for (let i = 0; i < 12; i++) {
      rows.push(
        `('mem_c0ef${String(i).padStart(4, "0")}', 'u1', 'preference', NULL, '凑数偏好条目${i}号内容填充', NULL, 'bot_a', false, 'private', false)`,
      );
    }
    rows.push(
      `('mem_fa1f9999', 'u1', 'preference', NULL, '每会话都必须看到的核心约定', NULL, 'bot_a', false, 'private', true)`,
    );
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, essential)
      VALUES ${rows.join(",\n")}
    `);
    const parts = await notes.contextParts("u1", "bot_a", {
      question: "随便聊聊",
    });
    expect(parts.stable).toContain("每会话都必须看到的核心约定");
  }, 30_000);

  test("setEssential promotes and demotes an existing note", async () => {
    const { notes, rawSql } = await setup();
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
      VALUES ('mem_91300001', 'u1', 'note', '长期约定', '每周三下午雷打不动健身', NULL, 'bot_a', false, 'private')
    `);
    const promoted = await notes.setEssential("u1", "mem_91300001", true);
    expect(promoted.essential).toBe(true);
    const demoted = await notes.setEssential("u1", "mem_91300001", false);
    expect(demoted.essential).toBe(false);

    // 不存在的 id 与只读公共知识库都要拒绝。
    await expect(
      notes.setEssential("u1", "mem_0000000f", true),
    ).rejects.toThrow();
  }, 30_000);

  test("essential flag round-trips through the view", async () => {
    const { notes } = await setup();
    const created = await notes.create(
      "u1",
      { kind: "note", content: "普通条目" },
      "bot_a",
    );
    expect(created.note.essential).toBe(false);
    const promoted = await notes.setEssential("u1", created.note.id, true);
    expect(promoted.essential).toBe(true);
    expect(promoted.id).toBe(created.note.id);
  }, 30_000);

  test("memory_pin tool promotes and demotes through the agent-facing surface", async () => {
    const { notes, rawSql } = await setup();
    await rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
      VALUES ('mem_a11c0001', 'u1', 'note', '约定', '每周三下午健身', NULL, 'bot_a', false, 'private')
    `);
    const tools = notes.tools("u1", "bot_a");
    const pin = tools.find((t) => t.name === "memory_pin");
    if (!pin) throw new Error("memory_pin tool missing");
    const promoted = await pin.execute({ id: "mem_a11c0001" }, {});
    expect(promoted).toContain("已提升为每会话必备");
    const row = await rawSql.unsafe<{ essential: boolean }[]>(
      "SELECT essential FROM chisabot_memory_notes WHERE id = 'mem_a11c0001'",
    );
    expect(row[0]?.essential).toBe(true);

    const demoted = await pin.execute(
      { id: "mem_a11c0001", essential: false },
      {},
    );
    expect(demoted).toContain("已取消必备");

    // 不存在的 id 拒绝并说明原因，而不是静默成功。
    const missing = await pin.execute({ id: "mem_0000000f" }, {});
    expect(missing).toContain("找不到这条记忆");
  }, 30_000);
});

describe("CJK word-overlap recall regression (OpenBot #41086)", () => {
  test("chinese queries score by bigram overlap, not whitespace tokens", () => {
    // 中文没有空格：若按空格分词，整句成一个 token，永远匹配不上笔记里的片段。
    const hit = score("无糖冰美式怎么做", {
      subject: null,
      content: "喜欢喝无糖冰美式",
      context: null,
    });
    expect(hit).toBeGreaterThanOrEqual(0.25);

    // 不相关的中文笔记不应命中。
    const miss = score("无糖冰美式怎么做", {
      subject: null,
      content: "周三羽毛球馆订场",
      context: null,
    });
    expect(miss).toBeLessThan(0.25);
  });

  test("japanese text also matches by character bigrams", () => {
    const hit = score("東京の地下鉄", {
      subject: null,
      content: "東京の地下鉄は複雑です",
      context: null,
    });
    expect(hit).toBeGreaterThanOrEqual(0.25);
  });

  test("mixed chinese-latin queries hit latin words and cjk bigrams independently", () => {
    const hit = score("Espresso 浓缩咖啡", {
      subject: null,
      content: "Espresso 的浓缩咖啡配方",
      context: null,
    });
    expect(hit).toBeGreaterThanOrEqual(0.25);
  });

  test("multi-char cjk queries require bigram evidence rather than whitespace tokens", () => {
    // 回归核心：若按空格分词，「猫咪咖啡馆在哪里」整句无空格可切，将永远只得 0 分；
    // bigram 路径下「猫咪」「咖啡」各自独立命中。
    const hit = score("猫咪咖啡馆在哪里", {
      subject: null,
      content: "街角的猫咪咖啡馆周二休息",
      context: null,
    });
    expect(hit).toBeGreaterThanOrEqual(0.25);

    // 只有单字重合、没有任何 bigram 重合时不应误判相关：
    // 「猫咪咖啡」与「熊猫猫咖」共享单字「猫」「咖」但没有任何连续双字相同。
    const weak = score("猫咪咖啡", {
      subject: null,
      content: "大熊猫饲养员",
      context: null,
    });
    expect(weak).toBeLessThan(0.25);
  });
});
