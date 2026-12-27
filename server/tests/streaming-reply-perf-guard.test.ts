import { describe, expect, test } from "bun:test";
import { canFlushStreamingPrefix } from "../../shared/reply-gate";
import type { TurnContext } from "../../shared/turn-context";
import { createImStreamCoordinator } from "../src/im/stream";
import type {
  ImAdapter,
  ImDeliveryReceipt,
  ImInbound,
  ImReply,
  ImStreamSession,
} from "../src/im/types";

const GROUP_CONTEXT: TurnContext = {
  kind: "conversation",
  trigger: "message",
  audience: "group",
  surface: "web",
  conversationId: "conv-group",
  groupTriggerMode: "summoned",
};

const PRIVATE_CONTEXT: TurnContext = {
  kind: "conversation",
  trigger: "message",
  audience: "direct",
  surface: "web",
  conversationId: "conv-direct",
};

function inbound(): ImInbound {
  return {
    messageId: "m-1",
    chatType: "private",
    chatId: "chat-1",
    userId: "u-1",
    text: "你好",
    mentioned: true,
    reply: {},
  };
}

function reply(text: string): ImReply {
  return { inbound: inbound(), chunks: [text], text };
}

/**
 * 流式协调器：门控仍与全文判定一致（控制值前缀暂存、放行后锁存），但每 token 不再整理全文——
 * 只在节流窗口命中或收尾刷出时做 Markdown→纯文本。OpenBot #42046 同族行为回归。
 */
describe("streaming gate head bounded and stable", () => {
  test("long prose prefix flushes identically no matter how long the text grows", () => {
    const base = "这是正常回答的开头。";
    expect(canFlushStreamingPrefix(base, GROUP_CONTEXT, false)).toBe(true);
    expect(canFlushStreamingPrefix(base + "很长的后续".repeat(2000), GROUP_CONTEXT, false)).toBe(true);
    expect(canFlushStreamingPrefix(base + "很长的后续".repeat(2000), PRIVATE_CONTEXT, true)).toBe(true);
  });

  test("silent control prefixes stay buffered past the bounded head (leading whitespace included)", () => {
    expect(canFlushStreamingPrefix("⟦chisabot:", GROUP_CONTEXT, false)).toBe(false);
    expect(canFlushStreamingPrefix("   \n  NO_", GROUP_CONTEXT, false)).toBe(false);
    expect(canFlushStreamingPrefix("无", GROUP_CONTEXT, false)).toBe(false);
    expect(canFlushStreamingPrefix("", GROUP_CONTEXT, false)).toBe(false);
    expect(canFlushStreamingPrefix("     ", GROUP_CONTEXT, false)).toBe(false);
  });

  test("silent token followed by prose is publishable (strict prefix gate, final judge decides)", () => {
    expect(
      canFlushStreamingPrefix("⟦chisabot:silent⟧ 这是补充说明", GROUP_CONTEXT, false),
    ).toBe(true);
  });

  test("empty-promise prefix still holds with tools before the first call", () => {
    expect(canFlushStreamingPrefix("好的，我这就去查一下。", PRIVATE_CONTEXT, true)).toBe(false);
    expect(canFlushStreamingPrefix("好的，查到了：今天构建全部通过。", PRIVATE_CONTEXT, true)).toBe(true);
    // 超过空承诺判定上限（160 字符）后与全文判定一致地放行
    const longProse = `日志里全是错误，我先列出来：\n${"- row\n".repeat(40)}`;
    expect(longProse.length).toBeGreaterThan(240);
    expect(canFlushStreamingPrefix(longProse, PRIVATE_CONTEXT, true)).toBe(true);
  });
});

describe("IM stream coordinator throttles full-text formatting", () => {
  test("streams a long reply with throttled updates instead of one per token", async () => {
    let began = 0;
    const updates: string[] = [];
    let finishedText = "";
    const adapter: ImAdapter = {
      platform: "telegram",
      markdown: true,
      maxChunk: 4096,
      async beginStream(): Promise<ImStreamSession> {
        began += 1;
        return {
          async update(text: string) {
            updates.push(text);
          },
          async finish(finalReply: ImReply): Promise<ImDeliveryReceipt> {
            finishedText = finalReply.text;
            return { messageIds: ["out-1"] };
          },
          async abort() {},
        };
      },
      async send() {
        return {};
      },
    } as unknown as ImAdapter;

    let clock = 1_000;
    const coordinator = createImStreamCoordinator({
      adapter,
      inbound: inbound(),
      turnContext: PRIVATE_CONTEXT,
      throttle: { minIntervalMs: 1_000, minDeltaChars: 16 },
      now: () => clock,
    });

    const chunks = Array.from({ length: 300 }, (_, i) => `第${i}段`);
    let cumulative = "";
    for (const chunk of chunks) {
      cumulative += chunk;
      clock += 10;
      coordinator.onText(cumulative);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    // 300 个 token 跨 3 秒：只允许节流窗口内的少数几次整文化
    expect(began).toBe(1);
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates.length).toBeLessThanOrEqual(5);
    // 已刷出的预览是累计文本的严格前缀（结尾由 finalize 落定）
    expect(cumulative.startsWith(updates[updates.length - 1] ?? "")).toBe(true);

    const result = await coordinator.finalize(reply(cumulative));
    expect(result.delivered).toBe(true);
    expect(finishedText).toBe(cumulative);
  });

  test("a silent control token still never begins the stream (zero flicker preserved)", async () => {
    let began = 0;
    const adapter: ImAdapter = {
      platform: "telegram",
      markdown: true,
      maxChunk: 4096,
      async beginStream(): Promise<ImStreamSession> {
        began += 1;
        return {
          async update() {},
          async finish(): Promise<ImDeliveryReceipt> {
            return { messageIds: ["out-1"] };
          },
          async abort() {},
        };
      },
      async send() {
        return {};
      },
    } as unknown as ImAdapter;

    const coordinator = createImStreamCoordinator({
      adapter,
      inbound: inbound(),
      turnContext: GROUP_CONTEXT,
      throttle: { minIntervalMs: 1_000, minDeltaChars: 16 },
      now: () => 1_000,
    });
    coordinator.onText("⟦chisabot:");
    coordinator.onText("⟦chisabot:silent⟧");
    expect(began).toBe(0);
    expect(coordinator.isActive()).toBe(false);
    await coordinator.abort("test_done");
  });

  test("gate latches once safe: later deltas keep streaming without re-gating on the full text", async () => {
    const updates: string[] = [];
    const adapter: ImAdapter = {
      platform: "telegram",
      markdown: true,
      maxChunk: 4096,
      async beginStream(): Promise<ImStreamSession> {
        return {
          async update(text: string) {
            updates.push(text);
          },
          async finish(): Promise<ImDeliveryReceipt> {
            return { messageIds: ["out-1"] };
          },
          async abort() {},
        };
      },
      async send() {
        return {};
      },
    } as unknown as ImAdapter;

    let clock = 5_000;
    const coordinator = createImStreamCoordinator({
      adapter,
      inbound: inbound(),
      turnContext: PRIVATE_CONTEXT,
      throttle: { minIntervalMs: 0, minDeltaChars: 1 },
      now: () => clock,
    });
    coordinator.onText("正常开头");
    clock += 10;
    coordinator.onText("正常开头，后面继续输出内容很长很长。");
    coordinator.onText("正常开头，后面继续输出内容很长很长。再来一段。");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(updates.at(-1)).toBe("正常开头，后面继续输出内容很长很长。再来一段。");
    await coordinator.abort("test_done");
  });
});
