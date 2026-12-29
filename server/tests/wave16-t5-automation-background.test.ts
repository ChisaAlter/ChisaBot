import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { resolve } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import type { MiddlewareHandler } from "hono";
import { Observable } from "rxjs";
import { stripProvenanceNote } from "../../shared/provenance";
import { parseScheduleMessage } from "../../shared/schedules";
import { DEFAULT_USER_PREFERENCES } from "../../shared/user-preferences";
import type { AppVariables } from "../src/auth/guards";
import type { HeadlessTool } from "../src/computer/headless-tools";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  getMemoryReviewThreadState,
  setMemoryReviewConfig,
} from "../src/memory-notes/review";
import { createMemoryReviewSweep } from "../src/memory-notes/review-sweep";
import { createMemoryNotes } from "../src/memory-notes/service";
import type { TidySql } from "../src/memory-notes/tidy";
import { formatScheduleMessage } from "../src/schedules/format";
import { createSchedules } from "../src/schedules/service";
import { createTurnRunner } from "../src/turns/run-turn";
import {
  configureUserPreferencesStore,
  createUserPreferencesStore,
} from "../src/user-preferences";
import { userPreferencesRoutes } from "../src/user-preferences-routes";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

class ScriptedAgent extends AbstractAgent {
  private readonly events: (input: RunAgentInput) => BaseEvent[];
  private readonly onInput?: (input: RunAgentInput) => void;

  constructor(
    agentId: string,
    events: (input: RunAgentInput) => BaseEvent[],
    onInput?: (input: RunAgentInput) => void,
  ) {
    super({ agentId, description: agentId });
    this.events = events;
    this.onInput = onInput;
  }

  override clone(): ScriptedAgent {
    return new ScriptedAgent(this.agentId ?? "bot", this.events, this.onInput);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.onInput?.(input);
    return new Observable<BaseEvent>((subscriber) => {
      try {
        for (const event of this.events(input)) subscriber.next(event);
        subscriber.complete();
      } catch (error) {
        subscriber.error(error);
      }
    });
  }
}

function textEvents(text: string): (input: RunAgentInput) => BaseEvent[] {
  return (input) => [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    } as BaseEvent,
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-reply",
      role: "assistant",
    } as BaseEvent,
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-reply",
      delta: text,
    } as BaseEvent,
    {
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m-reply",
    } as BaseEvent,
    {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    } as BaseEvent,
  ];
}

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

function buildRunner(options: {
  history?: unknown[];
  events?: (input: RunAgentInput) => BaseEvent[];
  tools?: HeadlessTool[];
  onInput?: (input: RunAgentInput) => void;
  onTurnContext?: (context: unknown) => void;
  onAgentBuilt?: () => void;
}) {
  return createTurnRunner({
    conversations: {
      getOrCreateThread: async () => ({}),
      getThreadMessages: async () => ({ messages: options.history ?? [] }),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需覆盖被调用的方法
    } as any,
    runner: {
      ownsThreadLease: true,
      stop: async () => true,
      run: ({ agent, input }: { agent: AbstractAgent; input: RunAgentInput }) =>
        new Observable<BaseEvent>((subscriber) => {
          void agent
            .runAgent(input, {
              onEvent: ({ event }: { event: BaseEvent }) =>
                subscriber.next(event),
            })
            .then(
              () => subscriber.complete(),
              (err: unknown) => subscriber.error(err),
            );
        }),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身
    } as any,
    buildAgentFor: async (input) => {
      options.onTurnContext?.(input.turnContext);
      options.onAgentBuilt?.();
      return new ScriptedAgent(
        "bot-test",
        options.events ?? textEvents("好的"),
        options.onInput,
      );
    },
    ...(options.tools ? { toolsForTurn: async () => options.tools ?? [] } : {}),
  });
}

function fakePreferences(continueUnfinishedWork: boolean) {
  const preferences = {
    ...DEFAULT_USER_PREFERENCES,
    continueUnfinishedWork,
  };
  return {
    read: async () => preferences,
    patch: async (_userId: string, patch: Record<string, unknown>) => ({
      ...preferences,
      ...patch,
    }),
  };
}

afterEach(() => {
  configureUserPreferencesStore(fakePreferences(true));
});

describe("Wave 16 T5 #43154: routine background report carries routine instruction", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("bound agent instance keeps the firing message when the task runs in background", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const sql = handle.db.$client;
    const captured: Array<{
      threadId: string;
      instruction: string;
      instanceRef: string;
    }> = [];
    const service = createSchedules(handle.db, {
      runTurn: async () => ({ replyText: "unused" }),
      botAvailable: async () => true,
      resolveThread: async (_owner, agentId) => ({
        agentId: agentId || "bot-sched",
        threadId: "th-unused",
      }),
      runAgentInstance: async (input) => {
        captured.push({
          threadId: input.threadId,
          instruction: input.instruction,
          instanceRef: input.instanceRef,
        });
        return {
          ok: true,
          timedOut: true,
          text: "子代理任务仍在后台运行，完成后会回到对话。",
        };
      },
    });
    await service.ensure();
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ('th-routine-bg', 'u-sched', 'bot-sched', '[]'::jsonb)`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_schedules
         (id, owner_user_id, agent_id, agent_instance_id, thread_id, title, instruction, kind, run_at, timezone, status, next_run_at)
       VALUES
         ('sch-bg', 'u-sched', 'bot-sched', 'inst-1', 'th-routine-bg', '分步例程', '第一步：检查构建', 'once', now() - interval '1 minute', 'Asia/Shanghai', 'active', now() - interval '1 minute')`,
    );

    await service.sweep();
    await waitUntil(async () => {
      if (captured.length === 0) return false;
      const rows = await sql.unsafe<{ messages: unknown }[]>(
        "SELECT messages FROM chisabot_local_threads WHERE id = 'th-routine-bg'",
      );
      const messages = (rows[0]?.messages ?? []) as Array<{ id: string }>;
      return messages.some((message) => message.id.startsWith("schedule-"));
    });

    expect(captured).toEqual([
      {
        threadId: "th-routine-bg",
        instruction: "第一步：检查构建",
        instanceRef: "inst-1",
      },
    ]);
    const rows = await sql.unsafe<{ messages: unknown }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = 'th-routine-bg'",
    );
    const messages = (rows[0]?.messages ?? []) as Array<{
      id: string;
      role: string;
      content: string;
    }>;
    const firing = messages.find((message) =>
      message.id.startsWith("schedule-"),
    );
    expect(firing).toBeDefined();
    const parsed = parseScheduleMessage(
      stripProvenanceNote(String(firing?.content ?? "")),
    );
    expect(parsed?.scheduleId).toBe("sch-bg");
    expect(parsed?.instruction).toBe("第一步：检查构建");
  });

  test("inline completion removes the temporary firing message", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const sql = handle.db.$client;
    const service = createSchedules(handle.db, {
      runTurn: async () => ({ replyText: "unused" }),
      botAvailable: async () => true,
      resolveThread: async (_owner, agentId) => ({
        agentId: agentId || "bot-sched",
        threadId: "th-unused",
      }),
      runAgentInstance: async () => ({
        ok: true,
        timedOut: false,
        text: "子代理已完成。",
      }),
    });
    await service.ensure();
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ('th-routine-inline', 'u-sched', 'bot-sched', '[]'::jsonb)`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_schedules
         (id, owner_user_id, agent_id, agent_instance_id, thread_id, title, instruction, kind, run_at, timezone, status, next_run_at)
       VALUES
         ('sch-inline', 'u-sched', 'bot-sched', 'inst-1', 'th-routine-inline', '一次性例程', '只做一步', 'once', now() - interval '1 minute', 'Asia/Shanghai', 'active', now() - interval '1 minute')`,
    );

    await service.sweep();
    await waitUntil(async () => {
      const runs = await sql.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_schedule_runs WHERE schedule_id = 'sch-inline'",
      );
      return runs.length > 0 && runs.every((run) => run.status !== "running");
    });

    const rows = await sql.unsafe<{ messages: unknown }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = 'th-routine-inline'",
    );
    const messages = (rows[0]?.messages ?? []) as Array<{ id: string }>;
    expect(messages.some((message) => message.id.startsWith("schedule-"))).toBe(
      false,
    );
  });

  test("background delivery turn carries the routine instruction and schedule context", async () => {
    const firingContent = formatScheduleMessage({
      scheduleId: "sch-1",
      title: "分步例程",
      instruction: "第一步：检查构建",
      runId: "run-1",
      at: "2026-12-29 10:00",
      late: "",
      manual: false,
    });
    let capturedInput: RunAgentInput | undefined;
    let capturedContext: unknown;
    const run = buildRunner({
      history: [
        {
          id: "schedule-run-1",
          role: "user",
          content: firingContent,
        },
      ],
      onInput: (input) => {
        capturedInput = input;
      },
      onTurnContext: (context) => {
        capturedContext = context;
      },
    });
    const deliveryContent =
      "⟦chisabot:local-agent-result:task-1:done⟧\n本地 agent 已完成：检查构建\n\n构建通过。";
    const result = await run({
      ownerUserId: "u-1",
      routineId: "local-agent:task-1",
      agentId: "bot-test",
      threadId: "th-routine",
      instruction: deliveryContent,
      initiator: { kind: "routine", id: "local-agent:task-1" },
      userMessage: {
        id: "local-agent-result-task-1",
        role: "user",
        content: deliveryContent,
      } as never,
      forwardedProps: {
        chisabotWorkerDelivery: { id: "task-1" },
        chisabotLocalAgentDelivery: { id: "task-1" },
      },
    });

    expect(result.replyText).toBe("好的");
    expect(capturedInput?.threadId).toBe("th-routine");
    const forwarded = capturedInput?.forwardedProps as
      | Record<string, unknown>
      | undefined;
    expect(forwarded?.chisabotSchedule).toMatchObject({
      id: "sch-1",
      runId: "run-1",
      report: true,
    });
    expect(forwarded?.chisabotRoutineReport).toEqual({
      scheduleId: "sch-1",
      runId: "run-1",
      instruction: "第一步：检查构建",
    });
    expect(capturedContext).toMatchObject({
      kind: "conversation",
      trigger: "schedule",
    });
    const delivery = capturedInput?.messages.find(
      (message) => message.id === "local-agent-result-task-1",
    );
    expect(String(delivery?.content)).toContain("第一步：检查构建");
  });
});

describe("Wave 16 T5 #43387: memory review does not wake an idle provider", () => {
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
    const sql = db.$client;
    const notes = createMemoryNotes(db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();
    return { sql, notes, tidySql: sql as unknown as TidySql };
  }

  test("skips the review when the provider is idle and no short-lived instance is available", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, "u-idle", {
      enabled: true,
      idleMinutes: 5,
    });
    let calls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => Date.parse("2026-12-29T04:00:00.000Z"),
      listIdleThreads: async () => [
        {
          id: "thread-idle",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "以后请叫我阿明" }],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        calls += 1;
        return JSON.stringify({ actions: [] });
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
      providerIdle: () => true,
    });
    const report = await sweep.runOnce();
    expect(calls).toBe(0);
    expect(report.reviewed).toEqual([]);
    expect(report.skippedIdleProvider).toEqual(["thread-idle"]);
    const state = await getMemoryReviewThreadState(
      sql,
      "u-idle",
      "thread-idle",
    );
    expect(state?.reviewedMessageCount ?? 0).toBe(0);
  });

  test("uses the independent short-lived instance when the provider is idle", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, "u-short", {
      enabled: true,
      idleMinutes: 5,
    });
    let sharedCalls = 0;
    let shortCalls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => Date.parse("2026-12-29T04:00:00.000Z"),
      listIdleThreads: async () => [
        {
          id: "thread-short",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "以后请叫我阿明" }],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        sharedCalls += 1;
        return JSON.stringify({ actions: [] });
      },
      shortLivedComplete: async () => {
        shortCalls += 1;
        return JSON.stringify({ actions: [] });
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
      providerIdle: () => true,
    });
    const report = await sweep.runOnce();
    expect(sharedCalls).toBe(0);
    expect(shortCalls).toBe(1);
    expect(report.reviewed).toEqual(["thread-short"]);
    expect(report.skippedIdleProvider).toEqual([]);
  });

  test("uses the shared completer when the provider is not idle", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, "u-busy", {
      enabled: true,
      idleMinutes: 5,
    });
    let sharedCalls = 0;
    let shortCalls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => Date.parse("2026-12-29T04:00:00.000Z"),
      listIdleThreads: async () => [
        {
          id: "thread-busy",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "以后请叫我阿明" }],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        sharedCalls += 1;
        return JSON.stringify({ actions: [] });
      },
      shortLivedComplete: async () => {
        shortCalls += 1;
        return JSON.stringify({ actions: [] });
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
      providerIdle: () => false,
    });
    const report = await sweep.runOnce();
    expect(sharedCalls).toBe(1);
    expect(shortCalls).toBe(0);
    expect(report.reviewed).toEqual(["thread-busy"]);
  });
});

describe("Wave 16 T5 #43356: Continue unfinished work setting", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("preference defaults to on and can be turned off", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const sql = handle.db.$client;
    await sql.unsafe(
      `INSERT INTO users (id, email) VALUES ('u-pref', 'pref@example.com')`,
    );
    const store = createUserPreferencesStore(handle.db);
    expect((await store.read("u-pref")).continueUnfinishedWork).toBe(true);
    const saved = await store.patch("u-pref", {
      continueUnfinishedWork: false,
    });
    expect(saved.continueUnfinishedWork).toBe(false);
    expect((await store.read("u-pref")).continueUnfinishedWork).toBe(false);
  });

  test("preferences route accepts the new switch and rejects invalid values", async () => {
    const requireTestUser: MiddlewareHandler<{
      Variables: AppVariables;
    }> = async (c, next) => {
      c.set("actor", {
        id: "u-route",
        role: "user",
        email: "route@example.com",
        name: "Route User",
      } as AppVariables["actor"]);
      await next();
    };
    const store = fakePreferences(true);
    const app = userPreferencesRoutes(requireTestUser, store as never);
    const ok = await app.request("/", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ continueUnfinishedWork: false }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      preferences: { continueUnfinishedWork: boolean };
    };
    expect(body.preferences.continueUnfinishedWork).toBe(false);
    const bad = await app.request("/", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ continueUnfinishedWork: "no" }),
    });
    expect(bad.status).toBe(400);
  });

  test("wake-up continuation is skipped when off, but approval recovery still runs", async () => {
    configureUserPreferencesStore(fakePreferences(false));
    let agentCalls = 0;
    const run = buildRunner({
      events: textEvents("继续完成"),
      onAgentBuilt: () => {
        agentCalls += 1;
      },
    });
    const wakeResult = await run({
      ownerUserId: "u-1",
      routineId: "follow-up:key-1",
      agentId: "bot-test",
      threadId: "th-wake",
      instruction: "check the thing",
      initiator: { kind: "routine", id: "follow-up:key-1" },
      forwardedProps: { chisabotWakeUp: { key: "key-1" } },
    });
    expect(wakeResult.silent).toBe(true);
    expect(wakeResult.silentReason).toBe("continue_unfinished_work_disabled");
    expect(agentCalls).toBe(0);

    const recoveryResult = await run({
      ownerUserId: "u-1",
      routineId: "approval:call-1",
      agentId: "bot-test",
      threadId: "th-recovery",
      instruction: "resume",
      initiator: { kind: "person" },
      continuation: {
        snapshot: {
          runId: "run-approval",
          threadId: "th-recovery",
          toolCallId: "call-1",
          toolName: "device_shell",
          args: {},
          messages: [{ id: "u-1", role: "user", content: "run" }],
          state: {},
          context: [],
          forwardedProps: {},
        },
        result: { content: "ok" },
        messageId: "tool-result-1",
      },
    });
    expect(recoveryResult.replyText).toBe("继续完成");
    expect(agentCalls).toBe(1);
  });

  test("schedule_follow_up tool is hidden when the switch is off", async () => {
    const tool = (name: string): HeadlessTool =>
      ({
        definition: {
          name,
          description: name,
          parameters: { type: "object", properties: {} },
        },
        execute: async () => "ok",
      }) as HeadlessTool;
    const tools = [tool("schedule_follow_up"), tool("web_search")];
    let capturedTools: string[] = [];
    const run = buildRunner({
      tools,
      onInput: (input) => {
        capturedTools = (input.tools ?? []).map((item) => item.name);
      },
    });
    configureUserPreferencesStore(fakePreferences(false));
    await run({
      ownerUserId: "u-1",
      routineId: "schedule:sched-1",
      agentId: "bot-test",
      threadId: "th-tools",
      instruction: "do the thing",
      initiator: { kind: "routine", id: "schedule:sched-1" },
      forwardedProps: { chisabotSchedule: { id: "sched-1", runId: "run-1" } },
    });
    expect(capturedTools).toContain("web_search");
    expect(capturedTools).not.toContain("schedule_follow_up");

    configureUserPreferencesStore(fakePreferences(true));
    await run({
      ownerUserId: "u-1",
      routineId: "schedule:sched-1",
      agentId: "bot-test",
      threadId: "th-tools",
      instruction: "do the thing",
      initiator: { kind: "routine", id: "schedule:sched-1" },
      forwardedProps: { chisabotSchedule: { id: "sched-1", runId: "run-1" } },
    });
    expect(capturedTools).toContain("schedule_follow_up");
  });
});
