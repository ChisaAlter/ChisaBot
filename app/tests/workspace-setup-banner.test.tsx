import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { WorkspaceSetupBanner as WorkspaceSetupBannerComponent } from "@/components/layout/workspace-setup-banner";
import {
  type AuthenticatedUser,
  authKeys,
  displayNameOf,
} from "@/lib/auth/keys";
import { deploymentKeys } from "@/lib/deployment/queries";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { modelSettingsKeys } from "@/lib/model-settings/queries";

let WorkspaceSetupBanner: typeof WorkspaceSetupBannerComponent;
let isModelUnconfigured: typeof import("@/components/layout/workspace-setup-banner").isModelUnconfigured;
let isSetupPromptDismissed: typeof import("@/components/layout/workspace-setup-banner").isSetupPromptDismissed;
let resetSetupPromptMemoryForTests: typeof import("@/components/layout/workspace-setup-banner").resetSetupPromptMemoryForTests;
let selectWorkspaceSetupPrompt: typeof import("@/components/layout/workspace-setup-banner").selectWorkspaceSetupPrompt;
let AccountMenu: typeof import("@/components/layout/account-menu").AccountMenu;
let ThemeProvider: typeof import("@/components/theme-provider").ThemeProvider;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [bannerMod, accountMod, themeMod] = await Promise.all([
    import("@/components/layout/workspace-setup-banner"),
    import("@/components/layout/account-menu"),
    import("@/components/theme-provider"),
  ]);
  WorkspaceSetupBanner = bannerMod.WorkspaceSetupBanner;
  isModelUnconfigured = bannerMod.isModelUnconfigured;
  isSetupPromptDismissed = bannerMod.isSetupPromptDismissed;
  resetSetupPromptMemoryForTests = bannerMod.resetSetupPromptMemoryForTests;
  selectWorkspaceSetupPrompt = bannerMod.selectWorkspaceSetupPrompt;
  AccountMenu = accountMod.AccountMenu;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
  resetSetupPromptMemoryForTests();
  if (typeof window !== "undefined") {
    window.sessionStorage.clear();
  }
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    id: "u-new",
    email: "alex.chen@example.com",
    name: null,
    image: null,
    role: "user",
    profileNeedsSetup: true,
    onboarding: { step: 0, completedAt: null },
    ...overrides,
  };
}

function makeModelSettings(
  overrides: Partial<ModelSettingsCurrent> = {},
): ModelSettingsCurrent {
  return {
    provider: "openai",
    model: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    useApiKey: true,
    hasApiKey: false,
    source: "environment",
    ...overrides,
  };
}

function renderWithProviders(
  node: ReactNode,
  {
    user,
    deploymentMode = "server",
    modelSettings,
    initialPath = "/",
  }: {
    user?: AuthenticatedUser;
    deploymentMode?: "server" | "desktop-local";
    modelSettings?: ModelSettingsCurrent;
    initialPath?: string;
  },
) {
  const queryClient = new QueryClient({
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
  activeClients.push(queryClient);
  if (user !== undefined) {
    queryClient.setQueryData(authKeys.currentUser(), user);
  }
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    deploymentMode,
    generativeUi: true,
    extras: [],
  });
  if (modelSettings) {
    queryClient.setQueryData(modelSettingsKeys.current, modelSettings);
  }

  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          {node}
          <Outlet />
        </QueryClientProvider>
      </ThemeProvider>
    ),
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="chat-home">chat</div>,
  });
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () => <div data-testid="admin-models-page">models</div>,
  });
  const onboardingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/onboarding",
    component: () => <div data-testid="onboarding-page">onboarding</div>,
  });
  const routeTree = rootRoute.addChildren([
    homeRoute,
    modelsRoute,
    onboardingRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  const view = render(<RouterProvider router={router} />);
  return { view, router, queryClient };
}

describe("displayNameOf", () => {
  test("derives clean fallback from email prefix when name is null, empty, or equals email", () => {
    expect(displayNameOf({ name: null, email: "alex.chen@example.com" })).toBe(
      "alex.chen",
    );
    expect(displayNameOf({ name: "   ", email: "alex.chen@example.com" })).toBe(
      "alex.chen",
    );
    expect(
      displayNameOf({
        name: "ALEX.CHEN@example.com",
        email: "alex.chen@example.com",
      }),
    ).toBe("alex.chen");
  });

  test("returns chosen display name when set", () => {
    expect(displayNameOf({ name: "千咲", email: "alex.chen@example.com" })).toBe(
      "千咲",
    );
  });
});

describe("isModelUnconfigured", () => {
  test("returns false while loading (undefined)", () => {
    expect(isModelUnconfigured(undefined)).toBe(false);
  });

  test("detects unconfigured API-key model vs configured model", () => {
    expect(isModelUnconfigured(makeModelSettings({ hasApiKey: false }))).toBe(
      true,
    );
    expect(isModelUnconfigured(makeModelSettings({ hasApiKey: true }))).toBe(
      false,
    );
    expect(
      isModelUnconfigured(
        makeModelSettings({
          hasApiKey: false,
          pooledKeys: [
            {
              id: "k1",
              label: "Primary",
              hasApiKey: true,
              healthy: true,
              cooldownUntil: null,
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  test("treats local model without API key requirement as configured when model and baseUrl are present", () => {
    expect(
      isModelUnconfigured(
        makeModelSettings({
          useApiKey: false,
          hasApiKey: false,
          model: "llama3.1",
          baseUrl: "http://127.0.0.1:11434/v1",
        }),
      ),
    ).toBe(false);
    expect(
      isModelUnconfigured(
        makeModelSettings({
          useApiKey: false,
          hasApiKey: false,
          model: "   ",
          baseUrl: "http://127.0.0.1:11434/v1",
        }),
      ),
    ).toBe(true);
  });
});

describe("selectWorkspaceSetupPrompt", () => {
  test("shows at most one prompt and prioritizes model setup in desktop-local mode", () => {
    const adminUser = makeUser({ role: "admin", profileNeedsSetup: true });
    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        isDesktopLocal: true,
        modelSettings: makeModelSettings({ hasApiKey: false }),
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toEqual({ kind: "model" });

    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        isDesktopLocal: true,
        modelSettings: makeModelSettings({ hasApiKey: false }),
        dismissedModel: true,
        dismissedProfile: false,
      }),
    ).toEqual({ kind: "profile" });

    expect(
      selectWorkspaceSetupPrompt({
        scope: "settings",
        user: adminUser,
        isDesktopLocal: true,
        modelSettings: makeModelSettings({ hasApiKey: false }),
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toBeNull();
  });
  test("shows model setup prompt for admins on server deployments too", () => {
    const adminUser = makeUser({ role: "admin", profileNeedsSetup: true });
    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        isDesktopLocal: false,
        modelSettings: makeModelSettings({ hasApiKey: false }),
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toEqual({ kind: "model" });

    const regularUser = makeUser({ role: "user", profileNeedsSetup: false });
    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: regularUser,
        isDesktopLocal: false,
        modelSettings: makeModelSettings({ hasApiKey: false }),
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toBeNull();
  });

  test("returns null for admins while modelSettings is still loading instead of flashing profile banner", () => {
    const adminUser = makeUser({ role: "admin", profileNeedsSetup: true });
    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        modelSettings: undefined,
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toBeNull();

    // Once model settings request fails or model prompt was dismissed, profile prompt is still allowed.
    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        modelSettings: undefined,
        modelSettingsFailed: true,
        dismissedModel: false,
        dismissedProfile: false,
      }),
    ).toEqual({ kind: "profile" });

    expect(
      selectWorkspaceSetupPrompt({
        scope: "app",
        user: adminUser,
        modelSettings: undefined,
        dismissedModel: true,
        dismissedProfile: false,
      }),
    ).toEqual({ kind: "profile" });
  });
});

describe("WorkspaceSetupBanner", () => {
  test("shows model setup prompt for server-mode admins without desktop-only copy and navigates to /admin/models", async () => {
    const user = makeUser({
      id: "u-server-admin-1",
      role: "admin",
      profileNeedsSetup: false,
    });
    const { view, router } = renderWithProviders(
      <WorkspaceSetupBanner scope="app" />,
      {
        user,
        deploymentMode: "server",
        modelSettings: makeModelSettings({ hasApiKey: false }),
      },
    );

    const banner = await view.findByTestId("workspace-setup-banner");
    expect(banner.getAttribute("data-prompt-kind")).toBe("model");
    expect(banner.textContent).toContain("先配置聊天模型，即可开始对话。");
    expect(banner.textContent).not.toContain("本地对话");

    await act(async () => {
      fireEvent.click(view.getByTestId("workspace-setup-action"));
    });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/models");
    });
  });

  test("opens ProfileDialog via openAccountDialog and persists session dismissal", async () => {
    const events: string[] = [];
    const onDialog = (event: Event) => {
      events.push((event as CustomEvent<string>).detail);
    };
    window.addEventListener("chisabot-account-dialog", onDialog);

    try {
      const user = makeUser({ id: "u-profile-1", profileNeedsSetup: true });
      const { view } = renderWithProviders(
        <WorkspaceSetupBanner scope="app" />,
        { user },
      );

      const banner = await view.findByTestId("workspace-setup-banner");
      expect(banner.getAttribute("data-prompt-kind")).toBe("profile");

      fireEvent.click(view.getByTestId("workspace-setup-action"));
      expect(events).toEqual(["profile"]);

      fireEvent.click(view.getByTestId("workspace-setup-dismiss"));
      await waitFor(() => {
        expect(view.queryByTestId("workspace-setup-banner")).toBeNull();
      });
      expect(isSetupPromptDismissed("profile", "u-profile-1")).toBe(true);
    } finally {
      window.removeEventListener("chisabot-account-dialog", onDialog);
    }
  });

  test("shows model setup prompt in desktop-local mode and navigates to /admin/models", async () => {
    const user = makeUser({
      id: "u-local-1",
      role: "admin",
      profileNeedsSetup: false,
    });
    const { view, router } = renderWithProviders(
      <WorkspaceSetupBanner scope="app" />,
      {
        user,
        deploymentMode: "desktop-local",
        modelSettings: makeModelSettings({ hasApiKey: false }),
      },
    );

    const banner = await view.findByTestId("workspace-setup-banner");
    expect(banner.getAttribute("data-prompt-kind")).toBe("model");

    await act(async () => {
      fireEvent.click(view.getByTestId("workspace-setup-action"));
    });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/models");
    });
  });

  test("hides profile banner once profileNeedsSetup becomes false", async () => {
    const user = makeUser({ id: "u-profile-2", profileNeedsSetup: true });
    const { view, queryClient } = renderWithProviders(
      <WorkspaceSetupBanner scope="app" />,
      { user },
    );

    await view.findByTestId("workspace-setup-banner");

    act(() => {
      queryClient.setQueryData(authKeys.currentUser(), {
        ...user,
        name: "千咲",
        profileNeedsSetup: false,
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId("workspace-setup-banner")).toBeNull();
    });
  });

  test("waits for pending admin model-settings before showing any banner so profile banner never flashes first", async () => {
    let resolveModelSettings!: (response: Response) => void;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/model-settings")) {
        return new Promise<Response>((resolve) => {
          resolveModelSettings = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;

    const adminUser = makeUser({
      id: "u-admin-no-flash",
      role: "admin",
      profileNeedsSetup: true,
    });
    const { view } = renderWithProviders(
      <WorkspaceSetupBanner scope="app" />,
      { user: adminUser },
    );

    // While /api/admin/model-settings is in flight, no banner should flash.
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.queryByTestId("workspace-setup-banner")).toBeNull();

    // Once model settings resolve as unconfigured, jump straight to the model banner.
    await act(async () => {
      resolveModelSettings(
        new Response(
          JSON.stringify({ config: makeModelSettings({ hasApiKey: false }) }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const banner = await view.findByTestId("workspace-setup-banner");
    expect(banner.getAttribute("data-prompt-kind")).toBe("model");
  });

  test("AccountMenu retains optional 设置向导 link to /onboarding", async () => {
    const user = makeUser({ id: "u-menu-1", name: "千咲", profileNeedsSetup: false });
    const { view, router } = renderWithProviders(<AccountMenu />, { user });

    const trigger = await view.findByRole("button", { name: "千咲" });
    fireEvent.click(trigger);

    const wizardItem = await view.findByText("设置向导");
    fireEvent.click(wizardItem);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/onboarding");
    });
  });

  test("AccountMenu expanded trigger uses visible name without decorative avatar initials", async () => {
    const user = makeUser({
      id: "u-menu-a11y-1",
      name: "Alex Chen",
      email: "alex.chen@example.com",
      profileNeedsSetup: false,
    });
    const { view } = renderWithProviders(<AccountMenu />, { user });

    const trigger = await view.findByRole("button", { name: "Alex Chen" });
    expect(trigger.getAttribute("aria-label")).toBeNull();
    const avatar = trigger.querySelector(".glass-avatar");
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
  });

  test("AccountMenu expanded trigger keeps fallback aria-label while user is loading and hides avatar placeholder", async () => {
    globalThis.fetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const { view } = renderWithProviders(<AccountMenu />, {});

    const trigger = await view.findByRole("button", { name: "账号与设置" });
    expect(trigger.getAttribute("aria-label")).toBe("账号与设置");
    const avatar = trigger.querySelector(".glass-avatar");
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
    expect(avatar?.textContent).toBe("?");
  });

  test("AccountMenu compact trigger keeps aria-label and hides decorative avatar", async () => {
    const user = makeUser({
      id: "u-menu-a11y-2",
      name: "千咲",
      profileNeedsSetup: false,
    });
    const { view } = renderWithProviders(<AccountMenu compact />, { user });

    const trigger = await view.findByRole("button", { name: "账号与设置" });
    expect(trigger.getAttribute("aria-label")).toBe("账号与设置");
    const avatar = trigger.querySelector(".glass-avatar");
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
  });
});
