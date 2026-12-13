import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import {
  WORKFLOW_FORMAT,
  type WorkflowDefinition,
} from "../../shared/workflows";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users, workflowRuns } from "../src/db/schema";
import {
  createWorkflowEngine,
  DEFAULT_MAX_REWORKS,
  MAX_ACTIVE_RUNS_PER_USER,
  WorkflowRunError,
  type WorkflowToolSuspensionNotice,
} from "../src/workflows/engine";
import { clearStepPolicy, policyFor } from "../src/workflows/policy";
import { createWorkflowStore } from "../src/workflows/store";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

function toPgliteUrl(dirPath: string): string {
  return `pglite://${dirPath.replace(/\\/g, "/")}`;
}

function makeDef(
  slug: string,
  overrides?: Partial<WorkflowDefinition>,
): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    slug,
    name: `测试流 ${slug}`,
    description: "工作流引擎与存储测试",
    icon: "⚙️",
    bots: [{ key: "worker", name: "执行者" }],
    inputs: [],
    steps: [
      {
        id: "step_1",
        name: "步骤一",
        bot: "worker",
        prompt: "执行步骤一",
      },
    ],
    constraints: {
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

describe("workflows/store & workflows/engine (PGlite)", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  let store!: ReturnType<typeof createWorkflowStore>;
  const trackedPolicyIds: string[] = [];

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-wf-store-engine-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-alice", email: "alice@example.com", name: "Alice" },
      { id: "u-bob", email: "bob@example.com", name: "Bob" },
    ]);
    store = createWorkflowStore(handle.db);
  }, 30_000);

  afterEach(() => {
    while (trackedPolicyIds.length > 0) {
      const id = trackedPolicyIds.pop();
      if (id) clearStepPolicy(id);
    }
  });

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

  test("store enforces owner-scoped CRUD isolation and atomic CAS transitions/claim/resumeToken/failStaleRun", async () => {
    const defA = makeDef("alice-flow");
    const created = await store.create("u-alice", defA, "editor");
    expect((await store.list("u-alice")).some((w) => w.id === created.id)).toBe(
      true,
    );
    expect((await store.list("u-bob")).some((w) => w.id === created.id)).toBe(
      false,
    );
    expect(await store.get("u-bob", created.id)).toBeNull();
    expect(await store.update("u-bob", created.id, defA)).toBeNull();
    expect(await store.remove("u-bob", created.id)).toBe(false);

    const updated = await store.update(
      "u-alice",
      created.id,
      makeDef("alice-flow", { name: "已更新名称" }),
    );
    expect(updated?.definition.name).toBe("已更新名称");

    // createRunWithinLimit enforces maxActive=2 under advisory lock
    const mkState = () => ({
      steps: [
        {
          id: "step_1",
          name: "步骤一",
          roleKey: "worker",
          roleName: "执行者",
          botId: "bot_1",
          botName: "Bot 1",
          status: "pending" as const,
          output: "",
          tokens: 0,
          skills: [],
        },
      ],
      tokens: 0,
      stepsRun: 0,
      elapsedMs: 0,
    });
    const run1 = await store.createRunWithinLimit(
      {
        ownerUserId: "u-alice",
        workflowId: created.id,
        definition: defA,
        inputs: {},
        bindings: { worker: "bot_1" },
        source: "page",
        state: mkState(),
      },
      2,
    );
    const run2 = await store.createRunWithinLimit(
      {
        ownerUserId: "u-alice",
        workflowId: created.id,
        definition: defA,
        inputs: {},
        bindings: { worker: "bot_1" },
        source: "page",
        state: mkState(),
      },
      2,
    );
    const run3 = await store.createRunWithinLimit(
      {
        ownerUserId: "u-alice",
        workflowId: created.id,
        definition: defA,
        inputs: {},
        bindings: { worker: "bot_1" },
        source: "page",
        state: mkState(),
      },
      2,
    );
    expect(run1).not.toBeNull();
    expect(run2).not.toBeNull();
    expect(run3).toBeNull();
    if (!run1 || !run2) throw new Error("expected two runs");

    // Owner isolation on runs
    expect(await store.getOwnRun("u-bob", run1.id)).toBeNull();
    expect(await store.deleteRun("u-bob", run1.id)).toBe(false);

    // Atomic claimRun: only first claim wins
    const claimed = await store.claimRun(run1.id);
    expect(claimed?.status).toBe("running");
    expect(await store.claimRun(run1.id)).toBeNull();

    // Atomic transitionRun & single-use consumeResumeToken
    const tokenHash = createHash("sha256").update("plain-tok").digest("hex");
    const moved = await store.transitionRun(run1.id, ["running"], {
      status: "waiting_approval",
      resumeTokenHash: tokenHash,
      resumeExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(moved).toBe(true);
    expect(
      await store.transitionRun(run1.id, ["running"], { status: "succeeded" }),
    ).toBe(false);

    expect(
      await store.consumeResumeToken(run1.id, "wrong-hash", {
        status: "queued",
      }),
    ).toBe(false);
    expect(
      await store.consumeResumeToken(run1.id, tokenHash, { status: "queued" }),
    ).toBe(true);
    // Second consume fails (single-use CAS)
    expect(
      await store.consumeResumeToken(run1.id, tokenHash, { status: "queued" }),
    ).toBe(false);

    // failStaleRun respects staleBefore timestamp
    const futureCutoff = new Date(Date.now() + 60_000);
    const pastCutoff = new Date(Date.now() - 60_000);
    expect(
      await store.failStaleRun(run2.id, pastCutoff, {
        state: mkState(),
        error: "too early",
        finishedAt: new Date(),
      }),
    ).toBe(false);
    expect(
      await store.failStaleRun(run2.id, futureCutoff, {
        state: mkState(),
        error: "stale",
        finishedAt: new Date(),
      }),
    ).toBe(true);

    // Cleanup runs & workflow for clean user quota in subsequent tests
    expect(await store.deleteRun("u-alice", run1.id)).toBe(true);
    expect(await store.deleteRun("u-alice", run2.id)).toBe(true);
    expect(await store.remove("u-alice", created.id)).toBe(true);
  });

  test("engine enforces MAX_ACTIVE_RUNS_PER_USER (429) and cancels active runs cleanly", async () => {
    let releaseTurn!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let convSeq = 0;

    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_${++convSeq}`,
        threadId: `th_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
          signal?.addEventListener("abort", onAbort, { once: true });
          void gate.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        return { replyText: "done" };
      },
    });

    const def = makeDef("concurrency-cap");
    const startedIds: string[] = [];
    for (let i = 0; i < MAX_ACTIVE_RUNS_PER_USER; i += 1) {
      const r = await engine.start({
        ownerUserId: "u-alice",
        workflowId: "wf_cap",
        definition: def,
        bindings: { worker: "bot_1" },
        source: "page",
      });
      startedIds.push(r.id);
    }

    // 4th concurrent run hits HTTP 429 WorkflowRunError
    let caught: unknown = null;
    try {
      await engine.start({
        ownerUserId: "u-alice",
        workflowId: "wf_cap",
        definition: def,
        bindings: { worker: "bot_1" },
        source: "page",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorkflowRunError);
    expect((caught as WorkflowRunError).status).toBe(429);

    // Cancel all active runs
    for (const id of startedIds) {
      await engine.cancel("u-alice", id);
      const finished = await waitForStatus(
        store,
        id,
        (s) => s === "cancelled",
      );
      expect(finished?.status).toBe("cancelled");
      await store.deleteRun("u-alice", id);
    }
    releaseTurn();
  });

  test("engine enforces rework loop downstream reset, DEFAULT_MAX_REWORKS cap, and stepCap", async () => {
    let draftCalls = 0;
    let reviewCalls = 0;
    let convSeq = 0;

    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_rw_${++convSeq}`,
        threadId: `th_rw_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async (req) => {
        const initId =
          req.initiator?.kind === "workflow" ? req.initiator.id : "";
        if (initId.endsWith("/draft")) {
          draftCalls += 1;
          return { replyText: `draft v${draftCalls}` };
        }
        reviewCalls += 1;
        const pol = policyFor(req.initiator);
        if (pol && pol !== "deny-all" && pol.onGateSubmit) {
          // Always request rework to hit DEFAULT_MAX_REWORKS limit
          pol.onGateSubmit({
            decision: "rework",
            reason: `需要修正第 ${reviewCalls} 轮`,
            summary: `需要修正第 ${reviewCalls} 轮`,
            submittedAt: new Date().toISOString(),
          });
        }
        return { replyText: "打回重做" };
      },
    });

    const reworkDef = makeDef("rework-cap-flow", {
      steps: [
        { id: "draft", name: "起草", bot: "worker", prompt: "起草方案" },
        {
          id: "review",
          name: "审查",
          bot: "worker",
          prompt: "审查 {{steps.draft}}",
          rejectTo: "draft",
          gate: { enabled: true },
        },
      ],
    });

    const run = await engine.start({
      ownerUserId: "u-alice",
      workflowId: "wf_rw",
      definition: reworkDef,
      bindings: { worker: "bot_1" },
      source: "page",
    });

    const terminal = await waitForStatus(
      store,
      run.id,
      (s) => s === "failed" || s === "succeeded",
    );
    expect(terminal?.status).toBe("failed");
    // Initial run + DEFAULT_MAX_REWORKS reworks = 4 draft executions, 4 review rejections (4th exceeds cap)
    expect(draftCalls).toBe(DEFAULT_MAX_REWORKS + 1);
    expect(reviewCalls).toBe(DEFAULT_MAX_REWORKS + 1);
    expect(terminal?.error).toContain("返工");

    // Also test explicit tight stepCap constraint
    let capCalls = 0;
    const capEngine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_cap_${++convSeq}`,
        threadId: `th_cap_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async () => {
        capCalls += 1;
        return { replyText: `ok ${capCalls}` };
      },
    });
    const capRun = await capEngine.start({
      ownerUserId: "u-alice",
      workflowId: "wf_stepcap",
      definition: makeDef("tight-stepcap", {
        steps: [
          { id: "s1", name: "步1", bot: "worker", prompt: "a" },
          {
            id: "s2",
            name: "步2",
            bot: "worker",
            prompt: "b",
          },
        ],
        constraints: { maxSteps: 1, output: { format: "markdown" } },
      }),
      bindings: { worker: "bot_1" },
      source: "page",
    });
    const capDone = await waitForStatus(store, capRun.id, (s) => s === "failed");
    expect(capDone?.status).toBe("failed");
    expect(capDone?.error).toContain("超过最多步骤数");
    expect(capCalls).toBe(1);

    await store.deleteRun("u-alice", run.id);
    await store.deleteRun("u-alice", capRun.id);
  });

  test("engine triggers ConstraintError for maxTokens & stepTimeoutMinutes and clears step policies in finally", async () => {
    let convSeq = 0;
    let capturedMaxTokInitiator = "";
    const engineMaxTok = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_mt_${++convSeq}`,
        threadId: `th_mt_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ initiator, onText, signal }) => {
        capturedMaxTokInitiator =
          initiator?.kind === "workflow" ? initiator.id : "";
        expect(policyFor(initiator)).not.toBe("deny-all");
        onText?.("x".repeat(4000));
        if (signal?.aborted) throw signal.reason;
        return { replyText: "x".repeat(4000) };
      },
    });

    const runTok = await engineMaxTok.start({
      ownerUserId: "u-alice",
      workflowId: "wf_tok",
      definition: makeDef("tok-budget", {
        constraints: { maxTokens: 50, output: { format: "markdown" } },
      }),
      bindings: { worker: "bot_1" },
      source: "page",
    });
    const doneTok = await waitForStatus(store, runTok.id, (s) => s === "failed");
    expect(doneTok?.status).toBe("failed");
    expect(doneTok?.error).toContain("token 预算");
    // Step policy cleaned up in finally -> policyFor falls back to deny-all
    expect(
      policyFor({ kind: "workflow", id: capturedMaxTokInitiator }),
    ).toBe("deny-all");

    // stepTimeoutMinutes abort
    let capturedTimeoutInitiator = "";
    const engineTimeout = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_to_${++convSeq}`,
        threadId: `th_to_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ initiator, signal }) => {
        capturedTimeoutInitiator =
          initiator?.kind === "workflow" ? initiator.id : "";
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
        return { replyText: "never" };
      },
    });
    const runTimeout = await engineTimeout.start({
      ownerUserId: "u-alice",
      workflowId: "wf_to",
      definition: makeDef("step-timeout", {
        constraints: {
          stepTimeoutMinutes: 0.0005, // ~30ms
          output: { format: "markdown" },
        },
      }),
      bindings: { worker: "bot_1" },
      source: "page",
    });
    const doneTimeout = await waitForStatus(
      store,
      runTimeout.id,
      (s) => s === "failed",
    );
    expect(doneTimeout?.status).toBe("failed");
    expect(doneTimeout?.error).toContain("单步时间上限");
    expect(
      policyFor({ kind: "workflow", id: capturedTimeoutInitiator }),
    ).toBe("deny-all");

    await store.deleteRun("u-alice", runTok.id);
    await store.deleteRun("u-alice", runTimeout.id);
  });

  test("engine issues 24h SHA-256 resume token on tool suspension, enforces single-use resumeWithToken, and recover fails stale while deferring fresh runs", async () => {
    let convSeq = 0;
    let attempt = 0;
    let resolveNotice!: (n: WorkflowToolSuspensionNotice) => void;
    const noticePromise = new Promise<WorkflowToolSuspensionNotice>((resolve) => {
      resolveNotice = resolve;
    });
    const fixedNow = new Date();

    const engine = createWorkflowEngine({
      store,
      now: () => fixedNow,
      heartbeatMs: 5_000,
      runLeaseMs: 10_000,
      onToolSuspension: (n) => {
        resolveNotice(n);
      },
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: `ch_sus_${++convSeq}`,
        threadId: `th_sus_${convSeq}`,
      }),
      deleteConversation: async () => {},
      runTurn: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new HeadlessToolSuspension("需要人工扫码登录", {
            kind: "takeover",
            computerId: "bot_1",
            message: "请扫码后继续",
          });
        }
        return { replyText: "接管后已完成" };
      },
    });

    const run = await engine.start({
      ownerUserId: "u-alice",
      workflowId: "wf_sus",
      definition: makeDef("suspend-flow", {
        constraints: { maxSteps: 4, output: { format: "markdown" } },
      }),
      bindings: { worker: "bot_1" },
      source: "page",
    });

    const notice = await noticePromise;
    const waiting = await store.getRun(run.id);
    expect(waiting?.status).toBe("waiting_approval");
    const plainToken = notice.resumeToken;
    expect(plainToken.startsWith("wfr_")).toBe(true);
    const expectedHash = createHash("sha256").update(plainToken).digest("hex");
    expect(waiting?.resumeTokenHash).toBe(expectedHash);
    expect(waiting?.resumeExpiresAt?.getTime()).toBe(
      fixedNow.getTime() + 24 * 3600_000,
    );

    // Resume once succeeds and completes run
    await engine.resumeWithToken({
      ownerUserId: "u-alice",
      runId: run.id,
      token: plainToken,
      decision: "approve",
      by: "Alice",
    });
    const completed = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded" || s === "failed" || s === "cancelled",
      1500,
    );
    expect(completed?.status).toBe("succeeded");
    expect(completed?.output).toContain("接管后已完成");

    // Reusing same token fails
    await expect(
      engine.resumeWithToken({
        ownerUserId: "u-alice",
        runId: run.id,
        token: plainToken,
        decision: "approve",
        by: "Alice",
      }),
    ).rejects.toBeInstanceOf(WorkflowRunError);

    // Recovery: stale interrupted run is failed, fresh heartbeat run is deferred
    const mkState = () => ({
      steps: [
        {
          id: "step_1",
          name: "步骤一",
          roleKey: "worker",
          roleName: "执行者",
          botId: "bot_1",
          botName: "Bot 1",
          status: "running" as const,
          output: "",
          tokens: 0,
          skills: [],
        },
      ],
      tokens: 0,
      stepsRun: 0,
      elapsedMs: 0,
    });
    const staleRun = await store.createRunWithinLimit(
      {
        ownerUserId: "u-bob",
        workflowId: "wf_rec",
        definition: makeDef("stale-rec"),
        inputs: {},
        bindings: { worker: "bot_1" },
        source: "page",
        state: mkState(),
      },
      10,
    );
    const freshRun = await store.createRunWithinLimit(
      {
        ownerUserId: "u-bob",
        workflowId: "wf_rec",
        definition: makeDef("fresh-rec"),
        inputs: {},
        bindings: { worker: "bot_1" },
        source: "page",
        state: mkState(),
      },
      10,
    );
    if (!staleRun || !freshRun || !handle) throw new Error("expected runs");

    await handle.db
      .update(workflowRuns)
      .set({
        status: "running",
        updatedAt: new Date(fixedNow.getTime() - 60_000),
      })
      .where(eq(workflowRuns.id, staleRun.id));
    await handle.db
      .update(workflowRuns)
      .set({
        status: "running",
        updatedAt: new Date(fixedNow.getTime() - 1_000),
      })
      .where(eq(workflowRuns.id, freshRun.id));

    const recovery = await engine.recover();
    expect(recovery).toEqual({ failed: 1, deferred: 1 });
    expect((await store.getRun(staleRun.id))?.status).toBe("failed");
    expect((await store.getRun(freshRun.id))?.status).toBe("running");

    await store.deleteRun("u-alice", run.id);
    await store.deleteRun("u-bob", staleRun.id);
    await store.deleteRun("u-bob", freshRun.id);
  });
});
