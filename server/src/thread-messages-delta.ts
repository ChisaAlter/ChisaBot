import type { MiddlewareHandler } from "hono";
import { fastHash36 } from "./runtime/compat";

/**
 * 线程消息的增量读取：GET /api/conversations/threads/:id/messages?since=<version>&cursor=<cursor>。
 *
 * 不带这两个参数时响应原样不动（旧客户端照旧拿整份 { messages }）。带了参数：
 * - version 是整份消息的指纹（条数 + 逐条前缀哈希）；since 与它相同时只回 { unchanged: true }，不再传整份历史；
 * - cursor 指向「除最后一条外」的前缀（最后一条可能还在流式增长）；客户端带回来的 cursor 前缀仍吻合时，
 *   只回从那一处起的尾部 { start, messages }；对不上（中间的消息被编辑 / 删除 / 插入）就回整份（start = 0）。
 * 指纹按消息内容算，不靠 updated_at——并非每个写入点都会更新它。
 */
const TAG = "m1";
const MAX_TAIL_MESSAGES = 500;
const MAX_TAIL_BYTES = 512 * 1024;
const MIN_TAIL_MESSAGES = 20;
/** 客户端向上翻页没显式给 limit 时的页大小。 */
export const DEFAULT_HISTORY_PAGE_MESSAGES = 120;

/**
 * 内部跳过标记：当下游（如本地后端 `GET /threads/:id/messages`）已原生完成
 * `tail` / `since` / `cursor` 处理时挂此头，中间件剥离后直接放行，
 * 防止对已截尾响应二次 `sliceTailMessages` 或错算 `total` / `prefixHashes`。
 */
export const THREAD_MESSAGES_DELTA_HANDLED_HEADER =
  "x-chisabot-messages-delta-handled";

export function parseTailLimit(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return Math.min(parsed, MAX_TAIL_MESSAGES);
}

/**
 * 截取最近 limit 条消息，同时限制序列化体积上限（默认 512 KiB）；
 * 即使单条包含超长内容，也至少保留末尾 min(20, slice.length) 条保证首屏可渲染。
 */
export function sliceTailMessages(
  messages: readonly unknown[],
  limit: number,
  maxBytes = MAX_TAIL_BYTES,
): unknown[] {
  if (messages.length === 0 || limit <= 0) return [];
  const capped = Math.min(limit, MAX_TAIL_MESSAGES);
  const start = Math.max(0, messages.length - capped);
  const slice = messages.slice(start);
  const minKeep = Math.min(MIN_TAIL_MESSAGES, slice.length);
  let bytes = 2;
  let kept = 0;
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const encoded = JSON.stringify(slice[index]) ?? "null";
    const stepBytes = Buffer.byteLength(encoded) + (kept > 0 ? 1 : 0);
    if (kept >= minKeep && bytes + stepBytes > maxBytes) break;
    bytes += stepBytes;
    kept += 1;
  }
  return slice.slice(slice.length - kept);
}

function hashText(text: string): string {
  return fastHash36(text);
}

/** prefix[k] 是前 k 条消息的指纹；prefix[0] 是空前缀。 */
export function prefixHashes(messages: readonly unknown[]): string[] {
  let acc = hashText("");
  const prefix = [acc];
  for (const message of messages) {
    acc = hashText(`${acc}|${JSON.stringify(message) ?? "null"}`);
    prefix.push(acc);
  }
  return prefix;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    typeof (value as { toJSON?: unknown }).toJSON !== "function"
  );
}

/**
 * 保持键顺序的深度结构相等检查（与 JSON.stringify 语义对齐）：
 * 绝不把 JSON.stringify 不同的两个对象误判为相等；对无变化前缀零字符串分配。
 */
function jsonStructurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonStructurallyEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainJsonObject(a) && isPlainJsonObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i += 1) {
      const key = keysA[i];
      if (key !== keysB[i] || key === undefined) return false;
      if (!jsonStructurallyEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return (JSON.stringify(a) ?? "null") === (JSON.stringify(b) ?? "null");
}

/** 返回 prevMessages 与 nextMessages 第一个发生分歧的下标；完全一致时返回共同长度。 */
export function findDivergedIndex(
  prevMessages: readonly unknown[],
  nextMessages: readonly unknown[],
): number {
  const shared = Math.min(prevMessages.length, nextMessages.length);
  for (let i = 0; i < shared; i += 1) {
    if (!jsonStructurallyEqual(prevMessages[i], nextMessages[i])) {
      return i;
    }
  }
  return shared;
}

/**
 * 增量扩展前缀哈希：找到第一个分歧下标，仅从该处向后调用 fastHash36，
 * 产物与全量 prefixHashes(nextMessages) 逐位一致。
 */
export function extendPrefixHashes(
  prevMessages: readonly unknown[],
  prevPrefix: readonly string[],
  nextMessages: readonly unknown[],
  knownDivergedAt?: number,
): string[] {
  if (prevPrefix.length < prevMessages.length + 1) {
    return prefixHashes(nextMessages);
  }
  const divergedAt =
    knownDivergedAt !== undefined
      ? Math.max(
          0,
          Math.min(knownDivergedAt, prevMessages.length, nextMessages.length),
        )
      : findDivergedIndex(prevMessages, nextMessages);
  if (divergedAt === nextMessages.length) {
    return prevPrefix.slice(0, nextMessages.length + 1);
  }
  const prefix = prevPrefix.slice(0, divergedAt + 1);
  let acc = prefix[divergedAt] ?? hashText("");
  for (let i = divergedAt; i < nextMessages.length; i += 1) {
    acc = hashText(`${acc}|${JSON.stringify(nextMessages[i]) ?? "null"}`);
    prefix.push(acc);
  }
  return prefix;
}

function token(prefix: readonly string[], at: number): string {
  return `${TAG}.${at}.${prefix[at]}`;
}

function parseToken(value: string | null): { at: number; hash: string } | null {
  const parts = value?.split(".") ?? [];
  const [tag, at, hash] = parts;
  if (parts.length !== 3 || tag !== TAG || !at || !hash || !/^\d+$/.test(at))
    return null;
  return { at: Number(at), hash };
}

/** 向上翻页的一页：`end` 是请求时的边界（不含），`start` 是这一页第一条的下标。 */
export type MessagesPage = {
  start: number;
  end: number;
  messages: unknown[];
  total: number;
  hasMore: boolean;
  olderCursor?: string;
};

function pageFromSlice(
  messages: readonly unknown[],
  slice: readonly unknown[],
  start: number,
  end: number,
  prefix: readonly string[],
): MessagesPage {
  return {
    start,
    end,
    messages: [...slice],
    total: messages.length,
    hasMore: start > 0,
    ...(start > 0 ? { olderCursor: token(prefix, start) } : {}),
  };
}

/** 初次打开读的尾部一页；`olderCursor` 指向这一页之前，供继续向上翻。 */
export function tailMessagesPage(
  messages: readonly unknown[],
  limit: number,
  prefix?: readonly string[],
): MessagesPage {
  const slice = sliceTailMessages(messages, limit);
  const end = messages.length;
  const start = end - slice.length;
  return pageFromSlice(
    messages,
    slice,
    start,
    end,
    start > 0 ? (prefix ?? prefixHashes(messages)) : [],
  );
}

/**
 * `before` 之前的一页。游标带着它那一处前缀的哈希：中间被编辑 / 删除后返回 null，
 * 调用方用 409 告诉浏览器这份基准已经失效，而不是把另一段历史静默插进去。
 */
export function messagesPageBefore(
  messages: readonly unknown[],
  before: string | null,
  limit: number,
  prefix: readonly string[] = prefixHashes(messages),
): MessagesPage | null {
  const cursor = parseToken(before);
  if (!cursor || cursor.at > messages.length) return null;
  if (prefix[cursor.at] !== cursor.hash) return null;
  const end = cursor.at;
  const slice = sliceTailMessages(messages.slice(0, end), limit);
  return pageFromSlice(messages, slice, end - slice.length, end, prefix);
}

/** 以某条消息为锚点截取前后窗口，供会话内搜索与 ?message= 深链直接跳转到未加载的早期历史。 */
export type MessagesWindowPage = MessagesPage & {
  hasNewer: boolean;
  anchorIndex: number;
};

export function messagesWindowAround(
  messages: readonly unknown[],
  aroundMessageId: string | null,
  limit: number,
  prefix?: readonly string[],
): MessagesWindowPage | null {
  if (!aroundMessageId) return null;
  const anchor = messages.findIndex(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      (message as { id?: unknown }).id === aroundMessageId,
  );
  if (anchor < 0) return null;
  const capped = Math.min(Math.max(limit, 1), MAX_TAIL_MESSAGES);
  const half = Math.floor(capped / 2);
  let start = Math.max(0, anchor - half);
  const end = Math.min(messages.length, start + capped);
  if (end - start < capped) {
    start = Math.max(0, end - capped);
  }
  const slice = messages.slice(start, end);
  const page = pageFromSlice(
    messages,
    slice,
    start,
    end,
    start > 0 ? (prefix ?? prefixHashes(messages)) : [],
  );
  return {
    ...page,
    hasNewer: end < messages.length,
    anchorIndex: anchor - start,
  };
}

/** 从某条服务器消息（含它）往后的窗口；找不到时返回 null，调用方退回整份。 */
export function sliceMessagesFromId(
  messages: readonly unknown[],
  id: string | null,
): { start: number; messages: unknown[] } | null {
  if (!id) return null;
  const start = messages.findIndex(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      (message as { id?: unknown }).id === id,
  );
  return start < 0 ? null : { start, messages: messages.slice(start) };
}

export type MessagesDelta =
  | { unchanged: true; version: string; cursor: string }
  | { version: string; cursor: string; start: number; messages: unknown[] };

function unchangedAnswer(
  prefix: readonly string[],
  since: string | null,
): MessagesDelta | null {
  const count = prefix.length - 1;
  const version = token(prefix, count);
  return since && since === version
    ? {
        unchanged: true,
        version,
        cursor: token(prefix, Math.max(0, count - 1)),
      }
    : null;
}

export function messagesDelta(
  messages: readonly unknown[],
  since: string | null,
  cursor: string | null,
  prefix: readonly string[] = prefixHashes(messages),
): MessagesDelta {
  const unchanged = unchangedAnswer(prefix, since);
  if (unchanged) return unchanged;
  const count = messages.length;
  const version = token(prefix, count);
  const next = token(prefix, Math.max(0, count - 1));
  const base = parseToken(cursor);
  const start =
    base && base.at <= count && prefix[base.at] === base.hash ? base.at : 0;
  return { version, cursor: next, start, messages: messages.slice(start) };
}

function isMessagesRead(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  const count = parts.length;
  return (
    count >= 3 &&
    parts[count - 1] === "messages" &&
    parts[count - 3] === "threads"
  );
}

/**
 * 原始响应体的哈希 → 它的前缀指纹。轮询多半读到同一份记录：命中时不用再解析、逐条哈希，
 * 「没变」直接回 unchanged。只存哈希，不存消息内容；条数有上限。
 */
const known = new Map<string, readonly string[]>();
const KNOWN_LIMIT = 256;

const knownTail = new Map<string, string>();
const KNOWN_TAIL_LIMIT = 128;

function remember(key: string, prefix: readonly string[]) {
  known.delete(key);
  known.set(key, prefix);
  if (known.size <= KNOWN_LIMIT) return;
  const oldest = known.keys().next().value;
  if (oldest !== undefined) known.delete(oldest);
}

function rememberTail(key: string, serialized: string) {
  knownTail.delete(key);
  knownTail.set(key, serialized);
  if (knownTail.size <= KNOWN_TAIL_LIMIT) return;
  const oldest = knownTail.keys().next().value;
  if (oldest !== undefined) knownTail.delete(oldest);
}

/** 套在 /api/conversations/* 外面：本地后端和 Intelligence 两条路读出来的 { messages } 都按 since/cursor、tail 或 before 改写。 */
export const threadMessagesDelta: MiddlewareHandler = async (context, next) => {
  await next();
  if (context.req.method !== "GET") return;
  const response = context.res;
  if (response.headers.has(THREAD_MESSAGES_DELTA_HANDLED_HEADER)) {
    const headers = new Headers(response.headers);
    headers.delete(THREAD_MESSAGES_DELTA_HANDLED_HEADER);
    context.res = undefined;
    context.res = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    return;
  }
  const url = new URL(context.req.url);
  if (
    !url.searchParams.has("since") &&
    !url.searchParams.has("cursor") &&
    !url.searchParams.has("tail") &&
    !url.searchParams.has("before") &&
    !url.searchParams.has("aroundMessageId") &&
    !url.searchParams.has("from")
  )
    return;
  if (!isMessagesRead(url.pathname)) return;
  if (
    response.status !== 200 ||
    !(response.headers.get("content-type") ?? "").includes("application/json")
  )
    return;
  let raw: string;
  try {
    raw = await response.clone().text();
  } catch {
    return;
  }
  const since = url.searchParams.get("since");
  const cursor = url.searchParams.get("cursor");
  const before = url.searchParams.get("before");
  const aroundMessageId = url.searchParams.get("aroundMessageId");
  const from = url.searchParams.get("from");
  const tail =
    !since && !cursor && before === null && aroundMessageId === null
      ? parseTailLimit(url.searchParams.get("tail"))
      : null;
  const key = `${fastHash36(raw)}.${raw.length}`;
  if (tail !== null) {
    const tailKey = `${key}:from:${from ?? ""}:${tail}`;
    const cachedTail = knownTail.get(tailKey);
    if (cachedTail !== undefined) {
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      headers.set("cache-control", "no-store");
      context.res = undefined;
      context.res = new Response(cachedTail, { status: 200, headers });
      return;
    }
  }
  const cacheKey = `${key}:from:${from ?? ""}`;
  const cached = known.get(cacheKey);
  let answer: Record<string, unknown> | null = cached
    ? unchangedAnswer(cached, since)
    : null;
  let cacheTailKey: string | null = null;
  let status = 200;
  if (!answer) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return;
    }
    if (!body || typeof body !== "object") return;
    const record = body as Record<string, unknown>;
    if (
      record.partial === true ||
      record.unchanged === true ||
      typeof record.version === "string"
    )
      return;
    if (!Array.isArray(record.messages)) return;
    const { messages, ...rest } = record as { messages: unknown[] } & Record<
      string,
      unknown
    >;
    if (before !== null) {
      const limit =
        parseTailLimit(url.searchParams.get("limit")) ??
        DEFAULT_HISTORY_PAGE_MESSAGES;
      const page = messagesPageBefore(messages, before, limit);
      if (!page) {
        status = 409;
        answer = { error: "History cursor is stale." };
      } else {
        const { messages: pageMessages, ...pageMeta } = page;
        answer = { ...rest, ...pageMeta, messages: pageMessages };
      }
    } else if (aroundMessageId !== null) {
      const limit =
        parseTailLimit(url.searchParams.get("limit")) ??
        DEFAULT_HISTORY_PAGE_MESSAGES;
      const page = messagesWindowAround(messages, aroundMessageId, limit);
      if (!page) {
        status = 404;
        answer = { error: "Message not found." };
      } else {
        const { messages: pageMessages, ...pageMeta } = page;
        answer = { ...rest, ...pageMeta, messages: pageMessages };
      }
    } else {
      const windowed =
        sliceMessagesFromId(messages, from)?.messages ?? messages;
      if (tail !== null) {
        const page = tailMessagesPage(windowed, tail);
        if (page.hasMore) {
          answer = {
            ...rest,
            messages: page.messages,
            total: page.total,
            partial: true,
            hasMore: true,
            ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
          };
          cacheTailKey = `${key}:from:${from ?? ""}:${tail}`;
        }
      }
      if (!answer) {
        const prefix = cached ?? prefixHashes(windowed);
        remember(cacheKey, prefix);
        answer = {
          ...rest,
          ...messagesDelta(windowed, since, cursor, prefix),
        };
      }
    }
  }
  const serialized = JSON.stringify(answer);
  if (cacheTailKey) rememberTail(cacheTailKey, serialized);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("cache-control", "no-store");
  if (status !== 200) headers.set("content-type", "application/json");
  context.res = undefined;
  context.res = new Response(serialized, { status, headers });
};

const DEFAULT_THREAD_CACHE_MAX_ENTRIES = 64;
const DEFAULT_THREAD_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export type ThreadMessagesCacheEntry = {
  digest: string;
  rawMessages: readonly unknown[];
  rawMessageBytes: readonly number[];
  rawPrefix: readonly string[] | null;
  annotatedMessages: readonly unknown[] | null;
  annotatedPrefix: readonly string[] | null;
  annotatedComplete: boolean;
  bytes: number;
};

export type ThreadMessagesCacheOptions = {
  maxEntries?: number;
  maxBytes?: number;
};

export type ThreadMessagesCache = {
  get(threadId: string): ThreadMessagesCacheEntry | undefined;
  set(
    threadId: string,
    entry: Omit<ThreadMessagesCacheEntry, "bytes" | "rawMessageBytes"> & {
      rawMessageBytes?: readonly number[];
    },
  ): boolean;
  delete(threadId: string): void;
  clear(): void;
  size(): number;
  bytes(): number;
};

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === "string") return value.length * 2 + 16;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (Array.isArray(value)) {
    let total = 32;
    for (let i = 0; i < value.length; i += 1) {
      total += estimateValueBytes(value[i]);
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 48;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      total += key.length * 2 + 16 + estimateValueBytes(record[key]);
    }
    return total;
  }
  return 16;
}

function computeRawMessageBytes(
  messages: readonly unknown[],
  prev?: { rawMessages: readonly unknown[]; rawMessageBytes: readonly number[]; divergedAt: number },
): number[] {
  if (prev && prev.divergedAt > 0) {
    const bytes = prev.rawMessageBytes.slice(0, prev.divergedAt);
    for (let i = prev.divergedAt; i < messages.length; i += 1) {
      bytes.push(estimateValueBytes(messages[i]));
    }
    return bytes;
  }
  const bytes = new Array<number>(messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    bytes[i] = estimateValueBytes(messages[i]);
  }
  return bytes;
}

function computeEntryBytes(
  rawMessages: readonly unknown[],
  rawMessageBytes: readonly number[],
  rawPrefix: readonly string[] | null,
  annotatedMessages: readonly unknown[] | null,
  annotatedPrefix: readonly string[] | null,
): number {
  let total = 128;
  for (let i = 0; i < rawMessageBytes.length; i += 1) {
    total += rawMessageBytes[i] ?? 0;
  }
  if (annotatedMessages !== null) {
    total += annotatedMessages.length * 8;
    for (let i = 0; i < annotatedMessages.length; i += 1) {
      if (annotatedMessages[i] !== rawMessages[i]) {
        total += estimateValueBytes(annotatedMessages[i]);
      }
    }
  }
  total += (rawPrefix?.length ?? 0) * 32;
  total += (annotatedPrefix?.length ?? 0) * 32;
  return total;
}

function sameMessageReferences(
  a: readonly unknown[],
  b: readonly unknown[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 按 threadId 索引的有界进程内 LRU 缓存：严格受条数与总字节预算双约束，
 * 存储数据库内容摘要、原始消息与前缀哈希、注解消息与前缀哈希及注解完整度。
 */
export function createThreadMessagesCache(
  options: ThreadMessagesCacheOptions = {},
): ThreadMessagesCache {
  const maxEntries = Math.max(
    1,
    options.maxEntries ?? DEFAULT_THREAD_CACHE_MAX_ENTRIES,
  );
  const maxBytes = Math.max(
    1,
    options.maxBytes ?? DEFAULT_THREAD_CACHE_MAX_BYTES,
  );
  const entries = new Map<string, ThreadMessagesCacheEntry>();
  let totalBytes = 0;

  const evictOverflow = () => {
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) totalBytes -= oldest.bytes;
    }
  };

  return {
    get(threadId: string): ThreadMessagesCacheEntry | undefined {
      const existing = entries.get(threadId);
      if (!existing) return undefined;
      entries.delete(threadId);
      entries.set(threadId, existing);
      return existing;
    },
    set(threadId, input): boolean {
      const existing = entries.get(threadId);
      if (existing) {
        entries.delete(threadId);
        totalBytes -= existing.bytes;
      }
      const rawMessageBytes =
        input.rawMessageBytes ?? computeRawMessageBytes(input.rawMessages);
      const bytes = computeEntryBytes(
        input.rawMessages,
        rawMessageBytes,
        input.rawPrefix,
        input.annotatedMessages,
        input.annotatedPrefix,
      );
      if (bytes > maxBytes) {
        return false;
      }
      const entry: ThreadMessagesCacheEntry = {
        digest: input.digest,
        rawMessages: input.rawMessages,
        rawMessageBytes,
        rawPrefix: input.rawPrefix,
        annotatedMessages: input.annotatedMessages,
        annotatedPrefix: input.annotatedPrefix,
        annotatedComplete: input.annotatedComplete,
        bytes,
      };
      entries.set(threadId, entry);
      totalBytes += bytes;
      evictOverflow();
      return true;
    },
    delete(threadId: string): void {
      const existing = entries.get(threadId);
      if (!existing) return;
      entries.delete(threadId);
      totalBytes -= existing.bytes;
    },
    clear(): void {
      entries.clear();
      totalBytes = 0;
    },
    size(): number {
      return entries.size;
    },
    bytes(): number {
      return totalBytes;
    },
  };
}

export type AnnotateMessagesResult<T = unknown> = {
  messages: T[];
  complete: boolean;
};

export type ThreadMessagesReadParams = {
  threadId: string;
  hasSince: boolean;
  hasCursor: boolean;
  hasTail: boolean;
  hasBefore: boolean;
  hasFrom: boolean;
  hasAroundMessageId?: boolean;
  since: string | null;
  cursor: string | null;
  tail: number | null;
  before: string | null;
  from: string | null;
  aroundMessageId?: string | null;
  limit: number;
};

export type ThreadMessagesReadResult =
  | { kind: "raw"; body: { messages: unknown[] } }
  | { kind: "stale"; status: 409; body: { error: string } }
  | { kind: "not_found"; status: 404; body: { error: string } }
  | { kind: "delta"; body: Record<string, unknown> };

/**
 * 统一的线程消息缓存读取编排：
 * 1. 先通过轻量内容摘要校验缓存新鲜度，未变化时直接短路返回；
 * 2. 内容变化时仅加载消息、定位分歧点，对变化后缀增量注解并扩展前缀哈希；
 * 3. `tail` / `before` 复用缓存的原始前缀哈希，且 `tail` 覆盖整段对话时不重复计算前缀哈希；
 * 4. 注解不完整（旧图超 LAZY_PER_CALL 或瞬时 DB 错误）时绝不将注解快照标记为完整缓存。
 */
export async function readCachedThreadMessages(options: {
  cache: ThreadMessagesCache;
  params: ThreadMessagesReadParams;
  loadDigest: () => Promise<{ digest: string; count: number }>;
  loadMessages: () => Promise<readonly unknown[]>;
  annotate: (messages: readonly unknown[]) => Promise<AnnotateMessagesResult>;
}): Promise<ThreadMessagesReadResult> {
  const { cache, params, loadDigest, loadMessages, annotate } = options;
  const { digest, count } = await loadDigest();
  const contentKey = `${digest}:${count}`;
  const cached = cache.get(params.threadId);
  const digestMatches = cached !== undefined && cached.digest === contentKey;

  const isPlainRead =
    !params.hasSince &&
    !params.hasCursor &&
    !params.hasTail &&
    !params.hasBefore &&
    !params.hasAroundMessageId &&
    !params.hasFrom;
  const isBefore = !isPlainRead && params.before !== null;
  const isAround =
    !isPlainRead &&
    !isBefore &&
    Boolean(params.hasAroundMessageId && params.aroundMessageId !== undefined);
  const isTail = !isPlainRead && !isBefore && !isAround && params.tail !== null;

  // 快速路径：摘要一致且已具备完整注解快照，直接短路（0 JSONB 传输、0 注解、0 哈希）
  if (digestMatches) {
    if (
      isPlainRead &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null
    ) {
      return { kind: "raw", body: { messages: [...cached.annotatedMessages] } };
    }
    if (
      !isPlainRead &&
      !isBefore &&
      !isAround &&
      !isTail &&
      !params.from &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null &&
      cached.annotatedPrefix !== null
    ) {
      return {
        kind: "delta",
        body: {
          ...messagesDelta(
            cached.annotatedMessages,
            params.since,
            params.cursor,
            cached.annotatedPrefix,
          ),
        },
      };
    }
  }

  const rawMessages = digestMatches ? cached.rawMessages : await loadMessages();
  const divergedAt =
    !digestMatches && cached !== undefined
      ? findDivergedIndex(cached.rawMessages, rawMessages)
      : undefined;
  const rawMessageBytes = digestMatches
    ? cached.rawMessageBytes
    : computeRawMessageBytes(
        rawMessages,
        cached !== undefined && divergedAt !== undefined
          ? {
              rawMessages: cached.rawMessages,
              rawMessageBytes: cached.rawMessageBytes,
              divergedAt,
            }
          : undefined,
      );

  let rawPrefix: readonly string[] | null = digestMatches
    ? cached.rawPrefix
    : cached?.rawPrefix
      ? extendPrefixHashes(
          cached.rawMessages,
          cached.rawPrefix,
          rawMessages,
          divergedAt,
        )
      : null;

  const ensureRawPrefix = (): readonly string[] => {
    if (rawPrefix === null) {
      rawPrefix = prefixHashes(rawMessages);
    }
    return rawPrefix;
  };

  const saveCache = (annotated?: {
    messages: readonly unknown[];
    prefix: readonly string[];
    complete: boolean;
  }) => {
    const latest = cache.get(params.threadId);
    if (
      latest !== undefined &&
      latest.digest !== contentKey &&
      latest.digest !== cached?.digest
    ) {
      // 并发慢读防覆盖：进入读取后已有其他请求写入不同摘要的新缓存，不回写较旧摘要。
      return;
    }
    const sameDigestLatest =
      latest !== undefined && latest.digest === contentKey ? latest : undefined;
    if (annotated) {
      const effectiveRawPrefix =
        rawPrefix ??
        sameDigestLatest?.rawPrefix ??
        (sameMessageReferences(rawMessages, annotated.messages)
          ? annotated.prefix
          : null);
      const keepSameLatestAnnotated =
        !annotated.complete &&
        Boolean(
          sameDigestLatest?.annotatedComplete &&
            sameDigestLatest.annotatedMessages !== null &&
            sameDigestLatest.annotatedPrefix !== null,
        );
      cache.set(params.threadId, {
        digest: contentKey,
        rawMessages,
        rawMessageBytes,
        rawPrefix: effectiveRawPrefix,
        annotatedMessages: annotated.complete
          ? annotated.messages
          : keepSameLatestAnnotated
            ? (sameDigestLatest?.annotatedMessages ?? null)
            : null,
        annotatedPrefix: annotated.complete
          ? annotated.prefix
          : keepSameLatestAnnotated
            ? (sameDigestLatest?.annotatedPrefix ?? null)
            : null,
        annotatedComplete: annotated.complete || keepSameLatestAnnotated,
      });
      return;
    }
    const baseAnnotatedSource =
      sameDigestLatest ?? (digestMatches ? cached : undefined);
    const keepAnnotated = Boolean(
      baseAnnotatedSource?.annotatedComplete &&
        baseAnnotatedSource.annotatedMessages !== null &&
        baseAnnotatedSource.annotatedPrefix !== null,
    );
    cache.set(params.threadId, {
      digest: contentKey,
      rawMessages,
      rawMessageBytes,
      rawPrefix: rawPrefix ?? sameDigestLatest?.rawPrefix ?? null,
      annotatedMessages: keepAnnotated
        ? (baseAnnotatedSource?.annotatedMessages ?? null)
        : null,
      annotatedPrefix: keepAnnotated
        ? (baseAnnotatedSource?.annotatedPrefix ?? null)
        : null,
      annotatedComplete: keepAnnotated,
    });
  };

  const ensureAnnotated = async (): Promise<{
    messages: readonly unknown[];
    prefix: readonly string[];
    complete: boolean;
  }> => {
    if (
      digestMatches &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null &&
      cached.annotatedPrefix !== null
    ) {
      return {
        messages: cached.annotatedMessages,
        prefix: cached.annotatedPrefix,
        complete: true,
      };
    }
    if (
      !digestMatches &&
      cached !== undefined &&
      divergedAt !== undefined &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null &&
      cached.annotatedPrefix !== null
    ) {
      const suffixRaw = rawMessages.slice(divergedAt);
      const suffixRes =
        suffixRaw.length === 0
          ? { messages: [] as unknown[], complete: true }
          : await annotate(suffixRaw);
      const nextAnnotated =
        divergedAt === 0
          ? suffixRes.messages
          : [
              ...cached.annotatedMessages.slice(0, divergedAt),
              ...suffixRes.messages,
            ];
      const nextPrefix = extendPrefixHashes(
        cached.annotatedMessages,
        cached.annotatedPrefix,
        nextAnnotated,
        divergedAt,
      );
      return {
        messages: nextAnnotated,
        prefix: nextPrefix,
        complete: suffixRes.complete,
      };
    }
    const res = await annotate(rawMessages);
    return {
      messages: res.messages,
      prefix: prefixHashes(res.messages),
      complete: res.complete,
    };
  };

  if (isPlainRead) {
    const ann = await ensureAnnotated();
    saveCache(ann);
    return { kind: "raw", body: { messages: [...ann.messages] } };
  }

  if (isBefore) {
    const rp = ensureRawPrefix();
    saveCache();
    const page = messagesPageBefore(rawMessages, params.before, params.limit, rp);
    if (!page) {
      return {
        kind: "stale",
        status: 409,
        body: { error: "History cursor is stale." },
      };
    }
    const { messages: pageMessages, ...pageMeta } = page;
    const annotatedPage =
      digestMatches &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null
        ? cached.annotatedMessages.slice(page.start, page.end)
        : (await annotate(pageMessages)).messages;
    return {
      kind: "delta",
      body: {
        ...pageMeta,
        messages: annotatedPage,
      },
    };
  }

  if (isAround) {
    const rp = ensureRawPrefix();
    saveCache();
    const page = messagesWindowAround(
      rawMessages,
      params.aroundMessageId ?? null,
      params.limit,
      rp,
    );
    if (!page) {
      return {
        kind: "not_found",
        status: 404,
        body: { error: "Message not found." },
      };
    }
    const { messages: pageMessages, ...pageMeta } = page;
    const annotatedPage =
      digestMatches &&
      cached.annotatedComplete &&
      cached.annotatedMessages !== null
        ? cached.annotatedMessages.slice(page.start, page.end)
        : (await annotate(pageMessages)).messages;
    return {
      kind: "delta",
      body: {
        ...pageMeta,
        messages: annotatedPage,
      },
    };
  }

  const fromSlice = sliceMessagesFromId(rawMessages, params.from);
  const windowStart = fromSlice?.start ?? 0;
  const windowed = fromSlice?.messages ?? rawMessages;

  if (isTail && params.tail !== null) {
    if (windowStart === 0) {
      const tailSlice = sliceTailMessages(rawMessages, params.tail);
      if (tailSlice.length < rawMessages.length) {
        const rp = ensureRawPrefix();
        saveCache();
        const start = rawMessages.length - tailSlice.length;
        const page = pageFromSlice(
          rawMessages,
          tailSlice,
          start,
          rawMessages.length,
          rp,
        );
        const annotatedPage =
          digestMatches &&
          cached.annotatedComplete &&
          cached.annotatedMessages !== null
            ? cached.annotatedMessages.slice(page.start, page.end)
            : (await annotate(page.messages)).messages;
        return {
          kind: "delta",
          body: {
            messages: annotatedPage,
            total: page.total,
            partial: true,
            hasMore: true,
            ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
          },
        };
      }
    } else {
      const page = tailMessagesPage(windowed, params.tail);
      if (page.hasMore) {
        saveCache();
        const annotatedPage =
          digestMatches &&
          cached.annotatedComplete &&
          cached.annotatedMessages !== null
            ? cached.annotatedMessages.slice(
                windowStart + page.start,
                windowStart + page.end,
              )
            : (await annotate(page.messages)).messages;
        return {
          kind: "delta",
          body: {
            messages: annotatedPage,
            total: page.total,
            partial: true,
            hasMore: true,
            ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
          },
        };
      }
    }
  }

  const ann = await ensureAnnotated();
  saveCache(ann);
  if (windowStart === 0) {
    return {
      kind: "delta",
      body: {
        ...messagesDelta(ann.messages, params.since, params.cursor, ann.prefix),
      },
    };
  }
  const windowedAnnotated = ann.messages.slice(windowStart);
  return {
    kind: "delta",
    body: {
      ...messagesDelta(windowedAnnotated, params.since, params.cursor),
    },
  };
}
