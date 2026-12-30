import { z } from "zod";
import { NOTIFICATION_SOUNDS } from "../notifications";

/**
 * `update_setting` 白名单单一事实源（冻结契约 updateSettingWhitelist 12 项）。
 * 永久禁入：审批开关/自动审批、权限模式、沙箱绕过、账户鉴权、服务器地址、密钥/token/password 类 key。
 * `rightRailOpen` 本批不开放（避免触碰 rail-open.ts）。
 */
export const SETTING_DEFINITIONS = {
  busySendMode: {
    valueSchema: z.enum(["smart", "queue"]),
    adminOnly: false,
    storage: "server",
  },
  notificationFrequency: {
    valueSchema: z.enum(["every-reply", "task-complete", "muted"]),
    adminOnly: false,
    storage: "server",
  },
  notificationSound: {
    valueSchema: z.enum(NOTIFICATION_SOUNDS),
    adminOnly: false,
    storage: "server",
  },
  messageListEmphasis: {
    valueSchema: z.enum(["thread", "agent"]),
    adminOnly: false,
    storage: "server",
  },
  continueUnfinishedWork: {
    valueSchema: z.boolean(),
    adminOnly: false,
    storage: "server",
  },
  mainBotId: {
    valueSchema: z.string().min(1).max(200).nullable(),
    adminOnly: false,
    storage: "server",
  },
  primaryAgentId: {
    valueSchema: z.string().min(1).max(200),
    adminOnly: false,
    storage: "server",
  },
  agentModel: {
    valueSchema: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => !/\s/.test(value)),
    adminOnly: false,
    storage: "server",
  },
  visionScenarioModel: {
    valueSchema: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => !/\s/.test(value)),
    adminOnly: true,
    storage: "server",
  },
  composerEnabled: {
    valueSchema: z.boolean(),
    adminOnly: false,
    storage: "server",
  },
  desktopNotificationsEnabled: {
    valueSchema: z.boolean(),
    adminOnly: false,
    storage: "local-device",
  },
  notificationExcerptEnabled: {
    valueSchema: z.boolean(),
    adminOnly: false,
    storage: "local-device",
  },
} as const;

export type SettingKey = keyof typeof SETTING_DEFINITIONS;

export const SETTING_KEYS = Object.keys(SETTING_DEFINITIONS) as [
  SettingKey,
  ...SettingKey[],
];

export const updateSettingParamsSchema = z.strictObject({
  settingKey: z.enum(SETTING_KEYS),
  value: z.union([z.string().max(256), z.boolean()]).nullable(),
});
