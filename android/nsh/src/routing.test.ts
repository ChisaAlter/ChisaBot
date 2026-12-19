import { expect, test } from "nsh/test";
import {
  resolveMissingThreadHistory,
  shouldConnectLiveAfterInitialLoad,
} from "./routing";

class StubHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

test("resolveMissingThreadHistory allows a valid newly-created empty channel", async () => {
  const result = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => ({
      channel: {
        id: "ch-1",
        threadId: "th-1",
        agentIds: ["agent-1"],
        active: true,
        name: "新会话",
        lastMessage: null,
        lastMessageAt: null,
      },
    }),
  });
  expect(result).toEqual({ outcome: "ok" });
  expect(shouldConnectLiveAfterInitialLoad(result.outcome)).toBe(true);
});

test("resolveMissingThreadHistory preserves 401 unauthorized and skips connectLive", async () => {
  const result = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => {
      throw new StubHttpError(401, "登录已过期，请重新登录。");
    },
  });
  expect(result).toEqual({
    outcome: "unauthorized",
    message: "登录已过期，请重新登录。",
  });
  expect(shouldConnectLiveAfterInitialLoad(result.outcome)).toBe(false);
});

test("resolveMissingThreadHistory classifies 404/403 and invalid channels as unavailable", async () => {
  for (const status of [404, 403]) {
    const result = await resolveMissingThreadHistory({
      channelId: "ch-1",
      threadId: "th-1",
      agentId: "agent-1",
      fetchChannel: async () => {
        throw new StubHttpError(status, `HTTP ${status}`);
      },
    });
    expect(result).toEqual({
      outcome: "error",
      message: "会话已不存在或无法访问，请返回会话列表刷新。",
    });
    expect(shouldConnectLiveAfterInitialLoad(result.outcome)).toBe(false);
  }

  const inactive = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => ({
      channel: {
        id: "ch-1",
        threadId: "th-1",
        agentIds: ["agent-1"],
        active: false,
        name: "旧会话",
        lastMessage: null,
        lastMessageAt: null,
      },
    }),
  });
  expect(inactive).toEqual({
    outcome: "error",
    message: "会话已不存在或无法访问，请返回会话列表刷新。",
  });

  const nonEmpty = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => ({
      channel: {
        id: "ch-1",
        threadId: "th-1",
        agentIds: ["agent-1"],
        active: true,
        name: "已有消息",
        lastMessage: "hi",
        lastMessageAt: "2026-12-18T10:00:00.000Z",
      },
    }),
  });
  expect(nonEmpty).toEqual({
    outcome: "error",
    message: "会话已不存在或无法访问，请返回会话列表刷新。",
  });
});

test("resolveMissingThreadHistory surfaces transient 5xx and network errors without misreporting deletion", async () => {
  const serverErr = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => {
      throw new StubHttpError(503, "HTTP 503");
    },
  });
  expect(serverErr).toEqual({ outcome: "error", message: "HTTP 503" });
  expect(shouldConnectLiveAfterInitialLoad(serverErr.outcome)).toBe(false);

  const netErr = await resolveMissingThreadHistory({
    channelId: "ch-1",
    threadId: "th-1",
    agentId: "agent-1",
    fetchChannel: async () => {
      throw new Error("network timeout");
    },
  });
  expect(netErr).toEqual({ outcome: "error", message: "network timeout" });
  expect(shouldConnectLiveAfterInitialLoad(netErr.outcome)).toBe(false);
});
