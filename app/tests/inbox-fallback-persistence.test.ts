import { afterEach, beforeEach, describe, expect, test } from "bun:test";

type InboxModule = typeof import("../src/lib/conversations/thread-inbox");

let mod: InboxModule;
let fetchLogs: Array<{
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}> = [];
let postResponse: Record<string, unknown> = { queued: false };
let postStatus = 200;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

describe("persistent inbox fallback survives reload", () => {
  beforeEach(async () => {
    mod = await import("../src/lib/conversations/thread-inbox");
    mod.resetQueuedMessages();
    fetchLogs = [];
    postResponse = { queued: false };
    postStatus = 200;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      let body: Record<string, unknown> | null = null;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      fetchLogs.push({ url, method, body });
      if (method === "POST" && url.includes("/inbox")) {
        return json(postResponse, postStatus);
      }
      if (method === "GET" && url.includes("/inbox")) {
        return json({ running: false, paused: false, items: [] });
      }
      return json({ ok: true });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    mod.resetQueuedMessages();
  });

  test("parkWhenInactive fallback persists across reload and resubmits the same id", async () => {
    const outcome = await mod.queueMessage(
      "t-fallback",
      "回退消息：请稍后回答",
      "m-fallback",
      { mode: "queue", parkWhenInactive: true },
    );
    expect(outcome).toBe("queued");
    expect(mod.queuedFor("t-fallback").map((item) => item.id)).toEqual([
      "m-fallback",
    ]);
    expect(
      window.localStorage.getItem(mod.PENDING_QUEUE_STORAGE_KEY),
    ).toContain("m-fallback");

    // Simulate a page reload: in-memory queue is dropped, persisted queue is rehydrated.
    mod.resetQueuedMessages({ clearPersistedPending: false });
    mod.hydrateQueuedMessages();
    expect(mod.queuedFor("t-fallback").map((item) => item.id)).toEqual([
      "m-fallback",
    ]);

    postResponse = { queued: true, status: "queued", messageId: "m-fallback" };
    await mod.restoreQueue("t-fallback");
    await waitFor(
      () =>
        fetchLogs.filter(
          (log) => log.method === "POST" && log.url.includes("/inbox"),
        ).length >= 2,
    );
    const posts = fetchLogs.filter(
      (log) => log.method === "POST" && log.url.includes("/inbox"),
    );
    expect(posts.at(-1)?.body?.id).toBe("m-fallback");
    await waitFor(() => mod.queuedFor("t-fallback")[0]?.status === "queued");
    expect(mod.queuedFor("t-fallback")[0]?.status).toBe("queued");
  });

  test("failed fallback stays visible in the persistent queue after reload", async () => {
    postStatus = 500;
    postResponse = { error: "服务暂时不可用" };
    const outcome = await mod.queueMessage(
      "t-failed",
      "失败消息",
      "m-failed",
      { mode: "queue", parkWhenInactive: true },
    );
    expect(outcome).toBe("failed");
    expect(mod.queuedFor("t-failed")[0]?.status).toBe("failed");

    mod.resetQueuedMessages({ clearPersistedPending: false });
    mod.hydrateQueuedMessages();
    const restored = mod.queuedFor("t-failed")[0];
    expect(restored?.id).toBe("m-failed");
    expect(restored?.status).toBe("failed");
  });
});
