import { smoothScrollIntoView } from "@/lib/motion";
import { cn } from "@/lib/utils";
import "./turn-timeline.css";

const activeFlashTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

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

/**
 * 在当前对话流中平滑滚回定位原消息，并叠加 1.2s `.is-quote-flash` 柔和焦点高亮：
 * 1. 优先按精确 `targetMessageId` 查找 `[data-message-id]`（绝不被重复文本误命中）；
 * 2. 仅当历史旧消息无 `targetMessageId` 且显式传入 `options.excerpt` 时，才执行受控纯文本回退定位。
 */
export function jumpToQuotedMessage(
  targetMessageId?: string | null,
  options?: {
    excerpt?: string | null;
    selfRow?: Element | null;
    root?: ParentNode | null;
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
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(trimmedId)
        : trimmedId.replace(/["\\]/g, "\\$&");
    const target = scope.querySelector(`[data-message-id="${escaped}"]`);
    if (!target) return false;
    flashQuotedElement(target);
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
  ).reverse();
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
      flashQuotedElement(row);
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
      aria-label={`跳转到${label}：${cleanExcerpt}`}
      className={cn("reply-quote-pill", className)}
      data-surface="inset"
      data-target-message-id={resolvedTargetId || undefined}
      data-testid={testId}
      onClick={handleClick}
      title={`点击定位原消息：${cleanExcerpt}`}
      type="button"
    >
      <QuoteElbowIcon />
      {label ? <span className="reply-quote-who">{label}</span> : null}
      <span className="reply-quote-excerpt">{cleanExcerpt}</span>
      <QuoteJumpArrow />
    </button>
  );
}
