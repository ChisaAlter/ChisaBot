import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { hashCallbackToken } from "../src/agents/callback-token";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

describe("agent callback token lookup is indexed (DS-Bot #4415 family)", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) await handle.close();
  });

  test("migration 0082 adds a partial index on agent_profiles.callback_token_hash", async () => {
    const rows = await handle.db.$client.unsafe<
      { indexname: string; indexdef: string }[]
    >(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE tablename = 'agent_profiles'
         AND indexname = 'agent_profiles_callback_token_hash_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain("callback_token_hash");
    expect(rows[0]?.indexdef).toContain("WHERE");
  });

  test("a token hash lookup round-trips through the profile row", async () => {
    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`,
      ["user-idx", "idx@example.com", "Idx User"],
    );
    await handle.db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ($1, $2, $3, $4::jsonb)`,
      ["agent-idx-test", "Idx Bot", "built_in", JSON.stringify({})],
    );
    const hash = hashCallbackToken("cbt_runtime_joined_token_value_for_test");
    await handle.db.$client.unsafe(
      `INSERT INTO agent_profiles
         (agent_id, owner_user_id, title, role_description, avatar_seed, visibility, callback_token_hash)
       VALUES ($1, $2, $3, $4, $5, 'public', $6)`,
      ["agent-idx-test", "user-idx", "Idx Bot", "desc", "seed", hash],
    );
    const found = await handle.db.$client.unsafe<{ agent_id: string }[]>(
      `SELECT agent_id FROM agent_profiles
       WHERE callback_token_hash = $1 AND deleted_at IS NULL LIMIT 1`,
      [hash],
    );
    expect(found[0]?.agent_id).toBe("agent-idx-test");
  });
});
