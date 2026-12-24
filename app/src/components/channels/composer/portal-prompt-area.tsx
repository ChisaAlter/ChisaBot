import {
  type PromptAreaHandle,
  type PromptAreaProps,
  usePromptArea,
} from "prompt-area";
import type { TriggerSuggestion } from "prompt-area/helpers";
import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type Ref,
  useCallback,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import { LiveRegion } from "@/components/ui/live-announcer";
import { useAutoFocus, useDocumentEvent, useElementSync } from "@/hooks";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const TRIGGER_MENU_MAX_HEIGHT = 240;

function TriggerPortalMenu({
  listboxId,
  getOptionId,
  accessibilityLabel,
  suggestions,
  loading,
  error,
  emptyMessage,
  selectedIndex,
  onSelect,
  onDismiss,
  triggerRect,
  triggerChar,
}: {
  listboxId: string;
  getOptionId: (index: number) => string;
  accessibilityLabel?: string;
  suggestions: readonly TriggerSuggestion[];
  loading: boolean;
  error: string | null;
  emptyMessage?: string;
  selectedIndex: number;
  onSelect: (suggestion: TriggerSuggestion) => void;
  onDismiss: () => void;
  triggerRect: DOMRect | null;
  triggerChar: string;
}) {
  const t = useT();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const selectedRef = useRef<HTMLButtonElement | null>(null);

  useElementSync(selectedRef, selectedIndex, (el) => {
    el.scrollIntoView({ block: "nearest" });
  });

  useDocumentEvent(
    "mousedown",
    useCallback(
      (event: MouseEvent) => {
        const target = event.target;
        if (
          menuRef.current &&
          target instanceof Node &&
          !menuRef.current.contains(target)
        ) {
          onDismiss();
        }
      },
      [onDismiss],
    ),
  );

  if (
    typeof document === "undefined" ||
    !triggerRect ||
    (suggestions.length === 0 && !loading && !error && !emptyMessage)
  ) {
    return null;
  }

  const viewportW =
    typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportH =
    typeof window !== "undefined" ? window.innerHeight : 800;
  const width = Math.min(320, Math.max(200, viewportW - 32));
  const left = Math.max(16, Math.min(triggerRect.left, viewportW - width - 16));
  const spaceBelow = viewportH - triggerRect.bottom;
  const openAbove =
    spaceBelow < TRIGGER_MENU_MAX_HEIGHT + 44 &&
    triggerRect.top > spaceBelow;

  const positionStyle: CSSProperties = {
    position: "fixed",
    left: `${Math.round(left)}px`,
    width: `${Math.round(width)}px`,
    ...(openAbove
      ? { bottom: `${Math.max(8, Math.round(viewportH - triggerRect.top + 6))}px` }
      : { top: `${Math.max(8, Math.round(triggerRect.bottom + 6))}px` }),
  };

  const listboxLabel = accessibilityLabel?.trim()
    ? `${accessibilityLabel.trim()} suggestions`
    : `${triggerChar} suggestions`;

  const menu = (
    <div
      aria-label={listboxLabel}
      className="portal-menu z-popover flex flex-col overflow-hidden rounded-[14px] border border-[var(--line-strong)] text-[var(--ink-1)] shadow-[var(--elevated-shadow)]"
      data-surface="elevated"
      data-testid="composer-trigger-menu"
      id={listboxId}
      ref={menuRef}
      role="listbox"
      style={positionStyle}
    >
      <div
        className="flex flex-col gap-0.5 overflow-y-auto p-1.5"
        style={{ maxHeight: `${TRIGGER_MENU_MAX_HEIGHT}px` }}
      >
        {loading ? (
          <div className="px-3 py-2 text-xs text-[var(--ink-3)]">
            {t("chat.composer.loading")}
          </div>
        ) : error ? (
          <div
            className="px-3 py-2 text-xs text-[var(--sem-danger)]"
            role="alert"
          >
            {error}
          </div>
        ) : suggestions.length === 0 ? (
          <div className="px-3 py-2 text-xs text-[var(--ink-3)]">
            {emptyMessage}
          </div>
        ) : (
          suggestions.map((suggestion, index) => {
            const selected = index === selectedIndex;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "flex w-full items-start gap-2 rounded-[10px] px-2.5 py-2 text-left text-sm transition-colors outline-none",
                  selected
                    ? "bg-[var(--active-wash)] text-[var(--ink-1)]"
                    : "text-[var(--ink-2)] hover:bg-[var(--hover-wash)] hover:text-[var(--ink-1)]",
                )}
                data-active={selected ? "true" : undefined}
                id={getOptionId(index)}
                key={suggestion.value}
                onClick={() => onSelect(suggestion)}
                onMouseDown={(event) => event.preventDefault()}
                ref={selected ? selectedRef : undefined}
                role="option"
                tabIndex={-1}
                type="button"
              >
                {suggestion.icon ? (
                  <span className="mt-0.5 shrink-0">{suggestion.icon}</span>
                ) : null}
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate font-medium text-[13px] leading-snug text-[var(--ink-1)]">
                    {suggestion.label}
                  </span>
                  {suggestion.description ? (
                    <span className="truncate text-[11.5px] leading-snug text-[var(--ink-3)]">
                      {suggestion.description}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })
        )}
      </div>
      {suggestions.length > 0 ? (
        <div
          aria-hidden="true"
          className="flex items-center justify-between border-t border-[var(--line)] px-2.5 py-1 text-[11px] text-[var(--ink-4)]"
        >
          <span>{t("chat.composer.navHint")}</span>
          <span>{t("chat.composer.escClose")}</span>
        </div>
      ) : null}
    </div>
  );

  return createPortal(menu, document.body);
}

/**
 * 基于 `usePromptArea` 的统一编辑器壳：
 * - 保持与 `PromptArea` 完全一致的 DOM 类名、无障碍属性与命令式 Handle；
 * - 将 `@` / `/` 触发菜单经由 `createPortal(..., document.body)` 脱离 `.glass-composer` 的
 *   `backdrop-filter` 与 `.composer-frame` 的 `container-type` 包含块，根治宽屏坐标飞出视口。
 */
export function PortalPromptArea({
  value,
  onChange,
  triggers,
  placeholder,
  className,
  disabled = false,
  markdown,
  markdownHeadings,
  normalizeBullets,
  onSubmit,
  onEscape,
  onChipClick,
  onChipAdd,
  onChipDelete,
  onLinkClick,
  onPaste,
  onUndo,
  onRedo,
  minHeight = 20,
  maxHeight,
  autoFocus = false,
  "aria-label": ariaLabel,
  "data-test-id": dataTestId,
  onImagePaste,
  onKeyDown,
  onBlur,
  onRawPaste,
  submitOnEnter,
  spellCheck,
  maxLength,
  "aria-describedby": ariaDescribedBy,
  ref,
}: Omit<
  PromptAreaProps,
  | "autoGrow"
  | "images"
  | "imagePosition"
  | "onImageRemove"
  | "onImageClick"
  | "files"
  | "filePosition"
  | "onFileRemove"
  | "onFileClick"
> & {
  ref?: Ref<PromptAreaHandle>;
}) {
  const t = useT();
  const {
    editorRef,
    activeTrigger,
    suggestions,
    suggestionsLoading,
    suggestionsError,
    selectedSuggestionIndex,
    handleInput,
    handleKeyDown,
    handleClick,
    handleMouseDown,
    selectSuggestion,
    dismissTrigger,
    handle,
    triggerRect,
    eventHandlers,
  } = usePromptArea({
    value,
    onChange,
    triggers,
    disabled,
    onSubmit,
    onEscape,
    onChipClick,
    onChipAdd,
    onChipDelete,
    onLinkClick,
    onPaste,
    onRawPaste,
    onUndo,
    onRedo,
    onImagePaste,
    markdown,
    markdownHeadings,
    normalizeBullets,
    submitOnEnter,
    maxLength,
  });

  useImperativeHandle(ref, () => handle, [handle]);
  useAutoFocus(editorRef, autoFocus);

  const editorStyle = useMemo<CSSProperties>(() => {
    const next: CSSProperties = { minHeight: `${minHeight}px` };
    if (maxHeight !== undefined) {
      next.maxHeight = `${maxHeight}px`;
      next.overflowY = "auto";
    }
    return next;
  }, [minHeight, maxHeight]);

  const handleCombinedKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event);
      if (!event.defaultPrevented) {
        handleKeyDown(event);
      }
    },
    [onKeyDown, handleKeyDown],
  );

  const handleCombinedBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      onBlur?.(event);
      eventHandlers.onBlur();
    },
    [onBlur, eventHandlers],
  );

  const listboxId = useId();
  const getOptionId = useCallback(
    (index: number) => `${listboxId}-option-${index}`,
    [listboxId],
  );

  const hasDropdownTriggers = useMemo(
    () => Boolean(triggers?.some((trigger) => trigger.mode === "dropdown")),
    [triggers],
  );

  const isDropdownTriggerActive =
    activeTrigger !== null && activeTrigger.config.mode === "dropdown";
  const hasMenuContent =
    suggestions.length > 0 ||
    suggestionsLoading ||
    Boolean(suggestionsError) ||
    Boolean(activeTrigger?.config.emptyMessage);
  const isMenuOpen =
    isDropdownTriggerActive && triggerRect !== null && hasMenuContent;

  const activeOptionId =
    isMenuOpen &&
    !suggestionsLoading &&
    !suggestionsError &&
    selectedSuggestionIndex >= 0 &&
    selectedSuggestionIndex < suggestions.length
      ? getOptionId(selectedSuggestionIndex)
      : undefined;

  const statusAnnouncement = !isMenuOpen
    ? ""
    : suggestionsLoading
      ? t("chat.composer.loading")
      : suggestionsError
        ? ""
        : suggestions.length === 0
          ? (activeTrigger?.config.emptyMessage ?? "")
          : t("chat.composer.suggestionCount", { count: suggestions.length });

  const isEmpty =
    value.length === 0 ||
    (value.length === 1 && value[0]?.type === "text" && value[0].text === "");
  const placeholderText = Array.isArray(placeholder)
    ? (placeholder[0] ?? "")
    : placeholder;

  const sharedEditorProps = {
    "aria-describedby": ariaDescribedBy,
    "aria-disabled": disabled || undefined,
    "aria-label": ariaLabel ?? "Text input",
    className: cn(
      "prompt-area-editor w-full min-w-0 break-words whitespace-pre-wrap outline-none",
      disabled && "cursor-not-allowed opacity-50",
    ),
    contentEditable: !disabled,
    "data-test-id": dataTestId,
    dir: "auto",
    onBlur: handleCombinedBlur,
    onClick: handleClick,
    onCompositionEnd: eventHandlers.onCompositionEnd,
    onCompositionStart: eventHandlers.onCompositionStart,
    onCopy: eventHandlers.onCopy,
    onCut: eventHandlers.onCut,
    onDragOver: eventHandlers.onDragOver,
    onDrop: eventHandlers.onDrop,
    onInput: handleInput,
    onKeyDown: handleCombinedKeyDown,
    onMouseDown: handleMouseDown,
    onPaste: eventHandlers.onPaste,
    ref: editorRef,
    spellCheck,
    style: editorStyle,
    suppressContentEditableWarning: true,
  } as const;

  return (
    <div
      className={cn(
        "prompt-area-container relative text-sm leading-relaxed",
        className,
      )}
    >
      <div className="relative min-w-0">
        {hasDropdownTriggers ? (
          <div
            {...sharedEditorProps}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-controls={isMenuOpen ? listboxId : undefined}
            aria-expanded={isMenuOpen}
            aria-haspopup="listbox"
            dir="auto"
            role="combobox"
            tabIndex={disabled ? -1 : 0}
          />
        ) : (
          /* biome-ignore lint/a11y/useSemanticElements: prompt-area 基于 contentEditable 渲染行内 chip 节点，需保持 role="textbox" */
          <div
            {...sharedEditorProps}
            aria-multiline="true"
            dir="auto"
            role="textbox"
            tabIndex={disabled ? -1 : 0}
          />
        )}
        {isEmpty && placeholderText ? (
          <div
            aria-hidden="true"
            className="prompt-area-placeholder pointer-events-none absolute inset-x-0 top-0 select-none"
            style={{ color: "var(--prompt-area-placeholder, var(--text-placeholder))" }}
          >
            {placeholderText}
          </div>
        ) : null}
      </div>
      <LiveRegion atomic politeness="polite">
        {statusAnnouncement}
      </LiveRegion>
      {isMenuOpen && activeTrigger ? (
        <TriggerPortalMenu
          accessibilityLabel={activeTrigger.config.accessibilityLabel}
          emptyMessage={activeTrigger.config.emptyMessage}
          error={suggestionsError}
          getOptionId={getOptionId}
          listboxId={listboxId}
          loading={suggestionsLoading}
          onDismiss={dismissTrigger}
          onSelect={selectSuggestion}
          selectedIndex={selectedSuggestionIndex}
          suggestions={suggestions}
          triggerChar={activeTrigger.config.char}
          triggerRect={triggerRect}
        />
      ) : null}
    </div>
  );
}
