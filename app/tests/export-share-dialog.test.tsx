import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";
import type {
  ChannelShareSummaryResponse,
  ChannelShareView,
} from "../../shared/channel-export";
import { installHappyDomInspectGuards } from "./preload-dom";

type DialogModule = typeof import("../src/components/channels/export-share-dialog");

let dialogMod: DialogModule;
let registeredHere = false;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  installHappyDomInspectGuards();
  dialogMod = await import("../src/components/channels/export-share-dialog");
}, 20_000);

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function renderWithQuery(node: ReturnType<typeof h>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(h(QueryClientProvider, { client: queryClient }, node));
}

describe("ExportShareDialog", () => {
  test("renders export & share tabs, privacy callout, creates and revokes read-only links", async () => {
    const shares: ChannelShareView[] = [];
    const summaryPayload = (): ChannelShareSummaryResponse => ({
      title: "产品发布检查清单",
      botName: "Chisa 助手",
      messageCount: 18,
      secretFindings: [],
      shares: [...shares],
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/channels/ch-1/shares") && method === "GET") {
        return new Response(JSON.stringify(summaryPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/channels/ch-1/shares") && method === "POST") {
        const created: ChannelShareView = {
          id: "share-1",
          slug: "k8m2p9x4q1v7n3w5",
          path: "/s/k8m2p9x4q1v7n3w5/",
          title: "产品发布检查清单",
          messageCount: 18,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        };
        shares.unshift(created);
        return new Response(JSON.stringify({ share: created }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        url.endsWith("/api/channels/ch-1/shares/share-1") &&
        method === "DELETE"
      ) {
        shares.length = 0;
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: "not mocked" }), {
        status: 404,
      });
    }) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-1",
        channelTitle: "产品发布检查清单",
        open: true,
        onOpenChange: () => {},
      }),
    );

    await waitFor(() => {
      expect(view.getByText("当前会话 · 产品发布检查清单（18 条消息）")).toBeTruthy();
    });

    // Switch to 只读链接 tab
    fireEvent.click(view.getByTestId("export-share-tab-share"));
    expect(view.getByTestId("share-privacy-callout").textContent).toContain(
      "敏感信息检查已通过",
    );

    // Create a read-only link
    fireEvent.click(view.getByTestId("create-share-link-btn"));
    await waitFor(() => {
      expect(view.getByTestId("share-row-k8m2p9x4q1v7n3w5")).toBeTruthy();
    });

    // Revoke the link
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.queryByTestId("share-row-k8m2p9x4q1v7n3w5")).toBeNull();
    });
  });

  test("disables actions and shows helper state for empty or draft channels", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          title: "新会话",
          botName: "Chisa 助手",
          messageCount: 0,
          secretFindings: [],
          shares: [],
        } satisfies ChannelShareSummaryResponse),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-empty",
        channelTitle: "新会话",
        isEmpty: true,
        open: true,
        onOpenChange: () => {},
      }),
    );

    await waitFor(() => {
      expect(view.getByTestId("export-share-empty-state")).toBeTruthy();
    });

    const downloadBtn = view.getByTestId(
      "export-download-btn",
    ) as HTMLButtonElement;
    const copyBtn = view.getByTestId(
      "export-copy-markdown-btn",
    ) as HTMLButtonElement;
    expect(downloadBtn.disabled).toBe(true);
    expect(copyBtn.disabled).toBe(true);

    fireEvent.click(view.getByTestId("export-share-tab-share"));
    const createBtn = view.getByTestId(
      "create-share-link-btn",
    ) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
  });

  test("formats Happy DOM elements concisely on failed null assertions without OOM", () => {
    const el = document.createElement("div");
    el.setAttribute("data-testid", "inspect-guard-probe");
    document.body.appendChild(el);
    let failureMessage = "";
    try {
      expect(el).toBeNull();
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
    } finally {
      el.remove();
    }
    expect(failureMessage).toContain('<div data-testid="inspect-guard-probe">');
    expect(failureMessage.length).toBeLessThan(256);
  });
});
