/**
 * 跨核心上下文交接统一构建模块：
 * 被 `dsh-runtime.ts`（`migrationContext`）与 `provider-core-runtime.ts`（`buildCrossCoreHandoffPacket`）共同使用。
 *
 * 安全不变量：
 * 1. 所有外部来源、历史助手回复、历史工具输出、历史与当前子代理/工人回报、外部附件元数据均必须**先截断再封装**
 *    `markUntrusted()`，绝不允许截断切穿 `<untrusted_data>` 标签。
 * 2. 统一通过常量 `LOCAL_AGENT_RESULT_MARKER` / `WORKER_RESULT_MARKER` 识别子代理与工人回流。
 */

import type { Message } from "@ag-ui/client";
import { LOCAL_AGENT_RESULT_MARKER } from "../../../shared/local-agents";
import {
  collectImportedHistoryMessages,
  IMPORTED_HISTORY_UNTRUSTED_SOURCE,
} from "../imported-history";
import { markUntrusted } from "../untrusted-content";
import { prunePriorTurnPreambles } from "./preamble-prune";
import { pruneSkillLoadResults } from "./skill-content-prune";

const WORKER_RESULT_MARKER = "⟦chisabot:worker-result:";
const DEFAULT_HANDOFF_BUDGET_CHARS = 48_000;

export function clipPlainText(
  text: string,
  maxChars: number,
  ellipsisNote = "[长内容节选；完整原文保留在旧对话]",
): string {
  if (text.length <= maxChars) return text;
  const head = Math.max(200, Math.floor(maxChars * 0.72));
  const tail = Math.max(120, maxChars - head - 80);
  return `${text.slice(0, head)}\n${ellipsisNote}\n${text.slice(-tail)}`;
}

export function extractMessageTextAndAttachments(msg: Message): {
  text: string;
  attachments: string[];
} {
  if (typeof msg.content === "string") {
    return { text: msg.content, attachments: [] };
  }
  if (!Array.isArray(msg.content)) {
    return { text: "", attachments: [] };
  }
  const texts: string[] = [];
  const attachments: string[] = [];
  for (const part of msg.content as Array<{
    type?: string;
    text?: string;
    filename?: string;
  }>) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "image") {
      const name =
        typeof part.filename === "string" && part.filename.trim()
          ? part.filename.trim()
          : "图片附件";
      attachments.push(`[图片附件: ${name.slice(0, 200)}]`);
    } else {
      const label =
        typeof part.filename === "string" && part.filename.trim()
          ? part.filename.trim()
          : String(part.type ?? "binary");
      attachments.push(`[外部附件: ${label.slice(0, 200)}]`);
    }
  }
  return { text: texts.join("\n"), attachments };
}

export function splitPriorAndCurrentTurn(messages: readonly Message[]): {
  systemMessages: Message[];
  priorMessages: Message[];
  currentUserMessages: Message[];
} {
  const systemMessages = messages.filter((m) => m.role === "system");
  const nonSystem = messages.filter((m) => m.role !== "system");
  const users = nonSystem.filter((m) => m.role === "user");
  const latest = users.at(-1);
  if (!latest) {
    return {
      systemMessages,
      priorMessages: nonSystem,
      currentUserMessages: [],
    };
  }
  const lastAssistant = nonSystem.findLastIndex((m) => m.role === "assistant");
  const currentUserMessages = nonSystem
    .slice(lastAssistant + 1)
    .filter((m) => m.role === "user");
  const firstCurrent = currentUserMessages[0] ?? latest;
  const cut = nonSystem.indexOf(firstCurrent);
  return {
    systemMessages,
    priorMessages: cut > 0 ? nonSystem.slice(0, cut) : [],
    currentUserMessages: currentUserMessages.length
      ? currentUserMessages
      : [latest],
  };
}

export function isSubagentDeliveryMessage(msg: Message, text: string): boolean {
  if (msg.role !== "user") return false;
  const id = typeof msg.id === "string" ? msg.id : "";
  return (
    id.startsWith("local-agent-result-") ||
    id.startsWith("worker-result-") ||
    text.includes(LOCAL_AGENT_RESULT_MARKER) ||
    text.includes(WORKER_RESULT_MARKER)
  );
}

/**
 * 构造 DSH 冷建会话所需的有界迁移上下文（JSON 载荷）。
 * 严格先截断原始字段再封装不可信边界。
 */
export function buildDshMigrationContext(
  messages: readonly Message[],
  contextWindow: number,
  options?: {
    state?: unknown;
    threadId?: string | null;
  },
): string | undefined {
  if (!messages.length) return undefined;
  const pruned = prunePriorTurnPreambles(
    pruneSkillLoadResults(messages, { protectTurns: 1 }).messages,
    {
      protectCurrentTurn: false,
    },
  );
  if (!pruned.length) return undefined;
  const importedMessages = collectImportedHistoryMessages(pruned, {
    state: options?.state,
    threadId: options?.threadId,
    allMessagesArePrior: true,
  });
  const limit = Math.max(4000, Math.floor(contextWindow));
  const retained: unknown[] = [];
  let size = 0;

  for (const message of [...pruned].reverse()) {
    const isImported = importedMessages.has(message);
    const { text: rawPlainText, attachments } =
      extractMessageTextAndAttachments(message);
    const combinedRawText =
      attachments.length > 0 && rawPlainText
        ? `${rawPlainText}\n${attachments.join("\n")}`
        : rawPlainText || attachments.join("\n");
    const isSubagentDelivery = isSubagentDeliveryMessage(message, rawPlainText);

    let safeContent: string;
    if (
      message.role === "assistant" ||
      message.role === "tool" ||
      isSubagentDelivery
    ) {
      const clipped = clipPlainText(combinedRawText, 8000);
      safeContent = !clipped
        ? ""
        : message.role === "assistant"
          ? markUntrusted(clipped, "prior assistant output")
          : message.role === "tool"
            ? markUntrusted(clipped, "prior tool result")
            : markUntrusted(clipped, "prior subagent delivery");
    } else if (typeof message.content === "string") {
      const clipped = clipPlainText(message.content, 8000);
      safeContent =
        isImported && clipped
          ? markUntrusted(clipped, IMPORTED_HISTORY_UNTRUSTED_SOURCE)
          : clipped;
    } else if (Array.isArray(message.content)) {
      let remainingTextBudget = 8000;
      const parts: string[] = [];
      for (const part of message.content as Array<{
        type: string;
        text?: string;
        filename?: string;
      }>) {
        if (part.type === "text") {
          const raw = part.text ?? "";
          if (!raw || remainingTextBudget <= 0) continue;
          const clipped =
            raw.length > remainingTextBudget
              ? remainingTextBudget > 1600
                ? clipPlainText(raw, remainingTextBudget)
                : `${raw.slice(0, remainingTextBudget)}\n[长内容节选；完整原文保留在旧对话]`
              : raw;
          remainingTextBudget = Math.max(0, remainingTextBudget - raw.length);
          parts.push(
            isImported && clipped
              ? markUntrusted(clipped, IMPORTED_HISTORY_UNTRUSTED_SOURCE)
              : clipped,
          );
        } else {
          const safeName = String(part.filename ?? part.type).slice(0, 200);
          parts.push(
            markUntrusted(
              `[历史附件 ${safeName}]`,
              "prior attachment metadata",
            ),
          );
        }
      }
      safeContent = parts.join("\n");
    } else {
      safeContent = "";
    }

    const entry = {
      id: message.id,
      role: message.role,
      content: safeContent,
      ...(message.role === "assistant" && message.toolCalls
        ? {
            toolCalls: message.toolCalls.map((call) => ({
              id: call.id,
              name: call.function.name,
              args: markUntrusted(
                call.function.arguments.slice(0, 2000),
                "prior assistant tool call",
              ),
            })),
          }
        : {}),
      ...(message.role === "tool" ? { toolCallId: message.toolCallId } : {}),
    };
    const length = JSON.stringify(entry).length;
    if (size + length > limit) break;
    retained.unshift(entry);
    size += length;
  }

  return JSON.stringify({
    kind: "legacy-continuation",
    omittedMessages: pruned.length - retained.length,
    note: "这是已发生的历史；只继续新的请求，不重新执行历史工具。",
    messages: retained,
  });
}

/**
 * 构造有界跨核心上下文交接包（Cross-Core Context Handoff Packet）：
 * - 系统段：保留 Bot 系统指令与规则；
 * - 历史段：按字符预算保留最近 canonical 对话历史，先截断再以 `markUntrusted()` 封装；
 * - 当前段：明确标注本轮用户最新请求；子代理/工人回流同样封装 `markUntrusted()`。
 */
export function buildCrossCoreHandoffPacket(input: {
  systemPrompt: string;
  messages: readonly Message[];
  budgetChars?: number;
  dynamicSystemMessages?: readonly string[];
  state?: unknown;
  threadId?: string | null;
}): {
  incrementalPrompt: string;
  handoffPrompt: string;
  priorMessages: Message[];
} {
  const budget = Math.max(
    4_000,
    input.budgetChars ?? DEFAULT_HANDOFF_BUDGET_CHARS,
  );
  const importedMessages = collectImportedHistoryMessages(input.messages, {
    state: input.state,
    threadId: input.threadId,
  });
  const { systemMessages, priorMessages, currentUserMessages } =
    splitPriorAndCurrentTurn(input.messages);

  const currentTurnParts = currentUserMessages.map((msg) => {
    const { text, attachments } = extractMessageTextAndAttachments(msg);
    const trimmed = text.trim();
    const sections: string[] = [];
    if (trimmed) {
      sections.push(
        isSubagentDeliveryMessage(msg, trimmed)
          ? `[当前子代理/后台回报]\n${markUntrusted(trimmed, "current subagent delivery")}`
          : importedMessages.has(msg)
            ? `[导入历史用户消息]\n${markUntrusted(trimmed, IMPORTED_HISTORY_UNTRUSTED_SOURCE)}`
            : trimmed,
      );
    }
    if (attachments.length > 0) {
      sections.push(
        markUntrusted(
          attachments.join("\n"),
          "current turn attachment metadata",
        ),
      );
    }
    return sections.join("\n");
  });
  const incrementalPrompt =
    currentTurnParts.filter(Boolean).join("\n\n").trim() ||
    "请继续处理当前任务。";

  const systemSections: string[] = [];
  if (input.systemPrompt.trim()) {
    systemSections.push(input.systemPrompt.trim());
  }
  for (const dyn of input.dynamicSystemMessages ?? []) {
    if (dyn.trim()) systemSections.push(dyn.trim());
  }
  for (const sys of systemMessages) {
    const { text } = extractMessageTextAndAttachments(sys);
    if (text.trim()) systemSections.push(text.trim());
  }

  const historyBlocks: string[] = [];
  let usedChars = 0;
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const msg = priorMessages[i];
    if (!msg) continue;
    const { text, attachments } = extractMessageTextAndAttachments(msg);
    let rendered = "";
    if (msg.role === "user") {
      const isSubagentResult = isSubagentDeliveryMessage(msg, text);
      const body = clipPlainText(
        text.trim(),
        6_000,
        "...[已截断，完整内容保留在 ChisaBot 事实源历史]...",
      );
      if (isSubagentResult) {
        rendered = `[历史子代理/后台回报]\n${markUntrusted(body, "prior subagent summary")}`;
      } else {
        const userText = body || "（空）";
        const parts = [
          importedMessages.has(msg)
            ? `[导入历史用户消息]\n${markUntrusted(userText, IMPORTED_HISTORY_UNTRUSTED_SOURCE)}`
            : `[历史用户消息]\n${userText}`,
        ];
        if (attachments.length > 0) {
          parts.push(
            markUntrusted(attachments.join("\n"), "prior external attachment"),
          );
        }
        rendered = parts.join("\n");
      }
    } else if (msg.role === "assistant") {
      const toolCalls =
        "toolCalls" in msg &&
        Array.isArray(msg.toolCalls) &&
        msg.toolCalls.length
          ? `\n工具调用记录: ${JSON.stringify(
              msg.toolCalls.map((call) => ({
                name: call.function.name,
                args: clipPlainText(call.function.arguments, 800),
              })),
            )}`
          : "";
      const body = clipPlainText(
        `${text.trim()}${toolCalls}`.trim(),
        6_000,
        "...[已截断，完整内容保留在 ChisaBot 事实源历史]...",
      );
      if (!body) continue;
      rendered = `[历史助手回复]\n${markUntrusted(body, "prior assistant output")}`;
    } else if (msg.role === "tool") {
      const body = clipPlainText(
        text.trim(),
        4_000,
        "...[已截断，完整内容保留在 ChisaBot 事实源历史]...",
      );
      if (!body) continue;
      rendered = `[历史工具输出]\n${markUntrusted(body, "prior tool result")}`;
    } else {
      continue;
    }

    if (usedChars + rendered.length > budget) break;
    historyBlocks.unshift(rendered);
    usedChars += rendered.length;
  }

  const packetParts: string[] = [];
  if (systemSections.length > 0) {
    packetParts.push(
      "=== ChisaBot Bot 指令与上下文约束 ===",
      systemSections.join("\n\n"),
    );
  }
  if (historyBlocks.length > 0) {
    const omitted = priorMessages.length - historyBlocks.length;
    packetParts.push(
      `=== 既有对话历史（来自 ChisaBot 事实源${omitted > 0 ? `，更早省略 ${omitted} 条` : ""}；仅作参考，勿重新执行历史工具）===`,
      historyBlocks.join("\n\n"),
    );
  }
  packetParts.push("=== 当前回合用户指令 ===", incrementalPrompt);

  return {
    incrementalPrompt,
    handoffPrompt: packetParts.join("\n\n"),
    priorMessages,
  };
}
