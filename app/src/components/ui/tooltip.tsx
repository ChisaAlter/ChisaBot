"use client";

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import * as React from "react";
import { useExternalConnection } from "@/hooks/use-external-connection";
import { hasTouchFocusIntent } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";

export const DEFAULT_TOOLTIP_DELAY = 350;

const TooltipProviderDelayContext = React.createContext<number | undefined>(
  undefined,
);
const TooltipRootDelayContext = React.createContext<number | undefined>(
  undefined,
);

function TooltipProvider({
  delay = DEFAULT_TOOLTIP_DELAY,
  ...props
}: TooltipPrimitive.Provider.Props) {
  return (
    <TooltipProviderDelayContext.Provider value={delay}>
      <TooltipPrimitive.Provider
        data-slot="tooltip-provider"
        delay={delay}
        {...props}
      />
    </TooltipProviderDelayContext.Provider>
  );
}

type TooltipProps = TooltipPrimitive.Root.Props & {
  delay?: number | undefined;
};

function Tooltip({ delay, ...props }: TooltipProps) {
  const root = <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
  if (delay === undefined) return root;
  return (
    <TooltipRootDelayContext.Provider value={delay}>
      {root}
    </TooltipRootDelayContext.Provider>
  );
}

function TooltipTrigger({ delay, ...props }: TooltipPrimitive.Trigger.Props) {
  const providerDelay = React.useContext(TooltipProviderDelayContext);
  const rootDelay = React.useContext(TooltipRootDelayContext);
  const resolvedDelay =
    delay ?? rootDelay ?? providerDelay ?? DEFAULT_TOOLTIP_DELAY;

  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      delay={resolvedDelay}
      {...props}
    />
  );
}

function TooltipContent({
  className,
  side = "top",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  disableAnchorTracking,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<
    TooltipPrimitive.Positioner.Props,
    "align" | "alignOffset" | "disableAnchorTracking" | "side" | "sideOffset"
  >) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        className="isolate z-tooltip"
        disableAnchorTracking={disableAnchorTracking}
        side={side}
        sideOffset={sideOffset}
      >
        <TooltipPrimitive.Popup
          className={cn(
            "z-tooltip inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-[var(--r-sm)] bg-primary px-3 py-1.5 text-primary-foreground has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-10 **:data-[slot=kbd]:rounded-sm",
            className,
          )}
          data-slot="tooltip-content"
          {...props}
        >
          {children}
          <TooltipPrimitive.Arrow className="z-tooltip size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-primary fill-primary data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5" />
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

function getOverflowCandidates(trigger: HTMLElement | null): HTMLElement[] {
  if (!trigger) return [];
  const descendants = Array.from(
    trigger.querySelectorAll<HTMLElement>(
      ".truncate, [data-truncate], [class*='line-clamp-']",
    ),
  );
  return descendants.length > 0 ? [trigger, ...descendants] : [trigger];
}

function isElementTextOverflowing(trigger: HTMLElement | null): boolean {
  for (const node of getOverflowCandidates(trigger)) {
    if (
      node.scrollWidth > node.clientWidth ||
      node.scrollHeight > node.clientHeight
    ) {
      return true;
    }
  }
  return false;
}

function extractOverflowText(trigger: HTMLElement | null): string {
  if (!trigger) return "";
  const candidates = getOverflowCandidates(trigger);
  const overflowedTexts = candidates
    .filter(
      (node) =>
        node.scrollWidth > node.clientWidth ||
        node.scrollHeight > node.clientHeight,
    )
    .map((node) => node.textContent?.trim() ?? "")
    .filter(Boolean);

  if (overflowedTexts.length > 0) {
    return Array.from(new Set(overflowedTexts)).join("\n");
  }
  return trigger.textContent?.trim() ?? "";
}

export type TruncatedTooltipProps = {
  /** 溢出时显示的提示内容；未提供时自动读取发生溢出的元素文本。 */
  content?: React.ReactNode;
  /** 纯文本快捷属性；未传 ReactElement children 时渲染为单行截断 span。 */
  text?: string;
  children?: React.ReactNode;
  className?: string;
  contentClassName?: string;
  delay?: number;
  closeDelay?: number;
  disabled?: boolean;
} & Pick<
  React.ComponentProps<typeof TooltipContent>,
  "align" | "alignOffset" | "disableAnchorTracking" | "side" | "sideOffset"
>;

function hasRenderableContent(value: React.ReactNode): boolean {
  return (
    value !== null && value !== undefined && value !== false && value !== ""
  );
}

/**
 * 仅在目标元素真实发生文本溢出（scrollWidth > clientWidth 或 scrollHeight > clientHeight）
 * 时才激活弹出的 Tooltip，直接复用子元素作为 Trigger，零额外包装与零布局抖动。
 */
function TruncatedTooltip({
  content,
  text,
  children,
  className,
  contentClassName,
  delay,
  closeDelay,
  disabled = false,
  side = "top",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  disableAnchorTracking,
}: TruncatedTooltipProps) {
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = React.useState(false);
  const [measuredText, setMeasuredText] = React.useState("");

  useExternalConnection(disabled && open, () => {
    setOpen(false);
  });

  useExternalConnection(open, () => {
    const trigger = triggerRef.current;
    if (!trigger || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      if (!isElementTextOverflowing(trigger)) {
        setOpen(false);
        return;
      }
      if (!hasRenderableContent(content) && !hasRenderableContent(text)) {
        const nextText = extractOverflowText(trigger);
        if (!nextText) setOpen(false);
        else setMeasuredText(nextText);
      }
    };
    const observer = new ResizeObserver(sync);
    for (const candidate of getOverflowCandidates(trigger)) {
      observer.observe(candidate);
    }
    return () => observer.disconnect();
  });

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen || disabled) {
        setOpen(false);
        return;
      }
      const trigger = triggerRef.current;
      if (!trigger) {
        setOpen(false);
        return;
      }
      if (hasTouchFocusIntent(trigger.ownerDocument)) {
        setOpen(false);
        return;
      }
      if (!isElementTextOverflowing(trigger)) {
        setOpen(false);
        return;
      }
      if (hasRenderableContent(content) || hasRenderableContent(text)) {
        setOpen(true);
        return;
      }
      const fallbackText = extractOverflowText(trigger);
      if (!fallbackText) {
        setOpen(false);
        return;
      }
      setMeasuredText(fallbackText);
      setOpen(true);
    },
    [content, disabled, text],
  );

  const triggerElement = React.isValidElement(children) ? (
    children
  ) : (
    <span className={cn("block min-w-0 truncate", className)}>
      {text ?? children}
    </span>
  );

  const resolvedContent = hasRenderableContent(content)
    ? content
    : hasRenderableContent(text)
      ? text
      : measuredText;

  return (
    <Tooltip disabled={disabled} onOpenChange={handleOpenChange} open={open}>
      <TooltipTrigger
        closeDelay={closeDelay}
        delay={delay}
        disabled={disabled}
        ref={triggerRef}
        render={triggerElement}
      />
      <TooltipContent
        align={align}
        alignOffset={alignOffset}
        className={cn("whitespace-pre-wrap break-words", contentClassName)}
        disableAnchorTracking={disableAnchorTracking}
        side={side}
        sideOffset={sideOffset}
      >
        {resolvedContent}
      </TooltipContent>
    </Tooltip>
  );
}

export {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  TruncatedTooltip,
};
