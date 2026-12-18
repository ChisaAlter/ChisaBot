import {
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconChevronUp,
  IconPlus,
  IconSparkles,
} from "@tabler/icons-react";
import type * as React from "react";
import { useRef } from "react";
import { useElementSync } from "@/hooks";
import { cn } from "@/lib/utils";
import { Button } from "../../ui/button";
import type { ComposerShape } from "./dock-geometry";

type UseComposerShapeParams = {
  attachmentsEnabled: boolean;
  compact: boolean;
  conversation: boolean;
  conversationNarrow: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  disabled: boolean;
  expanded: boolean;
  handsOff: boolean;
  hasAttachments: boolean;
  hasCandidates: boolean;
  hasNewline: boolean;
  onConversationNarrowChange: (next: boolean) => void;
  onShapeChange: ((shape: ComposerShape) => void) | undefined;
  openFilePicker: () => void;
  replyQuoteOpen: boolean;
  reportDockShape: (shape: ComposerShape) => void;
  setExpanded: (next: boolean) => void;
  wrappedMultiline: boolean;
};

export function useComposerShape(params: UseComposerShapeParams) {
  const {
    attachmentsEnabled,
    compact,
    conversation,
    conversationNarrow,
    containerRef,
    disabled,
    expanded,
    handsOff,
    hasAttachments,
    hasCandidates,
    hasNewline,
    onConversationNarrowChange,
    onShapeChange,
    openFilePicker,
    replyQuoteOpen,
    reportDockShape,
    setExpanded,
    wrappedMultiline,
  } = params;

  // 显式形态机：仅纯单行、非展开、无引用、无附件、无候选条时为 pill（48px / r24）；其余一律 card（20px 圆角）。
  const pillContentFits =
    !hasNewline &&
    !wrappedMultiline &&
    !replyQuoteOpen &&
    !hasAttachments &&
    !hasCandidates;
  const shape: ComposerShape =
    (conversation && conversationNarrow && pillContentFits) ||
    (!conversation && compact && !expanded && pillContentFits)
      ? "pill"
      : "card";

  const onShapeChangeRef = useRef(onShapeChange);
  onShapeChangeRef.current = onShapeChange;
  useElementSync(containerRef, shape, () => {
    reportDockShape(shape);
    onShapeChangeRef.current?.(shape);
  });

  const renderAttachButton = (inToolbar: boolean) =>
    attachmentsEnabled || handsOff ? (
      <Button
        aria-label={"附加文件"}
        className={cn("glass-composer-icon", inToolbar && "cmp-attach-btn")}
        disabled={disabled}
        onClick={openFilePicker}
        size="icon"
        type="button"
        variant="ghost"
      >
        <IconPlus className={inToolbar ? "size-[16px]" : "size-[17px]"} />
      </Button>
    ) : compact ? (
      <Button
        aria-label={"更多消息选项不可用"}
        className={cn(
          "glass-composer-icon disabled:opacity-40",
          inToolbar && "cmp-attach-btn",
        )}
        disabled
        size="icon"
        type="button"
        variant="ghost"
      >
        <IconPlus className={inToolbar ? "size-[16px]" : "size-[17px]"} />
      </Button>
    ) : null;

  const expandToggle = compact ? (
    <Button
      aria-label={expanded ? "收起输入框选项" : "展开输入框选项"}
      className="glass-composer-icon shrink-0"
      data-testid={expanded ? "composer-collapse" : "composer-expand"}
      onClick={() => setExpanded(!expanded)}
      size="icon"
      title={expanded ? "收起输入框选项" : "展开输入框选项"}
      type="button"
      variant="ghost"
    >
      <IconChevronUp
        className={cn(
          "size-[16px] transition-transform duration-200 ease-out motion-reduce:transition-none",
          expanded && "rotate-180",
        )}
      />
    </Button>
  ) : null;

  const conversationShapeToggle = conversation ? (
    <Button
      aria-label={conversationNarrow ? "切换为宽条输入框" : "切换为窄条输入框"}
      aria-pressed={conversationNarrow}
      className="glass-composer-icon shrink-0"
      data-testid="composer-shape-toggle"
      onClick={() => onConversationNarrowChange(!conversationNarrow)}
      size="icon"
      title={conversationNarrow ? "切换为宽条输入框" : "切换为窄条输入框"}
      type="button"
      variant="ghost"
    >
      {conversationNarrow ? (
        <IconArrowsMaximize className="size-[16px]" />
      ) : (
        <IconArrowsMinimize className="size-[16px]" />
      )}
    </Button>
  ) : null;

  const spotlightButton = (
    <Button
      aria-label={"助理快捷指令与随手问 (Alt+Space)"}
      className="glass-composer-icon cmp-tool-icon"
      data-testid="composer-spotlight-btn"
      disabled={disabled}
      onClick={() =>
        window.dispatchEvent(new CustomEvent("chisabot-spotlight"))
      }
      size="icon"
      title={"助理快捷指令与随手问 (Alt+Space)"}
      type="button"
      variant="ghost"
    >
      <IconSparkles className="size-[15px]" />
    </Button>
  );

  return {
    expandToggle,
    conversationShapeToggle,
    renderAttachButton,
    shape,
    spotlightButton,
  };
}
