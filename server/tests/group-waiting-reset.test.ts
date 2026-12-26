import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGroupStore } from "../src/channels/group";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

describe("group waiting reset (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-group-reset-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
  }, 120_000);

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM group_messages",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM channels",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM users",
    );
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('user-1', 'u1@example.com', 'User 1')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, summary, last_message, last_message_at)
       VALUES ('ch-1', 'Group', '', '', '', '2026-12-23T00:00:00Z'),
              ('ch-2', 'Other', '', '', '', '2026-12-23T00:00:00Z')`,
    );
  }, 60_000);

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }, 60_000);

  test("resetWaiting clears only this channel's waiting rows and leaves other states alone", async () => {
    await db.$client.unsafe(
      `INSERT INTO group_messages (id, channel_id, owner_user_id, agent_id, text, status, details)
       VALUES ('m-wait-1', 'ch-1', 'user-1', 'bot-a', '', 'waiting', '{"approvalId":"ap-1"}'::jsonb),
              ('m-run-1',  'ch-1', 'user-1', 'bot-a', '', 'running', '{}'::jsonb),
              ('m-done-1', 'ch-1', 'user-1', 'bot-a', 'ok', 'completed', '{}'::jsonb),
              ('m-wait-2', 'ch-2', 'user-1', 'bot-a', '', 'waiting', '{"approvalId":"ap-2"}'::jsonb)`,
    );
    const store = createGroupStore(db, () => "minted-thread");
    const reset = await store.resetWaiting("ch-1");
    expect(reset).toBe(1);

    const rows = await db.$client.unsafe<
      { id: string; status: string; text: string }[]
    >("SELECT id, status, text FROM group_messages ORDER BY id");
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("m-wait-1")?.status).toBe("failed");
    expect(byId.get("m-wait-1")?.text).toContain("reset");
    expect(byId.get("m-run-1")?.status).toBe("running");
    expect(byId.get("m-done-1")?.status).toBe("completed");
    expect(byId.get("m-wait-2")?.status).toBe("waiting");

    // A second reset is a no-op: nothing is left waiting.
    expect(await store.resetWaiting("ch-1")).toBe(0);
  });
});
