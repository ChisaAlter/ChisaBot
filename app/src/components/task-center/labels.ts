import {
  parseBoardSourceRef,
  TASK_HORIZON_LABELS,
} from "../../../../shared/task-board-core";
import type {
  TaskCapability,
  TaskCategory,
  TaskCenterTask,
  TaskRisk,
  TaskStatus,
} from "../../../../shared/task-center";

export function formatExecutorLabel(
  executor: string,
  capabilities?: readonly TaskCapability[],
): string {
  if (!executor || executor === "bot") return "ChisaBot 机器人";
  if (executor === "local-agent") return "本地 Agent";
  const matched = capabilities?.find(
    (cap) => cap.kind === "executor" && cap.id === executor,
  );
  if (matched) return matched.name;
  if (executor.startsWith("agent:")) {
    const ref = executor.slice("agent:".length).trim();
    return ref ? `子代理 · ${ref}` : "子代理";
  }
  return executor;
}

export const STATUS_LABELS: Record<TaskStatus, string> = {
  inbox: "待安排",
  queued: "排队中",
  planning: "制定计划",
  running: "执行中",
  waiting_dependencies: "等待前序任务",
  waiting_approval: "等待确认",
  paused: "已暂停",
  succeeded: "已交付",
  failed: "执行失败",
  cancelled: "已取消",
};
export const CATEGORY_LABELS: Record<TaskCategory, string> = {
  research: "信息研究",
  development: "研发",
  documents: "文档",
  project: "项目管理",
  schedule: "日程",
  communication: "沟通",
  decision: "决策",
  other: "其他",
};
export const RISK_LABELS: Record<TaskRisk, string> = {
  read: "只读",
  internal: "内部工作",
  external: "对外沟通",
  sensitive: "敏感操作",
  publish: "内容发布",
};
export const ACTIVE_STATUSES: TaskStatus[] = [
  "queued",
  "planning",
  "running",
  "waiting_dependencies",
];
export function taskDate(value: string | null): string {
  if (!value) return "尚未运行";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}
export function safeTaskUrl(
  value: string | undefined | null,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, window.location.origin);
    return ["http:", "https:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function buildTaskChatPrompt(
  task: Pick<
    TaskCenterTask,
    "title" | "status" | "summary" | "error" | "description" | "sourceRef"
  >,
): string {
  const boardRef = parseBoardSourceRef(task.sourceRef);
  const detail = (task.summary || task.error || task.description || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  return [
    `请结合任务进展协助我处理：${task.title}`,
    `当前状态：${STATUS_LABELS[task.status]}${boardRef ? ` · 看板卡片 ${boardRef.cardId}` : ""}`,
    detail ? `摘要：${detail}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function taskProvenanceLabels(
  task: Pick<TaskCenterTask, "lane" | "sourceRef">,
): { laneLabel: string | null; cardId: string | null } {
  const boardRef = parseBoardSourceRef(task.sourceRef);
  const laneLabel = task.lane
    ? `原属：${TASK_HORIZON_LABELS[task.lane]}`
    : null;
  return { laneLabel, cardId: boardRef?.cardId ?? null };
}
