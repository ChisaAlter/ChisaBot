export type ToolState = "running" | "done" | "error";

export type ChatMessage =
  | {
      kind: "user";
      id: string;
      role: string;
      text: string;
      mine: boolean;
      streaming?: boolean;
    }
  | {
      kind: "assistant";
      id: string;
      role: string;
      text: string;
      mine: boolean;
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
    };

export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      return typeof record.text === "string" ? record.text : "";
    })
    .join("");
}

function toolName(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "工具";
  const call = raw as Record<string, unknown>;
  const fn = call.function as Record<string, unknown> | undefined;
  return typeof fn?.name === "string" && fn.name ? fn.name : "工具";
}

function toolCallId(raw: unknown, fallback: string): string {
  if (!raw || typeof raw !== "object") return fallback;
  const call = raw as Record<string, unknown>;
  return typeof call.id === "string" && call.id ? call.id : fallback;
}

function toolRowsForAssistant(row: Record<string, unknown>): ChatMessage[] {
  if (!Array.isArray(row.toolCalls)) return [];
  const rows: ChatMessage[] = [];
  row.toolCalls.forEach((call, index) => {
    const callId = toolCallId(call, `${String(row.id)}:tool:${index}`);
    rows.push({
      kind: "tool",
      id: `tool:${callId}`,
      callId,
      role: "tool",
      text: "",
      mine: false,
      toolName: toolName(call),
      toolState: "done",
    });
  });
  return rows;
}

/** Translate the history rows the server stores into the typed rows the native transcript renders. */
export function readableMessage(raw: unknown): ChatMessage[] {
  if (!raw || typeof raw !== "object") return [];
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.role !== "string") return [];
  const text = textOfContent(row.content);
  if (row.role === "user") {
    if (!text) return [];
    return [{ kind: "user", id: row.id, role: row.role, text, mine: true }];
  }
  if (row.role === "assistant") {
    const rows: ChatMessage[] = [];
    if (text)
      rows.push({
        kind: "assistant",
        id: row.id,
        role: row.role,
        text,
        mine: false,
      });
    rows.push(...toolRowsForAssistant(row));
    return rows;
  }
  if (row.role === "tool") {
    const callId =
      typeof row.toolCallId === "string" && row.toolCallId
        ? row.toolCallId
        : row.id;
    if (!text) return [];
    return [
      {
        kind: "tool",
        id: `tool-result:${row.id}`,
        callId,
        role: "tool",
        text: text.length > 240 ? `${text.slice(0, 240)}…` : text,
        mine: false,
        toolName: "工具结果",
        toolState: "done",
      },
    ];
  }
  return [];
}

/** History is oldest → newest on the wire; an inverted chat list is newest first. */
export function historyNewestFirst(rows: readonly unknown[]): ChatMessage[] {
  const chronological = rows.flatMap(readableMessage);
  return chronological.reverse();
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

/** Apply the AG-UI events this pilot renders. Unknown events are deliberately ignored. */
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
      if (messages.some((m) => m.id === messageId)) {
        return replaceMessage(messages, messageId, (m) =>
          m.kind === "assistant" ? { ...m, text: "", streaming: true } : m,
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
    return replaceMessage(messages, messageId, (m) =>
      m.kind === "assistant" ? { ...m, streaming: false } : m,
    );
  }

  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
  if (!callId) return [...messages];
  if (type === "TOOL_CALL_START") {
    const name =
      typeof event.toolCallName === "string" && event.toolCallName
        ? event.toolCallName
        : "工具";
    const row: ChatMessage = {
      kind: "tool",
      id: `tool:${callId}`,
      callId,
      role: "tool",
      text: "",
      mine: false,
      toolName: name,
      toolState: "running",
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
    return replaceTool(messages, callId, (m) => ({
      ...m,
      text: text
        ? text.length > 240
          ? `${text.slice(0, 240)}…`
          : text
        : m.text,
      toolState: "done",
    }));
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
