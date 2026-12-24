/**
 * Current-user query key and row shape, split out of `queries.ts` so a caller that only needs the
 * already-loaded user (e.g. read its role) does not have to pull `queries.ts` — and with it
 * `login-redirect.ts → chat/md-cache` — into its chunk. `im.tsx` once imported the whole factory and
 * the added edge turned the settings chunk graph into a browser ↔ vendor-markdown import cycle
 * (chunkGuard, DESIGN.md §41.5).
 */

export type OnboardingStatus = {
  step: number;
  completedAt: string | null;
};

export type OrgRole = "owner" | "admin" | "member" | "viewer";

export type AuthenticatedUser = {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  role: "admin" | "user";
  organizationId?: string;
  orgRole?: OrgRole;
  permissions?: string[];
  /** 名称还没设置（空或仍是邮箱）：在工作区顶部展示非阻塞提示条。 */
  profileNeedsSetup?: boolean;
  /** 是否已启用 TOTP 两步验证（本地账号或 SSO 账号均可启用）。 */
  twoFactorEnabled?: boolean;
  /** Null means this deployment does not track onboarding, which reads as nothing to finish. */
  onboarding: OnboardingStatus | null;
};

/**
 * Derive a clean display name for UI surfaces: use the user's chosen display name when set,
 * otherwise fall back to the email prefix (before `@`) until the user personalizes their profile.
 */
export function displayNameOf(
  user: Pick<AuthenticatedUser, "name" | "email"> | null | undefined,
): string {
  if (!user) return "";
  const trimmedName = user.name?.trim() ?? "";
  const trimmedEmail = user.email?.trim() ?? "";
  if (
    trimmedName &&
    trimmedName.toLowerCase() !== trimmedEmail.toLowerCase()
  ) {
    return trimmedName;
  }
  if (trimmedEmail) {
    const atIndex = trimmedEmail.indexOf("@");
    const prefix =
      atIndex > 0 ? trimmedEmail.slice(0, atIndex).trim() : trimmedEmail;
    if (prefix) return prefix;
  }
  return trimmedName || trimmedEmail;
}

export const authKeys = {
  all: ["auth"] as const,
  currentUser: () => [...authKeys.all, "current-user"] as const,
  providers: () => [...authKeys.all, "providers"] as const,
};
