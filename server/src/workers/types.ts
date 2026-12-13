import type { Message } from "@ag-ui/client";
import { describeWorkerStep } from "../../../shared/work-step";
import type { HeadlessTool } from "../computer/headless-tools";
import { readWorkerCaps } from "../config";
import type { Database } from "../db/client";
import type { LocalRunControl, ThreadWorkerRoutes } from "../local-conversations";
import type { GrantedTool } from "../plugins/tools";
import type { ThreadInbox } from "../thread-inbox";
import type { TurnRunner } from "../turns/types";
import type { WorkerRepository } from "./repository";

/**
 * 后台任务核心领域类型与纯转换函数（DESIGN.md §38）。
 *
 * - 工人运行在独立的隐藏对话（`worker-<id>`），并发受 {@link PER_USER_RUNNING} 与 {@link GLOBAL_RUNNING} 限制。
 * - 结果截断至 {@link RESULT_LIMIT}，视图渲染通过 {@link toWorkerView} 叠加活跃进度与待落盘终态快照。
 */
export type WorkerStatus =
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "cancelled";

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
  status: WorkerStatus;
  plan: WorkerPlanStep[];
  step: string | null;
  result: string | null;
  error: string | null;
  result_message_id: string | null;
  origin_message_id?: string | null;
  origin_message_excerpt?: string | null;
  dispatch_key?: string | null;
  task_input?: WorkerTaskInput | null;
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
};

export type WorkerService = Omit<ThreadWorkerRoutes, "start" | "cancel"> & {
  ensure(): Promise<void>;
  recover(): Promise<number>;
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

export { describeWorkerStep };

export function isoTimestamp(value: Date | string): string;
export function isoTimestamp(
  value: Date | string | null | undefined,
): string | null;
export function isoTimestamp(
  value: Date | string | null | undefined,
): string | null {
  return value ? new Date(value).toISOString() : null;
}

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

/** 构造后台任务启动时的结构化用户消息：完整保留原附件分片与已鉴权技能指令。 */
export function buildWorkerUserMessage(worker: WorkerRow): Message {
  const framedText = frameWorkerTask(worker.title, worker.task);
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
  const hasPendingSettlement =
    pending !== undefined && ACTIVE_WORKER_STATUSES.includes(row.status);
  const effectiveLive = !hasPendingSettlement && live?.claimed ? live : undefined;
  const rawResult = hasPendingSettlement
    ? (pending.fields.result ?? row.result)
    : row.result;
  return {
    id: row.id,
    title: row.title,
    parentThreadId: row.parent_thread_id,
    agentId: row.agent_id,
    status: hasPendingSettlement ? pending.status : row.status,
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
