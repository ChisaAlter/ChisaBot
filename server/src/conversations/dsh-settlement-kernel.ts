/**
 * DSH 结算、停止与恢复纯决策内核（Layer 1 代数状态机 + Layer 5 运行时不变式）。
 *
 * 工程铁律：
 * 1. 本模块严格保持零 I/O、零 `node:*`、零数据库驱动、零 RxJS 与有状态服务依赖（由 `scripts/check-arch.ts` Rule 6 静态锁死），
 *    供生产运行时（`local-conversations.ts`、`dsh-runtime.ts`）与形式化证明（`formal-conversation-locks.test.ts`）100% 同源共享。
 * 2. 通过 `EXECUTION_SETTLEMENT_PROTOCOL` Symbol 协议彻底取代全仓 `"executionSettled" in` / `"acknowledgesStop" in` 鸭子探测。
 * 3. 强制执行「先提交后终态（Committed-Before-Terminal）」正交不变量：
 *    凡 `projection.kind === "uncommitted"`（无论普通完成还是 `Stop`），本地运行表绝不可落 `'finished'` 或 `'stopped'`，
 *    恒落 `'error'` 且 `settleDshJournal: false`；若请求过停止则同步标记 `chisabot_dsh_runs.stop_requested = true`，
 *    确保恢复扫盘重放停止前已生成的局部助手消息后再以 `'stopped' + 'settled'` 收敛。
 */

export const EXECUTION_SETTLEMENT_PROTOCOL = Symbol.for(
  "chisabot.execution-settlement-protocol",
);

export type PersistentExecutionKernelKind = "dsh" | "provider_core";

export type ExecutionSettlementSnapshot =
  | { readonly kind: "stateless" }
  | {
      readonly kind: "persistent_kernel";
      readonly kernel: PersistentExecutionKernelKind;
      readonly acknowledgesStop: boolean;
      readonly settled: boolean;
    };

export interface ExecutionSettlementParticipant {
  readonly [EXECUTION_SETTLEMENT_PROTOCOL]: () => ExecutionSettlementSnapshot;
}

export function readExecutionSettlement(
  agent: unknown,
): ExecutionSettlementSnapshot {
  if (agent !== null && typeof agent === "object") {
    const reader = (agent as Partial<ExecutionSettlementParticipant>)[
      EXECUTION_SETTLEMENT_PROTOCOL
    ];
    if (typeof reader === "function") {
      return reader.call(agent);
    }
  }
  return { kind: "stateless" };
}

export function agentAcknowledgesStop(agent: unknown): boolean {
  const snapshot = readExecutionSettlement(agent);
  return snapshot.kind === "persistent_kernel" && snapshot.acknowledgesStop;
}

export function isDshExecutionSettled(agent: unknown): boolean {
  const snapshot = readExecutionSettlement(agent);
  return (
    snapshot.kind === "persistent_kernel" &&
    snapshot.kernel === "dsh" &&
    snapshot.settled
  );
}

/** 曾因 CoreRoutedAgent teardown 清空 active 导致已完成回合被恢复扫盘误写的伪造错误文案（亦用于真实截断拦截）。 */
export const CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE =
  "这段对话已被编辑，旧版本的执行不能写入当前对话。";

/** 已完成核心绑定但未检测到 canonical 提交见证时的 fail-closed 拒绝文案（绝不误报「对话已被编辑」）。 */
export const STALE_COMPLETED_RUN_ERROR_MESSAGE =
  "旧版本的执行已结束，不能再次写入当前对话。";

/** 非编辑/截断导致的终态中止或失败绑定在恢复时的 fail-closed 拒绝文案（绝不误报「对话已被编辑」）。 */
export const ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE =
  "这一轮执行因异常中断，未能写入当前对话，请重试。";

export const ACTIVE_CORE_PIN_STATES = [
  "admitted",
  "running",
  "awaiting_input",
  "stopping",
] as const;

export type ActiveCorePinState = (typeof ACTIVE_CORE_PIN_STATES)[number];

export type CoreRunPinState =
  | ActiveCorePinState
  | "completed"
  | "failed"
  | "cancelled";

export type LocalRunStatus =
  | "running"
  | "finished"
  | "stopped"
  | "demoted"
  | "error"
  | "interrupted"
  | "capacity_wait";

export type DshJournalStatus =
  | "admitting"
  | "observing"
  | "projecting"
  | "waiting"
  | "settled"
  | "interrupted";

export type ActiveDshJournalStatus = "admitting" | "observing" | "projecting";

export type StopIntent =
  | "none"
  | "user_stop"
  | "recover_stop"
  | "handoff_demote";

/**
 * 本地投影提交代数状态：
 * 只有无任何流式/终态持久化异常且最终 `store.snapshot(...)` 真实成功后才允许构造 `committed`，
 * 从类型层面令 `committed + persistenceError` 非法状态不可表示。
 */
export type ProjectionCommitState =
  | { readonly kind: "committed"; readonly snapshotSequence: bigint }
  | {
      readonly kind: "uncommitted";
      readonly reason:
        | "not_prepared"
        | "cannot_commit"
        | "persistence_error";
      readonly error?: unknown;
    };

export function assertNever(value: never, context: string): never {
  throw new Error(
    `Unreachable state in ${context}: ${JSON.stringify(value)}`,
  );
}

export function normalizeLocalRunStatus(
  raw: string | null | undefined,
): LocalRunStatus | null {
  switch (raw) {
    case "running":
    case "finished":
    case "stopped":
    case "demoted":
    case "error":
    case "interrupted":
    case "capacity_wait":
      return raw;
    default:
      return null;
  }
}

export function normalizeDshJournalStatus(
  raw: string | null | undefined,
): DshJournalStatus | null {
  switch (raw) {
    case "admitting":
    case "observing":
    case "projecting":
    case "waiting":
    case "settled":
    case "interrupted":
      return raw;
    default:
      return null;
  }
}

export function isActiveDshJournalStatus(
  status: string | null | undefined,
): status is ActiveDshJournalStatus {
  return (
    status === "admitting" ||
    status === "observing" ||
    status === "projecting"
  );
}

export function transitionCorePinGuarded(
  current: CoreRunPinState,
  nextState: CoreRunPinState,
  fromStates?: readonly CoreRunPinState[],
): CoreRunPinState {
  if (fromStates && !fromStates.includes(current)) {
    return current;
  }
  return nextState;
}

export type FinalSettlementInput = {
  readonly stopIntent: StopIntent;
  readonly projection: ProjectionCommitState;
  readonly executionFailed: boolean;
  readonly settlement: ExecutionSettlementSnapshot;
};

export type FinalSettlementPlan = {
  readonly localRunStatus: "finished" | "stopped" | "demoted" | "error";
  readonly settleDshJournal: boolean;
  readonly markDshStopRequested: boolean;
  readonly inboxOutcome: "answered" | "stopped" | "owed";
  readonly commandStatus: "settled" | "stopped" | "failed";
  readonly allowFrontendRelay: boolean;
  readonly fireOnRunCommitted: boolean;
  /** 仅当 `projection.kind === "committed"` 且 `localRunStatus === "demoted"` 时为 true，与 `fireOnRunCommitted` 严格互斥。 */
  readonly firePostDemoteHandoff?: boolean;
  /** 仅当本地投影已提交且非 `demoted` 终态时，`finally` 尾部晚到 Stop 对账才允许把 `chisabot_local_runs` 改写为 `'stopped'`。 */
  readonly allowLateStopLocalOverride: boolean;
};

export function buildFailClosedSettlementPlan(
  input: FinalSettlementInput,
): FinalSettlementPlan {
  const stopRequested = input.stopIntent !== "none";
  const userOrRecoverStop =
    input.stopIntent === "user_stop" || input.stopIntent === "recover_stop";
  return {
    localRunStatus: "error",
    settleDshJournal: false,
    markDshStopRequested: stopRequested,
    inboxOutcome: userOrRecoverStop ? "stopped" : "owed",
    commandStatus: "failed",
    allowFrontendRelay: false,
    fireOnRunCommitted: false,
    allowLateStopLocalOverride: false,
  };
}

/**
 * 计算 `local-conversations.ts` `finally` 的原子结算计划。
 */
export function decideFinalSettlement(
  input: FinalSettlementInput,
): FinalSettlementPlan {
  const dshSettled =
    input.settlement.kind === "persistent_kernel" &&
    input.settlement.kernel === "dsh" &&
    input.settlement.settled;

  switch (input.projection.kind) {
    case "uncommitted": {
      return buildFailClosedSettlementPlan(input);
    }
    case "committed": {
      switch (input.stopIntent) {
        case "handoff_demote":
          return {
            localRunStatus: "demoted",
            settleDshJournal: dshSettled,
            markDshStopRequested: !dshSettled,
            inboxOutcome: "answered",
            commandStatus: "settled",
            allowFrontendRelay: false,
            fireOnRunCommitted: false,
            firePostDemoteHandoff: true,
            allowLateStopLocalOverride: false,
          };
        case "user_stop":
        case "recover_stop":
          return {
            localRunStatus: "stopped",
            settleDshJournal: dshSettled,
            markDshStopRequested: !dshSettled,
            inboxOutcome: "stopped",
            commandStatus: "stopped",
            allowFrontendRelay: false,
            fireOnRunCommitted: false,
            firePostDemoteHandoff: false,
            allowLateStopLocalOverride: true,
          };
        case "none":
          if (input.executionFailed) {
            return {
              localRunStatus: "error",
              settleDshJournal: dshSettled,
              markDshStopRequested: false,
              inboxOutcome: "owed",
              commandStatus: "failed",
              allowFrontendRelay: false,
              fireOnRunCommitted: false,
              firePostDemoteHandoff: false,
              allowLateStopLocalOverride: true,
            };
          }
          return {
            localRunStatus: "finished",
            settleDshJournal: dshSettled,
            markDshStopRequested: false,
            inboxOutcome: "answered",
            commandStatus: "settled",
            allowFrontendRelay: true,
            fireOnRunCommitted: true,
            firePostDemoteHandoff: false,
            allowLateStopLocalOverride: true,
          };
        default:
          return assertNever(
            input.stopIntent,
            "decideFinalSettlement.stopIntent",
          );
      }
    }
    default:
      return assertNever(input.projection, "decideFinalSettlement.projection");
  }
}

export type RecoveryDshSnapshot = {
  readonly status: DshJournalStatus;
  readonly stopRequested: boolean;
} | null;

export type RecoveryAdmissionInput = {
  readonly existingLocalStatus: LocalRunStatus;
  readonly dshRow: RecoveryDshSnapshot;
};

export type RecoveryAdmissionDecision =
  | {
      readonly kind: "reconcile_terminal";
      readonly reason:
        | "already_finished"
        | "already_demoted"
        | "already_stopped_projected"
        | "already_stopped_settled";
      readonly settleDshStatuses: readonly DshJournalStatus[];
    }
  | {
      readonly kind: "reopen";
      readonly stopIntent: "none" | "recover_stop";
      readonly ensureDshStopRequested: boolean;
    };

/**
 * 计算 `request.recover` 抢锁事务中的恢复准入决策。
 */
export function decideRecoveryAdmission(
  input: RecoveryAdmissionInput,
): RecoveryAdmissionDecision {
  switch (input.existingLocalStatus) {
    case "finished":
      return {
        kind: "reconcile_terminal",
        reason: "already_finished",
        settleDshStatuses: ["admitting", "observing", "projecting"],
      };
    case "demoted":
      return {
        kind: "reconcile_terminal",
        reason: "already_demoted",
        settleDshStatuses: ["admitting", "observing", "projecting"],
      };
    case "stopped": {
      const dshStatus = input.dshRow?.status;
      switch (dshStatus) {
        case "admitting":
        case "observing":
          return {
            kind: "reopen",
            stopIntent: "recover_stop",
            ensureDshStopRequested: true,
          };
        case "projecting":
        case "waiting":
          return {
            kind: "reconcile_terminal",
            reason: "already_stopped_projected",
            settleDshStatuses: ["projecting", "waiting"],
          };
        case "settled":
        case "interrupted":
        case undefined:
          return {
            kind: "reconcile_terminal",
            reason: "already_stopped_settled",
            settleDshStatuses: [],
          };
        default:
          return assertNever(
            dshStatus,
            "decideRecoveryAdmission.stopped.dshStatus",
          );
      }
    }
    case "running":
    case "error":
    case "interrupted":
    case "capacity_wait": {
      const stopIntent: "none" | "recover_stop" = input.dshRow?.stopRequested
        ? "recover_stop"
        : "none";
      const activeDsh = isActiveDshJournalStatus(input.dshRow?.status);
      return {
        kind: "reopen",
        stopIntent,
        ensureDshStopRequested: stopIntent === "recover_stop" && activeDsh,
      };
    }
    default:
      return assertNever(
        input.existingLocalStatus,
        "decideRecoveryAdmission.existingLocalStatus",
      );
  }
}

export type InboxPauseGateInput = {
  readonly inboxPaused: boolean;
  readonly hasExplicitResume: boolean;
  readonly hasFreshUserMessage: boolean;
  readonly isServerContinuation: boolean;
  readonly stopIntent: StopIntent;
  readonly recoveringDshStatus: DshJournalStatus | null;
};

export type InboxPauseGateDecision =
  | { readonly kind: "reject_paused" }
  | { readonly kind: "allow"; readonly unpauseInbox: boolean };

/**
 * 计算收件箱暂停门禁：
 * 活跃 DSH 日志回合恢复（含普通快照失败恢复与停机恢复）必须绕过 `inbox.isPaused` 409 拦截，
 * 同时绝不解冻线程中其他已暂停的补充消息（`unpauseInbox: false`）。
 */
export function decideInboxPauseGate(
  input: InboxPauseGateInput,
): InboxPauseGateDecision {
  if (input.hasExplicitResume) {
    return { kind: "allow", unpauseInbox: false };
  }
  const recoveringActiveDsh = isActiveDshJournalStatus(
    input.recoveringDshStatus,
  );
  if (input.stopIntent === "recover_stop" || recoveringActiveDsh) {
    return { kind: "allow", unpauseInbox: false };
  }
  if (input.hasFreshUserMessage) {
    return { kind: "allow", unpauseInbox: true };
  }
  if (input.isServerContinuation) {
    return { kind: "allow", unpauseInbox: false };
  }
  if (input.inboxPaused) {
    return { kind: "reject_paused" };
  }
  return { kind: "allow", unpauseInbox: false };
}

export type RecoveredBindingGateInput = {
  readonly recoveredRevision: number;
  readonly truncationFloor: number;
  readonly activeBindingMatches: boolean;
  readonly truncationWatermarkMatches: boolean;
  readonly recoveredStopRequested: boolean;
  readonly pin: {
    readonly canonicalTarget: string;
    readonly state: CoreRunPinState;
  } | null;
  readonly canonicallyCommitted: boolean;
};

export type RecoveredBindingGateDecision =
  | {
      readonly kind: "reject_edited";
      readonly journalNextStatus: "interrupted";
      readonly errorMessage: typeof CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE;
    }
  | {
      readonly kind: "quiet_settle_completed";
      readonly journalNextStatus: "settled";
      readonly markExecutionSettled: true;
    }
  | {
      readonly kind: "fail_closed_completed";
      readonly journalNextStatus: "interrupted";
      readonly markExecutionSettled: true;
      readonly errorMessage: typeof STALE_COMPLETED_RUN_ERROR_MESSAGE;
    }
  | {
      readonly kind: "fail_closed_terminated";
      readonly journalNextStatus: "interrupted";
      readonly markExecutionSettled: true;
      readonly errorMessage: typeof ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE;
    }
  | {
      readonly kind: "resume_dsh";
      readonly forceAbort: boolean;
    };

/**
 * 计算 `DshRuntimeAgent` 恢复重入时的会话/核心绑定门禁决策：
 * 1. 截断水位、活跃会话匹配与核心目标校验优先级最高（哪怕 `stopRequested=true` 在真实编辑后也必须拦截），
 *    且仅上述真实编辑/截断/绑定被取代场景才允许返回 `reject_edited`（`CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE`）；
 * 2. 未截断时：`completed + canonicallyCommitted` 静默幂等结算；`completed + !canonicallyCommitted` fail-closed；
 * 3. `cancelled + recoveredStopRequested` 放行停机恢复局部重放（根治 Stop 抢跑标 `cancelled` 后快照写库失败恢复误报编辑）；
 * 4. 未截断时的 `cancelled + !recoveredStopRequested`（如流式持久化异常触发 `guarded()` 中止运行）与 `failed` 终态绑定，
 *    返回语义准确的非编辑 `fail_closed_terminated` 收敛为 `interrupted`，绝不误报「对话已被编辑」。
 */
export function decideRecoveredBindingGate(
  input: RecoveredBindingGateInput,
): RecoveredBindingGateDecision {
  const rejectEdited: RecoveredBindingGateDecision = {
    kind: "reject_edited",
    journalNextStatus: "interrupted",
    errorMessage: CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
  };
  const failClosedTerminated: RecoveredBindingGateDecision = {
    kind: "fail_closed_terminated",
    journalNextStatus: "interrupted",
    markExecutionSettled: true,
    errorMessage: ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
  };

  if (
    input.recoveredRevision < input.truncationFloor ||
    !input.activeBindingMatches ||
    !input.truncationWatermarkMatches
  ) {
    return rejectEdited;
  }

  if (input.pin !== null && input.pin.canonicalTarget !== "native:dsh") {
    return rejectEdited;
  }

  const pinState = input.pin?.state;
  switch (pinState) {
    case undefined:
    case "admitted":
    case "running":
    case "awaiting_input":
    case "stopping":
      return {
        kind: "resume_dsh",
        forceAbort: input.recoveredStopRequested,
      };
    case "completed":
      if (input.canonicallyCommitted) {
        return {
          kind: "quiet_settle_completed",
          journalNextStatus: "settled",
          markExecutionSettled: true,
        };
      }
      return {
        kind: "fail_closed_completed",
        journalNextStatus: "interrupted",
        markExecutionSettled: true,
        errorMessage: STALE_COMPLETED_RUN_ERROR_MESSAGE,
      };
    case "cancelled":
      if (input.recoveredStopRequested) {
        return {
          kind: "resume_dsh",
          forceAbort: true,
        };
      }
      return failClosedTerminated;
    case "failed":
      return failClosedTerminated;
    default:
      return assertNever(pinState, "decideRecoveredBindingGate.pinState");
  }
}

export type SettlementInvariantViolationCode =
  | "TERMINAL_STATUS_WITHOUT_COMMITTED_PROJECTION"
  | "DSH_SETTLED_WITHOUT_COMMITTED_PROJECTION"
  | "DSH_SETTLED_WITHOUT_EXECUTION_SETTLED"
  | "STOP_UNCOMMITTED_MISSING_STOP_REQUESTED"
  | "POST_COMMIT_PROMOTION_ON_UNCOMMITTED_OR_NON_FINISHED"
  | "POST_DEMOTE_HANDOFF_ON_UNCOMMITTED_OR_NON_DEMOTED"
  | "DEMOTED_CONFLICTS_WITH_COMMIT_OR_STOP"
  | "LATE_STOP_OVERRIDE_ALLOWED_ON_UNCOMMITTED";

export type SettlementInvariantViolation = {
  readonly code: SettlementInvariantViolationCode;
  readonly detail: string;
};

export class SettlementInvariantError extends Error {
  readonly code: SettlementInvariantViolationCode;

  constructor(violation: SettlementInvariantViolation) {
    super(`[${violation.code}] ${violation.detail}`);
    this.name = "SettlementInvariantError";
    this.code = violation.code;
  }
}

/**
 * Layer 5：落库前同步校验 8 条结算代数不变式（含 demoted 互斥与 firePostDemoteHandoff 隔离）。
 */
export function checkSettlementInvariants(
  input: FinalSettlementInput,
  plan: FinalSettlementPlan,
): SettlementInvariantViolation | null {
  if (
    input.projection.kind === "uncommitted" &&
    (plan.localRunStatus === "finished" ||
      plan.localRunStatus === "stopped" ||
      plan.localRunStatus === "demoted")
  ) {
    return {
      code: "TERMINAL_STATUS_WITHOUT_COMMITTED_PROJECTION",
      detail: `projection is uncommitted (${input.projection.reason}) but localRunStatus=${plan.localRunStatus}`,
    };
  }
  if (input.projection.kind === "uncommitted" && plan.settleDshJournal) {
    return {
      code: "DSH_SETTLED_WITHOUT_COMMITTED_PROJECTION",
      detail: `projection is uncommitted (${input.projection.reason}) but settleDshJournal=true`,
    };
  }
  const dshSettled =
    input.settlement.kind === "persistent_kernel" &&
    input.settlement.kernel === "dsh" &&
    input.settlement.settled;
  if (plan.settleDshJournal && !dshSettled) {
    return {
      code: "DSH_SETTLED_WITHOUT_EXECUTION_SETTLED",
      detail: "settleDshJournal=true without settled DSH kernel snapshot",
    };
  }
  if (
    input.stopIntent !== "none" &&
    !plan.settleDshJournal &&
    !plan.markDshStopRequested
  ) {
    return {
      code: "STOP_UNCOMMITTED_MISSING_STOP_REQUESTED",
      detail: `stopIntent=${input.stopIntent} left unsettled without markDshStopRequested=true`,
    };
  }
  if (
    plan.fireOnRunCommitted &&
    (input.projection.kind !== "committed" ||
      plan.localRunStatus !== "finished" ||
      plan.firePostDemoteHandoff)
  ) {
    return {
      code: "POST_COMMIT_PROMOTION_ON_UNCOMMITTED_OR_NON_FINISHED",
      detail: `fireOnRunCommitted=true with projection=${input.projection.kind}, localRunStatus=${plan.localRunStatus}, firePostDemoteHandoff=${plan.firePostDemoteHandoff}`,
    };
  }
  if (
    plan.firePostDemoteHandoff &&
    (input.projection.kind !== "committed" ||
      plan.localRunStatus !== "demoted" ||
      plan.fireOnRunCommitted)
  ) {
    return {
      code: "POST_DEMOTE_HANDOFF_ON_UNCOMMITTED_OR_NON_DEMOTED",
      detail: `firePostDemoteHandoff=true with projection=${input.projection.kind}, localRunStatus=${plan.localRunStatus}, fireOnRunCommitted=${plan.fireOnRunCommitted}`,
    };
  }
  if (
    plan.localRunStatus === "demoted" &&
    (plan.inboxOutcome !== "answered" ||
      plan.commandStatus !== "settled" ||
      plan.allowFrontendRelay ||
      plan.allowLateStopLocalOverride ||
      !plan.firePostDemoteHandoff)
  ) {
    return {
      code: "DEMOTED_CONFLICTS_WITH_COMMIT_OR_STOP",
      detail: `localRunStatus=demoted requires inboxOutcome=answered, commandStatus=settled, firePostDemoteHandoff=true, allowFrontendRelay=false, allowLateStopLocalOverride=false`,
    };
  }
  if (
    plan.allowLateStopLocalOverride &&
    input.projection.kind !== "committed"
  ) {
    return {
      code: "LATE_STOP_OVERRIDE_ALLOWED_ON_UNCOMMITTED",
      detail:
        "allowLateStopLocalOverride=true while projection is uncommitted",
    };
  }
  return null;
}

export type SettlementInvariantViolationPayload = {
  readonly type: "dsh-settlement-invariant-violation";
  readonly code: SettlementInvariantViolationCode;
  readonly detail: string;
  readonly threadId: string;
  readonly runId: string;
};

export function assertSettlementInvariant(
  input: FinalSettlementInput,
  plan: FinalSettlementPlan,
  context: { readonly threadId: string; readonly runId: string },
  options: {
    readonly mode: "throw" | "fail_closed";
    readonly onViolation?: (
      payload: SettlementInvariantViolationPayload,
    ) => void;
  },
): FinalSettlementPlan {
  const violation = checkSettlementInvariants(input, plan);
  if (!violation) {
    return plan;
  }
  const payload: SettlementInvariantViolationPayload = {
    type: "dsh-settlement-invariant-violation",
    code: violation.code,
    detail: violation.detail,
    threadId: context.threadId,
    runId: context.runId,
  };
  if (options.mode === "throw") {
    throw new SettlementInvariantError(violation);
  }
  options.onViolation?.(payload);
  return buildFailClosedSettlementPlan(input);
}
