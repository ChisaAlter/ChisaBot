/**
 * CB-028（DESIGN.md §27）：DSH 模型出站边界读时裁剪历史回合「开场一句」过程话。
 *
 * 核心不变量：
 * 1. 只返回用于本次模型请求的只读投影视图，绝不修改输入数组、消息对象或 DSH 磁盘 Session 日志。
 * 2. 当前轮保护：默认绝不裁剪最后一条用户消息及其之后（`index >= lastUserIndex`），
 *    DSH 动态注入的 `source.kind === "runtime-context"` 不切分回合边界。
 * 3. 仅裁剪已闭合、含至少一个非记忆写入工作工具调用、且在最后一个工作工具及其 `tool` 结果之后
 *    存在非空实质 `assistant` 终段正文的历史回合。
 * 4. 携带 `tool-call` 的消息只移除 `type: "text"` 块，完整保留所有 `tool-call` 与 `tool` 结果配对；
 *    无 `tool-call` 的纯文本过渡消息整条省略，不留空 `assistant` 壳。
 */

export const MAX_PREAMBLE_CHARS = 400;

export const MEMORY_WRITE_TOOLS = new Set([
  "memory_save",
  "memory_update",
  "memory_log",
]);

export const STOPPED_EMPTY_REPLY_ID_PREFIX = "stopped-empty-reply:";

export const STOPPED_EMPTY_REPLY_TEXT =
  "抱歉，这一轮在形成完整回答前停止了，没有留下最终回答。已经完成的部分会保留；可以重试这一问题，或继续发新消息。";

const SUBSTANTIVE_TEXT_RE = /[^\s\-*_=~.·•…。—–─━]/u;
const DELIVERABLE_FENCE_RE = /```|^\s*~~~/m;

function isTurnStartUserMessage(message) {
  if (message?.role !== "user") return false;
  const kind = message.source?.kind;
  return kind === undefined || kind === "user";
}

function isWorkToolName(name) {
  return (
    typeof name === "string" && name.length > 0 && !MEMORY_WRITE_TOOLS.has(name)
  );
}

function extractAssistantText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  let text = "";
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}

function extractToolCalls(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter((block) => block?.type === "tool-call");
}

function hasSubstantiveText(text) {
  return typeof text === "string" && SUBSTANTIVE_TEXT_RE.test(text);
}

function isStoppedEmptyReplyMessage(message, text) {
  if (
    typeof message?.id === "string" &&
    message.id.startsWith(STOPPED_EMPTY_REPLY_ID_PREFIX)
  ) {
    return true;
  }
  const trimmed = text.trim();
  return (
    trimmed.startsWith(STOPPED_EMPTY_REPLY_ID_PREFIX) ||
    trimmed === STOPPED_EMPTY_REPLY_TEXT
  );
}

function shouldKeepPreambleContent(message, text, maxPreambleChars) {
  if (isStoppedEmptyReplyMessage(message, text)) return true;
  if (DELIVERABLE_FENCE_RE.test(text)) return true;
  return text.trim().length > maxPreambleChars;
}

function countTextChars(messages) {
  let chars = 0;
  for (const message of messages) {
    if (typeof message?.content === "string") {
      chars += message.content.length;
    } else if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block?.type === "text" && typeof block.text === "string") {
          chars += block.text.length;
        }
      }
    }
  }
  return chars;
}

/**
 * 与 `server/src/context-usage.ts` `estimateTokens` 口径一致：
 * 中日韩字符约 1 token / 字，其余约 4 字符 / token，每条消息加 16 字符格式开销；跳过图片/文件载荷。
 */
export function estimateMessageTokens(messages) {
  let cjk = 0;
  let other = 0;
  const visit = (value, depth) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === "string") {
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x3000) {
          other += 1;
          continue;
        }
        if (
          code <= 0x9fff ||
          (code >= 0xac00 && code <= 0xd7af) ||
          (code >= 0xf900 && code <= 0xfaff) ||
          (code >= 0xff00 && code <= 0xffef)
        ) {
          cjk += 1;
          continue;
        }
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
          const next = value.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            i += 1;
          }
        }
        other += 1;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      if (
        value.type === "image" ||
        value.type === "file" ||
        value.type === "binary"
      ) {
        return;
      }
      for (const key of [
        "content",
        "text",
        "name",
        "arguments",
        "args",
        "toolCalls",
        "function",
        "result",
      ]) {
        if (key in value) visit(value[key], depth + 1);
      }
    }
  };
  for (const message of messages) {
    visit(message, 0);
    other += 16;
  }
  return Math.round(cjk + other / 4);
}

/**
 * 内部投影：扫描回合边界并生成裁剪后的消息视图，不计算字符或 token 统计。
 *
 * @param {readonly unknown[]} messages
 * @param {{ protectCurrentTurn?: boolean; maxPreambleChars?: number }} [options]
 */
function projectPriorTurnPreambles(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      messages,
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const protectCurrentTurn = options.protectCurrentTurn ?? true;
  const maxPreambleChars = options.maxPreambleChars ?? MAX_PREAMBLE_CHARS;

  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (isTurnStartUserMessage(messages[i])) {
      userIndices.push(i);
    }
  }

  if (userIndices.length === 0) {
    return {
      messages,
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }
  if (protectCurrentTurn && userIndices.length < 2) {
    return {
      messages,
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const turnCount = protectCurrentTurn
    ? userIndices.length - 1
    : userIndices.length;

  const replacements = new Map();
  const omissions = new Set();
  let strippedTextMessages = 0;
  let omittedMessages = 0;

  for (let t = 0; t < turnCount; t += 1) {
    const turnStart = userIndices[t];
    const turnEnd =
      t + 1 < userIndices.length ? userIndices[t + 1] : messages.length;

    let lastWorkCallMsgIndex = -1;
    for (let i = turnStart + 1; i < turnEnd; i += 1) {
      const msg = messages[i];
      if (msg?.role !== "assistant") continue;
      const calls = extractToolCalls(msg);
      if (calls.some((call) => isWorkToolName(call.name))) {
        lastWorkCallMsgIndex = i;
      }
    }
    if (lastWorkCallMsgIndex === -1) continue;

    // 校验最后一个工作工具步的所有 tool-call 都在本回合内收到了对应的 tool 结果。
    const lastStepCalls = extractToolCalls(messages[lastWorkCallMsgIndex]);
    const requiredCallIds = new Set(
      lastStepCalls
        .map((call) => call.id)
        .filter((id) => typeof id === "string" && id.length > 0),
    );
    if (requiredCallIds.size === 0) continue;

    let lastWorkResultIndex = -1;
    const matchedCallIds = new Set();
    for (let j = lastWorkCallMsgIndex + 1; j < turnEnd; j += 1) {
      const msg = messages[j];
      if (msg?.role !== "tool") continue;
      const callId = msg.toolCallId ?? msg.source?.callId;
      if (typeof callId === "string" && requiredCallIds.has(callId)) {
        matchedCallIds.add(callId);
        if (j > lastWorkResultIndex) lastWorkResultIndex = j;
      }
    }
    if (
      matchedCallIds.size < requiredCallIds.size ||
      lastWorkResultIndex === -1
    ) {
      continue;
    }

    // 校验最后一个工作工具及其结果之后存在非空实质 assistant 终段正文（排除 CB-150 停止说明与纯分隔线）。
    let hasSubstantiveFinalAnswer = false;
    for (let k = lastWorkResultIndex + 1; k < turnEnd; k += 1) {
      const msg = messages[k];
      if (msg?.role !== "assistant") continue;
      const text = extractAssistantText(msg);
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

      const text = extractAssistantText(msg);
      if (shouldKeepPreambleContent(msg, text, maxPreambleChars)) continue;

      const calls = extractToolCalls(msg);
      if (calls.length > 0) {
        if (!Array.isArray(msg.content)) continue;
        const hasTextBlock = msg.content.some(
          (block) =>
            block?.type === "text" &&
            typeof block.text === "string" &&
            block.text.length > 0,
        );
        if (!hasTextBlock) continue;

        const nextContent = msg.content.filter(
          (block) => block?.type !== "text",
        );
        const nextMessage = {
          ...msg,
          content: nextContent,
          ...(msg.source?.replayState !== undefined
            ? {
                source: {
                  kind: "model",
                  provider: msg.source.provider,
                  model: msg.source.model,
                },
              }
            : {}),
        };
        replacements.set(i, nextMessage);
        strippedTextMessages += 1;
      } else if (typeof msg.content === "string") {
        omissions.add(i);
        omittedMessages += 1;
      } else if (
        Array.isArray(msg.content) &&
        msg.content.every((block) => block?.type === "text")
      ) {
        omissions.add(i);
        omittedMessages += 1;
      }
    }
  }

  if (replacements.size === 0 && omissions.size === 0) {
    return {
      messages,
      changed: false,
      strippedTextMessages: 0,
      omittedMessages: 0,
    };
  }

  const output = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (omissions.has(i)) continue;
    output.push(replacements.get(i) ?? messages[i]);
  }

  return {
    messages: output,
    changed: true,
    strippedTextMessages,
    omittedMessages,
  };
}

/**
 * 裁剪历史已闭合工作回合内的过程话并返回缩减度量。
 *
 * @param {readonly unknown[]} messages
 * @param {{ protectCurrentTurn?: boolean; maxPreambleChars?: number }} [options]
 */
export function stripPriorTurnPreamblesWithStats(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      messages,
      stats: {
        prunedMessages: 0,
        strippedTextMessages: 0,
        omittedMessages: 0,
        charsBefore: 0,
        charsAfter: 0,
        removedChars: 0,
        estimatedTokensBefore: 0,
        estimatedTokensAfter: 0,
        savedTokens: 0,
      },
    };
  }

  const projected = projectPriorTurnPreambles(messages, options);
  const charsBefore = countTextChars(messages);
  const estimatedTokensBefore = estimateMessageTokens(messages);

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
  const estimatedTokensAfter = estimateMessageTokens(projected.messages);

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
 * 返回裁剪掉历史回合过程话后的只读消息数组；若无可裁剪项则原样返回原引用。
 *
 * @param {readonly unknown[]} messages
 * @param {{ protectCurrentTurn?: boolean; maxPreambleChars?: number }} [options]
 */
export function stripPriorTurnPreambles(messages, options) {
  return projectPriorTurnPreambles(messages, options).messages;
}
