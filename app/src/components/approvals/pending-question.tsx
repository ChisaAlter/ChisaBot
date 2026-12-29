import { IconHelpCircle } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  extractQuestionOptions,
  StructuredQuestionBody,
} from "@/components/approvals/user-form-fields";
import {
  DecisionCard,
  DecisionInsetSlot,
} from "@/components/chat/decision-card";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { toast } from "@/components/ui/toast";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  answerPersonQuestion,
  approvalInboxOptions,
  claimQuestionSubmission,
  dismissPersonQuestion,
  questionAnswerErrorMessage,
  releaseQuestionSubmission,
} from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import { ensureThreadUnpaused } from "@/lib/conversations/thread-inbox";
import { useKeptVisibility } from "@/lib/kept-visible";
import { DURATION_MS, usePresenceMount, useRetainedValue } from "@/lib/motion";
import { formatUserError } from "@/lib/user-error";

export { extractQuestionOptions, StructuredQuestionBody };

/**
 * 对话流内机器人提问决策卡（收编至唯一 `DecisionCard` + 共享 `StructuredQuestionBody` 内核）。
 */
export function PendingQuestion({
  channelId,
  onAnswer,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
  fullWidth = false,
  busy: externalBusy = false,
}: {
  channelId: string;
  onAnswer?: (response: string) => unknown;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
  fullWidth?: boolean;
  /** 当前对话仍在回答（或服务端仍在跑）：结构化与非结构化回答都必须走同一忙碌守卫。 */
  busy?: boolean;
}) {
  const cache = useQueryClient();
  const visibility = useKeptVisibility();
  const [answeredIds, setAnsweredIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const inbox = useQuery(
    approvalInboxOptions({ poll: () => visibility.get() }),
  );
  const bots = useQuery(agentListQueryOptions());
  const question = (inbox.data?.questions ?? []).find(
    (candidate) =>
      candidate.channelId === channelId && !answeredIds.has(candidate.id),
  );
  const active = Boolean(question);
  const shown = useRetainedValue(question ?? null);
  const presence = usePresenceMount(active, DURATION_MS.collapse);
  const settled = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: ["approvals"] }),
      cache.invalidateQueries({ queryKey: botLifecycleKeys.all }),
    ]);
  };
  const answer = useMutation({
    mutationFn: async (input: {
      id: string;
      threadId: string;
      response: string;
      initiatorKind?: string;
      answers?: Record<string, unknown>;
    }) => {
      if (externalBusy)
        throw new Error("机器人仍在处理另一个请求。请等待或先停止该任务。");
      // 暂停态下回答问题是用户的明确动作：先解除线程暂停位，否则服务端会把答案挡在暂停门禁外。
      await ensureThreadUnpaused(input.threadId);
      // CB-147：结构化表单答案必须经服务端 schema 校验与渲染——不走会话消息捷径。
      if (
        !input.answers &&
        onAnswer &&
        input.initiatorKind !== "responsibility"
      ) {
        // Claim the server-side lock before sending: switching chats or remounting must not reopen
        // the card while the answer is still in flight.
        const claim = await claimQuestionSubmission(input.id);
        try {
          await onAnswer(input.response);
        } catch (error) {
          await releaseQuestionSubmission(input.id, claim.token).catch(
            () => undefined,
          );
          throw error;
        }
        setAnsweredIds((prev) => {
          const next = new Set(prev);
          next.add(input.id);
          return next;
        });
        try {
          await dismissPersonQuestion(input.id, claim.token);
        } catch (error) {
          toast.error(
            formatUserError(
              error,
              "回答已发送，但问题卡片没能关闭，请稍后重试。",
            ),
          );
        }
        return;
      }
      await answerPersonQuestion(input.id, input.response, input.answers);
    },
    onSuccess: settled,
    onError: (error) => {
      void settled();
      toast.error(
        questionAnswerErrorMessage(
          error,
          formatUserError(error, "回答没发出去，请稍后重试。"),
        ),
      );
    },
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => dismissPersonQuestion(id),
    onSuccess: settled,
    onError: (error) => {
      void settled();
      toast.error(
        questionAnswerErrorMessage(
          error,
          formatUserError(error, "这个问题没能关掉，请稍后重试。"),
        ),
      );
    },
  });
  if (!presence.mounted || !shown) return null;
  const name =
    bots.data?.find((bot) => bot.id === shown.botId)?.name ?? "机器人";
  const serverLocked = shown.answerState === "submitting";
  const busy = answer.isPending || dismiss.isPending || serverLocked;
  const statusText = serverLocked
    ? "答案已提交，正在传输…"
    : answer.isPending
      ? "正在提交…"
      : dismiss.isPending
        ? "正在关闭…"
        : null;
  const expired = Boolean(
    shown.expiresAt && Date.parse(shown.expiresAt) <= Date.now(),
  );

  const askToDismiss = async (id: string) => {
    const ok = await confirmDialog({
      title: "不用回答这个问题了？",
      description:
        "这条问题会被关掉，机器人不会再等它。想让它接着做，直接在下面回答就好。",
      confirmLabel: "关掉问题",
      destructive: true,
    });
    if (ok) dismiss.mutate(id);
  };

  return (
    <SmoothCollapse open={active} unmountOnExit>
      <DecisionCard
        ariaLabel={active ? `需要你回答：${shown.question}` : undefined}
        className="chat-question"
        eyebrow={`${name}需要你的回答`}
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
        fullWidth={fullWidth}
        icon={<IconHelpCircle className="size-4" />}
        originTaskTitle={originTaskTitle ?? shown.originTaskTitle ?? null}
        replyToExcerpt={replyToExcerpt ?? shown.replyToExcerpt ?? null}
        replyToMessageId={replyToMessageId ?? shown.replyToMessageId ?? null}
        subtitle={shown.why || undefined}
        testId="pending-question-card"
        title={`${name}问你：${shown.question}`}
        tone="accent"
        trailing={
          <Button
            disabled={busy}
            onClick={() => void askToDismiss(shown.id)}
            size="sm"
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
            fields={shown.fields}
            key={shown.id}
            onSubmitFields={(answers) => {
              if (busy) return;
              answer.mutate({
                id: shown.id,
                threadId: shown.threadId,
                response: "",
                initiatorKind: shown.initiatorKind,
                answers,
              });
            }}
            onSubmitText={async (response) => {
              if (busy) return false;
              try {
                await answer.mutateAsync({
                  id: shown.id,
                  threadId: shown.threadId,
                  response,
                  initiatorKind: shown.initiatorKind,
                });
                return true;
              } catch {
                return false;
              }
            }}
            questionText={shown.question}
            sending={answer.isPending || serverLocked}
          />
        </DecisionInsetSlot>
      </DecisionCard>
    </SmoothCollapse>
  );
}
