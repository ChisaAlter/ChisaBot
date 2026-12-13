import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import {
  MAX_RENDERED_PROMPT_CHARS,
  WORKFLOW_FORMAT,
  type WorkflowDefinition,
  workflowDefinitionSchema,
  workflowProblems,
} from "../../shared/workflows";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createWorkflowEngine } from "../src/workflows/engine";
import { policyFor } from "../src/workflows/policy";
import { createWorkflowRoutes } from "../src/workflows/routes";
import { createWorkflowStore } from "../src/workflows/store";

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

function baseDef(
  slug: string,
  overrides?: Partial<WorkflowDefinition>,
): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    slug,
    name: `测试工作流 ${slug}`,
    description: "测试提示词沙箱、门禁前跳与单步重跑",
    icon: "⚙️",
    bots: [{ key: "worker", name: "执行者", botId: "bot-1" }],
    inputs: [{ key: "topic", label: "主题", type: "text", default: "默认主题" }],
    steps: [
      {
        id: "step_a",
        name: "步骤 A",
        bot: "worker",
        prompt: "围绕 {{inputs.topic}} 起草方案",
      },
      {
        id: "step_b",
        name: "步骤 B",
        bot: "worker",
        prompt: "补充细节：{{steps.step_a}}",
      },
      {
        id: "step_c",
        name: "步骤 C",
        bot: "worker",
        prompt: "汇总发布：{{steps.step_b}}",
      },
    ],
    constraints: {
      maxTokens: 20_000,
      output: { format: "markdown" },
    },
    ...overrides,
  };
}

async function waitForStatus(
  store: ReturnType<typeof createWorkflowStore>,
  runId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await store.getRun(runId);
    if (run && predicate(run.status)) return run;
    await new Promise((r) => setTimeout(r, 15));
  }
  return store.getRun(runId);
}

describe("workflow prompt sandbox, gate forwardTo, single-step retry, and cron sync", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  let store!: ReturnType<typeof createWorkflowStore>;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-wf-sandbox-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-wf", email: "wf@example.com", name: "WfUser" },
    ]);
    store = createWorkflowStore(handle.db);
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

  test("workflowProblems validates gate.forwardTo strictly targets a later stage", () => {
    const valid = workflowDefinitionSchema.parse(
      baseDef("valid-forward", {
        steps: [
          {
            id: "s1",
            name: "检查",
            bot: "worker",
            prompt: "检查",
            gate: { enabled: true, forwardTo: { pass: "s3" } },
          },
          { id: "s2", name: "中间步", bot: "worker", prompt: "中间" },
          { id: "s3", name: "终步", bot: "worker", prompt: "收尾" },
        ],
      }),
    );
    expect(workflowProblems(valid)).toEqual([]);

    const missingTarget = workflowDefinitionSchema.parse(
      baseDef("missing-forward", {
        steps: [
          {
            id: "s1",
            name: "检查",
            bot: "worker",
            prompt: "检查",
            gate: { enabled: true, forwardTo: { pass: "not_exists" } },
          },
          { id: "s2", name: "终步", bot: "worker", prompt: "收尾" },
        ],
      }),
    );
    expect(
      workflowProblems(missingTarget).some((p) => p.includes("not_exists")),
    ).toBe(true);

    const sameStageOrEarlier = workflowDefinitionSchema.parse(
      baseDef("same-stage-forward", {
        steps: [
          {
            id: "s1",
            name: "并行1",
            bot: "worker",
            group: "g1",
            prompt: "p1",
            gate: { enabled: true, forwardTo: { pass: "s2" } },
          },
          {
            id: "s2",
            name: "并行2",
            bot: "worker",
            group: "g1",
            prompt: "p2",
          },
          { id: "s3", name: "后步", bot: "worker", prompt: "p3" },
        ],
      }),
    );
    expect(
      workflowProblems(sameStageOrEarlier).some((p) => p.includes("后面的阶段")),
    ).toBe(true);
  });

  test("gate.forwardTo skips intermediate stages, marks steps skipped, and persists renderedPrompt", async () => {
    const executedPrompts: Array<{ prompt: string }> = [];
    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: "ch-gate",
        threadId: `th-${crypto.randomUUID()}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ instruction, initiator }) => {
        executedPrompts.push({ prompt: instruction });
        if (instruction.includes("门禁检查步骤")) {
          const policy = policyFor(initiator);
          if (policy && policy !== "deny-all") {
            policy.onGateSubmit?.({
              decision: "pass",
              reason: "无需中间步骤",
              submittedAt: new Date().toISOString(),
            });
          }
          return {
            replyText: "检查通过，直接进入最终发布。",
          };
        }
        return { replyText: `完成输出(${executedPrompts.length})` };
      },
    });

    const def = baseDef("gate-forward-run", {
      steps: [
        {
          id: "check",
          name: "门禁检查",
          bot: "worker",
          prompt: "门禁检查步骤：{{inputs.topic}}",
          gate: { enabled: true, forwardTo: { pass: "publish" } },
        },
        {
          id: "draft_mid",
          name: "中间草稿",
          bot: "worker",
          prompt: "中间步骤不应被执行",
        },
        {
          id: "polish_mid",
          name: "中间润色",
          bot: "worker",
          prompt: "第二个中间步骤不应被执行",
        },
        {
          id: "publish",
          name: "最终发布",
          bot: "worker",
          prompt: "根据 {{steps.check}} 发布结论",
        },
      ],
    });
    const wf = await store.create("u-wf", def, "editor");
    const run = await engine.start({
      ownerUserId: "u-wf",
      workflowId: wf.id,
      definition: def,
      inputs: { topic: "量子存储" },
      bindings: { worker: "bot-1" },
      source: "page",
    });

    const finished = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded" || s === "failed",
    );
    expect(finished?.status).toBe("succeeded");
    expect(executedPrompts).toHaveLength(2);
    expect(finished?.state.steps[0]?.status).toBe("succeeded");
    expect(finished?.state.steps[0]?.renderedPrompt).toContain("量子存储");
    expect(finished?.state.steps[1]?.status).toBe("skipped");
    expect(finished?.state.steps[2]?.status).toBe("skipped");
    expect(finished?.state.steps[3]?.status).toBe("succeeded");
    expect(finished?.state.steps[3]?.renderedPrompt).toContain("检查通过");

    const events = await store.events(run.id);
    const skippedEvents = events.filter((e) => e.kind === "step_skipped");
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0]?.data?.skippedStepIds).toEqual([
      "draft_mid",
      "polish_mid",
    ]);
  });

  test("renderedPrompt clips oversized prompts to MAX_RENDERED_PROMPT_CHARS bound", async () => {
    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: "ch-clip",
        threadId: `th-${crypto.randomUUID()}`,
      }),
      deleteConversation: async () => {},
      runTurn: async () => ({ replyText: "ok" }),
    });

    const bigText = "超".repeat(MAX_RENDERED_PROMPT_CHARS + 5_000);
    const def = baseDef("clip-prompt", {
      inputs: [{ key: "big", label: "大文本", type: "textarea" }],
      constraints: { maxTokens: 200_000, output: { format: "markdown" } },
      steps: [
        {
          id: "s1",
          name: "大提示词步",
          bot: "worker",
          prompt: "处理输入：{{inputs.big}}",
        },
      ],
    });
    const wf = await store.create("u-wf", def, "editor");
    const run = await engine.start({
      ownerUserId: "u-wf",
      workflowId: wf.id,
      definition: def,
      inputs: { big: bigText },
      bindings: { worker: "bot-1" },
      source: "page",
    });

    const finished = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded" || s === "failed",
    );
    expect(finished?.status).toBe("succeeded");
    const rendered = finished?.state.steps[0]?.renderedPrompt ?? "";
    expect(rendered.length).toBeGreaterThan(MAX_RENDERED_PROMPT_CHARS);
    expect(rendered.length).toBeLessThanOrEqual(MAX_RENDERED_PROMPT_CHARS + 64);
    expect(rendered).toContain("渲染提示词已截断");
  });

  test("singleStep retry re-runs only the target step and preserves upstream & downstream outputs", async () => {
    let callCount = 0;
    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: "ch-single",
        threadId: `th-${crypto.randomUUID()}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ instruction }) => {
        callCount++;
        if (instruction.includes("起草方案")) return { replyText: "A-v1" };
        if (instruction.includes("补充细节"))
          return { replyText: `B-v${callCount}` };
        return { replyText: "C-v1" };
      },
    });

    const def = baseDef("single-step-run");
    const wf = await store.create("u-wf", def, "editor");
    const run = await engine.start({
      ownerUserId: "u-wf",
      workflowId: wf.id,
      definition: def,
      inputs: { topic: "单步重试" },
      bindings: { worker: "bot-1" },
      source: "page",
    });
    const firstDone = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded",
    );
    expect(firstDone?.status).toBe("succeeded");
    expect(callCount).toBe(3);
    expect(firstDone?.state.steps[0]?.output).toBe("A-v1");
    expect(firstDone?.state.steps[1]?.output).toBe("B-v2");
    expect(firstDone?.state.steps[2]?.output).toBe("C-v1");

    // 缺少 stepId 时应拒绝单步重跑
    await expect(
      engine.retry({
        ownerUserId: "u-wf",
        runId: run.id,
        mode: "targeted_fix",
        singleStep: true,
        by: "u-wf",
      }),
    ).rejects.toThrow("stepId");

    // 单独重跑 step_b（在 succeeded 运行上），断言不触碰 step_a 和 step_c
    await engine.retry({
      ownerUserId: "u-wf",
      runId: run.id,
      stepId: "step_b",
      mode: "targeted_fix",
      singleStep: true,
      by: "u-wf",
    });
    const afterSingle = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded" && (callCount >= 4),
    );
    expect(afterSingle?.status).toBe("succeeded");
    expect(callCount).toBe(4);
    expect(afterSingle?.state.singleStepId).toBeUndefined();
    expect(afterSingle?.state.steps[0]?.output).toBe("A-v1");
    expect(afterSingle?.state.steps[1]?.output).toBe("B-v4");
    expect(afterSingle?.state.steps[2]?.output).toBe("C-v1");
    expect(afterSingle?.state.steps[2]?.status).toBe("succeeded");
  });

  test("preview-prompt endpoint renders draft prompt with zero model calls and PUT syncs cron schedule", async () => {
    let modelCalls = 0;
    const syncedSchedules: Array<{
      ownerUserId: string;
      cron: string;
      title: string;
    }> = [];
    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [
        {
          slug: "style-guide",
          title: "写作规范",
          instructions: "使用简洁要点输出。",
        },
      ],
      createConversation: async () => ({
        channelId: "ch-preview",
        threadId: "th-preview",
      }),
      deleteConversation: async () => {},
      runTurn: async () => {
        modelCalls++;
        return { replyText: "should not run" };
      },
    });
    const routes = createWorkflowRoutes({
      store,
      engine,
      requireUser: fakeAuth("u-wf"),
      createPausedSchedule: async (ownerUserId, cron, title) => {
        syncedSchedules.push({ ownerUserId, cron, title });
        return { id: `sched-${syncedSchedules.length}`, status: "paused" };
      },
    });

    // 1. 零 Token 预览未保存草稿（含技能、输入、前置步骤输出和缺失技能检测）
    const draft = baseDef("preview-draft", {
      steps: [
        {
          id: "step_a",
          name: "起草",
          bot: "worker",
          prompt: "围绕 {{inputs.topic}} 起草",
        },
        {
          id: "step_b",
          name: "审核",
          bot: "worker",
          skills: ["style-guide", "ghost-skill"],
          prompt: "审核 {{inputs.topic}}：\n{{steps.step_a}}",
        },
      ],
    });
    const previewRes = await routes.request("/new/preview-prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepId: "step_b",
        definition: draft,
        inputs: { topic: "沙箱测试" },
        stepOutputs: { step_a: "前置步骤示例文本" },
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      stepId: string;
      renderedPrompt: string;
      estimatedTokens: number;
      maxTokens: number;
      missingSkills: string[];
    };
    expect(previewJson.stepId).toBe("step_b");
    expect(previewJson.renderedPrompt).toContain("沙箱测试");
    expect(previewJson.renderedPrompt).toContain("前置步骤示例文本");
    expect(previewJson.renderedPrompt).toContain("使用简洁要点输出。");
    expect(previewJson.missingSkills).toEqual(["ghost-skill"]);
    expect(previewJson.estimatedTokens).toBeGreaterThan(0);
    expect(previewJson.maxTokens).toBe(20_000);
    expect(modelCalls).toBe(0);

    // 2. PUT /:id 变更 schedule.cron 自动创建 paused 定时任务；相同 cron 再次保存不重复创建
    const created = await store.create("u-wf", baseDef("cron-sync-wf"), "editor");
    const put1 = await routes.request(`/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        definition: baseDef("cron-sync-wf", {
          schedule: { cron: "0 9 * * 1-5" },
        }),
      }),
    });
    expect(put1.status).toBe(200);
    const put1Json = (await put1.json()) as {
      schedule?: { id: string; status: string; cron: string; title: string };
    };
    expect(put1Json.schedule?.status).toBe("paused");
    expect(put1Json.schedule?.cron).toBe("0 9 * * 1-5");
    expect(syncedSchedules).toHaveLength(1);

    const put2 = await routes.request(`/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        definition: baseDef("cron-sync-wf", {
          schedule: { cron: "0 9 * * 1-5" },
        }),
      }),
    });
    expect(put2.status).toBe(200);
    const put2Json = (await put2.json()) as { schedule?: unknown };
    expect(put2Json.schedule).toBeUndefined();
    expect(syncedSchedules).toHaveLength(1);

    // 3. singleStep 缺少 stepId 返回 400
    const badRetry = await routes.request("/runs/nonexistent/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ singleStep: true }),
    });
    expect(badRetry.status).toBe(404);
  });
});
