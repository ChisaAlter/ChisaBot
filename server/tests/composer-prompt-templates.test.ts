import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createComposerService,
  PROMPT_TEMPLATE_CONTENT_MAX,
  PROMPT_TEMPLATES_MAX,
} from "../src/composer";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

function fakeRequireUser(): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    const userId = c.req.header("x-test-user") ?? "user-a";
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

describe("composer personal prompt templates", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-prompt-templates-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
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
  }, 15_000);

  test("CRUD, reorder, owner_user_id isolation, and validation rules", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const service = createComposerService(handle.db);
    await service.ensure();
    const app = service.routes(fakeRequireUser());

    const req = (
      user: string,
      method: string,
      path: string,
      body?: unknown,
    ) =>
      app.request(path, {
        method,
        headers: {
          "x-test-user": user,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // Create multiline template with variables for user-a (non-admin member)
    const createRes = await req("user-a", "POST", "/prompt-templates", {
      slug: "/review",
      title: "代码审查清单",
      description: "PR 审查模板",
      content:
        "请基于 {{language|TypeScript}} 审查以下代码：\n1. 重点关注 {{focus|安全与性能}}\n2. 给出修改建议",
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      template: {
        id: string;
        slug: string;
        title: string;
        description: string;
        content: string;
        position: number;
      };
    };
    expect(created.template.slug).toBe("review");
    expect(created.template.title).toBe("代码审查清单");
    expect(created.template.content).toContain("\n1. ");
    expect(created.template.position).toBe(0);

    // Create second static template for user-a
    const createRes2 = await req("user-a", "POST", "/prompt-templates", {
      slug: "summary",
      title: "会议纪要",
      content: "请整理会议纪要：\n- 结论\n- 待办事项",
    });
    expect(createRes2.status).toBe(201);
    const created2 = (await createRes2.json()) as {
      template: { id: string; slug: string; position: number };
    };
    expect(created2.template.position).toBe(1);

    // Duplicate slug rejected for same user
    const dupRes = await req("user-a", "POST", "/prompt-templates", {
      slug: "review",
      title: "重复模板",
      content: "重复内容",
    });
    expect(dupRes.status).toBe(400);
    expect(((await dupRes.json()) as { error: string }).error).toContain(
      "/review",
    );

    // Reserved /side slug rejected
    const sideRes = await req("user-a", "POST", "/prompt-templates", {
      slug: "side",
      title: "保留词",
      content: "内容",
    });
    expect(sideRes.status).toBe(400);
    expect(((await sideRes.json()) as { error: string }).error).toContain(
      "/side",
    );

    // Invalid slug characters rejected
    const badSlugRes = await req("user-a", "POST", "/prompt-templates", {
      slug: "Bad Slug!",
      title: "非法触发词",
      content: "内容",
    });
    expect(badSlugRes.status).toBe(400);

    // Content > 4000 chars rejected
    const longRes = await req("user-a", "POST", "/prompt-templates", {
      slug: "too_long",
      title: "超长模板",
      content: "a".repeat(PROMPT_TEMPLATE_CONTENT_MAX + 1),
    });
    expect(longRes.status).toBe(400);
    expect(((await longRes.json()) as { error: string }).error).toContain(
      String(PROMPT_TEMPLATE_CONTENT_MAX),
    );

    // Strict owner_user_id isolation: user-b sees empty list, cannot edit/delete user-a's template,
    // and can create their own /review template independently.
    const listB = (await (
      await req("user-b", "GET", "/prompt-templates")
    ).json()) as { templates: unknown[] };
    expect(listB.templates).toEqual([]);

    const crossPatch = await req(
      "user-b",
      "PATCH",
      `/prompt-templates/${created.template.id}`,
      { slug: "hijack", title: "x", content: "y" },
    );
    expect(crossPatch.status).toBe(404);

    const crossDelete = await req(
      "user-b",
      "DELETE",
      `/prompt-templates/${created.template.id}`,
    );
    expect(crossDelete.status).toBe(404);

    const createB = await req("user-b", "POST", "/prompt-templates", {
      slug: "review",
      title: "User B Review",
      content: "Review body for user B",
    });
    expect(createB.status).toBe(201);

    // Reorder user-a templates
    const reorderRes = await req(
      "user-a",
      "POST",
      "/prompt-templates/reorder",
      { ids: [created2.template.id, created.template.id] },
    );
    expect(reorderRes.status).toBe(200);
    const reordered = (await reorderRes.json()) as {
      templates: { id: string; slug: string; position: number }[];
    };
    expect(reordered.templates.map((t) => t.slug)).toEqual([
      "summary",
      "review",
    ]);

    // Update user-a template
    const patchRes = await req(
      "user-a",
      "PATCH",
      `/prompt-templates/${created.template.id}`,
      {
        slug: "code-review",
        title: "深度代码审查",
        description: "更新后的简介",
        content: "请审查 {{language|Rust}} 代码",
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      template: { slug: string; title: string };
    };
    expect(patched.template.slug).toBe("code-review");
    expect(patched.template.title).toBe("深度代码审查");

    // Delete user-a template
    const delRes = await req(
      "user-a",
      "DELETE",
      `/prompt-templates/${created2.template.id}`,
    );
    expect(delRes.status).toBe(204);

    const listA = (await (
      await req("user-a", "GET", "/prompt-templates")
    ).json()) as { templates: { slug: string }[] };
    expect(listA.templates.map((t) => t.slug)).toEqual(["code-review"]);

    // Existing quick phrases & prefix candidates remain unaffected
    await service.addPhrase("user-a", { text: "请帮我总结一下今天的进展" });
    const cands = await service.candidates("user-a", { prefix: "请帮我" });
    expect(cands).toEqual([
      { source: "phrase", text: "请帮我总结一下今天的进展", useCount: 0 },
    ]);
  });

  test("enforces 200 personal templates cap per user", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const service = createComposerService(handle.db);
    await service.ensure();

    for (let i = 0; i < PROMPT_TEMPLATES_MAX; i += 1) {
      await service.addPromptTemplate("user-cap", {
        slug: `tpl_${i}`,
        title: `模板 ${i}`,
        content: `内容 ${i}`,
      });
    }

    await expect(
      service.addPromptTemplate("user-cap", {
        slug: "tpl_overflow",
        title: "超限模板",
        content: "内容",
      }),
    ).rejects.toThrow(`最多 ${PROMPT_TEMPLATES_MAX} 条`);
  });
});
