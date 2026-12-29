import {
  IconChecks,
  IconChevronRight,
  IconHelpCircle,
  IconShieldCheck,
} from "@tabler/icons-react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { ConfirmRow } from "@/components/approvals/confirm-row";
import { ConfirmationPages } from "@/components/approvals/confirmation-pages";
import { DecisionDetails } from "@/components/approvals/decision-details";
import {
  TaskCenterDecisionCard,
  TaskCenterDecisionHistory,
  TaskCenterDecisionMore,
} from "@/components/approvals/task-center-decisions";
import { StructuredQuestionBody } from "@/components/approvals/user-form-fields";
import {
  DecisionCard,
  DecisionInsetSlot,
} from "@/components/chat/decision-card";
import {
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { confirmDialog } from "@/components/ui/confirm";
import { Separator } from "@/components/ui/separator";
import { EmptyState, ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalDecision,
  type ApprovalInboxData,
  answerPersonQuestion,
  approvalInboxOptions,
  approvalReview,
  bulkDecideApprovals,
  decideApproval,
  dismissPersonQuestion,
  questionAnswerErrorMessage,
} from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import {
  bulkDecideConfirmations,
  confirmKeys,
  useConfirmationPage,
} from "@/lib/confirmations";
import { ensureThreadUnpaused } from "@/lib/conversations/thread-inbox";
import { agoText } from "@/lib/im";
import { decisionListOptions, taskCenterKeys } from "@/lib/task-center-api";
import { formatUserError } from "@/lib/user-error";
import { CONFIRM_CATEGORY_INFO } from "../../../../shared/confirmations";

const APPROVAL_PAGE_SIZE = 50;

/**
 * 「待处理」（`/approvals`）：
 * 统一汇聚聊天确认卡片、上游审批请求、机器人提问与任务中心待确认决定，并在页底提供折叠的历史决定记录。
 */
export function PendingInbox() {
  const cache = useQueryClient();
  const upstream = useQuery(approvalInboxOptions());
  const pages = useConfirmationPage("actionable");
  const recent = pages.query;
  const taskDecisions = useInfiniteQuery(decisionListOptions("pending", true));
  const resolvedDecisions = useInfiniteQuery(
    decisionListOptions("resolved", true),
  );
  const bots = useQuery(agentListQueryOptions());
  const botName = useMemo(() => {
    const names = new Map((bots.data ?? []).map((bot) => [bot.id, bot.name]));
    return (id: string) => names.get(id) ?? "助手";
  }, [bots.data]);
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ queryKey: ["approvals"] }),
      cache.invalidateQueries({ queryKey: confirmKeys.all }),
      cache.invalidateQueries({ queryKey: botLifecycleKeys.all }),
      cache.invalidateQueries({ queryKey: taskCenterKeys.all }),
    ]);

  const confirms = recent.data?.requests ?? [];
  const allRequests = (upstream.data?.requests ?? []).filter((request) => request.status === "pending");
  const [pageIndex, setPageIndex] = useState(0);
  const approvalList = useRef<HTMLElement>(null);
  const currentPage = Math.max(0, Math.min(pageIndex, Math.ceil(allRequests.length / APPROVAL_PAGE_SIZE) - 1));
  const offset = currentPage * APPROVAL_PAGE_SIZE;
  const requests = allRequests.slice(offset, offset + APPROVAL_PAGE_SIZE);
  const questions = upstream.data?.questions ?? [];
  const eligibleConfirmIds = useMemo(
    () =>
      confirms
        .filter(
          (request) =>
            request.status === "pending" &&
            !CONFIRM_CATEGORY_INFO[request.category]?.locked,
        )
        .map((request) => request.id),
    [confirms],
  );
  const eligibleRequestIds = useMemo(
    () =>
      requests
        .filter((request) => approvalReview(request).batchEligible)
        .map((request) => request.id),
    [requests],
  );
  const [rawSelectedConfirmIds, setRawSelectedConfirmIds] = useState<
    Set<string>
  >(() => new Set());
  const [rawSelectedApprovalIds, setRawSelectedApprovalIds] = useState<
    Set<string>
  >(() => new Set());
  const selectedConfirmIds = useMemo(() => {
    const eligibleSet = new Set(eligibleConfirmIds);
    const next = new Set<string>();
    for (const id of rawSelectedConfirmIds) {
      if (eligibleSet.has(id)) next.add(id);
    }
    return next;
  }, [eligibleConfirmIds, rawSelectedConfirmIds]);
  const selectedApprovalIds = useMemo(() => {
    const eligibleSet = new Set(eligibleRequestIds);
    const next = new Set<string>();
    for (const id of rawSelectedApprovalIds) {
      if (eligibleSet.has(id)) next.add(id);
    }
    return next;
  }, [eligibleRequestIds, rawSelectedApprovalIds]);
  const selectedCount = selectedConfirmIds.size + selectedApprovalIds.size;
  const sessionAllowed = selectedApprovalIds.size > 0 &&
    requests.every((request) => !selectedApprovalIds.has(request.id) || approvalReview(request).canAllowSession);
  const allConfirmsSelected =
    eligibleConfirmIds.length > 0 &&
    eligibleConfirmIds.every((id) => selectedConfirmIds.has(id));
  const allRequestsSelected =
    eligibleRequestIds.length > 0 &&
    eligibleRequestIds.every((id) => selectedApprovalIds.has(id));
  const toggleConfirmSelection = (id: string, checked: boolean) => {
    setRawSelectedConfirmIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const toggleApprovalSelection = (id: string, checked: boolean) => {
    setRawSelectedApprovalIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const toggleSelectAllConfirms = (checked: boolean) => {
    setRawSelectedConfirmIds(
      checked ? new Set(eligibleConfirmIds) : new Set(),
    );
  };
  const toggleSelectAllRequests = (checked: boolean) => {
    setRawSelectedApprovalIds(
      checked ? new Set(eligibleRequestIds) : new Set(),
    );
  };
  const clearSelection = () => {
    setRawSelectedConfirmIds(new Set());
    setRawSelectedApprovalIds(new Set());
  };
  const changePage = async (index: number) => {
    setRawSelectedApprovalIds(new Set());
    setPageIndex(index);
    requestAnimationFrame(() => {
      approvalList.current?.focus({ preventScroll: true });
      approvalList.current?.scrollIntoView({ block: "start" });
    });
  };
  const bulkAction = useAsyncAction(
    async (mode: "approve" | "allow_session" | "deny") => {
      const confirmIds = [...selectedConfirmIds];
      const approvalIds = [...selectedApprovalIds];
      if (confirmIds.length === 0 && approvalIds.length === 0) return;
      const tasks: Promise<{
        kind: "confirm" | "approval";
        results: { id: string; ok: boolean; error?: string }[];
        succeeded: number;
        failed: number;
      }>[] = [];
      const taskMeta: { kind: "confirm" | "approval"; count: number }[] = [];
      if (confirmIds.length > 0) {
        const confirmDecision = mode === "deny" ? "deny" : "approve";
        taskMeta.push({ kind: "confirm", count: confirmIds.length });
        tasks.push(
          bulkDecideConfirmations(confirmIds, confirmDecision).then((res) => ({
            kind: "confirm" as const,
            ...res,
          })),
        );
      }
      if (approvalIds.length > 0) {
        const approvalDecision =
          mode === "deny"
            ? "deny"
            : mode === "allow_session"
              ? "allow_session"
              : "allow_once";
        taskMeta.push({ kind: "approval", count: approvalIds.length });
        tasks.push(
          bulkDecideApprovals(approvalIds, approvalDecision).then((res) => ({
            kind: "approval" as const,
            ...res,
          })),
        );
      }
      const settled = await Promise.allSettled(tasks);
      let succeeded = 0;
      let failed = 0;
      const failedErrors: string[] = [];
      const resolvedConfirmIds = new Set<string>();
      const resolvedApprovalIds = new Set<string>();
      for (let i = 0; i < settled.length; i += 1) {
        const outcome = settled[i];
        const meta = taskMeta[i];
        if (!outcome || !meta) continue;
        if (outcome.status === "rejected") {
          failed += meta.count;
          failedErrors.push(
            formatUserError(outcome.reason, "部分批量审批未能完成"),
          );
          continue;
        }
        const batch = outcome.value;
        succeeded += batch.succeeded;
        failed += batch.failed;
        for (const item of batch.results) {
          if (item.ok) {
            if (batch.kind === "confirm") resolvedConfirmIds.add(item.id);
            else resolvedApprovalIds.add(item.id);
          } else if (item.error) {
            failedErrors.push(item.error);
          }
        }
      }
      if (resolvedConfirmIds.size > 0) {
        setRawSelectedConfirmIds((prev) => {
          const next = new Set(prev);
          for (const id of resolvedConfirmIds) next.delete(id);
          return next;
        });
      }
      if (resolvedApprovalIds.size > 0) {
        setRawSelectedApprovalIds((prev) => {
          const next = new Set(prev);
          for (const id of resolvedApprovalIds) next.delete(id);
          return next;
        });
      }
      await refresh();
      if (failed === 0 && succeeded > 0) {
        const label =
          mode === "deny"
            ? `已批量拒绝 ${succeeded} 项`
            : mode === "allow_session"
              ? confirmIds.length
                ? `已允许 ${approvalIds.length} 项用于本次对话，另确认 ${confirmIds.length} 项一次性操作`
                : `已按本次对话允许 ${succeeded} 项`
              : `已批量允许 ${succeeded} 项`;
        toast.success(label);
      } else if (failed > 0) {
        const detail = failedErrors[0] ? `：${failedErrors[0]}` : "";
        toast.error(
          succeeded > 0
            ? `已处理 ${succeeded} 项，另有 ${failed} 项未通过${detail}`
            : `${failed} 项未能处理${detail}`,
        );
      }
    },
    {
      errorToast: (error) =>
        formatUserError(error, "批量审批未能完成，请刷新后重试。"),
    },
  );
  const pendingDecisions = [
    ...new Map(
      taskDecisions.data?.pages
        .flatMap((page) => page.outbox)
        .map((item) => [item.id, item]),
    ).values(),
  ];
  const handledDecisions = [
    ...new Map(
      resolvedDecisions.data?.pages
        .flatMap((page) => page.outbox)
        .map((item) => [item.id, item]),
    ).values(),
  ];
  const taskDecisionsFailed =
    taskDecisions.isError ||
    (!taskDecisions.data && taskDecisions.errorUpdateCount > 0);
  const loading =
    recent.isPending ||
    upstream.isPending ||
    (taskDecisions.isPending && !taskDecisionsFailed);
  const failed = recent.error || upstream.error;
  const total =
    confirms.length +
    allRequests.length +
    questions.length +
    pendingDecisions.length;
  const reload = useAsyncAction(
    async () => {
      await Promise.all([
        recent.refetch({ throwOnError: true }),
        upstream.refetch({ throwOnError: true }),
        taskDecisions.refetch({ throwOnError: true }),
      ]);
    },
    {
      errorToast: (error) =>
        formatUserError(error, "刷新待处理列表失败，请稍后重试。"),
    },
  );
  const reloadDecisions = useAsyncAction(
    async () => {
      await taskDecisions.refetch({ throwOnError: true });
    },
    {
      errorToast: (error) =>
        formatUserError(error, "刷新任务决策失败，请稍后重试。"),
    },
  );

  return (
    <div
      className={
        selectedCount > 0
          ? "pending-inbox space-y-6 pb-20"
          : "pending-inbox space-y-6"
      }
      data-testid="pending-inbox"
    >
      {loading ? (
        <PageSkeleton rows={2} />
      ) : failed ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              feedback="refresh"
              onClick={() => void reload.run()}
              size="sm"
              state={reload.state}
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description="刷新一下再试；聊天里的确认卡片不受影响。"
          detail={(recent.error ?? upstream.error)?.message}
          title="待处理的事暂时读不到"
        />
      ) : total === 0 && !taskDecisionsFailed && !pages.previous ? (
        <EmptyState
          description="机器人需要你批准操作或做决定时，请求会出现在这里。"
          icon={<IconChecks className="size-6" />}
          title="没有等你处理的事"
        />
      ) : (
        <>
          {confirms.length || pages.previous ? (
            <PageSection
              action={
                eligibleConfirmIds.length > 0 ? (
                  <div className="inline-flex select-none items-center gap-2 text-xs font-medium text-[var(--ink-3)] hover:text-[var(--ink-1)]">
                    <Checkbox
                      aria-label="全选待跟进的确认"
                      checked={allConfirmsSelected}
                      data-testid="select-all-confirms"
                      id="select-all-confirms"
                      onCheckedChange={(checked) =>
                        toggleSelectAllConfirms(Boolean(checked))
                      }
                    />
                    <label
                      className="cursor-pointer"
                      htmlFor="select-all-confirms"
                    >
                      {"全选"}
                    </label>
                  </div>
                ) : null
              }
              title={pages.next || pages.previous ? "待跟进的确认" : `待跟进的确认 · ${confirms.length}`}
            >
              <PageRows>
                {confirms.map((request, index) => (
                  <div key={request.id}>
                    {index > 0 ? <Separator /> : null}
                    <ConfirmRow
                      botName={botName(request.agentId)}
                      onDecided={refresh}
                      onSelectedChange={(checked) =>
                        toggleConfirmSelection(request.id, checked)
                      }
                      request={request}
                      selectable
                      selected={selectedConfirmIds.has(request.id)}
                    />
                  </div>
                ))}
              </PageRows>
              {!confirms.length && pages.previous ? (
                <p role="status" className="text-sm text-muted-foreground">本页已处理完，可以返回上一页。</p>
              ) : null}
              <ConfirmationPages {...pages} />
            </PageSection>
          ) : null}
          {requests.length ? (
            <PageSection
              action={
                eligibleRequestIds.length > 0 ? (
                  <div className="inline-flex select-none items-center gap-2 text-xs font-medium text-[var(--ink-3)] hover:text-[var(--ink-1)]">
                    <Checkbox
                      aria-label="全选要你处理"
                      checked={allRequestsSelected}
                      data-testid="select-all-approvals"
                      id="select-all-approvals"
                      onCheckedChange={(checked) =>
                        toggleSelectAllRequests(Boolean(checked))
                      }
                    />
                    <label
                      className="cursor-pointer"
                      htmlFor="select-all-approvals"
                    >
                      {"全选"}
                    </label>
                  </div>
                ) : null
              }
              title={`要你处理 · ${allRequests.length}`}
            >
              <section
                aria-label={`待处理审批，第 ${currentPage + 1} 页，共 ${allRequests.length} 项`}
                className="scroll-mt-16 space-y-3"
                ref={approvalList}
                tabIndex={-1}
              >
                {requests.map((request) => (
                  <HandOffCard
                    botName={botName(request.action.botId)}
                    key={request.id}
                    onDone={refresh}
                    onSelectedChange={(checked) =>
                      toggleApprovalSelection(request.id, checked)
                    }
                    request={request}
                    selected={selectedApprovalIds.has(request.id)}
                  />
                ))}
              </section>
              <ConfirmationPages
                pageNumber={currentPage + 1}
                previous={currentPage ? () => changePage(currentPage - 1) : undefined}
                next={offset + requests.length < allRequests.length ? () => changePage(currentPage + 1) : undefined}
              />
            </PageSection>
          ) : null}
          {questions.length ? (
            <PageSection title={`在等你回答 · ${questions.length}`}>
              <div className="space-y-3">
                {questions.map((question) => (
                  <QuestionCard
                    botName={botName(question.botId)}
                    key={question.id}
                    onDone={refresh}
                    question={question}
                  />
                ))}
              </div>
            </PageSection>
          ) : null}
          {pendingDecisions.length || taskDecisionsFailed ? (
            <PageSection
              title={
                pendingDecisions.length
                  ? `任务中心待确认 · ${pendingDecisions.length}`
                  : "任务中心待确认"
              }
            >
              {taskDecisionsFailed ? (
                <ErrorCard
                  action={
                    <Button
                      className="mt-2"
                      feedback="refresh"
                      onClick={() => void reloadDecisions.run()}
                      size="sm"
                      state={reloadDecisions.state}
                      variant="outline"
                    >
                      {"重试"}
                    </Button>
                  }
                  description="任务中心的待确认决定暂时无法读取。"
                  detail={taskDecisions.error?.message}
                  title="任务中心决定加载失败"
                />
              ) : null}
              {pendingDecisions.length ? (
                <div className="tc-decisions">
                  {pendingDecisions.map((decision) => (
                    <TaskCenterDecisionCard
                      decision={decision}
                      key={decision.id}
                      onChanged={() => void refresh()}
                    />
                  ))}
                </div>
              ) : null}
              {taskDecisions.data ? (
                <TaskCenterDecisionMore
                  hasMore={taskDecisions.hasNextPage}
                  loading={taskDecisions.isFetchingNextPage}
                  onMore={() => void taskDecisions.fetchNextPage()}
                  shown={pendingDecisions.length}
                  total={taskDecisions.data.pages[0]?.total ?? 0}
                />
              ) : null}
            </PageSection>
          ) : null}
        </>
      )}
      <TaskCenterDecisionHistory
        handled={handledDecisions}
        hasMore={resolvedDecisions.hasNextPage}
        loading={resolvedDecisions.isFetchingNextPage}
        onMore={() => void resolvedDecisions.fetchNextPage()}
        total={resolvedDecisions.data?.pages[0]?.total ?? 0}
      />
      <Link className="pending-prefs-link" to="/settings/approvals">
        <span>
          <span className="pending-prefs-t">{"哪些事先问我"}</span>
          <span className="pending-prefs-s">
            {
              "设置 → 权限与审批：按类别选「先问我 / 直接做」，或用自己的话写规则"
            }
          </span>
        </span>
        <IconChevronRight aria-hidden="true" className="size-4 shrink-0" />
      </Link>
      {selectedCount > 0 ? (
        <section
          aria-label="批量审批操作栏"
          className="pending-bulk-bar"
          data-surface="elevated"
          data-testid="bulk-action-bar"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink-1)]">
            <span
              aria-hidden="true"
              className="size-2 rounded-full bg-primary"
            />
            <span data-testid="bulk-selected-count">{`已选 ${selectedCount} 项`}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="bulk-approve-btn"
              disabled={bulkAction.state === "pending"}
              onClick={() => void bulkAction.run("approve")}
              size="sm"
            >
              {"批量允许"}
            </Button>
            {sessionAllowed ? (
              <Button
                data-testid="bulk-session-btn"
                disabled={bulkAction.state === "pending"}
                onClick={() => void bulkAction.run("allow_session")}
                size="sm"
                variant="outline"
              >
                {selectedConfirmIds.size ? "审批按本次对话，其他仅一次" : "本次对话允许"}
              </Button>
            ) : null}
            <Button
              data-testid="bulk-deny-btn"
              disabled={bulkAction.state === "pending"}
              onClick={() => void bulkAction.run("deny")}
              size="sm"
              variant="outline"
            >
              {"批量拒绝"}
            </Button>
            <Button
              data-testid="bulk-clear-btn"
              disabled={bulkAction.state === "pending"}
              onClick={clearSelection}
              size="sm"
              variant="ghost"
            >
              {"取消选择"}
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

type PendingRequest = ApprovalInboxData["requests"][number];

/** 上游审批闸门交给你的一步：统一由 `DecisionCard` + `DecisionInsetSlot` 承载。 */
function HandOffCard({
  request,
  botName,
  onDone,
  selected = false,
  onSelectedChange,
}: {
  request: PendingRequest;
  botName: string;
  onDone: () => Promise<unknown>;
  selected?: boolean;
  onSelectedChange?: (checked: boolean) => void;
}) {
  const review = approvalReview(request);
  const { handOff, batchEligible, canAllowSession: allowSession } = review;
  const decidingRef = useRef(false);
  const decide = async (choice: ApprovalDecision) => {
    if (decidingRef.current) return;
    decidingRef.current = true;
    try {
      await decideApproval(request.id, choice);
      await onDone();
    } finally {
      decidingRef.current = false;
    }
  };
  const opts = { errorToast: (error: Error) => formatUserError(error, "决定未能保存，请刷新待处理列表。") };
  const first = useAsyncAction(
    () => decide(review.primary),
    opts,
  );
  const session = useAsyncAction(() => decide("allow_session"), opts);
  const always = useAsyncAction(() => decide("allow_always"), opts);
  const deny = useAsyncAction(() => decide("deny"), opts);
  const busy =
    first.state === "pending" ||
    session.state === "pending" ||
    always.state === "pending" ||
    deny.state === "pending";
  const { what } = review;
  const sub = agoText(request.createdAt);

  return (
    <DecisionCard
      actions={
        <>
          <Button
            disabled={busy && first.state !== "pending"}
            feedback={{
              pending: "处理中…",
              success: handOff ? "已标记完成" : "已允许",
              error: "失败",
            }}
            onClick={() => {
              if (!decidingRef.current) void first.run();
            }}
            size="sm"
            state={first.state}
          >
            {review.primaryLabel}
          </Button>
          {allowSession ? (
            <Button
              data-testid={`approval-allow-session-${request.id}`}
              disabled={busy && session.state !== "pending"}
              feedback={{
                pending: "处理中…",
                success: "已允许本次对话",
                error: "失败",
              }}
              onClick={() => {
                if (!decidingRef.current) void session.run();
              }}
              size="sm"
              state={session.state}
              variant="outline"
            >
              {"本次对话允许"}
            </Button>
          ) : null}
          <Button
            disabled={busy && deny.state !== "pending"}
            feedback="cancel"
            onClick={() => {
              if (!decidingRef.current) void deny.run();
            }}
            size="sm"
            state={deny.state}
            variant="outline"
          >
            {review.denyLabel}
          </Button>
          {review.canAllowAlways ? (
            <Button
              className="sm:ml-auto"
              disabled={busy && always.state !== "pending"}
              feedback={{ pending: "处理中…", success: "已允许", error: "失败" }}
              onClick={() => {
                if (!decidingRef.current) void always.run();
              }}
              size="sm"
              state={always.state}
              variant="ghost"
            >
              {"始终允许此范围"}
            </Button>
          ) : null}
        </>
      }
      className="pending-card"
      eyebrow={handOff ? `${botName} · 需要你亲自完成` : "等待你审批"}
      footerNote={
        review.canAllowAlways && review.scopeHint ? (
          <p
            className="text-xs leading-relaxed text-[var(--ink-3)]"
            data-testid="handoff-scope-hint"
          >
            {review.scopeHint}
          </p>
        ) : null
      }
      fullWidth
      icon={<IconShieldCheck className="size-4" />}
      leading={
        batchEligible && onSelectedChange ? (
          <Checkbox
            aria-label={`选择「${what}」`}
            checked={selected}
            data-testid={`approval-select-${request.id}`}
            onCheckedChange={(checked) => onSelectedChange(Boolean(checked))}
          />
        ) : undefined
      }
      originTaskTitle={request.originTaskTitle ?? null}
      replyToExcerpt={request.replyToExcerpt ?? null}
      replyToMessageId={request.replyToMessageId ?? null}
      subtitle={sub || undefined}
      testId="handoff-decision-card"
      title={handOff ? review.target : `${botName}想执行「${what}」`}
      tone={handOff ? "warn" : "accent"}
    >
      <DecisionInsetSlot>
        <DecisionDetails
          details={
            handOff
              ? review.details
              : [{ label: "对象", value: review.target }, ...review.details]
          }
        />
        <details className="pending-card-d text-xs">
          <summary className="cursor-pointer font-medium text-[var(--ink-3)]">
            {handOff ? `查看原始技术参数 · ${what}` : "查看原始技术参数"}
          </summary>
          <pre className="tl-inset-output mt-2 overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
            {JSON.stringify(request.action.args, null, 2)}
          </pre>
        </details>
      </DecisionInsetSlot>
    </DecisionCard>
  );
}

/** 待处理页提问卡片：接入唯一 `DecisionCard` + 共享 `StructuredQuestionBody` 内核。 */
function QuestionCard({
  question,
  botName,
  onDone,
}: {
  question: ApprovalInboxData["questions"][number];
  botName: string;
  onDone: () => Promise<unknown>;
}) {
  const send = useAsyncAction(
    async (input: { response: string; answers?: Record<string, unknown> }) => {
      try {
        await ensureThreadUnpaused(question.threadId);
        await answerPersonQuestion(question.id, input.response, input.answers);
        await onDone();
        return true as const;
      } catch (error) {
        await onDone().catch(() => undefined);
        throw error;
      }
    },
    {
      errorToast: (error) =>
        questionAnswerErrorMessage(
          error,
          formatUserError(error, "回答没发出去，请稍后重试。"),
        ),
    },
  );
  const dismiss = useAsyncAction(
    async () => {
      try {
        await dismissPersonQuestion(question.id);
        await onDone();
      } catch (error) {
        await onDone().catch(() => undefined);
        throw error;
      }
    },
    {
      errorToast: (error) =>
        questionAnswerErrorMessage(
          error,
          formatUserError(error, "这个问题没能关掉，请稍后重试。"),
        ),
    },
  );
  const serverLocked = question.answerState === "submitting";
  const busy =
    send.state === "pending" || dismiss.state === "pending" || serverLocked;
  const statusText = serverLocked
    ? "答案已提交，正在传输…"
    : send.state === "pending"
      ? "正在提交…"
      : dismiss.state === "pending"
        ? "正在关闭…"
        : null;
  const expired = Boolean(
    question.expiresAt && Date.parse(question.expiresAt) <= Date.now(),
  );

  return (
    <DecisionCard
      className="pending-card"
      eyebrow={`${botName}在等你回答`}
      footerNote={
        statusText ? (
          <p
            className="text-xs leading-relaxed text-[var(--ink-3)]"
            data-testid="question-submitting"
            role="status"
          >
            {statusText}
          </p>
        ) : undefined
      }
      fullWidth
      icon={<IconHelpCircle className="size-4" />}
      originTaskTitle={question.originTaskTitle ?? null}
      replyToExcerpt={question.replyToExcerpt ?? null}
      replyToMessageId={question.replyToMessageId ?? null}
      subtitle={question.why || undefined}
      testId="inbox-question-card"
      title={`${botName}问：${question.question}`}
      tone="accent"
      trailing={
        <Button
          disabled={busy && dismiss.state !== "pending"}
          feedback={{
            pending: "关闭中…",
            success: "已关闭",
            error: "关闭失败",
          }}
          onClick={async () => {
            const ok = await confirmDialog({
              title: "不用回答这个问题了？",
              description:
                "这条问题会被关掉，机器人不会再等它。想让它接着做，在这里回答就好。",
              confirmLabel: "关掉问题",
              destructive: true,
            });
            if (ok) void dismiss.run();
          }}
          size="sm"
          state={dismiss.state}
          variant="ghost"
        >
          {"不用回答了"}
        </Button>
      }
    >
      <DecisionInsetSlot>
        <StructuredQuestionBody
          busy={busy}
          expired={expired}
          fields={question.fields}
          key={question.id}
          onSubmitFields={(answers) => {
            if (!busy) void send.run({ response: "", answers });
          }}
          onSubmitText={async (response) => {
            if (busy) return false;
            return (await send.run({ response })) === true;
          }}
          placeholder="你的回答"
          questionText={question.question}
          sending={send.state === "pending" || serverLocked}
        />
      </DecisionInsetSlot>
    </DecisionCard>
  );
}
