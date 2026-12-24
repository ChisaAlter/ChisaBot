import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { t } from "@/lib/i18n";

export type BusySubmitGesture = "enter" | "button" | "mod-enter";
export type ResolvedBusySubmitMode = "send" | "smart" | "queue";

export type ResolveBusySubmitModeInput = {
  preferred: BusySendMode;
  busy: boolean;
  gesture: BusySubmitGesture;
  coarsePointer?: boolean;
};

/**
 * 解析输入框提交手势对应的发送模式（对齐 dsbot `resolveSubmitMode`）：
 * - 空闲时始终走普通 `"send"`；
 * - AI 忙碌时：普通 Enter 或点击主发送按钮遵循用户偏好 `preferred`（`"smart"` 或 `"queue"`）；
 * - `Cmd/Ctrl + Enter`（`"mod-enter"`）临时反转为另一种模式，方便单条消息按需切换。
 */
export function resolveBusySubmitMode({
  preferred,
  busy,
  gesture,
}: ResolveBusySubmitModeInput): ResolvedBusySubmitMode {
  if (!busy) return "send";
  if (gesture === "mod-enter") {
    return preferred === "queue" ? "smart" : "queue";
  }
  return preferred;
}

function invertShortcutLabel(isMac?: boolean): string {
  if (isMac === true) return "⌘↵";
  if (isMac === false) return "Ctrl+↵";
  return "⌘/Ctrl+↵";
}

/**
 * AI 忙碌期间的输入框占位提示，根据当前 `BusySendMode` 清晰告知默认回车行为与临时切换热键。
 */
export function busyComposerPlaceholder(
  mode: BusySendMode,
  agentName?: string,
  options?: { portrait?: boolean; isMac?: boolean },
): string {
  if (options?.portrait) {
    return mode === "queue"
      ? t("chat.composer.placeholder.busyQueuePortrait")
      : t("chat.composer.placeholder.busySmartPortrait");
  }
  const shortcut = invertShortcutLabel(options?.isMac);
  const trimmed = agentName?.trim();
  const subject = trimmed
    ? t("chat.composer.placeholder.replyingAgent", { name: trimmed })
    : t("chat.composer.placeholder.replying");
  if (mode === "queue") {
    return t("chat.composer.placeholder.busyQueue", { subject, shortcut });
  }
  return t("chat.composer.placeholder.busySmartSubject", { subject, shortcut });
}

/** AI 忙碌期间主发送按钮的无障碍标签。 */
export function busySendAriaLabel(mode: BusySendMode): string {
  return mode === "queue"
    ? t("chat.composer.busySendAria.queue")
    : t("chat.composer.busySendAria.smart");
}

/** AI 忙碌期间主发送按钮的悬停提示。 */
export function busySendTitle(
  mode: BusySendMode,
  options?: { isMac?: boolean },
): string {
  const shortcut = invertShortcutLabel(options?.isMac);
  if (mode === "queue") {
    return t("chat.composer.busySendTitle.queue", { shortcut });
  }
  return t("chat.composer.busySendTitle.smart", { shortcut });
}
