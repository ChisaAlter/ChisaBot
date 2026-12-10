import { createHash } from "node:crypto";
import {
  CHAT_HISTORY_IMPORT_LIMITS,
  type ChatHistoryFormat,
} from "../../../shared/chat-history-import";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../shared/message-timestamp";
import { isRecordObject as isRecord } from "../../../shared/record-guards";
import { clipTitle } from "../bot-threads";

/**
 * 聊天记录多格式自动识别与规范化解析器。
 *
 * 支持来源：
 * - ChatGPT（`conversations.json` 树形 `mapping` + `current_node` 回溯主分支）
 * - Claude（`conversations.json` / `.zip` `chat_messages` 数组导出）
 * - Open WebUI（`chat.history.messages` 树形或 `chat.messages` 线性导出）
 * - LobeChat（`data.sessions / data.topics / data.messages` 备份）
 * - Cherry Studio（`indexedDB.topics` + `indexedDB.message_blocks` 或 `topics` 备份）
 * - 通用 role/content（或 role/text）JSON 数组（单段或数组包装，含 ChisaBot 自身 JSON 导出）
 *
 * 仅保留纯文本消息与原始时间戳（`metadata.createdAt`），忽略二进制附件与工具调用轨迹。
 */

export class ChatHistoryParseError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_JSON"
      | "UNSUPPORTED_FORMAT"
      | "EMPTY_IMPORT"
      | "TOO_MANY_CONVERSATIONS" = "UNSUPPORTED_FORMAT",
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "ChatHistoryParseError";
  }
}

export type NormalizedAgUiMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  metadata?: {
    createdAt?: string;
  };
};

export type ParsedHistoryConversation = {
  index: number;
  sourceId: string | null;
  sourceDigest: string;
  title: string;
  messages: NormalizedAgUiMessage[];
  createdAt: string | null;
  updatedAt: string | null;
};

export type ParsedHistoryDocument = {
  format: ChatHistoryFormat;
  conversations: ParsedHistoryConversation[];
};

type RawMessage = {
  role: "user" | "assistant";
  content: string;
  createdAt: string | null;
};

type RawConversation = {
  sourceId: string | null;
  title: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  messages: RawMessage[];
};

const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

/** 将秒/毫秒数字或 ISO/日期字符串统一规范为 ISO-8601 字符串。 */
export function normalizeTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // 1e11 毫秒约在 1973 年；小于 1e11 视作 Unix 秒，否则视作毫秒
    const ms = value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    if (ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS) {
      return new Date(ms).toISOString();
    }
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeTimestamp(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    if (
      Number.isFinite(parsed) &&
      parsed >= MIN_VALID_EPOCH_MS &&
      parsed <= MAX_VALID_EPOCH_MS
    ) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

function normalizeRole(raw: unknown): "user" | "assistant" | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "user" || lower === "human") return "user";
  if (lower === "assistant" || lower === "model" || lower === "bot") {
    return "assistant";
  }
  return null;
}

/**
 * 迭代剥离外部导出文本中嵌入或嵌套的 `⟦chisabot:...⟧` 内部控制标记，
 * 防止导入内容被 ChisaBot 前端/运行时误判为后台结果、定时任务、审批恢复等系统控制消息。
 */
export function stripInternalControlMarkers(text: string): string {
  if (!text.includes("⟦") && !/chisabot:/i.test(text)) {
    return text;
  }
  let current = text;
  for (;;) {
    const next = current.replace(/⟦\s*chisabot:[^⟧]*⟧/giu, "");
    if (next === current) break;
    current = next;
  }
  // 兜底转义未闭合 `⟦chisabot:` 前缀，确保任何残留片段都不会命中前缀检测。
  return current.replace(/⟦(\s*chisabot:)/giu, "[$1");
}

function clipMessageText(text: string): string {
  const trimmed = stripInternalControlMarkers(text).trim();
  if (trimmed.length <= CHAT_HISTORY_IMPORT_LIMITS.maxMessageTextChars) {
    return trimmed;
  }
  return trimmed.slice(0, CHAT_HISTORY_IMPORT_LIMITS.maxMessageTextChars);
}

/** 从字符串、parts 数组或 content 对象中提取纯文本（忽略图片/二进制与工具调用）。 */
function extractPlainText(raw: unknown): string {
  if (typeof raw === "string") return clipMessageText(raw);
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        const cleaned = item.trim();
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!isRecord(item)) continue;
      // 跳过图片、音频、文件、工具调用等非文本块
      if (
        typeof item.type === "string" &&
        item.type !== "text" &&
        item.type !== "input_text" &&
        item.type !== "output_text" &&
        item.type !== "main_text"
      ) {
        continue;
      }
      if (typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text.trim());
      } else if (typeof item.content === "string" && item.content.trim()) {
        parts.push(item.content.trim());
      }
    }
    return clipMessageText(parts.join("\n"));
  }
  if (isRecord(raw)) {
    if (Array.isArray(raw.parts)) {
      return extractPlainText(raw.parts);
    }
    if (typeof raw.text === "string") {
      return clipMessageText(raw.text);
    }
    if (typeof raw.content === "string") {
      return clipMessageText(raw.content);
    }
  }
  return "";
}

function stringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 计算确定性来源指纹（SHA-256 hex），用于跨次导入去重。 */
export function computeSourceDigest(input: {
  format: ChatHistoryFormat;
  sourceId: string | null;
  title: string;
  messages: readonly NormalizedAgUiMessage[];
}): string {
  const hash = createHash("sha256");
  if (input.sourceId) {
    hash.update(
      JSON.stringify({
        v: 1,
        format: input.format,
        sourceId: input.sourceId,
      }),
    );
  } else {
    hash.update(
      JSON.stringify({
        v: 1,
        format: input.format,
        title: input.title,
        messages: input.messages.map((m) => ({
          role: m.role,
          content: m.content,
          createdAt: readMessageCreatedAt(m) ?? null,
        })),
      }),
    );
  }
  return hash.digest("hex");
}

function tooManyConversationsError(): ChatHistoryParseError {
  return new ChatHistoryParseError(
    `单次导入最多支持 ${CHAT_HISTORY_IMPORT_LIMITS.maxConversations} 段对话，请拆分导出文件后重试。`,
    "TOO_MANY_CONVERSATIONS",
    413,
  );
}

/** 增量收集并校验单段对话，在遍历解析过程中即于 `maxConversations` 边界早停抛出 413。 */
function createConversationCollector(format: ChatHistoryFormat): {
  push(raw: RawConversation): void;
  finish(): ParsedHistoryDocument;
} {
  const conversations: ParsedHistoryConversation[] = [];
  const seenDigestsInFile = new Set<string>();

  return {
    push(raw: RawConversation) {
      const capped = raw.messages.slice(
        0,
        CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation,
      );
      if (capped.length === 0) return;

      const firstUserMsg = capped.find((m) => m.role === "user");
      const fallbackTitle =
        clipTitle(firstUserMsg?.content ?? capped[0]?.content ?? "") ||
        "导入的对话";
      const safeRawTitle = raw.title
        ? stripInternalControlMarkers(raw.title)
        : null;
      const title = clipTitle(safeRawTitle) || fallbackTitle;

      // 推断会话级时间：优先显式字段，否则回退到首末条消息时间
      let firstMsgTs: string | null = null;
      let lastMsgTs: string | null = null;
      for (const msg of capped) {
        if (msg.createdAt) {
          if (!firstMsgTs) firstMsgTs = msg.createdAt;
          lastMsgTs = msg.createdAt;
        }
      }
      const createdAt = raw.createdAt ?? firstMsgTs;
      const updatedAt = raw.updatedAt ?? lastMsgTs ?? createdAt;

      const prelimMessages: NormalizedAgUiMessage[] = capped.map((msg, idx) => {
        const base: NormalizedAgUiMessage = {
          id: `imp-${idx + 1}`,
          role: msg.role,
          content: msg.content,
        };
        const ts = msg.createdAt ?? createdAt;
        return ts ? withMessageCreatedAt(base, ts) : base;
      });

      const sourceDigest = computeSourceDigest({
        format,
        sourceId: raw.sourceId,
        title,
        messages: prelimMessages,
      });

      // 同一个导出文件内部若出现完全同指纹条目，跳过重复项
      if (seenDigestsInFile.has(sourceDigest)) return;
      if (conversations.length >= CHAT_HISTORY_IMPORT_LIMITS.maxConversations) {
        throw tooManyConversationsError();
      }
      seenDigestsInFile.add(sourceDigest);

      const shortDigest = sourceDigest.slice(0, 12);
      const messages: NormalizedAgUiMessage[] = prelimMessages.map(
        (m, idx) => ({
          ...m,
          id: `imp-${shortDigest}-${idx + 1}`,
        }),
      );

      conversations.push({
        index: conversations.length,
        sourceId: raw.sourceId,
        sourceDigest,
        title,
        messages,
        createdAt,
        updatedAt,
      });
    },
    finish(): ParsedHistoryDocument {
      if (conversations.length === 0) {
        throw new ChatHistoryParseError(
          "未在文件中找到可导入的文本对话内容。",
          "EMPTY_IMPORT",
          400,
        );
      }
      return { format, conversations };
    },
  };
}

// ── 1. ChatGPT (`conversations.json`) ────────────────────────────────────

function isChatGptItem(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  return (
    isRecord(value.mapping) &&
    (typeof value.current_node === "string" ||
      typeof value.conversation_id === "string" ||
      typeof value.create_time === "number" ||
      typeof value.title === "string")
  );
}

function isChatGptExport(data: unknown): data is Record<string, unknown>[] {
  if (!Array.isArray(data) || data.length === 0) return false;
  return data.some((item) => isChatGptItem(item));
}

function resolveChatGptStartNode(
  mapping: Record<string, unknown>,
  currentNode: unknown,
): string | null {
  if (typeof currentNode === "string" && currentNode in mapping) {
    return currentNode;
  }
  // 回退：找无子节点的叶节点中时间戳最新的一条
  let bestId: string | null = null;
  let bestTs = -1;
  for (const [id, node] of Object.entries(mapping)) {
    if (!isRecord(node)) continue;
    const children = Array.isArray(node.children) ? node.children : [];
    const msg = isRecord(node.message) ? node.message : null;
    const ts =
      msg && typeof msg.create_time === "number" ? msg.create_time : 0;
    if (children.length === 0 && ts >= bestTs) {
      bestTs = ts;
      bestId = id;
    }
  }
  if (bestId) return bestId;
  const keys = Object.keys(mapping);
  return keys.length > 0 ? (keys[keys.length - 1] ?? null) : null;
}

function parseChatGpt(items: Record<string, unknown>[]): ParsedHistoryDocument {
  const collector = createConversationCollector("chatgpt");

  for (const item of items) {
    if (!isRecord(item) || !isRecord(item.mapping)) continue;
    const mapping = item.mapping;
    const startId = resolveChatGptStartNode(mapping, item.current_node);
    if (!startId) continue;

    // 沿 parent 指针从 current_node 回溯至根节点，防环
    const chain: Record<string, unknown>[] = [];
    const visited = new Set<string>();
    let cursor: string | null = startId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const node: unknown = mapping[cursor];
      if (!isRecord(node)) break;
      chain.push(node);
      cursor = typeof node.parent === "string" ? node.parent : null;
    }
    chain.reverse();

    const messages: RawMessage[] = [];
    for (const node of chain) {
      if (messages.length >= CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation) {
        break;
      }
      if (!isRecord(node.message)) continue;
      const msg = node.message;
      const metadata = isRecord(msg.metadata) ? msg.metadata : null;
      if (metadata?.is_visually_hidden_from_conversation === true) continue;
      const author = isRecord(msg.author) ? msg.author : null;
      const role = normalizeRole(author?.role);
      if (!role) continue;
      const content = extractPlainText(msg.content);
      if (!content) continue;
      messages.push({
        role,
        content,
        createdAt: normalizeTimestamp(msg.create_time),
      });
    }

    collector.push({
      sourceId:
        stringOrNull(item.conversation_id) ?? stringOrNull(item.id) ?? null,
      title: stringOrNull(item.title),
      createdAt: normalizeTimestamp(item.create_time),
      updatedAt: normalizeTimestamp(item.update_time),
      messages,
    });
  }

  return collector.finish();
}

// ── 2. Open WebUI JSON Export ────────────────────────────────────────────

function isOpenWebUiItem(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.chat)) return false;
  const chat = value.chat;
  return (
    Array.isArray(chat.messages) ||
    (isRecord(chat.history) && isRecord(chat.history.messages))
  );
}

function isOpenWebUiExport(data: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(data) && data.length > 0 && data.some(isOpenWebUiItem)) {
    return data.filter(isOpenWebUiItem);
  }
  if (isOpenWebUiItem(data)) {
    return [data];
  }
  return null;
}

function parseOpenWebUi(items: Record<string, unknown>[]): ParsedHistoryDocument {
  const collector = createConversationCollector("open-webui");

  for (const item of items) {
    const chat = isRecord(item.chat) ? item.chat : null;
    if (!chat) continue;

    const rawMsgs: Record<string, unknown>[] = [];
    if (isRecord(chat.history) && isRecord(chat.history.messages)) {
      const map = chat.history.messages;
      const currentId =
        typeof chat.history.currentId === "string"
          ? chat.history.currentId
          : null;
      if (currentId && currentId in map) {
        const chain: Record<string, unknown>[] = [];
        const visited = new Set<string>();
        let cursor: string | null = currentId;
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const node: unknown = map[cursor];
          if (!isRecord(node)) break;
          chain.push(node);
          cursor = typeof node.parentId === "string" ? node.parentId : null;
        }
        chain.reverse();
        rawMsgs.push(...chain);
      } else {
        for (const node of Object.values(map)) {
          if (isRecord(node)) rawMsgs.push(node);
        }
      }
    } else if (Array.isArray(chat.messages)) {
      for (const node of chat.messages) {
        if (isRecord(node)) rawMsgs.push(node);
      }
    }

    const messages: RawMessage[] = [];
    for (const msg of rawMsgs) {
      if (messages.length >= CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation) {
        break;
      }
      const role = normalizeRole(msg.role);
      if (!role) continue;
      const content = extractPlainText(msg.content);
      if (!content) continue;
      messages.push({
        role,
        content,
        createdAt:
          normalizeTimestamp(msg.timestamp) ??
          normalizeTimestamp(msg.createdAt) ??
          normalizeTimestamp(msg.created_at),
      });
    }

    collector.push({
      sourceId: stringOrNull(item.id) ?? stringOrNull(chat.id) ?? null,
      title: stringOrNull(item.title) ?? stringOrNull(chat.title),
      createdAt:
        normalizeTimestamp(item.created_at) ??
        normalizeTimestamp(chat.timestamp),
      updatedAt:
        normalizeTimestamp(item.updated_at) ??
        normalizeTimestamp(item.created_at),
      messages,
    });
  }

  return collector.finish();
}

// ── 3. LobeChat JSON Backup ──────────────────────────────────────────────

function extractLobeChatPayload(
  data: unknown,
): {
  sessions: Record<string, unknown>[];
  topics: Record<string, unknown>[];
  messages: Record<string, unknown>[];
} | null {
  if (!isRecord(data)) return null;
  const container = isRecord(data.data) ? data.data : data;
  const hasExportMarker =
    typeof data.exportType === "string" ||
    Array.isArray(container.sessions) ||
    Array.isArray(container.topics);
  if (!hasExportMarker || !Array.isArray(container.messages)) return null;

  const messages = container.messages.filter(isRecord);
  if (messages.length === 0) return null;
  // LobeChat 消息通常带有 sessionId 或 topicId，或容器带有 exportType/sessions/topics
  const looksLikeLobe =
    typeof data.exportType === "string" ||
    Array.isArray(container.sessions) ||
    Array.isArray(container.topics) ||
    messages.some(
      (m) => typeof m.sessionId === "string" || typeof m.topicId === "string",
    );
  if (!looksLikeLobe) return null;

  return {
    sessions: Array.isArray(container.sessions)
      ? container.sessions.filter(isRecord)
      : [],
    topics: Array.isArray(container.topics)
      ? container.topics.filter(isRecord)
      : [],
    messages,
  };
}

function parseLobeChat(payload: {
  sessions: Record<string, unknown>[];
  topics: Record<string, unknown>[];
  messages: Record<string, unknown>[];
}): ParsedHistoryDocument {
  const topicMap = new Map<string, Record<string, unknown>>();
  for (const topic of payload.topics) {
    const id = stringOrNull(topic.id);
    if (id) topicMap.set(id, topic);
  }

  const sessionMap = new Map<string, Record<string, unknown>>();
  for (const session of payload.sessions) {
    const id = stringOrNull(session.id);
    if (id) sessionMap.set(id, session);
  }

  const grouped = new Map<
    string,
    {
      sourceId: string;
      topicId: string | null;
      sessionId: string | null;
      entries: Array<{ order: number; tsMs: number; msg: RawMessage }>;
    }
  >();

  for (let order = 0; order < payload.messages.length; order++) {
    const rawMsg = payload.messages[order];
    if (!rawMsg) continue;
    const role = normalizeRole(rawMsg.role);
    if (!role) continue;
    const content = extractPlainText(rawMsg.content);
    if (!content) continue;
    const topicId = stringOrNull(rawMsg.topicId);
    const sessionId = stringOrNull(rawMsg.sessionId);
    const groupKey = topicId
      ? `topic:${topicId}`
      : sessionId
        ? `session:${sessionId}`
        : "default";

    const createdAt =
      normalizeTimestamp(rawMsg.createdAt) ??
      normalizeTimestamp(rawMsg.updatedAt);
    const tsMs = createdAt ? Date.parse(createdAt) : Number.MAX_SAFE_INTEGER;

    let bucket = grouped.get(groupKey);
    if (!bucket) {
      // 每个 distinct groupKey 对应唯一非空 sourceId，超出上限即刻早停。
      if (grouped.size >= CHAT_HISTORY_IMPORT_LIMITS.maxConversations) {
        throw tooManyConversationsError();
      }
      bucket = {
        sourceId: groupKey,
        topicId,
        sessionId,
        entries: [],
      };
      grouped.set(groupKey, bucket);
    }
    bucket.entries.push({
      order,
      tsMs,
      msg: { role, content, createdAt },
    });
  }

  const collector = createConversationCollector("lobechat");
  for (const bucket of grouped.values()) {
    bucket.entries.sort((a, b) =>
      a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.order - b.order,
    );
    const topic = bucket.topicId ? topicMap.get(bucket.topicId) : undefined;
    const session = bucket.sessionId
      ? sessionMap.get(bucket.sessionId)
      : undefined;
    const sessionMeta =
      session && isRecord(session.meta) ? session.meta : undefined;

    const title =
      stringOrNull(topic?.title) ??
      stringOrNull(sessionMeta?.title) ??
      stringOrNull(session?.title);

    collector.push({
      sourceId: bucket.sourceId,
      title,
      createdAt:
        normalizeTimestamp(topic?.createdAt) ??
        normalizeTimestamp(session?.createdAt),
      updatedAt:
        normalizeTimestamp(topic?.updatedAt) ??
        normalizeTimestamp(session?.updatedAt),
      messages: bucket.entries.map((e) => e.msg),
    });
  }

  return collector.finish();
}

// ── 4. Cherry Studio JSON Backup ─────────────────────────────────────────

function extractCherryStudioPayload(data: unknown): {
  topics: Record<string, unknown>[];
  blocksById: Map<string, Record<string, unknown>>;
  topicTitles: Map<string, string>;
} | null {
  if (!isRecord(data)) return null;

  let topics: Record<string, unknown>[] | null = null;
  const blocksById = new Map<string, Record<string, unknown>>();
  const topicTitles = new Map<string, string>();

  if (isRecord(data.indexedDB) && Array.isArray(data.indexedDB.topics)) {
    topics = data.indexedDB.topics.filter(isRecord);
    if (Array.isArray(data.indexedDB.message_blocks)) {
      for (const block of data.indexedDB.message_blocks) {
        if (!isRecord(block)) continue;
        const id = stringOrNull(block.id);
        if (id) blocksById.set(id, block);
      }
    }
    // 尝试从 localStorage['persist:cherry-studio'] 提取 topic 名称
    if (isRecord(data.localStorage)) {
      const rawPersist = data.localStorage["persist:cherry-studio"];
      const persist =
        typeof rawPersist === "string"
          ? safeJsonParse(rawPersist)
          : isRecord(rawPersist)
            ? rawPersist
            : null;
      if (isRecord(persist)) {
        const rawAssistants =
          typeof persist.assistants === "string"
            ? safeJsonParse(persist.assistants)
            : persist.assistants;
        const assistantsList =
          isRecord(rawAssistants) && Array.isArray(rawAssistants.assistants)
            ? rawAssistants.assistants
            : [];
        for (const assistant of assistantsList) {
          if (!isRecord(assistant) || !Array.isArray(assistant.topics)) continue;
          for (const t of assistant.topics) {
            if (!isRecord(t)) continue;
            const id = stringOrNull(t.id);
            const name = stringOrNull(t.name) ?? stringOrNull(t.title);
            if (id && name) topicTitles.set(id, name);
          }
        }
      }
    }
  } else if (
    Array.isArray(data.topics) &&
    data.topics.some(
      (t) => isRecord(t) && Array.isArray(t.messages) && t.messages.length > 0,
    )
  ) {
    topics = data.topics.filter(isRecord);
  }

  if (!topics || topics.length === 0) return null;
  return { topics, blocksById, topicTitles };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractCherryMessageText(
  msg: Record<string, unknown>,
  blocksById: Map<string, Record<string, unknown>>,
): string {
  const direct = extractPlainText(msg.content);
  if (direct) return direct;

  if (Array.isArray(msg.blocks) && msg.blocks.length > 0) {
    const parts: string[] = [];
    for (const blockRef of msg.blocks) {
      const block =
        typeof blockRef === "string"
          ? blocksById.get(blockRef)
          : isRecord(blockRef)
            ? blockRef
            : undefined;
      if (!block) continue;
      const type = typeof block.type === "string" ? block.type : "main_text";
      if (type !== "main_text" && type !== "text") continue;
      const text = extractPlainText(block.content);
      if (text) parts.push(text);
    }
    return clipMessageText(parts.join("\n"));
  }
  return "";
}

function parseCherryStudio(payload: {
  topics: Record<string, unknown>[];
  blocksById: Map<string, Record<string, unknown>>;
  topicTitles: Map<string, string>;
}): ParsedHistoryDocument {
  const collector = createConversationCollector("cherry-studio");

  for (const topic of payload.topics) {
    if (!Array.isArray(topic.messages)) continue;
    const topicId = stringOrNull(topic.id);
    const messages: RawMessage[] = [];
    for (const rawMsg of topic.messages) {
      if (messages.length >= CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation) {
        break;
      }
      if (!isRecord(rawMsg)) continue;
      const role = normalizeRole(rawMsg.role);
      if (!role) continue;
      const content = extractCherryMessageText(rawMsg, payload.blocksById);
      if (!content) continue;
      messages.push({
        role,
        content,
        createdAt:
          normalizeTimestamp(rawMsg.createdAt) ??
          normalizeTimestamp(rawMsg.timestamp),
      });
    }

    collector.push({
      sourceId: topicId,
      title:
        stringOrNull(topic.name) ??
        stringOrNull(topic.title) ??
        (topicId ? (payload.topicTitles.get(topicId) ?? null) : null),
      createdAt: normalizeTimestamp(topic.createdAt),
      updatedAt:
        normalizeTimestamp(topic.updatedAt) ??
        normalizeTimestamp(topic.createdAt),
      messages,
    });
  }

  return collector.finish();
}

// ── 5. Claude Export (conversations.json / .zip) ─────────────────────────

function isClaudeConversation(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Array.isArray(value.chat_messages);
}

function isClaudeExport(data: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(data)) {
    const convs = data.filter(isClaudeConversation);
    return convs.length > 0 ? convs : null;
  }
  if (isClaudeConversation(data)) {
    return [data];
  }
  if (isRecord(data) && Array.isArray(data.conversations)) {
    const convs = data.conversations.filter(isClaudeConversation);
    return convs.length > 0 ? convs : null;
  }
  return null;
}

function parseClaude(
  conversations: Record<string, unknown>[],
): ParsedHistoryDocument {
  const collector = createConversationCollector("claude");

  for (const conv of conversations) {
    if (!Array.isArray(conv.chat_messages)) continue;
    const messages: RawMessage[] = [];
    for (const rawMsg of conv.chat_messages) {
      if (
        messages.length >= CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation
      ) {
        break;
      }
      if (!isRecord(rawMsg)) continue;
      const role = normalizeRole(rawMsg.sender ?? rawMsg.role);
      if (!role) continue;
      const textFromText =
        typeof rawMsg.text === "string" ? clipMessageText(rawMsg.text) : "";
      const content = textFromText || extractPlainText(rawMsg.content);
      if (!content) continue;
      messages.push({
        role,
        content,
        createdAt:
          normalizeTimestamp(rawMsg.created_at) ??
          normalizeTimestamp(rawMsg.createdAt) ??
          normalizeTimestamp(rawMsg.updated_at) ??
          normalizeTimestamp(rawMsg.updatedAt),
      });
    }

    collector.push({
      sourceId: stringOrNull(conv.uuid) ?? stringOrNull(conv.id),
      title: stringOrNull(conv.name) ?? stringOrNull(conv.title),
      createdAt:
        normalizeTimestamp(conv.created_at) ??
        normalizeTimestamp(conv.createdAt),
      updatedAt:
        normalizeTimestamp(conv.updated_at) ??
        normalizeTimestamp(conv.updatedAt),
      messages,
    });
  }

  return collector.finish();
}

// ── 6. Generic Role-and-Content JSON ─────────────────────────────────────

function hasGenericBody(value: unknown): boolean {
  return typeof value === "string" || Array.isArray(value) || isRecord(value);
}

function isGenericMessage(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  return (
    normalizeRole(value.role) !== null &&
    (hasGenericBody(value.content) || hasGenericBody(value.text))
  );
}

function parseGenericMessagesArray(items: unknown[]): RawMessage[] {
  const out: RawMessage[] = [];
  for (const item of items) {
    if (out.length >= CHAT_HISTORY_IMPORT_LIMITS.maxMessagesPerConversation) {
      break;
    }
    if (!isRecord(item)) continue;
    const role = normalizeRole(item.role);
    if (!role) continue;
    const content =
      extractPlainText(item.content) || extractPlainText(item.text);
    if (!content) continue;
    out.push({
      role,
      content,
      createdAt:
        normalizeTimestamp(item.createdAt) ??
        normalizeTimestamp(item.created_at) ??
        normalizeTimestamp(item.timestamp),
    });
  }
  return out;
}

function parseGeneric(data: unknown): ParsedHistoryDocument | null {
  // 形态 A: [{ role, content }, ...] 单段对话
  if (Array.isArray(data) && data.length > 0 && data.some(isGenericMessage)) {
    const messages = parseGenericMessagesArray(data);
    if (messages.length === 0) return null;
    const collector = createConversationCollector("generic");
    collector.push({
      sourceId: null,
      title: null,
      createdAt: null,
      updatedAt: null,
      messages,
    });
    return collector.finish();
  }

  // 形态 B: [{ title?, messages: [...] }, ...] 或 { conversations: [...] }
  const convArray = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.conversations)
      ? data.conversations
      : null;

  if (convArray && convArray.length > 0) {
    const collector = createConversationCollector("generic");
    let pushedAny = false;
    for (const item of convArray) {
      if (!isRecord(item) || !Array.isArray(item.messages)) continue;
      const messages = parseGenericMessagesArray(item.messages);
      if (messages.length === 0) continue;
      pushedAny = true;
      collector.push({
        sourceId: stringOrNull(item.id) ?? stringOrNull(item.channelId),
        title: stringOrNull(item.title) ?? stringOrNull(item.name),
        createdAt:
          normalizeTimestamp(item.createdAt) ??
          normalizeTimestamp(item.created_at),
        updatedAt:
          normalizeTimestamp(item.updatedAt) ??
          normalizeTimestamp(item.updated_at) ??
          normalizeTimestamp(item.exportedAt),
        messages,
      });
    }
    if (pushedAny) {
      return collector.finish();
    }
  }

  // 形态 C: { title?, messages: [{ role, content | text }, ...] }（含 ChisaBot JSON 导出）
  if (isRecord(data) && Array.isArray(data.messages)) {
    const messages = parseGenericMessagesArray(data.messages);
    if (messages.length > 0) {
      const collector = createConversationCollector("generic");
      collector.push({
        sourceId: stringOrNull(data.id) ?? stringOrNull(data.channelId),
        title: stringOrNull(data.title) ?? stringOrNull(data.name),
        createdAt:
          normalizeTimestamp(data.createdAt) ??
          normalizeTimestamp(data.created_at),
        updatedAt:
          normalizeTimestamp(data.updatedAt) ??
          normalizeTimestamp(data.updated_at) ??
          normalizeTimestamp(data.exportedAt),
        messages,
      });
      return collector.finish();
    }
  }

  return null;
}

// ── Unified Entry Point ──────────────────────────────────────────────────

/** 自动识别并解析 JSON 文本为标准化的历史对话集合。 */
export function parseChatHistoryJsonText(jsonText: string): ParsedHistoryDocument {
  // 去除可能存在的 UTF-8 BOM
  const cleaned =
    jsonText.charCodeAt(0) === 0xfeff ? jsonText.slice(1) : jsonText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new ChatHistoryParseError(
      "JSON 文件格式损坏，无法解析。请确认上传的是完整的导出文件。",
      "INVALID_JSON",
      400,
    );
  }

  if (isChatGptExport(parsed)) {
    return parseChatGpt(parsed);
  }

  const openWebUi = isOpenWebUiExport(parsed);
  if (openWebUi) {
    return parseOpenWebUi(openWebUi);
  }

  const cherry = extractCherryStudioPayload(parsed);
  if (cherry) {
    return parseCherryStudio(cherry);
  }

  const lobe = extractLobeChatPayload(parsed);
  if (lobe) {
    return parseLobeChat(lobe);
  }

  const claude = isClaudeExport(parsed);
  if (claude) {
    return parseClaude(claude);
  }

  const generic = parseGeneric(parsed);
  if (generic) {
    return generic;
  }

  throw new ChatHistoryParseError(
    "无法识别该文件的聊天记录格式。当前支持 ChatGPT、Claude、Open WebUI、LobeChat、Cherry Studio 导出及通用 role/content JSON。",
    "UNSUPPORTED_FORMAT",
    400,
  );
}
