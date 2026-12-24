#!/usr/bin/env bun
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  EXTERNAL_API_BASE_PATH,
  EXTERNAL_API_SCOPES,
  type ExternalApiConversationListResponse,
  type ExternalApiConversationResponse,
  type ExternalApiMeResponse,
  type ExternalApiSendMessageResponse,
} from "../shared/external-api";

export type CliConfig = {
  url: string;
  token: string;
};

export type CliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  configPath?: string;
};

export class CliError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

const VALUE_FLAGS = new Set([
  "--url",
  "--token",
  "--limit",
  "--agent",
  "--thread",
  "--command",
  "--cursor",
  "--message",
  "--message-id",
]);
const BOOLEAN_FLAGS = new Set([
  "--json",
  "--include-archived",
  "--help",
  "-h",
  "--version",
  "-v",
]);

function cliVersion(): string {
  try {
    const raw = readFileSync(
      join(import.meta.dir, "..", "package.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function defaultIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    fetch: globalThis.fetch.bind(globalThis),
    env: process.env,
  };
}

export function resolveConfigPath(io: CliIo): string {
  return (
    io.configPath ??
    io.env.CHISABOT_CLI_CONFIG ??
    join(homedir(), ".config", "chisabot", "cli.json")
  );
}

export function loadCliConfig(io: CliIo): CliConfig | null {
  const path = resolveConfigPath(io);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      url?: unknown;
      token?: unknown;
    };
    if (typeof parsed.url !== "string" || typeof parsed.token !== "string") {
      return null;
    }
    return { url: parsed.url, token: parsed.token };
  } catch {
    return null;
  }
}

export function saveCliConfig(io: CliIo, config: CliConfig): void {
  const path = resolveConfigPath(io);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function deleteCliConfig(io: CliIo): boolean {
  const path = resolveConfigPath(io);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new CliError("A server URL is required.");
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CliError(`Invalid server URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("The server URL must use http:// or https://.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function maskToken(token: string): string {
  const match = /^(cbt_[0-9a-f]{8})_/.exec(token);
  if (match?.[1]) return `${match[1]}…`;
  if (token.length <= 8) return "…";
  return `${token.slice(0, 4)}…${token.slice(-2)}`;
}

function parseArgs(argv: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      const at = arg.indexOf("=");
      flags[arg.slice(0, at)] = arg.slice(at + 1);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new CliError(`${arg} requires a value.`);
      }
      flags[arg] = value;
      i += 1;
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      flags[arg] = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function flagString(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function flagBool(
  flags: Record<string, string | boolean>,
  name: string,
): boolean {
  return flags[name] === true;
}

function requireConfig(
  io: CliIo,
  flags: Record<string, string | boolean>,
): CliConfig {
  const stored = loadCliConfig(io);
  const url = flagString(flags, "--url") ?? stored?.url;
  const token =
    flagString(flags, "--token") ?? io.env.CHISABOT_API_TOKEN ?? stored?.token;
  if (!url) {
    throw new CliError(
      "No server URL configured. Run `chisabot login --url <url> --token <token>`.",
    );
  }
  if (!token) {
    throw new CliError(
      "No API token configured. Run `chisabot login --url <url> --token <token>`.",
    );
  }
  return { url: normalizeBaseUrl(url), token };
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorFromBody(response: Response, body: unknown): CliError {
  if (body && typeof body === "object") {
    const record = body as { error?: unknown; code?: unknown };
    const message =
      typeof record.error === "string"
        ? record.error
        : `Request failed with HTTP ${response.status}.`;
    return new CliError(
      message,
      response.status,
      typeof record.code === "string" ? record.code : undefined,
    );
  }
  return new CliError(
    typeof body === "string" && body.trim()
      ? body.trim()
      : `Request failed with HTTP ${response.status}.`,
    response.status,
  );
}

async function apiRequest(
  io: CliIo,
  config: CliConfig,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    accept?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    Accept: options.accept ?? "application/json",
    "User-Agent": `chisabot-cli/${cliVersion()}`,
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return io.fetch(`${config.url}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
}

async function apiJson<T>(
  io: CliIo,
  config: CliConfig,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const response = await apiRequest(io, config, path, options);
  const body = await readJsonBody(response);
  if (!response.ok) throw errorFromBody(response, body);
  return body as T;
}

function line(io: CliIo, text = ""): void {
  io.stdout(`${text}\n`);
}

function printJson(io: CliIo, value: unknown): void {
  line(io, JSON.stringify(value, null, 2));
}

function usage(): string {
  return `chisabot CLI ${cliVersion()}

Usage:
  chisabot login --url <url> --token <token>
  chisabot logout
  chisabot token show | set <token> | clear
  chisabot doctor [--url <url>] [--token <token>]
  chisabot bots list [--json]
  chisabot conversations list [--limit N] [--agent ID] [--include-archived] [--json]
  chisabot conversations get <threadId> [--limit N] [--json]
  chisabot chat send --agent <botId> [--thread <threadId>] [--json] <message...>
  chisabot events tail --thread <threadId> [--command <commandId>] [--json]
  chisabot --version | --help

Environment:
  CHISABOT_CLI_CONFIG   Config file path (default ~/.config/chisabot/cli.json)
  CHISABOT_API_TOKEN    Token override for login/doctor/commands
  CHISABOT_URL          Server URL override for login/doctor

Tokens are created in Settings → 外部 API (or POST /api/settings/api-tokens with a signed-in session).
The external API must be enabled on the server with CHISABOT_EXTERNAL_API=1.
`;
}

async function cmdLogin(
  io: CliIo,
  flags: Record<string, string | boolean>,
): Promise<number> {
  const stored = loadCliConfig(io);
  const rawUrl =
    flagString(flags, "--url") ?? io.env.CHISABOT_URL ?? stored?.url;
  const token =
    flagString(flags, "--token") ?? io.env.CHISABOT_API_TOKEN ?? stored?.token;
  if (!rawUrl) throw new CliError("login requires --url <url>.");
  if (!token) throw new CliError("login requires --token <token>.");
  const config: CliConfig = { url: normalizeBaseUrl(rawUrl), token };
  const me = await apiJson<ExternalApiMeResponse>(
    io,
    config,
    `${EXTERNAL_API_BASE_PATH}/me`,
  );
  saveCliConfig(io, config);
  line(io, `Logged in to ${config.url} as ${me.user.email} (${me.user.role}).`);
  line(
    io,
    `Token ${me.token.prefix}… scopes: ${me.token.scopes.join(", ") || "(none)"}`,
  );
  return 0;
}

async function cmdToken(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const action = positional[0] ?? "show";
  if (action === "clear") {
    const removed = deleteCliConfig(io);
    line(io, removed ? "Stored token cleared." : "No stored token.");
    return 0;
  }
  if (action === "set") {
    const token = positional[1] ?? flagString(flags, "--token");
    if (!token) throw new CliError("token set requires a token argument.");
    const stored = loadCliConfig(io);
    const rawUrl = flagString(flags, "--url") ?? stored?.url;
    if (!rawUrl) {
      throw new CliError("token set requires a stored login or --url <url>.");
    }
    const config: CliConfig = { url: normalizeBaseUrl(rawUrl), token };
    const me = await apiJson<ExternalApiMeResponse>(
      io,
      config,
      `${EXTERNAL_API_BASE_PATH}/me`,
    );
    saveCliConfig(io, config);
    line(io, `Token updated for ${config.url} (${me.token.prefix}…).`);
    return 0;
  }
  if (action !== "show") {
    throw new CliError(`Unknown token action: ${action}`);
  }
  const config = requireConfig(io, flags);
  const me = await apiJson<ExternalApiMeResponse>(
    io,
    config,
    `${EXTERNAL_API_BASE_PATH}/me`,
  );
  if (flagBool(flags, "--json")) {
    printJson(io, me);
    return 0;
  }
  line(io, `Server: ${config.url}`);
  line(io, `User: ${me.user.email} (${me.user.role})`);
  line(
    io,
    `Token: ${me.token.name} · ${me.token.prefix}… · ${me.token.status}`,
  );
  line(io, `Scopes: ${me.token.scopes.join(", ") || "(none)"}`);
  line(io, `Expires: ${me.token.expiresAt ?? "never"}`);
  line(io, `Last used: ${me.token.lastUsedAt ?? "never"}`);
  line(io, `REST: ${config.url}${me.endpoints.rest}`);
  line(io, `MCP:  ${config.url}${me.endpoints.mcp}`);
  return 0;
}

async function cmdDoctor(
  io: CliIo,
  flags: Record<string, string | boolean>,
): Promise<number> {
  let failures = 0;
  const report = (status: "ok" | "warn" | "fail", message: string) => {
    if (status === "fail") failures += 1;
    line(io, `${status.padEnd(4)} ${message}`);
  };
  let config: CliConfig | null = null;
  try {
    config = requireConfig(io, flags);
    report("ok", `config: ${config.url} (token ${maskToken(config.token)})`);
  } catch (error) {
    report(
      "fail",
      `config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!config) return 1;

  try {
    const response = await io.fetch(`${config.url}/health`, {
      headers: { Accept: "application/json" },
    });
    if (response.ok) {
      report("ok", `server health: HTTP ${response.status}`);
    } else {
      report("warn", `server health: HTTP ${response.status}`);
    }
  } catch (error) {
    report(
      "fail",
      `server health: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let me: ExternalApiMeResponse | null = null;
  try {
    me = await apiJson<ExternalApiMeResponse>(
      io,
      config,
      `${EXTERNAL_API_BASE_PATH}/me`,
    );
    report(
      "ok",
      `external API: reachable as ${me.user.email} (${me.user.role})`,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const hint =
      error instanceof CliError && error.code === "external_api_disabled"
        ? " — set CHISABOT_EXTERNAL_API=1 on the server"
        : "";
    report("fail", `external API: ${detail}${hint}`);
  }

  if (me) {
    const missing = EXTERNAL_API_SCOPES.filter(
      (scope) => !me.token.scopes.includes(scope),
    );
    if (missing.length === 0) {
      report("ok", `token scopes: all (${EXTERNAL_API_SCOPES.join(", ")})`);
    } else {
      report("warn", `token scopes: missing ${missing.join(", ")}`);
    }
    report("ok", `MCP endpoint: ${config.url}${me.endpoints.mcp}`);
  }
  return failures > 0 ? 1 : 0;
}

async function cmdBots(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (positional[0] !== "list") {
    throw new CliError("Usage: chisabot bots list [--json]");
  }
  const config = requireConfig(io, flags);
  const data = await apiJson<{
    bots: Array<{ id: string; name: string; title: string }>;
  }>(io, config, `${EXTERNAL_API_BASE_PATH}/bots`);
  if (flagBool(flags, "--json")) {
    printJson(io, data);
    return 0;
  }
  if (data.bots.length === 0) {
    line(io, "No bots available.");
    return 0;
  }
  for (const bot of data.bots) {
    line(io, `${bot.id}\t${bot.name}\t${bot.title}`);
  }
  return 0;
}

async function cmdConversations(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const action = positional[0];
  const config = requireConfig(io, flags);
  if (action === "list") {
    const params = new URLSearchParams();
    const limit = flagString(flags, "--limit");
    if (limit) params.set("limit", limit);
    const agent = flagString(flags, "--agent");
    if (agent) params.set("agentId", agent);
    const cursor = flagString(flags, "--cursor");
    if (cursor) params.set("cursor", cursor);
    if (flagBool(flags, "--include-archived")) {
      params.set("includeArchived", "true");
    }
    const query = params.toString();
    const data = await apiJson<ExternalApiConversationListResponse>(
      io,
      config,
      `${EXTERNAL_API_BASE_PATH}/conversations${query ? `?${query}` : ""}`,
    );
    if (flagBool(flags, "--json")) {
      printJson(io, data);
      return 0;
    }
    if (data.conversations.length === 0) {
      line(io, "No conversations.");
    } else {
      for (const conversation of data.conversations) {
        line(
          io,
          `${conversation.id}\t${conversation.agentId}\t${conversation.updatedAt}\t${conversation.name ?? ""}`,
        );
      }
    }
    if (data.nextCursor) line(io, `nextCursor: ${data.nextCursor}`);
    return 0;
  }
  if (action === "get") {
    const threadId = positional[1];
    if (!threadId) {
      throw new CliError("Usage: chisabot conversations get <threadId>");
    }
    const limit = flagString(flags, "--limit");
    const query = limit ? `?limit=${encodeURIComponent(limit)}` : "";
    const data = await apiJson<ExternalApiConversationResponse>(
      io,
      config,
      `${EXTERNAL_API_BASE_PATH}/conversations/${encodeURIComponent(threadId)}${query}`,
    );
    if (flagBool(flags, "--json")) {
      printJson(io, data);
      return 0;
    }
    line(
      io,
      `${data.conversation.id} · bot ${data.conversation.agentId} · ${data.messages.length} messages`,
    );
    for (const message of data.messages) {
      const record =
        message && typeof message === "object"
          ? (message as { role?: unknown; content?: unknown })
          : {};
      const role = typeof record.role === "string" ? record.role : "?";
      const content =
        typeof record.content === "string"
          ? record.content
          : JSON.stringify(record.content ?? "");
      line(io, `${role}: ${content.slice(0, 200)}`);
    }
    return 0;
  }
  throw new CliError("Usage: chisabot conversations list|get ...");
}

async function cmdChat(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (positional[0] !== "send") {
    throw new CliError(
      "Usage: chisabot chat send --agent <botId> [--thread <threadId>] <message...>",
    );
  }
  const config = requireConfig(io, flags);
  const text =
    flagString(flags, "--message") ?? positional.slice(1).join(" ").trim();
  if (!text) {
    throw new CliError("chat send requires a message.");
  }
  const agentId = flagString(flags, "--agent");
  let threadId = flagString(flags, "--thread");
  if (!threadId) {
    if (!agentId) {
      throw new CliError(
        "chat send requires --agent <botId> when --thread is omitted.",
      );
    }
    const created = await apiJson<{
      conversation: { id: string };
    }>(io, config, `${EXTERNAL_API_BASE_PATH}/conversations`, {
      method: "POST",
      body: { agentId },
    });
    threadId = created.conversation.id;
  }
  const messageId = flagString(flags, "--message-id");
  const receipt = await apiJson<ExternalApiSendMessageResponse>(
    io,
    config,
    `${EXTERNAL_API_BASE_PATH}/conversations/${encodeURIComponent(threadId)}/messages`,
    {
      method: "POST",
      body: {
        text,
        ...(agentId ? { agentId } : {}),
        ...(messageId ? { messageId } : {}),
      },
    },
  );
  if (flagBool(flags, "--json")) {
    printJson(io, receipt);
    return 0;
  }
  line(
    io,
    `accepted thread=${receipt.threadId} command=${receipt.commandId} run=${receipt.runId}`,
  );
  return 0;
}

type SseEvent = { id?: string; data: string };

async function readSse(
  response: Response,
  onEvent: (event: SseEvent) => boolean | undefined,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let stopped = false;
  const flushBlock = (block: string): boolean => {
    const dataLines: string[] = [];
    let id: string | undefined;
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).replace(/^ /, ""));
      } else if (rawLine.startsWith("id:")) {
        id = rawLine.slice(3).trim();
      }
    }
    if (dataLines.length === 0) return false;
    const result = onEvent({
      ...(id ? { id } : {}),
      data: dataLines.join("\n"),
    });
    return result === true;
  };
  while (!stopped) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (flushBlock(block)) {
        stopped = true;
        break;
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
  if (!stopped && buffer.trim()) flushBlock(buffer);
  if (stopped) await reader.cancel().catch(() => undefined);
}

async function cmdEvents(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (positional[0] !== "tail") {
    throw new CliError(
      "Usage: chisabot events tail --thread <threadId> [--command <commandId>] [--json]",
    );
  }
  const config = requireConfig(io, flags);
  const threadId = flagString(flags, "--thread");
  if (!threadId)
    throw new CliError("events tail requires --thread <threadId>.");
  const params = new URLSearchParams();
  const commandId = flagString(flags, "--command");
  if (commandId) params.set("commandId", commandId);
  const query = params.toString();
  const response = await apiRequest(
    io,
    config,
    `${EXTERNAL_API_BASE_PATH}/conversations/${encodeURIComponent(threadId)}/events${query ? `?${query}` : ""}`,
    { accept: "text/event-stream" },
  );
  if (!response.ok) {
    const body = await readJsonBody(response);
    throw errorFromBody(response, body);
  }
  const json = flagBool(flags, "--json");
  let wroteText = false;
  await readSse(response, (event) => {
    let parsed: unknown = event.data;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      /* keep raw text */
    }
    if (json) {
      line(io, JSON.stringify(parsed));
    } else if (parsed && typeof parsed === "object") {
      const record = parsed as {
        type?: unknown;
        delta?: unknown;
        message?: unknown;
      };
      if (
        record.type === "TEXT_MESSAGE_CONTENT" &&
        typeof record.delta === "string"
      ) {
        io.stdout(record.delta);
        wroteText = true;
      } else if (record.type === "RUN_ERROR") {
        if (wroteText) {
          io.stdout("\n");
          wroteText = false;
        }
        line(io, `error: ${String(record.message ?? "run failed")}`);
      } else if (record.type === "RUN_FINISHED") {
        if (wroteText) {
          io.stdout("\n");
          wroteText = false;
        }
        line(io, "finished");
      }
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      ((parsed as { type?: unknown }).type === "RUN_FINISHED" ||
        (parsed as { type?: unknown }).type === "RUN_ERROR")
    ) {
      return true;
    }
    return false;
  });
  if (wroteText) io.stdout("\n");
  return 0;
}

export async function runCli(
  argv: string[],
  io: CliIo = defaultIo(),
): Promise<number> {
  try {
    const { positional, flags } = parseArgs(argv);
    if (
      flagBool(flags, "--help") ||
      flagBool(flags, "-h") ||
      positional[0] === "help"
    ) {
      io.stdout(usage());
      return 0;
    }
    if (
      flagBool(flags, "--version") ||
      flagBool(flags, "-v") ||
      positional[0] === "version"
    ) {
      line(io, `chisabot-cli ${cliVersion()}`);
      return 0;
    }
    const command = positional[0];
    if (!command) {
      io.stdout(usage());
      return 2;
    }
    switch (command) {
      case "login":
        return await cmdLogin(io, flags);
      case "logout": {
        const removed = deleteCliConfig(io);
        line(io, removed ? "Logged out." : "No stored login.");
        return 0;
      }
      case "token":
        return await cmdToken(io, positional.slice(1), flags);
      case "doctor":
        return await cmdDoctor(io, flags);
      case "bots":
        return await cmdBots(io, positional.slice(1), flags);
      case "conversations":
        return await cmdConversations(io, positional.slice(1), flags);
      case "chat":
        return await cmdChat(io, positional.slice(1), flags);
      case "events":
        return await cmdEvents(io, positional.slice(1), flags);
      default:
        io.stderr(`Unknown command: ${command}\n\n${usage()}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(
        `error: ${error.message}${error.code ? ` (${error.code})` : ""}\n`,
      );
      return 1;
    }
    io.stderr(
      `error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
