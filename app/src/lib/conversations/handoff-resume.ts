import type { Message, ToolCall } from "@ag-ui/core";
import {
  awaitHandoff,
  forgetHandoff,
  hasActiveHandoff,
  type PendingHandoff,
} from "@/lib/computers/handoff";
import { newId } from "@/lib/new-id";
import { repairUnansweredToolCalls } from "./repair-history";

export type HandoffAgent = {
  messages: Message[];
  isRunning: boolean;
  setMessages: (messages: Message[]) => void;
};

/**
 * A tool result as text. AG-UI 1.0 lets a tool message carry content parts as well as a string;
 * the placeholders and transport failures this file looks for are only ever text.
 */
function toolText(message: Extract<Message, { role: "tool" }>): string {
  return typeof message.content === "string"
    ? message.content
    : message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
}

/** These are transport placeholders / retryable transport failures, never accepted results. */
function needsAnswer(message: Message): boolean {
  if (message.role !== "tool") return false;
  const content = toolText(message);
  if (content.trim() === "Forwarded to client") return true;
  try {
    const result: unknown = JSON.parse(content);
    if (result === "Forwarded to client") return true;
    return Boolean(
      result &&
        typeof result === "object" &&
        "ok" in result &&
        result.ok === false &&
        (("reconnecting" in result && result.reconnecting === true) ||
          ("snapshotRequired" in result && result.snapshotRequired === true)),
    );
  } catch {
    return false;
  }
}

type PendingCallOccurrence = {
  call: ToolCall;
  ordinal: number;
  messageIndex: number;
};

function toolResultMessageIndexes(
  messages: readonly Message[],
  toolCallId: string,
): number[] {
  const indexes: number[] = [];
  messages.forEach((message, index) => {
    if (
      message.role === "tool" &&
      "toolCallId" in message &&
      (message as { toolCallId?: unknown }).toolCallId === toolCallId
    ) {
      indexes.push(index);
    }
  });
  return indexes;
}

function callOccurrences(
  messages: readonly Message[],
  toolCallId: string,
): PendingCallOccurrence[] {
  const occurrences: PendingCallOccurrence[] = [];
  let ordinal = 0;
  messages.forEach((message, messageIndex) => {
    if (message.role !== "assistant") return;
    for (const call of message.toolCalls ?? []) {
      if (call.id !== toolCallId) continue;
      occurrences.push({ call, ordinal, messageIndex });
      ordinal += 1;
    }
  });
  return occurrences;
}

function acceptedResultAt(
  messages: readonly Message[],
  toolCallId: string,
  ordinal: number,
): boolean {
  const indexes = toolResultMessageIndexes(messages, toolCallId);
  const at = indexes[ordinal];
  if (at === undefined) return false;
  const message = messages[at];
  return message?.role === "tool" && !needsAnswer(message);
}

/**
 * 找出这次 handoff 还在等结果的那次调用。重复 call id 时不能只看第一个同名调用——
 * 第一个已经回答、第二个还在等时，取真正没回答的那次（按出现次序与结果消息配对，同 #1006）。
 */
function findPendingOccurrence(
  messages: Message[],
  pending: PendingHandoff,
): PendingCallOccurrence | null {
  const allowed = [
    "computer_request_help",
    "computer_navigate",
    "computer_read",
    "computer_snapshot",
  ];
  for (const occurrence of callOccurrences(messages, pending.toolCallId)) {
    if (!allowed.includes(occurrence.call.function.name)) continue;
    if (acceptedResultAt(messages, pending.toolCallId, occurrence.ordinal)) {
      continue;
    }
    return occurrence;
  }
  return null;
}

export function findPendingTool(
  messages: Message[],
  pending: PendingHandoff,
): ToolCall | null {
  return findPendingOccurrence(messages, pending)?.call ?? null;
}

/** Resume the restored call on its original channel agent; never add a new user task. */
export async function resumeHandoffTask(
  botId: string,
  pending: PendingHandoff,
  agent: HandoffAgent,
  run: () => Promise<unknown>,
  signal?: AbortSignal,
) {
  const hasCall = agent.messages.some(
    (m) =>
      m.role === "assistant" &&
      m.toolCalls?.some((c) => c.id === pending.toolCallId),
  );
  if (!hasCall) throw new Error("移交的工具调用不在此对话中。");
  const pendingAtStart = findPendingOccurrence(agent.messages, pending);
  if (!pendingAtStart) throw new Error("此工具调用已回答。");
  if (agent.isRunning || hasActiveHandoff(botId, pending.requestId))
    throw new Error("此任务已在运行。");
  const result = await awaitHandoff(botId, pending.requestId, signal);
  if (signal?.aborted) return;
  if (result.reconnecting || result.snapshotRequired)
    throw new Error(
      String(
        result.reason ?? "The computer could not be reached. Retry to resume.",
      ),
    );
  // Another handler/tab may have supplied the result while we waited. Keep accepted work accepted.
  const pendingAfter = findPendingOccurrence(agent.messages, pending);
  if (!pendingAfter) return;
  const target = pendingAfter.ordinal;
  // 只移除这次调用自己的待答占位结果，不能误删同 id 另一次调用的占位。
  const targetResultIndex = toolResultMessageIndexes(
    agent.messages,
    pending.toolCallId,
  )[target];
  const messages = agent.messages.filter((message, index) => {
    if (index !== targetResultIndex) return true;
    return !(message.role === "tool" && needsAnswer(message));
  });
  const caller = callOccurrences(messages, pending.toolCallId).find(
    (occurrence) => occurrence.ordinal === target,
  );
  const callerIndex = caller?.messageIndex ?? -1;
  const remainingResults = toolResultMessageIndexes(
    messages,
    pending.toolCallId,
  ).slice(0, target);
  const insertAfter = Math.max(callerIndex, ...remainingResults);
  messages.splice(insertAfter + 1, 0, {
    id: newId(),
    role: "tool",
    toolCallId: pending.toolCallId,
    content: JSON.stringify(result),
  });
  agent.setMessages([...repairUnansweredToolCalls(messages)]);
  forgetHandoff(botId, pending.requestId);
  await run();
}
