import type { InboxTriagePayload as SharedInboxTriagePayload } from "../../../../shared/inbox";
import {
  isMidTurnTriageStatus,
  isTriageAction,
  isTriageCommittedAction,
  isTriageExecutionPhase,
  isTriageOverrideAction,
  isTriageSubIntent,
  type LegacyTriageCommittedAction,
  type MidTurnTriageInfo,
  type MidTurnTriageStatus,
  type StatusSnapshot,
  type TriageCommittedAction,
  type TriageOverrideAction,
} from "../../../../shared/interaction-protocol";

export type CommittedTriageAction =
  | TriageCommittedAction
  | LegacyTriageCommittedAction;

export type InboxTriagePayload = SharedInboxTriagePayload;

export type RestoredInboxTriage = MidTurnTriageInfo & {
  committedAction?: CommittedTriageAction;
  overrideExpiresAt?: number;
};

const LEGACY_COMMITTED_ACTIONS = new Set<string>([
  "safe_boundary_revision",
  "delegated_parallel",
  "supplement",
]);

export function isCommittedTriageAction(
  value: unknown,
): value is CommittedTriageAction {
  return (
    isTriageCommittedAction(value) ||
    (typeof value === "string" && LEGACY_COMMITTED_ACTIONS.has(value))
  );
}

export function parseOverrideExpiresAt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function isStatusSnapshot(value: unknown): value is StatusSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    isTriageExecutionPhase(rec.phase) &&
    Array.isArray(rec.activeTools) &&
    typeof rec.elapsedMs === "number" &&
    typeof rec.msSinceLastEvent === "number" &&
    typeof rec.suspectedStall === "boolean"
  );
}

export function triageLabelForCommittedAction(
  committedAction: CommittedTriageAction,
  taskTitle?: string,
): string {
  switch (committedAction) {
    case "queued":
      return "已加入待发队列";
    case "steer_cut":
      return "已打断上一轮，按新要求继续";
    case "safe_boundary_steer":
    case "safe_boundary_revision":
      return "等待当前操作完成后，按新要求继续";
    case "demoted_current_to_background":
      return "原任务已转后台，主对话立即回复";
    case "demote_pending_safe_boundary":
      return "当前步骤完成后原任务转后台，随即回复此消息";
    case "delegated_new_to_background":
    case "delegated_parallel":
      return taskTitle
        ? `已派发独立后台任务「${taskTitle}」`
        : "已派发独立后台任务并行推进";
    case "status_replied":
      return "已返回当前运行状态";
    case "supplement":
      return "已补充至当前对话";
    case "cancelled":
      return "已停止当前任务";
  }
}

function statusForCommittedAction(
  committedAction: CommittedTriageAction,
): MidTurnTriageStatus {
  switch (committedAction) {
    case "steer_cut":
    case "safe_boundary_steer":
    case "safe_boundary_revision":
      return "revision";
    case "demoted_current_to_background":
    case "demote_pending_safe_boundary":
    case "delegated_new_to_background":
    case "delegated_parallel":
      return "parallel";
    case "queued":
    case "status_replied":
    case "supplement":
      return "supplement";
    case "cancelled":
      return "cancelled";
  }
}

/**
 * 统一规范化服务端 `POST /inbox`、`PATCH /inbox` 与 `GET /inbox` 返回的分诊元数据：
 * - 文案与状态严格按 `committedAction` 映射（兼容全部 8 个规范动作与历史值）；
 * - 纠偏胶囊严格受 `overrideEligible === true` 且未过期门控。
 */
function hasTriagePayloadSignal(payload?: InboxTriagePayload | null): boolean {
  if (!payload) return false;
  return (
    isCommittedTriageAction(payload.committedAction) ||
    isMidTurnTriageStatus(payload.status) ||
    isTriageAction(payload.action) ||
    isTriageSubIntent(payload.subIntent) ||
    typeof payload.confidence === "number" ||
    typeof payload.rationaleZh === "string" ||
    typeof payload.safeBoundaryRequired === "boolean" ||
    typeof payload.overrideEligible === "boolean" ||
    payload.overrideAction !== undefined ||
    payload.suggestedOverride !== undefined ||
    payload.statusSnapshot !== undefined ||
    typeof payload.workerId === "string" ||
    typeof payload.demotedWorkerId === "string" ||
    typeof payload.workerTitle === "string" ||
    typeof payload.demotedTaskTitle === "string"
  );
}

export function normalizeInboxTriage(
  messageId: string,
  payload?: InboxTriagePayload | null,
  fallback?: {
    status?: string;
    steerAction?: string;
    workerId?: string;
    workerTitle?: string;
    now?: number;
  },
): RestoredInboxTriage | null {
  const now = fallback?.now ?? Date.now();
  const committedAction = isCommittedTriageAction(payload?.committedAction)
    ? payload.committedAction
    : undefined;
  const rawTaskId =
    (typeof payload?.demotedWorkerId === "string" &&
    payload.demotedWorkerId.trim()
      ? payload.demotedWorkerId.trim()
      : typeof payload?.workerId === "string" && payload.workerId.trim()
        ? payload.workerId.trim()
        : fallback?.workerId?.trim()) || undefined;
  const rawTaskTitle =
    (typeof payload?.demotedTaskTitle === "string" &&
    payload.demotedTaskTitle.trim()
      ? payload.demotedTaskTitle.trim()
      : typeof payload?.workerTitle === "string" && payload.workerTitle.trim()
        ? payload.workerTitle.trim()
        : fallback?.workerTitle?.trim()) || undefined;

  let triageStatus: MidTurnTriageStatus | undefined;
  if (committedAction) {
    triageStatus = statusForCommittedAction(committedAction);
  } else if (isMidTurnTriageStatus(payload?.status)) {
    triageStatus = payload.status;
  } else if (
    fallback?.steerAction === "delegated" ||
    fallback?.status === "delegated"
  ) {
    triageStatus = "parallel";
  } else if (
    fallback?.steerAction === "cut" ||
    fallback?.steerAction === "segment-cut" ||
    fallback?.steerAction === "next-step"
  ) {
    triageStatus = "revision";
  } else if (hasTriagePayloadSignal(payload)) {
    triageStatus = "revision";
  }

  if (!triageStatus) return null;

  const overrideActionCandidate =
    payload?.overrideAction ?? payload?.suggestedOverride;
  const recommendedOverride: TriageOverrideAction | undefined =
    isTriageOverrideAction(overrideActionCandidate)
      ? overrideActionCandidate
      : undefined;
  const overrideExpiresAt = parseOverrideExpiresAt(payload?.overrideExpiresAt);
  const notExpired = overrideExpiresAt === undefined || overrideExpiresAt > now;
  const canOverride =
    payload?.overrideEligible === true &&
    Boolean(recommendedOverride) &&
    notExpired;

  const rationaleZh =
    typeof payload?.rationaleZh === "string" && payload.rationaleZh.trim()
      ? payload.rationaleZh.trim()
      : undefined;

  let reason: string | undefined;
  if (committedAction) {
    reason = triageLabelForCommittedAction(committedAction, rawTaskTitle);
  } else if (rationaleZh) {
    reason = rationaleZh;
  } else if (typeof payload?.reason === "string" && payload.reason.trim()) {
    reason = payload.reason.trim();
  } else if (triageStatus === "revision" && payload?.safeBoundaryRequired) {
    reason = "等待当前操作完成后，按新要求继续";
  }

  const targetMessageId =
    typeof payload?.messageId === "string" && payload.messageId.trim()
      ? payload.messageId.trim()
      : messageId;

  const snapshot = isStatusSnapshot(payload?.statusSnapshot)
    ? payload.statusSnapshot
    : undefined;

  return {
    messageId: targetMessageId,
    status: triageStatus,
    ...(committedAction ? { committedAction } : {}),
    ...(isTriageAction(payload?.action) ? { action: payload.action } : {}),
    ...(isTriageSubIntent(payload?.subIntent)
      ? { subIntent: payload.subIntent }
      : {}),
    ...(isTriageExecutionPhase(payload?.phase) ? { phase: payload.phase } : {}),
    ...(typeof payload?.confidence === "number"
      ? { confidence: payload.confidence }
      : {}),
    ...(typeof payload?.lowConfidence === "boolean"
      ? { lowConfidence: payload.lowConfidence }
      : {}),
    ...(typeof payload?.fallbackUsed === "boolean"
      ? { fallbackUsed: payload.fallbackUsed }
      : {}),
    ...(rationaleZh ? { rationaleZh } : {}),
    ...(typeof payload?.safeBoundaryRequired === "boolean"
      ? { safeBoundaryRequired: payload.safeBoundaryRequired }
      : {}),
    ...(typeof payload?.degradedReason === "string"
      ? { degradedReason: payload.degradedReason }
      : {}),
    ...(typeof payload?.suspectedStall === "boolean"
      ? { suspectedStall: payload.suspectedStall }
      : {}),
    canOverride,
    overrideEligible: canOverride,
    ...(canOverride && recommendedOverride
      ? {
          recommendedOverride,
          overrideAction: recommendedOverride,
        }
      : {}),
    ...(canOverride && overrideExpiresAt !== undefined
      ? { overrideExpiresAt }
      : {}),
    ...(rawTaskId ? { taskId: rawTaskId, demotedWorkerId: rawTaskId } : {}),
    ...(rawTaskTitle
      ? { taskTitle: rawTaskTitle, demotedTaskTitle: rawTaskTitle }
      : {}),
    ...(reason ? { reason } : {}),
    ...(snapshot ? { statusSnapshot: snapshot } : {}),
    updatedAt: new Date(now).toISOString(),
  };
}
