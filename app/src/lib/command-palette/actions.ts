import type { MessageKey } from "@/lib/i18n";

/**
 * 设置命令面板里的常用操作（DESIGN.md §97 的延伸）：纯元数据，标题/说明走 i18n，
 * 具体执行由组件按 id 分发（导航、打开弹窗、切换外观等）。
 */
export type PaletteActionId =
  | "new-bot"
  | "new-topic"
  | "search-chats"
  | "shortcuts"
  | "quick-spotlight"
  | "toggle-theme"
  | "privacy-mask"
  | "back-to-chat"
  | "open-tasks"
  | "open-schedules"
  | "open-skills"
  | "open-memory"
  | "open-notifications"
  | "open-connected-accounts";

export type PaletteActionSpec = {
  id: PaletteActionId;
  titleKey: MessageKey;
  descriptionKey: MessageKey;
  keywords: readonly string[];
};

export const PALETTE_ACTIONS: readonly PaletteActionSpec[] = [
  {
    id: "new-bot",
    titleKey: "commandPalette.action.newBot.title",
    descriptionKey: "commandPalette.action.newBot.description",
    keywords: ["新建", "机器人", "bot", "new", "create", "xj", "xjqr"],
  },
  {
    id: "new-topic",
    titleKey: "commandPalette.action.newTopic.title",
    descriptionKey: "commandPalette.action.newTopic.description",
    keywords: ["新话题", "对话", "聊天", "topic", "new chat", "xht"],
  },
  {
    id: "search-chats",
    titleKey: "commandPalette.action.searchChats.title",
    descriptionKey: "commandPalette.action.searchChats.description",
    keywords: ["搜索", "会话", "对话", "search", "chats", "conversation", "sshh"],
  },
  {
    id: "shortcuts",
    titleKey: "commandPalette.action.shortcuts.title",
    descriptionKey: "commandPalette.action.shortcuts.description",
    keywords: ["快捷键", "热键", "hotkey", "shortcut", "keyboard", "jpk"],
  },
  {
    id: "quick-spotlight",
    titleKey: "commandPalette.action.quickSpotlight.title",
    descriptionKey: "commandPalette.action.quickSpotlight.description",
    keywords: ["随手问", "快捷", "spotlight", "quick ask", "ssw"],
  },
  {
    id: "toggle-theme",
    titleKey: "commandPalette.action.toggleTheme.title",
    descriptionKey: "commandPalette.action.toggleTheme.description",
    keywords: ["主题", "外观", "深色", "浅色", "暗色", "theme", "dark", "light", "qhzt"],
  },
  {
    id: "privacy-mask",
    titleKey: "commandPalette.action.privacyMask.title",
    descriptionKey: "commandPalette.action.privacyMask.description",
    keywords: ["隐私", "遮罩", "录屏", "privacy", "mask", "yszz"],
  },
  {
    id: "back-to-chat",
    titleKey: "commandPalette.action.backToChat.title",
    descriptionKey: "commandPalette.action.backToChat.description",
    keywords: ["返回", "聊天", "对话", "back", "chat", "fhlt"],
  },
  {
    id: "open-tasks",
    titleKey: "commandPalette.action.openTasks.title",
    descriptionKey: "commandPalette.action.openTasks.description",
    keywords: ["任务", "任务中心", "tasks", "task center", "rwzx"],
  },
  {
    id: "open-schedules",
    titleKey: "commandPalette.action.openSchedules.title",
    descriptionKey: "commandPalette.action.openSchedules.description",
    keywords: ["定时", "提醒", "计划", "schedules", "cron", "dsrw"],
  },
  {
    id: "open-skills",
    titleKey: "commandPalette.action.openSkills.title",
    descriptionKey: "commandPalette.action.openSkills.description",
    keywords: ["技能", "skills", "jn"],
  },
  {
    id: "open-memory",
    titleKey: "commandPalette.action.openMemory.title",
    descriptionKey: "commandPalette.action.openMemory.description",
    keywords: ["记忆", "memory", "jy"],
  },
  {
    id: "open-notifications",
    titleKey: "commandPalette.action.openNotifications.title",
    descriptionKey: "commandPalette.action.openNotifications.description",
    keywords: ["通知", "推送", "webhook", "notifications", "tz"],
  },
  {
    id: "open-connected-accounts",
    titleKey: "commandPalette.action.openConnectedAccounts.title",
    descriptionKey: "commandPalette.action.openConnectedAccounts.description",
    keywords: ["账号", "连接", "日历", "邮箱", "accounts", "connected", "zhgl"],
  },
];
