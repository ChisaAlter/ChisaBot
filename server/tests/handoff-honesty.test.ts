/**
 * Wave 16 T3: honesty along the multi-agent delegation chain.
 *
 * Sources (competitor-watch R10-3.1 / R12-1.5 / R12-1.1 / R9-1.3, ideas only):
 *  - a teammate paused on its model limit (or paused/failed) must tell the asking side, not leave
 *    the asking Bot saying the work is in progress;
 *  - the default delivery wakes the asking Bot, and silent delivery says so in the prompt;
 *  - a request graph loop (A→B→A) is refused before it is queued and broken if it reaches delivery;
 *  - identical teammate replies ("no new messages") are relayed once, not once per wake-up.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { Observable } from "rxjs";
import type { RunAssertion } from "../src/agents/callback-token";
import { createHandoffDesk, HANDOFF_KIND } from "../src/agents/handoff";
import {
  createHandoffDelivery,
  HandoffQuotaPausedError,
  ThreadBusyError,
  type ThreadLock,
  type ThreadRunner,
} from "../src/agents/handoff-delivery";
import {
  clearRequestGraph,
  createHandoffRunner,
  type HandoffWork,
  rememberRequestHop,
  requestWouldCycle,
  SILENT_DELIVERY_MARKER,
  withSilentDeliveryMarker,
} from "../src/agents/handoff-runner";
import {
  HANDED_OVER,
  HANDOFF_TOOL,
  handoffTool,
} from "../src/agents/handoff-tool";
import {
  BOT_PAUSED_REASON,
  configureBotLifecycle,
  createBotLifecycleStore,
} from "../src/agents/lifecycle";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentProfile } from "../src/agents/profile-types";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createWorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

function makeMemoryAudit(): { store: AuditStore; events: AuditEventInput[] } {
  const events: AuditEventInput[] = [];
  const store = {
    insert: async (event: AuditEventInput) => {
      events.push(event);
    },
  } as unknown as AuditStore;
  return { store, events };
}

function sampleWork(overrides?: Partial<HandoffWork>): HandoffWork {
  return {
    fromBotId: "bot-ask",
    toBotId: "bot-worker",
    actorId: "user-1",
    threadId: "thread-ask",
    runId: "run-ask",
    depth: 1,
    task: "Check deployment health",
    fromName: "Planner",
    toName: "Ops",
    initiator: { kind: "person" },
    ...overrides,
  };
}

function makeProfile(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    visibility: "public",
    hidden: false,
    deletedAt: null,
  } as unknown as AgentProfile;
}

function makeProfilesStub(list: AgentProfile[]): AgentProfileStore {
  return {
    list: async () => list,
    getById: async (id: string) => list.find((item) => item.id === id) ?? null,
  } as unknown as AgentProfileStore;
}

function makeFakeAgent(
  onRun: (
    input: unknown,
    onEvent?: (emitted: { event?: { type?: string; delta?: string } }) => void,
  ) => void,
) {
  let storedMessages: unknown[] = [];
  const agent = {
    threadId: "",
    setMessages(msgs: unknown[]) {
      storedMessages = msgs;
    },
    getMessages() {
      return storedMessages;
    },
    runAgent(
      input: unknown,
      config?: {
        onEvent?: (emitted: {
          event?: { type?: string; delta?: string };
        }) => void;
      },
    ) {
      onRun(input, config?.onEvent);
    },
  };
  return agent as unknown as AbstractAgent & {
    getMessages: () => unknown[];
    runAgent: (input: unknown, config?: unknown) => void;
  };
}

function makeLock(acquiredRunId: string | null = "platform-run-1") {
  const lock: ThreadLock = {
    acquire: async () => (acquiredRunId ? { runId: acquiredRunId } : null),
    renew: async () => {},
    release: async () => {},
  };
  return lock;
}

describe("handoff honesty (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-handoff-honesty-"));
    const dbDir = join(tempRoot, "pg");
    handle = await createPgliteDatabase(
      `pglite://${dbDir.replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('user-1', 'user1@example.com', 'User 1') ON CONFLICT (id) DO NOTHING`,
    );
    await db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ('bot-worker', 'Ops', 'built_in', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
    );
  });

  beforeEach(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    clearRequestGraph();
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM bot_lifecycle",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_dsh_runs",
    );
  });

  afterAll(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    clearRequestGraph();
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("delivery turns a quota wait into HandoffQuotaPausedError and keeps normal runs working", async () => {
    const quotaDelivery = createHandoffDelivery({
      agentFor: async () => makeFakeAgent(() => {}),
      history: async () => [],
      runner: {
        run: () =>
          new Observable<BaseEvent>((subscriber) => {
            subscriber.next({
              type: "CUSTOM",
              name: "chisabot.quota-wait",
              value: {
                phase: "begin",
                model: "deepseek/deepseek-v4.1-flash-1214",
                reason: "quota",
                cooldownSeconds: 120,
              },
            } as unknown as BaseEvent);
            subscriber.next({
              type: "CUSTOM",
              name: "chisabot.quota-wait",
              value: {
                phase: "end",
                model: "deepseek/deepseek-v4.1-flash-1214",
                outcome: "exhausted",
              },
            } as unknown as BaseEvent);
            subscriber.next({
              type: "RUN_ERROR",
              message: "fallback model call failed: 额度或限流冷却中",
            } as unknown as BaseEvent);
            subscriber.complete();
          }),
      },
      lock: makeLock(),
      mintThreadId: () => "scratch-quota",
      newRunId: () => "run-quota",
    });
    await expect(
      quotaDelivery.deliver({
        work: sampleWork(),
        message: "hi",
        assertion: "a",
      }),
    ).rejects.toMatchObject({
      name: "HandoffQuotaPausedError",
      model: "deepseek/deepseek-v4.1-flash-1214",
      reason: "quota",
      cooldownSeconds: 120,
      indefinite: false,
    });

    const runner: ThreadRunner = {
      run: ({ agent, input }) =>
        new Observable<BaseEvent>((subscriber) => {
          (
            agent as unknown as {
              runAgent: (i: unknown, c?: unknown) => void;
            }
          ).runAgent(input);
          subscriber.next({
            type: "CUSTOM",
            name: "chisabot.quota-wait",
            value: {
              phase: "begin",
              model: "deepseek/deepseek-v4.1-flash-1214",
              reason: "quota",
              cooldownSeconds: 30,
            },
          } as unknown as BaseEvent);
          subscriber.next({
            type: "CUSTOM",
            name: "chisabot.quota-wait",
            value: {
              phase: "end",
              model: "deepseek/deepseek-v4.1-flash-1214",
              outcome: "switched",
            },
          } as unknown as BaseEvent);
          subscriber.complete();
        }),
    };
    const normalDelivery = createHandoffDelivery({
      agentFor: async () =>
        makeFakeAgent((_input, onEvent) => {
          onEvent?.({ event: { type: "TEXT_MESSAGE_START" } });
          onEvent?.({
            event: { type: "TEXT_MESSAGE_CONTENT", delta: "Recovered" },
          });
          onEvent?.({ event: { type: "TEXT_MESSAGE_END" } });
        }),
      history: async () => [],
      runner,
      lock: makeLock(),
      mintThreadId: () => "scratch-normal",
      newRunId: () => "run-normal",
    });
    const result = await normalDelivery.deliver({
      work: sampleWork(),
      message: "hi",
      assertion: "a",
    });
    expect(result.answer).toBe("Recovered");
  });

  test("a paused teammate tells the asking side and finishes the hop", async () => {
    configureBotLifecycle({ database: db });
    const lifecycle = createBotLifecycleStore(db);
    await lifecycle.pause("user-1", "bot-worker");
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    let delivered = 0;
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          delivered += 1;
          return { answer: "should not run" };
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-paused",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });
    const report = await runner.sweep();
    expect(delivered).toBe(0);
    expect(
      report.skipped.some((skip) => skip.reason === BOT_PAUSED_REASON),
    ).toBe(true);
    const [hop] = await db.$client.unsafe<{ finished_at: Date | null }[]>(
      "SELECT finished_at FROM work_items WHERE key='hop-paused'",
    );
    expect(hop?.finished_at).not.toBeNull();
    const notices = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >("SELECT key, payload FROM work_items WHERE key LIKE 'notice:%'");
    expect(notices.map((row) => row.key)).toEqual(["notice:hop-paused:paused"]);
    expect(notices[0]?.payload.answerIn).toBe("thread-ask");
    expect(notices[0]?.payload.task).toContain("Ops");
    expect(notices[0]?.payload.task).toContain("paused");
    expect(
      audit.events.some(
        (event) =>
          event.eventType === "agent.handoff_failed" &&
          event.payload?.reason === BOT_PAUSED_REASON,
      ),
    ).toBe(true);
    await lifecycle.resume("user-1", "bot-worker");
  });

  test("a quota pause releases the hop, tells the asking side the model and reset, and audits", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          throw new HandoffQuotaPausedError({
            model: "deepseek/deepseek-v4.1-flash-1214",
            reason: "quota",
            cooldownSeconds: 120,
          });
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-quota",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });
    const report = await runner.sweep();
    expect(report.skipped.some((skip) => skip.reason === "quota_paused")).toBe(
      true,
    );
    const [hop] = await db.$client.unsafe<
      {
        finished_at: Date | null;
        claimed_by: string | null;
        delay_sec: number;
      }[]
    >(
      "SELECT finished_at, claimed_by, EXTRACT(EPOCH FROM (run_at - now()))::float AS delay_sec FROM work_items WHERE key='hop-quota'",
    );
    expect(hop?.finished_at).toBeNull();
    expect(hop?.claimed_by).toBeNull();
    expect(hop?.delay_sec).toBeGreaterThan(60);
    const notices = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >("SELECT key, payload FROM work_items WHERE key LIKE 'notice:%'");
    expect(notices.map((row) => row.key)).toEqual(["notice:hop-quota:quota"]);
    const task = String(notices[0]?.payload.task ?? "");
    expect(task).toContain("Ops");
    expect(task).toContain("deepseek/deepseek-v4.1-flash-1214");
    expect(task).toContain("continue on its own");
    expect(task).toContain("quota limit");
    expect(
      audit.events.some(
        (event) =>
          event.eventType === "agent.handoff_failed" &&
          event.payload?.reason === "quota_paused" &&
          event.payload?.model === "deepseek/deepseek-v4.1-flash-1214",
      ),
    ).toBe(true);
  });

  test("retryable failures tell the asking side once; busy waits do not", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          throw new Error("upstream 503");
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
      maxAttempts: 2,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-retry",
      payload: sampleWork({ task: "retry me" }) as unknown as Record<
        string,
        unknown
      >,
    });
    await runner.sweep();
    const retryNotices = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >("SELECT key, payload FROM work_items WHERE key='notice:hop-retry:retry'");
    expect(retryNotices).toHaveLength(1);
    expect(String(retryNotices[0]?.payload.task ?? "")).toContain("retried");

    // A busy conversation is a wait, not a failure worth waking the asking Bot for.
    const busyRunner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          throw new ThreadBusyError("busy right now");
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
      maxAttempts: 2,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-busy",
      payload: sampleWork({ task: "busy" }) as unknown as Record<
        string,
        unknown
      >,
    });
    await busyRunner.sweep();
    const busyNotices = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key='notice:hop-busy:retry'",
    );
    expect(busyNotices).toHaveLength(0);
  });

  test("silent delivery does not relay or notify, and the marker never reaches the teammate", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const prompts: string[] = [];
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async ({ message }) => {
          prompts.push(message);
          return { answer: "All green" };
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-silent",
      payload: sampleWork({
        expecting: withSilentDeliveryMarker("a short list"),
      }) as unknown as Record<string, unknown>,
    });
    const report = await runner.sweep();
    expect(report.delivered).toEqual(["bot-worker"]);
    expect(prompts[0]).toContain("What a good answer looks like: a short list");
    expect(prompts[0]).not.toContain(SILENT_DELIVERY_MARKER);
    const rows = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key LIKE 'relay:%' OR key LIKE 'notice:%'",
    );
    expect(rows).toHaveLength(0);
    const delivered = audit.events.find(
      (event) => event.eventType === "agent.handoff_delivered",
    );
    expect(delivered?.payload?.relaySkipped).toBe("silent");

    // A silent hop that fails also does not wake the asking Bot.
    const failingRunner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          throw new Error("upstream 503");
        },
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
      maxAttempts: 1,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-silent-fail",
      payload: sampleWork({
        expecting: withSilentDeliveryMarker(),
      }) as unknown as Record<string, unknown>,
    });
    await failingRunner.sweep();
    const notices = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key LIKE 'notice:%'",
    );
    expect(notices).toHaveLength(0);
  });

  test("identical teammate replies are relayed once across repeated hops", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    let answer = "No new messages";
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => ({ answer }),
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-dup-1",
      payload: sampleWork({ task: "check inbox" }) as unknown as Record<
        string,
        unknown
      >,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-dup-2",
      payload: sampleWork({ task: "check inbox again" }) as unknown as Record<
        string,
        unknown
      >,
    });
    const first = await runner.sweep();
    expect(first.delivered).toEqual(["bot-worker", "bot-worker"]);
    const relays = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key LIKE 'relay:%'",
    );
    expect(relays.map((row) => row.key)).toEqual(["relay:hop-dup-1"]);
    const deduped = audit.events.filter(
      (event) =>
        event.eventType === "agent.handoff_delivered" &&
        event.payload?.relaySkipped === "duplicate_content",
    );
    expect(deduped).toHaveLength(1);

    // New content still relays, and the same content in another conversation is not deduped.
    answer = "Found two new messages";
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-dup-3",
      payload: sampleWork({ task: "check inbox third" }) as unknown as Record<
        string,
        unknown
      >,
    });
    await runner.sweep();
    const afterNew = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key LIKE 'relay:%' ORDER BY key",
    );
    expect(afterNew.map((row) => row.key)).toEqual([
      "relay:hop-dup-1",
      "relay:hop-dup-3",
    ]);

    answer = "No new messages";
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-dup-4",
      payload: sampleWork({
        task: "check another thread",
        threadId: "thread-other",
      }) as unknown as Record<string, unknown>,
    });
    await runner.sweep();
    const afterOtherThread = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key LIKE 'relay:%' ORDER BY key",
    );
    expect(afterOtherThread.map((row) => row.key)).toEqual([
      "relay:hop-dup-1",
      "relay:hop-dup-3",
      "relay:hop-dup-4",
    ]);
  });

  test("request graph refuses A→B→A at the tool and breaks it at the runner", async () => {
    rememberRequestHop({
      key: "hop-a-b",
      fromBotId: "bot-a",
      toBotId: "bot-b",
      fromName: "Planner",
      toName: "Ops",
      executionRunId: "run-b",
    });
    expect(requestWouldCycle({ parentKey: "hop-a-b", target: "bot-a" })).toBe(
      true,
    );
    expect(requestWouldCycle({ parentKey: "hop-a-b", target: "Planner" })).toBe(
      true,
    );
    expect(requestWouldCycle({ parentKey: "hop-a-b", target: "Ops" })).toBe(
      true,
    );
    expect(
      requestWouldCycle({ parentKey: "hop-a-b", target: "Research" }),
    ).toBe(false);
    expect(requestWouldCycle({ runId: "run-b", target: "bot-a" })).toBe(true);

    const actor = { id: "user-1", role: "user" as const };
    const profiles = [
      makeProfile("bot-a", "Planner"),
      makeProfile("bot-b", "Ops"),
      makeProfile("bot-c", "Research"),
    ];
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const desk = createHandoffDesk({
      queue,
      profiles: makeProfilesStub(profiles),
      mayAddress: async () => true,
      actorFor: async () => actor,
      auditStore: audit.store,
      caps: { maxDepth: 6, maxPerRun: 3 },
    });
    let deskCalls = 0;
    const tool = handoffTool({
      desk: {
        send: async (input) => {
          deskCalls += 1;
          return desk.send(input);
        },
      },
      from: {
        botId: "bot-b",
        actorId: "user-1",
        runId: "run-b",
        threadId: "thread-ask",
        depth: 1,
        handoff: { key: "hop-a-b", owner: "pod-1" },
      },
      hasSomebodyToAsk: true,
      maxDepth: 6,
      maxPerRun: 3,
      auditRefusal: async ({ from, target, reason }) => {
        await audit.store.insert({
          eventType: "agent.handoff_refused",
          targetType: "agent",
          targetId: from.botId,
          payload: { bot: from.botId, target, reason },
        });
      },
    });
    expect(tool).not.toBeNull();
    const refused = await tool?.execute({
      bot: "Planner",
      task: "Ask Planner back",
    });
    expect(String(refused)).toContain("request chain");
    expect(deskCalls).toBe(0);
    expect(
      audit.events.some(
        (event) =>
          event.eventType === "agent.handoff_refused" &&
          event.payload?.reason === "cycle_detected",
      ),
    ).toBe(true);

    const allowed = await tool?.execute({
      bot: "Research",
      task: "Ask Research something new",
    });
    expect(String(allowed)).toContain(HANDED_OVER);
    expect(deskCalls).toBe(1);

    // Runner-side backstop: a hop B→A whose parent is the delivered A→B hop is broken.
    clearRequestGraph();
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => ({ answer: null }),
      },
      owner: "pod-1",
      sign: () => "signed",
      auditStore: audit.store,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-runner-a-b",
      payload: sampleWork({
        fromBotId: "bot-a",
        toBotId: "bot-b",
        fromName: "Planner",
        toName: "Ops",
        runId: "run-origin",
        execution: { threadId: "scratch-b", runId: "run-b-exec" },
      }) as unknown as Record<string, unknown>,
    });
    await runner.sweep();
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-runner-b-a",
      payload: sampleWork({
        fromBotId: "bot-b",
        toBotId: "bot-a",
        fromName: "Ops",
        toName: "Planner",
        runId: "run-b-exec",
        depth: 2,
        task: "Ask Planner back",
      }) as unknown as Record<string, unknown>,
    });
    const report = await runner.sweep();
    expect(
      report.skipped.some((skip) => skip.reason === "cycle_detected"),
    ).toBe(true);
    const [hop] = await db.$client.unsafe<{ finished_at: Date | null }[]>(
      "SELECT finished_at FROM work_items WHERE key='hop-runner-b-a'",
    );
    expect(hop?.finished_at).not.toBeNull();
    const notices = await db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE key='notice:hop-runner-b-a:cycle'",
    );
    expect(notices).toHaveLength(1);
    expect(
      audit.events.some(
        (event) =>
          event.eventType === "agent.handoff_failed" &&
          event.payload?.reason === "cycle_detected",
      ),
    ).toBe(true);
  });

  test("message_bot defaults to wake, and silent delivery says it will not wake you", async () => {
    const actor = { id: "user-1", role: "user" as const };
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const desk = createHandoffDesk({
      queue,
      profiles: makeProfilesStub([
        makeProfile("bot-from", "Planner"),
        makeProfile("bot-finance", "Finance"),
      ]),
      mayAddress: async () => true,
      actorFor: async () => actor,
      auditStore: audit.store,
      caps: { maxDepth: 2, maxPerRun: 3 },
    });
    const fromRun: RunAssertion = {
      botId: "bot-from",
      actorId: "user-1",
      runId: "run-tool-wake",
      threadId: "thread-origin-1",
      depth: 0,
      initiator: { kind: "person" },
    };
    const tool = handoffTool({
      desk,
      from: fromRun,
      hasSomebodyToAsk: true,
      maxDepth: 2,
      maxPerRun: 3,
    });
    expect(tool?.name).toBe(HANDOFF_TOOL);
    expect(tool?.description).toContain("wakes you");
    expect(tool?.description).toContain("silent");

    const wakeOut = await tool?.execute({
      bot: "Finance",
      task: "Audit invoice",
    });
    expect(String(wakeOut)).toContain(HANDED_OVER);
    expect(String(wakeOut)).toContain("wake you to pass it on");
    expect(String(wakeOut)).toContain("let them know");
    const [wakeHop] = await db.$client.unsafe<{ payload: HandoffWork }[]>(
      "SELECT payload FROM work_items WHERE key LIKE 'hop:%' ORDER BY created_at DESC LIMIT 1",
    );
    expect(wakeHop?.payload.expecting).toBeUndefined();

    const silentOut = await tool?.execute({
      bot: "Finance",
      task: "Audit invoice silently",
      delivery: "silent",
    });
    expect(String(silentOut)).toContain(HANDED_OVER);
    expect(String(silentOut)).toContain("Silent delivery");
    expect(String(silentOut)).toContain("will not be woken");
    expect(String(silentOut)).toContain("do not promise");
    const [silentHop] = await db.$client.unsafe<{ payload: HandoffWork }[]>(
      "SELECT payload FROM work_items WHERE key LIKE 'hop:%' ORDER BY created_at DESC LIMIT 1",
    );
    expect(silentHop?.payload.expecting).toContain(SILENT_DELIVERY_MARKER);
  });
});
