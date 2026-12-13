import { stepVerb } from "./computer-activity-labels";
import type { ConfirmDetail } from "./confirmations";

/**
 * 审批策略守卫与面向中文用户的展示格式化（服务端 `server/src/approvals/store.ts` 与前端共享单信源）。
 * 严禁引入任何 Node 或浏览器专属依赖。
 */

export type ApprovalPolicyInput = {
  toolRef: string;
  scope: string;
  threadId?: string | null;
  policy?: {
    behaviour?: string;
    source?: string;
    reason?: string;
    review?: {
      safety?: string;
    };
  } | null;
};

const PAYMENT_PATTERN = /pay|checkout|purchas|付款|支付|下单/i;

export function isApprovalPaymentLike(action: ApprovalPolicyInput): boolean {
  if (action.policy?.review?.safety === "payments") return true;
  return PAYMENT_PATTERN.test(
    `${action.policy?.reason ?? ""} ${action.scope ?? ""} ${action.toolRef ?? ""}`,
  );
}

export function isApprovalBatchEligible(action: ApprovalPolicyInput): boolean {
  return (
    action.policy?.behaviour !== "hand_off" && !isApprovalPaymentLike(action)
  );
}

export function canApprovalAllowAlways(action: ApprovalPolicyInput): boolean {
  return (
    isApprovalBatchEligible(action) &&
    action.policy?.source !== "team_rule" &&
    action.scope.trim().length > 0
  );
}

export function canApprovalAllowSession(action: ApprovalPolicyInput): boolean {
  return (
    isApprovalBatchEligible(action) &&
    action.policy?.source !== "team_rule" &&
    Boolean(action.threadId?.trim())
  );
}

const MULTI_PART_TLDS = new Set([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "co.uk",
  "org.uk",
  "co.jp",
  "go.jp",
  "ne.jp",
  "com.au",
  "com.tw",
  "com.hk",
]);

const FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "md",
  "txt",
  "log",
  "py",
  "kt",
  "java",
  "go",
  "rs",
  "css",
  "html",
  "xml",
  "yml",
  "yaml",
  "toml",
  "sh",
  "bat",
  "ps1",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "pdf",
  "csv",
  "zip",
  "tar",
  "gz",
]);

const PATH_PREFIX_DIRS = new Set([
  "src",
  "app",
  "server",
  "pc",
  "android",
  "shared",
  "docs",
  "tests",
  "test",
  "etc",
  "var",
  "usr",
  "tmp",
  "home",
  "dist",
  "build",
]);

const COMMAND_PREFIX =
  /^(?:cmd:|shell:|\$\s+|(?:git|npm|bun|pnpm|yarn|docker|kubectl|curl|wget|rm|mv|cp|chmod|chown|python|python3|node|bash|sh|zsh|powershell|pwsh|cat|ls|find|grep|rg|sed|awk|make|gradle|cargo|go)\s+)/i;

function extractRootDomain(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_TLDS.has(tail2) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function isIpOrLocalHost(host: string): boolean {
  if (host === "localhost" || host.includes(":")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function describeHostScope(rawHost: string): string {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return "";
  if (isIpOrLocalHost(host) || !host.includes(".")) {
    return `主机范围「${host}」：记住后对该地址的同类操作不再询问，可在「设置 → 权限与审批」撤销`;
  }
  const rootDomain = extractRootDomain(host);
  if (host === rootDomain) {
    return `域名范围「${host}」：记住后将覆盖该域名及子域的同类操作，可在「设置 → 权限与审批」撤销`;
  }
  return `域名范围「${host}」：记住后将覆盖该地址及所属主域（${rootDomain} 及子域）的同类操作，可在「设置 → 权限与审批」撤销`;
}

/** 将待审批请求中的 action.scope 转成面向用户的简体中文影响域提示。 */
export function formatApprovalScopeHint(scope: string): string {
  const raw = scope.trim();
  if (!raw) return "";
  if (raw === "*") {
    return "全局范围（*）：记住后该机器人对所有同类操作都不再询问，可在「设置 → 权限与审批」撤销";
  }
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname) return describeHostScope(parsed.hostname);
    } catch {
      // 非法 URL 继续按通用范围处理
    }
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    const [owner = "", repo = ""] = raw.split("/");
    const ext = repo.includes(".")
      ? repo.split(".").pop()?.toLowerCase()
      : undefined;
    if (
      owner !== "." &&
      owner !== ".." &&
      !PATH_PREFIX_DIRS.has(owner.toLowerCase()) &&
      (!ext || !FILE_EXTENSIONS.has(ext))
    ) {
      return `仓库范围「${raw}」：记住后仅对该仓库的同类操作不再询问，可在「设置 → 权限与审批」撤销`;
    }
  }
  if (
    /^(?:\/|\.\.?\/|~\/|[A-Za-z]:[\\/])/.test(raw) ||
    raw.includes("\\") ||
    raw.includes("/")
  ) {
    return `路径范围「${raw}」：记住后仅对该路径的同类文件操作不再询问，可在「设置 → 权限与审批」撤销`;
  }
  if (COMMAND_PREFIX.test(raw) || /[|&;]/.test(raw)) {
    return `命令范围「${raw}」：记住后再次执行该范围命令将不再询问，可在「设置 → 权限与审批」撤销`;
  }
  if (/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/.test(raw)) {
    const withoutPort = raw.replace(/:\d{1,5}$/, "");
    const cleanHost = withoutPort.replace(/^\[|\]$/g, "").toLowerCase();
    const ext = cleanHost.includes(".")
      ? cleanHost.split(".").pop()?.toLowerCase()
      : undefined;
    if (
      isIpOrLocalHost(cleanHost) ||
      (cleanHost.includes(".") && (!ext || !FILE_EXTENSIONS.has(ext)))
    ) {
      return describeHostScope(cleanHost);
    }
  }
  return `作用域「${raw}」：记住后该机器人对同范围操作不再询问，可在「设置 → 权限与审批」撤销`;
}

const HOST_TOOL_LABELS: Record<string, string> = {
  shell: "在你的电脑上运行命令",
  exec: "在你的电脑上运行命令",
  run: "在你的电脑上运行命令",
  run_command: "在你的电脑上运行命令",
  write: "修改你的电脑文件",
  write_file: "修改你的电脑文件",
  edit: "修改你的电脑文件",
  edit_file: "修改你的电脑文件",
  read: "读取你的电脑文件",
  read_file: "读取你的电脑文件",
  list: "查看你的电脑文件夹",
  list_files: "查看你的电脑文件夹",
  delete: "删除你的电脑文件",
  remove: "删除你的电脑文件",
  open: "打开本机应用或链接",
  clipboard: "读写本机剪贴板",
};

const CONNECTOR_VERB_LABELS: ReadonlyArray<{
  pattern: RegExp;
  label: string;
}> = [
  { pattern: /(^|[_\-/])(pay|payment|purchase|checkout|charge|transfer|order)([_\-/]|$)/i, label: "发起付款或下单" },
  { pattern: /(^|[_\-/])(delete|remove|trash|purge|destroy|drop)([_\-/]|$)/i, label: "删除数据" },
  { pattern: /(^|[_\-/])(send|reply|post|publish|comment|forward|invite|share|mail|email|dm)([_\-/]|$)/i, label: "对外发送消息" },
  { pattern: /(^|[_\-/])(create|add|new|insert|open)([_\-/]|$)/i, label: "新建内容" },
  { pattern: /(^|[_\-/])(update|edit|patch|modify|set|write|put)([_\-/]|$)/i, label: "更新内容" },
  { pattern: /(^|[_\-/])(upload|attach)([_\-/]|$)/i, label: "上传文件" },
  { pattern: /(^|[_\-/])(download|export)([_\-/]|$)/i, label: "下载文件" },
  { pattern: /(^|[_\-/])(list|get|read|search|find|query|fetch)([_\-/]|$)/i, label: "读取数据" },
];

const COMPUTER_TOOL_LABELS: Record<string, string> = {
  navigate: "在云端浏览器打开网页",
  click: "点击网页元素",
  type: "在网页中输入文字",
  key: "发送键盘按键",
  scroll: "滚动网页",
  screenshot: "截取云端浏览器画面",
  snapshot: "读取网页结构",
  read: "读取网页内容",
  tabs: "操作浏览器标签页",
  bookmarks: "管理浏览器收藏夹",
  run_command: "在云端工作区运行命令",
  read_file: "读取云端工作区文件",
  write_file: "写入云端工作区文件",
  list_files: "查看云端工作区文件",
  download_file: "下载云端工作区文件",
  request_secret: "请求填写私密信息",
  request_help: "请求你接管协助",
  request_sign_in: "请求你登录账号",
};

function labelConnectorAction(
  providerPrefix: string,
  segments: readonly string[],
): string {
  const service = segments[0]?.trim() || "";
  const rawAction = segments.slice(1).join("/") || service;
  const matched = CONNECTOR_VERB_LABELS.find((item) =>
    item.pattern.test(rawAction),
  );
  const serviceDisplay = service && segments.length > 1 ? `「${service}」` : "";
  if (matched) {
    return serviceDisplay
      ? `通过${providerPrefix}${serviceDisplay}${matched.label}`
      : `${providerPrefix}${matched.label}`;
  }
  return serviceDisplay
    ? `调用${providerPrefix}${serviceDisplay}操作`
    : `调用${providerPrefix}操作`;
}

/** 将内部工具标识（`computer_*`、`host/*`、`mcp/*`、`composio/*`、`bot/*` 等）转为面向用户的简体中文操作名称。 */
export function formatApprovalToolLabel(
  toolRef: string,
  args?: unknown,
): string {
  const clean = toolRef.trim();
  if (!clean) return "执行工具操作";

  if (clean.startsWith("computer_")) {
    const kind = clean.slice("computer_".length);
    const direct = COMPUTER_TOOL_LABELS[kind];
    if (direct) return direct;
    const detail =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
    const verb = stepVerb({
      kind,
      status: "running",
      actorKind: "agent",
      subject: "",
      detail,
    }).replace(/^正在/, "");
    return verb || "在云端电脑执行操作";
  }

  if (clean.startsWith("host/")) {
    const op = clean.slice("host/".length).toLowerCase();
    return HOST_TOOL_LABELS[op] ?? "在你的电脑上执行操作";
  }

  if (clean.startsWith("mcp/")) {
    return labelConnectorAction("连接器", clean.slice("mcp/".length).split("/"));
  }

  if (clean.startsWith("composio/")) {
    return labelConnectorAction(
      "应用连接",
      clean.slice("composio/".length).split("/"),
    );
  }

  if (clean.startsWith("bot/")) {
    const op = clean.slice("bot/".length);
    const botMap: Record<string, string> = {
      create_bot: "创建机器人",
      update_bot: "修改机器人配置",
      delete_bot: "删除机器人",
      disable_bot: "停用机器人",
    };
    return botMap[op] ?? "管理机器人";
  }

  const matched = CONNECTOR_VERB_LABELS.find((item) => item.pattern.test(clean));
  if (matched) return matched.label;
  return "执行外部工具操作";
}

const ARG_KEY_LABELS: Record<string, string> = {
  url: "网址",
  uri: "网址",
  href: "网址",
  command: "命令",
  cmd: "命令",
  script: "脚本",
  path: "路径",
  filePath: "文件路径",
  file_path: "文件路径",
  cwd: "工作目录",
  to: "发给",
  recipient: "收件人",
  recipients: "收件人",
  channel: "频道",
  repo: "仓库",
  repository: "仓库",
  owner: "所属人",
  subject: "主题",
  title: "标题",
  name: "名称",
  summary: "摘要",
  label: "标签",
  body: "内容",
  text: "内容",
  message: "消息",
  content: "内容",
  contents: "文件内容",
  query: "查询",
  amount: "金额",
  currency: "币种",
  method: "方式",
  action: "动作",
};

const SECRET_KEY_RE =
  /secret|token|password|passwd|api_?key|authorization|cookie|private_?key/i;
const CODE_KEY_RE = /command|cmd|path|file|script|code|url|uri|href|cwd|repo/i;

function clipDetailValue(text: string, max = 240): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/** 将工具参数对象格式化为面向用户的简体中文键值行，供卡片默认展示（原始 JSON 折叠至技术参数区）。 */
export function formatApprovalArgRows(
  args: unknown,
  maxRows = 6,
): ConfirmDetail[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const rows: ConfirmDetail[] = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (rows.length >= maxRows) break;
    if (value === null || value === undefined || value === "") continue;
    if (SECRET_KEY_RE.test(key)) continue;
    let formatted: string;
    if (typeof value === "string") {
      formatted = clipDetailValue(value);
    } else if (typeof value === "number" || typeof value === "boolean") {
      formatted = typeof value === "boolean" ? (value ? "是" : "否") : String(value);
    } else {
      try {
        formatted = clipDetailValue(JSON.stringify(value));
      } catch {
        continue;
      }
    }
    if (!formatted) continue;
    rows.push({
      label: ARG_KEY_LABELS[key] ?? key,
      value: formatted,
      ...(CODE_KEY_RE.test(key) ? { code: true } : {}),
    });
  }
  return rows;
}
