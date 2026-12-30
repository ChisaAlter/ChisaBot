import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";
import type { ThreadActivity } from "../src/lib/conversations/bot-thread";
import { useConversationSync } from "../src/lib/conversations/use-conversation-sync";

type Subscriber = {
  onEvent?: (input: {
    event: Record<string, unknown>;
    messages: Message[];
  }) => { messages?: Message[]; stopPropagation?: boolean } | undefined;
  onRunStartedEvent?: () => void;
  onRunFinalized?: () => void;
  onRunFailed?: () => void;
};

type FakeAgent = {
  agentId: string;
  isRunning: boolean;
  messages: Message[];
  subscribe: (s: Subscriber) => { unsubscribe: () => void };
  detachActiveRun: () => Promise<void>;
};

function createFakeAgent(initial: Message[]) {
  const subscribers: Subscriber[] = [];
  const agent: FakeAgent = {
    agentId: "agent_sync_test",
    isRunning: false,
    messages: initial,
    subscribe: (s) => {
      subscribers.push(s);
      return { unsubscribe: () => undefined };
    },
    detachActiveRun: async () => undefined,
  };
  return { agent, subscribers };
}

function activity(seq: string, running: boolean): ThreadActivity {
  return {
    threadId: "thread_sync_test",
    seq,
    running,
    workers: null,
    inbox: null,
    revision: "0",
  };
}

describe("useConversationSync 服务端后台快速续跑同步收敛（不依赖轮询恰好抓到 running）", () => {
  afterEach(() => {
    cleanup();
  });

  function mountSync(initialMessages: Message[]) {
    const { agent, subscribers } = createFakeAgent(initialMessages);
    const listeners = new Set<(value: ThreadActivity) => void>();
    let connectCalls = 0;
    let serverMessages: Message[] = initialMessages;
    const server = {
      get messages() {
        return serverMessages;
      },
      set messages(next: Message[]) {
        serverMessages = next;
      },
    };

    const connect = async (options: {
      agent: FakeAgent;
      snapshotAfter?: string[];
    }) => {
      connectCalls += 1;
      const sub = subscribers.at(-1);
      if (!sub?.onEvent) return;
      const event = {
        type: "MESSAGES_SNAPSHOT",
        messages: server.messages,
      };
      const result = sub.onEvent({
        event,
        messages: options.agent.messages,
      });
      if (result && Array.isArray(result.messages)) {
        options.agent.messages = result.messages;
      }
    };

    function Probe() {
      useConversationSync(
        "thread_sync_test",
        agent as never,
        connect as never,
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        {
          liveTail: true,
          snapshotContinuations: true,
          skipReconcile: () => true,
        },
      );
      return null;
    }

    const qc = new QueryClient();
    render(h(QueryClientProvider, { client: qc }, h(Probe)));

    const emitActivity = (value: ThreadActivity) => {
      act(() => {
        for (const l of [...listeners]) l(value);
      });
    };

    return {
      agent,
      server,
      subscribers,
      emitActivity,
      connectCount: () => connectCalls,
    };
  }

  test("本机回合挂起后 rebase=true，后台凭据续跑在两次 /sync 之间完成（running=false、seq 前进）也能一次 merge 补齐且不重复", async () => {
    const m1User: Message = { id: "u1", role: "user", content: "配置 ima" };
    const m1Asst: Message = {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tc_1",
          type: "function",
          function: { name: "vault_request_secret", arguments: "{}" },
        },
      ],
    } as Message;
    const continuationReply: Message = {
      id: "m2-final",
      role: "assistant",
      content: "凭据已就绪 G0_SYNC_UNIT_DONE",
    };
    const h = mountSync([m1User, m1Asst]);
    h.server.messages = [m1User, m1Asst];

    // 打开后首次 /sync 只记基线
    h.emitActivity(activity("7", false));
    expect(h.connectCount()).toBe(0);

    // 本机初始回合结束触发 onRunFinalized → rebase=true、lastOwnFinishAt=now
    act(() => {
      for (const s of h.subscribers) s.onRunFinalized?.();
    });

    // 后台续跑在 2s 轮询间隔内跑完：local_events max(sequence) 7 -> 13，running 已回到 false
    h.server.messages = [m1User, m1Asst, continuationReply];
    h.emitActivity(activity("13", false));

    expect(h.connectCount()).toBe(1);
    expect(h.agent.messages.map((m) => m.id)).toEqual(["u1", "a1", "m2-final"]);
    // 再轮询一次相同 seq 不会重复 connect，也不会重复消息
    h.emitActivity(activity("13", false));
    expect(h.connectCount()).toBe(1);
    expect(h.agent.messages).toHaveLength(3);
  });

  test("本机回合仍在跑时收到过 seq 轮询（busy 分支 rebase=true 不更新基线），续跑随后完成后同样补齐", async () => {
    const u1: Message = { id: "u1", role: "user", content: "需求" };
    const a1: Message = { id: "a1", role: "assistant", content: "先查一下" };
    const m2: Message = {
      id: "m2",
      role: "assistant",
      content: "后台续跑结果",
    };
    const h = mountSync([u1, a1]);
    h.server.messages = [u1, a1];

    h.emitActivity(activity("3", false));
    expect(h.connectCount()).toBe(0);

    // 本机 busy 时 /sync 回报 seq 前进：只置 rebase、不推进 last 基线
    h.agent.isRunning = true;
    h.emitActivity(activity("9", true));
    expect(h.connectCount()).toBe(0);
    h.agent.isRunning = false;
    act(() => {
      for (const s of h.subscribers) s.onRunFinalized?.();
    });

    // 后台续跑接着在轮询间隔内完成，seq 前进到 15，running=false
    h.server.messages = [u1, a1, m2];
    h.emitActivity(activity("15", false));

    expect(h.connectCount()).toBe(1);
    expect(h.agent.messages.map((m) => m.id)).toEqual(["u1", "a1", "m2"]);
  });

  test("连续 20 轮「本机回合完成 → 后台续跑在轮询间隔内完成（seq 前进、running=false）」每轮各补齐恰好 1 条终稿、0 漏窗 0 重复", async () => {
    const h = mountSync([{ id: "u0", role: "user", content: "start" }]);
    let seq = 10;
    h.server.messages = h.agent.messages.slice();
    h.emitActivity(activity(String(seq), false));

    for (let round = 1; round <= 20; round++) {
      act(() => {
        for (const s of h.subscribers) s.onRunFinalized?.();
      });
      seq += 6;
      const reply: Message = {
        id: `fast-cont-${round}`,
        role: "assistant",
        content: `G0_FAST_ROUND_${round}`,
      };
      h.server.messages = [...h.server.messages, reply];
      await act(async () => {
        h.emitActivity(activity(String(seq), false));
        await Promise.resolve();
      });
      expect(h.agent.messages.filter((m) => m.id === reply.id)).toHaveLength(1);
    }

    expect(h.connectCount()).toBe(20);
    const expectedIds = Array.from(
      { length: 20 },
      (_, i) => `fast-cont-${i + 1}`,
    );
    expect(h.agent.messages.slice(-20).map((m) => m.id)).toEqual(expectedIds);
    expect(new Set(h.agent.messages.map((m) => m.id)).size).toBe(
      h.agent.messages.length,
    );
  });

  test("seq 未变但权威快照 updatedAt 推进（如其他内核只提交消息快照）时同样触发 merge 补齐", () => {
    const u1: Message = { id: "u1", role: "user", content: "需求" };
    const m2: Message = {
      id: "m2-upd",
      role: "assistant",
      content: "快照补齐终稿",
    };
    const h = mountSync([u1]);
    h.server.messages = [u1];
    const a0 = {
      ...activity("7", false),
      updatedAt: "2026-12-30T10:00:00.000Z",
    };
    h.emitActivity(a0);
    expect(h.connectCount()).toBe(0);

    act(() => {
      for (const s of h.subscribers) s.onRunFinalized?.();
    });
    h.server.messages = [u1, m2];
    const a1 = {
      ...activity("7", false),
      updatedAt: "2026-12-30T10:00:02.000Z",
    };
    h.emitActivity(a1);
    expect(h.connectCount()).toBe(1);
    expect(h.agent.messages.map((m) => m.id)).toEqual(["u1", "m2-upd"]);
  });
});
