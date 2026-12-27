import { z } from "zod";
import {
  MID_TURN_TRIAGE_STATUSES,
  QUEUE_HOLD_REASONS,
  type QueueHoldReason,
  type StatusSnapshot,
  TRIAGE_ACTIONS,
  TRIAGE_EXECUTION_PHASES,
  TRIAGE_OVERRIDE_ACTIONS,
  TRIAGE_SUB_INTENTS,
  type TriageOverrideAction,
} from "./interaction-protocol";

export const INBOX_KINDS = ["message", "worker_result"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export const INBOX_DELIVERY_MODES = ["steer", "queue"] as const;
export type InboxDeliveryMode = (typeof INBOX_DELIVERY_MODES)[number];

export const INBOX_TRIAGE_STATUSES = [
  "revision",
  "parallel",
  "supplement",
] as const;
export type InboxTriageStatus = (typeof INBOX_TRIAGE_STATUSES)[number];

export const INBOX_STATUSES = [
  "queued",
  "held",
  "paused",
  "read",
  "delegated",
  "answered",
  "stopped",
  "owed",
  "withdrawn",
  "merged",
] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];

export const inboxKindSchema = z.enum(INBOX_KINDS);
export const inboxDeliveryModeSchema = z.enum(INBOX_DELIVERY_MODES);
export const inboxTriageStatusSchema = z.enum(INBOX_TRIAGE_STATUSES);
export const inboxStatusSchema = z.enum(INBOX_STATUSES);
export const queueHoldReasonSchema = z.enum(QUEUE_HOLD_REASONS);
export const QUEUED_STEER_ACTIONS = [
  "cut",
  "next-step",
  "segment-cut",
  "queued",
  "delegated",
] as const;
export const queuedSteerActionSchema = z.enum(QUEUED_STEER_ACTIONS);
export const triageOverrideActionSchema = z.enum(TRIAGE_OVERRIDE_ACTIONS);

export const inboxMessageSchema = z.looseObject({
  id: z.string().optional(),
  role: z.string().optional(),
  content: z.unknown().optional(),
});
export type InboxMessage = z.infer<typeof inboxMessageSchema>;

export const statusSnapshotSchema = z.looseObject({
  phase: z.enum(TRIAGE_EXECUTION_PHASES),
  activeTools: z.array(z.unknown()),
  elapsedMs: z.number(),
  msSinceLastEvent: z.number(),
  suspectedStall: z.boolean(),
  waitingApprovalRequestId: z.string().nullable().optional(),
});

export const inboxTriagePayloadSchema = z.looseObject({
  status: z.enum(MID_TURN_TRIAGE_STATUSES).optional(),
  action: z.enum(TRIAGE_ACTIONS).optional(),
  subIntent: z.enum(TRIAGE_SUB_INTENTS).optional(),
  committedAction: z.string().optional(),
  confidence: z.number().optional(),
  lowConfidence: z.boolean().optional(),
  fallbackUsed: z.boolean().optional(),
  rationaleZh: z.string().optional(),
  phase: z.enum(TRIAGE_EXECUTION_PHASES).optional(),
  degradedReason: z.string().nullable().optional(),
  suspectedStall: z.boolean().optional(),
  overrideEligible: z.boolean().optional(),
  overrideAction: triageOverrideActionSchema.optional(),
  suggestedOverride: triageOverrideActionSchema.optional(),
  overrideExpiresAt: z.union([z.number(), z.string()]).optional(),
  safeBoundaryRequired: z.boolean().optional(),
  workerId: z.string().optional(),
  workerTitle: z.string().optional(),
  demotedWorkerId: z.string().optional(),
  demotedTaskTitle: z.string().optional(),
  messageId: z.string().optional(),
  reason: z.string().optional(),
  statusSnapshot: statusSnapshotSchema.optional(),
});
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

const inboxItemBaseFields = {
  id: z.string().min(1),
  kind: inboxKindSchema,
  status: inboxStatusSchema,
  message: inboxMessageSchema,
  threadId: z.string().optional(),
  messageId: z.string().optional(),
  workerId: z.string().optional(),
  deliveryMode: z.enum(["smart", "steer", "queue"]).optional(),
  queueOrder: z.number().optional(),
  holdReason: z.string().nullable().optional(),
  routeStrategy: z.string().nullable().optional(),
  demotedWorkerId: z.string().nullable().optional(),
  statusSnapshot: statusSnapshotSchema.nullable().optional(),
  triageStatus: z.string().nullable().optional(),
  triageConfidence: z.number().nullable().optional(),
  triageWorkerId: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  readAt: z.string().nullable().optional(),
  overrideEligible: z.boolean().optional(),
  overrideAction: z.string().nullable().optional(),
  overrideExpiresAt: z.union([z.number(), z.string()]).nullable().optional(),
  safeBoundaryRequired: z.boolean().optional(),
  workerTitle: z.string().nullable().optional(),
  triage: inboxTriagePayloadSchema.optional(),
};

/** Server-side inbox item contract: every field the server always emits is required. */
export const inboxItemSchema = z.looseObject({
  ...inboxItemBaseFields,
  threadId: z.string(),
  deliveryMode: inboxDeliveryModeSchema,
  queueOrder: z.number(),
  holdReason: queueHoldReasonSchema.nullable(),
  routeStrategy: z.string().nullable(),
  demotedWorkerId: z.string().nullable(),
  statusSnapshot: statusSnapshotSchema.nullable(),
  triageStatus: inboxTriageStatusSchema.nullable(),
  triageConfidence: z.number().nullable(),
  triageWorkerId: z.string().nullable(),
  runId: z.string().nullable(),
  createdAt: z.string(),
  readAt: z.string().nullable(),
  overrideEligible: z.boolean(),
  overrideAction: triageOverrideActionSchema.nullable(),
  overrideExpiresAt: z.number().nullable(),
  safeBoundaryRequired: z.boolean(),
  workerTitle: z.string().nullable(),
});

/** Lenient view used by the browser when reconciling server rows (older fixtures omit metadata). */
export const inboxItemViewSchema = z.looseObject(inboxItemBaseFields);

export type InboxItem<TMessage = InboxMessage> = {
  id: string;
  threadId: string;
  kind: InboxKind;
  deliveryMode: InboxDeliveryMode;
  queueOrder: number;
  holdReason: QueueHoldReason | null;
  routeStrategy: string | null;
  demotedWorkerId: string | null;
  statusSnapshot: StatusSnapshot | null;
  triageStatus: InboxTriageStatus | null;
  triageConfidence: number | null;
  triageWorkerId: string | null;
  message: TMessage;
  status: InboxStatus;
  runId: string | null;
  createdAt: string;
  readAt: string | null;
  overrideEligible: boolean;
  overrideAction: TriageOverrideAction | null;
  overrideExpiresAt: number | null;
  safeBoundaryRequired: boolean;
  workerTitle: string | null;
  triage?: InboxTriagePayload;
};

export type InboxItemView = {
  id: string;
  kind: InboxKind;
  status: InboxStatus;
  message: InboxMessage;
  threadId?: string;
  messageId?: string;
  workerId?: string;
  deliveryMode?: "smart" | "steer" | "queue";
  queueOrder?: number;
  holdReason?: string | null;
  routeStrategy?: string | null;
  demotedWorkerId?: string | null;
  statusSnapshot?: StatusSnapshot | null;
  triageStatus?: string | null;
  triageConfidence?: number | null;
  triageWorkerId?: string | null;
  runId?: string | null;
  createdAt?: string;
  readAt?: string | null;
  overrideEligible?: boolean;
  overrideAction?: string | null;
  overrideExpiresAt?: number | string | null;
  safeBoundaryRequired?: boolean;
  workerTitle?: string | null;
  triage?: InboxTriagePayload;
};

export const inboxStateSchema = z.looseObject({
  running: z.boolean(),
  activeRunId: z.string().nullable().optional(),
  activePhase: z.string().optional(),
  paused: z.boolean().optional(),
  heldReason: queueHoldReasonSchema.nullable().optional(),
  /** 跨端统一等待原因（D8）：服务端按 queueWaitCause 归一后的首要原因键；无等待项时缺省。 */
  waitCause: z.string().nullable().optional(),
  items: z.array(inboxItemSchema),
});
export type InboxStateResponse = {
  running: boolean;
  activeRunId?: string | null;
  activePhase?: string;
  paused?: boolean;
  heldReason?: QueueHoldReason | null;
  waitCause?: string | null;
  items: InboxItem[];
};

export const inboxStateViewSchema = z.looseObject({
  running: z.boolean(),
  activeRunId: z.string().nullable().optional(),
  activePhase: z.string().optional(),
  paused: z.boolean().optional(),
  heldReason: queueHoldReasonSchema.nullable().optional(),
  waitCause: z.string().nullable().optional(),
  items: z.array(inboxItemViewSchema),
});
export type InboxStateView = {
  running: boolean;
  activeRunId?: string | null;
  activePhase?: string;
  paused?: boolean;
  heldReason?: QueueHoldReason | null;
  waitCause?: string | null;
  items: InboxItemView[];
};

const patchInboxItemSchema = z.looseObject({
  id: z.string().min(1),
  status: inboxStatusSchema.optional(),
  kind: inboxKindSchema.optional(),
  deliveryMode: inboxDeliveryModeSchema.optional(),
  queueOrder: z.number().optional(),
  message: inboxMessageSchema.optional(),
});

export const patchInboxResponseSchema = z.looseObject({
  ok: z.boolean().optional(),
  withdrawn: z.boolean().optional(),
  cleared: z.number().optional(),
  clearedItems: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        deliveryMode: inboxDeliveryModeSchema.optional(),
      }),
    )
    .optional(),
  items: z.array(patchInboxItemSchema).optional(),
  item: patchInboxItemSchema.optional(),
  status: z.string().optional(),
  messageId: z.string().optional(),
  steerAction: queuedSteerActionSchema.optional(),
  dispatched: z.boolean().optional(),
  nextRunId: z.string().optional(),
  commandId: z.string().optional(),
  committedAction: z.string().optional(),
  overrideEligible: z.boolean().optional(),
  overrideAction: z.string().optional(),
  overrideExpiresAt: z.union([z.number(), z.string()]).optional(),
  fromMessageId: z.string().optional(),
  fromRunId: z.string().optional(),
  workerId: z.string().optional(),
  workerTitle: z.string().optional(),
  demotedWorkerId: z.string().optional(),
  demotedTaskTitle: z.string().optional(),
  demotedWorker: z
    .looseObject({
      id: z.string().optional(),
      title: z.string().optional(),
      status: z.string().optional(),
      mode: z.string().optional(),
    })
    .optional(),
  triage: inboxTriagePayloadSchema.optional(),
  error: z.string().optional(),
  code: z.string().optional(),
});
export type PatchInboxResponse = z.infer<typeof patchInboxResponseSchema>;

export const queueMessageResponseSchema = z.looseObject({
  id: z.string().optional(),
  queued: z.boolean().optional(),
  status: z.string().optional(),
  stopping: z.boolean().optional(),
  mode: z.enum(["smart", "steer", "queue"]).optional(),
  steerAction: queuedSteerActionSchema.optional(),
  committedAction: z.string().optional(),
  overrideEligible: z.boolean().optional(),
  overrideAction: z.string().optional(),
  overrideExpiresAt: z.union([z.number(), z.string()]).optional(),
  workerId: z.string().optional(),
  workerTitle: z.string().optional(),
  demotedWorkerId: z.string().optional(),
  demotedTaskTitle: z.string().optional(),
  demotedWorker: z
    .looseObject({
      id: z.string().optional(),
      title: z.string().optional(),
      status: z.string().optional(),
      mode: z.string().optional(),
    })
    .optional(),
  fromMessageId: z.string().optional(),
  fromRunId: z.string().optional(),
  nextRunId: z.string().optional(),
  commandId: z.string().optional(),
  messageId: z.string().optional(),
  statusSnapshot: statusSnapshotSchema.optional(),
  canDemote: z.boolean().optional(),
  holdReason: queueHoldReasonSchema.optional(),
  triage: inboxTriagePayloadSchema.optional(),
  error: z.string().optional(),
  code: z.string().optional(),
});
export type QueueMessageResponse = z.infer<typeof queueMessageResponseSchema>;
