import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { withToolImageCollector } from "../src/conversations/tool-images";
import type {
  CredentialSecretReader,
  CredentialStore,
} from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  agentProfiles,
  agents,
  mcpServers,
  mcpTools,
  pluginGrants,
  users,
} from "../src/db/schema";
import {
  formatResourceContents,
  MAX_RESULT_CHARS,
  readResource,
} from "../src/plugins/mcp";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";
import { grantedTools, REFUSAL_MARKER } from "../src/plugins/tools";
import { markUntrusted } from "../src/untrusted-content";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

// Valid 1x1 transparent PNG
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

let handle: PgliteDatabaseHandle | null = null;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });

  await handle.db.insert(users).values({
    id: "u-res-1",
    email: "res@example.com",
    name: "Res User",
  });
  await handle.db.insert(agents).values([
    {
      id: "bot-with-mcp",
      name: "MCP Bot",
      type: "built_in",
      configuration: { model: "gpt-4o-mini" },
    },
    {
      id: "bot-no-mcp",
      name: "Plain Bot",
      type: "built_in",
      configuration: { model: "gpt-4o-mini" },
    },
    {
      id: "bot-device-only",
      name: "Device Bot",
      type: "built_in",
      configuration: { model: "gpt-4o-mini" },
    },
  ]);
  await handle.db.insert(agentProfiles).values([
    {
      agentId: "bot-with-mcp",
      ownerUserId: "u-res-1",
      title: "MCP Bot",
      roleDescription: "mcp",
      avatarSeed: "m1",
      visibility: "public",
    },
    {
      agentId: "bot-no-mcp",
      ownerUserId: "u-res-1",
      title: "Plain Bot",
      roleDescription: "plain",
      avatarSeed: "m2",
      visibility: "public",
    },
    {
      agentId: "bot-device-only",
      ownerUserId: "u-res-1",
      title: "Device Bot",
      roleDescription: "dev",
      avatarSeed: "m3",
      visibility: "public",
    },
  ]);

  await handle.db.insert(mcpServers).values([
    {
      id: "srv-remote-mcp",
      vendor: "custom",
      title: "Docs MCP",
      url: "https://mcp.example.com/mcp",
      provenance: "custom",
    },
    {
      id: "srv-ungranted-mcp",
      vendor: "custom",
      title: "Other MCP",
      url: "https://other.example.com/mcp",
      provenance: "custom",
    },
    {
      id: "srv-device-mcp",
      vendor: "custom",
      title: "Device MCP",
      url: "https://device.example.com/mcp",
      provenance: "device",
    },
    {
      id: "srv-composio",
      vendor: "composio",
      title: "Composio App",
      url: "composio://github",
      provenance: "composio",
    },
  ]);

  await handle.db.insert(mcpTools).values([
    {
      serverId: "srv-remote-mcp",
      name: "search_docs",
      description: "Search docs",
      inputSchema: { type: "object", properties: {} },
      effect: "read",
    },
    {
      serverId: "srv-ungranted-mcp",
      name: "read_secret",
      description: "Read secret",
      inputSchema: { type: "object", properties: {} },
      effect: "read",
    },
    {
      serverId: "srv-device-mcp",
      name: "local_tool",
      description: "Local tool",
      inputSchema: { type: "object", properties: {} },
      effect: "read",
    },
    {
      serverId: "srv-composio",
      name: "list_repos",
      description: "List repos",
      inputSchema: { type: "object", properties: {} },
      effect: "read",
    },
  ]);

  await handle.db.insert(pluginGrants).values([
    {
      kind: "mcp",
      ref: "srv-remote-mcp/search_docs",
      agentId: "bot-with-mcp",
      grantedBy: "u-res-1",
    },
    {
      kind: "mcp",
      ref: "srv-composio/list_repos",
      agentId: "bot-with-mcp",
      grantedBy: "u-res-1",
    },
    {
      kind: "mcp",
      ref: "srv-device-mcp/local_tool",
      agentId: "bot-device-only",
      grantedBy: "u-res-1",
    },
  ]);
}, 30_000);

afterAll(async () => {
  await handle?.close();
  handle = null;
});

function createStubCredentials(): CredentialStore & CredentialSecretReader {
  return {
    get: async () => null,
    readSecret: async () => null,
    list: async () => [],
  } as unknown as CredentialStore & CredentialSecretReader;
}

describe("MCP readResource formatting and SSRF guard", () => {
  test("formatResourceContents truncates long text visibly, validates image blobs, rejects SVG, and summarizes non-image binaries", () => {
    const huge = "A".repeat(MAX_RESULT_CHARS + 500);
    const truncatedRes = formatResourceContents([
      { uri: "doc://huge", mimeType: "text/plain", text: huge },
    ]);
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.text).toContain(
      `[truncated: the resource returned ${huge.length} characters]`,
    );

    const mixedRes = formatResourceContents([
      { uri: "doc://note", mimeType: "text/markdown", text: "# Architecture" },
      { uri: "doc://img", mimeType: "image/png", blob: VALID_PNG_BASE64 },
      {
        uri: "doc://bad-svg",
        mimeType: "image/svg+xml",
        blob: Buffer.from("<svg></svg>").toString("base64"),
      },
      {
        uri: "doc://bin",
        mimeType: "application/pdf",
        blob: Buffer.from("%PDF-1.7").toString("base64"),
      },
    ]);
    expect(mixedRes.truncated).toBe(false);
    expect(mixedRes.images).toHaveLength(1);
    expect(mixedRes.images[0]?.mediaType).toBe("image/png");
    expect(mixedRes.text).toContain("# Architecture");
    expect(mixedRes.text).toContain("[binary resource: application/pdf]");
    expect(mixedRes.text).toContain("未通过安全校验");
    expect(mixedRes.text).not.toContain("%PDF");

    const emptyRes = formatResourceContents([]);
    expect(emptyRes.text).toBe("The resource returned no content.");
    expect(emptyRes.images).toHaveLength(0);
  });

  test("readResource blocks private/loopback URLs via withClient SSRF pinning", async () => {
    await expect(
      readResource({ url: "http://127.0.0.1:19999/mcp" }, "file:///etc/hosts"),
    ).rejects.toThrow();
  });
});

describe("PluginStore.readResource governance and grantedTools read_mcp_resource bridge", () => {
  test("enforces grants, rejects device and non-MCP transports, enforces policy, and writes audit rows", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const audits: AuditEventInput[] = [];
    const auditStore: AuditStore = {
      insert: async (event) => {
        audits.push(event);
      },
    };
    let policyAllow = true;
    const store = createPluginStore({
      database: handle.db,
      auditStore,
      credentials: createStubCredentials(),
      encryptionKey: TEST_ENCRYPTION_KEY,
      policy: () => ({
        mode: "enforce",
        allow: policyAllow ? ["true"] : [],
        deny: policyAllow ? [] : ["true"],
      }),
    });

    // 1. Granted remote MCP server succeeds and audits outcome
    const readCalls: { url: string; uri: string }[] = [];
    const ok = await store.readResource({
      serverId: "srv-remote-mcp",
      uri: "docs://guide/intro",
      botId: "bot-with-mcp",
      actorId: "u-res-1",
      readVendorResource: async (conn, uri) => {
        readCalls.push({ url: conn.url, uri });
        return {
          text: "Hello from MCP resource",
          isError: false,
          truncated: false,
          images: [{ mediaType: "image/png", data: VALID_PNG_BASE64 }],
        };
      },
    });
    expect(ok.text).toBe("Hello from MCP resource");
    expect(ok.images).toHaveLength(1);
    expect(readCalls).toEqual([
      { url: "https://mcp.example.com/mcp", uri: "docs://guide/intro" },
    ]);
    expect(audits.length).toBeGreaterThanOrEqual(1);

    // 2. Ungranted server is refused at grant layer and writes refusal audit
    const auditsBeforeUngranted = audits.length;
    await expect(
      store.readResource({
        serverId: "srv-ungranted-mcp",
        uri: "docs://secret",
        botId: "bot-with-mcp",
        actorId: "u-res-1",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(audits.length).toBeGreaterThan(auditsBeforeUngranted);
    expect(
      (audits.at(-1)?.payload as { refusal?: string })?.refusal,
    ).toBe("not_granted");

    // 3. Device-scoped MCP server is refused cleanly and audited
    await expect(
      store.readResource({
        serverId: "srv-device-mcp",
        uri: "local://file",
        botId: "bot-device-only",
        actorId: "u-res-1",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(
      (audits.at(-1)?.payload as { refusal?: string })?.refusal,
    ).toBe("device_mcp_unsupported");

    // 4. Non-MCP transport (Composio) is refused cleanly and audited
    await expect(
      store.readResource({
        serverId: "srv-composio",
        uri: "composio://repo/1",
        botId: "bot-with-mcp",
        actorId: "u-res-1",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(
      (audits.at(-1)?.payload as { refusal?: string })?.refusal,
    ).toBe("unsupported_transport");

    // 5. Policy denial blocks readResource even for granted remote MCP server
    policyAllow = false;
    await expect(
      store.readResource({
        serverId: "srv-remote-mcp",
        uri: "docs://blocked",
        botId: "bot-with-mcp",
        actorId: "u-res-1",
        readVendorResource: async () => {
          throw new Error("should not reach vendor when policy denies");
        },
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
  });

  test("grantedTools exposes read_mcp_resource only for Bots with remote MCP grants, wraps output in markUntrusted, and emits images", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const audits: AuditEventInput[] = [];
    const baseStore = createPluginStore({
      database: handle.db,
      auditStore: {
        insert: async (e) => {
          audits.push(e);
        },
      },
      credentials: createStubCredentials(),
      encryptionKey: TEST_ENCRYPTION_KEY,
      policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    });

    // Bot without MCP grants does NOT receive read_mcp_resource
    const plainTools = await grantedTools({
      store: baseStore,
      botId: "bot-no-mcp",
      actorId: "u-res-1",
    });
    expect(plainTools.some((t) => t.name === "read_mcp_resource")).toBe(false);

    // Bot with only device-scoped MCP grants does NOT receive read_mcp_resource
    const deviceTools = await grantedTools({
      store: baseStore,
      botId: "bot-device-only",
      actorId: "u-res-1",
    });
    expect(deviceTools.some((t) => t.name === "read_mcp_resource")).toBe(false);

    // Bot with remote MCP grant receives read_mcp_resource (effect: "read")
    const wrappedStore = {
      ...baseStore,
      readResource: (
        input: Parameters<typeof baseStore.readResource>[0],
      ) =>
        baseStore.readResource({
          ...input,
          readVendorResource: async (_conn, uri) => ({
            text: `Resource body for ${uri}`,
            isError: false,
            truncated: false,
            images: [{ mediaType: "image/png", data: VALID_PNG_BASE64 }],
          }),
        }),
    };
    const mcpBotTools = await grantedTools({
      store: wrappedStore,
      botId: "bot-with-mcp",
      actorId: "u-res-1",
    });
    const readTool = mcpBotTools.find((t) => t.name === "read_mcp_resource");
    expect(readTool).toBeDefined();
    expect(readTool?.effect).toBe("read");
    expect(readTool?.description).toContain("srv-remote-mcp");
    expect(readTool?.description).not.toContain("srv-composio");

    // Execution wraps text in markUntrusted and emits validated images
    const collected = await withToolImageCollector(
      { supportsImages: true },
      async () =>
        String(
          await readTool?.execute({
            serverId: "srv-remote-mcp",
            uri: "docs://page/1",
          }),
        ),
    );
    expect(collected.content).toBe(
      markUntrusted("Resource body for docs://page/1", "connector result"),
    );
    expect(collected.images).toHaveLength(1);
    expect(collected.images?.[0]?.mediaType).toBe("image/png");

    // Calling read_mcp_resource with an ungranted server returns REFUSAL_MARKER
    const refused = await readTool?.execute({
      serverId: "srv-ungranted-mcp",
      uri: "docs://secret",
    });
    expect(String(refused)).toContain(REFUSAL_MARKER);
  });
});
