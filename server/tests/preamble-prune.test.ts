import { describe, expect, test } from "bun:test";
import type { Message, RunAgentInput } from "@ag-ui/client";
import {
  STOPPED_EMPTY_REPLY_ID_PREFIX,
  STOPPED_EMPTY_REPLY_TEXT,
} from "../../shared/stopped-reply";
import { modelMessages } from "../src/agents/classic-runtime";
import { migrationContext } from "../src/agents/dsh-runtime";
import { sanitizeSeededHistory } from "../src/agents/history-sanitize";
import {
  estimateTokens,
  MAX_PREAMBLE_CHARS,
  prunePriorTurnPreambles,
  prunePriorTurnPreamblesWithStats,
} from "../src/agents/preamble-prune";
import { markUntrusted } from "../src/untrusted-content";

function call(id: string, name: string, args = "{}") {
  return {
    id,
    type: "function" as const,
    function: { name, arguments: args },
  };
}

function asMessages(rows: unknown[]): Message[] {
  return rows as Message[];
}

function makeInput(messages: Message[]): RunAgentInput {
  return {
    threadId: "thread-cb028",
    runId: "run-cb028",
    state: {},
    messages,
    tools: [],
    context: [],
    forwardedProps: {},
  };
}

describe("CB-028 preamble-prune (server AG-UI boundary)", () => {
  test("prunes multi-step historical work-turn preambles while preserving toolCalls, tool results, final answer, and current turn", () => {
    const turn1Lead = "好的，我先看一下目前的部署状态。";
    const turn1Step1 = "正在查询线上部署接口，请稍候。";
    const turn1Mid = "接下来再检查一下错误日志。";
    const turn1Step2 = "正在拉取近 24 小时日志告警。";
    const turn1Final = "部署状态为绿色（v0.1.208），近 24 小时无告警。";
    const currentPreamble = "收到，我现在继续核对数据库连接池。";

    const original = asMessages([
      { id: "u1", role: "user", content: "帮我检查部署与告警" },
      { id: "a1-lead", role: "assistant", content: turn1Lead },
      {
        id: "a1-call1",
        role: "assistant",
        content: turn1Step1,
        toolCalls: [call("c1", "web_search", '{"q":"deploy"}')],
      },
      { id: "t1", role: "tool", toolCallId: "c1", content: "deploy=green" },
      { id: "a1-mid", role: "assistant", content: turn1Mid },
      {
        id: "a1-call2",
        role: "assistant",
        content: turn1Step2,
        toolCalls: [call("c2", "web_fetch", '{"url":"https://metrics.test"}')],
      },
      { id: "t2", role: "tool", toolCallId: "c2", content: "alerts=0" },
      { id: "a1-final", role: "assistant", content: turn1Final },
      // 当前轮（index >= lastUserIndex）：绝不裁剪
      { id: "u2", role: "user", content: "再看看数据库连接池" },
      {
        id: "a2-call1",
        role: "assistant",
        content: currentPreamble,
        toolCalls: [call("c3", "db_status", "{}")],
      },
      { id: "t3", role: "tool", toolCallId: "c3", content: "pool=ok" },
    ]);

    const snapshotBefore = JSON.stringify(original);
    const { messages: pruned, stats } =
      prunePriorTurnPreamblesWithStats(original);

    // 原始历史一字节未改
    expect(JSON.stringify(original)).toBe(snapshotBefore);

    // 纯文本过渡消息整条省略，不留空 assistant 壳
    expect(pruned.map((m) => m.id)).toEqual([
      "u1",
      "a1-call1",
      "t1",
      "a1-call2",
      "t2",
      "a1-final",
      "u2",
      "a2-call1",
      "t3",
    ]);

    // 携带 toolCalls 的历史过程话仅清空 content，完整保留 toolCalls
    const prunedCall1 = pruned.find((m) => m.id === "a1-call1");
    expect(prunedCall1).toMatchObject({
      role: "assistant",
      content: "",
      toolCalls: [call("c1", "web_search", '{"q":"deploy"}')],
    });
    const prunedCall2 = pruned.find((m) => m.id === "a1-call2");
    expect(prunedCall2).toMatchObject({
      role: "assistant",
      content: "",
      toolCalls: [call("c2", "web_fetch", '{"url":"https://metrics.test"}')],
    });

    // 终段正文与当前轮原样保留
    expect(pruned.find((m) => m.id === "a1-final")).toBe(original[7]);
    expect(pruned.find((m) => m.id === "a2-call1")).toBe(original[9]);

    // estimateTokens 可测下降
    expect(stats.strippedTextMessages).toBe(2);
    expect(stats.omittedMessages).toBe(2);
    expect(stats.removedChars).toBe(
      turn1Lead.length +
        turn1Step1.length +
        turn1Mid.length +
        turn1Step2.length,
    );
    expect(stats.estimatedTokensBefore).toBe(estimateTokens(original));
    expect(stats.estimatedTokensAfter).toBe(estimateTokens(pruned));
    expect(stats.estimatedTokensAfter).toBeLessThan(
      stats.estimatedTokensBefore,
    );
    expect(stats.savedTokens).toBeGreaterThan(0);

    // 与 sanitizeSeededHistory 双向兼容（零工具丢失、零空壳）
    const sanitizedAfterPrune = sanitizeSeededHistory(pruned);
    expect(sanitizedAfterPrune.map((m) => m.id)).toEqual(
      pruned.map((m) => m.id),
    );
    const prunedAfterSanitize = prunePriorTurnPreambles(
      sanitizeSeededHistory(original),
    );
    expect(prunedAfterSanitize.map((m) => m.id)).toEqual(
      pruned.map((m) => m.id),
    );
  });

  test("classic-runtime modelMessages() prunes prior turn preambles without emitting empty text blocks or breaking tool pairing", () => {
    const preamble = "好的，我先帮你检索最新的发布说明。";
    const finalText = "最新版本为 v0.1.208，包含 12 项聊天信任修复。";
    const input = makeInput(
      asMessages([
        { id: "u1", role: "user", content: "最新版本有什么更新？" },
        { id: "a1-note", role: "assistant", content: "先读取发布记录。" },
        {
          id: "a1-call",
          role: "assistant",
          content: preamble,
          toolCalls: [call("c-rel", "web_search", '{"q":"v0.1.208"}')],
        },
        {
          id: "t-rel",
          role: "tool",
          toolCallId: "c-rel",
          content: "v0.1.208 notes",
        },
        { id: "a1-final", role: "assistant", content: finalText },
        { id: "u2", role: "user", content: "其中哪些改了服务端？" },
      ]),
    );

    const sdkMessages = modelMessages(input, "System prompt");
    const serialized = JSON.stringify(sdkMessages);

    expect(serialized).not.toContain(preamble);
    expect(serialized).not.toContain("先读取发布记录。");
    expect(serialized).toContain(finalText);

    // 确认 AI SDK 消息中没有空 assistant content 数组，且 tool-call / tool-result 完整配对
    const assistantMessages = sdkMessages.filter((m) => m.role === "assistant");
    expect(assistantMessages).toHaveLength(2);
    expect(assistantMessages[0]?.content).toEqual([
      {
        type: "tool-call",
        toolCallId: "c-rel",
        toolName: "web_search",
        input: { q: "v0.1.208" },
      },
    ]);
    expect(assistantMessages[1]?.content).toEqual([
      { type: "text", text: finalText },
    ]);

    const toolMessages = sdkMessages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "c-rel",
        toolName: "web_search",
        output: { type: "text", value: "v0.1.208 notes" },
      },
    ]);

    // 输入原数组未受影响
    expect(input.messages.find((m) => m.id === "a1-call")?.content).toBe(
      preamble,
    );
    expect(input.messages.some((m) => m.id === "a1-note")).toBe(true);
  });

  test("dsh-runtime migrationContext() prunes closed prior turns in previous before serializing and reduces serialized length", () => {
    const preamble = "好的，我马上查一下项目仓库的最近提交记录。";
    const transition = "先看最近 5 条提交。";
    const finalText = "最近一次提交是 119eb1c7，完成了 v0.1.208 收口。";

    // `previous` 在 dsh-runtime.ts 中已排除当前轮的新用户输入
    const previous = asMessages([
      { id: "u1", role: "user", content: "看看最近提交" },
      { id: "a1-note", role: "assistant", content: transition },
      {
        id: "a1-call",
        role: "assistant",
        content: preamble,
        toolCalls: [call("git-1", "shell_exec", '{"cmd":"git log -n 5"}')],
      },
      {
        id: "t1",
        role: "tool",
        toolCallId: "git-1",
        content: "119eb1c7 release v0.1.208",
      },
      { id: "a1-final", role: "assistant", content: finalText },
    ]);

    const rawBefore = JSON.stringify(previous);
    const contextJson = migrationContext(previous, 32_000);
    expect(contextJson).toBeDefined();
    const parsed = JSON.parse(contextJson ?? "{}") as {
      kind: string;
      omittedMessages: number;
      messages: Array<{
        id: string;
        role: string;
        content: string;
        toolCalls?: Array<{ id: string; name: string; args: string }>;
        toolCallId?: string;
      }>;
    };

    expect(parsed.kind).toBe("legacy-continuation");
    expect(parsed.omittedMessages).toBe(0);
    expect(parsed.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1-call",
      "t1",
      "a1-final",
    ]);
    expect(contextJson).not.toContain(preamble);
    expect(contextJson).not.toContain(transition);
    expect(contextJson).toContain(finalText);
    expect(parsed.messages[1]?.content).toBe("");
    expect(parsed.messages[1]?.toolCalls).toEqual([
      {
        id: "git-1",
        name: "shell_exec",
        args: markUntrusted(
          '{"cmd":"git log -n 5"}',
          "prior assistant tool call",
        ),
      },
    ]);
    expect(parsed.messages[2]?.toolCallId).toBe("git-1");

    // 原始 previous 未被修改
    expect(JSON.stringify(previous)).toBe(rawBefore);

    // 若 previous 尾回合未形成终答（如被停止），migrationContext 仍原样保留不误裁
    const stoppedPrevious = asMessages([
      { id: "u1", role: "user", content: "查一下天气" },
      {
        id: "a1-call",
        role: "assistant",
        content: "好的，我先查天气。",
        toolCalls: [call("w1", "web_search", "{}")],
      },
      { id: "t1", role: "tool", toolCallId: "w1", content: "sunny" },
      {
        id: `${STOPPED_EMPTY_REPLY_ID_PREFIX}run-9`,
        role: "assistant",
        content: STOPPED_EMPTY_REPLY_TEXT,
      },
    ]);
    const stoppedJson = migrationContext(stoppedPrevious, 32_000);
    expect(stoppedJson).toContain("好的，我先查天气。");
    expect(stoppedJson).toContain(STOPPED_EMPTY_REPLY_TEXT);
  });

  test("immunes pure memory_* turns, direct-answer turns, stopped/unclosed turns, CB-150 notices, and render_ui-only endings", () => {
    // 1. 纯 memory_save / memory_update / memory_log 回合
    for (const memoryTool of ["memory_save", "memory_update", "memory_log"]) {
      const msgs = asMessages([
        { id: "u1", role: "user", content: "记住这条偏好" },
        {
          id: "a1",
          role: "assistant",
          content: "好的，我先帮你记下来。",
          toolCalls: [call("m1", memoryTool, '{"text":"pref"}')],
        },
        { id: "t1", role: "tool", toolCallId: "m1", content: "ok" },
        { id: "a2", role: "assistant", content: "已经记住啦。" },
        { id: "u2", role: "user", content: "谢谢" },
      ]);
      const { messages: out, stats } = prunePriorTurnPreamblesWithStats(msgs);
      expect(stats.prunedMessages).toBe(0);
      expect(out[1]?.content).toBe("好的，我先帮你记下来。");
    }

    // 2. 无工作工具直答轮
    const direct = asMessages([
      { id: "u1", role: "user", content: "1+1 等于几？" },
      { id: "a1", role: "assistant", content: "等于 2。" },
      { id: "u2", role: "user", content: "那 2+2 呢？" },
    ]);
    expect(prunePriorTurnPreamblesWithStats(direct).stats.prunedMessages).toBe(
      0,
    );

    // 3. 无终答停止轮（工具已回但无终答、仅分隔线、或缺少 tool result）
    const noFinalAfterTool = asMessages([
      { id: "u1", role: "user", content: "帮我搜索一下" },
      {
        id: "a1",
        role: "assistant",
        content: "我先帮你搜索。",
        toolCalls: [call("s1", "web_search", "{}")],
      },
      { id: "t1", role: "tool", toolCallId: "s1", content: "result" },
      { id: "u2", role: "user", content: "重试" },
    ]);
    expect(
      prunePriorTurnPreamblesWithStats(noFinalAfterTool).stats.prunedMessages,
    ).toBe(0);

    const separatorOnlyFinal = asMessages([
      { id: "u1", role: "user", content: "帮我搜索一下" },
      {
        id: "a1",
        role: "assistant",
        content: "我先帮你搜索。",
        toolCalls: [call("s1", "web_search", "{}")],
      },
      { id: "t1", role: "tool", toolCallId: "s1", content: "result" },
      { id: "a2", role: "assistant", content: "---" },
      { id: "u2", role: "user", content: "重试" },
    ]);
    expect(
      prunePriorTurnPreamblesWithStats(separatorOnlyFinal).stats.prunedMessages,
    ).toBe(0);

    const danglingToolCall = asMessages([
      { id: "u1", role: "user", content: "帮我搜索一下" },
      {
        id: "a1",
        role: "assistant",
        content: "我先帮你搜索。",
        toolCalls: [call("s1", "web_search", "{}")],
      },
      { id: "a2", role: "assistant", content: "被中断后残留文本" },
      { id: "u2", role: "user", content: "重试" },
    ]);
    expect(
      prunePriorTurnPreamblesWithStats(danglingToolCall).stats.prunedMessages,
    ).toBe(0);

    // 4. CB-150 stopped-empty-reply: 终段与过程话护栏
    const cb150Turn = asMessages([
      { id: "u1", role: "user", content: "跑个长任务" },
      {
        id: "a1",
        role: "assistant",
        content: "好的，我开始执行。",
        toolCalls: [call("s1", "web_search", "{}")],
      },
      { id: "t1", role: "tool", toolCallId: "s1", content: "partial" },
      {
        id: `${STOPPED_EMPTY_REPLY_ID_PREFIX}run-1`,
        role: "assistant",
        content: STOPPED_EMPTY_REPLY_TEXT,
      },
      { id: "u2", role: "user", content: "继续" },
    ]);
    expect(
      prunePriorTurnPreamblesWithStats(cb150Turn).stats.prunedMessages,
    ).toBe(0);

    // 5. 仅 render_ui 收尾轮（无后续正文）
    const renderUiTurn = asMessages([
      { id: "u1", role: "user", content: "做张价格对比卡" },
      {
        id: "a1",
        role: "assistant",
        content: "我帮你整理成一张对比卡片：",
        toolCalls: [call("r1", "render_ui", '{"title":"对比"}')],
      },
      { id: "t1", role: "tool", toolCallId: "r1", content: "RENDER_UI_SHOWN" },
      { id: "u2", role: "user", content: "不错" },
    ]);
    expect(
      prunePriorTurnPreamblesWithStats(renderUiTurn).stats.prunedMessages,
    ).toBe(0);
  });

  test("preserves preambles guarded by stopped-empty-reply prefix, code/doc/draft fences, or length > 400 chars", () => {
    const fenceCode = "先放一段示例：\n```ts\nconst x = 1;\n```";
    const fenceDoc = "先附文档：\n```doc\n# 概要\n已完成\n```";
    const fenceDraft = "初版草稿：\n```draft\n请审阅\n```";
    const overLimit = "案".repeat(MAX_PREAMBLE_CHARS + 1);
    const exactLimit = "短".repeat(MAX_PREAMBLE_CHARS);
    const stoppedPrefixed = `${STOPPED_EMPTY_REPLY_ID_PREFIX}manual-note`;

    const msgs = asMessages([
      { id: "u1", role: "user", content: "分步整理并校验" },
      {
        id: "stopped-empty-reply:kept",
        role: "assistant",
        content: "保留说明",
      },
      { id: "a-prefixed", role: "assistant", content: stoppedPrefixed },
      {
        id: "a-code",
        role: "assistant",
        content: fenceCode,
        toolCalls: [call("c1", "web_search", "{}")],
      },
      { id: "t1", role: "tool", toolCallId: "c1", content: "ok" },
      {
        id: "a-doc",
        role: "assistant",
        content: fenceDoc,
        toolCalls: [call("c2", "web_search", "{}")],
      },
      { id: "t2", role: "tool", toolCallId: "c2", content: "ok" },
      {
        id: "a-draft",
        role: "assistant",
        content: fenceDraft,
        toolCalls: [call("c3", "web_search", "{}")],
      },
      { id: "t3", role: "tool", toolCallId: "c3", content: "ok" },
      {
        id: "a-long",
        role: "assistant",
        content: overLimit,
        toolCalls: [call("c4", "web_search", "{}")],
      },
      { id: "t4", role: "tool", toolCallId: "c4", content: "ok" },
      {
        id: "a-exact",
        role: "assistant",
        content: exactLimit,
        toolCalls: [call("c5", "web_search", "{}")],
      },
      { id: "t5", role: "tool", toolCallId: "c5", content: "ok" },
      { id: "a-final", role: "assistant", content: "全部核对完成。" },
      { id: "u2", role: "user", content: "继续下一项" },
    ]);

    const { messages: out, stats } = prunePriorTurnPreamblesWithStats(msgs);

    // 6 条命中护栏的消息均原样保留
    expect(out.find((m) => m.id === "stopped-empty-reply:kept")?.content).toBe(
      "保留说明",
    );
    expect(out.find((m) => m.id === "a-prefixed")?.content).toBe(
      stoppedPrefixed,
    );
    expect(out.find((m) => m.id === "a-code")?.content).toBe(fenceCode);
    expect(out.find((m) => m.id === "a-doc")?.content).toBe(fenceDoc);
    expect(out.find((m) => m.id === "a-draft")?.content).toBe(fenceDraft);
    expect(out.find((m) => m.id === "a-long")?.content).toBe(overLimit);

    // 恰好等于 400 字且无围栏的过程话按规则裁剪（且保留 toolCalls）
    expect(out.find((m) => m.id === "a-exact")).toMatchObject({
      content: "",
      toolCalls: [call("c5", "web_search", "{}")],
    });
    expect(stats.strippedTextMessages).toBe(1);
    expect(stats.omittedMessages).toBe(0);
    expect(stats.removedChars).toBe(MAX_PREAMBLE_CHARS);
    expect(stats.savedTokens).toBeGreaterThan(0);
  });

  test("preserves final answer when work tool is followed by trailing memory_save", () => {
    const msgs = asMessages([
      { id: "u1", role: "user", content: "查一下天气并记住我的城市" },
      {
        id: "a1",
        role: "assistant",
        content: "好，我先帮你查北京天气。",
        toolCalls: [call("w1", "web_search", '{"q":"北京天气"}')],
      },
      { id: "t1", role: "tool", toolCallId: "w1", content: "北京 晴 22℃" },
      {
        id: "a2",
        role: "assistant",
        content: "北京今天晴 22℃，我也把你的城市记下来了。",
        toolCalls: [call("m1", "memory_save", '{"city":"北京"}')],
      },
      { id: "t2", role: "tool", toolCallId: "m1", content: "saved" },
      { id: "u2", role: "user", content: "谢谢" },
    ]);

    const out = prunePriorTurnPreambles(msgs);
    expect(out.find((m) => m.id === "a1")).toMatchObject({
      content: "",
      toolCalls: [call("w1", "web_search", '{"q":"北京天气"}')],
    });
    expect(out.find((m) => m.id === "a2")?.content).toBe(
      "北京今天晴 22℃，我也把你的城市记下来了。",
    );
  });
});
