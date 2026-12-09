import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { type ApprovalInboxData, approvalInboxOptions } from "@/lib/approvals";
import { recentConfirmationsQueryOptions } from "@/lib/confirmations";
import { useKeptVisibility } from "@/lib/kept-visible";
import { taskCenterSnapshotOptions } from "@/lib/task-center-api";
import {
  CONFIRM_CATEGORY_INFO,
  type ConfirmCategory,
  type ConfirmRequestView,
} from "../../../shared/confirmations";
import type { TaskCenterSnapshot } from "../../../shared/task-center";

export type PendingApprovalsSlice = {
  requests?: readonly { status: string }[] | null;
  questions?: readonly unknown[] | null;
};

export type PendingConfirmSlice = readonly { status: string }[];

export type PendingApprovalRequestItem = ApprovalInboxData["requests"][number];
export type PendingApprovalQuestionItem =
  ApprovalInboxData["questions"][number];

export type PendingActionItem =
  | {
      key: string;
      kind: "request";
      id: string;
      botId: string;
      createdAt: string;
      originTaskId?: string | null;
      originTaskTitle?: string | null;
      request: PendingApprovalRequestItem;
    }
  | {
      key: string;
      kind: "confirm";
      id: string;
      botId: string;
      createdAt: string;
      originTaskId?: string | null;
      originTaskTitle?: string | null;
      category: ConfirmCategory;
      categoryLabel: string;
      confirm: ConfirmRequestView;
    }
  | {
      key: string;
      kind: "question";
      id: string;
      botId: string;
      createdAt: string;
      originTaskId?: string | null;
      originTaskTitle?: string | null;
      question: PendingApprovalQuestionItem;
    };

export type PendingTaskDecisionsSlice = {
  decisionCounts?: { pending?: number } | null;
  outbox?: readonly { status: string }[] | null;
};

export type PendingActionsData = {
  items: readonly PendingActionItem[];
  totalCount: number;
  approvals: ApprovalInboxData | undefined;
  confirms: readonly ConfirmRequestView[] | undefined;
  taskSnapshot: TaskCenterSnapshot | undefined;
  isFetching: boolean;
};

/**
 * 汇总「待处理」角标数量：未处理审批请求 + 待回答问题 + 待点确认卡片 + 任务中心待确认决定（DESIGN.md §71.1）。
 */
export function countPendingActions(
  approvals?: PendingApprovalsSlice | null,
  confirms?: PendingConfirmSlice | null,
  taskSnapshot?: PendingTaskDecisionsSlice | null,
): number {
  const requests = Array.isArray(approvals?.requests)
    ? approvals.requests.filter((r) => r.status === "pending").length
    : 0;
  const questions = Array.isArray(approvals?.questions)
    ? approvals.questions.length
    : 0;
  const pendingConfirms = Array.isArray(confirms)
    ? confirms.filter((r) => r.status === "pending").length
    : 0;
  const pendingDecisions =
    typeof taskSnapshot?.decisionCounts?.pending === "number"
      ? taskSnapshot.decisionCounts.pending
      : Array.isArray(taskSnapshot?.outbox)
        ? taskSnapshot.outbox.filter((item) => item.status === "pending").length
        : 0;
  return requests + questions + pendingConfirms + pendingDecisions;
}

/**
 * 归并三源待处理项（审批请求 + 确认卡片 + 伙伴提问），按创建时间倒序统一供灵动岛与收件箱队列翻页使用。
 */
export function mergePendingActionItems(
  approvals?: ApprovalInboxData | null,
  confirms?: readonly ConfirmRequestView[] | null,
): PendingActionItem[] {
  const items: PendingActionItem[] = [];

  if (approvals?.requests) {
    for (const request of approvals.requests) {
      if (request.status !== "pending") continue;
      items.push({
        key: `request:${request.id}`,
        kind: "request",
        id: request.id,
        botId: request.action.botId,
        createdAt: request.createdAt,
        originTaskId: request.originTaskId ?? null,
        originTaskTitle: request.originTaskTitle ?? null,
        request,
      });
    }
  }

  if (confirms) {
    for (const confirm of confirms) {
      if (confirm.status !== "pending") continue;
      items.push({
        key: `confirm:${confirm.id}`,
        kind: "confirm",
        id: confirm.id,
        botId: confirm.agentId,
        createdAt: confirm.createdAt,
        originTaskId: confirm.originTaskId ?? null,
        originTaskTitle: confirm.originTaskTitle ?? null,
        category: confirm.category,
        categoryLabel:
          CONFIRM_CATEGORY_INFO[confirm.category]?.label ?? "敏感操作",
        confirm,
      });
    }
  }

  if (approvals?.questions) {
    for (const question of approvals.questions) {
      items.push({
        key: `question:${question.id}`,
        kind: "question",
        id: question.id,
        botId: question.botId,
        createdAt: question.createdAt,
        originTaskId: question.originTaskId ?? null,
        originTaskTitle: question.originTaskTitle ?? null,
        question,
      });
    }
  }

  items.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key),
  );
  return items;
}

/**
 * 订阅审批收件箱、近期确认卡片与任务中心快照，返回队列项与四源合一待处理总数（侧栏徽章与灵动岛严格同源）。
 */
export function usePendingActionsData(): PendingActionsData {
  const visibility = useKeptVisibility();
  const approvals = useQuery(
    approvalInboxOptions({ poll: () => visibility.get() }),
  );
  const confirms = useQuery(
    recentConfirmationsQueryOptions({ poll: () => visibility.get() }),
  );
  const taskSnapshot = useQuery(
    taskCenterSnapshotOptions({ poll: () => visibility.get() }),
  );

  const items = useMemo(
    () => mergePendingActionItems(approvals.data, confirms.data),
    [approvals.data, confirms.data],
  );
  const totalCount = countPendingActions(
    approvals.data,
    confirms.data,
    taskSnapshot.data,
  );

  return {
    items,
    totalCount,
    approvals: approvals.data,
    confirms: confirms.data,
    taskSnapshot: taskSnapshot.data,
    isFetching:
      approvals.isFetching || confirms.isFetching || taskSnapshot.isFetching,
  };
}

/**
 * 订阅审批收件箱、近期确认卡片与任务中心快照，返回当前待处理总数。
 */
export function usePendingActionCount(): number {
  return usePendingActionsData().totalCount;
}
