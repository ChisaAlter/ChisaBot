import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AgentActor } from "../src/agents/profile-types";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import {
  type AgentChannel,
  type ChannelStore,
  createChannelRoutes,
} from "../src/channels/routes";

/**
 * D11 / OpenBot #39691 同族收尾（只借思路不复制代码）：频道软删（DELETE /api/channels/:id）必须
 * 停止正在进行中的回合、并取消挂载在该 thread 上的网页例程——删除前与单聊线程删除的生命周期
 * 处理不对称：那条路径强制先停后删 + 取消例程，频道软删什么都不做，回合照跑照计费、例程照
 * 到点发进一段没人看得到的对话。
 */

const OWNER: AuthenticatedActor = {
  id: "user-owner",
  email: "owner@example.com",
  name: "Owner",
  role: "admin",
  image: null,
};

function makeChannel(channelId: string, threadId: string): AgentChannel {
  return {
    id: channelId,
    name: "测试频道",
    agentIds: ["bot-1"],
    threadId,
    active: true,
    lastMessageAt: null,
  };
}

function makeStore(options: {
  channelId: string;
  threadId: string;
  softDeleteResult: boolean;
}): ChannelStore {
  const channel = makeChannel(options.channelId, options.threadId);
  return {
    get: async (_actor: AgentActor, channelId: string) =>
      channelId === options.channelId ? channel : null,
    softDelete: async () =>
      options.softDeleteResult ? { threadId: options.threadId } : false,
  } as unknown as ChannelStore;
}

function buildApp(
  store: ChannelStore,
  lifecycle?: {
    stopActiveTurn?: (threadId: string) => Promise<void>;
    cancelSchedules?: (
      ownerUserId: string,
      threadIds: string[],
    ) => Promise<number>;
  },
) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    c,
    next,
  ) => {
    c.set("actor", OWNER);
    await next();
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route(
    "/api/channels",
    createChannelRoutes(
      store,
      requireUser,
      undefined,
      undefined,
      undefined,
      undefined,
      lifecycle,
    ),
  );
  return app;
}

describe("D11 频道软删生命周期收尾（stop + cancel schedules）", () => {
  test("首次软删：停止进行中回合并取消挂载例程", async () => {
    const stopped: string[] = [];
    const cancelled: { owner: string; threadIds: string[] }[] = [];
    const store = makeStore({
      channelId: "ch-1",
      threadId: "th-1",
      softDeleteResult: true,
    });
    const app = buildApp(store, {
      stopActiveTurn: async (threadId) => {
        stopped.push(threadId);
      },
      cancelSchedules: async (owner, threadIds) => {
        cancelled.push({ owner, threadIds });
        return threadIds.length;
      },
    });

    const response = await app.request("/api/channels/ch-1", {
      method: "DELETE",
    });
    expect(response.status).toBe(204);
    expect(stopped).toEqual(["th-1"]);
    expect(cancelled).toEqual([{ owner: OWNER.id, threadIds: ["th-1"] }]);
  });

  test("重复删除（已删过）不触发收尾——收尾跟随真实删除而不是请求次数", async () => {
    const stopped: string[] = [];
    const cancelled: unknown[] = [];
    const store = makeStore({
      channelId: "ch-1",
      threadId: "th-1",
      softDeleteResult: false, // 已删除过：softDelete 返回 false（no-op）
    });
    const app = buildApp(store, {
      stopActiveTurn: async (threadId) => {
        stopped.push(threadId);
      },
      cancelSchedules: async () => {
        cancelled.push(1);
        return 0;
      },
    });

    const response = await app.request("/api/channels/ch-1", {
      method: "DELETE",
    });
    expect(response.status).toBe(204);
    expect(stopped).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  test("收尾失败不影响删除结果（best-effort：频道已经藏起来了）", async () => {
    const store = makeStore({
      channelId: "ch-1",
      threadId: "th-1",
      softDeleteResult: true,
    });
    const app = buildApp(store, {
      stopActiveTurn: async () => {
        throw new Error("runner unavailable");
      },
      cancelSchedules: async () => {
        throw new Error("db unavailable");
      },
    });

    const response = await app.request("/api/channels/ch-1", {
      method: "DELETE",
    });
    expect(response.status).toBe(204);
  });

  test("未配置 lifecycle（测试替身/非 local 模式）退化为仅软删，不报错", async () => {
    const store = makeStore({
      channelId: "ch-1",
      threadId: "th-1",
      softDeleteResult: true,
    });
    const app = buildApp(store, undefined);
    const response = await app.request("/api/channels/ch-1", {
      method: "DELETE",
    });
    expect(response.status).toBe(204);
  });
});
