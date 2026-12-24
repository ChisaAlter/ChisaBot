import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { MotionConfig, motion, useReducedMotion } from "motion/react";
import { type CSSProperties, type FormEvent, useRef, useState } from "react";
import AgentOrb from "@/components/agents/orb/agent-orb";
import { ShapeAvatar } from "@/components/agents/shape-avatar";
import { ProviderLogo } from "@/components/auth/provider-logo";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  useDocumentEvent,
  useExternalConnection,
  useWindowEvent,
} from "@/hooks";
import {
  createStaggeredGazeScheduler,
  deriveSignAvatarMood,
  type SignAvatarMood,
  type SignFormAvatarInput,
} from "@/lib/agents/avatar-expressions";
import {
  formatOAuthCallbackError,
  providerName,
  requestPasswordReset,
  signInWith,
  signInWithPassword,
  signUpWithPassword,
  verifyBackupCode,
  verifyTotpCode,
} from "@/lib/auth/client";
import {
  type AuthProviderId,
  authProvidersQueryOptions,
  currentUserQueryOptions,
  type LocalAuthOptions,
} from "@/lib/auth/queries";
import { appConfig } from "@/lib/generated/application-config";
import { type MessageKey, useT } from "@/lib/i18n";
import { EASE_OUT } from "@/lib/motion";
import { pageHeadKey } from "@/lib/page-title";
import { passwordStrengthProblem } from "../../../shared/password-policy";

const ENTRANCE_SECONDS = 0.4;
const ENTRANCE_STAGGER_SECONDS = 0.08;
const ENTRANCE_OFFSET_Y = 12;

export type SignRouteSearch = {
  error?: string;
  error_description?: string;
  mode?: "signup" | "forgot";
  verified?: string;
};

export function parseSignSearch(
  search: Record<string, unknown>,
): SignRouteSearch {
  const error =
    typeof search.error === "string" && search.error.trim()
      ? search.error.trim()
      : undefined;
  const errorDescription =
    typeof search.error_description === "string" &&
    search.error_description.trim()
      ? search.error_description.trim()
      : undefined;
  const mode =
    search.mode === "signup" || search.mode === "forgot"
      ? search.mode
      : undefined;
  const verified =
    typeof search.verified === "string" && search.verified.trim()
      ? search.verified.trim()
      : undefined;
  return {
    ...(error ? { error } : {}),
    ...(errorDescription ? { error_description: errorDescription } : {}),
    ...(mode ? { mode } : {}),
    ...(verified ? { verified } : {}),
  };
}

const LOCAL_AUTH_OFF: LocalAuthOptions = {
  enabled: false,
  signupEnabled: false,
  requireEmailVerification: false,
  passwordResetEnabled: false,
  smtpConfigured: false,
};

export const Route = createFileRoute("/sign")({
  head: () => pageHeadKey("page.sign"),
  validateSearch: parseSignSearch,
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    if (user) {
      throw redirect({ to: "/" });
    }
    // Loaded here so the screen paints with its buttons rather than painting empty and then
    // growing them, which reads as "no providers" for exactly as long as the request takes.
    await context.queryClient.ensureQueryData(authProvidersQueryOptions());
  },
  component: SignScreen,
});

/**
 * 登录页情感联动形象舞台：
 * - 单 rAF 错峰指针凝视，窗口失焦 / 页面隐藏 / 减少动态效果时自动暂停并归零；
 * - 实时联动登录态表情机：输入密码闭眼回避 (`cover-eyes`)、提交报错摇头 (`shake-error`)、登录成功眯眼笑 (`happy-squint`)。
 */
function SignAvatarStage({
  passwordFocused = false,
  passwordFilled = false,
  submitting = false,
  hasError = false,
  succeeded = false,
}: Omit<SignFormAvatarInput, "hasPointer">) {
  const t = useT();
  const prefersReducedMotion = useReducedMotion();
  const faceWrapRef = useRef<HTMLDivElement | null>(null);
  const [hasPointer, setHasPointer] = useState(false);
  const [gazeOffset, setGazeOffset] = useState({ x: 0, y: 0 });
  const schedulerRef = useRef<ReturnType<
    typeof createStaggeredGazeScheduler
  > | null>(null);

  const mood: SignAvatarMood = deriveSignAvatarMood({
    passwordFocused,
    passwordFilled,
    submitting,
    hasError,
    succeeded,
    hasPointer: hasPointer && !prefersReducedMotion,
  });

  const gazeLocked =
    Boolean(prefersReducedMotion) ||
    mood === "cover-eyes" ||
    mood === "shake-error" ||
    mood === "happy-squint";
  const gazeLockedRef = useRef(gazeLocked);
  gazeLockedRef.current = gazeLocked;

  useExternalConnection(!prefersReducedMotion, () => {
    const element = faceWrapRef.current;
    if (!element) return;
    const scheduler = createStaggeredGazeScheduler({
      reach: 0.085,
      minCooldownMs: 60,
      maxCooldownMs: 180,
      adapter: {
        isReducedMotion: () => Boolean(prefersReducedMotion),
      },
    });
    schedulerRef.current = scheduler;
    const unregister = scheduler.register({
      element,
      isLocked: () => gazeLockedRef.current,
      apply: (offset) => setGazeOffset(offset),
    });
    return () => {
      unregister();
      scheduler.dispose();
      schedulerRef.current = null;
      setGazeOffset({ x: 0, y: 0 });
    };
  });

  useWindowEvent("pointermove", (event) => {
    if (prefersReducedMotion) return;
    if (!hasPointer) setHasPointer(true);
    schedulerRef.current?.updatePointer({
      x: event.clientX,
      y: event.clientY,
    });
  });

  useWindowEvent("blur", () => {
    schedulerRef.current?.setPaused(true);
  });

  useWindowEvent("focus", () => {
    schedulerRef.current?.setPaused(false);
  });

  useDocumentEvent("visibilitychange", () => {
    schedulerRef.current?.setPaused(document.visibilityState === "hidden");
  });

  useDocumentEvent("pointerleave", () => {
    setHasPointer(false);
    schedulerRef.current?.updatePointer(null);
  });

  const orbState = hasError ? "error" : submitting ? "thinking" : "idle";

  return (
    <div
      aria-label={t(`sign.avatar.${mood}` as MessageKey)}
      className="sign-avatar-stage relative flex items-center justify-center"
      data-sign-mood={mood}
      data-testid="sign-avatar-stage"
      ref={faceWrapRef}
      role="img"
      style={
        {
          "--sign-gaze-x": `${gazeLocked ? 0 : gazeOffset.x}px`,
          "--sign-gaze-y": `${gazeLocked ? 0 : gazeOffset.y}px`,
        } as CSSProperties
      }
    >
      <AgentOrb active={submitting} size="64px" state={orbState} />
      <span aria-hidden className="sign-avatar-overlay">
        <ShapeAvatar
          color="violet"
          expression={mood}
          mood={
            mood === "happy-squint"
              ? "done"
              : mood === "submitting"
                ? "working"
                : "idle"
          }
          shape="round"
          size={40}
          working={mood === "submitting"}
        />
      </span>
    </div>
  );
}

function SignScreen({
  signIn = signInWith,
  signInPassword = signInWithPassword,
  signUpPassword = signUpWithPassword,
  requestReset = requestPasswordReset,
  verifyTotp = verifyTotpCode,
  verifyBackup = verifyBackupCode,
}: {
  signIn?: typeof signInWith;
  signInPassword?: typeof signInWithPassword;
  signUpPassword?: typeof signUpWithPassword;
  requestReset?: typeof requestPasswordReset;
  verifyTotp?: typeof verifyTotpCode;
  verifyBackup?: typeof verifyBackupCode;
} = {}) {
  const t = useT();
  const search = Route.useSearch();
  const callbackErrorKey = `${search.error ?? ""}:${search.error_description ?? ""}`;
  const callbackError = formatOAuthCallbackError(
    search.error,
    search.error_description,
  );
  // Which provider is being opened, rather than whether one is: with three buttons, a single
  // boolean would put "Opening…" on all of them.
  const [opening, setOpening] = useState<AuthProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissedCallbackKey, setDismissedCallbackKey] = useState<
    string | null
  >(null);
  const [succeeded, setSucceeded] = useState(false);
  const {
    data: options,
    isFetching: isRefetchingProviders,
    refetch: refetchProviders,
  } = useQuery(authProvidersQueryOptions());
  const providers = options?.providers ?? [];
  const localAuth = options?.localAuth ?? LOCAL_AUTH_OFF;
  const [localMode, setLocalMode] = useState<"signin" | "signup" | "forgot">(
    search.mode ?? "signin",
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [remember, setRemember] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(
    search.verified === "1" ? "邮箱已验证，请登录。" : null,
  );
  const [needsTotp, setNeedsTotp] = useState(false);
  const [totpCode, setTotpCode] = useState("");

  // Returning from an external IdP via browser Back can restore this page from bfcache with
  // `opening` still set; clearing it on pageshow immediately unlocks all provider buttons.
  useWindowEvent("pageshow", () => {
    setOpening(null);
  });

  const activeError =
    error ?? (dismissedCallbackKey === callbackErrorKey ? null : callbackError);
  const passwordProblem =
    localMode === "signup" && password
      ? passwordStrengthProblem(password)
      : null;

  function switchLocalMode(mode: "signin" | "signup" | "forgot") {
    setLocalMode(mode);
    setLocalError(null);
    setLocalNotice(null);
    setNeedsTotp(false);
    setTotpCode("");
  }

  async function handleLocalSignIn(event: FormEvent) {
    event.preventDefault();
    if (localBusy) return;
    setLocalError(null);
    setLocalNotice(null);
    setLocalBusy(true);
    try {
      const result = await signInPassword(email.trim(), password, remember);
      if (result?.twoFactorRedirect) {
        setNeedsTotp(true);
        setPassword("");
        setLocalBusy(false);
        return;
      }
      setSucceeded(true);
      window.location.assign("/");
    } catch (caughtError) {
      setLocalError(
        caughtError instanceof Error
          ? caughtError.message
          : "登录失败，请重试。",
      );
      setLocalBusy(false);
    }
  }

  async function handleTotpVerify(event: FormEvent) {
    event.preventDefault();
    const code = totpCode.trim();
    if (!code || localBusy) return;
    setLocalError(null);
    setLocalBusy(true);
    try {
      if (/^\d{6}$/.test(code)) await verifyTotp(code);
      else await verifyBackup(code);
      setSucceeded(true);
      window.location.assign("/");
    } catch (caughtError) {
      setLocalError(
        caughtError instanceof Error
          ? caughtError.message
          : "验证码校验失败，请重试。",
      );
      setLocalBusy(false);
    }
  }

  async function handleLocalSignUp(event: FormEvent) {
    event.preventDefault();
    if (localBusy) return;
    const problem = passwordStrengthProblem(password);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setLocalNotice(null);
    setLocalBusy(true);
    try {
      await signUpPassword({
        email: email.trim(),
        password,
        name: name.trim() || email.trim().split("@")[0] || "用户",
      });
      if (localAuth.requireEmailVerification) {
        setLocalMode("signin");
        setPassword("");
        setLocalNotice("验证邮件已发送，请查收并完成验证后再登录。");
        setLocalBusy(false);
        return;
      }
      setSucceeded(true);
      window.location.assign("/");
    } catch (caughtError) {
      setLocalError(
        caughtError instanceof Error
          ? caughtError.message
          : "注册失败，请重试。",
      );
      setLocalBusy(false);
    }
  }

  async function handleForgotPassword(event: FormEvent) {
    event.preventDefault();
    if (localBusy) return;
    setLocalError(null);
    setLocalNotice(null);
    setLocalBusy(true);
    try {
      await requestReset(email.trim());
      setLocalNotice(
        localAuth.smtpConfigured
          ? "如果该邮箱已注册，我们已发送重置链接，请查收邮件。"
          : "如果该邮箱已注册，重置链接已生成。当前部署未配置邮件服务，请联系管理员获取重置链接。",
      );
      setLocalBusy(false);
    } catch (caughtError) {
      setLocalError(
        caughtError instanceof Error
          ? caughtError.message
          : "发送重置链接失败，请重试。",
      );
      setLocalBusy(false);
    }
  }

  async function handleSignIn(provider: AuthProviderId) {
    setError(null);
    setDismissedCallbackKey(callbackErrorKey);
    setSucceeded(false);
    setOpening(provider);

    try {
      await signIn(provider);
      setSucceeded(true);
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : t("sign.startFailed", { provider: providerName(provider) }),
      );
      setOpening(null);
    }
  }

  const providerButtons = (
    <div className="flex flex-col gap-2">
      {providers.map((provider) => (
        /*
         * Every provider gets the same button, and it is the light-themed outline one
         * rather than the app's filled primary. Google's guidelines require their button be
         * at least as prominent as any other sign-in option and specify its fill and
         * stroke, so making one provider the loud one would break that for the others. The
         * same size and weight throughout is also the honest presentation: a deployment
         * that configured three has three, and none of them is the recommended one.
         */
        <Button
          className="h-10 w-full justify-start gap-3 px-3 tracking-tight"
          disabled={opening !== null}
          key={provider}
          onClick={() => handleSignIn(provider)}
          size="lg"
          variant="outline"
        >
          <ProviderLogo provider={provider} />
          {/* Centred against the button, not against the space left of the mark. */}
          <span className="flex-1 text-center">
            {opening === provider
              ? t("sign.opening", { provider: providerName(provider) })
              : t("sign.continueWith", { provider: providerName(provider) })}
          </span>
          {/* Balances the mark so the label sits in the middle of the button. */}
          <span aria-hidden="true" className="size-[18px]" />
        </Button>
      ))}
    </div>
  );

  const localAuthForm = localAuth.enabled ? (
    <div className="flex flex-col gap-3" data-testid="sign-local-auth">
      {needsTotp ? (
        <form className="flex flex-col gap-3" onSubmit={handleTotpVerify}>
          <p className="text-center text-sm text-muted-foreground">
            {"请输入身份验证器中的 6 位验证码，或使用备份码。"}
          </p>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"验证码或备份码"}</span>
            <Input
              autoComplete="one-time-code"
              data-testid="local-totp-code"
              inputMode="text"
              onChange={(event) => setTotpCode(event.target.value)}
              placeholder="6 位验证码或备份码"
              value={totpCode}
            />
          </label>
          <Button
            data-testid="local-totp-submit"
            disabled={localBusy || !totpCode.trim()}
            type="submit"
          >
            {localBusy ? "正在验证…" : "验证并登录"}
          </Button>
          <button
            className="text-xs text-muted-foreground underline-offset-4 hover:underline"
            onClick={() => {
              setNeedsTotp(false);
              setLocalError(null);
            }}
            type="button"
          >
            {"返回重新登录"}
          </button>
        </form>
      ) : localMode === "signup" ? (
        <form className="flex flex-col gap-3" onSubmit={handleLocalSignUp}>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"称呼（可选）"}</span>
            <Input
              autoComplete="nickname"
              data-testid="local-name"
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              placeholder="机器人会这样称呼你"
              value={name}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"邮箱"}</span>
            <Input
              autoComplete="email"
              data-testid="local-email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              required
              type="email"
              value={email}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"密码"}</span>
            <Input
              autoComplete="new-password"
              data-testid="local-password"
              maxLength={128}
              minLength={8}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="至少 8 位，包含字母、数字或符号中的两类"
              required
              type="password"
              value={password}
            />
          </label>
          {passwordProblem ? (
            <p
              className="text-xs text-destructive"
              data-testid="local-password-hint"
            >
              {passwordProblem}
            </p>
          ) : null}
          <Button
            data-testid="local-signup-submit"
            disabled={localBusy || Boolean(passwordProblem)}
            type="submit"
          >
            {localBusy ? "正在注册…" : "注册并登录"}
          </Button>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <button
              className="underline-offset-4 hover:underline"
              data-testid="local-mode-signin"
              onClick={() => switchLocalMode("signin")}
              type="button"
            >
              {"已有账号？登录"}
            </button>
          </div>
        </form>
      ) : localMode === "forgot" ? (
        <form className="flex flex-col gap-3" onSubmit={handleForgotPassword}>
          <p className="text-center text-sm text-muted-foreground">
            {"输入注册邮箱，我们会发送一次性重置链接。"}
          </p>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"邮箱"}</span>
            <Input
              autoComplete="email"
              data-testid="local-email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              required
              type="email"
              value={email}
            />
          </label>
          <Button
            data-testid="local-forgot-submit"
            disabled={localBusy || !email.trim()}
            type="submit"
          >
            {localBusy ? "正在发送…" : "发送重置链接"}
          </Button>
          <button
            className="text-xs text-muted-foreground underline-offset-4 hover:underline"
            data-testid="local-mode-signin"
            onClick={() => switchLocalMode("signin")}
            type="button"
          >
            {"返回登录"}
          </button>
        </form>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={handleLocalSignIn}>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"邮箱"}</span>
            <Input
              autoComplete="email"
              data-testid="local-email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              required
              type="email"
              value={email}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span>{"密码"}</span>
            <Input
              autoComplete="current-password"
              data-testid="local-password"
              maxLength={128}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="请输入密码"
              required
              type="password"
              value={password}
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              checked={remember}
              data-testid="local-remember"
              onChange={(event) => setRemember(event.target.checked)}
              type="checkbox"
            />
            <span>{"记住登录"}</span>
          </label>
          <Button
            data-testid="local-submit"
            disabled={localBusy || !email.trim() || !password}
            type="submit"
          >
            {localBusy ? "正在登录…" : "登录"}
          </Button>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            {localAuth.signupEnabled ? (
              <button
                className="underline-offset-4 hover:underline"
                data-testid="local-mode-signup"
                onClick={() => switchLocalMode("signup")}
                type="button"
              >
                {"注册账号"}
              </button>
            ) : (
              <span />
            )}
            {localAuth.passwordResetEnabled ? (
              <button
                className="underline-offset-4 hover:underline"
                data-testid="local-mode-forgot"
                onClick={() => switchLocalMode("forgot")}
                type="button"
              >
                {"忘记密码？"}
              </button>
            ) : null}
          </div>
        </form>
      )}
    </div>
  ) : null;

  const prefersReducedMotion = useReducedMotion();
  const hidden = {
    opacity: 0,
    ...(prefersReducedMotion ? {} : { y: ENTRANCE_OFFSET_Y }),
  };
  const shown = {
    opacity: 1,
    ...(prefersReducedMotion ? {} : { y: 0 }),
  };

  return (
    // Template F (DESIGN.md §12): no shell, one centred L1 glass card on the sky.
    <MotionConfig reducedMotion="user">
      <SkipToMainLink />
      <main
        className="entry-screen flex min-h-dvh w-full flex-col items-center justify-center p-4 outline-none"
        id={MAIN_CONTENT_ID}
        tabIndex={-1}
      >
        <motion.div
          animate="shown"
          className="auth-card flex w-full max-w-[420px] flex-col items-center px-5 py-8 sm:px-8 sm:py-10"
          data-surface="elevated"
          initial="hidden"
          variants={{
            hidden: {},
            shown: {
              transition: { staggerChildren: ENTRANCE_STAGGER_SECONDS },
            },
          }}
        >
          <motion.div
            className="flex items-center justify-center"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            <SignAvatarStage
              hasError={Boolean(activeError)}
              submitting={opening !== null}
              succeeded={succeeded}
            />
          </motion.div>
          <motion.h1
            className="mt-6 text-center font-semibold text-2xl tracking-tight"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            {t("sign.title", { product: appConfig.brand.productName })}
          </motion.h1>
          <motion.div
            className="mt-8 w-full"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            {localAuthForm}
            {localAuth.enabled && providers.length > 0 ? (
              <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                <span>{"或使用第三方账号"}</span>
                <span className="h-px flex-1 bg-border" />
              </div>
            ) : null}
            {providers.length > 0 ? (
              providerButtons
            ) : !localAuth.enabled ? (
              <div
                className="flex flex-col items-center gap-3 rounded-xl border border-border/70 bg-muted/40 px-4 py-4 text-center"
                data-testid="sign-no-providers"
              >
                <p className="font-medium text-sm text-foreground">
                  {t("sign.noProvidersTitle")}
                </p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t("sign.noProvidersBody")}
                </p>
                <Button
                  className="mt-1"
                  data-testid="sign-retry-providers"
                  disabled={isRefetchingProviders}
                  onClick={() => void refetchProviders()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {isRefetchingProviders ? t("sign.checking") : t("sign.retryProviders")}
                </Button>
              </div>
            ) : null}
            {activeError ? (
              <p
                className="mt-3 break-words [overflow-wrap:anywhere] rounded-lg bg-destructive/10 px-3 py-2 text-center text-sm text-destructive"
                data-testid="sign-error-alert"
                role="alert"
              >
                {activeError}
              </p>
            ) : null}
            {localError ? (
              <p
                className="mt-3 break-words [overflow-wrap:anywhere] rounded-lg bg-destructive/10 px-3 py-2 text-center text-sm text-destructive"
                data-testid="sign-local-error"
                role="alert"
              >
                {localError}
              </p>
            ) : null}
            {localNotice ? (
              <p
                className="mt-3 break-words [overflow-wrap:anywhere] rounded-lg bg-muted/60 px-3 py-2 text-center text-sm text-muted-foreground"
                data-testid="sign-local-notice"
                role="status"
              >
                {localNotice}
              </p>
            ) : null}
          </motion.div>
        </motion.div>
      </main>
    </MotionConfig>
  );
}
