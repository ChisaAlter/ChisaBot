import { IconMessageCircle, IconPlus } from "@tabler/icons-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { refreshActiveQuoteHighlights } from "@/components/chat/reply-quote";
import {
  type ComposerQuoteMode,
  type ComposerQuotePayload,
  dispatchComposerQuote,
  MAX_SINGLE_QUOTE_CHARS,
  normalizeComposerQuoteText,
} from "@/lib/chat/quote-event";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type SelectionRectBox = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

export type ViewportBox = {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
};

export type SelectionBarPlacement = {
  left: number;
  top: number;
  placement: "above" | "below";
};

const DEFAULT_BAR_WIDTH = 172;
const DEFAULT_BAR_HEIGHT = 36;
const BAR_GAP = 8;
const VIEWPORT_PADDING = 12;

export function computeSelectionBarPosition(input: {
  selectionRect: SelectionRectBox;
  barWidth?: number;
  barHeight?: number;
  viewport: ViewportBox;
}): SelectionBarPlacement {
  const barWidth =
    input.barWidth && input.barWidth > 0 ? input.barWidth : DEFAULT_BAR_WIDTH;
  const barHeight =
    input.barHeight && input.barHeight > 0
      ? input.barHeight
      : DEFAULT_BAR_HEIGHT;
  const { selectionRect, viewport } = input;

  const minX = viewport.offsetLeft + VIEWPORT_PADDING;
  const maxX = Math.max(
    minX,
    viewport.offsetLeft + viewport.width - VIEWPORT_PADDING - barWidth,
  );
  const centeredX = selectionRect.left + selectionRect.width / 2 - barWidth / 2;
  const left = Math.round(Math.min(maxX, Math.max(minX, centeredX)));

  const minY = viewport.offsetTop + VIEWPORT_PADDING;
  const maxY = Math.max(
    minY,
    viewport.offsetTop + viewport.height - VIEWPORT_PADDING - barHeight,
  );
  const aboveTop = selectionRect.top - barHeight - BAR_GAP;
  if (aboveTop >= minY) {
    return {
      left,
      top: Math.round(Math.min(maxY, aboveTop)),
      placement: "above",
    };
  }
  const belowTop = selectionRect.bottom + BAR_GAP;
  return {
    left,
    top: Math.round(Math.min(maxY, Math.max(minY, belowTop))),
    placement: "below",
  };
}

function currentViewportBox(): ViewportBox {
  if (typeof window === "undefined") {
    return { offsetLeft: 0, offsetTop: 0, width: 1280, height: 800 };
  }
  const vv = window.visualViewport;
  if (vv) {
    return {
      offsetLeft: vv.offsetLeft,
      offsetTop: vv.offsetTop,
      width: vv.width,
      height: vv.height,
    };
  }
  return {
    offsetLeft: 0,
    offsetTop: 0,
    width: window.innerWidth || 1280,
    height: window.innerHeight || 800,
  };
}

/**
 * 严格限定选区节点位于容器内同一条助手回复气泡 `[data-slot="bubble-content"]` 中：
 * - 排除用户侧气泡（`[data-align="end"]` / `[data-role="user"]`）；
 * - 排除任何输入框、可编辑区、内部思考过程区、等待圆点与错误尾泡；
 * - 排除 KeepAlive 后台隐藏槽（`[inert]` / `[hidden]`）。
 */
export function resolveAssistantBubbleContent(
  node: Node | null,
  container: HTMLElement,
): HTMLElement | null {
  if (!node || container.closest("[inert],[hidden]")) return null;
  const element = node instanceof Element ? node : node.parentElement;
  if (!element) return null;
  if (
    element.closest(
      "input, textarea, [contenteditable='true'], [contenteditable=''], [data-selection-follow-up='true'], .chat-bubble-process, .chat-bubble-notice, [data-slot='assistant-wait'], [data-testid='transcript-error-bubble'], [data-testid='transcript-live-bubble']",
    )
  ) {
    return null;
  }
  const bubbleContent = element.closest<HTMLElement>(
    '[data-slot="bubble-content"]',
  );
  if (!bubbleContent || !container.contains(bubbleContent)) return null;
  if (
    bubbleContent.closest(
      '[data-align="end"], [data-role="user"], [inert], [hidden]',
    )
  ) {
    return null;
  }
  return bubbleContent;
}

function resolveRangeRect(range: Range): SelectionRectBox | null {
  const rect = range.getBoundingClientRect();
  if (rect && (rect.width > 0 || rect.height > 0)) {
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
    };
  }
  const clientRects =
    typeof range.getClientRects === "function" ? range.getClientRects() : null;
  const first = clientRects?.[0];
  if (first && (first.width > 0 || first.height > 0)) {
    return {
      top: first.top,
      bottom: first.bottom,
      left: first.left,
      right: first.right,
      width: first.width,
      height: first.height,
    };
  }
  return null;
}

type SelectionActionState = {
  text: string;
  messageId?: string | undefined;
  startOffset: number;
  endOffset: number;
  selectionRect: SelectionRectBox;
  position: SelectionBarPlacement;
};

export type AssistantSelectionBarProps = {
  containerRef: RefObject<HTMLElement | null>;
  /** 仅由 React 状态变化触发原生 `CSS.highlights` 重新对齐（严禁使用子树 MutationObserver）。 */
  syncKey?: string | number | undefined;
  /** 可选自定义回调（未传时默认派发 `dispatchComposerQuote`）。 */
  onQuoteSelection?: (payload: ComposerQuotePayload) => void;
};

export function AssistantSelectionBar({
  containerRef,
  syncKey,
  onQuoteSelection,
}: AssistantSelectionBarProps) {
  useT();
  const [action, setAction] = useState<SelectionActionState | null>(null);
  const frameRef = useRef<number | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  // 仅在 React 状态/消息列表变化时同步 CSS.highlights，零子树 MutationObserver。
  useEffect(() => {
    void syncKey;
    refreshActiveQuoteHighlights();
  }, [syncKey]);

  useLayoutEffect(() => {
    const barEl = barRef.current;
    if (!action || !barEl) return;
    const rect = barEl.getBoundingClientRect();
    const measuredW = rect.width || barEl.offsetWidth;
    const measuredH = rect.height || barEl.offsetHeight;
    if (measuredW <= 0 && measuredH <= 0) return;
    const refined = computeSelectionBarPosition({
      selectionRect: action.selectionRect,
      barWidth: measuredW,
      barHeight: measuredH,
      viewport: currentViewportBox(),
    });
    if (
      refined.left !== action.position.left ||
      refined.top !== action.position.top ||
      refined.placement !== action.position.placement
    ) {
      setAction((prev) => (prev ? { ...prev, position: refined } : null));
    }
  }, [action]);

  useEffect(() => {
    const evaluate = () => {
      const container = containerRef.current;
      const selection =
        typeof window !== "undefined" ? window.getSelection() : null;
      if (
        !container ||
        !selection ||
        selection.isCollapsed ||
        selection.rangeCount === 0
      ) {
        setAction(null);
        return;
      }

      const range = selection.getRangeAt(0);
      const startBubble = resolveAssistantBubbleContent(
        range.startContainer,
        container,
      );
      const endBubble = resolveAssistantBubbleContent(
        range.endContainer,
        container,
      );
      if (!startBubble || startBubble !== endBubble) {
        setAction(null);
        return;
      }

      const text = normalizeComposerQuoteText(
        selection.toString(),
        MAX_SINGLE_QUOTE_CHARS,
      );
      const selectionRect = resolveRangeRect(range);
      if (!text || !selectionRect) {
        setAction(null);
        return;
      }

      let startOffset = 0;
      try {
        const prefix = document.createRange();
        prefix.selectNodeContents(startBubble);
        prefix.setEnd(range.startContainer, range.startOffset);
        startOffset = prefix.toString().length;
      } catch {
        startOffset = 0;
      }
      const endOffset =
        startOffset + Math.min(range.toString().length, MAX_SINGLE_QUOTE_CHARS);
      const messageId =
        startBubble
          .closest<HTMLElement>("[data-message-id]")
          ?.getAttribute("data-message-id") ?? undefined;
      const position = computeSelectionBarPosition({
        selectionRect,
        barWidth: barRef.current?.offsetWidth || DEFAULT_BAR_WIDTH,
        barHeight: barRef.current?.offsetHeight || DEFAULT_BAR_HEIGHT,
        viewport: currentViewportBox(),
      });

      setAction({
        text,
        messageId,
        startOffset,
        endOffset,
        selectionRect,
        position,
      });
    };

    const scheduleUpdate = () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
      }
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        evaluate();
      });
    };

    const dismiss = () => setAction(null);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-selection-follow-up='true']")
      ) {
        return;
      }
      dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss();
      }
    };

    document.addEventListener("selectionchange", scheduleUpdate);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", dismiss);
    window.visualViewport?.addEventListener("resize", dismiss);
    window.visualViewport?.addEventListener("scroll", dismiss);

    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      document.removeEventListener("selectionchange", scheduleUpdate);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", dismiss);
      window.visualViewport?.removeEventListener("resize", dismiss);
      window.visualViewport?.removeEventListener("scroll", dismiss);
    };
  }, [containerRef]);

  if (!action || typeof document === "undefined") return null;

  const commitQuote = (mode: ComposerQuoteMode) => {
    const payload: ComposerQuotePayload = {
      text: action.text,
      source: t("memory.sourceBot"),
      messageId: action.messageId,
      mode,
      startOffset: action.startOffset,
      endOffset: action.endOffset,
    };
    if (onQuoteSelection) {
      onQuoteSelection(payload);
    } else {
      dispatchComposerQuote(payload);
    }
    window.getSelection()?.removeAllRanges();
    setAction(null);
  };

  return createPortal(
    <div
      aria-label={t("selection.aria")}
      className={cn(
        "fixed z-popover inline-flex h-9 max-w-[calc(100vw-24px)] select-none items-center rounded-full border border-[var(--line-strong)] bg-[var(--surface-solid-elevated)] p-0.5 text-[13px] font-medium text-[var(--ink-1)] shadow-[var(--shadow-3)]",
        "transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
      )}
      data-placement={action.position.placement}
      data-selection-follow-up="true"
      data-surface="elevated"
      data-testid="assistant-selection-bar"
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => event.preventDefault()}
      ref={barRef}
      role="toolbar"
      style={{
        left: `${action.position.left}px`,
        top: `${action.position.top}px`,
      }}
    >
      <button
        aria-label={t("selection.askAria")}
        className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[var(--ink-1)] outline-none transition-colors hover:bg-[var(--control-bg)]"
        data-testid="selection-bar-ask"
        onClick={() => commitQuote("focus")}
        title={t("selection.askTitle")}
        type="button"
      >
        <IconMessageCircle aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t("selection.ask")}</span>
      </button>
      <span
        aria-hidden="true"
        className="mx-0.5 h-4 w-px shrink-0 bg-[var(--line-strong)]"
      />
      <button
        aria-label={t("selection.appendAria")}
        className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[var(--ink-2)] outline-none transition-colors hover:bg-[var(--control-bg)] hover:text-[var(--ink-1)]"
        data-testid="selection-bar-append"
        onClick={() => commitQuote("append")}
        title={t("selection.appendTitle")}
        type="button"
      >
        <IconPlus aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t("selection.append")}</span>
      </button>
    </div>,
    document.body,
  );
}
