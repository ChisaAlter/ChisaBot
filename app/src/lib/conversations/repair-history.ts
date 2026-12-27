import type { Message } from "@ag-ui/core";
import { newId } from "../new-id";

/**
 * Insert explanatory tool results for unanswered tool calls before sending history to providers.
 */

const UNANSWERED =
  "This call produced no result: the surface was interrupted before it could answer. Do not assume it succeeded.";

/** A tool result message, which AG-UI models as its own role. */
type ToolResult = { role: "tool"; toolCallId: string };

function isToolResult(message: Message): message is Message & ToolResult {
  return message.role === "tool" && "toolCallId" in message;
}

/**
 * The same messages, with every tool call answered by a result that FOLLOWS it.
 *
 * Returns the original array when no repair is needed.
 *
 * POSITION IS THE WHOLE POINT, and it was the half this function did not check. It decided which
 * calls were answered by collecting every tool result in the array regardless of where it sat, so a
 * result stored BEFORE its own call marked that call answered and the array was returned untouched.
 * A provider matches a result to the call above it, so what it saw was a call with nothing after it:
 * `AI_MissingToolResultsError`, thrown while converting the prompt, which fails the whole
 * conversation rather than one turn. Every later message in that channel then failed the same way,
 * including "what is 2 plus 2" — the conversation was dead for good and said only that a tool result
 * was missing.
 *
 * Threads really are stored that way. Read back from the platform after a Bot handed work to another
 * Bot, the result sat three messages ahead of the call that produced it, and the same inversion held
 * for `ask_person` and for an MCP tool call; only the computer's own tools came back in order. So
 * this is not a hypothetical ordering: it is what a transcript looks like after using the features
 * this release is named for.
 *
 * An early result is MOVED rather than replaced, because it is the real one — "Handed to Knowledge"
 * says more than this function's apology ever could. Only a call with no result anywhere gets the
 * sentence below. A result whose call never appears at all is dropped: it answers nothing, and a
 * provider rejects it for the same reason it rejects the mirror image.
 */
export function repairUnansweredToolCalls(
  messages: ReadonlyArray<Message>,
  /*
   * Named so it cannot shadow the import it defaults to. A parameter called `newId` defaulting to
   * `newId()` resolves to itself and recurses until the stack goes, and it does so only on the
   * repair branch, which every test avoided by passing its own. Biome said so, as an unused import.
   */
  mintId: () => string = newId,
): ReadonlyArray<Message> {
  type Occurrence = {
    callId: string;
    ordinal: number;
    messageIndex: number;
  };
  const calls: Occurrence[] = [];
  const callsById = new Map<string, Occurrence[]>();
  messages.forEach((message, messageIndex) => {
    if (message.role !== "assistant") return;
    for (const call of message.toolCalls ?? []) {
      const list = callsById.get(call.id);
      const ordinal = list?.length ?? 0;
      const occurrence = { callId: call.id, ordinal, messageIndex };
      calls.push(occurrence);
      if (list) list.push(occurrence);
      else callsById.set(call.id, [occurrence]);
    }
  });

  /*
   * 重复 call id 的调用与结果按出现次序一一配对（DS-Bot #4787/#4806 同族）：第 N 个结果属于第 N 次
   * 调用，而不是「同 id 只要存在结果就算全部已答」。结果在调用之前到达时仍保留并按位置搬回其后；
   * 没有对应调用的多余结果、以及第二次出现的多余结果，照旧丢弃。
   */
  const resultCounts = new Map<string, number>();
  const misplaced = new Set<Message>();
  const earlyByCall = new Map<string, Message>();
  const answeredCall = new Set<string>();
  const occurrenceKey = (callId: string, ordinal: number) =>
    `${callId}\0${ordinal}`;

  messages.forEach((message, messageIndex) => {
    if (!isToolResult(message)) return;
    const id = message.toolCallId;
    const ordinal = resultCounts.get(id) ?? 0;
    resultCounts.set(id, ordinal + 1);
    const call = callsById.get(id)?.[ordinal];
    if (!call) {
      misplaced.add(message);
      return;
    }
    if (messageIndex > call.messageIndex) {
      answeredCall.add(occurrenceKey(id, ordinal));
      return;
    }
    if (!earlyByCall.has(occurrenceKey(id, ordinal))) {
      earlyByCall.set(occurrenceKey(id, ordinal), message);
    }
    misplaced.add(message);
  });

  const missing = calls.some(
    (call) => !answeredCall.has(occurrenceKey(call.callId, call.ordinal)),
  );
  if (!missing && misplaced.size === 0) return messages;

  const repaired: Message[] = [];
  const rebuiltCounts = new Map<string, number>();
  for (const message of messages) {
    if (misplaced.has(message)) continue;
    repaired.push(message);
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      const ordinal = rebuiltCounts.get(call.id) ?? 0;
      rebuiltCounts.set(call.id, ordinal + 1);
      const occurrence = callsById.get(call.id)?.[ordinal];
      if (!occurrence) continue;
      const key = occurrenceKey(call.id, occurrence.ordinal);
      if (answeredCall.has(key)) continue;
      const moved = earlyByCall.get(key);
      repaired.push(
        moved ??
          ({
            id: mintId(),
            role: "tool",
            toolCallId: call.id,
            content: UNANSWERED,
          } as Message),
      );
    }
  }

  return repaired;
}
