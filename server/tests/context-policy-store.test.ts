import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createContextPolicyStore } from "../src/agents/context-policy-store";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

describe("context policy store case-insensitive consistency (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  let store: ReturnType<typeof createContextPolicyStore>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    store = createContextPolicyStore(handle.db);
    await store.ensure();
  });

  beforeEach(async () => {
    await handle.db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_model_context_overrides",
    );
    store.invalidate();
  });

  afterAll(async () => {
    await handle.close();
  });

  test("upserting a different-case modelId replaces the existing case variant instead of shadowing it", async () => {
    await store.upsert("admin-1", {
      modelId: "GPT-4o",
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 90_000,
    });

    await store.upsert("admin-1", {
      modelId: "gpt-4o",
      contextWindowTokens: 200_000,
      summaryThresholdTokens: 140_000,
    });

    const rawRows = await handle.db.$client.unsafe<{ model_id: string }[]>(
      "SELECT model_id FROM chisabot_model_context_overrides",
    );
    expect([...rawRows]).toEqual([{ model_id: "gpt-4o" }]);

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.modelId).toBe("gpt-4o");
    expect(listed[0]?.contextWindowTokens).toBe(200_000);
    expect(listed[0]?.summaryThresholdTokens).toBe(140_000);

    const byUpper = await store.get("GPT-4o");
    const byLower = await store.get("gpt-4o");
    expect(byUpper?.contextWindowTokens).toBe(200_000);
    expect(byLower?.contextWindowTokens).toBe(200_000);
  });

  test("remove() deletes case-insensitively without affecting sibling models", async () => {
    await store.upsert("admin-1", {
      modelId: "Qwen/Qwen2.5-72B-Instruct",
      contextWindowTokens: 131_072,
    });
    await store.upsert("admin-1", {
      modelId: "Qwen/Qwen2.5-72B-Instruct-AWQ",
      contextWindowTokens: 65_536,
    });

    const removed = await store.remove("qwen/qwen2.5-72b-instruct");
    expect(removed).toBe(true);
    expect(await store.get("Qwen/Qwen2.5-72B-Instruct")).toBeNull();

    const remaining = await store.list();
    expect(remaining.map((item) => item.modelId)).toEqual([
      "Qwen/Qwen2.5-72B-Instruct-AWQ",
    ]);
  });

  test("legacy duplicate case-variant rows prefer the most recently updated entry and collapse on upsert or remove", async () => {
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_model_context_overrides
         (model_id, context_window_tokens, summary_threshold_tokens, updated_at, updated_by)
       VALUES
         ('GPT-4o', 64000, 44800, '2026-01-01T00:00:00.000Z', 'admin-1'),
         ('gpt-4o', 256000, 179200, '2026-06-01T00:00:00.000Z', 'admin-2')`,
    );

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.modelId).toBe("gpt-4o");
    expect(listed[0]?.contextWindowTokens).toBe(256_000);

    const matched = await store.get("GPT-4O");
    expect(matched?.modelId).toBe("gpt-4o");
    expect(matched?.contextWindowTokens).toBe(256_000);

    // Removing via any casing deletes all legacy variants.
    expect(await store.remove("GPT-4o")).toBe(true);
    const rawAfterDelete = await handle.db.$client.unsafe<
      { model_id: string }[]
    >("SELECT model_id FROM chisabot_model_context_overrides");
    expect([...rawAfterDelete]).toEqual([]);
  });
});
