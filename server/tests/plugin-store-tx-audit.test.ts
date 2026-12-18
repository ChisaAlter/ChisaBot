import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { agents, auditEvents, pluginGrants } from "../src/db/schema";
import { createPluginStore } from "../src/plugins/store";

const DEADLOCK_GUARD_MS = 5_000;

async function withDeadlockGuard<T>(
  label: string,
  operation: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `${label} timed out after ${DEADLOCK_GUARD_MS}ms (possible PGlite single-connection transaction self-deadlock)`,
        ),
      );
    }, DEADLOCK_GUARD_MS);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("pluginStore transactional grant/revoke audit under PGlite single-connection", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let pluginStore: ReturnType<typeof createPluginStore>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    await db.insert(agents).values([
      {
        id: "bot-parent",
        name: "Parent Bot",
        type: "built_in",
        configuration: {},
      },
      {
        id: "bot-child",
        name: "Child Bot",
        type: "built_in",
        configuration: {},
      },
      {
        id: "bot-rollback",
        name: "Rollback Bot",
        type: "built_in",
        configuration: {},
      },
    ]);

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

  test("global MCP grants exist before first access and survive repeated bootstrap", async () => {
    await db.$client.unsafe(
      "INSERT INTO chisabot_mcp_global_grants (server_id, enabled) VALUES ('existing', true), ('default', DEFAULT)",
    );
    await ensureAllRuntimeTables(db.$client);
    const rows = await db.$client.unsafe(
      "SELECT server_id, enabled FROM chisabot_mcp_global_grants ORDER BY server_id",
    );
    expect([...rows]).toEqual([
      { server_id: "default", enabled: false },
      { server_id: "existing", enabled: true },
    ]);
  });

  test("grant inside database.transaction(tx) completes without deadlocking and persists audit rows atomically", async () => {
    await withDeadlockGuard(
      "transactional bidirectional bot grant",
      db.transaction(async (tx) => {
        await pluginStore.grant("bot", "bot-child", "bot-parent", "actor-1", tx);
        await pluginStore.grant("bot", "bot-parent", "bot-child", "actor-1", tx);
      }),
    );

    const grantRows = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.kind, "bot"))
      .orderBy(asc(pluginGrants.agentId));
    expect(
      grantRows.map((row) => ({
        ref: row.ref,
        agentId: row.agentId,
        grantedBy: row.grantedBy,
      })),
    ).toEqual([
      { ref: "bot-parent", agentId: "bot-child", grantedBy: "actor-1" },
      { ref: "bot-child", agentId: "bot-parent", grantedBy: "actor-1" },
    ]);

    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "configuration.changed"));

    const grantedPayloads = auditRows
      .map((row) => row.payload as Record<string, unknown>)
      .filter((payload) => payload.change === "plugin_granted")
      .sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
    expect(grantedPayloads).toEqual([
      {
        actor: "actor-1",
        change: "plugin_granted",
        kind: "bot",
        ref: "bot-child",
        bot: "bot-parent",
      },
      {
        actor: "actor-1",
        change: "plugin_granted",
        kind: "bot",
        ref: "bot-parent",
        bot: "bot-child",
      },
    ]);
  });

  test("revoke inside database.transaction(tx) completes without deadlocking and persists audit row atomically", async () => {
    await withDeadlockGuard(
      "transactional bot revoke",
      db.transaction(async (tx) => {
        await pluginStore.revoke(
          "bot",
          "bot-child",
          "bot-parent",
          "actor-2",
          tx,
        );
      }),
    );

    const remaining = await db
      .select()
      .from(pluginGrants)
      .where(
        and(
          eq(pluginGrants.kind, "bot"),
          eq(pluginGrants.ref, "bot-child"),
          eq(pluginGrants.agentId, "bot-parent"),
        ),
      );
    expect(remaining).toHaveLength(0);

    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "configuration.changed"));
    const revokedPayloads = auditRows
      .map((row) => row.payload as Record<string, unknown>)
      .filter((payload) => payload.change === "plugin_revoked");
    expect(revokedPayloads).toEqual([
      {
        actor: "actor-2",
        change: "plugin_revoked",
        kind: "bot",
        ref: "bot-child",
        bot: "bot-parent",
      },
    ]);
  });

  test("rolled-back transaction rolls back both plugin_grants and transactional audit_events", async () => {
    const beforeAuditCount = (await db.select().from(auditEvents)).length;

    await expect(
      withDeadlockGuard(
        "rollback transactional grant",
        db.transaction(async (tx) => {
          await pluginStore.grant(
            "bot",
            "bot-parent",
            "bot-rollback",
            "actor-3",
            tx,
          );
          throw new Error("simulated transaction abort");
        }),
      ),
    ).rejects.toThrow("simulated transaction abort");

    const rollbackGrants = await db
      .select()
      .from(pluginGrants)
      .where(eq(pluginGrants.agentId, "bot-rollback"));
    expect(rollbackGrants).toHaveLength(0);

    const afterAuditCount = (await db.select().from(auditEvents)).length;
    expect(afterAuditCount).toBe(beforeAuditCount);
  });

  test("non-transactional grant and revoke still persist audit_events via auditStore", async () => {
    await pluginStore.grant("bot", "bot-parent", "bot-rollback", "actor-4");
    await pluginStore.revoke("bot", "bot-parent", "bot-rollback", "actor-4");

    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "configuration.changed"));
    const actor4Payloads = auditRows
      .map((row) => row.payload as Record<string, unknown>)
      .filter((payload) => payload.actor === "actor-4")
      .sort((a, b) => String(a.change).localeCompare(String(b.change)));
    expect(actor4Payloads).toEqual([
      {
        actor: "actor-4",
        change: "plugin_granted",
        kind: "bot",
        ref: "bot-parent",
        bot: "bot-rollback",
      },
      {
        actor: "actor-4",
        change: "plugin_revoked",
        kind: "bot",
        ref: "bot-parent",
        bot: "bot-rollback",
      },
    ]);
  });
});
