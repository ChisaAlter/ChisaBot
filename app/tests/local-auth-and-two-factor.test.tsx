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
import { TwoFactorSection } from "@/components/settings/two-factor-section";
import { ConfirmHost } from "@/components/ui/confirm";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import type {
  requestPasswordReset,
  signInWithPassword,
  signUpWithPassword,
  verifyBackupCode,
  verifyTotpCode,
} from "@/lib/auth/client";
import { authKeys } from "@/lib/auth/keys";
import type { LocalAuthOptions } from "@/lib/auth/queries";
import { parseSignSearch } from "@/routes/sign";

let SignScreen: ComponentType<{
  signInPassword?: typeof signInWithPassword;
  signUpPassword?: typeof signUpWithPassword;
  requestReset?: typeof requestPasswordReset;
  verifyTotp?: typeof verifyTotpCode;
  verifyBackup?: typeof verifyBackupCode;
}>;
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
  SignScreen = signMod.Route.options.component as typeof SignScreen;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ authProviders: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  cleanup();
  resetToastsForTest();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
  await act(async () => {});
});

afterAll(async () => {
  await act(async () => {});
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function renderSign({
  localAuth,
  initialPath = "/sign",
  signInPassword,
  signUpPassword,
  requestReset,
  verifyTotp,
  verifyBackup,
}: {
  localAuth: LocalAuthOptions;
  initialPath?: string;
  signInPassword?: typeof signInWithPassword;
  signUpPassword?: typeof signUpWithPassword;
  requestReset?: typeof requestPasswordReset;
  verifyTotp?: typeof verifyTotpCode;
  verifyBackup?: typeof verifyBackupCode;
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
  queryClient.setQueryData(authKeys.providers(), {
    providers: [],
    localAuth,
  });
  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <Outlet />
          <ConfirmHost />
          <Toaster />
        </QueryClientProvider>
      </ThemeProvider>
    ),
  });
  const signRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sign",
    validateSearch: parseSignSearch,
    component: () => (
      <SignScreen
        requestReset={requestReset}
        signInPassword={signInPassword}
        signUpPassword={signUpPassword}
        verifyBackup={verifyBackup}
        verifyTotp={verifyTotp}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([signRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  return render(<RouterProvider router={router} />);
}

const LOCAL_AUTH: LocalAuthOptions = {
  enabled: true,
  signupEnabled: true,
  requireEmailVerification: false,
  passwordResetEnabled: true,
  smtpConfigured: false,
};

describe("sign page local auth", () => {
  test("signs in with email/password and completes TOTP verification", async () => {
    const calls: Array<{ email: string; password: string }> = [];
    const totpCalls: string[] = [];
    const { findByTestId, findByText } = renderSign({
      localAuth: LOCAL_AUTH,
      signInPassword: async (email, password) => {
        calls.push({ email, password });
        return { twoFactorRedirect: true, twoFactorMethods: ["totp"] };
      },
      verifyTotp: async (code) => {
        totpCalls.push(code);
        throw new Error("验证码不正确，请重试。");
      },
    });
    fireEvent.change(await findByTestId("local-email"), {
      target: { value: "admin@example.com" },
    });
    fireEvent.change(await findByTestId("local-password"), {
      target: { value: "StrongPass1!" },
    });
    fireEvent.click(await findByTestId("local-submit"));
    await waitFor(() => {
      expect(calls).toEqual([
        { email: "admin@example.com", password: "StrongPass1!" },
      ]);
    });
    const totpInput = await findByTestId("local-totp-code");
    fireEvent.change(totpInput, { target: { value: "123456" } });
    fireEvent.click(await findByTestId("local-totp-submit"));
    await waitFor(() => {
      expect(totpCalls).toEqual(["123456"]);
    });
    expect(await findByText("验证码不正确，请重试。")).toBeTruthy();
  });

  test("signs up with password strength validation and shows verification notice", async () => {
    const signups: Array<{ email: string; password: string; name: string }> =
      [];
    const { findByTestId, findByText } = renderSign({
      localAuth: { ...LOCAL_AUTH, requireEmailVerification: true },
      signUpPassword: async (input) => {
        signups.push(input);
        return { user: { emailVerified: false } };
      },
    });
    fireEvent.click(await findByTestId("local-mode-signup"));
    fireEvent.change(await findByTestId("local-name"), {
      target: { value: "小明" },
    });
    fireEvent.change(await findByTestId("local-email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(await findByTestId("local-password"), {
      target: { value: "password" },
    });
    expect(await findByTestId("local-password-hint")).toBeTruthy();
    expect(
      (await findByTestId("local-signup-submit")).hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.change(await findByTestId("local-password"), {
      target: { value: "StrongPass9!" },
    });
    fireEvent.click(await findByTestId("local-signup-submit"));
    await waitFor(() => {
      expect(signups).toEqual([
        {
          email: "new@example.com",
          password: "StrongPass9!",
          name: "小明",
        },
      ]);
    });
    expect(
      await findByText("验证邮件已发送，请查收并完成验证后再登录。"),
    ).toBeTruthy();
  });

  test("requests a password reset link from the forgot password form", async () => {
    const emails: string[] = [];
    const { findByTestId, findByText } = renderSign({
      localAuth: LOCAL_AUTH,
      requestReset: async (email) => {
        emails.push(email);
        return { status: true };
      },
    });
    fireEvent.click(await findByTestId("local-mode-forgot"));
    fireEvent.change(await findByTestId("local-email"), {
      target: { value: "admin@example.com" },
    });
    fireEvent.click(await findByTestId("local-forgot-submit"));
    await waitFor(() => {
      expect(emails).toEqual(["admin@example.com"]);
    });
    expect(await findByText(/重置链接已生成/)).toBeTruthy();
  });
});

describe("TwoFactorSection settings UI", () => {
  test("enables TOTP, shows secret and backup codes, and confirms with a code", async () => {
    const enabledWith: Array<string | undefined> = [];
    const verifiedWith: string[] = [];
    let changed = 0;
    const { findByTestId, findByText } = render(
      <ThemeProvider>
        <TwoFactorSection
          enable={async (password) => {
            enabledWith.push(password);
            return {
              totpURI:
                "otpauth://totp/ChisaBot:admin%40example.com?secret=ABCDEFGHIJKLMNOP&issuer=ChisaBot",
              backupCodes: ["aaaaa-bbbbb", "ccccc-ddddd"],
            };
          }}
          enabled={false}
          onChanged={() => {
            changed += 1;
          }}
          verify={async (code) => {
            verifiedWith.push(code);
            return { status: true };
          }}
        />
        <Toaster />
      </ThemeProvider>,
    );
    fireEvent.change(await findByTestId("two-factor-password"), {
      target: { value: "StrongPass1!" },
    });
    fireEvent.click(await findByTestId("two-factor-enable"));
    await waitFor(() => {
      expect(enabledWith).toEqual(["StrongPass1!"]);
    });
    expect((await findByTestId("two-factor-secret")).textContent).toBe(
      "ABCDEFGHIJKLMNOP",
    );
    expect(
      (await findByTestId("two-factor-backup-codes")).textContent,
    ).toContain("aaaaa-bbbbb");
    fireEvent.change(await findByTestId("two-factor-code"), {
      target: { value: "123456" },
    });
    fireEvent.click(await findByTestId("two-factor-confirm"));
    await waitFor(() => {
      expect(verifiedWith).toEqual(["123456"]);
      expect(changed).toBe(1);
    });
    expect(await findByText("两步验证已启用。")).toBeTruthy();
  });

  test("regenerates backup codes and disables 2FA when enabled", async () => {
    const regeneratedWith: Array<string | undefined> = [];
    const disabledWith: Array<string | undefined> = [];
    let changed = 0;
    const { findByTestId, findByText, findAllByRole } = render(
      <ThemeProvider>
        <TwoFactorSection
          disable={async (password) => {
            disabledWith.push(password);
            return { status: true };
          }}
          enabled={true}
          onChanged={() => {
            changed += 1;
          }}
          regenerate={async (password) => {
            regeneratedWith.push(password);
            return { backupCodes: ["eeeee-fffff"] };
          }}
        />
        <ConfirmHost />
        <Toaster />
      </ThemeProvider>,
    );
    fireEvent.change(await findByTestId("two-factor-password"), {
      target: { value: "StrongPass1!" },
    });
    fireEvent.click(await findByTestId("two-factor-regenerate"));
    await waitFor(() => {
      expect(regeneratedWith).toEqual(["StrongPass1!"]);
    });
    expect(
      (await findByTestId("two-factor-new-backup-codes")).textContent,
    ).toContain("eeeee-fffff");

    fireEvent.change(await findByTestId("two-factor-password"), {
      target: { value: "StrongPass1!" },
    });
    fireEvent.click(await findByTestId("two-factor-disable"));
    const confirmButtons = await findAllByRole("button", {
      name: "关闭两步验证",
    });
    const confirmButton = confirmButtons[confirmButtons.length - 1];
    if (!confirmButton) throw new Error("confirm button missing");
    fireEvent.click(confirmButton);
    await waitFor(() => {
      expect(disabledWith).toEqual(["StrongPass1!"]);
      expect(changed).toBe(1);
    });
    expect(await findByText("两步验证已关闭。")).toBeTruthy();
  });
});
