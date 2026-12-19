import { type Segment, segmentsToPlainText } from "prompt-area/helpers";
import type * as React from "react";
import { useRef } from "react";
import { useElementSync, useExternalConnection } from "@/hooks";
import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { ComposerQuotes } from "./composer-quotes";

type LineHeightCache = {
  editor: HTMLElement;
  shape: string;
  viewportW: number;
  lineHeight: number;
};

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

  const lineHeightCacheRef = useRef<LineHeightCache | null>(null);

  useExternalConnection(true, () => {
    const clearCache = () => {
      lineHeightCacheRef.current = null;
    };
    window.addEventListener("resize", clearCache);
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", clearCache);
    return () => {
      window.removeEventListener("resize", clearCache);
      fonts?.removeEventListener?.("loadingdone", clearCache);
    };
  });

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
    // Explicit newline already forces card shape via `hasNewline` in `useComposerShape`.
    if (currentText.includes("\n")) return;
    const shape = container.dataset.shape ?? "";
    // 宽条本身有两行最小高度，不能用它的 scrollHeight 判断单行是否折行。
    if (shape !== "pill") {
      if (lineHeightCacheRef.current?.shape !== shape) {
        lineHeightCacheRef.current = null;
      }
      return;
    }

    const cached = lineHeightCacheRef.current;
    const editor =
      cached?.editor.isConnected && container.contains(cached.editor)
        ? cached.editor
        : container.querySelector<HTMLElement>("[contenteditable]");
    if (!editor) return;

    const viewportW = typeof window !== "undefined" ? window.innerWidth : 0;
    let lineHeight: number;
    if (
      cached &&
      cached.editor === editor &&
      cached.shape === shape &&
      cached.viewportW === viewportW
    ) {
      lineHeight = cached.lineHeight;
    } else {
      const computedLineH = Number.parseFloat(
        window.getComputedStyle(editor).lineHeight,
      );
      lineHeight =
        Number.isFinite(computedLineH) && computedLineH > 0
          ? computedLineH
          : 22;
      lineHeightCacheRef.current = { editor, shape, viewportW, lineHeight };
    }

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
