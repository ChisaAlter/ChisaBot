import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  type ChannelShareSecretFinding,
  type ChannelShareSummaryResponse,
  type ChannelShareView,
  SHARE_SLUG,
  type ShareExpiryOption,
  sharePath,
  type TranscriptExportJson,
  type TranscriptMessage,
  type TranscriptToolCallSummary,
} from "../../../shared/channel-export";
import { readMessageCreatedAt } from "../../../shared/message-timestamp";
import { isRecordObject } from "../../../shared/record-guards";
import type { AgentActor } from "../agents/profile-types";
import type { Database } from "../db/client";
import { ensureChannelSharesTable } from "../db/ensure-runtime-tables";
import { messageTimestampsFor } from "../message-timestamps";
import { composePage, notFoundPage } from "../pages/template";
import { isSearchableMessageRole } from "./search";

/**
 * 1:1 机器人对话服务端完整导出与只读快照链接（/s/<16位slug>/）。
 *
 * 安全设计：
 * - 严格校验频道归属，且快照在创建时冻结为不可变 JSON，后续新消息不会渗漏到已有链接；
 * - 公开快照响应带 `Content-Security-Policy: sandbox`（无 allow-same-origin、无 allow-scripts），
 *   `connect-src 'none'`、`form-action 'none'`，读不到 ChisaBot Cookie，也不会发起任何后台请求；
 * - 默认过滤 `system` / `tool` / `reasoning` / `activity` 内部负载，仅保留可见 `user` / `assistant` 消息，
 *   并剥离 `⟦chisabot:...⟧` 内部前缀。
 */

export class ChannelExportError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 503 = 400,
  ) {
    super(message);
    this.name = "ChannelExportError";
  }
}

export const SNAPSHOT_CSP = [
  "sandbox allow-popups allow-popups-to-escape-sandbox",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: https:",
  "font-src data: https:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

export function snapshotHeaders(type: string): Record<string, string> {
  return {
    "content-type": type,
    "content-security-policy": SNAPSHOT_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    "permissions-policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=()",
    "cache-control": "no-store",
  };
}

export function newShareSlug(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(32);
  let out = "";
  for (const b of bytes) {
    if (b >= 252) continue; // 252 = 36 * 7: avoid modulo bias
    out += alphabet[b % 36];
    if (out.length === 16) return out;
  }
  return newShareSlug();
}

const ensuredDatabases = new WeakMap<object, Promise<void>>();

async function ensureSharesTable(database: Database): Promise<void> {
  let pending = ensuredDatabases.get(database);
  if (!pending) {
    pending = ensureChannelSharesTable(database.$client).catch((error) => {
      ensuredDatabases.delete(database);
      throw error;
    });
    ensuredDatabases.set(database, pending);
  }
  await pending;
}

function stripChisabotPrefix(body: string): string {
  return body.startsWith("⟦chisabot:") ? body.replace(/^⟦[^⟧]*⟧\n?/, "") : body;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecordObject(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "image" || part.type === "image_url") {
      parts.push("[图片]");
    } else if (part.type === "binary" || part.type === "file") {
      const filename =
        typeof part.filename === "string" && part.filename.trim()
          ? part.filename.trim()
          : "附件";
      parts.push(`[${filename}]`);
    }
  }
  return parts.join("\n");
}

function extractToolCallSummaries(
  message: Record<string, unknown>,
): TranscriptToolCallSummary[] {
  const rawCalls = message.toolCalls ?? message.tool_calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return [];
  const out: TranscriptToolCallSummary[] = [];
  for (const call of rawCalls) {
    if (!isRecordObject(call)) continue;
    let name: string | null = null;
    if (typeof call.name === "string" && call.name.trim()) {
      name = call.name.trim();
    } else if (
      isRecordObject(call.function) &&
      typeof call.function.name === "string" &&
      call.function.name.trim()
    ) {
      name = call.function.name.trim();
    }
    if (name) out.push({ name });
  }
  return out;
}

function parseStoredMessages(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

type ChannelMetaRow = {
  name: string;
  summary: string | null;
  bot_name: string | null;
};

type ThreadMessagesRow = {
  messages: unknown;
};

export type ExportableChannelRef = {
  id: string;
  name: string;
  agentIds: string[];
  threadId: string;
};

type GroupMessageRow = {
  id: string;
  owner_user_id: string;
  agent_id: string | null;
  text: string;
  created_at: Date | string;
  agent_name: string | null;
  user_name: string | null;
  user_email: string | null;
};

type GroupChannelMetaRow = {
  name: string;
  summary: string | null;
};

async function loadGroupChannelTranscript(
  database: Database,
  actor: AgentActor,
  channel: ExportableChannelRef,
  options: {
    includeTimestamps: boolean;
    includeToolSummaries: boolean;
  },
): Promise<TranscriptExportJson> {
  const { includeTimestamps, includeToolSummaries } = options;

  const [metaRows, groupRows] = await Promise.all([
    database.$client.unsafe<GroupChannelMetaRow[]>(
      `SELECT name, summary
       FROM channels
       WHERE id = $1
       LIMIT 1`,
      [channel.id],
    ),
    database.$client.unsafe<GroupMessageRow[]>(
      `SELECT
         gm.id,
         gm.owner_user_id,
         gm.agent_id,
         gm.text,
         gm.created_at,
         a.name AS agent_name,
         u.name AS user_name,
         u.email AS user_email
       FROM group_messages gm
       LEFT JOIN agents a ON a.id = gm.agent_id
       LEFT JOIN users u ON u.id = gm.owner_user_id
       WHERE gm.channel_id = $1
         AND gm.status = 'completed'
       ORDER BY gm.created_at ASC, gm.id ASC`,
      [channel.id],
    ),
  ]);

  const meta = metaRows[0];
  const title =
    meta?.summary?.trim() ||
    meta?.name?.trim() ||
    channel.name.trim() ||
    "多 Bot 群聊";

  const messages: TranscriptMessage[] = [];
  for (const row of groupRows) {
    const cleaned = stripChisabotPrefix(row.text ?? "").trim();
    if (!cleaned) continue;

    const isAssistant = row.agent_id !== null;
    const speaker = isAssistant
      ? row.agent_name?.trim() || row.agent_id || "助手"
      : row.user_name?.trim() ||
        (row.owner_user_id === actor.id
          ? "你"
          : row.user_email?.trim() || "用户");
    const createdAt = includeTimestamps ? isoString(row.created_at) : null;

    messages.push({
      id: row.id,
      role: isAssistant ? "assistant" : "user",
      speaker,
      text: cleaned,
      createdAt,
    });
  }

  return {
    version: 1,
    channelId: channel.id,
    title,
    botName: null,
    exportedAt: new Date().toISOString(),
    messageCount: messages.length,
    includeTimestamps,
    includeToolSummaries,
    messages,
  };
}

export async function loadChannelTranscript(
  database: Database,
  actor: AgentActor,
  channel: ExportableChannelRef,
  options: {
    includeTimestamps?: boolean;
    includeToolSummaries?: boolean;
  } = {},
): Promise<TranscriptExportJson> {
  const includeTimestamps = options.includeTimestamps !== false;
  const includeToolSummaries = options.includeToolSummaries === true;

  if (channel.agentIds.length > 1) {
    return loadGroupChannelTranscript(database, actor, channel, {
      includeTimestamps,
      includeToolSummaries,
    });
  }

  const botId = channel.agentIds[0] ?? null;

  const [metaRows, threadRows] = await Promise.all([
    database.$client.unsafe<ChannelMetaRow[]>(
      `SELECT c.name, c.summary, a.name AS bot_name
       FROM channels c
       LEFT JOIN agents a ON a.id = $2
       WHERE c.id = $1
       LIMIT 1`,
      [channel.id, botId],
    ),
    database.$client.unsafe<ThreadMessagesRow[]>(
      `SELECT messages
       FROM chisabot_local_threads
       WHERE id = $1 AND owner_user_id = $2
       LIMIT 1`,
      [channel.threadId, actor.id],
    ),
  ]);

  const meta = metaRows[0];
  const botName = meta?.bot_name?.trim() || null;
  const title =
    meta?.summary?.trim() ||
    meta?.name?.trim() ||
    channel.name.trim() ||
    botName ||
    "机器人对话";

  const rawMessages = parseStoredMessages(threadRows[0]?.messages);
  const annotated =
    rawMessages.length > 0
      ? await messageTimestampsFor(database).annotateMessages(
          channel.threadId,
          rawMessages,
        )
      : [];

  const messages: TranscriptMessage[] = [];
  for (let i = 0; i < annotated.length; i += 1) {
    const raw = annotated[i];
    if (!isRecordObject(raw)) continue;
    if (!isSearchableMessageRole(raw.role)) continue;

    const rawText = extractMessageText(raw.content);
    const cleaned = stripChisabotPrefix(rawText).trim();
    const toolCalls =
      includeToolSummaries && raw.role === "assistant"
        ? extractToolCallSummaries(raw)
        : [];

    if (!cleaned && toolCalls.length === 0) continue;

    const id =
      typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `msg-${i}`;
    const createdAt = includeTimestamps
      ? (readMessageCreatedAt(raw) ?? null)
      : null;

    messages.push({
      id,
      role: raw.role,
      speaker: raw.role === "user" ? "你" : (botName ?? "助手"),
      text: cleaned,
      createdAt,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });
  }

  return {
    version: 1,
    channelId: channel.id,
    title,
    botName,
    exportedAt: new Date().toISOString(),
    messageCount: messages.length,
    includeTimestamps,
    includeToolSummaries,
    messages,
  };
}

/**
 * 格式化 1:1 机器人对话为 Markdown，与群聊 Markdown 规范（group-api.ts）保持一致。
 */
export function formatChannelTranscriptMarkdown(
  transcript: TranscriptExportJson,
): string {
  const title = transcript.title.trim() || "机器人对话";
  if (transcript.messages.length === 0) {
    return `# ${title}\n\n（暂无对话记录）`;
  }

  const blocks = transcript.messages.map((message) => {
    const timeSuffix =
      transcript.includeTimestamps && message.createdAt
        ? ` · ${message.createdAt}`
        : "";
    const bodyParts: string[] = [];
    if (message.text.trim()) bodyParts.push(message.text.trim());
    if (
      transcript.includeToolSummaries &&
      message.toolCalls &&
      message.toolCalls.length > 0
    ) {
      const names = message.toolCalls.map((item) => item.name).join("、");
      bodyParts.push(`> 工具调用：${names}`);
    }
    const body = bodyParts.join("\n\n") || "（暂无正文内容）";
    return `## ${message.speaker}${timeSuffix}\n\n${body}`;
  });

  return `# ${title}\n\n${blocks.join("\n\n---\n\n")}`;
}

export function buildExportFilename(
  title: string,
  format: "md" | "json",
): { ascii: string; utf8: string } {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const base = cleaned || "conversation";
  const asciiBase =
    base
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "conversation";
  return {
    ascii: `${asciiBase}.${format}`,
    utf8: `${base}.${format}`,
  };
}

type SecretPatternRule = {
  rule: string;
  label: string;
  pattern: RegExp;
};

const PLACEHOLDER_SECRET_RE =
  /^(?:(?:your|example|placeholder|changeme|change[_-]me|replace|dummy|sample|test)[_-]?[A-Za-z0-9_-]*|redacted|none|null|undefined|\*+|x+|\.+|<[^>]+>|\$\{[^}]+\}|\$[A-Z0-9_]+)$/i;

const SECRET_PATTERN_RULES: readonly SecretPatternRule[] = [
  {
    rule: "pem-private-key",
    label: "私钥块",
    pattern:
      /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+|ENCRYPTED\s+)?PRIVATE\s+KEY-----/g,
  },
  {
    rule: "api-key",
    label: "API 密钥",
    pattern:
      /\b(?:sk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/g,
  },
  {
    rule: "github-token",
    label: "GitHub 令牌",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    rule: "aws-access-key",
    label: "AWS 凭据",
    pattern: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  },
  {
    rule: "jwt-token",
    label: "JWT 令牌",
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    rule: "platform-token",
    label: "平台访问令牌",
    pattern: /\b(?:xox[baprs]-[A-Za-z0-9-]{12,}|apikey_[A-Za-z0-9_-]{20,})\b/g,
  },
  {
    rule: "auth-header",
    label: "认证头凭据",
    pattern:
      /\b(?:Authorization\s*[:=]\s*)?Bearer\s+([A-Za-z0-9._~+/-]{16,}=*)\b/gi,
  },
  {
    rule: "credential-assignment",
    label: "明文密钥赋值",
    pattern:
      /(?:^|[\s,{;"'(])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|webhook[_-]?secret|password|passwd)\s*[:=]\s*["']?([^\s"',;)}\]`]{8,})["']?/gi,
  },
];

/**
 * 轻量敏感信息扫描：仅返回命中类别与次数，不返回明文凭据。
 */
export function scanTranscriptSecrets(
  messages: readonly Pick<TranscriptMessage, "text">[],
): ChannelShareSecretFinding[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const message of messages) {
    if (!message.text) continue;
    for (const def of SECRET_PATTERN_RULES) {
      def.pattern.lastIndex = 0;
      let match = def.pattern.exec(message.text);
      while (match !== null) {
        const captured = match[1];
        const isPlaceholder =
          typeof captured === "string" &&
          (PLACEHOLDER_SECRET_RE.test(captured) || /^(.)\1{7,}$/.test(captured));
        if (!isPlaceholder) {
          const prev = counts.get(def.rule);
          if (prev) prev.count += 1;
          else counts.set(def.rule, { label: def.label, count: 1 });
        }
        match = def.pattern.exec(message.text);
      }
    }
  }
  return [...counts.entries()].map(([rule, info]) => ({
    rule,
    label: info.label,
    count: info.count,
  }));
}

type ShareRow = {
  id: string;
  slug: string;
  owner_user_id: string;
  channel_id: string;
  title: string;
  bot_name: string | null;
  message_count: number;
  snapshot_json?: TranscriptExportJson | string;
  created_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
};

function shareRowToView(row: ShareRow): ChannelShareView {
  return {
    id: row.id,
    slug: row.slug,
    path: sharePath(row.slug),
    title: row.title,
    messageCount: Number(row.message_count ?? 0),
    createdAt: isoString(row.created_at) ?? new Date().toISOString(),
    expiresAt: isoString(row.expires_at),
  };
}

function computeExpiresAt(option: ShareExpiryOption): Date | null {
  if (option === "never") return null;
  const days = option === "30d" ? 30 : 7;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

export function parseShareExpiryOption(
  raw: unknown,
): ShareExpiryOption | null {
  if (raw === undefined || raw === null || raw === "") return "7d";
  if (raw === "7d" || raw === "30d" || raw === "never") return raw;
  return null;
}

export async function listChannelShareSummary(
  database: Database,
  actor: AgentActor,
  channel: ExportableChannelRef,
): Promise<ChannelShareSummaryResponse> {
  await ensureSharesTable(database);
  const [transcript, rows] = await Promise.all([
    loadChannelTranscript(database, actor, channel, {
      includeTimestamps: true,
      includeToolSummaries: false,
    }),
    database.$client.unsafe<ShareRow[]>(
      `SELECT id, slug, owner_user_id, channel_id, title, bot_name, message_count, created_at, expires_at, revoked_at
       FROM chisabot_channel_shares
       WHERE owner_user_id = $1
         AND channel_id = $2
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       ORDER BY created_at DESC`,
      [actor.id, channel.id],
    ),
  ]);

  return {
    title: transcript.title,
    botName: transcript.botName,
    messageCount: transcript.messageCount,
    secretFindings: scanTranscriptSecrets(transcript.messages),
    shares: rows.map(shareRowToView),
  };
}

export async function createChannelShare(
  database: Database,
  actor: AgentActor,
  channel: ExportableChannelRef,
  expiresIn: ShareExpiryOption = "7d",
): Promise<ChannelShareView> {
  await ensureSharesTable(database);
  const transcript = await loadChannelTranscript(database, actor, channel, {
    includeTimestamps: true,
    includeToolSummaries: false,
  });
  if (transcript.messages.length === 0) {
    throw new ChannelExportError("当前会话还没有消息，无法创建只读链接。", 400);
  }

  const id = randomUUID();
  const slug = newShareSlug();
  const expiresAt = computeExpiresAt(expiresIn);

  const rows = await database.$client.unsafe<ShareRow[]>(
    `INSERT INTO chisabot_channel_shares (
       id, slug, owner_user_id, channel_id, title, bot_name, message_count, snapshot_json, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9)
     RETURNING id, slug, owner_user_id, channel_id, title, bot_name, message_count, created_at, expires_at, revoked_at`,
    [
      id,
      slug,
      actor.id,
      channel.id,
      transcript.title,
      transcript.botName,
      transcript.messageCount,
      JSON.stringify(transcript),
      expiresAt,
    ],
  );
  const inserted = rows[0];
  if (!inserted) {
    throw new ChannelExportError("创建只读链接失败，请重试。", 503);
  }
  return shareRowToView(inserted);
}

export async function revokeChannelShare(
  database: Database,
  actor: AgentActor,
  channelId: string,
  shareId: string,
): Promise<boolean> {
  await ensureSharesTable(database);
  const rows = await database.$client.unsafe<{ id: string }[]>(
    `UPDATE chisabot_channel_shares
     SET revoked_at = now()
     WHERE id = $1
       AND channel_id = $2
       AND owner_user_id = $3
       AND revoked_at IS NULL
     RETURNING id`,
    [shareId, channelId, actor.id],
  );
  return rows.length > 0;
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

function renderInlineMarkdown(raw: string): string {
  const escaped = escapeHtml(raw);
  // Inline code first so formatting inside code spans is untouched.
  const codeSpans: string[] = [];
  let text = escaped.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${inner}</code>`);
    return `@@CHISABOT_CODE_${idx}@@`;
  });
  // Safe links (http / https only).
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  // Bold
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Restore code spans
  text = text.replace(/@@CHISABOT_CODE_(\d+)@@/g, (_m, idx: string) => {
    return codeSpans[Number(idx)] ?? "";
  });
  return text;
}

function renderMarkdownBody(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  const segments = normalized.split(/(```[\s\S]*?```)/g);
  const htmlParts: string[] = [];

  for (const segment of segments) {
    if (!segment) continue;
    if (segment.startsWith("```") && segment.endsWith("```")) {
      const inner = segment.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, "");
      htmlParts.push(`<pre><code>${escapeHtml(inner)}</code></pre>`);
      continue;
    }

    const blocks = segment.split(/\n{2,}/);
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const lines = trimmed.split("\n");
      if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
        const items = lines
          .map((line) => line.replace(/^\s*[-*•]\s+/, ""))
          .map((line) => `<li>${renderInlineMarkdown(line)}</li>`)
          .join("");
        htmlParts.push(`<ul>${items}</ul>`);
      } else if (lines.every((line) => /^\s*\d+\.\s+/.test(line))) {
        const items = lines
          .map((line) => line.replace(/^\s*\d+\.\s+/, ""))
          .map((line) => `<li>${renderInlineMarkdown(line)}</li>`)
          .join("");
        htmlParts.push(`<ol>${items}</ol>`);
      } else {
        const joined = lines.map(renderInlineMarkdown).join("<br>");
        htmlParts.push(`<p>${joined}</p>`);
      }
    }
  }

  return htmlParts.join("\n") || "<p>（暂无正文内容）</p>";
}

function formatSnapshotDate(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm} UTC`;
}

const SNAPSHOT_EXTRA_CSS = `
.snap-header{padding:16px 4px 24px}
.snap-header h1{font-size:clamp(24px,4vw,32px);margin-bottom:8px}
.snap-thread{display:flex;flex-direction:column;gap:16px}
.snap-turn{display:flex;flex-direction:column;gap:6px}
.snap-turn.user{align-items:flex-end}
.snap-turn.assistant{align-items:flex-start}
.snap-meta{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--ink-3);padding:0 4px}
.snap-bubble{max-width:min(100%,680px);padding:16px 20px;border-radius:16px;background:var(--glass);border:1px solid var(--edge);box-shadow:var(--shadow);backdrop-filter:blur(20px)}
.snap-turn.user .snap-bubble{background:var(--accent-soft);border-color:rgba(47,116,240,.22);border-top-right-radius:6px}
.snap-turn.assistant .snap-bubble{border-top-left-radius:6px;width:100%}
.snap-bubble p:last-child,.snap-bubble ul:last-child,.snap-bubble ol:last-child,.snap-bubble pre:last-child{margin-bottom:0}
.snap-banner{font-size:13px;color:var(--ink-2);padding:12px 16px;border-radius:12px;background:var(--glass-2);border:1px solid var(--edge);margin-bottom:20px}
`;

export function renderSnapshotHtml(
  snapshot: TranscriptExportJson,
  meta: { createdAt: string; expiresAt: string | null },
): string {
  const title = snapshot.title.trim() || "机器人对话快照";
  const createdLabel = formatSnapshotDate(meta.createdAt);
  const expiryLabel = meta.expiresAt
    ? `有效期至 ${formatSnapshotDate(meta.expiresAt)}`
    : "永久有效";

  const turnsHtml = snapshot.messages
    .map((message) => {
      const roleClass = message.role === "user" ? "user" : "assistant";
      const timeHtml = message.createdAt
        ? `<span>${escapeHtml(formatSnapshotDate(message.createdAt))}</span>`
        : "";
      return `<article class="snap-turn ${roleClass}">
  <div class="snap-meta"><strong>${escapeHtml(message.speaker)}</strong>${timeHtml}</div>
  <div class="snap-bubble">${renderMarkdownBody(message.text)}</div>
</article>`;
    })
    .join("\n");

  const bodyHtml = `<main class="page">
  <header class="snap-header">
    <span class="eyebrow">ChisaBot 只读对话快照</span>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">
      ${snapshot.botName ? `<span class="chip">${escapeHtml(snapshot.botName)}</span>` : ""}
      <span class="chip">${snapshot.messageCount} 条消息</span>
      ${createdLabel ? `<span class="chip">创建于 ${escapeHtml(createdLabel)}</span>` : ""}
      <span class="chip">${escapeHtml(expiryLabel)}</span>
    </div>
  </header>
  <div class="snap-banner">此页面为只读快照，内容在创建时已冻结，不会同步后续新消息。</div>
  <section class="snap-thread" aria-label="对话记录">
    ${turnsHtml || '<div class="card center muted">暂无对话记录</div>'}
  </section>
</main>`;

  return composePage({
    title: `${title} · ChisaBot 只读快照`,
    description: `只读对话快照（${snapshot.messageCount} 条消息）`,
    html: bodyHtml,
    css: SNAPSHOT_EXTRA_CSS,
    footer: true,
  });
}

export async function getPublicSnapshotHtml(
  database: Database,
  slug: string,
): Promise<string | null> {
  if (!SHARE_SLUG.test(slug)) return null;
  await ensureSharesTable(database);
  const rows = await database.$client.unsafe<ShareRow[]>(
    `SELECT id, slug, owner_user_id, channel_id, title, bot_name, message_count, snapshot_json, created_at, expires_at, revoked_at
     FROM chisabot_channel_shares
     WHERE slug = $1
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     LIMIT 1`,
    [slug],
  );
  const row = rows[0];
  if (!row?.snapshot_json) return null;

  let snapshot: TranscriptExportJson;
  if (typeof row.snapshot_json === "string") {
    try {
      snapshot = JSON.parse(row.snapshot_json) as TranscriptExportJson;
    } catch {
      return null;
    }
  } else {
    snapshot = row.snapshot_json;
  }

  return renderSnapshotHtml(snapshot, {
    createdAt: isoString(row.created_at) ?? snapshot.exportedAt,
    expiresAt: isoString(row.expires_at),
  });
}

/** 公开只读快照路由：挂载在 /s，无需登录，严格沙箱隔离。 */
export function createPublicShareRoutes(database: Database) {
  const app = new Hono();
  const notFound = () =>
    new Response(notFoundPage(), {
      status: 404,
      headers: snapshotHeaders("text/html; charset=utf-8"),
    });

  app.on(["GET", "HEAD"], "/:slug{[a-z0-9]{16}}", (c) =>
    c.redirect(sharePath(c.req.param("slug")), 301),
  );

  app.on(["GET", "HEAD"], "/:slug{[a-z0-9]{16}}/", async (c) => {
    const html = await getPublicSnapshotHtml(database, c.req.param("slug"));
    if (html === null) return notFound();
    return new Response(c.req.method === "HEAD" ? null : html, {
      headers: snapshotHeaders("text/html; charset=utf-8"),
    });
  });

  app.all("*", () => notFound());
  return app;
}
