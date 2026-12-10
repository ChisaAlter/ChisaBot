import type { McpTransportMode } from "../../../../shared/app-packages";

export const MAX_CUSTOM_HEADERS = 24;
export const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
export const FORBIDDEN_CUSTOM_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

export type CustomHeaderDraft = {
  key: string;
  value: string;
};

export type ParsedMcpServerEntry = {
  /** 原始键名（来自 mcpServers.<key> 或单服务配置）。 */
  sourceKey: string;
  id: string;
  title: string;
  url: string;
  transport: McpTransportMode;
  token: string;
  customHeaders: CustomHeaderDraft[];
};

export type ParsedStdioServerEntry = {
  /** 原始键名（来自 mcpServers.<key> 或单服务配置）。 */
  sourceKey: string;
  id: string;
  title: string;
  command: string;
  args: string[];
  envKeys: string[];
};

export type McpJsonParseResult =
  | {
      ok: true;
      entries: ParsedMcpServerEntry[];
      stdioEntries: ParsedStdioServerEntry[];
      skippedStdioNames: string[];
      warnings: string[];
    }
  | {
      ok: false;
      kind: "empty" | "syntax" | "stdio" | "validation";
      error: string;
      stdioEntries: ParsedStdioServerEntry[];
      skippedStdioNames: string[];
    };

export const LOCAL_STDIO_NOTICE =
  "检测到本地命令行（stdio）MCP 配置（包含 command / args）。本地 npx / uvx 服务无需在此添加，请配对电脑客户端后通过「本地电脑 MCP 直连」在对话中直接调用。";

export function normalizeMcpServerId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

export function validateCustomHeaderKey(rawKey: string): string | null {
  const key = rawKey.trim();
  if (!key) {
    return "请输入 Header 名称。";
  }
  if (!HEADER_NAME_RE.test(key)) {
    return `Header 名称「${rawKey}」仅允许英文字母、数字与连字符。`;
  }
  if (FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase())) {
    return `禁止设置的自定义 Header 名称：${key}`;
  }
  return null;
}

export function validateCustomHeaderValue(
  key: string,
  value: string,
): string | null {
  if (/[\r\n\0]/.test(value) || value.length > 8192) {
    return `Header ${key} 的值包含非法控制字符或超过长度上限。`;
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeTransport(
  rawTransport: unknown,
  url: string,
): McpTransportMode {
  if (typeof rawTransport === "string") {
    const normalized = rawTransport.trim().toLowerCase();
    if (normalized === "sse") return "sse";
    if (
      normalized === "streamable-http" ||
      normalized === "streamablehttp" ||
      normalized === "streamable_http" ||
      normalized === "http"
    ) {
      return "streamable-http";
    }
    if (normalized === "auto") return "auto";
  }
  try {
    const parsed = new URL(url);
    if (parsed.pathname.toLowerCase().endsWith("/sse")) {
      return "auto";
    }
  } catch {
    // 交给 URL 校验兜底
  }
  return "auto";
}

function isStdioConfig(entry: Record<string, unknown>): boolean {
  const hasCommand =
    typeof entry.command === "string" && entry.command.trim().length > 0;
  const hasArgs = Array.isArray(entry.args);
  const typeStr =
    typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
  const transportStr =
    typeof entry.transport === "string"
      ? entry.transport.trim().toLowerCase()
      : "";
  return (
    hasCommand ||
    hasArgs ||
    typeStr === "stdio" ||
    transportStr === "stdio"
  );
}

function extractUrl(entry: Record<string, unknown>): string | null {
  for (const field of ["url", "serverUrl", "baseUrl", "endpoint"] as const) {
    const value = entry[field];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function parseStdioEntry(
  sourceKey: string,
  entry: Record<string, unknown>,
): ParsedStdioServerEntry {
  const command =
    typeof entry.command === "string" && entry.command.trim()
      ? entry.command.trim()
      : "stdio";
  const args = Array.isArray(entry.args)
    ? entry.args
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const envKeys = isPlainRecord(entry.env)
    ? Object.keys(entry.env)
        .map((key) => key.trim())
        .filter(Boolean)
    : [];
  const rawTitle =
    (typeof entry.title === "string" && entry.title.trim()) ||
    (typeof entry.name === "string" && entry.name.trim()) ||
    sourceKey;
  const rawId =
    (typeof entry.id === "string" && entry.id.trim()) ||
    sourceKey ||
    command;
  const normalizedId = normalizeMcpServerId(rawId);

  return {
    sourceKey,
    id: normalizedId,
    title: rawTitle || normalizedId || sourceKey,
    command,
    args,
    envKeys,
  };
}

function parseSingleEntry(
  sourceKey: string,
  entry: Record<string, unknown>,
): {
  entry?: ParsedMcpServerEntry;
  stdioEntry?: ParsedStdioServerEntry;
  error?: string;
} {
  const url = extractUrl(entry);
  if (!url) {
    if (isStdioConfig(entry)) {
      return { stdioEntry: parseStdioEntry(sourceKey, entry) };
    }
    return {
      error: `配置项「${sourceKey}」缺少远程 URL（url 或 serverUrl）。`,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { error: `配置项「${sourceKey}」的 URL 格式无效：${url}` };
  }
  if (parsedUrl.protocol !== "https:") {
    return {
      error: `配置项「${sourceKey}」必须使用 https:// 远程地址。`,
    };
  }

  let token = "";
  const customHeaders: CustomHeaderDraft[] = [];
  const seenLower = new Map<string, number>();

  if (entry.headers !== undefined) {
    if (!isPlainRecord(entry.headers)) {
      return {
        error: `配置项「${sourceKey}」的 headers 字段必须是键值对象。`,
      };
    }
    for (const [rawKey, rawValue] of Object.entries(entry.headers)) {
      const key = rawKey.trim();
      const keyError = validateCustomHeaderKey(key);
      if (keyError) {
        return { error: keyError };
      }
      if (typeof rawValue !== "string") {
        return { error: `Header ${key} 的值必须是字符串。` };
      }
      const valError = validateCustomHeaderValue(key, rawValue);
      if (valError) {
        return { error: valError };
      }
      if (!rawValue) continue;

      if (key.toLowerCase() === "authorization") {
        const bearerMatch = /^bearer\s+(.+)$/i.exec(rawValue.trim());
        if (bearerMatch?.[1]) {
          token = bearerMatch[1].trim();
          continue;
        }
      }

      const lower = key.toLowerCase();
      const existingIdx = seenLower.get(lower);
      if (existingIdx !== undefined) {
        customHeaders[existingIdx] = { key, value: rawValue };
      } else {
        seenLower.set(lower, customHeaders.length);
        customHeaders.push({ key, value: rawValue });
      }
    }
  }

  if (customHeaders.length > MAX_CUSTOM_HEADERS) {
    return {
      error: `自定义加密 Header 数量不能超过 ${MAX_CUSTOM_HEADERS} 个。`,
    };
  }

  if (!token && typeof entry.token === "string" && entry.token.trim()) {
    token = entry.token.trim();
  }

  const rawTitle =
    (typeof entry.title === "string" && entry.title.trim()) ||
    (typeof entry.name === "string" && entry.name.trim()) ||
    sourceKey;
  const rawId =
    (typeof entry.id === "string" && entry.id.trim()) ||
    sourceKey ||
    parsedUrl.hostname.split(".")[0] ||
    "custom-mcp";
  const normalizedId = normalizeMcpServerId(rawId);

  return {
    entry: {
      sourceKey,
      id: normalizedId,
      title: rawTitle || normalizedId,
      url,
      transport: normalizeTransport(entry.transport ?? entry.type, url),
      token,
      customHeaders,
    },
  };
}

/**
 * 解析标准 `mcpServers` JSON（Cherry Studio / Claude Desktop / Cursor / LobeChat）或单服务 JSON。
 */
export function parseMcpServersJson(raw: string): McpJsonParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      kind: "empty",
      error: "请粘贴 mcpServers JSON 或单个远程 MCP 服务器配置。",
      stdioEntries: [],
      skippedStdioNames: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      kind: "syntax",
      error: `JSON 语法错误：${error instanceof Error ? error.message : "无法解析 JSON"}`,
      stdioEntries: [],
      skippedStdioNames: [],
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      kind: "validation",
      error: "JSON 顶层必须是对象（例如 { \"mcpServers\": { ... } }）。",
      stdioEntries: [],
      skippedStdioNames: [],
    };
  }

  const container = isPlainRecord(parsed.mcpServers)
    ? parsed.mcpServers
    : isPlainRecord(parsed.servers)
      ? parsed.servers
      : null;

  const rawEntries: Array<[string, Record<string, unknown>]> = [];
  if (container) {
    for (const [key, value] of Object.entries(container)) {
      if (!isPlainRecord(value)) {
        return {
          ok: false,
          kind: "validation",
          error: `配置项「${key}」必须是 JSON 对象。`,
          stdioEntries: [],
          skippedStdioNames: [],
        };
      }
      rawEntries.push([key, value]);
    }
    if (rawEntries.length === 0) {
      return {
        ok: false,
        kind: "validation",
        error: "mcpServers 中没有任何服务器配置项。",
        stdioEntries: [],
        skippedStdioNames: [],
      };
    }
  } else {
    const fallbackKey =
      (typeof parsed.id === "string" && parsed.id.trim()) ||
      (typeof parsed.name === "string" && parsed.name.trim()) ||
      "custom-mcp";
    rawEntries.push([fallbackKey, parsed]);
  }

  const entries: ParsedMcpServerEntry[] = [];
  const stdioEntries: ParsedStdioServerEntry[] = [];
  const skippedStdioNames: string[] = [];
  const warnings: string[] = [];

  for (const [key, config] of rawEntries) {
    const result = parseSingleEntry(key, config);
    if (result.stdioEntry) {
      stdioEntries.push(result.stdioEntry);
      skippedStdioNames.push(key);
      continue;
    }
    if (result.error) {
      return {
        ok: false,
        kind: "validation",
        error: result.error,
        stdioEntries,
        skippedStdioNames,
      };
    }
    if (result.entry) {
      entries.push(result.entry);
    }
  }

  if (entries.length === 0) {
    if (stdioEntries.length > 0) {
      return {
        ok: false,
        kind: "stdio",
        error: LOCAL_STDIO_NOTICE,
        stdioEntries,
        skippedStdioNames,
      };
    }
    return {
      ok: false,
      kind: "validation",
      error: "未找到可用的远程 HTTP / SSE MCP 服务器配置。",
      stdioEntries: [],
      skippedStdioNames,
    };
  }

  if (skippedStdioNames.length > 0) {
    warnings.push(
      `已跳过 ${skippedStdioNames.length} 个本地 stdio 配置（${skippedStdioNames.join("、")}）：本地 npx / uvx 服务请通过电脑配对使用。`,
    );
  }

  return {
    ok: true,
    entries,
    stdioEntries,
    skippedStdioNames,
    warnings,
  };
}
