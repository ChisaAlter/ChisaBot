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
import type { AppPackageSummary } from "../../shared/app-packages";

type AppPackagesPanelModule =
  typeof import("../src/components/settings/app-packages-panel");
type ConfirmModule = typeof import("../src/components/ui/confirm");

let panelMod: AppPackagesPanelModule;
let confirmMod: ConfirmModule;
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
  [panelMod, confirmMod] = await Promise.all([
    import("../src/components/settings/app-packages-panel"),
    import("../src/components/ui/confirm"),
  ]);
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

function makeAppPackage(
  overrides: Partial<AppPackageSummary> = {},
): AppPackageSummary {
  return {
    id: "weather-app",
    status: "installed",
    installed: true,
    enabled: true,
    currentDigest: "a".repeat(64),
    approvedDigest: "a".repeat(64),
    needsReview: false,
    version: "1.0.0",
    name: { "zh-CN": "天气助手", en: "Weather Helper" },
    description: { "zh-CN": "查询天气", en: "Check weather" },
    publisher: "ChisaBot",
    license: "MIT",
    runtime: { kind: "node-stdio", entry: "index.js" },
    permissions: { network: [], workspace: "none" },
    configSchema: [],
    configuredKeys: [],
    nonSecretValues: {},
    oauthConnected: false,
    oauthScopes: [],
    skills: [],
    iconDataUrl: null,
    revisions: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdBy: "admin",
    ...overrides,
  };
}

function renderPanel() {
  const { AppPackagesPanel } = panelMod;
  const { ConfirmHost } = confirmMod;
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
      h(AppPackagesPanel),
      h(ConfirmHost),
    ),
  );
}

describe("AppPackagesPanel delete button a11y and confirm dialogs", () => {
  test("delete button exposes accessible name, title, and aria-hidden icon with zh-CN -> en -> id fallback", async () => {
    const apps = [
      makeAppPackage({
        id: "pkg-zh",
        name: { "zh-CN": "天气助手", en: "Weather Helper" },
      }),
      makeAppPackage({
        id: "pkg-en",
        name: { "zh-CN": "", en: "Search Helper" },
      }),
      makeAppPackage({
        id: "pkg-id",
        name: { "zh-CN": "", en: "" },
      }),
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/apps")) {
        return new Response(JSON.stringify({ apps, oauthCallbackUrl: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderPanel();

    const expectedLabels = [
      "删除 天气助手",
      "删除 Search Helper",
      "删除 pkg-id",
    ];

    for (const label of expectedLabels) {
      const button = await view.findByRole("button", { name: label });
      expect(button.getAttribute("aria-label")).toBe(label);
      expect(button.getAttribute("title")).toBe(label);
      const icon = button.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  test("deleting an app package requires confirmation; cancelling blocks DELETE and confirming triggers it", async () => {
    let apps = [
      makeAppPackage({
        id: "pkg-del",
        name: { "zh-CN": "记账应用", en: "Ledger" },
      }),
    ];
    const deleteCalls: string[] = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/apps") && method === "GET") {
        return new Response(JSON.stringify({ apps, oauthCallbackUrl: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/apps/pkg-del") && method === "DELETE") {
        deleteCalls.push(url);
        apps = [];
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderPanel();

    const deleteBtn = await view.findByRole("button", {
      name: "删除 记账应用",
    });

    // Clicking delete opens confirm dialog without sending DELETE
    fireEvent.click(deleteBtn);
    await view.findByText("删除微应用「记账应用」？");
    expect(deleteCalls).toHaveLength(0);

    // Cancelling closes confirm dialog and blocks DELETE
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(view.queryByText("删除微应用「记账应用」？") === null).toBe(true);
    });
    expect(deleteCalls).toHaveLength(0);

    // Confirming triggers DELETE /api/apps/pkg-del
    fireEvent.click(deleteBtn);
    await view.findByText("删除微应用「记账应用」？");
    fireEvent.click(view.getByRole("button", { name: "删除应用" }));

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toContain("/api/apps/pkg-del");
  });

  test("unbinding OAuth token requires confirmation, keeps config dialog open on cancel/Escape, and updates dialog state on confirm", async () => {
    let appState = makeAppPackage({
      id: "pkg-oauth",
      name: { "zh-CN": "日历同步", en: "Calendar Sync" },
      oauth: {
        type: "oauth2",
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        scopes: ["calendar.read"],
      },
      oauthConnected: true,
    });
    const clearOAuthCalls: string[] = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/apps") && method === "GET") {
        return new Response(
          JSON.stringify({
            apps: [appState],
            oauthCallbackUrl: "https://bot.example.com/api/apps/oauth/callback",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/apps/pkg-oauth/oauth") && method === "DELETE") {
        clearOAuthCalls.push(url);
        appState = { ...appState, oauthConnected: false };
        return new Response(JSON.stringify({ app: appState }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderPanel();

    // Open the config / OAuth dialog
    const configBtn = await view.findByRole("button", {
      name: "配置 / OAuth",
    });
    fireEvent.click(configBtn);

    await view.findByText("配置与 OAuth · 日历同步");
    expect(view.getByText("已连接令牌")).toBeTruthy();

    // Clicking unbind opens nested confirm dialog without calling DELETE
    fireEvent.click(view.getByRole("button", { name: "解绑令牌" }));
    await view.findByText("解绑「日历同步」的托管认证令牌？");
    expect(clearOAuthCalls).toHaveLength(0);

    // Cancelling via button closes only confirm dialog; config dialog stays open
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(
        view.queryByText("解绑「日历同步」的托管认证令牌？") === null,
      ).toBe(true);
    });
    expect(clearOAuthCalls).toHaveLength(0);
    expect(Boolean(view.getByText("配置与 OAuth · 日历同步"))).toBe(true);
    expect(Boolean(view.getByRole("button", { name: "解绑令牌" }))).toBe(true);

    // Cancelling via Escape closes only confirm dialog; config dialog stays open
    fireEvent.click(view.getByRole("button", { name: "解绑令牌" }));
    await view.findByText("解绑「日历同步」的托管认证令牌？");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        view.queryByText("解绑「日历同步」的托管认证令牌？") === null,
      ).toBe(true);
    });
    expect(clearOAuthCalls).toHaveLength(0);
    expect(Boolean(view.getByText("配置与 OAuth · 日历同步"))).toBe(true);

    // Confirming triggers DELETE /api/apps/pkg-oauth/oauth and immediately updates open dialog state
    fireEvent.click(view.getByRole("button", { name: "解绑令牌" }));
    await view.findByText("解绑「日历同步」的托管认证令牌？");
    fireEvent.click(view.getByRole("button", { name: "确认解绑" }));

    await waitFor(() => {
      expect(clearOAuthCalls).toHaveLength(1);
    });
    expect(clearOAuthCalls[0]).toContain("/api/apps/pkg-oauth/oauth");

    await waitFor(() => {
      expect(Boolean(view.getByText("未绑定"))).toBe(true);
      expect(view.queryByRole("button", { name: "解绑令牌" }) === null).toBe(
        true,
      );
    });
    // Config dialog remains open showing the updated status
    expect(Boolean(view.getByText("配置与 OAuth · 日历同步"))).toBe(true);
  });
});
