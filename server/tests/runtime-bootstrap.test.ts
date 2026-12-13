import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { desc, eq } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import type { ActionPolicy } from "../src/computer/policy";
import { createCredentialStore } from "../src/credentials";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
  runPgliteMigrations,
} from "../src/db/pglite-client";
import { agents, auditEvents, mcpServers, mcpTools } from "../src/db/schema";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const TEST_KEY = "bootstrap-test-encryption-key-32-bytes";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

describe("runtime bootstrap (ensureAllRuntimeTables) & 3-layer plugin store", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-runtime-bootstrap-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  test("ensureAllRuntimeTables is idempotent and runtime tables read/write cleanly", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const sql = handle.db.$client;

    await ensureAllRuntimeTables(sql);
    await ensureAllRuntimeTables(sql);

    await sql.unsafe(
      "INSERT INTO chisabot_voice_turns (turn_id, call_id, user_id, bot_id, channel_id, user_text, spoken_text) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      ["vt-1", "call-1", "u-1", "bot-1", "ch-1", "你好", "你好呀"],
    );
    expect(
      await sql.unsafe(
        "SELECT turn_id, spoken_text FROM chisabot_voice_turns WHERE turn_id=$1",
        ["vt-1"],
      ),
    ).toEqual([{ turn_id: "vt-1", spoken_text: "你好呀" }]);

    await sql.unsafe(
      "INSERT INTO chisabot_dsh_pending_disposals (target_id, session_id, target_json, actor_id, run_id) VALUES ($1,$2,$3::jsonb,$4,$5)",
      ["dsh:local", "sess-1", JSON.stringify({ kind: "dsh" }), "u-1", "run-1"],
    );
    expect(
      await sql.unsafe(
        "SELECT session_id, attempts FROM chisabot_dsh_pending_disposals WHERE target_id=$1",
        ["dsh:local"],
      ),
    ).toEqual([{ session_id: "sess-1", attempts: 0 }]);

    await sql.unsafe(
      "INSERT INTO chisabot_agent_core_settings (id, deployment_default_core) VALUES ('default','builtin') ON CONFLICT (id) DO UPDATE SET deployment_default_core=EXCLUDED.deployment_default_core",
    );
    await sql.unsafe(
      "INSERT INTO chisabot_run_core_bindings (run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint) VALUES ($1,$2,$3,$4,$5,$6)",
      ["run-core-1", "th-1", "u-1", "bot-1", "native:builtin", "fp-1"],
    );
    await sql.unsafe(
      "INSERT INTO chisabot_thread_core_sessions (thread_id, owner_user_id, bot_id, canonical_target, canonical_prefix_sha256, config_fingerprint) VALUES ($1,$2,$3,$4,$5,$6)",
      ["th-1", "u-1", "bot-1", "native:builtin", "sha-1", "fp-1"],
    );
    expect(
      await sql.unsafe(
        "SELECT run_id, state FROM chisabot_run_core_bindings WHERE run_id=$1",
        ["run-core-1"],
      ),
    ).toEqual([{ run_id: "run-core-1", state: "admitted" }]);

    await sql.unsafe(
      "INSERT INTO chisabot_agent_instances (id, owner_user_id, environment_id, slug, driver, name) VALUES ($1,$2,$3,$4,$5,$6)",
      ["inst-1", "u-1", "server", "codex-main", "codex", "Codex"],
    );
    await sql.unsafe(
      "INSERT INTO chisabot_device_agent_settings (device_id, owner_user_id) VALUES ($1,$2)",
      ["dev-1", "u-1"],
    );
    await sql.unsafe(
      "INSERT INTO chisabot_local_agent_tasks (id, owner_user_id, device_id, agent_id, agent, title, task, profile, isolation, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        "task-1",
        "u-1",
        "dev-1",
        "bot-1",
        "builtin",
        "Smoke",
        "echo ok",
        "workspace",
        "worktree",
        "queued",
      ],
    );
    expect(
      await sql.unsafe(
        "SELECT id, execution_role FROM chisabot_local_agent_tasks WHERE id=$1",
        ["task-1"],
      ),
    ).toEqual([{ id: "task-1", execution_role: "subagent" }]);
  });

  test("runPgliteMigrations delegates to ensureAllRuntimeTables and respects the chisabot_local_threads guard", async () => {
    const bareDir = mkdtempSync(join(tmpdir(), "chisabot-pglite-guard-"));
    const pg = new PGlite();
    try {
      mkdirSync(join(bareDir, "meta"), { recursive: true });
      writeFileSync(
        join(bareDir, "meta", "_journal.json"),
        JSON.stringify({ version: "7", dialect: "postgresql", entries: [] }),
      );

      // Phase 1: chisabot_local_threads does not exist yet — must succeed without FK error and skip thread branch tables.
      await runPgliteMigrations(pg, bareDir);
      const before = await pg.query<{
        voice: string | null;
        branches: string | null;
        search_state: string | null;
      }>(`
        SELECT
          to_regclass('public.chisabot_voice_turns')::text AS voice,
          to_regclass('public.chisabot_thread_branch_nodes')::text AS branches,
          to_regclass('public.channel_search_index_state')::text AS search_state
      `);
      expect(before.rows[0]?.voice).toBe("chisabot_voice_turns");
      expect(before.rows[0]?.search_state).toBe("channel_search_index_state");
      expect(before.rows[0]?.branches).toBeNull();

      // Phase 2: once chisabot_local_threads exists, runPgliteMigrations creates thread branch tables cleanly.
      await pg.exec(`
        CREATE TABLE chisabot_local_threads (
          id text PRIMARY KEY,
          owner_user_id text NOT NULL,
          agent_id text NOT NULL
        );
      `);
      await runPgliteMigrations(pg, bareDir);
      const after = await pg.query<{
        nodes: string | null;
        state: string | null;
      }>(`
        SELECT
          to_regclass('public.chisabot_thread_branch_nodes')::text AS nodes,
          to_regclass('public.chisabot_thread_branch_state')::text AS state
      `);
      expect(after.rows[0]?.nodes).toBe("chisabot_thread_branch_nodes");
      expect(after.rows[0]?.state).toBe("chisabot_thread_branch_state");
    } finally {
      await pg.close();
      rmSync(bareDir, { recursive: true, force: true });
    }
  });

  test("plugin store enforces 3-layer separation (grant -> policy -> audit)", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const db = handle.db;
    const auditStore = createAuditStore(db);
    const credentials = createCredentialStore(db);

    let policy: ActionPolicy = {
      mode: "enforce",
      deny: ['mcp.effect == "write"'],
      allow: ["true"],
    };
    const vendorCalls: Array<{
      toolName: string;
      args: Record<string, unknown>;
    }> = [];
    const store = createPluginStore({
      database: db,
      auditStore,
      credentials,
      encryptionKey: TEST_KEY,
      policy: () => policy,
      callVendor: async (_conn, toolName, args) => {
        vendorCalls.push({ toolName, args });
        return { text: `ran:${toolName}`, isError: false };
      },
    });

    await db.insert(agents).values({
      id: "bot-plugin-test",
      name: "Plugin Bot",
      type: "built_in",
      configuration: {},
    });
    await db.insert(mcpServers).values({
      id: "demo",
      title: "Demo MCP",
      vendor: "custom",
      url: "https://mcp.example.com/sse",
      provenance: "custom",
    });
    await db.insert(mcpTools).values([
      {
        serverId: "demo",
        name: "read_item",
        description: "Read",
        inputSchema: {},
        effect: "read",
        destructive: false,
      },
      {
        serverId: "demo",
        name: "delete_item",
        description: "Del",
        inputSchema: {},
        effect: "write",
        destructive: true,
      },
    ]);

    // Layer 1 (Grant): default-deny before grant.
    expect(
      (await store.decide("mcp", "demo/read_item", "bot-plugin-test")).allowed,
    ).toBe(false);
    await expect(
      store.callTool({
        ref: "demo/read_item",
        args: { id: "1" },
        botId: "bot-plugin-test",
        actorId: "alice",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(vendorCalls).toHaveLength(0);

    await store.grant("mcp", "demo/read_item", "bot-plugin-test", "admin-1");
    await store.grant("mcp", "demo/delete_item", "bot-plugin-test", "admin-1");
    expect(
      (await store.decide("mcp", "demo/read_item", "bot-plugin-test")).allowed,
    ).toBe(true);
    expect(
      (await store.listForAgent("bot-plugin-test")).tools.map((t) => t.ref),
    ).toEqual(["demo/delete_item", "demo/read_item"]);

    // Layer 2 (Policy): write tool refused before vendor runs; read tool succeeds.
    await expect(
      store.callTool({
        ref: "demo/delete_item",
        args: { id: "1" },
        botId: "bot-plugin-test",
        actorId: "alice",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(vendorCalls).toHaveLength(0);

    const readRes = await store.callTool({
      ref: "demo/read_item",
      args: { id: "42" },
      botId: "bot-plugin-test",
      actorId: "alice",
    });
    expect(readRes).toEqual({ text: "ran:read_item", isError: false });
    expect(vendorCalls).toEqual([
      { toolName: "read_item", args: { id: "42" } },
    ]);

    policy = { mode: "enforce", deny: [], allow: ["true"] };
    const writeRes = await store.callTool({
      ref: "demo/delete_item",
      args: { id: "42" },
      botId: "bot-plugin-test",
      actorId: "alice",
    });
    expect(writeRes.text).toBe("ran:delete_item");

    await store.revoke("mcp", "demo/read_item", "bot-plugin-test", "admin-1");
    expect(
      (await store.decide("mcp", "demo/read_item", "bot-plugin-test")).allowed,
    ).toBe(false);

    // Layer 3 (Audit): append-only trail records rejections, successes, grants, and revokes.
    const rows = await db
      .select({
        eventType: auditEvents.eventType,
        payload: auditEvents.payload,
      })
      .from(auditEvents)
      .where(eq(auditEvents.targetType, "mcp_tool"))
      .orderBy(desc(auditEvents.createdAt));
    const types = rows.map((r) => r.eventType);
    expect(types).toContain("mcp.call_rejected");
    expect(types).toContain("mcp.call_succeeded");
    expect(types).toContain("configuration.changed");
    const changes = rows
      .filter((r) => r.eventType === "configuration.changed")
      .map((r) => (r.payload as Record<string, unknown>).change);
    expect(changes).toContain("plugin_granted");
    expect(changes).toContain("plugin_revoked");
  });
});
