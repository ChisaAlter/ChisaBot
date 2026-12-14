import { IconChevronDown, IconX } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import {
  jumpToQuotedMessage,
  QuoteElbowIcon,
} from "@/components/chat/reply-quote";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { REVEAL_MESSAGE_EVENT } from "@/lib/chat/virtual-transcript";
import { useRetainedValue } from "@/lib/motion";
import { cn } from "@/lib/utils";

const COLLAPSE_THRESHOLD = 3;

export type ComposerQuotesProps = {
  quotes: readonly ComposerQuotePayload[];
  onRemove: (index: number) => void;
  onClearAll: () => void;
  onReveal?: (quote: ComposerQuotePayload) => void;
};

function defaultRevealQuote(quote: ComposerQuotePayload): void {
  const jumped = jumpToQuotedMessage(quote.messageId, {
    excerpt: quote.text,
    startOffset: quote.startOffset,
    endOffset: quote.endOffset,
  });
  if (!jumped && quote.messageId && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(REVEAL_MESSAGE_EVENT, {
        detail: { messageId: quote.messageId },
      }),
    );
  }
}

export function ComposerQuotes({
  quotes,
  onRemove,
  onClearAll,
  onReveal = defaultRevealQuote,
}: ComposerQuotesProps) {
  const open = quotes.length > 0;
  const retainedQuotes = useRetainedValue(open ? quotes : null);
  const shownQuotes = retainedQuotes ?? [];
  const collapsible = shownQuotes.length > COLLAPSE_THRESHOLD;
  const multiple = shownQuotes.length > 1;
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (quotes.length <= COLLAPSE_THRESHOLD) {
      setExpanded(false);
    }
  }, [quotes.length]);

  const showList = !collapsible || expanded;

  return (
    <SmoothCollapse open={open} unmountOnExit>
      {shownQuotes.length > 0 ? (
        <section
          aria-label="已引用的上下文"
          className={cn(
            "composer-quote-bar",
            multiple && "flex-col items-stretch gap-1.5",
          )}
          data-surface="inset"
          data-testid={open ? "composer-reply-quote" : undefined}
        >
          {collapsible ? (
            <div className="flex min-w-0 items-center justify-between gap-2">
              <button
                aria-expanded={expanded}
                className="inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium text-[var(--ink-2)] transition-colors hover:text-[var(--ink-1)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                data-testid="composer-quotes-toggle"
                disabled={!open}
                onClick={() => setExpanded((prev) => !prev)}
                type="button"
              >
                <QuoteElbowIcon className="composer-quote-icon" />
                <span>{`已引用 ${shownQuotes.length} 段内容`}</span>
                <IconChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                />
              </button>
              <button
                aria-label="清空全部引用"
                className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs text-[var(--ink-3)] transition-colors hover:bg-[var(--control-bg)] hover:text-[var(--ink-1)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                data-testid="composer-quotes-clear-all"
                disabled={!open}
                onClick={onClearAll}
                title="清空全部引用"
                type="button"
              >
                {"清空"}
              </button>
            </div>
          ) : multiple ? (
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-3)]">
                <QuoteElbowIcon className="composer-quote-icon" />
                <span>{`已引用 ${shownQuotes.length} 段内容`}</span>
              </span>
              <button
                aria-label="清空全部引用"
                className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs text-[var(--ink-3)] transition-colors hover:bg-[var(--control-bg)] hover:text-[var(--ink-1)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                data-testid="composer-quotes-clear-all"
                disabled={!open}
                onClick={onClearAll}
                title="清空全部引用"
                type="button"
              >
                {"清空"}
              </button>
            </div>
          ) : null}

          {showList ? (
            <div
              className={cn(
                multiple
                  ? "flex max-h-[min(25dvh,10rem)] flex-col gap-1 overflow-y-auto overscroll-contain"
                  : "flex w-full min-w-0 items-center justify-between gap-2",
              )}
              data-testid="composer-quotes-list"
            >
              {shownQuotes.map((item, index) => {
                const cleanPreview = item.text.replace(/\s+/g, " ").trim();
                const itemKey = `${item.messageId ?? ""}:${item.startOffset ?? index}:${cleanPreview.slice(0, 48)}`;
                return (
                  <div
                    className="flex min-w-0 flex-1 items-center justify-between gap-1.5"
                    data-testid="composer-quote-item"
                    key={itemKey}
                  >
                    <button
                      aria-label={`定位引用片段：${cleanPreview}`}
                      className="composer-quote-main cursor-pointer rounded-md py-0.5 text-left transition-colors hover:text-[var(--ink-1)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                      data-testid="composer-quote-jump"
                      disabled={!open}
                      onClick={() => onReveal(item)}
                      title={`点击定位原消息：${cleanPreview}`}
                      type="button"
                    >
                      {multiple ? (
                        <span className="shrink-0 font-medium text-[var(--ink-4)] text-xs tabular-nums">
                          {`[${index + 1}]`}
                        </span>
                      ) : (
                        <>
                          <QuoteElbowIcon className="composer-quote-icon" />
                          {item.source ? (
                            <span className="composer-quote-author">
                              {item.source}
                            </span>
                          ) : null}
                        </>
                      )}
                      <span className="composer-quote-text truncate">
                        {cleanPreview}
                      </span>
                    </button>
                    <button
                      aria-label={
                        open
                          ? multiple
                            ? `移除第 ${index + 1} 条引用`
                            : "取消引用"
                          : undefined
                      }
                      className="composer-reply-clear shrink-0"
                      data-testid={
                        open
                          ? multiple
                            ? `composer-quote-remove-${index}`
                            : "composer-reply-quote-clear"
                          : undefined
                      }
                      disabled={!open}
                      onClick={() => onRemove(index)}
                      title={
                        open
                          ? multiple
                            ? `移除第 ${index + 1} 条引用`
                            : "取消引用"
                          : undefined
                      }
                      type="button"
                    >
                      <IconX className="size-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}
    </SmoothCollapse>
  );
}
