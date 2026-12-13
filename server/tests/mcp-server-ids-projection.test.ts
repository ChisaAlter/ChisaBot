import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { agents, mcpServers, mcpTools, pluginGrants } from "../src/db/schema";
import { createPluginStore } from "../src/plugins/store";

describe("pluginStore.serverIds() single-column projection (PGlite)", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let pluginStore: ReturnType<typeof createPluginStore>;
  let executedSql: string[] = [];
  let recording = false;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    // Wrap underlying PGlite instance query() to capture every SQL statement executed by Drizzle
    const origPgQuery = handle.pg.query.bind(handle.pg);
    handle.pg.query = (async (sqlText: string, ...rest: unknown[]) => {
      if (recording) {
        executedSql.push(sqlText);
      }
      return (origPgQuery as (...args: unknown[]) => Promise<unknown>)(
        sqlText,
        ...rest,
      );
    }) as typeof handle.pg.query;

    pluginStore = createPluginStore({
      database: db,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: "test-encryption-key-32-bytes-0000",
      policy: () => ({ allow: [] }) as never,
    });
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("returns [] on empty mcp_servers table", async () => {
    expect(await pluginStore.serverIds()).toEqual([]);
    expect(await pluginStore.listServers()).toEqual([]);
  });

  test("matches listServers() order and executes only 1 query without touching mcp_tools or plugin_grants", async () => {
    await db.insert(agents).values({
      id: "bot-vendors-1",
      name: "Vendors Bot",
      type: "built_in",
      configuration: {},
    });

    const serversToSeed = [
      {
        id: "srv-zeta",
        vendor: "custom",
        title: "Zeta Connector",
        url: "https://zeta.example.com/mcp",
      },
      {
        id: "srv-alpha",
        vendor: "custom",
        title: "Alpha Connector",
        url: "https://alpha.example.com/mcp",
      },
      {
        id: "srv-beta",
        vendor: "custom",
        title: "Beta Connector",
        url: "https://beta.example.com/mcp",
      },
    ];
    await db.insert(mcpServers).values(serversToSeed);

    // Seed 150 mcp_tools with large JSONB schemas + grants
    const largeSchema = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          `field_${i}`,
          { type: "string", description: "D".repeat(120) },
        ]),
      ),
    };
    const toolsBatch = [];
    for (const srv of serversToSeed) {
      for (let i = 0; i < 50; i += 1) {
        toolsBatch.push({
          serverId: srv.id,
          name: `tool_${i}`,
          description: `Large tool #${i} ${"x".repeat(200)}`,
          inputSchema: largeSchema,
        });
      }
    }
    await db.insert(mcpTools).values(toolsBatch);
    await db.insert(pluginGrants).values({
      kind: "mcp",
      ref: "srv-alpha/tool_0",
      agentId: "bot-vendors-1",
    });

    // Measure listServers() query count and timing
    executedSql = [];
    recording = true;
    const tList0 = performance.now();
    const fullServers = await pluginStore.listServers();
    const listMs = performance.now() - tList0;
    const listSql = [...executedSql];
    recording = false;

    // Measure serverIds() query count and timing
    executedSql = [];
    recording = true;
    const tIds0 = performance.now();
    const ids = await pluginStore.serverIds();
    const idsMs = performance.now() - tIds0;
    const idsSql = [...executedSql];
    recording = false;

    expect(ids).toEqual(fullServers.map((s) => s.id));
    expect(ids).toEqual(["srv-alpha", "srv-beta", "srv-zeta"]);

    // Regression guard: serverIds() must issue at most 1 SQL query and never query mcp_tools/plugin_grants
    expect(idsSql.length).toBe(1);
    expect(idsSql[0]).not.toMatch(/\bmcp_tools\b/i);
    expect(idsSql[0]).not.toMatch(/\bplugin_grants\b/i);
    expect(idsSql[0]).not.toMatch(/\bbrokered_apps\b/i);

    // Confirm baseline listServers() touched mcp_tools and issued multiple queries
    expect(listSql.length).toBeGreaterThan(1);
    expect(listSql.some((q) => /\bmcp_tools\b/i.test(q))).toBe(true);
    expect(listMs).toBeGreaterThanOrEqual(0);
    expect(idsMs).toBeGreaterThanOrEqual(0);
  });

  test("rejects on query failure so callers preserve fallback handling", async () => {
    const failingStore = createPluginStore({
      database: {
        select: () => ({
          from: () => ({
            orderBy: () => Promise.reject(new Error("db connection lost")),
          }),
        }),
      } as unknown as Database,
      auditStore: createAuditStore(db),
      credentials: {} as never,
      encryptionKey: "test-encryption-key-32-bytes-0000",
      policy: () => ({ allow: [] }) as never,
    });

    await expect(failingStore.serverIds()).rejects.toThrow("db connection lost");
  });
});
