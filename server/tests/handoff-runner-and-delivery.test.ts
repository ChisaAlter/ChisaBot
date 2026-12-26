import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { Observable, Subject } from "rxjs";
import {
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { HANDOFF_KIND } from "../src/agents/handoff";
import {
  createHandoffDelivery,
  ThreadBusyError,
  type ThreadLock,
  type ThreadRunner,
} from "../src/agents/handoff-delivery";
import { createHandoffExecutions } from "../src/agents/handoff-execution";
import {
  createHandoffRunner,
  type HandoffDelivery,
  type HandoffWork,
} from "../src/agents/handoff-runner";
import {
  bindHandoffExecution,
  signHandoffDeliveryRun,
} from "../src/agents/handoff-signing";
import { configureBotLifecycle } from "../src/agents/lifecycle";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { BackgroundTurnNeedsReview } from "../src/turns/durable-outcome";
import { createWorkQueue } from "../src/work/queue";

const ENCRYPTION_KEY = "handoff-runner-delivery-test-secret-key-32b";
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

class CapabilityRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapabilityRefusedError";
  }
}

describe("handoff-execution and handoff-runner (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-handoff-runner-"));
    const dbDir = join(tempRoot, "pg");
    handle = await createPgliteDatabase(
      `pglite://${dbDir.replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
  });

  beforeEach(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM bot_lifecycle");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_dsh_runs");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_local_events");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_local_runs");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_local_threads");
  });

  afterAll(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("createHandoffExecutions ensures stable identity, reads signed continuations, and defers without burning attempts", async () => {
    const queue = createWorkQueue(db);
    let minted = 0;
    const executions = createHandoffExecutions(
      db,
      () => `scratch-${++minted}`,
      (val) => readRunAssertion(val, ENCRYPTION_KEY),
    );
    const work = sampleWork();

    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-exec-1",
      payload: work as unknown as Record<string, unknown>,
    });
    const [claimed] = await queue.claim({
      kind: HANDOFF_KIND,
      owner: "pod-a",
      leaseMs: 60_000,
    });
    expect(claimed?.attempts).toBe(1);

    // ensure persists execution identity and stays stable on repeated calls
    const first = await executions.ensure("hop-exec-1", "pod-a", work);
    const second = await executions.ensure("hop-exec-1", "pod-a", work);
    expect(first).toEqual(second);
    expect(first.threadId).toBe("scratch-1");

    // Wrong owner loses lease
    await expect(
      executions.ensure("hop-exec-1", "pod-other", work),
    ).rejects.toThrow(/lease was lost/);

    // read follows signed continuation and ignores unrelated later user runs
    const baseSigned = signHandoffDeliveryRun(
      { ...work, execution: first },
      ENCRYPTION_KEY,
      first.runId,
      { key: "hop-exec-1", owner: "pod-a" },
    );
    const baseParsed = readRunAssertion(baseSigned, ENCRYPTION_KEY);
    expect(baseParsed).not.toBeNull();
    if (!baseParsed) throw new Error("expected valid base run assertion");
    const contSigned = bindHandoffExecution(
      baseParsed,
      {
        botId: work.toBotId,
        actorId: work.actorId,
        runId: "cont-run-2",
        threadId: first.threadId,
      },
      ENCRYPTION_KEY,
    );

    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        first.threadId,
        work.actorId,
        work.toBotId,
        JSON.stringify([
          { id: "m-init", role: "user", content: "Check deployment health" },
          { id: "m-ans", role: "assistant", content: "Continuation answer" },
        ]),
      ],
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status)
       VALUES ($1, $2, 'finished'), ($1, $3, 'finished')`,
      [first.threadId, "cont-run-2", "unrelated-run-3"],
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, event)
       VALUES
         ($1, $2, '{"type":"TEXT_MESSAGE_START","messageId":"m-ans"}'::jsonb),
         ($1, $2, '{"type":"RUN_FINISHED"}'::jsonb),
         ($1, $3, '{"type":"RUN_FINISHED"}'::jsonb)`,
      [first.threadId, "cont-run-2", "unrelated-run-3"],
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_dsh_runs
         (run_id, owner_user_id, thread_id, bot_id, session_id, binding_revision, generation, baseline, status, input, created_at)
       VALUES
         ($1, $2, $3, $4, 'sess-1', 1, 'gen-1', 0, 'completed', $5::jsonb, now() - interval '2 seconds'),
         ($6, $2, $3, $4, 'sess-1', 1, 'gen-1', 0, 'completed', '{"messages":[{"id":"m-init"}]}'::jsonb, now())`,
      [
        "cont-run-2",
        work.actorId,
        first.threadId,
        work.toBotId,
        JSON.stringify({
          messages: [{ id: "m-init" }],
          forwardedProps: { chisabotRun: contSigned },
        }),
        "unrelated-run-3",
      ],
    );

    const durable = await executions.read(work, first);
    expect(durable?.status).toBe("finished");
    expect(durable?.replyText).toBe("Continuation answer");

    // defer releases claim and decrements attempts back to 0
    const deferred = await executions.defer("hop-exec-1", "pod-a", "running");
    expect(deferred).toBe(true);
    const [row] = await db.$client.unsafe<
      { attempts: number; claimed_by: string | null; last_error: string }[]
    >(`SELECT attempts, claimed_by, last_error FROM work_items WHERE key = 'hop-exec-1'`);
    expect(row?.attempts).toBe(0);
    expect(row?.claimed_by).toBeNull();
    expect(row?.last_error).toBe("execution_running");
  });

  test("sweep delivers forward hop, enqueues relay, and blocks recursion on relay/notice hops", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const deliveredPrompts: { to: string; answerIn?: string }[] = [];

    const delivery: HandoffDelivery = {
      deliver: async ({ work }) => {
        deliveredPrompts.push({ to: work.toBotId, answerIn: work.answerIn });
        return { answer: work.answerIn ? "Relayed to user" : "All green" };
      },
    };
    const runner = createHandoffRunner({
      queue,
      delivery,
      owner: "pod-1",
      sign: (work, claim) =>
        signHandoffDeliveryRun(work, ENCRYPTION_KEY, undefined, claim),
      auditStore: audit.store,
    });

    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-fwd-1",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });

    const firstSweep = await runner.sweep();
    expect(firstSweep.delivered).toEqual(["bot-worker"]);

    // Relay item should now be queued under relay:hop-fwd-1 with answerIn set
    const relayRows = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >(`SELECT key, payload FROM work_items WHERE key = 'relay:hop-fwd-1'`);
    expect(relayRows).toHaveLength(1);
    expect(relayRows[0]?.payload.toBotId).toBe("bot-ask");
    expect(relayRows[0]?.payload.answerIn).toBe("thread-ask");

    // Second sweep runs relay and MUST NOT enqueue another relay
    const secondSweep = await runner.sweep();
    expect(secondSweep.delivered).toEqual(["bot-ask"]);
    const allKeys = await db.$client.unsafe<{ key: string }[]>(
      `SELECT key FROM work_items ORDER BY key`,
    );
    expect(allKeys.map((r) => r.key)).toEqual(["hop-fwd-1", "relay:hop-fwd-1"]);
  });

  test("sweep handles ThreadBusyError 5s retry, terminal maxAttempts notice, and immediate refusal termination", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    let mode: "busy" | "fail" | "review" | "cap" = "busy";

    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          if (mode === "busy") throw new ThreadBusyError("busy right now");
          if (mode === "review")
            throw new BackgroundTurnNeedsReview("needs manual review");
          if (mode === "cap")
            throw new CapabilityRefusedError("model allowlist denied");
          throw new Error("upstream 503");
        },
      },
      owner: "pod-1",
      sign: (work, claim) =>
        signHandoffDeliveryRun(work, ENCRYPTION_KEY, undefined, claim),
      auditStore: audit.store,
      maxAttempts: 2,
    });

    // 1. ThreadBusyError on attempt 1 schedules ~5s backoff (well under 60s)
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-busy",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });
    const busyReport = await runner.sweep();
    expect(busyReport.skipped).toHaveLength(1);
    const [busyRow] = await db.$client.unsafe<{ delay_sec: number }[]>(
      `SELECT EXTRACT(EPOCH FROM (run_at - now()))::float AS delay_sec FROM work_items WHERE key = 'hop-busy'`,
    );
    expect(busyRow?.delay_sec).toBeGreaterThan(0);
    expect(busyRow?.delay_sec).toBeLessThan(15);

    // 2. Attempt 2 reaches maxAttempts -> enqueues notice:hop-busy
    mode = "fail";
    await db.$client.unsafe(
      `UPDATE work_items SET run_at = now() - interval '1 second' WHERE key = 'hop-busy'`,
    );
    await runner.sweep();
    const noticeRows = await db.$client.unsafe<
      { key: string; payload: HandoffWork }[]
    >(`SELECT key, payload FROM work_items WHERE key = 'notice:hop-busy'`);
    expect(noticeRows).toHaveLength(1);
    expect(noticeRows[0]?.payload.answerIn).toBe("thread-ask");

    // Failing notice itself MUST NOT enqueue notice:notice:hop-busy
    await runner.sweep();
    await db.$client.unsafe(
      `UPDATE work_items SET run_at = now() - interval '1 second' WHERE key = 'notice:hop-busy'`,
    );
    await runner.sweep();
    const nestedNotices = await db.$client.unsafe<{ key: string }[]>(
      `SELECT key FROM work_items WHERE key LIKE 'notice:notice:%'`,
    );
    expect(nestedNotices).toHaveLength(0);

    // 3. BackgroundTurnNeedsReview & CapabilityRefusedError finish immediately and queue notice
    mode = "review";
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-review",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });
    await runner.sweep();
    const [revRow] = await db.$client.unsafe<
      { finished_at: Date | null }[]
    >(`SELECT finished_at FROM work_items WHERE key = 'hop-review'`);
    expect(revRow?.finished_at).not.toBeNull();

    mode = "cap";
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-cap",
      payload: sampleWork() as unknown as Record<string, unknown>,
    });
    await runner.sweep();
    const [capRow] = await db.$client.unsafe<
      { finished_at: Date | null }[]
    >(`SELECT finished_at FROM work_items WHERE key = 'hop-cap'`);
    expect(capRow?.finished_at).not.toBeNull();
    const capNotice = await db.$client.unsafe<{ key: string }[]>(
      `SELECT key FROM work_items WHERE key IN ('notice:hop-review', 'notice:hop-cap')`,
    );
    expect(capNotice).toHaveLength(2);
  });

  test("sweep renews leases for slow batches, detects lost lease, and reap purges old rows", async () => {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    let deliverCount = 0;

    // Heartbeat keeps tail item alive past short leaseMs
    const slowRunner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          deliverCount += 1;
          await new Promise((r) => setTimeout(r, 120));
          return { answer: null };
        },
      },
      owner: "pod-slow",
      sign: (work, claim) =>
        signHandoffDeliveryRun(work, ENCRYPTION_KEY, undefined, claim),
      auditStore: audit.store,
      leaseMs: 400,
      renewEveryMs: 40,
    });

    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-batch-1",
      payload: sampleWork({ task: "first" }) as unknown as Record<
        string,
        unknown
      >,
    });
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-batch-2",
      payload: sampleWork({ task: "second" }) as unknown as Record<
        string,
        unknown
      >,
    });

    const batchReport = await slowRunner.sweep();
    expect(deliverCount).toBe(2);
    expect(batchReport.delivered).toHaveLength(2);

    // Lost lease mid-delivery reports skipped instead of delivered
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-stolen",
      payload: sampleWork({ task: "stolen" }) as unknown as Record<
        string,
        unknown
      >,
    });
    const stolenRunner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => {
          await db.$client.unsafe(
            `UPDATE work_items SET claimed_by = 'pod-thief' WHERE key = 'hop-stolen'`,
          );
          return { answer: null };
        },
      },
      owner: "pod-victim",
      sign: (work, claim) =>
        signHandoffDeliveryRun(work, ENCRYPTION_KEY, undefined, claim),
      auditStore: audit.store,
    });
    const stolenReport = await stolenRunner.sweep();
    expect(stolenReport.delivered).toEqual([]);
    expect(stolenReport.skipped[0]?.reason).toContain("lease had gone elsewhere");

    // Reap purges finished rows older than 24h
    await db.$client.unsafe(
      `UPDATE work_items SET finished_at = now() - interval '48 hours' WHERE key IN ('hop-batch-1', 'hop-batch-2')`,
    );
    const reaped = await slowRunner.reap();
    expect(reaped).toBe(2);
  });
});

describe("handoff-delivery", () => {
  afterAll(() => {
    configureBotLifecycle({ database: undefined as unknown as Database });
  });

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
    const released: { threadId: string; runId: string }[] = [];
    const acquired: { threadId: string; runId: string }[] = [];
    const lock: ThreadLock = {
      acquire: async (input) => {
        acquired.push({ threadId: input.threadId, runId: input.runId });
        return acquiredRunId ? { runId: acquiredRunId } : null;
      },
      renew: async () => {},
      release: async (input) => {
        released.push(input);
      },
    };
    return { lock, acquired, released };
  }

  test("filters tool/empty messages, slices relay history to 6, sets busy only on forward leg, and releases lock", async () => {
    const busyCalls: { threadId: string; busy: boolean }[] = [];
    const announced: { threadId: string; text: string }[] = [];
    let lastAgentMessages: unknown[] = [];
    const { lock, released } = makeLock("run-plat-1");

    const runner: ThreadRunner = {
      run: ({ agent, input }) =>
        new Observable<BaseEvent>((subscriber) => {
          lastAgentMessages = (
            agent as unknown as { getMessages: () => unknown[] }
          ).getMessages();
          (
            agent as unknown as {
              runAgent: (i: unknown, c?: unknown) => void;
            }
          ).runAgent(input);
          subscriber.complete();
        }),
    };

    const fullHistory = [
      { id: "1", role: "user", content: "m1" },
      { id: "2", role: "tool", content: "tool-result-must-drop" },
      { id: "3", role: "assistant", content: "" }, // empty tool-call-only assistant message
      { id: "4", role: "assistant", content: "a1" },
      { id: "5", role: "user", content: "m2" },
      { id: "6", role: "assistant", content: "a2" },
      { id: "7", role: "user", content: "m3" },
      { id: "8", role: "assistant", content: "a3" },
      { id: "9", role: "user", content: "m4" },
      { id: "10", role: "assistant", content: "a4" },
    ];

    const delivery = createHandoffDelivery({
      agentFor: async () =>
        makeFakeAgent((_input, onEvent) => {
          onEvent?.({ event: { type: "TEXT_MESSAGE_START" } });
          onEvent?.({ event: { type: "TEXT_MESSAGE_CONTENT", delta: "Hello " } });
          onEvent?.({ event: { type: "TEXT_MESSAGE_CONTENT", delta: "world" } });
          onEvent?.({ event: { type: "TEXT_MESSAGE_END" } });
        }),
      history: async () => fullHistory,
      runner,
      lock,
      mintThreadId: () => "scratch-thread-1",
      newRunId: () => "local-run-1",
      setBusy: async (call) => {
        busyCalls.push(call);
      },
      announce: async ({ threadId, text }) => {
        announced.push({ threadId, text });
      },
    });

    // Forward hop: gets all 8 conversation messages + 1 prompt = 9, lights asking channel
    const fwd = await delivery.deliver({
      work: sampleWork(),
      message: "Forward prompt",
      shown: "Short shown",
      assertion: mintRunAssertion(
        {
          botId: "bot-worker",
          actorId: "user-1",
          runId: "local-run-1",
          threadId: "thread-ask",
        },
        ENCRYPTION_KEY,
      ),
    });
    expect(fwd.answer).toBe("Hello world");
    expect(lastAgentMessages).toHaveLength(9);
    expect(
      lastAgentMessages.some((m) => (m as { role?: string }).role === "tool"),
    ).toBe(false);
    expect(busyCalls).toEqual([
      { threadId: "thread-ask", busy: true },
      { threadId: "thread-ask", busy: false },
    ]);
    expect(announced).toEqual([
      { threadId: "scratch-thread-1", text: "Hello world" },
    ]);
    expect(released).toEqual([
      { threadId: "scratch-thread-1", runId: "run-plat-1" },
    ]);

    // Backwards relay hop (answerIn set): slices history to last 6 + 1 prompt = 7, does NOT call setBusy
    busyCalls.length = 0;
    const back = await delivery.deliver({
      work: sampleWork({ answerIn: "thread-ask" }),
      message: "Relay prompt",
      assertion: "signed",
    });
    expect(back.answer).toBe("Hello world");
    expect(lastAgentMessages).toHaveLength(7);
    expect(busyCalls).toEqual([]);
  });

  test("rejects with ThreadBusyError when lock unavailable, on RUN_ERROR, and cancels on deadline timeout", async () => {
    // 1. ThreadBusyError when lock.acquire returns null
    const busyLock = makeLock(null);
    const busyDelivery = createHandoffDelivery({
      agentFor: async () => makeFakeAgent(() => {}),
      history: async () => [],
      runner: { run: () => new Observable((s) => s.complete()) },
      lock: busyLock.lock,
      mintThreadId: () => "t-1",
      newRunId: () => "r-1",
    });
    await expect(
      busyDelivery.deliver({
        work: sampleWork(),
        message: "hi",
        assertion: "a",
      }),
    ).rejects.toBeInstanceOf(ThreadBusyError);

    // 2. RUN_ERROR rejects and still releases lock without announcing
    const errLock = makeLock("run-err-1");
    let announcedErr = false;
    const errDelivery = createHandoffDelivery({
      agentFor: async () => makeFakeAgent(() => {}),
      history: async () => [],
      runner: {
        run: () =>
          new Observable<BaseEvent>((subscriber) => {
            subscriber.next({
              type: "RUN_ERROR",
              message: "model crashed",
            } as unknown as BaseEvent);
            subscriber.complete();
          }),
      },
      lock: errLock.lock,
      mintThreadId: () => "t-err",
      newRunId: () => "r-err",
      announce: async () => {
        announcedErr = true;
      },
    });
    await expect(
      errDelivery.deliver({
        work: sampleWork(),
        message: "hi",
        assertion: "a",
      }),
    ).rejects.toThrow(/model crashed/);
    expect(announcedErr).toBe(false);
    expect(errLock.released).toEqual([
      { threadId: "t-err", runId: "run-err-1" },
    ]);

    // 3. Deadline timeout invokes runner.stop, unsubscribes, releases lock, and rejects
    const timeoutLock = makeLock("run-to-1");
    const subject = new Subject<BaseEvent>();
    let stopCalled = false;
    const timeoutDelivery = createHandoffDelivery({
      agentFor: async () => makeFakeAgent(() => {}),
      history: async () => [],
      runner: {
        run: () => subject.asObservable(),
        stop: async () => {
          stopCalled = true;
        },
      },
      lock: timeoutLock.lock,
      mintThreadId: () => "t-to",
      newRunId: () => "r-to",
      deadlineMs: 60,
    });
    await expect(
      timeoutDelivery.deliver({
        work: sampleWork(),
        message: "hi",
        assertion: "a",
      }),
    ).rejects.toThrow(/did not finish within/);
    expect(stopCalled).toBe(true);
    expect(timeoutLock.released).toEqual([
      { threadId: "t-to", runId: "run-to-1" },
    ]);
  });
});
