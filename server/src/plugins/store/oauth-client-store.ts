import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import {
  BlockedUrlError,
  guardedFetchResponse,
} from "../../../../shared/net/guarded-fetch";
import { checkPublicUrl } from "../../../../shared/net/ssrf";
import {
  type CredentialSecretReader,
  type CredentialStore,
  CredentialUnusableError,
  decryptCredentialForUse,
  decryptSecret,
  encryptSecret,
} from "../../credentials";
import type { Database } from "../../db/client";
import { withoutStatement } from "../../db/query-failure";
import {
  composioConnections,
  credentials as credentialRows,
  mcpOAuthLeases,
  mcpServers,
  mcpUserCredentials,
} from "../../db/schema";
import type { ServerAccess } from "../access";
import type { Decides, SchemeKind } from "../broker";
import type { CatalogueEntry } from "../catalogue";
import { McpServerError } from "../mcp";
import { registerDynamicClient } from "../oauth";
import type { PluginAuditStore } from "./audit-store";
import {
  ACCESS_TOKEN_SKEW_MARGIN_MS,
  computeAccessTokenExpiresAtMs,
  computeBackoffDelayMs,
  evaluateTokenPhase1,
  evaluateTokenPhase3Commit,
  isLeaseActive,
  LEASE_POLL_INITIAL_MS,
  LEASE_POLL_MAX_MS,
  OAUTH_CLIENT_LEASE_BUFFER_MS,
  OAUTH_CLIENT_REGISTRATION_TIMEOUT_MS,
  OAUTH_TOKEN_LEASE_BUFFER_MS,
  type OAuthLeaseRowSnapshot,
  oauthClientScopeKey,
  userTokenScopeKey,
  userTokenScopePrefix,
} from "./oauth-lease-state-machine";
import {
  type AccessToken,
  CLIENT_REREGISTRATION_BACKOFF_MS,
  CustomServerRefusedError,
  INVALID_CLIENT,
  iso,
  isUsableClient,
  type OAuthClient,
  PluginInvariantError,
  PluginRefusedError,
  type ResolvedServer,
  type StoredClient,
  TOKEN_TIMEOUT_MS,
  TokenRefusedError,
  type Transaction,
} from "./types";

/**
 * Exchanges a refresh token for a short-lived access token at the vendor's pinned token endpoint.
 * Never follows redirects (to prevent leaking client_secret/refresh_token) and never leaks raw vendor bodies.
 */
export async function exchangeRefreshTokenOverHttp(input: {
  tokenUrl: string;
  client: OAuthClient;
  refreshToken: string;
}): Promise<AccessToken> {
  const verdict = checkPublicUrl(input.tokenUrl);
  if (!verdict.ok) {
    throw new TokenRefusedError(
      `The vendor token URL is not a safe public address (${verdict.reason}).`,
      null,
    );
  }
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.client.clientId,
  });
  if (input.client.clientSecret) {
    params.set("client_secret", input.client.clientSecret);
  }

  let response: Response;
  try {
    response = await guardedFetchResponse(input.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      manualRedirect: true,
      maxBytes: 256 * 1024,
      timeoutMs: TOKEN_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof BlockedUrlError) {
      throw new TokenRefusedError(
        `The vendor token URL is not a safe public address (${withoutStatement(error)}).`,
        null,
      );
    }
    throw error;
  }

  if (!response.ok) {
    const refusal = (await response.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    const code =
      typeof refusal?.error === "string" ? refusal.error.slice(0, 64) : null;
    throw new TokenRefusedError(
      `The vendor would not renew this access (${response.status}).${code ? ` (${code})` : ""}`,
      code,
    );
  }

  const body = (await response.json().catch(() => null)) as {
    access_token?: unknown;
    expires_in?: unknown;
    refresh_token?: unknown;
  } | null;
  if (!body) {
    throw new McpServerError(
      "The vendor answered this renewal with something other than a token.",
    );
  }
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new McpServerError("The vendor renewed this access with no token.");
  }
  return {
    accessToken: body.access_token,
    expiresInSeconds:
      typeof body.expires_in === "number" ? body.expires_in : undefined,
    refreshToken:
      typeof body.refresh_token === "string" && body.refresh_token
        ? body.refresh_token
        : undefined,
  };
}

export type OAuthClientStoreDeps = {
  database: Database;
  audit: PluginAuditStore;
  credentials: CredentialSecretReader & CredentialStore;
  encryptionKey: string;
  redirectUri?: string;
  exchangeRefreshToken?: (input: {
    tokenUrl: string;
    client: OAuthClient;
    refreshToken: string;
  }) => Promise<AccessToken>;
  registerClient?: (input: {
    registrationUrl: string;
    redirectUri: string;
  }) => Promise<OAuthClient | null>;
  requireServer: (serverId: string) => Promise<ResolvedServer>;
  brokeredAppKind: (toolkit: string) => Promise<SchemeKind>;
  /** Injectable clock for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
  /** Override lease TTL for user-token refreshes (defaults to `TOKEN_TIMEOUT_MS + 5_000`). */
  tokenLeaseTtlMs?: number;
  /** Override lease TTL for dynamic client registration (defaults to `20_000`). */
  clientLeaseTtlMs?: number;
  /** Override skew margin subtracted from cached token expiry (defaults to `30_000`). */
  tokenSkewMarginMs?: number;
  /** Override initial cross-replica waiter backoff in ms. */
  pollInitialMs?: number;
  /** Override maximum cross-replica waiter backoff in ms. */
  pollMaxMs?: number;
};

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toLeaseSnapshot(
  row: {
    credentialId: string | null;
    leaseOwner: string | null;
    leaseExpiresAt: Date | null;
    encryptedAccessToken: string | null;
    accessTokenExpiresAt: Date | null;
  } | null,
): OAuthLeaseRowSnapshot {
  return {
    credentialId: row?.credentialId ?? null,
    leaseOwner: row?.leaseOwner ?? null,
    leaseExpiresAtMs: row?.leaseExpiresAt ? row.leaseExpiresAt.getTime() : null,
    hasEncryptedAccessToken: Boolean(row?.encryptedAccessToken),
    accessTokenExpiresAtMs: row?.accessTokenExpiresAt
      ? row.accessTokenExpiresAt.getTime()
      : null,
  };
}

/**
 * Manages OAuth dynamic client registration, per-user refresh-token storage/rotation,
 * credential kind validation, and per-call token resolution (`connectionTokenFor`).
 */
export function createOAuthClientStore(deps: OAuthClientStoreDeps) {
  const {
    database,
    audit,
    credentials,
    encryptionKey,
    redirectUri,
    requireServer,
    brokeredAppKind,
  } = deps;
  const exchangeRefreshToken =
    deps.exchangeRefreshToken ?? exchangeRefreshTokenOverHttp;
  const registerClient = deps.registerClient ?? registerDynamicClient;
  const now = deps.now ?? Date.now;
  const tokenLeaseTtlMs =
    deps.tokenLeaseTtlMs ?? TOKEN_TIMEOUT_MS + OAUTH_TOKEN_LEASE_BUFFER_MS;
  const clientLeaseTtlMs =
    deps.clientLeaseTtlMs ??
    OAUTH_CLIENT_REGISTRATION_TIMEOUT_MS + OAUTH_CLIENT_LEASE_BUFFER_MS;
  const tokenSkewMarginMs =
    deps.tokenSkewMarginMs ?? ACCESS_TOKEN_SKEW_MARGIN_MS;
  const pollInitialMs = deps.pollInitialMs ?? LEASE_POLL_INITIAL_MS;
  const pollMaxMs = deps.pollMaxMs ?? LEASE_POLL_MAX_MS;

  // Per-scope in-process serialisation chain so concurrent same-process callers coalesce cleanly.
  const exchangeChains = new Map<string, Promise<unknown>>();
  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = exchangeChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    exchangeChains.set(key, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (exchangeChains.get(key) === next) exchangeChains.delete(key);
      });
    return next;
  }

  async function lockLeaseRow(
    transaction: Transaction,
    scopeKey: string,
    initialCredentialId: string | null,
    nowDate: Date,
  ) {
    await transaction
      .insert(mcpOAuthLeases)
      .values({
        scopeKey,
        credentialId: initialCredentialId,
        updatedAt: nowDate,
      })
      .onConflictDoNothing({ target: mcpOAuthLeases.scopeKey });

    const [leaseRow] = await transaction
      .select({
        scopeKey: mcpOAuthLeases.scopeKey,
        credentialId: mcpOAuthLeases.credentialId,
        leaseOwner: mcpOAuthLeases.leaseOwner,
        leaseExpiresAt: mcpOAuthLeases.leaseExpiresAt,
        encryptedAccessToken: mcpOAuthLeases.encryptedAccessToken,
        accessTokenExpiresAt: mcpOAuthLeases.accessTokenExpiresAt,
      })
      .from(mcpOAuthLeases)
      .where(eq(mcpOAuthLeases.scopeKey, scopeKey))
      .for("update");

    return leaseRow ?? null;
  }

  async function releaseLeaseFenced(
    scopeKey: string,
    leaseOwner: string,
  ): Promise<void> {
    await database
      .update(mcpOAuthLeases)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: new Date(now()),
      })
      .where(
        and(
          eq(mcpOAuthLeases.scopeKey, scopeKey),
          eq(mcpOAuthLeases.leaseOwner, leaseOwner),
        ),
      )
      .catch(() => {});
  }

  async function clearServerOAuthLeases(
    serverId: string,
    executor: Pick<Database, "update"> | Pick<Transaction, "update"> = database,
  ): Promise<void> {
    const clientKey = oauthClientScopeKey(serverId);
    const tokenPrefix = userTokenScopePrefix(serverId);
    await executor
      .update(mcpOAuthLeases)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        encryptedAccessToken: null,
        accessTokenExpiresAt: null,
        updatedAt: new Date(now()),
      })
      .where(
        or(
          eq(mcpOAuthLeases.scopeKey, clientKey),
          sql`left(${mcpOAuthLeases.scopeKey}, ${tokenPrefix.length}) = ${tokenPrefix}`,
        ),
      );
  }

  async function secretFor(
    credentialId: string,
    onRevoked: string,
  ): Promise<string> {
    try {
      return await decryptCredentialForUse(
        encryptionKey,
        credentials,
        credentialId,
      );
    } catch (error) {
      if (error instanceof CredentialUnusableError) {
        throw new PluginRefusedError(onRevoked, null);
      }
      throw error;
    }
  }

  const oauthClientKey = (serverId: string) => ({
    kind: "mcp_oauth_client" as const,
    provider: serverId,
    keyId: oauthClientScopeKey(serverId),
  });

  async function heldOAuthClient(
    transaction: Transaction,
    serverId: string,
  ): Promise<OAuthClient | null> {
    const [server] = await transaction
      .select({ credentialId: mcpServers.credentialId })
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId))
      .limit(1);
    if (!server?.credentialId) return null;

    const [held] = await transaction
      .select({
        encryptedValue: credentialRows.encryptedValue,
        revokedAt: credentialRows.revokedAt,
      })
      .from(credentialRows)
      .where(eq(credentialRows.id, server.credentialId))
      .limit(1);
    if (!held || held.revokedAt) return null;

    try {
      const parsed: unknown = JSON.parse(
        await decryptSecret(encryptionKey, held.encryptedValue),
      );
      return isUsableClient(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function writeOAuthClient(
    input: { serverId: string; client: OAuthClient },
    transaction: Transaction,
  ): Promise<{ replaced: boolean }> {
    const key = oauthClientKey(input.serverId);
    const value = {
      ...key,
      metadata: { server: input.serverId, clientId: input.client.clientId },
      encryptedValue: await encryptSecret(
        encryptionKey,
        JSON.stringify(input.client),
      ),
    };

    const live = await credentials.findLiveByKey(key, transaction);
    const stored = live
      ? await credentials.rotate(
          { ...value, previousCredentialId: live.id },
          transaction,
        )
      : await credentials.create(value, transaction);

    await transaction
      .update(mcpServers)
      .set({ credentialId: stored.id, updatedAt: new Date() })
      .where(eq(mcpServers.id, input.serverId));

    return { replaced: live !== null };
  }

  async function persistOAuthClient(input: {
    serverId: string;
    client: OAuthClient;
    by: string;
  }): Promise<void> {
    const { entry } = await requireServer(input.serverId);
    if (entry?.auth.kind !== "user-oauth") {
      throw new CustomServerRefusedError(
        `${input.serverId} is not reached with an OAuth client.`,
      );
    }

    const { replaced } = await database.transaction(async (transaction) => {
      const scopeKey = oauthClientScopeKey(input.serverId);
      const nowDate = new Date(now());
      await lockLeaseRow(transaction, scopeKey, null, nowDate);
      const writeResult = await writeOAuthClient(
        { serverId: input.serverId, client: input.client },
        transaction,
      );
      if (writeResult.replaced) {
        await clearServerOAuthLeases(input.serverId, transaction);
      } else {
        await transaction
          .update(mcpOAuthLeases)
          .set({
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: nowDate,
          })
          .where(eq(mcpOAuthLeases.scopeKey, scopeKey));
      }
      return writeResult;
    });

    await audit.recordOAuthClientRegistered(input, replaced);
  }

  async function storedOAuthClient(
    serverId: string,
  ): Promise<OAuthClient | null> {
    const [row] = await database
      .select({ credentialId: mcpServers.credentialId })
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId))
      .limit(1);
    if (!row?.credentialId) return null;

    try {
      const parsed: unknown = JSON.parse(
        await decryptCredentialForUse(
          encryptionKey,
          credentials,
          row.credentialId,
        ),
      );
      return isUsableClient(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function refuseAndReplaceEvictedClient(input: {
    error: unknown;
    clientRegisteredAt: Date | null;
    registrationUrl: string | undefined;
    serverId: string;
    refusal: string;
  }): Promise<never> {
    const { error, registrationUrl, serverId } = input;
    const code = error instanceof TokenRefusedError ? error.code : null;
    if (code !== INVALID_CLIENT || !registrationUrl || !redirectUri) {
      throw error;
    }

    const registeredAt = input.clientRegisteredAt;
    if (
      registeredAt &&
      Date.now() - registeredAt.getTime() < CLIENT_REREGISTRATION_BACKOFF_MS
    ) {
      throw error;
    }

    const fresh = await registerClient({ registrationUrl, redirectUri });
    if (!fresh) throw error;

    await persistOAuthClient({ serverId, client: fresh, by: "deployment" });
    await clearServerOAuthLeases(serverId);
    throw new PluginRefusedError(input.refusal, null);
  }

  async function swapUserCredential(input: {
    serverId: string;
    userId: string;
    refreshToken: string;
    scope: string;
  }): Promise<{ replaced: boolean }> {
    const key = {
      kind: "mcp_user_token" as const,
      provider: input.serverId,
      keyId: input.userId,
    };
    const value = {
      ...key,
      metadata: { server: input.serverId, scope: input.scope },
      encryptedValue: await encryptSecret(encryptionKey, input.refreshToken),
    };

    return await database.transaction(async (transaction) => {
      const live = await credentials.findLiveByKey(key, transaction);
      const stored = live
        ? await credentials.rotate(
            { ...value, previousCredentialId: live.id },
            transaction,
          )
        : await credentials.create(value, transaction);

      const nowDate = new Date(now());
      await transaction
        .insert(mcpUserCredentials)
        .values({
          serverId: input.serverId,
          userId: input.userId,
          credentialId: stored.id,
          scope: input.scope,
        })
        .onConflictDoUpdate({
          target: [mcpUserCredentials.serverId, mcpUserCredentials.userId],
          set: {
            credentialId: stored.id,
            scope: input.scope,
            updatedAt: nowDate,
          },
        });

      const scopeKey = userTokenScopeKey(input.serverId, input.userId);
      await transaction
        .insert(mcpOAuthLeases)
        .values({
          scopeKey,
          credentialId: stored.id,
          leaseOwner: null,
          leaseExpiresAt: null,
          encryptedAccessToken: null,
          accessTokenExpiresAt: null,
          updatedAt: nowDate,
        })
        .onConflictDoUpdate({
          target: mcpOAuthLeases.scopeKey,
          set: {
            credentialId: stored.id,
            leaseOwner: null,
            leaseExpiresAt: null,
            encryptedAccessToken: null,
            accessTokenExpiresAt: null,
            updatedAt: nowDate,
          },
        });

      return { replaced: live !== null };
    });
  }

  /**
   * Resolves the outgoing token for a call based on `access.credential`.
   * Never falls back from per-person OAuth to a deployment credential; uses a
   * three-phase short-transaction Postgres lease and shared encrypted access-token cache
   * so outbound HTTP calls never hold database connections or locks.
   */
  async function connectionTokenFor(
    row: {
      id: string;
      title: string;
      credentialId: string | null;
    },
    entry: CatalogueEntry | null,
    actorId: string,
    access: ServerAccess,
  ): Promise<{ token?: string }> {
    if (access.credential === "brokered") {
      if (!actorId) {
        throw new PluginRefusedError(
          `${row.title} runs in the account of the person asking, and this run is not attributed to anybody.`,
          null,
        );
      }
      if (!access.toolkit) {
        throw new PluginInvariantError(
          `${row.id} resolves to a brokered credential with no Composio app in its url.`,
        );
      }
      if ((await brokeredAppKind(access.toolkit)) === "none") return {};

      type _NoAuthGateDecides = Decides<
        SchemeKind,
        {
          key: "demands a connection row, because a key app has an account to hold one";
          consent: "demands a connection row, because somebody consented and the row is that grant";
          none: "lets the call through with no row at all — there is no account, so there is nothing anybody could have granted";
          unreadable: "demands a connection row, which is the closed direction and the right one";
        }
      >;

      const [connected] = await database
        .select({ toolkit: composioConnections.toolkit })
        .from(composioConnections)
        .where(
          and(
            eq(composioConnections.toolkit, access.toolkit),
            eq(composioConnections.userId, actorId),
          ),
        )
        .limit(1);

      if (!connected) {
        throw new PluginRefusedError(
          `You have not connected your ${row.title} account. Connect it in Settings and ask again.`,
          null,
        );
      }
      return {};
    }

    if (access.credential !== "person-oauth") {
      const token = row.credentialId
        ? await secretFor(
            row.credentialId,
            `${row.id} needs a credential this deployment no longer holds. An administrator has to add it again.`,
          )
        : undefined;
      return { token };
    }

    if (entry?.auth.kind !== "user-oauth") {
      throw new PluginInvariantError(
        `${row.id} resolves to a per-person credential with no user-oauth catalogue entry.`,
      );
    }

    if (!actorId) {
      throw new PluginRefusedError(
        `${row.id} answers as the person asking, and this run is not attributed to anybody.`,
        null,
      );
    }

    const [held] = await database
      .select({ credentialId: mcpUserCredentials.credentialId })
      .from(mcpUserCredentials)
      .where(
        and(
          eq(mcpUserCredentials.serverId, row.id),
          eq(mcpUserCredentials.userId, actorId),
        ),
      )
      .limit(1);

    if (!held) {
      throw new PluginRefusedError(
        `You have not connected your ${entry.title} account. Connect it in Settings and ask again.`,
        null,
      );
    }

    const { tokenUrl } = entry.auth;
    const { title } = entry;
    const registrationUrl =
      entry.auth.clientRegistration === "dynamic"
        ? entry.auth.registrationUrl
        : undefined;

    const noClient = registrationUrl
      ? `${title} has no OAuth client for this deployment, so this cannot be called. Connect ${title} again in Settings: the deployment registers itself with the vendor when somebody connects.`
      : `${title} has no OAuth client registered for this deployment, so this cannot be called. An administrator has to add one.`;
    const unusableClient = registrationUrl
      ? `${title} has no usable OAuth client for this deployment. Connect ${title} again in Settings: the deployment registers itself with the vendor on the next connect.`
      : `${title} has no usable OAuth client for this deployment. An administrator has to add one again.`;
    const clientReplaced = `${title} no longer recognises this deployment's OAuth client, so this cannot be called. The deployment has registered itself again — connect ${title} again in Settings.`;

    if (!row.credentialId) {
      throw new PluginRefusedError(noClient, null);
    }

    async function currentClient(): Promise<StoredClient> {
      const [server] = await database
        .select({
          credentialId: mcpServers.credentialId,
          registeredAt: credentialRows.createdAt,
        })
        .from(mcpServers)
        .leftJoin(
          credentialRows,
          eq(credentialRows.id, mcpServers.credentialId),
        )
        .where(eq(mcpServers.id, row.id))
        .limit(1);
      if (!server?.credentialId) {
        throw new PluginRefusedError(noClient, null);
      }
      const decrypted = await secretFor(server.credentialId, unusableClient);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decrypted);
      } catch {
        // Never propagate JSON.parse error messages: they quote the decrypted secret.
        throw new PluginRefusedError(unusableClient, null);
      }
      if (!isUsableClient(parsed)) {
        throw new PluginRefusedError(unusableClient, null);
      }
      return { client: parsed, registeredAt: server.registeredAt };
    }

    return await serialized(`${row.id}:${actorId}`, async () => {
      const scopeKey = userTokenScopeKey(row.id, actorId);
      const stored = await currentClient();
      const waitDeadlineMs =
        now() + Math.max(tokenLeaseTtlMs * 2, TOKEN_TIMEOUT_MS + 10_000);
      let waitAttempt = 0;

      for (;;) {
        // Phase 1 (short transaction): verify live user credential, return cached token,
        // wait on an active cross-replica lease, or atomically claim the lease.
        const phase1 = await database.transaction(async (transaction) => {
          const [current] = await transaction
            .select({
              credentialId: mcpUserCredentials.credentialId,
              scope: mcpUserCredentials.scope,
            })
            .from(mcpUserCredentials)
            .where(
              and(
                eq(mcpUserCredentials.serverId, row.id),
                eq(mcpUserCredentials.userId, actorId),
              ),
            )
            .limit(1);

          if (!current) {
            throw new PluginRefusedError(
              `You have not connected your ${title} account. Connect it in Settings and ask again.`,
              null,
            );
          }

          const [cred] = await transaction
            .select({
              encryptedValue: credentialRows.encryptedValue,
              revokedAt: credentialRows.revokedAt,
            })
            .from(credentialRows)
            .where(eq(credentialRows.id, current.credentialId))
            .limit(1);

          if (!cred || cred.revokedAt) {
            await transaction
              .update(mcpOAuthLeases)
              .set({
                leaseOwner: null,
                leaseExpiresAt: null,
                encryptedAccessToken: null,
                accessTokenExpiresAt: null,
                updatedAt: new Date(now()),
              })
              .where(eq(mcpOAuthLeases.scopeKey, scopeKey));
            throw new PluginRefusedError(
              `Your ${title} access was withdrawn. Connect it again in Settings.`,
              null,
            );
          }

          const nowMs = now();
          const nowDate = new Date(nowMs);
          const leaseRow = await lockLeaseRow(
            transaction,
            scopeKey,
            current.credentialId,
            nowDate,
          );
          const decision = evaluateTokenPhase1(
            toLeaseSnapshot(leaseRow),
            current.credentialId,
            nowMs,
            tokenSkewMarginMs,
          );

          if (decision.kind === "cached" && leaseRow?.encryptedAccessToken) {
            return {
              kind: "cached" as const,
              encryptedAccessToken: leaseRow.encryptedAccessToken,
            };
          }

          if (decision.kind === "wait") {
            return {
              kind: "wait" as const,
              leaseExpiresAtMs: decision.leaseExpiresAtMs,
            };
          }

          const leaseOwner = crypto.randomUUID();
          const leaseExpiresAt = new Date(nowMs + tokenLeaseTtlMs);
          await transaction
            .update(mcpOAuthLeases)
            .set({
              credentialId: current.credentialId,
              leaseOwner,
              leaseExpiresAt,
              encryptedAccessToken: null,
              accessTokenExpiresAt: null,
              updatedAt: nowDate,
            })
            .where(eq(mcpOAuthLeases.scopeKey, scopeKey));

          return {
            kind: "claimed" as const,
            leaseOwner,
            credentialId: current.credentialId,
            encryptedRefreshToken: cred.encryptedValue,
          };
        });

        if (phase1.kind === "cached") {
          try {
            const accessToken = await decryptSecret(
              encryptionKey,
              phase1.encryptedAccessToken,
            );
            return { token: accessToken };
          } catch {
            // Corrupted cached ciphertext: clear cache entry and re-enter Phase 1 to refresh.
            await database
              .update(mcpOAuthLeases)
              .set({
                encryptedAccessToken: null,
                accessTokenExpiresAt: null,
                updatedAt: new Date(now()),
              })
              .where(eq(mcpOAuthLeases.scopeKey, scopeKey));
            continue;
          }
        }

        if (phase1.kind === "wait") {
          const remainingTotalMs = waitDeadlineMs - now();
          if (remainingTotalMs <= 0) {
            throw new McpServerError(
              `Timed out waiting for ${title} access renewal to complete.`,
            );
          }
          const delayMs = computeBackoffDelayMs({
            attempt: waitAttempt++,
            randomUnit: Math.random(),
            remainingMs: Math.min(
              remainingTotalMs,
              Math.max(1, phase1.leaseExpiresAtMs - now()),
            ),
            initialMs: pollInitialMs,
            maxMs: pollMaxMs,
          });
          await sleepMs(delayMs);
          continue;
        }

        // Phase 2 (no DB transaction or connection held): perform outbound HTTP refresh.
        let leaseReleased = false;
        try {
          const refreshToken = await decryptSecret(
            encryptionKey,
            phase1.encryptedRefreshToken,
          );

          const minted = await exchangeRefreshToken({
            tokenUrl,
            client: stored.client,
            refreshToken,
          });

          const encryptedRotatedRefreshToken =
            minted.refreshToken && minted.refreshToken !== refreshToken
              ? await encryptSecret(encryptionKey, minted.refreshToken)
              : null;

          const accessTokenExpiresAtMs = computeAccessTokenExpiresAtMs(
            now(),
            minted.expiresInSeconds,
          );
          const encryptedAccessToken =
            accessTokenExpiresAtMs !== null
              ? await encryptSecret(encryptionKey, minted.accessToken)
              : null;

          // Phase 3 (short transaction): verify fencing, persist rotation + cache, clear lease.
          const commitDecision = await database.transaction(
            async (transaction) => {
              const [leaseRow] = await transaction
                .select({
                  leaseOwner: mcpOAuthLeases.leaseOwner,
                })
                .from(mcpOAuthLeases)
                .where(eq(mcpOAuthLeases.scopeKey, scopeKey))
                .for("update");

              const [currentUser] = await transaction
                .select({ credentialId: mcpUserCredentials.credentialId })
                .from(mcpUserCredentials)
                .where(
                  and(
                    eq(mcpUserCredentials.serverId, row.id),
                    eq(mcpUserCredentials.userId, actorId),
                  ),
                )
                .limit(1);

              const [cred] = await transaction
                .select({
                  id: credentialRows.id,
                  revokedAt: credentialRows.revokedAt,
                })
                .from(credentialRows)
                .where(eq(credentialRows.id, phase1.credentialId))
                .limit(1);

              const decision = evaluateTokenPhase3Commit({
                claimedOwner: phase1.leaseOwner,
                claimedCredentialId: phase1.credentialId,
                currentLeaseOwner: leaseRow?.leaseOwner ?? null,
                currentUserCredentialId: currentUser?.credentialId ?? null,
                credentialExists: Boolean(cred),
                credentialRevoked: Boolean(cred?.revokedAt),
              });

              const nowDate = new Date(now());
              if (decision !== "commit") {
                if (leaseRow?.leaseOwner === phase1.leaseOwner) {
                  await transaction
                    .update(mcpOAuthLeases)
                    .set({
                      leaseOwner: null,
                      leaseExpiresAt: null,
                      updatedAt: nowDate,
                    })
                    .where(
                      and(
                        eq(mcpOAuthLeases.scopeKey, scopeKey),
                        eq(mcpOAuthLeases.leaseOwner, phase1.leaseOwner),
                      ),
                    );
                }
                leaseReleased = true;
                return decision;
              }

              if (encryptedRotatedRefreshToken !== null) {
                await credentials.updateSecret(
                  phase1.credentialId,
                  encryptedRotatedRefreshToken,
                  transaction,
                );
              }

              await transaction
                .update(mcpOAuthLeases)
                .set({
                  credentialId: phase1.credentialId,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  encryptedAccessToken,
                  accessTokenExpiresAt:
                    accessTokenExpiresAtMs !== null
                      ? new Date(accessTokenExpiresAtMs)
                      : null,
                  updatedAt: nowDate,
                })
                .where(
                  and(
                    eq(mcpOAuthLeases.scopeKey, scopeKey),
                    eq(mcpOAuthLeases.leaseOwner, phase1.leaseOwner),
                  ),
                );
              leaseReleased = true;
              return decision;
            },
          );

          if (commitDecision === "reject_revoked") {
            throw new PluginRefusedError(
              `Your ${title} access was withdrawn. Connect it again in Settings.`,
              null,
            );
          }
          if (commitDecision !== "commit") {
            throw new PluginRefusedError(
              `Your ${title} connection changed while renewing access. Please try again.`,
              null,
            );
          }

          return { token: minted.accessToken };
        } catch (error) {
          if (!leaseReleased) {
            leaseReleased = true;
            await releaseLeaseFenced(scopeKey, phase1.leaseOwner);
          }
          return await refuseAndReplaceEvictedClient({
            error,
            clientRegisteredAt: stored.registeredAt,
            registrationUrl,
            serverId: row.id,
            refusal: clientReplaced,
          });
        } finally {
          if (!leaseReleased) {
            leaseReleased = true;
            await releaseLeaseFenced(scopeKey, phase1.leaseOwner);
          }
        }
      }
    });
  }

  async function requireCredentialOfKind(
    serverTitle: string,
    serverId: string,
    credentialId: string,
    kind: "mcp" | null,
  ): Promise<void> {
    if (!kind) {
      throw new CustomServerRefusedError(
        `${serverTitle} takes no credential when it is added.`,
      );
    }

    const looksLikeId =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        credentialId,
      );
    const [named] = looksLikeId
      ? await database
          .select({
            kind: credentialRows.kind,
            provider: credentialRows.provider,
          })
          .from(credentialRows)
          .where(
            and(
              eq(credentialRows.id, credentialId),
              isNull(credentialRows.revokedAt),
            ),
          )
      : [];

    if (named?.kind !== kind || named.provider !== serverId) {
      throw new CustomServerRefusedError(
        "That is not a credential this server can use. Add the server's own token instead.",
      );
    }
  }

  return {
    connectionTokenFor,
    requireCredentialOfKind,
    registerOAuthClient: persistOAuthClient,
    oauthClientFor: storedOAuthClient,

    async ensureOAuthClient(
      serverId: string,
      by: string,
    ): Promise<OAuthClient | null> {
      const stored = await storedOAuthClient(serverId);
      if (stored) return stored;

      const { entry } = await requireServer(serverId);
      if (
        entry?.auth.kind !== "user-oauth" ||
        entry.auth.clientRegistration !== "dynamic" ||
        !entry.auth.registrationUrl ||
        !redirectUri
      ) {
        return null;
      }
      const { registrationUrl } = entry.auth;

      const scopeKey = oauthClientScopeKey(serverId);
      const outcome = await serialized(scopeKey, async () => {
        const waitDeadlineMs =
          now() +
          Math.max(
            clientLeaseTtlMs * 2,
            OAUTH_CLIENT_REGISTRATION_TIMEOUT_MS + 10_000,
          );
        let waitAttempt = 0;

        for (;;) {
          // Phase 1 (short transaction): return existing client, wait on active lease, or claim lease.
          const phase1 = await database.transaction(async (transaction) => {
            const held = await heldOAuthClient(transaction, serverId);
            if (held) {
              return { kind: "existing" as const, client: held };
            }

            const nowMs = now();
            const nowDate = new Date(nowMs);
            const leaseRow = await lockLeaseRow(
              transaction,
              scopeKey,
              null,
              nowDate,
            );
            const snapshot = toLeaseSnapshot(leaseRow);
            if (isLeaseActive(snapshot, nowMs) && snapshot.leaseExpiresAtMs) {
              return {
                kind: "wait" as const,
                leaseExpiresAtMs: snapshot.leaseExpiresAtMs,
              };
            }

            const leaseOwner = crypto.randomUUID();
            const leaseExpiresAt = new Date(nowMs + clientLeaseTtlMs);
            await transaction
              .update(mcpOAuthLeases)
              .set({
                leaseOwner,
                leaseExpiresAt,
                updatedAt: nowDate,
              })
              .where(eq(mcpOAuthLeases.scopeKey, scopeKey));

            return { kind: "claimed" as const, leaseOwner };
          });

          if (phase1.kind === "existing") {
            return {
              client: phase1.client,
              registered: false,
              replaced: false,
            };
          }

          if (phase1.kind === "wait") {
            const remainingTotalMs = waitDeadlineMs - now();
            if (remainingTotalMs <= 0) {
              return null;
            }
            const delayMs = computeBackoffDelayMs({
              attempt: waitAttempt++,
              randomUnit: Math.random(),
              remainingMs: Math.min(
                remainingTotalMs,
                Math.max(1, phase1.leaseExpiresAtMs - now()),
              ),
              initialMs: pollInitialMs,
              maxMs: pollMaxMs,
            });
            await sleepMs(delayMs);
            continue;
          }

          // Phase 2 (no DB transaction or connection held): dynamic client registration over HTTP.
          let leaseReleased = false;
          try {
            const registered = await registerClient({
              registrationUrl,
              redirectUri,
            });
            if (!registered) {
              return null;
            }

            // Phase 3 (short transaction): re-check heldOAuthClient, verify leaseOwner, write client, clear lease.
            const phase3 = await database.transaction(async (transaction) => {
              const [leaseRow] = await transaction
                .select({ leaseOwner: mcpOAuthLeases.leaseOwner })
                .from(mcpOAuthLeases)
                .where(eq(mcpOAuthLeases.scopeKey, scopeKey))
                .for("update");

              const held = await heldOAuthClient(transaction, serverId);
              const nowDate = new Date(now());
              if (held) {
                if (leaseRow?.leaseOwner === phase1.leaseOwner) {
                  await transaction
                    .update(mcpOAuthLeases)
                    .set({
                      leaseOwner: null,
                      leaseExpiresAt: null,
                      updatedAt: nowDate,
                    })
                    .where(
                      and(
                        eq(mcpOAuthLeases.scopeKey, scopeKey),
                        eq(mcpOAuthLeases.leaseOwner, phase1.leaseOwner),
                      ),
                    );
                }
                leaseReleased = true;
                return {
                  kind: "done" as const,
                  client: held,
                  registered: false,
                  replaced: false,
                };
              }

              if (leaseRow?.leaseOwner !== phase1.leaseOwner) {
                leaseReleased = true;
                return { kind: "retry" as const };
              }

              const { replaced } = await writeOAuthClient(
                { serverId, client: registered },
                transaction,
              );
              await transaction
                .update(mcpOAuthLeases)
                .set({
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  updatedAt: nowDate,
                })
                .where(
                  and(
                    eq(mcpOAuthLeases.scopeKey, scopeKey),
                    eq(mcpOAuthLeases.leaseOwner, phase1.leaseOwner),
                  ),
                );
              leaseReleased = true;
              return {
                kind: "done" as const,
                client: registered,
                registered: true,
                replaced,
              };
            });

            if (phase3.kind === "retry") {
              continue;
            }
            return {
              client: phase3.client,
              registered: phase3.registered,
              replaced: phase3.replaced,
            };
          } finally {
            if (!leaseReleased) {
              leaseReleased = true;
              await releaseLeaseFenced(scopeKey, phase1.leaseOwner);
            }
          }
        }
      });

      if (!outcome) return null;
      if (outcome.registered) {
        await audit.recordOAuthClientRegistered(
          { serverId, client: outcome.client, by },
          outcome.replaced,
        );
      }
      return outcome.client;
    },

    async recordConnection(input: {
      serverId: string;
      userId: string;
      refreshToken: string;
      scope: string;
    }): Promise<void> {
      const { replaced } = await swapUserCredential(input);
      await audit.recordAccountConnected({
        serverId: input.serverId,
        actor: input.userId,
        scope: input.scope,
        reconnected: replaced,
      });
    },

    async connectionsFor(
      userId: string,
    ): Promise<{ serverId: string; scope: string; connectedAt: string }[]> {
      const rows = await database
        .select({
          serverId: mcpUserCredentials.serverId,
          scope: mcpUserCredentials.scope,
          connectedAt: mcpUserCredentials.connectedAt,
        })
        .from(mcpUserCredentials)
        .where(eq(mcpUserCredentials.userId, userId))
        .orderBy(asc(mcpUserCredentials.serverId));

      return rows.map((row) => ({
        serverId: row.serverId,
        scope: row.scope,
        connectedAt: iso(row.connectedAt) ?? "",
      }));
    },
  };
}

export type OAuthClientStore = ReturnType<typeof createOAuthClientStore>;
