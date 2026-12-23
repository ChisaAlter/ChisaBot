import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  deleteAccountData,
  exportAccountData,
} from "../src/people/account-data";

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: join(import.meta.dir, "..", "drizzle"),
  });
  db = handle.db;
  closeDb = handle.close;
  await ensureAllRuntimeTables(db.$client);
  await db.$client.unsafe(`
    CREATE TABLE IF NOT EXISTS chisabot_memory_notes (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      kind text NOT NULL,
      subject text,
      content text NOT NULL,
      context text,
      agent_id text,
      shared boolean NOT NULL DEFAULT false,
      visibility text NOT NULL DEFAULT 'private',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await seed();
}, 30000);

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
}, 30000);

async function seed() {
  await db.$client.unsafe(`
    insert into users (id, email, name) values
      ('u1', 'one@example.com', 'One'),
      ('u2', 'two@example.com', 'Two')
  `);
  await db.$client.unsafe(`
    insert into agents (id, name, type, configuration) values
      ('a1', 'Bot One', 'built_in', '{}'::jsonb),
      ('a2', 'Bot Two', 'built_in', '{}'::jsonb)
  `);
  await db.$client.unsafe(`
    insert into agent_profiles (agent_id, owner_user_id, title, role_description, avatar_seed, visibility) values
      ('a1', 'u1', 'Bot One', 'role', 'seed1', 'private'),
      ('a2', 'u2', 'Bot Two', 'role', 'seed2', 'private')
  `);
  await db.$client.unsafe(`
    insert into chisabot_local_threads (id, owner_user_id, agent_id, name) values
      ('t1', 'u1', 'a1', 'Thread One'),
      ('t2', 'u2', 'a2', 'Thread Two')
  `);
  await db.$client.unsafe(`
    insert into credentials (kind, provider, encrypted_value, key_id, metadata) values
      ('mcp_user_token', 'srv', 'encrypted-secret-1', 'u1', '{}'::jsonb),
      ('mcp_user_token', 'srv', 'encrypted-secret-2', 'u2', '{}'::jsonb)
  `);
  await db.$client.unsafe(`
    insert into chisabot_memory_notes (id, owner_user_id, kind, content) values
      ('m1', 'u1', 'note', 'One memory'),
      ('m2', 'u2', 'note', 'Two memory')
  `);
  await db.$client.unsafe(`
    insert into audit_events (actor_user_id, event_type, target_type, target_id, payload)
    values ('u1', 'configuration.changed', 'user', 'u1', '{}'::jsonb)
  `);
}

describe("account data export and deletion", () => {
  test("exports only the caller's rows and redacts secrets", async () => {
    const exported = await exportAccountData(db, "u1");
    expect(exported).not.toBeNull();
    expect(exported?.user.email).toBe("one@example.com");
    expect(exported?.data.agents?.map((row) => row.id)).toEqual(["a1"]);
    expect(exported?.data.chisabot_local_threads?.map((row) => row.id)).toEqual([
      "t1",
    ]);
    expect(exported?.data.chisabot_memory_notes?.map((row) => row.id)).toEqual([
      "m1",
    ]);
    expect(exported?.data.credentials?.map((row) => row.key_id)).toEqual(["u1"]);
    expect(exported?.data.credentials?.[0]).not.toHaveProperty(
      "encrypted_value",
    );
    expect(JSON.stringify(exported)).not.toContain("encrypted-secret-1");
    expect(JSON.stringify(exported)).not.toContain("Two memory");
  }, 30000);

  test("deletes the caller's data, keeps other users and audit rows", async () => {
    const result = await deleteAccountData(db, "u1");
    expect(result.deleted.users).toBe(1);
    expect(result.deleted.agents).toBe(1);
    expect(result.retainedAuditEvents).toBeGreaterThanOrEqual(1);

    const users = await db.$client.unsafe<{ id: string }[]>(
      "select id from users order by id",
    );
    expect(users.map((row) => row.id)).toEqual(["u2"]);

    const agents = await db.$client.unsafe<{ id: string }[]>(
      "select id from agents order by id",
    );
    expect(agents.map((row) => row.id)).toEqual(["a2"]);

    const threads = await db.$client.unsafe<{ id: string }[]>(
      "select id from chisabot_local_threads order by id",
    );
    expect(threads.map((row) => row.id)).toEqual(["t2"]);

    const notes = await db.$client.unsafe<{ id: string }[]>(
      "select id from chisabot_memory_notes order by id",
    );
    expect(notes.map((row) => row.id)).toEqual(["m2"]);

    const credentials = await db.$client.unsafe<{ key_id: string }[]>(
      "select key_id from credentials order by key_id",
    );
    expect(credentials.map((row) => row.key_id)).toEqual(["u2"]);

    const audit = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events where actor_user_id = 'u1'",
    );
    expect(audit[0]?.count).toBe(1);
  }, 30000);
});
