import { IconHelpCircle } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  dismissPersonQuestion,
} from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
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
}: {
  channelId: string;
  onAnswer?: (response: string) => unknown;
  originTaskTitle?: string | null;
  replyToExcerpt?: string | null;
  replyToMessageId?: string | null;
  fullWidth?: boolean;
}) {
  const cache = useQueryClient();
  const visibility = useKeptVisibility();
  const inbox = useQuery(
    approvalInboxOptions({ poll: () => visibility.get() }),
  );
  const bots = useQuery(agentListQueryOptions());
  const question = (inbox.data?.questions ?? []).find(
    (candidate) => candidate.channelId === channelId,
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
      response: string;
      initiatorKind?: string;
      answers?: Record<string, unknown>;
    }) => {
      // CB-147：结构化表单答案必须经服务端 schema 校验与渲染——不走会话消息捷径。
      if (
        !input.answers &&
        onAnswer &&
        input.initiatorKind !== "responsibility"
      ) {
        await onAnswer(input.response);
        await dismissPersonQuestion(input.id).catch(() => null);
        return;
      }
      await answerPersonQuestion(input.id, input.response, input.answers);
    },
    onSuccess: settled,
    onError: (error) => {
      toast.error(formatUserError(error, "回答没发出去，请稍后重试。"));
    },
  });
  const dismiss = useMutation({
    mutationFn: dismissPersonQuestion,
    onSuccess: settled,
    onError: (error) =>
      toast.error(formatUserError(error, "这个问题没能关掉，请稍后重试。")),
  });
  if (!presence.mounted || !shown) return null;
  const name =
    bots.data?.find((bot) => bot.id === shown.botId)?.name ?? "机器人";
  const busy = answer.isPending || dismiss.isPending;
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
                  response,
                  initiatorKind: shown.initiatorKind,
                });
                return true;
              } catch {
                return false;
              }
            }}
            questionText={shown.question}
            sending={answer.isPending}
          />
        </DecisionInsetSlot>
      </DecisionCard>
    </SmoothCollapse>
  );
}
