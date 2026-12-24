import { createAuthClient } from "better-auth/react";
import { type MessageKey, t } from "@/lib/i18n";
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
