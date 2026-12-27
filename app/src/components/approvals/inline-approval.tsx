import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { ConfirmCardView } from "@/components/chat/confirm-card";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { toast } from "@/components/ui/toast";
import {
  type ApprovalDecision,
  approvalInboxOptions,
  approvalReview,
  decideApproval,
} from "@/lib/approvals";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  assignToolCallRequests,
  resolveToolCallBinding,
  type ToolCallBindingRequest,
  type ToolCallCandidate,
  useToolCallBindings,
} from "@/lib/chat/tool-call-binding";
import { useKeptVisibility } from "@/lib/kept-visible";
import { DURATION_MS, usePresenceMount, useRetainedValue } from "@/lib/motion";
import { formatApprovalScopeHint } from "../../../../shared/approval-presentation";

export { formatApprovalScopeHint };

/**
 * A pending approval, drawn in the conversation where the action it holds would have been.
 *
 * The same request as the Approvals page, read from the same owner-scoped inbox, so a decision made
 * in either place is the one decision. Once decided the server runs the action exactly once and
 * continues the conversation, and this gives the line back to the tool's own renderer.
 */
export function InlineApproval({
  toolCallId,
  callKey,
  fallback,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
}: {
  toolCallId?: string;
  /** 这一行工具调用的唯一行身份（重复 call id 时是 `call_0#2` 这类位置键）。 */
  callKey?: string;
  fallback: ReactNode;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
}) {
  const cache = useQueryClient();
  const threadId = useConversationScope()?.threadId;
  const visibility = useKeptVisibility();
  const inbox = useQuery(
    approvalInboxOptions({ poll: () => visibility.get() }),
  );
  const bindings = useToolCallBindings();
  const [decidedStatus, setDecidedStatus] = useState<
    "approved" | "denied" | null
  >(null);
  const { binding, candidates } = useMemo(
    () =>
      resolveToolCallBinding(bindings, {
        ...(callKey ? { callKey } : {}),
        ...(toolCallId ? { callId: toolCallId } : {}),
      }),
    [bindings, callKey, toolCallId],
  );
  const assignedIds = useMemo(() => {
    if (!binding || !toolCallId) return new Set<string>();
    const requests: ToolCallBindingRequest[] = (inbox.data?.requests ?? [])
      .filter(
        (candidate) =>
          Boolean(candidate.action.toolCallId) &&
          (!threadId || candidate.action.threadId === threadId),
      )
      .map((candidate) => ({
        id: candidate.id,
        toolCallId: candidate.action.toolCallId ?? "",
        toolName: candidate.action.toolRef,
        args: candidate.action.args,
        status: candidate.status,
        createdAt: candidate.createdAt,
      }));
    const assigned =
      assignToolCallRequests(candidates, requests).byCallKey.get(binding.key) ??
      [];
    return new Set(assigned.map((candidate) => candidate.id));
  }, [binding, toolCallId, inbox.data?.requests, threadId, candidates]);
  const request = toolCallId
    ? (inbox.data?.requests ?? []).find(
        (candidate) =>
          assignedIds.has(candidate.id) &&
          (!threadId || candidate.action.threadId === threadId),
      )
    : undefined;
  const pending = request?.status === "pending";
  const retainedRequest = useRetainedValue(pending ? request : null);
  const cardPresence = usePresenceMount(pending, DURATION_MS.collapse);
  const decision = useMutation({
    mutationFn: (choice: ApprovalDecision) =>
      decideApproval(request?.id ?? "", choice),
    onSuccess: () => cache.invalidateQueries({ queryKey: ["approvals"] }),
    onError: (_error, choice) => {
      setDecidedStatus(null);
      toast.error("审批提交失败，已恢复待处理状态", {
        label: "重试",
        onClick: () => {
          void decide(choice).catch(() => {});
        },
      });
    },
  });

  const decide = async (choice: ApprovalDecision) => {
    if (decision.isPending) return;
    setDecidedStatus(choice === "deny" ? "denied" : "approved");
    await decision.mutateAsync(choice);
  };

  const shownRequest = pending ? request : retainedRequest;
  const showingCard = Boolean(
    shownRequest && (pending || (cardPresence.mounted && decidedStatus)),
  );
  if (!showingCard || !shownRequest) return <>{fallback}</>;
  const {
    handOff,
    payment,
    what,
    target,
    details,
    primary,
    primaryLabel,
    denyLabel,
    canAllowAlways,
    canAllowSession,
    scopeHint: reviewScopeHint,
  } = approvalReview(shownRequest);
  const tool = shownRequest.action.toolRef;
  const scopeHint = canAllowAlways ? reviewScopeHint || undefined : undefined;
  return (
    <SmoothCollapse open={pending} unmountOnExit>
      <ConfirmCardView
        actionBusy={decision.isPending}
        alwaysLabel={canAllowAlways ? "始终允许此范围" : undefined}
        approveLabel={primaryLabel}
        denyLabel={denyLabel}
        model={{
          category:
            tool === "bot/delete_bot"
              ? "delete"
              : tool.startsWith("bot/")
                ? "bot"
                : payment
                  ? "purchase"
                  : "device",
          eyebrow: handOff ? "这一步要你亲自完成" : undefined,
          title: handOff ? `请亲自完成：${what}` : `申请执行：${what}`,
          target,
          details,
          status: pending ? "pending" : (decidedStatus ?? "approved"),
        }}
        onAllowAlways={
          canAllowAlways ? () => decide("allow_always") : undefined
        }
        onAllowSession={
          canAllowSession ? () => decide("allow_session") : undefined
        }
        onApprove={() => decide(primary)}
        onDeny={() => decide("deny")}
        originTaskTitle={originTaskTitle}
        replyToExcerpt={replyToExcerpt}
        replyToMessageId={replyToMessageId}
        scopeHint={scopeHint}
        sessionLabel="本次对话允许"
        testId={pending ? "upstream-approval-card" : undefined}
      />
    </SmoothCollapse>
  );
}

/**
 * The pending approvals for a group of tool calls, for a transcript that draws those calls itself
 * rather than through each tool's renderer: the browser-activity group folds every click and field
 * into one collapsed line, so a card inside a step would never be seen. Drawn beside the group,
 * outside the fold, one card per waiting call; nothing at all when none is waiting.
 */
export function PendingApprovals({
  toolCalls,
  toolCallIds,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
}: {
  /** 该组工具调用（唯一行身份 + 原始 call id）。 */
  toolCalls?: readonly { callKey?: string; toolCallId: string }[];
  /** 兼容旧调用：只有原始 call id 时按出现次序配对。 */
  toolCallIds?: readonly string[];
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
}) {
  const threadId = useConversationScope()?.threadId;
  const visibility = useKeptVisibility();
  const inbox = useQuery(
    approvalInboxOptions({ poll: () => visibility.get() }),
  );
  const bindings = useToolCallBindings();
  const entries = useMemo<readonly { callKey?: string; toolCallId: string }[]>(
    () =>
      toolCalls ?? (toolCallIds ?? []).map((toolCallId) => ({ toolCallId })),
    [toolCalls, toolCallIds],
  );
  const resolved = useMemo(
    () =>
      entries
        .map((entry) => {
          const pair = resolveToolCallBinding(bindings, {
            ...(entry.callKey ? { callKey: entry.callKey } : {}),
            callId: entry.toolCallId,
          });
          return pair.binding
            ? { entry, ...pair, binding: pair.binding }
            : null;
        })
        .filter((value): value is NonNullable<typeof value> => value !== null),
    [entries, bindings],
  );
  const waitingKeys = useMemo(() => {
    const candidates = new Map<string, ToolCallCandidate>();
    for (const item of resolved) {
      for (const candidate of item.candidates) {
        candidates.set(candidate.key, candidate);
      }
    }
    const requests: ToolCallBindingRequest[] = (inbox.data?.requests ?? [])
      .filter(
        (request) =>
          request.status === "pending" &&
          Boolean(request.action.toolCallId) &&
          (!threadId || request.action.threadId === threadId),
      )
      .map((request) => ({
        id: request.id,
        toolCallId: request.action.toolCallId ?? "",
        toolName: request.action.toolRef,
        args: request.action.args,
        status: request.status,
        createdAt: request.createdAt,
      }));
    const assigned = assignToolCallRequests(
      [...candidates.values()],
      requests,
    ).byCallKey;
    return resolved
      .filter((item) => assigned.has(item.binding.key))
      .map((item) => ({
        key: item.binding.key,
        toolCallId: item.entry.toolCallId,
      }));
  }, [resolved, inbox.data?.requests, threadId]);
  const hasWaiting = waitingKeys.length > 0;
  const lastKeys = useRef<readonly { key: string; toolCallId: string }[]>([]);
  if (hasWaiting) {
    lastKeys.current = waitingKeys;
  }
  const presence = usePresenceMount(hasWaiting, DURATION_MS.collapse);
  const shown = hasWaiting ? waitingKeys : lastKeys.current;
  if (!presence.mounted || shown.length === 0) return null;
  return (
    <div className="mt-2 space-y-2">
      {shown.map((entry) => (
        <InlineApproval
          fallback={null}
          key={entry.key}
          originTaskTitle={originTaskTitle}
          replyToExcerpt={replyToExcerpt}
          replyToMessageId={replyToMessageId}
          callKey={entry.key}
          toolCallId={entry.toolCallId}
        />
      ))}
    </div>
  );
}
