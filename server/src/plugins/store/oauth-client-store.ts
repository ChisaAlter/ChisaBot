import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  BlockedUrlError,
  guardedFetchResponse,
} from "../../../../shared/net/guarded-fetch";
import { checkPublicUrl } from "../../../../shared/net/ssrf";
import {
  type CredentialExecutor,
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
};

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

  // Per-(server, actor) in-process serialisation chain to avoid piling N pooled connections on FOR UPDATE.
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
    keyId: `oauth-client-${serverId}`,
  });

  async function withOAuthClientLock<T>(
    serverId: string,
    work: (transaction: Transaction) => Promise<T>,
  ): Promise<T> {
    return await database.transaction(async (transaction) => {
      await transaction.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`oauth-client-${serverId}`}))`,
      );
      return await work(transaction);
    });
  }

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

    const { replaced } = await withOAuthClientLock(
      input.serverId,
      (transaction) =>
        writeOAuthClient(
          { serverId: input.serverId, client: input.client },
          transaction,
        ),
    );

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
            updatedAt: new Date(),
          },
        });

      return { replaced: live !== null };
    });
  }

  async function rotateConnectionToken(
    input: { credentialId: string; refreshToken: string },
    executor?: CredentialExecutor,
  ): Promise<void> {
    await credentials.updateSecret(
      input.credentialId,
      await encryptSecret(encryptionKey, input.refreshToken),
      executor,
    );
  }

  /**
   * Resolves the outgoing token for a call based on `access.credential`.
   * Never falls back from per-person OAuth to a deployment credential; exchanges
   * refresh tokens under `SELECT ... FOR UPDATE` so rotating vendors never see double-spends.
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
      const stored = await currentClient();
      try {
        return await database.transaction(async (transaction) => {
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

          const [locked] = await transaction
            .select({
              encryptedValue: credentialRows.encryptedValue,
              revokedAt: credentialRows.revokedAt,
            })
            .from(credentialRows)
            .where(eq(credentialRows.id, current.credentialId))
            .for("update");
          if (!locked || locked.revokedAt) {
            throw new PluginRefusedError(
              `Your ${title} access was withdrawn. Connect it again in Settings.`,
              null,
            );
          }
          const refreshToken = await decryptSecret(
            encryptionKey,
            locked.encryptedValue,
          );

          const minted = await exchangeRefreshToken({
            tokenUrl,
            client: stored.client,
            refreshToken,
          });

          if (minted.refreshToken && minted.refreshToken !== refreshToken) {
            await rotateConnectionToken(
              {
                credentialId: current.credentialId,
                refreshToken: minted.refreshToken,
              },
              transaction,
            );
          }

          return { token: minted.accessToken };
        });
      } catch (error) {
        return await refuseAndReplaceEvictedClient({
          error,
          clientRegisteredAt: stored.registeredAt,
          registrationUrl,
          serverId: row.id,
          refusal: clientReplaced,
        });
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

      const outcome = await withOAuthClientLock(
        serverId,
        async (transaction) => {
          const held = await heldOAuthClient(transaction, serverId);
          if (held) return { client: held, registered: false, replaced: false };

          const registered = await registerClient({
            registrationUrl,
            redirectUri,
          });
          if (!registered) return null;

          const { replaced } = await writeOAuthClient(
            { serverId, client: registered },
            transaction,
          );
          return { client: registered, registered: true, replaced };
        },
      );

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
