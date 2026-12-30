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
import type { BotCoreEngineStateView } from "../../shared/agent-core";
import type { ConfirmRequestView } from "../../shared/confirmations";

type Modules = {
  authKeys: typeof import("../src/lib/auth/keys").authKeys;
  agentCoreKeys: typeof import("../src/lib/agent-core/queries").agentCoreKeys;
  modelSettingsKeys: typeof import("../src/lib/model-settings/queries").modelSettingsKeys;
  Stopped: typeof import("../src/components/channels/chat-transcript").Stopped;
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  ComposerDock: typeof import("../src/components/channels/composer/dock").ComposerDock;
  BotCoreReadinessAlert: typeof import("../src/components/agents/bot-core-selector").BotCoreReadinessAlert;
  InlineRecoveryBanner: typeof import("../src/components/ui/inline-recovery-banner").InlineRecoveryBanner;
  ErrorCard: typeof import("../src/components/ui/skyglass").ErrorCard;
  CrashRecoveryCard: typeof import("../src/components/crash-recovery-card").CrashRecoveryCard;
  ScopedErrorBoundary: typeof import("../src/components/crash-recovery-card").ScopedErrorBoundary;
  WorkspaceSetupBanner: typeof import("../src/components/layout/workspace-setup-banner").WorkspaceSetupBanner;
  resetSetupPromptMemoryForTests: typeof import("../src/components/layout/workspace-setup-banner").resetSetupPromptMemoryForTests;
  ConfirmRow: typeof import("../src/components/approvals/confirm-row").ConfirmRow;
  SettingsRow: typeof import("../src/components/settings/settings-primitives").SettingsRow;
  Button: typeof import("../src/components/ui/button").Button;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
};

let mods: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let fetchHandler: ((url: string, init?: RequestInit) => Response) | null = null;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function isFollowingInDom(before: Node | null, after: Node | null): boolean {
  if (!before || !after) return false;
  return Boolean(
    before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

function installClipboardMock(): string[] {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  return copied;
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
  const adminModelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () =>
      h("div", { "data-testid": "admin-models-page" }, "AdminModels"),
  });
  const agentProvidersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/agent-providers",
    component: () =>
      h("div", { "data-testid": "agent-providers-page" }, "AgentProviders"),
  });

  const routeTree = rootRoute.addChildren([
    indexRoute,
    quotaRoute,
    adminModelsRoute,
    agentProvidersRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();

  const view = render(
    h(
      QueryClientProvider,
      { client },
      h(mods.TooltipProvider, { delay: 0 }, h(RouterProvider, { router })),
    ),
  );
  return { view, router, client };
}

function makeUnavailableCoreState(
  overrides: Partial<BotCoreEngineStateView> = {},
): BotCoreEngineStateView {
  return {
    agentId: "bot-portrait-1",
    available: true,
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget: "instance:codex-local",
    resolvedSource: "bot_default",
    effectiveTarget: "instance:codex-local",
    effectiveName: "本地 Codex 核心",
    effectiveDriver: "codex",
    modelMode: "provider_managed",
    providerModelLabel: "gpt-5.4",
    workspaceRoot: null,
    workspaceEnvironmentId: "env-local-1",
    canConfigureWorkspace: true,
    canProbeDsh: false,
    profileOverride: null,
    readiness: {
      status: "unavailable",
      ready: false,
      code: "core_workspace_required",
      message:
        "尚未为运行环境 env-local-1 授权任何可用沙箱工作区目录，请授权默认工作区或前往提供方设置手动添加。",
      action: "configure_workspace",
    },
    options: [
      {
        target: "instance:codex-local",
        canonicalId: "instance:codex-local",
        kind: "instance",
        driver: "codex",
        name: "本地 Codex 核心",
        description: "本地 Codex 实例",
        instanceId: "inst-1",
        slug: "codex-local",
        environmentId: "env-local-1",
        environmentName: "本机桌面环境",
        environmentOnline: true,
        version: "1.0.0",
        enabled: true,
        allowAsCore: true,
        allowAsSubagent: true,
        exposeAsTool: false,
        toolName: null,
        isDefaultCore: false,
        boundBotCount: 1,
        modelMode: "provider_managed",
        providerModelLabel: "gpt-5.4",
        canConfigureWorkspace: true,
        readiness: {
          status: "unavailable",
          ready: false,
          code: "core_workspace_required",
          message: "尚未授权工作区目录",
          action: "configure_workspace",
        },
      },
    ],
    ...overrides,
  };
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (fetchHandler) {
      return fetchHandler(url, init);
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const [
    authKeysMod,
    agentCoreQueriesMod,
    modelSettingsQueriesMod,
    transcriptMod,
    composerDockMod,
    botCoreSelectorMod,
    inlineBannerMod,
    skyglassMod,
    crashCardMod,
    workspaceSetupMod,
    confirmRowMod,
    settingsPrimitivesMod,
    buttonMod,
    tooltipMod,
  ] = await Promise.all([
    import("../src/lib/auth/keys"),
    import("../src/lib/agent-core/queries"),
    import("../src/lib/model-settings/queries"),
    import("../src/components/channels/chat-transcript"),
    import("../src/components/channels/composer/dock"),
    import("../src/components/agents/bot-core-selector"),
    import("../src/components/ui/inline-recovery-banner"),
    import("../src/components/ui/skyglass"),
    import("../src/components/crash-recovery-card"),
    import("../src/components/layout/workspace-setup-banner"),
    import("../src/components/approvals/confirm-row"),
    import("../src/components/settings/settings-primitives"),
    import("../src/components/ui/button"),
    import("../src/components/ui/tooltip"),
  ]);

  mods = {
    authKeys: authKeysMod.authKeys,
    agentCoreKeys: agentCoreQueriesMod.agentCoreKeys,
    modelSettingsKeys: modelSettingsQueriesMod.modelSettingsKeys,
    Stopped: transcriptMod.Stopped,
    ChatTranscript: transcriptMod.ChatTranscript,
    ComposerDock: composerDockMod.ComposerDock,
    BotCoreReadinessAlert: botCoreSelectorMod.BotCoreReadinessAlert,
    InlineRecoveryBanner: inlineBannerMod.InlineRecoveryBanner,
    ErrorCard: skyglassMod.ErrorCard,
    CrashRecoveryCard: crashCardMod.CrashRecoveryCard,
    ScopedErrorBoundary: crashCardMod.ScopedErrorBoundary,
    WorkspaceSetupBanner: workspaceSetupMod.WorkspaceSetupBanner,
    resetSetupPromptMemoryForTests:
      workspaceSetupMod.resetSetupPromptMemoryForTests,
    ConfirmRow: confirmRowMod.ConfirmRow,
    SettingsRow: settingsPrimitivesMod.SettingsRow,
    Button: buttonMod.Button,
    TooltipProvider: tooltipMod.TooltipProvider,
  };
}, 20_000);

afterEach(async () => {
  fetchHandler = null;
  mods?.resetSetupPromptMemoryForTests();
  try {
    window.sessionStorage.clear();
  } catch {
    // Ignore storage unavailability in non-browser environments.
  }
  cleanup();
  await act(async () => {});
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

describe("Stopped & ChatTranscript error bubble layout and interactions", () => {
  test("安静错误行使用单一子节点与纯 Tailwind 顶对齐图标容器（隔离卡片 gap 与行 baseline 对齐）", async () => {
    const adminClient = createTestClient();
    adminClient.setQueryData(mods.authKeys.currentUser(), {
      id: "admin-align",
      role: "admin",
    });
    const { view } = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        reason: "402 Payment Required: quota exhausted",
      }),
      adminClient,
    );
    const card = view.getByTestId("transcript-stopped");
    expect(card.children.length).toBe(1);
    const body = card.firstElementChild as HTMLElement;
    expect(body.classList.contains("chat-error-body")).toBe(true);
    expect(card.querySelector(".chat-error-icon")).toBeNull();

    const title = card.querySelector<HTMLElement>(".chat-error-title");
    expect(title?.textContent).toBe("模型额度不足");
    const svg = card.querySelector("svg") as SVGElement;
    expect(svg.getAttribute("class")?.includes("size-3.5")).toBe(true);
    const iconWrap = svg.parentElement as HTMLElement;
    for (const cls of [
      "h-5",
      "w-3.5",
      "-ml-1",
      "items-center",
      "justify-center",
    ])
      expect(iconWrap.classList.contains(cls)).toBe(true);

    const textRow = iconWrap.parentElement as HTMLElement;
    for (const cls of ["flex", "min-w-0", "items-start"])
      expect(textRow.classList.contains(cls)).toBe(true);
    const copy = card.querySelector<HTMLElement>(
      ".chat-error-copy",
    ) as HTMLElement;
    expect(iconWrap.nextElementSibling).toBe(copy);
    const line = card.querySelector<HTMLElement>(
      ".chat-error-line",
    ) as HTMLElement;
    expect(line.contains(textRow)).toBe(true);
    const actions = card.querySelector<HTMLElement>(".chat-error-actions");
    expect(actions?.parentElement).toBe(line);
    expect(
      view
        .getByTestId("transcript-settings-link")
        .textContent?.includes("模型设置"),
    ).toBe(true);
    expect(
      view.getByRole("button", { name: "详情" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });
  test("HTTP 400 invalid_request renders a quiet inline row with one text action and folded detail", async () => {
    let retried = 0;
    let withdrawn = 0;
    const rawReason =
      "HTTP 400 invalid_request: unsupported_attachment_format_in_portrait_mode";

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
    expect(card.getAttribute("role")).toBe("alert");
    expect(card.classList.contains("chat-error-card")).toBe(true);
    expect(card.classList.contains("is-embedded")).toBe(true);

    const body = card.querySelector<HTMLElement>(".chat-error-body");
    const line = card.querySelector<HTMLElement>(".chat-error-line");
    const copy = card.querySelector<HTMLElement>(".chat-error-copy");
    const title = card.querySelector<HTMLElement>(".chat-error-title");
    const hint = card.querySelector<HTMLElement>(".chat-error-hint");
    const meta = card.querySelector<HTMLElement>(".chat-error-meta-actions");
    const actions = card.querySelector<HTMLElement>(".chat-error-actions");

    expect(body).not.toBeNull();
    expect(line).not.toBeNull();
    expect(copy).not.toBeNull();
    expect(title?.textContent).toBe("请求被主模型拒绝");
    expect(hint?.textContent).toContain("换个模型或换种问法再试");
    expect(actions?.parentElement).toBe(line);
    expect(line?.contains(copy)).toBe(true);
    expect(isFollowingInDom(title, hint)).toBe(true);
    expect(isFollowingInDom(copy, actions)).toBe(true);
    expect(isFollowingInDom(actions, meta)).toBe(true);

    const toggleBtn = view.getByRole("button", { name: "详情" });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      const detail = card.querySelector<HTMLElement>(".chat-error-detail");
      expect(detail).not.toBeNull();
      expect(detail?.textContent).toContain(rawReason);
      expect(body?.contains(detail)).toBe(true);
      expect(isFollowingInDom(line, detail)).toBe(true);
    });

    const retryBtn = view.getByRole("button", { name: "重试" });
    expect(actions?.contains(retryBtn)).toBe(true);
    expect(actions?.children.length).toBe(1);
    expect(retryBtn.className).not.toContain("bg-primary");
    expect(retryBtn.className).toContain("hover:bg-muted");
    expect(view.queryByTestId("transcript-switch-model")).toBeNull();
    expect(view.queryByTestId("transcript-withdraw")).toBeNull();

    fireEvent.click(retryBtn);
    expect(withdrawn).toBe(0);
    expect(retried).toBe(1);
  });

  test("upstream 402 & 403 admin errors keep one primary settings action inside .chat-error-actions", async () => {
    const adminUser = {
      id: "admin-portrait-1",
      email: "admin@example.com",
      name: "管理员",
      role: "admin" as const,
      needsOnboarding: false,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    };

    // 403 管理员只保留一个主操作：模型设置
    let retried = 0;
    let withdrawn = 0;
    const admin403Client = createTestClient();
    admin403Client.setQueryData(mods.authKeys.currentUser(), adminUser);
    const view403 = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        onRetry: () => {
          retried += 1;
        },
        onWithdraw: () => {
          withdrawn += 1;
        },
        reason: "Error 403: Forbidden permission_denied for model claude-opus",
      }),
      admin403Client,
    );

    const card403 = view403.view.getByTestId("transcript-stopped");
    const line403 = card403.querySelector<HTMLElement>(".chat-error-line");
    const actions403 = card403.querySelector<HTMLElement>(
      ".chat-error-actions",
    );
    expect(actions403?.parentElement).toBe(line403);

    const settings403 = view403.view.getByTestId("transcript-settings-link");
    expect(actions403?.children.length).toBe(1);
    expect(actions403?.contains(settings403)).toBe(true);
    expect(view403.view.queryByTestId("transcript-switch-model")).toBeNull();
    expect(view403.view.queryByTestId("transcript-withdraw")).toBeNull();
    expect(view403.view.queryByRole("button", { name: "重试" })).toBeNull();
    expect(withdrawn).toBe(0);
    expect(retried).toBe(0);

    fireEvent.click(settings403);
    await waitFor(() => {
      expect(view403.router.state.location.pathname).toBe("/admin/models");
    });

    cleanup();

    // 402 管理员：模型设置 + 切换模型 + 撤回这条消息（非重试）
    const admin402Client = createTestClient();
    admin402Client.setQueryData(mods.authKeys.currentUser(), adminUser);
    const view402 = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        onRetry: () => {},
        onWithdraw: () => {},
        reason: "Error 402: insufficient credit balance on upstream provider",
      }),
      admin402Client,
    );
    const card402 = view402.view.getByTestId("transcript-stopped");
    const line402 = card402.querySelector<HTMLElement>(".chat-error-line");
    const actions402 = card402.querySelector<HTMLElement>(
      ".chat-error-actions",
    );
    expect(actions402?.parentElement).toBe(line402);
    expect(
      view402.view.getByTestId("transcript-settings-link").textContent,
    ).toContain("模型设置");
    expect(view402.view.queryByTestId("transcript-switch-model")).toBeNull();
    expect(view402.view.queryByTestId("transcript-withdraw")).toBeNull();
    expect(view402.view.queryByRole("button", { name: "重试" })).toBeNull();
  });

  test("account quota error keeps only the /settings/quota action inside .chat-error-body", async () => {
    const rawReason =
      "已达到每日 Token 配额上限（100,000 / 100,000），将在 UTC 00:00 重置";
    let withdrawn = 0;

    const { view, router } = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        onRetry: () => {},
        onWithdraw: () => {
          withdrawn += 1;
        },
        reason: rawReason,
      }),
    );

    const card = view.getByTestId("transcript-stopped");
    const line = card.querySelector<HTMLElement>(".chat-error-line");
    const actions = card.querySelector<HTMLElement>(".chat-error-actions");
    expect(actions?.parentElement).toBe(line);

    expect(view.queryByTestId("transcript-switch-model")).toBeNull();
    expect(view.queryByRole("button", { name: "重试" })).toBeNull();
    expect(view.queryByTestId("transcript-withdraw")).toBeNull();
    expect(withdrawn).toBe(0);

    fireEvent.click(view.getByRole("button", { name: "详情" }));
    await waitFor(() => {
      const detail = card.querySelector<HTMLElement>(".chat-error-detail");
      expect(detail?.textContent).toContain(rawReason);
      expect(isFollowingInDom(line, detail)).toBe(true);
    });

    const quotaLink = view.getByTestId("transcript-settings-link");
    expect(quotaLink.textContent).toContain("查看配额与用量");
    fireEvent.click(quotaLink);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/quota");
    });
  });

  test("long unspaced error detail toggles expand/collapse cleanly without a copy button", async () => {
    const longUnspacedReason =
      "Error 502 Bad Gateway: https://upstream-gateway.internal.example.com/v1/responses/trace_id=9f8e7d6c5b4a32109f8e7d6c5b4a3210&payload=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    const { view } = await renderWithRouter(
      h(mods.Stopped, {
        embedded: true,
        onRetry: () => {},
        onWithdraw: () => {},
        reason: longUnspacedReason,
      }),
    );

    const card = view.getByTestId("transcript-stopped");
    const line = card.querySelector<HTMLElement>(".chat-error-line");
    const toggle = view.getByRole("button", { name: "详情" });

    expect(card.querySelector(".chat-error-detail")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByTestId("transcript-copy-error")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(toggle.textContent).toBe("收起详情");
      const detail = card.querySelector<HTMLElement>(".chat-error-detail");
      expect(detail?.textContent).toBe(longUnspacedReason);
      expect(isFollowingInDom(line, detail)).toBe(true);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.textContent).toBe("详情");
    });
  });

  test("ChatTranscript renders embedded Stopped bubble with .chat-error-actions inside .chat-error-body", async () => {
    let retried = 0;
    let withdrawn = 0;
    const { view } = await renderWithRouter(
      h(mods.ChatTranscript, {
        messages: [
          {
            id: "u-1",
            role: "user",
            content: "帮我检查一下竖屏报错样式",
          },
        ],
        onRetry: () => {
          retried += 1;
        },
        onWithdraw: () => {
          withdrawn += 1;
        },
        stopped: "HTTP 400 invalid_request: invalid_parameter_portrait_check",
      }),
    );

    const card = await view.findByTestId("transcript-stopped");
    const line = card.querySelector<HTMLElement>(".chat-error-line");
    const actions = card.querySelector<HTMLElement>(".chat-error-actions");
    expect(card.classList.contains("is-embedded")).toBe(true);
    expect(actions?.parentElement).toBe(line);

    fireEvent.click(view.getByRole("button", { name: "重试" }));
    expect(retried).toBe(1);
    expect(withdrawn).toBe(0);
    expect(view.queryByTestId("transcript-withdraw")).toBeNull();
  });

  test("ChatTranscript mounting after fallback inside ComposerDock pane syncs bottom padding for tail error card", async () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number,
    ): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    try {
      let setLoadedState: ((next: boolean) => void) | null = null;
      let composerTop = 656;

      const Host = () => {
        const [loaded, setLoaded] = useState(false);
        setLoadedState = setLoaded;
        return h(
          "div",
          {
            className: "flex flex-col flex-1 min-h-0 relative",
            ref: (el: HTMLDivElement | null) => {
              if (el) {
                el.getBoundingClientRect = () => makeRect(0, 0, 1000, 720);
              }
            },
          },
          loaded
            ? h(mods.ChatTranscript, {
                messages: [
                  {
                    id: "u-err-1",
                    role: "user",
                    content: "你好啊",
                  },
                ],
                onRetry: () => {},
                onWithdraw: () => {},
                stopped:
                  "HTTP 400 invalid_request: 请求参数格式不被当前主模型接受",
              })
            : h("div", {
                className: "chat-scroll-pad",
                "data-testid": "fallback-pad",
              }),
          h(
            mods.ComposerDock,
            null,
            h(
              "div",
              { className: "composer-frame" },
              h("div", {
                className: "glass-composer glass-composer-pill",
                ref: (el: HTMLDivElement | null) => {
                  if (el) {
                    el.getBoundingClientRect = () =>
                      makeRect(132, composerTop, 736, 704 - composerTop);
                  }
                },
              }),
            ),
          ),
        );
      };

      const { view } = await renderWithRouter(h(Host));
      expect(view.getByTestId("fallback-pad")).toBeTruthy();

      // Switch from fallback skeleton to real ChatTranscript without remounting ComposerDock.
      await act(async () => {
        setLoadedState?.(true);
      });

      const transcript = await view.findByTestId("chat-transcript");
      const stoppedCard = await view.findByTestId("transcript-stopped");
      expect(stoppedCard.textContent).toContain("请求被主模型拒绝");
      expect(view.getByRole("button", { name: "重试" })).toBeTruthy();
      expect(view.queryByTestId("transcript-switch-model")).toBeNull();

      await waitFor(() => {
        expect(transcript.style.paddingBottom).toBe("calc(24px + 64px)");
        expect(transcript.style.getPropertyValue("--chat-composer-h")).toBe(
          "64px",
        );
      });

      // Expand error detail and verify bottom clearance remains intact.
      fireEvent.click(view.getByRole("button", { name: "详情" }));
      await waitFor(() => {
        expect(stoppedCard.querySelector(".chat-error-detail")).toBeTruthy();
      });
      expect(transcript.style.paddingBottom).toBe("calc(24px + 64px)");

      // Simulate multiline/attachment composer growth (inset 64px -> 160px).
      composerTop = 560;
      const box =
        view.container.querySelector<HTMLElement>(".chat-composer-box");
      if (!box) throw new Error("Expected .chat-composer-box");
      fireEvent.click(box);

      await waitFor(() => {
        expect(transcript.style.paddingBottom).toBe("calc(24px + 160px)");
        expect(transcript.style.getPropertyValue("--chat-composer-h")).toBe(
          "160px",
        );
      });
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });
});

describe("BotCoreReadinessAlert layout and interactive recovery", () => {
  test("expands technical detail, triggers one-click workspace authorization, and navigates to provider settings", async () => {
    const authRequests: string[] = [];
    fetchHandler = (url, init) => {
      if (
        url.includes(
          "/api/local-agents/environments/env-local-1/default-workspace",
        ) &&
        init?.method === "POST"
      ) {
        authRequests.push(url);
        return new Response(
          JSON.stringify({
            workspaceRoot: "C:/Users/tester/.chisabot/workspaces/default",
            settings: {
              profile: "workspace",
              isolation: "none",
              network: "default",
              workspaceRoots: ["C:/Users/tester/.chisabot/workspaces/default"],
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createTestClient();
    client.setQueryData(
      mods.agentCoreKeys.bot("bot-portrait-1"),
      makeUnavailableCoreState(),
    );
    let navigatedAway = 0;

    const { view, router } = await renderWithRouter(
      h(mods.BotCoreReadinessAlert, {
        agentId: "bot-portrait-1",
        onNavigateAway: () => {
          navigatedAway += 1;
        },
      }),
      client,
    );

    const alert = view.getByTestId("bot-core-readiness-alert");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.className).toContain("flex-wrap");
    expect(alert.textContent).toContain("本地 Codex 核心");
    const textCol = alert.firstElementChild as HTMLElement | null;
    const actionsCol = alert.lastElementChild as HTMLElement | null;
    expect(textCol?.className).toContain("flex-[1_1_16rem]");
    expect(actionsCol?.className).toContain("flex-wrap");

    const toggle = view.getByTestId("bot-core-readiness-detail-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const detail = view.getByTestId("bot-core-readiness-detail");
      expect(detail.textContent).toContain("core_workspace_required");
      expect(detail.textContent).toContain("env-local-1");
    });

    const authorizeBtn = view.getByTestId("bot-core-authorize-workspace");
    expect(authorizeBtn.textContent).toContain("一键授权默认工作区");
    fireEvent.click(authorizeBtn);
    await waitFor(() => {
      expect(authRequests.length).toBe(1);
    });

    const providerLink = view.getByRole("button", { name: "提供方设置" });
    expect(providerLink.getAttribute("href")).toBe("/settings/agent-providers");
    fireEvent.click(providerLink);
    await waitFor(() => {
      expect(navigatedAway).toBe(1);
      expect(router.state.location.pathname).toBe("/settings/agent-providers");
    });
  });

  test("read-only user sees guidance text and provider link without one-click workspace button", async () => {
    const client = createTestClient();
    client.setQueryData(
      mods.agentCoreKeys.bot("bot-portrait-readonly"),
      makeUnavailableCoreState({
        agentId: "bot-portrait-readonly",
        workspaceEnvironmentId: "server",
        canConfigureWorkspace: false,
      }),
    );

    const { view } = await renderWithRouter(
      h(mods.BotCoreReadinessAlert, {
        agentId: "bot-portrait-readonly",
      }),
      client,
    );

    expect(view.queryByTestId("bot-core-authorize-workspace")).toBeNull();
    expect(
      view.getByTestId("bot-core-workspace-readonly").textContent,
    ).toContain("仅管理员可授权工作区目录");
    const providerLink = view.getByRole("button", { name: "前往提供方修复 →" });
    expect(providerLink.getAttribute("href")).toBe("/settings/agent-providers");
  });
});

describe("InlineRecoveryBanner, ErrorCard, and CrashRecoveryCard", () => {
  test("InlineRecoveryBanner supports danger and neutral tones with retry and dismiss actions", () => {
    let dangerRetried = 0;
    let dangerDismissed = 0;

    const dangerView = render(
      h(mods.InlineRecoveryBanner, {
        title: "完整日志加载失败",
        message:
          "无法连接到 https://log-collector.internal.example.com/v2/stream?id=0123456789abcdef0123456789abcdef",
        tone: "danger",
        testId: "inline-recovery-danger",
        onRetry: () => {
          dangerRetried += 1;
        },
        onDismiss: () => {
          dangerDismissed += 1;
        },
      }),
    );

    const dangerBanner = dangerView.getByTestId("inline-recovery-danger");
    expect(dangerBanner.getAttribute("role")).toBe("alert");
    expect(dangerBanner.dataset.tone).toBe("danger");
    expect(dangerBanner.dataset.surface).toBe("inset");
    expect(dangerBanner.className).toContain("flex-wrap");
    const dangerTextCol = dangerBanner.firstElementChild as HTMLElement | null;
    const dangerActionsCol =
      dangerBanner.lastElementChild as HTMLElement | null;
    expect(dangerTextCol?.className).toContain("flex-[1_1_13rem]");
    expect(dangerActionsCol?.className).toContain("flex-wrap");
    expect(dangerActionsCol?.className).toContain("ml-auto");
    const dangerTitle = dangerView.getByText("完整日志加载失败");
    expect(dangerTitle.className).toContain("[overflow-wrap:anywhere]");
    expect(dangerTitle.className).not.toContain("truncate");

    fireEvent.click(dangerView.getByRole("button", { name: "重试" }));
    fireEvent.click(dangerView.getByRole("button", { name: "关闭提示" }));
    expect(dangerRetried).toBe(1);
    expect(dangerDismissed).toBe(1);

    cleanup();

    let neutralRetried = 0;
    const neutralView = render(
      h(mods.InlineRecoveryBanner, {
        title: "正在恢复任务上下文",
        message: "网络波动已触发自动重试。",
        tone: "neutral",
        role: "status",
        retrying: true,
        retryLabel: "重新拉取",
        testId: "inline-recovery-neutral",
        onRetry: () => {
          neutralRetried += 1;
        },
      }),
    );

    const neutralBanner = neutralView.getByTestId("inline-recovery-neutral");
    expect(neutralBanner.getAttribute("role")).toBe("status");
    expect(neutralBanner.dataset.tone).toBe("neutral");
    const retryBtn = neutralView.getByRole("button", { name: "重新拉取" });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retryBtn);
    expect(neutralRetried).toBe(0);
  });

  test("ErrorCard (.sg-errcard) toggles technical detail and triggers retry", async () => {
    let retried = 0;
    const longDetail =
      "UpstreamError: https://api.provider.example.com/v1/sessions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    const view = render(
      h(mods.ErrorCard, {
        title: "无法加载连接诊断",
        description: "网关暂时没有响应，请稍后重试。",
        detail: longDetail,
        onRetry: () => {
          retried += 1;
        },
      }),
    );

    const card = view.getByRole("alert");
    expect(card.classList.contains("sg-errcard")).toBe(true);
    const icon = card.querySelector<SVGElement>(".sg-errcard-ic");
    const heading = card.querySelector("h4");
    const desc = card.querySelector("p");
    expect(icon?.getAttribute("class")).toContain("shrink-0");
    expect(heading?.className).toContain("[overflow-wrap:anywhere]");
    expect(desc?.className).toContain("[overflow-wrap:anywhere]");

    const retryBtn = view.getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    expect(retried).toBe(1);

    const toggleBtn = view.getByRole("button", { name: "查看详情" });
    expect(toggleBtn.className).toContain("whitespace-nowrap");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      const pre = card.querySelector("pre");
      expect(pre?.textContent).toBe(longDetail);
      expect(pre?.className).toContain("[overflow-wrap:anywhere]");
    });

    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    });
  });

  test("CrashRecoveryCard expands/collapses technical details, copies diagnostics, and runs retry/dismiss/home actions", async () => {
    const copied = installClipboardMock();
    let retried = 0;
    let dismissed = 0;
    let wentHome = 0;

    const crashError = new Error(
      "ChunkLoadError: https://cdn.example.com/assets/channel-view-9f8e7d6c5b4a32109f8e7d6c.js",
    );
    crashError.name = "TypeError";

    const { view, router } = await renderWithRouter(
      h(mods.CrashRecoveryCard, {
        error: crashError,
        scope: "channel",
        routePath: "/channels/ch-portrait-1",
        componentStack: "\n    at Stopped (chat-transcript.tsx:1036:1)",
        skipRecord: true,
        onRetry: () => {
          retried += 1;
        },
        onDismiss: () => {
          dismissed += 1;
        },
        onGoHome: () => {
          wentHome += 1;
        },
      }),
    );

    const card = view.getByTestId("crash-recovery-card");
    expect(card.getAttribute("role")).toBe("alert");
    expect(card.classList.contains("sg-errcard")).toBe(true);
    expect(view.getByTestId("crash-summary-line").textContent).toContain(
      "TypeError",
    );
    expect(view.queryByTestId("crash-details-panel")).toBeNull();

    const toggleBtn = view.getByTestId("crash-details-toggle");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      expect(view.getByTestId("crash-details-panel")).toBeTruthy();
      expect(view.getByTestId("crash-detail-name").textContent).toBe(
        "TypeError",
      );
      expect(view.getByTestId("crash-detail-message").textContent).toContain(
        "channel-view-9f8e7d6c5b4a32109f8e7d6c.js",
      );
      expect(view.getByTestId("crash-detail-route").textContent).toBe(
        "/channels/ch-portrait-1",
      );
      expect(view.getByTestId("crash-detail-stack").textContent).toContain(
        "chat-transcript.tsx",
      );
    });

    const copyBtn = view.getByTestId("crash-copy-btn");
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copied.length).toBe(1);
      expect(copied[0]).toContain("channel-view-9f8e7d6c5b4a32109f8e7d6c.js");
      expect(copyBtn.textContent).toContain("已复制");
    });

    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(view.queryByTestId("crash-details-panel")).toBeNull();
    });

    fireEvent.click(view.getByTestId("crash-retry-btn"));
    fireEvent.click(view.getByTestId("crash-dismiss-btn"));
    fireEvent.click(view.getByTestId("crash-home-link"));

    await waitFor(() => {
      expect(retried).toBe(1);
      expect(dismissed).toBe(1);
      expect(wentHome).toBe(1);
      expect(router.state.location.pathname).toBe("/");
    });
  });

  test("ScopedErrorBoundary overlay constrains narrow viewport bounds and supports retry and dismiss", () => {
    const origConsoleError = console.error;
    console.error = () => {};
    let shouldThrow = true;
    let dismissed = 0;

    function FlakyPanel() {
      if (shouldThrow) {
        throw new Error(
          "OverlayRenderError: https://host.example.com/very-long-unspaced-segment-0123456789abcdef",
        );
      }
      return h("div", { "data-testid": "recovered-overlay-child" }, "已恢复");
    }

    try {
      const ScopedErrorBoundary = mods.ScopedErrorBoundary;
      const view = render(
        <ScopedErrorBoundary
          onDismiss={() => {
            dismissed += 1;
          }}
          region="quick-panel"
          variant="overlay"
        >
          <FlakyPanel />
        </ScopedErrorBoundary>,
      );

      const overlay = view.getByTestId("scoped-error-overlay");
      expect(overlay.className).toContain("inset-x-3");
      expect(overlay.className).toContain("max-w-sm");
      expect(overlay.querySelector(".sg-errcard")).not.toBeNull();

      shouldThrow = false;
      fireEvent.click(view.getByTestId("crash-retry-btn"));
      expect(view.getByTestId("recovered-overlay-child").textContent).toBe(
        "已恢复",
      );

      cleanup();

      shouldThrow = true;
      const dismissView = render(
        <ScopedErrorBoundary
          onDismiss={() => {
            dismissed += 1;
          }}
          region="quick-panel"
          variant="overlay"
        >
          <FlakyPanel />
        </ScopedErrorBoundary>,
      );
      fireEvent.click(dismissView.getByTestId("crash-dismiss-btn"));
      expect(dismissed).toBe(1);
      expect(dismissView.queryByTestId("scoped-error-overlay")).toBeNull();
    } finally {
      console.error = origConsoleError;
    }
  });
});

describe("Narrow portrait layout fixes across WorkspaceSetupBanner, ConfirmRow, and SettingsRow", () => {
  test("WorkspaceSetupBanner wraps cleanly without truncating prompt copy and supports navigate and dismiss", async () => {
    const client = createTestClient();
    client.setQueryData(mods.authKeys.currentUser(), {
      id: "admin-banner-1",
      email: "admin@example.com",
      name: "管理员",
      role: "admin" as const,
      needsOnboarding: false,
      profileNeedsSetup: false,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    });
    client.setQueryData(mods.modelSettingsKeys.current, {
      model: "",
      baseUrl: "",
      useApiKey: true,
      hasApiKey: false,
    });

    const { view, router } = await renderWithRouter(
      h(mods.WorkspaceSetupBanner, { scope: "app" }),
      client,
    );

    const banner = view.getByTestId("workspace-setup-banner");
    const surface = banner.firstElementChild as HTMLElement | null;
    const textCol = surface?.firstElementChild as HTMLElement | null;
    const copy = banner.querySelector("p");
    expect(surface?.className).toContain("flex-wrap");
    expect(textCol?.className).toContain("flex-[1_1_13rem]");
    expect(copy?.className).not.toContain("truncate");
    expect(copy?.textContent).toContain("先配置聊天模型");

    fireEvent.click(view.getByTestId("workspace-setup-action"));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/models");
    });

    cleanup();

    const dismissView = await renderWithRouter(
      h(mods.WorkspaceSetupBanner, { scope: "app" }),
      client,
    );
    fireEvent.click(dismissView.view.getByTestId("workspace-setup-dismiss"));
    await waitFor(() => {
      expect(
        dismissView.view.queryByTestId("workspace-setup-banner"),
      ).toBeNull();
    });
  });

  test("ConfirmRow uses non-zero flex basis, wrapping actions, and sends approve/deny decisions", async () => {
    const decisions: Array<{ url: string; decision: string }> = [];
    fetchHandler = (url, init) => {
      if (
        url.includes("/api/confirmations/requests/") &&
        init?.method === "POST"
      ) {
        const parsed =
          typeof init.body === "string"
            ? (JSON.parse(init.body) as { decision?: string })
            : {};
        decisions.push({ url, decision: parsed.decision ?? "" });
        return new Response(
          JSON.stringify({
            request: {
              id: "req-portrait-1",
              status: parsed.decision === "approve" ? "approved" : "denied",
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const request: ConfirmRequestView = {
      id: "req-portrait-1",
      agentId: "bot-star",
      threadId: "th-1",
      toolCallId: "tc-1",
      category: "device",
      tool: "run_shell",
      title: "在本地终端执行构建脚本",
      target:
        "https://ci.internal.example.com/jobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      details: [],
      status: "pending",
      decidedVia: null,
      createdAt: "2026-12-11T06:00:00.000Z",
      decidedAt: null,
      expiresAt: "2026-12-11T07:00:00.000Z",
    };

    let decidedCount = 0;
    const { view } = await renderWithRouter(
      h(mods.ConfirmRow, {
        request,
        botName: "星灵",
        onDecided: async () => {
          decidedCount += 1;
        },
      }),
    );

    const row = view.getByTestId("confirm-recent");
    const content = row.querySelector<HTMLElement>(
      '[data-slot="item-content"]',
    );
    const actions = row.querySelector<HTMLElement>(
      '[data-slot="item-actions"]',
    );
    expect(content?.className).toContain("flex-[1_1_11rem]");
    expect(actions?.className).toContain("flex-wrap");
    expect(row.textContent).toContain("在本地终端执行构建脚本");

    fireEvent.click(view.getByRole("button", { name: "确认" }));
    await waitFor(() => {
      expect(decisions).toEqual([
        {
          url: "/api/confirmations/requests/req-portrait-1",
          decision: "approve",
        },
      ]);
      expect(decidedCount).toBe(1);
    });
  });

  test("SettingsRow control kind keeps flex-[1_1_13rem] content and wrapping actions", async () => {
    let clicked = 0;
    const { view } = await renderWithRouter(
      h(mods.SettingsRow, {
        kind: "control",
        testId: "settings-row-control",
        title: "自定义模型服务网关地址",
        description:
          "用于覆盖默认请求端点，支持窄屏下多按钮自动折行而不挤压左侧说明文字。",
        actions: h(
          "div",
          { className: "flex flex-wrap gap-2" },
          h(
            mods.Button,
            {
              onClick: () => {
                clicked += 1;
              },
              size: "sm",
              type: "button",
              variant: "outline",
            },
            "测试连接",
          ),
          h(
            mods.Button,
            {
              size: "sm",
              type: "button",
              variant: "ghost",
            },
            "恢复默认",
          ),
        ),
      }),
    );

    const row = view.getByTestId("settings-row-control");
    const content = row.querySelector<HTMLElement>(
      '[data-slot="item-content"]',
    );
    const actions = row.querySelector<HTMLElement>(
      '[data-slot="item-actions"]',
    );
    expect(content?.className).toContain("flex-[1_1_13rem]");
    expect(actions?.className).toContain("flex-wrap");
    expect(actions?.className).toContain("max-w-full");

    fireEvent.click(view.getByRole("button", { name: "测试连接" }));
    expect(clicked).toBe(1);
  });
});
