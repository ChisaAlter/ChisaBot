import type { Message } from "@ag-ui/core";
import { MessageSchema } from "@ag-ui/core/schemas";
import { isBotDeleted } from "@/lib/agents/deleted-guard";
import { tryClient } from "@/lib/client";
import { registerEnvironmentResetHook } from "@/lib/deployment/reset-environment-state";
import { applyStoredAnswer, type StoredSync } from "./thread-sync";

/**
 * The messages a thread already holds, for restoring a conversation somebody comes back to.
 *
 * A plain fail-closed function rather than a query. Nothing caches it — the transcript this seeds is
 * then owned by the running agent, so a cached copy would be a second version of the same
 * conversation — and an unreadable history is not a reason to keep somebody from typing. Every
 * failure returns nothing and lets the composer open.
 *
 * WHAT ARRIVES HERE IS NOT TRUSTED. This used to end `stored as Message[]`, which is a cast rather
 * than a check: whatever the history store held was handed to `setMessages` and then to every
 * projection that reads a transcript. A turn shaped differently reached a renderer that dereferenced
 * `toolCall.function.arguments` and took the whole conversation down with it. One bad turn made a
 * thread unreadable.
 *
 * So each turn is parsed against the schema AG-UI ships, and one that does not parse is left out.
 * Checked here rather than in a projection because there are several projections and one history:
 * fixing it in the reader that is closest to the wire is what makes every consumer safe at once.
 *
 * BUT `{id, name, args}` IS NOT A CORRUPTION, AND TREATING IT AS ONE DELETED REAL WORK. That shape
 * was read as damage from an interrupted run and dropped. It is how the runtime persists every tool
 * call it stores, so dropping it meant every turn in which a Bot used a tool vanished on reload: the
 * transcript kept the sentence the Bot wrote and lost the browsing that produced it, the inline
 * screen went with it, and the footer said some messages could not be read. Observed against a live
 * thread, where every browsing turn was counted unreadable and every one of them was well formed in
 * the store's own dialect.
 *
 * So it is translated rather than refused. The check stays for turns that really are malformed; a
 * reader is entitled to insist on one shape, but not to throw away the history because the writer
 * spells it another way.
 */

/**
 * What a read gives back: the turns that parsed, and how many did not.
 *
 * The count is returned rather than logged. A turn quietly missing from a record people read back is
 * worse than a visible failure — it is a conversation that reads as though it never had that message,
 * with nothing to say otherwise. The caller is expected to say so on screen.
 */
export type StoredThread = {
  messages: Message[];
  /** Zero on every ordinary read. Above zero means the history store holds something unreadable. */
  unreadable: number;
  /**
   * `"unavailable"` means the history endpoint failed or could not be read. It is not evidence that
   * the thread is empty or belongs to another project.
   */
  availability: "ready" | "unavailable";
  /** True when only a fast tail slice was returned; older history is loaded on demand. */
  partial?: boolean;
  /** Total rows the server reported for a partial read. */
  total?: number;
  /** Opaque server cursor for the page immediately before this slice. */
  olderCursor?: string;
};

const UNAVAILABLE_THREAD: StoredThread = {
  messages: [],
  unreadable: 0,
  availability: "unavailable",
};

/*
 * 首次读取的期限。以前是 1.5 秒：服务器稍慢（冷启动、长会话）就判定「无法加载」，于是聊天框上方出现
 * 「较早的消息暂时无法加载」，可实际上再等一两秒就读到了。首次读取完成前，第一条消息会排队等它，
 * 所以这里不能无限等：4 秒后先放行，读取失败再由 HISTORY_RETRY_DELAYS_MS 在后台继续重试。
 */
const THREAD_MESSAGES_DEADLINE_MS = 4000;
/** 后台重试与「重试」按钮用的期限：不挡住任何操作，可以等久一点。 */
export const THREAD_MESSAGES_RETRY_DEADLINE_MS = 45000;
/** 首次读取失败后，后台再试的间隔（毫秒）。全部失败、且会话里什么也没恢复出来时才提示。 */
export const HISTORY_RETRY_DELAYS_MS = [1500, 4000, 10000] as const;

type ReadThreadMessagesOptions = {
  /** Shorter only in tests; production uses the mount/send ordering deadline. */
  deadlineMs?: number;
  /** Initial fast-tail limit on cold start; omitted when reading the full thread. */
  tail?: number;
  /** Read only the server window starting at this message id (inclusive) when the server can find it. */
  from?: string;
};

/**
 * The turns that parse, kept in order, and a count of the ones that did not.
 *
 * Exported so it can be tested against real stored shapes without a server. Takes `unknown[]`
 * because that is honestly what the wire gives.
 *
 * THE ORIGINAL OBJECT IS KEPT, not `parsed.data`. Zod strips keys a schema does not name, so
 * returning the parsed copy would quietly drop anything the runtime carries and this file has not
 * heard of — turning a validation step into a silent rewrite of every message that passed. The parse
 * is asked whether the turn is well formed; it is not asked to decide what the turn contains.
 */
export function readableTurns(stored: readonly unknown[]): StoredThread {
  const messages: Message[] = [];
  let unreadable = 0;

  for (const turn of stored) {
    const candidate = withNormalisedToolCalls(
      withoutNullAssistantContent(turn),
    );
    if (MessageSchema.safeParse(candidate).success) {
      messages.push(candidate as Message);
    } else {
      unreadable += 1;
    }
  }

  return { messages, unreadable, availability: "ready" };
}

/**
 * An assistant turn whose content is `null`, read as one that simply has no content.
 *
 * The schema makes an assistant's content optional and does not allow it to be null, so the two say
 * the same thing and only one parses. A turn that called a tool and said nothing alongside it is
 * written exactly that way, so this dropped the browsing and kept nothing in its place: the same
 * loss the tool-call dialect caused, arriving by a different route.
 *
 * ASSISTANT ONLY. A user turn's content is required, and `content: null` there is not a message
 * somebody sent; it used to reach a projection and draw as a blank line, which is why it is refused
 * and counted rather than quietly shown. That decision stands.
 */
function withoutNullAssistantContent(turn: unknown): unknown {
  if (typeof turn !== "object" || turn === null) return turn;
  const record = turn as Record<string, unknown>;
  if (record.role !== "assistant" || record.content !== null) return turn;
  const { content: _dropped, ...rest } = record;
  return rest;
}

/** A tool call as the history store writes one. */
type StoredToolCall = { id?: unknown; name?: unknown; args?: unknown };

/**
 * The store's dialect for a tool call, in the shape AG-UI describes.
 *
 * `{id, name, args}` becomes `{id, type: "function", function: {name, arguments}}`. Only the array is
 * rebuilt and only when every entry is in that dialect: a turn already in AG-UI's shape is returned
 * untouched, and a mixed or unrecognised array is left exactly as it came so the parse below still
 * refuses it rather than this quietly inventing something.
 *
 * The rest of the message is spread through unchanged, for the same reason `parsed.data` is not used
 * anywhere here: a reader that rewrites what it does not recognise is worse than one that refuses it.
 */
function withNormalisedToolCalls(turn: unknown): unknown {
  if (typeof turn !== "object" || turn === null) return turn;
  const calls = (turn as { toolCalls?: unknown }).toolCalls;
  if (!Array.isArray(calls) || calls.length === 0) return turn;

  const isStoredDialect = (call: unknown): call is StoredToolCall =>
    typeof call === "object" &&
    call !== null &&
    "name" in call &&
    "args" in call &&
    !("function" in call);
  if (!calls.every(isStoredDialect)) return turn;

  return {
    ...(turn as Record<string, unknown>),
    toolCalls: calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: argumentsOf(call.args) },
    })),
  };
}

/**
 * The arguments, as a string, because that is what the protocol says they are.
 *
 * AG-UI types `arguments` as a string and the store is under no such obligation: it holds whatever
 * the run put there, which for a tool called with structured input is an object. Passing that through
 * produced a call that looked translated and still failed validation, so the turn was dropped anyway.
 * That is this whole function's bug one layer down, which is a good reason to be explicit here rather
 * than to trust the shapes to line up.
 *
 * A string is already right and is left exactly as it is, down to its whitespace: it may be a
 * fragment of a stream that was never valid JSON, and re-encoding it would change what the model
 * actually said. Anything else is encoded. `undefined` becomes `"{}"`, which is what a call with no
 * arguments means and what every reader of this field expects to parse.
 */
function argumentsOf(args: unknown): string {
  if (typeof args === "string") return args;
  if (args === undefined || args === null) return "{}";
  try {
    return JSON.stringify(args);
  } catch {
    // Circular, or something else that cannot be encoded. An empty object is a call the reader can
    // parse; a throw here would lose the whole conversation over one malformed argument list.
    return "{}";
  }
}

/*
 * 增量读存储（配合服务器 `…/messages?since=&cursor=`，见 server/src/thread-messages-delta.ts）。
 *
 * 每条对话在内存里记下服务器上次发来的原始行和它的 version / cursor（最多几条对话），下次读时带上：
 * 没变，服务器只回 `unchanged`，这里直接复用上次的结果（同一个数组，调用方的合并原样返回、不 setMessages）；
 * 只变了尾部，就只传尾部。调用方拿到的仍是整份，所以编辑 / 删除（服务器对不上前缀会回整份）、读失败、
 * 旧服务器（不回 version）的行为都和以前一样；回答对不上基准时丢掉基准、再整份读一次。
 */
const storedSyncs = new Map<string, StoredSync>();
const STORED_SYNC_LIMIT = 8;
const parsedRows = new WeakMap<readonly unknown[], StoredThread>();

/** 测试用：清掉所有对话的增量基准。 */
export function resetStoredSyncs(): void {
  storedSyncs.clear();
}

type StoredSnapshot = {
  rows: readonly unknown[];
  partial: boolean;
  total?: number;
  olderCursor?: string;
};

async function readStoredSnapshot(
  threadId: string,
  agentId: string | undefined,
  request: (path: string) => Promise<Response>,
  options: { tail?: number; from?: string } = {},
): Promise<StoredSnapshot | null> {
  if (isBotDeleted(agentId)) return null;
  const key = `${agentId ?? ""}\n${threadId}\n${options.from ?? ""}`;
  let base = storedSyncs.get(key) ?? null;
  for (;;) {
    const params = new URLSearchParams();
    if (agentId !== undefined) params.set("agentId", agentId);
    params.set("since", base?.version ?? "");
    if (options.from) params.set("from", options.from);
    if (base) params.set("cursor", base.cursor);
    else if (typeof options.tail === "number" && options.tail > 0)
      params.set("tail", String(Math.trunc(options.tail)));
    const response = await request(
      `/api/conversations/threads/${encodeURIComponent(threadId)}/messages?${params}`,
    );
    if (!response.ok) {
      storedSyncs.delete(key);
      return null;
    }
    const rawBody: unknown = await response.json();
    const record =
      rawBody !== null && typeof rawBody === "object"
        ? (rawBody as {
            partial?: unknown;
            total?: unknown;
            olderCursor?: unknown;
          })
        : null;
    const partial = record?.partial === true;
    const answer = applyStoredAnswer(base, rawBody);
    storedSyncs.delete(key);
    if (!answer) {
      if (!base) return null;
      base = null;
      continue;
    }
    if (!partial && answer.version && answer.cursor) {
      storedSyncs.set(key, {
        version: answer.version,
        cursor: answer.cursor,
        rows: answer.rows,
      });
      if (storedSyncs.size > STORED_SYNC_LIMIT) {
        const oldest = storedSyncs.keys().next().value;
        if (oldest !== undefined) storedSyncs.delete(oldest);
      }
    }
    return {
      rows: answer.rows,
      partial,
      ...(typeof record?.total === "number" ? { total: record.total } : {}),
      ...(typeof record?.olderCursor === "string"
        ? { olderCursor: record.olderCursor }
        : {}),
    };
  }
}

/**
 * 读一条对话存储里的原始行（整份，未解析）。`request` 由调用方给：恢复历史走 `tryClient`，
 * 顺序核对沿用它原来的 `fetch`（401 等处理不变）。非 2xx 返回 null；网络 / JSON 错误照常抛出。
 */
export async function readStoredRows(
  threadId: string,
  agentId: string | undefined,
  request: (path: string) => Promise<Response>,
  options: { from?: string } = {},
): Promise<readonly unknown[] | null> {
  const snapshot = await readStoredSnapshot(
    threadId,
    agentId,
    request,
    options,
  );
  return snapshot ? snapshot.rows : null;
}

export async function readThreadMessages(
  threadId: string,
  agentId: string,
  options: ReadThreadMessagesOptions = {},
): Promise<StoredThread> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadlineMs = options.deadlineMs ?? THREAD_MESSAGES_DEADLINE_MS;

  try {
    const read = async () => {
      const snapshot = await readStoredSnapshot(
        threadId,
        agentId,
        (path) => tryClient(path, { signal: controller.signal }),
        {
          ...(options.tail ? { tail: options.tail } : {}),
          ...(options.from ? { from: options.from } : {}),
        },
      );
      if (!snapshot) return UNAVAILABLE_THREAD;
      if (snapshot.partial) {
        return {
          ...readableTurns(snapshot.rows),
          partial: true,
          ...(snapshot.total !== undefined ? { total: snapshot.total } : {}),
          ...(snapshot.olderCursor
            ? { olderCursor: snapshot.olderCursor }
            : {}),
        };
      }
      // 服务器回 unchanged 时 rows 是上次那同一个数组：直接给上次的结果（同一批消息对象）。
      const known = parsedRows.get(snapshot.rows);
      if (known) return known;
      const parsed = readableTurns(snapshot.rows);
      parsedRows.set(snapshot.rows, parsed);
      return parsed;
    };

    const deadline = new Promise<StoredThread>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve(UNAVAILABLE_THREAD);
      }, deadlineMs);
    });

    return await Promise.race([read(), deadline]);
  } catch {
    return UNAVAILABLE_THREAD;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/** 冷启动首帧快速拉取的尾部消息条数；与路由预取及 ChannelChat 共享同一常量以保持 handoff 键一致。 */
export const INITIAL_TAIL_MESSAGES = 120;
/** 向上翻一页的默认条数；服务器同时按序列化体积收缩。 */
export const HISTORY_PAGE_MESSAGES = 120;

const PREFETCH_HANDOFF_TTL_MS = 10_000;

type PrefetchedThreadRead = {
  promise: Promise<StoredThread>;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

const prefetchedReads = new Map<string, PrefetchedThreadRead>();

function prefetchReadKey(
  threadId: string,
  agentId: string,
  tail?: number,
): string {
  return `${agentId}\n${threadId}\n${tail ?? ""}`;
}

/**
 * Start a single-use in-flight transcript read during route loading so `ChannelChat` can attach to
 * the exact same promise on mount without keeping any long-lived transcript cache.
 */
export function prefetchThreadMessages(
  threadId: string,
  agentId: string,
  options: Pick<ReadThreadMessagesOptions, "tail" | "deadlineMs"> & {
    ttlMs?: number;
  } = {},
): Promise<StoredThread> {
  const key = prefetchReadKey(threadId, agentId, options.tail);
  const existing = prefetchedReads.get(key);
  const now = Date.now();
  if (existing) {
    if (existing.expiresAt > now) return existing.promise;
    clearTimeout(existing.timer);
    prefetchedReads.delete(key);
  }
  const ttlMs = options.ttlMs ?? PREFETCH_HANDOFF_TTL_MS;
  const promise = readThreadMessages(threadId, agentId, {
    ...(options.tail !== undefined ? { tail: options.tail } : {}),
    ...(options.deadlineMs !== undefined
      ? { deadlineMs: options.deadlineMs }
      : {}),
  });
  const timer = setTimeout(() => {
    if (prefetchedReads.get(key)?.promise === promise) {
      prefetchedReads.delete(key);
    }
  }, ttlMs);
  prefetchedReads.set(key, {
    promise,
    expiresAt: now + ttlMs,
    timer,
  });
  return promise;
}

/** Consume and immediately delete an unexpired in-flight prefetch for `(threadId, agentId, tail)`. */
export function consumePrefetchedThreadMessages(
  threadId: string,
  agentId: string,
  options: Pick<ReadThreadMessagesOptions, "tail"> = {},
): Promise<StoredThread> | null {
  const key = prefetchReadKey(threadId, agentId, options.tail);
  const entry = prefetchedReads.get(key);
  if (!entry) return null;
  clearTimeout(entry.timer);
  prefetchedReads.delete(key);
  if (entry.expiresAt <= Date.now()) return null;
  return entry.promise;
}

/** 清理所有未消费的预取句柄与定时器（测试与切换运行环境共用）。 */
export function resetPrefetchedThreadMessages(): void {
  for (const entry of prefetchedReads.values()) clearTimeout(entry.timer);
  prefetchedReads.clear();
}

registerEnvironmentResetHook(() => {
  resetStoredSyncs();
  resetPrefetchedThreadMessages();
});

export type StoredThreadPage = StoredThread & {
  /** Server says there is still history before the page it returned. */
  hasMore?: boolean;
};

/**
 * Read one older page without touching the incremental full-thread sync cache.
 *
 * The cache in `readStoredSnapshot` means "the whole window this caller reconciles against". A page
 * before it is deliberately not written there: doing so would make a later delta read believe it
 * had a full baseline when it only holds one disconnected slice.
 */
export async function readEarlierThreadMessages(
  threadId: string,
  agentId: string,
  before: string,
  options: { limit?: number; deadlineMs?: number } = {},
): Promise<StoredThreadPage> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadlineMs = options.deadlineMs ?? THREAD_MESSAGES_DEADLINE_MS;
  const unavailable: StoredThreadPage = {
    ...UNAVAILABLE_THREAD,
    hasMore: false,
  };

  try {
    if (isBotDeleted(agentId)) return unavailable;
    const read = async (): Promise<StoredThreadPage> => {
      const params = new URLSearchParams();
      params.set("agentId", agentId);
      params.set("before", before);
      params.set(
        "limit",
        String(Math.trunc(options.limit ?? HISTORY_PAGE_MESSAGES)),
      );
      const response = await tryClient(
        `/api/conversations/threads/${encodeURIComponent(threadId)}/messages?${params}`,
        { signal: controller.signal },
      );
      if (!response.ok) return unavailable;
      const body: unknown = await response.json();
      if (!body || typeof body !== "object") return unavailable;
      const record = body as {
        messages?: unknown;
        total?: unknown;
        hasMore?: unknown;
        olderCursor?: unknown;
      };
      if (!Array.isArray(record.messages)) return unavailable;
      return {
        ...readableTurns(record.messages),
        partial: true,
        hasMore: record.hasMore === true,
        ...(typeof record.total === "number" ? { total: record.total } : {}),
        ...(typeof record.olderCursor === "string"
          ? { olderCursor: record.olderCursor }
          : {}),
      };
    };

    const deadline = new Promise<StoredThreadPage>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve(unavailable);
      }, deadlineMs);
    });

    return await Promise.race([read(), deadline]);
  } catch {
    return unavailable;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export type StoredThreadWindow = StoredThreadPage & {
  start?: number;
  end?: number;
  hasNewer?: boolean;
};

/**
 * Read a history window centered around `aroundMessageId` without touching the full-thread sync cache.
 */
export async function readAroundThreadMessages(
  threadId: string,
  agentId: string,
  aroundMessageId: string,
  options: { limit?: number; deadlineMs?: number } = {},
): Promise<StoredThreadWindow> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadlineMs = options.deadlineMs ?? THREAD_MESSAGES_DEADLINE_MS;
  const unavailable: StoredThreadWindow = {
    ...UNAVAILABLE_THREAD,
    hasMore: false,
    hasNewer: false,
  };

  try {
    if (isBotDeleted(agentId) || !aroundMessageId.trim()) return unavailable;
    const read = async (): Promise<StoredThreadWindow> => {
      const params = new URLSearchParams();
      params.set("agentId", agentId);
      params.set("aroundMessageId", aroundMessageId);
      params.set(
        "limit",
        String(Math.trunc(options.limit ?? HISTORY_PAGE_MESSAGES)),
      );
      const response = await tryClient(
        `/api/conversations/threads/${encodeURIComponent(threadId)}/messages?${params}`,
        { signal: controller.signal },
      );
      if (!response.ok) return unavailable;
      const body: unknown = await response.json();
      if (!body || typeof body !== "object") return unavailable;
      const record = body as {
        messages?: unknown;
        start?: unknown;
        end?: unknown;
        total?: unknown;
        hasMore?: unknown;
        hasNewer?: unknown;
        olderCursor?: unknown;
      };
      if (!Array.isArray(record.messages)) return unavailable;
      return {
        ...readableTurns(record.messages),
        partial: true,
        hasMore: record.hasMore === true,
        hasNewer: record.hasNewer === true,
        ...(typeof record.start === "number" ? { start: record.start } : {}),
        ...(typeof record.end === "number" ? { end: record.end } : {}),
        ...(typeof record.total === "number" ? { total: record.total } : {}),
        ...(typeof record.olderCursor === "string"
          ? { olderCursor: record.olderCursor }
          : {}),
      };
    };

    const deadline = new Promise<StoredThreadWindow>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        resolve(unavailable);
      }, deadlineMs);
    });

    return await Promise.race([read(), deadline]);
  } catch {
    return unavailable;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
