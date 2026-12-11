import {
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
  IconX,
} from "@tabler/icons-react";
import type * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type InlineRecoveryBannerProps = {
  title?: React.ReactNode;
  message: React.ReactNode;
  /**
   * - `"neutral"`: 标准 `data-surface="inset"` 内嵌卡（用于聊天时间线中的任务卡片恢复态）。
   * - `"danger"`: 柔红语义条（用于完整日志拉取失败、侧边问答发送失败等内联错误提示条）。
   */
  tone?: "neutral" | "danger";
  role?: "alert" | "status";
  onRetry?: () => void;
  retryLabel?: string;
  retryAriaLabel?: string;
  retrying?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
  testId?: string;
  dataStatus?: string;
};

/**
 * 基于 `data-surface="inset"` 与语义色令牌的可复用内联恢复横幅：
 * 展示状态文案、可访问的重试按钮以及可选的关闭按钮，自动适配全部六套主题。
 */
export function InlineRecoveryBanner({
  title,
  message,
  tone = "danger",
  role = "alert",
  onRetry,
  retryLabel = "重试",
  retryAriaLabel,
  retrying = false,
  onDismiss,
  dismissLabel = "关闭提示",
  className,
  testId,
  dataStatus,
}: InlineRecoveryBannerProps) {
  const isDanger = tone === "danger";
  const Icon = isDanger ? IconAlertTriangle : IconAlertCircle;

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 rounded-xl border px-3 py-2 text-xs",
        isDanger
          ? "border-[color-mix(in_srgb,var(--sem-danger)_30%,transparent)] bg-[var(--sem-danger-soft)] text-[var(--ink-1)]"
          : "border-[var(--inset-border)] bg-[var(--inset-bg)] text-[var(--ink-2)]",
        className,
      )}
      data-status={dataStatus}
      data-surface="inset"
      data-testid={testId}
      data-tone={tone}
      role={role}
    >
      <div className="flex min-w-0 flex-[1_1_13rem] items-start gap-2">
        <Icon
          aria-hidden="true"
          className={cn(
            "mt-0.5 size-4 shrink-0 text-[var(--sem-danger)]",
            !title && "mt-0",
          )}
        />
        <div className="min-w-0 flex-1">
          {title ? (
            <div className="break-words [overflow-wrap:anywhere] text-xs font-medium leading-snug text-[var(--ink-1)]">
              {title}
            </div>
          ) : null}
          <div
            className={cn(
              "break-words [overflow-wrap:anywhere] text-xs leading-relaxed",
              isDanger ? "text-[var(--sem-danger)]" : "text-[var(--ink-2)]",
              title && "mt-0.5",
            )}
          >
            {message}
          </div>
        </div>
      </div>

      {onRetry || onDismiss ? (
        <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
          {onRetry ? (
            <Button
              aria-label={retryAriaLabel ?? retryLabel}
              className={cn(
                isDanger &&
                  "border-[color-mix(in_srgb,var(--sem-danger)_30%,transparent)] text-[var(--sem-danger)] hover:text-[var(--sem-danger)]",
              )}
              loading={retrying}
              onClick={onRetry}
              size="xs"
              type="button"
              variant="outline"
            >
              <IconRefresh aria-hidden="true" className="size-3 shrink-0" />
              {retryLabel}
            </Button>
          ) : null}
          {onDismiss ? (
            <Button
              aria-label={dismissLabel}
              className={cn(
                isDanger &&
                  "text-[var(--sem-danger)] hover:bg-[color-mix(in_srgb,var(--sem-danger)_14%,transparent)] hover:text-[var(--sem-danger)]",
              )}
              onClick={onDismiss}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <IconX aria-hidden="true" className="size-3.5 shrink-0" />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
