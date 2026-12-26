import type { Message, ToolCall } from "@ag-ui/client";

/**
 * 冷缓存语义压缩（借鉴 DS-Bot #4522 冷缓存压缩，无损）：
 * `skill_load` 的工具结果是技能全文，一旦加载完成、回合结束，全文在历史里每一轮都被重新计费，
 * 而模型在后续轮次几乎不会回头逐字引用——真需要时再 `skill_load` 一次即可拿到最新版。
 * 这里在发往模型的读时视图上，把保护窗外的历史 `skill_load` 工具结果压缩成一行 reload anchor：
 *   （技能「slug」的内容已折叠……）
 * 原始消息从不修改（与 preamble-prune 相同的读时裁剪纪律），`chisabot_local_threads.messages` 保持完整。
 *
 * 保护窗（与 DS-Bot 的「2 轮保护窗」语义一致）：
 * - 当前轮（最后一条 user 消息起）绝不压缩；
 * - 最近一个完整历史回合（上一用户回合）也不压缩——模型可能正在多轮技能执行流程中引用它；
 * - 更早的历史回合里，技能全文替换为 anchor，配对的 tool call 不删除（call/result 配对完整性不变）。
 */

/** skill_load 工具结果的可识别开头（与 skills-chisa/tools.ts 输出格式一致）。 */
const SKILL_RESULT_HEADER_RE = /^# 技能「[^\n]+」（([a-z0-9][a-z0-9-]{0,38}[a-z0-9])）/;

export type SkillContentPruneStats = {
  prunedResults: number;
  charsBefore: number;
  charsAfter: number;
};

function toolResultText(message: Message): string {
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

function reloadAnchor(slug: string): string {
  return `（技能「${slug}」的内容已折叠——它在本会话早些时候加载过；方法没记住时用 skill_load 重新加载最新版。）`;
}

/**
 * 把保护窗外的历史 skill_load 工具结果折叠成一行 anchor。
 * `protectTurns`：保留最近几个用户回合不折叠（默认 2：当前轮 + 上一完整历史回合）。
 * 消息 id 不改、tool call/result 配对不拆：压缩只替换 tool 结果的正文，调用本身仍在原位。
 */
export function pruneSkillLoadResults(
  messages: readonly Message[],
  options: { protectTurns?: number } = {},
): { messages: Message[]; stats: SkillContentPruneStats } {
  const protectTurns = Math.max(1, options.protectTurns ?? 2);
  const stats: SkillContentPruneStats = {
    prunedResults: 0,
    charsBefore: 0,
    charsAfter: 0,
  };

  // 找出所有 user 消息的位置；末尾 protectTurns 个用户回合为保护窗。
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  if (userIndices.length <= protectTurns) {
    return { messages: [...messages], stats };
  }
  // 保护窗起点：倒数第 protectTurns 条 user 消息的位置。
  const protectStart = userIndices[userIndices.length - protectTurns] ?? 0;

  // skill_load 调用的 id → 调用地（用于只折叠确有配对的 skill_load 结果）。
  const skillLoadCallIds = new Set<string>();
  for (const message of messages) {
    for (const call of toolCallsOf(message)) {
      if (call.function.name === "skill_load") skillLoadCallIds.add(call.id);
    }
  }
  if (skillLoadCallIds.size === 0) {
    return { messages: [...messages], stats };
  }

  let changed = false;
  const out = messages.map((message, index) => {
    if (message?.role !== "tool") return message;
    if (index >= protectStart) return message;
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId !== "string" || !skillLoadCallIds.has(toolCallId)) {
      return message;
    }
    const text = toolResultText(message);
    if (!text) return message;
    const match = SKILL_RESULT_HEADER_RE.exec(text);
    if (!match) return message;
    const slug = match[1] ?? "";
    if (!slug) return message;
    const anchor = reloadAnchor(slug);
    stats.prunedResults += 1;
    stats.charsBefore += text.length;
    stats.charsAfter += anchor.length;
    changed = true;
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string" || content === undefined) {
      return { ...message, content: anchor } as Message;
    }
    if (Array.isArray(content)) {
      return {
        ...message,
        content: [{ type: "text", text: anchor }],
      } as Message;
    }
    return { ...message, content: anchor } as Message;
  });

  if (!changed) return { messages: [...messages], stats };
  return { messages: out, stats };
}
