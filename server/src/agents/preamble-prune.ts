import type { Message, ToolCall } from "@ag-ui/client";
import {
  isStoppedEmptyReplyId,
  STOPPED_EMPTY_REPLY_ID_PREFIX,
  STOPPED_EMPTY_REPLY_TEXT,
} from "../../../shared/stopped-reply";
import { estimateTokens } from "../context-usage";

export { estimateTokens };

/**
 * CB-028（DESIGN.md §27）：服务端模型边界读时裁剪历史回合「开场一句」过程话。
 *
 * 核心不变量：
 * 1. 只作用于发往模型的临时消息视图，绝不修改 `chisabot_local_threads.messages` 或 `chisabot_local_events`。
 * 2. 当前轮保护：默认绝不裁剪最后一条 `role === "user"` 及其后（`index >= lastUserIndex`）；
 *    仅在调用方已经剥离当前轮用户输入（如 `dsh-runtime.ts` `migrationContext(previous)`）时才显式传
 *    `protectCurrentTurn: false`。
 * 3. 仅裁剪已闭合、含至少一个非记忆写入工作工具调用、且在最后一个工作工具及其 `tool` 结果之后存在
 *    非空实质 `assistant` 终段正文的历史回合。
 * 4. 与 `sanitizeSeededHistory` 双向兼容：不改任何消息 `id`，完整保留全部 `toolCalls` 与 `tool` 结果配对，
 *    无 `toolCalls` 的纯文本过渡消息整条省略，不留空 `assistant` 壳。
 */

export const MAX_PREAMBLE_CHARS = 400;

export const MEMORY_WRITE_TOOLS = new Set([
  "memory_save",
  "memory_update",
  "memory_log",
]);

const SUBSTANTIVE_TEXT_RE = /[^\s\-*_=~.·•…。—–─━]/u;
const DELIVERABLE_FENCE_RE = /```|^\s*~~~/m;

export type PrunePriorTurnPreamblesOptions = {
  /** 是否保护最后一条 user 消息及其之后的当前轮（默认 true）。 */
  protectCurrentTurn?: boolean;
  /** 过程话最大保留裁剪长度阈值（默认 400 字符；超过此长度视为实质正文保留不裁）。 */
  maxPreambleChars?: number;
};

export type PreamblePruneStats = {
  prunedMessages: number;
  strippedTextMessages: number;
  omittedMessages: number;
  charsBefore: number;
  charsAfter: number;
  removedChars: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  savedTokens: number;
};

function isWorkToolName(name: string | undefined): boolean {
  return (
    typeof name === "string" && name.length > 0 && !MEMORY_WRITE_TOOLS.has(name)
  );
}

function extractText(message: Message): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let text = "";
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        text += (part as { text: string }).text;
      }
    }
    return text;
  }
  return "";
}

function toolCallsOf(message: Message): readonly ToolCall[] {
  if (message.role !== "assistant") return [];
  return Array.isArray(message.toolCalls) ? message.toolCalls : [];
}

function hasSubstantiveText(text: string): boolean {
  return SUBSTANTIVE_TEXT_RE.test(text);
}

function isStoppedEmptyReplyMessage(message: Message, text: string): boolean {
  if (typeof message.id === "string" && isStoppedEmptyReplyId(message.id)) {
    return true;
  }
  const trimmed = text.trim();
  return (
    trimmed.startsWith(STOPPED_EMPTY_REPLY_ID_PREFIX) ||
    trimmed === STOPPED_EMPTY_REPLY_TEXT
  );
}

function shouldKeepPreambleContent(
  message: Message,
  text: string,
  maxPreambleChars: number,
): boolean {
  if (isStoppedEmptyReplyMessage(message, text)) return true;
  if (DELIVERABLE_FENCE_RE.test(text)) return true;
  return text.trim().length > maxPreambleChars;
}

function countTextChars(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) {
    total += extractText(message).length;
  }
  return total;
}

type ProjectedPriorTurnPreambles = {
  messages: Message[];
  changed: boolean;
  strippedTextMessages: number;
  omittedMessages: number;
};

function projectPriorTurnPreambles(
  messages: readonly Message[],
  options: PrunePriorTurnPreamblesOptions = {},
): ProjectedPriorTurnPreambles {
  const protectCurrentTurn = options.protectCurrentTurn ?? true;
  const maxPreambleChars = options.maxPreambleChars ?? MAX_PREAMBLE_CHARS;

  if (messages.length === 0) {
    return {
      messages: [...messages],
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") {
      userIndices.push(i);
    }
  }

  if (userIndices.length === 0) {
    return {
      messages: [...messages],
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }
  if (protectCurrentTurn && userIndices.length < 2) {
    return {
      messages: [...messages],
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const turnCount = protectCurrentTurn
    ? userIndices.length - 1
    : userIndices.length;

  const replacements = new Map<number, Message>();
  const omissions = new Set<number>();
  let strippedTextMessages = 0;
  let omittedMessages = 0;

  for (let t = 0; t < turnCount; t += 1) {
    const turnStart = userIndices[t];
    if (turnStart === undefined) continue;
    const turnEnd =
      t + 1 < userIndices.length
        ? (userIndices[t + 1] ?? messages.length)
        : messages.length;

    let lastWorkCallMsgIndex = -1;
    for (let i = turnStart + 1; i < turnEnd; i += 1) {
      const msg = messages[i];
      if (msg?.role !== "assistant") continue;
      if (toolCallsOf(msg).some((call) => isWorkToolName(call.function.name))) {
        lastWorkCallMsgIndex = i;
      }
    }
    if (lastWorkCallMsgIndex === -1) continue;

    const lastStepMsg = messages[lastWorkCallMsgIndex];
    if (!lastStepMsg) continue;
    const requiredCallIds = new Set(
      toolCallsOf(lastStepMsg)
        .map((call) => call.id)
        .filter((id) => typeof id === "string" && id.length > 0),
    );
    if (requiredCallIds.size === 0) continue;

    let lastWorkResultIndex = -1;
    const matchedCallIds = new Set<string>();
    for (let j = lastWorkCallMsgIndex + 1; j < turnEnd; j += 1) {
      const msg = messages[j];
      if (msg?.role !== "tool") continue;
      if (requiredCallIds.has(msg.toolCallId)) {
        matchedCallIds.add(msg.toolCallId);
        if (j > lastWorkResultIndex) lastWorkResultIndex = j;
      }
    }
    if (
      matchedCallIds.size < requiredCallIds.size ||
      lastWorkResultIndex === -1
    ) {
      continue;
    }

    let hasSubstantiveFinalAnswer = false;
    for (let k = lastWorkResultIndex + 1; k < turnEnd; k += 1) {
      const msg = messages[k];
      if (msg?.role !== "assistant") continue;
      const text = extractText(msg);
      if (isStoppedEmptyReplyMessage(msg, text)) continue;
      if (hasSubstantiveText(text)) {
        hasSubstantiveFinalAnswer = true;
        break;
      }
    }
    if (!hasSubstantiveFinalAnswer) continue;

    for (let i = turnStart + 1; i <= lastWorkCallMsgIndex; i += 1) {
      const msg = messages[i];
      if (msg?.role !== "assistant") continue;

      const text = extractText(msg);
      if (shouldKeepPreambleContent(msg, text, maxPreambleChars)) continue;

      const calls = toolCallsOf(msg);
      if (calls.length > 0) {
        if (text.length === 0) continue;
        replacements.set(i, {
          ...msg,
          content: "",
        });
        strippedTextMessages += 1;
      } else {
        omissions.add(i);
        omittedMessages += 1;
      }
    }
  }

  if (replacements.size === 0 && omissions.size === 0) {
    return {
      messages: [...messages],
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const output: Message[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (omissions.has(i)) continue;
    const candidate = replacements.get(i) ?? messages[i];
    if (candidate) output.push(candidate);
  }

  return {
    messages: output,
    changed: true,
    strippedTextMessages,
    omittedMessages,
  };
}

/**
 * 裁剪 AG-UI 历史已闭合工作回合内的过程话并返回字符与 `estimateTokens` 缩减统计。
 */
export function prunePriorTurnPreamblesWithStats(
  messages: readonly Message[],
  options: PrunePriorTurnPreamblesOptions = {},
): { messages: Message[]; stats: PreamblePruneStats } {
  const projected = projectPriorTurnPreambles(messages, options);
  const charsBefore = countTextChars(messages);
  const estimatedTokensBefore = estimateTokens(messages);

  if (!projected.changed) {
    return {
      messages: projected.messages,
      stats: {
        prunedMessages: 0,
        strippedTextMessages: 0,
        omittedMessages: 0,
        charsBefore,
        charsAfter: charsBefore,
        removedChars: 0,
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
        savedTokens: 0,
      },
    };
  }

  const charsAfter = countTextChars(projected.messages);
  const estimatedTokensAfter = estimateTokens(projected.messages);

  return {
    messages: projected.messages,
    stats: {
      prunedMessages:
        projected.strippedTextMessages + projected.omittedMessages,
      strippedTextMessages: projected.strippedTextMessages,
      omittedMessages: projected.omittedMessages,
      charsBefore,
      charsAfter,
      removedChars: Math.max(0, charsBefore - charsAfter),
      estimatedTokensBefore,
      estimatedTokensAfter,
      savedTokens: Math.max(0, estimatedTokensBefore - estimatedTokensAfter),
    },
  };
}

/**
 * 返回裁剪掉历史回合过程话后的 AG-UI 消息副本（不修改输入数组或消息对象）。
 */
export function prunePriorTurnPreambles(
  messages: readonly Message[],
  options?: PrunePriorTurnPreamblesOptions,
): Message[] {
  return projectPriorTurnPreambles(messages, options).messages;
}
