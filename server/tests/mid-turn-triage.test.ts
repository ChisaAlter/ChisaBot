import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Message } from "@ag-ui/client";
import fc from "fast-check";
import {
  classifyMidTurnTriageRule,
  createMidTurnTriageClassifier,
  deriveWorkerTitleFromMessage,
  evaluateMidTurnTriage,
  executeTriageOverride,
  normalizeExecutionPhase,
  resolveCommittedTriageContract,
  TRIAGE_OVERRIDE_WINDOW_MS,
  type TriageActiveController,
  TriageOverrideError,
  type TriageWorkerStarter,
} from "../src/conversations/mid-turn-triage";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { ThreadInbox } from "../src/thread-inbox";

const ACTOR_ID = "user-triage-test";
const AGENT_ID = "bot-triage-test";

function makeMessage(id: string, content: string): Message {
  return {
    id,
    role: "user",
    content,
  } as Message;
}

describe("mid-turn-triage pure rules, classifier budget, and committed contract", () => {
  test("normalizeExecutionPhase enforces conservative precedence", () => {
    expect(normalizeExecutionPhase()).toBe("boundary");
    expect(normalizeExecutionPhase({})).toBe("boundary");
    expect(
      normalizeExecutionPhase({
        waiting: true,
        hasWriteTool: true,
        hasReadTool: true,
        phase: "model_streaming",
      }),
    ).toBe("waiting_approval");
    expect(normalizeExecutionPhase({ phase: "waiting_approval" })).toBe(
      "waiting_approval",
    );
    expect(
      normalizeExecutionPhase({
        hasWriteTool: true,
        hasReadTool: true,
        phase: "model",
      }),
    ).toBe("write_tool");
    expect(normalizeExecutionPhase({ phase: "write_tool" })).toBe("write_tool");
    expect(normalizeExecutionPhase({ hasReadTool: true })).toBe("read_tool");
    expect(normalizeExecutionPhase({ phase: "read_tool" })).toBe("read_tool");
    // Unknown in-flight tools conservatively map to write_tool so we never steer-cut them.
    expect(normalizeExecutionPhase({ phase: "tools" })).toBe("write_tool");
    expect(normalizeExecutionPhase({ inFlightCount: 2 })).toBe("write_tool");
    expect(normalizeExecutionPhase({ phase: "model" })).toBe("model_streaming");
    expect(normalizeExecutionPhase({ phase: "model_streaming" })).toBe(
      "model_streaming",
    );
    expect(normalizeExecutionPhase({ phase: "idle" })).toBe("boundary");
  });

  test("classifyMidTurnTriageRule classifies internal, interrupt, revision, parallel, question, supplement, and ambiguous inputs", () => {
    expect(classifyMidTurnTriageRule("   ")).toEqual({
      status: "supplement",
      confidence: 1,
      reason: "internal_or_empty",
    });
    expect(classifyMidTurnTriageRule("⟦chisabot:internal⟧")).toEqual({
      status: "supplement",
      confidence: 1,
      reason: "internal_or_empty",
    });
    expect(classifyMidTurnTriageRule("停一下，别做了")).toEqual({
      status: "revision",
      confidence: 0.94,
      reason: "explicit_stop_or_cancel",
    });
    expect(classifyMidTurnTriageRule("改用 TypeScript 重写这部分")).toEqual({
      status: "revision",
      confidence: 0.9,
      reason: "explicit_revision",
    });
    expect(classifyMidTurnTriageRule("另外帮我查一下明天的天气")).toEqual({
      status: "parallel",
      confidence: 0.88,
      reason: "explicit_parallel",
    });
    expect(classifyMidTurnTriageRule("把日志也打出来？")).toEqual({
      status: "parallel",
      confidence: 0.68,
      reason: "question_possible_parallel",
    });
    expect(classifyMidTurnTriageRule("补充一下，输出用英文")).toEqual({
      status: "supplement",
      confidence: 0.86,
      reason: "explicit_supplement",
    });
    expect(classifyMidTurnTriageRule("顺着这个思路继续")).toEqual({
      status: "supplement",
      confidence: 0.56,
      reason: "ambiguous_mid_turn_message",
    });
  });

  test("evaluateMidTurnTriage gates side classifier by phase and confidence, and falls back deterministically on timeout or error", async () => {
    let classifierCalls = 0;
    const classifierSpy = async () => {
      classifierCalls += 1;
      return {
        status: "parallel" as const,
        confidence: 0.91,
        reason: "llm_parallel",
      };
    };

    // Skipped in model_streaming and read_tool (0ms extra latency)
    const streamingDecision = await evaluateMidTurnTriage({
      text: "顺着这个思路继续",
      phase: "model_streaming",
      classifier: classifierSpy,
    });
    expect(classifierCalls).toBe(0);
    expect(streamingDecision.canSteerCut).toBe(true);
    expect(streamingDecision.safeBoundaryRequired).toBe(false);
    expect(streamingDecision.lowConfidence).toBe(true);
    expect(streamingDecision.suggestedOverride).toBe("switch_to_parallel");

    const readToolDecision = await evaluateMidTurnTriage({
      text: "顺着这个思路继续",
      phase: "read_tool",
      classifier: classifierSpy,
    });
    expect(classifierCalls).toBe(0);
    expect(readToolDecision.canSteerCut).toBe(false);
    expect(readToolDecision.safeBoundaryRequired).toBe(false);

    // Skipped when rule already has high confidence in write_tool
    const highConfWrite = await evaluateMidTurnTriage({
      text: "另外帮我查一下今天的天气",
      phase: "write_tool",
      classifier: classifierSpy,
    });
    expect(classifierCalls).toBe(0);
    expect(highConfWrite.autoDelegateParallel).toBe(true);
    expect(highConfWrite.suggestedOverride).toBe("switch_to_revision");

    // Invoked in write_tool when rule is low confidence
    const classifiedWrite = await evaluateMidTurnTriage({
      text: "顺着这个思路继续",
      phase: "write_tool",
      activeToolNames: ["apply_patch"],
      classifier: classifierSpy,
    });
    expect(classifierCalls).toBe(1);
    expect(classifiedWrite.status).toBe("parallel");
    expect(classifiedWrite.confidence).toBe(0.91);
    expect(classifiedWrite.autoDelegateParallel).toBe(true);
    expect(classifiedWrite.suggestedOverride).toBe("switch_to_revision");
    expect(classifiedWrite.reason).toBe("llm_parallel");

    // Fast deterministic timeout fallback (budgetMs = 15ms) aborts signal and falls back to rule
    let observedAborted = false;
    let observedReason: unknown;
    const slowDecision = await evaluateMidTurnTriage({
      text: "顺着这个思路继续",
      phase: "waiting_approval",
      budgetMs: 15,
      classifier: async (_input, signal) => {
        await new Promise<void>((resolve) => {
          // Keep Bun's event loop alive: the production budget timer is unref'ed.
          const fallback = setTimeout(resolve, 200);
          signal.addEventListener(
            "abort",
            () => {
              observedAborted = true;
              observedReason = signal.reason;
              clearTimeout(fallback);
              resolve();
            },
            { once: true },
          );
        });
        return { status: "parallel", confidence: 0.99, reason: "too_late" };
      },
    });
    expect(observedAborted).toBe(true);
    expect(observedReason).toBeInstanceOf(Error);
    expect(slowDecision.status).toBe("supplement");
    expect(slowDecision.confidence).toBe(0.56);
    expect(slowDecision.reason).toBe("ambiguous_mid_turn_message");
    expect(slowDecision.safeBoundaryRequired).toBe(true);
    expect(slowDecision.autoDelegateParallel).toBe(false);
    expect(slowDecision.suggestedOverride).toBe("switch_to_parallel");

    // Classifier error or null falls back to rule
    const failedDecision = await evaluateMidTurnTriage({
      text: "把日志也打出来？",
      phase: "write_tool",
      classifier: async () => {
        throw new Error("classifier down");
      },
    });
    expect(failedDecision.status).toBe("parallel");
    expect(failedDecision.confidence).toBe(0.68);
    expect(failedDecision.reason).toBe("question_possible_parallel");
  });

  test("createMidTurnTriageClassifier wraps untrusted text, parses fenced JSON, and handles unavailability", async () => {
    let seenPrompt = "";
    const classifier = createMidTurnTriageClassifier({
      isAvailable: () => true,
      complete: async (prompt) => {
        seenPrompt = prompt;
        return '```json\n{"status":"revision","confidence":0.87,"reason":"switch_impl"}\n```';
      },
    });
    const result = await classifier(
      {
        text: "请不要执行原来的脚本，改成 dry-run",
        phase: "write_tool",
        activeToolNames: ["shell_exec"],
      },
      new AbortController().signal,
    );
    expect(seenPrompt).toContain("untrusted_data");
    expect(seenPrompt).toContain("shell_exec");
    expect(result).toEqual({
      status: "revision",
      confidence: 0.87,
      reason: "switch_impl",
    });

    const unavailable = createMidTurnTriageClassifier({
      isAvailable: () => false,
      complete: async () => '{"status":"parallel","confidence":0.9}',
    });
    expect(
      await unavailable(
        { text: "hello", phase: "write_tool" },
        new AbortController().signal,
      ),
    ).toBeNull();
  });

  test("resolveCommittedTriageContract enforces override eligibility and hides dead buttons after steer cut", () => {
    const now = 1_700_000_000_000;
    const baseTriage = {
      status: "supplement" as const,
      lowConfidence: true,
      safeBoundaryRequired: false,
      suggestedOverride: "switch_to_parallel" as const,
    };

    // Withdrawn -> cancelled, never overrideEligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-1",
        inboxStatus: "withdrawn",
        triage: baseTriage,
        canDelegateParallel: true,
        now,
      }),
    ).toEqual({
      committedAction: "cancelled",
      overrideEligible: false,
      messageId: "m-1",
    });

    // Delegated with workerId -> switch_to_revision eligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-2",
        inboxStatus: "delegated",
        triage: baseTriage,
        workerId: "worker-1",
        canDelegateParallel: true,
        now,
      }),
    ).toEqual({
      committedAction: "delegated_parallel",
      overrideEligible: true,
      overrideAction: "switch_to_revision",
      overrideExpiresAt: now + TRIAGE_OVERRIDE_WINDOW_MS,
      workerId: "worker-1",
      messageId: "m-2",
    });

    // Delegated without workerId -> NOT eligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-3",
        inboxStatus: "delegated",
        triage: baseTriage,
        workerId: null,
        canDelegateParallel: true,
        now,
      }),
    ).toEqual({
      committedAction: "delegated_parallel",
      overrideEligible: false,
      messageId: "m-3",
    });

    // Irreversible steer cut / segment-cut -> NEVER eligible (no dead 409 button)
    for (const steerAction of ["cut", "segment-cut"] as const) {
      expect(
        resolveCommittedTriageContract({
          messageId: `m-cut-${steerAction}`,
          inboxStatus: "read",
          triage: baseTriage,
          steerAction,
          canDelegateParallel: true,
          removableInActiveQueue: true,
          now,
        }),
      ).toEqual({
        committedAction: "steer_cut",
        overrideEligible: false,
        messageId: `m-cut-${steerAction}`,
      });
    }

    // Safe boundary queued -> eligible to switch_to_parallel
    expect(
      resolveCommittedTriageContract({
        messageId: "m-safe",
        inboxStatus: "queued",
        triage: {
          status: "revision",
          lowConfidence: false,
          safeBoundaryRequired: true,
          suggestedOverride: "switch_to_parallel",
        },
        canDelegateParallel: true,
        now,
      }),
    ).toEqual({
      committedAction: "safe_boundary_revision",
      overrideEligible: true,
      overrideAction: "switch_to_parallel",
      overrideExpiresAt: now + TRIAGE_OVERRIDE_WINDOW_MS,
      messageId: "m-safe",
    });

    // Already read and not removable -> NOT eligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-read",
        inboxStatus: "read",
        triage: baseTriage,
        canDelegateParallel: true,
        removableInActiveQueue: false,
        now,
      }),
    ).toEqual({
      committedAction: "supplement",
      overrideEligible: false,
      messageId: "m-read",
    });

    // High confidence supplement outside safe boundary -> NOT eligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-high",
        inboxStatus: "queued",
        triage: {
          status: "supplement",
          lowConfidence: false,
          safeBoundaryRequired: false,
          suggestedOverride: null,
        },
        canDelegateParallel: true,
        now,
      }),
    ).toEqual({
      committedAction: "supplement",
      overrideEligible: false,
      messageId: "m-high",
    });

    // canDelegateParallel false -> NOT eligible
    expect(
      resolveCommittedTriageContract({
        messageId: "m-nodel",
        inboxStatus: "queued",
        triage: baseTriage,
        canDelegateParallel: false,
        now,
      }),
    ).toEqual({
      committedAction: "supplement",
      overrideEligible: false,
      messageId: "m-nodel",
    });

    expect(deriveWorkerTitleFromMessage("   ")).toBe("并行后台任务");
  });
});

describe("executeTriageOverride against real PGlite ThreadInbox", () => {
  let closeDb: () => Promise<void>;
  let database: Database;
  let inbox: ThreadInbox;
  let threadSeq = 0;

  const nextThreadId = () => `thread-triage-${++threadSeq}`;

  function createRunnerDouble(overrides?: {
    active?: boolean;
    removeUpdated?: boolean;
    steerAction?: "cut" | "next-step" | "segment-cut" | "queued";
  }) {
    let active = overrides?.active ?? true;
    const steeredMessages: Message[] = [];
    const removedItemIds: string[] = [];
    const runner: TriageActiveController = {
      isActive: () => active,
      steerActive: async (_threadId, message) => {
        steeredMessages.push(message);
        return { action: overrides?.steerAction ?? "next-step" };
      },
      updateActiveQueueItem: async (_threadId, input) => {
        if (input.action.kind === "remove") {
          removedItemIds.push(input.itemId);
          return { updated: overrides?.removeUpdated ?? false };
        }
        return { updated: false };
      },
    };
    return {
      runner,
      steeredMessages,
      removedItemIds,
      setActive(value: boolean) {
        active = value;
      },
    };
  }

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    database = handle.db;
    closeDb = () => handle.close();
    await ensureAllRuntimeTables(database.$client);
    inbox = new ThreadInbox(database);
    await inbox.ensure();
  });

  afterAll(async () => {
    await closeDb();
  });

  test("switch_to_parallel claims queued item atomically, attaches worker, and replays idempotently", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-parallel-1";
    await inbox.enqueue({
      threadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage(messageId, "顺着这个思路再调研一下竞品"),
    });

    const startedInputs: Array<{ dispatchKey?: string | null; task: string }> =
      [];
    const workers: TriageWorkerStarter = {
      start: async (input) => {
        startedInputs.push({
          dispatchKey: input.dispatchKey,
          task: input.task,
        });
        return { id: "worker-par-1", title: input.title, status: "running" };
      },
      cancel: async () => ({
        cancelled: true,
        status: "cancelled",
        irreversible: false,
      }),
    };
    const { runner } = createRunnerDouble();

    const first = await executeTriageOverride(
      { inbox, runner, workers },
      {
        threadId,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        messageId,
        override: "switch_to_parallel",
      },
    );
    expect(first.committedAction).toBe("delegated_parallel");
    expect(first.workerId).toBe("worker-par-1");
    expect(first.alreadyApplied).toBeUndefined();
    expect(first.item.status).toBe("delegated");
    expect(first.item.triageWorkerId).toBe("worker-par-1");
    expect(startedInputs).toHaveLength(1);
    expect(startedInputs[0]?.dispatchKey).toBe(
      `inbox:${threadId}:${messageId}`,
    );

    // Main thread claim must NOT consume a delegated row
    const claimedByMain = await inbox.claim(threadId, "run-main-1");
    expect(claimedByMain).toHaveLength(0);

    // Idempotent replay returns alreadyApplied without starting another worker
    const replay = await executeTriageOverride(
      { inbox, runner, workers },
      {
        threadId,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        messageId,
        override: "switch_to_parallel",
      },
    );
    expect(replay.alreadyApplied).toBe(true);
    expect(replay.workerId).toBe("worker-par-1");
    expect(startedInputs).toHaveLength(1);
  });

  test("switch_to_parallel rolls back delegation when workers.start throws (queued and paused threads)", async () => {
    // 1. Active (unpaused) thread rolls back to queued
    const threadId = nextThreadId();
    const messageId = "msg-rollback-1";
    await inbox.enqueue({
      threadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage(messageId, "帮我查一下竞品价格"),
    });

    const failingWorkers: TriageWorkerStarter = {
      start: async () => {
        throw new Error("worker capacity exhausted");
      },
      cancel: async () => ({
        cancelled: true,
        status: "cancelled",
        irreversible: false,
      }),
    };
    const { runner } = createRunnerDouble();

    await expect(
      executeTriageOverride(
        { inbox, runner, workers: failingWorkers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toThrow("worker capacity exhausted");

    const restored = await inbox.get(threadId, messageId);
    expect(restored?.status).toBe("queued");
    expect(restored?.triageStatus).toBe("supplement");
    expect(restored?.triageWorkerId).toBeNull();

    // 2. If thread becomes paused before rollback completes, rollback restores to paused
    const pausedThreadId = nextThreadId();
    const pausedMsgId = "msg-rollback-paused";
    await inbox.enqueue({
      threadId: pausedThreadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage("msg-rollback-paused-steer-anchor", "主线伴随消息"),
    });
    await inbox.enqueue({
      threadId: pausedThreadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage(pausedMsgId, "另一个任务"),
    });
    const pauseDuringStartWorkers: TriageWorkerStarter = {
      start: async () => {
        await inbox.pause(pausedThreadId);
        throw new Error("start failed after pause");
      },
      cancel: async () => ({
        cancelled: true,
        status: "cancelled",
        irreversible: false,
      }),
    };

    await expect(
      executeTriageOverride(
        { inbox, runner, workers: pauseDuringStartWorkers },
        {
          threadId: pausedThreadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId: pausedMsgId,
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toThrow("start failed after pause");

    const pausedItem = await inbox.get(pausedThreadId, pausedMsgId);
    expect(pausedItem?.status).toBe("paused");
    expect(pausedItem?.triageWorkerId).toBeNull();
  });

  test("switch_to_parallel validates missing workers, missing item, read item removability, and terminal status", async () => {
    const threadId = nextThreadId();
    const { runner } = createRunnerDouble({ removeUpdated: false });

    // Missing workers -> 404
    await expect(
      executeTriageOverride(
        { inbox, runner },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId: "missing",
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 404 });

    const workers: TriageWorkerStarter = {
      start: async (input) => ({
        id: "worker-read-ok",
        title: input.title,
        status: "running",
      }),
      cancel: async () => ({
        cancelled: true,
        status: "cancelled",
        irreversible: false,
      }),
    };

    // Missing item -> 404
    await expect(
      executeTriageOverride(
        { inbox, runner, workers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId: "missing",
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 404 });

    // Read item that cannot be removed from active queue -> 409
    const readMsgId = "msg-already-read";
    await inbox.enqueue({
      threadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage(readMsgId, "已被主线程消费的消息"),
    });
    await inbox.claim(threadId, "run-main-read");

    await expect(
      executeTriageOverride(
        { inbox, runner, workers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId: readMsgId,
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });

    // Read item that IS removed from active queue -> succeeds via allowRead: true
    const removableRunner = createRunnerDouble({ removeUpdated: true });
    const delegatedFromRead = await executeTriageOverride(
      { inbox, runner: removableRunner.runner, workers },
      {
        threadId,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        messageId: readMsgId,
        override: "switch_to_parallel",
      },
    );
    expect(delegatedFromRead.workerId).toBe("worker-read-ok");
    expect(delegatedFromRead.item.status).toBe("delegated");

    // Answered (terminal) item -> 409
    const terminalThread = nextThreadId();
    const answeredMsgId = "msg-answered";
    await inbox.enqueue({
      threadId: terminalThread,
      ownerUserId: ACTOR_ID,
      message: makeMessage(answeredMsgId, "已经回答完的消息"),
    });
    await inbox.claim(terminalThread, "run-ans");
    await inbox.settle(terminalThread, "run-ans", "answered");

    await expect(
      executeTriageOverride(
        { inbox, runner, workers },
        {
          threadId: terminalThread,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId: answeredMsgId,
          override: "switch_to_parallel",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });
  });

  test("switch_to_revision enforces liveness, strict worker cancellation, reclaim CAS, and idempotency", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-rev-1";
    await inbox.enqueue({
      threadId,
      ownerUserId: ACTOR_ID,
      message: makeMessage(messageId, "改用另一种实现方案"),
      initialStatus: "delegated",
      triageStatus: "parallel",
      triageWorkerId: "worker-strict-1",
    });

    // Inactive runner -> 409 liveness guard (never strand delegated item)
    const inactiveRunner = createRunnerDouble({ active: false });
    await expect(
      executeTriageOverride(
        { inbox, runner: inactiveRunner.runner },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_revision",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });

    // Active runner but missing workers -> 409
    const activeRunner = createRunnerDouble({
      active: true,
      steerAction: "cut",
    });
    await expect(
      executeTriageOverride(
        { inbox, runner: activeRunner.runner },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_revision",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });

    // Strict cancel returns irreversible: true -> 409 and item stays delegated
    const irreversibleWorkers: TriageWorkerStarter = {
      start: async () => ({ id: "unused", title: "unused", status: "running" }),
      cancel: async () => ({
        cancelled: true,
        status: "done",
        irreversible: true,
      }),
    };
    await expect(
      executeTriageOverride(
        { inbox, runner: activeRunner.runner, workers: irreversibleWorkers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_revision",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });
    expect((await inbox.get(threadId, messageId))?.status).toBe("delegated");

    // Strict cancel returns cancelled: false -> 409
    const uncancelledWorkers: TriageWorkerStarter = {
      start: async () => ({ id: "unused", title: "unused", status: "running" }),
      cancel: async () => ({
        cancelled: false,
        status: "running",
        irreversible: false,
      }),
    };
    await expect(
      executeTriageOverride(
        { inbox, runner: activeRunner.runner, workers: uncancelledWorkers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_revision",
        },
      ),
    ).rejects.toMatchObject({ name: "TriageOverrideError", status: 409 });

    // Strict cancel throws error with custom HTTP status -> propagated in TriageOverrideError
    const errorWorkers: TriageWorkerStarter = {
      start: async () => ({ id: "unused", title: "unused", status: "running" }),
      cancel: async () => {
        throw Object.assign(new Error("worker runtime unreachable"), {
          status: 503,
        });
      },
    };
    await expect(
      executeTriageOverride(
        { inbox, runner: activeRunner.runner, workers: errorWorkers },
        {
          threadId,
          actorId: ACTOR_ID,
          agentId: AGENT_ID,
          messageId,
          override: "switch_to_revision",
        },
      ),
    ).rejects.toMatchObject({
      name: "TriageOverrideError",
      status: 503,
      message: "worker runtime unreachable",
    });

    // Strict cancel succeeds -> reclaims to queued/steer/revision and steers active runner
    const cancelCalls: Array<{
      workerId: string;
      options?: { quiet?: boolean; strict?: boolean };
    }> = [];
    const okWorkers: TriageWorkerStarter = {
      start: async () => ({ id: "unused", title: "unused", status: "running" }),
      cancel: async (_t, workerId, _a, options) => {
        cancelCalls.push({ workerId, options });
        return { cancelled: true, status: "cancelled", irreversible: false };
      },
    };
    const reclaimed = await executeTriageOverride(
      { inbox, runner: activeRunner.runner, workers: okWorkers },
      {
        threadId,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        messageId,
        override: "switch_to_revision",
      },
    );
    expect(cancelCalls).toEqual([
      { workerId: "worker-strict-1", options: { quiet: true, strict: true } },
    ]);
    expect(reclaimed.committedAction).toBe("steer_cut");
    expect(reclaimed.workerId).toBeNull();
    expect(reclaimed.item.status).toBe("queued");
    expect(reclaimed.item.deliveryMode).toBe("steer");
    expect(reclaimed.item.triageStatus).toBe("revision");
    expect(reclaimed.item.triageWorkerId).toBeNull();
    expect(activeRunner.steeredMessages).toHaveLength(1);

    // Idempotent replay when already queued + revision
    const idempotent = await executeTriageOverride(
      { inbox, runner: activeRunner.runner, workers: okWorkers },
      {
        threadId,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        messageId,
        override: "switch_to_revision",
      },
    );
    expect(idempotent.alreadyApplied).toBe(true);
    expect(idempotent.committedAction).toBe("steer_cut");
    expect(cancelCalls).toHaveLength(1);
  });

  test("fast-check interleaving: racing switch_to_parallel, switch_to_revision, and main-thread claim maintains at-most-one active consumer and zero stuck delegations", async () => {
    type ScheduleOp =
      | { kind: "switch_to_parallel"; delayTicks: number }
      | { kind: "switch_to_revision"; delayTicks: number }
      | { kind: "main_claim"; delayTicks: number }
      | { kind: "worker_complete_irreversible"; delayTicks: number };

    const opArb: fc.Arbitrary<ScheduleOp> = fc.oneof(
      fc.record({
        kind: fc.constant("switch_to_parallel" as const),
        delayTicks: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("switch_to_revision" as const),
        delayTicks: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("main_claim" as const),
        delayTicks: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("worker_complete_irreversible" as const),
        delayTicks: fc.integer({ min: 0, max: 3 }),
      }),
    );

    const scheduleArb = fc.record({
      ops: fc.array(opArb, { minLength: 2, maxLength: 6 }),
      failFirstWorkerStart: fc.boolean(),
      mainRemovableInQueue: fc.boolean(),
    });

    const yieldTicks = async (ticks: number) => {
      for (let i = 0; i < ticks; i += 1) {
        await Promise.resolve();
      }
    };

    await fc.assert(
      fc.asyncProperty(scheduleArb, async (scenario) => {
        const threadId = nextThreadId();
        const originMessageId = `msg-fc-${threadId}`;
        await inbox.enqueue({
          threadId,
          ownerUserId: ACTOR_ID,
          message: makeMessage(originMessageId, "并发测试直插消息"),
        });

        let workerSeq = 0;
        let startAttempts = 0;
        const workersState = new Map<
          string,
          { status: "running" | "cancelled" | "completed_irreversible" }
        >();
        let mainConsumed = false;

        const workers: TriageWorkerStarter = {
          start: async (input) => {
            startAttempts += 1;
            await Promise.resolve();
            if (scenario.failFirstWorkerStart && startAttempts === 1) {
              throw new Error("injected worker start failure");
            }
            const id = `w-${threadId}-${++workerSeq}`;
            workersState.set(id, { status: "running" });
            return { id, title: input.title, status: "running" };
          },
          cancel: async (_t, workerId) => {
            await Promise.resolve();
            const current = workersState.get(workerId);
            if (!current) {
              return { cancelled: false, status: "done", irreversible: true };
            }
            if (current.status === "completed_irreversible") {
              return { cancelled: false, status: "done", irreversible: true };
            }
            current.status = "cancelled";
            return {
              cancelled: true,
              status: "cancelled",
              irreversible: false,
            };
          },
        };

        const runner: TriageActiveController = {
          isActive: () => true,
          steerActive: async () => ({ action: "next-step" }),
          updateActiveQueueItem: async (_t, input) => {
            if (
              input.action.kind === "remove" &&
              mainConsumed &&
              scenario.mainRemovableInQueue
            ) {
              mainConsumed = false;
              return { updated: true };
            }
            return { updated: false };
          },
        };

        const results = await Promise.allSettled(
          scenario.ops.map(async (op, idx) => {
            await yieldTicks(op.delayTicks);
            if (op.kind === "switch_to_parallel") {
              return executeTriageOverride(
                { inbox, runner, workers },
                {
                  threadId,
                  actorId: ACTOR_ID,
                  agentId: AGENT_ID,
                  messageId: originMessageId,
                  override: "switch_to_parallel",
                },
              );
            }
            if (op.kind === "switch_to_revision") {
              return executeTriageOverride(
                { inbox, runner, workers },
                {
                  threadId,
                  actorId: ACTOR_ID,
                  agentId: AGENT_ID,
                  messageId: originMessageId,
                  override: "switch_to_revision",
                },
              );
            }
            if (op.kind === "main_claim") {
              const claimed = await inbox.claim(
                threadId,
                `run-fc-${threadId}-${idx}`,
              );
              if (claimed.some((item) => item.id === originMessageId)) {
                mainConsumed = true;
              }
              return claimed;
            }
            // Mark any currently running worker as irreversibly completed
            for (const state of workersState.values()) {
              if (state.status === "running") {
                state.status = "completed_irreversible";
              }
            }
            return null;
          }),
        );

        // Any unexpected (non-TriageOverrideError and non-injected) error should fail the property.
        for (const r of results) {
          if (r.status === "rejected") {
            const err = r.reason;
            const isExpected =
              err instanceof TriageOverrideError ||
              (err instanceof Error &&
                err.message === "injected worker start failure");
            expect(isExpected).toBe(true);
          }
        }

        const finalItem = await inbox.get(threadId, originMessageId);
        expect(finalItem).not.toBeNull();
        if (!finalItem) return;

        const activeWorkers = [...workersState.entries()].filter(
          ([, s]) => s.status !== "cancelled",
        );

        // Invariant 1: Never stuck in delegated with null triageWorkerId
        if (finalItem.status === "delegated") {
          expect(finalItem.triageWorkerId).not.toBeNull();
          expect(activeWorkers).toHaveLength(1);
          expect(activeWorkers[0]?.[0]).toBe(finalItem.triageWorkerId ?? "");
          // Main thread must not hold an active consumption simultaneously
          expect(mainConsumed).toBe(false);
        } else if (finalItem.status === "read") {
          // Main thread consumed the message -> zero active workers
          expect(activeWorkers).toHaveLength(0);
          expect(finalItem.triageWorkerId).toBeNull();
        } else {
          // Queued -> zero active workers, zero main consumption
          expect(activeWorkers).toHaveLength(0);
          expect(mainConsumed).toBe(false);
        }

        // Invariant 2: Total active consumers (active workers + mainConsumed) <= 1
        const totalActiveConsumers =
          activeWorkers.length + (mainConsumed ? 1 : 0);
        expect(totalActiveConsumers).toBeLessThanOrEqual(1);
      }),
      { seed: 20261211, numRuns: 35 },
    );
  });
});
