import { type Segment, segmentsToPlainText } from "prompt-area/helpers";
import type * as React from "react";
import { useElementSync } from "@/hooks";
import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { ComposerQuotes } from "./composer-quotes";

type UseComposerReplyQuoteBarParams = {
  clearAllReplyQuotes: () => void;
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
    originalSize?: number | undefined;
    compressedSize?: number | undefined;
    loading: boolean;
    progressKey: string;
  }[];
  removeReplyQuote: (index: number) => void;
  replyQuotes: ComposerQuotePayload[];
  setWrappedMultiline: (value: React.SetStateAction<boolean>) => void;
  value: Segment[];
};

export function useComposerReplyQuoteBar(
  params: UseComposerReplyQuoteBarParams,
) {
  const {
    clearAllReplyQuotes,
    containerRef,
    failedTiles,
    files,
    images,
    removeReplyQuote,
    replyQuotes,
    setWrappedMultiline,
    value,
  } = params;

  const replyQuoteBar = (
    <ComposerQuotes
      onClearAll={clearAllReplyQuotes}
      onRemove={removeReplyQuote}
      quotes={replyQuotes}
    />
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
    // 宽条本身有两行最小高度，不能用它的 scrollHeight 判断单行是否折行。
    if (container.dataset.shape !== "pill") return;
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
