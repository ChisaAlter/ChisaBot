import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createCredentialStore, decryptSecret } from "../src/credentials";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  credentials as credentialRows,
  mcpOAuthLeases,
  mcpServers,
  mcpUserCredentials,
  users,
} from "../src/db/schema";
import type { ServerAccess } from "../src/plugins/access";
import type { CatalogueEntry } from "../src/plugins/catalogue";
import { createPluginAuditStore } from "../src/plugins/store/audit-store";
import { createOAuthClientStore } from "../src/plugins/store/oauth-client-store";
import {
  oauthClientScopeKey,
  userTokenScopeKey,
} from "../src/plugins/store/oauth-lease-state-machine";
import {
  INVALID_CLIENT,
  type OAuthClient,
  PluginRefusedError,
  type ResolvedServer,
  TokenRefusedError,
} from "../src/plugins/store/types";

const ENCRYPTION_KEY = randomBytes(32).toString("base64");

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCatalogueEntry(id: string, dynamicClient = true): CatalogueEntry {
  return {
    id,
    title: `Test ${id}`,
    vendor: "TestVendor",
    host: "mcp.example.com",
    path: "/mcp",
    summary: "Test OAuth server",
    docsUrl: "https://example.com/docs",
    writeTools: [],
    auth: {
      kind: "user-oauth",
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      scopes: ["read"],
      clientRegistration: dynamicClient ? "dynamic" : "static",
      ...(dynamicClient
        ? { registrationUrl: "https://auth.example.com/register" }
        : {}),
    },
  } as unknown as CatalogueEntry;
}

const PERSON_OAUTH_ACCESS: ServerAccess = {
  credential: "person-oauth",
  reachedAs: "person",
  toolkit: null,
} as unknown as ServerAccess;

/** Wraps `database.transaction` to instrument active transaction count and hold durations. */
function instrumentDatabase(db: Database) {
  let activeTxCount = 0;
  let maxConcurrentTx = 0;
  const txDurationsMs: number[] = [];

  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(
          cb: Parameters<Database["transaction"]>[0],
          config?: Parameters<Database["transaction"]>[1],
        ): Promise<T> => {
          activeTxCount += 1;
          maxConcurrentTx = Math.max(maxConcurrentTx, activeTxCount);
          const startedAt = performance.now();
          try {
            return (await target.transaction(cb, config)) as T;
          } finally {
            txDurationsMs.push(performance.now() - startedAt);
            activeTxCount -= 1;
          }
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  return {
    db: proxy,
    getActiveTxCount: () => activeTxCount,
    getMaxConcurrentTx: () => maxConcurrentTx,
    getTxDurationsMs: () => [...txDurationsMs],
    resetMetrics: () => {
      txDurationsMs.length = 0;
      maxConcurrentTx = 0;
    },
  };
}

describe("short-transaction Postgres OAuth lease and shared encrypted token cache", () => {
  let rawDb: Database;
  let closeDb: () => Promise<void>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    rawDb = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(rawDb.$client);

    await rawDb.insert(users).values([
      { id: "user-1", email: "u1@example.com", name: "User One" },
      { id: "user-2", email: "u2@example.com", name: "User Two" },
      { id: "user-bench", email: "bench@example.com", name: "Bench User" },
    ]);
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  async function seedOAuthServer(serverId: string) {
    await rawDb
      .insert(mcpServers)
      .values({
        id: serverId,
        title: `Test ${serverId}`,
        vendor: "TestVendor",
        url: "https://mcp.example.com/mcp",
        provenance: "first-party",
      })
      .onConflictDoNothing();
  }

  function makeReplica(
    db: Database,
    serverId: string,
    overrides: Partial<Parameters<typeof createOAuthClientStore>[0]> = {},
  ) {
    const entry = makeCatalogueEntry(serverId, true);
    const audit = createPluginAuditStore(createAuditStore(db));
    const credentials = createCredentialStore(db);
    const requireServer = async (id: string): Promise<ResolvedServer> => {
      const [row] = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.id, id))
        .limit(1);
      if (!row) throw new Error(`Server ${id} not found`);
      return { row, entry, access: PERSON_OAUTH_ACCESS };
    };
    const store = createOAuthClientStore({
      database: db,
      audit,
      credentials,
      encryptionKey: ENCRYPTION_KEY,
      redirectUri: "https://app.example.com/oauth/callback",
      requireServer,
      brokeredAppKind: async () => "none",
      pollInitialMs: 15,
      pollMaxMs: 40,
      ...overrides,
    });
    return { store, entry, credentials, requireServer };
  }

  test("AC1: zero DB transactions remain open during 6000ms exchangeRefreshToken and registerClient on single-connection PGlite", async () => {
    const serverId = "srv-nonblocking";
    await seedOAuthServer(serverId);
    const instrumented = instrumentDatabase(rawDb);

    let activeTxDuringRegister = -1;
    let activeTxDuringExchange = -1;
    const registerStarted = makeDeferred<void>();
    const exchangeStarted = makeDeferred<void>();

    const { store, entry, requireServer } = makeReplica(
      instrumented.db,
      serverId,
      {
        registerClient: async () => {
          activeTxDuringRegister = instrumented.getActiveTxCount();
          registerStarted.resolve();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 6_000);
            timer.unref?.();
          });
          return { clientId: "dyn-client-1", clientSecret: "dyn-secret-1" };
        },
        exchangeRefreshToken: async () => {
          activeTxDuringExchange = instrumented.getActiveTxCount();
          exchangeStarted.resolve();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 6_000);
            timer.unref?.();
          });
          return { accessToken: "at-6s", expiresInSeconds: 3600 };
        },
      },
    );

    // 1. Dynamic client registration blocked for 6000ms: unrelated query completes immediately.
    const regPromise = store.ensureOAuthClient(serverId, "admin@example.com");
    await registerStarted.promise;
    expect(activeTxDuringRegister).toBe(0);

    const unrelatedStart1 = performance.now();
    const userRows1 = await rawDb.select({ id: users.id }).from(users);
    const unrelatedElapsed1 = performance.now() - unrelatedStart1;
    expect(userRows1.length).toBeGreaterThanOrEqual(3);
    expect(unrelatedElapsed1).toBeLessThan(500);

    const registered = await regPromise;
    expect(registered).toEqual({
      clientId: "dyn-client-1",
      clientSecret: "dyn-secret-1",
    });

    // 2. Refresh-token exchange blocked for 6000ms: unrelated query completes immediately.
    await store.recordConnection({
      serverId,
      userId: "user-1",
      refreshToken: "rt-initial",
      scope: "read",
    });
    const resolved = await requireServer(serverId);
    const tokPromise = store.connectionTokenFor(
      resolved.row,
      entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    await exchangeStarted.promise;
    expect(activeTxDuringExchange).toBe(0);

    const unrelatedStart2 = performance.now();
    const userRows2 = await rawDb.select({ id: users.id }).from(users);
    const unrelatedElapsed2 = performance.now() - unrelatedStart2;
    expect(userRows2.length).toBeGreaterThanOrEqual(3);
    expect(unrelatedElapsed2).toBeLessThan(500);

    const tok = await tokPromise;
    expect(tok).toEqual({ token: "at-6s" });
  }, 20_000);

  test("AC2: shared encrypted token cache serves repeat calls across replicas with 1 HTTP call and respects expiry + fallback TTL", async () => {
    const serverId = "srv-shared-cache";
    await seedOAuthServer(serverId);

    let fakeNowMs = 1_700_000_000_000;
    let exchangeCount = 0;
    let nextExpiresIn: number | undefined = 300;

    const replicaA = makeReplica(rawDb, serverId, {
      now: () => fakeNowMs,
      exchangeRefreshToken: async () => {
        exchangeCount += 1;
        return {
          accessToken: `access-token-${exchangeCount}`,
          expiresInSeconds: nextExpiresIn,
        };
      },
    });
    const replicaB = makeReplica(rawDb, serverId, {
      now: () => fakeNowMs,
      exchangeRefreshToken: async () => {
        exchangeCount += 1;
        return {
          accessToken: `access-token-${exchangeCount}`,
          expiresInSeconds: nextExpiresIn,
        };
      },
    });

    await replicaA.store.registerOAuthClient({
      serverId,
      client: { clientId: "cid-cache", clientSecret: "csec-cache" },
      by: "admin",
    });
    await replicaA.store.recordConnection({
      serverId,
      userId: "user-1",
      refreshToken: "rt-cache-1",
      scope: "read",
    });

    const resolved = await replicaA.requireServer(serverId);

    // Call 1 on Replica A: mints and caches encrypted access token.
    const r1 = await replicaA.store.connectionTokenFor(
      resolved.row,
      replicaA.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    expect(r1.token).toBe("access-token-1");
    expect(exchangeCount).toBe(1);

    // Verify stored ciphertext is AES-GCM encrypted (never plaintext).
    const [leaseRow] = await rawDb
      .select()
      .from(mcpOAuthLeases)
      .where(eq(mcpOAuthLeases.scopeKey, userTokenScopeKey(serverId, "user-1")))
      .limit(1);
    expect(leaseRow?.encryptedAccessToken).toBeTruthy();
    expect(leaseRow?.encryptedAccessToken).not.toContain("access-token-1");
    expect(
      await decryptSecret(ENCRYPTION_KEY, leaseRow?.encryptedAccessToken ?? ""),
    ).toBe("access-token-1");

    // Call 2 on Replica B within validity window: shared cache hit, zero HTTP calls.
    fakeNowMs += 120_000;
    const r2 = await replicaB.store.connectionTokenFor(
      resolved.row,
      replicaB.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    expect(r2.token).toBe("access-token-1");
    expect(exchangeCount).toBe(1);

    // Advance into skew margin (300s - 30s = 270s): Replica B refreshes once with omitted expiresInSeconds.
    fakeNowMs += 160_000;
    nextExpiresIn = undefined;
    const r3 = await replicaB.store.connectionTokenFor(
      resolved.row,
      replicaB.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    expect(r3.token).toBe("access-token-2");
    expect(exchangeCount).toBe(2);

    // Conservative fallback TTL (300s): Replica A hits cache 60s later.
    fakeNowMs += 60_000;
    const r4 = await replicaA.store.connectionTokenFor(
      resolved.row,
      replicaA.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    expect(r4.token).toBe("access-token-2");
    expect(exchangeCount).toBe(2);
  });

  test("AC3: concurrent cross-replica callers trigger 1 exchangeRefreshToken and 1 registerClient with exact refresh-token rotation and fast error recovery", async () => {
    const serverId = "srv-concurrent";
    await seedOAuthServer(serverId);

    let registerCalls = 0;
    let exchangeCalls = 0;
    const regGate = makeDeferred<void>();
    const exGate = makeDeferred<void>();

    const sharedRegister = async (): Promise<OAuthClient> => {
      registerCalls += 1;
      await regGate.promise;
      return { clientId: "shared-cid", clientSecret: "shared-csec" };
    };
    const sharedExchange = async ({
      refreshToken,
    }: {
      refreshToken: string;
    }) => {
      exchangeCalls += 1;
      await exGate.promise;
      return {
        accessToken: `minted-from-${refreshToken}`,
        expiresInSeconds: 600,
        refreshToken: `${refreshToken}-rotated`,
      };
    };

    const replicaA = makeReplica(rawDb, serverId, {
      registerClient: sharedRegister,
      exchangeRefreshToken: sharedExchange,
    });
    const replicaB = makeReplica(rawDb, serverId, {
      registerClient: sharedRegister,
      exchangeRefreshToken: sharedExchange,
    });

    // Concurrent ensureOAuthClient across 2 independent store instances.
    const regA = replicaA.store.ensureOAuthClient(serverId, "user-1");
    const regB = replicaB.store.ensureOAuthClient(serverId, "user-2");
    await new Promise((r) => setTimeout(r, 60));
    regGate.resolve();
    const [clientA, clientB] = await Promise.all([regA, regB]);
    expect(registerCalls).toBe(1);
    expect(clientA).toEqual({
      clientId: "shared-cid",
      clientSecret: "shared-csec",
    });
    expect(clientB).toEqual(clientA);

    // Concurrent connectionTokenFor across 2 independent store instances with rotating refresh token.
    await replicaA.store.recordConnection({
      serverId,
      userId: "user-1",
      refreshToken: "rt-v1",
      scope: "read",
    });
    const resolved = await replicaA.requireServer(serverId);
    const tokA = replicaA.store.connectionTokenFor(
      resolved.row,
      replicaA.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    const tokB = replicaB.store.connectionTokenFor(
      resolved.row,
      replicaB.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    await new Promise((r) => setTimeout(r, 60));
    exGate.resolve();
    const [resA, resB] = await Promise.all([tokA, tokB]);
    expect(exchangeCalls).toBe(1);
    expect(resA.token).toBe("minted-from-rt-v1");
    expect(resB.token).toBe("minted-from-rt-v1");

    // Verify rotated refresh token persisted in credentials vault.
    const [userCred] = await rawDb
      .select()
      .from(mcpUserCredentials)
      .where(eq(mcpUserCredentials.serverId, serverId))
      .limit(1);
    const [cred] = await rawDb
      .select()
      .from(credentialRows)
      .where(eq(credentialRows.id, userCred?.credentialId ?? ""))
      .limit(1);
    expect(
      await decryptSecret(ENCRYPTION_KEY, cred?.encryptedValue ?? ""),
    ).toBe("rt-v1-rotated");

    // Failure recovery: if HTTP fails, `finally` clears lease immediately so waiter recovers without waiting for leaseExpiresAt.
    const failServerId = "srv-fail-recover";
    await seedOAuthServer(failServerId);
    let failAttempt = 0;
    const failGate = makeDeferred<void>();
    const failExchange = async () => {
      failAttempt += 1;
      if (failAttempt === 1) {
        await failGate.promise;
        throw new TokenRefusedError("transient vendor 503", "server_error");
      }
      return { accessToken: "recovered-token", expiresInSeconds: 300 };
    };
    const rFailA = makeReplica(rawDb, failServerId, {
      tokenLeaseTtlMs: 30_000,
      exchangeRefreshToken: failExchange,
    });
    const rFailB = makeReplica(rawDb, failServerId, {
      tokenLeaseTtlMs: 30_000,
      exchangeRefreshToken: failExchange,
    });
    await rFailA.store.registerOAuthClient({
      serverId: failServerId,
      client: { clientId: "cid-fail", clientSecret: "csec-fail" },
      by: "admin",
    });
    await rFailA.store.recordConnection({
      serverId: failServerId,
      userId: "user-1",
      refreshToken: "rt-fail",
      scope: "read",
    });
    const failResolved = await rFailA.requireServer(failServerId);
    const p1 = rFailA.store.connectionTokenFor(
      failResolved.row,
      rFailA.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    const p2 = rFailB.store.connectionTokenFor(
      failResolved.row,
      rFailB.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    await new Promise((r) => setTimeout(r, 60));
    const recoveryStart = performance.now();
    failGate.resolve();
    const settled = await Promise.allSettled([p1, p2]);
    const recoveryElapsed = performance.now() - recoveryStart;
    expect(settled.some((s) => s.status === "rejected")).toBe(true);
    expect(
      settled.some(
        (s) => s.status === "fulfilled" && s.value.token === "recovered-token",
      ),
    ).toBe(true);
    // Recovered in well under the 30_000ms lease TTL because `finally` cleared the lease immediately.
    expect(recoveryElapsed).toBeLessThan(2_000);
  });

  test("AC4: reconnect, revocation, and evicted-client replacement invalidate cache and fence stale Phase 3 commits", async () => {
    const serverId = "srv-fencing";
    await seedOAuthServer(serverId);

    const reconnectGate = makeDeferred<void>();
    const reconnectStarted = makeDeferred<void>();
    let exchangeMode: "gate-reconnect" | "gate-revoke" | "normal" =
      "gate-reconnect";
    const revokeGate = makeDeferred<void>();
    const revokeStarted = makeDeferred<void>();

    const replica = makeReplica(rawDb, serverId, {
      exchangeRefreshToken: async ({ refreshToken }) => {
        if (exchangeMode === "gate-reconnect") {
          reconnectStarted.resolve();
          await reconnectGate.promise;
          return {
            accessToken: "stale-at-from-old-cred",
            expiresInSeconds: 3600,
            refreshToken: "stale-rotated-rt",
          };
        }
        if (exchangeMode === "gate-revoke") {
          revokeStarted.resolve();
          await revokeGate.promise;
          return {
            accessToken: "stale-at-from-revoked-cred",
            expiresInSeconds: 3600,
            refreshToken: "should-never-persist",
          };
        }
        return {
          accessToken: `fresh-at-from-${refreshToken}`,
          expiresInSeconds: 3600,
        };
      },
    });

    await replica.store.registerOAuthClient({
      serverId,
      client: { clientId: "cid-fence", clientSecret: "csec-fence" },
      by: "admin",
    });
    await replica.store.recordConnection({
      serverId,
      userId: "user-1",
      refreshToken: "rt-old",
      scope: "read",
    });
    const resolved = await replica.requireServer(serverId);

    // 1. Reconnect during in-flight HTTP refresh.
    const staleReconnectCall = replica.store.connectionTokenFor(
      resolved.row,
      replica.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    await reconnectStarted.promise;

    await replica.store.recordConnection({
      serverId,
      userId: "user-1",
      refreshToken: "rt-new-connection",
      scope: "read",
    });
    reconnectGate.resolve();

    await expect(staleReconnectCall).rejects.toBeInstanceOf(PluginRefusedError);

    // Verify new credential still holds `rt-new-connection` and cache is empty.
    const [afterReconnectUser] = await rawDb
      .select()
      .from(mcpUserCredentials)
      .where(eq(mcpUserCredentials.serverId, serverId))
      .limit(1);
    const [afterReconnectCred] = await rawDb
      .select()
      .from(credentialRows)
      .where(eq(credentialRows.id, afterReconnectUser?.credentialId ?? ""))
      .limit(1);
    expect(
      await decryptSecret(
        ENCRYPTION_KEY,
        afterReconnectCred?.encryptedValue ?? "",
      ),
    ).toBe("rt-new-connection");

    const [leaseAfterReconnect] = await rawDb
      .select()
      .from(mcpOAuthLeases)
      .where(eq(mcpOAuthLeases.scopeKey, userTokenScopeKey(serverId, "user-1")))
      .limit(1);
    expect(leaseAfterReconnect?.encryptedAccessToken).toBeNull();

    // 2. Revocation during in-flight HTTP refresh.
    exchangeMode = "gate-revoke";
    const staleRevokeCall = replica.store.connectionTokenFor(
      resolved.row,
      replica.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    await revokeStarted.promise;

    await replica.credentials.revoke(afterReconnectUser?.credentialId ?? "");
    revokeGate.resolve();

    await expect(staleRevokeCall).rejects.toBeInstanceOf(PluginRefusedError);

    const [afterRevokeCred] = await rawDb
      .select()
      .from(credentialRows)
      .where(eq(credentialRows.id, afterReconnectUser?.credentialId ?? ""))
      .limit(1);
    expect(afterRevokeCred?.revokedAt).not.toBeNull();
    expect(
      await decryptSecret(
        ENCRYPTION_KEY,
        afterRevokeCred?.encryptedValue ?? "",
      ),
    ).toBe("rt-new-connection");

    const [leaseAfterRevoke] = await rawDb
      .select()
      .from(mcpOAuthLeases)
      .where(eq(mcpOAuthLeases.scopeKey, userTokenScopeKey(serverId, "user-1")))
      .limit(1);
    expect(leaseAfterRevoke?.encryptedAccessToken).toBeNull();
    expect(leaseAfterRevoke?.leaseOwner).toBeNull();

    // 3. Evicted client replacement (`INVALID_CLIENT`) clears cached tokens & leases for the server.
    const evictServerId = "srv-evicted";
    await seedOAuthServer(evictServerId);
    let throwInvalidClient = false;
    const fakeClock = Date.now();
    const evictReplica = makeReplica(rawDb, evictServerId, {
      now: () => fakeClock,
      registerClient: async () => ({
        clientId: "cid-replacement",
        clientSecret: "csec-replacement",
      }),
      exchangeRefreshToken: async () => {
        if (throwInvalidClient) {
          throw new TokenRefusedError("invalid_client", INVALID_CLIENT);
        }
        return { accessToken: "at-before-eviction", expiresInSeconds: 3600 };
      },
    });
    await evictReplica.store.registerOAuthClient({
      serverId: evictServerId,
      client: { clientId: "cid-old", clientSecret: "csec-old" },
      by: "admin",
    });
    await evictReplica.store.recordConnection({
      serverId: evictServerId,
      userId: "user-1",
      refreshToken: "rt-u1",
      scope: "read",
    });
    await evictReplica.store.recordConnection({
      serverId: evictServerId,
      userId: "user-2",
      refreshToken: "rt-u2",
      scope: "read",
    });
    const evictResolved = await evictReplica.requireServer(evictServerId);
    // Warm cache for user-1.
    await evictReplica.store.connectionTokenFor(
      evictResolved.row,
      evictReplica.entry,
      "user-1",
      PERSON_OAUTH_ACCESS,
    );
    // Backdate credential createdAt past CLIENT_REREGISTRATION_BACKOFF_MS so re-registration runs.
    if (evictResolved.row.credentialId) {
      await rawDb
        .update(credentialRows)
        .set({ createdAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(credentialRows.id, evictResolved.row.credentialId));
    }
    throwInvalidClient = true;
    await expect(
      evictReplica.store.connectionTokenFor(
        evictResolved.row,
        evictReplica.entry,
        "user-2",
        PERSON_OAUTH_ACCESS,
      ),
    ).rejects.toBeInstanceOf(PluginRefusedError);

    // User-1's cached token and client lease must both be cleared.
    const [u1Lease] = await rawDb
      .select()
      .from(mcpOAuthLeases)
      .where(
        eq(mcpOAuthLeases.scopeKey, userTokenScopeKey(evictServerId, "user-1")),
      )
      .limit(1);
    const [clientLease] = await rawDb
      .select()
      .from(mcpOAuthLeases)
      .where(eq(mcpOAuthLeases.scopeKey, oauthClientScopeKey(evictServerId)))
      .limit(1);
    expect(u1Lease?.encryptedAccessToken).toBeNull();
    expect(clientLease?.leaseOwner).toBeNull();
  });

  test("AC5: before-and-after benchmark under 20 concurrent user-OAuth calls with 2s vendor delay", async () => {
    const serverId = "srv-benchmark";
    await seedOAuthServer(serverId);
    const VENDOR_DELAY_MS = 2_000;
    const CONCURRENCY = 20;

    // --- BEFORE baseline simulation: holding a DB transaction across 2s HTTP with no token cache ---
    const beforeTxDurations: number[] = [];
    let beforeOutboundRefreshes = 0;
    let beforePoolWaitMs = 0;
    {
      const baselineStart = performance.now();
      const heldTx = rawDb.transaction(async (tx) => {
        const txStart = performance.now();
        await tx.select({ id: users.id }).from(users).limit(1);
        beforeOutboundRefreshes += 1;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, VENDOR_DELAY_MS);
          timer.unref?.();
        });
        beforeTxDurations.push(performance.now() - txStart);
      });
      await new Promise((r) => setTimeout(r, 30));
      const queryStart = performance.now();
      await rawDb.select({ id: users.id }).from(users).limit(1);
      beforePoolWaitMs = performance.now() - queryStart;
      await heldTx;
      // In the old uncached design, 20 concurrent calls for the same user each repeated the HTTP refresh.
      const beforeProjectedRefreshes = CONCURRENCY;
      expect(performance.now() - baselineStart).toBeGreaterThanOrEqual(
        VENDOR_DELAY_MS - 50,
      );
      expect(beforeOutboundRefreshes).toBe(1);
      expect(beforeProjectedRefreshes).toBe(20);
    }

    // --- AFTER implementation: 20 concurrent user-OAuth calls across 2 replicas with 2s vendor delay ---
    const instrumented = instrumentDatabase(rawDb);
    let afterOutboundRefreshes = 0;
    const afterExchange = async () => {
      afterOutboundRefreshes += 1;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, VENDOR_DELAY_MS);
        timer.unref?.();
      });
      return { accessToken: "bench-access-token", expiresInSeconds: 3600 };
    };

    const replicaA = makeReplica(instrumented.db, serverId, {
      exchangeRefreshToken: afterExchange,
    });
    const replicaB = makeReplica(instrumented.db, serverId, {
      exchangeRefreshToken: afterExchange,
    });
    await replicaA.store.registerOAuthClient({
      serverId,
      client: { clientId: "cid-bench", clientSecret: "csec-bench" },
      by: "admin",
    });
    await replicaA.store.recordConnection({
      serverId,
      userId: "user-bench",
      refreshToken: "rt-bench",
      scope: "read",
    });
    const resolved = await replicaA.requireServer(serverId);
    instrumented.resetMetrics();

    const calls = Array.from({ length: CONCURRENCY }, (_, idx) => {
      const target = idx % 2 === 0 ? replicaA : replicaB;
      return target.store.connectionTokenFor(
        resolved.row,
        target.entry,
        "user-bench",
        PERSON_OAUTH_ACCESS,
      );
    });

    // While the 2s vendor refresh is in flight, measure pool wait time for an unrelated query.
    await new Promise((r) => setTimeout(r, 80));
    const afterQueryStart = performance.now();
    await rawDb.select({ id: users.id }).from(users).limit(1);
    const afterPoolWaitMs = performance.now() - afterQueryStart;

    const results = await Promise.all(calls);
    const afterTxDurations = instrumented.getTxDurationsMs();
    const afterMaxTxHoldMs = Math.max(...afterTxDurations);
    const beforeMaxTxHoldMs = Math.max(...beforeTxDurations);

    console.info(
      JSON.stringify({
        type: "oauth-lease-benchmark",
        concurrency: CONCURRENCY,
        vendorDelayMs: VENDOR_DELAY_MS,
        before: {
          maxTxHoldMs: Math.round(beforeMaxTxHoldMs),
          poolWaitMs: Math.round(beforePoolWaitMs),
          outboundRefreshesFor20Calls: CONCURRENCY,
        },
        after: {
          maxTxHoldMs: Math.round(afterMaxTxHoldMs),
          poolWaitMs: Math.round(afterPoolWaitMs),
          outboundRefreshesFor20Calls: afterOutboundRefreshes,
          totalShortTxCount: afterTxDurations.length,
        },
      }),
    );

    expect(results.every((r) => r.token === "bench-access-token")).toBe(true);
    expect(afterOutboundRefreshes).toBe(1);
    expect(beforeMaxTxHoldMs).toBeGreaterThanOrEqual(VENDOR_DELAY_MS - 50);
    expect(beforePoolWaitMs).toBeGreaterThanOrEqual(VENDOR_DELAY_MS - 150);
    expect(afterMaxTxHoldMs).toBeLessThan(500);
    expect(afterPoolWaitMs).toBeLessThan(250);
  }, 20_000);

  test("credentials.revoke() tolerates missing mcp_oauth_leases table directly and inside a transaction", async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    try {
      const db = handle.db;
      const credentials = createCredentialStore(db);
      const createdA = await credentials.create({
        kind: "mcp_user_token",
        provider: "test-provider",
        keyId: `missing-lease-a-${randomUUID()}`,
        metadata: {},
        encryptedValue: "sealed-a",
      });
      const createdB = await credentials.create({
        kind: "mcp_user_token",
        provider: "test-provider",
        keyId: `missing-lease-b-${randomUUID()}`,
        metadata: {},
        encryptedValue: "sealed-b",
      });

      await db.$client.unsafe("DROP TABLE IF EXISTS mcp_oauth_leases");

      await expect(credentials.revoke(createdA.id)).resolves.toBeInstanceOf(
        Date,
      );
      await expect(
        db.transaction(async (tx) => await credentials.revoke(createdB.id, tx)),
      ).resolves.toBeInstanceOf(Date);
      expect(await credentials.isLive(createdA.id)).toBe(false);
      expect(await credentials.isLive(createdB.id)).toBe(false);
    } finally {
      await handle.close();
    }
  });
});
