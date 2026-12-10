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
  mcpServers,
  pluginGrants,
} from "../src/db/schema";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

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

describe("PATCH /api/plugins/servers/:id and store.updateServer", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let credentialStore: ReturnType<typeof createCredentialStore>;
  let pluginStore: ReturnType<typeof createPluginStore>;
  let adminApp: ReturnType<typeof createPluginRoutes>;
  let memberApp: ReturnType<typeof createPluginRoutes>;
  let credSeq = 0;

  async function seedMcpCredential(serverId: string, plaintext: string) {
    credSeq += 1;
    return credentialStore.create({
      kind: "mcp",
      provider: serverId,
      keyId: `mcp-${serverId}-${credSeq}`,
      encryptedValue: await encryptSecret(ENCRYPTION_KEY, plaintext),
      metadata: { server: serverId },
    });
  }

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    credentialStore = createCredentialStore(db);
    pluginStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: credentialStore,
      encryptionKey: ENCRYPTION_KEY,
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

  test("enforces admin role, 404 for unknown server, and 400 for malformed bodies", async () => {
    const nonAdminRes = await memberApp.request("/servers/does-not-exist", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: "abc" }),
    });
    expect(nonAdminRes.status).toBe(403);

    const notFoundRes = await adminApp.request("/servers/does-not-exist", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: "abc" }),
    });
    expect(notFoundRes.status).toBe(404);

    // Insert a custom server to test body validation
    await db.insert(mcpServers).values({
      id: "val-server",
      title: "Validation Server",
      vendor: "example.com",
      url: "https://mcp.example.com/mcp",
      provenance: "custom",
      credentialId: null,
      addedBy: "admin@example.com",
    });

    const emptyRes = await adminApp.request("/servers/val-server", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyRes.status).toBe(400);

    const badCredRes = await adminApp.request("/servers/val-server", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: "   " }),
    });
    expect(badCredRes.status).toBe(400);

    const badHostRes = await adminApp.request("/servers/val-server", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceHost: 12345 }),
    });
    expect(badHostRes.status).toBe(400);
  });

  test("rotates credential on curated deployment-bearer server, revokes old credential, writes audit events, preserves grants, and omits plaintext", async () => {
    const serverId = "parallel-authenticated";
    const oldSecret = "sk-old-super-secret-token-12345";
    const newSecret = "sk-new-super-secret-token-67890";
    const oldCred = await seedMcpCredential(serverId, oldSecret);
    const newCred = await seedMcpCredential(serverId, newSecret);

    await db.insert(mcpServers).values({
      id: serverId,
      title: "Parallel Search (API key)",
      vendor: "Parallel",
      url: "https://search.parallel.ai/mcp",
      provenance: "first-party",
      credentialId: oldCred.id,
      addedBy: "admin@example.com",
    });

    await db.insert(agents).values({
      id: "bot-alpha",
      name: "Alpha Bot",
      type: "built_in",
      configuration: {},
    });

    await db.insert(pluginGrants).values({
      kind: "mcp",
      ref: `${serverId}/web_search`,
      agentId: "bot-alpha",
      grantedBy: "admin@example.com",
    });

    const res = await adminApp.request(`/servers/${serverId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: newCred.id }),
    });
    expect(res.status).toBe(200);
    const rawBody = await res.text();
    expect(rawBody).not.toContain(oldSecret);
    expect(rawBody).not.toContain(newSecret);

    const parsed = JSON.parse(rawBody) as {
      server: { id: string; hasCredential: boolean };
    };
    expect(parsed.server.id).toBe(serverId);
    expect(parsed.server.hasCredential).toBe(true);

    // Server row points to new credential
    const [serverRow] = await db
      .select({ credentialId: mcpServers.credentialId })
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId));
    expect(serverRow?.credentialId).toBe(newCred.id);

    // Previous credential is revoked in vault; new credential remains active
    const [oldCredRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, oldCred.id));
    expect(oldCredRow?.revokedAt).not.toBeNull();

    const [newCredRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, newCred.id));
    expect(newCredRow?.revokedAt).toBeNull();

    // Bot tool grants are preserved
    const grants = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.ref, `${serverId}/web_search`));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.agentId).toBe("bot-alpha");

    // Audit events recorded for credential revocation and server update
    const events = await db.select().from(auditEvents);
    const revokedEvent = events.find(
      (e) =>
        e.eventType === "credential.revoked" && e.targetId === oldCred.id,
    );
    expect(revokedEvent).toBeDefined();

    const updatedEvent = events.find(
      (e) =>
        e.eventType === "configuration.changed" &&
        e.targetId === serverId &&
        (e.payload as { change?: string })?.change === "mcp_server_updated",
    );
    expect(updatedEvent).toBeDefined();
    expect(
      (updatedEvent?.payload as { changedFields?: string[] })?.changedFields,
    ).toContain("credentialId");
  });

  test("rotates credential on custom server and rejects instanceHost on custom server", async () => {
    const serverId = "custom-rotate";
    const oldCred = await seedMcpCredential(serverId, "custom-old-secret");
    const newCred = await seedMcpCredential(serverId, "custom-new-secret");

    await db.insert(mcpServers).values({
      id: serverId,
      title: "Custom Rotate",
      vendor: "mcp.example.com",
      url: "https://mcp.example.com/sse",
      provenance: "custom",
      credentialId: oldCred.id,
      addedBy: "admin@example.com",
    });

    const hostRes = await adminApp.request(`/servers/${serverId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceHost: "https://other.example.com" }),
    });
    expect(hostRes.status).toBe(400);

    const credRes = await adminApp.request(`/servers/${serverId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: newCred.id }),
    });
    expect(credRes.status).toBe(200);

    const [oldCredRow] = await db
      .select({ revokedAt: credentialRows.revokedAt })
      .from(credentialRows)
      .where(eq(credentialRows.id, oldCred.id));
    expect(oldCredRow?.revokedAt).not.toBeNull();
  });

  test("rejects brokered, builtin, device, and non-credentialed servers with 400", async () => {
    // Device server
    await db.insert(mcpServers).values({
      id: "device-local-1",
      title: "Local Device MCP",
      vendor: "device:pc-1",
      url: "device://pc-1/stdio",
      provenance: "device",
      credentialId: null,
      addedBy: "admin@example.com",
    });

    // Brokered (Composio) server
    await db.insert(mcpServers).values({
      id: "composio-github",
      title: "GitHub (Composio)",
      vendor: "Composio",
      url: "composio://github",
      provenance: "composio",
      credentialId: null,
      authScheme: "OAUTH2",
      addedBy: "admin@example.com",
    });

    // Builtin server
    await db.insert(mcpServers).values({
      id: "routines",
      title: "Routines",
      vendor: "ChisaBot",
      url: "builtin://routines",
      provenance: "first-party",
      credentialId: null,
      addedBy: "admin@example.com",
    });

    // Curated server with auth.kind === "none"
    await db.insert(mcpServers).values({
      id: "parallel",
      title: "Parallel Search",
      vendor: "Parallel",
      url: "https://search.parallel.ai/mcp",
      provenance: "first-party",
      credentialId: null,
      addedBy: "admin@example.com",
    });

    for (const id of ["device-local-1", "composio-github", "routines"]) {
      const cred = await seedMcpCredential(id, `tok-${id}`);
      const res = await adminApp.request(`/servers/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentialId: cred.id }),
      });
      expect(res.status).toBe(400);
    }

    const noneCred = await seedMcpCredential("parallel", "tok-parallel");
    const noneRes = await adminApp.request("/servers/parallel", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: noneCred.id }),
    });
    expect(noneRes.status).toBe(400);
  });
});
