/**
 * 工具动作标签与动态行分组的唯一映射模块（全库 Single Source of Truth）。
 *
 * 结构与摘要策略改编自 Fei-Craft/DS-Bot（Apache-2.0）：
 * - `app/ui/src/browser-computer-tool-views.js`（COMPUTER_ACTIONS / BROWSER_LABELS 按 wire tool 名查表，未知工具回退通用族标签而非裸工具名；browserTargetOf 用 safeWebHref 域名而非原始 `<title>` 当动作摘要）
 * - `app/ui/src/dsh-extra-tool-views.js`（TERMINAL_LABELS 等工具族标签表）
 * - `app/ui/src/tool-card.js`（SUMMARY_KEYS 参数摘要键优先级）与 `app/ui/src/tool-view-shared.js`（compact 压平空白、safeWebHref 域名提取）
 * 上游版本：Fei-Craft/DS-Bot@17c9aa7272376a38a46ef4443887caad5b429c84
 * Copyright 2026 Fei2411 and the DS Bot contributors（Licensed under the Apache License, Version 2.0）
 * 本地适配：改为 ChisaBot 中文动作短语 + state/locale 参数化的纯函数，未照搬上游组件 DOM。
 */
import { extractUrlHost } from "./net/url-host";

export type ToolActionLocale = "zh-CN" | "en";
export type ToolActionState = "running" | "done" | "failed" | "stopped";

const BASE_ZH: Record<string, string> = {
  web_search: "搜索网页",
  web_fetch: "读取网页",
  vault_list: "查看已存凭据列表",
  vault_request_secret: "请求凭据授权",
  api_request: "调用接口请求",
  delegate_task: "派发子任务",
  connect_service: "连接外部服务",
  mcp_add: "接入连接器服务",
  read_mcp_resource: "读取连接器资源",
  inspect_tool_schema: "查看工具参数说明",
  render_ui: "生成界面卡片",
  ask_person: "发消息问对方",
  message_bot: "给另一个机器人发消息",
  note: "写便签",
  group_todo: "更新群待办",
  worker_plan: "更新计划",
  worker_status: "查看后台任务进度",
  worker_message: "给后台任务发补充",
  worker_cancel: "取消后台任务",
  file_share: "分享文件",
  image_generate: "生成图片",
  image_edit: "编辑图片",
  image_inspect: "识图分析",
  video_generate: "生成视频",
  speech_synthesize: "语音合成",
  create_bot: "创建机器人",
  update_bot: "更新机器人资料",
  delete_bot: "删除机器人",
  disable_bot: "停用机器人",
  bot_factory: "搭建新机器人",
  confirm_action: "请求操作确认",
  approval_preference_save: "保存审批偏好",
  resolve_approval: "处理审批请求",
  export_bot_template: "导出机器人模板",
  session_search: "搜索历史会话",
  chat_files_recent: "查找最近的文件",
  chat_file_search: "搜索聊天文件",
  list_recent_files: "查找最近的文件",
  knowledge_save: "保存知识",
  knowledge_search: "搜索知识库",
  list_workflows: "查看工作流列表",
  run_workflow: "运行工作流",
  get_workflow_run: "查看工作流运行结果",
  control_workflow_run: "控制工作流运行",
  local_agent_continue: "继续本机子代理任务",
  clipboard_read: "读取剪贴板",
  report_refusal: "记录未执行原因",
  personal_check_updates: "检查个人来源更新",
  morning_brief_generate: "生成晨报",
  notify_push: "发送随身通知",
  notify_webhook_connect: "绑定通知推送",
  webhook_trigger_info: "查看入站 Webhook 设置",
  calendar_connect: "连接日历",
  calendar_list_events: "查看个人日历",
  email_connect: "连接邮箱",
  email_list_recent: "查看个人收件箱",
  email_send: "发送邮件",
  browser_control: "切换浏览器接管状态",
  application_development_guide: "查看应用开发指南",
  desktop_browser_import_cookies: "导入浏览器 Cookie",
  desktop_browser_passkey_ceremony: "验证通行密钥",
  fleet_audit: "查看设备审计记录",
  image_generate_multi: "生成多张图片",
  submit_application: "提交应用",
  validate_application: "校验应用",
  computer_navigate: "打开网页",
  computer_read: "阅读页面",
  computer_snapshot: "查看页面元素",
  computer_screenshot: "截图",
  computer_click: "点击元素",
  computer_type: "填写字段",
  computer_select: "选择选项",
  computer_key: "按下按键",
  computer_scroll: "滚动页面",
  computer_tabs: "管理标签页",
  computer_bookmarks: "管理收藏夹",
  computer_write_file: "写文件",
  computer_read_file: "读文件",
  computer_list_files: "查看工作区",
  computer_run_command: "运行命令",
  computer_download_file: "下载文件",
  computer_upload_file: "上传文件",
  computer_request_help: "请求协助",
  computer_handoff: "交还控制权",
  computer_request_secret: "请求登录凭据",
  computer_request_sign_in: "请求登录网站",
  subagent_run: "运行子代理",
  github_connect: "连接 GitHub",
  github_create_issue: "创建 GitHub Issue",
  github_create_pr: "创建 GitHub PR",
  memory_search: "搜索记忆",
  schedule_create: "创建定时任务",
  schedule_list: "查看定时任务",
};

const FAMILY_ZH: Array<readonly [string, string]> = [
  ["mcp__", "调用连接器工具"],
  ["panel_", "管理面板"],
  ["device_agent_", "管理设备编程助手"],
  ["device_", "操作你的设备"],
  ["memory_", "处理记忆"],
  ["schedule_", "管理定时任务"],
  ["page_", "管理页面"],
  ["github_", "操作 GitHub"],
  ["skill", "使用技能"],
  ["subagent_", "管理子代理"],
  ["computer_", "操作网页"],
  ["manage_bot", "管理机器人"],
];

const EN_SHORT: Record<string, string> = {
  computer_run_command: "Run command",
  computer_navigate: "Open page",
  computer_click: "Click element",
  computer_type: "Fill field",
  computer_key: "Press key",
  computer_scroll: "Scroll page",
  web_search: "Search web",
  web_fetch: "Fetch page",
  vault_list: "List credentials",
  vault_request_secret: "Request credential",
  api_request: "Call API",
  delegate_task: "Delegate task",
  connect_service: "Connect service",
  render_ui: "Render card",
  file_share: "Share file",
  image_generate: "Generate image",
  image_edit: "Edit image",
  ask_person: "Ask person",
};

const zhRunning = (base: string, name: string): string =>
  name === "web_search" ? "正在搜索" : `正在${base}`;

const gerund = (verb: string): string => {
  const w = verb.toLowerCase();
  const ing = w.endsWith("ie")
    ? `${w.slice(0, -2)}ying`
    : w.endsWith("e") && !w.endsWith("ee")
      ? `${w.slice(0, -1)}ing`
      : w === "run" || w === "get" || w === "set"
        ? `${w}${w.at(-1)}ing`
        : `${w}ing`;
  return ing.charAt(0).toUpperCase() + ing.slice(1);
};

function normalizeToolName(name: string): string {
  if (name === "browser_control") return name;
  return name.startsWith("browser_") ? `computer_${name.slice(8)}` : name;
}

function familyZh(name: string): string | undefined {
  if (name.includes("managed_bot")) return "管理机器人";
  if (name.includes("responsibilit")) return "管理职责";
  if (name.includes("follow_up")) return "管理跟进提醒";
  if (name.includes("trigger")) return "管理触发器";
  for (const [prefix, zh] of FAMILY_ZH) if (name.startsWith(prefix)) return zh;
  if (/^agent_[a-z0-9_-]+$/i.test(name)) return "交给子代理执行";
  return undefined;
}

function baseLabel(
  name: string,
  running: boolean,
  locale: ToolActionLocale,
): string | undefined {
  const key = normalizeToolName(name);
  if (locale === "en") {
    const en = EN_SHORT[key];
    if (en) {
      if (!running) return en;
      const [first = "Run", ...rest] = en.split(" ");
      return [gerund(first), ...rest].join(" ");
    }
    const famEn = familyZh(key);
    return famEn
      ? running
        ? "Running task step"
        : "Run task step"
      : undefined;
  }
  const zh = Object.hasOwn(BASE_ZH, key) ? BASE_ZH[key] : familyZh(key);
  if (!zh) return undefined;
  return running ? zhRunning(zh, key) : zh;
}

const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

const hostOf = (url: unknown, locale: ToolActionLocale = "zh-CN"): string =>
  extractUrlHost(url, {
    includePort: false,
    stripWww: true,
    nonStringFallback: locale === "en" ? "web page" : "网页",
    formatWorkspaceLocal: () =>
      locale === "en" ? "page in the workspace" : "工作区里的页面",
    fallback: (raw) => clip(raw, 40),
  });

const shortArg = (value: unknown, limit = 24): string =>
  typeof value === "string" && value.trim() ? clip(value.trim(), limit) : "";

export type GetToolActionLabelOptions = {
  state?: ToolActionState;
  args?: Record<string, unknown>;
  locale?: ToolActionLocale;
};

/**
 * 唯一动作短标签（主标题用）：同工具同 state 恒定同一句，绝不回显裸 snake_case 工具标识符。
 * 未收录工具给通用友好中文名「执行任务步骤」。
 */
export function getToolActionLabel(
  toolName: string,
  options: GetToolActionLabelOptions = {},
): string {
  const { state = "done", locale = "zh-CN" } = options;
  const running = state === "running";
  const clean = typeof toolName === "string" ? toolName.trim() : "";
  const label = clean ? baseLabel(clean, running, locale) : undefined;
  if (label) return label;
  if (locale === "en") return running ? "Running task step" : "Run task step";
  return running ? "正在执行任务步骤" : "执行任务步骤";
}

export type DescribeToolActionOptions = {
  args?: Record<string, unknown>;
  state?: ToolActionState;
  locale?: ToolActionLocale;
};

/** 干活卡/当前步骤的带参数短句：null = 不占当前步骤行；绝不返回「正在使用 <裸工具名>」。 */
export function describeToolAction(
  toolName: string,
  options: DescribeToolActionOptions = {},
): string | null {
  const { args = {}, state = "running", locale = "zh-CN" } = options;
  const running = state === "running";
  const clean = typeof toolName === "string" ? toolName.trim() : "";
  if (!clean || clean === "worker_plan") return null;
  if (locale === "zh-CN") {
    if (clean === "web_search" || clean === "memory_search") {
      const q = shortArg(args.query);
      if (clean === "web_search")
        return q
          ? `${running ? "正在搜索" : "搜索"}「${q}」`
          : running
            ? "正在搜索"
            : "搜索网页";
      return q
        ? `${running ? "正在翻记忆" : "翻记忆"}「${q}」`
        : running
          ? "正在翻记忆"
          : "处理记忆";
    }
    if (clean === "computer_navigate")
      return `${running ? "正在打开" : "打开"} ${hostOf(args.url)}`;
    if (clean === "web_fetch")
      return `${running ? "正在读取" : "读取"} ${hostOf(args.url)}`;
    if (clean === "computer_write_file") {
      const p = shortArg(args.path);
      return p
        ? `${running ? "正在写文件" : "写文件"} ${p}`
        : running
          ? "正在写文件"
          : "写文件";
    }
    if (clean === "delegate_task") {
      const t = shortArg(args.task, 40);
      return t
        ? `${running ? "正在后台做" : "后台做"}「${t}」`
        : running
          ? "正在交给后台任务"
          : "交给后台任务";
    }
  }
  return baseLabel(clean, running, locale) ?? null;
}

export const TOOL_ACTION_DETAIL_KEYS = [
  "command",
  "cmd",
  "query",
  "url",
  "path",
  "file_path",
  "task",
  "title",
  "name",
  "description",
  "pattern",
  "repo",
  "label",
] as const;

export function toolActionDetailText(
  toolName: string,
  args: Record<string, unknown>,
): string {
  if (
    toolName === "computer_tabs" &&
    typeof args.action === "string" &&
    args.action !== "new"
  )
    return `action: ${args.action}`;
  for (const key of TOOL_ACTION_DETAIL_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

const SITE_LABELS: Array<readonly [string, string]> = [
  ["ima.qq.com", "ima 配置页"],
  ["github.com", "GitHub"],
  ["docs.qq.com", "腾讯文档"],
  ["feishu.cn", "飞书"],
  ["open.feishu.cn", "飞书开放平台"],
];

export function friendlySiteName(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return undefined;
    const host = parsed.hostname.toLowerCase();
    const bare = host.replace(/^www\./, "");
    for (const [domain, label] of SITE_LABELS) {
      if (
        bare === domain ||
        (domain !== "qq.com" && bare.endsWith(`.${domain}`))
      )
        return label;
    }
    return bare ? `网页（${bare}）` : undefined;
  } catch {
    return undefined;
  }
}

export type GroupableActivityItem = {
  id: string;
  name: string;
  arguments?: string;
};

export type ActivityItemGroup<
  T extends GroupableActivityItem = GroupableActivityItem,
> =
  | { type: "single"; key: string; item: T }
  | {
      type: "commands";
      key: string;
      toolName: string;
      items: T[];
      count: number;
    };

export function isCommandToolName(toolName: string): boolean {
  return (
    toolName === "computer_run_command" ||
    toolName === "device_run_shell" ||
    toolName === "device_run_command"
  );
}

export function formatCommandGroupLabel(
  count: number,
  running = false,
): string {
  if (count <= 1) return running ? "正在运行命令" : "运行命令";
  return running ? `正在运行命令（${count} 条）` : `运行了 ${count} 条命令`;
}

export function groupActivityItems<T extends GroupableActivityItem>(
  items: readonly T[],
): ActivityItemGroup<T>[] {
  const out: ActivityItemGroup<T>[] = [];
  let run: T[] = [];
  const flush = () => {
    const first = run[0];
    if (first && run.length >= 2)
      out.push({
        type: "commands",
        key: `cmd-group:${first.id}`,
        toolName: first.name,
        items: run,
        count: run.length,
      });
    else if (first) out.push({ type: "single", key: first.id, item: first });
    run = [];
  };
  for (const item of items) {
    const previous = run[0];
    if (
      isCommandToolName(item.name) &&
      (!previous || previous.name === item.name)
    )
      run.push(item);
    else {
      flush();
      if (isCommandToolName(item.name)) run.push(item);
      else out.push({ type: "single", key: item.id, item });
    }
  }
  flush();
  return out;
}
