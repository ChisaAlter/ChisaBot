import type * as React from "react";
import {
  MessageScroller as MessageScrollerPrimitive,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from "@/vendor/shadcn-react-message-scroller/lib";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { IconArrowDown } from "@tabler/icons-react";

function MessageScrollerProvider(
  props: React.ComponentProps<typeof MessageScrollerPrimitive.Provider>,
) {
  return <MessageScrollerPrimitive.Provider {...props} />;
}

function MessageScroller({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Root>) {
  return (
    <MessageScrollerPrimitive.Root
      data-slot="message-scroller"
      className={cn(
        "group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden",
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerViewport({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Viewport>) {
  return (
    <MessageScrollerPrimitive.Viewport
      data-slot="message-scroller-viewport"
      className={cn(
        "size-full min-h-0 min-w-0 outline-none focus:outline-none scrollbar-thin [scrollbar-gutter:stable_both-edges] overflow-y-auto overscroll-contain contain-content data-autoscrolling:scrollbar-thumb-transparent data-autoscrolling:scrollbar-track-transparent",
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerContent({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Content>) {
  return (
    <MessageScrollerPrimitive.Content
      data-slot="message-scroller-content"
      className={cn("flex h-max min-h-full flex-col gap-5", className)}
      {...props}
    />
  );
}

function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Item>) {
  return (
    <MessageScrollerPrimitive.Item
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={cn(
        // Do not use `content-visibility: auto`: short transcripts can reserve item height without
        // painting the message until a scroll/resize forces it.
        "min-w-0 shrink-0",
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerButton({
  direction = "end",
  className,
  children,
  render,
  variant = "secondary",
  size = "icon-sm",
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Button> &
  Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <MessageScrollerPrimitive.Button
      data-slot="message-scroller-button"
      data-direction={direction}
      data-variant={variant}
      data-size={size}
      direction={direction}
      className={cn(
        "absolute inset-s-1/2 -translate-x-1/2 border-border bg-background text-foreground transition-[translate,scale,opacity,background-color,color] duration-200 hover:bg-muted hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=false]:duration-[180ms] data-[active=false]:ease-[cubic-bezier(0.4,0,1,1)] data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 data-[active=true]:ease-[cubic-bezier(0.22,1,0.36,1)] data-[direction=end]:bottom-4 data-[direction=end]:data-[active=false]:translate-y-2 data-[direction=start]:top-4 data-[direction=start]:data-[active=false]:-translate-y-2 rtl:translate-x-1/2 data-[direction=start]:[&_svg]:rotate-180 motion-reduce:transition-opacity motion-reduce:transform-none",
        className,
      )}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? (
        <>
          <IconArrowDown />
          <span className="sr-only">
            {direction === "end" ? "滚动到底部" : "滚动到顶部"}
          </span>
        </>
      )}
    </MessageScrollerPrimitive.Button>
  );
}

/** 测量滚动视口的左右滚动条占槽宽度（兼容 `scrollbar-gutter: stable both-edges` 与常规单侧滚动条）。 */
function measureViewportScrollbarGutters(
  viewport: HTMLElement | null,
): { left: number; right: number } {
  if (!viewport) return { left: 0, right: 0 };
  const vpStyle = getComputedStyle(viewport);
  const borderW =
    (parseFloat(vpStyle.borderLeftWidth) || 0) +
    (parseFloat(vpStyle.borderRightWidth) || 0);
  const gutterTotal = Math.max(
    0,
    Math.round(viewport.offsetWidth - viewport.clientWidth - borderW),
  );
  const scrollbarGutter =
    (typeof vpStyle.getPropertyValue === "function"
      ? vpStyle.getPropertyValue("scrollbar-gutter")
      : "") ||
    (typeof vpStyle.scrollbarGutter === "string"
      ? vpStyle.scrollbarGutter
      : "");
  if (scrollbarGutter.includes("both-edges")) {
    const left = Math.floor(gutterTotal / 2);
    return { left, right: gutterTotal - left };
  }
  return { left: 0, right: gutterTotal };
}

export {
  measureViewportScrollbarGutters,
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
};
