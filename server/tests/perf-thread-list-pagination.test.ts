import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-pagination";
const BOT_ID = "bot-pagination";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

describe("PERF-07 thread list cursor pagination (PGlite)", () => {
  let tmpDir: string;
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "chisabot-thread-page-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tmpDir, "pg")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    const base = Date.parse("2026-12-01T10:00:00.000Z");
    for (let index = 0; index < 5; index += 1) {
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, state, updated_at)
         VALUES ($1, $2, $3, $4, '[]'::jsonb, '{}'::jsonb, $5)`,
        [
          `thread-${index}`,
          OWNER_ID,
          BOT_ID,
          `Thread ${index}`,
          new Date(base + index * 60_000),
        ],
      );
    }
    backend = await createLocalConversations(handle.db);
  }, 30_000);

  afterAll(async () => {
    if (handle) await handle.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("walks every thread once in updated_at DESC order with an opaque nextCursor", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = cursor
        ? `?limit=2&cursor=${encodeURIComponent(cursor)}`
        : "?limit=2";
      const response = await backend.handle(
        new Request(`http://local/api/conversations/threads${query}`),
        OWNER_ID,
      );
      expect(response?.status).toBe(200);
      const body = (await response?.json()) as {
        threads: { id: string }[];
        nextCursor: string | null;
      };
      expect(body.threads.length).toBeLessThanOrEqual(2);
      seen.push(...body.threads.map((thread) => thread.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual([
      "thread-4",
      "thread-3",
      "thread-2",
      "thread-1",
      "thread-0",
    ]);
    expect(pages).toBe(3);
  });

  test("rejects a malformed cursor with 400", async () => {
    const response = await backend.handle(
      new Request("http://local/api/conversations/threads?cursor=not-a-cursor"),
      OWNER_ID,
    );
    expect(response?.status).toBe(400);
  });
});
