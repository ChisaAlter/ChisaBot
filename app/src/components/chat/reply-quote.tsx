import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { t, useT } from "@/lib/i18n";
import { smoothScrollIntoView } from "@/lib/motion";
import { cn } from "@/lib/utils";
import "./turn-timeline.css";

const activeFlashTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

export const QUOTED_HIGHLIGHT_NAME = "chisabot-quoted";
export const QUOTE_FLASH_HIGHLIGHT_NAME = "chisabot-quote-flash";
const HIGHLIGHT_STYLE_ID = "chisabot-quote-highlights-style";

type HighlightLike = object;
type HighlightConstructorLike = new (
  ...ranges: AbstractRange[]
) => HighlightLike;
type HighlightRegistryLike = {
  set(name: string, highlight: HighlightLike): void;
  delete(name: string): boolean;
  has?(name: string): boolean;
};

function getHighlightApi(): {
  registry: HighlightRegistryLike;
  HighlightCtor: HighlightConstructorLike;
} | null {
  if (typeof globalThis === "undefined") {
    return null;
  }
  const cssNs =
    (
      globalThis as unknown as {
        CSS?: { highlights?: HighlightRegistryLike | undefined };
      }
    ).CSS ??
    (typeof window !== "undefined"
      ? (
          window as unknown as {
            CSS?: { highlights?: HighlightRegistryLike | undefined };
          }
        ).CSS
      : undefined);
  const registry = cssNs?.highlights;
  const HighlightCtor =
    (
      globalThis as unknown as {
        Highlight?: HighlightConstructorLike | undefined;
      }
    ).Highlight ??
    (typeof window !== "undefined"
      ? (
          window as unknown as {
            Highlight?: HighlightConstructorLike | undefined;
          }
        ).Highlight
      : undefined);
  if (
    !registry ||
    typeof registry.set !== "function" ||
    typeof registry.delete !== "function" ||
    typeof HighlightCtor !== "function"
  ) {
    return null;
  }
  return { registry, HighlightCtor };
}

/** 当前运行环境是否支持零 DOM 侵入的原生 CSS Custom Highlight API。 */
export function supportsCssHighlights(): boolean {
  return getHighlightApi() !== null;
}

function ensureQuoteHighlightStyles(): void {
  if (typeof document === "undefined" || !document.head) return;
  if (document.getElementById(HIGHLIGHT_STYLE_ID)) return;
  const styleEl = document.createElement("style");
  styleEl.id = HIGHLIGHT_STYLE_ID;
  styleEl.textContent = [
    `::highlight(${QUOTED_HIGHLIGHT_NAME}) { background-color: var(--accent-soft, rgba(37, 99, 235, 0.14)); color: inherit; }`,
    `::highlight(${QUOTE_FLASH_HIGHLIGHT_NAME}) { background-color: var(--accent-soft, rgba(37, 99, 235, 0.26)); text-decoration: underline; text-decoration-color: var(--accent, #2563eb); }`,
  ].join("\n");
  document.head.appendChild(styleEl);
}

const BLOCK_ANCESTOR_SELECTOR =
  "p, li, pre, h1, h2, h3, h4, h5, h6, blockquote, tr, td, th, div";

type NormCharPos = {
  ch: string;
  startNode: Text;
  startOffset: number;
  endNode: Text;
  endOffset: number;
  approxRawOffset: number;
};

function buildNormalizedTextMap(scopeEl: Element): {
  normText: string;
  positions: NormCharPos[];
} {
  const doc = scopeEl.ownerDocument ?? document;
  const walker = doc.createTreeWalker(scopeEl, NodeFilter.SHOW_TEXT);
  const rawChars: NormCharPos[] = [];
  let prevBlock: Element | null = null;
  let prevNode: Text | null = null;
  let rawCursor = 0;

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.data;
    if (value.length > 0) {
      const parentEl = textNode.parentElement;
      const block = parentEl?.closest(BLOCK_ANCESTOR_SELECTOR) ?? scopeEl;
      if (
        prevNode &&
        prevBlock &&
        block !== prevBlock &&
        rawChars.length > 0 &&
        !/\s/.test(rawChars[rawChars.length - 1]?.ch ?? " ") &&
        !/^\s/.test(value)
      ) {
        rawChars.push({
          ch: " ",
          startNode: prevNode,
          startOffset: prevNode.data.length,
          endNode: textNode,
          endOffset: 0,
          approxRawOffset: rawCursor,
        });
      }
      for (let i = 0; i < value.length; i += 1) {
        rawChars.push({
          ch: value[i] ?? "",
          startNode: textNode,
          startOffset: i,
          endNode: textNode,
          endOffset: i + 1,
          approxRawOffset: rawCursor + i,
        });
      }
      rawCursor += value.length;
      prevBlock = block;
      prevNode = textNode;
    }
    current = walker.nextNode();
  }

  const positions: NormCharPos[] = [];
  let inWhitespace = true;
  for (const item of rawChars) {
    const isWs = /\s/.test(item.ch) || item.ch === "\u00a0";
    if (isWs) {
      if (!inWhitespace && positions.length > 0) {
        positions.push({ ...item, ch: " " });
        inWhitespace = true;
      }
    } else {
      positions.push(item);
      inWhitespace = false;
    }
  }
  if (positions.length > 0 && positions[positions.length - 1]?.ch === " ") {
    positions.pop();
  }

  return {
    normText: positions.map((p) => p.ch).join(""),
    positions,
  };
}

/**
 * 在指定消息节点内按纯文本与可选偏移量定位 Range（零 DOM 篡改、零 MutationObserver）。
 */
export function findQuoteRangeInElement(
  root: Element,
  quote: Pick<ComposerQuotePayload, "text" | "startOffset" | "endOffset">,
): Range | null {
  if (typeof document === "undefined") return null;
  const needle = quote.text.replace(/[\s\u00a0]+/g, " ").trim();
  if (!needle) return null;

  const bubbleScopes = Array.from(
    root.querySelectorAll('[data-slot="bubble-content"]'),
  );
  const scopes = bubbleScopes.length > 0 ? bubbleScopes : [root];

  for (const scopeEl of scopes) {
    const { normText, positions } = buildNormalizedTextMap(scopeEl);
    if (!normText || positions.length === 0) continue;

    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let searchFrom = 0;
    while (searchFrom <= normText.length - needle.length) {
      const idx = normText.indexOf(needle, searchFrom);
      if (idx < 0) break;
      if (quote.startOffset === undefined) {
        bestIndex = idx;
        break;
      }
      const approx = positions[idx]?.approxRawOffset ?? idx;
      const dist = Math.abs(approx - quote.startOffset);
      if (dist < bestDistance) {
        bestDistance = dist;
        bestIndex = idx;
      }
      searchFrom = idx + 1;
    }

    if (bestIndex >= 0) {
      const first = positions[bestIndex];
      const last = positions[bestIndex + needle.length - 1];
      if (first && last) {
        const range = (root.ownerDocument ?? document).createRange();
        range.setStart(first.startNode, first.startOffset);
        range.setEnd(last.endNode, last.endOffset);
        return range;
      }
    }
  }

  return null;
}

const activeQuotesByScope = new Map<string, readonly ComposerQuotePayload[]>();
let activeFlashHighlightTimer: ReturnType<typeof setTimeout> | null = null;

function queryVisibleMessageElement(
  messageId: string,
  scope: ParentNode = document,
): Element | null {
  if (typeof document === "undefined") return null;
  const cssNs = (
    globalThis as unknown as { CSS?: { escape?: (s: string) => string } }
  ).CSS;
  const escaped =
    typeof cssNs?.escape === "function"
      ? cssNs.escape(messageId)
      : messageId.replace(/["\\]/g, "\\$&");
  const matches = scope.querySelectorAll(`[data-message-id="${escaped}"]`);
  for (const el of matches) {
    if (!el.closest("[inert],[hidden]")) return el;
  }
  return matches[0] ?? null;
}

/**
 * 仅由 React 状态变化触发，将当前所有活跃引用摘录同步至原生 `CSS.highlights`（严禁使用子树 MutationObserver）。
 */
export function refreshActiveQuoteHighlights(): void {
  const api = getHighlightApi();
  if (!api || typeof document === "undefined") return;

  const allQuotes: ComposerQuotePayload[] = [];
  for (const list of activeQuotesByScope.values()) {
    for (const item of list) {
      if (item.text.trim()) allQuotes.push(item);
    }
  }

  if (allQuotes.length === 0) {
    api.registry.delete(QUOTED_HIGHLIGHT_NAME);
    return;
  }

  ensureQuoteHighlightStyles();
  const ranges: Range[] = [];
  for (const quote of allQuotes) {
    const trimmedId = quote.messageId?.trim();
    if (trimmedId) {
      const target = queryVisibleMessageElement(trimmedId);
      if (target) {
        const range = findQuoteRangeInElement(target, quote);
        if (range) ranges.push(range);
      }
      continue;
    }
    const visibleRows = document.querySelectorAll(
      '[data-testid="chat-transcript"] [data-message-id]',
    );
    for (const row of visibleRows) {
      if (row.closest("[inert],[hidden]")) continue;
      const range = findQuoteRangeInElement(row, quote);
      if (range) {
        ranges.push(range);
        break;
      }
    }
  }

  if (ranges.length > 0) {
    api.registry.set(QUOTED_HIGHLIGHT_NAME, new api.HighlightCtor(...ranges));
  } else {
    api.registry.delete(QUOTED_HIGHLIGHT_NAME);
  }
}

export function syncActiveQuoteHighlights(
  scopeKey: string,
  quotes: readonly ComposerQuotePayload[],
): void {
  if (quotes.length === 0) {
    activeQuotesByScope.delete(scopeKey);
  } else {
    activeQuotesByScope.set(scopeKey, quotes);
  }
  refreshActiveQuoteHighlights();
}

export function clearActiveQuoteHighlights(): void {
  activeQuotesByScope.clear();
  if (activeFlashHighlightTimer !== null) {
    clearTimeout(activeFlashHighlightTimer);
    activeFlashHighlightTimer = null;
  }
  const api = getHighlightApi();
  if (api) {
    api.registry.delete(QUOTED_HIGHLIGHT_NAME);
    api.registry.delete(QUOTE_FLASH_HIGHLIGHT_NAME);
  }
}

/** 14px 中性 `╭─` 弯折回复引导线 SVG（与输入框引用条、多后台决策归属标头共用，绝无彩色左竖条）。 */
export function QuoteElbowIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={cn("reply-quote-elbow", className)}
      fill="none"
      height="14"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
      width="14"
    >
      <path d="M4 13V7.5A3.5 3.5 0 0 1 7.5 4H13" />
      <path d="M10.5 1.8 13 4l-2.5 2.2" />
    </svg>
  );
}

/** 12px 右上跳转箭头 SVG。 */
function QuoteJumpArrow({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={cn("reply-quote-jump", className)}
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 12 12"
      width="12"
    >
      <path d="M3.5 8.5 8.5 3.5" />
      <path d="M4.2 3.5h4.3v4.3" />
    </svg>
  );
}

function flashQuotedElement(target: Element): void {
  smoothScrollIntoView(target, { block: "center" });
  const flashEl =
    target.querySelector('[data-slot="bubble-content"]') ??
    target.querySelector(".user-bubble") ??
    target;
  const existingTimer = activeFlashTimers.get(flashEl);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    flashEl.classList.remove("is-quote-flash");
  }
  flashEl.classList.add("is-quote-flash");
  const timer = setTimeout(() => {
    flashEl.classList.remove("is-quote-flash");
    if (activeFlashTimers.get(flashEl) === timer) {
      activeFlashTimers.delete(flashEl);
    }
  }, 1200);
  activeFlashTimers.set(flashEl, timer);
}

function flashQuotedRangeOrElement(
  target: Element,
  quote?: {
    excerpt?: string | null;
    startOffset?: number | undefined;
    endOffset?: number | undefined;
  },
): void {
  const api = getHighlightApi();
  const excerpt = quote?.excerpt?.trim();
  if (api && excerpt) {
    const range = findQuoteRangeInElement(target, {
      text: excerpt,
      startOffset: quote?.startOffset,
      endOffset: quote?.endOffset,
    });
    if (range) {
      ensureQuoteHighlightStyles();
      smoothScrollIntoView(target, { block: "center" });
      if (activeFlashHighlightTimer !== null) {
        clearTimeout(activeFlashHighlightTimer);
      }
      api.registry.set(
        QUOTE_FLASH_HIGHLIGHT_NAME,
        new api.HighlightCtor(range),
      );
      activeFlashHighlightTimer = setTimeout(() => {
        activeFlashHighlightTimer = null;
        api.registry.delete(QUOTE_FLASH_HIGHLIGHT_NAME);
      }, 1200);
      return;
    }
  }
  flashQuotedElement(target);
}

/**
 * 在当前对话流中平滑滚回定位原消息，并叠加 1.2s 高亮（优先零 DOM 侵入的 `CSS.highlights`，不支持时优雅降级 `.is-quote-flash`）：
 * 1. 优先按精确 `targetMessageId` 查找 `[data-message-id]`（绝不被重复文本误命中）；
 * 2. 仅当历史旧消息无 `targetMessageId` 且显式传入 `options.excerpt` 时，才执行受控纯文本回退定位。
 */
export function jumpToQuotedMessage(
  targetMessageId?: string | null,
  options?: {
    excerpt?: string | null;
    selfRow?: Element | null;
    root?: ParentNode | null;
    startOffset?: number | undefined;
    endOffset?: number | undefined;
  },
): boolean {
  if (typeof document === "undefined") return false;
  const scope: ParentNode =
    options?.root ??
    options?.selfRow?.closest?.(
      '[data-channel-visible], [data-testid="chat-transcript"]',
    ) ??
    document.querySelector("[data-channel-visible]") ??
    document;
  const trimmedId = targetMessageId?.trim();
  if (trimmedId) {
    const target = queryVisibleMessageElement(trimmedId, scope);
    if (!target) return false;
    flashQuotedRangeOrElement(target, options);
    return true;
  }

  const rawExcerpt = options?.excerpt?.trim();
  if (!rawExcerpt) return false;
  const stripped = rawExcerpt.replace(/^\[[^\]]+\]\s*/, "").trim();
  const needle = (stripped || rawExcerpt).replace(/\s+/g, " ").trim();
  if (!needle) return false;

  const isTranscriptRoot =
    scope instanceof Element &&
    scope.matches('[data-testid="chat-transcript"]');
  const rows = Array.from(
    scope.querySelectorAll<HTMLElement>(
      isTranscriptRoot
        ? "[data-message-id]"
        : '[data-testid="chat-transcript"] [data-message-id]',
    ),
  )
    .filter((row) => !row.closest("[inert],[hidden]"))
    .reverse();
  const userRows = rows.filter(
    (row) =>
      row !== options?.selfRow &&
      row.querySelector('[data-slot="message"][data-align="end"]'),
  );
  const otherRows = rows.filter(
    (row) =>
      row !== options?.selfRow &&
      !row.querySelector('[data-slot="message"][data-align="end"]'),
  );
  for (const row of [...userRows, ...otherRows]) {
    const content = row.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (content && (content.includes(needle) || needle.includes(content))) {
      flashQuotedRangeOrElement(row, {
        excerpt: needle,
        startOffset: options?.startOffset,
        endOffset: options?.endOffset,
      });
      return true;
    }
  }
  return false;
}

export type ReplyQuoteProps = {
  /** 被引用的原消息 ID（用于点击平滑滚回定位与 1.2s 高亮）；缺省时仅在显式开启受控纯文本回退才可点击，否则呈现静态引用态。 */
  targetMessageId?: string | null;
  /** 来源标签，如「回复你」「来自后台任务」或发信人名称。 */
  label?: string;
  /** 单行截断展示的原话摘要。 */
  excerpt: string;
  /** 可选自定义跳转处理器（未传时默认通过 `[data-message-id]` 查找定位）。 */
  onJump?: (targetMessageId: string, fallbackExcerpt?: string) => void;
  /** 仅当历史旧消息无 `targetMessageId` 但支持受控纯文本回退定位时开启；默认 false，避免无目标时渲染死按钮。 */
  allowTextFallback?: boolean;
  className?: string;
  testId?: string;
};

/**
 * 全站唯一无彩条引用锚点（visual_spec.md §七 家族 ⑥）：
 * 彻底零左侧彩色竖条，全周 `1px solid var(--inset-border)` + `--inset-bg` +
 * `14px` 中性 `╭─` 弯折引导线 SVG + 来源标签 + 单行截断原话 +（可定位时）`12px` 跳转箭头。
 */
export function ReplyQuote({
  targetMessageId,
  label = "回复",
  excerpt,
  onJump,
  allowTextFallback = false,
  className,
  testId = "reply-quote",
}: ReplyQuoteProps) {
  useT();
  const cleanExcerpt = excerpt.replace(/\s+/g, " ").trim();
  if (!cleanExcerpt) return null;

  const resolvedTargetId = targetMessageId?.trim() || "";
  const canJump = Boolean(resolvedTargetId) || allowTextFallback;

  if (!canJump) {
    return (
      <div
        className={cn("reply-quote-pill is-static", className)}
        data-surface="inset"
        data-testid={testId}
      >
        <QuoteElbowIcon />
        {label ? <span className="reply-quote-who">{label}</span> : null}
        <span className="reply-quote-excerpt">{cleanExcerpt}</span>
      </div>
    );
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (onJump) {
      onJump(resolvedTargetId, resolvedTargetId ? undefined : cleanExcerpt);
      return;
    }
    const selfRow = event.currentTarget.closest("[data-message-id]");
    jumpToQuotedMessage(resolvedTargetId || undefined, {
      excerpt: resolvedTargetId ? undefined : cleanExcerpt,
      selfRow,
    });
  };

  return (
    <button
      aria-label={t("replyQuote.jumpAria", {
        label,
        excerpt: cleanExcerpt,
      })}
      className={cn("reply-quote-pill", className)}
      data-surface="inset"
      data-target-message-id={resolvedTargetId || undefined}
      data-testid={testId}
      onClick={handleClick}
      title={t("replyQuote.jumpTitle", { excerpt: cleanExcerpt })}
      type="button"
    >
      <QuoteElbowIcon />
      {label ? <span className="reply-quote-who">{label}</span> : null}
      <span className="reply-quote-excerpt">{cleanExcerpt}</span>
      <QuoteJumpArrow />
    </button>
  );
}
