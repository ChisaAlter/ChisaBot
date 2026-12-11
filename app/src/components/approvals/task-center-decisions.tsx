import {
  IconArrowUpRight,
  IconCheck,
  IconChevronDown,
  IconX,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import {
  formatExecutorLabel,
  RISK_LABELS,
  taskDate,
} from "@/components/task-center/labels";
import { Button, buttonVariants } from "@/components/ui/button";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { taskCenterApi, taskCenterKeys } from "@/lib/task-center-api";
import type {
  TaskCapability,
  TaskCenterDecision,
} from "../../../../shared/task-center";
import type { TaskDismissInput } from "../../../../shared/task-center-proactive";
import "@/components/task-center/task-center.css";

function DecisionDisclosure({
  summary,
  className,
  defaultOpen = false,
  children,
}: {
  summary: string;
  className?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={className}>
      <button
        aria-expanded={open}
        className="tc-disclosure-btn"
        onClick={() => setOpen((v) => !v)}
        type="button"
      >
        <IconChevronDown
          aria-hidden
          className={`size-3.5 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
        <span>{summary}</span>
      </button>
      <SmoothCollapse open={open}>{children}</SmoothCollapse>
    </div>
  );
}

export function TaskCenterDecisionCard({
  decision,
  onChanged,
}: {
  decision: TaskCenterDecision;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const capabilities = queryClient.getQueryData<{
    capabilities: TaskCapability[];
  }>(taskCenterKeys.capabilities)?.capabilities;
  const decide = useMutation({
    mutationFn: (input: { approved: boolean; suppress?: TaskDismissInput }) =>
      taskCenterApi.decide(decision.id, input.approved, input.suppress),
    onSuccess: onChanged,
  });
  return (
    <article
      className="tc-decision"
      data-testid={`task-center-decision-${decision.id}`}
    >
      <div className="tc-decision-title">
        <span className="tc-status" data-status="waiting_approval">
          {RISK_LABELS[decision.proposedAction.risk]}
        </span>
        <time className="tc-meta" dateTime={decision.createdAt}>
          {taskDate(decision.createdAt)}
        </time>
      </div>
      <h3>{decision.proposedAction.title}</h3>
      <p className="tc-prose">{decision.summary}</p>
      <DecisionDisclosure defaultOpen summary="拟执行的内容">
        <p className="tc-prose">{decision.proposedAction.description}</p>
        <p className="tc-meta">
          执行方式：
          {formatExecutorLabel(decision.proposedAction.executor, capabilities)}
        </p>
      </DecisionDisclosure>
      {decision.notificationError ? (
        <p className="my-2 break-words rounded-xl bg-destructive/10 px-3 py-2 text-destructive text-sm [overflow-wrap:anywhere]">
          通知未送达：{decision.notificationError}
        </p>
      ) : null}
      {decide.error ? (
        <p
          className="my-2 break-words rounded-xl bg-destructive/10 px-3 py-2 text-destructive text-sm [overflow-wrap:anywhere]"
          role="alert"
        >
          {decide.error.message}
        </p>
      ) : null}
      <div className="tc-actions">
        <Button
          onClick={() => decide.mutate({ approved: true })}
          disabled={decide.isPending}
          state={
            decide.isPending && decide.variables?.approved ? "pending" : "idle"
          }
        >
          <IconCheck />
          批准并继续
        </Button>
        <Button
          variant="outline"
          onClick={() => decide.mutate({ approved: false })}
          disabled={decide.isPending}
          state={
            decide.isPending &&
            !decide.variables?.approved &&
            !decide.variables?.suppress
              ? "pending"
              : "idle"
          }
        >
          <IconX />
          拒绝
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            decide.mutate({
              approved: false,
              suppress: { action: "muted", scopeKind: "topic" },
            })
          }
          disabled={decide.isPending}
          state={
            decide.isPending &&
            !decide.variables?.approved &&
            decide.variables?.suppress
              ? "pending"
              : "idle"
          }
        >
          拒绝并屏蔽此类
        </Button>
        <Link
          className={buttonVariants({ variant: "ghost" })}
          search={{ view: "active", task: decision.taskId }}
          to="/tasks"
        >
          任务详情
          <IconArrowUpRight />
        </Link>
      </div>
    </article>
  );
}

export function TaskCenterDecisionMore({
  shown,
  total,
  hasMore,
  loading,
  onMore,
}: {
  shown: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  onMore: () => void;
}) {
  if (!total) return null;
  return (
    <div className="tc-actions">
      <span className="tc-meta">
        已显示 {shown} / {total} 项
      </span>
      {hasMore ? (
        <Button variant="outline" size="sm" loading={loading} onClick={onMore}>
          加载更多
        </Button>
      ) : null}
    </div>
  );
}

export function TaskCenterDecisionHistory({
  handled,
  total,
  hasMore,
  loading,
  onMore,
}: {
  handled: TaskCenterDecision[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  onMore: () => void;
}) {
  if (!handled.length) return null;
  return (
    <DecisionDisclosure
      className="tc-decision-history"
      summary={`已处理的决定（${total || handled.length}）`}
    >
      {handled.map((decision) => (
        <Link
          className="tc-decision-history-item"
          key={decision.id}
          search={{ view: "history", task: decision.taskId }}
          to="/tasks"
        >
          <span>{decision.proposedAction.title}</span>
          <span>
            {decision.status === "approved"
              ? "已批准"
              : decision.status === "rejected"
                ? "已拒绝"
                : "已替代"}{" "}
            · {taskDate(decision.decidedAt)}
          </span>
        </Link>
      ))}
      <TaskCenterDecisionMore
        hasMore={hasMore}
        loading={loading}
        onMore={onMore}
        shown={handled.length}
        total={total}
      />
    </DecisionDisclosure>
  );
}
