import { IconAlertTriangle, IconChevronRight, IconInbox } from "@tabler/icons-react";
import type * as React from "react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useT } from "@/lib/i18n";
import { presentUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";

/**
 * Skyglass building blocks (DESIGN.md §11). Thin, class-based wrappers so a page reads as structure
 * and the look stays in styles.css. `PageShell` / `PageSection` / `PageRows` cover the common case;
 * reach for these when a page needs a card with a header, a grid of tiles, or a save bar.
 */

/** Unified card container (16px radius). `interactive` lifts on hover; `dashed` is empty-state; `table` wraps tables cleanly. */
export function Card({
  className,
  interactive,
  dashed,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & {
  interactive?: boolean;
  dashed?: boolean;
  variant?: "default" | "table";
}) {
  return (
    <div
      className={cn(
        "sg-card",
        variant === "table" && "is-table",
        interactive && "is-interactive",
        dashed && "is-dashed",
        className,
      )}
      data-slot="sg-card"
      data-surface="control"
      data-variant={variant !== "default" ? variant : undefined}
      {...props}
    />
  );
}

export function CardHeader({
  title,
  description,
  icon,
  action,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("sg-card-h", className)}>
      {icon ? <span className="sg-ico">{icon}</span> : null}
      <div className="min-w-0 flex-[1_1_12rem]">
        <h3 className="break-words [overflow-wrap:anywhere]">{title}</h3>
        {description ? (
          <p className="break-words [overflow-wrap:anywhere]">{description}</p>
        ) : null}
      </div>
      {action}
    </div>
  );
}

export function CardBody({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("sg-card-b", className)} {...props} />;
}

/** Segmented filter on the left, search on the right; 16 below. */
export function Toolbar({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("sg-toolbar", className)} {...props} />;
}

/** 13px label · 32px value · 12px comparison. */
export function StatTile({
  label,
  value,
  delta,
  icon,
  tone,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  delta?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: "ok" | "warn" | "danger";
}) {
  return (
    <Card className="sg-stat">
      <div className="sg-stat-k">
        {icon}
        {label}
      </div>
      <div className={cn("sg-stat-v", tone && `is-${tone}`)}>{value}</div>
      {delta ? <div className="sg-stat-d">{delta}</div> : null}
    </Card>
  );
}

/** Dashed glass card · 52px icon tile · title · one sentence · primary action. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("sg-empty", className)} dashed>
      <span className="sg-empty-ic">{icon ?? <IconInbox className="size-6" />}</span>
      <h3>{title}</h3>
      {description ? <p>{description}</p> : null}
      {action}
    </Card>
  );
}

/** Light-red glass: what failed, the next step (usually 重试), raw detail folded away. */
export function ErrorCard({
  title,
  description,
  detail,
  error,
  fallbackDescription,
  action,
  onRetry,
  retryLabel,
  className,
  headingLevel = 4,
  ...rest
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  detail?: React.ReactNode;
  error?: unknown;
  fallbackDescription?: string;
  action?: React.ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
  /**
   * 标题层级（默认 h4）。页面级错误卡（页面上 h1 之后的第一个标题）传 2，
   * 避免标题层级跳级（原 DeviceErrorCard 存在的唯一理由）。
   */
  headingLevel?: 2 | 3 | 4;
} & Omit<React.ComponentProps<"div">, "title">) {
  const t = useT();
  const [detailOpen, setDetailOpen] = useState(false);
  const presented =
    error !== undefined
      ? presentUserError(
          error,
          fallbackDescription ? { fallback: fallbackDescription } : undefined,
        )
      : null;
  const resolvedDescription = description ?? presented?.summary;
  const resolvedDetail = detail ?? presented?.detail;
  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  return (
    <div className={cn("sg-errcard", className)} role="alert" {...rest}>
      <IconAlertTriangle className="sg-errcard-ic size-[18px] shrink-0" />
      <div className="min-w-0 flex-1">
        <Heading className="break-words [overflow-wrap:anywhere]">{title}</Heading>
        {resolvedDescription ? (
          <p className="break-words [overflow-wrap:anywhere]">
            {resolvedDescription}
          </p>
        ) : null}
        {onRetry ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              onClick={onRetry}
              size="sm"
              type="button"
              variant="outline"
            >
              {retryLabel ?? t("common.retry")}
            </Button>
            {action}
          </div>
        ) : (
          action
        )}
        {resolvedDetail ? (
          <div className="mt-1.5 min-w-0 text-[13px] text-[var(--text-caption)]">
            <button
              aria-expanded={detailOpen}
              className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap transition-colors duration-150 hover:text-[var(--ink-1)]"
              onClick={() => setDetailOpen((prev) => !prev)}
              type="button"
            >
              <IconChevronRight
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none",
                  detailOpen && "rotate-90",
                )}
              />
              {t("common.viewDetails")}
            </button>
            <SmoothCollapse open={detailOpen}>
              <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {resolvedDetail}
              </pre>
            </SmoothCollapse>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 未保存栏 (DESIGN.md §11): a pill floating at the bottom of the centre pane — pulsing dot, 有未保存的
 * 更改, 放弃 and an async 保存. Portalled into `.glass-main` so it stays put while the page scrolls.
 */
export function SaveBar({
  show,
  message,
  children,
}: {
  show: boolean;
  message?: React.ReactNode;
  /** The buttons: a ghost 放弃 then the async 保存 (Button feedback="save"). */
  children: React.ReactNode;
}) {
  const t = useT();
  const host = typeof document === "undefined" ? null : document.querySelector(".glass-main");
  const bar = (
    <div
      aria-hidden={!show || undefined}
      aria-label={t("common.unsavedChangesAria")}
      className={cn("sg-savebar", show && "is-shown")}
      data-surface="elevated"
      inert={!show}
      role="region"
    >
      <span aria-hidden className="sg-savebar-pulse shrink-0" />
      <span className="sg-savebar-msg min-w-0">
        {message ?? t("common.unsavedChanges")}
      </span>
      <span className="flex shrink-0 flex-wrap items-center gap-2">{children}</span>
    </div>
  );
  return host ? createPortal(bar, host) : bar;
}
