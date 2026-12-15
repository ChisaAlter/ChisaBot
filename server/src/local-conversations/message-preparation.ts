import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../shared/message-timestamp";

/**
 * 接入回放瘦身（DESIGN.md §83）。存下的每一轮 RUN_STARTED 都带着那一刻完整的 input：系统上下文（context）、
 * 工具定义（tools）和到那一刻为止的全部消息（messages）。n 轮就是 n 份，越聊越大——实测一段 35 轮的对话
 * 回放 3.4 MB（context 2.2 MB + tools 1 MB），打开 / 切换到它时浏览器要先下完这些。
 *
 * 客户端回放时只用 RUN_STARTED.input.messages 里「它还没有的那几条」（AG-UI `defaultApplyEvents`：按 id 找，
 * 有就跳过），context / tools 根本不看。所以：前面几轮 input 里已经出现过的消息不再重复发，context / tools 发空数组。
 * 客户端得到的消息列表和以前完全一样，只是少传了重复的部分。只改接入回放，不改存储，不改正在跑的那一轮的实时事件。
 */
export function slimReplay(events: readonly BaseEvent[]): BaseEvent[] {
  const seen = new Set<string>();
  return events.map((event) => {
    if (event.type !== EventType.RUN_STARTED) return event;
    const started = event as BaseEvent & {
      input?: {
        messages?: { id?: unknown }[];
        context?: unknown;
        tools?: unknown;
      };
    };
    const input = started.input;
    if (!input || typeof input !== "object") return event;
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const fresh = messages.filter(
      (message) => typeof message?.id !== "string" || !seen.has(message.id),
    );
    for (const message of messages)
      if (typeof message?.id === "string") seen.add(message.id);
    return {
      ...started,
      input: { ...input, messages: fresh, context: [], tools: [] },
    } as BaseEvent;
  });
}

/**
 * Which user message opened a stopped run (DOG-friction 2026-10-19).
 *
 * RUN_STARTED.input.messages is the *new* messages for that run — often the latest user
 * turn, sometimes several (inbox claim + send). Walk from the *latest* id in that input
 * back to the nearest user row (same rule as fallbackTurns). Using Math.min here used to
 * pin 「已停止」 to an earlier turn's reply when the input carried more than one user message.
 */
export function userMessageIdForStoppedRun(
  inputMessageIds: readonly string[],
  messages: readonly { id: string; role: string }[],
): string | null {
  const position = new Map(
    messages.map((message, index) => [message.id, index]),
  );
  const indexes = inputMessageIds
    .map((id) => position.get(id))
    .filter((index): index is number => index !== undefined);
  if (!indexes.length) return null;
  for (let at = Math.max(...indexes); at >= 0; at -= 1) {
    const message = messages[at];
    if (message?.role === "user") return message.id;
  }
  return null;
}

/** Errors also satisfy the existing history reader's platform-error contract. */
export class LocalConversationError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PlatformRequestError";
  }
}

export type LocalHistoryMessage = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
};

/** Headless turns use flat tools; HTTP keeps the canonical AG-UI message format. */
export function toLocalHistoryMessage(message: Message): LocalHistoryMessage {
  if (message.role !== "assistant") return { ...message };
  const { toolCalls, ...rest } = message;
  return {
    ...rest,
    ...(toolCalls
      ? {
          toolCalls: toolCalls.map((call) => ({
            id: call.id,
            name: call.function.name,
            args: call.function.arguments,
          })),
        }
      : {}),
  };
}

/** Saved history is authoritative: clients can append IDs but cannot rewrite old messages. */
export function mergeConversationMessages(
  stored: readonly Message[],
  incoming: readonly Message[],
): Message[] {
  const messages = [...stored];
  const known = new Set(stored.map((message) => message.id));
  for (const message of incoming) {
    if (known.has(message.id)) continue;
    known.add(message.id);
    // 保持 assistant(toolCalls) 与其 tool(toolCallId) 严格紧邻，避免运行中直插落库的用户消息插在工具调用与结果之间导致上游 API 400 或重发调用。
    if (
      message.role === "tool" &&
      "toolCallId" in message &&
      message.toolCallId
    ) {
      const toolCallId = message.toolCallId;
      const callIndex = messages.findIndex(
        (candidate) =>
          candidate.role === "assistant" &&
          candidate.toolCalls?.some((call) => call.id === toolCallId),
      );
      if (callIndex >= 0) {
        let insertAt = callIndex + 1;
        while (messages[insertAt]?.role === "tool") insertAt++;
        messages.splice(insertAt, 0, message);
        continue;
      }
    }
    messages.push(message);
  }
  return messages;
}

/**
 * 为本轮新入库消息同源盖服务端权威 UTC ISO 时间戳（CB-160）：
 * - 已落库的 `stored` 消息绝不改写；
 * - 同一 `messageId` 在 `incoming` 与 `visible` 上获得完全相同的字符串，避免 `prepareConversationMessages`
 *   的 `JSON.stringify` 比对把正常用户消息误判进 `privateIds`。
 */
export function stampTurnInputMessages(
  stored: readonly Message[],
  incoming: readonly Message[],
  visible: readonly Message[],
  options: {
    canonicalInbox?: ReadonlyMap<string, Message>;
    now?: () => string;
  } = {},
): { incoming: Message[]; visible: Message[] } {
  const storedIds = new Set(stored.map((message) => message.id));
  const stampedAtById = new Map<string, string>();
  const now = options.now ?? (() => new Date().toISOString());
  let turnTimestamp: string | undefined;
  const resolveTimestamp = (id: string): string => {
    const existing = stampedAtById.get(id);
    if (existing) return existing;
    const inboxTimestamp = readMessageCreatedAt(
      options.canonicalInbox?.get(id),
    );
    let resolved = inboxTimestamp;
    if (!resolved) {
      if (!turnTimestamp) turnTimestamp = now();
      resolved = turnTimestamp;
    }
    stampedAtById.set(id, resolved);
    return resolved;
  };
  const stampList = (list: readonly Message[]): Message[] =>
    list.map((message) => {
      if (storedIds.has(message.id)) return message;
      if (message.role !== "user" && message.role !== "assistant") {
        return message;
      }
      return withMessageCreatedAt(message, resolveTimestamp(message.id));
    });
  const stampedIncoming = stampList(incoming);
  const stampedVisible =
    visible === incoming ? stampedIncoming : stampList(visible);
  return { incoming: stampedIncoming, visible: stampedVisible };
}

/** 将本轮 `TEXT_MESSAGE_START` 权威时间贴回待落库的 `assistant` 消息，确保流式与存储完全一致。 */
export function applyAssistantTimestamps(
  messages: readonly Message[],
  createdAtById: ReadonlyMap<string, string>,
): Message[] {
  if (createdAtById.size === 0) return messages as Message[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "assistant") return message;
    const createdAt = createdAtById.get(message.id);
    if (!createdAt) return message;
    const stamped = withMessageCreatedAt(message, createdAt);
    if (stamped !== message) changed = true;
    return stamped;
  });
  return changed ? next : (messages as Message[]);
}

export function eventWithMetadata(
  event: BaseEvent,
  extra: Record<string, unknown>,
): BaseEvent {
  const keys = Object.keys(extra);
  if (keys.length === 0) return event;
  const record = event as BaseEvent & { metadata?: unknown };
  const existingMeta =
    record.metadata &&
    typeof record.metadata === "object" &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return {
    ...event,
    metadata: { ...existingMeta, ...extra },
  } as BaseEvent;
}

export function eventWithCreatedAt(
  event: BaseEvent,
  createdAt: string,
): BaseEvent {
  if (readMessageCreatedAt(event) === createdAt) return event;
  const record = event as BaseEvent & { metadata?: unknown };
  const existingMeta =
    record.metadata &&
    typeof record.metadata === "object" &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return {
    ...event,
    metadata: { ...existingMeta, createdAt },
  } as BaseEvent;
}

function isOmittedJsonValue(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol";
}

function hasCustomJson(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { toJSON?: unknown }).toJSON === "function"
  );
}

function areMessagesJsonEquivalent(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  if (depth > 32 || hasCustomJson(a) || hasCustomJson(b)) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  if (typeof a !== typeof b || typeof a !== "object") {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i++) {
      const av = isOmittedJsonValue(a[i]) ? null : a[i];
      const bv = isOmittedJsonValue(b[i]) ? null : b[i];
      if (!areMessagesJsonEquivalent(av, bv, depth + 1)) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    const k = keysB[i];
    if (k !== undefined && !isOmittedJsonValue(recB[k])) countB++;
  }
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k === undefined) continue;
    const va = recA[k];
    if (isOmittedJsonValue(va)) continue;
    const vb = recB[k];
    if (isOmittedJsonValue(vb) || !areMessagesJsonEquivalent(va, vb, depth + 1))
      return false;
    countA++;
  }
  return countA === countB;
}

/** A handoff's full task goes to the model, while only its optional summary joins the transcript. */
export function prepareConversationMessages(
  stored: readonly Message[],
  input: readonly Message[],
  persistedInput?: readonly Message[],
  pausedUserIds: ReadonlySet<string> = new Set(),
  recoveringOutputIds: ReadonlySet<string> = new Set(),
) {
  // Already-read supplements stay visible as history, but a later turn must not execute them.
  // Assistant calls and their tool results remain paired in the execution history.
  const execution = mergeConversationMessages(stored, input).filter(
    (message) => message.role !== "user" || !pausedUserIds.has(message.id),
  );
  const visible = mergeConversationMessages(stored, persistedInput ?? input);
  const visibleById = new Map(visible.map((message) => [message.id, message]));
  const inputIds = new Set(execution.map((message) => message.id));
  const privateIds = new Set(
    execution
      .filter((message) => {
        const visibleMessage = visibleById.get(message.id);
        if (message === visibleMessage) return false;
        return !areMessagesJsonEquivalent(message, visibleMessage);
      })
      .map((message) => message.id),
  );
  const privateTools = new Set(
    privateIds.size === 0
      ? []
      : execution.flatMap((message) =>
          privateIds.has(message.id) && message.role === "assistant"
            ? (message.toolCalls ?? []).map((call) => call.id)
            : [],
        ),
  );
  const project = (messages: readonly Message[]) => {
    const recovered = new Map(
      messages
        .filter((message) => recoveringOutputIds.has(message.id))
        .map((message) => [message.id, message]),
    );
    return mergeConversationMessages(
      visible.map((message) => recovered.get(message.id) ?? message),
      messages.filter(
        (message) => !inputIds.has(message.id) && message.role !== "system",
      ),
    );
  };
  // Snapshots also appear inside custom event/state payloads. Replace only known input message
  // objects; fresh outputs, tool results, and arbitrary domain state retain their original values.
  const sanitize = (value: unknown): unknown => {
    if (privateIds.size === 0) return value;
    if (Array.isArray(value))
      return value.map(sanitize).filter((item) => item !== undefined);
    if (!value || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (
      typeof object.id === "string" &&
      typeof object.role === "string" &&
      privateIds.has(object.id)
    ) {
      return visibleById.get(object.id);
    }
    return Object.fromEntries(
      Object.entries(object).map(([key, item]) => [key, sanitize(item)]),
    );
  };
  const event = (source: BaseEvent): BaseEvent | undefined => {
    if (privateIds.size > 0 || privateTools.size > 0) {
      const fields = source as BaseEvent & {
        messageId?: string;
        toolCallId?: string;
      };
      if (
        (fields.messageId && privateIds.has(fields.messageId)) ||
        (fields.toolCallId && privateTools.has(fields.toolCallId))
      )
        return undefined;
    }
    if (source.type === EventType.MESSAGES_SNAPSHOT) {
      const fields = source as BaseEvent & { messages?: Message[] };
      return {
        ...source,
        messages: project(fields.messages ?? []),
      } as BaseEvent;
    }
    if (privateIds.size === 0) return source;
    return sanitize(source) as BaseEvent;
  };
  return { execution, visible, project, sanitize, event };
}
