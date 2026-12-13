import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import {
  WORKFLOW_FORMAT,
  type WorkflowDefinition,
} from "../../shared/workflows";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createWorkflowEngine } from "../src/workflows/engine";
import { createWorkflowRoutes } from "../src/workflows/routes";
import { createWorkflowStore } from "../src/workflows/store";
import {
  findWorkflow,
  isInteractivePersonInitiator,
  workflowChatTools,
} from "../src/workflows/tools";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

function toPgliteUrl(dirPath: string): string {
  return `pglite://${dirPath.replace(/\\/g, "/")}`;
}

function fakeAuth(userId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

function sampleDef(
  slug: string,
  overrides?: Partial<WorkflowDefinition>,
): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    slug,
    name: `路由测试流 ${slug}`,
    description: "包含敏感信息 sk-1234567890abcdefghij",
    icon: "⚙️",
    bots: [
      {
        key: "worker",
        name: "执行者",
        botId: "bot_secret_id_42",
      },
    ],
    inputs: [],
    steps: [
      {
        id: "step_1",
        name: "执行",
        bot: "worker",
        prompt: "执行任务 API_KEY=my_live_secret_value",
      },
    ],
    constraints: {
      output: { format: "markdown" },
    },
    ...overrides,
  };
}

describe("workflows/routes & workflows/tools", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  let store!: ReturnType<typeof createWorkflowStore>;
  let engine!: ReturnType<typeof createWorkflowEngine>;
  let routes!: ReturnType<typeof createWorkflowRoutes>;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-wf-routes-tools-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-route", email: "route@example.com", name: "RouteUser" },
      { id: "u-cap", email: "cap@example.com", name: "CapUser" },
    ]);
    store = createWorkflowStore(handle.db);
    engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({ channelId: "ch_1", threadId: "th_1" }),
      deleteConversation: async () => {},
      runTurn: async () => ({ replyText: "ok" }),
    });
    routes = createWorkflowRoutes({
      store,
      engine,
      requireUser: fakeAuth("u-route"),
    });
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

  test("enforces 1 MB bodyLimit (413), Cache-Control: no-store, preset PUT/DELETE 403, and redacted export", async () => {
    // Cache-Control: no-store on list endpoint
    const listRes = await routes.request("/");
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("Cache-Control")).toBe("no-store");

    // 1 MB bodyLimit returns HTTP 413
    const hugeBody = JSON.stringify({ pad: "x".repeat(1024 * 1024 + 64) });
    const tooLarge = await routes.request("/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: hugeBody,
    });
    expect(tooLarge.status).toBe(413);

    // PUT & DELETE on preset:* return HTTP 403
    const putPreset = await routes.request("/preset:code-review", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ definition: sampleDef("code-review") }),
    });
    expect(putPreset.status).toBe(403);
    expect(putPreset.headers.get("Cache-Control")).toBe("no-store");

    const delPreset = await routes.request("/preset:code-review", {
      method: "DELETE",
    });
    expect(delPreset.status).toBe(403);

    // Create workflow and verify GET /:id/export redacts secrets and strips botId
    const createRes = await routes.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ definition: sampleDef("export-check") }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      workflow: { id: string };
    };
    const wfId = createdJson.workflow.id;

    const exportRes = await routes.request(`/${wfId}/export`);
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("Cache-Control")).toBe("no-store");
    const md = await exportRes.text();
    expect(md).toContain("<REDACTED>");
    expect(md).not.toContain("sk-1234567890abcdefghij");
    expect(md).not.toContain("my_live_secret_value");
    expect(md).not.toContain("bot_secret_id_42");
  });

  test("enforces MAX_OWN_WORKFLOWS cap of 100 workflows per user", async () => {
    const capRoutes = createWorkflowRoutes({
      store,
      engine,
      requireUser: fakeAuth("u-cap"),
    });
    for (let i = 1; i <= 100; i += 1) {
      await store.create("u-cap", sampleDef(`cap-${i}`), "editor");
    }

    const overflowRes = await capRoutes.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ definition: sampleDef("cap-101") }),
    });
    expect(overflowRes.status).toBe(400);
    const overflowBody = (await overflowRes.json()) as { error: string };
    expect(overflowBody.error).toContain("100");
  });

  test("workflowChatTools hides tools for workflow & live-panel initiators, exposes control only for interactive person initiators, and findWorkflow resolves queries", () => {
    // Nested workflow initiator gets empty tool list
    expect(
      workflowChatTools({
        store,
        engine: () => engine,
        ownerUserId: "u-route",
        botId: "bot_1",
        initiator: { kind: "workflow", id: "wfr_1/step_1" },
      }),
    ).toEqual([]);

    // Live-panel refresh routine gets empty tool list
    expect(
      workflowChatTools({
        store,
        engine: () => engine,
        ownerUserId: "u-route",
        botId: "bot_1",
        initiator: { kind: "routine", id: "lp_panel_123" },
      }),
    ).toEqual([]);

    // Background routine (non-IM) does not get control_workflow_run
    const routineTools = workflowChatTools({
      store,
      engine: () => engine,
      ownerUserId: "u-route",
      botId: "bot_1",
      initiator: { kind: "routine", id: "sched_1" },
    });
    expect(routineTools.map((t) => t.name)).toEqual([
      "list_workflows",
      "run_workflow",
      "get_workflow_run",
    ]);

    // Interactive person initiator gets control_workflow_run as well
    const personTools = workflowChatTools({
      store,
      engine: () => engine,
      ownerUserId: "u-route",
      botId: "bot_1",
      initiator: { kind: "person" },
    });
    expect(personTools.map((t) => t.name)).toContain("control_workflow_run");

    // isInteractivePersonInitiator boundary checks
    expect(isInteractivePersonInitiator(undefined)).toBe(true);
    expect(isInteractivePersonInitiator({ kind: "person" })).toBe(true);
    expect(isInteractivePersonInitiator({ kind: "routine", id: "im:tg:1" })).toBe(
      true,
    );
    expect(
      isInteractivePersonInitiator({ kind: "routine", id: "confirm:c1" }),
    ).toBe(true);
    expect(isInteractivePersonInitiator({ kind: "routine", id: "sched:1" })).toBe(
      false,
    );
    expect(isInteractivePersonInitiator({ kind: "workflow", id: "w/s" })).toBe(
      false,
    );

    // findWorkflow matching by id, slug, exact name, slash/suffix stripped name, and substring
    const list = [
      {
        id: "preset:code-review",
        kind: "preset" as const,
        definition: sampleDef("code-review", { name: "代码审查" }),
      },
      {
        id: "wf_custom_1",
        kind: "mine" as const,
        definition: sampleDef("daily-digest", { name: "每日摘要" }),
      },
    ];
    expect(findWorkflow(list, "preset:code-review")?.id).toBe(
      "preset:code-review",
    );
    expect(findWorkflow(list, "daily-digest")?.id).toBe("wf_custom_1");
    expect(findWorkflow(list, "/代码审查工作流")?.id).toBe("preset:code-review");
    expect(findWorkflow(list, "摘要")?.id).toBe("wf_custom_1");
    expect(findWorkflow(list, "   ")).toBeNull();
    expect(findWorkflow(list, "不存在")).toBeNull();
  });
});
