import {
  IconCheck,
  IconClockHour4,
  IconCreditCard,
  IconDeviceDesktop,
  IconPlugConnected,
  IconRobot,
  IconSend2,
  IconShieldCheck,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { DecisionDetails } from "@/components/approvals/decision-details";
import { ContinuationStatus } from "@/components/chat/continuation-status";
import {
  DecisionCard,
  DecisionInsetSlot,
  type DecisionTone,
} from "@/components/chat/decision-card";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useExternalConnection, useWindowEvent } from "@/hooks";
import { continuationError } from "@/lib/chat/continuation";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  assignToolCallRequests,
  resolveToolCallBinding,
  useToolCallBindings,
} from "@/lib/chat/tool-call-binding";
import {
  confirmKeys,
  decideConfirmation,
  retryConfirmation,
  setConfirmPref,
  useThreadConfirmations,
} from "@/lib/confirmations";
import { isChatRunning } from "@/lib/conversations/computer-activity";
import { workerKeys } from "@/lib/conversations/workers";
import { t, useT } from "@/lib/i18n";
import { formatUserError } from "@/lib/user-error";
import {
  CONFIRM_CATEGORY_INFO,
  CONFIRM_RESUME_MARKER,
  type ConfirmCategory,
  type ConfirmDetail,
  type ConfirmRequestView,
  type ConfirmStatus,
  type ContinuationView,
} from "../../../../shared/confirmations";

/**
 * 聊天里的确认卡片（收编至唯一 `DecisionCard` 原语）：
 * - 待确认态：单层 `16px` `data-surface="bubble"`、`min(100%, 560px)`，永不自动折叠，
 *   支持顶部多后台并行无彩条来源归属标头 `.decision-origin-row`；
 * - 已决定态：原地收起为显著更轻的单行 `data-surface="inset"`（`12px`）摘要。
 */
// Bot management is an upstream approval, not a server confirmation preference.
type CardCategory = ConfirmCategory | "bot";
const ICON: Record<CardCategory, typeof IconSend2> = {
  bot: IconRobot,
  message: IconSend2,
  delete: IconTrash,
  purchase: IconCreditCard,
  device: IconDeviceDesktop,
  admin: IconPlugConnected,
};

function decidedText(status: Exclude<ConfirmStatus, "pending">): string {
  switch (status) {
    case "approved":
      return t("confirm.approved");
    case "denied":
      return t("confirm.denied");
    case "expired":
      return t("confirm.expired");
    case "cancelled":
      return t("confirm.cancelled");
  }
}

function categoryLabel(category: CardCategory): string {
  if (category === "bot") return t("confirm.manageBot");
  switch (category) {
    case "message":
      return t("confirm.category.message");
    case "delete":
      return t("confirm.category.delete");
    case "purchase":
      return t("confirm.category.purchase");
    case "device":
      return t("confirm.category.device");
    case "admin":
      return t("confirm.category.admin");
  }
}

export type ConfirmCardModel = {
  category: CardCategory;
  /** 卡片顶上那行小字，默认「需要你确认 · 类别」。 */
  eyebrow?: string;
  title: string;
  target?: string | null;
  details?: ConfirmDetail[];
  status: ConfirmStatus;
  /** 决定后那一行的补充（「在电脑上决定」「按偏好直接执行」）。 */
  decidedNote?: string | null;
  continuation?: ContinuationView;
  /** 多后台并行来源归属标头（可选）。 */
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
};

function iconToneFor(
  category: CardCategory,
  status: ConfirmStatus,
): DecisionTone {
  if (status === "approved") return "success";
  if (status === "denied" || status === "cancelled") return "default";
  if (status === "expired") return "warn";
  if (category === "delete") return "danger";
  if (category === "purchase") return "warn";
  return "accent";
}

export function ConfirmCardView({
  model,
  onApprove,
  onAllowSession,
  onDeny,
  onAlways,
  onAllowAlways,
  onRetry,
  approveLabel = t("confirm.approve"),
  sessionLabel = t("confirm.allowSession"),
  denyLabel = t("confirm.cancel"),
  alwaysLabel,
  scopeHint,
  actionBusy = false,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
  fullWidth = false,
  testId = "confirm-card",
}: {
  model: ConfirmCardModel;
  onApprove?: () => Promise<unknown>;
  /** 仅在当前对话内允许同类操作（非锁定类别可用）。 */
  onAllowSession?: () => unknown;
  onDeny?: () => Promise<unknown>;
  /** 「以后这类直接做」：改偏好再确认。付款没有这个。 */
  onAlways?: () => Promise<unknown>;
  /** 按当前作用域记住本次授权（非锁定类别可用，与 onAlways 向后兼容）。 */
  onAllowAlways?: () => unknown;
  onRetry?: () => Promise<unknown>;
  approveLabel?: string;
  sessionLabel?: string;
  denyLabel?: string;
  alwaysLabel?: string;
  scopeHint?: string;
  actionBusy?: boolean;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
  fullWidth?: boolean;
  testId?: string;
}) {
  useT();
  const decidingRef = useRef(false);
  const runExclusive = async (handler?: () => unknown) => {
    if (!handler || decidingRef.current || actionBusy) return;
    decidingRef.current = true;
    try {
      return await handler();
    } finally {
      decidingRef.current = false;
    }
  };
  const alwaysAction = onAllowAlways ?? onAlways;
  const resolvedAlwaysLabel =
    alwaysLabel ??
    (onAllowAlways ? t("confirm.alwaysScope") : t("confirm.alwaysFuture"));
  const approve = useAsyncAction(() => runExclusive(onApprove), {
    errorToast: (error) => formatUserError(error, t("confirm.approveFailed")),
  });
  const session = useAsyncAction(() => runExclusive(onAllowSession), {
    errorToast: (error) => formatUserError(error, t("confirm.sessionFailed")),
  });
  const deny = useAsyncAction(() => runExclusive(onDeny), {
    errorToast: (error) => formatUserError(error, t("confirm.denyFailed")),
  });
  const always = useAsyncAction(() => runExclusive(alwaysAction), {
    errorToast: (error) => formatUserError(error, t("confirm.prefFailed")),
  });
  const pending = model.status === "pending";
  const busy =
    actionBusy ||
    approve.state === "pending" ||
    session.state === "pending" ||
    deny.state === "pending" ||
    always.state === "pending";
  const Icon = ICON[model.category] ?? IconShieldCheck;
  const info =
    model.category === "bot"
      ? { label: t("confirm.manageBot"), locked: false }
      : (CONFIRM_CATEGORY_INFO[model.category] ?? {
          label: t("confirm.sensitive"),
          locked: false,
        });
  const details = Array.isArray(model.details) ? model.details : [];
  const failure = continuationError(model.continuation);
  const trimmedScopeHint = scopeHint?.trim();
  const resolvedOriginTask = originTaskTitle ?? model.originTaskTitle;
  const resolvedReplyExcerpt = replyToExcerpt ?? model.replyToExcerpt;
  const resolvedReplyId = replyToMessageId ?? model.replyToMessageId;

  const statusIcon = pending ? (
    <Icon className="size-[18px]" />
  ) : model.status === "approved" ? (
    <IconCheck className="size-4" stroke={2.4} />
  ) : model.status === "expired" ? (
    <IconClockHour4 className="size-4" />
  ) : (
    <IconX className="size-4" />
  );

  const settledStatusText = pending
    ? ""
    : decidedText(model.status as Exclude<ConfirmStatus, "pending">);

  const settledTrailing =
    !pending && model.continuation ? (
      <ContinuationStatus onRetry={onRetry} value={model.continuation} />
    ) : !pending && model.decidedNote ? (
      <span className="cf-note text-xs text-[var(--ink-4)]">
        {model.decidedNote}
      </span>
    ) : null;

  return (
    <DecisionCard
      actions={
        pending ? (
          <>
            <Button
              data-testid="confirm-approve"
              disabled={busy && approve.state !== "pending"}
              feedback={{
                pending: t("confirm.approving"),
                success: t("confirm.approveSuccess"),
                error: t("confirm.approveError"),
              }}
              onClick={() => void approve.run()}
              size="sm"
              state={approve.state}
              variant={model.category === "delete" ? "destructive" : "default"}
            >
              {approveLabel}
            </Button>
            {onAllowSession && !info.locked ? (
              <Button
                data-testid="confirm-allow-session"
                disabled={busy && session.state !== "pending"}
                feedback={{
                  pending: t("confirm.authorizing"),
                  success: t("confirm.authorized"),
                  error: t("confirm.authorizeFailed"),
                }}
                onClick={() => void session.run()}
                size="sm"
                state={session.state}
                variant="outline"
              >
                {sessionLabel}
              </Button>
            ) : null}
            <Button
              data-testid="confirm-deny"
              disabled={busy && deny.state !== "pending"}
              feedback="cancel"
              onClick={() => void deny.run()}
              size="sm"
              state={deny.state}
              variant="outline"
            >
              {denyLabel}
            </Button>
            {alwaysAction && !info.locked ? (
              <Button
                className="cf-always"
                data-testid="confirm-always"
                disabled={busy}
                onClick={() => void always.run()}
                size="sm"
                state={always.state}
                variant="ghost"
              >
                {always.state === "pending"
                  ? t("confirm.saving")
                  : resolvedAlwaysLabel}
              </Button>
            ) : info.locked ? (
              <span className="cf-lock inline-flex items-center gap-1 text-xs text-[var(--ink-4)]">
                <IconShieldCheck
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                />
                {t("confirm.alwaysAsk", { label: info.label })}
              </span>
            ) : null}
          </>
        ) : undefined
      }
      ariaLabel={`${pending ? t("confirm.needsYou") : settledStatusText}：${model.title}`}
      category={model.category}
      className="cf-card"
      eyebrow={
        pending ? (
          <span role={failure ? "status" : undefined}>
            {model.eyebrow ?? t("confirm.needsYouWith", { label: info.label })}
          </span>
        ) : undefined
      }
      footerNote={
        pending && trimmedScopeHint && !info.locked ? (
          <p
            className="text-xs leading-relaxed text-[var(--ink-3)]"
            data-testid="confirm-scope-hint"
          >
            {trimmedScopeHint}
          </p>
        ) : null
      }
      fullWidth={fullWidth}
      icon={statusIcon}
      originTaskTitle={resolvedOriginTask}
      replyToExcerpt={resolvedReplyExcerpt}
      replyToMessageId={resolvedReplyId}
      settled={!pending}
      settledSummary={
        !pending ? `${settledStatusText} · ${failure ?? info.label}` : undefined
      }
      state={model.status}
      subtitle={model.target || undefined}
      testId={testId}
      title={model.title}
      tone={iconToneFor(model.category, model.status)}
      trailing={settledTrailing}
    >
      {pending && details.length > 0 ? (
        <DecisionInsetSlot>
          <DecisionDetails details={details} />
        </DecisionInsetSlot>
      ) : null}
    </DecisionCard>
  );
}

function viaNote(request: ConfirmRequestView) {
  if (request.status !== "approved" && request.status !== "denied") return null;
  if (request.decidedVia === "device") return t("confirm.decidedOnDevice");
  return null;
}

/** 确认请求上的可选多后台并行来源归属元数据（由服务端确认读取模型透传）。 */
type ConfirmOriginFields = {
  originTaskId?: string | null;
  originTaskTitle?: string | null;
  replyToMessageId?: string | null;
  replyToExcerpt?: string | null;
};

/** 一张服务器上的确认卡片（按 id 决定，决定后刷新这段对话的卡片列表）。 */
export function ConfirmRequestCard({
  request,
  threadId,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
}: {
  request: ConfirmRequestView & ConfirmOriginFields;
  threadId: string | null;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
}) {
  useT();
  const resolvedOriginTaskTitle =
    originTaskTitle ?? request.originTaskTitle ?? null;
  const resolvedReplyToExcerpt =
    replyToExcerpt ?? request.replyToExcerpt ?? null;
  const resolvedReplyToMessageId =
    replyToMessageId ?? request.replyToMessageId ?? null;
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all([
      threadId
        ? queryClient.invalidateQueries({
            queryKey: confirmKeys.thread(threadId),
          })
        : null,
      queryClient.invalidateQueries({ queryKey: confirmKeys.recent }),
      queryClient.invalidateQueries({ queryKey: confirmKeys.pages }),
      queryClient.invalidateQueries({ queryKey: workerKeys.owner }),
    ]);
  const decide = async (decision: "approve" | "deny") => {
    const updated = await decideConfirmation(request.id, decision);
    if (threadId) {
      queryClient.setQueryData<ConfirmRequestView[]>(
        confirmKeys.thread(threadId),
        (list) =>
          list?.map((item) => (item.id === updated.id ? updated : item)),
      );
    }
    await refresh();
  };
  const retry = async () => {
    try {
      const updated = await retryConfirmation(request.id);
      if (threadId) {
        queryClient.setQueryData<ConfirmRequestView[]>(
          confirmKeys.thread(threadId),
          (list) =>
            list?.map((item) => (item.id === updated.id ? updated : item)),
        );
      }
    } finally {
      await refresh();
    }
  };
  return (
    <ConfirmCardView
      model={{
        category: request.category,
        title: request.title,
        target: request.target,
        details: request.details,
        status: request.status,
        decidedNote: viaNote(request),
        continuation: request.continuation,
        originTaskTitle: resolvedOriginTaskTitle,
        replyToExcerpt: resolvedReplyToExcerpt,
        replyToMessageId: resolvedReplyToMessageId,
      }}
      onAlways={async () => {
        await setConfirmPref(
          request.category,
          "auto",
          t("confirm.alwaysChosenNote"),
        );
        await decide("approve");
        toast.success(
          t("confirm.alwaysSaved", {
            label: categoryLabel(request.category),
          }),
        );
      }}
      onApprove={() => decide("approve")}
      onDeny={() => decide("deny")}
      onRetry={request.continuation?.retryable ? retry : undefined}
      originTaskTitle={resolvedOriginTaskTitle}
      replyToExcerpt={resolvedReplyToExcerpt}
      replyToMessageId={resolvedReplyToMessageId}
    />
  );
}

/** 聊天正在跑一轮（turn-compaction 广播 chisabot-chat-running）。 */
function useChatRunning() {
  const [running, setRunning] = useState(() => isChatRunning());
  useWindowEvent("chisabot-chat-running", (event) =>
    setRunning(Boolean((event as CustomEvent<boolean>).detail)),
  );
  return running;
}

/** 一个工具调用下面的确认卡片。 */
export function ToolCallConfirmCards({
  toolCallId,
  callKey,
  toolName,
  answered,
  recent,
}: {
  toolCallId: string;
  /** 这一行工具调用的唯一行身份（重复 call id 时是 `call_0#2` 这类位置键）。 */
  callKey?: string;
  toolName?: string;
  answered: boolean;
  recent: boolean;
}) {
  const bindings = useToolCallBindings();
  const { binding, candidates } = useMemo(
    () =>
      resolveToolCallBinding(bindings, {
        ...(callKey ? { callKey } : {}),
        callId: toolCallId,
        ...(toolName ? { toolName } : {}),
        hasResult: answered,
      }),
    [bindings, callKey, toolCallId, toolName, answered],
  );
  const chat = useConversationScope();
  const threadId = chat?.threadId ?? null;
  const running = useChatRunning();
  const open = (running || recent) && !answered;
  const list = useThreadConfirmations(threadId, open);
  const queryClient = useQueryClient();
  useExternalConnection(
    !running && recent && threadId
      ? `${threadId}\0${binding?.key ?? toolCallId}`
      : null,
    () => {
      if (threadId) {
        void queryClient.invalidateQueries({
          queryKey: confirmKeys.thread(threadId),
        });
      }
    },
  );
  const assigned = useMemo(() => {
    if (!binding) return new Set<string>();
    const requests = (list.data ?? [])
      .filter((request) => Boolean(request.toolCallId))
      .map((request) => ({
        id: request.id,
        toolCallId: request.toolCallId ?? "",
        toolName: request.tool,
        status: request.status,
        createdAt: request.createdAt,
      }));
    const matched =
      assignToolCallRequests(candidates, requests).byCallKey.get(binding.key) ??
      [];
    return new Set(matched.map((request) => request.id));
  }, [binding, candidates, list.data]);
  const cards = (list.data ?? [])
    .filter((request) => request.toolCallId && assigned.has(request.id))
    .reverse();
  if (!cards.length) return null;
  return (
    <div className="cf-stack flex flex-col gap-2">
      {cards.map((request) => (
        <ConfirmRequestCard
          key={request.id}
          request={request}
          threadId={threadId}
        />
      ))}
    </div>
  );
}

export function looseConfirmations(
  list: readonly ConfirmRequestView[],
  seen: ReadonlySet<string>,
  resumed: ReadonlySet<string>,
): ConfirmRequestView[] {
  return list
    .filter(
      (request) =>
        !request.toolCallId &&
        ((request.continuation && request.continuation.state !== "completed") ||
          (!resumed.has(request.id) &&
            (request.status === "pending" || seen.has(request.id)))),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const RESUME_ID = /^⟦chisabot:confirm:([^⟧]+)⟧/;
/** 「用户确认了」那条消息里的卡片 id。 */
export const confirmResumeId = (text: string): string | null =>
  RESUME_ID.exec(text)?.[1] ?? null;

export function LooseConfirmCards({
  resumed,
  version,
}: {
  resumed: ReadonlySet<string>;
  version: number;
}) {
  const chat = useConversationScope();
  const threadId = chat?.threadId ?? null;
  const list = useThreadConfirmations(threadId, false);
  const queryClient = useQueryClient();
  useExternalConnection(
    threadId && version > 0 ? `${threadId}\0${version}` : null,
    () => {
      if (threadId) {
        void queryClient.invalidateQueries({
          queryKey: confirmKeys.thread(threadId),
        });
      }
    },
  );
  const seen = useRef<Set<string>>(new Set());
  for (const request of list.data ?? []) {
    if (request.status === "pending" && !request.toolCallId) {
      seen.current.add(request.id);
    }
  }
  const cards = looseConfirmations(list.data ?? [], seen.current, resumed);
  if (!cards.length) return null;
  return (
    <div
      className="cf-stack cf-loose flex flex-col gap-2"
      data-testid="loose-confirm-cards"
    >
      {cards.map((request) => (
        <ConfirmRequestCard
          key={request.id}
          request={request}
          threadId={threadId}
        />
      ))}
    </div>
  );
}

/** 后来才确认、服务器叫机器人接着做的那条消息：一行小字，不是用户气泡。 */
export function ConfirmResumeRow({ text }: { text: string }): ReactNode {
  useT();
  const title = /用户确认了「([^」]*)」/.exec(text)?.[1] ?? "";
  return (
    <div className="cf-resume" data-testid="confirm-resume-row">
      <IconCheck aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {title ? t("confirm.resumeWithTitle", { title }) : t("confirm.resume")}
      </span>
    </div>
  );
}
export const isConfirmResume = (text: string) =>
  text.startsWith(CONFIRM_RESUME_MARKER);
