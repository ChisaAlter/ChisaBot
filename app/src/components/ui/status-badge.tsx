import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

export type StatusTone = "neutral" | "ok" | "warn" | "danger" | "accent";
export type StatusBadgeSize = "xs" | "sm";

export const statusBadgeVariants = cva(
  "inline-flex shrink-0 items-center rounded-full border font-medium leading-none whitespace-nowrap",
  {
    variants: {
      tone: {
        neutral:
          "border-[var(--line)] bg-[var(--glass-2)] text-[color:var(--ink-2)]",
        ok: "border-[var(--sem-success-border)] bg-[var(--sem-success-soft)] text-[color:var(--sem-success)]",
        warn: "border-[var(--sem-warn-border)] bg-[var(--sem-warn-soft)] text-[color:var(--sem-warn)]",
        danger:
          "border-[var(--sem-danger-border)] bg-[var(--sem-danger-soft)] text-[color:var(--sem-danger)]",
        accent:
          "border-[var(--accent-ring)] bg-[var(--accent-blue-soft)] text-[color:var(--accent-blue-ink)]",
      },
      size: {
        xs: "h-5 gap-1 px-1.5 text-[11px]",
        sm: "h-6 gap-1.5 px-[9px] text-xs",
      },
    },
    defaultVariants: {
      tone: "neutral",
      size: "sm",
    },
  },
);

export type StatusBadgeProps = Omit<
  React.ComponentPropsWithoutRef<"span">,
  "children" | "className"
> &
  VariantProps<typeof statusBadgeVariants> & {
    tone?: StatusTone;
    size?: StatusBadgeSize;
    dot?: boolean;
    dotClassName?: string;
    icon?: React.ReactNode;
    children?: React.ReactNode;
    className?: string;
  };

/** 统一状态胶囊原语，消费经 WCAG AA 校准的语义色与细描边令牌。 */
export function StatusBadge({
  tone = "neutral",
  size = "sm",
  dot = false,
  dotClassName,
  icon,
  children,
  className,
  ...rest
}: StatusBadgeProps) {
  return (
    <span
      className={cn(statusBadgeVariants({ tone, size }), className)}
      {...rest}
    >
      {dot ? (
        <span aria-hidden className={cn("settings-status-dot", dotClassName)} />
      ) : null}
      {icon ? (
        <span aria-hidden className="inline-flex shrink-0 items-center">
          {icon}
        </span>
      ) : null}
      {children}
    </span>
  );
}
