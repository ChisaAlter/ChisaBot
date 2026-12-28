import { getDesktopNotificationsEnabled } from "@/lib/notifications/preferences";

export type SystemNotificationInput = {
  title: string;
  body?: string;
  tag?: string;
  silent?: boolean;
  onClick?: (notification: Notification) => void;
};

export type SystemNotificationBlockedReason =
  | "disabled"
  | "unsupported"
  | "permission"
  | "error";

export type SystemNotificationOutcome =
  | { sent: true; notification: Notification }
  | { sent: false; reason: SystemNotificationBlockedReason };

/** 当前是否允许构造系统桌面通知：桌面通知主开关开启且浏览器已授权。 */
export function canSendSystemNotification(): boolean {
  if (!getDesktopNotificationsEnabled()) return false;
  try {
    return (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    );
  } catch {
    return false;
  }
}

/**
 * 所有系统桌面通知的唯一入口：统一检查桌面通知主开关与浏览器 Notification 权限，
 * 再按调用方给定的标题、正文、tag、静默与点击行为构造通知。
 */
export function dispatchSystemNotification(
  input: SystemNotificationInput,
): SystemNotificationOutcome {
  if (!getDesktopNotificationsEnabled()) {
    return { sent: false, reason: "disabled" };
  }

  let NotificationCtor: typeof Notification;
  try {
    if (typeof Notification === "undefined") {
      return { sent: false, reason: "unsupported" };
    }
    NotificationCtor = Notification;
    if (NotificationCtor.permission !== "granted") {
      return { sent: false, reason: "permission" };
    }
  } catch {
    return { sent: false, reason: "unsupported" };
  }

  try {
    const options: NotificationOptions = {};
    if (input.body !== undefined) options.body = input.body;
    if (input.tag !== undefined) options.tag = input.tag;
    if (input.silent !== undefined) options.silent = input.silent;
    const notification = new NotificationCtor(input.title, options);
    if (input.onClick) {
      const onClick = input.onClick;
      notification.onclick = () => {
        onClick(notification);
      };
    }
    return { sent: true, notification };
  } catch {
    return { sent: false, reason: "error" };
  }
}
