import {
  clientDiagnostics,
  type DiagnosticEntry,
  redactDiagnosticDetail,
  redactDiagnosticText,
} from "@/lib/diagnostics/ring-buffer";
import { canWriteClipboard, writeClipboard } from "@/lib/clipboard";
import { pcBridge } from "@/lib/pc-bridge";
import { isStaleChunkError } from "@/lib/stale-chunk";

export type CrashErrorKind = "stale-chunk" | "network" | "runtime";

export type CrashScope = "channel" | "route" | "root" | "sidebar" | "overlay";

export type CrashSummary = {
  kind: CrashErrorKind;
  name: string;
  message: string;
  routePath: string;
  componentStack: string;
};

const NETWORK_ERROR_NAME_RE = /^(NetworkError|FetchError)$/i;

const NETWORK_ERROR_MESSAGE_RE =
  /\b(failed to fetch|networkerror|load failed|network request failed|fetch failed|err_network|err_internet_disconnected|err_connection_refused|err_connection_reset|err_connection_timed_out|err_name_not_resolved|econnrefused|econnreset|etimedout|enotfound|offline)\b/i;

const NETWORK_ERROR_CODES = new Set([
  "ERR_NETWORK",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const MAX_STACK_LINES = 6;
const MAX_STACK_CHARS = 600;
const MAX_MESSAGE_CHARS = 400;

const recordedErrorObjects = new WeakSet<object>();

function extractErrorFields(error: unknown): {
  name: string;
  message: string;
  code: string;
  status: number | null;
} {
  if (error instanceof Error) {
    const extra = error as Error & { code?: unknown; status?: unknown };
    return {
      name: error.name || "Error",
      message: error.message || "发生未知错误",
      code: typeof extra.code === "string" ? extra.code : "",
      status: typeof extra.status === "number" ? extra.status : null,
    };
  }
  if (typeof error === "string") {
    return {
      name: "Error",
      message: error.trim() || "发生未知错误",
      code: "",
      status: null,
    };
  }
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    const name =
      typeof obj.name === "string" && obj.name.trim() ? obj.name : "Error";
    const message =
      typeof obj.message === "string" && obj.message.trim()
        ? obj.message
        : "发生未知错误";
    const code = typeof obj.code === "string" ? obj.code : "";
    const status = typeof obj.status === "number" ? obj.status : null;
    return { name, message, code, status };
  }
  return {
    name: "Error",
    message: "发生未知错误",
    code: "",
    status: null,
  };
}

/**
 * 将捕获到的异常分类为三类：
 * 1. `stale-chunk`：发版后旧路由/资源分包失效；
 * 2. `network`：浏览器离线或明确的网络连接/请求失败；
 * 3. `runtime`：应用运行时异常（组件渲染、空指针、数据格式异常等，绝不误报网络问题）。
 */
export function classifyCrashError(
  error: unknown,
  options?: { online?: boolean },
): CrashErrorKind {
  if (isStaleChunkError(error)) {
    return "stale-chunk";
  }

  const online =
    options?.online !== undefined
      ? options.online
      : typeof navigator !== "undefined"
        ? navigator.onLine
        : true;
  if (!online) {
    return "network";
  }

  const { name, message, code, status } = extractErrorFields(error);
  if (NETWORK_ERROR_NAME_RE.test(name)) {
    return "network";
  }
  if (code && NETWORK_ERROR_CODES.has(code.toUpperCase())) {
    return "network";
  }
  if (status === 0 || status === 502 || status === 503 || status === 504) {
    return "network";
  }
  if (NETWORK_ERROR_MESSAGE_RE.test(message)) {
    return "network";
  }

  return "runtime";
}

function formatTruncatedStack(rawStack?: string): string {
  if (!rawStack) return "";
  const lines = rawStack
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const clipped = lines.slice(0, MAX_STACK_LINES).join("\n");
  const redacted = redactDiagnosticText(clipped);
  const withEllipsis =
    lines.length > MAX_STACK_LINES ? `${redacted}\n…` : redacted;
  if (withEllipsis.length > MAX_STACK_CHARS) {
    return `${withEllipsis.slice(0, MAX_STACK_CHARS - 1)}…`;
  }
  return withEllipsis;
}

export function resolveCurrentRoutePath(routePath?: string): string {
  const raw =
    routePath ??
    (typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}`
      : "/");
  return redactDiagnosticText(raw || "/");
}

/** 构造脱敏后的异常摘要，用于界面展示、剪贴板复制与诊断日志写入。 */
export function buildCrashSummary(input: {
  error: unknown;
  routePath?: string;
  componentStack?: string;
  online?: boolean;
}): CrashSummary {
  const kind = classifyCrashError(input.error, { online: input.online });
  const { name, message } = extractErrorFields(input.error);
  const redactedName = redactDiagnosticText(name).slice(0, 80) || "Error";
  const redactedMessageFull = redactDiagnosticText(message);
  const redactedMessage =
    redactedMessageFull.length > MAX_MESSAGE_CHARS
      ? `${redactedMessageFull.slice(0, MAX_MESSAGE_CHARS - 1)}…`
      : redactedMessageFull;
  const routePath = resolveCurrentRoutePath(input.routePath);
  const fallbackStack =
    !input.componentStack && input.error instanceof Error
      ? input.error.stack
      : undefined;
  const componentStack = formatTruncatedStack(
    input.componentStack || fallbackStack,
  );

  return {
    kind,
    name: redactedName,
    message: redactedMessage,
    routePath,
    componentStack,
  };
}

/** 生成用于剪贴板复制的纯文本脱敏错误摘要。 */
export function formatCrashClipboardText(
  summary: CrashSummary,
  options?: { scope?: CrashScope; channelId?: string },
): string {
  const lines = [
    `ChisaBot Crash Report`,
    `Kind: ${summary.kind}`,
    ...(options?.scope ? [`Scope: ${options.scope}`] : []),
    ...(options?.channelId
      ? [`Channel: ${redactDiagnosticText(options.channelId)}`]
      : []),
    `Route: ${summary.routePath}`,
    `Error: ${summary.name}: ${summary.message}`,
  ];
  if (summary.componentStack) {
    lines.push(`Stack:\n${summary.componentStack}`);
  }
  return redactDiagnosticText(lines.join("\n"));
}

/**
 * 将捕获到的异常以 `category: "system"`、`level: "error"` 记入 `clientDiagnostics`。
 * 对同一个错误对象实例自动去重，避免边界与恢复卡片重复写入。
 */
export function recordCrashDiagnostic(input: {
  error: unknown;
  scope: CrashScope;
  routePath?: string;
  componentStack?: string;
  channelId?: string;
  online?: boolean;
}): DiagnosticEntry | null {
  if (input.error && typeof input.error === "object") {
    if (recordedErrorObjects.has(input.error)) {
      return null;
    }
    recordedErrorObjects.add(input.error);
  }

  const summary = buildCrashSummary({
    error: input.error,
    routePath: input.routePath,
    componentStack: input.componentStack,
    online: input.online,
  });

  const detail = redactDiagnosticDetail({
    kind: summary.kind,
    scope: input.scope,
    routePath: summary.routePath,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    errorName: summary.name,
    errorMessage: summary.message,
    ...(summary.componentStack
      ? { componentStack: summary.componentStack }
      : {}),
  });

  return clientDiagnostics.record({
    category: "system",
    level: "error",
    event: `crash.${input.scope}.${summary.kind}`,
    message: `${summary.name}: ${summary.message}`,
    detail,
  });
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 导出脱敏 JSON 排障包（自动合并可选桌面端诊断日志并触发浏览器下载）。 */
export async function exportDiagnosticsBundle(): Promise<{
  filename: string;
  json: string;
}> {
  const bridge = pcBridge();
  const desktop = bridge?.diagnosticsExport
    ? await bridge.diagnosticsExport().catch(() => null)
    : null;
  const runtime: Record<string, unknown> = {
    userAgent:
      typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
    language: typeof navigator !== "undefined" ? navigator.language : "zh-CN",
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    desktopBridgeAttached: Boolean(bridge),
  };
  const json = clientDiagnostics.exportJson({ runtime, desktop });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `chisabot-diagnostics-${stamp}.json`;
  downloadTextFile(filename, json);
  return { filename, json };
}

/** 将文本复制到剪贴板（优先 Clipboard API，降级支持 execCommand）。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (canWriteClipboard()) {
    try {
      await writeClipboard(text);
      return true;
    } catch {
      // Fallback to textarea copy below.
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}
