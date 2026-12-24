import { twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { type MessageKey, t } from "@/lib/i18n";
import type { AuthProviderId } from "./queries";

export const authClient = createAuthClient({
  plugins: [twoFactorClient()],
});

/** What each provider is called on the button, since none of them are called by their id. */
const PROVIDER_NAMES: Record<AuthProviderId, string> = {
  google: "Google",
  microsoft: "Microsoft",
  okta: "Okta",
};

export function providerName(provider: AuthProviderId): string {
  return PROVIDER_NAMES[provider];
}

/** What a sign-in attempt came back with, which is either nothing or a reason. */
type SocialResult = { error?: { message?: string } | null };

/**
 * Start sign-in with one provider.
 *
 * One call for all three, including Okta. Okta is served by the generic OAuth plugin rather than as
 * a named provider, but the plugin registers under a provider id like any other, so the browser does
 * not need to know which kind it is asking for. Keeping that distinction on the server is the point:
 * a deployment can gain a provider without the app being rebuilt.
 *
 * `start` is injectable because Better Auth's client is a proxy, so a test cannot replace the method
 * on it. Named so it cannot shadow anything it defaults to.
 */
const OAUTH_ERROR_KEYS: Record<string, MessageKey> = {
  access_denied: "sign.oauth.access_denied",
  user_cancelled: "sign.oauth.user_cancelled",
  cancelled: "sign.oauth.cancelled",
  state_mismatch: "sign.oauth.state_mismatch",
  invalid_state: "sign.oauth.invalid_state",
  please_restart_the_process: "sign.oauth.please_restart_the_process",
  oauth_account_not_linked: "sign.oauth.oauth_account_not_linked",
  account_not_linked: "sign.oauth.account_not_linked",
  "email_doesn't_match": "sign.oauth.email_does_not_match",
  signup_disabled: "sign.oauth.signup_disabled",
  unable_to_create_user: "sign.oauth.unable_to_create_user",
  email_not_verified: "sign.oauth.email_not_verified",
  invalid_code: "sign.oauth.invalid_code",
  oauth_code_missing: "sign.oauth.oauth_code_missing",
  unable_to_get_user_info: "sign.oauth.unable_to_get_user_info",
  temporarily_unavailable: "sign.oauth.temporarily_unavailable",
  server_error: "sign.oauth.server_error",
  configuration_error: "sign.oauth.configuration_error",
  invalid_client: "sign.oauth.invalid_client",
  unauthorized_client: "sign.oauth.unauthorized_client",
  redirect_uri_mismatch: "sign.oauth.redirect_uri_mismatch",
};

/**
 * Map OAuth callback query parameters (`error`, `error_description`) to safe,
 * plain user copy without exposing raw exception details or secrets.
 */
export function formatOAuthCallbackError(
  error?: string,
  errorDescription?: string,
): string | null {
  const normalizedCode = error?.trim().toLowerCase() ?? "";
  if (normalizedCode) {
    return t(OAUTH_ERROR_KEYS[normalizedCode] ?? "sign.oauth.generic");
  }
  if (errorDescription?.trim()) {
    return t("sign.oauth.generic");
  }
  return null;
}

const LOCAL_AUTH_ERROR_MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不正确，请重试。",
  USER_ALREADY_EXISTS: "该邮箱已注册，请直接登录或重置密码。",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "该邮箱已注册，请直接登录或重置密码。",
  PASSWORD_TOO_SHORT: "密码至少 8 位。",
  PASSWORD_TOO_LONG: "密码不能超过 128 位。",
  EMAIL_NOT_VERIFIED: "邮箱尚未验证，请先查收验证邮件。",
  INVALID_TOKEN: "链接已失效，请重新获取。",
  INVALID_CODE: "验证码不正确，请重试。",
  INVALID_BACKUP_CODE: "备份码不正确或已使用。",
  INVALID_TWO_FACTOR_COOKIE: "两步验证已过期，请重新登录。",
  ACCOUNT_TEMPORARILY_LOCKED: "尝试次数过多，请稍后再试。",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "尝试次数过多，请稍后再试。",
  TOTP_NOT_ENABLED: "尚未启用两步验证。",
  TOTP_ALREADY_ENABLED: "两步验证已启用。",
  INVALID_PASSWORD: "当前密码不正确。",
  SIGNUP_DISABLED: "当前部署未开放自助注册。",
  RESET_PASSWORD_DISABLED: "当前部署未启用密码重置。",
};

function localAuthError(error: unknown, fallback: string): Error {
  const detail = error as { message?: string; code?: string } | null;
  const mapped = detail?.code
    ? LOCAL_AUTH_ERROR_MESSAGES[detail.code]
    : undefined;
  return new Error(mapped ?? detail?.message ?? fallback);
}

type AuthCallResult<T> = {
  data?: T | null;
  error?: { message?: string; code?: string } | null;
};

function unwrapAuthResult<T>(
  result: AuthCallResult<T>,
  fallback: string,
): T | null {
  if (result.error) throw localAuthError(result.error, fallback);
  return result.data ?? null;
}

export async function signInWithPassword(
  email: string,
  password: string,
  rememberMe = false,
) {
  const result = (await authClient.signIn.email({
    email,
    password,
    rememberMe,
  })) as AuthCallResult<{
    twoFactorRedirect?: boolean;
    twoFactorMethods?: string[];
  }>;
  return unwrapAuthResult(result, "登录失败，请重试。");
}

export async function signUpWithPassword(input: {
  email: string;
  password: string;
  name: string;
}) {
  const result = (await authClient.signUp.email(input)) as AuthCallResult<{
    user?: { emailVerified?: boolean };
  }>;
  return unwrapAuthResult(result, "注册失败，请重试。");
}

export async function requestPasswordReset(email: string) {
  const result = (await authClient.requestPasswordReset({
    email,
    redirectTo: `${window.location.origin}/reset-password`,
  })) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "发送重置链接失败，请重试。");
}

export async function resetPasswordWithToken(
  token: string,
  newPassword: string,
) {
  const result = (await authClient.resetPassword({
    newPassword,
    token,
  })) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "重置密码失败，请重试。");
}

export async function verifyEmailWithToken(token: string) {
  const result = (await authClient.verifyEmail({
    query: { token },
  })) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "邮箱验证失败，请重试。");
}

export async function enableTwoFactor(password?: string) {
  const result = (await authClient.twoFactor.enable(
    password ? { password } : {},
  )) as AuthCallResult<{ totpURI?: string; backupCodes?: string[] }>;
  return unwrapAuthResult(result, "启用两步验证失败，请重试。");
}

export async function verifyTotpCode(code: string) {
  const result = (await authClient.twoFactor.verifyTotp({
    code,
  })) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "验证码校验失败，请重试。");
}

export async function verifyBackupCode(code: string) {
  const result = (await authClient.twoFactor.verifyBackupCode({
    code,
  })) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "备份码校验失败，请重试。");
}

export async function disableTwoFactor(password?: string) {
  const result = (await authClient.twoFactor.disable(
    password ? { password } : {},
  )) as AuthCallResult<{ status?: boolean }>;
  return unwrapAuthResult(result, "关闭两步验证失败，请重试。");
}

export async function regenerateBackupCodes(password?: string) {
  const result = (await authClient.twoFactor.generateBackupCodes(
    password ? { password } : {},
  )) as AuthCallResult<{ backupCodes?: string[] }>;
  return unwrapAuthResult(result, "生成备份码失败，请重试。");
}

export async function signInWith(
  provider: AuthProviderId,
  start: (input: {
    provider: string;
    callbackURL: string;
    errorCallbackURL: string;
  }) => Promise<SocialResult> = (input) =>
    authClient.signIn.social(input as never) as Promise<SocialResult>,
) {
  const result = await start({
    provider,
    callbackURL: window.location.origin,
    errorCallbackURL: `${window.location.origin}/sign`,
  });

  if (result.error) {
    // Naming the provider matters more with three buttons than it did with one: "Could not start
    // sign-in" leaves somebody looking at three of them with no idea which one refused.
    throw new Error(
      result.error.message ||
        t("sign.startFailed", { provider: providerName(provider) }),
    );
  }
}
