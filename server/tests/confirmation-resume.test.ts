import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { EMPTY, type Observable } from "rxjs";
import { DshRuntimeAgent } from "../src/agents/dsh-runtime";
import { CHISABOT_WAITING_METADATA } from "../src/approvals/native-context";
import type { ApprovalContinuation } from "../src/approvals/types";
import { PERSON_INITIATOR } from "../src/audit";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import type { Confirmations } from "../src/confirmations/service";
import { createConversationBindings } from "../src/conversations/bindings";
import { reportCapacityState } from "../src/conversations/capacity";
import { createConfirmationResumer } from "../src/conversations/confirmation-resume";
import {
  ContinuationCancelled,
  ContinuationDeferred,
} from "../src/conversations/continuation-work";
import { createDshRunJournal } from "../src/conversations/run-journal";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import type { LocalConversationBackend } from "../src/local-conversations";
import type { TurnRunner } from "../src/turns/types";

const OWNER_ID = "user-confirm-resume";
const AGENT_ID = "bot-confirm-resume";

type ResumeResult = Awaited<ReturnType<DshRuntimeAgent["resumeConfirmation"]>>;

class FakeDshRuntimeAgent extends DshRuntimeAgent {
  constructor(
    private readonly handler: (input: {
      ownerUserId: string;
      requestId: string;
      approved: boolean;
      snapshot: ApprovalContinuation;
      signal: AbortSignal;
    }) => Promise<ResumeResult>,
  ) {
    super({
      botId: AGENT_ID,
    } as ConstructorParameters<typeof DshRuntimeAgent>[0]);
  }

  override async resumeConfirmation(input: {
    ownerUserId: string;
    requestId: string;
    approved: boolean;
    snapshot: ApprovalContinuation;
    signal: AbortSignal;
  }): Promise<ResumeResult> {
    return this.handler(input);
  }
}

class NonDshAgent extends AbstractAgent {
  constructor() {
    super({ agentId: AGENT_ID });
  }
  override clone(): NonDshAgent {
    return new NonDshAgent();
  }
  run(_input: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }
}

function makeSnapshot(
  threadId: string,
  runId: string,
  overrides?: Partial<ApprovalContinuation>,
): ApprovalContinuation {
  return {
    runId,
    threadId,
    toolCallId: `call-${runId}`,
    toolName: "shell_exec",
    args: { cmd: "echo ok" },
    messages: [
      {
        id: `msg-${runId}`,
        role: "user",
        content: "please run",
      } as Message,
    ],
    state: {},
    context: [],
    forwardedProps: { chisabotRun: "old-signed-assertion" },
    initiator: PERSON_INITIATOR,
    ...overrides,
  };
}

type DurableDecisionValue = Awaited<
  ReturnType<Confirmations["durableDecision"]>
>;

function makeConfirmationsDouble(
  decision: DurableDecisionValue,
): Confirmations {
  return {
    durableDecision: async () => decision,
  } as unknown as Confirmations;
}

function makeBackendDouble(options?: {
  activeThreads?: Set<string>;
  onAcquire?: () => Promise<void>;
}) {
  const activeThreads = options?.activeThreads ?? new Set<string>();
  const acquired: Array<{
    threadId: string;
    runId: string;
    ttlSeconds: number;
  }> = [];
  const renewed: Array<{
    threadId: string;
    runId: string;
    ttlSeconds: number;
  }> = [];
  const released: Array<{ threadId: string; runId: string }> = [];

  const backend = {
    control: {
      isActive: (threadId: string) => activeThreads.has(threadId),
    },
    leases: {
      acquire: async (input: {
        threadId: string;
        runId: string;
        ttlSeconds: number;
      }) => {
        if (options?.onAcquire) await options.onAcquire();
        acquired.push({
          threadId: input.threadId,
          runId: input.runId,
          ttlSeconds: input.ttlSeconds,
        });
      },
      renew: async (input: {
        threadId: string;
        runId: string;
        ttlSeconds: number;
      }) => {
        renewed.push({
          threadId: input.threadId,
          runId: input.runId,
          ttlSeconds: input.ttlSeconds,
        });
      },
      release: async (input: { threadId: string; runId: string }) => {
        released.push({ threadId: input.threadId, runId: input.runId });
      },
    },
  } as unknown as LocalConversationBackend;

  return { backend, acquired, renewed, released, activeThreads };
}

/**
 * Deterministic timer controller for the 1s heartbeat loop & 30s lease renewal
 * without performing real multi-second sleeps.
 */
function withDeterministicHeartbeat<T>(
  fn: (clock: {
    now: () => number;
    advanceMs: (ms: number) => void;
    tickHeartbeat: () => Promise<void>;
    activeIntervals: () => number;
    clearedCount: () => number;
  }) => Promise<T>,
): Promise<T> {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realDateNow = Date.now;

  let currentTime = 1_700_000_000_000;
  let nextHandleId = 1;
  let cleared = 0;
  const intervals = new Map<number, () => void>();

  Date.now = () => currentTime;
  globalThis.setInterval = ((cb: (...args: unknown[]) => void) => {
    const id = nextHandleId++;
    intervals.set(id, () => cb());
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    const numId = id as unknown as number;
    if (intervals.delete(numId)) {
      cleared += 1;
    }
  }) as typeof clearInterval;

  return fn({
    now: () => currentTime,
    advanceMs: (ms: number) => {
      currentTime += ms;
    },
    tickHeartbeat: async () => {
      for (const cb of [...intervals.values()]) {
        cb();
      }
      // Allow the async IIFE inside the heartbeat callback to settle
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    activeIntervals: () => intervals.size,
    clearedCount: () => cleared,
  }).finally(() => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    Date.now = realDateNow;
  });
}

describe("createConfirmationResumer PGlite integration", () => {
  let closeDb: () => Promise<void>;
  let database: Database;
  let journal: ReturnType<typeof createDshRunJournal>;
  let bindings: ReturnType<typeof createConversationBindings>;
  let seq = 0;

  const nextIds = () => {
    seq += 1;
    return {
      threadId: `thread-cr-${seq}`,
      runId: `run-cr-${seq}`,
      requestId: `req-cr-${seq}`,
    };
  };

  async function ensureLocalThread(threadId: string) {
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id)
       VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      [threadId, OWNER_ID, AGENT_ID],
    );
  }

  async function seedDshRun(
    threadId: string,
    runId: string,
    status:
      | "admitting"
      | "observing"
      | "projecting"
      | "waiting"
      | "settled" = "waiting",
  ) {
    await ensureLocalThread(threadId);
    const binding = await bindings.getOrCreate({
      threadId,
      ownerUserId: OWNER_ID,
      botId: AGENT_ID,
      runtimeId: "dsh:local",
      revision: 1,
    });
    await journal.accept({
      thread_id: threadId,
      run_id: runId,
      owner_user_id: OWNER_ID,
      bot_id: AGENT_ID,
      session_id: binding.sessionId,
      binding_revision: binding.revision,
      generation: "gen-1",
      baseline: 0,
      input: {
        threadId,
        runId,
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      initiator: PERSON_INITIATOR,
      request_id: `req-seed-${runId}`,
    });
    if (status !== "admitting") {
      await journal.status(threadId, runId, status);
    }
    return binding;
  }

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    database = handle.db;
    closeDb = () => handle.close();
    await ensureAllRuntimeTables(database.$client);
    journal = createDshRunJournal(database);
    bindings = createConversationBindings(database);
  });

  afterAll(async () => {
    await closeDb();
  });

  test("returns immediately when durableDecision is null", async () => {
    const { threadId, requestId } = nextIds();
    const { backend, acquired } = makeBackendDouble();
    let builtAgent = false;
    let ranTurn = false;

    const resume = createConfirmationResumer({
      database,
      backend,
      confirmations: makeConfirmationsDouble(null),
      buildAgentFor: async () => {
        builtAgent = true;
        return new FakeDshRuntimeAgent(
          async () => ({ content: "ok" }) as ResumeResult,
        );
      },
      runTurn: (async () => {
        ranTurn = true;
      }) as unknown as TurnRunner,
    });

    await resume(OWNER_ID, requestId);
    expect(builtAgent).toBe(false);
    expect(ranTurn).toBe(false);
    expect(acquired).toHaveLength(0);
    expect(threadId).toBeTruthy();
  });

  test("short-circuits idempotently via existingContinuation for accepted, queued, terminal, and running states", async () => {
    // 1. Existing durable DSH continuation run -> accepted -> calls onAdmitted and skips execution
    const ids1 = nextIds();
    const contRunId1 = `confirmation:${ids1.requestId}`;
    await seedDshRun(ids1.threadId, contRunId1, "settled");
    const snap1 = makeSnapshot(ids1.threadId, ids1.runId);
    const { backend: backend1 } = makeBackendDouble();
    let admitted1 = false;
    let agentBuilt1 = false;
    const resume1 = createConfirmationResumer({
      database,
      backend: backend1,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids1.requestId,
        approved: true,
        snapshot: snap1,
      }),
      buildAgentFor: async () => {
        agentBuilt1 = true;
        return new FakeDshRuntimeAgent(
          async () => ({ content: "ok" }) as ResumeResult,
        );
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await resume1(OWNER_ID, ids1.requestId, () => {
      admitted1 = true;
    });
    expect(admitted1).toBe(true);
    expect(agentBuilt1).toBe(false);

    // 2. Existing queued local run (capacity_wait with execution.input) -> accepted
    const ids2 = nextIds();
    const contRunId2 = `confirmation:${ids2.requestId}`;
    await ensureLocalThread(ids2.threadId);
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_runs(thread_id,run_id,status,execution)
       VALUES($1,$2,'capacity_wait',$3::text::jsonb)`,
      [
        ids2.threadId,
        contRunId2,
        JSON.stringify({ input: { threadId: ids2.threadId } }),
      ],
    );
    let admitted2 = false;
    const resume2 = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids2.requestId,
        approved: true,
        snapshot: makeSnapshot(ids2.threadId, ids2.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await resume2(OWNER_ID, ids2.requestId, () => {
      admitted2 = true;
    });
    expect(admitted2).toBe(true);

    // 3. Existing terminal local run -> terminal -> does NOT call onAdmitted, skips execution
    const ids3 = nextIds();
    const contRunId3 = `confirmation:${ids3.requestId}`;
    await ensureLocalThread(ids3.threadId);
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_runs(thread_id,run_id,status)
       VALUES($1,$2,'finished')`,
      [ids3.threadId, contRunId3],
    );
    let admitted3 = false;
    const resume3 = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids3.requestId,
        approved: true,
        snapshot: makeSnapshot(ids3.threadId, ids3.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await resume3(OWNER_ID, ids3.requestId, () => {
      admitted3 = true;
    });
    expect(admitted3).toBe(false);

    // 4. Local run in 'running' (not yet durable in dsh_runs) -> ContinuationDeferred
    const ids4 = nextIds();
    const contRunId4 = `confirmation:${ids4.requestId}`;
    await ensureLocalThread(ids4.threadId);
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_runs(thread_id,run_id,status)
       VALUES($1,$2,'running')`,
      [ids4.threadId, contRunId4],
    );
    const resume4 = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids4.requestId,
        approved: true,
        snapshot: makeSnapshot(ids4.threadId, ids4.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(resume4(OWNER_ID, ids4.requestId)).rejects.toBeInstanceOf(
      ContinuationDeferred,
    );
  });

  test("enforces continuationRefusal for stopped runs and edited conversations", async () => {
    // 1. Stopped run
    const stoppedIds = nextIds();
    await seedDshRun(stoppedIds.threadId, stoppedIds.runId, "waiting");
    await journal.stop(stoppedIds.threadId, stoppedIds.runId);
    const stoppedSnap = makeSnapshot(stoppedIds.threadId, stoppedIds.runId);
    const stoppedResumer = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: stoppedIds.requestId,
        approved: true,
        snapshot: stoppedSnap,
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent on stopped run");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });

    // With onAdmitted -> throws ContinuationCancelled
    await expect(
      stoppedResumer(OWNER_ID, stoppedIds.requestId, () => {}),
    ).rejects.toBeInstanceOf(ContinuationCancelled);
    // Without onAdmitted -> returns quietly
    await expect(
      stoppedResumer(OWNER_ID, stoppedIds.requestId),
    ).resolves.toBeUndefined();

    // 2. Edited conversation (binding rotated / deactivated)
    const editedIds = nextIds();
    await seedDshRun(editedIds.threadId, editedIds.runId, "waiting");
    await database.$client.unsafe(
      "UPDATE chisabot_runtime_bindings SET active = false WHERE thread_id = $1",
      [editedIds.threadId],
    );
    const editedResumer = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: editedIds.requestId,
        approved: true,
        snapshot: makeSnapshot(editedIds.threadId, editedIds.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent on edited run");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });

    await expect(
      editedResumer(OWNER_ID, editedIds.requestId, () => {}),
    ).rejects.toThrow("已被编辑");
    await expect(
      editedResumer(OWNER_ID, editedIds.requestId),
    ).resolves.toBeUndefined();
  });

  test("throws ContinuationDeferred when thread is active in memory, locked in DB, active in DSH, or waiting for capacity", async () => {
    // 1. backend.control.isActive(threadId) === true
    const ids1 = nextIds();
    const { backend: activeBackend } = makeBackendDouble({
      activeThreads: new Set([ids1.threadId]),
    });
    const resume1 = createConfirmationResumer({
      database,
      backend: activeBackend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids1.requestId,
        approved: true,
        snapshot: makeSnapshot(ids1.threadId, ids1.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(resume1(OWNER_ID, ids1.requestId)).rejects.toBeInstanceOf(
      ContinuationDeferred,
    );

    // 2. Active lease in chisabot_local_threads
    const ids2 = nextIds();
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,run_id,lock_expires_at)
       VALUES($1,$2,$3,$4,now() + interval '60 seconds')`,
      [ids2.threadId, OWNER_ID, AGENT_ID, "other-active-run"],
    );
    const resume2 = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids2.requestId,
        approved: true,
        snapshot: makeSnapshot(ids2.threadId, ids2.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(resume2(OWNER_ID, ids2.requestId)).rejects.toBeInstanceOf(
      ContinuationDeferred,
    );

    // 3. Active DSH run in observing state
    const ids3 = nextIds();
    await seedDshRun(ids3.threadId, "other-dsh-run", "observing");
    const resume3 = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids3.requestId,
        approved: true,
        snapshot: makeSnapshot(ids3.threadId, ids3.runId),
      }),
      buildAgentFor: async () => {
        throw new Error("should not build agent");
      },
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(resume3(OWNER_ID, ids3.requestId)).rejects.toBeInstanceOf(
      ContinuationDeferred,
    );

    // 4. Capacity feedback reports "waiting" when onAdmitted is supplied
    const ids4 = nextIds();
    await seedDshRun(ids4.threadId, ids4.runId, "waiting");
    const { backend: waitingBackend } = makeBackendDouble({
      onAcquire: async () => {
        reportCapacityState("waiting");
      },
    });
    const resume4 = createConfirmationResumer({
      database,
      backend: waitingBackend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids4.requestId,
        approved: true,
        snapshot: makeSnapshot(ids4.threadId, ids4.runId),
      }),
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(
          async () => ({ content: "ok" }) as ResumeResult,
        ),
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(
      resume4(OWNER_ID, ids4.requestId, () => {}),
    ).rejects.toBeInstanceOf(ContinuationDeferred);
  });

  test("propagates refreshRunAssertion to agent and runTurn, and rejects non-DSH agents", async () => {
    const ids = nextIds();
    await seedDshRun(ids.threadId, ids.runId, "waiting");

    // Non-DSH agent rejected
    const nonDshResumer = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids.requestId,
        approved: true,
        snapshot: makeSnapshot(ids.threadId, ids.runId),
      }),
      buildAgentFor: async () => new NonDshAgent(),
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(nonDshResumer(OWNER_ID, ids.requestId)).rejects.toThrow(
      "DSH execution owner",
    );

    // Valid DSH agent receives refreshed chisabotRun assertion and forwards receipt to runTurn
    const ids2 = nextIds();
    await seedDshRun(ids2.threadId, ids2.runId, "waiting");
    let seenAgentAssertion: unknown;
    let seenTurnInput: Record<string, unknown> | undefined;
    const { backend, acquired, released } = makeBackendDouble();

    const resume = createConfirmationResumer({
      database,
      backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids2.requestId,
        approved: true,
        snapshot: makeSnapshot(ids2.threadId, ids2.runId),
      }),
      refreshRunAssertion: (signed, owner, agent) => {
        expect(signed).toBe("old-signed-assertion");
        expect(owner).toBe(OWNER_ID);
        expect(agent).toBe(AGENT_ID);
        return "fresh-signed-assertion";
      },
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(async (input) => {
          seenAgentAssertion = (
            input.snapshot.forwardedProps as Record<string, unknown>
          )?.chisabotRun;
          return { content: "tool executed once" } as ResumeResult;
        }),
      runTurn: (async (turnInput: Record<string, unknown>) => {
        seenTurnInput = turnInput;
      }) as unknown as TurnRunner,
    });

    await resume(OWNER_ID, ids2.requestId);
    expect(seenAgentAssertion).toBe("fresh-signed-assertion");
    expect(acquired).toEqual([
      { threadId: ids2.threadId, runId: ids2.runId, ttlSeconds: 120 },
    ]);
    expect(released).toEqual([{ threadId: ids2.threadId, runId: ids2.runId }]);
    expect(seenTurnInput?.runId).toBe(`confirmation:${ids2.requestId}`);
    const cont = seenTurnInput?.continuation as {
      snapshot: ApprovalContinuation;
      messageId: string;
      result: { content: string };
    };
    expect(cont.messageId).toBe(`confirmation:${ids2.requestId}:result`);
    expect(cont.result.content).toBe("tool executed once");
    expect(
      (cont.snapshot.forwardedProps as Record<string, unknown>)?.chisabotRun,
    ).toBe("fresh-signed-assertion");
  });

  test("deterministic heartbeat renews lease at +30s, aborts promptly on stop request, and always releases lease in finally", async () => {
    await withDeterministicHeartbeat(async (clock) => {
      const ids = nextIds();
      await seedDshRun(ids.threadId, ids.runId, "waiting");
      const { backend, renewed, released } = makeBackendDouble();

      let resolveTool!: () => void;
      let capturedSignal!: AbortSignal;
      let turnCalled = false;

      const resume = createConfirmationResumer({
        database,
        backend,
        confirmations: makeConfirmationsDouble({
          ownerUserId: OWNER_ID,
          agentId: AGENT_ID,
          requestId: ids.requestId,
          approved: true,
          snapshot: makeSnapshot(ids.threadId, ids.runId),
        }),
        buildAgentFor: async () =>
          new FakeDshRuntimeAgent(async (input) => {
            capturedSignal = input.signal;
            await new Promise<void>((resolve) => {
              resolveTool = resolve;
            });
            return { content: "finished" } as ResumeResult;
          }),
        runTurn: (async () => {
          turnCalled = true;
        }) as unknown as TurnRunner,
      });

      const pending = resume(OWNER_ID, ids.requestId, () => {});
      // Let resume reach agent.resumeConfirmation
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(clock.activeIntervals()).toBe(1);
      expect(capturedSignal.aborted).toBe(false);

      // Tick at +1s: no renewal yet (<30s), not aborted
      clock.advanceMs(1_000);
      await clock.tickHeartbeat();
      expect(renewed).toHaveLength(0);
      expect(capturedSignal.aborted).toBe(false);

      // Tick at +30s: lease renewed with ttlSeconds: 120
      clock.advanceMs(30_000);
      await clock.tickHeartbeat();
      expect(renewed).toEqual([
        { threadId: ids.threadId, runId: ids.runId, ttlSeconds: 120 },
      ]);

      // Tick at +10s: still <30s since last renewal -> no second renewal yet
      clock.advanceMs(10_000);
      await clock.tickHeartbeat();
      expect(renewed).toHaveLength(1);

      // Stop requested mid-execution -> next 1s heartbeat aborts signal promptly
      await journal.stop(ids.threadId, ids.runId);
      clock.advanceMs(1_000);
      await clock.tickHeartbeat();
      expect(capturedSignal.aborted).toBe(true);
      expect(capturedSignal.reason).toBeInstanceOf(Error);

      // Resolve tool -> afterEffectRefusal throws ContinuationCancelled (with onAdmitted), skips runTurn, clears interval & releases lease
      resolveTool();
      await expect(pending).rejects.toBeInstanceOf(ContinuationCancelled);
      expect(turnCalled).toBe(false);
      expect(clock.activeIntervals()).toBe(0);
      expect(clock.clearedCount()).toBe(1);
      expect(released).toEqual([{ threadId: ids.threadId, runId: ids.runId }]);
    });

    // Also verify lease release & interval cleanup when resumeConfirmation throws an unexpected error
    await withDeterministicHeartbeat(async (clock) => {
      const ids = nextIds();
      await seedDshRun(ids.threadId, ids.runId, "waiting");
      const { backend, released } = makeBackendDouble();

      const resume = createConfirmationResumer({
        database,
        backend,
        confirmations: makeConfirmationsDouble({
          ownerUserId: OWNER_ID,
          agentId: AGENT_ID,
          requestId: ids.requestId,
          approved: true,
          snapshot: makeSnapshot(ids.threadId, ids.runId),
        }),
        buildAgentFor: async () =>
          new FakeDshRuntimeAgent(async () => {
            throw new Error("boom during tool replay");
          }),
        runTurn: (async () => {}) as unknown as TurnRunner,
      });

      await expect(resume(OWNER_ID, ids.requestId)).rejects.toThrow(
        "boom during tool replay",
      );
      expect(clock.activeIntervals()).toBe(0);
      expect(clock.clearedCount()).toBe(1);
      expect(released).toEqual([{ threadId: ids.threadId, runId: ids.runId }]);
    });
  });

  test("persists waiting status and RUN_FINISHED interrupt event transactionally on HeadlessToolSuspension(operation_unknown)", async () => {
    const ids = nextIds();
    await seedDshRun(ids.threadId, ids.runId, "settled");
    const { backend, released } = makeBackendDouble();
    let runTurnCalled = false;

    const resume = createConfirmationResumer({
      database,
      backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids.requestId,
        approved: true,
        snapshot: makeSnapshot(ids.threadId, ids.runId),
      }),
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(async () => {
          throw new HeadlessToolSuspension("外部操作结果未知，请确认", {
            kind: "operation_unknown",
            requestId: ids.requestId,
            operationId: "op-42",
          });
        }),
      runTurn: (async () => {
        runTurnCalled = true;
      }) as unknown as TurnRunner,
    });

    await expect(resume(OWNER_ID, ids.requestId)).resolves.toBeUndefined();
    expect(runTurnCalled).toBe(false);
    expect(released).toEqual([{ threadId: ids.threadId, runId: ids.runId }]);

    const [runRow] = await database.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
      [ids.threadId, ids.runId],
    );
    expect(runRow?.status).toBe("waiting");

    const events = await database.$client.unsafe<
      {
        event: {
          type: string;
          outcome: {
            type: string;
            interrupts: Array<{
              id: string;
              reason: string;
              message: string;
              metadata: Record<string, unknown>;
            }>;
          };
        };
      }[]
    >(
      "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 ORDER BY sequence",
      [ids.threadId, ids.runId],
    );
    expect(events).toHaveLength(1);
    const ev = events[0]?.event;
    expect(ev?.type).toBe("RUN_FINISHED");
    expect(ev?.outcome.type).toBe("interrupt");
    expect(ev?.outcome.interrupts[0]?.id).toBe(`call-${ids.runId}`);
    expect(ev?.outcome.interrupts[0]?.reason).toBe("human_input");
    expect(ev?.outcome.interrupts[0]?.message).toBe("外部操作结果未知，请确认");
    expect(
      ev?.outcome.interrupts[0]?.metadata[CHISABOT_WAITING_METADATA],
    ).toEqual({
      kind: "operation_unknown",
      requestId: ids.requestId,
      operationId: "op-42",
    });

    // When stop_requested is set mid-execution before HeadlessToolSuspension(operation_unknown),
    // the transactional WHERE ... AND NOT stop_requested guard prevents writing a waiting interrupt.
    const stoppedIds = nextIds();
    await seedDshRun(stoppedIds.threadId, stoppedIds.runId, "waiting");
    const stoppedResume = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: stoppedIds.requestId,
        approved: true,
        snapshot: makeSnapshot(stoppedIds.threadId, stoppedIds.runId),
      }),
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(async () => {
          await journal.stop(stoppedIds.threadId, stoppedIds.runId);
          throw new HeadlessToolSuspension("stopped before unknown", {
            kind: "operation_unknown",
            requestId: stoppedIds.requestId,
          });
        }),
      runTurn: (async () => {}) as unknown as TurnRunner,
    });
    await expect(
      stoppedResume(OWNER_ID, stoppedIds.requestId),
    ).resolves.toBeUndefined();
    const stoppedEvents = await database.$client.unsafe(
      "SELECT 1 FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2",
      [stoppedIds.threadId, stoppedIds.runId],
    );
    expect(stoppedEvents).toHaveLength(0);

    // Non-operation_unknown HeadlessToolSuspension returns quietly without writing local_events
    const otherIds = nextIds();
    await seedDshRun(otherIds.threadId, otherIds.runId, "waiting");
    const otherResume = createConfirmationResumer({
      database,
      backend: makeBackendDouble().backend,
      confirmations: makeConfirmationsDouble({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: otherIds.requestId,
        approved: true,
        snapshot: makeSnapshot(otherIds.threadId, otherIds.runId),
      }),
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(async () => {
          throw new HeadlessToolSuspension("chained approval", {
            kind: "confirmation",
            requestId: "next-req-1",
          });
        }),
      runTurn: (async () => {
        throw new Error("runTurn should not be called");
      }) as unknown as TurnRunner,
    });
    await expect(
      otherResume(OWNER_ID, otherIds.requestId),
    ).resolves.toBeUndefined();
    const otherEvents = await database.$client.unsafe(
      "SELECT 1 FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2",
      [otherIds.threadId, otherIds.runId],
    );
    expect(otherEvents).toHaveLength(0);
  });
});
