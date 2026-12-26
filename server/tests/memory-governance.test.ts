import { afterEach, describe, expect, test } from "bun:test";
import { createPgliteDatabase } from "../src/db/client";
import {
  buildMemoryReviewPrompt,
  coveredByInstructions,
  getStoredInstructionFingerprint,
  parseMemoryReviewActions,
  type ReviewNoteRow,
  setMemoryReviewConfig,
  setStoredInstructionFingerprint,
} from "../src/memory-notes/review";
import { createMemoryReviewSweep } from "../src/memory-notes/review-sweep";
import { detectRepoNoise } from "../src/memory-notes/safety";
import { createMemoryNotes } from "../src/memory-notes/service";
import type { TidySql } from "../src/memory-notes/tidy";
import type { PluginStore } from "../src/plugins/store";
import {
  type CatalogSkillEntry,
  catalogFingerprint,
  diffSkillCatalog,
  formatCatalogChangeLine,
} from "../src/skills-chisa/catalog-diff";
import { createChisaSkills } from "../src/skills-chisa/tools";

const ACTOR_ID = "user_governance_1";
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
  const notes = createMemoryNotes(db, { timeZone: "Asia/Shanghai" });
  await notes.ensure();
  return { db, notes, tidySql: db.$client as unknown as TidySql };
}

function noteRow(overrides: Partial<ReviewNoteRow> & { id: string }): ReviewNoteRow {
  return {
    owner_user_id: ACTOR_ID,
    kind: "preference",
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

describe("repo-noise gate (DS-Bot #4183)", () => {
  test("detects PR/issue refs, file:line, git refs, commit hashes, and repo paths", () => {
    expect(detectRepoNoise("合并了 PR #1234")).not.toBeNull();
    expect(detectRepoNoise("改了 server/src/app.ts:42")).not.toBeNull();
    expect(detectRepoNoise("在 origin/wave7 分支上")).not.toBeNull();
    expect(detectRepoNoise("提交 49004b3e 已合并")).not.toBeNull();
    expect(
      detectRepoNoise("文件在 /workspace/chisabot/server/src/x.ts"),
    ).not.toBeNull();
  });

  test("does not flag ordinary long-term facts", () => {
    expect(detectRepoNoise("用户喜欢喝龙井茶，工作日在公司午饭")).toBeNull();
    expect(detectRepoNoise("用户的生日是 5 月 12 日")).toBeNull();
    expect(detectRepoNoise("")).toBeNull();
  });

  test("memory_save rejects repo noise but daily log allows it", async () => {
    const { notes } = await setupEnv();
    await expect(
      notes.create(
        ACTOR_ID,
        {
          kind: "note",
          content: "修复了 server/src/app.ts:42 的问题",
        },
        "bot_1",
      ),
    ).rejects.toThrow();
    const daily = await notes.create(
      ACTOR_ID,
      {
        kind: "daily",
        content: "- 12:00 合并 PR #1234 完成",
      },
      "bot_1",
    );
    expect(daily.note.kind).toBe("daily");
  });
});

describe("cross-source dedupe against standing instructions (DS-Bot #4183)", () => {
  const instructions = {
    userInstructions: "我每天早上喜欢喝龙井茶，不要加糖",
    botRole: "你是严谨的工程师，回复用中文",
  };

  test("coveredByInstructions matches normalized instruction text", () => {
    expect(coveredByInstructions("喜欢喝龙井茶", instructions)).toBe(true);
    expect(coveredByInstructions("讨厌香菜", instructions)).toBe(false);
    expect(coveredByInstructions("喜欢喝龙井茶", undefined)).toBe(false);
  });

  test("parseMemoryReviewActions skips add actions already covered by instructions", () => {
    const raw = JSON.stringify({
      actions: [
        { op: "add", kind: "preference", content: "喜欢喝龙井茶" },
        { op: "add", kind: "preference", content: "讨厌香菜" },
      ],
    });
    const { actions, skipped } = parseMemoryReviewActions(
      raw,
      [noteRow({ id: "mem_aaaaaaaa" })],
      instructions,
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ op: "add", content: "讨厌香菜" });
    expect(skipped.some((line) => line.includes("常驻指令"))).toBe(true);
  });

  test("buildMemoryReviewPrompt includes the standing instructions section", () => {
    const prompt = buildMemoryReviewPrompt({
      notes: [noteRow({ id: "mem_bbbbbbbb" })],
      transcript: "用户：我喜欢喝龙井",
      instructions,
    });
    expect(prompt).toContain("常驻指令与角色说明");
    expect(prompt).toContain("喜欢喝龙井茶");
    expect(prompt).toContain("严谨的工程师");
    expect(prompt).toContain("commit 哈希");
  });
});

describe("instruction drift triggers a review pass (DS-Bot #4183)", () => {
  test("a changed instruction fingerprint runs one drift review and updates the stored fingerprint", async () => {
    const { tidySql } = await setupEnv();
    await setMemoryReviewConfig(tidySql, ACTOR_ID, {
      enabled: true,
      idleMinutes: 5,
    });
    await setStoredInstructionFingerprint(tidySql, ACTOR_ID, "stale-hash");
    const prompts: string[] = [];
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [],
      complete: async (prompt) => {
        prompts.push(prompt);
        return '{"actions":[]}';
      },
    });
    const report = await sweep.runOnce();
    expect(report.drifted).toEqual([ACTOR_ID]);
    expect(report.reviewed).toContain(`drift:${ACTOR_ID}`);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("刚刚更新");
    const stored = await getStoredInstructionFingerprint(tidySql, ACTOR_ID);
    expect(stored).not.toBe("stale-hash");
    expect(stored).not.toBeNull();

    // Second sweep with unchanged fingerprint does no extra work.
    const second = await createMemoryReviewSweep({
      sql: tidySql,
      listIdleThreads: async () => [],
      complete: async () => {
        throw new Error("should not be called");
      },
    }).runOnce();
    expect(second.drifted).toEqual([]);
    expect(second.reviewed).toEqual([]);
  });
});

describe("skill catalog diff (DS-Bot #4522)", () => {
  const prev: CatalogSkillEntry[] = [
    { slug: "alpha", title: "Alpha", summary: "a", shared: false },
    { slug: "beta", title: "Beta", summary: "b", shared: true },
  ];

  test("reports added, updated, and removed slugs", () => {
    const next: CatalogSkillEntry[] = [
      { slug: "alpha", title: "Alpha 2", summary: "a", shared: false },
      { slug: "gamma", title: "Gamma", summary: "g", shared: false },
    ];
    const diff = diffSkillCatalog(prev, next);
    expect(diff).toEqual({
      added: ["gamma"],
      updated: ["alpha"],
      removed: ["beta"],
      changed: true,
    });
    const line = formatCatalogChangeLine(diff);
    expect(line).toContain("新增 gamma");
    expect(line).toContain("更新 alpha");
    expect(line).toContain("移除 beta");
  });

  test("no change yields an empty change line and a stable fingerprint", () => {
    const diff = diffSkillCatalog(prev, [...prev].reverse());
    expect(diff.changed).toBe(false);
    expect(formatCatalogChangeLine(diff)).toBe("");
    expect(catalogFingerprint(prev)).toBe(catalogFingerprint([...prev].reverse()));
    expect(catalogFingerprint(prev)).not.toBe(
      catalogFingerprint([
        ...prev,
        { slug: "delta", title: "Delta", summary: "d", shared: false },
      ]),
    );
  });
});

describe("skill catalog snapshot change annotation (DS-Bot #4522)", () => {
  test("catalog announces added/updated/removed skills once after a change", async () => {
    const rows: Array<{
      slug: string;
      title: string;
      summary: string;
      instructions: string;
      ownerUserId: string | null;
    }> = [
      {
        slug: "alpha",
        title: "Alpha",
        summary: "a",
        instructions: "do alpha",
        ownerUserId: "u1",
      },
    ];
    const store = {
      listSkills: async () => rows,
    } as unknown as PluginStore;
    const svc = createChisaSkills({
      store,
      actorFor: async () => ({ id: "u1", isAdmin: false }),
    });
    const first = await svc.catalog("u1");
    expect(first).toContain("alpha");
    expect(first).not.toContain("技能目录有变化");

    rows.push({
      slug: "beta",
      title: "Beta",
      summary: "b",
      instructions: "do beta",
      ownerUserId: null,
    });
    const changed = await svc.catalog("u1");
    expect(changed).toContain("技能目录有变化");
    expect(changed).toContain("新增 beta");
    expect(changed).toContain("beta");
    expect(changed).toContain("alpha");

    const stable = await svc.catalog("u1");
    expect(stable).not.toContain("技能目录有变化");

    rows.splice(0, 1);
    const removed = await svc.catalog("u1");
    expect(removed).toContain("移除 alpha");
  });
});
