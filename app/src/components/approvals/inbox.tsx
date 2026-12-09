import {
  IconChecks,
  IconChevronRight,
  IconHelpCircle,
  IconShieldCheck,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import { ConfirmRow } from "@/components/approvals/confirm-row";
import { ConfirmationPages } from "@/components/approvals/confirmation-pages";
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
import { confirmDialog } from "@/components/ui/confirm";
import { Separator } from "@/components/ui/separator";
import { EmptyState, ErrorCard } from "@/components/ui/skyglass";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalDecision,
  type ApprovalInboxData,
  answerPersonQuestion,
  approvalInboxOptions,
  decideApproval,
  dismissPersonQuestion,
} from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import { confirmKeys, useConfirmationPage } from "@/lib/confirmations";
import { botFactoryApprovalSpec } from "@/lib/conversations/bot-factory-tool";
import { agoText } from "@/lib/im";

/**
 * 「待处理」（`/approvals`）：
 * 全部阻塞审批与机器人提问卡片统一收编至 `DecisionCard`，提问表单复用唯一 `StructuredQuestionBody` 内核。
 */
export function PendingInbox() {
  const cache = useQueryClient();
  const upstream = useQuery(approvalInboxOptions());
  const pages = useConfirmationPage("actionable");
  const recent = pages.query;
  const bots = useQuery(agentListQueryOptions());
  const botName = useMemo(() => {
    const names = new Map((bots.data ?? []).map((bot) => [bot.id, bot.name]));
    return (id: string) => names.get(id) ?? "机器人";
  }, [bots.data]);
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ queryKey: ["approvals"] }),
      cache.invalidateQueries({ queryKey: confirmKeys.all }),
      cache.invalidateQueries({ queryKey: botLifecycleKeys.all }),
    ]);

  const confirms = recent.data?.requests ?? [];
  const requests = (upstream.data?.requests ?? []).filter(
    (request) => request.status === "pending",
  );
  const questions = upstream.data?.questions ?? [];
  const loading = recent.isPending || upstream.isPending;
  const failed = recent.error || upstream.error;
  const total = confirms.length + requests.length + questions.length;
  const reload = useAsyncAction(
    async () => {
      await Promise.all([
        recent.refetch({ throwOnError: true }),
        upstream.refetch({ throwOnError: true }),
      ]);
    },
    { errorToast: (error) => error.message },
  );

  return (
    <div className="pending-inbox space-y-6" data-testid="pending-inbox">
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
      ) : total === 0 ? (
        <EmptyState
          description="机器人要做有后果的事（对外发消息、删除、付款、操作你的电脑）时会在聊天里先问你；没来得及点的会留在这里。"
          icon={<IconChecks className="size-6" />}
          title="没有等你处理的事"
        />
      ) : (
        <>
          {confirms.length ? (
            <PageSection title={`待跟进的确认 · ${confirms.length}`}>
              <PageRows>
                {confirms.map((request, index) => (
                  <div key={request.id}>
                    {index > 0 ? <Separator /> : null}
                    <ConfirmRow
                      botName={botName(request.agentId)}
                      onDecided={refresh}
                      request={request}
                    />
                  </div>
                ))}
              </PageRows>
            </PageSection>
          ) : null}
          {requests.length ? (
            <PageSection title={`要你处理 · ${requests.length}`}>
              <div className="space-y-3">
                {requests.map((request) => (
                  <HandOffCard
                    botName={botName(request.action.botId)}
                    key={request.id}
                    onDone={refresh}
                    request={request}
                  />
                ))}
              </div>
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
        </>
      )}
      <ConfirmationPages {...pages} />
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
    </div>
  );
}

type PendingRequest = ApprovalInboxData["requests"][number];

/** 上游审批闸门交给你的一步：统一由 `DecisionCard` + `DecisionInsetSlot` 承载。 */
function HandOffCard({
  request,
  botName,
  onDone,
}: {
  request: PendingRequest;
  botName: string;
  onDone: () => Promise<unknown>;
}) {
  const handOff = request.action.policy?.behaviour === "hand_off";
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
  const opts = { errorToast: (error: Error) => error.message };
  const first = useAsyncAction(
    () => decide(handOff ? "handled" : "allow_once"),
    opts,
  );
  const always = useAsyncAction(() => decide("allow_always"), opts);
  const deny = useAsyncAction(() => decide("deny"), opts);
  const busy =
    first.state === "pending" ||
    always.state === "pending" ||
    deny.state === "pending";
  const factorySpec = botFactoryApprovalSpec(
    request.action.toolRef,
    request.action.target,
  );
  const what =
    factorySpec?.verb ??
    request.action.toolRef
      .replace(/^computer_|^host\//, "")
      .replaceAll("_", " ");
  const sub = [request.action.policy?.reason, agoText(request.createdAt)]
    .filter(Boolean)
    .join(" · ");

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
            {handOff ? "我已自己完成" : "允许一次"}
          </Button>
          {handOff ? null : (
            <Button
              disabled={busy && always.state !== "pending"}
              feedback={{
                pending: "处理中…",
                success: "已允许",
                error: "失败",
              }}
              onClick={() => {
                if (!decidingRef.current) void always.run();
              }}
              size="sm"
              state={always.state}
              variant="outline"
            >
              {"以后都允许"}
            </Button>
          )}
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
            {"不要执行"}
          </Button>
        </>
      }
      className="pending-card"
      eyebrow={handOff ? "这一步要你亲自完成" : "等待你审批"}
      fullWidth
      icon={<IconShieldCheck className="size-4" />}
      originTaskTitle={request.originTaskTitle ?? null}
      replyToExcerpt={request.replyToExcerpt ?? null}
      replyToMessageId={request.replyToMessageId ?? null}
      subtitle={sub || undefined}
      testId="handoff-decision-card"
      title={
        handOff
          ? `${botName}把这一步交给你亲自完成`
          : `${botName}想执行「${what}」`
      }
      tone={handOff ? "warn" : "accent"}
    >
      <DecisionInsetSlot>
        {factorySpec?.rows.length ? (
          <dl className="pending-card-spec flex flex-col gap-1.5 text-xs">
            {factorySpec.rows.map((row) => (
              <div
                className="pending-card-spec-row grid grid-cols-[minmax(0,6rem)_1fr] gap-2"
                key={row.label}
              >
                <dt className="text-[var(--ink-4)]">{row.label}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-words text-[var(--ink-1)]">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        <details className="pending-card-d text-xs">
          <summary className="cursor-pointer font-medium text-[var(--ink-3)]">
            {"查看详情"}
          </summary>
          <pre className="tl-inset-output mt-2">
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
      await answerPersonQuestion(question.id, input.response, input.answers);
      await onDone();
    },
    { errorToast: (error) => error.message },
  );
  const dismiss = useAsyncAction(
    async () => {
      await dismissPersonQuestion(question.id);
      await onDone();
    },
    { errorToast: (error) => error.message },
  );
  const busy = send.state === "pending" || dismiss.state === "pending";
  const expired = Boolean(
    question.expiresAt && Date.parse(question.expiresAt) <= Date.now(),
  );

  return (
    <DecisionCard
      className="pending-card"
      eyebrow={`${botName}在等你回答`}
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
          onSubmitText={(response) => {
            if (!busy) void send.run({ response });
          }}
          placeholder="你的回答"
          questionText={question.question}
          sending={send.state === "pending"}
        />
      </DecisionInsetSlot>
    </DecisionCard>
  );
}
