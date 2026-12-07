/**
 * 智能体核心引擎解析、执行固定（Execution Pinning）、跨核心续接水位验证、
 * 一次性追问 CAS 与子代理防递归纯状态机决策模块。
 *
 * 刻意保持零 I/O 纯函数，同时服务生产路径（core-engine-service / core-session-ledger /
 * provider-core-runtime / dsh-subagent-runner）与形式化验证（BFS exploreModel + fast-check），
 * 确保形式化证明覆盖的正是生产决策逻辑本身。
 */

import {
  type CanonicalTargetId,
  type ConcreteCoreEngineTarget,
  type CoreEngineTarget,
  type CoreFailureCode,
  type CoreResolutionSource,
  type NativeCoreKind,
  toCanonicalTargetId,
} from "../../../shared/agent-core";

export type CoreRunPhase =
  | "admitted"
  | "running"
  | "awaiting_input"
  | "stopping"
  | "completed"
  | "failed"
  | "cancelled";

export const TERMINAL_CORE_RUN_PHASES: ReadonlySet<CoreRunPhase> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function canRunPhaseAcceptPendingInput(phase: CoreRunPhase): boolean {
  return phase === "awaiting_input";
}

export type CoreTargetResolutionInput = {
  userBotOverride: ConcreteCoreEngineTarget | null;
  botPortableDefault: NativeCoreKind | null;
  userPersonalDefault: ConcreteCoreEngineTarget | null;
  deploymentDefault: NativeCoreKind | null;
  bootDefault: NativeCoreKind;
};

export type CoreTargetResolutionResult = {
  target: ConcreteCoreEngineTarget;
  canonicalId: CanonicalTargetId;
  source: CoreResolutionSource;
  configuredTarget: CoreEngineTarget;
};

/**
 * 5 级核心目标解析（零跨用户归属污染）：
 * 个人 Bot 覆盖 → Bot 可移植原生默认 → 个人默认 → 部署默认 → 启动环境默认。
 */
export function resolveEffectiveCoreTarget(
  input: CoreTargetResolutionInput,
): CoreTargetResolutionResult {
  if (input.userBotOverride) {
    return {
      target: input.userBotOverride,
      canonicalId: toCanonicalTargetId(input.userBotOverride),
      source: "user_bot_override",
      configuredTarget: input.userBotOverride,
    };
  }
  if (input.botPortableDefault) {
    return {
      target: input.botPortableDefault,
      canonicalId: toCanonicalTargetId(input.botPortableDefault),
      source: "bot_default",
      configuredTarget: input.botPortableDefault,
    };
  }
  if (input.userPersonalDefault) {
    return {
      target: input.userPersonalDefault,
      canonicalId: toCanonicalTargetId(input.userPersonalDefault),
      source: "user_default",
      configuredTarget: "default",
    };
  }
  if (input.deploymentDefault) {
    return {
      target: input.deploymentDefault,
      canonicalId: toCanonicalTargetId(input.deploymentDefault),
      source: "deployment_default",
      configuredTarget: "default",
    };
  }
  return {
    target: input.bootDefault,
    canonicalId: toCanonicalTargetId(input.bootDefault),
    source: "boot_default",
    configuredTarget: "default",
  };
}

export type CanonicalHistoryWatermark = {
  messageCount: number;
  lastMessageId: string | null;
  prefixSha256: string;
  truncationCount: number;
};

export type StoredSessionContinuity = {
  canonicalTarget: CanonicalTargetId;
  externalSessionId: string | null;
  dshRevision: number | null;
  watermark: CanonicalHistoryWatermark;
  configFingerprint: string;
  status: "ready" | "in_flight" | "invalidated";
  claimedByRunId: string | null;
  claimedByAttempt: number | null;
  candidateSessionId?: string | null;
  candidateRunId?: string | null;
  candidateAttempt?: number | null;
  candidateDshRevision?: number | null;
  rowVersion?: number;
};

export type RunCommitWitnessSnapshot = {
  threadId: string;
  runId: string;
  attempt: number;
  canonicalTarget: CanonicalTargetId;
  configFingerprint: string;
  externalSessionId: string | null;
  dshRevision: number | null;
  watermark: CanonicalHistoryWatermark;
};

export type SessionReuseDecision =
  | {
      action: "resume";
      externalSessionId: string | null;
      dshRevision: number | null;
    }
  | {
      action: "fresh";
      reason:
        | "no_prior_session"
        | "session_not_ready"
        | "target_mismatch"
        | "missing_session_handle"
        | "truncation_changed"
        | "watermark_mismatch"
        | "config_changed";
      nextDshRevision: number | null;
    };

/**
 * 依据已提交的 canonical 历史水位判断原生会话缓存是否允许续接。
 * 任何一项证据不吻合均强制走冷建（对 DSH 分配单调递增的新 revision 触发 migrationContext，
 * 对外部提供方构造有界 Cross-Core Handoff Packet）。
 */
export function decideSessionReuseOrFresh(input: {
  target: CanonicalTargetId;
  stored: StoredSessionContinuity | null;
  currentWatermark: CanonicalHistoryWatermark;
  currentConfigFingerprint: string;
}): SessionReuseDecision {
  const { target, stored, currentWatermark, currentConfigFingerprint } = input;
  const computeNextDshRevision = () => {
    if (target !== "native:dsh") return null;
    const base = Math.max(
      stored?.dshRevision ?? 0,
      currentWatermark.truncationCount,
    );
    return base + 1;
  };

  if (!stored) {
    return {
      action: "fresh",
      reason: "no_prior_session",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  if (stored.canonicalTarget !== target) {
    return {
      action: "fresh",
      reason: "target_mismatch",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  if (stored.status !== "ready") {
    return {
      action: "fresh",
      reason: "session_not_ready",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  if (target === "native:dsh") {
    if (stored.dshRevision === null || stored.dshRevision < 1) {
      return {
        action: "fresh",
        reason: "missing_session_handle",
        nextDshRevision: computeNextDshRevision(),
      };
    }
  } else if (target.startsWith("instance:")) {
    if (!stored.externalSessionId) {
      return {
        action: "fresh",
        reason: "missing_session_handle",
        nextDshRevision: null,
      };
    }
  }
  if (stored.watermark.truncationCount !== currentWatermark.truncationCount) {
    return {
      action: "fresh",
      reason: "truncation_changed",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  if (
    stored.watermark.messageCount !== currentWatermark.messageCount ||
    stored.watermark.lastMessageId !== currentWatermark.lastMessageId ||
    stored.watermark.prefixSha256 !== currentWatermark.prefixSha256
  ) {
    return {
      action: "fresh",
      reason: "watermark_mismatch",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  if (stored.configFingerprint !== currentConfigFingerprint) {
    return {
      action: "fresh",
      reason: "config_changed",
      nextDshRevision: computeNextDshRevision(),
    };
  }
  return {
    action: "resume",
    externalSessionId: stored.externalSessionId,
    dshRevision: stored.dshRevision,
  };
}

export type SessionClaimValidationVerdict =
  | { allowed: true; nextRowVersion: number }
  | {
      allowed: false;
      reason:
        | "thread_lease_mismatch"
        | "row_version_conflict"
        | "pinned_attempt_mismatch"
        | "pinned_not_claimable";
    };

/**
 * 生产与形式化验证共用的会话占用守卫：
 * 校验线程租约归属、固定绑定代次以及会话行乐观版本号，防止旧执行租约过期恢复后无条件覆盖新占用者。
 */
export function validateSessionClaimTransition(input: {
  activeThreadRunId: string | null;
  /** 当线程行存在于 `chisabot_local_threads` 且开启租约核验时为 `true`，此时空租约（`null`）同样拒绝占行。 */
  requireThreadLease?: boolean;
  pinned: PinnedRunSnapshot | null;
  stored: StoredSessionContinuity | null;
  expectedRowVersion: number | null;
  incomingRunId: string;
  incomingAttempt: number;
}): SessionClaimValidationVerdict {
  const {
    activeThreadRunId,
    requireThreadLease = true,
    pinned,
    stored,
    expectedRowVersion,
    incomingRunId,
    incomingAttempt,
  } = input;
  if (requireThreadLease) {
    if (!activeThreadRunId || activeThreadRunId !== incomingRunId) {
      return { allowed: false, reason: "thread_lease_mismatch" };
    }
  } else if (
    activeThreadRunId !== null &&
    activeThreadRunId !== incomingRunId
  ) {
    return { allowed: false, reason: "thread_lease_mismatch" };
  }
  if (pinned) {
    if (pinned.runId !== incomingRunId || pinned.attempt !== incomingAttempt) {
      return { allowed: false, reason: "pinned_attempt_mismatch" };
    }
    if (
      pinned.state === "stopping" ||
      pinned.state === "cancelled" ||
      pinned.state === "failed" ||
      pinned.state === "completed"
    ) {
      return { allowed: false, reason: "pinned_not_claimable" };
    }
  }
  const actualVersion = stored ? (stored.rowVersion ?? 1) : null;
  if (actualVersion !== expectedRowVersion) {
    return { allowed: false, reason: "row_version_conflict" };
  }
  return {
    allowed: true,
    nextRowVersion: (actualVersion ?? 0) + 1,
  };
}

export type PinnedRunSnapshot = {
  runId: string;
  threadId: string;
  ownerUserId: string;
  botId: string;
  canonicalTarget: CanonicalTargetId;
  configFingerprint: string;
  attempt: number;
  state: CoreRunPhase;
};

export type AttemptCommitVerdict =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "run_mismatch"
        | "stale_attempt"
        | "run_not_active"
        | "canonical_not_committed";
    };

/**
 * 校验某次 provider 完成事件是否有权提交终态或提升可续接会话缓存。
 * 必须同时满足：runId 匹配、attempt 为当前最新、未处于停止/取消/失败态，且 PG canonical 已提交。
 */
export function validateAttemptCommitOrPromote(input: {
  pinned: PinnedRunSnapshot;
  incomingRunId: string;
  incomingAttempt: number;
  canonicalCommitted: boolean;
  requireCanonicalCommit: boolean;
  /** 仅用于已达成持久化提交见证的延迟提升核验（允许 `state === "completed"`）。 */
  allowCompletedPin?: boolean;
}): AttemptCommitVerdict {
  const {
    pinned,
    incomingRunId,
    incomingAttempt,
    canonicalCommitted,
    requireCanonicalCommit,
    allowCompletedPin = false,
  } = input;
  if (pinned.runId !== incomingRunId) {
    return { allowed: false, reason: "run_mismatch" };
  }
  if (pinned.attempt !== incomingAttempt) {
    return { allowed: false, reason: "stale_attempt" };
  }
  const stateAllowed =
    pinned.state === "running" ||
    pinned.state === "awaiting_input" ||
    (allowCompletedPin && pinned.state === "completed");
  if (!stateAllowed) {
    return { allowed: false, reason: "run_not_active" };
  }
  if (requireCanonicalCommit && !canonicalCommitted) {
    return { allowed: false, reason: "canonical_not_committed" };
  }
  return { allowed: true };
}

export type SessionPromotionDecision =
  | {
      allowed: true;
      externalSessionId: string | null;
      dshRevision: number | null;
      promotedWatermark: CanonicalHistoryWatermark;
      configFingerprint: string;
    }
  | {
      allowed: false;
      reason:
        | "missing_session"
        | "session_not_in_flight"
        | "claim_mismatch"
        | "candidate_mismatch"
        | "missing_witness"
        | "witness_mismatch"
        | "truncation_changed"
        | "config_fingerprint_mismatch"
        | "run_mismatch"
        | "stale_attempt"
        | "run_not_active"
        | "canonical_not_committed";
      shouldInvalidate: boolean;
    };

/**
 * 生产账本（`core-session-ledger.ts`）与形式化验证共用的两阶段提交见证提升守卫：
 * - 强制通过 `validateAttemptCommitOrPromote` 核对固定绑定与代次；
 * - 强制要求精确匹配 `(thread, run, attempt)` 的持久化提交见证（绝不用截断后的当前历史伪造旧回合水位）；
 * - 核对截断代次与配置指纹；任何失配均拒绝提升，并在候选已不可恢复时显式要求失效。
 */
export function evaluateSessionPromotion(input: {
  pinned: PinnedRunSnapshot | null;
  session: StoredSessionContinuity | null;
  witness: RunCommitWitnessSnapshot | null;
  currentTruncationCount: number;
  incomingRunId: string;
  incomingAttempt: number;
  expectedConfigFingerprint?: string;
  allowCompletedPin?: boolean;
}): SessionPromotionDecision {
  const {
    pinned,
    session,
    witness,
    currentTruncationCount,
    incomingRunId,
    incomingAttempt,
    expectedConfigFingerprint,
    allowCompletedPin = true,
  } = input;

  if (!session) {
    return {
      allowed: false,
      reason: "missing_session",
      shouldInvalidate: false,
    };
  }
  if (session.status !== "in_flight") {
    return {
      allowed: false,
      reason: "session_not_in_flight",
      shouldInvalidate: false,
    };
  }
  if (
    session.claimedByRunId !== incomingRunId ||
    session.claimedByAttempt !== incomingAttempt
  ) {
    return {
      allowed: false,
      reason: "claim_mismatch",
      shouldInvalidate: false,
    };
  }
  if (
    session.candidateRunId !== incomingRunId ||
    session.candidateAttempt !== incomingAttempt
  ) {
    return {
      allowed: false,
      reason: "candidate_mismatch",
      shouldInvalidate: true,
    };
  }

  if (pinned) {
    const attemptVerdict = validateAttemptCommitOrPromote({
      pinned,
      incomingRunId,
      incomingAttempt,
      canonicalCommitted: witness !== null,
      requireCanonicalCommit: true,
      allowCompletedPin,
    });
    if (!attemptVerdict.allowed) {
      const shouldInvalidate =
        attemptVerdict.reason === "run_not_active" ||
        attemptVerdict.reason === "stale_attempt";
      return {
        allowed: false,
        reason: attemptVerdict.reason,
        shouldInvalidate,
      };
    }
  }

  if (session.watermark.truncationCount !== currentTruncationCount) {
    return {
      allowed: false,
      reason: "truncation_changed",
      shouldInvalidate: true,
    };
  }
  if (!witness) {
    return {
      allowed: false,
      reason: "missing_witness",
      shouldInvalidate: false,
    };
  }
  if (
    witness.runId !== incomingRunId ||
    witness.attempt !== incomingAttempt ||
    witness.canonicalTarget !== session.canonicalTarget
  ) {
    return {
      allowed: false,
      reason: "witness_mismatch",
      shouldInvalidate: true,
    };
  }
  if (witness.watermark.truncationCount !== currentTruncationCount) {
    return {
      allowed: false,
      reason: "truncation_changed",
      shouldInvalidate: true,
    };
  }
  const targetFingerprint =
    expectedConfigFingerprint ?? session.configFingerprint;
  if (
    witness.configFingerprint !== session.configFingerprint ||
    session.configFingerprint !== targetFingerprint
  ) {
    return {
      allowed: false,
      reason: "config_fingerprint_mismatch",
      shouldInvalidate: true,
    };
  }

  return {
    allowed: true,
    externalSessionId:
      witness.externalSessionId ??
      session.candidateSessionId ??
      session.externalSessionId,
    dshRevision:
      witness.dshRevision ??
      session.candidateDshRevision ??
      session.dshRevision,
    promotedWatermark: witness.watermark,
    configFingerprint: session.configFingerprint,
  };
}

export type PendingInputRecord = {
  runId: string;
  attempt: number;
  requestId: string;
  ownerUserId: string;
  expiresAtMs: number;
  consumed: boolean;
};

export type PendingInputAnswerVerdict =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "no_pending_request"
        | "already_consumed"
        | "run_not_awaiting_input"
        | "owner_mismatch"
        | "run_mismatch"
        | "attempt_mismatch"
        | "request_mismatch"
        | "expired";
    };

/** 一次性追问/审批回答 CAS 校验：严禁重复消费、跨请求串答、非拥有者代答或停止后放行。 */
export function validatePendingInputAnswer(input: {
  runPhase: CoreRunPhase;
  pending: PendingInputRecord | null;
  incomingRunId: string;
  incomingAttempt: number;
  incomingRequestId: string;
  actorUserId: string;
  nowMs: number;
}): PendingInputAnswerVerdict {
  const {
    runPhase,
    pending,
    incomingRunId,
    incomingAttempt,
    incomingRequestId,
    actorUserId,
    nowMs,
  } = input;
  if (!pending) return { allowed: false, reason: "no_pending_request" };
  if (pending.consumed) return { allowed: false, reason: "already_consumed" };
  if (!canRunPhaseAcceptPendingInput(runPhase)) {
    return { allowed: false, reason: "run_not_awaiting_input" };
  }
  if (pending.ownerUserId !== actorUserId) {
    return { allowed: false, reason: "owner_mismatch" };
  }
  if (pending.runId !== incomingRunId) {
    return { allowed: false, reason: "run_mismatch" };
  }
  if (pending.attempt !== incomingAttempt) {
    return { allowed: false, reason: "attempt_mismatch" };
  }
  if (pending.requestId !== incomingRequestId) {
    return { allowed: false, reason: "request_mismatch" };
  }
  if (nowMs > pending.expiresAtMs) {
    return { allowed: false, reason: "expired" };
  }
  return { allowed: true };
}

export type SubagentDelegationInput = {
  parentDepth: number;
  parentAncestors: readonly CanonicalTargetId[];
  targetCanonicalId: CanonicalTargetId;
  allowNestedSubagents: boolean;
  ancestorMaxDepths: readonly number[];
  capacityAvailable: boolean;
};

export type SubagentDelegationVerdict =
  | {
      allowed: true;
      childDepth: number;
      childAncestors: CanonicalTargetId[];
      effectiveMaxDepth: number;
    }
  | {
      allowed: false;
      reason:
        | "cycle_detected"
        | "nesting_forbidden"
        | "max_depth_exceeded"
        | "capacity_exhausted";
      message: string;
    };

/**
 * 统一子代理防递归、深度交集与独立容量守卫（覆盖直接自环与 DSH → 外部 → DSH 间接环）。
 * 全部深度与祖先链由服务端从已验证的父执行派生，不信任模型入参。
 */
export function decideSubagentDelegation(
  input: SubagentDelegationInput,
): SubagentDelegationVerdict {
  const depth = Math.max(0, Math.floor(input.parentDepth));
  if (input.parentAncestors.includes(input.targetCanonicalId)) {
    return {
      allowed: false,
      reason: "cycle_detected",
      message:
        "检测到智能体自调用或循环委派链路（祖先链已包含目标智能体），已自动拦截以防死循环。",
    };
  }
  if (depth >= 1 && !input.allowNestedSubagents) {
    return {
      allowed: false,
      reason: "nesting_forbidden",
      message: "当前机器人未开启子代理嵌套互调权限。",
    };
  }
  const positiveCaps = input.ancestorMaxDepths.filter(
    (n) => Number.isFinite(n) && n >= 1,
  );
  const effectiveMaxDepth =
    positiveCaps.length > 0 ? Math.floor(Math.min(...positiveCaps)) : 1;
  const childDepth = depth + 1;
  if (childDepth > effectiveMaxDepth) {
    return {
      allowed: false,
      reason: "max_depth_exceeded",
      message: `已达到最大子代理嵌套深度上限（${effectiveMaxDepth} 层），无法继续下发。`,
    };
  }
  if (!input.capacityAvailable) {
    return {
      allowed: false,
      reason: "capacity_exhausted",
      message: "当前目标执行环境并发槽位已满，请稍后重试或改用异步派发。",
    };
  }
  return {
    allowed: true,
    childDepth,
    childAncestors: [...input.parentAncestors, input.targetCanonicalId],
    effectiveMaxDepth,
  };
}

/**
 * 决策是否拒绝一个进入执行前检查的不可用核心（fail-closed：永不静默回退）。
 */
export function evaluateCoreAdmissionError(input: {
  ready: boolean;
  code?: CoreFailureCode;
  message: string;
}): { ok: true } | { ok: false; code: CoreFailureCode; message: string } {
  if (input.ready) return { ok: true };
  return {
    ok: false,
    code: input.code ?? "core_offline",
    message: input.message,
  };
}
