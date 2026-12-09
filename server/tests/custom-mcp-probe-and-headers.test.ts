import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { mcpServers } from "../src/db/schema";
import { McpServerError } from "../src/plugins/mcp";
import {
  createMcpEnhancementStore,
  createPgMcpEnhancementStorage,
  MAX_CUSTOM_HEADERS,
  McpEnhancementValidationError,
  validateCustomHeaders,
  validateTransportMode,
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

describe("validateCustomHeaders & validateTransportMode", () => {
  test("accepts valid headers and deduplicates case-insensitively", () => {
    const out = validateCustomHeaders({
      "X-API-Key": "val-1",
      "x-api-key": "val-2",
      "X-Tenant-Id": "tenant-a",
    });
    expect(out).toEqual({
      "x-api-key": "val-2",
      "X-Tenant-Id": "tenant-a",
    });
  });

  test("rejects forbidden header names, invalid characters, and > MAX_CUSTOM_HEADERS", () => {
    for (const forbidden of [
      "Host",
      "Connection",
      "Transfer-Encoding",
      "Content-Length",
      "Proxy-Authorization",
    ]) {
      expect(() => validateCustomHeaders({ [forbidden]: "abc" })).toThrow(
        McpEnhancementValidationError,
      );
    }
    expect(() => validateCustomHeaders({ "Bad Header": "abc" })).toThrow(
      McpEnhancementValidationError,
    );
    expect(() => validateCustomHeaders({ "X-Test": "line1\r\nline2" })).toThrow(
      McpEnhancementValidationError,
    );

    const tooMany: Record<string, string> = {};
    for (let i = 0; i <= MAX_CUSTOM_HEADERS; i += 1) {
      tooMany[`X-Header-${i}`] = `v-${i}`;
    }
    expect(() => validateCustomHeaders(tooMany)).toThrow(
      McpEnhancementValidationError,
    );
  });

  test("validates transport modes", () => {
    expect(validateTransportMode("auto")).toBe("auto");
    expect(validateTransportMode("streamable-http")).toBe("streamable-http");
    expect(validateTransportMode("sse")).toBe("sse");
    expect(() => validateTransportMode("stdio")).toThrow(
      McpEnhancementValidationError,
    );
  });
});

describe("custom MCP pre-save probe and creation-time headers/transport", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let enhancements: ReturnType<typeof createMcpEnhancementStore>;
  let pluginStore: ReturnType<typeof createPluginStore>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    enhancements = createMcpEnhancementStore({
      storage: createPgMcpEnhancementStorage(db),
      encryptionKey: ENCRYPTION_KEY,
    });
    await enhancements.ensure();

    pluginStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: ENCRYPTION_KEY,
      enhancements,
      policy: () => ({ allow: [] }) as never,
    });
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("POST /servers/custom/test enforces admin guard, SSRF URL rules, and header rules", async () => {
    const memberApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("member"),
      async () => true,
    );
    const nonAdminRes = await memberApp.request("/servers/custom/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://mcp.example.com/sse" }),
    });
    expect(nonAdminRes.status).toBe(403);

    const adminApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("admin"),
      async () => true,
    );

    for (const badUrl of [
      "http://mcp.example.com/sse",
      "https://localhost/mcp",
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://internal.local/mcp",
      "https://user:pass@mcp.example.com/mcp",
    ]) {
      const res = await adminApp.request("/servers/custom/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: badUrl }),
      });
      expect(res.status).toBe(400);
    }

    const badHeaderRes = await adminApp.request("/servers/custom/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://mcp.example.com/sse",
        customHeaders: { Host: "evil.example.com" },
      }),
    });
    expect(badHeaderRes.status).toBe(400);

    const badTransportRes = await adminApp.request("/servers/custom/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://mcp.example.com/sse",
        transport: "stdio",
      }),
    });
    expect(badTransportRes.status).toBe(400);
  });

  test("POST /servers/custom/test returns bounded tool names, latency, and resolved transport without persisting DB rows", async () => {
    const seenInputs: Array<{
      url: string;
      transport: string;
      token?: string;
      extraHeaders?: Record<string, string>;
    }> = [];

    const adminApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("admin"),
      async () => true,
      undefined,
      undefined,
      async (input) => {
        seenInputs.push(input);
        return {
          transport: "sse",
          tools: Array.from({ length: 25 }, (_, i) => ({
            name: `tool_${i}`,
            description: `Tool ${i}`,
            inputSchema: { type: "object" },
          })),
        };
      },
    );

    const res = await adminApp.request("/servers/custom/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://mcp.example.com/sse",
        transport: "auto",
        token: "sk-secret-token-1234",
        customHeaders: { "X-Tenant-Id": "tenant-secret-999" },
      }),
    });

    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      ok: boolean;
      latencyMs: number;
      transport: string;
      toolCount: number;
      toolNames: string[];
    };
    expect(payload.ok).toBe(true);
    expect(payload.transport).toBe("sse");
    expect(payload.toolCount).toBe(25);
    expect(payload.toolNames.length).toBe(20);
    expect(payload.toolNames[0]).toBe("tool_0");
    expect(typeof payload.latencyMs).toBe("number");
    expect(seenInputs).toEqual([
      {
        url: "https://mcp.example.com/sse",
        transport: "auto",
        token: "sk-secret-token-1234",
        extraHeaders: { "X-Tenant-Id": "tenant-secret-999" },
      },
    ]);

    // Must not persist any server row or enhancement record during pre-save test
    const rows = await db.select().from(mcpServers);
    expect(rows.length).toBe(0);
    const enhancementViews = await enhancements.listViews();
    expect(enhancementViews.length).toBe(0);
  });

  test("POST /servers/custom/test scrubs secrets from error messages on failure", async () => {
    const adminApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("admin"),
      async () => true,
      undefined,
      undefined,
      async () => {
        throw new McpServerError(
          "Rejected token sk-live-top-secret and header tenant-secret-xyz",
        );
      },
    );

    const res = await adminApp.request("/servers/custom/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://mcp.example.com/sse",
        token: "sk-live-top-secret",
        customHeaders: { "X-API-Key": "tenant-secret-xyz" },
      }),
    });

    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      ok: boolean;
      error: string;
      toolCount: number;
    };
    expect(payload.ok).toBe(false);
    expect(payload.toolCount).toBe(0);
    expect(payload.error).not.toContain("sk-live-top-secret");
    expect(payload.error).not.toContain("tenant-secret-xyz");
    expect(payload.error).toContain("[REDACTED]");
  });

  test("addCustomServer persists encrypted customHeaders & transport before refreshTools and rejects invalid headers before DB write", async () => {
    // Invalid header must fail before writing any row to mcp_servers
    await expect(
      pluginStore.addCustomServer({
        id: "bad-header-srv",
        title: "Bad Header Server",
        url: "https://mcp.example.com/mcp",
        customHeaders: { Host: "evil.example.com" },
        by: "admin@example.com",
      }),
    ).rejects.toThrow();

    const badRows = await db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, "bad-header-srv"));
    expect(badRows.length).toBe(0);

    // Track exact ordering: enhancements.update MUST happen before resolveConnectionOverlay (used by refreshTools)
    const callOrder: string[] = [];
    const wrappedEnhancements: ReturnType<typeof createMcpEnhancementStore> = {
      ...enhancements,
      async update(serverId, patch, actorId) {
        callOrder.push(`update:${serverId}:${patch.transport ?? ""}`);
        return enhancements.update(serverId, patch, actorId);
      },
      async resolveConnectionOverlay(serverId) {
        callOrder.push(`resolve:${serverId}`);
        return enhancements.resolveConnectionOverlay(serverId);
      },
    };

    const orderedStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: ENCRYPTION_KEY,
      enhancements: wrappedEnhancements,
      policy: () => ({ allow: [] }) as never,
    });

    // Note: refreshTools will try to connect to mcp.example.com and fail (no network in unit test),
    // which is expected — we verify ordering and that overlay was already persisted before refreshTools ran.
    await orderedStore.addCustomServer({
      id: "company-kb",
      title: "内部知识库 MCP",
      url: "https://mcp.example.com/sse",
      transport: "sse",
      customHeaders: { "X-API-Key": "super-secret-api-key" },
      by: "admin@example.com",
    });

    const updateIdx = callOrder.indexOf("update:company-kb:sse");
    const resolveIdx = callOrder.indexOf("resolve:company-kb");
    expect(updateIdx).toBeGreaterThanOrEqual(0);
    expect(resolveIdx).toBeGreaterThan(updateIdx);

    const overlay = await enhancements.resolveConnectionOverlay("company-kb");
    expect(overlay.transport).toBe("sse");
    expect(overlay.extraHeaders).toEqual({
      "X-API-Key": "super-secret-api-key",
    });

    const view = await enhancements.getView("company-kb");
    expect(view.transport).toBe("sse");
    expect(view.customHeaderKeys).toEqual(["X-API-Key"]);
  });

  test("POST /servers/custom remains backward compatible without transport or customHeaders", async () => {
    const adminApp = createPluginRoutes(
      pluginStore,
      makeRequireUser("admin"),
      async () => true,
    );

    const res = await adminApp.request("/servers/custom", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "legacy-mcp",
        title: "Legacy MCP",
        url: "https://legacy.example.com/mcp",
      }),
    });

    expect(res.status).toBe(200);
    const payload = (await res.json()) as { server: { id: string } };
    expect(payload.server.id).toBe("legacy-mcp");
  });
});
