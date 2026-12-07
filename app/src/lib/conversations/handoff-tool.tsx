import { IconArrowsExchange } from "@tabler/icons-react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { z } from "zod";
import { ToolLine } from "@/components/channels/tool-line";
import {
  TurnTimeline,
  TurnTimelineNode,
} from "@/components/chat/turn-timeline";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { botAttentionQueryOptions } from "@/lib/bot-lifecycle/queries";
import { botConversationTargetFor } from "@/lib/channels/latest";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { useRenderTool } from "@/lib/chat/renderers";
import { useToolActivityVisible } from "@/lib/chat/tool-activity";
import { HANDED_OVER } from "@/lib/conversations/markers";
import { saidItWentAhead } from "@/lib/plugins/tool-result";
import { queryClient as sharedQueryClient } from "@/query-client";

/**
 * 机器人之间的往来视图（CB-093，DESIGN.md §116）。
 *
 * 当机器人在单聊里调用 `message_bot` 询问另一个机器人时：
 * - 在步骤抽屉（useToolActivityVisible = true）里画成单行 ToolLine；
 * - 在主对话流里画成可展开的「机器人往来锚点卡」（BotExchangeCard）：折叠时只留一行「与『B』往来 · 已转交」，
 *   点开可看 A 发给 B 的任务、约束、期望输出及转交状态；若到达往来深度上限或对方已被删除，在锚点上如实注明。
 */
const parameters = z.object({
  bot: z.string().optional(),
  task: z.string().optional(),
  constraints: z.string().optional(),
  expecting: z.string().optional(),
});

export type HandoffCardState =
  | "running"
  | "handed-over"
  | "depth-cap"
  | "deleted"
  | "refused";

export type HandoffStatusSummary = {
  state: HandoffCardState;
  title: string;
  badge: string;
  note: string;
};

export function refusedHandoff(result: unknown): boolean {
  return !saidItWentAhead(result, HANDED_OVER);
}

export function describeHandoffStatus(input: {
  asked?: string | undefined;
  running: boolean;
  result?: unknown;
  /** roster 已加载且找不到该机器人（已被删除）。 */
  targetDeleted?: boolean | undefined;
}): HandoffStatusSummary {
  const target = input.asked?.trim() || "另一个机器人";
  if (input.running) {
    return {
      state: "running",
      title: `正在询问「${target}」…`,
      badge: "询问中",
      note: "正在将任务转交给对方并等待回复…",
    };
  }
  const raw = typeof input.result === "string" ? input.result.trim() : "";
  const wentAhead = !refusedHandoff(input.result);

  if (wentAhead) {
    if (input.targetDeleted) {
      return {
        state: "deleted",
        title: `与「${target}」往来`,
        badge: "对方已删除",
        note: "已发起过往来，但该机器人已被删除。",
      };
    }
    return {
      state: "handed-over",
      title: `与「${target}」往来`,
      badge: "已转交",
      note: `已交给「${target}」处理，结果会由当前机器人在这段对话里转述给你。`,
    };
  }

  const isDepthOrFanoutCap =
    /already \d+ Bots? deep|already asked \d+ Bots?|does not let one Bot hand work|上限/i.test(
      raw,
    );
  if (isDepthOrFanoutCap) {
    return {
      state: "depth-cap",
      title: `与「${target}」往来已达上限`,
      badge: "已达上限",
      note: "已达到单轮机器人往来次数或深度上限，由当前机器人直接为你作答。",
    };
  }

  if (input.targetDeleted || /no Bot called|找不到/i.test(raw)) {
    return {
      state: "deleted",
      title: `与「${target}」往来`,
      badge: "对方已删除",
      note: `找不到「${target}」（可能已被删除或不可见）。`,
    };
  }

  const friendlyNote = /not been given/i.test(raw)
    ? `当前机器人还没有获得询问「${target}」的授权。`
    : /is paused/i.test(raw)
      ? `「${target}」目前处于暂停状态，未发送请求。`
      : raw || "未能转交给对方机器人。";

  return {
    state: "refused",
    title: `未能转交「${target}」`,
    badge: "已阻止",
    note: friendlyNote,
  };
}

export function BotExchangeCard({
  asked,
  task,
  constraints,
  expecting,
  running,
  result,
  knownBots,
}: {
  asked?: string | undefined;
  task?: string | undefined;
  constraints?: string | undefined;
  expecting?: string | undefined;
  running: boolean;
  result?: unknown;
  /** 可选传入（方便单测直接注入）；不传时从 agentListQueryOptions 读。 */
  knownBots?:
    | readonly { id: string; name: string; hidden?: boolean }[]
    | undefined;
}) {
  const instanceId = useId();
  const rosterQuery = useQuery(
    {
      ...agentListQueryOptions(),
      enabled: knownBots === undefined,
    },
    sharedQueryClient,
  );
  const roster = knownBots ?? rosterQuery.data;
  const wanted = asked?.trim().toLowerCase() ?? "";
  const matchedBot =
    wanted && roster
      ? roster.find(
          (b) =>
            !b.hidden &&
            (b.id.toLowerCase() === wanted || b.name.toLowerCase() === wanted),
        )
      : undefined;
  // 「去「X」的对话」是它应打开的已有对话（未读优先）：左栏已经加载过会话列表和 attention，这里只读缓存。
  // /channel/new 本身总是开新话题，所以有对话时直接链到那个频道。
  const channels = useInfiniteQuery(
    { ...channelListQueryOptions(), enabled: false },
    sharedQueryClient,
  );
  const attention = useQuery(
    { ...botAttentionQueryOptions(), enabled: false },
    sharedQueryClient,
  );
  const matchedChannelId = matchedBot
    ? botConversationTargetFor(
        matchedBot.id,
        channels.data,
        attention.data?.find((row) => row.agentId === matchedBot.id),
      )?.channelId
    : undefined;
  const targetDeleted = Boolean(wanted && roster && !matchedBot);

  const summary = describeHandoffStatus({
    asked,
    running,
    result,
    targetDeleted,
  });

  const timelineTone =
    summary.state === "running"
      ? "branch"
      : summary.state === "handed-over"
        ? "default"
        : summary.state === "depth-cap"
          ? "warn"
          : "failed";
  const nodeState =
    summary.state === "running"
      ? "branch"
      : summary.state === "handed-over"
        ? "done"
        : summary.state === "depth-cap"
          ? "waiting"
          : "failed";

  return (
    <div
      className="bot-exchange-card"
      data-state={summary.state}
      data-testid="bot-exchange-card"
    >
      <TurnTimeline
        bodyTestId="bot-exchange-body"
        meta={summary.badge}
        preview={task || undefined}
        streaming={running}
        summary={
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <IconArrowsExchange
              aria-hidden="true"
              className="size-3.5 shrink-0 text-[var(--ink-4)]"
            />
            <span className="truncate font-medium text-[var(--ink-2)]">
              {summary.title}
            </span>
          </span>
        }
        testId="bot-exchange-timeline"
        tone={timelineTone}
        turnKey={`handoff:${instanceId}`}
      >
        <TurnTimelineNode
          meta={summary.badge}
          state={nodeState}
          title={summary.title}
        >
          <div className="tl-inset-node" data-surface="inset">
            {task ? (
              <div className="bot-exchange-row flex gap-2 text-xs">
                <span className="bot-exchange-k shrink-0 text-[var(--ink-4)]">
                  {"委派任务"}
                </span>
                <span className="bot-exchange-v min-w-0 break-words text-[var(--ink-1)]">
                  {task}
                </span>
              </div>
            ) : null}
            {constraints ? (
              <div className="bot-exchange-row flex gap-2 text-xs">
                <span className="bot-exchange-k shrink-0 text-[var(--ink-4)]">
                  {"约束条件"}
                </span>
                <span className="bot-exchange-v min-w-0 break-words text-[var(--ink-2)]">
                  {constraints}
                </span>
              </div>
            ) : null}
            {expecting ? (
              <div className="bot-exchange-row flex gap-2 text-xs">
                <span className="bot-exchange-k shrink-0 text-[var(--ink-4)]">
                  {"期望输出"}
                </span>
                <span className="bot-exchange-v min-w-0 break-words text-[var(--ink-2)]">
                  {expecting}
                </span>
              </div>
            ) : null}
            <p className="bot-exchange-note text-xs text-[var(--ink-3)]">
              {summary.note}
            </p>
            {matchedBot ? (
              matchedChannelId ? (
                <Link
                  className="bot-exchange-link text-xs text-[var(--accent-ink)] underline underline-offset-2"
                  params={{ channelId: matchedChannelId }}
                  to="/channel/$channelId"
                >
                  {`去「${matchedBot.name}」的对话 →`}
                </Link>
              ) : (
                <Link
                  className="bot-exchange-link text-xs text-[var(--accent-ink)] underline underline-offset-2"
                  search={{ agent: matchedBot.id }}
                  to="/channel/new"
                >
                  {`去「${matchedBot.name}」的对话 →`}
                </Link>
              )
            ) : null}
          </div>
        </TurnTimelineNode>
      </TurnTimeline>
    </div>
  );
}

export function HandoffTool() {
  const inStepDrawer = useToolActivityVisible();
  useRenderTool({
    name: "message_bot",
    parameters,
    render: ({ parameters: given, result, status }) => {
      const asked = given?.bot?.trim();
      const running = status !== "complete" && result === undefined;
      if (inStepDrawer) {
        return (
          <ToolLine
            detail={given?.task}
            label={asked ? `询问了 ${asked}` : "询问了另一个机器人"}
            refused={!running && refusedHandoff(result)}
            running={running}
          >
            <div className="space-y-1 text-sm">
              {given?.task ? <p>{given.task}</p> : null}
              {given?.constraints ? (
                <p className="text-muted-foreground">
                  {"约束："}
                  {given.constraints}
                </p>
              ) : null}
              {given?.expecting ? (
                <p className="text-muted-foreground">
                  {"想要回来："}
                  {given.expecting}
                </p>
              ) : null}
              {typeof result === "string" ? (
                <p className="text-muted-foreground">{result}</p>
              ) : null}
            </div>
          </ToolLine>
        );
      }
      return (
        <BotExchangeCard
          asked={asked}
          constraints={given?.constraints}
          expecting={given?.expecting}
          result={result}
          running={running}
          task={given?.task}
        />
      );
    },
  });

  return null;
}
