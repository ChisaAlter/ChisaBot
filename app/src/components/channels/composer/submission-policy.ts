import type { BusySendMode } from "@/lib/chat/busy-send-mode";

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
    return mode === "queue" ? "输入后加入队列…" : "可直接输入插话…";
  }
  const shortcut = invertShortcutLabel(options?.isMac);
  const subject = agentName?.trim() ? `${agentName.trim()}正在回复` : "正在回复";
  if (mode === "queue") {
    return `${subject}，回车加入队列…（${shortcut} 插话 · Esc 停止）`;
  }
  return `${subject}，回车直接发送…（${shortcut} 排队 · Esc 停止）`;
}

/** AI 忙碌期间主发送按钮的无障碍标签。 */
export function busySendAriaLabel(mode: BusySendMode): string {
  return mode === "queue" ? "加入待发队列" : "立即发送（智能打断或转后台）";
}

/** AI 忙碌期间主发送按钮的悬停提示。 */
export function busySendTitle(
  mode: BusySendMode,
  options?: { isMac?: boolean },
): string {
  const shortcut = invertShortcutLabel(options?.isMac);
  if (mode === "queue") {
    return `加入队列 (Enter) · ${shortcut} 直接插话`;
  }
  return `直接发送 (Enter) · ${shortcut} 改为排队`;
}
