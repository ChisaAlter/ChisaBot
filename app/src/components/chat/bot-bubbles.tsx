import {
  IconBrandGithub,
  IconCalendarEvent,
  IconChevronDown,
  IconChevronUp,
  IconCode,
  IconEye,
  IconFileText,
  IconMail,
  IconMaximize,
  IconMessageReply,
  IconPencil,
  IconSparkles,
  IconSun,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import DOMPurify from "dompurify";
import { motion } from "motion/react";
import {
  Children,
  type ComponentProps,
  type ComponentType,
  isValidElement,
  memo,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  InteractionBlockRenderer,
  registerInteractionRenderer,
} from "@/components/chat/interaction-registry";
import { ReplyGuide } from "@/components/chat/reply-guide";
import { ReplyQuote } from "@/components/chat/reply-quote";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { useDisplayText } from "@/components/rich-previews/display-text";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { lazyPart } from "@/components/ui/lazy-part";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { useSegmentedKeys } from "@/components/ui/segmented";
import { useExternalConnection } from "@/hooks";
import {
  foldLongMessage,
  LONG_MESSAGE_FOLD_THRESHOLD,
} from "@/lib/chat/fold-long-message";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import { useSandboxFrameUrl } from "@/lib/chat/sandbox-surface";
import { svgNaturalWidth } from "@/lib/chat/svg-size";
import { useConversation } from "@/lib/conversations/conversation";
import { formatGithubConnectedPrompt, githubQueryOptions } from "@/lib/github";
import { t, useT } from "@/lib/i18n";
import {
  EASE_OUT,
  ENTRANCE_SECONDS,
  useSharedReducedMotion,
} from "@/lib/motion";
import {
  type BubbleSegment,
  createInitialReplyLayoutState,
  hasDocLayoutTriggers,
  isActionPillText,
  planReplyBubbles,
  reduceReplyLayout,
} from "../../../../shared/chat-bubbles";
import {
  type InteractionBlockSpec,
  isInteractionBlockSpec,
} from "../../../../shared/interaction-protocol";
import { renderMermaidToSvg } from "../../../../shared/mermaid-lite";

const LazyDiagramZoom = lazyPart(() =>
  import("@/components/chat/diagram-zoom").then((m) => m.DiagramZoom),
);
const LazyGithubTokenDialog = lazyDialog(() =>
  import("@/components/settings/github-connection").then(
    (m) => m.GithubTokenDialog,
  ),
);

export type ReplyTarget = {
  id?: string | undefined;
  text: string;
};

/**
 * 助手全列宽统一文档流渲染（1A 方案）。
 *
 * - 切法统一走 `splitBubbles`：普通 Markdown 正文保持为单一连续全列宽文档流（无窄气泡外框，段落/列表/表格/代码块共享同一左对齐基线），
 *   仅分离显式结构化卡片与站内操作胶囊。
 * - 单独一行的链接先按整条消息拿掉（和下面的链接卡同一个结果，§48），再分段；只剩链接/图片的段不画空壳。
 * - ```draft = 草稿卡（可一键复制）；```doc = 文档卡（长总结 / 说明，§76）；```brief = 每日晨报卡；
 *   ```mermaid / ```svg / ```html = 交互微应用/图表内联预览卡；段首 `> 原话` = 回复引用。
 */
export const BEAT_SECONDS = 0.16;

const EMPTY_COMPONENTS: Record<string, unknown> = {};

const ARRIVE_ANIMATE = { opacity: 1, y: 0 } as const;
const ARRIVE_INITIAL_PLAIN = { opacity: 0, y: 0 } as const;
const ARRIVE_INITIAL_SLIDE = {
  opacity: 0,
  y: 6,
} as const;
const ARRIVE_ZERO_TRANSITION = {
  delay: 0,
  duration: ENTRANCE_SECONDS,
  ease: EASE_OUT,
} as const;

export const CONTENT_INTERACTION_TYPES = {
  draft: "content.draft",
  doc: "content.doc",
  brief: "content.brief",
  artifact: "content.artifact",
  statusGroup: "content.status-group",
} as const;

type HastNodeLike = {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNodeLike[];
};

/**
 * 判定 Markdown 段落是否为独占粗体小节头（例如 `<p><strong>小节</strong></p>`）：
 * 在渲染层打标 `data-prose-lead="true"`，触发 `chat-prose.css` 18px/6px 上疏下密节奏（零 `:has()`）。
 */
export function isStandaloneBoldParagraph(
  children: ReactNode,
  node?: HastNodeLike,
): boolean {
  if (Array.isArray(node?.children) && node.children.length > 0) {
    const meaningful = node.children.filter(
      (child) =>
        !(child.type === "text" && (child.value ?? "").trim().length === 0),
    );
    if (meaningful.length === 1) {
      const only = meaningful[0];
      return only?.type === "element" && only.tagName === "strong";
    }
    return false;
  }
  const items = Children.toArray(children).filter(
    (child) => !(typeof child === "string" && child.trim().length === 0),
  );
  if (items.length !== 1) return false;
  const only = items[0];
  if (!isValidElement(only)) return false;
  if (only.type === "strong") return true;
  const props = only.props as Record<string, unknown> | null | undefined;
  return props?.["data-streamdown"] === "strong";
}

type ParagraphProps = ComponentProps<"p"> & {
  node?: HastNodeLike;
  "data-prose-lead"?: string;
};

function ProseParagraph({ children, node, ...rest }: ParagraphProps) {
  const isLead = isStandaloneBoldParagraph(children, node);
  return (
    <p {...rest} data-prose-lead={isLead ? "true" : undefined}>
      {children}
    </p>
  );
}

function withProseLeadComponent(
  components: Record<string, unknown>,
): Record<string, unknown> {
  const existingP = components.p as ComponentType<ParagraphProps> | undefined;
  if (!existingP) {
    return { ...components, p: ProseParagraph };
  }
  const WrappedP = ({ children, node, ...rest }: ParagraphProps) => {
    const isLead = isStandaloneBoldParagraph(children, node);
    const Existing = existingP;
    return (
      <Existing
        {...rest}
        data-prose-lead={isLead ? "true" : undefined}
        node={node}
      >
        {children}
      </Existing>
    );
  };
  return { ...components, p: WrappedP };
}

const INTERACTION_FENCE_OPEN = /^\s{0,3}(```+|~~~+)\s*interaction\b[^\n]*$/i;

/**
 * 解析并校验 ```interaction JSON 围栏，返回通过 `isInteractionBlockSpec` 校验的版本化信封。
 * 流式未闭合或 JSON 非法时安全返回 null，避免误报或白屏。
 */
export function parseInteractionBlockFence(
  rawText: string,
): InteractionBlockSpec | null {
  const trimmed = rawText.trim();
  const lines = trimmed.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length < 3) return null;
  const openMatch = INTERACTION_FENCE_OPEN.exec(lines[0] ?? "");
  if (!openMatch?.[1]) return null;
  const marker = openMatch[1];
  const closeLine = (lines[lines.length - 1] ?? "").trim();
  const closed =
    closeLine.length >= marker.length &&
    closeLine.startsWith(marker[0]?.repeat(3) ?? "```") &&
    closeLine.replace(/[`~]/g, "") === "";
  if (!closed) return null;
  const body = lines.slice(1, -1).join("\n").trim();
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return isInteractionBlockSpec(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 将普通 Markdown 文本段内嵌的 ```interaction JSON 围栏拆为独立 `code` 段，
 * 使版本化 `InteractionBlockSpec`（含声明式 `LearnedCardTemplate` 与未来未知版本降级卡）
 * 在真实对话生产流中直接进入 `InteractionBlockRenderer`。
 */
function splitInteractionFences(
  segments: readonly BubbleSegment[],
): BubbleSegment[] {
  const out: BubbleSegment[] = [];
  for (const seg of segments) {
    if (
      seg.kind !== "text" ||
      !/(?:```+|~~~+)\s*interaction\b/i.test(seg.text)
    ) {
      out.push(seg);
      continue;
    }
    const lines = seg.text.replace(/\r\n?/g, "\n").split("\n");
    let proseBuf: string[] = [];
    let quotePending = seg.quote;
    const flushProse = () => {
      const joined = proseBuf.join("\n").trim();
      proseBuf = [];
      if (!joined) return;
      out.push({
        kind: "text",
        text: joined,
        ...(quotePending ? { quote: quotePending } : {}),
        wide: seg.wide,
      });
      quotePending = undefined;
    };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const openMatch = INTERACTION_FENCE_OPEN.exec(line);
      if (!openMatch?.[1]) {
        proseBuf.push(line);
        continue;
      }
      flushProse();
      const marker = openMatch[1];
      const fenceLines: string[] = [line];
      for (i = i + 1; i < lines.length; i += 1) {
        const inner = lines[i] ?? "";
        fenceLines.push(inner);
        const close = inner.trim();
        if (
          close.length >= marker.length &&
          close.startsWith(marker[0]?.repeat(3) ?? "```") &&
          close.replace(/[`~]/g, "") === ""
        ) {
          break;
        }
      }
      out.push({
        kind: "code",
        text: fenceLines.join("\n"),
        ...(quotePending ? { quote: quotePending } : {}),
        wide: true,
      });
      quotePending = undefined;
    }
    flushProse();
  }
  return out.map((seg, idx) => {
    const canJoin =
      seg.kind === "text" && !seg.wide && !isActionPillText(seg.text);
    if (!canJoin) return seg;
    const prev = out[idx - 1];
    const next = out[idx + 1];
    const joinTop = Boolean(
      prev &&
        prev.kind === "text" &&
        !prev.wide &&
        !isActionPillText(prev.text),
    );
    const joinBottom = Boolean(
      next &&
        next.kind === "text" &&
        !next.wide &&
        !isActionPillText(next.text),
    );
    if (!joinTop && !joinBottom) {
      const { joinTop: _t, joinBottom: _b, ...rest } = seg;
      return rest;
    }
    return {
      ...seg,
      ...(joinTop ? { joinTop: true } : { joinTop: undefined }),
      ...(joinBottom ? { joinBottom: true } : { joinBottom: undefined }),
    };
  });
}

export const BotBubbles = memo(function BotBubbles({
  text,
  components = EMPTY_COMPONENTS,
  delay = 0,
  animate = false,
  streaming,
  tone,
  replyTo,
  replyToId,
  replyToText,
  interactionBlocks,
  surfaceMode = "bubble",
  processHeader,
  turnNotice,
}: {
  text: string;
  components?: Record<string, unknown>;
  delay?: number;
  /** 仅对当前会话实时新到的回复播放逐段淡入；打开/切换会话时的历史消息直接实心绘制，避免整屏闪烁。 */
  animate?: boolean | undefined;
  streaming?: boolean | undefined;
  tone?: "lead" | "final" | undefined;
  /** 智能回复引用：当用户在回合内连发多条或隔着干活步骤时，若机器人未手写 `> 引用`，首段自动挂上 `╭─` 引用胶囊。 */
  replyTo?: ReplyTarget | undefined;
  replyToId?: string | undefined;
  replyToText?: string | undefined;
  /** 服务端结构化下发的版本化交互区块信封列表（经 `isInteractionBlockSpec` 校验后直接交 `InteractionBlockRenderer`）。 */
  interactionBlocks?: readonly unknown[] | undefined;
  /** `"embedded"` 用于群聊外层已套气泡容器的场景，避免正文二次加框。 */
  surfaceMode?: "bubble" | "embedded" | undefined;
  /** 内嵌于同一 AI 气泡顶部的过程区（思考过程/工具步骤），绝不悬空于气泡外。 */
  processHeader?: ReactNode | undefined;
  /** 内嵌于同一 AI 气泡底部的终态注记（如已停止/备用模型说明），绝不悬空于气泡外。 */
  turnNotice?: ReactNode | undefined;
}) {
  const effectiveReplyText = replyToText ?? replyTo?.text;
  const effectiveReplyId = replyToId ?? replyTo?.id;
  const display = useDisplayText(text, streaming);
  const streamedRef = useRef(Boolean(streaming));
  if (streaming) streamedRef.current = true;
  const [expanded, setExpanded] = useState(false);
  const baseFoldState = useMemo(
    () =>
      !streaming &&
      !streamedRef.current &&
      display.length > LONG_MESSAGE_FOLD_THRESHOLD
        ? foldLongMessage(display)
        : null,
    [display, streaming],
  );
  const foldState = !expanded ? baseFoldState : null;
  const sourceDisplay = foldState ? foldState.preview : display;
  const normalizedDisplay = useMemo(
    () => normalizeDirectiveCards(sourceDisplay),
    [sourceDisplay],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const hasDocTriggersNow = useMemo(
    () => hasDocLayoutTriggers(normalizedDisplay),
    [normalizedDisplay],
  );
  const [layoutState, dispatchLayout] = useReducer(
    reduceReplyLayout,
    hasDocTriggersNow,
    createInitialReplyLayoutState,
  );
  const lockedDocFlow = layoutState.mode === "doc" || hasDocTriggersNow;

  useEffect(() => {
    if (layoutState.mode === "doc") return;
    dispatchLayout({
      hasVisibleText: normalizedDisplay.trim().length > 0,
      hasDocTriggers: hasDocTriggersNow,
    });
  }, [hasDocTriggersNow, layoutState.mode, normalizedDisplay]);

  const plan = useMemo(
    () =>
      planReplyBubbles(normalizedDisplay, {
        streaming: Boolean(streaming),
        lockedDocFlow,
      }),
    [lockedDocFlow, normalizedDisplay, streaming],
  );
  const segments = useMemo(
    () => splitInteractionFences(plan.segments),
    [plan.segments],
  );

  // 短聊流式期间通过 rAF 帧合并测量，同 viewportEpoch 内仅单调增宽、绝不缩窄抖动。
  const lastContainerWidthRef = useRef<number | null>(null);
  const measureInputsRef = useRef({
    hasVisibleText: normalizedDisplay.trim().length > 0,
    hasDocTriggers: hasDocTriggersNow,
  });
  measureInputsRef.current = {
    hasVisibleText: normalizedDisplay.trim().length > 0,
    hasDocTriggers: hasDocTriggersNow,
  };
  useEffect(() => {
    const root = rootRef.current;
    if (!root || surfaceMode === "embedded") return;
    if (!streaming || layoutState.mode !== "bubble") return;
    if (typeof ResizeObserver === "undefined") return;

    let rafId = 0;
    const measureAndDispatch = () => {
      rafId = 0;
      const el = rootRef.current;
      if (!el) return;
      const containerWidth = Math.round(el.getBoundingClientRect().width);
      const prevContainerWidth = lastContainerWidthRef.current;
      const viewportChanged =
        prevContainerWidth !== null &&
        containerWidth > 0 &&
        Math.abs(containerWidth - prevContainerWidth) > 2;
      if (containerWidth > 0) {
        lastContainerWidthRef.current = containerWidth;
      }

      let maxShortWidth = 0;
      const shortBubbles = el.querySelectorAll<HTMLElement>(
        '[data-slot="bubble"][data-bubble-tier="short"] > [data-slot="bubble-content"]',
      );
      for (const bubbleEl of shortBubbles) {
        const w = bubbleEl.getBoundingClientRect().width;
        if (w > maxShortWidth) maxShortWidth = w;
      }

      dispatchLayout({
        hasVisibleText: measureInputsRef.current.hasVisibleText,
        hasDocTriggers: measureInputsRef.current.hasDocTriggers,
        viewportChanged,
        measuredWidthPx: maxShortWidth > 0 ? maxShortWidth : null,
      });
    };

    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measureAndDispatch);
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(root);
    scheduleMeasure();

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [layoutState.mode, streaming, surfaceMode]);

  const validatedBlocks = useMemo<InteractionBlockSpec[]>(() => {
    if (!interactionBlocks || interactionBlocks.length === 0) return [];
    return interactionBlocks.filter(isInteractionBlockSpec);
  }, [interactionBlocks]);
  const hasExplicitQuote = useMemo(
    () => segments.some((s) => Boolean(s.quote)),
    [segments],
  );
  const proseComponents = useMemo(
    () => withProseLeadComponent(components),
    [components],
  );
  // 第一次渲染时已经在的气泡排队淡入；之后流式新增的不排队。
  const initial = useRef<number | null>(null);
  if (initial.current === null) initial.current = segments.length;
  const reduce = useSharedReducedMotion();
  const shortBubbleMinWidthPx =
    surfaceMode !== "embedded" &&
    streaming &&
    layoutState.mode === "bubble" &&
    layoutState.lockedWidthPx
      ? Math.min(layoutState.lockedWidthPx, 560)
      : undefined;

  const hasProcessHeader = Boolean(processHeader);
  const hasTurnNotice = Boolean(turnNotice);
  const effectiveSegments = useMemo<BubbleSegment[]>(() => {
    if (
      surfaceMode === "embedded" ||
      (!hasProcessHeader && !hasTurnNotice) ||
      segments.length <= 1
    ) {
      return segments;
    }
    // 携带气泡内过程头或终态注记且全为普通文本段时，收敛进单一连续 AI 气泡，避免多段割裂。
    const allPlainText = segments.every(
      (seg) => seg.kind === "text" && !isActionPillText(seg.text),
    );
    if (!allPlainText) return segments;
    const first = segments[0];
    if (!first) return segments;
    return [
      {
        kind: "text",
        text: segments.map((seg) => seg.text).join("\n\n"),
        ...(first.quote ? { quote: first.quote } : {}),
        wide: segments.some((seg) => seg.wide),
      },
    ];
  }, [hasProcessHeader, hasTurnNotice, segments, surfaceMode]);

  const t = useT();
  let firstPlainTextIdx = -1;
  let lastPlainTextIdx = -1;
  for (let i = 0; i < effectiveSegments.length; i += 1) {
    const seg = effectiveSegments[i];
    if (seg && seg.kind === "text" && !isActionPillText(seg.text)) {
      if (firstPlainTextIdx < 0) firstPlainTextIdx = i;
      lastPlainTextIdx = i;
    }
  }

  if (effectiveSegments.length === 0 && validatedBlocks.length === 0) {
    if (!effectiveReplyText && !hasProcessHeader && !hasTurnNotice) {
      return null;
    }
    return (
      <div
        className="chat-bubbles"
        data-cb-turn={tone}
        data-layout-mode="pending"
        data-surface-mode={surfaceMode}
        ref={rootRef}
      >
        {effectiveReplyText ? (
          <ReplyQuote
            allowTextFallback={!effectiveReplyId}
            excerpt={effectiveReplyText}
            label={t("bubbles.reply")}
            targetMessageId={effectiveReplyId}
          />
        ) : null}
        {hasProcessHeader || hasTurnNotice ? (
          surfaceMode === "embedded" ? (
            <>
              {hasProcessHeader ? (
                <div
                  className={
                    hasTurnNotice
                      ? "chat-bubble-process"
                      : "chat-bubble-process is-only"
                  }
                >
                  {processHeader}
                </div>
              ) : null}
              {hasTurnNotice ? (
                <div className="chat-bubble-notice">{turnNotice}</div>
              ) : null}
            </>
          ) : (
            <Bubble
              align="start"
              bubbleTier="short"
              className="chat-short-flow chat-turn-bubble"
              surface="bubble"
              variant="assistant"
            >
              <BubbleContent bubbleTier="short" surface="bubble">
                {hasProcessHeader ? (
                  <div
                    className={
                      hasTurnNotice
                        ? "chat-bubble-process"
                        : "chat-bubble-process is-only"
                    }
                  >
                    {processHeader}
                  </div>
                ) : null}
                {hasTurnNotice ? (
                  <div className="chat-bubble-notice">{turnNotice}</div>
                ) : null}
              </BubbleContent>
            </Bubble>
          )
        ) : null}
      </div>
    );
  }
  const standaloneProcess =
    hasProcessHeader && (surfaceMode === "embedded" || firstPlainTextIdx < 0);
  const standaloneNotice =
    hasTurnNotice && (surfaceMode === "embedded" || lastPlainTextIdx < 0);

  return (
    <div
      className="chat-bubbles"
      data-cb-turn={tone}
      data-layout-mode={plan.mode}
      data-surface-mode={surfaceMode}
      ref={rootRef}
    >
      {surfaceMode !== "embedded" ? (
        <ReplyGuide
          containerRef={rootRef}
          enabled={!streaming && plan.guideEligible}
        />
      ) : null}
      {effectiveSegments.length === 0 && effectiveReplyText ? (
        <ReplyQuote
          allowTextFallback={!effectiveReplyId}
          excerpt={effectiveReplyText}
          label={t("bubbles.reply")}
          targetMessageId={effectiveReplyId}
        />
      ) : null}
      {standaloneProcess ? (
        surfaceMode === "embedded" ? (
          <div className="chat-bubble-process">{processHeader}</div>
        ) : (
          <Bubble
            align="start"
            bubbleTier="short"
            className="chat-short-flow chat-turn-bubble"
            surface="bubble"
            variant="assistant"
          >
            <BubbleContent bubbleTier="short" surface="bubble">
              <div className="chat-bubble-process is-only">{processHeader}</div>
            </BubbleContent>
          </Bubble>
        )
      ) : null}
      {effectiveSegments.map((seg, i) => {
        const effectiveQuote =
          seg.quote ??
          (!hasExplicitQuote && i === 0 ? effectiveReplyText : undefined);
        const targetId = seg.quote ? undefined : effectiveReplyId;
        const transitionDelay =
          !animate || reduce || i >= (initial.current ?? 0)
            ? 0
            : delay + i * BEAT_SECONDS;
        return (
          <SegmentRow
            animateEntrance={Boolean(animate) && i > 0}
            components={proseComponents}
            footerSlot={
              surfaceMode !== "embedded" && i === lastPlainTextIdx
                ? turnNotice
                : undefined
            }
            headerSlot={
              surfaceMode !== "embedded" && i === firstPlainTextIdx
                ? processHeader
                : undefined
            }
            // 段落的序号就是它的身份：流式时只会在末尾追加，前面的段不会换位置。
            // biome-ignore lint/suspicious/noArrayIndexKey: 流式分段只在末尾追加，前序段落位置不变且没有独立 id
            key={i}
            joinBottom={seg.joinBottom}
            joinTop={seg.joinTop}
            kind={seg.kind}
            quote={effectiveQuote}
            reduce={Boolean(reduce)}
            segmentIndex={i}
            shortBubbleMinWidthPx={shortBubbleMinWidthPx}
            streaming={
              streaming === undefined
                ? undefined
                : Boolean(streaming) && i === effectiveSegments.length - 1
            }
            surfaceMode={surfaceMode}
            targetMessageId={targetId ?? effectiveReplyId}
            text={seg.text}
            title={seg.title}
            transitionDelay={transitionDelay}
            wide={seg.wide}
          />
        );
      })}
      {validatedBlocks.map((block) => (
        <div
          className="chat-bubble-arrive"
          data-slot="bubble-arriving"
          key={block.id}
        >
          <InteractionBlockRenderer block={block} />
        </div>
      ))}
      {standaloneNotice ? (
        surfaceMode === "embedded" ? (
          <div className="chat-bubble-notice">{turnNotice}</div>
        ) : (
          <Bubble
            align="start"
            bubbleTier="short"
            className="chat-short-flow chat-turn-bubble"
            surface="bubble"
            variant="assistant"
          >
            <BubbleContent bubbleTier="short" surface="bubble">
              <div className="chat-bubble-notice">{turnNotice}</div>
            </BubbleContent>
          </Bubble>
        )
      ) : null}
      {baseFoldState?.folded ? (
        expanded ? (
          <button
            aria-expanded="true"
            className="lg-btn sm mt-1 w-fit"
            data-surface="control"
            data-testid="collapse-long-message"
            onClick={() => setExpanded(false)}
            type="button"
          >
            <IconChevronUp aria-hidden="true" className="size-3.5" />
            <span>{t("bubbles.collapseLong")}</span>
          </button>
        ) : (
          <button
            aria-expanded="false"
            className="lg-btn sm mt-1 w-fit"
            data-surface="control"
            data-testid="expand-long-message"
            onClick={() => setExpanded(true)}
            type="button"
          >
            <IconChevronDown aria-hidden="true" className="size-3.5" />
            <span>
              {t("bubbles.expandLong", {
                count: baseFoldState.hiddenChars.toLocaleString(),
              })}
            </span>
          </button>
        )
      ) : null}
    </div>
  );
});

export type ParsedStatusCard = {
  title: string;
  status?: string;
  body: string;
};

const GITHUB_CONNECT_HREF = "/settings/connected-accounts/github";
const CONNECTED_ACCOUNTS_PREFIX = "/settings/connected-accounts";
const ADMIN_PLUGINS_PREFIX = "/admin/plugins";
const STANDALONE_ACTION_PILL_RE =
  /^\[([^\]]{2,32})\]\((\/[a-zA-Z0-9/_?=&#-]*)\)$/;
const ACTION_PATH_MENTION_RE =
  /(\/settings\/connected-accounts\/(?:github|[a-z0-9][a-z0-9_-]*)|\/settings\/connected-accounts|\/admin\/plugins\/(?:directory|[a-z0-9][a-z0-9_-]*)|\/admin\/plugins)(?=$|[^a-zA-Z0-9_/-])/g;

function actionPillForPath(href: string): string {
  let label: string;
  if (href === GITHUB_CONNECT_HREF) {
    label = t("bubbles.connectGithub");
  } else if (href === CONNECTED_ACCOUNTS_PREFIX) {
    label = t("bubbles.openConnectedAccounts");
  } else if (href.startsWith(`${CONNECTED_ACCOUNTS_PREFIX}/`)) {
    const key = href.slice(CONNECTED_ACCOUNTS_PREFIX.length + 1);
    const candidate = t("bubbles.connectAccount", { key });
    label =
      candidate.length <= 32 ? candidate : t("bubbles.connectAccountShort");
  } else if (href === "/admin/plugins/directory") {
    label = t("bubbles.browseAppDirectory");
  } else if (href === ADMIN_PLUGINS_PREFIX) {
    label = t("bubbles.managePluginsMcp");
  } else {
    const key = href.slice(ADMIN_PLUGINS_PREFIX.length + 1);
    const candidate = t("bubbles.managePluginSettings", { key });
    label =
      candidate.length <= 32
        ? candidate
        : t("bubbles.managePluginSettingsShort");
  }
  return `[${label}](${href})`;
}

function collectActionPaths(line: string): string[] {
  const found: string[] = [];
  ACTION_PATH_MENTION_RE.lastIndex = 0;
  for (
    let m = ACTION_PATH_MENTION_RE.exec(line);
    m !== null;
    m = ACTION_PATH_MENTION_RE.exec(line)
  ) {
    const href = m[1];
    if (!href) continue;
    const prev = m.index > 0 ? (line[m.index - 1] ?? "") : "";
    if (prev && /[a-zA-Z0-9._/-]/.test(prev)) continue;
    found.push(href);
  }
  return found;
}

export function normalizeDirectiveCards(raw: string): string {
  // 快速路径：不含 CR、指令块、站内操作胶囊或已知站内连接/插件路径时与原文逐字符等价，跳过逐行 split 与正则扫描。
  if (
    !raw.includes("\r") &&
    !raw.includes(":::") &&
    !raw.includes("](/") &&
    !raw.includes(CONNECTED_ACCOUNTS_PREFIX) &&
    !raw.includes(ADMIN_PLUGINS_PREFIX)
  ) {
    return raw;
  }
  const normalizedNewlines = raw.replace(/\r\n?/g, "\n");
  const rawLines = normalizedNewlines.split("\n");
  const step1: string[] = [];
  let i = 0;
  const standaloneHrefs = new Set<string>();
  const pendingParagraphHrefs = new Set<string>();
  const firstMentionByHref = new Map<string, number>();

  const closeMentionParagraph = () => {
    if (pendingParagraphHrefs.size === 0) return;
    for (const href of pendingParagraphHrefs) {
      if (!firstMentionByHref.has(href)) {
        firstMentionByHref.set(href, step1.length);
      }
    }
    pendingParagraphHrefs.clear();
  };

  while (i < rawLines.length) {
    const rawLine = rawLines[i];
    if (rawLine === undefined) break;
    const line = rawLine.trim();
    // Directives inside a Markdown fence are literal code, including doc/card examples.
    // Ordinary streaming answers keep their Markdown structure throughout the turn.
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (fence?.[1]) {
      closeMentionParagraph();
      const marker = fence[1];
      step1.push(rawLine);
      i++;
      while (i < rawLines.length) {
        const raw = rawLines[i++];
        if (raw === undefined) break;
        step1.push(raw);
        const close = raw.trim();
        if (
          close.length >= marker.length &&
          [...close].every((c) => c === marker[0])
        )
          break;
      }
      continue;
    }

    if (line === ":::group") {
      closeMentionParagraph();
      const groupLines: string[] = [rawLine];
      i++;
      let inCard = false;
      while (i < rawLines.length) {
        const raw = rawLines[i] ?? "";
        const cur = raw.trim();
        if (cur.startsWith(":::card")) {
          inCard = true;
          groupLines.push(raw);
          i++;
        } else if (cur === ":::") {
          groupLines.push(raw);
          i++;
          if (inCard) {
            inCard = false;
          } else {
            break;
          }
        } else if (!inCard && cur !== "") {
          break;
        } else {
          groupLines.push(raw);
          i++;
        }
      }
      step1.push("```cards", ...groupLines, "```");
      continue;
    }

    if (line.startsWith(":::card")) {
      closeMentionParagraph();
      const cardLines: string[] = [rawLine];
      i++;
      while (i < rawLines.length) {
        const raw = rawLines[i];
        if (raw === undefined) break;
        const cur = raw.trim();
        cardLines.push(raw);
        i++;
        if (cur === ":::") break;
      }
      step1.push("```cards", ...cardLines, "```");
      continue;
    }

    // 独立一行的站内操作胶囊（如 `[连接 Google](/settings/connected-accounts)`）自动前后留空行，拆成独立胶囊段
    const pillMatch = STANDALONE_ACTION_PILL_RE.exec(line);
    if (pillMatch) {
      if (pillMatch[2]) standaloneHrefs.add(pillMatch[2]);
      closeMentionParagraph();
      if (step1.length > 0 && step1[step1.length - 1]?.trim() !== "") {
        step1.push("");
      }
      step1.push(line);
      if (i + 1 < rawLines.length && rawLines[i + 1]?.trim() !== "") {
        step1.push("");
      }
      i++;
      continue;
    }

    if (line === "") {
      closeMentionParagraph();
      step1.push(rawLine);
      i++;
      continue;
    }

    for (const href of collectActionPaths(rawLine)) {
      pendingParagraphHrefs.add(href);
    }

    step1.push(rawLine);
    i++;
  }

  closeMentionParagraph();

  const pillsByIndex = new Map<number, string[]>();
  for (const [href, insertAt] of firstMentionByHref) {
    if (standaloneHrefs.has(href)) continue;
    const list = pillsByIndex.get(insertAt) ?? [];
    list.push(actionPillForPath(href));
    pillsByIndex.set(insertAt, list);
  }
  const indices = [...pillsByIndex.keys()].sort((a, b) => b - a);
  for (const insertAt of indices) {
    const pills = pillsByIndex.get(insertAt);
    if (!pills?.length) continue;
    const insert: string[] = [];
    if (insertAt > 0 && step1[insertAt - 1]?.trim() !== "") {
      insert.push("");
    }
    for (let idx = 0; idx < pills.length; idx++) {
      if (idx > 0) insert.push("");
      const pill = pills[idx];
      if (pill) insert.push(pill);
    }
    if (insertAt < step1.length && step1[insertAt]?.trim() !== "") {
      insert.push("");
    }
    step1.splice(insertAt, 0, ...insert);
  }

  return step1.join("\n");
}

export function parseStatusCardsFence(
  rawText: string,
): ParsedStatusCard[] | null {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  const first = (lines[0] ?? "").trim();
  if (!/^```+cards\b/i.test(first)) return null;
  const inner = lines.slice(1);
  if (
    inner.length > 0 &&
    /^```+$/.test((inner[inner.length - 1] ?? "").trim())
  ) {
    inner.pop();
  }

  const cards: ParsedStatusCard[] = [];
  let curCard: { title: string; status?: string; bodyLines: string[] } | null =
    null;

  for (const rawLine of inner) {
    const trimmed = rawLine.trim();
    if (trimmed === ":::group") continue;
    if (trimmed.startsWith(":::card")) {
      if (curCard) {
        cards.push({
          title: curCard.title,
          ...(curCard.status ? { status: curCard.status } : {}),
          body: curCard.bodyLines.join("\n").trim(),
        });
      }
      const titleMatch = /title="([^"]+)"/.exec(trimmed);
      const statusMatch = /status="([^"]+)"/.exec(trimmed);
      curCard = {
        title: titleMatch?.[1]?.trim() || t("bubbles.infoCard"),
        status: statusMatch?.[1]?.trim(),
        bodyLines: [],
      };
      continue;
    }
    if (trimmed === ":::") {
      if (curCard) {
        cards.push({
          title: curCard.title,
          ...(curCard.status ? { status: curCard.status } : {}),
          body: curCard.bodyLines.join("\n").trim(),
        });
        curCard = null;
      }
      continue;
    }
    if (curCard) {
      curCard.bodyLines.push(rawLine);
    }
  }
  if (curCard) {
    cards.push({
      title: curCard.title,
      ...(curCard.status ? { status: curCard.status } : {}),
      body: curCard.bodyLines.join("\n").trim(),
    });
  }
  return cards.length > 0 ? cards : null;
}

type ParsedArtifactFence = {
  lang: "mermaid" | "svg" | "html";
  title: string;
  code: string;
  rawMarkdown: string;
  /** 结尾的 ``` 已经到了。流式还没写完的 Mermaid 先按代码显示，不画半张图。 */
  closed: boolean;
};

export function parseArtifactFence(
  rawText: string,
): ParsedArtifactFence | null {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  let heading: string | undefined;
  let fenceStart = -1;
  let lang = "";
  let marker = "```";

  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] ?? "").trim();
    if (!l) continue;
    const hm = /^#{1,6}\s+(.+)$/.exec(l);
    if (hm && fenceStart === -1) {
      heading = hm[1]?.trim();
      continue;
    }
    const fm = /^(```+|~~~+)\s*([^\s`]*)?/.exec(l);
    if (fm) {
      fenceStart = i;
      marker = fm[1] ?? "```";
      lang = (fm[2] ?? "").toLowerCase();
      break;
    }
    break;
  }

  if (fenceStart === -1) return null;
  if (lang !== "mermaid" && lang !== "svg" && lang !== "html") return null;

  const bodyLines = lines.slice(fenceStart + 1);
  while (
    bodyLines.length > 0 &&
    (bodyLines[bodyLines.length - 1] ?? "").trim() === ""
  )
    bodyLines.pop();
  let closed = false;
  if (bodyLines.length > 0) {
    const last = (bodyLines[bodyLines.length - 1] ?? "").trim();
    if (last.length >= marker.length && last.replace(/[`~]/g, "") === "") {
      bodyLines.pop();
      closed = true;
    }
  }

  let title = heading;
  const firstBody = (bodyLines[0] ?? "").trim();
  const tm =
    /^(?:<!--\s*(?:标题|title)\s*[：:]\s*(.+?)\s*-->|(?:%%|\/\/)\s*(?:标题|title)\s*[：:]\s*(.+)|(?:标题|title)\s*[：:]\s*(.+))$/i.exec(
      firstBody,
    );
  if (tm) {
    title = (tm[1] ?? tm[2] ?? tm[3] ?? "").trim().slice(0, 44);
    bodyLines.shift();
  }

  const code = bodyLines.join("\n").trim();
  if (!code) return null;

  // 对 html 代码块：只对包含实际 HTML 标签的片段启用微应用预览
  if (lang === "html" && !/<[a-z][\s\S]*>/i.test(code)) {
    return null;
  }

  const defaultTitle =
    lang === "mermaid"
      ? t("bubbles.artifact.mermaid")
      : lang === "svg"
        ? t("bubbles.artifact.svg")
        : t("bubbles.artifact.html");

  return {
    lang,
    title: title || defaultTitle,
    code,
    rawMarkdown: rawText,
    closed,
  };
}

function parseActionPillSegment(
  rawText: string,
): { label: string; href: string } | null {
  const trimmed = rawText.trim();
  const match = STANDALONE_ACTION_PILL_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const label = match[1].replace(/[*_`~]+/g, "").trim();
  const href = match[2].trim();
  if (!label || !href) return null;
  return { label, href };
}

export function HarkActionPill({
  label,
  href,
}: {
  label: string;
  href: string;
}) {
  const lower = `${label} ${href}`.toLowerCase();
  const isGithub = href === GITHUB_CONNECT_HREF;
  const isGoogle = lower.includes("google") || lower.includes("gmail");
  const isCalendar = lower.includes("日历") || lower.includes("calendar");
  const isMail =
    lower.includes("邮箱") || lower.includes("邮件") || lower.includes("mail");
  const icon = isGithub ? (
    <IconBrandGithub
      aria-hidden="true"
      className="size-4 shrink-0 text-[var(--ink-1)]"
    />
  ) : isGoogle ? (
    <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 24 24">
      <path
        d="M21.805 10.023h-9.765v3.954h5.617c-.242 1.296-.977 2.391-2.086 3.125v2.594h3.375c1.977-1.82 3.117-4.5 3.117-7.688 0-.664-.062-1.305-.258-1.985z"
        fill="#4285F4"
      />
      <path
        d="M12.04 22c2.812 0 5.172-.93 6.898-2.523l-3.375-2.594c-.937.633-2.133 1.008-3.523 1.008-2.711 0-5.008-1.828-5.828-4.289H2.727v2.68C4.445 19.695 7.969 22 12.04 22z"
        fill="#34A853"
      />
      <path
        d="M6.212 13.602A5.996 5.996 0 0 1 5.89 11.99c0-.562.102-1.109.32-1.617V7.693H2.727A9.963 9.963 0 0 0 1.65 11.99c0 1.617.39 3.148 1.077 4.305l3.485-2.693z"
        fill="#FBBC05"
      />
      <path
        d="M12.04 5.969c1.531 0 2.906.523 3.992 1.562l2.992-2.992C17.204 2.844 14.852 1.98 12.04 1.98 7.969 1.98 4.445 4.285 2.727 7.693l3.485 2.68c.82-2.461 3.117-4.404 5.828-4.404z"
        fill="#EA4335"
      />
    </svg>
  ) : isCalendar ? (
    <IconCalendarEvent
      aria-hidden="true"
      className="size-4 shrink-0 text-[var(--accent-ink)]"
    />
  ) : isMail ? (
    <IconMail
      aria-hidden="true"
      className="size-4 shrink-0 text-[var(--accent-ink)]"
    />
  ) : (
    <IconSparkles
      aria-hidden="true"
      className="size-4 shrink-0 text-[var(--accent-ink)]"
    />
  );
  if (isGithub) return <GithubConnectPill icon={icon} label={label} />;
  return (
    <a
      className="hark-action-pill"
      data-surface="control"
      data-testid="hark-action-pill"
      href={href}
    >
      {icon}
      <span>{label}</span>
    </a>
  );
}

/** GitHub 连接卡：点了不跳设置页，就地弹设置里同一个令牌弹窗（令牌只发往服务器，不进对话）。 */
function GithubConnectPill({
  icon,
  label,
}: {
  icon: ReactNode;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const openedWhileConnectedRef = useRef(false);
  const conversation = useConversation();
  const connection = useQuery(githubQueryOptions());
  return (
    <>
      <button
        className="hark-action-pill"
        data-surface="control"
        data-testid="hark-action-pill"
        onClick={() => {
          openedWhileConnectedRef.current = connection.data?.status === "ok";
          setOpen(true);
        }}
        type="button"
      >
        {icon}
        <span>{label}</span>
      </button>
      <LazyGithubTokenDialog
        onConnected={(next) => {
          conversation?.ask(
            formatGithubConnectedPrompt(
              next.login,
              openedWhileConnectedRef.current,
            ),
          );
        }}
        onOpenChange={setOpen}
        open={open}
        replacing={Boolean(connection.data)}
      />
    </>
  );
}

const SegmentRow = memo(function SegmentRow({
  animateEntrance,
  reduce,
  transitionDelay,
  ...segmentProps
}: {
  animateEntrance: boolean;
  reduce: boolean;
  transitionDelay: number;
  segmentIndex: number;
  kind: BubbleSegment["kind"];
  text: string;
  title?: string | undefined;
  wide: boolean;
  joinTop?: boolean | undefined;
  joinBottom?: boolean | undefined;
  surfaceMode?: "bubble" | "embedded" | undefined;
  shortBubbleMinWidthPx?: number | undefined;
  components: Record<string, unknown>;
  quote?: string | undefined;
  targetMessageId?: string | undefined;
  streaming?: boolean | undefined;
  headerSlot?: ReactNode | undefined;
  footerSlot?: ReactNode | undefined;
}) {
  // 锁定挂载时的入场动画开关：历史消息与每条消息首段直接渲染普通 div，避免残留 motion.div 实例与
  // transform 合成层；实时新到段落用数值 y: 0 动画，结束后自动还原 transform: none，且不因后续
  // animate prop 变化卸载重挂载正文。
  const useMotionRef = useRef(animateEntrance);
  const transition = useMemo(
    () =>
      transitionDelay === 0
        ? ARRIVE_ZERO_TRANSITION
        : {
            delay: transitionDelay,
            duration: ENTRANCE_SECONDS,
            ease: EASE_OUT,
          },
    [transitionDelay],
  );
  if (!useMotionRef.current) {
    return (
      <div className="chat-bubble-arrive" data-slot="bubble-arriving">
        <Segment {...segmentProps} />
      </div>
    );
  }
  return (
    <motion.div
      animate={ARRIVE_ANIMATE}
      className="chat-bubble-arrive"
      data-slot="bubble-arriving"
      initial={reduce ? ARRIVE_INITIAL_PLAIN : ARRIVE_INITIAL_SLIDE}
      transition={transition}
    >
      <Segment {...segmentProps} />
    </motion.div>
  );
});

const Segment = memo(function Segment({
  segmentIndex,
  kind,
  text,
  title,
  wide,
  joinTop,
  joinBottom,
  surfaceMode = "bubble",
  shortBubbleMinWidthPx,
  components,
  quote,
  targetMessageId,
  streaming,
  headerSlot,
  footerSlot,
}: {
  segmentIndex: number;
  kind: BubbleSegment["kind"];
  text: string;
  title?: string | undefined;
  wide: boolean;
  joinTop?: boolean | undefined;
  joinBottom?: boolean | undefined;
  surfaceMode?: "bubble" | "embedded" | undefined;
  shortBubbleMinWidthPx?: number | undefined;
  components: Record<string, unknown>;
  quote?: string | undefined;
  targetMessageId?: string | undefined;
  streaming?: boolean | undefined;
  headerSlot?: ReactNode | undefined;
  footerSlot?: ReactNode | undefined;
}) {
  const t = useT();
  const explicitInteractionBlock = useMemo<InteractionBlockSpec | null>(
    () => (kind === "code" ? parseInteractionBlockFence(text) : null),
    [kind, text],
  );
  const statusCards = useMemo(
    () =>
      kind === "code" && !explicitInteractionBlock
        ? parseStatusCardsFence(text)
        : null,
    [explicitInteractionBlock, kind, text],
  );
  const artifact = useMemo(
    () =>
      kind === "code" && !explicitInteractionBlock && !statusCards
        ? parseArtifactFence(text)
        : null,
    [explicitInteractionBlock, kind, statusCards, text],
  );
  const interactionBlock = useMemo<InteractionBlockSpec | null>(() => {
    if (explicitInteractionBlock) return explicitInteractionBlock;
    const lifecycle = streaming ? "streaming" : "settled";
    const idPrefix = `seg:${segmentIndex}:${kind}`;
    if (kind === "draft") {
      return {
        id: `${idPrefix}:${title ?? ""}`,
        type: CONTENT_INTERACTION_TYPES.draft,
        schemaVersion: 1,
        family: "content",
        widthTier: "sub",
        surface: "bubble",
        lifecycle,
        origin: "builtin",
        payload: { text, title },
      };
    }
    if (kind === "doc") {
      return {
        id: `${idPrefix}:${title ?? ""}`,
        type: CONTENT_INTERACTION_TYPES.doc,
        schemaVersion: 1,
        family: "content",
        widthTier: "sub",
        surface: "bubble",
        lifecycle,
        origin: "builtin",
        payload: { text, title, components },
      };
    }
    if (kind === "brief") {
      return {
        id: `${idPrefix}:${title ?? ""}`,
        type: CONTENT_INTERACTION_TYPES.brief,
        schemaVersion: 1,
        family: "content",
        widthTier: "sub",
        surface: "bubble",
        lifecycle,
        origin: "builtin",
        payload: { text, title, components },
      };
    }
    if (statusCards) {
      return {
        id: `${idPrefix}:status`,
        type: CONTENT_INTERACTION_TYPES.statusGroup,
        schemaVersion: 1,
        family: "content",
        widthTier: statusCards.length > 1 ? "full" : "sub",
        surface: "bubble",
        lifecycle,
        origin: "builtin",
        payload: { cards: statusCards, components },
      };
    }
    if (artifact) {
      return {
        id: `${idPrefix}:artifact:${artifact.lang}`,
        type: CONTENT_INTERACTION_TYPES.artifact,
        schemaVersion: 1,
        family: "content",
        widthTier: "full",
        surface: "bubble",
        lifecycle,
        origin: "builtin",
        payload: { artifact, components },
      };
    }
    return null;
  }, [
    artifact,
    components,
    explicitInteractionBlock,
    kind,
    segmentIndex,
    statusCards,
    streaming,
    text,
    title,
  ]);

  const quoteNode = quote ? (
    <ReplyQuote
      allowTextFallback={!targetMessageId}
      excerpt={quote}
      label={t("bubbles.reply")}
      targetMessageId={targetMessageId}
    />
  ) : null;
  if (interactionBlock) {
    return (
      <>
        {quoteNode}
        <InteractionBlockRenderer block={interactionBlock} />
      </>
    );
  }
  if (kind === "text") {
    const actionPill = parseActionPillSegment(text);
    if (actionPill) {
      return (
        <>
          {quoteNode}
          <HarkActionPill href={actionPill.href} label={actionPill.label} />
        </>
      );
    }
  }
  const isEmbedded = surfaceMode === "embedded";
  const isDocFlow = wide;
  const bubbleTier = isEmbedded ? "embedded" : isDocFlow ? "doc" : "short";
  const bubbleSurface = isEmbedded ? "bare" : "bubble";
  const joinedTop = !isEmbedded && !isDocFlow && Boolean(joinTop);
  const joinedBottom = !isEmbedded && !isDocFlow && Boolean(joinBottom);
  const bubbleStyle =
    !isEmbedded && !isDocFlow && shortBubbleMinWidthPx
      ? { minWidth: `${shortBubbleMinWidthPx}px` }
      : undefined;

  return (
    <>
      {quoteNode}
      <Bubble
        align="start"
        bubbleTier={bubbleTier}
        className={
          isDocFlow
            ? "chat-doc-flow chat-turn-bubble w-full"
            : "chat-short-flow chat-turn-bubble"
        }
        data-cb-bubble={kind}
        joinBottom={joinedBottom}
        joinTop={joinedTop}
        style={bubbleStyle}
        surface={bubbleSurface}
        variant={isEmbedded ? "ghost" : "assistant"}
      >
        <BubbleContent
          bubbleTier={bubbleTier}
          className={isDocFlow ? "w-full" : undefined}
          joinBottom={joinedBottom}
          joinTop={joinedTop}
          surface={bubbleSurface}
        >
          {headerSlot ? (
            <div className="chat-bubble-process">{headerSlot}</div>
          ) : null}
          <SmoothStreamdown
            className="chat-prose"
            components={components as never}
            streaming={streaming}
          >
            {text}
          </SmoothStreamdown>
          {footerSlot ? (
            <div className="chat-bubble-notice">{footerSlot}</div>
          ) : null}
        </BubbleContent>
      </Bubble>
    </>
  );
});

/** 文档卡「展开全文 / 阅读全文」的图标：卡片每个 token 重渲，图标元素不变（P2-1）。 */
const DOC_MORE_TALL_ICON = (
  <IconChevronDown aria-hidden="true" className="size-3.5" />
);
const DOC_MORE_ICON = <IconMaximize aria-hidden="true" className="size-3.5" />;

/** 「追问」按钮的内容：流式时摘要每个 token 都变，图标和字不变，放模块级（P2-1）。 */
function followupContent(t: ReturnType<typeof useT>) {
  return (
    <>
      <IconMessageReply aria-hidden="true" className="size-3.5" />
      <span>{t("bubbles.followup")}</span>
    </>
  );
}

/** 卡片级「追问」按钮：将卡片标题和摘要塞入输入框引用栏。 */
function CardFollowupButtonImpl({
  title,
  snippet,
  source,
  onDone,
}: {
  title: string;
  snippet: string;
  source: string;
  onDone?: (() => void) | undefined;
}) {
  const t = useT();
  return (
    <button
      className="chat-card-followup-btn"
      data-testid="card-followup-btn"
      onClick={(e) => {
        e.stopPropagation();
        const summary = snippet.replace(/\s+/g, " ").trim().slice(0, 90);
        dispatchComposerQuote({
          text: summary
            ? t("bubbles.followupQuote", { title, summary })
            : title,
          source,
        });
        onDone?.();
      }}
      title={t("bubbles.followupTitle", { title })}
      type="button"
    >
      {followupContent(t)}
    </button>
  );
}

/** 草稿卡：要用户发出去的文字（微信、邮件、短信），一键复制；标题可选（560px 摘要档单层 16px）。 */
export function DraftCard({
  text,
  title,
}: {
  text: string;
  title?: string | undefined;
}) {
  const t = useT();
  const heading = title || t("bubbles.draft");
  return (
    <section
      aria-label={
        title ? t("bubbles.draftAria", { title }) : t("bubbles.draft")
      }
      className="chat-draft-card"
      data-surface="bubble"
      data-testid="chat-draft-card"
      data-width-tier="sub"
    >
      <header className="chat-draft-head">
        <span
          aria-hidden="true"
          className="chat-card-icon chat-card-icon-draft"
        >
          <IconPencil className="size-3.5" />
        </span>
        <span className="chat-draft-title">{heading}</span>
        <div className="ml-auto flex items-center gap-1">
          <CardFollowupButton
            snippet={text}
            source={t("bubbles.draftSource", { title: heading })}
            title={heading}
          />
          <CopyButton
            className="chat-draft-copy"
            size="sm"
            value={text}
            variant="ghost"
          >
            {t("common.copy")}
          </CopyButton>
        </div>
      </header>
      <div className="chat-draft-body">{text}</div>
    </section>
  );
}

/** 文档卡收起时的高度（px）：对齐 Hark summary-card 的约 6–7 行紧凑预览。 */
export const DOC_COLLAPSED_PX = 168;
/** `.chat-doc-body` 上下 padding 之和（14 + 12，styles.css）：内容高度 + 它 = 以前量的 scrollHeight。 */
export const DOC_BODY_PAD_Y = 26;
/** 内容（`.chat-doc-inner`）高度是否超过收起阈值——与以前 `scrollHeight > DOC_COLLAPSED_PX + 20` 等价。 */
export function docIsTall(innerHeight: number): boolean {
  return innerHeight + DOC_BODY_PAD_Y > DOC_COLLAPSED_PX + 20;
}

/**
 * 文档卡（DESIGN.md §76，Hark 的 summary-card 体验）：
 * 外层 24px 圆角深色毛玻璃卡片（padding: 8px, maxWidth: 440px）+ 顶部标题（悬停渐显追问/复制），
 * 内嵌 18px 圆角深色正文预览框（底部渐隐遮罩）；点击卡片任意非按钮区域弹出居中阅读文档窗（带顶部圆形收起按钮与大号衬线标题）。
 */
export function DocCard({
  text,
  title,
  components,
}: {
  text: string;
  title?: string | undefined;
  components: Record<string, unknown>;
}) {
  const t = useT();
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  const hasText = text.trim().length > 0;
  const hasTextRef = useRef(hasText);
  hasTextRef.current = hasText;
  /*
   * 量内容高度交给 ResizeObserver（DESIGN.md §106、FIX-PLAN 4c）：它在布局之后、绘制之前回调，读到的尺寸是
   * 浏览器已经算好的，不会像以前 useLayoutEffect 每个字读一次 scrollHeight 那样强制同步布局（流式时 474ms）。
   * 首次 observe 也在第一帧绘制前回调，打开对话时照旧不会「先展开再收起」。只有跨过阈值时 setTall 才真的重渲。
   */
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    if (typeof ResizeObserver === "undefined") {
      // 没有 RO 的环境（测试 / 老内核）：退回挂载时量一次。
      setTall(hasTextRef.current && docIsTall(el.offsetHeight));
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const height =
        entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      setTall(hasTextRef.current && docIsTall(height));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // 文字清空（极少）时 RO 可能不回调（高度本来就 0），这里兜底收起状态。
  if (!hasText && tall) setTall(false);
  const heading = title || t("bubbles.doc");
  const moreLabel = tall ? t("bubbles.expandFull") : t("bubbles.readFull");
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 卡片外层点击仅为指针快捷入口，键盘用户通过内部 .chat-doc-more 按钮打开全文 */}
      <section
        aria-label={title ? t("bubbles.docAria", { title }) : t("bubbles.doc")}
        className="chat-doc-card"
        data-surface="bubble"
        data-testid="chat-doc-card"
        data-width-tier="sub"
        onClick={(event) => {
          const sel =
            typeof window !== "undefined" ? window.getSelection() : null;
          if (sel && sel.toString().length > 0) return;
          if ((event.target as HTMLElement | null)?.closest("a, button"))
            return;
          setOpen(true);
        }}
      >
        <header className="chat-doc-head">
          <div className="chat-doc-head-main">
            <span
              aria-hidden="true"
              className="chat-card-icon chat-card-icon-doc"
            >
              <IconFileText className="size-3.5" />
            </span>
            <span className="chat-doc-title">{heading}</span>
          </div>
          <div className="chat-doc-head-actions shrink-0">
            <CardFollowupButton
              snippet={text}
              source={t("bubbles.docSource", { title: heading })}
              title={heading}
            />
            <CopyButton
              className="chat-draft-copy"
              size="sm"
              value={text}
              variant="ghost"
            >
              {t("common.copy")}
            </CopyButton>
          </div>
        </header>
        <div className="chat-doc-inset" data-surface="inset">
          <div
            className="chat-doc-body"
            data-collapsed={tall ? "true" : "false"}
            style={
              tall
                ? { maxHeight: DOC_COLLAPSED_PX }
                : {
                    maxHeight: DOC_COLLAPSED_PX,
                    maskImage: "none",
                    WebkitMaskImage: "none",
                  }
            }
          >
            <div className="chat-doc-inner" ref={inner}>
              <SmoothStreamdown components={components as never}>
                {text}
              </SmoothStreamdown>
            </div>
          </div>
          <button
            aria-expanded={open}
            aria-label={t("bubbles.docMoreAria", {
              label: moreLabel,
              title: heading,
            })}
            className="chat-doc-more"
            data-testid="chat-doc-more"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(true);
            }}
            type="button"
          >
            <span>{moreLabel}</span>
            {tall ? DOC_MORE_TALL_ICON : DOC_MORE_ICON}
          </button>
        </div>
      </section>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent className="chat-doc-dialog" showCloseButton={false}>
          <DialogHeader className="chat-doc-dialog-head">
            <div className="chat-doc-dialog-title-wrap">
              <button
                aria-label={t("bubbles.collapseDoc")}
                className="chat-doc-collapse-btn"
                data-testid="chat-doc-collapse-btn"
                onClick={() => setOpen(false)}
                title={t("bubbles.collapseDocTitle")}
                type="button"
              >
                <svg
                  aria-hidden="true"
                  className="size-4"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <path
                    d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                  />
                </svg>
              </button>
              <DialogTitle className="sr-only">{heading}</DialogTitle>
            </div>
            <div className="flex items-center gap-1.5">
              <CardFollowupButton
                onDone={() => setOpen(false)}
                snippet={text}
                source={t("bubbles.docSource", { title: heading })}
                title={heading}
              />
              <CopyButton
                className="chat-draft-copy"
                size="sm"
                value={text}
                variant="ghost"
              >
                {t("common.copy")}
              </CopyButton>
            </div>
          </DialogHeader>
          <div className="chat-doc-dialog-body">
            <h1 className="chat-doc-sheet-title">{heading}</h1>
            <div className="chat-doc-inner">
              <SmoothStreamdown components={components as never}>
                {text}
              </SmoothStreamdown>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export type HtmlSandboxTheme = {
  isDark: boolean;
  stageBg: string;
  ink1: string;
  ink2: string;
  ink3: string;
  line: string;
  insetBg: string;
  accent: string;
};

const LIGHT_SANDBOX_THEME: HtmlSandboxTheme = {
  isDark: false,
  stageBg: "#ffffff",
  ink1: "#0b1220",
  ink2: "#172234",
  ink3: "#253348",
  line: "rgba(15, 23, 42, 0.1)",
  insetBg: "#f4f5f7",
  accent: "#2563eb",
};

const DARK_SANDBOX_THEME: HtmlSandboxTheme = {
  isDark: true,
  stageBg: "#111a2e",
  ink1: "#f8fafc",
  ink2: "#eaf0f8",
  ink3: "#d8e2f0",
  line: "rgba(248, 250, 252, 0.1)",
  insetBg: "#1d2b45",
  accent: "#74aeff",
};

function readHostSandboxTheme(): HtmlSandboxTheme {
  if (typeof document === "undefined") return LIGHT_SANDBOX_THEME;
  const root = document.documentElement;
  if (!root) return LIGHT_SANDBOX_THEME;
  const isDark = root.classList.contains("dark");
  const fallback = isDark ? DARK_SANDBOX_THEME : LIGHT_SANDBOX_THEME;
  if (
    typeof window === "undefined" ||
    typeof window.getComputedStyle !== "function"
  ) {
    return fallback;
  }
  const style = window.getComputedStyle(root);
  const pick = (token: string, def: string) =>
    style.getPropertyValue(token).trim() || def;
  return {
    isDark,
    stageBg: pick("--stage-bg", fallback.stageBg),
    ink1: pick("--ink-1", fallback.ink1),
    ink2: pick("--ink-2", fallback.ink2),
    ink3: pick("--ink-3", fallback.ink3),
    line: pick("--line", fallback.line),
    insetBg: pick("--inset-bg", fallback.insetBg),
    accent: pick("--accent", fallback.accent),
  };
}

/**
 * 构建亮/暗主题自适应的 HTML 沙箱文档：
 * 注入 `color-scheme` 与宿主的 `--stage-bg`/`--ink-1`/`--line`/`--accent` 变量，
 * 根治浅色白底浅灰字与暗色黑底黑字问题。
 */
export function buildHtmlSandboxDoc(
  code: string,
  theme: HtmlSandboxTheme = readHostSandboxTheme(),
): string {
  const scheme = theme.isDark ? "dark" : "light";
  const themeStyle = `<meta name="color-scheme" content="${scheme}" />
<style data-chisabot-sandbox-theme="true">
  :root {
    color-scheme: ${scheme};
    --stage-bg: ${theme.stageBg};
    --ink-1: ${theme.ink1};
    --ink-2: ${theme.ink2};
    --ink-3: ${theme.ink3};
    --line: ${theme.line};
    --inset-bg: ${theme.insetBg};
    --accent: ${theme.accent};
  }
  * { box-sizing: border-box; outline: none; }
  *:focus, *:focus-visible, *:focus-within { outline: none; }
  ::placeholder { color: color-mix(in srgb, var(--ink-1) 40%, transparent); opacity: 1; }
  html, body {
    background-color: var(--stage-bg);
    color: var(--ink-1);
  }
  body {
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.55;
  }
  a { color: var(--accent); }
  hr { border: 0; border-top: 1px solid var(--line); }
</style>`;

  if (/<html[\s>]/i.test(code)) {
    if (/<head[\s>]/i.test(code)) {
      return code.replace(/<head([^>]*)>/i, `<head$1>\n${themeStyle}`);
    }
    return code.replace(
      /<html([^>]*)>/i,
      `<html$1>\n<head>${themeStyle}</head>`,
    );
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${themeStyle}
</head>
<body>
${code}
</body>
</html>`;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
/** 卡片内只允许引用文档内的片段（`#id`）。 */
const SVG_LOCAL_REF = /^#[\w.:-]*$/;
/** `<image>` / `<feImage>` 额外允许内嵌位图；data:image/svg+xml、外部地址一律不行。 */
const SVG_EMBEDDED_RASTER =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]*$/i;
const SVG_URL_ATTRS = new Set(["href", "xlink:href", "src"]);

/**
 * DOMPurify（SVG profile）的配置。DOMPurify 本身已经不放行 `<script>` / `<foreignObject>` /
 * `<animate>` / `<set>` 和所有 `on*` 属性；这里再显式列一遍，免得以后放宽 profile 时漏掉。
 * `<use>` 不在 DOMPurify 的 SVG 白名单里，单独放行，它的 href 由下面的钩子限制成 `#id`。
 */
const SVG_PURIFY_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  ADD_TAGS: ["use"],
  // animateTransform / animateMotion 的取值。能改 href 的 <animate> / <set> 已经整个禁掉，这几个属性只影响变换和位移。
  ADD_ATTR: ["from", "to", "by"],
  FORBID_TAGS: [
    "script",
    "foreignObject",
    "iframe",
    "object",
    "embed",
    "animate",
    "set",
    "handler",
    "listener",
  ],
  ALLOW_DATA_ATTR: false,
  RETURN_DOM_FRAGMENT: true as const,
};

type SvgPurifier = ReturnType<typeof DOMPurify>;
type SvgWindow = Window & typeof globalThis;
let svgPurifier: { win: SvgWindow; purifier: SvgPurifier } | null = null;

/** 每个 window 一个独立实例：钩子只挂在这个实例上，不影响别处（如 docx 预览）对 DOMPurify 的使用。 */
function getSvgPurifier(win: SvgWindow): SvgPurifier | null {
  if (svgPurifier?.win === win) return svgPurifier.purifier;
  const purifier = DOMPurify(win as unknown as Parameters<typeof DOMPurify>[0]);
  if (!purifier.isSupported) return null;
  purifier.addHook("uponSanitizeAttribute", (node, data) => {
    if (!SVG_URL_ATTRS.has(data.attrName.toLowerCase())) return;
    const value = data.attrValue.trim();
    const tag = node.nodeName.toLowerCase();
    const allowed =
      SVG_LOCAL_REF.test(value) ||
      ((tag === "image" || tag === "feimage") &&
        SVG_EMBEDDED_RASTER.test(value));
    if (!allowed) data.keepAttr = false;
  });
  svgPurifier = { win, purifier };
  return purifier;
}

/**
 * 净化 ```svg 围栏里的 SVG（审查 S1）：交给 DOMPurify（SVG + SVG filters profile）按白名单清洗，
 * 再用 XMLSerializer 输出成合法的独立 SVG 文档。返回值只给 {@link svgMarkupToDataUrl} 当图片用，
 * 不再插进页面 DOM —— 即便以后白名单有漏洞，图片上下文里的 SVG 也不执行脚本、不加载外部资源、
 * 样式也漏不到主页面。
 *
 * 以前的正则清洗器只认前面带空白的 `on*` 属性，`<image/onerror=…>`、`<animate/onbegin=…>` 能原样通过。
 * 没有 DOM（DOMPurify 不可用）或清洗后根节点不是 `<svg>` 时返回 null，宁可不画也不放行。
 * `win` 只给测试传 jsdom 用（happy-dom 的 nodeName 让 DOMPurify 把所有元素都当成未知标签）。
 */
export function sanitizeSvgMarkup(
  raw: string,
  win: SvgWindow | undefined = typeof window === "undefined"
    ? undefined
    : window,
): string | null {
  const m = /<svg[\s\S]*<\/svg>/i.exec(raw);
  if (!m || !win) return null;
  const purifier = getSvgPurifier(win);
  if (!purifier) return null;
  const fragment = purifier.sanitize(m[0], SVG_PURIFY_CONFIG);
  const root = fragment.firstElementChild;
  if (!root || root.namespaceURI !== SVG_NS || root.localName !== "svg")
    return null;
  let svg = new win.XMLSerializer().serializeToString(root);
  // 独立的 SVG 图片必须带命名空间声明，否则浏览器按 XML 解析失败、显示成破图。
  if (!/^<svg\b[^>]*\sxmlns="/.test(svg))
    svg = svg.replace(/^<svg\b/, `<svg xmlns="${SVG_NS}"`);
  if (svg.includes("xlink:") && !/^<svg\b[^>]*\sxmlns:xlink="/.test(svg)) {
    svg = svg.replace(/^<svg\b/, `<svg xmlns:xlink="${XLINK_NS}"`);
  }
  return svg;
}

/**
 * Mermaid 卡片：本地 mermaid-lite 渲染出的 SVG 再过一遍同一个 purifier 才内联插入。
 * mermaid-lite 用 `<text>` 放标签（没有 foreignObject / htmlLabels），标签文字经过转义；
 * 这一遍是兜底，渲染器将来出漏洞也不会把节点标签里的 `<img onerror>`、`<script>` 带进页面。
 * 继续内联（不走 <img>），所以 `currentColor` / CSS 变量照常跟随主题。
 */
export function sanitizedMermaidSvg(
  code: string,
  win: SvgWindow | undefined = typeof window === "undefined"
    ? undefined
    : window,
): string | null {
  const raw = renderMermaidToSvg(code);
  return raw ? sanitizeSvgMarkup(raw, win) : null;
}

/** 净化后的 SVG 转成 `<img>` 能用的 data URL（图片上下文：不跑脚本、不发请求、样式隔离）。 */
export function svgMarkupToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Mermaid / SVG / HTML 微应用内联渲染卡：
 * 支持「预览 / 源码」一键切换、点击放大弹窗交互、以及卡片级「追问」。
 */
export function ArtifactCard({
  artifact,
  components,
}: {
  artifact: ParsedArtifactFence;
  components: Record<string, unknown>;
}) {
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [open, setOpen] = useState(false);
  const t = useT();
  const [sandboxTheme, setSandboxTheme] = useState<HtmlSandboxTheme>(() =>
    readHostSandboxTheme(),
  );

  useExternalConnection(
    artifact.lang === "html" && typeof MutationObserver !== "undefined"
      ? "artifact-html-theme"
      : null,
    () => {
      if (typeof document === "undefined" || !document.documentElement) {
        return undefined;
      }
      const syncTheme = () => {
        const next = readHostSandboxTheme();
        setSandboxTheme((prev) =>
          prev.isDark === next.isDark &&
          prev.stageBg === next.stageBg &&
          prev.ink1 === next.ink1 &&
          prev.accent === next.accent
            ? prev
            : next,
        );
      };
      syncTheme();
      const observer = new MutationObserver(syncTheme);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-material"],
      });
      return () => observer.disconnect();
    },
  );

  const renderedSvg = useMemo(() => {
    // 没闭合（还在流式）或 mermaid-lite 认不出 / 解析不了：返回空串，下面回退成代码块。
    if (artifact.lang === "mermaid" && artifact.closed) {
      return sanitizedMermaidSvg(artifact.code) ?? "";
    }
    return "";
  }, [artifact.lang, artifact.code, artifact.closed]);

  const svgImageUrl = useMemo(() => {
    if (artifact.lang !== "svg") return "";
    const svg = sanitizeSvgMarkup(artifact.code);
    return svg ? svgMarkupToDataUrl(svg) : "";
  }, [artifact.lang, artifact.code]);

  const htmlDoc = useMemo(
    () =>
      artifact.lang === "html"
        ? buildHtmlSandboxDoc(artifact.code, sandboxTheme)
        : "",
    [artifact.lang, artifact.code, sandboxTheme],
  );
  const htmlFrameUrl = useSandboxFrameUrl(htmlDoc);

  const badgeLabel =
    artifact.lang === "mermaid"
      ? "MERMAID"
      : artifact.lang === "svg"
        ? "SVG"
        : "HTML APP";

  // 源码 / 回退显示：Mermaid 按纯文本代码块显示。交给 Streamdown 的 ```mermaid 会走它自带的
  // Mermaid 渲染（另一套库，认不出的图是一块空白），回退的本意是让人看到原文。
  const codeMarkdown = useMemo(() => {
    if (artifact.lang !== "mermaid") return artifact.rawMarkdown;
    const longest = Math.max(
      2,
      ...(artifact.code.match(/`+/g) ?? []).map((m) => m.length),
    );
    const fence = "`".repeat(longest + 1);
    return `${fence}text\n${artifact.code}\n${fence}`;
  }, [artifact.lang, artifact.code, artifact.rawMarkdown]);

  const renderPreview = (inModal = false) => {
    if (artifact.lang === "html") {
      return (
        <iframe
          className={
            inModal
              ? "chat-artifact-iframe chat-artifact-iframe-modal"
              : "chat-artifact-iframe"
          }
          data-testid="artifact-html-preview"
          sandbox="allow-scripts"
          src={htmlFrameUrl ?? undefined}
          title={artifact.title}
        />
      );
    }
    if (svgImageUrl && inModal) {
      return (
        <LazyDiagramZoom naturalWidth={svgNaturalWidth(artifact.code)}>
          <div
            className="chat-artifact-svg chat-artifact-svg-modal"
            data-testid="artifact-svg-preview"
          >
            <img
              alt={artifact.title}
              data-testid="artifact-svg-image"
              decoding="async"
              draggable={false}
              src={svgImageUrl}
              style={{ width: "100%", height: "auto" }}
            />
          </div>
        </LazyDiagramZoom>
      );
    }
    if (svgImageUrl) {
      // 用户 / 模型给的 SVG 只当图片显示，不进主页面 DOM（审查 S1）。
      return (
        <div
          className={
            inModal
              ? "chat-artifact-svg chat-artifact-svg-modal"
              : "chat-artifact-svg"
          }
          data-testid="artifact-svg-preview"
        >
          <img
            alt={artifact.title}
            data-testid="artifact-svg-image"
            decoding="async"
            draggable={false}
            src={svgImageUrl}
            style={{ maxWidth: "100%", height: "auto" }}
          />
        </div>
      );
    }
    if (renderedSvg && inModal) {
      // 弹窗里去掉 SVG 自带的 max-width，宽度交给缩放容器。
      return (
        <LazyDiagramZoom naturalWidth={svgNaturalWidth(renderedSvg)}>
          <div
            aria-label={
              artifact.title
                ? t("bubbles.chartAria", { title: artifact.title })
                : t("bubbles.mermaidChart")
            }
            className="chat-artifact-svg chat-artifact-svg-modal"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: 同下——sanitizedMermaidSvg 过 DOMPurify 的输出，正则是删字不是注入
            dangerouslySetInnerHTML={{
              __html: renderedSvg.replace(/max-width:\s*[\d.]+px;?\s*/, ""),
            }}
            data-testid="artifact-svg-preview"
            role="img"
          />
        </LazyDiagramZoom>
      );
    }
    if (renderedSvg) {
      return (
        <div
          aria-label={
            artifact.title
              ? t("bubbles.chartAria", { title: artifact.title })
              : t("bubbles.mermaidChart")
          }
          className={
            inModal
              ? "chat-artifact-svg chat-artifact-svg-modal"
              : "chat-artifact-svg"
          }
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid 矢量预览：本地渲染器输出且已过 DOMPurify（sanitizedMermaidSvg）；用户 SVG 走上面的 <img>
          dangerouslySetInnerHTML={{ __html: renderedSvg }}
          data-testid="artifact-svg-preview"
          role="img"
        />
      );
    }
    return (
      <div className="chat-doc-inner p-3">
        <SmoothStreamdown components={components as never}>
          {codeMarkdown}
        </SmoothStreamdown>
      </div>
    );
  };

  const tabIdPrefix = useId();
  const previewTabId = `${tabIdPrefix}-tab-preview`;
  const codeTabId = `${tabIdPrefix}-tab-code`;
  const panelId = `${tabIdPrefix}-panel`;
  const tabKeys = useSegmentedKeys<"preview" | "code">({
    value: tab,
    values: ["preview", "code"],
    onChange: setTab,
  });

  return (
    <>
      <section
        aria-label={`${artifact.title} (${badgeLabel})`}
        className="chat-doc-card chat-artifact-card"
        data-artifact-lang={artifact.lang}
        data-cb-bubble="code"
        data-surface="bubble"
        data-testid="chat-artifact-card"
        data-width-tier="full"
      >
        <header className="chat-doc-head">
          <div className="chat-doc-head-main">
            <span className="chat-artifact-badge">{badgeLabel}</span>
            <span className="chat-doc-title">{artifact.title}</span>
          </div>
          <div className="chat-doc-head-actions">
            <div
              aria-label={t("bubbles.viewSwitchAria", {
                title: artifact.title,
              })}
              className="chat-artifact-tabs"
              ref={tabKeys.groupRef}
              role="tablist"
              {...tabKeys.groupProps}
            >
              <button
                aria-controls={panelId}
                aria-selected={tab === "preview"}
                className="chat-artifact-tab"
                data-active={tab === "preview" || undefined}
                data-testid="artifact-tab-preview"
                id={previewTabId}
                onClick={() => setTab("preview")}
                role="tab"
                tabIndex={tabKeys.itemTabIndex("preview")}
                type="button"
              >
                <IconEye aria-hidden="true" className="size-3.5" />
                <span>{t("bubbles.preview")}</span>
              </button>
              <button
                aria-controls={panelId}
                aria-selected={tab === "code"}
                className="chat-artifact-tab"
                data-active={tab === "code" || undefined}
                data-testid="artifact-tab-code"
                id={codeTabId}
                onClick={() => setTab("code")}
                role="tab"
                tabIndex={tabKeys.itemTabIndex("code")}
                type="button"
              >
                <IconCode aria-hidden="true" className="size-3.5" />
                <span>{t("bubbles.source")}</span>
              </button>
            </div>
            <CardFollowupButton
              snippet={artifact.code}
              source={`${badgeLabel} · ${artifact.title}`}
              title={artifact.title}
            />
            <CopyButton
              className="chat-draft-copy"
              size="sm"
              value={artifact.code}
              variant="ghost"
            >
              {t("common.copy")}
            </CopyButton>
            <button
              aria-label={t("bubbles.fullscreen")}
              className="chat-card-followup-btn"
              data-testid="artifact-expand-btn"
              onClick={() => setOpen(true)}
              title={t("bubbles.zoom")}
              type="button"
            >
              <IconMaximize aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        </header>
        <div
          aria-labelledby={tab === "preview" ? previewTabId : codeTabId}
          className="chat-doc-inset chat-artifact-inset"
          data-surface="inset"
          id={panelId}
          role="tabpanel"
        >
          <ContentEnter key={tab}>
            {tab === "preview" ? (
              renderPreview(false)
            ) : (
              <div className="chat-doc-inner p-3">
                <SmoothStreamdown components={components as never}>
                  {codeMarkdown}
                </SmoothStreamdown>
              </div>
            )}
          </ContentEnter>
        </div>
      </section>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent
          className={
            artifact.lang === "html"
              ? "chat-doc-dialog"
              : "chat-doc-dialog chat-artifact-dialog"
          }
        >
          <DialogHeader className="chat-doc-dialog-head">
            <div className="chat-doc-dialog-title-wrap">
              <span className="chat-artifact-badge">{badgeLabel}</span>
              <DialogTitle className="truncate">{artifact.title}</DialogTitle>
            </div>
            <div className="mr-7 flex items-center gap-1.5">
              <CardFollowupButton
                onDone={() => setOpen(false)}
                snippet={artifact.code}
                source={`${badgeLabel} · ${artifact.title}`}
                title={artifact.title}
              />
              <CopyButton
                className="chat-draft-copy"
                size="sm"
                value={artifact.code}
                variant="ghost"
              >
                {t("common.copy")}
              </CopyButton>
            </div>
          </DialogHeader>
          <div className="chat-doc-dialog-body">{renderPreview(true)}</div>
        </DialogContent>
      </Dialog>
    </>
  );
}

type BriefSection = {
  heading: string;
  items: string[];
  kind: "calendar" | "mail" | "reminder" | "highlight";
};

function parseBriefBody(raw: string, fallbackTitle?: string) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let title = fallbackTitle || t("bubbles.brief.title");
  let dateStr = "";
  let weather = "";
  let greeting = "";
  const sections: BriefSection[] = [];
  let curSection: BriefSection | null = null;

  const inferKind = (h: string): BriefSection["kind"] => {
    if (/日程|日历|会议|calendar|agenda|schedule/i.test(h)) return "calendar";
    if (/邮件|收件箱|信件|mail|inbox|email/i.test(h)) return "mail";
    if (/提醒|待办|定时|todo|reminder|task/i.test(h)) return "reminder";
    return "highlight";
  };

  for (const rawLine of lines) {
    const l = rawLine.trim();
    if (!l) continue;
    const meta =
      /^(日期|date|天气|weather|问候|导语|greeting|标题|title)\s*[：:]\s*(.+)$/i.exec(
        l,
      );
    if (meta?.[1] && meta[2] && sections.length === 0 && !curSection) {
      const k = meta[1].toLowerCase();
      const v = meta[2].trim();
      if (k === "标题" || k === "title") title = v;
      else if (k === "日期" || k === "date") dateStr = v;
      else if (k === "天气" || k === "weather") weather = v;
      else if (k === "问候" || k === "导语" || k === "greeting") greeting = v;
      continue;
    }
    const hm = /^#{1,4}\s+(.+)$/.exec(l);
    if (hm?.[1]) {
      const h = hm[1].trim();
      curSection = { heading: h, items: [], kind: inferKind(h) };
      sections.push(curSection);
      continue;
    }
    const cleanInline = (s: string) =>
      s
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .trim();
    const bm = /^(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(l);
    if (bm?.[1]) {
      if (!curSection) {
        curSection = {
          heading: t("bubbles.brief.highlights"),
          items: [],
          kind: "highlight",
        };
        sections.push(curSection);
      }
      curSection.items.push(cleanInline(bm[1]));
      continue;
    }
    if (!curSection && !greeting) {
      greeting = cleanInline(l);
    } else if (curSection) {
      curSection.items.push(cleanInline(l));
    }
  }

  return { title, dateStr, weather, greeting, sections };
}

/**
 * 每日晨报卡片（CB-014，Hark 风格杂志式晨报）：
 * 聚合天气、今日日程、未读邮件、定时提醒与重点事项，支持卡片追问与弹窗精读。
 */
export function BriefCard({
  text,
  title,
  components,
}: {
  text: string;
  title?: string | undefined;
  components: Record<string, unknown>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => parseBriefBody(text, title), [text, title]);

  return (
    <>
      <section
        aria-label={parsed.title}
        className="chat-brief-card"
        data-surface="bubble"
        data-testid="chat-brief-card"
        data-width-tier="sub"
      >
        <header className="chat-brief-hero">
          <div className="chat-brief-hero-top">
            <div className="chat-brief-badge">
              <IconSun
                aria-hidden="true"
                className="size-4 text-[var(--sem-warn)]"
              />
              <span>{t("bubbles.brief.title")}</span>
            </div>
            <div className="flex items-center gap-1.5">
              {parsed.weather ? (
                <span
                  className="chat-brief-weather"
                  data-testid="brief-weather-pill"
                >
                  {parsed.weather}
                </span>
              ) : null}
              <CardFollowupButton
                snippet={parsed.greeting || text}
                source={t("bubbles.brief.source", { title: parsed.title })}
                title={parsed.title}
              />
            </div>
          </div>
          <div className="chat-brief-title-row">
            <h3 className="chat-brief-title">{parsed.title}</h3>
            {parsed.dateStr ? (
              <span className="chat-brief-date">{parsed.dateStr}</span>
            ) : null}
          </div>
          {parsed.greeting ? (
            <p className="chat-brief-greeting">{parsed.greeting}</p>
          ) : null}
        </header>

        <div className="chat-brief-grid">
          {parsed.sections.length > 0 ? (
            parsed.sections.slice(0, 4).map((sec, idx) => (
              <div
                className="chat-brief-tile"
                data-brief-kind={sec.kind}
                data-surface="inset"
                // biome-ignore lint/suspicious/noArrayIndexKey: 从静态晨报文本解析的固定节段列表，只读渲染不重排且标题可能重复
                key={idx}
              >
                <div className="chat-brief-tile-head">
                  {sec.kind === "calendar" ? (
                    <IconCalendarEvent
                      aria-hidden="true"
                      className="size-3.5 text-[var(--task-info)]"
                    />
                  ) : sec.kind === "mail" ? (
                    <IconMail
                      aria-hidden="true"
                      className="size-3.5 text-[var(--accent-ink)]"
                    />
                  ) : (
                    <IconSparkles
                      aria-hidden="true"
                      className="size-3.5 text-[var(--sem-warn)]"
                    />
                  )}
                  <span className="chat-brief-tile-title">{sec.heading}</span>
                </div>
                <ul className="chat-brief-tile-list">
                  {sec.items.slice(0, 3).map((item, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 从晨报节段解析的只读摘要条目，按文本顺序展示不会增删或重排
                    <li key={j}>{item}</li>
                  ))}
                </ul>
              </div>
            ))
          ) : (
            <div className="chat-doc-inner p-3">
              <SmoothStreamdown components={components as never}>
                {text}
              </SmoothStreamdown>
            </div>
          )}
        </div>

        <button
          className="chat-doc-more chat-brief-more"
          data-testid="chat-brief-more"
          onClick={() => setOpen(true)}
          type="button"
        >
          <span>{t("bubbles.brief.expand")}</span>
          <IconMaximize aria-hidden="true" className="size-3.5" />
        </button>
      </section>

      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent
          className="chat-doc-dialog"
          data-testid="chat-brief-dialog"
        >
          <DialogHeader className="chat-doc-dialog-head">
            <div className="chat-doc-dialog-title-wrap">
              <IconSun
                aria-hidden="true"
                className="size-4 shrink-0 text-[var(--sem-warn)]"
              />
              <DialogTitle className="truncate">{parsed.title}</DialogTitle>
              {parsed.weather ? (
                <span className="chat-brief-weather ml-2">
                  {parsed.weather}
                </span>
              ) : null}
            </div>
            <div className="mr-7 flex items-center gap-1.5">
              <CardFollowupButton
                onDone={() => setOpen(false)}
                snippet={parsed.greeting || text}
                source={t("bubbles.brief.source", { title: parsed.title })}
                title={parsed.title}
              />
              <CopyButton
                className="chat-draft-copy"
                size="sm"
                value={text}
                variant="ghost"
              >
                {t("common.copy")}
              </CopyButton>
            </div>
          </DialogHeader>
          <div className="chat-doc-dialog-body">
            <div className="chat-doc-inner">
              <SmoothStreamdown components={components as never}>
                {text}
              </SmoothStreamdown>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * `:::group` / `:::card{title="..." status="..."}` 结构化状态卡片与多卡片矩阵：
 * 用于连接器全景、主动巡检动态、邮件代发确认卡片、记忆整理报告与知识库检索结果。
 */
export function StatusCardGroup({
  cards,
  components,
}: {
  cards: ParsedStatusCard[];
  components: Record<string, unknown>;
}) {
  const t = useT();
  const singleCard = cards.length === 1 ? cards[0] : undefined;
  if (singleCard) {
    const card = singleCard;
    return (
      <section
        aria-label={card.title}
        className="chat-doc-card w-full"
        data-surface="bubble"
        data-testid="chat-status-card"
        data-width-tier="sub"
      >
        <header className="chat-doc-head items-start">
          <div className="chat-doc-head-main min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="chat-doc-title whitespace-normal break-words font-semibold">
              {card.title}
            </span>
            {card.status ? (
              <span className="chat-brief-weather shrink-0 text-[11px]">
                {card.status}
              </span>
            ) : null}
          </div>
          <div className="chat-doc-head-actions shrink-0">
            <CardFollowupButton
              snippet={card.body || card.title}
              source={card.title}
              title={card.title}
            />
            <CopyButton
              className="chat-draft-copy"
              size="sm"
              value={card.body}
              variant="ghost"
            >
              {t("common.copy")}
            </CopyButton>
          </div>
        </header>
        <div className="chat-doc-inset p-3.5" data-surface="inset">
          <div className="chat-doc-inner text-sm">
            <SmoothStreamdown components={components as never}>
              {card.body}
            </SmoothStreamdown>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div
      className="chat-status-group grid w-full grid-cols-1 gap-3 sm:grid-cols-2"
      data-testid="chat-status-card-group"
      data-width-tier="full"
    >
      {cards.map((card, idx) => (
        <section
          aria-label={card.title}
          className="chat-doc-card w-full"
          data-surface="bubble"
          data-testid="chat-status-card"
          data-width-tier="full"
          // biome-ignore lint/suspicious/noArrayIndexKey: 从消息正文解析的静态卡片列表，按文档顺序只读展示且标题可能重复
          key={idx}
        >
          <header className="chat-doc-head items-start">
            <div className="chat-doc-head-main min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="chat-doc-title whitespace-normal break-words font-semibold">
                {card.title}
              </span>
              {card.status ? (
                <span className="chat-brief-weather shrink-0 text-[11px]">
                  {card.status}
                </span>
              ) : null}
            </div>
            <div className="chat-doc-head-actions shrink-0">
              <CardFollowupButton
                snippet={card.body || card.title}
                source={card.title}
                title={card.title}
              />
            </div>
          </header>
          <div className="chat-doc-inset p-3" data-surface="inset">
            <div className="chat-doc-inner text-xs leading-relaxed">
              <SmoothStreamdown components={components as never}>
                {card.body}
              </SmoothStreamdown>
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
CardFollowupButtonImpl.displayName = "CardFollowupButton";
const CardFollowupButton = memo(CardFollowupButtonImpl);

type DraftBlockPayload = { text?: unknown; title?: unknown };
type DocOrBriefBlockPayload = {
  text?: unknown;
  title?: unknown;
  components?: Record<string, unknown>;
};
type ArtifactBlockPayload = {
  artifact?: ParsedArtifactFence;
  components?: Record<string, unknown>;
};
type StatusGroupBlockPayload = {
  cards?: ParsedStatusCard[];
  components?: Record<string, unknown>;
};

let contentRenderersRegistered = false;

/** 将家族 ④ 内置内容功能卡注册进统一 `interaction-registry.tsx`（幂等）。 */
export function registerBuiltinContentCardRenderers(): void {
  if (contentRenderersRegistered) return;
  contentRenderersRegistered = true;

  registerInteractionRenderer<DraftBlockPayload>(
    CONTENT_INTERACTION_TYPES.draft,
    ({ block }) => (
      <DraftCard
        text={typeof block.payload?.text === "string" ? block.payload.text : ""}
        title={
          typeof block.payload?.title === "string"
            ? block.payload.title
            : undefined
        }
      />
    ),
  );

  registerInteractionRenderer<DocOrBriefBlockPayload>(
    CONTENT_INTERACTION_TYPES.doc,
    ({ block }) => (
      <DocCard
        components={block.payload?.components ?? EMPTY_COMPONENTS}
        text={typeof block.payload?.text === "string" ? block.payload.text : ""}
        title={
          typeof block.payload?.title === "string"
            ? block.payload.title
            : undefined
        }
      />
    ),
  );

  registerInteractionRenderer<DocOrBriefBlockPayload>(
    CONTENT_INTERACTION_TYPES.brief,
    ({ block }) => (
      <BriefCard
        components={block.payload?.components ?? EMPTY_COMPONENTS}
        text={typeof block.payload?.text === "string" ? block.payload.text : ""}
        title={
          typeof block.payload?.title === "string"
            ? block.payload.title
            : undefined
        }
      />
    ),
  );

  registerInteractionRenderer<ArtifactBlockPayload>(
    CONTENT_INTERACTION_TYPES.artifact,
    ({ block }) => {
      const artifact = block.payload?.artifact;
      if (!artifact) return null;
      return (
        <ArtifactCard
          artifact={artifact}
          components={block.payload?.components ?? EMPTY_COMPONENTS}
        />
      );
    },
  );

  registerInteractionRenderer<StatusGroupBlockPayload>(
    CONTENT_INTERACTION_TYPES.statusGroup,
    ({ block }) => {
      const cards = Array.isArray(block.payload?.cards)
        ? block.payload.cards
        : [];
      if (cards.length === 0) return null;
      return (
        <StatusCardGroup
          cards={cards}
          components={block.payload?.components ?? EMPTY_COMPONENTS}
        />
      );
    },
  );
}

registerBuiltinContentCardRenderers();
