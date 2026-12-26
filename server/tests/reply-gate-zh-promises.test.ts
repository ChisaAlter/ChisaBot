/**
 * 中文（及中英混合）空头承诺检测回归测试（OpenBot #41842 借鉴）。
 * 针对「我来处理」「稍等我去改」「我需要先看一下日志」这类纯承诺文本：
 * 持有工具却零工具调用时必须判为空承诺并触发至多一次 retry，且流式前缀不得提前刷出。
 */
import { describe, expect, test } from "bun:test";
import {
  canFlushStreamingPrefix,
  evaluateReplyGate,
  isEmptyPromiseReply,
} from "../../shared/reply-gate";
import { resolveTurnContext } from "../../shared/turn-context";
import { TurnRetryClaimLedger } from "../src/agents/reply-gate";

const directCtx = resolveTurnContext({ threadId: "th-zh-promise" });

describe("中文空头承诺检测（OpenBot #41842 借鉴）", () => {
  const detected = [
    // 原已覆盖形态（回归保护）
    "好的，我去查一下。",
    "我来处理。",
    "稍等我去改。",
    "我这就去帮你看看。",
    "正在为你查询，请稍等。",
    "我马上处理。",
    "我帮你看看。",
    // Wave 9 新增覆盖形态
    "我需要先看一下日志。",
    "我需要去核实一下。",
    "先帮我查一下。",
    "先看一下日志。",
    "先检查一下配置。",
    "我先看下。",
    "先去构建。",
    "先去跑一下测试。",
    "让我看看。",
    "让我先查一下。",
    "等一下我去查。",
    "等我一下，我去看看。",
    "稍等，我去核实。",
    "我这就再去查一下。",
    "我马上去看下状态。",
  ];
  const notDetected = [
    // 完成态/汇报不是承诺
    "我已经查过了，结果是正常的。",
    "我看了下日志，一切正常。",
    "查到了：今天构建全部通过。",
    // 问句/条件/拒绝/阻塞不是承诺
    "要我先去查一下吗？",
    "如果你需要，我可以再去查。",
    "我无法访问该文件。",
    "需要管理员授权后才能访问。",
    // 非执行动词的生活语句
    "我先吃饭了，回头聊。",
    "我去开会了。",
    "让我想想……",
    "我马上就好。",
    "好的",
    // 交付具体内容的回复不是空头承诺
    "日志里全是错误，我先列出来：\n- a\n- b",
  ];

  for (const text of detected) {
    test(`检出空承诺: ${text}`, () => {
      expect(isEmptyPromiseReply(text)).toBe(true);
    });
  }
  for (const text of notDetected) {
    test(`不误判: ${text}`, () => {
      expect(isEmptyPromiseReply(text)).toBe(false);
    });
  }

  test("新增承诺形态在门禁中触发 retry_once 且至多重试一次", () => {
    for (const candidate of [
      "我需要先看一下日志。",
      "先帮我查一下。",
      "让我看看。",
    ]) {
      const ledger = new TurnRetryClaimLedger();
      const decision = evaluateReplyGate(
        {
          turnId: "turn-zh-new",
          context: directCtx,
          candidateText: candidate,
          userText: "帮我查一下今天的构建状态",
          executedToolCount: 0,
          hasToolsAvailable: true,
        },
        ledger,
      );
      expect(decision.kind).toBe("retry_once");
      const second = evaluateReplyGate(
        {
          turnId: "turn-zh-new",
          context: directCtx,
          candidateText: candidate,
          userText: "帮我查一下今天的构建状态",
          executedToolCount: 0,
          hasToolsAvailable: true,
        },
        ledger,
      );
      expect(second.kind).toBe("publish");
    }
  });

  test("流式前缀暂存覆盖新增承诺开口，安全文本不受影响", () => {
    const held = [
      "我看",
      "让我",
      "先帮",
      "先",
      "稍等",
      "我需要",
      "等我",
      "等一",
      "马上",
      "正在",
      "好的",
    ];
    for (const prefix of held) {
      expect(canFlushStreamingPrefix(prefix, directCtx, true)).toBe(false);
    }
    const flushable = ["北京今天晴", "答案是 42。", "你好"];
    for (const prefix of flushable) {
      expect(canFlushStreamingPrefix(prefix, directCtx, true)).toBe(true);
    }
    // 无工具回合不做承诺暂存（仅静默场景暂存）
    expect(canFlushStreamingPrefix("我看", directCtx, false)).toBe(true);
  });
});
