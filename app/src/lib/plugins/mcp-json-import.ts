import type { McpTransportMode } from "../../../../shared/app-packages";
import { isRecordObject } from "../../../../shared/record-guards";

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

/** 与服务器 addCustomServer 一致的保留服务器 ID（避免占用系统/内置命名空间）。 */
export const RESERVED_SERVER_IDS: ReadonlySet<string> = new Set([
  "composio",
  "memory",
  "plugins",
  "chisabot",
  "system",
  "admin",
]);
export const RESERVED_SERVER_ID_PREFIXES = ["composio-"] as const;

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const RESERVED_ENV_PREFIXES = [
  "NODE_",
  "LD_",
  "DYLD_",
  "BUN_",
  "CHISABOT_",
  "GROKBOT_",
] as const;
export const RESERVED_ENV_EXACT: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SHELL",
  "COMSPEC",
  "SYSTEMROOT",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DATABASE_URL",
  "KEY_ENCRYPTION_KEY",
  "BETTER_AUTH_SECRET",
  "OAUTH_STATE_SECRET",
]);

const PLACEHOLDER_RE =
  /<[^<>\s]{1,80}>|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\bYOUR_[A-Z0-9_]+\b|\bYOUR-[A-Z0-9-]+\b|\bREPLACE_ME\b|\bCHANGE_ME\b|\bPLACEHOLDER\b|\bTODO\b|\bxxxx+\b/;

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_RE.test(value);
}

export function isReservedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (RESERVED_ENV_EXACT.has(upper)) return true;
  return RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function validateEnvKey(key: string): string | null {
  if (!ENV_KEY_RE.test(key)) {
    return `环境变量名「${key}」只能包含字母、数字与下划线，且不能以数字开头。`;
  }
  if (isReservedEnvKey(key)) {
    return `环境变量「${key}」是宿主/运行时保留名称，可能被覆盖或忽略。`;
  }
  return null;
}

export function validateServerId(id: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(id)) {
    return `服务器 ID「${id}」必须为 2–40 位小写字母、数字或连字符，且不能以连字符开头或结尾。`;
  }
  if (
    RESERVED_SERVER_IDS.has(id) ||
    RESERVED_SERVER_ID_PREFIXES.some((prefix) => id.startsWith(prefix))
  ) {
    return `服务器 ID「${id}」为系统保留名称，请换一个。`;
  }
  return null;
}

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
      warnings?: string[];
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
    hasCommand || hasArgs || typeStr === "stdio" || transportStr === "stdio"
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
  const envKeys = isRecordObject(entry.env)
    ? Object.keys(entry.env)
        .map((key) => key.trim())
        .filter(Boolean)
    : [];
  const rawTitle =
    (typeof entry.title === "string" && entry.title.trim()) ||
    (typeof entry.name === "string" && entry.name.trim()) ||
    sourceKey;
  const normalizedId =
    (typeof entry.id === "string" ? normalizeMcpServerId(entry.id) : "") ||
    normalizeMcpServerId(sourceKey) ||
    normalizeMcpServerId(command) ||
    "custom-mcp";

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
    if (!isRecordObject(entry.headers)) {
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
  const normalizedId =
    (typeof entry.id === "string" ? normalizeMcpServerId(entry.id) : "") ||
    normalizeMcpServerId(sourceKey) ||
    normalizeMcpServerId(parsedUrl.hostname.split(".")[0] ?? "") ||
    "custom-mcp";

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

function collectPlaceholderWarnings(
  label: string,
  values: ReadonlyArray<{ field: string; value: string }>,
  warnings: string[],
): void {
  for (const { field, value } of values) {
    if (value && isPlaceholderValue(value)) {
      warnings.push(
        `「${label}」的 ${field} 仍是占位符（${value.slice(0, 60)}），导入后请替换为真实值。`,
      );
    }
  }
}

function collectEnvWarnings(
  label: string,
  envKeys: readonly string[],
  envValues: ReadonlyArray<{ key: string; value?: string }>,
  warnings: string[],
): void {
  for (const key of envKeys) {
    const problem = validateEnvKey(key);
    if (problem) warnings.push(`「${label}」：${problem}`);
  }
  for (const { key, value } of envValues) {
    if (value && isPlaceholderValue(value)) {
      warnings.push(
        `「${label}」的环境变量 ${key} 仍是占位符（${value.slice(0, 60)}），请在本地电脑上替换为真实值。`,
      );
    }
  }
}

function collectEntryWarnings(
  label: string,
  entry: ParsedMcpServerEntry,
  warnings: string[],
): void {
  collectPlaceholderWarnings(
    label,
    [
      { field: "URL", value: entry.url },
      ...(entry.token ? [{ field: "令牌", value: entry.token }] : []),
      ...entry.customHeaders.map((header) => ({
        field: `Header ${header.key}`,
        value: header.value,
      })),
    ],
    warnings,
  );
}

/**
 * 解析标准 `mcpServers` JSON（Cherry Studio / Claude Desktop / Cursor / LobeChat）、单服务 JSON，
 * 或粘贴的命令行（`claude mcp add` / `npx` / `uvx` / `docker run` 等）。
 */
export function parseMcpServersJson(raw: string): McpJsonParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      kind: "empty",
      error:
        "请粘贴 mcpServers JSON、单个远程 MCP 服务器配置，或 claude mcp add / npx / uvx / docker run 命令。",
      stdioEntries: [],
      skippedStdioNames: [],
    };
  }

  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    const commandResult = parseMcpCommandPaste(trimmed);
    if (commandResult) return commandResult;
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

  if (!isRecordObject(parsed)) {
    return {
      ok: false,
      kind: "validation",
      error: 'JSON 顶层必须是对象（例如 { "mcpServers": { ... } }）。',
      stdioEntries: [],
      skippedStdioNames: [],
    };
  }

  const container = isRecordObject(parsed.mcpServers)
    ? parsed.mcpServers
    : isRecordObject(parsed.servers)
      ? parsed.servers
      : null;

  const rawEntries: Array<[string, Record<string, unknown>]> = [];
  if (container) {
    for (const [key, value] of Object.entries(container)) {
      if (!isRecordObject(value)) {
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
      const idError = validateServerId(result.stdioEntry.id);
      if (idError) {
        return {
          ok: false,
          kind: "validation",
          error: idError,
          stdioEntries,
          skippedStdioNames,
        };
      }
      stdioEntries.push(result.stdioEntry);
      skippedStdioNames.push(key);
      const envValues = isRecordObject(config.env)
        ? Object.entries(config.env).map(([envKey, envValue]) => ({
            key: envKey,
            value: typeof envValue === "string" ? envValue : undefined,
          }))
        : [];
      collectEnvWarnings(key, result.stdioEntry.envKeys, envValues, warnings);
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
      const idError = validateServerId(result.entry.id);
      if (idError) {
        return {
          ok: false,
          kind: "validation",
          error: idError,
          stdioEntries,
          skippedStdioNames,
        };
      }
      entries.push(result.entry);
      collectEntryWarnings(key, result.entry, warnings);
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
        warnings,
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

// ── 命令行粘贴解析（claude mcp add / npx / uvx / docker run 等） ─────────────

export type TokenizeResult =
  | { ok: true; tokens: string[] }
  | { ok: false; error: string };

/** 按 shell 规则切分一行命令：支持单/双引号与反斜杠转义。 */
export function tokenizeCommandLine(line: string): TokenizeResult {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\") {
        const next = line[i + 1];
        if (next !== undefined) {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = line[i + 1];
      if (next !== undefined) {
        current += next;
        i += 1;
        hasToken = true;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return { ok: false, error: "命令里的引号没有闭合。" };
  if (hasToken) tokens.push(current);
  return { ok: true, tokens };
}

const DIRECT_COMMAND_HEADS = new Set([
  "npx",
  "bunx",
  "uvx",
  "docker",
  "node",
  "python",
  "python3",
  "deno",
  "bun",
  "pnpm",
  "yarn",
]);

function looksLikeCommandLine(line: string): boolean {
  const tokenized = tokenizeCommandLine(line);
  if (!tokenized.ok || tokenized.tokens.length === 0) return false;
  const head = (tokenized.tokens[0] ?? "").toLowerCase();
  if (head === "claude") {
    return (
      (tokenized.tokens[1] ?? "").toLowerCase() === "mcp" &&
      ["add", "add-json"].includes((tokenized.tokens[2] ?? "").toLowerCase())
    );
  }
  if (head === "uv") {
    const sub = (tokenized.tokens[1] ?? "").toLowerCase();
    return sub === "tool" || sub === "run";
  }
  return DIRECT_COMMAND_HEADS.has(head);
}

function splitFlagToken(token: string): { flag: string; inline?: string } {
  const eq = token.indexOf("=");
  if (eq > 0) {
    return { flag: token.slice(0, eq), inline: token.slice(eq + 1) };
  }
  return { flag: token };
}

function parseHeaderArg(
  raw: string,
  headers: CustomHeaderDraft[],
): string | null {
  const colon = raw.indexOf(":");
  if (colon <= 0) {
    return `Header 参数「${raw}」必须是「名称: 值」格式。`;
  }
  const key = raw.slice(0, colon).trim();
  const value = raw.slice(colon + 1).trim();
  const keyError = validateCustomHeaderKey(key);
  if (keyError) return keyError;
  const valueError = validateCustomHeaderValue(key, value);
  if (valueError) return valueError;
  const lower = key.toLowerCase();
  const existing = headers.findIndex(
    (header) => header.key.toLowerCase() === lower,
  );
  if (existing >= 0) headers[existing] = { key, value };
  else headers.push({ key, value });
  if (headers.length > MAX_CUSTOM_HEADERS) {
    return `自定义加密 Header 数量不能超过 ${MAX_CUSTOM_HEADERS} 个。`;
  }
  return null;
}

function buildRemoteEntryFromParts(input: {
  sourceKey: string;
  title: string;
  url: string;
  transportRaw: string | null;
  headers: CustomHeaderDraft[];
  warnings: string[];
}): { entry?: ParsedMcpServerEntry; error?: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url);
  } catch {
    return {
      error: `配置项「${input.sourceKey}」的 URL 格式无效：${input.url}`,
    };
  }
  if (parsedUrl.protocol !== "https:") {
    return {
      error: `配置项「${input.sourceKey}」必须使用 https:// 远程地址。`,
    };
  }
  let token = "";
  const customHeaders: CustomHeaderDraft[] = [];
  for (const header of input.headers) {
    if (header.key.toLowerCase() === "authorization") {
      const bearerMatch = /^bearer\s+(.+)$/i.exec(header.value.trim());
      if (bearerMatch?.[1]) {
        token = bearerMatch[1].trim();
        continue;
      }
    }
    customHeaders.push(header);
  }
  const normalizedId =
    normalizeMcpServerId(input.sourceKey) ||
    normalizeMcpServerId(parsedUrl.hostname.split(".")[0] ?? "") ||
    "custom-mcp";
  const idError = validateServerId(normalizedId);
  if (idError) return { error: idError };
  const entry: ParsedMcpServerEntry = {
    sourceKey: input.sourceKey,
    id: normalizedId,
    title: input.title || normalizedId,
    url: input.url,
    transport: normalizeTransport(input.transportRaw, input.url),
    token,
    customHeaders,
  };
  collectEntryWarnings(input.sourceKey, entry, input.warnings);
  return { entry };
}

function parseClaudeMcpAdd(args: string[]): {
  entry?: ParsedMcpServerEntry;
  stdioEntry?: ParsedStdioServerEntry;
  warnings: string[];
  error?: string;
} {
  const warnings: string[] = [];
  let transportRaw: string | null = null;
  const headers: CustomHeaderDraft[] = [];
  const envKeys: string[] = [];
  const envValues: Array<{ key: string; value?: string }> = [];
  const positionals: string[] = [];
  let stopFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!stopFlags && arg === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && arg.startsWith("-")) {
      const { flag, inline } = splitFlagToken(arg);
      const takeValue = (): string | undefined => {
        if (inline !== undefined) return inline;
        const next = args[i + 1];
        if (next !== undefined) i += 1;
        return next;
      };
      switch (flag) {
        case "--transport":
        case "-t": {
          const value = takeValue();
          if (value === undefined) {
            return {
              warnings,
              error: "claude mcp add 的 --transport 缺少值。",
            };
          }
          transportRaw = value.toLowerCase();
          break;
        }
        case "--header":
        case "-H": {
          const value = takeValue();
          if (value === undefined) {
            return { warnings, error: "claude mcp add 的 --header 缺少值。" };
          }
          const headerError = parseHeaderArg(value, headers);
          if (headerError) return { warnings, error: headerError };
          break;
        }
        case "--env":
        case "-e": {
          const value = takeValue();
          if (value === undefined) {
            return { warnings, error: "claude mcp add 的 --env 缺少值。" };
          }
          const eq = value.indexOf("=");
          if (eq <= 0) {
            return {
              warnings,
              error: `--env 参数「${value}」必须是 KEY=VALUE 格式。`,
            };
          }
          const key = value.slice(0, eq).trim();
          envKeys.push(key);
          envValues.push({ key, value: value.slice(eq + 1) });
          break;
        }
        case "--scope":
        case "-s": {
          const value = takeValue();
          if (value === undefined) {
            return { warnings, error: "claude mcp add 的 --scope 缺少值。" };
          }
          break;
        }
        default:
          return {
            warnings,
            error: `不支持的 claude mcp add 选项：${flag}`,
          };
      }
      continue;
    }
    positionals.push(arg);
  }
  const name = positionals[0];
  const target = positionals[1];
  if (!name || !target) {
    return {
      warnings,
      error:
        "claude mcp add 需要服务器名称与目标地址或命令，例如：claude mcp add --transport http docs https://mcp.example.com/mcp",
    };
  }
  const rest = positionals.slice(2);
  const isRemote =
    transportRaw === "sse" ||
    transportRaw === "http" ||
    transportRaw === "streamable-http" ||
    transportRaw === "streamablehttp" ||
    /^https?:\/\//i.test(target);
  if (isRemote) {
    if (envKeys.length > 0) {
      warnings.push(
        `「${name}」是远程服务器，--env 环境变量不会随远程配置保存。`,
      );
    }
    const built = buildRemoteEntryFromParts({
      sourceKey: name,
      title: name,
      url: target,
      transportRaw,
      headers,
      warnings,
    });
    if (built.error) return { warnings, error: built.error };
    return { entry: built.entry, warnings };
  }
  const normalizedId = normalizeMcpServerId(name) || "custom-mcp";
  const idError = validateServerId(normalizedId);
  if (idError) return { warnings, error: idError };
  collectEnvWarnings(name, envKeys, envValues, warnings);
  return {
    stdioEntry: {
      sourceKey: name,
      id: normalizedId,
      title: name,
      command: target,
      args: rest,
      envKeys,
    },
    warnings,
  };
}

function parseClaudeMcpAddJson(args: string[]): {
  entry?: ParsedMcpServerEntry;
  stdioEntry?: ParsedStdioServerEntry;
  warnings: string[];
  error?: string;
} {
  const warnings: string[] = [];
  const name = args[0];
  const jsonText = args[1];
  if (!name || !jsonText) {
    return {
      warnings,
      error: "claude mcp add-json 需要服务器名称与 JSON 配置。",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return {
      warnings,
      error: `claude mcp add-json 的 JSON 语法错误：${error instanceof Error ? error.message : "无法解析"}`,
    };
  }
  if (!isRecordObject(parsed)) {
    return { warnings, error: "claude mcp add-json 的配置必须是 JSON 对象。" };
  }
  const result = parseSingleEntry(name, parsed);
  if (result.error) return { warnings, error: result.error };
  if (result.stdioEntry) {
    const idError = validateServerId(result.stdioEntry.id);
    if (idError) return { warnings, error: idError };
    const envValues = isRecordObject(parsed.env)
      ? Object.entries(parsed.env).map(([key, value]) => ({
          key,
          value: typeof value === "string" ? value : undefined,
        }))
      : [];
    collectEnvWarnings(name, result.stdioEntry.envKeys, envValues, warnings);
    return { stdioEntry: result.stdioEntry, warnings };
  }
  if (result.entry) {
    const idError = validateServerId(result.entry.id);
    if (idError) return { warnings, error: idError };
    collectEntryWarnings(name, result.entry, warnings);
    return { entry: result.entry, warnings };
  }
  return { warnings, error: "无法解析 claude mcp add-json 配置。" };
}

function packageToId(pkg: string): string {
  const withoutVersion = pkg.startsWith("@")
    ? pkg.replace(/@(?=[^/]*$)/, "")
    : pkg.replace(/@.*$/, "");
  return normalizeMcpServerId(withoutVersion);
}

const DOCKER_FLAGS_WITH_VALUE = new Set([
  "-e",
  "--env",
  "-v",
  "--volume",
  "-p",
  "--publish",
  "--name",
  "--network",
  "--platform",
  "--entrypoint",
  "-w",
  "--workdir",
  "-u",
  "--user",
  "-l",
  "--label",
  "--mount",
  "--cap-add",
  "--cap-drop",
  "--restart",
  "--memory",
  "--cpus",
  "--add-host",
  "--env-file",
  "--hostname",
  "-h",
]);

const PACKAGE_RUNNER_FLAGS_WITH_VALUE = new Set([
  "-p",
  "--package",
  "--from",
  "--with",
  "--python",
  "--index",
  "--extra-index-url",
  "--index-url",
  "--cache",
  "--registry",
  "--node-options",
]);

function deriveCommandId(tokens: readonly string[]): string {
  const head = (tokens[0] ?? "").toLowerCase();
  const rest = tokens.slice(1);
  if (head === "docker") {
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i] ?? "";
      if (token === "--name") {
        const name = rest[i + 1];
        if (name) return normalizeMcpServerId(name);
      }
      if (token.startsWith("--name=")) {
        return normalizeMcpServerId(token.slice("--name=".length));
      }
    }
    let skipNext = false;
    let seenRun = false;
    for (const token of rest) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (!seenRun) {
        if (token.toLowerCase() === "run") seenRun = true;
        continue;
      }
      if (token.startsWith("-")) {
        if (DOCKER_FLAGS_WITH_VALUE.has(token)) skipNext = true;
        continue;
      }
      const image = token.split("/").pop() ?? token;
      return normalizeMcpServerId(image.replace(/:[^:]*$/, ""));
    }
    return "docker-mcp";
  }
  if (
    head === "npx" ||
    head === "bunx" ||
    head === "uvx" ||
    head === "pnpm" ||
    head === "yarn" ||
    head === "uv"
  ) {
    let skipNext = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i] ?? "";
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (token.startsWith("-")) {
        if (PACKAGE_RUNNER_FLAGS_WITH_VALUE.has(token)) skipNext = true;
        continue;
      }
      if (head === "uv" && (token === "tool" || token === "run")) continue;
      if (head === "pnpm" || head === "yarn") {
        if (token === "dlx") continue;
      }
      if (token.startsWith("@") && token.includes("/")) {
        return packageToId(token);
      }
      if (head === "uvx" || head === "npx" || head === "bunx") {
        return packageToId(token);
      }
      return packageToId(token);
    }
    return `${head}-mcp`;
  }
  if (
    head === "node" ||
    head === "python" ||
    head === "python3" ||
    head === "bun" ||
    head === "deno"
  ) {
    for (const token of rest) {
      if (token.startsWith("-")) continue;
      const base = token.split(/[\\/]/).pop() ?? token;
      return normalizeMcpServerId(base.replace(/\.[A-Za-z0-9]+$/, ""));
    }
    return `${head}-mcp`;
  }
  return normalizeMcpServerId(head) || "custom-mcp";
}

function parseStdioCommand(tokens: string[]): {
  stdioEntry?: ParsedStdioServerEntry;
  warnings: string[];
  error?: string;
} {
  const warnings: string[] = [];
  const command = tokens[0] ?? "";
  const args = tokens.slice(1);
  const envKeys: string[] = [];
  const envValues: Array<{ key: string; value?: string }> = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "-e" || token === "--env") {
      const value = tokens[i + 1];
      if (value !== undefined) {
        i += 1;
        const eq = value.indexOf("=");
        if (eq > 0) {
          const key = value.slice(0, eq).trim();
          envKeys.push(key);
          envValues.push({ key, value: value.slice(eq + 1) });
        } else if (value.trim()) {
          envKeys.push(value.trim());
          envValues.push({ key: value.trim() });
        }
      }
      continue;
    }
    if (token.startsWith("--env=")) {
      const value = token.slice("--env=".length);
      const eq = value.indexOf("=");
      if (eq > 0) {
        const key = value.slice(0, eq).trim();
        envKeys.push(key);
        envValues.push({ key, value: value.slice(eq + 1) });
      } else if (value.trim()) {
        envKeys.push(value.trim());
        envValues.push({ key: value.trim() });
      }
    }
  }
  let id = deriveCommandId(tokens);
  if (id.length < 2) id = `mcp-${id || "server"}`;
  const idError = validateServerId(id);
  if (idError) return { warnings, error: idError };
  collectEnvWarnings(id, envKeys, envValues, warnings);
  return {
    stdioEntry: {
      sourceKey: id,
      id,
      title: id,
      command,
      args,
      envKeys,
    },
    warnings,
  };
}

function parseCommandLine(line: string): {
  entry?: ParsedMcpServerEntry;
  stdioEntry?: ParsedStdioServerEntry;
  warnings: string[];
  error?: string;
} {
  const tokenized = tokenizeCommandLine(line);
  if (!tokenized.ok) return { warnings: [], error: tokenized.error };
  const tokens = tokenized.tokens;
  if (tokens.length === 0) return { warnings: [], error: "空命令。" };
  const head = (tokens[0] ?? "").toLowerCase();
  if (head === "claude") {
    const group = (tokens[1] ?? "").toLowerCase();
    const action = (tokens[2] ?? "").toLowerCase();
    if (group !== "mcp") {
      return {
        warnings: [],
        error: "仅支持 claude mcp add / claude mcp add-json 命令。",
      };
    }
    if (action === "add") return parseClaudeMcpAdd(tokens.slice(3));
    if (action === "add-json") return parseClaudeMcpAddJson(tokens.slice(3));
    return {
      warnings: [],
      error: "仅支持 claude mcp add / claude mcp add-json 命令。",
    };
  }
  if (head === "uv") {
    const sub = (tokens[1] ?? "").toLowerCase();
    if (sub !== "tool" && sub !== "run") {
      return {
        warnings: [],
        error: "uv 命令仅支持 uvx / uv tool run / uv run。",
      };
    }
  } else if (!DIRECT_COMMAND_HEADS.has(head)) {
    return {
      warnings: [],
      error: `无法识别的命令「${tokens[0] ?? ""}」：支持 claude mcp add、npx、uvx、docker run 等。`,
    };
  }
  return parseStdioCommand(tokens);
}

function splitCommandLines(raw: string): string[] {
  const physical = raw.replace(/\r\n/g, "\n").split("\n");
  const merged: string[] = [];
  let buffer = "";
  for (const line of physical) {
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.endsWith("\\")) {
      buffer += `${trimmedEnd.slice(0, -1)} `;
      continue;
    }
    merged.push(`${buffer}${line}`);
    buffer = "";
  }
  if (buffer.trim()) merged.push(buffer);
  return merged
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function parseMcpCommandPaste(raw: string): McpJsonParseResult | null {
  const lines = splitCommandLines(raw);
  if (lines.length === 0) return null;
  if (!lines.some((line) => looksLikeCommandLine(line))) return null;

  const entries: ParsedMcpServerEntry[] = [];
  const stdioEntries: ParsedStdioServerEntry[] = [];
  const skippedStdioNames: string[] = [];
  const warnings: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const result = parseCommandLine(line);
    if (result.error) {
      return {
        ok: false,
        kind: "validation",
        error: `第 ${index + 1} 行命令无法解析：${result.error}`,
        stdioEntries,
        skippedStdioNames,
      };
    }
    warnings.push(...result.warnings);
    if (result.entry) entries.push(result.entry);
    if (result.stdioEntry) {
      stdioEntries.push(result.stdioEntry);
      skippedStdioNames.push(result.stdioEntry.sourceKey);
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
        warnings,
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
