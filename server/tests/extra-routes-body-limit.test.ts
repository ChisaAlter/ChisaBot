import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { createHistorySummaryModelService } from "../src/agents/history-summary-settings";
import type { AppVariables } from "../src/auth/guards";
import { createBrowserBookmarks } from "../src/browser-bookmarks/service";
import type { Database } from "../src/db/client";
import { createImService } from "../src/im/service";
import { createLivePanelService } from "../src/live-panels/service";
import type { LivePanelStore } from "../src/live-panels/store";

function makeRequireUser(
  role: "admin" | "user" | "unauthenticated",
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    if (role === "unauthenticated") {
      return c.json({ error: "请先登录" }, 401);
    }
    c.set("actor", {
      id: `user-${role}`,
      email: `${role}@example.com`,
      name: role,
      role,
    });
    await next();
  };
}

const OVERSIZED_JSON = JSON.stringify({ pad: "a".repeat(2 * 1024 * 1024) });

describe("extra-route modules bodyLimit enforcement", () => {
  test("browser-bookmarks rejects 2 MiB payloads with 413 after requireUser", async () => {
    const fakeDb = {
      $client: {
        unsafe: async () => [],
      },
    } as unknown as Database;
    const bookmarks = createBrowserBookmarks(fakeDb);
    const authedApp = bookmarks.routes(makeRequireUser("user"));
    const unauthedApp = bookmarks.routes(makeRequireUser("unauthenticated"));

    const unauthedRes = await unauthedApp.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_JSON,
    });
    expect(unauthedRes.status).toBe(401);

    for (const req of [
      { method: "POST", path: "/" },
      { method: "PUT", path: "/order" },
      { method: "PATCH", path: "/bm-1" },
    ]) {
      const res = await authedApp.request(req.path, {
        method: req.method,
        headers: { "content-type": "application/json" },
        body: OVERSIZED_JSON,
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "请求体过大。" });
    }
  });

  test("im authenticated routes reject 2 MiB payloads with 413 while preserving requireUser", async () => {
    const fakeDb = {
      $client: {
        unsafe: async () => [],
      },
    } as unknown as Database;
    const im = createImService({
      database: fakeDb,
      encryptionKey: "0123456789abcdef0123456789abcdef",
      botAvailable: async () => false,
      runTurn: async () => ({ replyText: "" }),
    });
    const authedApp = im.routes(makeRequireUser("user"));
    const unauthedApp = im.routes(makeRequireUser("unauthenticated"));

    const unauthedRes = await unauthedApp.request("/connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_JSON,
    });
    expect(unauthedRes.status).toBe(401);

    for (const req of [
      { method: "POST", path: "/connections" },
      { method: "POST", path: "/test" },
      { method: "PATCH", path: "/connections/conn-1" },
      { method: "POST", path: "/qr/start" },
      { method: "POST", path: "/weixin/qr" },
    ]) {
      const res = await authedApp.request(req.path, {
        method: req.method,
        headers: { "content-type": "application/json" },
        body: OVERSIZED_JSON,
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "请求体过大。" });
    }
  });

  test("live-panels routes reject 2 MiB payloads with 413 after requireUser", async () => {
    const fakeStore = {
      list: async () => [],
      get: async () => {
        throw new Error("should not reach store");
      },
    } as unknown as LivePanelStore;
    const livePanels = createLivePanelService({
      store: fakeStore,
      runHeadless: async () => {},
    });
    const authedApp = livePanels.routes(makeRequireUser("user"));
    const unauthedApp = livePanels.routes(makeRequireUser("unauthenticated"));

    const unauthedRes = await unauthedApp.request("/order", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_JSON,
    });
    expect(unauthedRes.status).toBe(401);

    for (const req of [
      { method: "POST", path: "/order" },
      { method: "PATCH", path: "/panel-1" },
    ]) {
      const res = await authedApp.request(req.path, {
        method: req.method,
        headers: { "content-type": "application/json" },
        body: OVERSIZED_JSON,
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "请求体过大。" });
    }
  });

  test("history-summary-settings rejects 2 MiB payloads with 413 after requireUser/requireAdmin and accepts valid small payloads", async () => {
    let savedModel: string | null = null;
    const svc = createHistorySummaryModelService({
      store: {
        read: async () => savedModel,
        write: async (model) => {
          savedModel = model;
          return savedModel;
        },
      },
    });
    const adminApp = svc.routes(makeRequireUser("admin"));
    const memberApp = svc.routes(makeRequireUser("user"));

    const forbiddenRes = await memberApp.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_JSON,
    });
    expect(forbiddenRes.status).toBe(403);

    const oversizedRes = await adminApp.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_JSON,
    });
    expect(oversizedRes.status).toBe(413);
    expect(await oversizedRes.json()).toEqual({ error: "请求体过大。" });

    const okRes = await adminApp.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini" }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ model: "gpt-4o-mini" });
  });
});
