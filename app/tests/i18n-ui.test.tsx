import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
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
import { MotionGlobalConfig } from "motion/react";
import type { ComponentType } from "react";
import { createElement as h } from "react";
import { ConversationView } from "../src/components/channels/conversation-view";
import { LanguagePreference } from "../src/components/settings/language-preference";
import { SettingsSidebar } from "../src/components/settings/settings-sidebar";
import { SidebarProvider } from "../src/components/ui/sidebar";
import { ErrorCard } from "../src/components/ui/skyglass";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { type AuthenticatedUser, authKeys } from "../src/lib/auth/keys";
import { ClientError } from "../src/lib/client";
import { deploymentKeys } from "../src/lib/deployment/queries";
import {
  getLocale,
  LOCALE_STORAGE_KEY,
  resetLocaleForTests,
  setLocale,
} from "../src/lib/i18n";
import type { ModelSettingsCurrent } from "../src/lib/model-settings/form";
import { modelSettingsKeys } from "../src/lib/model-settings/queries";

let SignScreen: ComponentType;
let OnboardingPage: ComponentType;
let ThemeProvider: typeof import("../src/components/theme-provider").ThemeProvider;
let previousSkipAnimations: boolean | undefined;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function makeUser(
  overrides: Partial<AuthenticatedUser> = {},
): AuthenticatedUser {
  return {
    id: "u-1",
    email: "admin@example.com",
    name: "管理员",
    image: null,
    role: "admin",
    profileNeedsSetup: false,
    onboarding: { step: 0, completedAt: null },
    ...overrides,
  };
}

function makeQueryClient(): QueryClient {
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

beforeAll(async () => {
  previousSkipAnimations = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  const [signMod, onboardingMod, themeMod] = await Promise.all([
    import("../src/routes/sign"),
    import("../src/routes/_authed/onboarding"),
    import("../src/components/theme-provider"),
  ]);
  SignScreen = signMod.Route.options.component as ComponentType;
  OnboardingPage = onboardingMod.Route.options.component as ComponentType;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
  resetLocaleForTests("zh-CN");
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
  resetLocaleForTests("zh-CN");
});

afterAll(async () => {
  await act(async () => {});
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
});

function renderWithRouter(
  client: QueryClient,
  routes: Array<{ path: string; component: ComponentType }>,
  initialPath: string,
) {
  const rootRoute = createRootRoute({
    component: () =>
      h(
        ThemeProvider,
        null,
        h(
          QueryClientProvider,
          { client },
          h(TooltipProvider, null, h(Outlet)),
        ),
      ),
  });
  const childRoutes = routes.map(({ path, component }) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      component: () => h(component),
    }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren(childRoutes),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  const view = render(h(RouterProvider, { router }));
  return { view, router };
}

describe("language preference", () => {
  test("switches locale, persists it, updates <html lang>, and re-renders copy", async () => {
    const view = render(h(LanguagePreference));
    expect(view.getByText("界面语言")).toBeTruthy();
    expect(view.getByTestId("language-zh-CN").getAttribute("aria-checked")).toBe(
      "true",
    );

    fireEvent.click(view.getByTestId("language-en"));
    await waitFor(() => {
      expect(getLocale()).toBe("en");
    });
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(view.getByText("Language")).toBeTruthy();
    expect(view.getByTestId("language-en").getAttribute("aria-checked")).toBe(
      "true",
    );

    fireEvent.click(view.getByTestId("language-zh-CN"));
    await waitFor(() => {
      expect(getLocale()).toBe("zh-CN");
    });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(view.getByText("界面语言")).toBeTruthy();
  });
});

describe("English rendering of core screens", () => {
  test("sign-in screen renders English copy and OAuth errors", async () => {
    setLocale("en");
    const client = makeQueryClient();
    client.setQueryData(authKeys.providers(), { providers: ["google"] });
    const { view } = renderWithRouter(
      client,
      [
        {
          path: "/sign",
          component: () => h(SignScreen),
        },
      ],
      "/sign?error=access_denied",
    );
    expect(await view.findByText("Sign in to ChisaBot")).toBeTruthy();
    expect(view.getByText("Continue with Google")).toBeTruthy();
    expect(view.getByTestId("sign-error-alert").textContent).toContain(
      "You canceled sign-in. Choose a sign-in method again.",
    );
  });

  test("sign-in screen explains missing providers in English", async () => {
    setLocale("en");
    const client = makeQueryClient();
    client.setQueryData(authKeys.providers(), { providers: [] });
    const { view } = renderWithRouter(
      client,
      [{ path: "/sign", component: () => h(SignScreen) }],
      "/sign",
    );
    expect(await view.findByText("No sign-in method is configured")).toBeTruthy();
    expect(view.getByText("Check again")).toBeTruthy();
  });

  test("onboarding wizard renders English steps and localized starter templates", async () => {
    setLocale("en");
    const client = makeQueryClient();
    client.setQueryData(authKeys.currentUser(), makeUser({ role: "admin" }));
    client.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "desktop-local",
      generativeUi: true,
      extras: [],
    });
    const modelSettings: ModelSettingsCurrent = {
      provider: "openai",
      model: "",
      baseUrl: "",
      useApiKey: false,
      hasApiKey: false,
      source: "environment",
    };
    client.setQueryData(modelSettingsKeys.current, modelSettings);

    const { view } = renderWithRouter(
      client,
      [{ path: "/onboarding", component: () => h(OnboardingPage) }],
      "/onboarding",
    );

    expect(await view.findByText("Welcome to ChisaBot")).toBeTruthy();
    expect(view.getByTestId("onboarding-progress").getAttribute("aria-label")).toBe(
      "Step 1 of 3",
    );
    expect(
      view.getByTestId("onboarding-step-announcement").textContent,
    ).toBe("Step 1 of 3: Welcome");
    expect(view.getByRole("button", { name: "Skip tour" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    expect(await view.findByText("Set up your first model")).toBeTruthy();
    expect(
      view.getByRole("button", { name: "Skip for now" }),
    ).toBeTruthy();
    expect(view.getByRole("button", { name: "Save and continue" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Back" })).toBeTruthy();

    fireEvent.click(
      view.getByRole("button", { name: "Skip for now" }),
    );
    expect(
      await view.findByText("Pick a starter assistant, or jump right in"),
    ).toBeTruthy();
    expect(view.getByText("Research Analyst")).toBeTruthy();
    expect(view.getByRole("button", { name: "Get started" })).toBeTruthy();
  });

  test("chat welcome heading and error card render English copy", async () => {
    setLocale("en");
    const client = makeQueryClient();
    const { view } = renderWithRouter(
      client,
      [
        {
          path: "/",
          component: () =>
            h(ConversationView, {
              messages: [],
              onSubmit: () => {},
              starters: h("div", { "data-testid": "starters" }),
            }),
        },
      ],
      "/",
    );
    expect(await view.findByText("What would you like to do today?")).toBeTruthy();

    const errorView = render(
      h(ErrorCard, {
        error: new ClientError("Boom", 500),
        onRetry: () => {},
        title: "Request failed",
      }),
    );
    const alert = errorView.getByRole("alert");
    expect(alert.textContent).toContain(
      "The service is temporarily unavailable. Please try again shortly.",
    );
    expect(errorView.getByRole("button", { name: "Retry" })).toBeTruthy();
    const details = errorView.getByRole("button", { name: "View details" });
    fireEvent.click(details);
    expect(alert.textContent).toContain("HTTP 500");
  });

  test("settings sidebar navigation renders English labels", async () => {
    setLocale("en");
    const client = makeQueryClient();
    client.setQueryData(authKeys.currentUser(), makeUser({ role: "user" }));
    client.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
      accountsUi: true,
    });
    const { view } = renderWithRouter(
      client,
      [
        {
          path: "/settings",
          component: () => h(SidebarProvider, null, h(SettingsSidebar)),
        },
      ],
      "/settings",
    );
    expect(
      await view.findByRole("navigation", { name: "Settings sections" }),
    ).toBeTruthy();
    expect(view.getByPlaceholderText("Search")).toBeTruthy();
    expect(view.getByText("General")).toBeTruthy();
    expect(view.getByText("Memory")).toBeTruthy();
    expect(view.getByText("Skills")).toBeTruthy();
    expect(view.getByText("Scheduled tasks")).toBeTruthy();
    expect(view.getByText("Devices")).toBeTruthy();
    expect(view.getByText("Notifications")).toBeTruthy();
    expect(view.getByText("Quota & usage")).toBeTruthy();
    expect(view.getByText("Version & updates")).toBeTruthy();
    expect(view.getByText("Account & data")).toBeTruthy();
    // 分组标题与页名可能同文（如 Help & about 既是组名又是页面名），用 getAllByText 允许重复。
    for (const label of [
      "Account & org",
      "Assistants",
      "Integrations",
      "Models & usage",
      "Help & about",
    ]) {
      expect(view.getAllByText(label).length).toBeGreaterThan(0);
    }
  });
});
