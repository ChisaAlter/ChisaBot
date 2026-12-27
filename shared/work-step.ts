/**
 * 一次工具调用 → 卡片上那一行「当前步骤」（中文、短）。
 *
 * 后台任务卡片（§38.3，服务器 `workers/service.ts`）和主对话的干活卡（§70，`components/chat/work-card.tsx`）
 * 用同一份，所以两处说法一致。返回 null = 这一步不改那一行（例如维护清单）。
 */
import { extractUrlHost } from "./net/url-host";

export type WorkStepLocale = "zh-CN" | "en";

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

const hostOf = (url: unknown, locale: WorkStepLocale = "zh-CN"): string =>
  extractUrlHost(url, {
    includePort: false,
    stripWww: true,
    nonStringFallback: locale === "en" ? "web page" : "网页",
    formatWorkspaceLocal: () =>
      locale === "en" ? "page in the workspace" : "工作区里的页面",
    fallback: (raw) => clip(raw, 40),
  });

/**
 * 读网页那一步写「主机名 + 短路径」（审查模块 7）：以前只写主机名，同一个站读两个网址（httpbin.org/status/500 和
 * httpbin.org/delay/10）两步一模一样。只是给人看的一行：不带查询串和 #，路径太长时留开头一段和最后一段。
 */
function pageOf(url: unknown, locale: WorkStepLocale = "zh-CN"): string {
  const host = hostOf(url, locale);
  if (typeof url !== "string") return host;
  let path: string;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "workspace.local") return host;
    path = decodeURI(parsed.pathname).replace(/\/+$/, "");
  } catch {
    return host;
  }
  if (!path) return host;
  const full = `${host}${path}`;
  if (full.length <= 40) return full;
  const parts = path.split("/").filter(Boolean);
  const tail = clip(parts.at(-1) ?? "", 20);
  return parts.length > 1 ? `${host}/…/${tail}` : `${host}/${tail}`;
}

/** 把工人的一次工具调用翻成卡片上那一行「当前步骤」。返回 null 的不改那一行。 */
export function describeWorkerStep(
  name: string,
  args: Record<string, unknown>,
  locale: WorkStepLocale = "zh-CN",
): string | null {
  const text = (value: unknown, limit = 24) =>
    typeof value === "string" && value.trim() ? clip(value.trim(), limit) : "";
  if (locale === "en") return describeWorkerStepEn(name, args, text);
  switch (name) {
    case "worker_plan":
      return null;
    case "web_search":
      return text(args.query) ? `正在搜索「${text(args.query)}」` : "正在搜索";
    case "web_fetch":
      return `正在读取 ${pageOf(args.url)}`;
    case "computer_navigate":
      return `正在打开 ${hostOf(args.url)}`;
    case "computer_snapshot":
      return "正在查看页面上的按钮和输入框";
    case "computer_read":
      return "正在阅读页面";
    case "computer_screenshot":
      return "正在看页面";
    case "computer_tabs":
      return args.action === "new" && typeof args.url === "string"
        ? `正在新标签页打开 ${hostOf(args.url)}`
        : args.action === "close"
          ? "正在关标签页"
          : args.action === "switch"
            ? "正在切换标签页"
            : "正在看开着的标签页";
    case "computer_bookmarks":
      return args.action === "add"
        ? "正在加收藏"
        : args.action === "remove"
          ? "正在删收藏"
          : args.action === "open"
            ? "正在打开收藏"
            : "正在看收藏夹";
    case "computer_click":
      return "正在点击";
    case "computer_type":
      return "正在填写";
    case "computer_key":
      return "正在按键";
    case "computer_scroll":
      return "正在滚动页面";
    case "computer_write_file":
      return text(args.path) ? `正在写文件 ${text(args.path)}` : "正在写文件";
    case "computer_read_file":
      return "正在读文件";
    case "computer_list_files":
      return "正在查看工作区";
    case "computer_run_command":
      return "正在运行命令";
    case "computer_request_help":
    case "computer_handoff":
      return "正在请你帮忙";
    case "render_ui":
      return "正在整理成卡片";
    // 只读工具（CB-022，DESIGN.md §70.3）：结果不单独出卡，在干活卡 / 收成的一行里用一句中文说清读了什么。
    case "memory_search":
      return text(args.query)
        ? `正在翻记忆「${text(args.query)}」`
        : "正在翻记忆";
    case "memory_save":
    case "memory_log":
      return "正在记下来";
    case "memory_update":
      return "正在更新记忆";
    case "memory_forget":
      return "正在删一条记忆";
    case "memory_forget_undo":
      return "正在恢复忘掉的记忆";
    case "connect_service":
      return "正在检查可用连接器";
    case "calendar_connect":
      return "正在推出日历连接流程";
    case "calendar_list_events":
      return "正在查看个人日历";
    case "email_connect":
      return "正在推出邮箱连接流程";
    case "email_list_recent":
      return "正在查看个人收件箱";
    case "email_send":
      return "正在准备发送邮件";
    case "notify_webhook_connect":
      return "正在推出通知推送绑定流程";
    case "notify_push":
      return "正在发送随身通知";
    case "webhook_trigger_info":
      return "正在打开入站 Webhook 设置";
    case "github_connect":
      return "正在推出 GitHub 连接流程";
    case "github_list_repos":
      return "正在看 GitHub 仓库列表";
    case "github_list_issues":
      return text(args.repo, 40)
        ? `正在看 ${text(args.repo, 40)} 的 Issue`
        : "正在看 Issue 列表";
    case "github_list_pulls":
      return text(args.repo, 40)
        ? `正在看 ${text(args.repo, 40)} 的 PR`
        : "正在看 PR 列表";
    case "github_get_issue":
      return text(args.repo, 40) && typeof args.number === "number"
        ? `正在读 ${text(args.repo, 40)}#${args.number}`
        : "正在读 Issue";
    case "github_read_file":
      return text(args.path, 32)
        ? `正在读仓库里的 ${text(args.path, 32)}`
        : "正在看仓库文件";
    case "page_list":
      return "正在看你的页面";
    case "page_get":
      return "正在读页面";
    case "schedule_list":
      return "正在看定时任务";
    case "skill_list":
      return "正在看有哪些技能";
    case "chat_files_recent":
    case "list_recent_files":
      return "正在找最近的文件";
    case "panel_list":
      return "正在看面板";
    case "worker_status":
      return "正在看后台任务进度";
    // 下面五个和 Android WorkSteps.kt 同款说法。
    case "delegate_task":
      return text(args.task, 40)
        ? `正在后台做「${text(args.task, 40)}」`
        : "正在交给后台任务";
    case "ask_person":
      return "正在发消息问对方";
    case "note":
      return "正在写便签";
    case "schedule_create":
      return text(args.name)
        ? `正在建定时任务「${text(args.name)}」`
        : "正在建定时任务";
    case "bot_factory":
      return "正在搭新机器人";
    case "device_list":
      return "正在看你的设备";
    case "device_list_files":
      return "正在看设备上的文件";
    case "device_read_file":
      return text(args.path, 32)
        ? `正在读设备上的 ${text(args.path, 32)}`
        : "正在读设备上的文件";
    case "device_search":
      return text(args.pattern)
        ? `正在设备上搜「${text(args.pattern)}」`
        : "正在设备上找文件";
    case "device_system_info":
      return "正在看设备信息";
    case "device_agent_list":
    case "device_agent_status":
      return "正在看设备上的编程助手";
    default:
      if (name.startsWith("panel_")) return "正在更新面板";
      if (name.startsWith("device_")) return "正在操作你的设备";
      if (name.startsWith("memory")) return "正在查记忆";
      return `正在使用 ${name}`;
  }
}

function describeWorkerStepEn(
  name: string,
  args: Record<string, unknown>,
  text: (value: unknown, limit?: number) => string,
): string | null {
  switch (name) {
    case "worker_plan":
      return null;
    case "web_search":
      return text(args.query)
        ? `Searching for “${text(args.query)}”`
        : "Searching";
    case "web_fetch":
      return `Reading ${pageOf(args.url, "en")}`;
    case "computer_navigate":
      return `Opening ${hostOf(args.url, "en")}`;
    case "computer_snapshot":
      return "Looking at buttons and fields on the page";
    case "computer_read":
      return "Reading the page";
    case "computer_screenshot":
      return "Looking at the page";
    case "computer_tabs":
      return args.action === "new" && typeof args.url === "string"
        ? `Opening ${hostOf(args.url, "en")} in a new tab`
        : args.action === "close"
          ? "Closing a tab"
          : args.action === "switch"
            ? "Switching tabs"
            : "Looking at open tabs";
    case "computer_bookmarks":
      return args.action === "add"
        ? "Adding a bookmark"
        : args.action === "remove"
          ? "Removing a bookmark"
          : args.action === "open"
            ? "Opening a bookmark"
            : "Looking at bookmarks";
    case "computer_click":
      return "Clicking";
    case "computer_type":
      return "Typing";
    case "computer_key":
      return "Pressing a key";
    case "computer_scroll":
      return "Scrolling the page";
    case "computer_write_file":
      return text(args.path) ? `Writing ${text(args.path)}` : "Writing a file";
    case "computer_read_file":
      return "Reading a file";
    case "computer_list_files":
      return "Looking at the workspace";
    case "computer_run_command":
      return "Running a command";
    case "computer_request_help":
    case "computer_handoff":
      return "Asking for your help";
    case "render_ui":
      return "Building a card";
    case "memory_search":
      return text(args.query)
        ? `Searching memory for “${text(args.query)}”`
        : "Searching memory";
    case "memory_save":
    case "memory_log":
      return "Saving to memory";
    case "memory_update":
      return "Updating memory";
    case "memory_forget":
      return "Deleting a memory";
    case "memory_forget_undo":
      return "Restoring a forgotten memory";
    case "connect_service":
      return "Checking available connectors";
    case "calendar_connect":
      return "Starting the calendar connection flow";
    case "calendar_list_events":
      return "Looking at your calendar";
    case "email_connect":
      return "Starting the email connection flow";
    case "email_list_recent":
      return "Looking at your inbox";
    case "email_send":
      return "Preparing to send an email";
    case "notify_webhook_connect":
      return "Starting the notification webhook setup";
    case "notify_push":
      return "Sending a push notification";
    case "webhook_trigger_info":
      return "Opening inbound webhook settings";
    case "github_connect":
      return "Starting the GitHub connection flow";
    case "github_list_repos":
      return "Looking at GitHub repositories";
    case "github_list_issues":
      return text(args.repo, 40)
        ? `Looking at issues in ${text(args.repo, 40)}`
        : "Looking at issues";
    case "github_list_pulls":
      return text(args.repo, 40)
        ? `Looking at pull requests in ${text(args.repo, 40)}`
        : "Looking at pull requests";
    case "github_get_issue":
      return text(args.repo, 40) && typeof args.number === "number"
        ? `Reading ${text(args.repo, 40)}#${args.number}`
        : "Reading an issue";
    case "github_read_file":
      return text(args.path, 32)
        ? `Reading ${text(args.path, 32)} in the repository`
        : "Looking at repository files";
    case "page_list":
      return "Looking at your pages";
    case "page_get":
      return "Reading a page";
    case "schedule_list":
      return "Looking at scheduled tasks";
    case "skill_list":
      return "Looking at available skills";
    case "chat_files_recent":
    case "list_recent_files":
      return "Finding recent files";
    case "panel_list":
      return "Looking at panels";
    case "worker_status":
      return "Checking background task progress";
    case "delegate_task":
      return text(args.task, 40)
        ? `Working on “${text(args.task, 40)}” in the background`
        : "Handing off to a background task";
    case "ask_person":
      return "Messaging someone to ask";
    case "note":
      return "Writing a note";
    case "schedule_create":
      return text(args.name)
        ? `Creating scheduled task “${text(args.name)}”`
        : "Creating a scheduled task";
    case "bot_factory":
      return "Building a new bot";
    case "device_list":
      return "Looking at your devices";
    case "device_list_files":
      return "Looking at files on the device";
    case "device_read_file":
      return text(args.path, 32)
        ? `Reading ${text(args.path, 32)} on the device`
        : "Reading a file on the device";
    case "device_search":
      return text(args.pattern)
        ? `Searching the device for “${text(args.pattern)}”`
        : "Finding files on the device";
    case "device_system_info":
      return "Looking at device info";
    case "device_agent_list":
    case "device_agent_status":
      return "Looking at coding agents on the device";
    default:
      if (name.startsWith("panel_")) return "Updating the panel";
      if (name.startsWith("device_")) return "Operating your device";
      if (name.startsWith("memory")) return "Checking memory";
      return `Using ${name}`;
  }
}
