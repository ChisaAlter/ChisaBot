import type { Message } from "@ag-ui/client";
import type { WorkerOriginKind } from "../../../shared/interaction-protocol";
import { describeWorkerStep } from "../../../shared/work-step";
import type { HeadlessTool } from "../computer/headless-tools";
import { readWorkerCaps } from "../config";
import type { DemotionMode } from "../conversations/mid-turn-control";
import type { RuntimeResourceLockRegistry } from "../conversations/runtime-resource-locks";
import type { AdoptedWriteOutcome } from "../conversations/tool-gateway";
import type { Database } from "../db/client";
import type { UnsafeSqlRunner } from "../db/runtime-tables/types";
import { toIsoString as isoTimestamp } from "../lib/runtime-helpers";
import type { LocalRunControl, ThreadWorkerRoutes } from "../local-conversations";
import type { GrantedTool } from "../plugins/tools";
import type { ThreadInbox } from "../thread-inbox";
import type { TurnRunner } from "../turns/types";
import { markUntrusted } from "../untrusted-content";
import type { WorkerRepository } from "./repository";

/**
 * 后台任务核心领域类型与纯转换函数（DESIGN.md §38）。
 *
 * - 工人运行在独立的隐藏对话（`worker-<id>`），并发受 {@link PER_USER_RUNNING} 与 {@link GLOBAL_RUNNING} 限制。
 * - 结果截断至 {@link RESULT_LIMIT}，视图渲染通过 {@link toWorkerView} 叠加活跃进度与待落盘终态快照。
 * - 内部两阶段提交态 `'staging'` 仅存在于数据库与内部编排层，严禁被 `pump()` 调度或泄露到公开视图列表。
 */
export type WorkerStatus =
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "cancelled";

export type WorkerDbStatus = "staging" | WorkerStatus;

export type DemotedWorkerHandoffContext = {
  originalPrompt?: string;
  visiblePartialText?: string;
  completedToolSummaries?: Array<{
    name: string;
    summary: string;
  }>;
  adoptedToolOperationId?: string | null;
  adoptedToolName?: string | null;
  adoptedConfirmId?: string | null;
  adoptedDshSessionId?: string | null;
  adoptedLocalAgentTaskId?: string | null;
  workspaceLockKey?: string | null;
  dshTarget?: {
    id: string;
    connectionFile: string;
    ownerUserId: string;
  } | null;
  lastCompletedSeq?: number | null;
};

export type StagingWorkerRecord = {
  id: string;
  ownerUserId: string;
  parentThreadId: string;
  agentId: string;
  threadId: string;
  title: string;
  status: "staging";
  originKind: "demoted_turn";
  demotedFromRunId: string;
  demotedByMessageId: string;
  demotionMode: DemotionMode;
  handoffContext: DemotedWorkerHandoffContext | null;
  adoptedDshSessionId: string | null;
  adoptedLocalAgentTaskId: string | null;
  adoptedToolOpId: string | null;
  adoptedConfirmId: string | null;
};

export type CreateStagingDemotedWorkerInput = {
  ownerUserId: string;
  agentId: string;
  parentThreadId: string;
  title: string;
  task: string;
  plan?: string[];
  originMessageId?: string | null;
  originMessageExcerpt?: string | null;
  demotedFromRunId: string;
  demotedByMessageId: string;
  demotionMode: DemotionMode;
  handoffContext?: DemotedWorkerHandoffContext | null;
  adoptedDshSessionId?: string | null;
  adoptedLocalAgentTaskId?: string | null;
  adoptedToolOpId?: string | null;
  adoptedConfirmId?: string | null;
  taskInput?: WorkerTaskInput | null;
  dispatchKey?: string | null;
};

export type UpdateStagingDemotedWorkerPatch = {
  demotionMode?: DemotionMode;
  handoffContext?: DemotedWorkerHandoffContext | null;
  adoptedDshSessionId?: string | null;
  adoptedLocalAgentTaskId?: string | null;
  adoptedToolOpId?: string | null;
  adoptedConfirmId?: string | null;
};

export type WorkerStatusEventPayload = {
  threadId: string;
  workerId: string;
  status: WorkerStatus;
  step?: string | null;
  summary?: string | null;
  originKind: WorkerOriginKind;
  demotedFromRunId?: string | null;
  demotedFromMessageId?: string | null;
  resultMessageId?: string | null;
};

export type ExternalTaskEvent = {
  type: "progress" | "completed" | "failed" | "cancelled";
  step?: string | null;
  result?: string | null;
  error?: string | null;
};

export type ExternalTaskSnapshot = {
  status: "starting" | "running" | "completed" | "failed" | "cancelled";
  result?: string | null;
  error?: string | null;
};

export type WorkerPlanStep = {
  text: string;
  status: "done" | "current" | "pending" | "blocked";
};

/** 派生后台任务时持久化的结构化任务输入（保留附件与已鉴权技能，绝不退化为裸文本）。 */
export type WorkerTaskInput = {
  attachments?: unknown[];
  skillIds?: string[];
  skillInstructions?: string[];
};

export type WorkerCancelOutcome = {
  cancelled: boolean;
  status: WorkerStatus;
  /** Worker 已进入 done/failed 或已产出不可逆结果，不可再切回主回合修订。 */
  irreversible: boolean;
};

export type WorkerUsageSummary = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  model?: string;
  costUsd: number | null;
  hasUnpricedTurns?: boolean;
};

export type WorkerView = {
  id: string;
  title: string;
  parentThreadId: string;
  agentId: string;
  status: WorkerStatus;
  step: string | null;
  plan: WorkerPlanStep[];
  summary: string | null;
  error: string | null;
  resultMessageId: string | null;
  originKind: WorkerOriginKind;
  demotedFromRunId: string | null;
  demotedFromMessageId: string | null;
  demotionMode?: DemotionMode | null;
  adoptedDshSessionId?: string | null;
  adoptedLocalAgentTaskId?: string | null;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  usage?: WorkerUsageSummary;
};

export type WorkerRow = {
  id: string;
  owner_user_id: string;
  parent_thread_id: string;
  agent_id: string;
  thread_id: string;
  title: string;
  task: string;
  status: WorkerDbStatus;
  plan: WorkerPlanStep[];
  step: string | null;
  result: string | null;
  error: string | null;
  result_message_id: string | null;
  origin_message_id?: string | null;
  origin_message_excerpt?: string | null;
  dispatch_key?: string | null;
  task_input?: WorkerTaskInput | null;
  source_kind?: WorkerOriginKind | null;
  demoted_from_run_id?: string | null;
  demoted_by_message_id?: string | null;
  demotion_mode?: DemotionMode | null;
  handoff_context?: DemotedWorkerHandoffContext | null;
  adopted_local_agent_task_id?: string | null;
  adopted_dsh_session_id?: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
};

export type LiveState = {
  claimed: boolean;
  cancelled?: boolean;
  ownerUserId?: string;
  step?: string | null;
  initialStep?: string;
  plan?: WorkerPlanStep[];
  controller: AbortController;
  unobserve?: () => void;
  flush?: ReturnType<typeof setTimeout>;
  /** launch() 真正退出（释放执行权）时落定的 Promise，供严格取消确认执行权已释放。 */
  done?: Promise<void>;
};

export type PendingSettlement = {
  status: WorkerStatus;
  fields: { result?: string | null; error?: string | null };
  plan?: WorkerPlanStep[];
  shouldDeliver?: boolean;
  finishedAt: Date;
};

export type WorkerServiceOptions = {
  database?: Database;
  repository?: WorkerRepository;
  inbox: ThreadInbox;
  control: LocalRunControl;
  runTurn: TurnRunner;
  deliverTurn?: TurnRunner;
  agentOfThread: (threadId: string) => Promise<string | null>;
  pumpRetryDelayMs?: number;
  isAdmissionClosed?: () => Promise<boolean>;
  /** Stage-2 live_write_adopt: awaits an adopted in-flight write promise from tool-gateway before LLM invocation. */
  awaitAdoptedWriteOp?: (
    operationId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<AdoptedWriteOutcome | null>;
  /** Stage-2 approval_transfer: links chisabot_confirm_requests.demoted_worker_id to this worker. */
  transferConfirmationToWorker?: (
    confirmId: string,
    workerId: string,
    options?: { ownerUserId?: string; tx?: UnsafeSqlRunner },
  ) => Promise<unknown>;
  /** Exclusive write resource lock registry for owner transfer and cleanup. */
  resourceLocks?: RuntimeResourceLockRegistry;
  /** Stage-2 external_task_adopt: subscribe to detached chisabot_local_agent_tasks lifecycle events. */
  subscribeExternalTask?: (
    taskId: string,
    onEvent: (event: ExternalTaskEvent) => void,
  ) => () => void;
  /** Stage-2 external_task_adopt: query current persisted state of a detached external task on recovery. */
  readExternalTaskState?: (
    taskId: string,
  ) => Promise<ExternalTaskSnapshot | null>;
  /** Registers a forked DSH session in chisabot_dsh_pending_disposals for leak-free cleanup. */
  registerDshPendingDisposal?: (input: {
    target: { id: string; connectionFile: string; ownerUserId: string };
    actorId: string;
    sessionId: string;
    runId: string;
    lastError?: string | null;
  }) => Promise<void>;
  /** Live worker status event sink (`chisabot.worker.status`). */
  onWorkerStatusEvent?: (event: WorkerStatusEventPayload) => void;
};

export type WorkerService = Omit<ThreadWorkerRoutes, "start" | "cancel"> & {
  ensure(): Promise<void>;
  recover(): Promise<number>;
  pump(): Promise<void>;
  delegationTools(input: {
    ownerUserId: string;
    agentId: string;
    threadId: string;
    messages?: readonly Message[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
  }): GrantedTool[];
  workerTools(workerId: string): HeadlessTool[];
  start(input: {
    ownerUserId: string;
    agentId: string;
    parentThreadId: string;
    title: string;
    task: string;
    plan?: string[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
    dispatchKey?: string | null;
    taskInput?: WorkerTaskInput | null;
  }): Promise<WorkerView>;
  createStagingDemotedWorker(
    input: CreateStagingDemotedWorkerInput,
  ): Promise<StagingWorkerRecord>;
  updateStagingDemotedWorker(
    workerId: string,
    patch: UpdateStagingDemotedWorkerPatch,
  ): Promise<StagingWorkerRecord | null>;
  activateStagingWorkerInTx(
    tx: UnsafeSqlRunner,
    workerId: string,
    options?: { targetStatus?: "queued" | "waiting" | "running" },
  ): Promise<WorkerRow | null>;
  discardStagingWorker(workerId: string, reason?: string): Promise<boolean>;
  wakeFromApproval(
    workerId: string,
    outcome: { requestId: string; approved: boolean; content?: string },
  ): Promise<void>;
  attachExternalTask(
    workerId: string,
    taskId: string,
    options?: { fromRunId?: string; workspaceLockKey?: string | null },
  ): Promise<void>;
  cancel(
    threadId: string,
    workerId: string,
    actorId: string,
    options?: { quiet?: boolean; strict?: boolean },
  ): Promise<WorkerCancelOutcome>;
  get(workerId: string): Promise<WorkerView | null>;
  listForOwner(actorId: string): Promise<WorkerView[]>;
  updatePlan(workerId: string, steps: WorkerPlanStep[]): Promise<void>;
  stopForAgent(agentId: string): Promise<number>;
  setOnChanged(fn: (userId: string) => void): void;
  setOnStatusEvent(fn: (event: WorkerStatusEventPayload) => void): void;
  sweepOrphans(): Promise<{ workers: number; inbox: number }>;
};

const WORKER_CAPS = readWorkerCaps();
export const PER_USER_RUNNING = WORKER_CAPS.perUserLimit;
export const GLOBAL_RUNNING = WORKER_CAPS.globalLimit;
export const PER_USER_BACKLOG = 10;
export const WORKER_TIMEOUT_MS = 15 * 60_000;
export const RESULT_LIMIT = 6_000;
export const ACTIVE_WORKER_STATUSES: readonly WorkerStatus[] = [
  "queued",
  "running",
  "waiting",
];
export const CANCELLED_BY_USER =
  "你在任务卡片上停止了这个任务，它没有做完。需要的话可以让我重新做。";

export { describeWorkerStep, isoTimestamp };

export function clipText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function initialStep(plan: readonly WorkerPlanStep[]): string {
  const current =
    plan.find((step) => step.status === "current") ??
    plan.find((step) => step.status === "pending");
  return current ? clipText(current.text, 40) : "正在看任务要求";
}

export function frameWorkerTask(title: string, task: string): string {
  return [
    `你现在是后台任务「${title}」的执行者。主对话里的你把这件事交给了你，用户此刻不在看这个对话。`,
    "做法：",
    "1. 先调一次 worker_plan，列出 3–6 个简短步骤（中文，每步十个字左右）；每完成一步或换到下一步时再调它更新状态。",
    "2. 独立把事情做完，不要问用户问题；真的缺了做不下去的信息，就把能做的做完，在结果里写清楚缺什么。",
    "3. 过程中可能收到「补充说明」消息，那是用户通过主对话发来的，照着调整。",
    "4. 最后用一段话交回结果：先给结论 / 数据 / 链接，再列关键依据和来源；不要寒暄，不要说「希望有帮助」。",
    "",
    "任务：",
    task,
  ].join("\n");
}

export function stripWorkerMarkers(text: string): string {
  return text.replace(/⟦chisabot:[^⟧\n]{0,200}⟧[ \t]*/gu, "").trim();
}

export function textOfContent(message: Message): string {
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : "";
}

/** 从已鉴权的用户消息中提取结构化附件分片与技能上下文，供派生后台 worker 持久化复用。 */
export function extractWorkerTaskInput(
  message: Message | null | undefined,
): WorkerTaskInput | null {
  if (!message) return null;
  const rawContent = (message as { content?: unknown }).content;
  const attachments = Array.isArray(rawContent)
    ? rawContent.filter(
        (part) =>
          Boolean(part) &&
          typeof part === "object" &&
          (part as { type?: unknown }).type !== "text",
      )
    : [];
  const meta = (
    message as Message & {
      metadata?: {
        chisabotInbox?: {
          skillIds?: unknown;
          skillInstructions?: unknown;
        };
      };
    }
  ).metadata?.chisabotInbox;
  const skillIds = Array.isArray(meta?.skillIds)
    ? meta.skillIds.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : [];
  const skillInstructions = Array.isArray(meta?.skillInstructions)
    ? meta.skillInstructions.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : [];
  if (!attachments.length && !skillIds.length && !skillInstructions.length) {
    return null;
  }
  return {
    ...(attachments.length ? { attachments: structuredClone(attachments) } : {}),
    ...(skillIds.length ? { skillIds } : {}),
    ...(skillInstructions.length ? { skillInstructions } : {}),
  };
}

export function normalizeWorkerTaskInput(
  raw: unknown,
): WorkerTaskInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const attachments = Array.isArray(record.attachments)
    ? record.attachments.filter(
        (part) =>
          Boolean(part) &&
          typeof part === "object" &&
          (part as { type?: unknown }).type !== "text",
      )
    : [];
  const skillIds = Array.isArray(record.skillIds)
    ? record.skillIds.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : [];
  const skillInstructions = Array.isArray(record.skillInstructions)
    ? record.skillInstructions.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : [];
  if (!attachments.length && !skillIds.length && !skillInstructions.length) {
    return null;
  }
  return {
    ...(attachments.length ? { attachments: structuredClone(attachments) } : {}),
    ...(skillIds.length ? { skillIds } : {}),
    ...(skillInstructions.length ? { skillInstructions } : {}),
  };
}

export function resolveActivationTargetStatus(
  demotionMode?: DemotionMode | null,
): "queued" | "waiting" | "running" {
  switch (demotionMode) {
    case "approval_transfer":
      return "waiting";
    case "external_task_adopt":
      return "running";
    default:
      return "queued";
  }
}

export function normalizeHandoffContext(
  raw: unknown,
): DemotedWorkerHandoffContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as DemotedWorkerHandoffContext;
}

export function toStagingWorkerRecord(row: WorkerRow): StagingWorkerRecord {
  const handoff = normalizeHandoffContext(row.handoff_context);
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    parentThreadId: row.parent_thread_id,
    agentId: row.agent_id,
    threadId: row.thread_id,
    title: row.title,
    status: "staging",
    originKind: "demoted_turn",
    demotedFromRunId: row.demoted_from_run_id ?? "",
    demotedByMessageId: row.demoted_by_message_id ?? "",
    demotionMode: row.demotion_mode ?? "snapshot_handoff",
    handoffContext: handoff,
    adoptedDshSessionId:
      row.adopted_dsh_session_id ?? handoff?.adoptedDshSessionId ?? null,
    adoptedLocalAgentTaskId:
      row.adopted_local_agent_task_id ??
      handoff?.adoptedLocalAgentTaskId ??
      null,
    adoptedToolOpId: handoff?.adoptedToolOperationId ?? null,
    adoptedConfirmId: handoff?.adoptedConfirmId ?? null,
  };
}

export function frameDemotedWorkerTask(
  worker: WorkerRow,
  adoptedWriteOutcome?: AdoptedWriteOutcome | null,
): string {
  const handoff = normalizeHandoffContext(worker.handoff_context);
  const sections: string[] = [
    `你现在是主对话转入后台任务「${worker.title}」的续执行者。用户在主对话发送了新消息，原任务已无损转交给你在后台继续完成。`,
    "做法：",
    "1. 承接已有进展直接把原任务做完；严禁重复执行已经完成的副作用/写入操作，也不要照抄已经向用户展示过的段落。",
    "2. 独立把事情做完，不要问用户问题；若确实缺少关键信息，把能做的做完并在结果里写清楚缺什么。",
    "3. 最后用一段清晰的结果交回主对话：先给结论 / 数据 / 链接，再列关键依据。",
    "",
    "原任务要求：",
    worker.task,
  ];
  if (handoff?.completedToolSummaries?.length) {
    const lines = handoff.completedToolSummaries.map(
      (item) => `- ${item.name}: ${clipText(item.summary, 300)}`,
    );
    sections.push(
      "",
      "转后台前已完成的工具调用摘要（不可重复执行）：",
      markUntrusted(lines.join("\n"), "demoted task completed tool summaries"),
    );
  }
  if (handoff?.visiblePartialText?.trim()) {
    sections.push(
      "",
      "转后台前主对话已向用户展示的可见正文（仅作只读进展参考，勿重复输出）：",
      markUntrusted(
        clipText(handoff.visiblePartialText.trim(), 2_000),
        "demoted task partial progress",
      ),
    );
  }
  if (adoptedWriteOutcome) {
    const label =
      handoff?.adoptedToolName?.trim() ||
      handoff?.adoptedToolOperationId ||
      "in-flight write tool";
    const statusText =
      adoptedWriteOutcome.status === "completed"
        ? "已成功完成"
        : adoptedWriteOutcome.status === "failed"
          ? "执行失败"
          : "结果尚待核对";
    sections.push(
      "",
      `转后台时接管的在途写入工具（${label}）已落定（状态：${statusText}；严禁再次重复执行该写入，直接基于以下真实回执继续）：`,
      markUntrusted(
        clipText(adoptedWriteOutcome.content, 3_000),
        "adopted in-flight write tool result",
      ),
    );
  }
  return sections.join("\n");
}

/** 构造后台任务启动时的结构化用户消息：完整保留原附件分片与已鉴权技能指令。 */
export function buildWorkerUserMessage(
  worker: WorkerRow,
  adoptedWriteOutcome?: AdoptedWriteOutcome | null,
): Message {
  const framedText =
    worker.source_kind === "demoted_turn"
      ? frameDemotedWorkerTask(worker, adoptedWriteOutcome)
      : frameWorkerTask(worker.title, worker.task);
  const taskInput = normalizeWorkerTaskInput(worker.task_input);
  const content: unknown = taskInput?.attachments?.length
    ? [{ type: "text", text: framedText }, ...taskInput.attachments]
    : framedText;
  const hasSkills =
    Boolean(taskInput?.skillIds?.length) ||
    Boolean(taskInput?.skillInstructions?.length);
  return {
    id: `worker-task-${worker.id}`,
    role: "user",
    content,
    ...(hasSkills
      ? {
          metadata: {
            chisabotInbox: {
              skillIds: taskInput?.skillIds ?? [],
              skillInstructions: taskInput?.skillInstructions ?? [],
            },
          },
        }
      : {}),
  } as Message;
}

export function toWorkerView(
  row: WorkerRow,
  live?: LiveState,
  pending?: PendingSettlement,
  usage?: WorkerUsageSummary,
): WorkerView {
  const publicStatus: WorkerStatus =
    row.status === "staging" ? "queued" : row.status;
  const hasPendingSettlement =
    pending !== undefined && ACTIVE_WORKER_STATUSES.includes(publicStatus);
  const effectiveLive = !hasPendingSettlement && live?.claimed ? live : undefined;
  const rawResult = hasPendingSettlement
    ? (pending.fields.result ?? row.result)
    : row.result;
  const originKind: WorkerOriginKind =
    row.source_kind === "demoted_turn" ? "demoted_turn" : "delegated";
  return {
    id: row.id,
    title: row.title,
    parentThreadId: row.parent_thread_id,
    agentId: row.agent_id,
    status: hasPendingSettlement ? pending.status : publicStatus,
    step: hasPendingSettlement
      ? null
      : effectiveLive?.step !== undefined
        ? effectiveLive.step
        : row.step,
    plan: hasPendingSettlement
      ? (pending.plan ?? row.plan ?? [])
      : (effectiveLive?.plan ?? row.plan ?? []),
    summary: rawResult
      ? clipText(rawResult.replace(/\s+/g, " ").trim(), 160)
      : null,
    error: hasPendingSettlement ? (pending.fields.error ?? null) : row.error,
    resultMessageId: row.result_message_id,
    originKind,
    demotedFromRunId: row.demoted_from_run_id ?? null,
    demotedFromMessageId: row.demoted_by_message_id ?? null,
    ...(row.demotion_mode ? { demotionMode: row.demotion_mode } : {}),
    ...(row.adopted_dsh_session_id
      ? { adoptedDshSessionId: row.adopted_dsh_session_id }
      : {}),
    ...(row.adopted_local_agent_task_id
      ? { adoptedLocalAgentTaskId: row.adopted_local_agent_task_id }
      : {}),
    originMessageId: row.origin_message_id ?? null,
    originMessageExcerpt: row.origin_message_excerpt ?? null,
    createdAt: isoTimestamp(row.created_at),
    startedAt: isoTimestamp(row.started_at),
    finishedAt: hasPendingSettlement
      ? isoTimestamp(pending.finishedAt)
      : isoTimestamp(row.finished_at),
    ...(usage ? { usage } : {}),
  };
}
