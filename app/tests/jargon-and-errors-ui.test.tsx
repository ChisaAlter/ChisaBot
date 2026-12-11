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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h } from "react";
import { MCP_TRANSPORT_LABELS } from "../src/lib/app-packages";
import { ClientError } from "../src/lib/client";

type SkyglassModule = typeof import("../src/components/ui/skyglass");
type BrokeredRowModule = typeof import("../src/components/plugins/brokered-account-row");
type BotCoreKeysModule = typeof import("../src/lib/agent-core/queries");

let skyglass: SkyglassModule;
let brokeredRow: BrokeredRowModule;
let botCoreQueries: BotCoreKeysModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [skyglass, brokeredRow, botCoreQueries] = await Promise.all([
    import("../src/components/ui/skyglass"),
    import("../src/components/plugins/brokered-account-row"),
    import("../src/lib/agent-core/queries"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("ErrorCard plain summary and collapsed detail", () => {
  test("renders plain summary and reveals raw technical detail only when expanded", () => {
    const rawError = new ClientError(
      "PostgresError: connection pool exhausted",
      503,
      { code: "DB_POOL_EXHAUSTED" },
    );
    const { getByRole } = render(
      h(skyglass.ErrorCard, {
        error: rawError,
        title: "连接状态读取失败",
      }),
    );

    const alert = getByRole("alert");
    expect(alert.textContent).toContain("服务暂时不可用，请稍后重试。");

    const toggle = getByRole("button", { name: "查看详情" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(alert.textContent).toContain("DB_POOL_EXHAUSTED");
    expect(alert.textContent).toContain("PostgresError");
  });
});

describe("BrokeredAccountRow unconfigured guidance", () => {
  test("instructs user to contact workspace administrator instead of naming COMPOSIO_API_KEY", () => {
    const { container } = render(
      h(brokeredRow.BrokeredAccountRow, {
        account: {
          connected: false,
          verified: false,
          verifiedAt: null,
          probe: undefined,
          checkable: false,
          configured: false,
          kind: "consent",
          connect: () => {},
          disconnect: () => {},
          connecting: false,
          disconnecting: false,
          disconnected: false,
          recheck: () => {},
          rechecking: false,
          fields: null,
          requestFields: () => {},
          fieldsError: null,
          requestingFields: false,
          submittingFields: false,
          submitFields: () => {},
          submissionError: null,
        },
        connectedDescription: "已连接",
        disconnectedDescription: "未连接",
        title: "GitHub",
      }),
    );

    const text = container.textContent ?? "";
    expect(text).toContain("工作区管理员");
    expect(text).not.toContain("COMPOSIO_API_KEY");
  });
});

describe("MCP_TRANSPORT_LABELS plain language", () => {
  test("exposes zero Streamable HTTP or SSE acronyms", () => {
    const allLabels = Object.values(MCP_TRANSPORT_LABELS).join(" ");
    expect(allLabels).not.toContain("Streamable HTTP");
    expect(allLabels).not.toContain("SSE");
    expect(allLabels).not.toContain("Server-Sent Events");
  });
});

describe("BotCoreReadinessAlert plain language & collapsed technical detail", () => {
  test("hides fail-closed and inline error code behind collapsed detail toggle", async () => {
    // Dynamically import BotCoreReadinessAlert and render with seeded QueryClient data
    // Note: Link from @tanstack/react-router requires router context only when clicked/rendered;
    // verify BotCoreSelector unavailable state without router dependency, and test readiness alert via minimal router.
    const {
      RouterProvider,
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
    } = await import("@tanstack/react-router");
    const { BotCoreReadinessAlert, BotCoreSelector } = await import(
      "../src/components/agents/bot-core-selector"
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    qc.setQueryData(botCoreQueries.botCoreQueryOptions("bot-1").queryKey, {
      agentId: "bot-1",
      available: true,
      canManageBot: true,
      canSetPersonalOverride: true,
      configuredTarget: "default",
      resolvedSource: "deployment_default",
      effectiveTarget: "instance:claude-1",
      effectiveName: "Claude Code",
      effectiveDriver: "claude",
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      workspaceRoot: null,
      profileOverride: null,
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_workspace_required",
        message: "默认工作区目录尚未授权。",
      },
      options: [],
    });

    qc.setQueryData(
      botCoreQueries.botCoreQueryOptions("bot-external").queryKey,
      {
      agentId: "bot-external",
      available: false,
      canManageBot: false,
      canSetPersonalOverride: false,
      configuredTarget: "default",
      resolvedSource: "deployment_default",
      effectiveTarget: "builtin",
      effectiveName: "External",
      effectiveDriver: "classic",
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      workspaceRoot: null,
      profileOverride: null,
      readiness: {
        status: "ready",
        ready: true,
        message: "由外部服务托管",
      },
      options: [],
    });

    const rootRoute = createRootRoute({
      component: () =>
        h(
          QueryClientProvider,
          { client: qc },
          h(
            "div",
            null,
            h(BotCoreReadinessAlert, { agentId: "bot-1" }),
            h(BotCoreSelector, { agentId: "bot-external", showAlert: false }),
          ),
        ),
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const providersRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/agent-providers",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, providersRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const { getByTestId, container } = render(
      h(RouterProvider, { router }),
    );

    const alert = getByTestId("bot-core-readiness-alert");
    expect(alert.textContent).toContain("暂时不可用");
    expect(alert.textContent).not.toContain("fail-closed");
    expect(alert.querySelector("code")).toBeNull();

    const toggle = getByTestId("bot-core-readiness-detail-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const detail = getByTestId("bot-core-readiness-detail");
    expect(detail.textContent).toContain("core_workspace_required");
    expect(detail.textContent).toContain("默认工作区目录尚未授权");

    expect(container.textContent).toContain("外部对话服务");
    expect(container.textContent).not.toContain("AG-UI");
  });
});

describe("QuickSpotlight jargon-free actions", () => {
  test("displays all 9 shared pure-Chinese actions with zero Emoji and zero jargon", async () => {
    const {
      RouterProvider,
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
    } = await import("@tanstack/react-router");
    const { QUICK_ASK_ACTIONS } = await import(
      "../../shared/quick-ask-actions"
    );
    const { QuickSpotlight, openQuickSpotlight } = await import(
      "../src/components/chat/quick-spotlight"
    );

    const rootRoute = createRootRoute({
      component: () => h(QuickSpotlight),
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    render(h(RouterProvider, { router }));
    act(() => {
      openQuickSpotlight();
    });

    const spotlight = document.querySelector('[data-testid="quick-spotlight"]');
    expect(spotlight).not.toBeNull();
    const text = spotlight?.textContent ?? "";
    expect(QUICK_ASK_ACTIONS.length).toBe(9);
    for (const action of QUICK_ASK_ACTIONS) {
      expect(text).toContain(action.title);
    }
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(text).not.toContain("Webhook");
    expect(text).not.toContain("ICS / WebCal");
    expect(text).not.toContain("IMAP");
    expect(text).not.toContain("MCP");
    expect(text).not.toContain("SKILL.md");
  });
});

describe("Notifications & personal-sources sanitized errors and plain labels", () => {
  test("PersonalPushWebhookSection, PersonalInboundTriggerSection, and PushDevicesSection sanitize query errors and show plain Chinese inbound copy", async () => {
    const { PersonalInboundTriggerSection, PersonalPushWebhookSection } =
      await import("../src/components/settings/personal-sources");
    const { personalSourcesStatusQueryOptions } = await import(
      "../src/lib/personal-sources/queries"
    );
    const { PushDevicesSection } = await import(
      "../src/components/settings/notification-settings"
    );
    const { pushDevicesQueryOptions } = await import(
      "../src/lib/notifications/api"
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          message: "PostgresError: deadlock detected",
          code: "PG_DEADLOCK",
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    try {
      const errQc = new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            retryOnMount: false,
            staleTime: Infinity,
          },
        },
      });
      await errQc.prefetchQuery(personalSourcesStatusQueryOptions()).catch(() => {});
      await errQc.prefetchQuery(pushDevicesQueryOptions()).catch(() => {});

      const errView = render(
        h(
          QueryClientProvider,
          { client: errQc },
          h(
            "div",
            null,
            h(PersonalPushWebhookSection),
            h(PersonalInboundTriggerSection),
            h(PushDevicesSection),
          ),
        ),
      );

      const alerts = errView.getAllByRole("alert");
      expect(alerts.length).toBe(3);
      for (const alert of alerts) {
        expect(alert.querySelector("p")?.textContent).toBe(
          "服务暂时不可用，请稍后重试。",
        );
      }
      const errText = errView.container.textContent ?? "";
      expect(errText).toContain("通知推送状态读取失败");
      expect(errText).toContain("个人入站触发器状态读取失败");
      expect(errText).toContain("推送设备列表读取失败");
      for (const btn of errView.getAllByRole("button", { name: "查看详情" })) {
        expect(btn.getAttribute("aria-expanded")).toBe("false");
      }
      errView.unmount();

      const okQc = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      okQc.setQueryData(personalSourcesStatusQueryOptions().queryKey, {
        calendar: null,
        email: null,
        weatherCity: "",
        notifyWebhook: null,
        inboundWebhook: {
          token: "tok",
          path: "/api/inbound/tok",
          lastTriggeredAt: null,
          lastSummary: null,
        },
        deliveries: [],
      });

      const okView = render(
        h(
          QueryClientProvider,
          { client: okQc },
          h(PersonalInboundTriggerSection),
        ),
      );
      const inboundText = okView.container.textContent ?? "";
      expect(inboundText).toContain("个人入站接收地址");
      expect(inboundText).toContain("复制入站地址");
      expect(
        okView
          .getByTestId("rotate-inbound-webhook-btn")
          .getAttribute("aria-label"),
      ).toBe("重置入站接收密钥");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
