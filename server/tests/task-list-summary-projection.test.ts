import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import {
  defaultAgentSettings,
  type LocalAgentDiff,
  type LocalAgentLine,
} from "../../shared/local-agents";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureLocalAgentTasksTable } from "../src/db/ensure-runtime-tables";
import { createLocalAgentRoutes } from "../src/local-agents/routes";
import {
  CARD_LINES,
  STORED_LINES,
  type TaskRow,
} from "../src/local-agents/runtime-registry";
import {
  createLocalAgentTaskStore,
  SUMMARY_TASK_COLUMNS,
  type TaskSummaryRow,
} from "../src/local-agents/task-store";

type SeedTaskInput = {
  id: string;
  ownerUserId?: string;
  deviceId?: string;
  deviceName?: string;
  threadId?: string | null;
  title?: string;
  task?: string;
  status?: string;
  step?: string | null;
  transcriptJson?: string;
  lineCount?: number;
  summary?: string | null;
  diffJson?: string | null;
  error?: string | null;
  createdAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  instanceId?: string | null;
  instanceName?: string | null;
  environmentId?: string | null;
  parentTaskId?: string | null;
  depth?: number;
  invocationMode?: string | null;
  sessionId?: string | null;
  turnCount?: number;
  pendingInputJson?: string | null;
  resultMessageId?: string | null;
  ancestorTargetsJson?: string;
  dispatchIntentJson?: string | null;
};

function makeTranscript(count: number, prefix = "line"): LocalAgentLine[] {
  return Array.from({ length: count }, (_, idx) => ({
    at: new Date(1_700_000_000_000 + idx * 1000).toISOString(),
    kind: idx % 2 === 0 ? "text" : "tool",
    text: `${prefix}-${idx}: ${"x".repeat(48)}`,
  }));
}

async function seedTaskRow(
  sql: Database["$client"],
  input: SeedTaskInput,
): Promise<void> {
  await sql.unsafe(
    `INSERT INTO chisabot_local_agent_tasks (
      id, owner_user_id, device_id, device_name, agent_id, bot_name, thread_id,
      agent, title, task, profile, isolation, network, cwd, status, step,
      transcript, line_count, summary, diff, error, llm_calls, result_message_id,
      created_at, started_at, finished_at, updated_at,
      instance_id, instance_name, environment_id, parent_task_id, depth,
      invocation_mode, session_id, turn_count, pending_input,
      ancestor_targets, dispatch_intent
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, $12, $13, $14, $15, $16,
      $17::jsonb, $18, $19, $20::jsonb, $21, $22, $23,
      $24::timestamptz, $25::timestamptz, $26::timestamptz, now(),
      $27, $28, $29, $30, $31,
      $32, $33, $34, $35::jsonb,
      $36::jsonb, $37::jsonb
    )`,
    [
      input.id,
      input.ownerUserId ?? "user-1",
      input.deviceId ?? "dev-1",
      input.deviceName ?? "MacBook Pro",
      "agent-1",
      "Bot",
      input.threadId === undefined ? "thread-parity" : input.threadId,
      "claude",
      input.title ?? `Task ${input.id}`,
      input.task ?? "P".repeat(20_000),
      "workspace",
      "worktree",
      true,
      "/workspace/project",
      input.status ?? "done",
      input.step === undefined ? "finalizing" : input.step,
      input.transcriptJson ?? JSON.stringify(makeTranscript(STORED_LINES)),
      input.lineCount ?? STORED_LINES,
      input.summary === undefined ? "Completed successfully" : input.summary,
      input.diffJson === undefined
        ? JSON.stringify({
            files: [
              {
                path: "src/index.ts",
                added: 120,
                removed: 0,
                status: "modified",
              },
            ],
            added: 120,
            removed: 0,
            pending: false,
            applied: false,
            patch: `diff --git a/src/index.ts b/src/index.ts\n${"+".repeat(24_000)}`,
          } satisfies LocalAgentDiff)
        : input.diffJson,
      input.error ?? null,
      3,
      input.resultMessageId ?? "msg-1",
      input.createdAt ?? "2026-06-01T00:00:00.000Z",
      input.startedAt === undefined
        ? "2026-06-01T00:00:01.000Z"
        : input.startedAt,
      input.finishedAt === undefined
        ? "2026-06-01T00:01:00.000Z"
        : input.finishedAt,
      input.instanceId ?? "inst-1",
      input.instanceName ?? "Claude Code",
      input.environmentId ?? "dev-1",
      input.parentTaskId ?? null,
      input.depth ?? 0,
      input.invocationMode ?? "async",
      input.sessionId ?? "sess-1",
      input.turnCount ?? 2,
      input.pendingInputJson ?? null,
      input.ancestorTargetsJson ??
        JSON.stringify(["native:builtin", "instance:inst-0"]),
      input.dispatchIntentJson ??
        JSON.stringify({
          agent: "claude",
          prompt: "D".repeat(4_000),
          extra: Array.from({ length: 50 }, (_, i) => `k-${i}`),
        }),
    ],
  );
}

describe("task list summary column projection", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let taskStore: ReturnType<typeof createLocalAgentTaskStore>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory");
    db = handle.db;
    closeDb = handle.close;
    await ensureLocalAgentTasksTable(db.$client);

    taskStore = createLocalAgentTaskStore({
      registry: {
        sql: db.$client,
        deviceStore: {} as never,
        instancesStore: {} as never,
        settingsFor: async () => ({}) as never,
        isEnvironmentOnline: () => true,
        sendToEnvironment: () => true,
        serverHostAllowedFor: async () => false,
        resolveTargetDevice: async () => null,
      } as never,
    });
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("forThread and forDevice return byte-for-byte identical output to view(fullRow, false) while view(fullRow, true) stays complete", async () => {
    const heavyTaskPrompt = "T".repeat(20_000);
    const heavyTranscript = makeTranscript(STORED_LINES, "heavy");
    const heavyPatch = `@@ -1,1 +1,500 @@\n${"a".repeat(24_000)}`;
    const heavyDiff: LocalAgentDiff = {
      files: [
        {
          path: "server/src/app.ts",
          added: 500,
          removed: 1,
          status: "modified",
        },
      ],
      added: 500,
      removed: 1,
      pending: false,
      applied: false,
      patch: heavyPatch,
    };

    await seedTaskRow(db.$client, {
      id: "task-heavy-1",
      threadId: "thread-heavy",
      deviceId: "dev-heavy",
      task: heavyTaskPrompt,
      transcriptJson: JSON.stringify(heavyTranscript),
      lineCount: STORED_LINES,
      diffJson: JSON.stringify(heavyDiff),
      createdAt: "2026-06-01T01:00:00.000Z",
    });

    const fullRow = await taskStore.taskRow("task-heavy-1");
    expect(fullRow).not.toBeNull();
    const expectedSummary = taskStore.view(fullRow as TaskRow, false);

    const threadList = await taskStore.forThread("user-1", "thread-heavy");
    expect(threadList).toHaveLength(1);
    expect(JSON.stringify(threadList[0])).toBe(JSON.stringify(expectedSummary));
    expect(threadList[0]?.lines).toHaveLength(CARD_LINES);
    expect(threadList[0]?.lines[0]?.text).toBe(
      heavyTranscript[STORED_LINES - CARD_LINES]?.text,
    );
    expect(threadList[0]?.lines[CARD_LINES - 1]?.text).toBe(
      heavyTranscript[STORED_LINES - 1]?.text,
    );
    expect(threadList[0]?.diff?.patch?.length).toBe(6000);
    expect(threadList[0]?.diff?.patch?.endsWith("…")).toBe(true);
    expect("task" in (threadList[0] ?? {})).toBe(false);

    const deviceList = await taskStore.forDevice("user-1", "dev-heavy");
    expect(deviceList).toHaveLength(1);
    expect(JSON.stringify(deviceList[0])).toBe(JSON.stringify(expectedSummary));

    // Full view still returns complete prompt, full transcript, and unclipped patch
    const fullView = taskStore.view(fullRow as TaskRow, true);
    expect(fullView.task).toBe(heavyTaskPrompt);
    expect(fullView.task?.length).toBe(20_000);
    expect(fullView.transcript).toHaveLength(STORED_LINES);
    expect(fullView.diff?.patch).toBe(heavyPatch);
    expect(fullView.diff?.patch?.length).toBe(heavyPatch.length);
  });

  test("handles transcript and diff edge cases identically to view(fullRow, false)", async () => {
    const edgeCases: SeedTaskInput[] = [
      {
        id: "edge-empty-transcript-null-diff",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: "[]",
        lineCount: 0,
        diffJson: null,
        createdAt: "2026-06-02T00:00:01.000Z",
      },
      {
        id: "edge-non-array-transcript-obj",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: '{"unexpected":true}',
        lineCount: 0,
        diffJson: JSON.stringify({ files: [], stat: "0 files" }),
        createdAt: "2026-06-02T00:00:02.000Z",
      },
      {
        id: "edge-non-array-transcript-null",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: "null",
        lineCount: 0,
        diffJson: JSON.stringify({ files: [], stat: "0 files", patch: "" }),
        createdAt: "2026-06-02T00:00:03.000Z",
      },
      {
        id: "edge-patch-null-and-short-transcript",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: JSON.stringify(makeTranscript(5, "short")),
        lineCount: 5,
        diffJson: JSON.stringify({ files: [], stat: "0 files", patch: null }),
        createdAt: "2026-06-02T00:00:04.000Z",
      },
      {
        id: "edge-patch-exact-6000",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: JSON.stringify(makeTranscript(CARD_LINES, "exact")),
        lineCount: CARD_LINES,
        diffJson: JSON.stringify({
          files: [{ path: "a.ts", status: "M" }],
          stat: "1 file",
          patch: "b".repeat(6000),
        }),
        createdAt: "2026-06-02T00:00:05.000Z",
      },
      {
        id: "edge-patch-exact-6001",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: JSON.stringify(makeTranscript(CARD_LINES + 1, "over")),
        lineCount: CARD_LINES + 1,
        diffJson: JSON.stringify({
          files: [{ path: "b.ts", status: "M" }],
          stat: "1 file",
          patch: "c".repeat(6001),
        }),
        createdAt: "2026-06-02T00:00:06.000Z",
      },
      {
        id: "edge-patch-surrogate-pairs",
        threadId: "thread-edges",
        deviceId: "dev-edges",
        transcriptJson: JSON.stringify(makeTranscript(12, "emoji")),
        lineCount: 12,
        diffJson: JSON.stringify({
          files: [{ path: "emoji.ts", status: "M" }],
          stat: "1 file",
          // 3500 emojis = 7000 UTF-16 code units (> 6000), 3500 code points (< 6001)
          patch: "🚀".repeat(3500),
        }),
        createdAt: "2026-06-02T00:00:07.000Z",
      },
    ];

    for (const item of edgeCases) {
      await seedTaskRow(db.$client, item);
    }

    const threadViews = await taskStore.forThread("user-1", "thread-edges");
    expect(threadViews).toHaveLength(edgeCases.length);

    for (const projected of threadViews) {
      const fullRow = await taskStore.taskRow(projected.id);
      expect(fullRow).not.toBeNull();
      // Normalize non-array transcript on fullRow just like PostgreSQL guard does
      const normalizedFullRow: TaskRow = Array.isArray(fullRow?.transcript)
        ? (fullRow as TaskRow)
        : { ...(fullRow as TaskRow), transcript: [] };
      const expected = taskStore.view(normalizedFullRow, false);
      expect(JSON.stringify(projected)).toBe(JSON.stringify(expected));
    }

    // Verify exact boundary semantics
    const byId = new Map(threadViews.map((v) => [v.id, v]));
    expect(byId.get("edge-empty-transcript-null-diff")?.diff).toBeNull();
    expect(
      byId.get("edge-non-array-transcript-obj")?.diff?.patch,
    ).toBeUndefined();
    expect(
      byId.get("edge-non-array-transcript-null")?.diff?.patch,
    ).toBeUndefined();
    expect(
      byId.get("edge-patch-null-and-short-transcript")?.diff?.patch,
    ).toBeUndefined();
    expect(byId.get("edge-patch-exact-6000")?.diff?.patch?.length).toBe(6000);
    expect(byId.get("edge-patch-exact-6000")?.diff?.patch?.endsWith("…")).toBe(
      false,
    );
    expect(byId.get("edge-patch-exact-6001")?.diff?.patch?.length).toBe(6000);
    expect(byId.get("edge-patch-exact-6001")?.diff?.patch?.endsWith("…")).toBe(
      true,
    );
  });

  test("preserves live in-memory state override precedence over projected DB rows", async () => {
    await seedTaskRow(db.$client, {
      id: "task-live-override",
      threadId: "thread-live",
      deviceId: "dev-live",
      status: "running",
      step: "db-step",
      transcriptJson: JSON.stringify(makeTranscript(100, "db")),
      lineCount: 100,
    });

    const state = taskStore.liveOf("task-live-override");
    state.step = "live-step";
    state.lines = makeTranscript(5, "live");
    state.count = 105;
    state.approvalId = "apr-1";
    state.approvalSummary = "Run git status";
    state.sessionId = "live-sess-9";

    try {
      const [item] = await taskStore.forThread("user-1", "thread-live");
      expect(item?.step).toBe("live-step");
      expect(item?.lineCount).toBe(105);
      expect(item?.lines).toHaveLength(5);
      expect(item?.lines[0]?.text.startsWith("live-0:")).toBe(true);
      expect(item?.approvalId).toBe("apr-1");
      expect(item?.approvalSummary).toBe("Run git status");
      expect(item?.sessionId).toBe("live-sess-9");
    } finally {
      taskStore.live.delete("task-live-override");
    }
  });

  test("GET /environments/:id/settings executes zero queries against chisabot_local_agent_tasks while GET /devices/:id still returns tasks", async () => {
    const executedQueries: string[] = [];
    const spySql = {
      ...db.$client,
      unsafe: <T>(query: string, params?: unknown[]) => {
        executedQueries.push(query);
        return db.$client.unsafe<T>(query, params);
      },
    } as Database["$client"];

    const spyTaskStore = createLocalAgentTaskStore({
      registry: {
        sql: spySql,
        deviceStore: {} as never,
        instancesStore: {} as never,
        settingsFor: async () => ({}) as never,
        isEnvironmentOnline: () => true,
        sendToEnvironment: () => true,
        serverHostAllowedFor: async () => false,
        resolveTargetDevice: async () => null,
      } as never,
    });

    const deviceRecord = {
      id: "dev-heavy",
      ownerUserId: "user-1",
      name: "MacBook Pro",
      allowedRoots: ["/workspace"],
    };
    const deviceSettings = {
      ...defaultAgentSettings("dev-heavy"),
      workspaceRoots: ["/workspace"],
      saved: true,
      updatedAt: "2026-06-01T00:00:00.000Z",
    };

    const { routes } = createLocalAgentRoutes({
      registry: {
        sql: spySql,
        deviceStore: {
          get: async () => deviceRecord,
          getForUser: async () => deviceRecord,
        } as never,
        instancesStore: {} as never,
        runtimeStatusPending: new Map(),
        runtimeLogoutPending: new Map(),
        installJobsByEnv: new Map(),
        installJobEnvById: new Map(),
        loginSessionsByInstance: new Map(),
        loginSessionInstanceById: new Map(),
        runtimeStatusTimeoutMs: 1000,
        runtimeLogoutTimeoutMs: 1000,
        pruneInstallJobs: () => {},
        pruneLoginSessions: () => {},
        clearLoginSessionForInstance: () => {},
        settingsFor: async () => deviceSettings,
        isEnvironmentOnline: () => true,
        sendToEnvironment: () => true,
        serverHostAllowedFor: async () => false,
        visibleInstances: async () => [],
        resolveTargetDevice: async () => deviceRecord,
        listInstances: async () => [],
      } as never,
      workspaceAuth: {
        saveSettings: async () => deviceSettings,
        authorizeDefaultWorkspace: async () => ({}),
        listEnvironments: async () => [],
        probeInstance: async () => ({}),
        probeEnvironment: async () => [],
      } as never,
      taskStore: spyTaskStore,
      coreDispatch: {
        answerPendingInput: async () => ({}),
        continueTask: async () => ({}),
        stop: async () => ({}),
      } as never,
      getCoreContext: () => ({}),
    });

    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "user-1",
        role: "member",
        email: "tester@example.com",
      } as unknown as AppVariables["actor"]);
      await next();
    };

    const app = routes(requireUser);

    executedQueries.length = 0;
    const settingsRes = await app.request("/environments/dev-heavy/settings");
    expect(settingsRes.status).toBe(200);
    const settingsBody = (await settingsRes.json()) as Record<string, unknown>;
    expect(settingsBody.settings).toEqual(deviceSettings);
    expect(settingsBody.online).toBe(true);
    expect("tasks" in settingsBody).toBe(false);
    expect(
      executedQueries.filter((q) => q.includes("chisabot_local_agent_tasks")),
    ).toHaveLength(0);

    // GET /devices/:id still queries forDevice with summary projection
    executedQueries.length = 0;
    const deviceRes = await app.request("/devices/dev-heavy");
    expect(deviceRes.status).toBe(200);
    const deviceBody = (await deviceRes.json()) as {
      tasks: unknown[];
    };
    expect(Array.isArray(deviceBody.tasks)).toBe(true);
    expect(deviceBody.tasks).toHaveLength(1);
    const taskQueries = executedQueries.filter((q) =>
      q.includes("chisabot_local_agent_tasks"),
    );
    expect(taskQueries).toHaveLength(1);
    expect(taskQueries[0]).not.toContain("SELECT *");
  });

  test("benchmark: 50 heavy rows in forThread dramatically reduces payload bytes and query latency", async () => {
    const heavyPrompt = "P".repeat(20_000);
    const heavyTranscriptJson = JSON.stringify(
      makeTranscript(STORED_LINES, "bench"),
    );
    const heavyDiffJson = JSON.stringify({
      files: [
        { path: "src/bench.ts", added: 100, removed: 0, status: "modified" },
      ],
      added: 100,
      removed: 0,
      pending: false,
      applied: false,
      patch: `diff --git a/src/bench.ts b/src/bench.ts\n${"+".repeat(24_000)}`,
    } satisfies LocalAgentDiff);

    for (let i = 0; i < 50; i++) {
      await seedTaskRow(db.$client, {
        id: `bench-task-${String(i).padStart(2, "0")}`,
        threadId: "thread-bench",
        deviceId: "dev-bench",
        task: heavyPrompt,
        transcriptJson: heavyTranscriptJson,
        lineCount: STORED_LINES,
        diffJson: heavyDiffJson,
        createdAt: `2026-06-03T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    // Warm up
    await db.$client.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE thread_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC LIMIT 50",
      ["thread-bench", "user-1"],
    );
    await db.$client.unsafe<TaskSummaryRow[]>(
      `SELECT ${SUMMARY_TASK_COLUMNS} FROM chisabot_local_agent_tasks WHERE thread_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC LIMIT 50`,
      ["thread-bench", "user-1", CARD_LINES],
    );

    const tBeforeStart = performance.now();
    const fullRows = await db.$client.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE thread_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC LIMIT 50",
      ["thread-bench", "user-1"],
    );
    const beforeMs = performance.now() - tBeforeStart;
    const beforeBytes = Buffer.byteLength(JSON.stringify(fullRows), "utf8");

    const tAfterStart = performance.now();
    const summaryRows = await db.$client.unsafe<TaskSummaryRow[]>(
      `SELECT ${SUMMARY_TASK_COLUMNS} FROM chisabot_local_agent_tasks WHERE thread_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC LIMIT 50`,
      ["thread-bench", "user-1", CARD_LINES],
    );
    const afterMs = performance.now() - tAfterStart;
    const afterBytes = Buffer.byteLength(JSON.stringify(summaryRows), "utf8");

    const reductionPct = ((1 - afterBytes / beforeBytes) * 100).toFixed(1);
    console.log(
      `[task-list-summary benchmark] 50 rows: SELECT * = ${(beforeBytes / 1024).toFixed(1)} KiB (${beforeMs.toFixed(1)}ms) -> SUMMARY = ${(afterBytes / 1024).toFixed(1)} KiB (${afterMs.toFixed(1)}ms) [${reductionPct}% payload reduction]`,
    );

    expect(fullRows).toHaveLength(50);
    expect(summaryRows).toHaveLength(50);
    expect(afterBytes).toBeLessThan(beforeBytes * 0.15);
    expect(JSON.stringify(summaryRows.map((r) => taskStore.view(r)))).toBe(
      JSON.stringify(fullRows.map((r) => taskStore.view(r, false))),
    );
  }, 60_000);
});
