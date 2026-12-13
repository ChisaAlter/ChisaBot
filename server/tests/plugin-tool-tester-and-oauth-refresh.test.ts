import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { desc, eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createCredentialStore, encryptSecret } from "../src/credentials";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  auditEvents,
  mcpServers,
  mcpTools,
} from "../src/db/schema";
import {
  createMcpEnhancementRoutes,
  createMcpEnhancementStore,
  createPgMcpEnhancementStorage,
  McpOAuthRefreshError,
} from "../src/plugins/mcp-enhancements";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";
import type { PluginStoreOptions } from "../src/plugins/store/types";

type VendorCall = NonNullable<PluginStoreOptions["callVendor"]>;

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

describe("Admin tool tester endpoint & fail-closed MCP OAuth2 refresh", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let credStore: ReturnType<typeof createCredentialStore>;
  let enhancements: ReturnType<typeof createMcpEnhancementStore>;
  let enhancementRoutes: ReturnType<typeof createMcpEnhancementRoutes>;
  let pluginStore: ReturnType<typeof createPluginStore>;
  let adminApp: ReturnType<typeof createPluginRoutes>;
  let memberApp: ReturnType<typeof createPluginRoutes>;
  const currentNow = Date.parse("2026-12-13T12:00:00.000Z");

  let nextRefreshHandler: (
    url: string,
    init: RequestInit,
  ) => Promise<Response> = async () =>
    new Response(JSON.stringify({ access_token: "refreshed-token-1", expires_in: 3600 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  let vendorCalls: Array<{
    url: string;
    token?: string;
    extraHeaders?: Record<string, string>;
    toolName: string;
    args: Record<string, unknown>;
  }> = [];

  let nextVendorHandler: VendorCall = async (connection, toolName, args) => {
    vendorCalls.push({
      url: connection.url,
      token: connection.token,
      extraHeaders: connection.extraHeaders,
      toolName,
      args,
    });
    return {
      text: `ok:${toolName}:${JSON.stringify(args)}`,
      isError: false,
      images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
    };
  };

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    credStore = createCredentialStore(db);
    enhancements = createMcpEnhancementStore({
      storage: createPgMcpEnhancementStorage(db),
      encryptionKey: ENCRYPTION_KEY,
      now: () => currentNow,
      refreshFetch: (url, init) => nextRefreshHandler(url, init),
    });
    await enhancements.ensure();

    enhancementRoutes = createMcpEnhancementRoutes({
      store: enhancements,
      requireUser: makeRequireUser("admin"),
    });

    pluginStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: credStore,
      encryptionKey: ENCRYPTION_KEY,
      enhancements,
      policy: () => ({ allow: [] }) as never,
      callVendor: (connection, toolName, args) =>
        nextVendorHandler(connection, toolName, args),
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

    const cred = await credStore.create({
      kind: "mcp",
      provider: "acme-mcp",
      keyId: `acme-mcp-${crypto.randomUUID().slice(0, 8)}`,
      encryptedValue: await encryptSecret(ENCRYPTION_KEY, "sk-super-secret-999"),
      metadata: {},
    });

    await db.insert(mcpServers).values({
      id: "acme-mcp",
      title: "Acme MCP",
      vendor: "mcp.acme.example",
      url: "https://mcp.acme.example/sse",
      provenance: "custom",
      credentialId: cred.id,
      addedBy: "admin@example.com",
    });

    await db.insert(mcpTools).values([
      {
        serverId: "acme-mcp",
        name: "search_docs",
        description: "Search internal docs",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
          },
          required: ["query"],
        },
        effect: "read",
        destructive: false,
      },
    ]);
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("rejects non-admin users with HTTP 403 without invoking vendor", async () => {
    vendorCalls = [];
    const response = await memberApp.request(
      "/servers/acme-mcp/tools/search_docs/test",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: { query: "hello" } }),
      },
    );
    expect(response.status).toBe(403);
    expect(vendorCalls).toHaveLength(0);
  });

  test("rejects non-object args with HTTP 400", async () => {
    const response = await adminApp.request(
      "/servers/acme-mcp/tools/search_docs/test",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: ["not", "an", "object"] }),
      },
    );
    expect(response.status).toBe(400);
  });

  test("executes tool as admin without bot grant, returns latency/content/images, and writes audit row", async () => {
    vendorCalls = [];
    const response = await adminApp.request(
      "/servers/acme-mcp/tools/search_docs/test",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: { query: "oauth" } }),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      latencyMs: number;
      isError: boolean;
      text: string;
      content: Array<{ type: string }>;
      images: Array<{ mediaType: string; data: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.isError).toBe(false);
    expect(body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(body.text).toBe('ok:search_docs:{"query":"oauth"}');
    expect(body.images).toEqual([
      { mediaType: "image/png", data: "iVBORw0KGgo=" },
    ]);
    expect(body.content).toHaveLength(2);
    expect(vendorCalls).toHaveLength(1);
    expect(vendorCalls[0]?.token).toBe("sk-super-secret-999");

    const rows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "mcp.admin_tool_tested"))
      .orderBy(desc(auditEvents.createdAt))
      .limit(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.targetId).toBe("acme-mcp/search_docs");
    const payload = rows[0]?.payload as Record<string, unknown>;
    expect(payload.actor).toBe("admin@example.com");
    expect(payload.server).toBe("acme-mcp");
    expect(payload.tool).toBe("search_docs");
    expect(payload.outcome).toBe("succeeded");
  });

  test("scrubs bearer token and custom header secrets from vendor errors and audits failure", async () => {
    await enhancements.update(
      "acme-mcp",
      { customHeaders: { "X-Api-Key": "hdr-secret-xyz-123" } },
      "admin@example.com",
    );
    const prevHandler = nextVendorHandler;
    nextVendorHandler = async () => {
      throw new Error(
        "Upstream failed for sk-super-secret-999 and hdr-secret-xyz-123",
      );
    };
    try {
      const response = await adminApp.request(
        "/servers/acme-mcp/tools/search_docs/test",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ args: { query: "boom" } }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        error?: string;
      };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("[REDACTED]");
      expect(body.error).not.toContain("sk-super-secret-999");
      expect(body.error).not.toContain("hdr-secret-xyz-123");

      const rows = await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.eventType, "mcp.admin_tool_tested"))
        .orderBy(desc(auditEvents.createdAt))
        .limit(1);
      const payload = rows[0]?.payload as Record<string, unknown>;
      expect(payload.outcome).toBe("failed");
      expect(String(payload.failure)).not.toContain("sk-super-secret-999");
      expect(String(payload.failure)).not.toContain("hdr-secret-xyz-123");
    } finally {
      nextVendorHandler = prevHandler;
    }
  });

  test("resolveConnectionOverlay fails closed on HTTP 401 and invalid JSON refresh, persists lastRefreshError, and never leaks secrets in GET", async () => {
    await enhancements.update(
      "acme-mcp",
      {
        oauth: {
          authorizationUrl: "https://auth.acme.example/oauth/authorize",
          tokenUrl: "https://auth.acme.example/oauth/token",
          scopes: ["read", "write"],
          clientId: "client-acme",
          clientSecret: "oauth-client-secret-777",
          accessToken: "expired-access-token-111",
          refreshToken: "refresh-token-222",
          expiresAt: "2026-12-13T11:55:00.000Z",
        },
      },
      "admin@example.com",
    );

    // 1. HTTP 401 refresh error must fail closed (never attach expired token)
    nextRefreshHandler = async () =>
      new Response("unauthorized", { status: 401 });

    let caught: unknown;
    try {
      await enhancements.resolveConnectionOverlay("acme-mcp");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(McpOAuthRefreshError);
    expect((caught as McpOAuthRefreshError).httpStatus).toBe(401);

    const viewAfter401 = await enhancements.getView("acme-mcp");
    expect(viewAfter401.oauth?.lastRefreshError).toContain("HTTP 401");
    expect(viewAfter401.oauth?.lastRefreshErrorAt).toBeTruthy();

    // Ensure GET endpoint never exposes secrets
    const getRes = await enhancementRoutes.request("/acme-mcp");
    expect(getRes.status).toBe(200);
    const rawJson = await getRes.text();
    expect(rawJson).not.toContain("oauth-client-secret-777");
    expect(rawJson).not.toContain("expired-access-token-111");
    expect(rawJson).not.toContain("refresh-token-222");
    expect(rawJson).toContain("HTTP 401");

    // Admin tool test also fails closed without invoking vendor with expired token
    vendorCalls = [];
    const testRes = await adminApp.request(
      "/servers/acme-mcp/tools/search_docs/test",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: { query: "after-401" } }),
      },
    );
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { ok: boolean; error?: string };
    expect(testBody.ok).toBe(false);
    expect(testBody.error).toContain("HTTP 401");
    expect(vendorCalls).toHaveLength(0);

    // 2. Invalid JSON body must fail closed
    nextRefreshHandler = async () =>
      new Response("{not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await expect(
      enhancements.resolveConnectionOverlay("acme-mcp"),
    ).rejects.toThrow(McpOAuthRefreshError);
    const viewAfterBadJson = await enhancements.getView("acme-mcp");
    expect(viewAfterBadJson.oauth?.lastRefreshError).toContain("JSON");

    // 3. Missing access_token must fail closed
    nextRefreshHandler = async () =>
      new Response(JSON.stringify({ token_type: "Bearer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await expect(
      enhancements.resolveConnectionOverlay("acme-mcp"),
    ).rejects.toThrow(McpOAuthRefreshError);
    const viewAfterMissing = await enhancements.getView("acme-mcp");
    expect(viewAfterMissing.oauth?.lastRefreshError).toContain("access_token");

    // 4. Successful refresh updates token, clears lastRefreshError, and attaches fresh Bearer header
    nextRefreshHandler = async () =>
      new Response(
        JSON.stringify({
          access_token: "fresh-access-token-999",
          refresh_token: "fresh-refresh-token-888",
          expires_in: 7200,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const overlay = await enhancements.resolveConnectionOverlay("acme-mcp");
    expect(overlay.extraHeaders.Authorization).toBe(
      "Bearer fresh-access-token-999",
    );
    const viewAfterOk = await enhancements.getView("acme-mcp");
    expect(viewAfterOk.oauth?.lastRefreshError).toBeNull();
    expect(viewAfterOk.oauth?.lastRefreshErrorAt).toBeNull();
    expect(viewAfterOk.oauth?.hasToken).toBe(true);
  });
});
