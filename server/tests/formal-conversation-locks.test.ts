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
      s.dshActiveRun ?? "_", s.pendingStaleRelease ?? "_", s.stolenReleaseViolation ? 1 : 0,
    ].join("|"),
  transitions: buildTransitions(),
  isTerminal: (s) =>
    s.lockOwner === null &&
    s.dshActiveRun === null &&
    s.pendingStaleRelease === null &&
    RUN_IDS.every((r) => s.runs[r] !== "running" && s.runs[r] !== "stopping") &&
    (s.leaseEpoch >= MAX_EPOCH || RUN_IDS.every((r) => s.runs[r] === "completed" || s.runs[r] === "interrupted")),
  invariants: [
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
            state = t.apply(state);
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

type DshJournalPhase =
  | "none"
  | "observing"
  | "projecting"
  | "settled"
  | "interrupted";
type CanonicalRunPhase = "none" | "running" | "finished" | "stopped" | "error";
type CorePinPhase =
  | "admitted"
  | "running"
  | "stopping"
  | "completed"
  | "cancelled";

type DshSettlementState = {
  journal: DshJournalPhase;
  canonical: CanonicalRunPhase;
  hasTerminalEvent: boolean;
  corePin: CorePinPhase;
  stopRequested: boolean;
  bindingRevision: number;
  truncationFloor: number;
  activeBindingValid: boolean;
  observerActive: boolean;
  innerExecutionSettled: boolean;
  falseEditErrorViolation: boolean;
  staleWriteAfterEditViolation: boolean;
};

const initialDshSettlementState = (): DshSettlementState => ({
  journal: "none",
  canonical: "none",
  hasTerminalEvent: false,
  corePin: "admitted",
  stopRequested: false,
  bindingRevision: 0,
  truncationFloor: 1,
  activeBindingValid: false,
  observerActive: false,
  innerExecutionSettled: false,
  falseEditErrorViolation: false,
  staleWriteAfterEditViolation: false,
});

function isDshBindingEdited(s: Readonly<DshSettlementState>): boolean {
  return s.bindingRevision < s.truncationFloor || !s.activeBindingValid;
}

function canReconcileProjecting(s: Readonly<DshSettlementState>): boolean {
  return (
    s.journal === "projecting" &&
    (s.canonical === "finished" ||
      s.canonical === "stopped" ||
      s.canonical === "error") &&
    s.hasTerminalEvent
  );
}

const dshSettlementModel: StateModel<DshSettlementState> = {
  name: "dsh-journal-settlement-reconciliation-and-edit-conflict",
  initial: initialDshSettlementState,
  canonicalize: (s) =>
    [
      s.journal,
      s.canonical,
      s.hasTerminalEvent ? 1 : 0,
      s.corePin,
      s.stopRequested ? 1 : 0,
      s.bindingRevision,
      s.truncationFloor,
      s.activeBindingValid ? 1 : 0,
      s.observerActive ? 1 : 0,
      s.innerExecutionSettled ? 1 : 0,
      s.falseEditErrorViolation ? 1 : 0,
      s.staleWriteAfterEditViolation ? 1 : 0,
    ].join("|"),
  isTerminal: (s) =>
    !s.observerActive &&
    (s.journal === "settled" ||
      (isDshBindingEdited(s) && s.journal === "interrupted")),
  transitions: [
    {
      name: "start_dsh_run",
      guard: (s) => s.journal === "none",
      apply: (s) => ({
        ...s,
        journal: "observing",
        canonical: "running",
        corePin: "running",
        bindingRevision: s.truncationFloor,
        activeBindingValid: true,
        observerActive: true,
        innerExecutionSettled: false,
      }),
    },
    {
      name: "request_stop_active",
      guard: (s) =>
        s.observerActive &&
        !s.stopRequested &&
        (s.journal === "observing" || s.journal === "projecting"),
      apply: (s) => ({
        ...s,
        stopRequested: true,
        corePin: s.corePin === "running" ? "stopping" : s.corePin,
      }),
    },
    {
      name: "dsh_finish_to_projecting",
      guard: (s) => s.observerActive && s.journal === "observing",
      apply: (s) => ({
        ...s,
        journal: "projecting",
        innerExecutionSettled: true,
      }),
    },
    {
      name: "commit_canonical_and_settle",
      guard: (s) =>
        s.observerActive &&
        s.journal === "projecting" &&
        s.innerExecutionSettled &&
        !isDshBindingEdited(s),
      apply: (s) => ({
        ...s,
        canonical: s.stopRequested ? "stopped" : "finished",
        hasTerminalEvent: true,
        journal: "settled",
        corePin: s.stopRequested ? "cancelled" : s.corePin,
        observerActive: false,
      }),
    },
    {
      name: "crash_after_canonical_commit_before_dsh_settle",
      guard: (s) =>
        s.observerActive &&
        s.journal === "projecting" &&
        s.innerExecutionSettled &&
        !s.stopRequested &&
        !isDshBindingEdited(s),
      apply: (s) => ({
        ...s,
        canonical: "finished",
        hasTerminalEvent: true,
        journal: "projecting",
        observerActive: false,
      }),
    },
    {
      name: "transient_disconnect_during_observing",
      guard: (s) => s.observerActive && s.journal === "observing",
      apply: (s) => ({
        ...s,
        // Unsettled disconnect writes canonical error + RUN_ERROR, leaves journal 'observing',
        // and keeps corePin non-terminal ('stopping' when aborted, otherwise 'running').
        canonical: "error",
        hasTerminalEvent: true,
        corePin: s.stopRequested ? "stopping" : s.corePin,
        observerActive: false,
        innerExecutionSettled: false,
      }),
    },
    {
      name: "crash_before_canonical_commit_projecting",
      guard: (s) =>
        s.observerActive && s.journal === "projecting" && !s.stopRequested,
      apply: (s) => ({
        ...s,
        observerActive: false,
      }),
    },
    {
      name: "promote_core_pin_on_commit",
      guard: (s) =>
        s.canonical === "finished" &&
        s.hasTerminalEvent &&
        s.corePin === "running" &&
        !isDshBindingEdited(s),
      apply: (s) => ({
        ...s,
        corePin: "completed",
      }),
    },
    {
      name: "user_edit_truncate",
      guard: (s) =>
        s.truncationFloor === 1 && s.journal !== "none" && !s.observerActive,
      apply: (s) => ({
        ...s,
        truncationFloor: 2,
        activeBindingValid: false,
        journal:
          s.journal === "observing" || s.journal === "projecting"
            ? "interrupted"
            : s.journal,
      }),
    },
    {
      name: "recovery_sweep_reconcile_or_reattach",
      guard: (s) =>
        !s.observerActive &&
        (s.journal === "observing" || s.journal === "projecting"),
      apply: (s) => {
        // Step 1: journal.reconcile() settles ONLY already-committed 'projecting' runs.
        // An unsettled 'observing' run with canonical === 'error' + terminal event MUST NOT settle here.
        if (canReconcileProjecting(s)) {
          return { ...s, journal: "settled" };
        }
        // Step 2: DshRuntimeAgent recovery guard checks real binding revision/active state & runPin state.
        const bindingEdited = isDshBindingEdited(s);
        if (bindingEdited) {
          return { ...s, journal: "interrupted" };
        }
        if (s.corePin === "completed" || s.corePin === "cancelled") {
          // Would falsely throw "这段对话已被编辑，旧版本的执行不能写入当前对话。"
          return {
            ...s,
            journal: "interrupted",
            falseEditErrorViolation: true,
          };
        }
        return {
          ...s,
          observerActive: true,
          canonical: "running",
          journal: "projecting",
          innerExecutionSettled: true,
        };
      },
    },
    {
      name: "stale_recovery_probe_after_edit",
      guard: (s) =>
        s.truncationFloor > 1 &&
        !s.observerActive &&
        (s.journal === "interrupted" || s.journal === "settled"),
      apply: (s) => {
        // Evaluate the real revision/active-binding guard for both interrupted and settled-then-edited runs.
        const guardRejects =
          s.bindingRevision < s.truncationFloor || !s.activeBindingValid;
        return {
          ...s,
          staleWriteAfterEditViolation:
            s.staleWriteAfterEditViolation || !guardRejects,
        };
      },
    },
  ],
  invariants: [
    {
      name: "no_false_edit_error_after_commit_or_stop_disconnect",
      check: (s) =>
        !s.falseEditErrorViolation ||
        "未编辑的 DSH 回合（含崩溃窗口或断线中停止恢复）被误判为对话已编辑",
    },
    {
      name: "no_stale_write_after_edit",
      check: (s) =>
        !s.staleWriteAfterEditViolation || "已编辑对话未通过 revision/binding 守卫拦截旧版本恢复写入",
    },
    {
      name: "settled_implies_execution_settled_and_terminal_commit",
      check: (s) =>
        s.journal !== "settled" ||
        (s.innerExecutionSettled &&
          (s.canonical === "finished" ||
            s.canonical === "stopped" ||
            s.canonical === "error") &&
          s.hasTerminalEvent) ||
        "未完成执行或未完成 canonical 提交的 DSH 回合被误标为 settled",
    },
  ],
};

describe("formal: DSH journal settlement, reconciliation & edit-conflict safety", () => {
  test("BFS exhaustive verification proves zero false edit-conflict errors, stop-disconnect recovery, crash-window convergence & strict edit rejection", () => {
    const result = assertModelHolds(dshSettlementModel, { maxStates: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThanOrEqual(25);
    expect(result.deadTransitions).toEqual([]);
    expect(
      result.firedTransitions.transient_disconnect_during_observing,
    ).toBeGreaterThan(0);
    expect(result.firedTransitions.request_stop_active).toBeGreaterThan(0);
    expect(
      result.firedTransitions.stale_recovery_probe_after_edit,
    ).toBeGreaterThan(0);
  });

  test("fast-check random traces preserve settlement and edit-conflict invariants", () => {
    const transitions = dshSettlementModel.transitions;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: transitions.length - 1 }), {
          minLength: 5,
          maxLength: 50,
        }),
        (picks) => {
          let state = initialDshSettlementState();
          for (const pick of picks) {
            const t = transitions[pick];
            if (!t?.guard(state)) continue;
            state = t.apply(state);
            for (const inv of dshSettlementModel.invariants) {
              expect(inv.check(state)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

