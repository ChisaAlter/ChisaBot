export type ToolState = "running" | "done" | "error";

export type AttachmentKind = "image" | "audio" | "video" | "file";

export type ChatAttachment = {
  id: string;
  kind: AttachmentKind;
  label: string;
  filename?: string;
  mimeType?: string;
  url?: string;
};

export type ChatMessage =
  | {
      kind: "user";
      id: string;
      role: string;
      text: string;
      mine: true;
      createdAt?: string;
      attachments?: ChatAttachment[];
      streaming?: boolean;
    }
  | {
      kind: "assistant";
      id: string;
      role: string;
      text: string;
      mine: false;
      createdAt?: string;
      stoppedNotice?: boolean;
      attachments?: ChatAttachment[];
      streaming?: boolean;
    }
  | {
      kind: "tool";
      id: string;
      callId: string;
      role: "tool";
      text: string;
      mine: false;
      toolName: string;
      toolState: ToolState;
      createdAt?: string;
    };

export type WireInputMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  metadata?: { createdAt: string };
};

/**
 * CB-150: server-written explanation prefix and fallback copy for a stopped turn that left no answer.
 */
export const STOPPED_EMPTY_REPLY_ID_PREFIX = "stopped-empty-reply:";
export const STOPPED_EMPTY_REPLY_TEXT =
  "抱歉，这一轮在形成完整回答前停止了，没有留下最终回答。已经完成的部分会保留；可以重试这一问题，或继续发新消息。";

export function isStoppedEmptyReplyId(id: string): boolean {
  return id.startsWith(STOPPED_EMPTY_REPLY_ID_PREFIX);
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * CB-160: read authoritative ISO-8601 `metadata.createdAt` aligned with `shared/message-timestamp.ts`.
 * Returns `undefined` when missing or malformed (never fabricates a fallback time).
 */
export function readMessageCreatedAt(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const metadata = value.metadata;
  if (!isPlainRecord(metadata)) return undefined;
  const createdAt = metadata.createdAt;
  if (
    typeof createdAt === "string" &&
    ISO_TIMESTAMP_RE.test(createdAt) &&
    Number.isFinite(Date.parse(createdAt))
  ) {
    return createdAt;
  }
  return undefined;
}

function truncateToolText(text: string): string {
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isPlainRecord(part)) return "";
      if (part.type !== undefined && part.type !== "text") return "";
      return typeof part.text === "string" ? part.text : "";
    })
    .filter((segment) => segment.length > 0)
    .join("\n");
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function classifyAttachmentKind(
  declaredType: string,
  mimeType?: string,
): AttachmentKind {
  const mime = mimeType?.toLowerCase();
  if (mime) {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("audio/")) return "audio";
    if (mime.startsWith("video/")) return "video";
    return "file";
  }
  const lowered = declaredType.toLowerCase();
  if (lowered === "image" || lowered === "image_url") return "image";
  if (lowered === "audio") return "audio";
  if (lowered === "video") return "video";
  return "file";
}

function attachmentLabel(kind: AttachmentKind, filename?: string): string {
  if (kind === "image") return filename ? `图片：${filename}` : "图片附件";
  if (kind === "audio") return filename ? `音频：${filename}` : "音频附件";
  if (kind === "video") return filename ? `视频：${filename}` : "视频附件";
  return filename ? `文件：${filename}` : "文件附件";
}

function readAttachmentUrl(part: Record<string, unknown>): {
  url?: string;
  mimeType?: string;
} {
  const source = isPlainRecord(part.source) ? part.source : undefined;
  const sourceType = nonEmptyString(source?.type);
  const sourceMime =
    nonEmptyString(source?.mimeType) ?? nonEmptyString(part.mimeType);
  if (sourceType === "url") {
    const value = nonEmptyString(source?.value);
    return {
      ...(value ? { url: value } : {}),
      ...(sourceMime ? { mimeType: sourceMime } : {}),
    };
  }
  const imageUrl = isPlainRecord(part.image_url)
    ? nonEmptyString(part.image_url.url)
    : nonEmptyString(part.image_url);
  const directUrl = imageUrl ?? nonEmptyString(part.url);
  return {
    ...(directUrl ? { url: directUrl } : {}),
    ...(sourceMime ? { mimeType: sourceMime } : {}),
  };
}

/**
 * CB-158: extract non-text attachment/image descriptors from structured AG-UI content arrays.
 */
export function extractAttachments(content: unknown): ChatAttachment[] {
  if (!Array.isArray(content)) return [];
  const attachments: ChatAttachment[] = [];
  content.forEach((part, index) => {
    if (!isPlainRecord(part)) return;
    const type = nonEmptyString(part.type);
    if (!type || type === "text") return;
    const metadata = isPlainRecord(part.metadata) ? part.metadata : undefined;
    const filename =
      nonEmptyString(metadata?.filename) ??
      nonEmptyString(part.filename) ??
      nonEmptyString(part.name);
    const { url, mimeType } = readAttachmentUrl(part);
    const kind = classifyAttachmentKind(type, mimeType);
    attachments.push({
      id: `part:${index}:${url ?? filename ?? kind}`,
      kind,
      label: attachmentLabel(kind, filename),
      ...(filename ? { filename } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(url ? { url } : {}),
    });
  });
  return attachments;
}

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * Detect Markdown image references inside assistant text so native chat can offer an explicit
 * placeholder and WebView jump for images that cannot be rendered with authenticated cookies.
 */
export function extractMarkdownImages(text: string): ChatAttachment[] {
  if (!text?.includes("![")) return [];
  const found: ChatAttachment[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MARKDOWN_IMAGE_RE)) {
    const alt = nonEmptyString(match[1]);
    const url = nonEmptyString(match[2]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    found.push({
      id: `md:${url}`,
      kind: "image",
      label: attachmentLabel("image", alt),
      ...(alt ? { filename: alt } : {}),
      url,
    });
  }
  return found;
}

function mergeAttachments(
  existing: readonly ChatAttachment[] | undefined,
  extra: readonly ChatAttachment[],
): ChatAttachment[] | undefined {
  if ((!existing || existing.length === 0) && extra.length === 0) {
    return undefined;
  }
  const merged: ChatAttachment[] = existing ? [...existing] : [];
  const seenUrls = new Set(
    merged.map((item) => item.url).filter((url): url is string => Boolean(url)),
  );
  for (const item of extra) {
    if (item.url && seenUrls.has(item.url)) continue;
    if (item.url) seenUrls.add(item.url);
    merged.push(item);
  }
  return merged.length > 0 ? merged : undefined;
}

function toolName(raw: unknown): string {
  if (!isPlainRecord(raw)) return "工具";
  const fn = isPlainRecord(raw.function) ? raw.function : undefined;
  return typeof fn?.name === "string" && fn.name ? fn.name : "工具";
}

function toolCallId(raw: unknown, fallback: string): string {
  if (!isPlainRecord(raw)) return fallback;
  return typeof raw.id === "string" && raw.id ? raw.id : fallback;
}

type ToolResultEntry = {
  text: string;
  isError: boolean;
  createdAt?: string;
};

function isToolRowError(row: Record<string, unknown>): boolean {
  return (
    row.error === true ||
    typeof row.error === "string" ||
    row.status === "error" ||
    row.isError === true
  );
}

function toolRowsForAssistant(
  row: Record<string, unknown>,
  resultsByCallId: ReadonlyMap<string, ToolResultEntry>,
  emittedCallIds: Set<string>,
  createdAt?: string,
): ChatMessage[] {
  if (!Array.isArray(row.toolCalls)) return [];
  const rows: ChatMessage[] = [];
  row.toolCalls.forEach((call, index) => {
    const callId = toolCallId(call, `${String(row.id)}:tool:${index}`);
    const result = resultsByCallId.get(callId);
    emittedCallIds.add(callId);
    const resolvedCreatedAt = createdAt ?? result?.createdAt;
    rows.push({
      kind: "tool",
      id: `tool:${callId}`,
      callId,
      role: "tool",
      text: result?.text ?? "",
      mine: false,
      toolName: toolName(call),
      toolState: result?.isError ? "error" : "done",
      ...(resolvedCreatedAt ? { createdAt: resolvedCreatedAt } : {}),
    });
  });
  return rows;
}

function translateHistoryRow(
  raw: unknown,
  resultsByCallId: ReadonlyMap<string, ToolResultEntry>,
  emittedCallIds: Set<string>,
): ChatMessage[] {
  if (!isPlainRecord(raw)) return [];
  const row = raw;
  if (typeof row.id !== "string" || typeof row.role !== "string") return [];
  const text = textOfContent(row.content);
  const createdAt = readMessageCreatedAt(row);

  if (row.role === "user") {
    const attachments = extractAttachments(row.content);
    if (!text && attachments.length === 0) return [];
    return [
      {
        kind: "user",
        id: row.id,
        role: row.role,
        text,
        mine: true,
        ...(createdAt ? { createdAt } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    ];
  }

  if (row.role === "assistant") {
    const rows: ChatMessage[] = [];
    const stoppedNotice = isStoppedEmptyReplyId(row.id);
    const attachments = mergeAttachments(
      extractAttachments(row.content),
      extractMarkdownImages(text),
    );
    const resolvedText =
      text || (stoppedNotice ? STOPPED_EMPTY_REPLY_TEXT : "");
    if (resolvedText || attachments || stoppedNotice) {
      rows.push({
        kind: "assistant",
        id: row.id,
        role: row.role,
        text: resolvedText,
        mine: false,
        ...(createdAt ? { createdAt } : {}),
        ...(stoppedNotice ? { stoppedNotice: true } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }
    rows.push(
      ...toolRowsForAssistant(row, resultsByCallId, emittedCallIds, createdAt),
    );
    return rows;
  }

  if (row.role === "tool") {
    const callId =
      typeof row.toolCallId === "string" && row.toolCallId
        ? row.toolCallId
        : row.id;
    // Already merged into the paired `assistant.toolCalls` row (`tool:<callId>`).
    if (emittedCallIds.has(callId)) return [];
    if (!text) return [];
    emittedCallIds.add(callId);
    const rowToolName =
      typeof row.toolName === "string" && row.toolName
        ? row.toolName
        : "工具结果";
    return [
      {
        kind: "tool",
        id: `tool:${callId}`,
        callId,
        role: "tool",
        text: truncateToolText(text),
        mine: false,
        toolName: rowToolName,
        toolState: isToolRowError(row) ? "error" : "done",
        ...(createdAt ? { createdAt } : {}),
      },
    ];
  }

  if (row.role === "activity") {
    const activityType = nonEmptyString(row.activityType);
    const label = activityType ? `互动内容：${activityType}` : "互动内容";
    return [
      {
        kind: "assistant",
        id: row.id,
        role: "assistant",
        text: "",
        mine: false,
        ...(createdAt ? { createdAt } : {}),
        attachments: [{ id: `activity:${row.id}`, kind: "file", label }],
      },
    ];
  }

  return [];
}

/** Translate a single history row into typed native transcript rows. */
export function readableMessage(raw: unknown): ChatMessage[] {
  return translateHistoryRow(raw, new Map(), new Set());
}

/**
 * History is oldest -> newest on the wire; an inverted chat list is newest first.
 * Pairs `assistant.toolCalls` with subsequent `role === "tool"` results by `callId` into a single
 * `tool:<callId>` row, matching streaming `TOOL_CALL_START` + `TOOL_CALL_RESULT` 1:1.
 */
export function historyNewestFirst(rows: readonly unknown[]): ChatMessage[] {
  const resultsByCallId = new Map<string, ToolResultEntry>();
  for (const raw of rows) {
    if (!isPlainRecord(raw) || raw.role !== "tool") continue;
    const callId =
      typeof raw.toolCallId === "string" && raw.toolCallId
        ? raw.toolCallId
        : typeof raw.id === "string"
          ? raw.id
          : "";
    if (!callId) continue;
    const text = textOfContent(raw.content);
    const createdAt = readMessageCreatedAt(raw);
    resultsByCallId.set(callId, {
      text: text ? truncateToolText(text) : "",
      isError: isToolRowError(raw),
      ...(createdAt ? { createdAt } : {}),
    });
  }

  const emittedCallIds = new Set<string>();
  const chronological: ChatMessage[] = [];
  for (const raw of rows) {
    chronological.push(
      ...translateHistoryRow(raw, resultsByCallId, emittedCallIds),
    );
  }
  return chronological.reverse();
}

/**
 * Append an older page to a newest-first transcript without duplicating IDs or splitting
 * `tool:<callId>` rows across pagination boundaries.
 */
export function mergeOlderHistory(
  currentNewestFirst: readonly ChatMessage[],
  olderNewestFirst: readonly ChatMessage[],
): ChatMessage[] {
  const next = [...currentNewestFirst];
  const indexById = new Map<string, number>();
  next.forEach((item, index) => {
    indexById.set(item.id, index);
  });

  for (const item of olderNewestFirst) {
    const existingIndex = indexById.get(item.id);
    if (existingIndex === undefined) {
      indexById.set(item.id, next.length);
      next.push(item);
      continue;
    }
    const existing = next[existingIndex];
    if (existing?.kind === "tool" && item.kind === "tool") {
      const mergedName =
        existing.toolName === "工具结果" && item.toolName !== "工具结果"
          ? item.toolName
          : existing.toolName;
      next[existingIndex] = {
        ...existing,
        toolName: mergedName,
        text: existing.text || item.text,
        createdAt: existing.createdAt ?? item.createdAt,
      };
    }
  }
  return next;
}

export function messageInputShape(
  message: ChatMessage,
): WireInputMessage | null {
  if (message.kind !== "user" && message.kind !== "assistant") return null;
  if (!message.text) return null;
  return {
    id: message.id,
    role: message.mine ? "user" : "assistant",
    content: message.text,
    ...(message.createdAt
      ? { metadata: { createdAt: message.createdAt } }
      : {}),
  };
}

/**
 * Find the nearest user prompt text preceding a `stopped-empty-reply:` notice in a newest-first list.
 */
export function retryPromptForStoppedNotice(
  messagesNewestFirst: readonly ChatMessage[],
  noticeId: string,
): string | null {
  const index = messagesNewestFirst.findIndex(
    (message) => message.id === noticeId,
  );
  if (index < 0) return null;
  for (let i = index + 1; i < messagesNewestFirst.length; i += 1) {
    const candidate = messagesNewestFirst[i];
    if (candidate?.kind !== "user") continue;
    const trimmed = candidate.text.trim();
    if (trimmed) return trimmed;
    return null;
  }
  return null;
}

export function canRetryStoppedNotice(
  messagesNewestFirst: readonly ChatMessage[],
  noticeId: string,
): boolean {
  return (
    messagesNewestFirst[0]?.id === noticeId &&
    retryPromptForStoppedNotice(messagesNewestFirst, noticeId) !== null
  );
}

function replaceMessage(
  messages: readonly ChatMessage[],
  id: string,
  update: (m: ChatMessage) => ChatMessage,
): ChatMessage[] {
  return messages.map((m) => (m.id === id ? update(m) : m));
}

function replaceTool(
  messages: readonly ChatMessage[],
  callId: string,
  update: (m: Extract<ChatMessage, { kind: "tool" }>) => ChatMessage,
): ChatMessage[] {
  return messages.map((m) =>
    m.kind === "tool" && m.callId === callId ? update(m) : m,
  );
}

/** Apply the AG-UI events this native client renders. Unknown events are deliberately ignored. */
export function applyStreamEvent(
  messages: readonly ChatMessage[],
  event: Record<string, unknown>,
): ChatMessage[] {
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "MESSAGES_SNAPSHOT" && Array.isArray(event.messages)) {
    return historyNewestFirst(event.messages);
  }
  const messageId = typeof event.messageId === "string" ? event.messageId : "";
  if (
    (type === "TEXT_MESSAGE_START" ||
      type === "TEXT_MESSAGE_CONTENT" ||
      type === "TEXT_MESSAGE_END") &&
    messageId
  ) {
    if (type === "TEXT_MESSAGE_START") {
      const createdAt = readMessageCreatedAt(event);
      const stoppedNotice = isStoppedEmptyReplyId(messageId);
      if (messages.some((m) => m.id === messageId)) {
        return replaceMessage(messages, messageId, (m) =>
          m.kind === "assistant"
            ? {
                ...m,
                text: "",
                streaming: true,
                ...(createdAt
                  ? { createdAt }
                  : m.createdAt
                    ? { createdAt: m.createdAt }
                    : {}),
                ...(stoppedNotice ? { stoppedNotice: true } : {}),
              }
            : m,
        );
      }
      return [
        {
          kind: "assistant",
          id: messageId,
          role: "assistant",
          text: "",
          mine: false,
          streaming: true,
          ...(createdAt ? { createdAt } : {}),
          ...(stoppedNotice ? { stoppedNotice: true } : {}),
        },
        ...messages,
      ];
    }
    if (type === "TEXT_MESSAGE_CONTENT") {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!delta) return [...messages];
      return replaceMessage(messages, messageId, (m) =>
        m.kind === "assistant"
          ? { ...m, text: m.text + delta, streaming: true }
          : m,
      );
    }
    return replaceMessage(messages, messageId, (m) => {
      if (m.kind !== "assistant") return m;
      const attachments = mergeAttachments(
        m.attachments,
        extractMarkdownImages(m.text),
      );
      return {
        ...m,
        streaming: false,
        ...(attachments ? { attachments } : {}),
      };
    });
  }

  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
  if (!callId) return [...messages];
  if (type === "TOOL_CALL_START") {
    const name =
      typeof event.toolCallName === "string" && event.toolCallName
        ? event.toolCallName
        : "工具";
    const createdAt = readMessageCreatedAt(event);
    const row: ChatMessage = {
      kind: "tool",
      id: `tool:${callId}`,
      callId,
      role: "tool",
      text: "",
      mine: false,
      toolName: name,
      toolState: "running",
      ...(createdAt ? { createdAt } : {}),
    };
    if (messages.some((m) => m.kind === "tool" && m.callId === callId)) {
      return replaceTool(messages, callId, () => row);
    }
    return [row, ...messages];
  }
  if (type === "TOOL_CALL_ARGS") {
    const delta = typeof event.delta === "string" ? event.delta : "";
    if (!delta) return [...messages];
    return replaceTool(messages, callId, (m) => ({
      ...m,
      text: `${m.text}${delta}`.slice(-240),
    }));
  }
  if (type === "TOOL_CALL_END") {
    return replaceTool(messages, callId, (m) => ({ ...m, toolState: "done" }));
  }
  if (type === "TOOL_CALL_RESULT") {
    const text = textOfContent(event.content);
    const formatted = text ? truncateToolText(text) : "";
    const isError = isToolRowError(event);
    if (messages.some((m) => m.kind === "tool" && m.callId === callId)) {
      return replaceTool(messages, callId, (m) => ({
        ...m,
        text: formatted || m.text,
        toolState: isError ? "error" : "done",
      }));
    }
    return [
      {
        kind: "tool",
        id: `tool:${callId}`,
        callId,
        role: "tool",
        text: formatted,
        mine: false,
        toolName: "工具结果",
        toolState: isError ? "error" : "done",
      },
      ...messages,
    ];
  }
  return [...messages];
}

export function uuid(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (c?.randomUUID) return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
