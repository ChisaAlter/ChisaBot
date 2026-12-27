import { afterEach, describe, expect, test } from "bun:test";
import {
  downloadUsageCsv,
  fetchUsageDetailPage,
  usageExtendedQueryOptions,
} from "../src/lib/admin-workbench";

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalCreateElement = document.createElement.bind(document);

afterEach(() => {
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  document.createElement = originalCreateElement;
});

describe("usage workbench lib forwards agentId filter", () => {
  test("usageExtendedQueryOptions sends agentId only when set", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ analytics: {}, window: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await usageExtendedQueryOptions({ days: 7 }).queryFn?.({} as never);
    await usageExtendedQueryOptions({ days: 7, agentId: "bot-a" }).queryFn?.(
      {} as never,
    );
    expect(urls[0]).toBe("/api/usage/extended?days=7");
    expect(urls[1]).toBe("/api/usage/extended?agentId=bot-a&days=7");
  });

  test("fetchUsageDetailPage sends agentId when set", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ events: [], hasMore: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await fetchUsageDetailPage({ limit: 50 });
    await fetchUsageDetailPage({
      limit: 50,
      before: "2026-12-26T00:00:00.000Z",
      agentId: "bot-b",
    });
    expect(urls[0]).toBe("/api/usage/detail?limit=50");
    expect(urls[1]).toBe(
      "/api/usage/detail?limit=50&before=2026-12-26T00%3A00%3A00.000Z&agentId=bot-b",
    );
  });

  test("downloadUsageCsv includes agentId in the export URL", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("id,kind\r\n", {
        status: 200,
        headers: { "content-type": "text/csv" },
      });
    }) as typeof fetch;
    URL.createObjectURL = () => "blob:usage";
    URL.revokeObjectURL = () => {};
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = () => {};
    try {
      await downloadUsageCsv({ days: 30, agentId: "bot-a" });
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
    expect(urls[0]).toBe("/api/usage/export.csv?agentId=bot-a&days=30");
  });
});
