import { makePgArray } from "drizzle-orm/pg-core";
import { z } from "zod";
import { isRecordObject as isRecord } from "../../../shared/record-guards";
import { clipTitle } from "../bot-threads";
import {
  buildQueryGrams,
  isSessionSearchBackfillComplete,
} from "../channels/search-index";
import type { Database } from "../db/client";
import {
  IMPORTED_HISTORY_UNTRUSTED_SOURCE,
  isImportedThreadId,
  isImportedThreadState,
} from "../imported-history";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import { markUntrusted, withUntrustedNotice } from "../untrusted-content";

/**
 * 跨会话历史检索工具（`session_search`）。
 *
 * 允许机器人按关键词检索当前用户名下的其他主会话（`chisabot_local_threads`），
 * 严格按 `owner_user_id` 隔离并排除后台任务（`worker-*`）、侧边问答（`thread_kind = 'side'`）
 * 与当前正在进行的会话，避免把内部运行态或超长原始历史倾倒进上下文。
 */

const MAX_THREADS_SCANNED = 200;
/** 旧路径（索引尚未补建完成时）每页读取的线程数，避免一次把 200 个线程的完整 messages JSONB 读进内存。 */
export const LEGACY_SESSION_SEARCH_PAGE_SIZE = 20;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 20;
const MAX_EXCERPT_CHARS = 280;
const MAX_MESSAGE_SEGMENTS_PER_THREAD = 400;
const SEARCH_YIELD_BATCH_SIZE = 20;
const MAX_INDEXED_GRAM_TERMS = 8;
const MAX_INDEXED_CJK_BIGRAMS = 24;
const MAX_INDEXED_MESSAGES_PER_THREAD = 8;
const MAX_INDEXED_MESSAGE_ROWS = 600;

const DATA_URI_BASE64_PATTERN =
  /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{16,}/gi;
const LONG_BASE64_BLOB_PATTERN =
  /(?<![A-Za-z0-9_/-])[A-Za-z0-9+/]{128,}={0,2}(?![A-Za-z0-9_/-])/g;
const INTERNAL_MARKER_PATTERN = /⟦chisabot:[^⟧\n]+⟧[^\n]*/g;
const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD_PATTERN = /[a-z0-9][a-z0-9._@+-]*/g;

export type SessionSearchOptions = {
  database: Database;
  ownerUserId: string;
  currentThreadId?: string;
};

export type SessionThreadRow = {
  id: string;
  owner_user_id?: string;
  name: string | null;
  messages: unknown;
  thread_kind?: string | null;
  state?: unknown;
  is_imported?: boolean | null;
  updated_at: Date | string;
};

export type SessionSearchHit = {
  threadId: string;
  title: string;
  updatedAt: string;
  matchedExcerpt: string;
  isImported?: boolean;
  untrusted?: string;
};

type MessageSegment = {
  speaker: "用户" | "助手" | "记录";
  text: string;
};

type QueryTokens = {
  phrase: string;
  terms: string[];
  bigrams: string[];
};

function normalizeForMatch(text: string): string {
  return text.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

/** 剥离 base64 数据 URI、长编码串与内部工具结果标记，只保留可读对话文本。 */
export function scrubSessionText(raw: string): string {
  let text = raw;
  if (text.length >= 24 && /base64,/i.test(text)) {
    text = text.replace(DATA_URI_BASE64_PATTERN, " ");
  }
  if (text.length >= 128) {
    text = text.replace(LONG_BASE64_BLOB_PATTERN, " ");
  }
  if (text.includes("⟦chisabot:")) {
    text = text.replace(INTERNAL_MARKER_PATTERN, " ");
  }
  return text.replace(/\s+/g, " ").trim();
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return scrubSessionText(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      const cleaned = scrubSessionText(part);
      if (cleaned) parts.push(cleaned);
      continue;
    }
    if (!isRecord(part)) continue;
    // 只取文本段，跳过图片、二进制与内部附件元数据对象。
    if (
      part.type !== undefined &&
      part.type !== "text" &&
      part.type !== "input_text"
    ) {
      continue;
    }
    if (typeof part.text === "string") {
      const cleaned = scrubSessionText(part.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join(" ").trim();
}

function parseMessagesArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function extractSegments(
  rawMessages: unknown,
  needTitleFallback = true,
): {
  titleFallback: string;
  segments: MessageSegment[];
} {
  const entries = parseMessagesArray(rawMessages);
  const segments: MessageSegment[] = [];
  let titleFallback = "";
  const startIndex = Math.max(
    0,
    entries.length - MAX_MESSAGE_SEGMENTS_PER_THREAD,
  );
  const loopStart = needTitleFallback ? 0 : startIndex;

  for (let index = loopStart; index < entries.length; index += 1) {
    if (index < startIndex && titleFallback) {
      index = startIndex - 1;
      continue;
    }
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const role = typeof entry.role === "string" ? entry.role : "";
    if (role === "system" || role === "developer") continue;
    // 窗口之前的历史消息仅用于提取首条用户消息作为缺省标题，非用户消息可直接跳过正则清洗。
    if (index < startIndex && role !== "user") continue;
    const text = extractMessageText(entry.content);
    if (!text) continue;
    if (!titleFallback && role === "user") {
      titleFallback = clipTitle(text);
    }
    if (index < startIndex) continue;
    const speaker: MessageSegment["speaker"] =
      role === "user" ? "用户" : role === "assistant" ? "助手" : "记录";
    segments.push({ speaker, text });
  }

  return { titleFallback, segments };
}

/** 构造兼容中英文的检索词：保留英文整词、连续中文词串及其双字切片。 */
export function tokenizeSearchQuery(query: string): QueryTokens {
  const phrase = normalizeForMatch(query);
  if (!phrase) return { phrase: "", terms: [], bigrams: [] };

  const termSet = new Set<string>();
  const bigramSet = new Set<string>();

  for (const word of phrase.match(LATIN_WORD_PATTERN) ?? []) {
    if (word.length >= 2 || !CJK_CHAR_PATTERN.test(phrase)) {
      termSet.add(word);
    }
  }

  for (const run of phrase.match(CJK_RUN_PATTERN) ?? []) {
    termSet.add(run);
    if (run.length === 1) {
      bigramSet.add(run);
    } else {
      for (let i = 0; i + 1 < run.length; i += 1) {
        bigramSet.add(run.slice(i, i + 2));
      }
    }
  }

  if (termSet.size === 0 && bigramSet.size === 0) {
    termSet.add(phrase);
  }

  return {
    phrase,
    terms: [...termSet],
    bigrams: [...bigramSet],
  };
}

function scoreText(text: string, tokens: QueryTokens): number {
  const hay = normalizeForMatch(text);
  if (!hay || !tokens.phrase) return 0;

  let total = 0;
  if (hay.includes(tokens.phrase)) {
    total += 10;
  }

  let matchedTerms = 0;
  for (const term of tokens.terms) {
    if (hay.includes(term)) {
      matchedTerms += 1;
    }
  }
  if (tokens.terms.length > 0 && matchedTerms > 0) {
    total += (matchedTerms / tokens.terms.length) * 6;
  }

  let matchedBigrams = 0;
  for (const bg of tokens.bigrams) {
    if (hay.includes(bg)) {
      matchedBigrams += 1;
    }
  }
  if (tokens.bigrams.length > 0 && matchedBigrams > 0) {
    const ratio = matchedBigrams / tokens.bigrams.length;
    // 只有双字重合达到一定比例或已命中完整词串时才计分，降低长会话里的偶发误匹配。
    if (ratio >= 0.4 || matchedTerms > 0) {
      total += ratio * 3;
    }
  }

  return total;
}

function clipAroundMatch(
  text: string,
  tokens: QueryTokens,
  maxChars = MAX_EXCERPT_CHARS,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const lower = trimmed.toLocaleLowerCase();
  const candidates = [tokens.phrase, ...tokens.terms, ...tokens.bigrams].filter(
    (item) => item.length > 0,
  );
  let matchAt = -1;
  for (const needle of candidates) {
    const idx = lower.indexOf(needle);
    if (idx >= 0) {
      matchAt = idx;
      break;
    }
  }

  if (matchAt < 0) {
    return `${sliceSafe(trimmed, 0, maxChars - 1)}…`;
  }

  const headRoom = Math.min(80, Math.floor(maxChars / 3));
  let start = Math.max(0, matchAt - headRoom);
  let end = Math.min(trimmed.length, start + maxChars);
  if (end === trimmed.length) {
    start = Math.max(0, end - maxChars);
  }
  if (start > 0 && isLowSurrogate(trimmed.charCodeAt(start))) {
    start += 1;
  }
  if (end < trimmed.length && isHighSurrogate(trimmed.charCodeAt(end - 1))) {
    end -= 1;
  }

  const body = trimmed.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < trimmed.length ? "…" : "";
  return `${prefix}${body}${suffix}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceSafe(text: string, start: number, end: number): string {
  let safeEnd = Math.min(text.length, end);
  if (safeEnd > start && isHighSurrogate(text.charCodeAt(safeEnd - 1))) {
    safeEnd -= 1;
  }
  return text.slice(start, safeEnd);
}

type ScoredSessionHit = {
  hit: SessionSearchHit;
  score: number;
  updatedMs: number;
};

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type SessionThreadMetaRow = {
  id: string;
  owner_user_id?: string;
  name: string | null;
  thread_kind?: string | null;
  state?: unknown;
  is_imported?: boolean | null;
  updated_at: Date | string;
};

type IndexedSessionMessageRow = {
  thread_id: string;
  role: string;
  message_ord: number;
  body_text: string;
  owner_user_id?: string;
  name: string | null;
  thread_kind?: string | null;
  is_imported?: boolean | null;
  updated_at: Date | string;
};

type FirstUserMessageRow = {
  thread_id: string;
  body_text: string;
};

function scoreNormalizedThread(
  meta: SessionThreadMetaRow,
  titleFallback: string,
  segments: readonly MessageSegment[],
  tokens: QueryTokens,
  options: {
    ownerUserId: string;
    currentThreadId?: string;
  },
): ScoredSessionHit | null {
  if (!meta || typeof meta.id !== "string") return null;
  // 二次防线：即便上层查询返回了非主会话或跨用户行，也在这里强制剔除。
  if (
    meta.owner_user_id !== undefined &&
    meta.owner_user_id !== options.ownerUserId
  ) {
    return null;
  }
  if (
    meta.thread_kind !== undefined &&
    meta.thread_kind !== null &&
    meta.thread_kind !== "primary"
  ) {
    return null;
  }
  if (meta.id.startsWith("worker-")) return null;
  if (options.currentThreadId && meta.id === options.currentThreadId) {
    return null;
  }

  const clippedName = clipTitle(meta.name);
  const title = clippedName || titleFallback || "（没有文字的对话）";
  const titleScore = scoreText(title, tokens) * 1.4;

  let bestSegmentScore = 0;
  let bodyScoreSum = 0;
  const matchedSegments: {
    seg: MessageSegment;
    score: number;
    index: number;
  }[] = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (!seg) continue;
    const segScore = scoreText(seg.text, tokens);
    if (segScore > 0) {
      bodyScoreSum += segScore * 0.25;
      matchedSegments.push({ seg, score: segScore, index: idx });
      if (segScore > bestSegmentScore) {
        bestSegmentScore = segScore;
      }
    }
  }

  const combinedScore =
    titleScore + bestSegmentScore + Math.min(bodyScoreSum, 4);
  if (combinedScore <= 0) return null;

  matchedSegments.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.index - b.index,
  );
  const topTwo = matchedSegments.slice(0, 2);
  const perSnippetBudget =
    topTwo.length > 1
      ? Math.floor((MAX_EXCERPT_CHARS - 16) / 2)
      : MAX_EXCERPT_CHARS;
  const matchedExcerpt =
    topTwo.length > 0
      ? topTwo
          .map(
            (entry) =>
              `${entry.seg.speaker}: ${clipAroundMatch(entry.seg.text, tokens, perSnippetBudget)}`,
          )
          .join(" | ")
      : segments[0]
        ? `${segments[0].speaker}: ${clipAroundMatch(segments[0].text, tokens)}`
        : `标题命中：${title}`;
  const updatedDate = new Date(meta.updated_at);
  const updatedMs = Number.isFinite(updatedDate.getTime())
    ? updatedDate.getTime()
    : 0;
  const isImported =
    meta.is_imported === true ||
    isImportedThreadState(meta.state) ||
    isImportedThreadId(meta.id);
  const baseHit: SessionSearchHit = {
    threadId: meta.id,
    title: isImported
      ? markUntrusted(title, IMPORTED_HISTORY_UNTRUSTED_SOURCE)
      : title,
    updatedAt: Number.isFinite(updatedDate.getTime())
      ? updatedDate.toISOString()
      : new Date(0).toISOString(),
    matchedExcerpt: isImported
      ? markUntrusted(matchedExcerpt, IMPORTED_HISTORY_UNTRUSTED_SOURCE)
      : matchedExcerpt,
  };
  const hit: SessionSearchHit = isImported
    ? withUntrustedNotice(
        { ...baseHit, isImported: true },
        IMPORTED_HISTORY_UNTRUSTED_SOURCE,
        ["title", "matchedExcerpt"],
      )
    : baseHit;

  return {
    score: combinedScore,
    updatedMs,
    hit,
  };
}

function scoreSessionRow(
  row: SessionThreadRow,
  tokens: QueryTokens,
  options: {
    ownerUserId: string;
    currentThreadId?: string;
  },
): ScoredSessionHit | null {
  if (!row || typeof row.id !== "string") return null;
  if (
    row.owner_user_id !== undefined &&
    row.owner_user_id !== options.ownerUserId
  ) {
    return null;
  }
  if (
    row.thread_kind !== undefined &&
    row.thread_kind !== null &&
    row.thread_kind !== "primary"
  ) {
    return null;
  }
  if (row.id.startsWith("worker-")) return null;
  if (options.currentThreadId && row.id === options.currentThreadId) {
    return null;
  }

  const clippedName = clipTitle(row.name);
  const { titleFallback, segments } = extractSegments(
    row.messages,
    !clippedName,
  );
  return scoreNormalizedThread(row, titleFallback, segments, tokens, options);
}

function finalizeScoredHits(
  scored: ScoredSessionHit[],
  limit: number,
): SessionSearchHit[] {
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.updatedMs - a.updatedMs;
  });
  return scored.slice(0, limit).map((entry) => entry.hit);
}

/** 纯检索与排序逻辑，便于单测直接验证分词、打分、片段截取与隔离保护。 */
export function rankSessionRows(
  rows: readonly SessionThreadRow[],
  options: {
    ownerUserId: string;
    currentThreadId?: string;
    query: string;
    limit?: number;
  },
): SessionSearchHit[] {
  const tokens = tokenizeSearchQuery(options.query);
  if (!tokens.phrase) return [];
  const limit = Math.min(
    Math.max(Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT), 1),
    MAX_SEARCH_LIMIT,
  );

  const scored: ScoredSessionHit[] = [];
  for (const row of rows) {
    const entry = scoreSessionRow(row, tokens, options);
    if (entry) scored.push(entry);
  }
  return finalizeScoredHits(scored, limit);
}

/** 分批让出事件循环的异步检索排序：避免 200 条长会话 JSONB 清洗与打分持续占用主线程阻塞 SSE。 */
export async function rankSessionRowsAsync(
  rows: readonly SessionThreadRow[],
  options: {
    ownerUserId: string;
    currentThreadId?: string;
    query: string;
    limit?: number;
    batchSize?: number;
  },
): Promise<SessionSearchHit[]> {
  const tokens = tokenizeSearchQuery(options.query);
  if (!tokens.phrase) return [];
  const limit = Math.min(
    Math.max(Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT), 1),
    MAX_SEARCH_LIMIT,
  );
  const batchSize = Math.max(
    1,
    Math.floor(options.batchSize ?? SEARCH_YIELD_BATCH_SIZE),
  );

  const scored: ScoredSessionHit[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0 && index % batchSize === 0) {
      await yieldToEventLoop();
    }
    const row = rows[index];
    if (!row) continue;
    const entry = scoreSessionRow(row, tokens, options);
    if (entry) scored.push(entry);
  }
  return finalizeScoredHits(scored, limit);
}

const searchParameters = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1, "请提供要检索的关键词。")
    .max(300)
    .describe("要检索的关键词或短语（支持中文与英文）"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("最多返回条数，默认 5，上限 20"),
});

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; cause?: unknown; message?: unknown };
  if (err.code === "42P01") return true;
  if (
    typeof err.cause === "object" &&
    err.cause !== null &&
    (err.cause as { code?: unknown }).code === "42P01"
  ) {
    return true;
  }
  const message =
    error instanceof Error ? error.message : String(err.message ?? "");
  return /does not exist|no such table/i.test(message);
}

function isMissingThreadTableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "42P01") return true;
  const message =
    error instanceof Error
      ? error.message
      : String((error as { message?: unknown }).message ?? "");
  return /chisabot_local_threads.*does not exist|no such table/i.test(message);
}

/**
 * 构建 `channel_search_messages_grams_gin_idx` 可利用的 GIN 谓词：
 * - 英文 / 数字词串：按词使用 `@>`（要求命中该词的全部相邻 bigram，高选择性）；
 * - 中文长词串：额外使用 `&&` 覆盖双字切片，与 `scoreText` 的 bigram 召回保持一致；
 * - 多词查询用 `OR` 组合，交给 PostgreSQL GIN BitmapOr 扫描并由 JS 层精确打分。
 */
export function buildSessionSearchGramPredicate(
  tokens: QueryTokens,
  startParamIndex: number,
): { sql: string; params: string[] } | null {
  const clauses: string[] = [];
  const params: string[] = [];
  const seenGramKeys = new Set<string>();
  let nextIdx = startParamIndex;

  for (const term of tokens.terms.slice(0, MAX_INDEXED_GRAM_TERMS)) {
    const grams = buildQueryGrams(term);
    if (grams.length === 0) continue;
    const key = grams.join("\0");
    if (seenGramKeys.has(key)) continue;
    seenGramKeys.add(key);
    clauses.push(`csm.search_grams @> $${nextIdx}::text[]`);
    params.push(makePgArray(grams));
    nextIdx += 1;
  }

  const cjkBigrams = tokens.bigrams
    .filter((bg) => bg.length > 0)
    .slice(0, MAX_INDEXED_CJK_BIGRAMS);
  if (cjkBigrams.length > 1 || (clauses.length === 0 && cjkBigrams.length > 0)) {
    clauses.push(`csm.search_grams && $${nextIdx}::text[]`);
    params.push(makePgArray(cjkBigrams));
    nextIdx += 1;
  }

  if (clauses.length === 0) return null;
  return {
    sql: clauses.length === 1 ? (clauses[0] ?? "") : `(${clauses.join(" OR ")})`,
    params,
  };
}

export function buildIndexedSessionMessageQuery(input: {
  ownerUserId: string;
  currentThreadId: string | null;
  tokens: QueryTokens;
  maxPerThread?: number;
  maxRows?: number;
}): { sql: string; params: unknown[] } | null {
  const params: unknown[] = [input.ownerUserId];
  let currentFilter = "";
  if (input.currentThreadId) {
    params.push(input.currentThreadId);
    currentFilter = `\n         AND t.id <> $${params.length}`;
  }

  const gramPredicate = buildSessionSearchGramPredicate(
    input.tokens,
    params.length + 1,
  );
  if (!gramPredicate) return null;
  params.push(...gramPredicate.params);

  const maxPerThread = Math.max(
    1,
    Math.trunc(input.maxPerThread ?? MAX_INDEXED_MESSAGES_PER_THREAD),
  );
  const maxRows = Math.max(
    1,
    Math.trunc(input.maxRows ?? MAX_INDEXED_MESSAGE_ROWS),
  );
  params.push(maxPerThread, maxRows);
  const perThreadParam = params.length - 1;
  const maxRowsParam = params.length;

  const sql = `WITH ranked_messages AS (
       SELECT csm.thread_id,
              csm.role,
              csm.message_ord,
              csm.body_text,
              t.owner_user_id,
              t.name,
              t.thread_kind,
              t.updated_at,
              (t.state->'chisabotImport' IS NOT NULL) AS is_imported,
              ROW_NUMBER() OVER (
                PARTITION BY csm.thread_id
                ORDER BY csm.message_ord DESC
              ) AS rn
       FROM channel_search_messages csm
       INNER JOIN chisabot_local_threads t
         ON t.id = csm.thread_id
        AND t.owner_user_id = csm.owner_user_id
       WHERE csm.source_kind = 'direct'
         AND csm.owner_user_id = $1
         AND COALESCE(t.thread_kind, 'primary') = 'primary'
         AND t.id NOT LIKE 'worker-%'${currentFilter}
         AND ${gramPredicate.sql}
     )
     SELECT thread_id,
            role,
            message_ord,
            body_text,
            owner_user_id,
            name,
            thread_kind,
            updated_at,
            is_imported
     FROM ranked_messages
     WHERE rn <= $${perThreadParam}
     ORDER BY updated_at DESC, message_ord DESC
     LIMIT $${maxRowsParam}`;

  return { sql, params };
}

export function buildIndexedSessionTitleQuery(input: {
  ownerUserId: string;
  currentThreadId: string | null;
  limit?: number;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [input.ownerUserId];
  let currentFilter = "";
  if (input.currentThreadId) {
    params.push(input.currentThreadId);
    currentFilter = `\n       AND id <> $${params.length}`;
  }
  const limit = Math.max(1, Math.trunc(input.limit ?? MAX_THREADS_SCANNED));
  params.push(limit);

  const sql = `SELECT id,
            owner_user_id,
            name,
            thread_kind,
            updated_at,
            (state->'chisabotImport' IS NOT NULL) AS is_imported
     FROM chisabot_local_threads
     WHERE owner_user_id = $1
       AND COALESCE(thread_kind, 'primary') = 'primary'
       AND id NOT LIKE 'worker-%'${currentFilter}
       AND name IS NOT NULL
       AND btrim(name) <> ''
     ORDER BY updated_at DESC
     LIMIT $${params.length}`;

  return { sql, params };
}

async function querySessionSearchIndexed(
  sql: Database["$client"],
  options: {
    ownerUserId: string;
    currentThreadId: string | null;
    query: string;
    limit: number;
  },
): Promise<SessionSearchHit[]> {
  const tokens = tokenizeSearchQuery(options.query);
  if (!tokens.phrase) return [];

  const messageQuery = buildIndexedSessionMessageQuery({
    ownerUserId: options.ownerUserId,
    currentThreadId: options.currentThreadId,
    tokens,
  });
  const titleQuery = buildIndexedSessionTitleQuery({
    ownerUserId: options.ownerUserId,
    currentThreadId: options.currentThreadId,
  });

  const [messageRows, titleRows] = await Promise.all([
    messageQuery
      ? sql.unsafe<IndexedSessionMessageRow[]>(
          messageQuery.sql,
          messageQuery.params,
        )
      : Promise.resolve([] as IndexedSessionMessageRow[]),
    sql.unsafe<SessionThreadMetaRow[]>(titleQuery.sql, titleQuery.params),
  ]);

  const candidates = new Map<
    string,
    {
      meta: SessionThreadMetaRow;
      messages: { ord: number; seg: MessageSegment }[];
      firstUserText: string;
    }
  >();

  for (const row of messageRows) {
    if (!row || typeof row.thread_id !== "string") continue;
    const cleaned = scrubSessionText(row.body_text ?? "");
    if (!cleaned) continue;
    const speaker: MessageSegment["speaker"] =
      row.role === "user"
        ? "用户"
        : row.role === "assistant"
          ? "助手"
          : "记录";
    let entry = candidates.get(row.thread_id);
    if (!entry) {
      entry = {
        meta: {
          id: row.thread_id,
          owner_user_id: row.owner_user_id,
          name: row.name,
          thread_kind: row.thread_kind,
          is_imported: row.is_imported,
          updated_at: row.updated_at,
        },
        messages: [],
        firstUserText: "",
      };
      candidates.set(row.thread_id, entry);
    }
    entry.messages.push({
      ord: Number(row.message_ord ?? 0),
      seg: { speaker, text: cleaned },
    });
  }

  for (const row of titleRows) {
    if (!row || typeof row.id !== "string") continue;
    if (!candidates.has(row.id)) {
      candidates.set(row.id, {
        meta: row,
        messages: [],
        firstUserText: "",
      });
    }
  }

  // 对没有显式标题的命中线程，从 channel_search_messages 取首条用户消息作缺省标题，避免回表读 messages JSONB。
  const untitledThreadIds: string[] = [];
  for (const [threadId, entry] of candidates) {
    entry.messages.sort((a, b) => a.ord - b.ord);
    if (!clipTitle(entry.meta.name)) {
      untitledThreadIds.push(threadId);
    }
  }

  if (untitledThreadIds.length > 0) {
    const fallbackRows = await sql.unsafe<FirstUserMessageRow[]>(
      `SELECT DISTINCT ON (thread_id) thread_id, body_text
       FROM channel_search_messages
       WHERE source_kind = 'direct'
         AND owner_user_id = $1
         AND role = 'user'
         AND thread_id = ANY($2::text[])
       ORDER BY thread_id, message_ord ASC`,
      [options.ownerUserId, makePgArray(untitledThreadIds)],
    );
    for (const fb of fallbackRows) {
      const entry = candidates.get(fb.thread_id);
      if (!entry) continue;
      const cleaned = scrubSessionText(fb.body_text ?? "");
      if (cleaned) {
        entry.firstUserText = clipTitle(cleaned);
      }
    }
  }

  const scored: ScoredSessionHit[] = [];
  for (const entry of candidates.values()) {
    const titleFallback =
      entry.firstUserText ||
      clipTitle(
        entry.messages.find((item) => item.seg.speaker === "用户")?.seg.text ??
          "",
      );
    const hit = scoreNormalizedThread(
      entry.meta,
      titleFallback,
      entry.messages.map((item) => item.seg),
      tokens,
      {
        ownerUserId: options.ownerUserId,
        ...(options.currentThreadId
          ? { currentThreadId: options.currentThreadId }
          : {}),
      },
    );
    if (hit) scored.push(hit);
  }

  return finalizeScoredHits(scored, options.limit);
}

async function querySessionSearchLegacy(
  sql: Database["$client"],
  options: {
    ownerUserId: string;
    currentThreadId: string | null;
    query: string;
    limit: number;
  },
): Promise<SessionSearchHit[]> {
  const tokens = tokenizeSearchQuery(options.query);
  if (!tokens.phrase) return [];

  const scored: ScoredSessionHit[] = [];
  let scanned = 0;
  let cursor: { updatedAt: string; id: string } | null = null;

  while (scanned < MAX_THREADS_SCANNED) {
    const pageSize = Math.min(
      LEGACY_SESSION_SEARCH_PAGE_SIZE,
      MAX_THREADS_SCANNED - scanned,
    );
    const params: unknown[] = [options.ownerUserId];
    let filters = "";
    if (options.currentThreadId) {
      params.push(options.currentThreadId);
      filters += `\n           AND id <> $${params.length}`;
    }
    if (cursor) {
      params.push(cursor.updatedAt, cursor.id);
      filters += `\n           AND (updated_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
    }
    params.push(pageSize);

    const rows = await sql.unsafe<SessionThreadRow[]>(
      `SELECT id, owner_user_id, name, messages, thread_kind, updated_at,
              (state->'chisabotImport' IS NOT NULL) AS is_imported
       FROM chisabot_local_threads
       WHERE owner_user_id = $1
         AND COALESCE(thread_kind, 'primary') = 'primary'
         AND id NOT LIKE 'worker-%'${filters}
       ORDER BY updated_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );
    if (rows.length === 0) break;

    for (const row of rows) {
      if (!row) continue;
      const entry = scoreSessionRow(row, tokens, {
        ownerUserId: options.ownerUserId,
        ...(options.currentThreadId
          ? { currentThreadId: options.currentThreadId }
          : {}),
      });
      if (entry) scored.push(entry);
    }

    scanned += rows.length;
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1];
    if (!last) break;
    const updatedDate = new Date(last.updated_at);
    cursor = {
      updatedAt: Number.isFinite(updatedDate.getTime())
        ? updatedDate.toISOString()
        : new Date(0).toISOString(),
      id: last.id,
    };
    await yieldToEventLoop();
  }

  return finalizeScoredHits(scored, options.limit);
}

/** 创建跨会话检索工具（按 ownerUserId 严格隔离，仅检索主会话）。 */
export function createSessionSearchTools({
  database,
  ownerUserId,
  currentThreadId,
}: SessionSearchOptions): GrantedTool[] {
  const sql = database.$client;

  return [
    {
      name: "session_search",
      ref: "conversations/session_search",
      effect: "read",
      description:
        "跨会话历史检索：按关键词搜索当前用户名下的其他主对话（不含后台任务与侧边问答），返回会话 threadId、标题、更新时间与命中摘要片段。当用户提到以前在别的对话里讨论过的事情、决定或上下文时使用；只返回摘要片段，不会一次性倾倒整段历史。",
      parameters: searchParameters,
      async execute(args) {
        const cleanOwner = ownerUserId.trim();
        if (!cleanOwner) {
          return `${REFUSAL_MARKER} session_search 缺少有效用户信息。`;
        }
        const parsed = searchParameters.safeParse(args);
        if (!parsed.success) {
          return `${REFUSAL_MARKER} session_search 参数不对：${parsed.error.issues[0]?.message ?? ""}`;
        }

        const limit = Math.min(
          Math.max(parsed.data.limit ?? DEFAULT_SEARCH_LIMIT, 1),
          MAX_SEARCH_LIMIT,
        );
        const cleanCurrent = currentThreadId?.trim() || null;

        let results: SessionSearchHit[];
        try {
          let backfillComplete = false;
          try {
            backfillComplete = await isSessionSearchBackfillComplete(sql);
          } catch (error) {
            if (!isMissingTableError(error)) throw error;
          }

          if (backfillComplete) {
            try {
              results = await querySessionSearchIndexed(sql, {
                ownerUserId: cleanOwner,
                currentThreadId: cleanCurrent,
                query: parsed.data.query,
                limit,
              });
            } catch (error) {
              if (!isMissingTableError(error)) throw error;
              results = await querySessionSearchLegacy(sql, {
                ownerUserId: cleanOwner,
                currentThreadId: cleanCurrent,
                query: parsed.data.query,
                limit,
              });
            }
          } else {
            results = await querySessionSearchLegacy(sql, {
              ownerUserId: cleanOwner,
              currentThreadId: cleanCurrent,
              query: parsed.data.query,
              limit,
            });
          }
        } catch (error) {
          if (isMissingThreadTableError(error)) {
            return JSON.stringify(
              {
                total: 0,
                results: [],
                message: "当前没有可检索的过往会话。",
              },
              null,
              2,
            );
          }
          throw error;
        }

        if (results.length === 0) {
          return JSON.stringify(
            {
              total: 0,
              results: [],
              message: "没有找到匹配的过往会话。",
            },
            null,
            2,
          );
        }

        return JSON.stringify(
          {
            total: results.length,
            results,
          },
          null,
          2,
        );
      },
    },
  ];
}
