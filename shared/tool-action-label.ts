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

const BASE: Record<string, readonly [zh: string, en: string]> = {
  web_search: ["搜索网页", "Search web"],
  web_fetch: ["读取网页", "Read web page"],
  vault_list: ["查看已存凭据列表", "List credentials"],
  vault_request_secret: ["请求凭据授权", "Request credential"],
  api_request: ["调用接口请求", "Call API"],
  delegate_task: ["派发子任务", "Delegate task"],
  connect_service: ["连接外部服务", "Connect a service"],
  mcp_add: ["接入连接器服务", "Add connector"],
  read_mcp_resource: ["读取连接器资源", "Read connector resource"],
  inspect_tool_schema: ["查看工具参数说明", "Inspect tool schema"],
  render_ui: ["生成界面卡片", "Build a card"],
  ask_person: ["发消息问对方", "Message user"],
  message_bot: ["给另一个机器人发消息", "Message bot"],
  note: ["写便签", "Write a note"],
  group_todo: ["更新群待办", "Update group todo"],
  worker_plan: ["更新计划", "Update plan"],
  worker_status: ["查看后台任务进度", "Check task progress"],
  worker_message: ["给后台任务发补充", "Message background task"],
  worker_cancel: ["取消后台任务", "Cancel background task"],
  file_share: ["分享文件", "Share file"],
  image_generate: ["生成图片", "Generate image"],
  image_edit: ["编辑图片", "Edit image"],
  image_inspect: ["识图分析", "Inspect image"],
  video_generate: ["生成视频", "Generate video"],
  speech_synthesize: ["语音合成", "Synthesize speech"],
  create_bot: ["创建机器人", "Create bot"],
  update_bot: ["更新机器人资料", "Update bot"],
  delete_bot: ["删除机器人", "Delete bot"],
  disable_bot: ["停用机器人", "Disable bot"],
  bot_factory: ["搭建新机器人", "Build a new bot"],
  confirm_action: ["请求操作确认", "Request confirmation"],
  approval_preference_save: ["保存审批偏好", "Save approval preference"],
  resolve_approval: ["处理审批请求", "Resolve approval"],
  export_bot_template: ["导出机器人模板", "Export bot template"],
  session_search: ["搜索历史会话", "Search sessions"],
  chat_files_recent: ["查找最近的文件", "Find recent files"],
  chat_file_search: ["搜索聊天文件", "Search chat files"],
  list_recent_files: ["查找最近的文件", "Find recent files"],
  knowledge_save: ["保存知识", "Save knowledge"],
  knowledge_search: ["搜索知识库", "Search knowledge"],
  list_workflows: ["查看工作流列表", "List workflows"],
  run_workflow: ["运行工作流", "Run workflow"],
  get_workflow_run: ["查看工作流运行结果", "Get workflow run"],
  control_workflow_run: ["控制工作流运行", "Control workflow run"],
  local_agent_continue: ["继续本机子代理任务", "Continue local agent"],
  clipboard_read: ["读取剪贴板", "Read clipboard"],
  report_refusal: ["记录未执行原因", "Log refusal"],
  personal_check_updates: ["检查个人来源更新", "Check personal updates"],
  morning_brief_generate: ["生成晨报", "Generate morning brief"],
  notify_push: ["发送随身通知", "Send push notification"],
  notify_webhook_connect: ["绑定通知推送", "Set up webhook"],
  webhook_trigger_info: ["查看入站 Webhook 设置", "Open webhook settings"],
  calendar_connect: ["连接日历", "Connect calendar"],
  calendar_list_events: ["查看个人日历", "Check calendar"],
  email_connect: ["连接邮箱", "Connect email"],
  email_list_recent: ["查看个人收件箱", "Check inbox"],
  email_send: ["发送邮件", "Send email"],
  browser_control: ["切换浏览器接管状态", "Toggle browser"],
  application_development_guide: ["查看应用开发指南", "Read app guide"],
  desktop_browser_import_cookies: ["导入浏览器 Cookie", "Import cookies"],
  desktop_browser_passkey_ceremony: ["验证通行密钥", "Verify passkey"],
  fleet_audit: ["查看设备审计记录", "View device audit"],
  image_generate_multi: ["生成多张图片", "Generate images"],
  submit_application: ["提交应用", "Submit application"],
  validate_application: ["校验应用", "Validate application"],
  computer_navigate: ["打开网页", "Open page"],
  computer_read: ["阅读页面", "Read page"],
  computer_snapshot: ["查看页面元素", "Read page elements"],
  computer_screenshot: ["截图", "Take screenshot"],
  computer_click: ["点击元素", "Click"],
  computer_type: ["填写字段", "Type"],
  computer_select: ["选择选项", "Select option"],
  computer_key: ["按下按键", "Press a key"],
  computer_scroll: ["滚动页面", "Scroll page"],
  computer_tabs: ["管理标签页", "Manage tabs"],
  computer_bookmarks: ["管理收藏夹", "Manage bookmarks"],
  computer_write_file: ["写文件", "Write a file"],
  computer_read_file: ["读文件", "Read a file"],
  computer_list_files: ["查看工作区", "Look at workspace"],
  computer_run_command: ["运行命令", "Run a command"],
  computer_download_file: ["下载文件", "Download file"],
  computer_upload_file: ["上传文件", "Upload file"],
  computer_request_help: ["请求协助", "Ask for help"],
  computer_handoff: ["交还控制权", "Hand back control"],
  computer_request_secret: ["请求登录凭据", "Request sign-in key"],
  computer_request_sign_in: ["请求登录网站", "Request sign-in"],
  subagent_run: ["运行子代理", "Run subagent"],
  github_connect: ["连接 GitHub", "Connect GitHub"],
  github_create_issue: ["创建 GitHub Issue", "Create GitHub issue"],
  github_create_pr: ["创建 GitHub PR", "Create pull request"],
  memory_search: ["搜索记忆", "Search memory"],
  schedule_create: ["创建定时任务", "Create scheduled task"],
  schedule_list: ["查看定时任务", "List scheduled tasks"],
};

const FAMS: Array<readonly [sub: string, pre: 0 | 1, zh: string, en: string]> =
  [
    ["mcp__", 1, "调用连接器工具", "Use connector tool"],
    ["panel_", 1, "管理面板", "Manage panel"],
    ["device_agent_", 1, "管理设备编程助手", "Manage device coding agent"],
    ["device_", 1, "操作你的设备", "Operate your device"],
    ["memory_", 1, "处理记忆", "Manage memory"],
    ["schedule_", 1, "管理定时任务", "Manage scheduled task"],
    ["page_", 1, "管理页面", "Manage page"],
    ["github_", 1, "操作 GitHub", "Work with GitHub"],
    ["skill", 1, "使用技能", "Use skill"],
    ["subagent_", 1, "管理子代理", "Manage subagent"],
    ["computer_", 1, "操作网页", "Use computer tool"],
    ["managed_bot", 0, "管理机器人", "Manage bots"],
    ["responsibilit", 0, "管理职责", "Manage responsibilities"],
    ["follow_up", 0, "管理跟进提醒", "Manage follow-ups"],
    ["trigger", 0, "管理触发器", "Manage triggers"],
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

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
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

function famOf(name: string): readonly [string, string] | undefined {
  for (const [sub, pre, zh, en] of FAMS)
    if (pre ? name.startsWith(sub) : name.includes(sub)) return [zh, en];
  return name.startsWith("agent_")
    ? ["交给子代理执行", "Run subagent"]
    : undefined;
}

const own = <T>(obj: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(obj, key) ? obj[key] : undefined;

const V = (running: boolean, run: string, done: string): string =>
  running ? run : done;

const IRREG: Record<string, string> = {
  run: "ran",
  write: "wrote",
  writ: "wrote",
  read: "read",
  find: "found",
  build: "built",
  send: "sent",
  get: "got",
};

function enForm(line: string, past: boolean): string {
  const w = line.split(" ")[0] ?? line;
  const tail = line.slice(w.length);
  const s = w.toLowerCase();
  const stem = s.replace(/ing$/, "");
  if (!past) {
    const g = stem.replace(/ie$/, "y").replace(/e$/, "");
    const out = /^(run|get|set|control|submit)$/.test(stem)
      ? `${g}${stem.at(-1)}ing`
      : `${g}ing`;
    return cap(out) + tail;
  }
  const p =
    own(IRREG, stem) ??
    (stem.endsWith("e")
      ? `${stem}d`
      : /[^aeiou]y$/.test(stem)
        ? `${stem.slice(0, -1)}ied`
        : `${stem}ed`);
  return cap(p) + tail;
}

const baseRow = (key: string): readonly [string, string] | undefined =>
  own(BASE, key);

function baseEnOf(key: string): string | undefined {
  return baseRow(key)?.[1] ?? famOf(key)?.[1];
}

function lookupShort(
  key: string,
  running: boolean,
  locale: ToolActionLocale,
): string | undefined {
  if (locale === "en") {
    const en = baseEnOf(key);
    return en ? (running ? enForm(en, false) : en) : undefined;
  }
  const zh = baseRow(key)?.[0] ?? famOf(key)?.[0];
  return zh
    ? running
      ? key === "web_search"
        ? "正在搜索"
        : `正在${zh}`
      : zh
    : undefined;
}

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

// kind codes: 0=query, 1=path, 2=name, 3=pattern, 4=host(url), 5=page(url), 6=issue(repo+number), 7=repoIn, 8=tabs, 9=bookmarks
type CtxRow = readonly [
  kind: number,
  zh: string,
  en: string,
  emp?: readonly [zh: string, en: string],
];

const CTX: Record<string, CtxRow> = {
  web_search: [
    0,
    "正在搜索「{v}」",
    "Searching for “{v}”",
    ["正在搜索", "Searching"],
  ],
  web_fetch: [5, "正在读取 {v}", "Reading {v}"],
  computer_navigate: [4, "正在打开 {v}", "Opening {v}"],
  computer_write_file: [
    1,
    "正在写文件 {v}",
    "Writing {v}",
    ["正在写文件", "Writing a file"],
  ],
  memory_search: [
    0,
    "正在翻记忆「{v}」",
    "Searching memory for “{v}”",
    ["正在翻记忆", "Searching memory"],
  ],
  delegate_task: [
    7,
    "正在后台做「{v}」",
    "Working on “{v}” in the background",
    ["正在交给后台任务", "Handing off to a background task"],
  ],
  schedule_create: [
    2,
    "正在建定时任务「{v}」",
    "Creating scheduled task “{v}”",
    ["正在建定时任务", "Creating a scheduled task"],
  ],
  device_read_file: [
    1,
    "",
    "Reading {v} on the device",
    ["", "Reading a file on the device"],
  ],
  device_search: [
    3,
    "",
    "Searching the device for “{v}”",
    ["", "Finding files on the device"],
  ],
  github_read_file: [
    1,
    "",
    "Reading {v} in the repository",
    ["", "Looking at repository files"],
  ],
  computer_tabs: [6, "", "Looking at open tabs"],
  computer_bookmarks: [6, "", "Looking at bookmarks"],
};

const ACT_EN: Record<string, string> = {
  close: "Closing a tab",
  switch: "Switching tabs",
  add: "Adding a bookmark",
  remove: "Removing a bookmark",
  open: "Opening a bookmark",
};

const pastZh = (s: string): string => s.replace(/^正在/, "");

function renderCtx(
  key: string,
  row: CtxRow,
  args: Record<string, unknown>,
  locale: ToolActionLocale,
  running: boolean,
): string {
  const [kind, zhTpl, enTpl, emp] = row;
  const en = locale === "en";
  const runTpl = en ? enTpl : zhTpl;
  const pastOf = (s: string) => (en ? enForm(s, true) : pastZh(s));
  const fill = (s: string, v: string) =>
    V(running, s, pastOf(s)).replace("{v}", v);
  let val = "";

  if (kind === 4 || kind === 5)
    val = kind === 4 ? hostOf(args.url, locale) : pageOf(args.url, locale);
  else if (kind === 6) {
    if (
      key === "computer_tabs" &&
      args.action === "new" &&
      typeof args.url === "string"
    )
      return fill("Opening {v} in a new tab", hostOf(args.url, "en"));
    return fill(own(ACT_EN, String(args.action ?? "")) ?? runTpl, "");
  } else {
    const ak =
      key === "delegate_task"
        ? "task"
        : ["query", "path", "name", "pattern"][kind];
    if (ak) val = shortArg(args[ak], key === "delegate_task" ? 40 : 24);
  }

  if (!val && emp) {
    const emptyRun = en ? emp[1] : emp[0];
    const emptyDone = en ? enForm(emptyRun, true) : (baseRow(key)?.[0] ?? "");
    return V(running, emptyRun, emptyDone);
  }
  return fill(runTpl, val);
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
  if (locale === "zh-CN") return lookupShort(key, running, locale) ?? null;
  const baseEn = baseEnOf(key);
  return baseEn ? enForm(baseEn, !running) : null;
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
