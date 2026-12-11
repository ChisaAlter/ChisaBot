/**
 * 双端（Web QuickSpotlight + Electron 原生随手问）共享快捷动作单一信源。
 *
 * 规则：
 * - 全部 9 项动作使用纯中文无 Emoji 文案（图标由各端依据 iconKey 渲染统一线性图标）；
 * - 任何修改后运行 `node pc/scripts/sync-skyglass.mjs` 同步生成 `pc/src/ui/quick-ask-actions.js`。
 */

export type QuickAskIconKey =
  | "sun"
  | "bolt"
  | "message-reply"
  | "clipboard"
  | "calendar"
  | "mail"
  | "plug"
  | "wand"
  | "command";

export type QuickAskSubmitMode =
  | "brief"
  | "prefill"
  | "quote"
  | "clipboard"
  | "navigate";

export type QuickAskActionId =
  | "brief"
  | "updates"
  | "quote"
  | "clipboard"
  | "calendar"
  | "email"
  | "connectors"
  | "skills"
  | "settings";

export type QuickAskAction = {
  readonly id: QuickAskActionId;
  readonly iconKey: QuickAskIconKey;
  readonly title: string;
  readonly sub: string;
  readonly submitMode: QuickAskSubmitMode;
  readonly prompt?: string;
  readonly fallbackPrompt?: string;
  readonly sourceLabel?: string;
  readonly targetPath?: string;
};

/** 快捷浮窗写入输入框的纯中文起手句（走可编辑 prefill，不暴露内部工具名）。 */
export const QUICK_ASK_PROMPTS = {
  brief: "请帮我生成今日晨报，汇总实时天气、今日日程、重要未读邮件与待办",
  briefFollowup: "请根据今日晨报帮我梳理今天最重要的 3 件事并安排优先级",
  updates: "帮我巡检一下接下来两小时的临近会议、重要未读邮件和最新动态",
  quoteEmpty: "请帮我针对刚才的内容做进一步拆解与总结",
  clipboardFallback: "帮我查看我电脑当前的剪贴板内容并分析",
  calendar: "帮我查看未来 7 天的日程安排",
  email: "帮我查看最近的收件箱邮件并总结重点",
  connectors: "帮我看看目前连接了哪些账号和插件，以及它们的连接状态",
} as const;

export const QUICK_ASK_ACTIONS: readonly QuickAskAction[] = [
  {
    id: "brief",
    iconKey: "sun",
    title: "立即生成今日晨报",
    sub: "汇总实时天气、今日日程、重要未读邮件与待办",
    submitMode: "brief",
    prompt: QUICK_ASK_PROMPTS.brief,
  },
  {
    id: "updates",
    iconKey: "bolt",
    title: "主动巡检今日动态",
    sub: "一键检查 2 小时内临近会议、未读邮件与外部通知",
    submitMode: "prefill",
    prompt: QUICK_ASK_PROMPTS.updates,
  },
  {
    id: "quote",
    iconKey: "message-reply",
    title: "作为引用追问带入聊天框",
    sub: "将上方输入内容挂为引用胶囊，发给当前机器人",
    submitMode: "quote",
    fallbackPrompt: QUICK_ASK_PROMPTS.quoteEmpty,
    sourceLabel: "快捷追问",
  },
  {
    id: "clipboard",
    iconKey: "clipboard",
    title: "附带剪贴板 / 桌面上下文追问",
    sub: "一键读取当前复制的报错、代码或段落挂入聊天框分析",
    submitMode: "clipboard",
    fallbackPrompt: QUICK_ASK_PROMPTS.clipboardFallback,
    sourceLabel: "剪贴板上下文",
  },
  {
    id: "calendar",
    iconKey: "calendar",
    title: "询问未来 7 天日历安排",
    sub: "读取已连接的个人日历日程",
    submitMode: "prefill",
    prompt: QUICK_ASK_PROMPTS.calendar,
  },
  {
    id: "email",
    iconKey: "mail",
    title: "检查收件箱重要未读邮件",
    sub: "汇总近期重要邮件与发件人，支持确认后回复",
    submitMode: "prefill",
    prompt: QUICK_ASK_PROMPTS.email,
  },
  {
    id: "connectors",
    iconKey: "plug",
    title: "查看已连接账号与扩展工具",
    sub: "检查邮箱、日历、通知推送与扩展服务状态",
    submitMode: "prefill",
    prompt: QUICK_ASK_PROMPTS.connectors,
  },
  {
    id: "skills",
    iconKey: "wand",
    title: "精选技能库与技能导入",
    sub: "前往设置 → 技能，安装个人助理技能或导入新技能",
    submitMode: "navigate",
    targetPath: "/settings/skills",
  },
  {
    id: "settings",
    iconKey: "command",
    title: "配置日历、收件箱与账号连接",
    sub: "前往偏好设置 → 账号连接",
    submitMode: "navigate",
    targetPath: "/settings/connected-accounts",
  },
] as const;

export function findQuickAskAction(id: string): QuickAskAction | undefined {
  return QUICK_ASK_ACTIONS.find((item) => item.id === id);
}
