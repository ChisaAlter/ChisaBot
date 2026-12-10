import { createAuthClient } from "better-auth/react";
import type { AuthProviderId } from "./queries";

export const authClient = createAuthClient();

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
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: "你已取消登录授权，请重新选择登录方式。",
  user_cancelled: "你已取消登录授权，请重新选择登录方式。",
  cancelled: "你已取消登录授权，请重新选择登录方式。",
  state_mismatch: "登录状态已失效，请重新发起登录。",
  invalid_state: "登录状态已失效，请重新发起登录。",
  please_restart_the_process: "登录状态已失效，请重新发起登录。",
  oauth_account_not_linked:
    "该账号尚未与当前工作区关联，请联系管理员或改用其他登录方式。",
  account_not_linked:
    "该账号尚未与当前工作区关联，请联系管理员或改用其他登录方式。",
  "email_doesn't_match":
    "该账号邮箱与当前工作区记录不匹配，请联系管理员或改用其他登录方式。",
  signup_disabled: "当前工作区未开放自助注册，请联系管理员开通账号。",
  unable_to_create_user: "无法创建登录账号，请联系管理员确认账号权限。",
  email_not_verified: "该账号邮箱尚未完成验证，请先验证后再登录。",
  invalid_code: "登录凭据已过期或无效，请重新发起登录。",
  oauth_code_missing: "登录回调缺少授权码，请重新发起登录。",
  unable_to_get_user_info: "暂时无法读取身份提供方的账号信息，请稍后重试。",
  temporarily_unavailable: "身份验证服务暂时不可用，请稍后重试。",
  server_error: "身份验证服务暂时不可用，请稍后重试。",
  configuration_error:
    "登录服务配置异常，请联系管理员检查 OAuth 回调与密钥设置。",
  invalid_client: "登录服务配置异常，请联系管理员检查 OAuth 回调与密钥设置。",
  unauthorized_client:
    "登录服务配置异常，请联系管理员检查 OAuth 回调与密钥设置。",
  redirect_uri_mismatch:
    "登录回调地址配置不匹配，请联系管理员检查 OAuth 回调设置。",
};

const OAUTH_GENERIC_ERROR_MESSAGE = "登录未完成，请重新尝试或联系管理员。";

/**
 * Map OAuth callback query parameters (`error`, `error_description`) to safe,
 * plain Chinese user copy without exposing raw exception details or secrets.
 */
export function formatOAuthCallbackError(
  error?: string,
  errorDescription?: string,
): string | null {
  const normalizedCode = error?.trim().toLowerCase() ?? "";
  if (normalizedCode) {
    return (
      OAUTH_ERROR_MESSAGES[normalizedCode] ?? OAUTH_GENERIC_ERROR_MESSAGE
    );
  }
  if (errorDescription?.trim()) {
    return OAUTH_GENERIC_ERROR_MESSAGE;
  }
  return null;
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
      result.error.message || `无法启动 ${providerName(provider)} 登录。`,
    );
  }
}
