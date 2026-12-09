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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as csstree from "css-tree";
import { createElement as h } from "react";
import type { AppPackageSummary } from "../../shared/app-packages";

type UiModules = {
  AppPackagesPanel: typeof import("../src/components/settings/app-packages-panel").AppPackagesPanel;
  Combobox: typeof import("../src/components/ui/combobox").Combobox;
  ComboboxTrigger: typeof import("../src/components/ui/combobox").ComboboxTrigger;
  ConfirmHost: typeof import("../src/components/ui/confirm").ConfirmHost;
  Skeleton: typeof import("../src/components/ui/skeleton").Skeleton;
};

let ui: UiModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let realAbortSignalTimeout: typeof AbortSignal.timeout | undefined;

type ParsedRule = {
  prelude: string;
  declarations: Map<string, string>;
  media: string | null;
};

function parseRules(cssText: string): ParsedRule[] {
  const ast = csstree.parse(cssText);
  const rules: ParsedRule[] = [];

  const collectFromBlock = (
    block: csstree.Block | csstree.StyleSheet,
    media: string | null,
  ) => {
    block.children.forEach((node) => {
      if (node.type === "Rule") {
        const prelude = csstree.generate(node.prelude);
        const declarations = new Map<string, string>();
        node.block.children.forEach((child) => {
          if (child.type === "Declaration") {
            declarations.set(child.property, csstree.generate(child.value));
          }
        });
        rules.push({ prelude, declarations, media });
      } else if (
        node.type === "Atrule" &&
        node.name === "media" &&
        node.prelude &&
        node.block
      ) {
        collectFromBlock(node.block, csstree.generate(node.prelude));
      }
    });
  };

  if (ast.type === "StyleSheet") {
    collectFromBlock(ast, null);
  }
  return rules;
}

function createSampleApp(
  overrides: Partial<AppPackageSummary> = {},
): AppPackageSummary {
  return {
    id: "weather-mcp",
    status: "installed",
    installed: true,
    enabled: true,
    currentDigest: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
    approvedDigest: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
    needsReview: false,
    version: "1.0.0",
    name: { "zh-CN": "天气助手", en: "Weather Helper" },
    description: { "zh-CN": "查询天气信息", en: "Query weather data" },
    publisher: "local",
    license: "MIT",
    runtime: { kind: "node-stdio", entry: "index.js" },
    permissions: { network: ["api.weather.example"], workspace: "none" },
    configSchema: [],
    configuredKeys: [],
    nonSecretValues: {},
    oauth: {
      type: "oauth2",
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      scopes: ["read"],
    },
    oauthConnected: true,
    oauthScopes: ["read"],
    skills: [],
    iconDataUrl: null,
    revisions: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    createdBy: "user-1",
    ...overrides,
  };
}

function createTestClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
      mutations: {
        retry: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  realAbortSignalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => new AbortController().signal;

  const [panelMod, comboboxMod, confirmMod, skeletonMod] = await Promise.all([
    import("../src/components/settings/app-packages-panel"),
    import("../src/components/ui/combobox"),
    import("../src/components/ui/confirm"),
    import("../src/components/ui/skeleton"),
  ]);

  ui = {
    AppPackagesPanel: panelMod.AppPackagesPanel,
    Combobox: comboboxMod.Combobox,
    ComboboxTrigger: comboboxMod.ComboboxTrigger,
    ConfirmHost: confirmMod.ConfirmHost,
    Skeleton: skeletonMod.Skeleton,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (realAbortSignalTimeout) {
    AbortSignal.timeout = realAbortSignalTimeout;
  }
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("CSS focus, contrast, and reduced-motion rules", () => {
  test("styles.css restores focus-visible on combobox-trigger and focus-within on borderless search containers", async () => {
    const cssText = await Bun.file(
      new URL("../src/styles.css", import.meta.url),
    ).text();
    const rules = parseRules(cssText);

    const globalOutlineStrip = rules.find(
      (r) =>
        r.media === null &&
        r.declarations.get("outline") === "none" &&
        r.prelude.includes("textarea") &&
        r.prelude.includes('[data-slot="select-trigger"]'),
    );
    expect(globalOutlineStrip).toBeDefined();
    expect(globalOutlineStrip?.prelude).not.toContain(
      '[data-slot="combobox-trigger"]',
    );

    const comboboxFocusVisible = rules.find(
      (r) =>
        r.media === null &&
        r.prelude === '[data-slot="combobox-trigger"]:focus-visible',
    );
    expect(comboboxFocusVisible).toBeDefined();
    expect(comboboxFocusVisible?.declarations.get("outline")).toContain(
      "var(--focus)",
    );

    const modelPopoverFocus = rules.find(
      (r) => r.media === null && r.prelude === ".model-popover-search:focus-within",
    );
    expect(modelPopoverFocus).toBeDefined();
    expect(
      modelPopoverFocus?.declarations.has("border-color") ||
        modelPopoverFocus?.declarations.has("box-shadow"),
    ).toBe(true);

    const livePanelFocus = rules.find(
      (r) =>
        r.media === null &&
        r.prelude === ".live-panel-model-search:focus-within",
    );
    expect(livePanelFocus).toBeDefined();
    expect(
      livePanelFocus?.declarations.has("border-color") ||
        livePanelFocus?.declarations.has("box-shadow"),
    ).toBe(true);

    const spotlightFocus = rules.find(
      (r) => r.media === null && r.prelude === ".chat-spotlight-bar:focus-within",
    );
    expect(spotlightFocus).toBeDefined();
    expect(
      spotlightFocus?.declarations.has("border-bottom-color") ||
        spotlightFocus?.declarations.has("box-shadow"),
    ).toBe(true);
  });

  test("a11y-modes.css outlines all four overlays under prefers-contrast: more and stops Tailwind animations under prefers-reduced-motion: reduce", async () => {
    const cssText = await Bun.file(
      new URL("../src/a11y-modes.css", import.meta.url),
    ).text();
    const rules = parseRules(cssText);

    const contrastOutlineRule = rules.find(
      (r) =>
        r.media === "(prefers-contrast:more)" &&
        r.declarations.get("outline")?.includes("var(--a11y-edge)"),
    );
    expect(contrastOutlineRule).toBeDefined();
    for (const selector of [
      ".glass-toast",
      ".sg-savebar",
      ".auth-card",
      ".model-popover",
    ]) {
      expect(contrastOutlineRule?.prelude).toContain(selector);
    }

    const reducedMotionRule = rules.find(
      (r) =>
        r.media === "(prefers-reduced-motion:reduce)" &&
        r.declarations.get("animation") === "none",
    );
    expect(reducedMotionRule).toBeDefined();
    for (const selector of [
      ".animate-spin",
      ".animate-pulse",
      ".animate-bounce",
    ]) {
      expect(reducedMotionRule?.prelude).toContain(selector);
    }
  });
});

describe("UI primitives focus and motion guards", () => {
  test("ComboboxTrigger includes neutral focus-visible outline classes using var(--focus)", () => {
    const { container } = render(
      h(
        ui.Combobox,
        { items: ["a"] },
        h(ui.ComboboxTrigger, null, "选择模型"),
      ),
    );
    const trigger = container.querySelector('[data-slot="combobox-trigger"]');
    expect(trigger).not.toBeNull();
    const cls = trigger?.getAttribute("class") ?? "";
    expect(cls).toContain("focus-visible:outline-2");
    expect(cls).toContain("focus-visible:outline-[var(--focus)]");
  });

  test("Skeleton applies motion-reduce:animate-none alongside animate-pulse", () => {
    const { container } = render(h(ui.Skeleton, { className: "h-4 w-24" }));
    const el = container.querySelector('[data-slot="skeleton"]');
    expect(el).not.toBeNull();
    const cls = el?.getAttribute("class") ?? "";
    expect(cls).toContain("animate-pulse");
    expect(cls).toContain("motion-reduce:animate-none");
  });
});

describe("AppPackagesPanel destructive button labels and confirmDialog guards", () => {
  test("delete button has accessible label/title and requires confirmation before deleting", async () => {
    const sampleApp = createSampleApp();
    const calls: Array<{ method: string; url: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });

      if (method === "GET" && url.endsWith("/api/apps")) {
        return new Response(
          JSON.stringify({ apps: [sampleApp], oauthCallbackUrl: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE" && url.endsWith(`/api/apps/${sampleApp.id}`)) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestClient();
    const view = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(ui.AppPackagesPanel),
        h(ui.ConfirmHost),
      ),
    );

    await waitFor(() => {
      expect(view.queryByText("天气助手") !== null).toBe(true);
    });

    const deleteBtn = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="删除微应用 天气助手"]',
    );
    expect(deleteBtn !== null).toBe(true);
    expect(deleteBtn?.getAttribute("title")).toBe("删除微应用 天气助手");

    // First click: open confirm dialog, cancel -> no DELETE request
    if (deleteBtn) fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(view.queryByText("删除微应用「天气助手」？") !== null).toBe(true);
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    fireEvent.click(view.getByText("取消"));
    await waitFor(() => {
      expect(view.queryByText("删除微应用「天气助手」？") === null).toBe(true);
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    // Second click: confirm -> DELETE request sent once
    if (deleteBtn) fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(view.queryByText("删除微应用「天气助手」？") !== null).toBe(true);
    });
    fireEvent.click(view.getByText("删除"));
    await waitFor(() => {
      expect(
        calls.filter(
          (c) =>
            c.method === "DELETE" && c.url.endsWith(`/api/apps/${sampleApp.id}`),
        ),
      ).toHaveLength(1);
    });
  });

  test("clear OAuth button requires confirmation and keeps parent config dialog open on cancel", async () => {
    const sampleApp = createSampleApp();
    const calls: Array<{ method: string; url: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });

      if (method === "GET" && url.endsWith("/api/apps")) {
        return new Response(
          JSON.stringify({
            apps: [sampleApp],
            oauthCallbackUrl: "https://host.example/oauth/callback",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        method === "DELETE" &&
        url.endsWith(`/api/apps/${sampleApp.id}/oauth`)
      ) {
        return new Response(
          JSON.stringify({ app: { ...sampleApp, oauthConnected: false } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestClient();
    const view = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(ui.AppPackagesPanel),
        h(ui.ConfirmHost),
      ),
    );

    await waitFor(() => {
      expect(view.queryByText("配置 / OAuth") !== null).toBe(true);
    });
    fireEvent.click(view.getByText("配置 / OAuth"));

    await waitFor(() => {
      expect(view.queryByText("配置与 OAuth · 天气助手") !== null).toBe(true);
    });

    fireEvent.click(view.getByText("解绑令牌"));

    await waitFor(() => {
      expect(view.queryByText("解绑「天气助手」认证令牌？") !== null).toBe(
        true,
      );
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    // Cancel leaves parent config dialog open and does not fire mutation
    fireEvent.click(view.getByText("取消"));
    await waitFor(() => {
      expect(view.queryByText("解绑「天气助手」认证令牌？") === null).toBe(
        true,
      );
    });
    expect(view.queryByText("配置与 OAuth · 天气助手") !== null).toBe(true);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    // Confirm fires DELETE /api/apps/weather-mcp/oauth
    fireEvent.click(view.getByText("解绑令牌"));
    await waitFor(() => {
      expect(view.queryByText("解绑「天气助手」认证令牌？") !== null).toBe(
        true,
      );
    });
    const confirmButtons = view.getAllByText("解绑令牌");
    const confirmBtn = confirmButtons[confirmButtons.length - 1];
    expect(confirmBtn).toBeDefined();
    if (confirmBtn) fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(
        calls.filter(
          (c) =>
            c.method === "DELETE" &&
            c.url.endsWith(`/api/apps/${sampleApp.id}/oauth`),
        ),
      ).toHaveLength(1);
    });
  });
});
