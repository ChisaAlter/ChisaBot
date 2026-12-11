import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { agents, mcpServers, mcpTools, users } from "../src/db/schema";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";

type SkillSummary = {
  slug: string;
  ownerUserId: string | null;
  title: string;
  summary: string;
  instructions: string;
  grantedTo: string[];
  tools: string[];
};

describe("admin shared skills scope, inline edit, and delete guard", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let store: ReturnType<typeof createPluginStore>;
  let app: ReturnType<typeof createPluginRoutes>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    await db.insert(users).values({
      id: "member-42",
      name: "Member 42",
      email: "member@example.com",
      emailVerified: true,
    });

    await db.insert(agents).values([
      {
        id: "bot-alpha",
        name: "Alpha Bot",
        type: "built_in",
        configuration: {},
      },
      {
        id: "bot-beta",
        name: "Beta Bot",
        type: "built_in",
        configuration: {},
      },
    ]);

    await db.insert(mcpServers).values({
      id: "github",
      title: "GitHub",
      vendor: "GitHub",
      url: "https://mcp.example.com/github",
      provenance: "first-party",
      addedBy: "admin@example.com",
    });
    await db.insert(mcpTools).values({
      serverId: "github",
      name: "list_prs",
      description: "List pull requests",
      inputSchema: {},
      effect: "read",
      destructive: false,
    });

    store = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: "test-encryption-key-32-bytes-0000",
      policy: () => ({ allow: [] }) as never,
    });

    const requireAdminActor: MiddlewareHandler<{
      Variables: AppVariables;
    }> = async (context, next) => {
      context.set("actor", {
        id: "admin-1",
        email: "admin@example.com",
        name: "Admin",
        role: "admin",
      });
      await next();
    };

    app = createPluginRoutes(store, requireAdminActor, async () => true);

    await store.installSkill({
      slug: "daily-standup",
      title: "每日站会整理",
      summary: "按昨日完成与今日计划整理发言",
      instructions: "1. 汇总昨日完成\n2. 列出今日计划",
      ownerUserId: null,
      tools: ["github/list_prs"],
      by: "admin@example.com",
    });
    await store.grant("skill", "daily-standup", "bot-alpha", "admin@example.com");

    await store.installSkill({
      slug: "member-private-notes",
      title: "个人备忘",
      summary: "仅成员自己可见",
      instructions: "整理我自己的私有待办",
      ownerUserId: "member-42",
      by: "member@example.com",
    });
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("GET /api/plugins?scope=shared returns only deployment-shared skills while default preserves all skills for admin", async () => {
    const scopedResponse = await app.request("/?scope=shared");
    expect(scopedResponse.status).toBe(200);
    const scopedJson = (await scopedResponse.json()) as {
      skills: SkillSummary[];
    };
    expect(scopedJson.skills.map((skill) => skill.slug)).toEqual([
      "daily-standup",
    ]);
    expect(scopedJson.skills.every((skill) => skill.ownerUserId === null)).toBe(
      true,
    );

    const defaultResponse = await app.request("/");
    expect(defaultResponse.status).toBe(200);
    const defaultJson = (await defaultResponse.json()) as {
      skills: SkillSummary[];
    };
    expect(
      defaultJson.skills.map((skill) => skill.slug).sort(),
    ).toEqual(["daily-standup", "member-private-notes"]);
  });

  test("POST /api/plugins/skills edits a shared skill in place without losing grants, ownerUserId, or declared tools", async () => {
    const editResponse = await app.request("/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: "daily-standup",
        title: "每日站会整理（更新）",
        summary: "按昨日完成、今日计划与阻塞整理发言提纲",
        instructions: "1. 昨日完成\n2. 今日计划\n3. 当前阻塞",
        global: true,
      }),
    });
    expect(editResponse.status).toBe(200);

    const listed = await store.listSkills(
      { id: "admin-1", isAdmin: true },
      { scope: "shared" },
    );
    expect(listed).toHaveLength(1);
    const updated = listed[0];
    expect(updated?.slug).toBe("daily-standup");
    expect(updated?.ownerUserId).toBeNull();
    expect(updated?.title).toBe("每日站会整理（更新）");
    expect(updated?.summary).toBe("按昨日完成、今日计划与阻塞整理发言提纲");
    expect(updated?.instructions).toBe("1. 昨日完成\n2. 今日计划\n3. 当前阻塞");
    expect(updated?.grantedTo).toEqual(["bot-alpha"]);
    expect(updated?.tools).toEqual(["github/list_prs"]);
  });

  test("DELETE /api/plugins/skills/:slug with expectedScope=shared rejects private member skills with 409 and removes shared skills", async () => {
    const refusedQuery = await app.request(
      "/skills/member-private-notes?expectedScope=shared",
      { method: "DELETE" },
    );
    expect(refusedQuery.status).toBe(409);

    const refusedBody = await app.request("/skills/member-private-notes", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedScope: "shared" }),
    });
    expect(refusedBody.status).toBe(409);

    // Private member skill must still exist.
    expect(await store.skillOwner("member-private-notes")).toBe("member-42");

    // Shared skill deletion succeeds with expectedScope=shared.
    const removedShared = await app.request(
      "/skills/daily-standup?expectedScope=shared",
      { method: "DELETE" },
    );
    expect(removedShared.status).toBe(200);
    expect(await store.skillOwner("daily-standup")).toBeUndefined();
  });
});
