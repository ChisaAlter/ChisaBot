import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import { createCoworkerService } from "../src/agents/service";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { users } from "../src/db/schema";
import { createPluginStore } from "../src/plugins/store";
import {
  createSkillBaselineRoutes,
  createSkillBaselineStore,
  installBaselineSkills,
} from "../src/skills-chisa/baseline";
import { createChisaSkills, SKILL_HUB_CATALOG } from "../src/skills-chisa/tools";
import {
  createSkillVersionStore,
  type SkillVersionStore,
} from "../src/skills-chisa/version-store";

const MEMBER = "member-wave12";

describe("技能生命周期细节 (N3.5 / B4 / B3)", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let store: ReturnType<typeof createPluginStore>;
  let versionStore: SkillVersionStore;

  const requireMember: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: MEMBER,
      email: "member@example.com",
      name: "Member",
      role: "user",
    });
    await next();
  };

  const buildApp = (vs: SkillVersionStore) => {
    const app = new Hono<{ Variables: AppVariables }>();
    const skills = createChisaSkills({
      store,
      actorFor: async () => ({ id: MEMBER, isAdmin: false }),
      versionStore: vs,
    });
    app.route("/", skills.routes(requireMember));
    return app;
  };

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);
    await db.insert(users).values([
      {
        id: MEMBER,
        name: "Member",
        email: "member@example.com",
        emailVerified: true,
      },
      {
        id: "other-member",
        name: "Other",
        email: "other@example.com",
        emailVerified: true,
      },
    ]);
    store = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: "test-encryption-key-32-bytes-0000",
      policy: () => ({ allow: [] }) as never,
    });
    versionStore = createSkillVersionStore(db);
    await versionStore.ensure();
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("N3.5: a broken version store never blocks saving a skill", async () => {
    const broken: SkillVersionStore = {
      ...versionStore,
      recordRevision: async () => {
        throw new Error("simulated bad revision row");
      },
    };
    const app = buildApp(broken);
    const save = await app.request("/weekly-note", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "每周笔记",
        summary: "整理每周笔记",
        instructions: "1. 收集要点\n2. 写成笔记",
        create: true,
      }),
    });
    expect(save.status).toBe(200);
    // 技能本体已落库：即便版本快照写失败，更新也必须成功
    expect(await store.skillOwner("weekly-note")).toBe(MEMBER);
    const again = await app.request("/weekly-note", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "每周笔记",
        summary: "整理每周笔记（更新）",
        instructions: "1. 收集要点\n2. 写成笔记本",
      }),
    });
    expect(again.status).toBe(200);
    const listed = await store.listSkills({ id: MEMBER, isAdmin: false });
    const saved = listed.find((skill) => skill.slug === "weekly-note");
    expect(saved?.instructions).toContain("写成笔记本");

    // 读版本历史也不能因为懒补基线失败而 500
    const revisions = await app.request("/weekly-note/revisions");
    expect(revisions.status).toBe(200);
    const body = (await revisions.json()) as { revisions: unknown[] };
    expect(body.revisions).toHaveLength(0);
  });

  test("N3.5: a healthy version store still records revisions", async () => {
    const app = buildApp(versionStore);
    const save = await app.request("/healthy-skill", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "健康技能",
        summary: "测试版本栈",
        instructions: "v1 内容",
        create: true,
      }),
    });
    expect(save.status).toBe(200);
    const revs = await versionStore.listRevisions("healthy-skill");
    expect(revs.revisions).toHaveLength(1);
  });

  test("B4: importing the same SKILL.md twice is a no-op with unchangedCount", async () => {
    const app = buildApp(versionStore);
    const markdown = [
      "---",
      "name: dup-check",
      "description: 导入去重测试",
      "---",
      "# 导入去重技能",
      "",
      "1. 第一步",
      "2. 第二步",
    ].join("\n");

    const first = await app.request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      installedCount: number;
      unchangedCount?: number;
    };
    expect(firstBody.installedCount).toBe(1);
    expect(firstBody.unchangedCount).toBe(0);

    const headsBefore = await db.$client.unsafe<
      { updated_at: Date | string }[]
    >("SELECT updated_at FROM chisabot_skill_heads WHERE skill_slug = 'dup-check'");
    const revsBefore = (await versionStore.listRevisions("dup-check")).revisions
      .length;
    expect(revsBefore).toBe(1);

    await Bun.sleep(5);
    const second = await app.request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      installedCount: number;
      unchangedCount?: number;
    };
    expect(secondBody.installedCount).toBe(0);
    expect(secondBody.unchangedCount).toBe(1);

    // 没有写新版本，也没有把版本头时间戳 bump 成「刚更新」
    expect((await versionStore.listRevisions("dup-check")).revisions.length).toBe(
      1,
    );
    const headsAfter = await db.$client.unsafe<
      { updated_at: Date | string }[]
    >("SELECT updated_at FROM chisabot_skill_heads WHERE skill_slug = 'dup-check'");
    expect(String(headsAfter[0]?.updated_at)).toBe(String(headsBefore[0]?.updated_at));

    // 内容真的变了才写
    const third = await app.request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown: `${markdown}\n3. 新加的一步` }),
    });
    const thirdBody = (await third.json()) as {
      installedCount: number;
      unchangedCount?: number;
    };
    expect(thirdBody.installedCount).toBe(1);
    expect(thirdBody.unchangedCount).toBe(0);
  });

  test("B4: installing a hub preset twice does not rewrite or bump it", async () => {
    const app = buildApp(versionStore);
    const preset = SKILL_HUB_CATALOG[0];
    expect(preset).toBeDefined();
    const first = await app.request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hubSlug: preset?.slug }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      installedCount: number;
      unchangedCount?: number;
    };
    expect(firstBody.installedCount).toBe(1);

    const updatedAtBefore = (
      await db.$client.unsafe<{ updated_at: Date | string }[]>(
        "SELECT updated_at FROM skills WHERE slug = $1",
        [preset?.slug],
      )
    )[0]?.updated_at;

    const second = await app.request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hubSlug: preset?.slug }),
    });
    const secondBody = (await second.json()) as {
      installedCount: number;
      unchangedCount?: number;
    };
    expect(secondBody.installedCount).toBe(0);
    expect(secondBody.unchangedCount).toBe(1);
    const updatedAtAfter = (
      await db.$client.unsafe<{ updated_at: Date | string }[]>(
        "SELECT updated_at FROM skills WHERE slug = $1",
        [preset?.slug],
      )
    )[0]?.updated_at;
    expect(String(updatedAtAfter)).toBe(String(updatedAtBefore));
  });

  test("B3: baseline skills install for a member once, then report alreadyPresent", async () => {
    const baseline = createSkillBaselineStore(db);
    await baseline.ensure();
    const preset = SKILL_HUB_CATALOG[1];
    expect(preset).toBeDefined();
    await baseline.write([preset?.slug ?? "missing-preset"], "admin-1");

    const actorFor = async (userId: string) => ({
      id: userId,
      isAdmin: false,
    });

    const first = await installBaselineSkills({
      store,
      baseline,
      userId: MEMBER,
      actorFor,
      by: "skill-baseline",
    });
    expect(first.installed).toEqual([preset?.slug]);
    expect(await store.skillOwner(preset?.slug ?? "")).toBe(MEMBER);

    const second = await installBaselineSkills({
      store,
      baseline,
      userId: MEMBER,
      actorFor,
      by: "skill-baseline",
    });
    expect(second.installed).toEqual([]);
    expect(second.alreadyPresent).toEqual([preset?.slug]);
  });

  test("B3: baseline ignores shared skills (already visible), unknown slugs and others' private skills", async () => {
    const baseline = createSkillBaselineStore(db);
    await baseline.ensure();
    await store.installSkill({
      slug: "team-baseline-shared",
      title: "团队共享基线",
      summary: "管理员共享",
      instructions: "共享技能内容",
      ownerUserId: null,
      by: "admin-1",
    });
    await store.installSkill({
      slug: "someone-private",
      title: "别人的私人技能",
      summary: "私人",
      instructions: "私人内容",
      ownerUserId: "other-member",
      by: "other-member",
    });
    await baseline.write(
      ["team-baseline-shared", "someone-private", "no-such-skill"],
      "admin-1",
    );
    const result = await installBaselineSkills({
      store,
      baseline,
      userId: MEMBER,
      actorFor: async (userId: string) => ({ id: userId, isAdmin: false }),
      by: "skill-baseline",
    });
    expect(result.installed).toEqual([]);
    expect(result.alreadyPresent).toEqual(["team-baseline-shared"]);
    expect(result.unavailable).toEqual(["someone-private", "no-such-skill"]);
    expect(await store.skillOwner("someone-private")).toBe("other-member");
  });

  test("B3: admin route reads and writes the baseline with availability labels", async () => {
    const baseline = createSkillBaselineStore(db);
    await baseline.ensure();
    const routes = new Hono<{ Variables: AppVariables }>();
    const requireAdminActor: MiddlewareHandler<{ Variables: AppVariables }> =
      async (context, next) => {
        context.set("actor", {
          id: "admin-1",
          email: "admin@example.com",
          name: "Admin",
          role: "admin",
        });
        await next();
      };
    routes.route(
      "/",
      createSkillBaselineRoutes({
        baseline,
        store,
        requireUser: requireAdminActor,
      }),
    );

    const preset = SKILL_HUB_CATALOG[0]?.slug ?? "";
    const put = await routes.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slugs: [preset] }),
    });
    expect(put.status).toBe(200);
    const get = await routes.request("/");
    expect(get.status).toBe(200);
    const body = (await get.json()) as {
      slugs: string[];
      entries: { slug: string; availability: string }[];
    };
    expect(body.slugs).toEqual([preset]);
    expect(body.entries[0]?.availability).toBe("hub");

    const bad = await routes.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slugs: ["Not A Slug"] }),
    });
    expect(bad.status).toBe(400);
  });

  test("B3: creating a Bot triggers the skill baseline hook", async () => {
    const calls: string[] = [];
    const coworker = createCoworkerService({
      store: {
        create: async () => ({ id: "bot_wave12" }),
      } as never,
      installSkillBaseline: async (ownerUserId: string) => {
        calls.push(ownerUserId);
      },
    });
    const result = await coworker.createCoworker(
      { id: MEMBER, role: "user" },
      { name: "助手", title: "助手", roleDescription: "帮用户做事" },
    );
    expect(result.ok).toBe(true);
    expect(calls).toEqual([MEMBER]);
  });
});
