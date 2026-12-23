import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { botPersonaSchema } from "../../shared/bot-persona";
import {
  MAX_STARTER_PROMPTS,
  parseStarterPrompts,
  STARTER_TEMPLATES,
  starterPromptsSchema,
} from "../../shared/starter-templates";
import {
  createAgentProfileStore,
  runForDuplicate,
} from "../src/agents/profile-store";
import { createAgentRoutes } from "../src/agents/routes";
import { parseAgentInput } from "../src/agents/service";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

describe("Starter templates & per-bot starterPrompts", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-starter-templates-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-starter-1", email: "starter1@example.com", name: "测试用户1" },
      { id: "u-starter-2", email: "starter2@example.com", name: "测试用户2" },
    ]);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  });

  test("shared STARTER_TEMPLATES catalog includes required templates with valid persona and opening prompts", () => {
    const names = STARTER_TEMPLATES.map((t) => t.name);
    expect(names).toContain("深度调研助理");
    expect(names).toContain("数据分析助理");
    expect(names).toContain("日常事务管家");

    for (const template of STARTER_TEMPLATES) {
      expect(template.title.trim().length).toBeGreaterThan(0);
      expect(template.roleDescription.trim().length).toBeGreaterThan(0);
      expect(template.avatarSeed.trim().length).toBeGreaterThan(0);
      expect(template.starterPrompts.length).toBeGreaterThan(0);
      expect(template.starterPrompts.length).toBeLessThanOrEqual(
        MAX_STARTER_PROMPTS,
      );
      expect(
        starterPromptsSchema.safeParse(template.starterPrompts).success,
      ).toBe(true);
      if (template.persona) {
        expect(botPersonaSchema.safeParse(template.persona).success).toBe(true);
      }
    }
  });

  test("parseAgentInput validates starterPrompts count, text, and shape", () => {
    const base = {
      name: "调研助手",
      title: "资料检索与综述",
      roleDescription: "负责深度调研与资料核验。",
      visibility: "private",
    };

    const valid = parseAgentInput({
      ...base,
      starterPrompts: [
        { tag: "行业调研", text: "梳理近一年 AI 办公趋势" },
        { text: "对比三款竞品功能" },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.starterPrompts).toEqual([
        { tag: "行业调研", text: "梳理近一年 AI 办公趋势" },
        { text: "对比三款竞品功能" },
      ]);
    }

    const tooMany = parseAgentInput({
      ...base,
      starterPrompts: [
        { text: "1" },
        { text: "2" },
        { text: "3" },
        { text: "4" },
        { text: "5" },
      ],
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(tooMany.error).toContain("4");
    }

    const emptyText = parseAgentInput({
      ...base,
      starterPrompts: [{ tag: "调研", text: "   " }],
    });
    expect(emptyText.ok).toBe(false);
    if (!emptyText.ok) {
      expect(emptyText.error).toContain("不能为空");
    }

    const notArray = parseAgentInput({
      ...base,
      starterPrompts: "not-an-array",
    });
    expect(notArray.ok).toBe(false);

    expect(parseStarterPrompts(null)).toBeNull();
    expect(parseStarterPrompts([])).toBeNull();
  });

  test("POST, GET, and PATCH /api/agents persist, preserve, update, and clear starterPrompts", async () => {
    if (!handle) throw new Error("pglite handle not initialized");
    const store = createAgentProfileStore(handle.db, undefined);
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "u-starter-1",
        role: "user",
        email: "starter1@example.com",
      });
      await next();
    };
    const app = new Hono();
    app.route("/api/agents", createAgentRoutes(store, requireUser));

    const template = STARTER_TEMPLATES[0];
    if (!template) throw new Error("Expected at least one starter template");

    // 1. Create with starterPrompts + persona
    const createRes = await app.request("/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: template.name,
        title: template.title,
        roleDescription: template.roleDescription,
        visibility: "public", // server forces private
        persona: template.persona,
        starterPrompts: template.starterPrompts,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      agent: {
        id: string;
        visibility: string;
        starterPrompts?: Array<{ tag?: string; text: string }>;
      };
    };
    expect(createdBody.agent.visibility).toBe("private");
    expect(createdBody.agent.starterPrompts).toEqual(template.starterPrompts);

    const agentId = createdBody.agent.id;

    // 2. GET /api/agents returns starterPrompts
    const listRes = await app.request("/api/agents");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      agents: Array<{
        id: string;
        starterPrompts?: Array<{ tag?: string; text: string }>;
      }>;
    };
    const listed = listBody.agents.find((a) => a.id === agentId);
    expect(listed?.starterPrompts).toEqual(template.starterPrompts);

    // 3. PATCH omitting starterPrompts preserves existing prompts
    const preserveRes = await app.request(`/api/agents/${agentId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: `${template.name} Pro`,
        title: template.title,
        roleDescription: template.roleDescription,
        visibility: "private",
      }),
    });
    expect(preserveRes.status).toBe(200);
    const preservedBody = (await preserveRes.json()) as {
      agent: { starterPrompts?: Array<{ tag?: string; text: string }> };
    };
    expect(preservedBody.agent.starterPrompts).toEqual(template.starterPrompts);

    // 4. PATCH updating starterPrompts replaces them
    const updatedPrompts = [
      { tag: "深度复盘", text: "帮我复盘这次季度增长实验的关键结论" },
    ];
    const updateRes = await app.request(`/api/agents/${agentId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: `${template.name} Pro`,
        title: template.title,
        roleDescription: template.roleDescription,
        visibility: "private",
        starterPrompts: updatedPrompts,
      }),
    });
    expect(updateRes.status).toBe(200);
    const updatedBody = (await updateRes.json()) as {
      agent: { starterPrompts?: Array<{ tag?: string; text: string }> };
    };
    expect(updatedBody.agent.starterPrompts).toEqual(updatedPrompts);

    // 5. Invalid PATCH returns 400
    const invalidRes = await app.request(`/api/agents/${agentId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: `${template.name} Pro`,
        title: template.title,
        roleDescription: template.roleDescription,
        visibility: "private",
        starterPrompts: [{ tag: "空", text: "" }],
      }),
    });
    expect(invalidRes.status).toBe(400);

    // 6. PATCH with empty array clears starterPrompts
    const clearRes = await app.request(`/api/agents/${agentId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: `${template.name} Pro`,
        title: template.title,
        roleDescription: template.roleDescription,
        visibility: "private",
        starterPrompts: [],
      }),
    });
    expect(clearRes.status).toBe(200);
    const clearedBody = (await clearRes.json()) as {
      agent: { starterPrompts?: Array<{ tag?: string; text: string }> };
    };
    expect(clearedBody.agent.starterPrompts).toBeUndefined();
  });

  test("runForDuplicate preserves starterPrompts and ensureDefaultBot still works for new users", async () => {
    const duplicated = runForDuplicate(
      {
        type: "built_in",
        configuration: {
          systemPrompt: "你是测试助手",
          starterPrompts: [{ tag: "测试", text: "你好" }],
        },
      },
      undefined,
    );
    expect(duplicated?.configuration.starterPrompts).toEqual([
      { tag: "测试", text: "你好" },
    ]);

    if (!handle) throw new Error("pglite handle not initialized");
    const store = createAgentProfileStore(handle.db, undefined);
    const seeded = await store.ensureDefaultBot?.({
      id: "u-starter-2",
      role: "user",
    });
    expect(seeded).toBe(true);
    const list = await store.list({ id: "u-starter-2", role: "user" });
    expect(list.length).toBe(1);
    expect(list[0]?.visibility).toBe("private");
    expect(list[0]?.starterPrompts?.length).toBeGreaterThan(0);
    expect(
      starterPromptsSchema.safeParse(list[0]?.starterPrompts).success,
    ).toBe(true);
  });
});
