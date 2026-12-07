/**
 * ChisaBot 统一 AI 交互区块协议、可拓展声明式沉淀卡片 Schema、被动观测槽与直插分诊/并行任务契约。
 *
 * 架构定位（铁律 B）：
 * - 所有内置 AI 输出块、特殊交互卡片、技能/MCP 卡片及未来自动沉淀的 `LearnedCardTemplate`
 *   共享同一强类型渲染信封 {@link InteractionBlockSpec} 与动作事件 {@link InteractionActionEvent}；
 * - 严格保持 `app -> shared <- server` 单向依赖边界，零运行时外部依赖，前后端共同复用。
 */

export const INTERACTION_FAMILIES = [
  "prose",
  "timeline-node",
  "decision",
  "content",
  "media",
  "pill",
  "banner",
] as const;
export type InteractionFamily = (typeof INTERACTION_FAMILIES)[number];

export const INTERACTION_WIDTH_TIERS = ["sub", "full"] as const;
export type InteractionWidthTier = (typeof INTERACTION_WIDTH_TIERS)[number];

export const INTERACTION_SURFACES = [
  "bare",
  "inset",
  "control",
  "bubble",
  "elevated",
] as const;
export type InteractionSurface = (typeof INTERACTION_SURFACES)[number];

export const INTERACTION_LIFECYCLES = [
  "streaming",
  "pending",
  "interactive",
  "settled",
  "expired",
  "error",
] as const;
export type InteractionLifecycle = (typeof INTERACTION_LIFECYCLES)[number];

export const INTERACTION_ORIGINS = [
  "builtin",
  "skill",
  "learned",
  "mcp",
] as const;
export type InteractionOrigin = (typeof INTERACTION_ORIGINS)[number];

export const INTERACTION_ACTION_KINDS = [
  "trigger",
  "confirm",
  "deny",
  "submit",
  "followup",
  "dismiss",
  "navigate",
] as const;
export type InteractionActionKind = (typeof INTERACTION_ACTION_KINDS)[number];

export const INTERACTION_ACTION_TONES = [
  "default",
  "accent",
  "danger",
  "ghost",
] as const;
export type InteractionActionTone = (typeof INTERACTION_ACTION_TONES)[number];

/** 交互区块上可触发的声明式动作描述。 */
export type InteractionActionSpec = {
  id: string;
  label: string;
  kind?: InteractionActionKind;
  tone?: InteractionActionTone;
  disabled?: boolean;
  /** 点击动作时随事件透传的结构化载荷。 */
  payload?: Record<string, unknown>;
  /** `kind === "followup"` 时向对话追问的默认提示文本。 */
  followupText?: string;
  /** `kind === "navigate"` 时的站内目标路径。 */
  href?: string;
};

/** 统一交互区块渲染信封：所有内置与可拓展卡片均通过此协议流转。 */
export type InteractionBlockSpec<TPayload = Record<string, unknown>> = {
  id: string;
  type: string;
  schemaVersion: number;
  family: InteractionFamily;
  widthTier: InteractionWidthTier;
  surface: InteractionSurface;
  lifecycle: InteractionLifecycle;
  origin: InteractionOrigin;
  templateId?: string;
  replyToMessageId?: string;
  replyToExcerpt?: string;
  originTaskId?: string;
  originTaskTitle?: string;
  payload: TPayload;
  actions?: InteractionActionSpec[];
};

/** 经由统一 `dispatchInteractionAction` 派发的交互动作事件。 */
export type InteractionActionEvent = {
  blockId: string;
  blockType: string;
  actionId: string;
  actionKind: InteractionActionKind;
  origin: InteractionOrigin;
  family: InteractionFamily;
  templateId?: string;
  originTaskId?: string;
  payload?: Record<string, unknown>;
  followupText?: string;
  /** 卡片内可交互状态（例如 checklist 勾选结果或受控表单值）。 */
  formData?: Record<string, unknown>;
  timestamp: number;
};

/** 卡片触发追问意图时传递给被动观测槽与外层会话的事件。 */
export type InteractionFollowupEvent = {
  blockId: string;
  blockType: string;
  origin: InteractionOrigin;
  templateId?: string;
  actionId?: string;
  prompt: string;
  timestamp: number;
};

export const LEARNED_METRIC_TONES = [
  "default",
  "accent",
  "success",
  "warn",
  "danger",
] as const;
export type LearnedMetricTone = (typeof LEARNED_METRIC_TONES)[number];

/** `LearnedCardTemplate` 顶栏声明式槽位。 */
export type LearnedCardHeader = {
  title: string;
  subtitle?: string;
  badge?: string;
  icon?: string;
};

/** `LearnedCardTemplate` 指标格（3 列 `12px` inset 槽位）。 */
export type LearnedCardMetric = {
  id: string;
  label: string;
  value: string | number;
  tone?: LearnedMetricTone;
};

/** `LearnedCardTemplate` 清单段单条可勾选条目。 */
export type LearnedChecklistItem = {
  id: string;
  label: string;
  checked?: boolean;
  detail?: string;
};

/** `LearnedCardTemplate` 键值段单行键值。 */
export type LearnedCardKvEntry = {
  key: string;
  value: string;
};

/** `LearnedCardTemplate` 受控安全内容段：仅允许 text / list / checklist / kv。 */
export type LearnedCardSection =
  | {
      id: string;
      kind: "text";
      title?: string;
      body: string;
    }
  | {
      id: string;
      kind: "list";
      title?: string;
      items: string[];
    }
  | {
      id: string;
      kind: "checklist";
      title?: string;
      items: LearnedChecklistItem[];
    }
  | {
      id: string;
      kind: "kv";
      title?: string;
      entries: LearnedCardKvEntry[];
    };

/**
 * 面向未来 Bot 学习沉淀的声明式安全卡片模板（铁律 B）。
 * 无需手写 TSX，仅通过受控槽位即可自动继承单层 `16px` 圆角、语义令牌与统一动作派发。
 */
export type LearnedCardTemplate = {
  templateId: string;
  schemaVersion: number;
  /** 可选直接绑定到 `InteractionBlockSpec.type`；未指定时通过 `block.templateId` 匹配。 */
  type?: string;
  family: "content" | "decision";
  widthTier: InteractionWidthTier;
  surface?: "bubble" | "inset" | "control";
  origin?: InteractionOrigin;
  header: LearnedCardHeader;
  metrics?: LearnedCardMetric[];
  sections: LearnedCardSection[];
  actions?: InteractionActionSpec[];
};

/**
 * 可选被动观测槽（本次仅预留接口并默认挂载 no-op，不内置学习逻辑）。
 * 所有回调均以只读方式观测区块展示、动作触发、忽略与追问。
 */
export type InteractionObservationSink = {
  onBlockDisplayed?: (block: InteractionBlockSpec) => void;
  onActionTriggered?: (event: InteractionActionEvent) => void;
  onBlockDismissed?: (block: InteractionBlockSpec, reason?: string) => void;
  onFollowupRequested?: (event: InteractionFollowupEvent) => void;
};

/** 默认空实现观测槽，零副作用、可安全作为所有运行时的兜底注入。 */
export const NOOP_INTERACTION_OBSERVATION_SINK: Readonly<
  Required<InteractionObservationSink>
> = Object.freeze({
  onBlockDisplayed: () => {},
  onActionTriggered: () => {},
  onBlockDismissed: () => {},
  onFollowupRequested: () => {},
});

/** 运行中用户直插消息的阶段自适应意图分诊状态（彻底废除前端排队态）。 */
export const MID_TURN_TRIAGE_STATUSES = [
  "detecting",
  "revision",
  "parallel",
  "supplement",
  "cancelled",
] as const;
export type MidTurnTriageStatus = (typeof MID_TURN_TRIAGE_STATUSES)[number];

/** 低置信度分诊场景下供 1 键纠偏轻胶囊触发的路由切换动作。 */
export const TRIAGE_OVERRIDE_ACTIONS = [
  "switch_to_parallel",
  "switch_to_revision",
] as const;
export type TriageOverrideAction = (typeof TRIAGE_OVERRIDE_ACTIONS)[number];

/** 绑定到直插用户消息上的结构化分诊元数据。 */
export type MidTurnTriageInfo = {
  messageId: string;
  status: MidTurnTriageStatus;
  confidence?: number;
  canOverride?: boolean;
  recommendedOverride?: TriageOverrideAction;
  taskId?: string;
  taskTitle?: string;
  reason?: string;
  updatedAt?: string;
};

/** 并行后台任务状态（与 `chisabot_workers` 生命周期严格对齐）。 */
export const PARALLEL_TASK_STATUSES = [
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "cancelled",
] as const;
export type ParallelTaskStatus = (typeof PARALLEL_TASK_STATUSES)[number];

/** 供前端 `ParallelTaskStrip` 与后端任务回流复用的轻量并行后台任务摘要。 */
export type ParallelTaskSummary = {
  id: string;
  title: string;
  status: ParallelTaskStatus;
  step?: string | null;
  originMessageId?: string | null;
  originMessageExcerpt?: string | null;
  resultMessageId?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  canStop?: boolean;
};

const FAMILY_SET = new Set<string>(INTERACTION_FAMILIES);
const WIDTH_TIER_SET = new Set<string>(INTERACTION_WIDTH_TIERS);
const SURFACE_SET = new Set<string>(INTERACTION_SURFACES);
const LIFECYCLE_SET = new Set<string>(INTERACTION_LIFECYCLES);
const ORIGIN_SET = new Set<string>(INTERACTION_ORIGINS);
const ACTION_KIND_SET = new Set<string>(INTERACTION_ACTION_KINDS);
const ACTION_TONE_SET = new Set<string>(INTERACTION_ACTION_TONES);
const METRIC_TONE_SET = new Set<string>(LEARNED_METRIC_TONES);
const TRIAGE_STATUS_SET = new Set<string>(MID_TURN_TRIAGE_STATUSES);
const TRIAGE_OVERRIDE_SET = new Set<string>(TRIAGE_OVERRIDE_ACTIONS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

export function isMidTurnTriageStatus(
  value: unknown,
): value is MidTurnTriageStatus {
  return typeof value === "string" && TRIAGE_STATUS_SET.has(value);
}

export function isTriageOverrideAction(
  value: unknown,
): value is TriageOverrideAction {
  return typeof value === "string" && TRIAGE_OVERRIDE_SET.has(value);
}

export function isInteractionActionSpec(
  value: unknown,
): value is InteractionActionSpec {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.label)) {
    return false;
  }
  if (
    value.kind !== undefined &&
    (typeof value.kind !== "string" || !ACTION_KIND_SET.has(value.kind))
  ) {
    return false;
  }
  if (
    value.tone !== undefined &&
    (typeof value.tone !== "string" || !ACTION_TONE_SET.has(value.tone))
  ) {
    return false;
  }
  if (value.disabled !== undefined && typeof value.disabled !== "boolean") {
    return false;
  }
  if (value.payload !== undefined && !isPlainRecord(value.payload)) {
    return false;
  }
  if (!isOptionalString(value.followupText) || !isOptionalString(value.href)) {
    return false;
  }
  return true;
}

export function isInteractionBlockSpec(
  value: unknown,
): value is InteractionBlockSpec {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.type)) {
    return false;
  }
  if (!isPositiveInteger(value.schemaVersion)) return false;
  if (typeof value.family !== "string" || !FAMILY_SET.has(value.family)) {
    return false;
  }
  if (
    typeof value.widthTier !== "string" ||
    !WIDTH_TIER_SET.has(value.widthTier)
  ) {
    return false;
  }
  if (typeof value.surface !== "string" || !SURFACE_SET.has(value.surface)) {
    return false;
  }
  if (
    typeof value.lifecycle !== "string" ||
    !LIFECYCLE_SET.has(value.lifecycle)
  ) {
    return false;
  }
  if (typeof value.origin !== "string" || !ORIGIN_SET.has(value.origin)) {
    return false;
  }
  if (
    !isOptionalString(value.templateId) ||
    !isOptionalString(value.replyToMessageId) ||
    !isOptionalString(value.replyToExcerpt) ||
    !isOptionalString(value.originTaskId) ||
    !isOptionalString(value.originTaskTitle)
  ) {
    return false;
  }
  if (!("payload" in value)) return false;
  if (
    value.actions !== undefined &&
    (!Array.isArray(value.actions) ||
      !value.actions.every(isInteractionActionSpec))
  ) {
    return false;
  }
  return true;
}

function isLearnedCardHeader(value: unknown): value is LearnedCardHeader {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.title)) return false;
  return (
    isOptionalString(value.subtitle) &&
    isOptionalString(value.badge) &&
    isOptionalString(value.icon)
  );
}

function isLearnedCardMetric(value: unknown): value is LearnedCardMetric {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.label)) {
    return false;
  }
  const validValue =
    typeof value.value === "string" ||
    (typeof value.value === "number" && Number.isFinite(value.value));
  if (!validValue) return false;
  if (
    value.tone !== undefined &&
    (typeof value.tone !== "string" || !METRIC_TONE_SET.has(value.tone))
  ) {
    return false;
  }
  return true;
}

function isLearnedChecklistItem(value: unknown): value is LearnedChecklistItem {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.label)) {
    return false;
  }
  if (value.checked !== undefined && typeof value.checked !== "boolean") {
    return false;
  }
  return isOptionalString(value.detail);
}

function isLearnedCardKvEntry(value: unknown): value is LearnedCardKvEntry {
  if (!isPlainRecord(value)) return false;
  return isNonEmptyString(value.key) && typeof value.value === "string";
}

function isLearnedCardSection(value: unknown): value is LearnedCardSection {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.id) || !isOptionalString(value.title)) {
    return false;
  }
  switch (value.kind) {
    case "text":
      return typeof value.body === "string";
    case "list":
      return (
        Array.isArray(value.items) &&
        value.items.every((item) => typeof item === "string")
      );
    case "checklist":
      return (
        Array.isArray(value.items) && value.items.every(isLearnedChecklistItem)
      );
    case "kv":
      return (
        Array.isArray(value.entries) &&
        value.entries.every(isLearnedCardKvEntry)
      );
    default:
      return false;
  }
}

/** 校验对象是否为合法、安全的声明式 `LearnedCardTemplate`。 */
export function isLearnedCardTemplate(
  value: unknown,
): value is LearnedCardTemplate {
  if (!isPlainRecord(value)) return false;
  if (!isNonEmptyString(value.templateId)) return false;
  if (!isPositiveInteger(value.schemaVersion)) return false;
  if (!isOptionalString(value.type)) return false;
  if (value.family !== "content" && value.family !== "decision") return false;
  if (
    typeof value.widthTier !== "string" ||
    !WIDTH_TIER_SET.has(value.widthTier)
  ) {
    return false;
  }
  if (
    value.surface !== undefined &&
    value.surface !== "bubble" &&
    value.surface !== "inset" &&
    value.surface !== "control"
  ) {
    return false;
  }
  if (
    value.origin !== undefined &&
    (typeof value.origin !== "string" || !ORIGIN_SET.has(value.origin))
  ) {
    return false;
  }
  if (!isLearnedCardHeader(value.header)) return false;
  if (
    value.metrics !== undefined &&
    (!Array.isArray(value.metrics) || !value.metrics.every(isLearnedCardMetric))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.sections) ||
    !value.sections.every(isLearnedCardSection)
  ) {
    return false;
  }
  if (
    value.actions !== undefined &&
    (!Array.isArray(value.actions) ||
      !value.actions.every(isInteractionActionSpec))
  ) {
    return false;
  }
  return true;
}
