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
import {
  formatOAuthCallbackError,
  signInWith,
} from "@/lib/auth/client";
import { authKeys } from "@/lib/auth/keys";
import type { AuthProviderId } from "@/lib/auth/queries";

let SignScreen: ComponentType<{ signIn?: typeof signInWith }>;
let parseSignSearch: typeof import("@/routes/sign").parseSignSearch;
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
  const [signMod, themeMod] = await Promise.all([
    import("@/routes/sign"),
    import("@/components/theme-provider"),
  ]);
  SignScreen = signMod.Route.options.component as ComponentType<{
    signIn?: typeof signInWith;
  }>;
  parseSignSearch = signMod.parseSignSearch;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ authProviders: ["google", "microsoft"] }), {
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

function renderSignScreen({
  initialPath = "/sign",
  providers = ["google", "microsoft"],
  signIn,
}: {
  initialPath?: string;
  providers?: AuthProviderId[];
  signIn?: typeof signInWith;
} = {}) {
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
  queryClient.setQueryData(authKeys.providers(), { providers });

  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <Outlet />
        </QueryClientProvider>
      </ThemeProvider>
    ),
  });
  const signRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sign",
    validateSearch: parseSignSearch,
    component: () => <SignScreen signIn={signIn} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([signRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  const view = render(<RouterProvider router={router} />);
  return { view, router, queryClient };
}

describe("sign-in OAuth helpers", () => {
  test("signInWith passes callbackURL and errorCallbackURL pointing to /sign", async () => {
    const captured: Array<{
      provider: string;
      callbackURL: string;
      errorCallbackURL: string;
    }> = [];

    await signInWith("google", async (input) => {
      captured.push(input);
      return {};
    });

    expect(captured).toEqual([
      {
        provider: "google",
        callbackURL: window.location.origin,
        errorCallbackURL: `${window.location.origin}/sign`,
      },
    ]);
  });

  test("formatOAuthCallbackError maps known codes and never leaks raw internal errors", () => {
    expect(formatOAuthCallbackError("access_denied")).toBe(
      "你已取消登录授权，请重新选择登录方式。",
    );
    expect(formatOAuthCallbackError("state_mismatch")).toBe(
      "登录状态已失效，请重新发起登录。",
    );
    const unknown = formatOAuthCallbackError(
      "internal_db_crash_secret_token",
      "SQLITE_ERROR: secret=abc123 at line 42",
    );
    expect(unknown).toBe("登录未完成，请重新尝试或联系管理员。");
    expect(unknown).not.toContain("secret");
    expect(unknown).not.toContain("SQLITE");
    expect(formatOAuthCallbackError(undefined, undefined)).toBeNull();
  });
});

describe("SignScreen recovery", () => {
  test("displays localized alert and error avatar state for /sign?error=access_denied", async () => {
    const { view } = renderSignScreen({
      initialPath: "/sign?error=access_denied&error_description=User+denied",
    });

    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe("你已取消登录授权，请重新选择登录方式。");
    expect(alert.textContent).not.toContain("User denied");

    const avatarStage = view.getByTestId("sign-avatar-stage");
    expect(avatarStage.getAttribute("data-sign-mood")).toBe("shake-error");
  });

  test("unlocks provider buttons on pageshow after clicking a sign-in provider", async () => {
    // Keep the OAuth sign-in request pending to simulate browser navigating away to IdP,
    // and settle it cleanly in finally so no dangling promise remains after the test.
    let releaseSignIn!: () => void;
    const pendingSignIn: typeof signInWith = () =>
      new Promise<void>((resolve) => {
        releaseSignIn = resolve;
      });

    try {
      const { view } = renderSignScreen({
        initialPath: "/sign",
        providers: ["google", "microsoft"],
        signIn: pendingSignIn,
      });

      const googleButton = (await view.findByRole("button", {
        name: /继续使用 Google/,
      })) as HTMLButtonElement;
      const msButton = view.getByRole("button", {
        name: /继续使用 Microsoft/,
      }) as HTMLButtonElement;

      fireEvent.click(googleButton);

      await waitFor(() => {
        expect(googleButton.disabled).toBe(true);
        expect(msButton.disabled).toBe(true);
        expect(googleButton.textContent).toContain("正在打开 Google");
      });

      // Simulate bfcache restore via browser Back
      act(() => {
        window.dispatchEvent(new Event("pageshow"));
      });

      await waitFor(() => {
        expect(googleButton.disabled).toBe(false);
        expect(msButton.disabled).toBe(false);
        expect(googleButton.textContent).toContain("继续使用 Google");
      });
    } finally {
      releaseSignIn?.();
    }
  });

  test("renders admin configuration guidance and working retry button when providers are empty", async () => {
    let capabilityCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/capabilities")) {
        capabilityCalls += 1;
        return new Response(JSON.stringify({ authProviders: ["google"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { view } = renderSignScreen({
      initialPath: "/sign",
      providers: [],
    });

    const emptyBox = await view.findByTestId("sign-no-providers");
    expect(emptyBox.textContent).toContain("管理员");

    const retryButton = view.getByTestId("sign-retry-providers");
    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(capabilityCalls).toBe(1);
    });
    expect(
      await view.findByRole("button", { name: /继续使用 Google/ }),
    ).toBeTruthy();
  });
});
