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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h, type ReactNode, useState } from "react";
import type { UserQuotaSummary } from "../src/lib/quotas";

type Modules = {
  friendlyError: typeof import("../src/lib/chat/friendly-error").friendlyError;
  isAccountQuotaError: typeof import("../src/lib/chat/friendly-error").isAccountQuotaError;
  friendlyStopReason: typeof import("../src/lib/conversations/stopped-turn").friendlyStopReason;
  authKeys: typeof import("../src/lib/auth/keys").authKeys;
  myQuotaQueryOptions: typeof import("../src/lib/quotas").myQuotaQueryOptions;
  quotaKeys: typeof import("../src/lib/quotas").quotaKeys;
  selectQuotaWarning: typeof import("../src/lib/quotas").selectQuotaWarning;
  Stopped: typeof import("../src/components/channels/chat-transcript").Stopped;
  ConversationView: typeof import("../src/components/channels/conversation-view").ConversationView;
  QuotaWarningStrip: typeof import("../src/components/chat/quota-warning-strip").QuotaWarningStrip;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
};

let mods: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function makeSummary(
  overrides: Omit<Partial<UserQuotaSummary>, "usage"> & {
    usage?: Partial<UserQuotaSummary["usage"]>;
  } = {},
): UserQuotaSummary {
  return {
    userId: "u-1",
    isAdmin: false,
    bypassed: false,
    day: "2026-12-09",
    month: "2026-12",
    resetAtUtc: "2026-12-10T00:00:00.000Z",
    quota:
      overrides.quota !== undefined
        ? overrides.quota
        : {
            userId: "u-1",
            dailyTokenLimit: 100_000,
            monthlyTokenLimit: 1_000_000,
            dailyRequestLimit: 100,
            bypassAdmin: false,
            updatedBy: "admin",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
    usage: {
      dailyInputTokens: 30_000,
      dailyOutputTokens: 20_000,
      dailyCacheReadTokens: 0,
      dailyTotalTokens: 50_000,
      dailyRequests: 20,
      monthlyInputTokens: 100_000,
      monthlyOutputTokens: 100_000,
      monthlyCacheReadTokens: 0,
      monthlyTotalTokens: 200_000,
      monthlyRequests: 100,
      byModel: [],
      ...overrides.usage,
    },
    ...(overrides.isAdmin !== undefined ? { isAdmin: overrides.isAdmin } : {}),
    ...(overrides.bypassed !== undefined
      ? { bypassed: overrides.bypassed }
      : {}),
    ...(overrides.resetAtUtc !== undefined
      ? { resetAtUtc: overrides.resetAtUtc }
      : {}),
  };
}

async function renderWithRouter(
  element: ReactNode,
  client = createTestClient(),
) {
  const rootRoute = createRootRoute({
    component: () => h(Outlet),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => element,
  });
  const quotaRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/quota",
    component: () =>
      h("div", { "data-testid": "quota-settings-page" }, "Quota"),
  });
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () => h("div", { "data-testid": "admin-models-page" }, "Models"),
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    quotaRoute,
    modelsRoute,
  ]);
  const history = createMemoryHistory({ initialEntries: ["/"] });
  const router = createRouter({ routeTree, history });
  await router.load();

  const view = render(
    h(
      QueryClientProvider,
      { client },
      h(mods.TooltipProvider, null, h(RouterProvider, { router })),
    ),
  );
  return { view, router, client };
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [friendlyErr, stoppedTurn, authKeysMod, quotas, transcript, conv, strip, tooltip] =
    await Promise.all([
      import("../src/lib/chat/friendly-error"),
      import("../src/lib/conversations/stopped-turn"),
      import("../src/lib/auth/keys"),
      import("../src/lib/quotas"),
      import("../src/components/channels/chat-transcript"),
      import("../src/components/channels/conversation-view"),
      import("../src/components/chat/quota-warning-strip"),
      import("../src/components/ui/tooltip"),
    ]);

  mods = {
    friendlyError: friendlyErr.friendlyError,
    isAccountQuotaError: friendlyErr.isAccountQuotaError,
    friendlyStopReason: stoppedTurn.friendlyStopReason,
    authKeys: authKeysMod.authKeys,
    myQuotaQueryOptions: quotas.myQuotaQueryOptions,
    quotaKeys: quotas.quotaKeys,
    selectQuotaWarning: quotas.selectQuotaWarning,
    Stopped: transcript.Stopped,
    ConversationView: conv.ConversationView,
    QuotaWarningStrip: strip.QuotaWarningStrip,
    TooltipProvider: tooltip.TooltipProvider,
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
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("account quota classification vs upstream 402/429", () => {
  test("friendlyStopReason preserves ChisaBot account quota errors without suggesting model switch", () => {
    const dailyTokens =
      "已达到每日 Token 配额上限（100,000 / 100,000），将在 UTC 00:00 重置";
    const monthlyTokens =
      "已达到每月 Token 配额上限（1,000,000 / 1,000,000），将在下月 UTC 1 日 00:00 重置";
    const dailyRequests =
      "已达到每日请求次数配额上限（100 / 100），将在 UTC 00:00 重置";
    const wrapped429 = `Failed after 3 attempts. Last error: Error 429: {"code":"quota_exceeded","error":"${dailyTokens}"}`;

    for (const raw of [dailyTokens, monthlyTokens, dailyRequests, wrapped429]) {
      const reason = mods.friendlyStopReason(raw);
      expect(reason).not.toContain("换一个模型");
      expect(reason).not.toContain("被暂时限流");
      expect(mods.isAccountQuotaError(reason)).toBe(true);
    }

    // Upstream 402 & 429 still suggest switching models
    expect(
      mods.friendlyStopReason("Error 402: insufficient balance on provider"),
    ).toContain("换一个模型");
    expect(
      mods.friendlyStopReason("Error 429: Too Many Requests rate limit"),
    ).toContain("换一个模型");
  });

  test("friendlyError classifies account quota errors with /settings/quota link, no retry, no model switch", () => {
    const cases = [
      {
        raw: "已达到每日 Token 配额上限（100,000 / 100,000），将在 UTC 00:00 重置",
        title: "已达到每日 Token 配额上限",
      },
      {
        raw: "已达到每月 Token 配额上限（1,000,000 / 1,000,000），将在下月 UTC 1 日 00:00 重置",
        title: "已达到每月 Token 配额上限",
      },
      {
        raw: "已达到每日请求次数配额上限（100 / 100），将在 UTC 00:00 重置",
        title: "已达到每日请求次数配额上限",
      },
      {
        raw: 'HTTP 429 {"code":"quota_exceeded"}',
        title: "已达到账号配额上限",
      },
    ];

    for (const { raw, title } of cases) {
      const result = mods.friendlyError(raw);
      expect(result.title).toBe(title);
      expect(result.retryable).toBe(false);
      expect(result.suggestModelSwitch).toBe(false);
      expect(result.settingsLink).toEqual({
        to: "/settings/quota",
        label: "查看配额与用量",
      });
      expect(result.copyable).toBe(true);
      expect(result.detail).toBe(raw);
      expect(result.hint).toContain("重置");
    }
  });

  test("friendlyError adds /admin/models link on upstream 401/402/403 while keeping suggestModelSwitch", () => {
    const upstreamCases = [
      "Error 401: Unauthorized invalid api key",
      "Error 402: insufficient credit balance",
      "Error 403: Forbidden permission_denied",
    ];
    for (const raw of upstreamCases) {
      const result = mods.friendlyError(raw);
      expect(result.suggestModelSwitch).toBe(true);
      expect(result.settingsLink).toEqual({
        to: "/admin/models",
        label: "模型设置",
      });
      expect(result.copyable).toBe(true);
    }

    // Upstream 429 stays provider-scoped and does not link to /settings/quota
    const rateLimited = mods.friendlyError(
      "Error 429: Too Many Requests rate_limit",
    );
    expect(rateLimited.suggestModelSwitch).toBe(true);
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.settingsLink).toBeUndefined();
  });

  test("friendlyError classifies server JS/database internal errors without suggesting model switch", () => {
    const internalErrors = [
      "tx.insert is not a function. (In 'tx.insert(channelSearchMessages)', 'tx.insert' is undefined)",
      'malformed array literal: "你,你链,链,链接"',
      'relation "channel_search_messages" does not exist',
      'invalid input syntax for type uuid: "bad-id"',
      "Database operation exceeded 30000ms. Its outcome may be unknown; it was not retried.",
    ];

    for (const raw of internalErrors) {
      const result = mods.friendlyError(raw);
      expect(result.title).toBe("服务器内部处理出错");
      expect(Boolean(result.suggestModelSwitch)).toBe(false);
      expect(result.retryable).toBe(true);
      expect(result.copyable).toBe(true);
      expect(result.detail).toBe(raw);
    }

    // Genuine upstream HTTP 400 / model-not-found errors remain classified as model errors.
    expect(
      mods.friendlyError("HTTP 400 invalid_request: malformed JSON body").title,
    ).toBe("请求被主模型拒绝");
    expect(
      mods.friendlyError("Model devin/swe-2-1 does not exist").title,
    ).toBe("找不到所选模型");
  });
});

describe("selectQuotaWarning and myQuotaQueryOptions", () => {
  test("myQuotaQueryOptions sets 60s staleTime", () => {
    expect(mods.myQuotaQueryOptions().staleTime).toBe(60_000);
  });

  test("returns null when bypassed, unlimited, or below 80%", () => {
    expect(mods.selectQuotaWarning(null)).toBeNull();
    expect(
      mods.selectQuotaWarning(
        makeSummary({ bypassed: true, usage: { dailyTotalTokens: 100_000 } }),
      ),
    ).toBeNull();
    expect(mods.selectQuotaWarning(makeSummary({ quota: null }))).toBeNull();
    expect(
      mods.selectQuotaWarning(
        makeSummary({
          quota: {
            userId: "u-1",
            dailyTokenLimit: null,
            monthlyTokenLimit: null,
            dailyRequestLimit: null,
            bypassAdmin: false,
            updatedBy: "admin",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        }),
      ),
    ).toBeNull();
    expect(
      mods.selectQuotaWarning(
        makeSummary({
          usage: {
            dailyTotalTokens: 79_999,
            monthlyTotalTokens: 790_000,
            dailyRequests: 79,
          },
        }),
      ),
    ).toBeNull();
  });

  test("returns warn at 80-99%, danger at 100%, and picks the tightest metric", () => {
    const warn = mods.selectQuotaWarning(
      makeSummary({
        usage: {
          dailyTotalTokens: 82_000,
          monthlyTotalTokens: 880_000,
          dailyRequests: 50,
        },
      }),
    );
    expect(warn?.tone).toBe("warn");
    expect(warn?.limitType).toBe("monthly_tokens");
    expect(warn?.percent).toBe(88);
    expect(warn?.ratioText).toBe("880,000 / 1,000,000");

    const danger = mods.selectQuotaWarning(
      makeSummary({
        usage: {
          dailyTotalTokens: 90_000,
          monthlyTotalTokens: 850_000,
          dailyRequests: 100,
        },
      }),
    );
    expect(danger?.tone).toBe("danger");
    expect(danger?.limitType).toBe("daily_requests");
    expect(danger?.percent).toBe(100);
    expect(danger?.ratioText).toBe("100 次 / 100 次");
  });
});

describe("Stopped error card UI", () => {
  test("account quota error hides retry & switch-model, navigates to /settings/quota, and copies detail", async () => {
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });

    const rawReason =
      "已达到每日 Token 配额上限（100,000 / 100,000），将在 UTC 00:00 重置";
    const { view, router } = await renderWithRouter(
      h(mods.Stopped, {
        onRetry: () => {},
        onWithdraw: () => {},
        reason: rawReason,
      }),
    );

    expect(view.queryByTestId("transcript-switch-model")).toBeNull();
    expect(view.queryByText("重试")).toBeNull();
    expect(view.getByTestId("transcript-withdraw")).toBeTruthy();

    const copyBtn = view.getByTestId("transcript-copy-error");
    expect(copyBtn.textContent).toContain("复制错误详情");
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copiedTexts).toEqual([rawReason]);
      expect(copyBtn.dataset.copied).toBe("true");
      expect(copyBtn.textContent).toContain("已复制");
    });

    const settingsLink = view.getByTestId("transcript-settings-link");
    expect(settingsLink.textContent).toContain("查看配额与用量");
    fireEvent.click(settingsLink);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/quota");
    });
  });

  test("upstream 402 error keeps switch-model and links to /admin/models only for admins", async () => {
    const adminClient = createTestClient();
    adminClient.setQueryData(mods.authKeys.currentUser(), {
      id: "admin-1",
      email: "admin@example.com",
      name: "Admin",
      role: "admin",
      needsOnboarding: false,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    });
    const { view, router } = await renderWithRouter(
      h(mods.Stopped, {
        onRetry: () => {},
        onWithdraw: () => {},
        reason: "Error 402: insufficient balance on upstream provider",
      }),
      adminClient,
    );

    expect(view.getByTestId("transcript-switch-model")).toBeTruthy();
    expect(view.getByTestId("transcript-copy-error")).toBeTruthy();
    const settingsLink = view.getByTestId("transcript-settings-link");
    expect(settingsLink.textContent).toContain("模型设置");
    fireEvent.click(settingsLink);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/models");
    });

    cleanup();

    const memberClient = createTestClient();
    memberClient.setQueryData(mods.authKeys.currentUser(), {
      id: "member-1",
      email: "member@example.com",
      name: "Member",
      role: "member",
      needsOnboarding: false,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    });
    const memberResult = await renderWithRouter(
      h(mods.Stopped, {
        onRetry: () => {},
        onWithdraw: () => {},
        reason: "Error 402: insufficient balance on upstream provider",
      }),
      memberClient,
    );

    expect(memberResult.view.getByTestId("transcript-switch-model")).toBeTruthy();
    expect(memberResult.view.queryByTestId("transcript-settings-link")).toBeNull();
  });

  test("stacks action buttons inside .chat-error-body below prose and collapsible detail", async () => {
    let retried = 0;
    let withdrawn = 0;
    const rawReason = "HTTP 400 invalid_request: unsupported attachment format";
    const { view } = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        onRetry: () => {
          retried += 1;
        },
        onWithdraw: () => {
          withdrawn += 1;
        },
        reason: rawReason,
      }),
    );

    const card = view.getByTestId("transcript-stopped");
    const body = card.querySelector<HTMLElement>(".chat-error-body");
    const title = card.querySelector<HTMLElement>(".chat-error-title");
    const hint = card.querySelector<HTMLElement>(".chat-error-hint");
    const meta = card.querySelector<HTMLElement>(".chat-error-meta-actions");
    const actions = card.querySelector<HTMLElement>(".chat-error-actions");

    expect(body).not.toBeNull();
    expect(title?.textContent).toBe("请求被主模型拒绝");
    expect(hint?.textContent).toContain("可能是附件或格式不被支持");
    expect(body?.contains(title)).toBe(true);
    expect(body?.contains(hint)).toBe(true);
    expect(body?.contains(meta)).toBe(true);
    expect(body?.contains(actions)).toBe(true);
    expect(actions?.parentElement).toBe(body);

    const toggle = view.getByRole("button", { name: "查看详情" });
    fireEvent.click(toggle);
    await waitFor(() => {
      const detail = card.querySelector<HTMLElement>(".chat-error-detail");
      expect(detail).not.toBeNull();
      expect(detail?.textContent).toContain(rawReason);
      expect(body?.contains(detail)).toBe(true);
      expect(
        Boolean(
          detail &&
            actions &&
            (detail.compareDocumentPosition(actions) &
              Node.DOCUMENT_POSITION_FOLLOWING),
        ),
      ).toBe(true);
    });

    expect(view.getByTestId("transcript-switch-model")).toBeTruthy();
    fireEvent.click(view.getByTestId("transcript-withdraw"));
    fireEvent.click(view.getByRole("button", { name: "重试" }));
    expect(withdrawn).toBe(1);
    expect(retried).toBe(1);
  });
});

describe("QuotaWarningStrip and ConversationView cache invalidation", () => {
  test("renders warn/danger banner above composer and navigates to /settings/quota", async () => {
    const client = createTestClient();
    client.setQueryData(
      mods.quotaKeys.me(),
      makeSummary({ usage: { dailyTotalTokens: 85_000 } }),
    );

    const { view, router } = await renderWithRouter(
      h(mods.QuotaWarningStrip),
      client,
    );

    const banner = view.getByTestId("composer-quota-warning");
    expect(banner.dataset.tone).toBe("warn");
    expect(banner.textContent).toContain("85,000 / 100,000");
    expect(banner.textContent).toContain("重置");

    fireEvent.click(view.getByTestId("composer-quota-warning-link"));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/quota");
    });
  });

  test("ConversationView invalidates quotaKeys.me() when turn ends or quota error arrives", async () => {
    const client = createTestClient();
    client.setQueryData(mods.quotaKeys.me(), makeSummary());

    let invalidated = 0;
    const origInvalidate = client.invalidateQueries.bind(client);
    client.invalidateQueries = (async (filters: unknown) => {
      const key = (filters as { queryKey?: unknown })?.queryKey;
      if (JSON.stringify(key) === JSON.stringify(mods.quotaKeys.me())) {
        invalidated += 1;
      }
      return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
    }) as typeof client.invalidateQueries;

    let setConvProps:
      | ((next: { pending: boolean; stopped?: string }) => void)
      | null = null;
    function Harness() {
      const [props, setProps] = useState<{
        pending: boolean;
        stopped?: string;
      }>({ pending: true });
      setConvProps = setProps;
      return h(mods.ConversationView, {
        messages: [],
        onSubmit: () => {},
        pending: props.pending,
        ...(props.stopped ? { stopped: props.stopped } : {}),
      });
    }
    const rootRoute = createRootRoute({
      component: () => h(Outlet),
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: Harness,
    });
    const quotaRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/quota",
      component: () => h("div", null, "Quota"),
    });
    const routeTree = rootRoute.addChildren([indexRoute, quotaRoute]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    render(
      h(
        QueryClientProvider,
        { client },
        h(mods.TooltipProvider, null, h(RouterProvider, { router })),
      ),
    );

    expect(invalidated).toBe(0);

    // Turn finishes (pending: true -> false)
    act(() => {
      setConvProps?.({ pending: false });
    });
    await waitFor(() => {
      expect(invalidated).toBe(1);
    });

    // Account quota error arrives
    act(() => {
      setConvProps?.({
        pending: false,
        stopped:
          "已达到每日 Token 配额上限（100,000 / 100,000），将在 UTC 00:00 重置",
      });
    });
    await waitFor(() => {
      expect(invalidated).toBe(2);
    });
  });
});
