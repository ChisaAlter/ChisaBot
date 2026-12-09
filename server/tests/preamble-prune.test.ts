import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import {
  estimateMessageTokens,
  STOPPED_EMPTY_REPLY_ID_PREFIX,
  STOPPED_EMPTY_REPLY_TEXT,
  stripPriorTurnPreambles,
  stripPriorTurnPreamblesWithStats,
  // @ts-expect-error -- runtime/dsh/src/preamble-prune.mjs is a plain ESM module without a .d.mts declaration
} from "../../runtime/dsh/src/preamble-prune.mjs";
import {
  MAX_PREAMBLE_CHARS,
  prunePriorTurnPreambles,
  prunePriorTurnPreamblesWithStats,
} from "../src/agents/preamble-prune";
import { estimateTokens } from "../src/context-usage";

const REFERENCE_CJK_RE =
  /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/u;

function referenceEstimateTokens(
  messages: readonly unknown[],
  includeNameKey: boolean,
): number {
  let cjk = 0;
  let other = 0;
  const keys = includeNameKey
    ? [
        "content",
        "text",
        "name",
        "arguments",
        "args",
        "toolCalls",
        "function",
        "result",
      ]
    : [
        "content",
        "text",
        "arguments",
        "args",
        "toolCalls",
        "function",
        "result",
      ];
  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === "string") {
      for (const char of value) {
        if (REFERENCE_CJK_RE.test(char)) cjk += 1;
        else other += 1;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (
        record.type === "image" ||
        record.type === "file" ||
        record.type === "binary"
      ) {
        return;
      }
      for (const key of keys) {
        if (key in record) visit(record[key], depth + 1);
      }
    }
  };
  for (const message of messages) {
    visit(message, 0);
    other += 16;
  }
  return Math.round(cjk + other / 4);
}

function buildDshLargeHistory(totalChars: number) {
  const chunk =
    "这是一个包含中文和English混合内容的工具结果片段，用于测试200K到400K字符历史的性能表现。🚀🎉\n".repeat(
      40,
    );
  const turns = Math.max(4, Math.floor(totalChars / chunk.length));
  const messages: unknown[] = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: "user", content: `问题 ${i}` });
    messages.push({
      role: "assistant",
      content: [
        { type: "text", text: "好的，我来查一下。" },
        {
          type: "tool-call",
          id: `c${i}`,
          name: "search",
          args: { q: `q${i}` },
        },
      ],
    });
    messages.push({ role: "tool", toolCallId: `c${i}`, content: chunk });
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `这是第 ${i} 轮的完整回答。` }],
    });
  }
  messages.push({ role: "user", content: "当前轮问题" });
  return messages;
}

function buildServerLargeHistory(totalChars: number): Message[] {
  const chunk =
    "这是一个包含中文和English混合内容的工具结果片段，用于测试200K到400K字符历史的性能表现。🚀🎉\n".repeat(
      40,
    );
  const turns = Math.max(4, Math.floor(totalChars / chunk.length));
  const messages: Message[] = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ id: `u${i}`, role: "user", content: `问题 ${i}` });
    messages.push({
      id: `a${i}`,
      role: "assistant",
      content: "好的，我来查一下。",
      toolCalls: [
        {
          id: `c${i}`,
          type: "function",
          function: { name: "search", arguments: `{"q":"q${i}"}` },
        },
      ],
    });
    messages.push({
      id: `t${i}`,
      role: "tool",
      toolCallId: `c${i}`,
      content: chunk,
    });
    messages.push({
      id: `f${i}`,
      role: "assistant",
      content: `这是第 ${i} 轮的完整回答。`,
    });
  }
  messages.push({ id: "u_last", role: "user", content: "当前轮问题" });
  return messages;
}

function medianMs(fn: () => void, runs = 5): number {
  fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)] ?? 0;
}

describe("preamble-prune decoupling and char-code token scanning", () => {
  test("DSH stripPriorTurnPreambles matches stripPriorTurnPreamblesWithStats output and stats contract", () => {
    const messages = [
      { role: "user", content: "帮我查一下今天的构建状态" },
      { role: "assistant", content: "好的，我马上查一下。" },
      {
        role: "assistant",
        source: {
          kind: "model",
          provider: "openai",
          model: "gpt-5",
          replayState: { opaque: true },
        },
        content: [
          { type: "text", text: "先调用检查工具。" },
          { type: "tool-call", id: "call-1", name: "check_ci", args: {} },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "green" },
      {
        role: "assistant",
        content: [{ type: "text", text: "今天所有构建均已通过。" }],
      },
      // Runtime-context user message must not split turn boundaries
      {
        role: "user",
        source: { kind: "runtime-context" },
        content: "runtime context",
      },
      // Current turn should be protected by default
      { role: "user", content: "再帮我查一下昨天的" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "好的，正在查询昨天的数据。" },
          { type: "tool-call", id: "call-2", name: "check_ci", args: {} },
        ],
      },
      { role: "tool", toolCallId: "call-2", content: "green" },
      {
        role: "assistant",
        content: [{ type: "text", text: "昨天的构建也全部通过。" }],
      },
    ];

    const pruned = stripPriorTurnPreambles(messages);
    const withStats = stripPriorTurnPreamblesWithStats(messages);

    expect(pruned).toEqual(withStats.messages);
    expect(withStats.stats.prunedMessages).toBe(2);
    expect(withStats.stats.strippedTextMessages).toBe(1);
    expect(withStats.stats.omittedMessages).toBe(1);
    expect(withStats.stats.removedChars).toBe(
      "好的，我马上查一下。".length + "先调用检查工具。".length,
    );
    expect(withStats.stats.charsAfter).toBe(
      withStats.stats.charsBefore - withStats.stats.removedChars,
    );
    expect(withStats.stats.estimatedTokensBefore).toBe(
      estimateMessageTokens(messages),
    );
    expect(withStats.stats.estimatedTokensAfter).toBe(
      estimateMessageTokens(withStats.messages),
    );
    expect(withStats.stats.savedTokens).toBe(
      Math.max(
        0,
        withStats.stats.estimatedTokensBefore -
          withStats.stats.estimatedTokensAfter,
      ),
    );

    // Stripped tool-call message clears replayState and text blocks while keeping tool-call
    const strippedToolCallMsg = pruned[1] as {
      content: Array<Record<string, unknown>>;
      source?: { replayState?: unknown; kind?: string };
    };
    expect(strippedToolCallMsg.content).toEqual([
      { type: "tool-call", id: "call-1", name: "check_ci", args: {} },
    ]);
    expect(strippedToolCallMsg.source?.replayState).toBeUndefined();

    // Current turn is pruned when protectCurrentTurn is false
    const unprotected = stripPriorTurnPreambles(messages, {
      protectCurrentTurn: false,
    });
    const unprotectedWithStats = stripPriorTurnPreamblesWithStats(messages, {
      protectCurrentTurn: false,
    });
    expect(unprotected).toEqual(unprotectedWithStats.messages);
    expect(unprotectedWithStats.stats.prunedMessages).toBe(3);
  });

  test("server prunePriorTurnPreambles matches prunePriorTurnPreamblesWithStats output and stats contract", () => {
    const longPreamble = "长过程说明".repeat(MAX_PREAMBLE_CHARS);
    const messages: Message[] = [
      { id: "u1", role: "user", content: "请检查状态" },
      { id: "a1-omit", role: "assistant", content: "好的，稍等一下。" },
      {
        id: "a1-fence",
        role: "assistant",
        content: "```ts\nconst keep = true;\n```",
      },
      { id: "a1-long", role: "assistant", content: longPreamble },
      {
        id: `${STOPPED_EMPTY_REPLY_ID_PREFIX}1`,
        role: "assistant",
        content: STOPPED_EMPTY_REPLY_TEXT,
      },
      {
        id: "a1-call",
        role: "assistant",
        content: "我来调用工具查看。",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search", arguments: "{}" },
          },
        ],
      },
      { id: "t1", role: "tool", toolCallId: "c1", content: "result" },
      { id: "a1-final", role: "assistant", content: "检查完成，一切正常。" },
      // Memory-only turn should never be pruned
      { id: "u2", role: "user", content: "记住这件事" },
      {
        id: "a2-mem",
        role: "assistant",
        content: "好的，我记下来。",
        toolCalls: [
          {
            id: "c2",
            type: "function",
            function: { name: "memory_save", arguments: "{}" },
          },
        ],
      },
      { id: "t2", role: "tool", toolCallId: "c2", content: "saved" },
      { id: "a2-final", role: "assistant", content: "已经记住。" },
      // Current turn
      { id: "u3", role: "user", content: "继续" },
    ];

    const pruned = prunePriorTurnPreambles(messages);
    const withStats = prunePriorTurnPreamblesWithStats(messages);

    expect(pruned).toEqual(withStats.messages);
    expect(withStats.stats.prunedMessages).toBe(2);
    expect(withStats.stats.strippedTextMessages).toBe(1);
    expect(withStats.stats.omittedMessages).toBe(1);
    expect(withStats.stats.removedChars).toBe(
      "好的，稍等一下。".length + "我来调用工具查看。".length,
    );
    expect(withStats.stats.estimatedTokensBefore).toBe(
      estimateTokens(messages),
    );
    expect(withStats.stats.estimatedTokensAfter).toBe(
      estimateTokens(withStats.messages),
    );
    expect(withStats.stats.savedTokens).toBe(
      Math.max(
        0,
        withStats.stats.estimatedTokensBefore -
          withStats.stats.estimatedTokensAfter,
      ),
    );
    // Fence, long preamble, stopped-empty-reply, and memory-only turn preamble are all preserved
    expect(pruned.some((m) => m.id === "a1-omit")).toBe(false);
    expect(pruned.some((m) => m.id === "a1-fence")).toBe(true);
    expect(pruned.some((m) => m.id === "a1-long")).toBe(true);
    expect(
      pruned.some((m) => m.id === `${STOPPED_EMPTY_REPLY_ID_PREFIX}1`),
    ).toBe(true);
    expect(pruned.find((m) => m.id === "a1-call")?.content).toBe("");
    expect(pruned.find((m) => m.id === "a2-mem")?.content).toBe(
      "好的，我记下来。",
    );
  });

  test("preserves exact unchanged reference semantics in DSH and shallow-copy semantics in server", () => {
    const emptyDsh: unknown[] = [];
    expect(stripPriorTurnPreambles(emptyDsh)).toBe(emptyDsh);
    expect(stripPriorTurnPreamblesWithStats(emptyDsh).messages).toBe(emptyDsh);

    const unchangedDsh = [
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好！" },
    ];
    expect(stripPriorTurnPreambles(unchangedDsh)).toBe(unchangedDsh);
    const unchangedDshStats = stripPriorTurnPreamblesWithStats(unchangedDsh);
    expect(unchangedDshStats.messages).toBe(unchangedDsh);
    expect(unchangedDshStats.stats.prunedMessages).toBe(0);
    expect(unchangedDshStats.stats.removedChars).toBe(0);
    expect(unchangedDshStats.stats.savedTokens).toBe(0);
    expect(unchangedDshStats.stats.charsBefore).toBe(
      unchangedDshStats.stats.charsAfter,
    );
    expect(unchangedDshStats.stats.estimatedTokensBefore).toBe(
      unchangedDshStats.stats.estimatedTokensAfter,
    );

    const emptyServer: Message[] = [];
    const emptyServerPruned = prunePriorTurnPreambles(emptyServer);
    expect(emptyServerPruned).not.toBe(emptyServer);
    expect(emptyServerPruned).toEqual([]);

    const unchangedServer: Message[] = [
      { id: "u1", role: "user", content: "你好" },
      { id: "a1", role: "assistant", content: "你好！" },
    ];
    const unchangedServerPruned = prunePriorTurnPreambles(unchangedServer);
    expect(unchangedServerPruned).not.toBe(unchangedServer);
    expect(unchangedServerPruned).toEqual(unchangedServer);

    const unchangedServerStats =
      prunePriorTurnPreamblesWithStats(unchangedServer);
    expect(unchangedServerStats.messages).not.toBe(unchangedServer);
    expect(unchangedServerStats.messages).toEqual(unchangedServer);
    expect(unchangedServerStats.stats.prunedMessages).toBe(0);
    expect(unchangedServerStats.stats.savedTokens).toBe(0);
    expect(unchangedServerStats.stats.charsBefore).toBe(
      unchangedServerStats.stats.charsAfter,
    );
  });

  test("char-code token estimators match for...of + CJK regex across BMP boundaries, surrogate pairs, and lone surrogates", () => {
    // Boundary code points around all four BMP CJK ranges
    const boundaryCodes = [
      0x0000, 0x0041, 0x2fff, 0x3000, 0x4e2d, 0x9fff, 0xa000, 0xabff, 0xac00,
      0xd7af, 0xd7b0, 0xf8ff, 0xf900, 0xfaff, 0xfb00, 0xfeff, 0xff00, 0xffef,
      0xfff0, 0xffff,
    ];
    const boundaryString = String.fromCharCode(...boundaryCodes);

    const surrogateSamples = [
      // Valid non-BMP emoji and CJK Extension B surrogate pairs
      "🚀🎉👨‍👩‍👧‍👦\u{20000}\u{2A6DF}中文ABC",
      // Lone high surrogate followed by ASCII, lone high surrogate at end
      `a\ud800b\udbff`,
      // Lone low surrogates and reversed surrogate pair
      `\udc00\udfff\udc00\ud800`,
      // Adjacent high surrogates where the second starts a valid surrogate pair
      `\ud800\ud83d\ude80\udbff`,
      // Boundary characters
      boundaryString,
      // Empty string
      "",
    ];

    for (const sample of surrogateSamples) {
      const messages = [
        {
          role: "assistant",
          content: [
            { type: "text", text: sample },
            { type: "image", content: "ignored-binary-payload-中文🚀" },
            { type: "file", content: "ignored-file-payload" },
            { type: "binary", content: "ignored-binary" },
          ],
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: { name: `tool_${sample}`, arguments: sample },
            },
          ],
        },
      ];

      expect(estimateMessageTokens(messages)).toBe(
        referenceEstimateTokens(messages, true),
      );
      expect(estimateTokens(messages)).toBe(
        referenceEstimateTokens(messages, false),
      );
    }
  });

  test("decoupled pruning and char-code token scanning remain fast on 200K-400K character histories", () => {
    for (const size of [200_000, 400_000]) {
      const dshHistory = buildDshLargeHistory(size);
      const serverHistory = buildServerLargeHistory(size);

      // Output parity on large histories
      expect(stripPriorTurnPreambles(dshHistory)).toEqual(
        stripPriorTurnPreamblesWithStats(dshHistory).messages,
      );
      expect(prunePriorTurnPreambles(serverHistory)).toEqual(
        prunePriorTurnPreamblesWithStats(serverHistory).messages,
      );

      // Token count parity on large histories
      expect(estimateMessageTokens(dshHistory)).toBe(
        referenceEstimateTokens(dshHistory, true),
      );
      expect(estimateTokens(serverHistory)).toBe(
        referenceEstimateTokens(serverHistory, false),
      );

      // Decoupled pruning skips token scanning completely and runs far faster than full stats/regex scans
      const dshPruneMs = medianMs(() => {
        stripPriorTurnPreambles(dshHistory);
      });
      const serverPruneMs = medianMs(() => {
        prunePriorTurnPreambles(serverHistory);
      });
      const dshEstimateMs = medianMs(() => {
        estimateMessageTokens(dshHistory);
      });
      const serverEstimateMs = medianMs(() => {
        estimateTokens(serverHistory);
      });
      const refDshMs = medianMs(() => {
        referenceEstimateTokens(dshHistory, true);
      });
      const refServerMs = medianMs(() => {
        referenceEstimateTokens(serverHistory, false);
      });

      // Production pruning does not scan full tool-result payloads
      expect(dshPruneMs).toBeLessThan(refDshMs);
      expect(serverPruneMs).toBeLessThan(refServerMs);
      // Char-code range scanning is faster than per-character regex + for...of
      expect(dshEstimateMs).toBeLessThan(refDshMs);
      expect(serverEstimateMs).toBeLessThan(refServerMs);
    }
  });
});
