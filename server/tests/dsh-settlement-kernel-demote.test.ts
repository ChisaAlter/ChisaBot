import { describe, expect, test } from "bun:test";
import {
  DEMOTE_CUT,
  handleDemoteRequest,
  handleTurnEndSteerLeftovers,
  isDemoteCutTurnReason,
  trackAssistantStreamFrame,
} from "../../runtime/dsh/src/steer-cut.mjs";
import {
  assertSettlementInvariant,
  checkSettlementInvariants,
  decideFinalSettlement,
  decideRecoveryAdmission,
  normalizeLocalRunStatus,
  SettlementInvariantError,
} from "../src/conversations/dsh-settlement-kernel";

describe("DSH settlement kernel demotion", () => {
  test("handoff_demote with committed projection settles as terminal 'demoted' with firePostDemoteHandoff=true and fireOnRunCommitted=false", () => {
    const input = {
      stopIntent: "handoff_demote" as const,
      projection: { kind: "committed" as const, snapshotSequence: 5n },
      executionFailed: false,
      settlement: {
        kind: "persistent_kernel" as const,
        kernel: "dsh" as const,
        acknowledgesStop: true,
        settled: true,
      },
    };
    const plan = decideFinalSettlement(input);
    expect(plan).toEqual({
      localRunStatus: "demoted",
      settleDshJournal: true,
      markDshStopRequested: false,
      inboxOutcome: "answered",
      commandStatus: "settled",
      allowFrontendRelay: false,
      fireOnRunCommitted: false,
      firePostDemoteHandoff: true,
      allowLateStopLocalOverride: false,
    });
    expect(checkSettlementInvariants(input, plan)).toBeNull();
    expect(normalizeLocalRunStatus("demoted")).toBe("demoted");
  });

  test("handoff_demote with uncommitted projection fails closed to 'error' and suppresses firePostDemoteHandoff", () => {
    const input = {
      stopIntent: "handoff_demote" as const,
      projection: {
        kind: "uncommitted" as const,
        reason: "persistence_error" as const,
      },
      executionFailed: true,
      settlement: {
        kind: "persistent_kernel" as const,
        kernel: "dsh" as const,
        acknowledgesStop: true,
        settled: true,
      },
    };
    const plan = decideFinalSettlement(input);
    expect(plan.localRunStatus).toBe("error");
    expect(plan.settleDshJournal).toBe(false);
    expect(plan.markDshStopRequested).toBe(true);
    expect(plan.fireOnRunCommitted).toBe(false);
    expect(Boolean(plan.firePostDemoteHandoff)).toBe(false);
    expect(plan.allowLateStopLocalOverride).toBe(false);
    expect(checkSettlementInvariants(input, plan)).toBeNull();
  });

  test("checkSettlementInvariants enforces strict mutual exclusion between fireOnRunCommitted, firePostDemoteHandoff, and late stop override", () => {
    const committedInput = {
      stopIntent: "handoff_demote" as const,
      projection: { kind: "committed" as const, snapshotSequence: 7n },
      executionFailed: false,
      settlement: {
        kind: "persistent_kernel" as const,
        kernel: "dsh" as const,
        acknowledgesStop: true,
        settled: true,
      },
    };
    const conflictingPlan = {
      localRunStatus: "demoted" as const,
      settleDshJournal: true,
      markDshStopRequested: false,
      inboxOutcome: "answered" as const,
      commandStatus: "settled" as const,
      allowFrontendRelay: false,
      fireOnRunCommitted: true,
      firePostDemoteHandoff: true,
      allowLateStopLocalOverride: false,
    };
    expect(
      checkSettlementInvariants(committedInput, conflictingPlan)?.code,
    ).toBe("POST_COMMIT_PROMOTION_ON_UNCOMMITTED_OR_NON_FINISHED");

    const demotedAllowingLateStop = {
      localRunStatus: "demoted" as const,
      settleDshJournal: true,
      markDshStopRequested: false,
      inboxOutcome: "answered" as const,
      commandStatus: "settled" as const,
      allowFrontendRelay: false,
      fireOnRunCommitted: false,
      firePostDemoteHandoff: true,
      allowLateStopLocalOverride: true,
    };
    expect(
      checkSettlementInvariants(committedInput, demotedAllowingLateStop)?.code,
    ).toBe("DEMOTED_CONFLICTS_WITH_COMMIT_OR_STOP");

    expect(() =>
      assertSettlementInvariant(
        committedInput,
        demotedAllowingLateStop,
        { threadId: "th-1", runId: "run-1" },
        { mode: "throw" },
      ),
    ).toThrow(SettlementInvariantError);
  });

  test("decideRecoveryAdmission treats 'demoted' as terminal and never reopens it", () => {
    const res = decideRecoveryAdmission({
      existingLocalStatus: "demoted",
      dshRow: { status: "observing", stopRequested: true },
    });
    expect(res).toEqual({
      kind: "reconcile_terminal",
      reason: "already_demoted",
      settleDshStatuses: ["admitting", "observing", "projecting"],
    });
  });
});

describe("DSH runtime steer-cut.mjs demote & fork", () => {
  function makeMockState(overrides: Record<string, unknown> = {}) {
    const appended: Array<{ type: string; data: unknown }> = [];
    const cancelled: Array<{ reason: unknown; opts: unknown }> = [];
    const session = {
      id: "sess-main-1",
      events: [
        { type: "turn/start", seq: 0, data: { turn: 1 } },
        { type: "assistant/message", seq: 1, data: { turn: 1 } },
        { type: "turn/end", seq: 2, data: { turn: 1 } },
      ],
      snapshotEvents() {
        return this.events;
      },
      append(record: { type: string; data: unknown }) {
        appended.push(record);
      },
    };
    const agent = {
      status: "running",
      session,
      inbox: {
        nextStep: [],
        nextTurn: [],
        remove: () => {},
        prepend: () => {},
      },
      cancel(reason: unknown, opts: unknown) {
        cancelled.push({ reason, opts });
      },
      followup: () => {},
      steer: () => {},
    };
    const state = {
      stopped: false,
      waiting: undefined as Record<string, unknown> | undefined,
      phase: "model",
      currentTurn: 2,
      inFlightTools: new Set<string>(),
      steeringInstructions: [],
      steerContextParts: [],
      steerPartialSummary: "",
      steerCutPending: false,
      demotePending: false,
      demoteCutPending: false,
      demoteTarget: undefined,
      activeAttemptStream: undefined as unknown,
      binding: {
        sessionId: "sess-main-1",
        runId: "run-A",
        threadId: "th-main",
        botId: "bot-1",
        actorId: "user-1",
      },
      handle: { agent },
      ...overrides,
    };
    return { state, appended, cancelled, session, agent };
  }

  test("dsh_fork forks via sessionController.fork, registers disposable session, captures ONLY visible text (no reasoning), and cancels with DEMOTE_CUT", async () => {
    const { state, cancelled } = makeMockState();
    trackAssistantStreamFrame(state, {
      type: "start",
      attemptId: "att-1",
      turn: 2,
      step: 1,
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "block-start", index: 0, blockType: "reasoning" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "text-delta", index: 0, text: "SECRET_COT_REASONING" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "block-start", index: 1, blockType: "text" },
    });
    trackAssistantStreamFrame(state, {
      type: "chunk",
      attemptId: "att-1",
      chunk: { type: "text-delta", index: 1, text: "已整理好前半部分表格" },
    });

    const recordedDisposables: unknown[] = [];
    const forkCalls: unknown[] = [];
    let flushCount = 0;
    const ctx = {
      sessions: {
        flush: async () => {
          flushCount += 1;
        },
      },
      sessionController: {
        fork: async (req: unknown) => {
          forkCalls.push(req);
          return { sessionId: "sess-forked-1" };
        },
      },
    };
    const disposableSessions = {
      recordBinding: async (binding: unknown) => {
        recordedDisposables.push(binding);
      },
    };

    const result = await handleDemoteRequest({
      ctx,
      state,
      input: {
        sessionId: "sess-main-1",
        runId: "run-A",
        workerId: "worker-1",
        replacedByMessageId: "msg-B",
      },
      signal: new AbortController().signal,
      invokeGateway: async () => ({}),
      disposableSessions,
      appendRecord: (_session: unknown, type: string, data: unknown) => {
        state.handle.agent.session.append({ type, data });
      },
    });

    expect(result.accepted).toBe(true);
    expect(result.mode).toBe("dsh_fork");
    expect(result.forkedSessionId).toBe("sess-forked-1");
    expect(result.partialText).toBe("已整理好前半部分表格");
    expect(result.partialText).not.toContain("SECRET_COT_REASONING");
    expect(result.lastCompletedSeq).toBe(2);
    expect(forkCalls).toEqual([{ sessionId: "sess-main-1", atSeq: 2 }]);
    expect(recordedDisposables.length).toBe(1);
    expect(recordedDisposables[0]).toMatchObject({
      sessionId: "sess-forked-1",
      runId: "worker:worker-1",
      actorId: "user-1",
      disposable: true,
    });
    expect(flushCount).toBeGreaterThanOrEqual(2);
    expect(cancelled.length).toBe(1);
    expect(cancelled[0]?.reason).toEqual({ kind: "hook", reason: DEMOTE_CUT });
    expect(cancelled[0]?.opts).toEqual({ keepInbox: false });
    expect(
      isDemoteCutTurnReason({
        kind: "aborted",
        reason: { kind: "hook", reason: DEMOTE_CUT },
      }),
    ).toBe(true);
  });

  test("falls back cleanly to snapshot_handoff when sessionController.fork throws", async () => {
    const { state, cancelled } = makeMockState();
    const ctx = {
      sessions: { flush: async () => {} },
      sessionController: {
        fork: async () => {
          throw new Error("session/fork-unavailable");
        },
      },
    };

    const result = await handleDemoteRequest({
      ctx,
      state,
      input: {
        sessionId: "sess-main-1",
        runId: "run-A",
        workerId: "worker-2",
      },
      signal: new AbortController().signal,
      invokeGateway: async () => ({}),
      disposableSessions: { recordBinding: async () => {} },
      appendRecord: () => {},
    });

    expect(result.accepted).toBe(true);
    expect(result.mode).toBe("snapshot_handoff");
    expect(result.forkedSessionId).toBeNull();
    expect(cancelled.length).toBe(1);
  });

  test("live_write_adopt detaches in-flight tool via gateway demote-signal without cancelling live tool", async () => {
    const { state, cancelled } = makeMockState({
      phase: "tools",
      inFlightTools: new Set(["call-write-1"]),
    });
    const gatewayCalls: Array<{ action: string; body: unknown }> = [];
    const ctx = {
      sessions: { flush: async () => {} },
      sessionController: { fork: async () => ({ sessionId: "should-not-run" }) },
    };

    const result = await handleDemoteRequest({
      ctx,
      state,
      input: {
        sessionId: "sess-main-1",
        runId: "run-A",
        workerId: "worker-3",
        mode: "live_write_adopt",
      },
      signal: new AbortController().signal,
      invokeGateway: async (_st: unknown, action: string, body: unknown) => {
        gatewayCalls.push({ action, body });
        return {
          mode: "live_write_adopt",
          adoptedToolOperationId: "op-write-1",
          adoptedToolOperationIds: ["op-write-1"],
        };
      },
      disposableSessions: { recordBinding: async () => {} },
      appendRecord: () => {},
    });

    expect(result.accepted).toBe(true);
    expect(result.mode).toBe("live_write_adopt");
    expect(result.adoptedToolOperationId).toBe("op-write-1");
    expect(state.demotePending).toBe(true);
    expect(cancelled.length).toBe(0);
    expect(gatewayCalls.length).toBe(1);
    expect(gatewayCalls[0]?.action).toBe("demote-signal");
  });

  test("handleTurnEndSteerLeftovers does not requeue leftover steer items after DEMOTE_CUT", () => {
    const { state, agent } = makeMockState();
    let followupCalled = false;
    agent.followup = () => {
      followupCalled = true;
    };
    agent.inbox.nextStep = [{ id: "leftover-1" }] as never[];
    state.demoteCutPending = true;

    handleTurnEndSteerLeftovers(state, {
      data: {
        reason: { kind: "aborted", reason: { kind: "hook", reason: DEMOTE_CUT } },
      },
    });

    expect(followupCalled).toBe(false);
    expect(state.demoteCutPending).toBe(false);
    expect(state.demotePending).toBe(false);
  });
});
