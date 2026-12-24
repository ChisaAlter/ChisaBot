import { IconCheck, IconCopy, IconLoader2 } from "@tabler/icons-react";
import { type MouseEvent, memo, type ReactNode, useRef, useState } from "react";
import { useAsyncAction } from "@/components/ui/async-action";
import { writeClipboard } from "@/components/ui/copy-button";
import { useExternalConnection, useTimeout } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { useLocale, useT } from "@/lib/i18n";
import {
  formatAbsoluteTime,
  formatMessageTime,
  useRelativeNow,
} from "@/lib/relative-time";
import { cn } from "@/lib/utils";

/**
 * 鼠标点击（`detail > 0`）后主动释放按钮焦点，避免 `.chat-msg-actions:focus-within`
 * 在移走鼠标后仍粘滞常显；键盘激活（`detail === 0`）完整保留焦点与 `:focus-visible` 环。
 */
export function blurPointerTarget(event: MouseEvent<HTMLElement>): void {
  if (event.detail <= 0) return;
  const target = event.target as HTMLElement | null;
  target?.closest<HTMLElement>("button, a")?.blur();
}

function MessageTimestampText({
  absolute,
  createdAt,
}: {
  absolute: string;
  createdAt: string;
}) {
  useLocale();
  const now = useRelativeNow();
  const label = formatMessageTime(createdAt, now);
  return (
    <time
      className="chat-msg-time"
      data-date-size={
        label.includes("年")
          ? "year"
          : label.includes("月")
            ? "month"
            : label.includes("天")
              ? "day"
              : undefined
      }
      dateTime={createdAt}
      title={absolute}
    >
      {label}
    </time>
  );
}

/**
 * 统一消息时间戳叶子组件：
 * - 传 `createdAt` 时内部订阅全局 60s 时钟 `useRelativeNow()`，时钟推进仅刷新本叶子；
 * - 传 `label` 时直接渲染外部计算好的文案（如群聊预计算消息时间；同时传 `createdAt` 则保留 `<time>` 语义与悬停完整时间）；
 * - 无合法时间时返回 `null`。
 */
export const MessageTimestamp = memo(function MessageTimestamp({
  createdAt,
  label,
}: {
  createdAt?: string | undefined;
  label?: string | undefined;
}) {
  useLocale();
  if (label !== undefined) {
    if (!label) return null;
    if (createdAt) {
      const absolute = formatAbsoluteTime(createdAt);
      if (absolute) {
        return (
          <time className="chat-msg-time" dateTime={createdAt} title={absolute}>
            {label}
          </time>
        );
      }
    }
    return <span className="chat-msg-time">{label}</span>;
  }
  if (!createdAt) return null;
  const absolute = formatAbsoluteTime(createdAt);
  if (!absolute) return null;
  return <MessageTimestampText absolute={absolute} createdAt={createdAt} />;
});

/**
 * 原子复制操作按钮（固定 14px 图标槽原位变形 Copy → ✓ 1.8s，失败统一走 errorToast）。
 * 在 `copied` 或 `pending` 态通过 `onActiveChange(true)` 通知父级固定页脚操作栏防闪烁。
 */
export function CopyAction({
  text,
  label,
  copiedLabel,
  ariaLabel,
  onActiveChange,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
  onActiveChange?: ((active: boolean) => void) | undefined;
}) {
  const t = useT();
  const resolvedLabel = label ?? t("common.copy");
  const resolvedCopiedLabel = copiedLabel ?? t("common.copied");
  const resolvedAriaLabel = ariaLabel ?? t("msg.copyAnswerAria");
  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? 1800 : null);
  const copy = useAsyncAction(
    async () => {
      await writeClipboard(text);
      setCopied(true);
    },
    {
      errorToast: t("msg.copyFailed"),
    },
  );
  const isPending = copy.state === "pending" && !copied;
  const isActive = copied || isPending;
  const activeChangeRef = useRef(onActiveChange);
  activeChangeRef.current = onActiveChange;
  useExternalConnection(
    onActiveChange
      ? `copy:${isActive ? 1 : 0}:${objectConnectionKey(onActiveChange)}`
      : false,
    () => {
      activeChangeRef.current?.(isActive);
      return () => {
        activeChangeRef.current?.(false);
      };
    },
  );

  return (
    <button
      aria-label={copied ? resolvedCopiedLabel : resolvedAriaLabel}
      className={cn("chat-msg-action", copied && "is-copied")}
      data-btn-state={copied ? "success" : copy.state}
      disabled={isPending}
      onClick={() => void copy.run()}
      type="button"
    >
      <span aria-hidden="true" className="icon-slot-14">
        {copied ? (
          <IconCheck className="size-3.5" />
        ) : isPending ? (
          <IconLoader2 className="size-3.5 motion-safe:animate-spin" />
        ) : (
          <IconCopy className="size-3.5" />
        )}
      </span>
      <span>{copied ? resolvedCopiedLabel : resolvedLabel}</span>
    </button>
  );
}

/**
 * 全站唯一消息页脚组件（1:1 聊天用户/助手/附件、群聊用户/助手、侧边抽屉全部共用）：
 * - 时间戳永远作为首子项稳贴气泡边沿，操作栏在时间戳外侧淡入淡出，未悬停 0px 错位/抖动：
 *   - `align="start"`（助手）：`flex-direction: row` → `[时间戳][复制 引用 朗读 重新生成]`
 *   - `align="end"`（用户）：`flex-direction: row-reverse` → `[引用 编辑 撤回][时间戳]`
 * - 操作栏默认隐藏，仅悬停 / 键盘聚焦 `.chat-msg-actions:focus-within` / 活跃反馈 `pinned` / 触屏显现；
 * - 鼠标点击操作按钮后自动释放焦点，杜绝移走鼠标后的粘滞常显。
 */
export function MessageFooter({
  align,
  timestamp,
  actions,
  pinned = false,
  actionsPinned,
  className,
}: {
  align: "start" | "end";
  timestamp?: ReactNode;
  actions?: ReactNode;
  pinned?: boolean;
  actionsPinned?: boolean;
  className?: string;
}) {
  const hasTime =
    timestamp !== null && timestamp !== undefined && timestamp !== false;
  const hasActions =
    actions !== null && actions !== undefined && actions !== false;
  if (!hasTime && !hasActions) return null;
  const effectiveActionsPinned = Boolean(actionsPinned ?? pinned);
  return (
    <div
      className={cn("chat-msg-footer", className)}
      data-align={align}
      data-has-time={hasTime ? "true" : undefined}
      data-pinned={pinned ? "true" : undefined}
    >
      {hasTime ? timestamp : null}
      {hasActions ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: 仅在捕获阶段为鼠标点击按钮失焦，不影响键盘焦点与语义
        // biome-ignore lint/a11y/useKeyWithClickEvents: 仅处理鼠标点击（detail > 0），键盘操作不触发失焦
        <div
          className="chat-msg-actions"
          data-align={align}
          data-pinned={effectiveActionsPinned ? "true" : undefined}
          onClick={blurPointerTarget}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}
