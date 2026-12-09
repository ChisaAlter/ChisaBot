import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import {
  useElementEvent,
  useElementSync,
  useExternalConnection,
  useTimeout,
} from "@/hooks";
import {
  composerInlineCompletionQueryOptions,
  composerSettingsQueryOptions,
} from "@/lib/composer/queries";

/**
 * 行内补全 ghost text（CB-145 PR6）：草稿停顿时预判续写，灰色投影接在文本末尾，
 * Tab / 右箭头接受，Esc 或继续输入丢弃。
 *
 * 渲染用 mirror-overlay：一个与编辑器同排版同几何的隐形副本叠在编辑器上，
 * 复制纯文本后把 suffix 以可见颜色接在后面——同步 editor.scrollTop / scrollLeft
 * 与 ResizeObserver 实时跟随滚动和尺寸变化，彻底消除错位叠字。
 */

function resolveEditor(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector("[contenteditable]") ?? null;
}

/**
 * caret 是否处于编辑器的绝对末尾：caret 之后不再有任何内容即在末尾。
 */
export function caretAtEnd(editor: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed)
    return false;
  const anchor = selection.anchorNode;
  if (!anchor || !editor.contains(anchor)) return false;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.setStart(selection.anchorNode, selection.anchorOffset);
  if (range.toString().length > 0) return false;
  const fragment = range.cloneContents();
  return ![...fragment.childNodes].some(
    (node) => node.nodeType === Node.ELEMENT_NODE,
  );
}

function copyTypography(source: HTMLElement, target: HTMLElement) {
  const style = window.getComputedStyle(source);
  for (const property of [
    "box-sizing",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
    "word-break",
    "overflow-wrap",
    "white-space",
    "text-indent",
    "tab-size",
  ]) {
    target.style.setProperty(property, style.getPropertyValue(property));
  }
}

export function InlineCompletionGhost({
  text,
  hasChips,
  composing,
  containerRef,
  onAccept,
}: {
  /** 当前草稿纯文本（未 trim——续写对尾部空白敏感）。 */
  text: string;
  hasChips: boolean;
  /** IME composition 进行中：不出补全也不接受。 */
  composing: boolean;
  /** composer 外层 ref：内部惰性查询 contenteditable，按它的排版对齐。 */
  containerRef: React.RefObject<HTMLElement | null>;
  /** 接受回调：把 suffix 追加进草稿。 */
  onAccept: (suffix: string) => void;
}) {
  const settingsQuery = useQuery(composerSettingsQueryOptions());
  const completionEnabled = settingsQuery.data?.completionEnabled === true;

  const [settled, setSettled] = useState("");
  useTimeout(() => setSettled(text), 400, text);
  const stable =
    completionEnabled &&
    !hasChips &&
    !composing &&
    settled.length >= 2 &&
    settled === text
      ? settled
      : "";
  const query = useQuery(composerInlineCompletionQueryOptions(stable));
  const [dismissed, setDismissed] = useState("");
  const rawSuffix = stable ? (query.data ?? null) : null;
  const suffix = rawSuffix && dismissed !== stable ? rawSuffix : null;

  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const syncScrollOffset = useCallback(() => {
    const mirror = mirrorRef.current;
    const editor = resolveEditor(containerRef.current);
    if (!mirror || !editor) return;
    mirror.style.transform = `translate3d(${-editor.scrollLeft}px, ${-editor.scrollTop}px, 0)`;
  }, [containerRef]);

  const syncGeometry = useCallback(() => {
    const mirror = mirrorRef.current;
    const overlay = overlayRef.current;
    const editor = resolveEditor(containerRef.current);
    if (!mirror || !overlay || !editor) return;
    copyTypography(editor, mirror);
    const host =
      overlay.offsetParent instanceof HTMLElement
        ? overlay.offsetParent
        : overlay.parentElement;
    if (!host) return;
    const editorRect = editor.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    overlay.style.left = `${editorRect.left - hostRect.left}px`;
    overlay.style.top = `${editorRect.top - hostRect.top}px`;
    overlay.style.width = `${editorRect.width}px`;
    overlay.style.height = `${editorRect.height}px`;
    mirror.style.transform = `translate3d(${-editor.scrollLeft}px, ${-editor.scrollTop}px, 0)`;
    overlay.style.opacity = "1";
  }, [containerRef]);

  useElementSync(containerRef, { suffix, text }, () => {
    if (!suffix) return;
    syncGeometry();
  });

  // 同步编辑器滚动偏移与 ResizeObserver，防止多行滚动或拖拽调整宽度时鬼影错位叠字。
  useExternalConnection(
    suffix ? `ghost:${suffix}:${text.length}` : false,
    () => {
      const container = containerRef.current;
      const editor = resolveEditor(container);
      const overlay = overlayRef.current;
      if (!container || !editor || !overlay) return;
      syncGeometry();
      const onScroll = () => syncScrollOffset();
      const onResize = () => syncGeometry();
      editor.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("resize", onResize, { passive: true });
      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(onResize);
        ro.observe(editor);
        ro.observe(container);
        const host =
          overlay.offsetParent instanceof HTMLElement
            ? overlay.offsetParent
            : overlay.parentElement;
        if (host && host !== container) ro.observe(host);
      }
      return () => {
        editor.removeEventListener("scroll", onScroll);
        window.removeEventListener("resize", onResize);
        ro?.disconnect();
      };
    },
  );

  const suffixRef = useRef<string | null>(null);
  suffixRef.current = suffix;
  const stableRef = useRef(stable);
  stableRef.current = stable;
  useElementEvent(
    containerRef,
    "keydown",
    suffix
      ? (event) => {
          const current = suffixRef.current;
          const editor = resolveEditor(containerRef.current);
          if (!current || !editor) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setDismissed(stableRef.current);
            return;
          }
          if (event.key !== "Tab" && event.key !== "ArrowRight") return;
          if (!caretAtEnd(editor)) return;
          event.preventDefault();
          event.stopPropagation();
          onAccept(current);
        }
      : null,
    true,
    suffix ?? "none",
  );

  if (!suffix || !containerRef.current) return null;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute overflow-hidden"
      ref={overlayRef}
      style={{ opacity: 0 }}
    >
      <div
        className="whitespace-pre-wrap break-words text-transparent will-change-transform"
        ref={mirrorRef}
      >
        {text}
        <span className="text-muted-foreground/60">{suffix}</span>
      </div>
    </div>
  );
}
