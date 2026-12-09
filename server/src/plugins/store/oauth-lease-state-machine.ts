/**
 * Pure zero-I/O state-machine kernel for the three-phase OAuth lease and encrypted token cache.
 *
 * Used by `oauth-client-store.ts` at runtime and homomorphically verified in
 * `server/tests/formal-oauth-lease.test.ts` via BFS model checking and `fast-check`.
 */

/** Extra lease buffer beyond `TOKEN_TIMEOUT_MS` so a slow HTTP refresh never loses its lease before timing out. */
export const OAUTH_TOKEN_LEASE_BUFFER_MS = 5_000;

/** Timeout of `registerDynamicClient` (`server/src/plugins/oauth.ts`), plus buffer for registration lease TTL. */
export const OAUTH_CLIENT_REGISTRATION_TIMEOUT_MS = 15_000;
export const OAUTH_CLIENT_LEASE_BUFFER_MS = 5_000;

/** Skew margin subtracted from `accessTokenExpiresAt` before treating a cached token as stale. */
export const ACCESS_TOKEN_SKEW_MARGIN_MS = 30_000;

/** Conservative fallback access-token TTL (seconds) when a vendor omits `expires_in`. */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 300;

/** Upper cap (seconds) on cached access-token lifetime. */
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

/** Bounded jittered backoff parameters for cross-replica lease waiters. */
export const LEASE_POLL_INITIAL_MS = 40;
export const LEASE_POLL_MAX_MS = 250;

export function userTokenScopeKey(serverId: string, userId: string): string {
  return `user-token:${serverId}:${userId}`;
}

export function userTokenScopePrefix(serverId: string): string {
  return `user-token:${serverId}:`;
}

export function oauthClientScopeKey(serverId: string): string {
  return `oauth-client-${serverId}`;
}

export type OAuthLeaseRowSnapshot = {
  credentialId: string | null;
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
  hasEncryptedAccessToken: boolean;
  accessTokenExpiresAtMs: number | null;
};

export type TokenPhase1Decision =
  | { kind: "cached" }
  | { kind: "wait"; leaseExpiresAtMs: number }
  | { kind: "claim" };

export type TokenPhase3Decision =
  | "commit"
  | "reject_revoked"
  | "reject_reconnected"
  | "reject_lease_lost";

/**
 * Computes the cache expiry timestamp (ms) for a minted access token.
 * Returns `null` when `expiresInSeconds` is non-positive (token must not be cached).
 * Applies `DEFAULT_ACCESS_TOKEN_TTL_SECONDS` as a conservative fallback when omitted.
 */
export function computeAccessTokenExpiresAtMs(
  nowMs: number,
  expiresInSeconds: number | undefined,
): number | null {
  if (expiresInSeconds === undefined) {
    return nowMs + DEFAULT_ACCESS_TOKEN_TTL_SECONDS * 1_000;
  }
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
    return null;
  }
  const boundedSeconds = Math.min(
    expiresInSeconds,
    MAX_ACCESS_TOKEN_TTL_SECONDS,
  );
  return nowMs + Math.floor(boundedSeconds * 1_000);
}

/** Returns true when a cached encrypted access token belongs to `expectedCredentialId` and is safely unexpired. */
export function isCachedAccessTokenUsable(
  row: Readonly<OAuthLeaseRowSnapshot>,
  expectedCredentialId: string,
  nowMs: number,
  skewMarginMs: number = ACCESS_TOKEN_SKEW_MARGIN_MS,
): boolean {
  if (row.credentialId !== expectedCredentialId) return false;
  if (!row.hasEncryptedAccessToken) return false;
  if (row.accessTokenExpiresAtMs === null) return false;
  return row.accessTokenExpiresAtMs > nowMs + skewMarginMs;
}

/** Returns true when another replica holds an unexpired lease for the current scope (and credential, if specified). */
export function isLeaseActive(
  row: Readonly<OAuthLeaseRowSnapshot>,
  nowMs: number,
  expectedCredentialId?: string,
): boolean {
  if (
    expectedCredentialId !== undefined &&
    row.credentialId !== expectedCredentialId
  ) {
    return false;
  }
  return (
    row.leaseOwner !== null &&
    row.leaseExpiresAtMs !== null &&
    row.leaseExpiresAtMs > nowMs
  );
}

/** Pure Phase 1 decision for `connectionTokenFor` after verifying the live user credential. */
export function evaluateTokenPhase1(
  row: Readonly<OAuthLeaseRowSnapshot>,
  expectedCredentialId: string,
  nowMs: number,
  skewMarginMs: number = ACCESS_TOKEN_SKEW_MARGIN_MS,
): TokenPhase1Decision {
  if (
    isCachedAccessTokenUsable(row, expectedCredentialId, nowMs, skewMarginMs)
  ) {
    return { kind: "cached" };
  }
  if (
    isLeaseActive(row, nowMs, expectedCredentialId) &&
    row.leaseExpiresAtMs !== null
  ) {
    return { kind: "wait", leaseExpiresAtMs: row.leaseExpiresAtMs };
  }
  return { kind: "claim" };
}

/** Pure Phase 3 fencing decision before persisting rotated refresh token and cached access token. */
export function evaluateTokenPhase3Commit(input: {
  claimedOwner: string;
  claimedCredentialId: string;
  currentLeaseOwner: string | null;
  currentUserCredentialId: string | null;
  credentialExists: boolean;
  credentialRevoked: boolean;
}): TokenPhase3Decision {
  if (!input.credentialExists || input.credentialRevoked) {
    return "reject_revoked";
  }
  if (input.currentUserCredentialId !== input.claimedCredentialId) {
    return "reject_reconnected";
  }
  if (input.currentLeaseOwner !== input.claimedOwner) {
    return "reject_lease_lost";
  }
  return "commit";
}

/** Bounded jittered backoff delay (ms) for cross-replica lease waiters. */
export function computeBackoffDelayMs(input: {
  attempt: number;
  randomUnit: number;
  remainingMs: number;
  initialMs?: number;
  maxMs?: number;
}): number {
  const initialMs = Math.max(1, input.initialMs ?? LEASE_POLL_INITIAL_MS);
  const maxMs = Math.max(initialMs, input.maxMs ?? LEASE_POLL_MAX_MS);
  const safeAttempt = Math.max(0, Math.min(20, Math.floor(input.attempt)));
  const exp = Math.min(maxMs, Math.round(initialMs * 1.5 ** safeAttempt));
  const clampedRandom = Math.max(0, Math.min(1, input.randomUnit));
  // Full jitter within [0.5 * exp, exp] so waiters spread out without starving.
  const jittered = Math.max(1, Math.round(exp * (0.5 + 0.5 * clampedRandom)));
  if (!Number.isFinite(input.remainingMs) || input.remainingMs <= 0) {
    return Math.min(jittered, initialMs);
  }
  return Math.max(1, Math.min(jittered, Math.ceil(input.remainingMs)));
}
