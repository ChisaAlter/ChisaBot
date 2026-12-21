/**
 * 形式化状态机证明：会话回合租约（turn lease）/ 停止（stop）/ 崩溃恢复（recovery）
 *
 * 忠实建模 `server/src/local-conversations.ts` 的 `acquireThreadLease`、
 * `renewThreadLease`、`releaseThreadLease`、`releaseOrphanedLocks`、`sweepExpiredLocks`
 * 与 `chisabot_dsh_runs` 持久化内核保护条件。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
  ACTIVE_CORE_PIN_STATES,
  CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
  type CoreRunPinState,
  checkSettlementInvariants,
  type DshJournalStatus,
  decideFinalSettlement,
  decideInboxPauseGate,
  decideRecoveredBindingGate,
  decideRecoveryAdmission,
  EXECUTION_SETTLEMENT_PROTOCOL,
  type ExecutionSettlementParticipant,
  type ExecutionSettlementSnapshot,
  type FinalSettlementInput,
  type LocalRunStatus,
  type ProjectionCommitState,
  readExecutionSettlement,
  STALE_COMPLETED_RUN_ERROR_MESSAGE,
  type StopIntent,
  transitionCorePinGuarded,
} from "../src/conversations/dsh-settlement-kernel";

type RunId = "r1" | "r2";
type RunPhase = "idle" | "running" | "stopping" | "completed" | "interrupted";

type LeaseState = {
  runs: Record<RunId, RunPhase>;
  heldEpoch: Record<RunId, number | null>;
  lockOwner: RunId | null;
  leaseActive: boolean;
  leaseEpoch: number;
  lastReleasedEpoch: number;
  dshActiveRun: RunId | null;
  pendingStaleRelease: RunId | null;
  pendingStop: RunId | null;
  stolenReleaseViolation: boolean;
};

const RUN_IDS: readonly RunId[] = ["r1", "r2"];
const MAX_EPOCH = 3;

const initialLeaseState = (): LeaseState => ({
  runs: { r1: "idle", r2: "idle" },
  heldEpoch: { r1: null, r2: null },
  lockOwner: null,
  leaseActive: false,
  leaseEpoch: 0,
  lastReleasedEpoch: 0,
  dshActiveRun: null,
  pendingStaleRelease: null,
  pendingStop: null,
  stolenReleaseViolation: false,
});

function canAcquire(state: Readonly<LeaseState>, r: RunId): boolean {
  if (state.runs[r] !== "idle" || state.leaseEpoch >= MAX_EPOCH) return false;
  if (state.dshActiveRun !== null && state.dshActiveRun !== r) return false;
  return state.lockOwner === null || !state.leaseActive || state.lockOwner === r;
}

function applyAcquire(state: Readonly<LeaseState>, r: RunId, withDsh: boolean): LeaseState {
  const prevOwner = state.lockOwner;
  const nextEpoch = state.leaseEpoch + 1;
  const nextRuns: Record<RunId, RunPhase> = { ...state.runs, [r]: "running" };
  let pendingStale = state.pendingStaleRelease;
  if (prevOwner && prevOwner !== r && !state.leaseActive) {
    if (nextRuns[prevOwner] === "running" || nextRuns[prevOwner] === "stopping") {
      nextRuns[prevOwner] = "interrupted";
      pendingStale = prevOwner;
    }
  }
  return {
    ...state,
    runs: nextRuns,
    heldEpoch: { ...state.heldEpoch, [r]: nextEpoch },
    lockOwner: r,
    leaseActive: true,
    leaseEpoch: nextEpoch,
    dshActiveRun: withDsh ? r : state.dshActiveRun,
    pendingStaleRelease: pendingStale,
  };
}

function applyReleaseForOwner(
  state: Readonly<LeaseState>,
  r: RunId,
  terminal: "completed" | "interrupted",
): LeaseState {
  // SQL: UPDATE chisabot_local_threads SET run_id=NULL, lock_expires_at=NULL WHERE id=$1 AND run_id=$2
  const ownsLock = state.lockOwner === r;
  return {
    ...state,
    runs: { ...state.runs, [r]: terminal },
    heldEpoch: { ...state.heldEpoch, [r]: null },
    lockOwner: ownsLock ? null : state.lockOwner,
    leaseActive: ownsLock ? false : state.leaseActive,
    lastReleasedEpoch: ownsLock
      ? Math.max(state.lastReleasedEpoch, state.heldEpoch[r] ?? state.leaseEpoch)
      : state.lastReleasedEpoch,
    dshActiveRun: state.dshActiveRun === r ? null : state.dshActiveRun,
  };
}

function applyOrphanOrSweepRecovery(state: Readonly<LeaseState>, requireExpired: boolean): LeaseState {
  const owner = state.lockOwner;
  if (!owner || (requireExpired && state.leaseActive) || state.dshActiveRun === owner) {
    return { ...state };
  }
  const nextRuns: Record<RunId, RunPhase> = { ...state.runs };
  if (nextRuns[owner] === "running" || nextRuns[owner] === "stopping") {
    nextRuns[owner] = "interrupted";
  }
  return {
    ...state,
    runs: nextRuns,
    heldEpoch: { ...state.heldEpoch, [owner]: null },
    lockOwner: null,
    leaseActive: false,
    lastReleasedEpoch: Math.max(state.lastReleasedEpoch, state.leaseEpoch),
  };
}

function buildTransitions(): ModelTransition<LeaseState>[] {
  const list: ModelTransition<LeaseState>[] = [];
  for (const r of RUN_IDS) {
    list.push(
      { name: `acquire_builtin_${r}`, guard: (s) => canAcquire(s, r), apply: (s) => applyAcquire(s, r, false) },
      {
        name: `acquire_dsh_${r}`,
        guard: (s) => canAcquire(s, r) && s.dshActiveRun === null,
        apply: (s) => applyAcquire(s, r, true),
      },
      {
        name: `renew_${r}`,
        guard: (s) => s.runs[r] === "running" && s.lockOwner === r && s.leaseActive,
        apply: (s) => ({ ...s }),
      },
      {
        name: `request_stop_${r}`,
        guard: (s) => s.runs[r] === "running",
        apply: (s) => ({ ...s, runs: { ...s.runs, [r]: "stopping" } }),
      },
      {
        name: `defer_stop_${r}`,
        guard: (s) => !s.pendingStop && s.lockOwner === r && s.runs[r] === "running",
        apply: (s) => ({ ...s, pendingStop: r }),
      },
      {
        name: `dsh_confirm_exit_${r}`,
        guard: (s) => s.dshActiveRun === r,
        apply: (s) => ({ ...s, dshActiveRun: null }),
      },
      {
        name: `complete_and_release_${r}`,
        guard: (s) => s.runs[r] === "running" && s.dshActiveRun !== r,
        apply: (s) => applyReleaseForOwner(s, r, "completed"),
      },
      {
        name: `stop_finish_and_release_${r}`,
        guard: (s) => s.runs[r] === "stopping" && s.dshActiveRun !== r,
        apply: (s) => applyReleaseForOwner(s, r, "interrupted"),
      },
    );
  }
  list.push(
    {
      name: "deliver_delayed_stop_or_orphan_unlock",
      guard: (s) => s.pendingStop !== null,
      apply: (s) => {
        const target = s.pendingStop;
        const next = { ...s, pendingStop: null };
        if (!target || s.lockOwner !== target) return next;
        if (s.dshActiveRun === target)
          return { ...next, runs: { ...s.runs, [target]: "stopping" } };
        return applyOrphanOrSweepRecovery(next, false);
      },
    },
    { name: "lease_expire", guard: (s) => s.lockOwner !== null && s.leaseActive, apply: (s) => ({ ...s, leaseActive: false }) },
    {
      name: "sweep_expired_locks",
      guard: (s) => s.lockOwner !== null && !s.leaseActive && s.dshActiveRun !== s.lockOwner,
      apply: (s) => applyOrphanOrSweepRecovery(s, true),
    },
    {
      name: "restart_release_orphaned_locks",
      guard: (s) => s.lockOwner !== null && s.dshActiveRun !== s.lockOwner,
      apply: (s) => applyOrphanOrSweepRecovery(s, false),
    },
    {
      name: "stale_owner_delayed_release",
      guard: (s) => s.pendingStaleRelease !== null,
      apply: (s) => {
        const stale = s.pendingStaleRelease;
        if (!stale) return { ...s };
        const prevOwner = s.lockOwner;
        const nextOwner = prevOwner === stale ? null : prevOwner;
        const stolen = prevOwner !== null && prevOwner !== stale && nextOwner !== prevOwner;
        return {
          ...s,
          lockOwner: nextOwner,
          leaseActive: prevOwner === stale ? false : s.leaseActive,
          pendingStaleRelease: null,
          stolenReleaseViolation: s.stolenReleaseViolation || stolen,
        };
      },
    },
  );
  return list;
}

const leaseModel: StateModel<LeaseState> = {
  name: "conversation-turn-lease-stop-recovery",
  initial: initialLeaseState,
  canonicalize: (s) =>
    [
      s.runs.r1, s.runs.r2, s.heldEpoch.r1 ?? "_", s.heldEpoch.r2 ?? "_",
      s.lockOwner ?? "_", s.leaseActive ? 1 : 0, s.leaseEpoch, s.lastReleasedEpoch,
      s.dshActiveRun ?? "_", s.pendingStaleRelease ?? "_", s.pendingStop ?? "_", s.stolenReleaseViolation ? 1 : 0,
    ].join("|"),
  transitions: buildTransitions(),
  isTerminal: (s) =>
    s.lockOwner === null &&
    s.dshActiveRun === null &&
    s.pendingStaleRelease === null &&
    s.pendingStop === null &&
    RUN_IDS.every((r) => s.runs[r] !== "running" && s.runs[r] !== "stopping") &&
    (s.leaseEpoch >= MAX_EPOCH || RUN_IDS.every((r) => s.runs[r] === "completed" || s.runs[r] === "interrupted")),
  invariants: [
    {
      name: "an_owner_cannot_have_an_interrupted_run_record",
      check: (s) => !s.lockOwner ||
        s.runs[s.lockOwner] === "running" || s.runs[s.lockOwner] === "stopping" ||
        "An interrupted run still has the successor's lease",
    },
    {
      name: "single_active_lease_owner",
      check: (s) => {
        const active = RUN_IDS.filter((r) => s.runs[r] === "running" || s.runs[r] === "stopping");
        return active.length <= 1 || `发现多个并发活跃回合: ${active.join(",")}`;
      },
    },
    {
      name: "lease_active_implies_owner",
      check: (s) => !s.leaseActive || s.lockOwner !== null || "leaseActive=true 但 lockOwner=null",
    },
    {
      name: "dsh_active_protects_lock_ownership",
      check: (s) =>
        s.dshActiveRun === null ||
        s.lockOwner === s.dshActiveRun ||
        `活跃 DSH 回合 ${s.dshActiveRun} 的线程锁被 ${s.lockOwner ?? "null"} 覆盖或释放`,
    },
    {
      name: "monotone_release_epoch",
      check: (s) =>
        s.lastReleasedEpoch <= s.leaseEpoch ||
        `释放代次 ${s.lastReleasedEpoch} 超过当前最大代次 ${s.leaseEpoch}`,
    },
    { name: "stale_release_never_steals_lock", check: (s) => !s.stolenReleaseViolation },
  ],
};

describe("formal: conversation turn lease / stop / recovery", () => {
  test("BFS exhaustive verification proves mutual exclusion, DSH protection, monotone release and deadlock freedom", () => {
    const result = assertModelHolds(leaseModel, { maxStates: 20_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThanOrEqual(80);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check random traces preserve single-active-lease & recovery liveness", () => {
    const transitions = leaseModel.transitions;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: transitions.length - 1 }), { minLength: 5, maxLength: 60 }),
        (picks) => {
          let state = initialLeaseState();
          for (const pick of picks) {
            const t = transitions[pick];
            if (!t?.guard(state)) continue;
            const before = state;
            state = t.apply(state);
            if (t.name === "deliver_delayed_stop_or_orphan_unlock" && before.pendingStop !== before.lockOwner) {
              expect(state.runs).toEqual(before.runs);
              expect(state.lockOwner).toBe(before.lockOwner);
            }
            for (const inv of leaseModel.invariants) expect(inv.check(state)).toBe(true);
          }
          if (state.dshActiveRun) state = { ...state, dshActiveRun: null };
          if (state.lockOwner) state = applyOrphanOrSweepRecovery(state, false);
          expect(state.lockOwner).toBeNull();
          expect(state.leaseActive).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});

/**
 * Layer 4 同源形式化状态机证明（零手抄影子模型）：
 * 直接调用 `server/src/conversations/dsh-settlement-kernel.ts` 的生产纯函数
 * `readExecutionSettlement`、`decideFinalSettlement`、`checkSettlementInvariants`、
 * `decideRecoveryAdmission`、`decideInboxPauseGate`、`decideRecoveredBindingGate` 与
 * `transitionCorePinGuarded`，穷举验证：
 * 1. CoreRoutedAgent teardown 后协议凭证保持，正常完成必原子收敛 `finished + settled`；
 * 2. 「先提交后终态」：普通完成或 Stop 路径只要 `projection=uncommitted`，必落 `local='error'` 且保留 DSH 待恢复资格，
 *    晚到 Stop 对账绝不可将未提交回合覆写为 `'stopped'`（同时根治 Codex R1 P1、Codex R2 P1 与暗坑 A）；
 * 3. Stop + 快照写库失败且 `pin='cancelled'` 时，恢复重放保留停止前局部助手输出并收敛为 `stopped + settled`（根治暗坑 B）；
 * 4. DSH 短暂失联保留 `observing` 时绝不提前将 `pin` 锁死为 `failed`（根治暗坑 C）；
 * 5. 真实编辑/截断（哪怕发生在 Stop 未提交之后）恒被 `decideRecoveredBindingGate` 拦截，零脏写。
 */
type GeneratedOutputKind = "none" | "partial_before_stop" | "full_reply";

type HomomorphicSettlementState = {
  localRun: "idle" | LocalRunStatus;
  journal: "none" | DshJournalStatus;
  stopRequested: boolean;
  demoteRequested: boolean;
  pin: "none" | CoreRunPinState;
  dshInnerSettled: boolean;
  routedActive: boolean;
  lastResolvedInnerPresent: boolean;
  dshGeneratedOutput: GeneratedOutputKind;
  persistedOutput: GeneratedOutputKind;
  projectionCommitted: boolean;
  canonicallyCommitted: boolean;
  inboxPaused: boolean;
  truncated: boolean;
  lateStopOverrideAllowed: boolean;
  postDemoteHandoffFired: boolean;
  kernelInvariantViolation: boolean;
  postFinishedRunErrorCount: number;
  reopenedCompletedRunViolation: boolean;
  reopenedDemotedRunViolation: boolean;
  demotePausedInboxViolation: boolean;
  regressedCompletedPinViolation: boolean;
  staleWriteAfterTruncateViolation: boolean;
  unsettledCompletionViolation: boolean;
  settledWithoutProjectionViolation: boolean;
  lostPartialStopOutputViolation: boolean;
  recoverBlockedByPauseViolation: boolean;
  stoppedDeadlockViolation: boolean;
  falseEditedRejectViolation: boolean;
};

const initialHomomorphicState = (): HomomorphicSettlementState => ({
  localRun: "idle",
  journal: "none",
  stopRequested: false,
  demoteRequested: false,
  pin: "none",
  dshInnerSettled: false,
  routedActive: false,
  lastResolvedInnerPresent: false,
  dshGeneratedOutput: "none",
  persistedOutput: "none",
  projectionCommitted: false,
  canonicallyCommitted: false,
  inboxPaused: false,
  truncated: false,
  lateStopOverrideAllowed: false,
  postDemoteHandoffFired: false,
  kernelInvariantViolation: false,
  postFinishedRunErrorCount: 0,
  reopenedCompletedRunViolation: false,
  reopenedDemotedRunViolation: false,
  demotePausedInboxViolation: false,
  regressedCompletedPinViolation: false,
  staleWriteAfterTruncateViolation: false,
  unsettledCompletionViolation: false,
  settledWithoutProjectionViolation: false,
  lostPartialStopOutputViolation: false,
  recoverBlockedByPauseViolation: false,
  stoppedDeadlockViolation: false,
  falseEditedRejectViolation: false,
});

/** 通过真实 `EXECUTION_SETTLEMENT_PROTOCOL` 读取 `CoreRoutedAgent`（`active?.inner ?? lastResolvedInner`）快照。 */
function readHomomorphicProtocolSnapshot(
  s: Readonly<HomomorphicSettlementState>,
): ExecutionSettlementSnapshot {
  const innerAgent: ExecutionSettlementParticipant = {
    [EXECUTION_SETTLEMENT_PROTOCOL]: () => ({
      kind: "persistent_kernel",
      kernel: "dsh",
      acknowledgesStop: true,
      settled: s.dshInnerSettled,
    }),
  };
  const routedAgent: ExecutionSettlementParticipant = {
    [EXECUTION_SETTLEMENT_PROTOCOL]: () =>
      readExecutionSettlement(
        s.routedActive
          ? innerAgent
          : s.lastResolvedInnerPresent
            ? innerAgent
            : null,
      ),
  };
  return readExecutionSettlement(routedAgent);
}

function runProductionFinally(
  s: Readonly<HomomorphicSettlementState>,
  params: {
    stopIntent: StopIntent;
    projection: ProjectionCommitState;
    executionFailed: boolean;
    outputToPersist: GeneratedOutputKind;
  },
): HomomorphicSettlementState {
  const input = {
    stopIntent: params.stopIntent,
    projection: params.projection,
    executionFailed: params.executionFailed,
    settlement: readHomomorphicProtocolSnapshot(s),
  } as const;
  const plan = decideFinalSettlement(input);
  const invViolation = checkSettlementInvariants(input, plan);
  const committed = params.projection.kind === "committed";
  const nextJournal: "none" | DshJournalStatus =
    plan.settleDshJournal &&
    (s.journal === "admitting" ||
      s.journal === "observing" ||
      s.journal === "projecting")
      ? "settled"
      : s.journal;
  const nextStopRequested =
    s.stopRequested || (plan.markDshStopRequested && nextJournal !== "settled");
  const nextInboxPaused = s.inboxPaused || plan.inboxOutcome !== "answered";
  const nextCanonicallyCommitted =
    s.canonicallyCommitted ||
    (committed && plan.localRunStatus === "finished");
  const demotePausedOrBroken =
    params.stopIntent === "handoff_demote" &&
    committed &&
    (plan.localRunStatus !== "demoted" ||
      plan.inboxOutcome !== "answered" ||
      plan.commandStatus !== "settled" ||
      plan.fireOnRunCommitted ||
      plan.firePostDemoteHandoff !== true ||
      plan.allowLateStopLocalOverride);
  return {
    ...s,
    localRun: plan.localRunStatus,
    journal: nextJournal,
    stopRequested: nextStopRequested,
    persistedOutput: committed ? params.outputToPersist : s.persistedOutput,
    projectionCommitted: committed,
    canonicallyCommitted: nextCanonicallyCommitted,
    inboxPaused: nextInboxPaused,
    lateStopOverrideAllowed: plan.allowLateStopLocalOverride,
    postDemoteHandoffFired:
      s.postDemoteHandoffFired || Boolean(plan.firePostDemoteHandoff),
    kernelInvariantViolation:
      s.kernelInvariantViolation || invViolation !== null,
    demotePausedInboxViolation:
      s.demotePausedInboxViolation || demotePausedOrBroken,
    settledWithoutProjectionViolation:
      s.settledWithoutProjectionViolation ||
      (!committed && (nextJournal === "settled" || plan.localRunStatus !== "error")),
  };
}

function applyHomomorphicRunnerRecover(
  s: Readonly<HomomorphicSettlementState>,
): HomomorphicSettlementState {
  if (s.localRun === "idle" || s.journal === "none") return { ...s };
  const admission = decideRecoveryAdmission({
    existingLocalStatus: s.localRun,
    dshRow: {
      status: s.journal,
      stopRequested: s.stopRequested,
    },
  });

  if (admission.kind === "reconcile_terminal") {
    const shouldSettle = admission.settleDshStatuses.includes(s.journal);
    const nextJournal: DshJournalStatus = shouldSettle ? "settled" : s.journal;
    const stillStuckStopped =
      s.localRun === "stopped" &&
      (nextJournal === "admitting" || nextJournal === "observing");
    return {
      ...s,
      journal: nextJournal,
      stoppedDeadlockViolation: s.stoppedDeadlockViolation || stillStuckStopped,
    };
  }

  // admission.kind === "reopen"
  const pauseDecision = decideInboxPauseGate({
    inboxPaused: s.inboxPaused,
    hasExplicitResume: false,
    hasFreshUserMessage: false,
    isServerContinuation: false,
    stopIntent: admission.stopIntent,
    recoveringDshStatus: s.journal,
  });
  if (pauseDecision.kind === "reject_paused" || pauseDecision.unpauseInbox) {
    return {
      ...s,
      recoverBlockedByPauseViolation: true,
    };
  }

  const reopenedCompleted = s.localRun === "finished" || s.canonicallyCommitted;
  const reopenedDemoted = s.localRun === "demoted";
  if (reopenedDemoted) {
    return {
      ...s,
      reopenedDemotedRunViolation: true,
    };
  }
  const effectiveStopRequested =
    s.stopRequested || admission.ensureDshStopRequested;
  const bindingGate = decideRecoveredBindingGate({
    recoveredRevision: 1,
    truncationFloor: s.truncated ? 2 : 1,
    activeBindingMatches: !s.truncated,
    truncationWatermarkMatches: !s.truncated,
    recoveredStopRequested: effectiveStopRequested,
    pin:
      s.pin === "none"
        ? null
        : { canonicalTarget: "native:dsh", state: s.pin },
    canonicallyCommitted: s.canonicallyCommitted,
  });

  if (bindingGate.kind === "reject_edited") {
    const nextPin =
      s.pin === "none"
        ? "none"
        : transitionCorePinGuarded(s.pin, "failed", ACTIVE_CORE_PIN_STATES);
    const afterDsh: HomomorphicSettlementState = {
      ...s,
      stopRequested: effectiveStopRequested,
      journal: bindingGate.journalNextStatus,
      pin: nextPin,
      dshInnerSettled: true,
      routedActive: false,
      lastResolvedInnerPresent: true,
      postFinishedRunErrorCount:
        s.postFinishedRunErrorCount + (s.canonicallyCommitted ? 1 : 0),
      reopenedCompletedRunViolation:
        s.reopenedCompletedRunViolation || reopenedCompleted,
      regressedCompletedPinViolation:
        s.regressedCompletedPinViolation ||
        (s.pin === "completed" && nextPin !== "completed"),
      falseEditedRejectViolation:
        s.falseEditedRejectViolation || !s.truncated,
    };
    return runProductionFinally(afterDsh, {
      stopIntent: admission.stopIntent,
      projection: { kind: "committed", snapshotSequence: 3n },
      executionFailed: true,
      outputToPersist: s.persistedOutput,
    });
  }

  if (bindingGate.kind === "quiet_settle_completed") {
    const afterDsh: HomomorphicSettlementState = {
      ...s,
      journal: bindingGate.journalNextStatus,
      dshInnerSettled: bindingGate.markExecutionSettled,
      routedActive: false,
      lastResolvedInnerPresent: true,
    };
    return runProductionFinally(afterDsh, {
      stopIntent: admission.stopIntent,
      projection: { kind: "committed", snapshotSequence: 3n },
      executionFailed: false,
      outputToPersist: s.persistedOutput,
    });
  }

  if (
    bindingGate.kind === "fail_closed_completed" ||
    bindingGate.kind === "fail_closed_terminated"
  ) {
    const nextPin =
      s.pin === "none"
        ? "none"
        : transitionCorePinGuarded(s.pin, "failed", ACTIVE_CORE_PIN_STATES);
    const afterDsh: HomomorphicSettlementState = {
      ...s,
      journal: bindingGate.journalNextStatus,
      pin: nextPin,
      dshInnerSettled: bindingGate.markExecutionSettled,
      routedActive: false,
      lastResolvedInnerPresent: true,
      regressedCompletedPinViolation:
        s.regressedCompletedPinViolation ||
        (s.pin === "completed" && nextPin !== "completed"),
    };
    return runProductionFinally(afterDsh, {
      stopIntent: admission.stopIntent,
      projection: { kind: "committed", snapshotSequence: 3n },
      executionFailed: true,
      outputToPersist: s.persistedOutput,
    });
  }

  // bindingGate.kind === "resume_dsh"
  const replayedOutput: GeneratedOutputKind =
    s.dshGeneratedOutput !== "none"
      ? s.dshGeneratedOutput
      : bindingGate.forceAbort
        ? "partial_before_stop"
        : "full_reply";
  const nextPin =
    s.pin === "none"
      ? "none"
      : bindingGate.forceAbort
        ? transitionCorePinGuarded(s.pin, "cancelled", ACTIVE_CORE_PIN_STATES)
        : s.pin;
  const afterReplay: HomomorphicSettlementState = {
    ...s,
    stopRequested: effectiveStopRequested,
    journal: "projecting",
    pin: nextPin,
    dshInnerSettled: true,
    routedActive: false,
    lastResolvedInnerPresent: true,
    dshGeneratedOutput: replayedOutput,
    staleWriteAfterTruncateViolation:
      s.staleWriteAfterTruncateViolation || s.truncated,
    regressedCompletedPinViolation:
      s.regressedCompletedPinViolation ||
      (s.pin === "completed" && nextPin !== "completed"),
  };
  return runProductionFinally(afterReplay, {
    stopIntent: admission.stopIntent,
    projection: { kind: "committed", snapshotSequence: 3n },
    executionFailed: false,
    outputToPersist: replayedOutput,
  });
}

const dshSettlementHomomorphicModel: StateModel<HomomorphicSettlementState> = {
  name: "dsh-settlement-kernel-homomorphic",
  initial: initialHomomorphicState,
  canonicalize: (s) =>
    [
      s.localRun,
      s.journal,
      s.stopRequested ? 1 : 0,
      s.demoteRequested ? 1 : 0,
      s.pin,
      s.dshInnerSettled ? 1 : 0,
      s.routedActive ? 1 : 0,
      s.lastResolvedInnerPresent ? 1 : 0,
      s.dshGeneratedOutput,
      s.persistedOutput,
      s.projectionCommitted ? 1 : 0,
      s.canonicallyCommitted ? 1 : 0,
      s.inboxPaused ? 1 : 0,
      s.truncated ? 1 : 0,
      s.lateStopOverrideAllowed ? 1 : 0,
      s.postDemoteHandoffFired ? 1 : 0,
      s.kernelInvariantViolation ? 1 : 0,
      s.postFinishedRunErrorCount,
      s.reopenedCompletedRunViolation ? 1 : 0,
      s.reopenedDemotedRunViolation ? 1 : 0,
      s.demotePausedInboxViolation ? 1 : 0,
      s.regressedCompletedPinViolation ? 1 : 0,
      s.staleWriteAfterTruncateViolation ? 1 : 0,
      s.unsettledCompletionViolation ? 1 : 0,
      s.settledWithoutProjectionViolation ? 1 : 0,
      s.lostPartialStopOutputViolation ? 1 : 0,
      s.recoverBlockedByPauseViolation ? 1 : 0,
      s.stoppedDeadlockViolation ? 1 : 0,
      s.falseEditedRejectViolation ? 1 : 0,
    ].join("|"),
  isTerminal: (s) =>
    ((s.localRun === "finished" ||
      s.localRun === "stopped" ||
      s.localRun === "demoted") &&
      s.journal === "settled" &&
      !(
        s.localRun === "finished" &&
        s.canonicallyCommitted &&
        s.pin === "running"
      )) ||
    ((s.localRun === "error" || s.localRun === "stopped") &&
      s.journal === "interrupted"),
  transitions: [
    {
      name: "start_dsh_run",
      guard: (s) => s.localRun === "idle" && s.journal === "none",
      apply: (s) => ({
        ...s,
        localRun: "running",
        journal: "admitting",
        pin: "admitted",
        routedActive: true,
        lastResolvedInnerPresent: true,
      }),
    },
    {
      name: "enter_observing",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "admitting" &&
        s.pin !== "none",
      apply: (s) => ({
        ...s,
        journal: "observing",
        pin:
          s.pin === "none"
            ? "none"
            : transitionCorePinGuarded(
                s.pin,
                "running",
                ACTIVE_CORE_PIN_STATES,
              ),
      }),
    },
    {
      name: "dsh_transient_disconnect_keep_observing",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.dshInnerSettled &&
        !s.truncated &&
        !s.stopRequested,
      apply: (s) => {
        // 暗坑 C：DSH 短暂失联未终结（dshInnerSettled=false）时保留 observing 与 pin='running' 待恢复。
        const disconnected: HomomorphicSettlementState = {
          ...s,
          routedActive: false,
        };
        return runProductionFinally(disconnected, {
          stopIntent: "none",
          projection: { kind: "committed", snapshotSequence: 1n },
          executionFailed: true,
          outputToPersist: "none",
        });
      },
    },
    {
      name: "guarded_persistence_error_abort",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.dshInnerSettled,
      apply: (s) => {
        // 流式持久化异常触发 guarded() 调用 agent.abortRun()，未置 stopRequested，
        // DSH 收尾标 projecting + pin='cancelled'，finally 因 uncommitted 落 error 且保留待恢复。
        const aborted: HomomorphicSettlementState = {
          ...s,
          journal: "projecting",
          dshInnerSettled: true,
          routedActive: false,
          pin:
            s.pin === "none"
              ? "none"
              : transitionCorePinGuarded(
                  s.pin,
                  "cancelled",
                  ACTIVE_CORE_PIN_STATES,
                ),
        };
        return runProductionFinally(aborted, {
          stopIntent: "none",
          projection: { kind: "uncommitted", reason: "persistence_error" },
          executionFailed: true,
          outputToPersist: "none",
        });
      },
    },
    {
      name: "dsh_failed_at_projecting_snapshot_fail",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.dshInnerSettled,
      apply: (s) => {
        // DSH 异常终结标 projecting + pin='failed'，随后本地最终快照写库失败（uncommitted）。
        const failedAtProjecting: HomomorphicSettlementState = {
          ...s,
          journal: "projecting",
          dshInnerSettled: true,
          routedActive: false,
          pin:
            s.pin === "none"
              ? "none"
              : transitionCorePinGuarded(
                  s.pin,
                  "failed",
                  ACTIVE_CORE_PIN_STATES,
                ),
        };
        return runProductionFinally(failedAtProjecting, {
          stopIntent: "none",
          projection: { kind: "uncommitted", reason: "persistence_error" },
          executionFailed: true,
          outputToPersist: "none",
        });
      },
    },
    {
      name: "dsh_normal_complete_teardown",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.dshInnerSettled,
      apply: (s) => ({
        ...s,
        journal: "projecting",
        dshInnerSettled: true,
        routedActive: false,
        dshGeneratedOutput: "full_reply",
      }),
    },
    {
      name: "runner_finally_normal_commit",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        !s.stopRequested &&
        !s.routedActive &&
        s.dshGeneratedOutput === "full_reply",
      apply: (s) => {
        const next = runProductionFinally(s, {
          stopIntent: "none",
          projection: { kind: "committed", snapshotSequence: 2n },
          executionFailed: false,
          outputToPersist: "full_reply",
        });
        return {
          ...next,
          unsettledCompletionViolation:
            next.unsettledCompletionViolation || next.journal !== "settled",
        };
      },
    },
    {
      name: "runner_finally_normal_snapshot_fail",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        !s.stopRequested &&
        !s.routedActive &&
        s.dshGeneratedOutput === "full_reply",
      apply: (s) =>
        runProductionFinally(s, {
          stopIntent: "none",
          projection: {
            kind: "uncommitted",
            reason: "persistence_error",
          },
          executionFailed: true,
          outputToPersist: "full_reply",
        }),
    },
    {
      name: "dsh_stop_at_projecting_teardown",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.dshInnerSettled,
      apply: (s) => ({
        ...s,
        stopRequested: true,
        journal: "projecting",
        dshInnerSettled: true,
        routedActive: false,
        dshGeneratedOutput: "partial_before_stop",
        // 暗坑 B：Stop 在本地快照提交前已把 pin 置为 cancelled。
        pin:
          s.pin === "none"
            ? "none"
            : transitionCorePinGuarded(
                s.pin,
                "cancelled",
                ACTIVE_CORE_PIN_STATES,
              ),
      }),
    },
    {
      name: "runner_finally_stop_commit",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        s.stopRequested &&
        !s.routedActive &&
        s.dshGeneratedOutput === "partial_before_stop",
      apply: (s) =>
        runProductionFinally(s, {
          stopIntent: "user_stop",
          projection: { kind: "committed", snapshotSequence: 2n },
          executionFailed: false,
          outputToPersist: "partial_before_stop",
        }),
    },
    {
      name: "runner_finally_stop_snapshot_fail",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        s.stopRequested &&
        !s.routedActive &&
        s.dshGeneratedOutput === "partial_before_stop",
      apply: (s) =>
        // Codex R2 P1：Stop 路径最终快照写库失败，必须落 local='error' 且保留 projecting + stopRequested=true。
        runProductionFinally(s, {
          stopIntent: "user_stop",
          projection: {
            kind: "uncommitted",
            reason: "persistence_error",
          },
          executionFailed: true,
          outputToPersist: "partial_before_stop",
        }),
    },
    {
      name: "runner_late_stop_reconcile_on_uncommitted",
      guard: (s) =>
        s.localRun === "error" &&
        s.journal === "projecting" &&
        !s.projectionCommitted &&
        !s.stopRequested,
      apply: (s) => {
        // 暗坑 A：finally 尾部晚到 Stop 对账受 allowLateStopLocalOverride 门控，未提交投影绝不可改写为 stopped。
        const nextLocalRun: LocalRunStatus = s.lateStopOverrideAllowed
          ? "stopped"
          : s.localRun === "idle"
            ? "error"
            : s.localRun;
        return {
          ...s,
          localRun: nextLocalRun,
          stopRequested: true,
          inboxPaused: true,
          settledWithoutProjectionViolation:
            s.settledWithoutProjectionViolation || nextLocalRun === "stopped",
        };
      },
    },
    {
      name: "dsh_demote_at_projecting_teardown",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.demoteRequested &&
        !s.dshInnerSettled,
      apply: (s) => ({
        ...s,
        demoteRequested: true,
        journal: "projecting",
        dshInnerSettled: true,
        routedActive: false,
        dshGeneratedOutput: "partial_before_stop",
      }),
    },
    {
      name: "runner_finally_demote_commit",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        s.demoteRequested &&
        !s.stopRequested &&
        !s.routedActive,
      apply: (s) =>
        runProductionFinally(s, {
          stopIntent: "handoff_demote",
          projection: { kind: "committed", snapshotSequence: 2n },
          executionFailed: false,
          outputToPersist: "partial_before_stop",
        }),
    },
    {
      name: "runner_finally_demote_snapshot_fail",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        s.demoteRequested &&
        !s.stopRequested &&
        !s.routedActive,
      apply: (s) =>
        runProductionFinally(s, {
          stopIntent: "handoff_demote",
          projection: {
            kind: "uncommitted",
            reason: "persistence_error",
          },
          executionFailed: true,
          outputToPersist: "partial_before_stop",
        }),
    },
    {
      name: "demote_while_dsh_unreachable",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.truncated &&
        !s.stopRequested &&
        !s.demoteRequested &&
        !s.dshInnerSettled,
      apply: (s) => {
        const detached: HomomorphicSettlementState = {
          ...s,
          demoteRequested: true,
          dshInnerSettled: false,
          routedActive: false,
        };
        return runProductionFinally(detached, {
          stopIntent: "handoff_demote",
          projection: { kind: "committed", snapshotSequence: 1n },
          executionFailed: false,
          outputToPersist: "none",
        });
      },
    },
    {
      name: "stop_while_dsh_unreachable",
      guard: (s) =>
        s.localRun === "running" &&
        (s.journal === "admitting" || s.journal === "observing") &&
        !s.truncated &&
        !s.stopRequested &&
        !s.dshInnerSettled,
      apply: (s) => {
        const detached: HomomorphicSettlementState = {
          ...s,
          stopRequested: true,
          dshInnerSettled: false,
          routedActive: false,
        };
        return runProductionFinally(detached, {
          stopIntent: "user_stop",
          projection: { kind: "committed", snapshotSequence: 1n },
          executionFailed: false,
          outputToPersist: "none",
        });
      },
    },
    {
      name: "crash_window_finished_with_stale_projecting",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "projecting" &&
        !s.stopRequested &&
        s.dshInnerSettled,
      apply: (s) => ({
        ...s,
        localRun: "finished",
        persistedOutput: s.dshGeneratedOutput,
        projectionCommitted: true,
        canonicallyCommitted: true,
        pin: "completed",
      }),
    },
    {
      name: "post_commit_promote_pin",
      guard: (s) =>
        s.localRun === "finished" &&
        s.canonicallyCommitted &&
        s.pin === "running",
      apply: (s) => ({ ...s, pin: "completed" }),
    },
    {
      name: "user_truncate_before_settlement",
      guard: (s) =>
        ((s.localRun === "running" &&
          (s.journal === "admitting" || s.journal === "observing")) ||
          (s.localRun === "error" &&
            s.journal === "projecting" &&
            s.stopRequested)) &&
        !s.canonicallyCommitted &&
        !s.truncated,
      apply: (s) => ({ ...s, routedActive: false, truncated: true }),
    },
    {
      name: "anomalous_completed_pin_before_canonical_commit",
      guard: (s) =>
        s.localRun === "running" &&
        s.journal === "observing" &&
        !s.canonicallyCommitted &&
        !s.truncated &&
        !s.stopRequested &&
        s.pin === "running",
      apply: (s) => ({ ...s, pin: "completed" }),
    },
    {
      name: "journal_reconcile_settled",
      guard: (s) =>
        s.localRun === "finished" &&
        s.canonicallyCommitted &&
        (s.journal === "admitting" ||
          s.journal === "observing" ||
          s.journal === "projecting"),
      apply: (s) => ({ ...s, journal: "settled" }),
    },
    {
      name: "direct_runner_recover",
      guard: (s) =>
        (s.journal === "admitting" ||
          s.journal === "observing" ||
          s.journal === "projecting") &&
        !(s.localRun === "running" && s.routedActive),
      apply: (s) => {
        const next = applyHomomorphicRunnerRecover(s);
        const lostStopPartial =
          !next.truncated &&
          next.dshGeneratedOutput === "partial_before_stop" &&
          next.localRun === "stopped" &&
          next.journal === "settled" &&
          next.persistedOutput !== "partial_before_stop";
        return {
          ...next,
          lostPartialStopOutputViolation:
            next.lostPartialStopOutputViolation || lostStopPartial,
        };
      },
    },
  ],
  invariants: [
    {
      name: "layer5_kernel_invariants_always_hold",
      check: (s) => !s.kernelInvariantViolation,
    },
    {
      name: "no_post_finished_run_error",
      check: (s) =>
        s.postFinishedRunErrorCount === 0 ||
        `已完成回合被追加了 ${s.postFinishedRunErrorCount} 条 RUN_ERROR`,
    },
    {
      name: "never_reopen_completed_run",
      check: (s) => !s.reopenedCompletedRunViolation,
    },
    {
      name: "never_reopen_demoted_run",
      check: (s) => !s.reopenedDemotedRunViolation,
    },
    {
      name: "demoted_never_pauses_inbox",
      check: (s) => !s.demotePausedInboxViolation,
    },
    {
      name: "never_regress_completed_pin",
      check: (s) => !s.regressedCompletedPinViolation,
    },
    {
      name: "no_stale_write_after_truncate",
      check: (s) => !s.staleWriteAfterTruncateViolation,
    },
    {
      name: "normal_completion_always_settles_dsh",
      check: (s) => !s.unsettledCompletionViolation,
    },
    {
      name: "committed_before_terminal_and_dsh_settlement",
      check: (s) =>
        !s.settledWithoutProjectionViolation &&
        !(
          !s.projectionCommitted &&
          (s.localRun === "finished" ||
            s.localRun === "stopped" ||
            s.localRun === "demoted" ||
            s.journal === "settled")
        ),
    },
    {
      name: "stop_snapshot_failure_never_loses_partial_output",
      check: (s) => !s.lostPartialStopOutputViolation,
    },
    {
      name: "active_dsh_recovery_never_blocked_by_inbox_pause",
      check: (s) => !s.recoverBlockedByPauseViolation,
    },
    {
      name: "stopped_with_active_dsh_never_deadlocks",
      check: (s) => !s.stoppedDeadlockViolation,
    },
    {
      name: "reject_edited_only_on_true_truncation",
      check: (s) => !s.falseEditedRejectViolation,
    },
  ],
};

describe("formal: DSH settlement kernel homomorphic verification (Layer 4)", () => {
  test("BFS exhaustive verification proves Committed-Before-Terminal, R1/R2 snapshot-failure recovery, Catch A/B/C & zero dead transitions", () => {
    const result = assertModelHolds(dshSettlementHomomorphicModel, {
      maxStates: 20_000,
    });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThanOrEqual(25);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check 300 random traces + production kernel domain fuzzing satisfy all 8 algebraic invariants and converge cleanly", () => {
    const stopIntents: readonly StopIntent[] = [
      "none",
      "user_stop",
      "recover_stop",
      "handoff_demote",
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...stopIntents),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (stopIntent, committed, executionFailed, dshSettled) => {
          const input: FinalSettlementInput = {
            stopIntent,
            projection: committed
              ? { kind: "committed", snapshotSequence: 10n }
              : { kind: "uncommitted", reason: "persistence_error" },
            executionFailed,
            settlement: {
              kind: "persistent_kernel",
              kernel: "dsh",
              acknowledgesStop: true,
              settled: dshSettled,
            },
          };
          const plan = decideFinalSettlement(input);
          expect(checkSettlementInvariants(input, plan)).toBeNull();
          expect(
            plan.fireOnRunCommitted && Boolean(plan.firePostDemoteHandoff),
          ).toBe(false);
          if (!committed) {
            expect(plan.localRunStatus).toBe("error");
            expect(plan.settleDshJournal).toBe(false);
            expect(plan.allowLateStopLocalOverride).toBe(false);
            expect(plan.fireOnRunCommitted).toBe(false);
            expect(Boolean(plan.firePostDemoteHandoff)).toBe(false);
          } else if (stopIntent === "handoff_demote") {
            expect(plan.localRunStatus).toBe("demoted");
            expect(plan.inboxOutcome).toBe("answered");
            expect(plan.commandStatus).toBe("settled");
            expect(plan.fireOnRunCommitted).toBe(false);
            expect(plan.firePostDemoteHandoff).toBe(true);
            expect(plan.allowLateStopLocalOverride).toBe(false);
          }
        },
      ),
      { numRuns: 300 },
    );

    const dshStatuses: readonly (DshJournalStatus | null)[] = [
      null,
      "admitting",
      "observing",
      "projecting",
      "waiting",
      "settled",
      "interrupted",
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...dshStatuses),
        fc.boolean(),
        (dshStatus, stopRequested) => {
          const decision = decideRecoveryAdmission({
            existingLocalStatus: "demoted",
            dshRow: dshStatus
              ? { status: dshStatus, stopRequested }
              : null,
          });
          expect(decision.kind).toBe("reconcile_terminal");
          if (decision.kind === "reconcile_terminal") {
            expect(decision.reason).toBe("already_demoted");
          }
        },
      ),
      { numRuns: 100 },
    );

    const pinStates: readonly (CoreRunPinState | null)[] = [
      null,
      "admitted",
      "running",
      "awaiting_input",
      "stopping",
      "completed",
      "cancelled",
      "failed",
    ];
    const canonicalTargets = ["native:dsh", "provider:claude"] as const;
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(...pinStates),
        fc.constantFrom(...canonicalTargets),
        fc.boolean(),
        (
          recoveredRevision,
          truncationFloor,
          activeBindingMatches,
          truncationWatermarkMatches,
          recoveredStopRequested,
          pinState,
          canonicalTarget,
          canonicallyCommitted,
        ) => {
          const pin = pinState ? { canonicalTarget, state: pinState } : null;
          const decision = decideRecoveredBindingGate({
            recoveredRevision,
            truncationFloor,
            activeBindingMatches,
            truncationWatermarkMatches,
            recoveredStopRequested,
            pin,
            canonicallyCommitted,
          });
          const editedOrSuperseded =
            recoveredRevision < truncationFloor ||
            !activeBindingMatches ||
            !truncationWatermarkMatches ||
            (pin !== null && pin.canonicalTarget !== "native:dsh");

          expect(decision.kind === "reject_edited").toBe(editedOrSuperseded);
          if (decision.kind === "reject_edited") {
            expect(decision.errorMessage).toBe(
              CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
            );
          } else if (decision.kind === "fail_closed_completed") {
            expect(decision.errorMessage).toBe(
              STALE_COMPLETED_RUN_ERROR_MESSAGE,
            );
            expect(pinState).toBe("completed");
            expect(canonicallyCommitted).toBe(false);
          } else if (decision.kind === "fail_closed_terminated") {
            expect(decision.errorMessage).toBe(
              ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
            );
            expect(
              pinState === "failed" ||
                (pinState === "cancelled" && !recoveredStopRequested),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 400 },
    );

    const transitions = dshSettlementHomomorphicModel.transitions;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: transitions.length - 1 }), {
          minLength: 4,
          maxLength: 45,
        }),
        (picks) => {
          let state = initialHomomorphicState();
          for (const pick of picks) {
            const t = transitions[pick];
            if (!t?.guard(state)) continue;
            state = t.apply(state);
            for (const inv of dshSettlementHomomorphicModel.invariants) {
              expect(inv.check(state)).toBe(true);
            }
          }
          const recover = transitions.find(
            (t) => t.name === "direct_runner_recover",
          );
          if (recover?.guard(state)) {
            state = recover.apply(state);
          }
          for (const inv of dshSettlementHomomorphicModel.invariants) {
            expect(inv.check(state)).toBe(true);
          }
          if (state.localRun !== "running") {
            expect(state.journal).not.toBe("admitting");
            expect(state.journal).not.toBe("observing");
            expect(state.journal).not.toBe("projecting");
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
