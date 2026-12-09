import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cn } from "@/lib/utils";

const bubbleVariants = cva(
  "group/bubble relative flex w-fit max-w-[80%] min-w-0 flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end data-[variant=ghost]:max-w-full data-[variant=assistant]:max-w-full data-[bubble-tier=doc]:w-full data-[bubble-tier=doc]:max-w-full data-[bubble-tier=short]:max-w-full data-[bubble-tier=embedded]:w-full data-[bubble-tier=embedded]:max-w-full",
  {
    variants: {
      variant: {
        default:
          "*:data-[slot=bubble-content]:bg-primary *:data-[slot=bubble-content]:text-primary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-primary/80",
        assistant: "",
        secondary:
          "*:data-[slot=bubble-content]:bg-secondary *:data-[slot=bubble-content]:text-secondary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]",
        muted:
          "*:data-[slot=bubble-content]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklch,var(--muted),var(--foreground)_5%)]",
        tinted:
          "*:data-[slot=bubble-content]:bg-[oklch(from_var(--primary)_0.93_calc(c*0.4)_h)] *:data-[slot=bubble-content]:text-foreground dark:*:data-[slot=bubble-content]:bg-[oklch(from_var(--primary)_0.3_calc(c*0.4)_h)] [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[oklch(from_var(--primary)_0.88_calc(c*0.5)_h)] dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-[oklch(from_var(--primary)_0.35_calc(c*0.5)_h)]",
        outline:
          "*:data-[slot=bubble-content]:border-border *:data-[slot=bubble-content]:bg-background [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-input/30",
        ghost:
          "border-none *:data-[slot=bubble-content]:rounded-none *:data-[slot=bubble-content]:bg-transparent *:data-[slot=bubble-content]:p-0 [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted/50",
        destructive:
          "*:data-[slot=bubble-content]:bg-destructive/10 *:data-[slot=bubble-content]:text-destructive dark:*:data-[slot=bubble-content]:bg-destructive/20 [&>[data-slot=bubble-content]:is(button,a):hover]:bg-destructive/20 dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-destructive/30",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type BubbleSurface = "bare" | "bubble";
export type BubbleTier = "short" | "doc" | "embedded";

function Bubble({
  variant = "default",
  align = "start",
  surface,
  joinTop = false,
  joinBottom = false,
  bubbleTier,
  className,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof bubbleVariants> & {
    align?: "start" | "end";
    surface?: BubbleSurface;
    joinTop?: boolean;
    joinBottom?: boolean;
    bubbleTier?: BubbleTier;
  }) {
  const resolvedSurface: BubbleSurface =
    surface ?? (variant === "ghost" ? "bare" : "bubble");

  return (
    <div
      data-slot="bubble"
      data-variant={variant}
      data-align={align}
      data-surface-mode={resolvedSurface}
      data-join-top={joinTop ? "true" : undefined}
      data-join-bottom={joinBottom ? "true" : undefined}
      data-bubble-tier={bubbleTier}
      className={cn(bubbleVariants({ variant }), className)}
      {...props}
    />
  );
}

function BubbleContent({
  className,
  surface = "bubble",
  joinTop = false,
  joinBottom = false,
  bubbleTier,
  render,
  ...props
}: useRender.ComponentProps<"div"> & {
  surface?: BubbleSurface;
  joinTop?: boolean;
  joinBottom?: boolean;
  bubbleTier?: BubbleTier;
}) {
  return useRender({
    defaultTagName: "div",
    props: mergeProps<"div">(
      {
        "data-surface": surface,
        "data-join-top": joinTop ? "true" : undefined,
        "data-join-bottom": joinBottom ? "true" : undefined,
        "data-bubble-tier": bubbleTier,
        className: cn(
          "w-fit max-w-full min-w-0 overflow-hidden rounded-[18px] border border-transparent px-3 py-2 text-sm leading-relaxed wrap-break-word group-data-[align=end]/bubble:self-end [button]:text-left [button,a]:transition-colors [button,a]:outline-none [button,a]:focus-visible:outline-2 [button,a]:focus-visible:outline-solid [button,a]:focus-visible:outline-offset-2 [button,a]:focus-visible:outline-[var(--focus-line)]",
          surface === "bare" && "rounded-none border-0 bg-transparent p-0",
          className,
        ),
      } as React.ComponentProps<"div">,
      props,
    ),
    render,
    state: {
      slot: "bubble-content",
    },
  });
}

export { Bubble, BubbleContent };
