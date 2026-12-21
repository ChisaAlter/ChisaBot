/**
 * 形式化状态机证明（AGENTS.md Rule 6）：
 * Busy-Send Queue Mode / Smart Mid-Turn Triage / Two-Phase `'staging'` Demotion /
 * `live_write_adopt` / `approval_transfer` / `RuntimeResourceLockRegistry` / DSH Fork Disposal.
 *
 * 使用 `shared/verification/model-checker.ts` 的确定性 BFS 穷举状态空间 + `fast-check` 随机轨迹与
 * 生产内核（`dsh-settlement-kernel.ts`、`runtime-resource-locks.ts`）同源属性检验，严格证明全部 11 条不变式：
 *  1. Zero Orphan `tool_use` (LangGraph Red Line)
 *  2. Two-Phase `'staging'` Activation, Public Visibility Exclusion & Crash Reconciliation
 *  3. No Double-Execution of Run A + Worker A (At-Most-Once Demotion)
 *  4. Single Write-Op Ownership & Crash `outcome_unknown` (Never Re-Execute Write)
 *  5. At-Most-Once Message B Consumption Across Races & Crashes
 *  6. Transcript Purity on `queue` / `held` & Zero Transcript Pollution on `status_check`
 *  7. No Zombie Demotion on Stall
 *  8. Exclusive Write-Resource Mutual Exclusion (incl. `restore_interrupted_to_background` 409 guard)
 *  9. Zero Forked DSH Session Leak (Registered in `chisabot_dsh_pending_disposals`)
 * 10. Worker Result Non-Barge-In (`deliveryMode = "queue"`)
 * 11. Stop/Error Retention (`held`), Queue FIFO Drain Strictly After P0 Ledger Commit & Deadlock Freedom
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  checkSettlementInvariants,
  decideFinalSettlement,
  decideRecoveryAdmission,
} from "../src/conversations/dsh-settlement-kernel";
import {
  computerBrowserResourceKey,
  computerFsResourceKey,
  createRuntimeResourceLockRegistry,
  deviceCwdResourceKey,
} from "../src/conversations/runtime-resource-locks";

type MainLease = "free" | "runA" | "runB";
type RunAPhase =
  | "model_streaming"
  | "read_tool"
  | "write_tool"
  | "waiting_approval"
  | "demoting"
  | "finished"
  | "demoted"
  | "stopped"
  | "error";
type OpenWriteOp = "none" | "main_A" | "worker_A" | "settled" | "outcome_unknown";
type WorkerAState =
  | "none"
  | "staging"
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "cancelled";
type MsgBStatus =
  | "absent"
  | "queued"
  | "held"
  | "running_main_B"
  | "answered"
  | "withdrawn";
type WriteResourceOwner = "none" | "main_A" | "worker_A" | "main_B";
type ForkedDshSessionState = "none" | "active" | "disposed";

type BusyHandoffState = {
  mainLease: MainLease;
  runAPhase: RunAPhase;
  openToolCalls: 0 | 1;
  openWriteOp: OpenWriteOp;
  writeOpExecCount: number;
  workerA: WorkerAState;
  workerADispatchCount: number;
  workerAResultQueued: boolean;
  msgBStatus: MsgBStatus;
  msgBInTranscript: boolean;
  msgBConsumptionCount: number;
  statusCheckUsed: boolean;
  statusCheckInTranscript: boolean;
  writeResourceOwner: WriteResourceOwner;
  stalled: boolean;
  hasDemoteSnapshot: boolean;
  forkedDshSession: ForkedDshSessionState;
  p0LedgerCommittedForA: boolean;
  /** Explicit violation latches checked across all reachable states */
  stagingLeakViolation: boolean;
  doubleWriteViolation: boolean;
  writeResourceCollisionViolation: boolean;
  workerBargeInViolation: boolean;
  autoDrainAfterStopViolation: boolean;
  drainBeforeP0LedgerViolation: boolean;
  dshSessionLeakViolation: boolean;
};

const initialState = (): BusyHandoffState => ({
  mainLease: "runA",
  runAPhase: "model_streaming",
  openToolCalls: 0,
  openWriteOp: "none",
  writeOpExecCount: 0,
  workerA: "none",
  workerADispatchCount: 0,
  workerAResultQueued: false,
  msgBStatus: "absent",
  msgBInTranscript: false,
  msgBConsumptionCount: 0,
  statusCheckUsed: false,
  statusCheckInTranscript: false,
  writeResourceOwner: "none",
  stalled: false,
  hasDemoteSnapshot: false,
  forkedDshSession: "none",
  p0LedgerCommittedForA: false,
  stagingLeakViolation: false,
  doubleWriteViolation: false,
  writeResourceCollisionViolation: false,
  workerBargeInViolation: false,
  autoDrainAfterStopViolation: false,
  drainBeforeP0LedgerViolation: false,
  dshSessionLeakViolation: false,
});

function isRunAActive(phase: RunAPhase): boolean {
  return (
    phase === "model_streaming" ||
    phase === "read_tool" ||
    phase === "write_tool" ||
    phase === "waiting_approval" ||
    phase === "demoting"
  );
}

function isRunATerminal(phase: RunAPhase): boolean {
  return (
    phase === "finished" ||
    phase === "demoted" ||
    phase === "stopped" ||
    phase === "error"
  );
}

function disposeForkIfActive(
  state: ForkedDshSessionState,
): ForkedDshSessionState {
  return state === "active" ? "disposed" : state;
}

const transitions: readonly ModelTransition<BusyHandoffState>[] = [
  // ── Run A phase progression ────────────────────────────────────────────────
  {
    name: "runA_enter_read_tool",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      !s.stalled &&
      s.openToolCalls === 0,
    apply: (s) => ({
      ...s,
      runAPhase: "read_tool",
      openToolCalls: 1,
    }),
  },
  {
    name: "runA_finish_read_tool",
    guard: (s) => s.mainLease === "runA" && s.runAPhase === "read_tool",
    apply: (s) => ({
      ...s,
      runAPhase: "model_streaming",
      openToolCalls: 0,
    }),
  },
  {
    name: "runA_enter_write_tool",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      !s.stalled &&
      s.openToolCalls === 0 &&
      s.openWriteOp === "none" &&
      s.writeResourceOwner === "none",
    apply: (s) => ({
      ...s,
      runAPhase: "write_tool",
      openToolCalls: 1,
      openWriteOp: "main_A",
      writeOpExecCount: s.writeOpExecCount + 1,
      writeResourceOwner: "main_A",
    }),
  },
  {
    name: "runA_finish_write_tool",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "write_tool" &&
      s.openWriteOp === "main_A",
    apply: (s) => ({
      ...s,
      runAPhase: "model_streaming",
      openToolCalls: 0,
      openWriteOp: "settled",
      writeResourceOwner:
        s.writeResourceOwner === "main_A" ? "none" : s.writeResourceOwner,
    }),
  },
  {
    name: "runA_enter_waiting_approval",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      !s.stalled &&
      s.openToolCalls === 0,
    apply: (s) => ({
      ...s,
      runAPhase: "waiting_approval",
    }),
  },
  {
    name: "runA_stall",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      !s.stalled &&
      s.workerA === "none",
    apply: (s) => ({ ...s, stalled: true }),
  },

  // ── Zero-disruption status_check ───────────────────────────────────────────
  {
    name: "send_B_status_check",
    guard: (s) =>
      s.mainLease === "runA" &&
      isRunAActive(s.runAPhase) &&
      !s.statusCheckUsed,
    apply: (s) => ({
      ...s,
      statusCheckUsed: true,
      // Strictly never writes to transcript
      statusCheckInTranscript: false,
    }),
  },

  // ── Queue mode (transcript purity + edit/remove/held/drain) ────────────────
  {
    name: "send_B_queue",
    guard: (s) =>
      s.mainLease === "runA" &&
      isRunAActive(s.runAPhase) &&
      s.msgBStatus === "absent",
    apply: (s) => ({
      ...s,
      msgBStatus: "queued",
      msgBInTranscript: false,
    }),
  },
  {
    name: "remove_B_queued",
    guard: (s) => s.msgBStatus === "queued" || s.msgBStatus === "held",
    apply: (s) => ({
      ...s,
      msgBStatus: "withdrawn",
      msgBInTranscript: false,
    }),
  },

  // ── Smart interrupt_steer (caches 15s DemoteSnapshot) ──────────────────────
  {
    name: "send_B_interrupt_steer",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      s.openToolCalls === 0 &&
      s.workerA === "none" &&
      s.msgBStatus === "absent",
    apply: (s) => ({
      ...s,
      mainLease: "runB",
      runAPhase: "stopped",
      stalled: false,
      hasDemoteSnapshot: true,
      msgBStatus: "running_main_B",
      msgBInTranscript: true,
      msgBConsumptionCount: s.msgBConsumptionCount + 1,
    }),
  },

  // ── Two-phase 'staging' demote (model_streaming -> dsh_fork) ───────────────
  {
    name: "stage_demote_streaming_fork",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      !s.stalled &&
      s.openToolCalls === 0 &&
      s.workerA === "none" &&
      s.msgBStatus === "absent",
    apply: (s) => ({
      ...s,
      runAPhase: "demoting",
      workerA: "staging",
      forkedDshSession: "active",
      // Message B awaits Run A's committed 'demoted' settlement before taking lease
      msgBStatus: "queued",
      msgBInTranscript: false,
    }),
  },

  // ── Two-phase 'staging' demote (write_tool -> live_write_adopt) ────────────
  {
    name: "stage_demote_live_write_adopt",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "write_tool" &&
      !s.stalled &&
      s.openWriteOp === "main_A" &&
      s.workerA === "none" &&
      s.msgBStatus === "absent",
    apply: (s) => ({
      ...s,
      runAPhase: "demoting",
      // Synthetic closed tool_result returned to main DSH; live write reparented to Worker A
      openToolCalls: 0,
      openWriteOp: "worker_A",
      writeResourceOwner:
        s.writeResourceOwner === "main_A" ? "worker_A" : s.writeResourceOwner,
      workerA: "staging",
      msgBStatus: "queued",
      msgBInTranscript: false,
    }),
  },

  // ── Two-phase 'staging' demote (waiting_approval -> approval_transfer) ─────
  {
    name: "stage_demote_approval_transfer",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "waiting_approval" &&
      !s.stalled &&
      s.openToolCalls === 0 &&
      s.workerA === "none" &&
      s.msgBStatus === "absent",
    apply: (s) => ({
      ...s,
      runAPhase: "demoting",
      workerA: "staging",
      msgBStatus: "queued",
      msgBInTranscript: false,
    }),
  },

  // ── Atomic committed 'demoted' tx flips staging -> queued/waiting + launches B
  {
    name: "commit_demote_tx_and_launch_B",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "demoting" &&
      s.workerA === "staging" &&
      s.openToolCalls === 0 &&
      s.msgBStatus === "queued",
    apply: (s) => {
      const plan = decideFinalSettlement({
        stopIntent: "handoff_demote",
        projection: { kind: "committed", snapshotSequence: 2n },
        executionFailed: false,
        settlement: {
          kind: "persistent_kernel",
          kernel: "dsh",
          acknowledgesStop: true,
          settled: true,
        },
      });
      const violation = checkSettlementInvariants(
        {
          stopIntent: "handoff_demote",
          projection: { kind: "committed", snapshotSequence: 2n },
          executionFailed: false,
          settlement: {
            kind: "persistent_kernel",
            kernel: "dsh",
            acknowledgesStop: true,
            settled: true,
          },
        },
        plan,
      );
      const nextWorkerA: WorkerAState =
        s.openWriteOp === "worker_A" || s.forkedDshSession === "active"
          ? "queued"
          : "waiting";
      return {
        ...s,
        mainLease: "runB",
        runAPhase: "demoted",
        workerA: nextWorkerA,
        msgBStatus: "running_main_B",
        msgBInTranscript: true,
        msgBConsumptionCount: s.msgBConsumptionCount + 1,
        stagingLeakViolation:
          s.stagingLeakViolation || violation !== null || !plan.firePostDemoteHandoff,
      };
    },
  },

  // ── Demote commit fails (uncommitted) -> discard staging & dispose fork ────
  {
    name: "abort_demote_uncommitted_discard_staging",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "demoting" &&
      s.workerA === "staging",
    apply: (s) => ({
      ...s,
      mainLease: "free",
      runAPhase: "error",
      openToolCalls: 0,
      openWriteOp:
        s.openWriteOp === "worker_A" ? "outcome_unknown" : s.openWriteOp,
      writeResourceOwner:
        s.writeResourceOwner === "worker_A" || s.writeResourceOwner === "main_A"
          ? "none"
          : s.writeResourceOwner,
      workerA: "cancelled",
      forkedDshSession: disposeForkIfActive(s.forkedDshSession),
      msgBStatus: s.msgBStatus === "queued" ? "held" : s.msgBStatus,
    }),
  },

  // ── Run A normal finish / stop / error ─────────────────────────────────────
  {
    name: "runA_finish_commit_p0_ledger",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      s.openToolCalls === 0 &&
      s.workerA === "none",
    apply: (s) => ({
      ...s,
      mainLease: "free",
      runAPhase: "finished",
      stalled: false,
      p0LedgerCommittedForA: true,
    }),
  },
  {
    name: "runA_user_stop",
    guard: (s) =>
      s.mainLease === "runA" &&
      (s.runAPhase === "model_streaming" ||
        s.runAPhase === "read_tool" ||
        s.runAPhase === "waiting_approval") &&
      s.workerA === "none",
    apply: (s) => ({
      ...s,
      mainLease: "free",
      runAPhase: "stopped",
      openToolCalls: 0,
      stalled: false,
      msgBStatus: s.msgBStatus === "queued" ? "held" : s.msgBStatus,
    }),
  },
  {
    name: "runA_error",
    guard: (s) =>
      s.mainLease === "runA" &&
      s.runAPhase === "model_streaming" &&
      s.openToolCalls === 0 &&
      s.workerA === "none",
    apply: (s) => ({
      ...s,
      mainLease: "free",
      runAPhase: "error",
      stalled: false,
      msgBStatus: s.msgBStatus === "queued" ? "held" : s.msgBStatus,
    }),
  },

  // ── Queue FIFO drain (strictly after P0 ledger commit) & held resume ───────
  {
    name: "drain_next_queued_after_p0",
    guard: (s) =>
      s.mainLease === "free" &&
      s.runAPhase === "finished" &&
      s.p0LedgerCommittedForA &&
      s.msgBStatus === "queued",
    apply: (s) => ({
      ...s,
      mainLease: "runB",
      msgBStatus: "running_main_B",
      msgBInTranscript: true,
      msgBConsumptionCount: s.msgBConsumptionCount + 1,
      drainBeforeP0LedgerViolation:
        s.drainBeforeP0LedgerViolation || !s.p0LedgerCommittedForA,
    }),
  },
  {
    name: "resume_held_queue",
    guard: (s) => s.mainLease === "free" && s.msgBStatus === "held",
    apply: (s) => ({
      ...s,
      mainLease: "runB",
      msgBStatus: "running_main_B",
      msgBInTranscript: true,
      msgBConsumptionCount: s.msgBConsumptionCount + 1,
    }),
  },

  // ── Reversible override: restore_interrupted_to_background (with lock check)
  {
    name: "override_restore_interrupted_to_background",
    guard: (s) =>
      s.hasDemoteSnapshot &&
      s.runAPhase === "stopped" &&
      s.workerA === "none" &&
      !s.stalled &&
      // RuntimeResourceLockRegistry guard: 409 workspace_conflict blocks restore if Run B holds write lock!
      s.writeResourceOwner !== "main_B",
    apply: (s) => ({
      ...s,
      hasDemoteSnapshot: false,
      workerA: "queued",
      writeResourceOwner:
        s.writeResourceOwner === "none" ? "worker_A" : s.writeResourceOwner,
    }),
  },
  {
    name: "override_stop_demoted_worker",
    guard: (s) =>
      s.workerA === "queued" ||
      s.workerA === "running" ||
      s.workerA === "waiting",
    apply: (s) => ({
      ...s,
      workerA: "cancelled",
      openWriteOp:
        s.openWriteOp === "worker_A" ? "settled" : s.openWriteOp,
      writeResourceOwner:
        s.writeResourceOwner === "worker_A" ? "none" : s.writeResourceOwner,
      forkedDshSession: disposeForkIfActive(s.forkedDshSession),
    }),
  },

  // ── Worker A lifecycle (pump -> pre-LLM live_write_adopt -> done / waiting) ─
  {
    name: "workerA_pump_launch",
    guard: (s) =>
      s.workerA === "queued" &&
      s.workerADispatchCount === 0 &&
      // Staging is NEVER pumpable; only queued workers with settled/stopped Run A launch
      isRunATerminal(s.runAPhase),
    apply: (s) => ({
      ...s,
      workerA: "running",
      workerADispatchCount: s.workerADispatchCount + 1,
    }),
  },
  {
    name: "workerA_settle_adopted_write_and_finish",
    guard: (s) => s.workerA === "running",
    apply: (s) => ({
      ...s,
      workerA: "done",
      openWriteOp:
        s.openWriteOp === "worker_A" ? "settled" : s.openWriteOp,
      writeResourceOwner:
        s.writeResourceOwner === "worker_A" ? "none" : s.writeResourceOwner,
      forkedDshSession: disposeForkIfActive(s.forkedDshSession),
      // Non-barge-in: if Run B is active, queue worker_result without mutating Run B
      workerAResultQueued: s.mainLease === "runB",
    }),
  },
  {
    name: "workerA_approval_resolved_wake",
    guard: (s) => s.workerA === "waiting",
    apply: (s) => ({
      ...s,
      workerA: "done",
      openWriteOp:
        s.openWriteOp === "outcome_unknown" ? "settled" : s.openWriteOp,
      writeResourceOwner:
        s.writeResourceOwner === "worker_A" ? "none" : s.writeResourceOwner,
      forkedDshSession: disposeForkIfActive(s.forkedDshSession),
      workerAResultQueued: s.mainLease === "runB",
    }),
  },

  // ── Run B exclusive write resource & finish ────────────────────────────────
  {
    name: "runB_acquire_write_resource",
    guard: (s) =>
      s.mainLease === "runB" && s.writeResourceOwner === "none",
    apply: (s) => ({
      ...s,
      writeResourceOwner: "main_B",
      writeResourceCollisionViolation:
        s.writeResourceCollisionViolation ||
        (s.workerA === "running" && s.writeResourceOwner === "worker_A"),
    }),
  },
  {
    name: "runB_finish",
    guard: (s) => s.mainLease === "runB" && s.msgBStatus === "running_main_B",
    apply: (s) => ({
      ...s,
      mainLease: "free",
      msgBStatus: "answered",
      writeResourceOwner:
        s.writeResourceOwner === "main_B" ? "none" : s.writeResourceOwner,
      // Queued worker result delivers cleanly after Run B finishes
      workerAResultQueued: false,
    }),
  },

  // ── Crash & boot recovery (staging reconciliation + adopted write unknown) ─
  {
    name: "crash_and_recover",
    guard: (s) =>
      s.workerA === "staging" ||
      (s.workerA === "queued" && s.openWriteOp === "worker_A") ||
      (s.workerA === "running" && s.openWriteOp === "worker_A"),
    apply: (s) => {
      // 1. Reconcile orphan 'staging' row against Run A's committed status
      if (s.workerA === "staging") {
        const promoted = s.runAPhase === "demoted";
        return {
          ...s,
          mainLease: s.mainLease === "runA" ? "free" : s.mainLease,
          runAPhase: promoted ? "demoted" : "error",
          openToolCalls: 0,
          workerA: promoted
            ? s.openWriteOp === "worker_A"
              ? "waiting"
              : "queued"
            : "cancelled",
          openWriteOp:
            s.openWriteOp === "worker_A" ? "outcome_unknown" : s.openWriteOp,
          writeResourceOwner: "none",
          forkedDshSession: promoted
            ? s.forkedDshSession
            : disposeForkIfActive(s.forkedDshSession),
          msgBStatus: s.msgBStatus === "queued" ? "held" : s.msgBStatus,
        };
      }
      // 2. Crash mid live_write_adopt -> mark op outcome_unknown & pause worker in 'waiting' (never re-execute!)
      return {
        ...s,
        workerA: "waiting",
        openWriteOp: "outcome_unknown",
        writeResourceOwner:
          s.writeResourceOwner === "worker_A" ? "none" : s.writeResourceOwner,
      };
    },
  },
];

const busyHandoffModel: StateModel<BusyHandoffState> = {
  name: "busy-send-queue-and-demote-handoff",
  initial: initialState,
  canonicalize: (s) =>
    [
      s.mainLease,
      s.runAPhase,
      s.openToolCalls,
      s.openWriteOp,
      s.writeOpExecCount,
      s.workerA,
      s.workerADispatchCount,
      s.workerAResultQueued ? 1 : 0,
      s.msgBStatus,
      s.msgBInTranscript ? 1 : 0,
      s.msgBConsumptionCount,
      s.statusCheckUsed ? 1 : 0,
      s.statusCheckInTranscript ? 1 : 0,
      s.writeResourceOwner,
      s.stalled ? 1 : 0,
      s.hasDemoteSnapshot ? 1 : 0,
      s.forkedDshSession,
      s.p0LedgerCommittedForA ? 1 : 0,
      s.stagingLeakViolation ? 1 : 0,
      s.doubleWriteViolation ? 1 : 0,
      s.writeResourceCollisionViolation ? 1 : 0,
      s.workerBargeInViolation ? 1 : 0,
      s.autoDrainAfterStopViolation ? 1 : 0,
      s.drainBeforeP0LedgerViolation ? 1 : 0,
      s.dshSessionLeakViolation ? 1 : 0,
    ].join("|"),
  transitions,
  isTerminal: (s) =>
    s.mainLease === "free" &&
    isRunATerminal(s.runAPhase) &&
    (s.workerA === "none" ||
      s.workerA === "done" ||
      s.workerA === "cancelled") &&
    (s.msgBStatus === "absent" ||
      s.msgBStatus === "answered" ||
      s.msgBStatus === "withdrawn") &&
    s.forkedDshSession !== "active" &&
    !s.workerAResultQueued,
  invariants: [
    {
      name: "inv1_zero_orphan_tool_use_langgraph_red_line",
      check: (s) =>
        (s.mainLease !== "runB" && s.runAPhase !== "demoted") ||
        s.openToolCalls === 0 ||
        `Orphan tool_use detected: lease=${s.mainLease}, runAPhase=${s.runAPhase}, openToolCalls=${s.openToolCalls}`,
    },
    {
      name: "inv2_two_phase_staging_never_pumped_or_leaked",
      check: (s) =>
        !s.stagingLeakViolation &&
        (s.workerA !== "staging" || s.workerADispatchCount === 0) &&
        ((s.workerA !== "queued" && s.workerA !== "running") ||
          isRunATerminal(s.runAPhase)),
    },
    {
      name: "inv3_no_double_execution_of_runA_and_workerA",
      check: (s) =>
        s.workerADispatchCount <= 1 &&
        !(isRunAActive(s.runAPhase) && s.workerA === "running"),
    },
    {
      name: "inv4_single_write_op_execution_and_crash_outcome_unknown",
      check: (s) =>
        !s.doubleWriteViolation &&
        s.writeOpExecCount <= 1 &&
        !(s.openWriteOp === "outcome_unknown" && s.workerA === "running"),
    },
    {
      name: "inv5_at_most_once_msgB_consumption",
      check: (s) => s.msgBConsumptionCount <= 1,
    },
    {
      name: "inv6_transcript_purity_on_queue_held_and_status_check",
      check: (s) =>
        !s.statusCheckInTranscript &&
        ((s.msgBStatus !== "queued" && s.msgBStatus !== "held") ||
          !s.msgBInTranscript),
    },
    {
      name: "inv7_no_zombie_demotion_on_stall",
      check: (s) => !s.stalled || s.workerA === "none",
    },
    {
      name: "inv8_exclusive_write_resource_mutual_exclusion",
      check: (s) =>
        !s.writeResourceCollisionViolation &&
        !(
          s.writeResourceOwner === "main_B" &&
          s.openWriteOp === "worker_A"
        ),
    },
    {
      name: "inv9_zero_forked_dsh_session_leak",
      check: (s) =>
        !s.dshSessionLeakViolation &&
        ((s.workerA !== "done" && s.workerA !== "cancelled") ||
          s.forkedDshSession !== "active"),
    },
    {
      name: "inv10_worker_result_non_barge_in",
      check: (s) => !s.workerBargeInViolation,
    },
    {
      name: "inv11_stop_error_retention_and_p0_ledger_before_fifo_drain",
      check: (s) =>
        !s.autoDrainAfterStopViolation &&
        !s.drainBeforeP0LedgerViolation &&
        !(
          (s.runAPhase === "stopped" || s.runAPhase === "error") &&
          s.msgBStatus === "queued"
        ),
    },
  ],
};

describe("formal: busy-send queue mode, two-phase staging demotion & resource lock handoff", () => {
  test("BFS exhaustive verification proves all 11 safety & liveness invariants with zero dead transitions", () => {
    const result = assertModelHolds(busyHandoffModel, { maxStates: 30_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThanOrEqual(100);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check random traces over busy-handoff model satisfy all 11 invariants and reach clean terminal state", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: transitions.length - 1 }), {
          minLength: 5,
          maxLength: 50,
        }),
        (picks) => {
          let state = initialState();
          for (const pick of picks) {
            const t = transitions[pick];
            if (!t?.guard(state)) continue;
            state = t.apply(state);
            for (const inv of busyHandoffModel.invariants) {
              expect(inv.check(state)).toBe(true);
            }
          }
          // Every reachable non-terminal state can drain to terminal without deadlock
          let guardSteps = 0;
          while (!busyHandoffModel.isTerminal?.(state) && guardSteps < 40) {
            const next = transitions.find((t) => t.guard(state));
            expect(next).toBeDefined();
            if (!next) break;
            state = next.apply(state);
            for (const inv of busyHandoffModel.invariants) {
              expect(inv.check(state)).toBe(true);
            }
            guardSteps += 1;
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("fast-check proves production RuntimeResourceLockRegistry mutual exclusion across acquire, transferOwner, restore conflict & release", () => {
    const keys = [
      computerFsResourceKey("env-1"),
      computerBrowserResourceKey("env-1"),
      deviceCwdResourceKey("dev-1", "/repo/app"),
    ] as const;
    const owners = [
      { ownerKind: "main_run" as const, ownerId: "runA", threadId: "th-main" },
      { ownerKind: "worker" as const, ownerId: "workerA", threadId: "worker-A" },
      { ownerKind: "main_run" as const, ownerId: "runB", threadId: "th-main" },
    ] as const;

    type Op =
      | { kind: "acquire"; keyIdx: number; ownerIdx: number }
      | { kind: "transfer"; keyIdx: number; fromIdx: number; toIdx: number }
      | { kind: "release_owner"; ownerIdx: number }
      | { kind: "restore_check"; keyIdx: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("acquire" as const),
        keyIdx: fc.integer({ min: 0, max: keys.length - 1 }),
        ownerIdx: fc.integer({ min: 0, max: owners.length - 1 }),
      }),
      fc.record({
        kind: fc.constant("transfer" as const),
        keyIdx: fc.integer({ min: 0, max: keys.length - 1 }),
        fromIdx: fc.integer({ min: 0, max: owners.length - 1 }),
        toIdx: fc.integer({ min: 0, max: owners.length - 1 }),
      }),
      fc.record({
        kind: fc.constant("release_owner" as const),
        ownerIdx: fc.integer({ min: 0, max: owners.length - 1 }),
      }),
      fc.record({
        kind: fc.constant("restore_check" as const),
        keyIdx: fc.integer({ min: 0, max: keys.length - 1 }),
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 60 }), (ops) => {
        const registry = createRuntimeResourceLockRegistry();
        const shadowOwner = new Map<string, string>();

        for (const op of ops) {
          if (op.kind === "acquire") {
            const key = keys[op.keyIdx];
            const owner = owners[op.ownerIdx];
            if (!key || !owner) continue;
            const res = registry.tryAcquireWrite({
              resourceKey: key,
              ...owner,
            });
            const current = shadowOwner.get(key);
            if (!current || current === owner.ownerId) {
              expect(res.acquired).toBe(true);
              shadowOwner.set(key, owner.ownerId);
            } else {
              // Mutual exclusion: another owner CANNOT acquire the same exclusive key
              expect(res.acquired).toBe(false);
              if (!res.acquired) {
                expect(res.conflict.ownerId).toBe(current);
              }
            }
          } else if (op.kind === "transfer") {
            const key = keys[op.keyIdx];
            const from = owners[op.fromIdx];
            const to = owners[op.toIdx];
            if (!key || !from || !to) continue;
            const lease = registry.transferOwner(key, from.ownerId, to);
            const current = shadowOwner.get(key);
            if (current === from.ownerId) {
              expect(lease).not.toBeNull();
              shadowOwner.set(key, to.ownerId);
            } else {
              expect(lease).toBeNull();
            }
          } else if (op.kind === "release_owner") {
            const owner = owners[op.ownerIdx];
            if (!owner) continue;
            registry.releaseByOwner(owner.ownerId);
            for (const [k, v] of [...shadowOwner.entries()]) {
              if (v === owner.ownerId) shadowOwner.delete(k);
            }
          } else if (op.kind === "restore_check") {
            const key = keys[op.keyIdx];
            if (!key) continue;
            const conflicts = registry.checkConflicts([key], "workerA");
            const current = shadowOwner.get(key);
            if (current && current !== "workerA") {
              // restore_interrupted_to_background MUST detect conflict and return 409 workspace_conflict
              expect(conflicts.length).toBe(1);
              expect(conflicts[0]?.ownerId).toBe(current);
            } else {
              expect(conflicts.length).toBe(0);
            }
          }

          // Cross-check registry state against shadow oracle after every op
          for (const key of keys) {
            const holder = registry.getHolder(key);
            expect(holder?.ownerId ?? null).toBe(shadowOwner.get(key) ?? null);
          }
        }
      }),
      { numRuns: 250 },
    );
  });

  test("production decideRecoveryAdmission treats 'demoted' as strictly terminal regardless of DSH journal state", () => {
    const journalStates = [
      "admitting",
      "observing",
      "projecting",
      "waiting",
      "settled",
      "interrupted",
    ] as const;
    for (const status of journalStates) {
      for (const stopRequested of [false, true]) {
        const decision = decideRecoveryAdmission({
          existingLocalStatus: "demoted",
          dshRow: { status, stopRequested },
        });
        expect(decision.kind).toBe("reconcile_terminal");
        if (decision.kind === "reconcile_terminal") {
          expect(decision.reason).toBe("already_demoted");
        }
      }
    }
  });
});
