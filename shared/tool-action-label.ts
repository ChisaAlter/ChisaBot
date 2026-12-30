/**
 * 工具动作标签唯一映射模块（全库 Single Source of Truth）。
 *
 * 结构与摘要策略改编自 Fei-Craft/DS-Bot（Apache-2.0）：
 * - `app/ui/src/browser-computer-tool-views.js`（COMPUTER_ACTIONS / BROWSER_LABELS 按 wire tool 名查表，未知工具回退通用族标签而非裸工具名；browserTargetOf 用 safeWebHref 域名而非原始 `<title>` 当动作摘要）
 * - `app/ui/src/dsh-extra-tool-views.js`（TERMINAL_LABELS 等工具族标签表）
 * - `app/ui/src/tool-card.js`（SUMMARY_KEYS 参数摘要键优先级）与 `app/ui/src/tool-view-shared.js`（compact 压平空白、safeWebHref 域名提取）
 * 上游版本：Fei-Craft/DS-Bot@17c9aa7272376a38a46ef4443887caad5b429c84
 * Copyright 2026 Fei2411 and the DS Bot contributors（Licensed under the Apache License, Version 2.0）
 * 本地适配：改为 ChisaBot 动作短语 + state/locale 参数化的纯函数，未照搬上游组件 DOM。
 */
import { extractUrlHost } from "./net/url-host";

export type ToolActionLocale = "zh-CN" | "en";
export type ToolActionState = "running" | "done" | "failed" | "stopped";

/**
 * 唯一工具标签词表：每行显式存 [zh, enShort, enRun, enDone] 四个字符串，运行时纯查表，绝无英文词形正则拼接。
 * - getToolActionLabel（主标签）：en 非 running 取短标签 enShort（如 List credentials）、running 取 enRun（如 Listing credentials）；
 * - describeToolAction（步骤句，另叠加 CTX 上下文参数模板）：en running 取 enRun、done 取显式过去时 enDone（如 Ran a command）。
 */
export const BASE: Record<
  string,
  readonly [zh: string, enShort: string, enRun: string, enDone: string]
> = {
  web_search: ["搜索网页", "Search web", "Searching", "Searched"],
  web_fetch: ["读取网页", "Read web page", "Reading web page", "Read web page"],
  vault_list: [
    "查看已存凭据列表",
    "List credentials",
    "Listing credentials",
    "Listed credentials",
  ],
  vault_request_secret: [
    "请求凭据授权",
    "Request credential",
    "Requesting credential",
    "Requested credential",
  ],
  api_request: ["调用接口请求", "Call API", "Calling API", "Called API"],
  delegate_task: [
    "派发子任务",
    "Delegate task",
    "Handing off to a background task",
    "Handed off to a background task",
  ],
  connect_service: [
    "连接外部服务",
    "Connect a service",
    "Connecting a service",
    "Connected a service",
  ],
  mcp_add: [
    "接入连接器服务",
    "Add connector",
    "Adding connector",
    "Added connector",
  ],
  read_mcp_resource: [
    "读取连接器资源",
    "Read connector resource",
    "Reading connector resource",
    "Read connector resource",
  ],
  inspect_tool_schema: [
    "查看工具参数说明",
    "Inspect tool schema",
    "Inspecting tool schema",
    "Inspected tool schema",
  ],
  render_ui: [
    "生成界面卡片",
    "Build a card",
    "Building a card",
    "Built a card",
  ],
  ask_person: [
    "发消息问对方",
    "Message user",
    "Messaging user",
    "Messaged user",
  ],
  message_bot: [
    "给另一个机器人发消息",
    "Message bot",
    "Messaging bot",
    "Messaged bot",
  ],
  note: ["写便签", "Write a note", "Writing a note", "Wrote a note"],
  group_todo: [
    "更新群待办",
    "Update group todo",
    "Updating group todo",
    "Updated group todo",
  ],
  worker_plan: ["更新计划", "Update plan", "Updating plan", "Updated plan"],
  worker_status: [
    "查看后台任务进度",
    "Check task progress",
    "Checking task progress",
    "Checked task progress",
  ],
  worker_message: [
    "给后台任务发补充",
    "Message background task",
    "Messaging background task",
    "Messaged background task",
  ],
  worker_cancel: [
    "取消后台任务",
    "Cancel background task",
    "Canceling background task",
    "Canceled background task",
  ],
  file_share: ["分享文件", "Share file", "Sharing file", "Shared file"],
  image_generate: [
    "生成图片",
    "Generate image",
    "Generating image",
    "Generated image",
  ],
  image_edit: ["编辑图片", "Edit image", "Editing image", "Edited image"],
  image_inspect: [
    "识图分析",
    "Inspect image",
    "Inspecting image",
    "Inspected image",
  ],
  video_generate: [
    "生成视频",
    "Generate video",
    "Generating video",
    "Generated video",
  ],
  speech_synthesize: [
    "语音合成",
    "Synthesize speech",
    "Synthesizing speech",
    "Synthesized speech",
  ],
  create_bot: ["创建机器人", "Create bot", "Creating bot", "Created bot"],
  update_bot: ["更新机器人资料", "Update bot", "Updating bot", "Updated bot"],
  delete_bot: ["删除机器人", "Delete bot", "Deleting bot", "Deleted bot"],
  disable_bot: ["停用机器人", "Disable bot", "Disabling bot", "Disabled bot"],
  bot_factory: [
    "搭建新机器人",
    "Build a new bot",
    "Building a new bot",
    "Built a new bot",
  ],
  confirm_action: [
    "请求操作确认",
    "Request confirmation",
    "Requesting confirmation",
    "Requested confirmation",
  ],
  approval_preference_save: [
    "保存审批偏好",
    "Save approval preference",
    "Saving approval preference",
    "Saved approval preference",
  ],
  resolve_approval: [
    "处理审批请求",
    "Resolve approval",
    "Resolving approval",
    "Resolved approval",
  ],
  export_bot_template: [
    "导出机器人模板",
    "Export bot template",
    "Exporting bot template",
    "Exported bot template",
  ],
  session_search: [
    "搜索历史会话",
    "Search sessions",
    "Searching sessions",
    "Searched sessions",
  ],
  chat_files_recent: [
    "查找最近的文件",
    "Find recent files",
    "Finding recent files",
    "Found recent files",
  ],
  chat_file_search: [
    "搜索聊天文件",
    "Search chat files",
    "Searching chat files",
    "Searched chat files",
  ],
  list_recent_files: [
    "查找最近的文件",
    "Find recent files",
    "Finding recent files",
    "Found recent files",
  ],
  knowledge_save: [
    "保存知识",
    "Save knowledge",
    "Saving knowledge",
    "Saved knowledge",
  ],
  knowledge_search: [
    "搜索知识库",
    "Search knowledge",
    "Searching knowledge",
    "Searched knowledge",
  ],
  list_workflows: [
    "查看工作流列表",
    "List workflows",
    "Listing workflows",
    "Listed workflows",
  ],
  run_workflow: [
    "运行工作流",
    "Run workflow",
    "Running workflow",
    "Ran workflow",
  ],
  get_workflow_run: [
    "查看工作流运行结果",
    "Get workflow run",
    "Getting workflow run",
    "Got workflow run",
  ],
  control_workflow_run: [
    "控制工作流运行",
    "Control workflow run",
    "Controlling workflow run",
    "Controlled workflow run",
  ],
  local_agent_continue: [
    "继续本机子代理任务",
    "Continue local agent",
    "Continuing local agent",
    "Continued local agent",
  ],
  clipboard_read: [
    "读取剪贴板",
    "Read clipboard",
    "Reading clipboard",
    "Read clipboard",
  ],
  report_refusal: [
    "记录未执行原因",
    "Log refusal",
    "Logging refusal",
    "Logged refusal",
  ],
  personal_check_updates: [
    "检查个人来源更新",
    "Check personal updates",
    "Checking personal updates",
    "Checked personal updates",
  ],
  morning_brief_generate: [
    "生成晨报",
    "Generate morning brief",
    "Generating morning brief",
    "Generated morning brief",
  ],
  notify_push: [
    "发送随身通知",
    "Send push notification",
    "Sending push notification",
    "Sent push notification",
  ],
  notify_webhook_connect: [
    "绑定通知推送",
    "Set up webhook",
    "Setting up webhook",
    "Set up webhook",
  ],
  webhook_trigger_info: [
    "查看入站 Webhook 设置",
    "Open webhook settings",
    "Opening webhook settings",
    "Opened webhook settings",
  ],
  calendar_connect: [
    "连接日历",
    "Connect calendar",
    "Connecting calendar",
    "Connected calendar",
  ],
  calendar_list_events: [
    "查看个人日历",
    "Check calendar",
    "Checking calendar",
    "Checked calendar",
  ],
  email_connect: [
    "连接邮箱",
    "Connect email",
    "Connecting email",
    "Connected email",
  ],
  email_list_recent: [
    "查看个人收件箱",
    "Check inbox",
    "Checking inbox",
    "Checked inbox",
  ],
  email_send: ["发送邮件", "Send email", "Sending email", "Sent email"],
  browser_control: [
    "切换浏览器接管状态",
    "Toggle browser",
    "Toggling browser",
    "Toggled browser",
  ],
  application_development_guide: [
    "查看应用开发指南",
    "Read app guide",
    "Reading app guide",
    "Read app guide",
  ],
  desktop_browser_import_cookies: [
    "导入浏览器 Cookie",
    "Import cookies",
    "Importing cookies",
    "Imported cookies",
  ],
  desktop_browser_passkey_ceremony: [
    "验证通行密钥",
    "Verify passkey",
    "Verifying passkey",
    "Verified passkey",
  ],
  fleet_audit: [
    "查看设备审计记录",
    "View device audit",
    "Viewing device audit",
    "Viewed device audit",
  ],
  image_generate_multi: [
    "生成多张图片",
    "Generate images",
    "Generating images",
    "Generated images",
  ],
  submit_application: [
    "提交应用",
    "Submit application",
    "Submitting application",
    "Submitted application",
  ],
  validate_application: [
    "校验应用",
    "Validate application",
    "Validating application",
    "Validated application",
  ],
  computer_navigate: [
    "打开网页",
    "Open page",
    "Opening web page",
    "Opened web page",
  ],
  computer_read: ["阅读页面", "Read page", "Reading page", "Read page"],
  computer_snapshot: [
    "查看页面元素",
    "Read page elements",
    "Reading page elements",
    "Read page elements",
  ],
  computer_screenshot: [
    "截图",
    "Take screenshot",
    "Taking screenshot",
    "Took screenshot",
  ],
  computer_click: ["点击元素", "Click", "Clicking", "Clicked"],
  computer_type: ["填写字段", "Type", "Typing", "Typed"],
  computer_select: [
    "选择选项",
    "Select option",
    "Selecting option",
    "Selected option",
  ],
  computer_key: ["按下按键", "Press a key", "Pressing a key", "Pressed a key"],
  computer_scroll: [
    "滚动页面",
    "Scroll page",
    "Scrolling page",
    "Scrolled page",
  ],
  computer_tabs: [
    "管理标签页",
    "Manage tabs",
    "Looking at open tabs",
    "Looked at open tabs",
  ],
  computer_bookmarks: [
    "管理收藏夹",
    "Manage bookmarks",
    "Looking at bookmarks",
    "Looked at bookmarks",
  ],
  computer_write_file: [
    "写文件",
    "Write a file",
    "Writing a file",
    "Wrote a file",
  ],
  computer_read_file: [
    "读文件",
    "Read a file",
    "Reading a file",
    "Read a file",
  ],
  computer_list_files: [
    "查看工作区",
    "Look at workspace",
    "Looking at workspace",
    "Looked at workspace",
  ],
  computer_run_command: [
    "运行命令",
    "Run a command",
    "Running a command",
    "Ran a command",
  ],
  computer_download_file: [
    "下载文件",
    "Download file",
    "Downloading file",
    "Downloaded file",
  ],
  computer_upload_file: [
    "上传文件",
    "Upload file",
    "Uploading file",
    "Uploaded file",
  ],
  computer_request_help: [
    "请求协助",
    "Ask for help",
    "Asking for help",
    "Asked for help",
  ],
  computer_handoff: [
    "交还控制权",
    "Hand back control",
    "Handing back control",
    "Handed back control",
  ],
  computer_request_secret: [
    "请求登录凭据",
    "Request sign-in key",
    "Requesting sign-in key",
    "Requested sign-in key",
  ],
  computer_request_sign_in: [
    "请求登录网站",
    "Request sign-in",
    "Requesting sign-in",
    "Requested sign-in",
  ],
  subagent_run: [
    "运行子代理",
    "Run subagent",
    "Running subagent",
    "Ran subagent",
  ],
  github_connect: [
    "连接 GitHub",
    "Connect GitHub",
    "Connecting GitHub",
    "Connected GitHub",
  ],
  github_create_issue: [
    "创建 GitHub Issue",
    "Create GitHub issue",
    "Creating GitHub issue",
    "Created GitHub issue",
  ],
  github_create_pr: [
    "创建 GitHub PR",
    "Create pull request",
    "Creating pull request",
    "Created pull request",
  ],
  memory_search: [
    "搜索记忆",
    "Search memory",
    "Searching memory",
    "Searched memory",
  ],
  schedule_create: [
    "创建定时任务",
    "Create scheduled task",
    "Creating a scheduled task",
    "Created a scheduled task",
  ],
  schedule_list: [
    "查看定时任务",
    "List scheduled tasks",
    "Listing scheduled tasks",
    "Listed scheduled tasks",
  ],
  memory_save: ["记下来", "Save memory", "Saving to memory", "Saved to memory"],
  memory_log: [
    "记录记忆",
    "Log memory",
    "Logging to memory",
    "Logged to memory",
  ],
  memory_update: [
    "更新记忆",
    "Update memory",
    "Updating memory",
    "Updated memory",
  ],
  memory_forget: [
    "删一条记忆",
    "Delete memory",
    "Deleting a memory",
    "Deleted a memory",
  ],
  memory_forget_undo: [
    "恢复忘掉的记忆",
    "Restore memory",
    "Restoring a forgotten memory",
    "Restored a forgotten memory",
  ],
};

const FAMS: Array<
  readonly [
    sub: string,
    pre: 0 | 1,
    zh: string,
    enShort: string,
    enRun: string,
    enDone: string,
  ]
> = [
  [
    "mcp__",
    1,
    "调用连接器工具",
    "Use connector tool",
    "Using connector tool",
    "Used connector tool",
  ],
  ["panel_", 1, "管理面板", "Manage panel", "Managing panel", "Managed panel"],
  [
    "device_agent_",
    1,
    "管理设备编程助手",
    "Manage device coding agent",
    "Managing device coding agent",
    "Managed device coding agent",
  ],
  [
    "device_",
    1,
    "操作你的设备",
    "Operate your device",
    "Operating your device",
    "Operated your device",
  ],
  [
    "memory_",
    1,
    "处理记忆",
    "Manage memory",
    "Managing memory",
    "Managed memory",
  ],
  [
    "schedule_",
    1,
    "管理定时任务",
    "Manage scheduled task",
    "Managing scheduled task",
    "Managed scheduled task",
  ],
  ["page_", 1, "管理页面", "Manage page", "Managing page", "Managed page"],
  [
    "github_",
    1,
    "操作 GitHub",
    "Work with GitHub",
    "Working with GitHub",
    "Worked with GitHub",
  ],
  ["skill", 1, "使用技能", "Use skill", "Using skill", "Used skill"],
  [
    "subagent_",
    1,
    "管理子代理",
    "Manage subagent",
    "Managing subagent",
    "Managed subagent",
  ],
  [
    "computer_",
    1,
    "操作网页",
    "Use computer tool",
    "Using computer tool",
    "Used computer tool",
  ],
  [
    "managed_bot",
    0,
    "管理机器人",
    "Manage bots",
    "Managing bots",
    "Managed bots",
  ],
  [
    "responsibilit",
    0,
    "管理职责",
    "Manage responsibilities",
    "Managing responsibilities",
    "Managed responsibilities",
  ],
  [
    "follow_up",
    0,
    "管理跟进提醒",
    "Manage follow-ups",
    "Managing follow-ups",
    "Managed follow-ups",
  ],
  [
    "trigger",
    0,
    "管理触发器",
    "Manage triggers",
    "Managing triggers",
    "Managed triggers",
  ],
];

const GENERIC = new Set([
  "执行任务步骤",
  "正在执行任务步骤",
  "Run task step",
  "Running task step",
]);

export function isGenericToolLabel(line: string): boolean {
  return GENERIC.has(line);
}

const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

const shortArg = (value: unknown, limit = 24): string =>
  typeof value === "string" && value.trim() ? clip(value.trim(), limit) : "";

const hostOf = (url: unknown, locale: ToolActionLocale): string =>
  extractUrlHost(url, {
    includePort: false,
    stripWww: true,
    nonStringFallback: locale === "en" ? "web page" : "网页",
    formatWorkspaceLocal: () =>
      locale === "en" ? "page in the workspace" : "工作区里的页面",
    fallback: (raw) => clip(raw, 40),
  });

function pageOf(url: unknown, locale: ToolActionLocale): string {
  const host = hostOf(url, locale);
  if (typeof url !== "string") return host;
  try {
    const p = new URL(url);
    if (p.hostname === "workspace.local") return host;
    const path = decodeURI(p.pathname).replace(/\/+$/, "");
    if (!path) return host;
    const full = `${host}${path}`;
    if (full.length <= 40) return full;
    const parts = path.split("/").filter(Boolean);
    const tail = clip(parts.at(-1) ?? "", 20);
    return parts.length > 1 ? `${host}/…/${tail}` : `${host}/${tail}`;
  } catch {
    return host;
  }
}

function normName(name: string): string {
  return name !== "browser_control" && name.startsWith("browser_")
    ? `computer_${name.slice(8)}`
    : name;
}

const own = <T>(obj: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(obj, key) ? obj[key] : undefined;

const V = (running: boolean, run: string, done: string): string =>
  running ? run : done;

type LabelRow = readonly [
  zh: string,
  enShort: string,
  enRun: string,
  enDone: string,
];

function entryOf(key: string): LabelRow | undefined {
  const row = own(BASE, key);
  if (row) return row;
  for (const [sub, pre, zh, enShort, enRun, enDone] of FAMS)
    if (pre ? key.startsWith(sub) : key.includes(sub))
      return [zh, enShort, enRun, enDone];
  return key.startsWith("agent_")
    ? ["交给子代理执行", "Run subagent", "Running subagent", "Ran subagent"]
    : undefined;
}

function lookupShort(
  key: string,
  running: boolean,
  locale: ToolActionLocale,
): string | undefined {
  const row = entryOf(key);
  if (locale === "en") return row ? V(running, row[2], row[1]) : undefined;
  const zh = row?.[0];
  return zh
    ? running
      ? key === "web_search"
        ? "正在搜索"
        : `正在${zh}`
      : zh
    : undefined;
}

/**
 * 主标签短入口（与 describeToolAction 共用同一张 BASE 显式词条表，零词法规则猜测）：
 * zh 按 running 加「正在」；en 非 running 取短标签 enShort（如 List credentials），running 取 enRun（如 Listing credentials）。
 * describeToolAction 步骤句的英文 done 恒取显式过去时 enDone（如 Ran a command、Restored a forgotten memory）。
 */
export function getToolActionLabel(
  toolName: string,
  options: {
    state?: ToolActionState;
    args?: Record<string, unknown>;
    locale?: ToolActionLocale;
  } = {},
): string {
  const running = options.state === "running";
  const locale = options.locale ?? "zh-CN";
  const key = normName(typeof toolName === "string" ? toolName.trim() : "");
  const label = key ? lookupShort(key, running, locale) : undefined;
  if (label) return label;
  return locale === "en"
    ? V(running, "Running task step", "Run task step")
    : V(running, "正在执行任务步骤", "执行任务步骤");
}

// kind codes: 0=query, 1=path, 2=name, 3=pattern, 4=host(url), 5=page(url), 6=act(action)
type CtxRow = readonly [
  kind: number,
  zh: string,
  enRun: string,
  enPast: string,
  emp?: readonly [zhEmp: string, enEmpRun: string, enEmpPast: string],
];

const CTX: Record<string, CtxRow> = {
  web_search: [
    0,
    "正在搜索「{v}」",
    "Searching for “{v}”",
    "Searched for “{v}”",
    ["正在搜索", "Searching", "Searched"],
  ],
  web_fetch: [5, "正在读取 {v}", "Reading {v}", "Read {v}"],
  computer_navigate: [4, "正在打开 {v}", "Opening {v}", "Opened {v}"],
  computer_write_file: [
    1,
    "正在写文件 {v}",
    "Writing {v}",
    "Wrote {v}",
    ["正在写文件", "Writing a file", "Wrote a file"],
  ],
  memory_search: [
    0,
    "正在翻记忆「{v}」",
    "Searching memory for “{v}”",
    "Searched memory for “{v}”",
    ["正在翻记忆", "Searching memory", "Searched memory"],
  ],
  delegate_task: [
    7,
    "正在后台做「{v}」",
    "Working on “{v}” in the background",
    "Worked on “{v}” in the background",
    [
      "正在交给后台任务",
      "Handing off to a background task",
      "Handed off to a background task",
    ],
  ],
  schedule_create: [
    2,
    "正在建定时任务「{v}」",
    "Creating scheduled task “{v}”",
    "Created scheduled task “{v}”",
    ["正在建定时任务", "Creating a scheduled task", "Created a scheduled task"],
  ],
  device_read_file: [
    1,
    "",
    "Reading {v} on the device",
    "Read {v} on the device",
    ["", "Reading a file on the device", "Read a file on the device"],
  ],
  device_search: [
    3,
    "",
    "Searching the device for “{v}”",
    "Searched the device for “{v}”",
    ["", "Finding files on the device", "Found files on the device"],
  ],
  github_read_file: [
    1,
    "",
    "Reading {v} in the repository",
    "Read {v} in the repository",
    ["", "Looking at repository files", "Looked at repository files"],
  ],
  computer_tabs: [6, "", "Looking at open tabs", "Looked at open tabs"],
  computer_bookmarks: [6, "", "Looking at bookmarks", "Looked at bookmarks"],
};

const ACT_EN: Record<string, readonly [string, string]> = {
  close: ["Closing a tab", "Closed a tab"],
  switch: ["Switching tabs", "Switched tabs"],
  add: ["Adding a bookmark", "Added a bookmark"],
  remove: ["Removing a bookmark", "Removed a bookmark"],
  open: ["Opening a bookmark", "Opened a bookmark"],
};

const pastZh = (s: string): string => s.replace(/^正在/, "");

function renderCtx(
  key: string,
  row: CtxRow,
  args: Record<string, unknown>,
  locale: ToolActionLocale,
  running: boolean,
): string {
  const [kind, zhTpl, enRun, enPast, emp] = row;
  const en = locale === "en";
  const fill = (pair: readonly [string, string], v: string): string =>
    V(running, pair[0], pair[1]).replace("{v}", v);
  let val = "";

  if (kind === 4 || kind === 5)
    val = kind === 4 ? hostOf(args.url, locale) : pageOf(args.url, locale);
  else if (kind === 6) {
    if (
      key === "computer_tabs" &&
      args.action === "new" &&
      typeof args.url === "string"
    )
      return fill(
        ["Opening {v} in a new tab", "Opened {v} in a new tab"],
        hostOf(args.url, "en"),
      );
    const pair = own(ACT_EN, String(args.action ?? "")) ?? [enRun, enPast];
    return fill(pair, "");
  } else {
    const ak =
      key === "delegate_task"
        ? "task"
        : ["query", "path", "name", "pattern"][kind];
    if (ak) val = shortArg(args[ak], key === "delegate_task" ? 40 : 24);
  }

  if (!val && emp) {
    if (en) return V(running, emp[1], emp[2]);
    return V(running, emp[0], own(BASE, key)?.[0] ?? pastZh(emp[0]));
  }
  const tplPair: readonly [string, string] = en
    ? [enRun, enPast]
    : [zhTpl, pastZh(zhTpl)];
  return fill(tplPair, val);
}

export function describeToolAction(
  toolName: string,
  options: {
    args?: Record<string, unknown>;
    state?: ToolActionState;
    locale?: ToolActionLocale;
  } = {},
): string | null {
  const args = options.args ?? {};
  const running =
    options.state !== "done" &&
    options.state !== "failed" &&
    options.state !== "stopped";
  const locale = options.locale ?? "zh-CN";
  const clean = typeof toolName === "string" ? toolName.trim() : "";
  if (!clean || clean === "worker_plan") return null;
  const key = normName(clean);
  const ctx = own(CTX, key);
  if (ctx && (locale === "en" || ctx[1]))
    return renderCtx(key, ctx, args, locale, running);
  const row = entryOf(key);
  if (locale === "zh-CN") return lookupShort(key, running, locale) ?? null;
  return row ? V(running, row[2], row[3]) : null;
}

const TOOL_ACTION_DETAIL_KEYS = [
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

const SITE_LABELS: Array<readonly [domain: string, zh: string, en: string]> = [
  ["workspace.local", "工作区页面", "workspace page"],
  ["ima.qq.com", "ima 配置页", "ima settings"],
  ["github.com", "GitHub", "GitHub"],
  ["docs.qq.com", "腾讯文档", "Tencent Docs"],
  ["feishu.cn", "飞书", "Feishu"],
  ["open.feishu.cn", "飞书开放平台", "Feishu Open Platform"],
];

export function friendlySiteName(
  url: string,
  locale: ToolActionLocale = "zh-CN",
): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return undefined;
    const bare = parsed.hostname.toLowerCase().replace(/^www\./, "");
    for (const [domain, zh, en] of SITE_LABELS) {
      if (bare === domain || bare.endsWith(`.${domain}`))
        return locale === "en" ? en : zh;
    }
    return locale === "en"
      ? bare || undefined
      : bare
        ? `网页（${bare}）`
        : undefined;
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

function isCommandToolName(toolName: string): boolean {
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
    const prev = run[0];
    const cmd = isCommandToolName(item.name);
    if (cmd && (!prev || prev.name === item.name)) run.push(item);
    else {
      flush();
      if (cmd) run.push(item);
      else out.push({ type: "single", key: item.id, item });
    }
  }
  flush();
  return out;
}
