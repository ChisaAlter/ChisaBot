import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  CoworkerUnavailableError,
  createActorAgentResolver,
} from "../src/agents/agent-resolver";
import {
  createRuntimeAgentLoader,
  createRuntimeSingleAgentLoader,
} from "../src/agents/runtime-agents";
import type { ManagedAgentConfig } from "../src/config";
import type { RuntimeModel } from "../src/conversation-runtime";
import { type CredentialSecretReader, encryptSecret } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  agentProfiles,
  agents,
  channelAgents,
  channelMemberships,
  channels,
  users,
} from "../src/db/schema";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

let handle: PgliteDatabaseHandle | null = null;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });

  await handle.db.insert(users).values([
    { id: "u-owner", email: "owner@example.com", name: "Owner" },
    { id: "u-other", email: "other@example.com", name: "Other" },
    { id: "u-admin", email: "admin@example.com", name: "Admin" },
  ]);
}, 30_000);

afterAll(async () => {
  await handle?.close();
  handle = null;
});

function createRuntimeModelStub(): RuntimeModel {
  return {
    provider: "openai",
    baseUrl: "https://api.example.com/v1",
    defaultModel: "gpt-4o-mini",
  };
}

describe("single-agent query pushdown (loadAgent & resolveAgentForActor)", () => {
  test("drops SQL queries and vault decryptions from O(A+R+C) to O(1) across 50 agents, 20 remote credentials, and 20 channels", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;

    const secretCiphertexts = new Map<string, string>();
    let readSecretCalls = 0;
    const reader: CredentialSecretReader = {
      readSecret: async (id: string) => {
        readSecretCalls += 1;
        const encryptedValue = secretCiphertexts.get(id);
        return encryptedValue
          ? { encryptedValue, revokedAt: null }
          : null;
      },
    };

    // Seed 30 built_in + 20 remote_ag_ui active agents (50 total)
    const agentRows: (typeof agents.$inferInsert)[] = [];
    const profileRows: (typeof agentProfiles.$inferInsert)[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = `bench-builtin-${i}`;
      agentRows.push({
        id,
        name: `BuiltIn ${i}`,
        type: "built_in",
        configuration: { model: "gpt-4o-mini", systemPrompt: "helpful" },
      });
      profileRows.push({
        agentId: id,
        ownerUserId: "u-owner",
        title: `BuiltIn ${i}`,
        roleDescription: "helper",
        avatarSeed: id,
        visibility: "public",
      });
    }
    for (let i = 0; i < 20; i += 1) {
      const id = `bench-remote-${i}`;
      const credId = `cred-remote-${i}`;
      secretCiphertexts.set(
        credId,
        await encryptSecret(TEST_ENCRYPTION_KEY, `Bearer tok-secret-${i}`),
      );
      agentRows.push({
        id,
        name: `Remote ${i}`,
        type: "remote_ag_ui",
        configuration: {
          endpoint: `https://remote-${i}.example.com/ag-ui`,
          auth: { header: "Authorization", credentialId: credId },
        },
      });
      profileRows.push({
        agentId: id,
        ownerUserId: "u-owner",
        title: `Remote ${i}`,
        roleDescription: "remote helper",
        avatarSeed: id,
        visibility: "public",
      });
    }
    await db.insert(agents).values(agentRows);
    await db.insert(agentProfiles).values(profileRows);

    // Seed 20 channels with memberships
    for (let i = 0; i < 20; i += 1) {
      const channelId = `bench-ch-${i}`;
      await db.insert(channels).values({
        id: channelId,
        name: `Channel ${i}`,
        description: "bench",
      });
      await db.insert(channelMemberships).values({
        channelId,
        userId: "u-owner",
      });
      await db.insert(channelAgents).values({
        channelId,
        agentId: `bench-builtin-${i}`,
      });
    }

    const vault = { reader, encryptionKey: TEST_ENCRYPTION_KEY };
    const loadAgents = createRuntimeAgentLoader(db, vault);
    const loadAgent = createRuntimeSingleAgentLoader(db, vault);
    const actor = { id: "u-owner", role: "user" as const };

    // Instrument pg.query to count exact SQL round-trips
    const pg = handle.pg;
    const origQuery = pg.query.bind(pg);
    let sqlQueries: string[] = [];
    pg.query = (async (text: string, ...rest: unknown[]) => {
      sqlQueries.push(text);
      return (origQuery as (...args: unknown[]) => unknown)(text, ...rest);
    }) as typeof pg.query;

    try {
      // Baseline: full roster loadAgents executes 2 SQL queries (active + 5-table tombstone) + 20 vault decrypts
      sqlQueries = [];
      readSecretCalls = 0;
      const tBeforeStart = performance.now();
      const all = await loadAgents(actor);
      const beforeMs = performance.now() - tBeforeStart;
      expect(all.length).toBeGreaterThanOrEqual(50);
      const baselineQueries = sqlQueries.length;
      const baselineDecrypts = readSecretCalls;
      expect(baselineQueries).toBe(2);
      expect(baselineDecrypts).toBe(20);

      // Pushdown (built_in): 1 SQL query, 0 tombstone queries, 0 vault decrypts
      sqlQueries = [];
      readSecretCalls = 0;
      const tAfterBuiltInStart = performance.now();
      const singleBuiltIn = await loadAgent(actor, "bench-builtin-7");
      const afterBuiltInMs = performance.now() - tAfterBuiltInStart;
      expect(singleBuiltIn?.id).toBe("bench-builtin-7");
      expect(singleBuiltIn?.type).toBe("built_in");
      expect(sqlQueries).toHaveLength(1);
      expect(sqlQueries[0]).not.toContain("channel_memberships");
      expect(readSecretCalls).toBe(0);
      expect(afterBuiltInMs).toBeLessThanOrEqual(beforeMs + 50);

      // Pushdown (remote_ag_ui): 1 SQL query, 0 tombstone queries, 1 vault decrypt
      sqlQueries = [];
      readSecretCalls = 0;
      const singleRemote = await loadAgent(actor, "bench-remote-3");
      expect(singleRemote?.id).toBe("bench-remote-3");
      expect(singleRemote?.type).toBe("remote_ag_ui");
      if (singleRemote?.type === "remote_ag_ui") {
        expect(singleRemote.headers?.Authorization).toBe("Bearer tok-secret-3");
      }
      expect(sqlQueries).toHaveLength(1);
      expect(sqlQueries[0]).not.toContain("channel_memberships");
      expect(readSecretCalls).toBe(1);

      // Resolver regression guard: resolveAgentForActor MUST use loadAgent and NEVER call loadAgents
      let loadAgentsCalled = 0;
      const resolver = createActorAgentResolver({
        loadAgents: async () => {
          loadAgentsCalled += 1;
          throw new Error("resolveAgentForActor must not call loadAgents");
        },
        loadAgent,
        model: createRuntimeModelStub(),
        resolveModelApiKey: async () => "sk-test",
      });
      sqlQueries = [];
      readSecretCalls = 0;
      const resolved = await resolver.resolveAgentForActor(
        actor,
        "bench-builtin-7",
      );
      expect(resolved).toBeDefined();
      expect(loadAgentsCalled).toBe(0);
      expect(sqlQueries).toHaveLength(1);
      expect(readSecretCalls).toBe(0);
    } finally {
      pg.query = origQuery;
    }
  });

  test("preserves RBAC, immediate revocation, managed headers, malformed rows, tombstones, and fallback compatibility", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;

    const secretMap = new Map<
      string,
      { encryptedValue: string; revokedAt: Date | null } | null
    >();
    let readSecretCalls = 0;
    const reader: CredentialSecretReader = {
      readSecret: async (id: string) => {
        readSecretCalls += 1;
        return secretMap.get(id) ?? null;
      },
    };
    secretMap.set("cred-priv-1", {
      encryptedValue: await encryptSecret(
        TEST_ENCRYPTION_KEY,
        "Bearer private-secret",
      ),
      revokedAt: null,
    });
    const revokableCipher = await encryptSecret(
      TEST_ENCRYPTION_KEY,
      "Bearer initial-secret",
    );
    secretMap.set("cred-rev-1", {
      encryptedValue: revokableCipher,
      revokedAt: null,
    });

    const managedConfig: ManagedAgentConfig = {
      endpoint: new URL("https://Managed.Example.com/bot/"),
      alsoRun: new URL("https://also.example.com/harness"),
      token: "deploy-managed-token",
    };

    await db.insert(agents).values([
      {
        id: "ag-private-remote",
        name: "Private Remote",
        type: "remote_ag_ui",
        configuration: {
          endpoint: "https://private.example.com/ag-ui",
          auth: { header: "Authorization", credentialId: "cred-priv-1" },
        },
      },
      {
        id: "ag-revokable",
        name: "Revokable Remote",
        type: "remote_ag_ui",
        configuration: {
          endpoint: "https://revokable.example.com/ag-ui",
          auth: { header: "Authorization", credentialId: "cred-rev-1" },
        },
      },
      {
        id: "ag-managed",
        name: "Managed Bot",
        type: "remote_ag_ui",
        configuration: {
          endpoint: "https://managed.example.com/bot",
        },
      },
      {
        id: "ag-malformed",
        name: "Broken Config",
        type: "remote_ag_ui",
        configuration: { notAnEndpoint: true },
      },
      {
        id: "ag-deleted-member",
        name: "Deleted With History",
        type: "built_in",
        configuration: { model: "gpt-4o-mini" },
      },
      {
        id: "ag-deleted-stranger",
        name: "Deleted Without History",
        type: "built_in",
        configuration: { model: "gpt-4o-mini" },
      },
    ]);

    await db.insert(agentProfiles).values([
      {
        agentId: "ag-private-remote",
        ownerUserId: "u-owner",
        title: "Private Remote",
        roleDescription: "private",
        avatarSeed: "priv",
        visibility: "private",
      },
      {
        agentId: "ag-revokable",
        ownerUserId: "u-owner",
        title: "Revokable Remote",
        roleDescription: "revokable",
        avatarSeed: "rev",
        visibility: "public",
      },
      {
        agentId: "ag-managed",
        ownerUserId: "u-owner",
        title: "Managed Bot",
        roleDescription: "managed",
        avatarSeed: "mgr",
        visibility: "public",
      },
      {
        agentId: "ag-malformed",
        ownerUserId: "u-owner",
        title: "Broken",
        roleDescription: "broken",
        avatarSeed: "brk",
        visibility: "public",
      },
      {
        agentId: "ag-deleted-member",
        ownerUserId: "u-owner",
        title: "Deleted Member",
        roleDescription: "deleted",
        avatarSeed: "del1",
        visibility: "private",
        deletedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        agentId: "ag-deleted-stranger",
        ownerUserId: "u-owner",
        title: "Deleted Stranger",
        roleDescription: "deleted",
        avatarSeed: "del2",
        visibility: "public",
        deletedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    await db.insert(channels).values({
      id: "ch-tombstone-1",
      name: "History Channel",
      description: "history",
    });
    await db.insert(channelMemberships).values({
      channelId: "ch-tombstone-1",
      userId: "u-other",
    });
    await db.insert(channelAgents).values({
      channelId: "ch-tombstone-1",
      agentId: "ag-deleted-member",
    });

    const vault = { reader, encryptionKey: TEST_ENCRYPTION_KEY };
    const loadAgents = createRuntimeAgentLoader(db, vault, managedConfig);
    const loadAgent = createRuntimeSingleAgentLoader(db, vault, managedConfig);

    const owner = { id: "u-owner", role: "user" as const };
    const other = { id: "u-other", role: "user" as const };
    const admin = { id: "u-admin", role: "admin" as const };

    const resolver = createActorAgentResolver({
      loadAgents,
      loadAgent,
      model: createRuntimeModelStub(),
      resolveModelApiKey: async () => "sk-test",
    });

    // 1. Private visibility denial: non-owner non-admin throws CoworkerUnavailableError and NEVER decrypts secret
    readSecretCalls = 0;
    expect(await loadAgent(other, "ag-private-remote")).toBeNull();
    await expect(
      resolver.resolveAgentForActor(other, "ag-private-remote"),
    ).rejects.toBeInstanceOf(CoworkerUnavailableError);
    expect(readSecretCalls).toBe(0);

    // Owner and admin can load the private agent
    const ownerPriv = await loadAgent(owner, "ag-private-remote");
    expect(ownerPriv?.type).toBe("remote_ag_ui");
    const adminPriv = await loadAgent(admin, "ag-private-remote");
    expect(adminPriv?.type).toBe("remote_ag_ui");

    // 2. Credential revocation takes effect immediately on next load (no caching)
    const beforeRevoke = await loadAgent(owner, "ag-revokable");
    expect(
      beforeRevoke?.type === "remote_ag_ui"
        ? beforeRevoke.headers?.Authorization
        : undefined,
    ).toBe("Bearer initial-secret");
    secretMap.set("cred-rev-1", {
      encryptedValue: revokableCipher,
      revokedAt: new Date(),
    });
    const afterRevoke = await loadAgent(owner, "ag-revokable");
    expect(
      afterRevoke?.type === "remote_ag_ui"
        ? afterRevoke.headers?.Authorization
        : undefined,
    ).toBeUndefined();

    // 3. Managed endpoint header injection (canonical case & trailing slash matching)
    const managed = await loadAgent(owner, "ag-managed");
    expect(managed?.type).toBe("remote_ag_ui");
    if (managed?.type === "remote_ag_ui") {
      expect(Object.values(managed.headers ?? {})).toContain(
        "deploy-managed-token",
      );
    }

    // 4. Malformed active row returns null and throws CoworkerUnavailableError (never falls through to tombstone)
    expect(await loadAgent(owner, "ag-malformed")).toBeNull();
    await expect(
      resolver.resolveAgentForActor(owner, "ag-malformed"),
    ).rejects.toBeInstanceOf(CoworkerUnavailableError);

    // 5. Deleted tombstone with channel membership matches loadAgents exact object; without membership returns null
    const allForOther = await loadAgents(other);
    const expectedTombstone = allForOther.find(
      (a) => a.id === "ag-deleted-member",
    );
    const pg = handle.pg;
    const origQuery = pg.query.bind(pg);
    const tombstoneQueries: string[] = [];
    pg.query = (async (text: string, ...rest: unknown[]) => {
      tombstoneQueries.push(text);
      return (origQuery as (...args: unknown[]) => unknown)(text, ...rest);
    }) as typeof pg.query;
    try {
      const singleTombstone = await loadAgent(other, "ag-deleted-member");
      expect(singleTombstone).toEqual(expectedTombstone ?? null);
      expect(singleTombstone?.type).toBe("unavailable");
      expect(tombstoneQueries).toHaveLength(2);
      expect(tombstoneQueries[1]?.toLowerCase()).toContain("limit");
    } finally {
      pg.query = origQuery;
    }

    expect(await loadAgent(other, "ag-deleted-stranger")).toBeNull();
    await expect(
      resolver.resolveAgentForActor(other, "ag-deleted-stranger"),
    ).rejects.toBeInstanceOf(CoworkerUnavailableError);

    // 6. Omitting loadAgent falls back cleanly to loadAgents for legacy test doubles
    let fallbackCalls = 0;
    const legacyResolver = createActorAgentResolver({
      loadAgents: async () => {
        fallbackCalls += 1;
        return [
          {
            id: "legacy-bot",
            name: "Legacy",
            type: "built_in",
            model: "gpt-4o-mini",
            systemPrompt: "hi",
          },
        ];
      },
      model: createRuntimeModelStub(),
      resolveModelApiKey: async () => "sk-test",
    });
    const legacyAgent = await legacyResolver.resolveAgentForActor(
      owner,
      "legacy-bot",
    );
    expect(legacyAgent).toBeDefined();
    expect(fallbackCalls).toBe(1);
  });
});
