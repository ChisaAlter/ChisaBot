import type { Message } from "@ag-ui/core";
import { useCallback, useSyncExternalStore } from "react";
import {
  isMidTurnTriageStatus,
  isQueueHoldReason,
  isTriageAction,
  isTriageCommittedAction,
  isTriageExecutionPhase,
  isTriageOverrideAction,
  isTriageSubIntent,
  type LegacyTriageCommittedAction,
  type MidTurnTriageInfo,
  type MidTurnTriageStatus,
  type QueueHoldReason,
  type StatusSnapshot,
  type TriageCommittedAction,
  type TriageOverrideAction,
  type TurnHandoffEventKind,
} from "../../../../shared/interaction-protocol";
import {
  draftFilesAccepted,
  draftFilesRejected,
  draftFilesSubmitting,
} from "../chat/ui-memory";
import { type ClientOptions, tryClient } from "../client";
import { registerEnvironmentResetHook } from "../deployment/reset-environment-state";

export type InboxMessage = Message & {
  metadata?: {
    chisabotInbox?: { skillIds?: string[]; skillInstructions?: string[] };
  };
};
export type InboxDraft = { message: InboxMessage; skillIds?: string[] };

/** Display text only; the original typed message remains the send payload. */
export function inboxMessageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
}

/**
 * 机器人回答期间又发来的消息（DESIGN.md §38.1；服务器那边是 server/src/thread-inbox.ts）。
 *
 * 发送时如果机器人正在回答，消息不进 会话客户端 的消息列表，而是 POST 到这个对话的收件箱，界面在消息
 * 列表末尾画一个淡一点的「已排队」气泡。正在跑的那一轮在下一步把它读进去，服务器推一张消息快照，
 * 这条消息出现在对话记录里它被读到的位置——排队气泡消失，那条消息下面淡出一个「已读取」。
 * 运行结束时还在排队的（入队和结束撞上了），由客户端按普通消息发出去，不会丢。
 */
export type QueuedStatus = "sending" | "queued" | "held" | "paused" | "failed";
export type QueuedSteerAction =
  | "cut"
  | "next-step"
  | "segment-cut"
  | "queued"
  | "delegated";
export type QueuedMessage = {
  id: string;
  text: string;
  message?: InboxMessage;
  skillIds?: string[];
  status: QueuedStatus;
  deliveryMode?: "smart" | "steer" | "queue";
  steerAction?: QueuedSteerAction;
  queueOrder?: number;
  holdReason?: QueueHoldReason;
  routeStrategy?: string;
  statusSnapshot?: StatusSnapshot;
  /** 发送失败时保留的真实错误原因，便于用户排查或编辑后重试。 */
  error?: string;
  at: number;
  /**
   * 别的设备排的（全端同步，DESIGN.md §42）：这里只显示，回答结束时不由这台设备补发——补发只归排它的那台，
   * 否则两台设备会把同一条各发一遍。
   */
  remote?: boolean;
  kind?: "message" | "worker_result";
};

/** 这台设备（这个浏览器）自己排过的消息 id，用来区分「我排的」和「别的设备排的」。 */
const OWN_KEY = "chisabot-inbox-own";
function ownIds(): string[] {
  try {
    const raw = window.localStorage.getItem(OWN_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list)
      ? list.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}
function rememberOwn(id: string) {
  try {
    window.localStorage.setItem(
      OWN_KEY,
      JSON.stringify(
        [...ownIds().filter((other) => other !== id), id].slice(-200),
      ),
    );
  } catch {
    // 存不了：最坏是刷新后这条被当作别的设备排的，不补发（服务器那一轮仍会读到它）。
  }
}

/** 本设备发出的用户消息 id 也记入归属表：服务端在暂停竞态下把它收进 held 时仍归本设备。 */
export function rememberOwnMessage(id: string): void {
  if (id.trim()) rememberOwn(id);
}

export type StatusOverlayItem = {
  id: string;
  text: string;
  snapshot: StatusSnapshot;
  canDemote?: boolean;
  createdAt: number;
};

export type TurnHandoffRecord = {
  /** 被打断或转入后台的原回合锚点（用户消息 ID 或 runId）。 */
  fromMessageId?: string | null;
  fromRunId?: string | null;
  triggerMessageId: string;
  kind: TurnHandoffEventKind;
  workerId?: string | null;
  workerTitle?: string | null;
  demotionMode?: string | null;
  rationaleZh?: string | null;
  canRestoreToBackground?: boolean;
  overrideExpiresAt?: number;
  updatedAt: number;
};

const queues = new Map<string, QueuedMessage[]>();
export const PENDING_QUEUE_STORAGE_KEY = "chisabot-inbox-pending:v1";
const PENDING_STORAGE_KEY = PENDING_QUEUE_STORAGE_KEY;
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INACTIVE_RETRY_POLL_MS = 150;
/** How long a busy-send waits for the server run to become active before falling back to a normal send. */
export const BUSY_SEND_AWAIT_ACTIVE_MS = 2_500;
let queuesLoaded = false;
const resumingSubmissions = new Set<string>();

function isQueuedStatus(value: unknown): value is QueuedStatus {
  return (
    value === "sending" ||
    value === "queued" ||
    value === "held" ||
    value === "paused" ||
    value === "failed"
  );
}

function parsePersistedQueueItem(
  value: unknown,
  now: number,
): QueuedMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id.trim()) return null;
  if (typeof rec.text !== "string") return null;
  if (!isQueuedStatus(rec.status)) return null;
  if (typeof rec.at !== "number" || !Number.isFinite(rec.at)) return null;
  if (now - rec.at > PENDING_TTL_MS) return null;
  return {
    id: rec.id,
    text: rec.text,
    status: rec.status,
    at: rec.at,
    ...(rec.message &&
    typeof rec.message === "object" &&
    !Array.isArray(rec.message)
      ? { message: rec.message as InboxMessage }
      : {}),
    ...(Array.isArray(rec.skillIds)
      ? {
          skillIds: rec.skillIds.filter(
            (entry): entry is string => typeof entry === "string",
          ),
        }
      : {}),
    ...(rec.deliveryMode === "smart" ||
    rec.deliveryMode === "steer" ||
    rec.deliveryMode === "queue"
      ? { deliveryMode: rec.deliveryMode }
      : {}),
    ...(typeof rec.steerAction === "string"
      ? { steerAction: rec.steerAction as QueuedSteerAction }
      : {}),
    ...(typeof rec.queueOrder === "number" &&
    Number.isFinite(rec.queueOrder)
      ? { queueOrder: rec.queueOrder }
      : {}),
    ...(isQueueHoldReason(rec.holdReason)
      ? { holdReason: rec.holdReason }
      : {}),
    ...(typeof rec.routeStrategy === "string"
      ? { routeStrategy: rec.routeStrategy }
      : {}),
    ...(typeof rec.error === "string" ? { error: rec.error } : {}),
    ...(rec.remote === true ? { remote: true } : {}),
    ...(rec.kind === "worker_result"
      ? { kind: "worker_result" as const }
      : {}),
  };
}

function loadPersistedQueues(): void {
  try {
    const raw = window.localStorage.getItem(PENDING_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [threadId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!Array.isArray(value)) continue;
      const items = value
        .map((entry) => parsePersistedQueueItem(entry, now))
        .filter((entry): entry is QueuedMessage => entry !== null);
      if (items.length) queues.set(threadId, items);
    }
  } catch {
    // Storage unavailable or corrupted: fall back to the in-memory queue.
  }
}

function ensureQueuesLoaded(): void {
  if (queuesLoaded) return;
  queuesLoaded = true;
  loadPersistedQueues();
}

function persistQueues(): void {
  try {
    const payload: Record<string, QueuedMessage[]> = {};
    for (const [threadId, items] of queues) {
      const keep = items.filter((item) => !item.remote);
      if (keep.length) payload[threadId] = keep;
    }
    if (Object.keys(payload).length === 0)
      window.localStorage.removeItem(PENDING_STORAGE_KEY);
    else
      window.localStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage unavailable or full: in-memory queue remains authoritative for this tab.
  }
}

/** Load the persisted pending queue for this browser (restore paths also hydrate lazily). */
export function hydrateQueuedMessages(): void {
  ensureQueuesLoaded();
}

/** 最近一次 GET /inbox 的线程级运行/暂停控制位（用于暂停态发送路由与空闲态队列可见性）。 */
const inboxRunning = new Set<string>();
const inboxPaused = new Set<string>();
/** 最近一次 GET /inbox / move 响应里的服务端可移动项顺序（含本地隐藏的 worker_result 行）。 */
const serverMoveOrders = new Map<string, readonly string[]>();
/** 收件箱恢复出的非终态分诊 / 纠偏元数据（按 threadId -> messageId 叠加到正式历史气泡，绝不凭空拼装 delegated 气泡）。 */
const restoredTriage = new Map<string, ReadonlyMap<string, RestoredInboxTriage>>();
/** 非落库 status_check（"你卡住了？"）瞬态状态浮层（按 threadId 隔离，刷新后可从 GET /inbox 恢复）。 */
const statusOverlays = new Map<string, StatusOverlayItem[]>();
/** 原回合打断 / 转后台交接元数据（按 threadId -> triggerMessageId 或 fromMessageId）。 */
const turnHandoffs = new Map<string, ReadonlyMap<string, TurnHandoffRecord>>();
const HANDOFF_STORAGE_KEY = "chisabot-turn-handoffs";
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
let handoffsLoaded = false;
/** 服务端已派发新回合（nextRunId）：客户端兜底 flush 不得再自行 runAgent 抢跑。 */
const serverDispatches = new Map<string, { runId: string; at: number }>();
const SERVER_DISPATCH_GUARD_MS = 10_000;
/** 刚被读进去的消息 id → 读到的时间（「已读取」标记几秒后淡出）。 */
const readAt = new Map<string, number>();
const readMarkListeners = new Map<string, Set<() => void>>();
const listeners = new Set<() => void>();
const accountSignalListeners = new Set<(threadId?: string) => void>();
const EMPTY: QueuedMessage[] = [];
const EMPTY_TRIAGE_MAP: ReadonlyMap<string, RestoredInboxTriage> = new Map();
const EMPTY_STATUS_OVERLAYS: StatusOverlayItem[] = [];
const EMPTY_HANDOFF_MAP: ReadonlyMap<string, TurnHandoffRecord> = new Map();

export type CommittedTriageAction =
  | TriageCommittedAction
  | LegacyTriageCommittedAction;

export type InboxTriagePayload = {
  status?: unknown;
  action?: unknown;
  subIntent?: unknown;
  committedAction?: unknown;
  confidence?: unknown;
  lowConfidence?: unknown;
  fallbackUsed?: unknown;
  rationaleZh?: unknown;
  phase?: unknown;
  degradedReason?: unknown;
  suspectedStall?: unknown;
  overrideEligible?: unknown;
  overrideAction?: unknown;
  suggestedOverride?: unknown;
  overrideExpiresAt?: unknown;
  safeBoundaryRequired?: unknown;
  workerId?: unknown;
  workerTitle?: unknown;
  demotedWorkerId?: unknown;
  demotedTaskTitle?: unknown;
  messageId?: unknown;
  reason?: unknown;
  statusSnapshot?: unknown;
};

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

function parseOverrideExpiresAt(value: unknown): number | undefined {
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
    ...(isTriageExecutionPhase(payload?.phase)
      ? { phase: payload.phase }
      : {}),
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

function emit() {
  for (const listener of listeners) listener();
}

function subscribeReadMark(messageId: string, listener: () => void) {
  let bucket = readMarkListeners.get(messageId);
  if (!bucket) {
    bucket = new Set();
    readMarkListeners.set(messageId, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = readMarkListeners.get(messageId);
    current?.delete(listener);
    if (current && current.size === 0) readMarkListeners.delete(messageId);
  };
}

function notifyReadMark(messageId: string) {
  const bucket = readMarkListeners.get(messageId);
  if (!bucket) return;
  for (const listener of [...bucket]) listener();
}

function isReadMarked(messageId: string): boolean {
  const at = readAt.get(messageId);
  return at !== undefined && Date.now() - at < 6_000;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(threadId: string, next: QueuedMessage[]) {
  ensureQueuesLoaded();
  if (next.length) queues.set(threadId, next);
  else queues.delete(threadId);
  persistQueues();
  emit();
}

/** Store changes for code outside React (the inbox flush watches for a person's retry). */
export function subscribeQueued(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * A drained turn whose send failed before the server admitted it: the rows go back to the queue as
 * failed, with their files, in the order they were sent. Failed rows are never sent on their own;
 * the person's 「重试」 re-queues them and the next idle flush carries them.
 */
export function restoreFailedQueue(
  threadId: string,
  items: readonly QueuedMessage[],
) {
  if (!items.length) return;
  const ids = new Set(items.map((item) => item.id));
  set(threadId, [
    ...items.map((item) => ({ ...item, status: "failed" as const })),
    ...queuedFor(threadId).filter((other) => !ids.has(other.id)),
  ]);
}

export function queuedFor(
  threadId: string | null | undefined,
): QueuedMessage[] {
  ensureQueuesLoaded();
  return (threadId && queues.get(threadId)) || EMPTY;
}

export function inboxRunningFor(threadId: string | null | undefined): boolean {
  return Boolean(threadId && inboxRunning.has(threadId));
}

export function inboxPausedFor(threadId: string | null | undefined): boolean {
  return Boolean(threadId && inboxPaused.has(threadId));
}

export function useInboxRunning(threadId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => inboxRunningFor(threadId),
    () => false,
  );
}

export function useInboxPaused(threadId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => inboxPausedFor(threadId),
    () => false,
  );
}

export function serverMoveOrderFor(
  threadId: string | null | undefined,
): readonly string[] | undefined {
  return threadId ? serverMoveOrders.get(threadId) : undefined;
}

const MOVE_ELIGIBLE_STATUSES = new Set([
  "queued",
  "held",
  "paused",
  "owed",
  "stopped",
]);

function moveEligibleOrder(
  items: readonly { id: string; status?: string }[],
): string[] {
  return items
    .filter((item) => item.status && MOVE_ELIGIBLE_STATUSES.has(item.status))
    .map((item) => item.id);
}

export function restoredInboxTriageFor(
  threadId: string | null | undefined,
): ReadonlyMap<string, RestoredInboxTriage> {
  return (threadId && restoredTriage.get(threadId)) || EMPTY_TRIAGE_MAP;
}

export function statusOverlaysFor(
  threadId: string | null | undefined,
): StatusOverlayItem[] {
  return (threadId && statusOverlays.get(threadId)) || EMPTY_STATUS_OVERLAYS;
}

function loadPersistedTurnHandoffs(): void {
  if (handoffsLoaded) return;
  handoffsLoaded = true;
  try {
    const raw = window.localStorage.getItem(HANDOFF_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [threadId, records] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!records || typeof records !== "object" || Array.isArray(records))
        continue;
      const next = new Map<string, TurnHandoffRecord>();
      const canonical = new Map<string, TurnHandoffRecord>();
      for (const [key, value] of Object.entries(
        records as Record<string, unknown>,
      )) {
        if (!value || typeof value !== "object" || Array.isArray(value))
          continue;
        const record = value as TurnHandoffRecord;
        if (
          typeof record.triggerMessageId !== "string" ||
          typeof record.kind !== "string" ||
          typeof record.updatedAt !== "number" ||
          now - record.updatedAt > HANDOFF_TTL_MS
        )
          continue;
        const identity = `${record.fromMessageId ?? ""}|${record.triggerMessageId}`;
        const existing = canonical.get(identity);
        if (!existing) {
          canonical.set(identity, record);
          next.set(key, record);
          continue;
        }
        const merged: TurnHandoffRecord = {
          ...existing,
          ...record,
          ...(existing.canRestoreToBackground === true
            ? { canRestoreToBackground: true }
            : {}),
          ...(existing.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: existing.overrideExpiresAt }
            : {}),
        };
        canonical.set(identity, merged);
        for (const [otherKey, other] of next) {
          if (other === existing) next.set(otherKey, merged);
        }
        next.set(key, merged);
      }
      if (next.size > 0) turnHandoffs.set(threadId, next);
    }
  } catch {
    // 存储不可用：退化为仅内存保存。
  }
}

function persistTurnHandoffs(): void {
  try {
    const payload: Record<string, Record<string, TurnHandoffRecord>> = {};
    for (const [threadId, records] of turnHandoffs) {
      if (records.size === 0) continue;
      payload[threadId] = Object.fromEntries(records);
    }
    if (Object.keys(payload).length === 0)
      window.localStorage.removeItem(HANDOFF_STORAGE_KEY);
    else
      window.localStorage.setItem(HANDOFF_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 存储不可用：内存中的交接记录仍然有效。
  }
}

export function turnHandoffsFor(
  threadId: string | null | undefined,
): ReadonlyMap<string, TurnHandoffRecord> {
  loadPersistedTurnHandoffs();
  return (threadId && turnHandoffs.get(threadId)) || EMPTY_HANDOFF_MAP;
}

const serverDispatchListeners = new Set<(threadId: string) => void>();

export function subscribeServerDispatch(
  listener: (threadId: string) => void,
): () => void {
  serverDispatchListeners.add(listener);
  return () => {
    serverDispatchListeners.delete(listener);
  };
}

export function noteServerDispatch(
  threadId: string | null | undefined,
  nextRunId?: string | null,
): void {
  if (!threadId) return;
  serverDispatches.set(threadId, {
    runId: typeof nextRunId === "string" ? nextRunId.trim() : "",
    at: Date.now(),
  });
  for (const listener of [...serverDispatchListeners]) listener(threadId);
}

export function clearServerDispatch(
  threadId: string | null | undefined,
  runId?: string | null,
): void {
  if (!threadId) return;
  const entry = serverDispatches.get(threadId);
  if (runId && entry?.runId && entry.runId !== runId) return;
  serverDispatches.delete(threadId);
}

export function serverDispatchMatches(
  threadId: string | null | undefined,
  runId: string | null | undefined,
): boolean {
  if (!threadId || !runId) return false;
  const entry = serverDispatches.get(threadId);
  return Boolean(entry?.runId && entry.runId === runId);
}

export function serverDispatchPending(
  threadId: string | null | undefined,
): boolean {
  if (!threadId) return false;
  const entry = serverDispatches.get(threadId);
  if (!entry) return false;
  if (Date.now() - entry.at > SERVER_DISPATCH_GUARD_MS) {
    serverDispatches.delete(threadId);
    return false;
  }
  return true;
}

export function recordStatusOverlay(
  threadId: string,
  item: StatusOverlayItem,
): void {
  const current = statusOverlaysFor(threadId);
  const next = [...current.filter((other) => other.id !== item.id), item];
  statusOverlays.set(threadId, next);
  emit();
}

export function clearStatusOverlays(threadId: string): void {
  if (!statusOverlays.delete(threadId)) return;
  emit();
}

export function recordTurnHandoff(
  threadId: string,
  record: TurnHandoffRecord,
): void {
  loadPersistedTurnHandoffs();
  const prev = turnHandoffs.get(threadId);
  const next = new Map(prev ?? []);
  const key = record.fromMessageId?.trim() || record.triggerMessageId;
  const existing = next.get(key) ?? next.get(record.triggerMessageId);
  const merged: TurnHandoffRecord = { ...(existing ?? record) };
  for (const [field, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (
      value === null &&
      existing &&
      existing[field as keyof TurnHandoffRecord] !== undefined &&
      existing[field as keyof TurnHandoffRecord] !== null
    )
      continue;
    if (
      field === "canRestoreToBackground" &&
      value === false &&
      existing?.canRestoreToBackground === true &&
      (existing.overrideExpiresAt === undefined ||
        existing.overrideExpiresAt > Date.now())
    )
      continue;
    (merged as Record<string, unknown>)[field] = value;
  }
  next.set(key, merged);
  if (record.triggerMessageId && record.triggerMessageId !== key) {
    next.set(record.triggerMessageId, merged);
  }
  if (existing) {
    for (const [otherKey, value] of next) {
      if (
        value === existing ||
        (value.fromMessageId === existing.fromMessageId &&
          value.triggerMessageId === existing.triggerMessageId)
      ) {
        next.set(otherKey, merged);
      }
    }
  }
  turnHandoffs.set(threadId, next);
  persistTurnHandoffs();
  emit();
}

export function clearTurnHandoff(threadId: string, key: string): void {
  loadPersistedTurnHandoffs();
  const prev = turnHandoffs.get(threadId);
  if (!prev) return;
  const target = prev.get(key);
  if (!target) return;
  const next = new Map(prev);
  for (const [otherKey, value] of prev) {
    if (
      otherKey === key ||
      value === target ||
      (value.fromMessageId === target.fromMessageId &&
        value.triggerMessageId === target.triggerMessageId)
    ) {
      next.delete(otherKey);
    }
  }
  if (next.size > 0) turnHandoffs.set(threadId, next);
  else turnHandoffs.delete(threadId);
  persistTurnHandoffs();
  emit();
}

export function clearTurnHandoffsForThread(threadId: string): void {
  loadPersistedTurnHandoffs();
  if (!turnHandoffs.delete(threadId)) return;
  persistTurnHandoffs();
  emit();
}

export function useStatusOverlays(
  threadId: string | null | undefined,
): StatusOverlayItem[] {
  return useSyncExternalStore(
    subscribe,
    () => statusOverlaysFor(threadId),
    () => EMPTY_STATUS_OVERLAYS,
  );
}

export function useTurnHandoffs(
  threadId: string | null | undefined,
): ReadonlyMap<string, TurnHandoffRecord> {
  return useSyncExternalStore(
    subscribe,
    () => turnHandoffsFor(threadId),
    () => EMPTY_HANDOFF_MAP,
  );
}

const INBOX_SYNC_CHANNEL = "chisabot-inbox-sync";
const INBOX_TAB_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `inbox-tab-${Math.random().toString(36).slice(2)}`;
let broadcastSyncInstalled = false;

/** 跨标签页广播收件箱变更（同浏览器立即同步，不等待轮询）。 */
export function broadcastInboxSync(threadId: string): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(INBOX_SYNC_CHANNEL);
    channel.postMessage({
      type: "inbox-changed",
      threadId,
      senderTabId: INBOX_TAB_ID,
    });
    channel.close();
  } catch {
    // 浏览器限制时静默退避。
  }
}

export function installInboxBroadcastSync(): void {
  if (broadcastSyncInstalled || typeof BroadcastChannel === "undefined") return;
  broadcastSyncInstalled = true;
  try {
    const channel = new BroadcastChannel(INBOX_SYNC_CHANNEL);
    channel.onmessage = (
      event: MessageEvent<{
        type?: string;
        threadId?: string;
        senderTabId?: string;
      }>,
    ) => {
      const data = event.data;
      if (!data || data.senderTabId === INBOX_TAB_ID) return;
      if (data.type === "inbox-changed") {
        notifyInboxAccountSignal(
          typeof data.threadId === "string" ? data.threadId : undefined,
        );
      }
    };
  } catch {
    broadcastSyncInstalled = false;
  }
}

/** 服务端账号信号 `inboxChanged` 或同浏览器跨标签页广播触发时，通知挂载中的对话拉取最新队列。 */
export function notifyInboxAccountSignal(threadId?: string): void {
  for (const listener of [...accountSignalListeners]) {
    listener(threadId);
  }
}

export function subscribeInboxAccountSignal(
  listener: (threadId?: string) => void,
): () => void {
  installInboxBroadcastSync();
  accountSignalListeners.add(listener);
  return () => {
    accountSignalListeners.delete(listener);
  };
}

export function useQueuedMessages(
  threadId: string | null | undefined,
): QueuedMessage[] {
  return useSyncExternalStore(
    subscribe,
    () => queuedFor(threadId),
    () => EMPTY,
  );
}

export function useRestoredInboxTriage(
  threadId: string | null | undefined,
): ReadonlyMap<string, RestoredInboxTriage> {
  return useSyncExternalStore(
    subscribe,
    () => restoredInboxTriageFor(threadId),
    () => EMPTY_TRIAGE_MAP,
  );
}

/** 「已读取」标记要不要画（读到后 6 秒内），按单条 messageId 分桶订阅避免全局广播重渲。 */
export function useReadMark(messageId: string): boolean {
  const subscribeForMessage = useCallback(
    (listener: () => void) => subscribeReadMark(messageId, listener),
    [messageId],
  );
  return useSyncExternalStore(
    subscribeForMessage,
    () => isReadMarked(messageId),
    () => false,
  );
}

/** How long a send typed during Stop waits for the stopped turn to wind down (CB-104). */
export const STOPPING_WAIT_MS = 10_000;
const STOPPING_POLL_MS = 250;

const api = (threadId: string) =>
  `/api/conversations/threads/${encodeURIComponent(threadId)}/inbox`;

/**
 * 机器人正在回答时发一条：进收件箱。返回 "queued" = 已排队；"send" = 那一轮刚好已经结束，调用方照常发送。
 * 失败（网络、排队满）时气泡标成失败，可以重试或撤回。
 */
export type QueueMessageResponse = {
  queued?: boolean;
  status?: string;
  stopping?: boolean;
  mode?: "smart" | "steer" | "queue";
  steerAction?: QueuedSteerAction;
  committedAction?: CommittedTriageAction | string;
  overrideEligible?: boolean;
  overrideAction?: TriageOverrideAction | string;
  overrideExpiresAt?: number | string;
  workerId?: string;
  workerTitle?: string;
  demotedWorkerId?: string;
  demotedTaskTitle?: string;
  demotedWorker?: {
    id?: string;
    title?: string;
    status?: string;
    mode?: string;
  };
  fromMessageId?: string;
  fromRunId?: string;
  nextRunId?: string;
  commandId?: string;
  messageId?: string;
  statusSnapshot?: StatusSnapshot;
  canDemote?: boolean;
  holdReason?: QueueHoldReason;
  triage?: InboxTriagePayload;
};

export async function queueMessage(
  threadId: string,
  draft: string | InboxDraft,
  id: string = typeof draft === "string"
    ? crypto.randomUUID()
    : draft.message.id,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> & {
    mode?: "smart" | "steer" | "queue";
    onResponse?: (body: QueueMessageResponse) => void;
    /**
     * Busy-send race guard: wait this long for the server run to become active instead of
     * treating `queued:false` as an idle send while the page still considers the turn in flight.
     */
    awaitActiveMs?: number;
    /** Keep the row as a persisted local `queued` item instead of handing it to the ephemeral composer queue. */
    parkWhenInactive?: boolean;
  } = {},
): Promise<"queued" | "send" | "failed"> {
  const mode = options.mode ?? "smart";
  const text =
    typeof draft === "string" ? draft : inboxMessageText(draft.message);
  const existing = queuedFor(threadId).find((other) => other.id === id);
  const {
    error: _prevError,
    holdReason: _prevHold,
    steerAction: _prevSteer,
    routeStrategy: _prevRoute,
    ...carried
  } = existing ?? ({} as Partial<QueuedMessage>);
  const item: QueuedMessage = {
    ...carried,
    id,
    text,
    ...(typeof draft === "string"
      ? {}
      : {
          message: { ...draft.message, id } as InboxMessage,
          skillIds: draft.skillIds,
        }),
    status: "sending",
    deliveryMode: mode,
    at: existing?.at ?? Date.now(),
  };
  rememberOwn(id);
  const currentQueue = queuedFor(threadId);
  set(
    threadId,
    existing
      ? currentQueue.map((other) => (other.id === id ? item : other))
      : [...currentQueue, item],
  );
  const update = (
    status: QueuedStatus,
    extra?: {
      deliveryMode?: "smart" | "steer" | "queue";
      steerAction?: QueuedSteerAction;
      holdReason?: QueueHoldReason;
      error?: string;
    },
  ) =>
    set(
      threadId,
      queuedFor(threadId).map((other) => {
        if (other.id !== id) return other;
        const { error: _prevError, ...rest } = other;
        return { ...rest, status, ...extra };
      }),
    );
  let definiteFailure = false;
  try {
    await draftFilesSubmitting(item.message?.content, threadId);
    const post = async () => {
      const baseBody =
        typeof draft === "string"
          ? { id, text }
          : { id, message: item.message, skillIds: item.skillIds };
      const response = await tryClient(api(threadId), {
        ...options,
        method: "POST",
        body: { ...baseBody, mode },
      });
      if (!response.ok) {
        definiteFailure = true;
        const failedBody = (await response.json().catch(() => null)) as {
          error?: unknown;
          message?: unknown;
        } | null;
        const serverMessage =
          typeof failedBody?.error === "string" && failedBody.error.trim()
            ? failedBody.error.trim()
            : typeof failedBody?.message === "string" &&
                failedBody.message.trim()
              ? failedBody.message.trim()
              : response.status === 409
                ? "待发送插话已满或状态冲突，请稍后重试。"
                : `发送失败（HTTP ${response.status}）`;
        throw new Error(serverMessage);
      }
      const body = (await response.json()) as QueueMessageResponse | null;
      if (!body || typeof body.queued !== "boolean") {
        definiteFailure = true;
        throw new Error("服务端返回了无效的收件箱响应");
      }
      return body;
    };
    let body = await post();
    // CB-104: typed after Stop while the turn is still winding down. The user's intent is explicit,
    // so it is never parked: wait for the turn to end, then the caller sends it as a fresh turn.
    const waitUntil = Date.now() + STOPPING_WAIT_MS;
    const inactiveWaitUntil = Date.now() + (options.awaitActiveMs ?? 0);
    while (!options.signal?.aborted) {
      if (body.stopping) {
        if (Date.now() >= waitUntil) break;
        await new Promise((resolve) => setTimeout(resolve, STOPPING_POLL_MS));
        if (options.signal?.aborted) break;
        body = await post();
        continue;
      }
      if (
        !body.queued &&
        !inboxPausedFor(threadId) &&
        Date.now() < inactiveWaitUntil
      ) {
        // Busy send that outran the server's run admission (or a run that is still winding down):
        // retry the same idempotent POST until the active run is visible to triage/queue it.
        await new Promise((resolve) =>
          setTimeout(resolve, INACTIVE_RETRY_POLL_MS),
        );
        if (options.signal?.aborted) break;
        body = await post();
        continue;
      }
      break;
    }
    // A confirmed withdrawal can finish before the original POST response arrives.
    if (!queuedFor(threadId).some((other) => other.id === id)) return "queued";
    if (body.stopping) {
      // The stopped turn is still winding down after the wait budget: keep the row visible as
      // failed instead of silently treating it as a normal send while the server still holds it.
      draftFilesRejected(item.message?.content);
      update("failed", {
        error: "上一轮仍在停止中，消息未发出，请稍后重试。",
      });
      return "failed";
    }
    if (!body.queued) {
      if (inboxPausedFor(threadId)) {
        // 旧服务端在暂停且 runner 空闲时会回 queued:false；客户端仍按队列暂停语义留住这条，
        // 等继续队列时再发送，绝不把暂停态消息直接开成新 run。
        update("held", { deliveryMode: "queue", holdReason: "user_stop" });
        broadcastInboxSync(threadId);
        return "queued";
      }
      if (options.parkWhenInactive) {
        update("queued", { deliveryMode: mode });
        broadcastInboxSync(threadId);
        return "queued";
      }
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      return "send";
    }
    const committed =
      body.committedAction ??
      (typeof body.triage?.committedAction === "string"
        ? body.triage.committedAction
        : undefined);
    const snapshot = isStatusSnapshot(body.statusSnapshot)
      ? body.statusSnapshot
      : isStatusSnapshot(body.triage?.statusSnapshot)
        ? body.triage.statusSnapshot
        : undefined;
    const isStatusReply =
      committed === "status_replied" || Boolean(snapshot);
    const isDelegatedOrDemoted =
      body.status === "delegated" ||
      body.steerAction === "delegated" ||
      committed === "delegated_parallel" ||
      committed === "delegated_new_to_background" ||
      committed === "demoted_current_to_background" ||
      committed === "demote_pending_safe_boundary";
    if (isStatusReply && snapshot) {
      // 零打扰 status_check 永不进正式对话流或待发队列，写入瞬态状态浮层。
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      recordStatusOverlay(threadId, {
        id: body.messageId?.trim() || id,
        text,
        snapshot,
        canDemote:
          typeof body.canDemote === "boolean"
            ? body.canDemote
            : !snapshot.suspectedStall,
        createdAt: Date.now(),
      });
    } else if (
      ["read", "answered", "withdrawn", "merged"].includes(body.status ?? "")
    )
      markRead(threadId, id);
    else if (isDelegatedOrDemoted)
      // 后端已将直插输入持久化为正式对话消息或触发原任务转后台：不留在待补发队列中，防止主回合结束后重复发送或出现双影。
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
    else
      update(
        body.status === "held" ||
          (inboxPausedFor(threadId) &&
            !["paused", "owed", "stopped"].includes(body.status ?? ""))
          ? "held"
          : ["paused", "owed", "stopped"].includes(body.status ?? "")
            ? "paused"
            : "queued",
        {
          ...(body.mode ? { deliveryMode: body.mode } : {}),
          ...(body.steerAction ? { steerAction: body.steerAction } : {}),
          ...(body.holdReason ? { holdReason: body.holdReason } : {}),
        },
      );
    if (
      committed === "demoted_current_to_background" ||
      committed === "demote_pending_safe_boundary" ||
      committed === "steer_cut"
    ) {
      const workerId =
        body.demotedWorkerId ??
        body.demotedWorker?.id ??
        body.workerId ??
        (typeof body.triage?.demotedWorkerId === "string"
          ? body.triage.demotedWorkerId
          : typeof body.triage?.workerId === "string"
            ? body.triage.workerId
            : null);
      const workerTitle =
        body.demotedTaskTitle ??
        body.demotedWorker?.title ??
        body.workerTitle ??
        (typeof body.triage?.demotedTaskTitle === "string"
          ? body.triage.demotedTaskTitle
          : typeof body.triage?.workerTitle === "string"
            ? body.triage.workerTitle
            : null);
      recordTurnHandoff(threadId, {
        fromMessageId: body.fromMessageId ?? null,
        fromRunId: body.fromRunId ?? null,
        triggerMessageId: body.messageId?.trim() || id,
        kind:
          committed === "demoted_current_to_background"
            ? "demoted_to_background"
            : committed === "demote_pending_safe_boundary"
              ? "demote_pending_safe_boundary"
              : "interrupted",
        workerId,
        workerTitle,
        rationaleZh:
          typeof body.triage?.rationaleZh === "string"
            ? body.triage.rationaleZh
            : null,
        canRestoreToBackground:
          (body.overrideEligible === true ||
            body.triage?.overrideEligible === true) &&
          (body.overrideAction === "restore_interrupted_to_background" ||
            body.triage?.overrideAction ===
              "restore_interrupted_to_background"),
        overrideExpiresAt: parseOverrideExpiresAt(
          body.overrideExpiresAt ?? body.triage?.overrideExpiresAt,
        ),
        updatedAt: Date.now(),
      });
    }
    if (typeof body.nextRunId === "string" && body.nextRunId.trim()) {
      noteServerDispatch(threadId, body.nextRunId);
    }
    draftFilesAccepted(item.message?.content);
    broadcastInboxSync(threadId);
    options.onResponse?.(body);
    return "queued";
  } catch (reason) {
    if (definiteFailure) draftFilesRejected(item.message?.content);
    const message =
      reason instanceof Error && reason.message.trim()
        ? reason.message.trim()
        : "网络异常，消息未发出";
    update("failed", { error: message });
    // 模糊失败（超时/5xx）：请求可能已到达服务端并入队，按 id 对账避免本地永久 failed + 服务端滞留。
    const state = await inboxState(threadId, options).catch(() => null);
    if (state) {
      applyInboxState(threadId, state);
      const serverItem = state.items.find((other) => other.id === id);
      if (
        serverItem &&
        !["withdrawn", "failed", "cancelled"].includes(serverItem.status)
      ) {
        draftFilesAccepted(item.message?.content);
        broadcastInboxSync(threadId);
        return "queued";
      }
    }
    return "failed";
  }
}

export type PatchInboxPayload =
  | { id: string; action: "steer" | "promote_now" | "remove" }
  | { id: string; action: "edit"; text: string }
  | { id: string; action: "move"; toIndex: number }
  | { action: "resume_queue" | "clear_held" | "unpause" };

export type PatchInboxResult = {
  ok: boolean;
  steerAction?: QueuedSteerAction;
  dispatched?: boolean;
  nextRunId?: string;
  commandId?: string;
  committedAction?: CommittedTriageAction;
  error?: string;
  code?: string;
};

type PatchInboxResponseBody = {
  ok?: boolean;
  withdrawn?: boolean;
  status?: string;
  messageId?: string;
  steerAction?: QueuedSteerAction;
  dispatched?: boolean;
  nextRunId?: string;
  commandId?: string;
  committedAction?: string;
  overrideEligible?: boolean;
  overrideAction?: string;
  overrideExpiresAt?: number | string;
  fromMessageId?: string;
  fromRunId?: string;
  workerId?: string;
  workerTitle?: string;
  demotedWorkerId?: string;
  demotedTaskTitle?: string;
  demotedWorker?: { id?: string; title?: string };
  triage?: InboxTriagePayload;
  error?: string;
  code?: string;
  item?: {
    id: string;
    status?: string;
    deliveryMode?: "smart" | "steer" | "queue";
    message?: InboxMessage;
  };
  clearedItems?: {
    id: string;
    deliveryMode?: "smart" | "steer" | "queue";
  }[];
  items?: {
    id: string;
    status?: string;
    deliveryMode?: "smart" | "steer" | "queue";
    queueOrder?: number;
    message?: InboxMessage;
  }[];
};

function applyServerInboxItems(
  threadId: string,
  items: PatchInboxResponseBody["items"],
): void {
  if (!Array.isArray(items) || items.length === 0) return;
  serverMoveOrders.set(threadId, moveEligibleOrder(items));
  const order = new Map(
    items.map((item, index) => [
      item.id,
      typeof item.queueOrder === "number" ? item.queueOrder : index + 1,
    ]),
  );
  const next = queuedFor(threadId).map((other) => {
    const queueOrder = order.get(other.id);
    return queueOrder === undefined ? other : { ...other, queueOrder };
  });
  next.sort((a, b) => {
    const left = a.queueOrder ?? Number.MAX_SAFE_INTEGER;
    const right = b.queueOrder ?? Number.MAX_SAFE_INTEGER;
    return left - right;
  });
  set(threadId, next);
}

function recordRestoredTriageEntry(
  threadId: string,
  messageId: string,
  payload: InboxTriagePayload,
  fallback: {
    status?: string;
    steerAction?: string;
    workerId?: string;
    workerTitle?: string;
  },
): RestoredInboxTriage | null {
  const normalized = normalizeInboxTriage(messageId, payload, fallback);
  if (!normalized) return null;
  const prev = restoredTriage.get(threadId);
  const next = new Map(prev ?? []);
  next.set(normalized.messageId, normalized);
  restoredTriage.set(threadId, next);
  return normalized;
}

export async function patchInboxMessage(
  threadId: string,
  payload: PatchInboxPayload,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<PatchInboxResult> {
  try {
    const response = await tryClient(api(threadId), {
      ...options,
      method: "PATCH",
      body: payload,
    });
    const body = (await response.json().catch(() => null)) as
      | PatchInboxResponseBody
      | null;
    if (!response.ok) {
      return {
        ok: false,
        ...(typeof body?.error === "string" ? { error: body.error } : {}),
        ...(typeof body?.code === "string" ? { code: body.code } : {}),
      };
    }
    if (payload.action === "remove") {
      if (body?.withdrawn === true || body?.ok === true) {
        set(
          threadId,
          queuedFor(threadId).filter((other) => other.id !== payload.id),
        );
        broadcastInboxSync(threadId);
        return { ok: true };
      }
      return { ok: false };
    }
    if (payload.action === "clear_held") {
      const clearedIds = Array.isArray(body?.clearedItems)
        ? new Set(body.clearedItems.map((item) => item.id))
        : null;
      set(
        threadId,
        queuedFor(threadId).filter((other) =>
          clearedIds
            ? !clearedIds.has(other.id)
            : other.status !== "held" &&
              other.status !== "paused" &&
              other.status !== "failed" &&
              other.status !== "queued",
        ),
      );
      inboxPaused.delete(threadId);
      broadcastInboxSync(threadId);
      void restoreQueue(threadId);
      return { ok: true };
    }
    if (payload.action === "unpause") {
      inboxPaused.delete(threadId);
      broadcastInboxSync(threadId);
      emit();
      return { ok: true };
    }
    if (payload.action === "resume_queue") {
      if (Array.isArray(body?.items) && body.items.length > 0) {
        applyServerInboxItems(threadId, body.items);
      }
      set(
        threadId,
        queuedFor(threadId).map((other) =>
          other.status === "held" || other.status === "paused"
            ? { ...other, status: "queued" as const }
            : other,
        ),
      );
      inboxPaused.delete(threadId);
      if (typeof body?.nextRunId === "string" && body.nextRunId.trim()) {
        noteServerDispatch(threadId, body.nextRunId);
      }
      broadcastInboxSync(threadId);
      void restoreQueue(threadId);
      return {
        ok: true,
        ...(body?.dispatched ? { dispatched: true } : {}),
        ...(typeof body?.nextRunId === "string"
          ? { nextRunId: body.nextRunId }
          : {}),
        ...(typeof body?.commandId === "string"
          ? { commandId: body.commandId }
          : {}),
      };
    }
    if (payload.action === "move") {
      if (Array.isArray(body?.items) && body.items.length > 0) {
        applyServerInboxItems(threadId, body.items);
      } else {
        const current = [...queuedFor(threadId)];
        const from = current.findIndex((other) => other.id === payload.id);
        if (from >= 0) {
          const clamped = Math.max(
            0,
            Math.min(current.length - 1, payload.toIndex),
          );
          const [moved] = current.splice(from, 1);
          if (moved) {
            current.splice(clamped, 0, moved);
            set(threadId, current);
          }
        }
        const serverOrder = serverMoveOrders.get(threadId);
        if (serverOrder) {
          const order = [...serverOrder];
          const at = order.indexOf(payload.id);
          if (at >= 0) {
            const clamped = Math.max(
              0,
              Math.min(order.length - 1, payload.toIndex),
            );
            const [moved] = order.splice(at, 1);
            if (moved) {
              order.splice(clamped, 0, moved);
              serverMoveOrders.set(threadId, order);
            }
          }
        }
      }
      broadcastInboxSync(threadId);
      return { ok: true };
    }
    if (payload.action === "edit") {
      const trimmed = payload.text.trim();
      set(
        threadId,
        queuedFor(threadId).map((other) =>
          other.id === payload.id
            ? {
                ...other,
                text: trimmed,
                ...(body?.item?.message
                  ? { message: body.item.message }
                  : other.message
                    ? {
                        message: {
                          ...other.message,
                          content: Array.isArray(other.message.content)
                            ? [
                                { type: "text" as const, text: trimmed },
                                ...other.message.content.filter(
                                  (part) =>
                                    !(
                                      part &&
                                      typeof part === "object" &&
                                      "type" in part &&
                                      part.type === "text"
                                    ),
                                ),
                              ]
                            : trimmed,
                        } as InboxMessage,
                      }
                    : {}),
              }
            : other,
        ),
      );
      broadcastInboxSync(threadId);
      return { ok: true };
    }
    if (payload.action !== "promote_now" && payload.action !== "steer") {
      return { ok: true };
    }
    const targetId = payload.id;
    const committedAction = isCommittedTriageAction(body?.committedAction)
      ? body.committedAction
      : isCommittedTriageAction(body?.triage?.committedAction)
        ? body.triage.committedAction
        : undefined;
    const workerId =
      body?.demotedWorkerId ??
      body?.demotedWorker?.id ??
      body?.workerId ??
      (typeof body?.triage?.demotedWorkerId === "string"
        ? body.triage.demotedWorkerId
        : typeof body?.triage?.workerId === "string"
          ? body.triage.workerId
          : undefined);
    const workerTitle =
      body?.demotedTaskTitle ??
      body?.demotedWorker?.title ??
      body?.workerTitle ??
      (typeof body?.triage?.demotedTaskTitle === "string"
        ? body.triage.demotedTaskTitle
        : typeof body?.triage?.workerTitle === "string"
          ? body.triage.workerTitle
          : undefined);
    const triagePayload: InboxTriagePayload = {
      ...(body?.triage ?? {}),
      ...(body?.committedAction !== undefined
        ? { committedAction: body.committedAction }
        : {}),
      ...(body?.overrideEligible !== undefined
        ? { overrideEligible: body.overrideEligible }
        : {}),
      ...(body?.overrideAction !== undefined
        ? { overrideAction: body.overrideAction }
        : {}),
      ...(body?.overrideExpiresAt !== undefined
        ? { overrideExpiresAt: body.overrideExpiresAt }
        : {}),
      ...(body?.messageId !== undefined ? { messageId: body.messageId } : {}),
      ...(workerId !== undefined ? { workerId } : {}),
      ...(workerTitle !== undefined ? { workerTitle } : {}),
    };
    const normalized = recordRestoredTriageEntry(
      threadId,
      body?.messageId?.trim() || targetId,
      triagePayload,
      {
        ...(body?.status ? { status: body.status } : {}),
        ...(body?.steerAction ? { steerAction: body.steerAction } : {}),
        ...(workerId ? { workerId } : {}),
        ...(workerTitle ? { workerTitle } : {}),
      },
    );
    if (
      committedAction === "demoted_current_to_background" ||
      committedAction === "demote_pending_safe_boundary" ||
      committedAction === "steer_cut"
    ) {
      recordTurnHandoff(threadId, {
        fromMessageId: body?.fromMessageId ?? null,
        fromRunId: body?.fromRunId ?? null,
        triggerMessageId: body?.messageId?.trim() || targetId,
        kind:
          committedAction === "demoted_current_to_background"
            ? "demoted_to_background"
            : committedAction === "demote_pending_safe_boundary"
              ? "demote_pending_safe_boundary"
              : "interrupted",
        workerId: workerId ?? null,
        workerTitle: workerTitle ?? null,
        rationaleZh:
          typeof body?.triage?.rationaleZh === "string"
            ? body.triage.rationaleZh
            : null,
        canRestoreToBackground:
          (body?.overrideEligible === true ||
            body?.triage?.overrideEligible === true) &&
          (body?.overrideAction === "restore_interrupted_to_background" ||
            body?.triage?.overrideAction ===
              "restore_interrupted_to_background"),
        overrideExpiresAt: parseOverrideExpiresAt(
          body?.overrideExpiresAt ?? body?.triage?.overrideExpiresAt,
        ),
        updatedAt: Date.now(),
      });
    }
    const persisted =
      body?.dispatched ||
      body?.nextRunId ||
      body?.steerAction === "cut" ||
      body?.steerAction === "segment-cut" ||
      body?.steerAction === "next-step" ||
      body?.steerAction === "delegated" ||
      (committedAction !== undefined && committedAction !== "queued");
    if (persisted) {
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== targetId),
      );
    } else {
      set(
        threadId,
        queuedFor(threadId).map((other) =>
          other.id === targetId
            ? {
                ...other,
                deliveryMode: "smart",
                ...(body?.steerAction ? { steerAction: body.steerAction } : {}),
              }
            : other,
        ),
      );
    }
    if (typeof body?.nextRunId === "string" && body.nextRunId.trim()) {
      noteServerDispatch(threadId, body.nextRunId);
    }
    if (
      payload.action === "promote_now" &&
      (body?.dispatched || body?.nextRunId)
    ) {
      inboxPaused.delete(threadId);
    }
    broadcastInboxSync(threadId);
    void restoreQueue(threadId);
    if (normalized) emit();
    return {
      ok: true,
      ...(body?.steerAction ? { steerAction: body.steerAction } : {}),
      ...(body?.dispatched ? { dispatched: true } : {}),
      ...(typeof body?.nextRunId === "string"
        ? { nextRunId: body.nextRunId }
        : {}),
      ...(typeof body?.commandId === "string"
        ? { commandId: body.commandId }
        : {}),
      ...(committedAction ? { committedAction } : {}),
    };
  } catch {
    return { ok: false };
  }
}

/** 本地编辑一条发送失败的插话，供用户修改后直接重试，不发服务端 PATCH。 */
export function updateLocalFailedMessage(
  threadId: string,
  id: string,
  nextText: string,
): boolean {
  const trimmed = nextText.trim();
  if (!trimmed) return false;
  const current = queuedFor(threadId);
  let updated = false;
  const next = current.map((other) => {
    if (other.id !== id || other.status !== "failed") return other;
    updated = true;
    if (!other.message) {
      return { ...other, text: trimmed };
    }
    const content = other.message.content;
    const nextContent = Array.isArray(content)
      ? [
          { type: "text" as const, text: trimmed },
          ...content.filter(
            (part) =>
              !(
                part &&
                typeof part === "object" &&
                "type" in part &&
                part.type === "text"
              ),
          ),
        ]
      : trimmed;
    return {
      ...other,
      text: trimmed,
      message: { ...other.message, content: nextContent } as InboxMessage,
    };
  });
  if (updated) set(threadId, next);
  return updated;
}

/** 只有服务端 resumeOne 接受的 paused 项才带 inboxSourceId；held 项走 promote_now，本地 failed 项服务端没有对应行。 */
export function inboxSourceIdForRetry(
  item: Pick<QueuedMessage, "id" | "status">,
): string | undefined {
  return item.status === "paused" ? item.id : undefined;
}

/** 本地移除一条发送失败的插话（服务端没有对应行，不发 PATCH）。 */
export function removeLocalFailedMessage(
  threadId: string,
  id: string,
): boolean {
  const current = queuedFor(threadId);
  const next = current.filter(
    (other) => !(other.id === id && other.status === "failed"),
  );
  if (next.length === current.length) return false;
  set(threadId, next);
  return true;
}

/** 重试一条发送失败的插话：重新 POST /inbox；空闲时交给已挂载的对话按普通消息发出。 */
export async function retryFailedMessage(
  threadId: string,
  id: string,
): Promise<boolean> {
  const item = queuedFor(threadId).find((other) => other.id === id);
  if (!item) return false;
  if (item.status !== "failed") return false;
  const outcome = await queueMessage(
    threadId,
    item.message
      ? { message: item.message, skillIds: item.skillIds }
      : item.text,
    item.id,
    { mode: item.deliveryMode === "queue" ? "queue" : "steer" },
  );
  if (outcome === "queued") return true;
  if (outcome === "send") {
    restoreFailedQueue(threadId, [{ ...item, status: "failed" }]);
    try {
      await sendPausedMessage(threadId, id);
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      return true;
    } catch (error) {
      restoreFailedQueue(threadId, [
        {
          ...item,
          status: "failed",
          error:
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : "重试发送失败，请稍后重试",
        },
      ]);
      return false;
    }
  }
  return false;
}

export type WithdrawResult = {
  withdrawn: boolean;
  /** 服务端明确回应 withdrawn: false（消息已被 AI 读取，而非网络异常）。 */
  alreadyRead: boolean;
};

/** 撤回一条还没被读到的（返回详细状态；服务端明确返回 withdrawn: false 时自动对账队列）。 */
export async function withdrawMessageDetailed(
  threadId: string,
  id: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<WithdrawResult> {
  const item = queuedFor(threadId).find((other) => other.id === id);
  if (!item) return { withdrawn: false, alreadyRead: false };
  try {
    const response = await tryClient(
      `${api(threadId)}?id=${encodeURIComponent(id)}`,
      { ...options, method: "DELETE" },
    );
    const body = response.ok
      ? ((await response.json()) as { withdrawn?: unknown } | null)
      : null;
    const withdrawn = body?.withdrawn === true;
    if (withdrawn) {
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      return { withdrawn: true, alreadyRead: false };
    }
    const alreadyRead = response.ok && body?.withdrawn === false;
    if (alreadyRead) {
      void restoreQueue(threadId, options);
    }
    return { withdrawn: false, alreadyRead };
  } catch {
    return { withdrawn: false, alreadyRead: false };
  }
}

/** 撤回一条还没被读到的。服务器那边已经读了就撤不回（返回 false，气泡等快照来了自己消失）。 */
export async function withdrawMessage(
  threadId: string,
  id: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<boolean> {
  const result = await withdrawMessageDetailed(threadId, id, options);
  return result.withdrawn;
}

/** 这条已经出现在对话记录里了：从排队里拿掉，挂几秒「已读取」。 */
export function markRead(threadId: string, id: string) {
  const stamped = Date.now();
  readAt.set(id, stamped);
  notifyReadMark(id);
  const current = queuedFor(threadId);
  const next = current.filter((other) => other.id !== id);
  if (next.length !== current.length) set(threadId, next);
  setTimeout(() => {
    if (readAt.get(id) !== stamped) return;
    readAt.delete(id);
    notifyReadMark(id);
  }, 6_100);
}

/** 运行结束、还在排队的：交给调用方当普通消息发出去，并从排队里拿掉。 */
export function takeQueued(threadId: string): QueuedMessage[] {
  const taken = queuedFor(threadId).filter(
    (item) => item.status === "queued" && !item.remote,
  );
  if (taken.length)
    set(
      threadId,
      queuedFor(threadId).filter(
        (item) => item.status !== "queued" || item.remote,
      ),
    );
  return taken;
}

export type InboxState = {
  running: boolean;
  paused?: boolean;
  items: {
    id: string;
    messageId?: string;
    status: string;
    kind: string;
    deliveryMode?: "smart" | "steer" | "queue";
    queueOrder?: number;
    holdReason?: QueueHoldReason | string | null;
    routeStrategy?: string | null;
    demotedWorkerId?: string | null;
    statusSnapshot?: StatusSnapshot | null;
    triageStatus?: string | null;
    triageConfidence?: number | null;
    triageWorkerId?: string | null;
    workerId?: string;
    workerTitle?: string;
    overrideEligible?: boolean;
    overrideAction?: string;
    overrideExpiresAt?: number | string;
    safeBoundaryRequired?: boolean;
    triage?: InboxTriagePayload;
    message: { content?: unknown; metadata?: InboxMessage["metadata"] };
  }[];
};

/**
 * Re-submit local rows whose original POST was interrupted (page reload / retry loop) or that were
 * parked locally because the server had no active run yet. Server idempotency on `(threadId, id)`
 * keeps this from duplicating a row that already made it into the inbox.
 */
export function resumePersistedQueuedMessages(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
  knownServerIds?: ReadonlySet<string>,
): void {
  ensureQueuesLoaded();
  const candidates = queuedFor(threadId).filter(
    (item) =>
      !item.remote &&
      item.kind !== "worker_result" &&
      (item.status === "sending" ||
        (item.status === "queued" &&
          knownServerIds !== undefined &&
          !knownServerIds.has(item.id))),
  );
  for (const item of candidates) {
    const key = `${threadId}\u0000${item.id}`;
    if (resumingSubmissions.has(key)) continue;
    resumingSubmissions.add(key);
    void queueMessage(
      threadId,
      item.message
        ? { message: item.message, skillIds: item.skillIds }
        : item.text,
      item.id,
      {
        mode: item.deliveryMode === "queue" ? "queue" : "smart",
        awaitActiveMs: BUSY_SEND_AWAIT_ACTIVE_MS,
        parkWhenInactive: true,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      },
    )
      .catch(() => undefined)
      .finally(() => {
        resumingSubmissions.delete(key);
      });
  }
}

/** 打开对话时、以及同步发现收件箱变了时：另一台设备 / 刷新前排的队还在服务器上，接回来（别的设备排的标 remote）。 */
export async function restoreQueue(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<InboxState | null> {
  ensureQueuesLoaded();
  const state = await inboxState(threadId, options);
  if (state) applyInboxState(threadId, state);
  resumePersistedQueuedMessages(
    threadId,
    options,
    state ? new Set(state.items.map((item) => item.id)) : undefined,
  );
  return state;
}

/** 只解除线程级暂停位，不自动派发队列里已有的 held 项。 */
export async function unpauseThread(threadId: string): Promise<boolean> {
  try {
    const response = await tryClient(api(threadId), {
      method: "PATCH",
      body: { action: "unpause" },
    });
    if (!response.ok) return false;
    inboxPaused.delete(threadId);
    broadcastInboxSync(threadId);
    emit();
    return true;
  } catch {
    return false;
  }
}

/** 用户显式回答提问前必须解除暂停门禁；解除失败时保留问题卡并报错。 */
export async function ensureThreadUnpaused(threadId: string): Promise<void> {
  if (!threadId || !inboxPausedFor(threadId)) return;
  const unpaused = await unpauseThread(threadId);
  if (!unpaused) {
    throw new Error("队列仍处于暂停状态，回答没有发出，请稍后重试。");
  }
}

/**
 * 发送被服务端暂停门禁收进 held/queued 时，把这条消息记回本设备并刷新收件箱。
 * 返回 true 表示这次失败其实是「已保存、等继续」的平静状态，不应显示错误卡。
 */
export async function reconcilePausedHold(
  threadId: string,
  messageId?: string,
): Promise<boolean> {
  if (messageId) rememberOwnMessage(messageId);
  const state = await restoreQueue(threadId);
  if (state?.paused) return true;
  if (!messageId) return false;
  return queuedFor(threadId).some(
    (item) =>
      item.id === messageId &&
      (item.status === "held" ||
        item.status === "paused" ||
        item.status === "queued"),
  );
}

/**
 * The message a queued row may keep in the browser. A background worker result is sent by id from
 * the server's inbox, so the browser keeps only its one-line summary: the full private result never
 * enters the queue store (or anything that serializes it).
 */
function visibleMessage(item: InboxState["items"][number]): {
  message?: InboxMessage;
} {
  return item.kind === "worker_result"
    ? {}
    : { message: item.message as InboxMessage };
}

const TERMINAL_INBOX_STATUSES = new Set([
  "answered",
  "withdrawn",
  "merged",
  "done",
  "failed",
  "cancelled",
]);

function sameRestoredTriageMap(
  a: ReadonlyMap<string, RestoredInboxTriage> | undefined,
  b: ReadonlyMap<string, RestoredInboxTriage>,
): boolean {
  const sizeA = a?.size ?? 0;
  if (sizeA !== b.size) return false;
  if (!a) return b.size === 0;
  for (const [key, left] of a) {
    const right = b.get(key);
    if (!right) return false;
    if (
      left.messageId !== right.messageId ||
      left.status !== right.status ||
      left.committedAction !== right.committedAction ||
      left.action !== right.action ||
      left.subIntent !== right.subIntent ||
      left.phase !== right.phase ||
      left.confidence !== right.confidence ||
      left.lowConfidence !== right.lowConfidence ||
      left.fallbackUsed !== right.fallbackUsed ||
      left.canOverride !== right.canOverride ||
      left.overrideEligible !== right.overrideEligible ||
      left.recommendedOverride !== right.recommendedOverride ||
      left.overrideAction !== right.overrideAction ||
      left.overrideExpiresAt !== right.overrideExpiresAt ||
      left.safeBoundaryRequired !== right.safeBoundaryRequired ||
      left.rationaleZh !== right.rationaleZh ||
      left.degradedReason !== right.degradedReason ||
      left.suspectedStall !== right.suspectedStall ||
      left.taskId !== right.taskId ||
      left.taskTitle !== right.taskTitle ||
      left.demotedWorkerId !== right.demotedWorkerId ||
      left.demotedTaskTitle !== right.demotedTaskTitle ||
      left.reason !== right.reason ||
      JSON.stringify(left.statusSnapshot) !==
        JSON.stringify(right.statusSnapshot)
    ) {
      return false;
    }
  }
  return true;
}

function inboxHandoffRecord(
  item: InboxState["items"][number],
): TurnHandoffRecord | null {
  const route = item.routeStrategy ?? "";
  const overrideAction =
    item.overrideAction ??
    (typeof item.triage?.overrideAction === "string"
      ? item.triage.overrideAction
      : undefined) ??
    (typeof item.triage?.suggestedOverride === "string"
      ? item.triage.suggestedOverride
      : undefined);
  const overrideEligible =
    item.overrideEligible === true || item.triage?.overrideEligible === true;
  const overrideExpiresAt = parseOverrideExpiresAt(
    item.overrideExpiresAt ?? item.triage?.overrideExpiresAt,
  );
  const notExpired =
    overrideExpiresAt === undefined || overrideExpiresAt > Date.now();
  const canRestore =
    overrideEligible &&
    overrideAction === "restore_interrupted_to_background" &&
    notExpired;
  const workerId =
    item.demotedWorkerId ?? item.triageWorkerId ?? item.workerId ?? null;
  const workerTitle = item.workerTitle ?? null;
  let kind: TurnHandoffEventKind | null = null;
  if (
    route === "demote_current_to_background" ||
    overrideAction === "stop_demoted_worker"
  )
    kind = "demoted_to_background";
  else if (route === "delegate_new_to_background")
    kind = "delegated_new_to_background";
  else if (route === "demote_pending_safe_boundary")
    kind = "demote_pending_safe_boundary";
  else if (
    route === "interrupt_steer" ||
    overrideAction === "restore_interrupted_to_background" ||
    item.triageStatus === "revision"
  )
    kind = "interrupted";
  if (!kind) return null;
  if (!canRestore && !workerId && !workerTitle) return null;
  return {
    fromMessageId: null,
    fromRunId: null,
    triggerMessageId: item.messageId?.trim() || item.id,
    kind,
    workerId,
    workerTitle,
    rationaleZh:
      typeof item.triage?.rationaleZh === "string"
        ? item.triage.rationaleZh
        : null,
    ...(canRestore ? { canRestoreToBackground: true } : {}),
    ...(canRestore && overrideExpiresAt !== undefined
      ? { overrideExpiresAt }
      : {}),
    updatedAt: Date.now(),
  };
}

/** Reconcile local and remote ownership without promoting a durable pause back to queued. */
export function applyInboxState(threadId: string, state: InboxState) {
  const current = queuedFor(threadId);
  const own = new Set(ownIds());
  const wasRunning = inboxRunning.has(threadId);
  const wasPaused = inboxPaused.has(threadId);
  if (state.running) inboxRunning.add(threadId);
  else inboxRunning.delete(threadId);
  if (state.paused === true) inboxPaused.add(threadId);
  else inboxPaused.delete(threadId);
  const flagsChanged =
    wasRunning !== inboxRunning.has(threadId) ||
    wasPaused !== inboxPaused.has(threadId);
  const nextMoveOrder = moveEligibleOrder(state.items);
  const prevMoveOrder = serverMoveOrders.get(threadId);
  const moveOrderChanged =
    JSON.stringify(prevMoveOrder ?? []) !== JSON.stringify(nextMoveOrder);
  if (nextMoveOrder.length > 0) serverMoveOrders.set(threadId, nextMoveOrder);
  else serverMoveOrders.delete(threadId);
  // `delegated` 项已由后端落库为正式对话消息：绝不放入本地收件箱气泡队列（避免刷新后双影或主回合结束重复补发），
  // 仅在下方提取尚未终态的分诊与纠偏能力元数据并叠加到对应 `messageId`。
  const active = new Map(
    state.items
      .filter(
        (item) =>
          ["queued", "held", "paused", "owed", "stopped"].includes(
            item.status,
          ) &&
          (item.kind === "message" ||
            (item.kind === "worker_result" &&
              (state.paused || item.status !== "queued"))),
      )
      .map((item) => [item.id, item]),
  );
  const known = new Set(state.items.map((item) => item.id));
  const next: QueuedMessage[] = [];
  for (const old of current) {
    const item = active.get(old.id);
    if (item) {
      const {
        message: _held,
        error: _prevError,
        holdReason: _prevHold,
        ...rest
      } = old;
      const resolvedHoldReason = isQueueHoldReason(item.holdReason)
        ? item.holdReason
        : undefined;
      const nextStatus: QueuedStatus =
        item.status === "held"
          ? "held"
          : item.status === "paused"
            ? "paused"
            : item.status === "queued" && !state.paused
              ? "queued"
              : resolvedHoldReason
                ? "held"
                : "paused";
      next.push({
        ...rest,
        ...visibleMessage(item),
        skillIds: item.message.metadata?.chisabotInbox?.skillIds,
        ...(item.deliveryMode ? { deliveryMode: item.deliveryMode } : {}),
        ...(typeof item.queueOrder === "number"
          ? { queueOrder: item.queueOrder }
          : {}),
        ...(resolvedHoldReason ? { holdReason: resolvedHoldReason } : {}),
        status: nextStatus,
      });
      active.delete(old.id);
    } else if (!known.has(old.id) && !old.remote) {
      next.push(
        state.paused && old.status === "queued"
          ? { ...old, status: "held" }
          : old,
      );
    }
  }
  for (const item of active.values()) {
    const content = inboxMessageText(item.message);
    const text =
      item.kind === "worker_result"
        ? content.replace(/^⟦chisabot:[^⟧]*⟧\s*/, "").split("\n")[0] ||
          "后台任务结果"
        : content;
    const resolvedHoldReason = isQueueHoldReason(item.holdReason)
      ? item.holdReason
      : undefined;
    const nextStatus: QueuedStatus =
      item.status === "held"
        ? "held"
        : item.status === "paused"
          ? "paused"
          : item.status === "queued" && !state.paused
            ? "queued"
            : resolvedHoldReason
              ? "held"
              : "paused";
    if (text || Array.isArray(item.message.content))
      next.push({
        id: item.id,
        text,
        ...visibleMessage(item),
        skillIds: item.message.metadata?.chisabotInbox?.skillIds,
        ...(item.deliveryMode ? { deliveryMode: item.deliveryMode } : {}),
        ...(typeof item.queueOrder === "number"
          ? { queueOrder: item.queueOrder }
          : {}),
        ...(resolvedHoldReason ? { holdReason: resolvedHoldReason } : {}),
        kind: item.kind === "worker_result" ? "worker_result" : "message",
        status: nextStatus,
        at: Date.now(),
        ...(own.has(item.id) ? {} : { remote: true }),
      });
  }
  // 尊重 queueOrder，退化到服务端返回顺序。
  const order = new Map(state.items.map((item, index) => [item.id, index]));
  next.sort((a, b) => {
    if (
      typeof a.queueOrder === "number" &&
      typeof b.queueOrder === "number" &&
      a.queueOrder !== b.queueOrder
    ) {
      return a.queueOrder - b.queueOrder;
    }
    return (
      (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    );
  });
  // CB-104: a supplement held by Stop got no reply — it must not keep a 「已读取」 mark.
  for (const item of next)
    if (
      (item.status === "paused" || item.status === "held") &&
      readAt.delete(item.id)
    )
      notifyReadMark(item.id);

  // 恢复非落库 status_check 瞬态状态浮层（刷新不丢，且不污染正式对话流）。
  const nextOverlays: StatusOverlayItem[] = [];
  if (state.running) {
    for (const item of state.items) {
      if (item.routeStrategy !== "status_check") continue;
      const snap = isStatusSnapshot(item.statusSnapshot)
        ? item.statusSnapshot
        : isStatusSnapshot(item.triage?.statusSnapshot)
          ? item.triage.statusSnapshot
          : null;
      if (!snap) continue;
      nextOverlays.push({
        id: item.messageId?.trim() || item.id,
        text: inboxMessageText(item.message),
        snapshot: snap,
        canDemote: !snap.suspectedStall,
        createdAt: Date.now(),
      });
    }
  }
  const prevOverlays = statusOverlays.get(threadId) ?? EMPTY_STATUS_OVERLAYS;
  const overlaysChanged =
    JSON.stringify(prevOverlays.map((o) => [o.id, o.text, o.snapshot])) !==
    JSON.stringify(nextOverlays.map((o) => [o.id, o.text, o.snapshot]));
  if (overlaysChanged) {
    if (nextOverlays.length > 0) statusOverlays.set(threadId, nextOverlays);
    else statusOverlays.delete(threadId);
  }

  // 叠加尚未终态的分诊状态与可纠偏窗口元数据到对应正式消息 ID（绝不制造重复用户气泡）。
  // 已 answered/read 的打断项仍可能带着 15s 纠偏窗口与分诊提示，刷新后必须一并恢复。
  const nextTriage = new Map<string, RestoredInboxTriage>();
  for (const item of state.items) {
    if (item.kind !== "message") continue;
    if (item.routeStrategy === "status_check") continue;
    if (TERMINAL_INBOX_STATUSES.has(item.status)) {
      const hasTerminalTriageSignal =
        Boolean(item.triageStatus) ||
        Boolean(item.triageWorkerId) ||
        Boolean(item.demotedWorkerId) ||
        Boolean(item.workerId) ||
        item.overrideEligible === true ||
        item.triage?.overrideEligible === true ||
        Boolean(item.overrideAction) ||
        Boolean(item.triage?.overrideAction) ||
        (item.overrideExpiresAt !== undefined &&
          item.overrideExpiresAt !== null) ||
        (item.triage?.overrideExpiresAt !== undefined &&
          item.triage?.overrideExpiresAt !== null) ||
        item.safeBoundaryRequired === true ||
        item.status === "delegated";
      if (!hasTerminalTriageSignal) continue;
    }
    const flatWorkerId =
      item.triageWorkerId ?? item.demotedWorkerId ?? item.workerId ?? undefined;
    const hasTriageSignal =
      item.triage !== undefined ||
      Boolean(item.triageStatus) ||
      Boolean(item.triageWorkerId) ||
      Boolean(item.demotedWorkerId) ||
      Boolean(item.workerId) ||
      typeof item.overrideEligible === "boolean" ||
      item.overrideAction !== undefined ||
      item.overrideExpiresAt !== undefined ||
      typeof item.safeBoundaryRequired === "boolean" ||
      item.status === "delegated";
    if (!hasTriageSignal) continue;
    if (
      item.status === "read" &&
      !item.triageStatus &&
      !item.triageWorkerId &&
      !item.demotedWorkerId &&
      !item.workerId &&
      item.triage?.overrideEligible !== true &&
      item.overrideEligible !== true &&
      item.overrideAction === undefined &&
      item.overrideExpiresAt === undefined &&
      item.safeBoundaryRequired === undefined
    ) {
      continue;
    }
    const targetMessageId =
      item.messageId?.trim() ||
      (typeof item.triage?.messageId === "string" &&
      item.triage.messageId.trim()
        ? item.triage.messageId.trim()
        : item.id);
    const payload: InboxTriagePayload = {
      ...(item.triage ?? {}),
      ...(item.triageStatus ? { status: item.triageStatus } : {}),
      ...(typeof item.triageConfidence === "number"
        ? { confidence: item.triageConfidence }
        : {}),
      ...(item.triageWorkerId ? { workerId: item.triageWorkerId } : {}),
      ...(item.demotedWorkerId
        ? { demotedWorkerId: item.demotedWorkerId }
        : {}),
      ...(item.workerId ? { workerId: item.workerId } : {}),
      ...(item.workerTitle ? { workerTitle: item.workerTitle } : {}),
      ...(typeof item.overrideEligible === "boolean"
        ? { overrideEligible: item.overrideEligible }
        : {}),
      ...(item.overrideAction !== undefined
        ? { overrideAction: item.overrideAction }
        : {}),
      ...(item.overrideExpiresAt !== undefined
        ? { overrideExpiresAt: item.overrideExpiresAt }
        : {}),
      ...(typeof item.safeBoundaryRequired === "boolean"
        ? { safeBoundaryRequired: item.safeBoundaryRequired }
        : {}),
      ...(item.statusSnapshot ? { statusSnapshot: item.statusSnapshot } : {}),
      ...(item.messageId ? { messageId: item.messageId } : {}),
    };
    const normalized = normalizeInboxTriage(targetMessageId, payload, {
      status: item.status,
      ...(item.deliveryMode === "steer" && item.status === "delegated"
        ? { steerAction: "delegated" }
        : {}),
      ...(flatWorkerId ? { workerId: flatWorkerId } : {}),
      ...(item.workerTitle ? { workerTitle: item.workerTitle } : {}),
    });
    if (normalized) {
      nextTriage.set(normalized.messageId, normalized);
    }
  }
  const prevTriage = restoredTriage.get(threadId);
  const triageChanged = !sameRestoredTriageMap(prevTriage, nextTriage);
  if (triageChanged) {
    if (nextTriage.size > 0) restoredTriage.set(threadId, nextTriage);
    else restoredTriage.delete(threadId);
  }

  // 刷新 / 重连后从 GET /inbox 补回可恢复的打断 / 转后台交接记录（localStorage 缺失时也能恢复胶囊）。
  const existingHandoffs = turnHandoffsFor(threadId);
  for (const item of state.items) {
    const record = inboxHandoffRecord(item);
    if (!record) continue;
    const existing = existingHandoffs.get(record.triggerMessageId);
    if (existing) {
      const recordCanRestore = record.canRestoreToBackground === true;
      const existingCanRestore = existing.canRestoreToBackground === true;
      if (
        existing.kind === record.kind &&
        (existing.workerId ?? null) === (record.workerId ?? null) &&
        (existing.workerTitle ?? null) === (record.workerTitle ?? null) &&
        (!recordCanRestore || existingCanRestore) &&
        (record.overrideExpiresAt === undefined ||
          existing.overrideExpiresAt === record.overrideExpiresAt)
      ) {
        continue;
      }
    }
    recordTurnHandoff(threadId, record);
  }

  const queueChanged = JSON.stringify(next) !== JSON.stringify(current);
  if (queueChanged) set(threadId, next);
  else if (triageChanged || overlaysChanged || flagsChanged || moveOrderChanged)
    emit();
}

/**
 * 收件箱读数里「这一段还在进行」只认 `running`（QA #519 r2 P2-2）。
 *
 * `paused` 不是「等人续」：服务端只在用户按停止、或这一轮出错 / 被 watchdog 判停滞时把收件箱暂停
 * （`inbox.pause`，留住没读的补充消息）。把它当进行中，停下的那一轮会一直挂着干活卡、计时还在走，
 * 停滞的那一轮同时出现干活卡和「重试」。真正等人的三种情况不靠它：等待一步 / 工具续来时 running 为 true，
 * 等审批 / 确认由 transcript 自己看审批收件箱（awaitingPerson）。
 */
export function inboxLive(
  state: Pick<InboxState, "running" | "paused"> | null | undefined,
): boolean {
  return state?.running === true;
}

export async function inboxState(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<InboxState | null> {
  try {
    const response = await tryClient(api(threadId), options);
    if (!response.ok) return null;
    const state = (await response.json()) as InboxState;
    return state &&
      typeof state.running === "boolean" &&
      (state.paused === undefined || typeof state.paused === "boolean") &&
      Array.isArray(state.items) &&
      state.items.every(
        (item) =>
          item &&
          typeof item.id === "string" &&
          typeof item.status === "string" &&
          typeof item.kind === "string" &&
          item.message &&
          typeof item.message === "object",
      )
      ? state
      : null;
  } catch {
    return null;
  }
}

const INBOX_PREFETCH_TTL_MS = 10_000;

type PrefetchedInboxState = {
  promise: Promise<InboxState | null>;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

const prefetchedInboxStates = new Map<string, PrefetchedInboxState>();

/**
 * Start a single-use in-flight `inboxState` read during route loading so `ChannelChat` can reuse
 * the exact same promise on mount without caching inbox state past the handoff window.
 */
export function prefetchInboxState(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> & {
    ttlMs?: number;
  } = {},
): Promise<InboxState | null> {
  const existing = prefetchedInboxStates.get(threadId);
  const now = Date.now();
  if (existing) {
    if (existing.expiresAt > now) return existing.promise;
    clearTimeout(existing.timer);
    prefetchedInboxStates.delete(threadId);
  }
  const ttlMs = options.ttlMs ?? INBOX_PREFETCH_TTL_MS;
  const promise = inboxState(threadId, {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  });
  const timer = setTimeout(() => {
    if (prefetchedInboxStates.get(threadId)?.promise === promise) {
      prefetchedInboxStates.delete(threadId);
    }
  }, ttlMs);
  prefetchedInboxStates.set(threadId, {
    promise,
    expiresAt: now + ttlMs,
    timer,
  });
  return promise;
}

/** Consume and immediately delete an unexpired in-flight `inboxState` prefetch for `threadId`. */
export function consumePrefetchedInboxState(
  threadId: string,
): Promise<InboxState | null> | null {
  const entry = prefetchedInboxStates.get(threadId);
  if (!entry) return null;
  clearTimeout(entry.timer);
  prefetchedInboxStates.delete(threadId);
  if (entry.expiresAt <= Date.now()) return null;
  return entry.promise;
}

/** 清理所有未消费的收件箱预取句柄与定时器。 */
export function resetPrefetchedInboxState(): void {
  for (const entry of prefetchedInboxStates.values()) clearTimeout(entry.timer);
  prefetchedInboxStates.clear();
}

/** 切换运行环境时清空全部内存收件箱队列、分诊恢复与预取状态。 */
export function resetQueuedMessages(
  options: { clearPersistedPending?: boolean } = {},
): void {
  queues.clear();
  queuesLoaded = false;
  resumingSubmissions.clear();
  inboxRunning.clear();
  inboxPaused.clear();
  serverMoveOrders.clear();
  restoredTriage.clear();
  statusOverlays.clear();
  turnHandoffs.clear();
  handoffsLoaded = false;
  try {
    window.localStorage.removeItem(HANDOFF_STORAGE_KEY);
    if (options.clearPersistedPending !== false)
      window.localStorage.removeItem(PENDING_STORAGE_KEY);
  } catch {
    // 存储不可用：忽略。
  }
  serverDispatches.clear();
  readAt.clear();
  resetPrefetchedInboxState();
  emit();
}

registerEnvironmentResetHook(resetQueuedMessages);

/** UI sends a request to the mounted channel; it owns full-turn guards and model settings. */
export function sendPausedMessage(threadId: string, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let handled = false;
    window.dispatchEvent(
      new CustomEvent("chisabot-send-paused", {
        detail: {
          threadId,
          id,
          accept: (run: () => Promise<unknown>) => {
            if (handled) return;
            handled = true;
            void run().then(() => resolve(), reject);
          },
        },
      }),
    );
    if (!handled) reject(new Error("请先打开这个对话，再发送保留的消息。"));
  });
}
