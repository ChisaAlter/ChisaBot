import { IconX } from "@tabler/icons-react";
import { type Segment, segmentsToPlainText } from "prompt-area/helpers";
import type * as React from "react";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useElementSync } from "@/hooks";
import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { useRetainedValue } from "@/lib/motion";

type UseComposerReplyQuoteBarParams = {
  containerRef: React.RefObject<HTMLDivElement | null>;
  failedTiles: { id: string; name: string; reason: string }[];
  files: {
    id: string;
    name: string;
    size: number | undefined;
    mimeType: string;
    loading: boolean;
    preview: string | undefined;
    progressKey: string;
    mayTruncate: boolean;
  }[];
  images: {
    id: string;
    url: string;
    previewUrl: string | undefined;
    alt: string | undefined;
    size: number | undefined;
    loading: boolean;
    progressKey: string;
  }[];
  quoteRevision: React.RefObject<number>;
  replyQuote: ComposerQuotePayload | null;
  replyQuoteOpen: boolean;
  replyQuoteRef: React.RefObject<ComposerQuotePayload | null>;
  setReplyQuote: (
    value: React.SetStateAction<ComposerQuotePayload | null>,
  ) => void;
  setWrappedMultiline: (value: React.SetStateAction<boolean>) => void;
  value: Segment[];
};

export function useComposerReplyQuoteBar(
  params: UseComposerReplyQuoteBarParams,
) {
  const {
    containerRef,
    failedTiles,
    files,
    images,
    quoteRevision,
    replyQuote,
    replyQuoteOpen,
    replyQuoteRef,
    setReplyQuote,
    setWrappedMultiline,
    value,
  } = params;

  const retainedReplyQuote = useRetainedValue(replyQuote);
  const replyQuoteBar = (
    <SmoothCollapse open={replyQuoteOpen} unmountOnExit>
      {retainedReplyQuote ? (
        <div
          className="composer-quote-bar"
          data-surface="inset"
          data-testid={replyQuoteOpen ? "composer-reply-quote" : undefined}
        >
          <div className="composer-quote-main">
            <svg
              aria-hidden="true"
              className="composer-quote-icon"
              fill="none"
              viewBox="0 0 14 14"
            >
              <path
                d="M3 11.5V6.5C3 4.843 4.343 3.5 6 3.5H11.5"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.4"
              />
            </svg>
            {retainedReplyQuote.source ? (
              <span className="composer-quote-author">
                {retainedReplyQuote.source}
              </span>
            ) : null}
            <span className="composer-quote-text truncate">
              {retainedReplyQuote.text}
            </span>
          </div>
          <button
            aria-label={replyQuoteOpen ? "取消引用" : undefined}
            className="composer-reply-clear"
            data-testid={
              replyQuoteOpen ? "composer-reply-quote-clear" : undefined
            }
            disabled={!replyQuoteOpen}
            onClick={() => {
              quoteRevision.current++;
              replyQuoteRef.current = null;
              setReplyQuote(null);
            }}
            title={replyQuoteOpen ? "取消引用" : undefined}
            type="button"
          >
            <IconX className="size-3.5" />
          </button>
        </div>
      ) : null}
    </SmoothCollapse>
  );

  const plainText = segmentsToPlainText(value);
  const hasNewline = plainText.includes("\n");
  const hasAttachments =
    images.length > 0 || files.length > 0 || failedTiles.length > 0;

  // 自动换行检测（带迟滞）：一旦单行折行切入 card 形态，保持至清空避免 pill⇄card 宽度抖动。
  useElementSync(containerRef, plainText, (container, currentText) => {
    if (currentText.trim().length === 0) {
      setWrappedMultiline((prev) => (prev ? false : prev));
      return;
    }
    const editor = container.querySelector<HTMLElement>("[contenteditable]");
    if (!editor) return;
    const computedLineH = Number.parseFloat(
      window.getComputedStyle(editor).lineHeight,
    );
    const lineHeight =
      Number.isFinite(computedLineH) && computedLineH > 0 ? computedLineH : 22;
    if (editor.scrollHeight > lineHeight * 1.65) {
      setWrappedMultiline((prev) => (prev ? prev : true));
    }
  });

  return {
    hasAttachments,
    hasNewline,
    plainText,
    replyQuoteBar,
  };
}
