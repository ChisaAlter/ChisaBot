import {
  DEFAULT_NOTIFICATION_FREQUENCY,
  DEFAULT_NOTIFICATION_SOUND,
  type NotificationFrequency,
  type NotificationSoundId,
} from "./notifications";

export type MessageListEmphasis = "agent" | "thread";

export const BUSY_SEND_MODES = ["smart", "queue"] as const;
export type BusySendMode = (typeof BUSY_SEND_MODES)[number];
export const DEFAULT_BUSY_SEND_MODE: BusySendMode = "smart";

export function isBusySendMode(value: unknown): value is BusySendMode {
  return value === "smart" || value === "queue";
}

export function normalizeBusySendMode(value: unknown): BusySendMode {
  return isBusySendMode(value) ? value : DEFAULT_BUSY_SEND_MODE;
}

export type UserPreferences = {
  messageListEmphasis: MessageListEmphasis;
  /** The Bot pinned at the top of the roster as this person's main Bot, or null for none. */
  mainBotId: string | null;
  /** 左上角品牌名里红字黑边的那一段（默认 Chisa）。每个人自己改，跟着账号走。 */
  brandAccent: string;
  /** 品牌名里普通字的那一段（默认 Bot）。 */
  brandRest: string;
  /** AI 回复与任务的主动通知频率（every-reply / task-complete / muted）。 */
  notificationFrequency: NotificationFrequency;
  /** 主动通知播放的 WebAudio 提示音。 */
  notificationSound: NotificationSoundId;
  /** AI 忙碌时发送消息的默认行为：smart（不排队，智能打断或原任务转后台）或 queue（排队等待）。 */
  busySendMode: BusySendMode;
};

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  messageListEmphasis: "thread",
  mainBotId: null,
  brandAccent: "Chisa",
  brandRest: "Bot",
  notificationFrequency: DEFAULT_NOTIFICATION_FREQUENCY,
  notificationSound: DEFAULT_NOTIFICATION_SOUND,
  busySendMode: DEFAULT_BUSY_SEND_MODE,
};
