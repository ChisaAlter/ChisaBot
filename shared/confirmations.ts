/**
 * 确认卡片 + 审批偏好（DESIGN.md §58）。服务器（server/src/confirmations）和网页共用。
 *
 * 机器人做有后果的事之前（对外发消息、删除、付款购买、操作用户的电脑），按用户的审批偏好决定：
 * 「先问我」= 聊天里出一张确认卡片（要做什么 · 对象 · 细节 · 确认 / 取消），确认后这一轮接着做；
 * 「直接做」= 不问。用户还能用自己的话写规则（「给张三发微信不用问我」），机器人每轮都读得到。
 *
 * 权限词汇在 `shared/bot-permission.ts`（唯一来源）：确认类别的规范词是 `confirm.ask` / `confirm.auto`，
 * 这里只保留存储与 API 用的旧词 `ConfirmMode`（边界写法，已弃用）。
 */
import {
  type ConfirmCategoryWord,
  confirmCategoryWord,
} from "./bot-permission";

export { confirmCategoryWord };

export const CONFIRM_CATEGORIES = [
  "message",
  "delete",
  "purchase",
  "device",
  "admin",
] as const;
export type ConfirmCategory = (typeof CONFIRM_CATEGORIES)[number];
/** @deprecated 旧词（`chisabot_confirm_prefs.mode` / `chisabot_confirm_rules.mode` 与网页 API 仍用它）；
 *  判定逻辑用 `ConfirmCategoryWord`（`confirmCategoryWord()` 解析）。 */
export type ConfirmMode = "ask" | "auto";

/** 旧词 → 规范词（旧词只在边界出现：读库、读请求体）。 */
export const CONFIRM_MODE_WORD: Record<ConfirmMode, ConfirmCategoryWord> = {
  ask: "confirm.ask",
  auto: "confirm.auto",
};
/** 规范词 → 旧词（写库、回给网页）。 */
export const CONFIRM_WORD_LEGACY: Record<ConfirmCategoryWord, ConfirmMode> = {
  "confirm.ask": "ask",
  "confirm.auto": "auto",
};

export const CONFIRM_CATEGORY_INFO: Record<
  ConfirmCategory,
  { label: string; description: string; locked?: boolean }
> = {
  message: {
    label: "对外发消息",
    description: "代你给别人发消息、邮件，或在群里、网站上发帖",
  },
  delete: {
    label: "删除",
    description: "删除文件、机器人、任务、面板等数据",
  },
  purchase: {
    label: "付款购买",
    description: "在网页上下单、付款、转账、订阅",
    locked: true,
  },
  device: {
    label: "操作你的电脑",
    description:
      "在你的电脑上运行命令、写文件、截图、操作鼠标键盘（只问设成「询问」的能力）",
  },
  admin: {
    label: "添加连接器",
    description:
      "把一个新的 MCP 服务器 / 外部服务接进这个部署（凭据会发往该地址）",
    locked: true,
  },
};

export type ConfirmDetail = {
  label: string;
  value: string;
  code?: boolean /** value 是 unified diff，按增删行着色（设备改文件，§62） */;
  diff?: boolean;
};

export type ConfirmStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled";

export type ContinuationView = {
  state: "queued" | "running" | "failed" | "completed";
  error?: string;
  retryable?: boolean;
};

export type ConfirmRequestView = {
  id: string;
  agentId: string;
  threadId: string | null;
  toolCallId: string | null;
  category: ConfirmCategory;
  tool: string;
  title: string;
  target: string | null;
  details: ConfirmDetail[];
  status: ConfirmStatus;
  /** 后台任务里产生的审批：worker id（threadId 形如 worker-<id> 时派生）。 */
  workerId?: string;
  /** 后台任务来源归属（持久化到读取模型，供前端确认卡片直接渲染 .decision-origin-row）。 */
  originTaskId?: string | null;
  originTaskTitle?: string | null;
  replyToMessageId?: string | null;
  replyToExcerpt?: string | null;
  /** 在哪里决定的：网页卡片、电脑上的弹窗、或按偏好自动通过。 */
  decidedVia: "web" | "device" | "preference" | null;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string;
  continuation?: ContinuationView;
};

export type ConfirmPrefView = {
  category: ConfirmCategory;
  label: string;
  description: string;
  mode: ConfirmMode;
  locked: boolean;
  /** 用户（或机器人记下的）原话，例如「以后删东西不用问我」。 */
  note: string | null;
  updatedAt: string | null;
};

export type ConfirmRuleView = {
  id: string;
  text: string;
  category: ConfirmCategory;
  mode: ConfirmMode;
  keywords: string[];
  source: "user" | "bot";
  agentId: string | null;
  createdAt: string;
};

export const CONFIRM_MODE_LABEL: Record<ConfirmMode, string> = {
  ask: "先问我",
  auto: "直接做",
};

/** 后来才确认（工具已经不在等了）时，服务器发进对话、叫机器人接着做的那条消息的开头。 */
export const CONFIRM_RESUME_MARKER = "⟦chisabot:confirm:";

/**
 * ChisaBot 内置工具的 ref 前缀：确认层按名字分类时默认豁免的「自家工具」（记忆、保险箱、技能、联网、面板更新、
 * 聊天文件、设备、审计等）。外部 MCP 工具的 ref 是 `<serverId>/<toolName>`，自定义服务器标识不得占用这些前缀；
 * 确认层对 `mcp__*` 外部工具也不套用这份豁免（存量已注册的碰撞 id 照名字分类）。
 */
export const CONFIRM_SKIP_REF_PREFIXES = [
  "memory",
  "vault",
  "skills",
  "lifecycle",
  "web",
  "workflows",
  "devices",
  "host-access",
  "confirmations",
  "github",
  "chat-files",
  "fleet",
] as const;
