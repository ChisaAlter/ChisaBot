import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createCredentialStore, encryptSecret } from "../src/credentials";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  agents,
  auditEvents,
  credentials as credentialRows,
  devices,
  mcpServers,
  pluginGrants,
} from "../src/db/schema";
import {
  createMcpEnhancementStore,
  createPgMcpEnhancementStorage,
} from "../src/plugins/mcp-enhancements";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";

const ENCRYPTION_KEY = "test-encryption-key-32-bytes-0000";

function makeRequireUser(role: "admin" | "member"): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (context, next) => {
    context.set("actor", {
      id: role === "admin" ? "admin-1" : "member-1",
      email: `${role}@example.com`,
      name: role,
      role,
    } as AppVariables["actor"]);
    await next();
  };
}

describe("PATCH /servers/:id & POST /servers/device", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let credStore: ReturnType<typeof createCredentialStore>;
  let enhancements: ReturnType<typeof createMcpEnhancementStore>;
  let pluginStore: ReturnType<typeof createPluginStore>;
  let adminApp: ReturnType<typeof createPluginRoutes>;
  let memberApp: ReturnType<typeof createPluginRoutes>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    await db.insert(agents).values([
      { id: "bot-alpha", name: "Alpha", type: "built_in", configuration: {} },
      { id: "bot-beta", name: "Beta", type: "built_in", configuration: {} },
      { id: "bot-gamma", name: "Gamma", type: "built_in", configuration: {} },
    ]);

    await db.insert(devices).values([
      {
        id: "dev-mac-1",
        ownerUserId: "admin-1",
        name: "Mac Studio",
        platform: "darwin",
        tokenHash: "hash-active-1",
        capabilities: {},
        allowedRoots: {} as Record<string, unknown>,
        revokedAt: null,
      },
      {
        id: "dev-revoked-1",
        ownerUserId: "admin-1",
        name: "Old Laptop",
        platform: "darwin",
        tokenHash: "hash-revoked-1",
        capabilities: {},
        allowedRoots: {} as Record<string, unknown>,
        revokedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);

    credStore = createCredentialStore(db);
    enhancements = createMcpEnhancementStore({
      storage: createPgMcpEnhancementStorage(db),
      encryptionKey: ENCRYPTION_KEY,
    });
    await enhancements.ensure();

    pluginStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: credStore,
      encryptionKey: ENCRYPTION_KEY,
      enhancements,
      policy: () => ({ allow: [] }) as never,
    });

    adminApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("admin"),
      async () => true,
    );
    memberApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("member"),
      async () => true,
    );
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  async function issueMcpCredential(provider: string, secret: string) {
    const encryptedValue = await encryptSecret(ENCRYPTION_KEY, secret);
    return credStore.create({
      kind: "mcp",
      provider,
      keyId: `${provider}-${crypto.randomUUID().slice(0, 8)}`,
      encryptedValue,
      metadata: {},
    });
  }

  test("updates custom server title, same-origin URL, transport, headers, and rotates credential while preserving pluginGrants", async () => {
    const cred1 = await issueMcpCredential("acme-kb", "tok-initial-111");
    await db.insert(mcpServers).values({
      id: "acme-kb",
      title: "Acme KB",
      vendor: "mcp.acme.example",
      url: "https://mcp.acme.example/v1",
      provenance: "custom",
      credentialId: cred1.id,
      addedBy: "admin@example.com",
    });
    await db.insert(pluginGrants).values({
      agentId: "bot-alpha",
      kind: "mcp",
      ref: "acme-kb/search_docs",
      grantedBy: "admin@example.com",
    });

    const cred2 = await issueMcpCredential("acme-kb", "tok-rotated-222");
    const res = await adminApp.request("/servers/acme-kb", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Acme Knowledge Base",
        url: "https://mcp.acme.example/v2",
        credentialId: cred2.id,
        transport: "sse",
        customHeaders: { "X-Workspace": "prod" },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      server: { id: string; title: string; url: string; hasCredential: boolean };
    };
    expect(body.server.title).toBe("Acme Knowledge Base");
    expect(body.server.url).toBe("https://mcp.acme.example/v2");
    expect(body.server.hasCredential).toBe(true);

    // Grants must remain intact
    const grants = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.ref, "acme-kb/search_docs"));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.agentId).toBe("bot-alpha");

    // Old credential must be revoked; new credential remains live
    const [oldCredRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, cred1.id));
    expect(oldCredRow?.revokedAt).not.toBeNull();

    const [newCredRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, cred2.id));
    expect(newCredRow?.revokedAt).toBeNull();

    // Enhancement transport + headers updated
    const overlay = await enhancements.resolveConnectionOverlay("acme-kb");
    expect(overlay.transport).toBe("sse");
    expect(overlay.extraHeaders["X-Workspace"]).toBe("prod");

    // Audit trail recorded both credential revocation and server update
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetId, "acme-kb"));
    expect(
      events.some(
        (event) =>
          event.eventType === "configuration.changed" &&
          (event.payload as { change?: string }).change === "mcp_server_updated",
      ),
    ).toBe(true);
  });

  test("enforces origin-change credential safety on custom server URL updates", async () => {
    const credOld = await issueMcpCredential("origin-test", "tok-old-origin");
    await db.insert(mcpServers).values({
      id: "origin-test",
      title: "Origin Test",
      vendor: "old.example.com",
      url: "https://old.example.com/mcp",
      provenance: "custom",
      credentialId: credOld.id,
      addedBy: "admin@example.com",
    });
    await enhancements.update(
      "origin-test",
      { customHeaders: { "X-Secret": "old-secret" } },
      "admin@example.com",
    );
    await db.insert(pluginGrants).values({
      agentId: "bot-beta",
      kind: "mcp",
      ref: "origin-test/list_items",
      grantedBy: "admin@example.com",
    });

    // Changing origin without clearCredentials or new credentialId must be rejected
    const refused = await adminApp.request("/servers/origin-test", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://new.example.net/mcp",
      }),
    });
    expect(refused.status).toBe(400);

    // Passing the same credentialId must also be rejected on origin change
    const refusedSameCred = await adminApp.request("/servers/origin-test", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://new.example.net/mcp",
        credentialId: credOld.id,
      }),
    });
    expect(refusedSameCred.status).toBe(400);

    // Explicitly clearing credentials allows the origin change, revokes old cred, clears headers, preserves grants
    const allowed = await adminApp.request("/servers/origin-test", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://new.example.net/mcp",
        clearCredentials: true,
      }),
    });
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as {
      server: { url: string; hasCredential: boolean };
    };
    expect(body.server.url).toBe("https://new.example.net/mcp");
    expect(body.server.hasCredential).toBe(false);

    const [oldRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, credOld.id));
    expect(oldRow?.revokedAt).not.toBeNull();

    expect(await enhancements.hasCredentials("origin-test")).toBe(false);

    const grants = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.ref, "origin-test/list_items"));
    expect(grants).toHaveLength(1);
  });

  test("rotates credential on a curated first-party server while preserving grants and rejecting custom-only fields", async () => {
    const cred1 = await issueMcpCredential("amap", "amap-key-1");
    await db.insert(mcpServers).values({
      id: "amap",
      title: "高德地图",
      vendor: "高德",
      url: "https://mcp.amap.com/mcp",
      provenance: "first-party",
      credentialId: cred1.id,
      addedBy: "admin@example.com",
    });
    await db.insert(pluginGrants).values({
      agentId: "bot-gamma",
      kind: "mcp",
      ref: "amap/maps_geo",
      grantedBy: "admin@example.com",
    });

    // Rejects custom-only fields on curated server
    const badPatch = await adminApp.request("/servers/amap", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://evil.example.com/mcp" }),
    });
    expect(badPatch.status).toBe(400);

    // Rotates credentialId cleanly
    const cred2 = await issueMcpCredential("amap", "amap-key-2");
    const okPatch = await adminApp.request("/servers/amap", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: cred2.id }),
    });
    expect(okPatch.status).toBe(200);

    const [oldRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, cred1.id));
    expect(oldRow?.revokedAt).not.toBeNull();

    const grants = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.ref, "amap/maps_geo"));
    expect(grants).toHaveLength(1);
  });

  test("enforces admin guard and 404/400 validation on PATCH /servers/:id", async () => {
    const forbidden = await memberApp.request("/servers/acme-kb", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Nope" }),
    });
    expect(forbidden.status).toBe(403);

    const notFound = await adminApp.request("/servers/does-not-exist", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Nope" }),
    });
    expect(notFound.status).toBe(404);

    const emptyPatch = await adminApp.request("/servers/acme-kb", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyPatch.status).toBe(400);
  });

  test("POST /servers/device registers paired-PC stdio server metadata with provenance device", async () => {
    const forbidden = await memberApp.request("/servers/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "local-fs",
        title: "Local Filesystem",
        deviceId: "dev-mac-1",
        source: "npx -y @modelcontextprotocol/server-filesystem",
      }),
    });
    expect(forbidden.status).toBe(403);

    const res = await adminApp.request("/servers/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "local-fs",
        title: "Local Filesystem",
        deviceId: "dev-mac-1",
        source: "npx -y @modelcontextprotocol/server-filesystem",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      server: { id: string; title: string; provenance: string; url: string };
    };
    expect(body.server.id).toBe("local-fs");
    expect(body.server.provenance).toBe("device");
    expect(body.server.url).toContain("device://dev-mac-1/");

    // Reject synthetic "paired-pc", unknown, and revoked device IDs with HTTP 400 and zero DB writes.
    for (const [badServerId, badDeviceId] of [
      ["phantom-paired", "paired-pc"],
      ["phantom-missing", "dev-does-not-exist"],
      ["phantom-revoked", "dev-revoked-1"],
    ] as const) {
      const rejected = await adminApp.request("/servers/device", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: badServerId,
          title: "Should Fail",
          deviceId: badDeviceId,
          source: "npx -y @modelcontextprotocol/server-filesystem",
        }),
      });
      expect(rejected.status).toBe(400);
      const rows = await db
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, badServerId));
      expect(rows).toHaveLength(0);
    }

    // PATCH on a device-provenance server is refused
    const patchDevice = await adminApp.request("/servers/local-fs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Renamed" }),
    });
    expect(patchDevice.status).toBe(400);
  });
});
