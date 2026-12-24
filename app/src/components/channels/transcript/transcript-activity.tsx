import type { ActivityMessage } from "@ag-ui/core";
import { IconSparkles } from "@tabler/icons-react";
import { memo, useMemo } from "react";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  useRegisteredToolRenderers,
  useRenderActivityMessage,
  useRenderToolCall,
} from "@/lib/chat/renderers";
import { useLiveToolCallArgs } from "@/lib/chat/session-client";
import { formatTokens } from "@/lib/conversations/thread-context";
import {
  getCardCheck,
  registeredCardChecks,
  SuppressedChatFileUrlsContext,
  ToolTurnEndedContext,
  unfinishedToolText,
} from "@/lib/conversations/tool-renderers";
import { t, useT } from "@/lib/i18n";
import { readToolName } from "@/lib/plugins/tool-name";
import {
  asText,
  forDisplay,
  REFUSAL_MARKER,
  toolResultFailed,
} from "@/lib/plugins/tool-result";
import { formatAbsoluteTime } from "@/lib/relative-time";
import type { TranscriptItem } from "../browser-activity";
import { ToolRenderBoundary } from "../tool-boundary";
import { ToolLine } from "../tool-line";
import { Arriving } from "./arriving";

/**
 * What a failed activity is called on screen.
 *
 * An `activityType` is a protocol name and reads like one, so the boundary's sentence gets a phrase
 * a person can read instead. An unknown type falls back to its own name rather than to something
 * vague: whoever registered it will recognise it, and nobody else can act on either wording.
 */
export function activityName(activityType: string): string {
  return activityType === "open-generative-ui"
    ? t("activity.generatedUi")
    : activityType;
}

/**
 * One activity, drawn by whichever renderer claims its type.
 *
 * The renderer comes from the SDK's registry, so an activity nobody registered draws nothing and
 * this returns null rather than an empty row — unlike a tool call, which always has a line to fall
 * back to because a call that happened is worth reporting even undrawn. An activity is the drawing;
 * with no renderer there is nothing to say about it.
 *
 * The memo boundary earns its place differently here than on a tool call. It cannot spare this
 * component its own churn — a generated interface streams, and `content` is a new object on every
 * chunk, which is exactly when it must re-render — but it does stop the sentence being typed after it
 * from re-rendering a mounted iframe.
 */
export const COMPACTION_ACTIVITY_TYPE = "chisabot.compaction";
export function isCompactionActivityItem(item: TranscriptItem): boolean {
  return (
    item.kind === "activity" &&
    item.message.activityType === COMPACTION_ACTIVITY_TYPE
  );
}

export type CompactionNoticeData = {
  at?: string;
  beforeTokens?: number;
  afterTokens?: number;
  savedTokens?: number;
  removedMessages?: number;
};
export function readCompactionNoticeData(
  content: unknown,
): CompactionNoticeData {
  if (!content || typeof content !== "object") return {};
  const record = content as Record<string, unknown>;
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : undefined;
  return {
    ...(typeof record.at === "string" && record.at ? { at: record.at } : {}),
    ...(num(record.beforeTokens) !== undefined
      ? { beforeTokens: num(record.beforeTokens) }
      : {}),
    ...(num(record.afterTokens) !== undefined
      ? { afterTokens: num(record.afterTokens) }
      : {}),
    ...(num(record.savedTokens) !== undefined
      ? { savedTokens: num(record.savedTokens) }
      : {}),
    ...(num(record.removedMessages) !== undefined
      ? { removedMessages: num(record.removedMessages) }
      : {}),
  };
}

export function CompactionNoticePill({ content }: { content: unknown }) {
  useT();
  const data = readCompactionNoticeData(content);
  const parts: string[] = [t("activity.contextCompacted")];
  if (data.beforeTokens !== undefined && data.afterTokens !== undefined) {
    const saved =
      data.savedTokens ?? Math.max(0, data.beforeTokens - data.afterTokens);
    parts.push(
      saved > 0
        ? t("activity.freedTokens", {
            saved: formatTokens(saved),
            before: formatTokens(data.beforeTokens),
            after: formatTokens(data.afterTokens),
          })
        : `${formatTokens(data.beforeTokens)} → ${formatTokens(data.afterTokens)} tok`,
    );
  } else if (data.savedTokens !== undefined && data.savedTokens > 0) {
    parts.push(
      t("activity.freedTokensShort", {
        saved: formatTokens(data.savedTokens),
      }),
    );
  } else if (data.removedMessages !== undefined && data.removedMessages > 0) {
    parts.push(t("activity.collapsedHistory", { count: data.removedMessages }));
  }
  const timeText = data.at ? formatAbsoluteTime(data.at) : "";
  return (
    <div
      className="my-2 flex justify-center px-3"
      data-testid="compaction-notice-pill"
    >
      <span className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-full border border-[var(--line-soft)] bg-[var(--surface-subtle)] px-3 py-1 text-[11px] tabular-nums text-[var(--ink-3)]">
        <IconSparkles aria-hidden className="size-3 shrink-0 opacity-75" />
        <span>{parts.join(" · ")}</span>
        {timeText ? (
          <time className="opacity-75" dateTime={data.at}>
            {timeText}
          </time>
        ) : null}
      </span>
    </div>
  );
}

export const TranscriptActivity = memo(function TranscriptActivity({
  delay,
  message,
}: {
  delay: number;
  message: ActivityMessage;
}) {
  const { renderActivityMessage } = useRenderActivityMessage();
  if (message.activityType === COMPACTION_ACTIVITY_TYPE) {
    return (
      <Arriving delay={delay}>
        <CompactionNoticePill content={message.content} />
      </Arriving>
    );
  }
  const drawn = renderActivityMessage(message);
  if (!drawn) return null;

  return (
    <Arriving delay={delay}>
      <ToolRenderBoundary name={activityName(message.activityType)}>
        {drawn}
      </ToolRenderBoundary>
    </Arriving>
  );
});

/**
 * One drawn tool call, memoised on the same terms.
 *
 * The `toolCall` object is rebuilt here from its parts rather than passed down, because the one on
 * the message is a new object on every chunk and would defeat the memo exactly as the text items
 * did. A finished chart re-rendering on every token of the sentence after it is not free.
 *
 * `useRenderToolCall` is called HERE rather than passed in as a prop: a function whose identity the
 * parent cannot guarantee is the classic way to make a memo boundary useless.
 */
export const TranscriptToolCall = memo(function TranscriptToolCall({
  delay,
  toolCallId,
  name,
  args,
  result,
  turnEnded = false,
  suppressedFileUrls,
}: {
  delay: number;
  toolCallId: string;
  name: string;
  args: string;
  result?: string;
  /** 这个调用所在的那一轮已经结束（不再 live）。 */
  turnEnded?: boolean;
  suppressedFileUrls?: ReadonlySet<string>;
}) {
  const scope = useConversationScope();
  const registry = useRegisteredToolRenderers();
  const hasCustomRenderer = useMemo(
    () =>
      registry.some(
        (entry) =>
          entry.name === name ||
          entry.match?.(name) === true ||
          entry.name === "*",
      ),
    [registry, name],
  );
  // Skip live arg subscriptions for tools that fall back to ServerToolLine (which ignores args).
  const liveArgs = useLiveToolCallArgs(
    hasCustomRenderer && result === undefined ? scope?.threadId : undefined,
    hasCustomRenderer && result === undefined ? toolCallId : undefined,
    args,
  );
  const renderToolCall = useRenderToolCall();
  const toolCall = useMemo(
    () =>
      hasCustomRenderer
        ? {
            id: toolCallId,
            type: "function" as const,
            function: { name, arguments: liveArgs.text },
          }
        : null,
    [hasCustomRenderer, toolCallId, name, liveArgs.text],
  );

  const drawn = toolCall
    ? renderToolCall({
        toolCall,
        ...(result === undefined
          ? {}
          : {
              toolMessage: {
                id: `${toolCallId}-result`,
                role: "tool",
                toolCallId,
                content: result,
              },
            }),
      })
    : null;

  return (
    <Arriving delay={delay}>
      <ToolRenderBoundary name={name}>
        {/*
         * A TOOL WITH NO REGISTERED RENDERER STILL HAPPENED, and since tools moved to the server
         * that is now the ordinary case rather than the exception: MCP tools execute in the runtime
         * and register no renderer here at all. `renderToolCall` still draws the components the app
         * registers, and everything else lands below.
         *
         * What was called, shimmering until its result arrives, and then the server's own words
         * drawn the way a Bot's prose is drawn.
         */}
        <SuppressedChatFileUrlsContext value={suppressedFileUrls ?? null}>
          <ToolTurnEndedContext value={turnEnded}>
            {turnEnded &&
            result === undefined &&
            getCardCheck(registeredCardChecks, name) ? (
              <UnfinishedTool name={name} />
            ) : (
              (drawn ?? <ServerToolLine name={name} result={result} />)
            )}
          </ToolTurnEndedContext>
        </SuppressedChatFileUrlsContext>
      </ToolRenderBoundary>
    </Arriving>
  );
});

/**
 * 这一轮结束了（没按停止），画骨架的工具却一直没有结果（复审 #404 第四轮）：骨架会一直转「正在画图…」，下面又挂着
 * 「这一轮没有回答」和重试，两边矛盾。换成一句不动的「画图没有完成」；toolDrawsCard 同样不把它算作卡片。
 */
export function UnfinishedTool({ name }: { name: string }) {
  return (
    <p
      className="my-1.5 text-muted-foreground text-xs"
      data-testid="tool-unfinished"
    >
      {unfinishedToolText(name)}
    </p>
  );
}

/**
 * A tool the runtime executed, drawn for the person watching.
 *
 * Named from the reader's side: what was done, against which server, with the server's own words
 * behind a disclosure. The identifier the model was offered never reaches the screen.
 */
/** 桌面宿主（host_*）工具被拒：没有渲染器时 `ServerToolLine` 不画过程行，画成一句看得见的提示。 */
export function isHostAccessRefusal(name: string, result?: string): boolean {
  if (result === undefined || !name.startsWith("host_")) return false;
  return asText(result).startsWith(REFUSAL_MARKER);
}

export function ServerToolLine({
  name,
  result,
}: {
  name: string;
  result?: string;
}) {
  const { label, detail } = readToolName(name);
  /*
   * A refusal is not a result, and must not read like one.
   *
   * The server says which it is rather than the browser inferring it from the wording, because the
   * wording is a policy message an administrator can rewrite and the first rephrasing would break
   * any guess made here. See REFUSAL_MARKER in server/src/plugins/tools.ts.
   */
  const answer = result === undefined ? undefined : asText(result);
  const refused = answer?.startsWith(REFUSAL_MARKER) ?? false;
  const failed = !refused && toolResultFailed(result);
  /*
   * The marker is for this component, not for the reader. Left in, a refusal reads "Blocked" in the
   * label and then "Refused." again in the first two words of the body, which is the same fact three
   * times over by the end of the sentence. Stripped here rather than on the server, because the
   * server's copy is what the model is told and "Refused." in front of a reason is right for it.
   */
  const body = refused ? answer?.slice(REFUSAL_MARKER.length).trim() : answer;
  /*
   * 桌面宿主（host_*）工具被拒绝，几乎都是因为电脑没连上 / 没授权文件夹。这是用户能处理的事，
   * 所以不当成过程行藏起来，而是一句中文提示，告诉他去哪里处理。
   */
  if (isHostAccessRefusal(name, result)) return <HostAccessHint />;
  // 工具原样的输出交给 ToolLine 用纯文本画、过长截断（审查模块 7：以前当 markdown 画，一万字点开要卡 1.5 秒）。
  return (
    <ToolLine
      {...(detail ? { detail } : {})}
      label={label}
      refused={refused}
      failed={failed}
      running={result === undefined}
      {...(body ? { output: forDisplay(body) } : {})}
    />
  );
}

export function HostAccessHint() {
  useT();
  return (
    <p className="chat-host-hint" role="note">
      {t("activity.hostHintBefore")}
      <strong>{t("activity.hostHintComputer")}</strong>
      {t("activity.hostHintAfter")}
    </p>
  );
}
