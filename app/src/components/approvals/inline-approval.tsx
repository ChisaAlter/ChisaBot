import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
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
  fallback,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
}: {
  toolCallId?: string;
  fallback: ReactNode;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
}) {
  const cache = useQueryClient();
  const threadId = useConversationScope()?.threadId;
  const visibility = useKeptVisibility();
  const inbox = useQuery(approvalInboxOptions({ poll: () => visibility.get() }));
  const [decidedStatus, setDecidedStatus] = useState<
    "approved" | "denied" | null
  >(null);
  const request = toolCallId
    ? inbox.data?.requests.find(
        (candidate) =>
          candidate.action.toolCallId === toolCallId &&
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
          category: tool === "bot/delete_bot" ? "delete"
            : tool.startsWith("bot/") ? "bot"
            : payment ? "purchase" : "device",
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
  toolCallIds,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
}: {
  toolCallIds: readonly string[];
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
}) {
  const threadId = useConversationScope()?.threadId;
  const visibility = useKeptVisibility();
  const inbox = useQuery(approvalInboxOptions({ poll: () => visibility.get() }));
  const waiting = new Set(
    (inbox.data?.requests ?? [])
      .filter((request) => request.status === "pending" && (!threadId || request.action.threadId === threadId))
      .flatMap((request) =>
        request.action.toolCallId ? [request.action.toolCallId] : [],
      ),
  );
  const ids = toolCallIds.filter((id) => waiting.has(id));
  const hasWaiting = ids.length > 0;
  const lastIds = useRef<string[]>([]);
  if (hasWaiting) {
    lastIds.current = ids;
  }
  const presence = usePresenceMount(hasWaiting, DURATION_MS.collapse);
  const shownIds = hasWaiting ? ids : lastIds.current;
  if (!presence.mounted || shownIds.length === 0) return null;
  return (
    <div className="mt-2 space-y-2">
      {shownIds.map((id) => (
        <InlineApproval
          fallback={null}
          key={id}
          originTaskTitle={originTaskTitle}
          replyToExcerpt={replyToExcerpt}
          replyToMessageId={replyToMessageId}
          toolCallId={id}
        />
      ))}
    </div>
  );
}
