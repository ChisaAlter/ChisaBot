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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import type { ComponentType } from "react";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { deploymentKeys } from "@/lib/deployment/queries";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { modelSettingsKeys } from "@/lib/model-settings/queries";

let OnboardingPage: ComponentType;
let ThemeProvider: typeof import("@/components/theme-provider").ThemeProvider;
let registeredHere = false;
let previousSkipAnimations: boolean | undefined;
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
  previousSkipAnimations = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  const [onboardingMod, themeMod] = await Promise.all([
    import("@/routes/_authed/onboarding"),
    import("@/components/theme-provider"),
  ]);
  OnboardingPage = onboardingMod.Route.options.component as ComponentType;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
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
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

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

function renderOnboarding({
  user,
  deploymentMode = "desktop-local",
  modelSettings,
}: {
  user: AuthenticatedUser;
  deploymentMode?: "server" | "desktop-local";
  modelSettings?: ModelSettingsCurrent;
}) {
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
  queryClient.setQueryData(authKeys.currentUser(), user);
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
          <Outlet />
        </QueryClientProvider>
      </ThemeProvider>
    ),
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="workspace-home">home</div>,
  });
  const onboardingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/onboarding",
    component: () => <OnboardingPage />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([homeRoute, onboardingRoute]),
    history: createMemoryHistory({ initialEntries: ["/onboarding"] }),
  });

  const view = render(<RouterProvider router={router} />);
  return { view, router, queryClient };
}

describe("OnboardingPage wizard", () => {
  test("preserves unsaved model edits when advancing to roster and clicking Back", async () => {
    const { view } = renderOnboarding({
      user: makeUser({ role: "admin" }),
      modelSettings: {
        provider: "openai",
        model: "",
        baseUrl: "",
        useApiKey: false,
        hasApiKey: false,
        source: "environment",
      },
    });

    expect((await view.findByTestId("onboarding-progress")).textContent).toContain(
      "1 / 3",
    );
    fireEvent.click(view.getByRole("button", { name: "继续" }));
    expect((await view.findByTestId("onboarding-progress")).textContent).toContain(
      "2 / 3",
    );

    const baseUrlInput = (await view.findByLabelText(
      "接口地址（Base URL）",
    )) as HTMLInputElement;
    const modelInput = view.getByTestId(
      "onboarding-model-input",
    ) as HTMLInputElement;
    const apiKeyInput = view.getByLabelText("API Key") as HTMLInputElement;

    fireEvent.change(baseUrlInput, {
      target: { value: "https://gateway.internal.test/v1" },
    });
    fireEvent.change(modelInput, {
      target: { value: "custom-model-v2" },
    });
    fireEvent.change(apiKeyInput, {
      target: { value: "sk-unsaved-draft-key" },
    });

    // Advance to roster without saving
    fireEvent.click(view.getByRole("button", { name: "稍后在设置中配置" }));
    expect(
      await view.findByText("选择你的开箱助理，或直接开始"),
    ).toBeTruthy();

    // Wait for AnimatePresence to unmount the exiting model pane, proving state is lifted above it
    await waitFor(() => {
      expect(view.queryByTestId("onboarding-model-input")).toBeNull();
    });

    // Go back to model step and verify all unsaved draft values are preserved
    fireEvent.click(view.getByRole("button", { name: "返回" }));

    const restoredBaseUrl = (await view.findByLabelText(
      "接口地址（Base URL）",
    )) as HTMLInputElement;
    const restoredModel = view.getByTestId(
      "onboarding-model-input",
    ) as HTMLInputElement;
    const restoredApiKey = view.getByLabelText("API Key") as HTMLInputElement;

    expect(restoredBaseUrl.value).toBe("https://gateway.internal.test/v1");
    expect(restoredModel.value).toBe("custom-model-v2");
    expect(restoredApiKey.value).toBe("sk-unsaved-draft-key");
  });

  test("hydrates saved model settings on revisit and allows testing/saving without re-entering saved API key", async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/api/admin/model-settings/test")) {
        return new Response(
          JSON.stringify({ ok: true, message: "连接正常", latencyMs: 142 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/admin/model-settings") && method === "PUT") {
        return new Response(
          JSON.stringify({
            config: {
              provider: "anthropic",
              baseUrl: "https://api.anthropic.com/v1",
              model: "claude-sonnet-4-20250514",
              useApiKey: true,
              hasApiKey: true,
              source: "saved",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { view } = renderOnboarding({
      user: makeUser({ role: "admin" }),
      modelSettings: {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        model: "claude-sonnet-4-20250514",
        useApiKey: true,
        hasApiKey: true,
        source: "saved",
      },
    });

    fireEvent.click(await view.findByRole("button", { name: "继续" }));

    const providerTrigger = await view.findByTestId("onboarding-model-provider");
    expect(providerTrigger.textContent).toContain("Anthropic");

    const baseUrlInput = view.getByLabelText(
      "接口地址（Base URL）",
    ) as HTMLInputElement;
    const modelInput = view.getByTestId(
      "onboarding-model-input",
    ) as HTMLInputElement;
    const apiKeyInput = view.getByLabelText("API Key") as HTMLInputElement;

    expect(baseUrlInput.value).toBe("https://api.anthropic.com/v1");
    expect(modelInput.value).toBe("claude-sonnet-4-20250514");
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.placeholder).toBe("留空保留当前密钥");

    // Test connection without re-entering API key
    fireEvent.click(view.getByRole("button", { name: "测试连接" }));
    const feedback = await view.findByTestId("onboarding-model-feedback");
    expect(feedback.textContent).toContain("连接正常");

    // Save and continue without re-entering API key
    fireEvent.click(view.getByRole("button", { name: "保存并继续" }));
    expect(
      await view.findByText("选择你的开箱助理，或直接开始"),
    ).toBeTruthy();

    const saveCall = requests.find(
      (req) =>
        req.url.endsWith("/api/admin/model-settings") && req.method === "PUT",
    );
    expect(saveCall).toBeTruthy();
    expect(saveCall?.body).toEqual({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      useApiKey: true,
    });
  });

  test("lets admins switch between OpenAI-compatible and Anthropic protocols via preset or selector", async () => {
    const { view } = renderOnboarding({
      user: makeUser({ role: "admin" }),
      modelSettings: {
        provider: "openai",
        model: "",
        baseUrl: "",
        useApiKey: false,
        hasApiKey: false,
        source: "environment",
      },
    });

    fireEvent.click(await view.findByRole("button", { name: "继续" }));

    const providerTrigger = await view.findByTestId("onboarding-model-provider");
    expect(providerTrigger.textContent).toContain("OpenAI 兼容");

    // Clicking Anthropic preset updates the protocol selector to Anthropic
    fireEvent.click(view.getByTestId("onboarding-preset-anthropic"));
    await waitFor(() => {
      expect(
        view.getByTestId("onboarding-model-provider").textContent,
      ).toContain("Anthropic");
    });

    // Clicking OpenAI preset switches it back to OpenAI 兼容
    fireEvent.click(view.getByTestId("onboarding-preset-openai"));
    await waitFor(() => {
      expect(
        view.getByTestId("onboarding-model-provider").textContent,
      ).toContain("OpenAI 兼容");
    });
  });

  test("omits model step for non-admin users and makes zero requests to /api/admin/model-settings", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.endsWith("/api/agents")) {
        return new Response(JSON.stringify({ agents: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { view } = renderOnboarding({
      user: makeUser({ role: "user", email: "member@example.com" }),
      deploymentMode: "desktop-local",
    });

    expect((await view.findByTestId("onboarding-progress")).textContent).toContain(
      "1 / 2",
    );
    fireEvent.click(view.getByRole("button", { name: "继续" }));
    expect((await view.findByTestId("onboarding-progress")).textContent).toContain(
      "2 / 2",
    );
    expect(
      await view.findByText("选择你的开箱助理，或直接开始"),
    ).toBeTruthy();
    expect(view.queryByTestId("onboarding-model-provider")).toBeNull();
    expect(
      requestedUrls.some((url) => url.includes("/api/admin/model-settings")),
    ).toBe(false);
  });

  test("keeps the decorative composer inert and announces each step with live region", async () => {
    const { view } = renderOnboarding({
      user: makeUser({ role: "admin" }),
      modelSettings: {
        provider: "openai",
        model: "",
        baseUrl: "",
        useApiKey: false,
        hasApiKey: false,
        source: "environment",
      },
    });

    const announcement = await view.findByTestId("onboarding-step-announcement");
    expect(announcement.getAttribute("aria-live")).toBe("polite");
    expect(announcement.textContent).toBe("第 1 步，共 3 步：欢迎");

    const poster = view.container.querySelector("[inert]");
    expect(poster).toBeTruthy();
    expect(poster?.getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(view.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(view.getByTestId("onboarding-step-announcement").textContent).toBe(
        "第 2 步，共 3 步：配置模型",
      );
    });
  });

  test("moves focus to the new step heading when the previous step unmounts its controls", async () => {
    const { view } = renderOnboarding({
      user: makeUser({ role: "admin" }),
      modelSettings: {
        provider: "openai",
        model: "",
        baseUrl: "",
        useApiKey: false,
        hasApiKey: false,
        source: "environment",
      },
    });

    const continueButton = await view.findByRole("button", { name: "继续" });
    continueButton.focus();
    fireEvent.click(continueButton);

    await waitFor(() => {
      expect(document.activeElement?.textContent).toContain("配置你的第一个模型");
    });

    fireEvent.click(view.getByRole("button", { name: "返回" }));
    await waitFor(() => {
      expect(document.activeElement?.textContent).toContain("欢迎来到");
    });
  });

  test("offers skip action on early steps that completes onboarding", async () => {
    let completedCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/me/onboarding")) {
        completedCalls += 1;
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { view } = renderOnboarding({
      user: makeUser({ role: "user" }),
    });

    const skipButton = await view.findByTestId("onboarding-skip");
    fireEvent.click(skipButton);

    await waitFor(() => {
      expect(completedCalls).toBe(1);
    });
  });
});
