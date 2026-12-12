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
import { Fragment, createElement as h } from "react";
import type {
  ChannelShareSummaryResponse,
  ChannelShareView,
} from "../../shared/channel-export";
import { installHappyDomInspectGuards } from "./preload-dom";

type DialogModule = typeof import("../src/components/channels/export-share-dialog");
type ConfirmModule = typeof import("../src/components/ui/confirm");
type ToastModule = typeof import("../src/components/ui/toast");

let dialogMod: DialogModule;
let confirmMod: ConfirmModule;
let toastMod: ToastModule;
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
  confirmMod = await import("../src/components/ui/confirm");
  toastMod = await import("../src/components/ui/toast");
}, 20_000);

afterEach(() => {
  globalThis.fetch = originalFetch;
  toastMod?.resetToastsForTest();
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  toastMod?.resetToastsForTest();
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
  return render(
    h(
      QueryClientProvider,
      { client: queryClient },
      h(Fragment, null, node, h(confirmMod.ConfirmHost), h(toastMod.Toaster)),
    ),
  );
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

    // Revoke the link via confirmation dialog
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.getByText("撤销只读链接？")).toBeTruthy();
    });
    fireEvent.click(view.getByText("确认撤销"));
    await waitFor(() => {
      expect(view.queryByTestId("share-row-k8m2p9x4q1v7n3w5") === null).toBe(
        true,
      );
    });
  });

  test("gates privacy callout and share creation while summary is pending", async () => {
    let resolveSummary: ((response: Response) => void) | undefined;

    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveSummary = resolve;
      })) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-pending",
        channelTitle: "加载中会话",
        open: true,
        onOpenChange: () => {},
      }),
    );

    fireEvent.click(view.getByTestId("export-share-tab-share"));

    expect(view.getByTestId("share-privacy-loading").textContent).toContain(
      "正在检查会话敏感信息",
    );
    expect(view.queryByTestId("share-privacy-callout") === null).toBe(true);
    expect(view.queryByTestId("share-secret-warning") === null).toBe(true);

    const expirySelect = view.getByLabelText(
      "链接有效期",
    ) as HTMLSelectElement;
    const createBtn = view.getByTestId(
      "create-share-link-btn",
    ) as HTMLButtonElement;
    expect(expirySelect.disabled).toBe(true);
    expect(createBtn.disabled).toBe(true);

    resolveSummary?.(
      new Response(
        JSON.stringify({
          title: "加载中会话",
          botName: "Chisa 助手",
          messageCount: 6,
          secretFindings: [],
          shares: [],
        } satisfies ChannelShareSummaryResponse),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    await waitFor(() => {
      expect(view.getByTestId("share-privacy-callout").textContent).toContain(
        "敏感信息检查已通过",
      );
    });
    expect(expirySelect.disabled).toBe(false);
    expect(createBtn.disabled).toBe(false);
  });

  test("renders sanitized summary error with retry recovery and gates creation until loaded", async () => {
    let attempt = 0;
    let resolveRetry: ((response: Response) => void) | undefined;

    globalThis.fetch = (() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: 'PostgresError: relation "channel_shares" does not exist',
            }),
            {
              status: 500,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveRetry = resolve;
      });
    }) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-err",
        channelTitle: "故障会话",
        open: true,
        onOpenChange: () => {},
      }),
    );

    fireEvent.click(view.getByTestId("export-share-tab-share"));

    await waitFor(() => {
      expect(view.getByTestId("export-share-summary-error")).toBeTruthy();
    });

    const summaryAlert = view.getByTestId("export-share-summary-error");
    expect(summaryAlert.textContent).toContain("服务暂时不可用");
    expect(summaryAlert.textContent).not.toContain("PostgresError");
    expect(summaryAlert.textContent).not.toContain("channel_shares");

    expect(view.getByTestId("share-privacy-error").textContent).toContain(
      "敏感信息检查未完成",
    );
    expect(view.queryByTestId("share-privacy-callout") === null).toBe(true);

    const expirySelect = view.getByLabelText(
      "链接有效期",
    ) as HTMLSelectElement;
    const createBtn = view.getByTestId(
      "create-share-link-btn",
    ) as HTMLButtonElement;
    expect(expirySelect.disabled).toBe(true);
    expect(createBtn.disabled).toBe(true);

    // Click retry -> transitions back to loading state while refetching
    const retryBtn = view.getByTestId(
      "export-share-retry-btn",
    ) as HTMLButtonElement;
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(view.getByTestId("share-privacy-loading")).toBeTruthy();
    });
    expect(attempt).toBe(2);
    expect(expirySelect.disabled).toBe(true);
    expect(createBtn.disabled).toBe(true);

    resolveRetry?.(
      new Response(
        JSON.stringify({
          title: "故障会话",
          botName: "Chisa 助手",
          messageCount: 9,
          secretFindings: [],
          shares: [],
        } satisfies ChannelShareSummaryResponse),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    await waitFor(() => {
      expect(view.queryByTestId("export-share-summary-error") === null).toBe(
        true,
      );
      expect(view.getByTestId("share-privacy-callout")).toBeTruthy();
    });
    expect(expirySelect.disabled).toBe(false);
    expect(createBtn.disabled).toBe(false);
  });

  test("renders secret warning callout when sensitive findings are present", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          title: "密钥排查",
          botName: "Chisa 助手",
          messageCount: 4,
          secretFindings: [
            { rule: "api_key", label: "API Key", count: 2 },
            { rule: "token", label: "Bearer Token", count: 1 },
          ],
          shares: [],
        } satisfies ChannelShareSummaryResponse),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-secret",
        channelTitle: "密钥排查",
        open: true,
        onOpenChange: () => {},
      }),
    );

    fireEvent.click(view.getByTestId("export-share-tab-share"));

    await waitFor(() => {
      expect(view.getByTestId("share-secret-warning")).toBeTruthy();
    });
    const warning = view.getByTestId("share-secret-warning");
    expect(warning.textContent).toContain("API Key ×2");
    expect(warning.textContent).toContain("Bearer Token ×1");
    expect(view.queryByTestId("share-privacy-callout") === null).toBe(true);
  });

  test("cancels revocation on cancel button or Escape without closing ExportShareDialog, and revokes on confirm", async () => {
    let deleteCount = 0;
    const shares: ChannelShareView[] = [
      {
        id: "share-live",
        slug: "live-link-1",
        path: "/s/live-link-1/",
        title: "线上发布",
        messageCount: 12,
        createdAt: new Date().toISOString(),
        expiresAt: null,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/channels/ch-revoke/shares") && method === "GET") {
        return new Response(
          JSON.stringify({
            title: "线上发布",
            botName: "Chisa 助手",
            messageCount: 12,
            secretFindings: [],
            shares: [...shares],
          } satisfies ChannelShareSummaryResponse),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (
        url.endsWith("/api/channels/ch-revoke/shares/share-live") &&
        method === "DELETE"
      ) {
        deleteCount += 1;
        shares.length = 0;
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: "not mocked" }), {
        status: 404,
      });
    }) as unknown as typeof fetch;

    let dialogOpen = true;
    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-revoke",
        channelTitle: "线上发布",
        open: true,
        onOpenChange: (nextOpen) => {
          dialogOpen = nextOpen;
        },
      }),
    );

    fireEvent.click(view.getByTestId("export-share-tab-share"));
    await waitFor(() => {
      expect(view.getByTestId("share-row-live-link-1")).toBeTruthy();
    });

    // 1. Open confirm dialog and click 取消
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.getByText("撤销只读链接？")).toBeTruthy();
    });
    fireEvent.click(view.getByText("取消"));
    await waitFor(() => {
      expect(view.queryByText("撤销只读链接？") === null).toBe(true);
    });
    expect(deleteCount).toBe(0);
    expect(dialogOpen).toBe(true);
    expect(view.getByTestId("share-row-live-link-1")).toBeTruthy();

    // 2. Open confirm dialog and press Escape -> closes only confirmation dialog
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.getByText("撤销只读链接？")).toBeTruthy();
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(view.queryByText("撤销只读链接？") === null).toBe(true);
    });
    expect(deleteCount).toBe(0);
    expect(dialogOpen).toBe(true);
    expect(view.getByTestId("export-share-dialog")).toBeTruthy();

    // 3. Open confirm dialog and confirm revocation
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.getByText("确认撤销")).toBeTruthy();
    });
    fireEvent.click(view.getByText("确认撤销"));
    await waitFor(() => {
      expect(view.queryByTestId("share-row-live-link-1") === null).toBe(true);
    });
    expect(deleteCount).toBe(1);
  });

  test("sanitizes raw technical error messages in download, copy, create, and revoke toasts", async () => {
    const shares: ChannelShareView[] = [
      {
        id: "share-err",
        slug: "err-link-1",
        path: "/s/err-link-1/",
        title: "错误脱敏测试",
        messageCount: 5,
        createdAt: new Date().toISOString(),
        expiresAt: null,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/channels/ch-toast/shares") && method === "GET") {
        return new Response(
          JSON.stringify({
            title: "错误脱敏测试",
            botName: "Chisa 助手",
            messageCount: 5,
            secretFindings: [],
            shares,
          } satisfies ChannelShareSummaryResponse),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url.includes("/api/channels/ch-toast/export")) {
        throw new TypeError("Failed to fetch");
      }
      if (url.endsWith("/api/channels/ch-toast/shares") && method === "POST") {
        return new Response(
          JSON.stringify({
            error: 'PostgresError: column "slug" violates unique constraint',
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (
        url.endsWith("/api/channels/ch-toast/shares/share-err") &&
        method === "DELETE"
      ) {
        return new Response(
          JSON.stringify({
            error: "ERR_SOCKET_HANG_UP at /srv/server/export.ts:42",
          }),
          {
            status: 500,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ error: "not mocked" }), {
        status: 404,
      });
    }) as unknown as typeof fetch;

    const view = renderWithQuery(
      h(dialogMod.ExportShareDialog, {
        channelId: "ch-toast",
        channelTitle: "错误脱敏测试",
        open: true,
        onOpenChange: () => {},
      }),
    );

    await waitFor(() => {
      expect(view.getByText("当前会话 · 错误脱敏测试（5 条消息）")).toBeTruthy();
    });

    // Download failure (network TypeError)
    fireEvent.click(view.getByTestId("export-download-btn"));
    await waitFor(() => {
      expect(view.getByText("无法连接到服务，请检查网络后重试。")).toBeTruthy();
    });
    expect(view.queryByText(/Failed to fetch/) === null).toBe(true);

    toastMod.resetToastsForTest();

    // Copy markdown failure (network TypeError)
    fireEvent.click(view.getByTestId("export-copy-markdown-btn"));
    await waitFor(() => {
      expect(view.getByText("无法连接到服务，请检查网络后重试。")).toBeTruthy();
    });
    expect(view.queryByText(/Failed to fetch/) === null).toBe(true);

    toastMod.resetToastsForTest();

    // Create share failure (400 with raw PostgresError -> sanitized fallback)
    fireEvent.click(view.getByTestId("export-share-tab-share"));
    fireEvent.click(view.getByTestId("create-share-link-btn"));
    await waitFor(() => {
      expect(view.getByText("创建只读链接失败")).toBeTruthy();
    });
    expect(view.queryByText(/PostgresError/) === null).toBe(true);

    toastMod.resetToastsForTest();

    // Revoke share failure (500 with raw technical error -> sanitized 500 summary)
    fireEvent.click(view.getByText("撤销"));
    await waitFor(() => {
      expect(view.getByText("确认撤销")).toBeTruthy();
    });
    fireEvent.click(view.getByText("确认撤销"));
    await waitFor(() => {
      expect(view.getByText("服务暂时不可用，请稍后重试。")).toBeTruthy();
    });
    expect(view.queryByText(/ERR_SOCKET_HANG_UP/) === null).toBe(true);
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
