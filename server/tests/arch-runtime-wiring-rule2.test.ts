import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@ag-ui/client";
import {
  findRuntimeWiringViolations,
  RUNTIME_WIRING_MAX_LINES,
} from "../../scripts/check-arch";
import { createAgentCoreStore } from "../src/agents/core-store";
import { listChannelAgentIds } from "../src/channels/routes";
import {
  createConversationBindings,
  findLatestActiveBindingSessionId,
} from "../src/conversations/bindings";
import type { Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { notifyDatabaseTopic } from "../src/db/listener";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents, channels } from "../src/db/schema";
import { getLocalThreadAgentId } from "../src/local-conversations";
import { readPanelTaskTransportStatus } from "../src/panels/store";
import {
  ensureTruncationTable,
  nextThreadTruncationRevision,
} from "../src/thread-truncate";
import {
  trimInterruptedVoiceThread,
  upsertVoiceTurn,
} from "../src/voice/voice-turn-store";

describe("check-arch Rule 2 (server/src/runtime wiring guard)", () => {
  test("accepts a runtime wiring module at the 800-line ceiling with no inline SQL", () => {
    const clean = Array.from(
      { length: RUNTIME_WIRING_MAX_LINES },
      (_, i) => `export const v${i} = ${i};`,
    ).join("\n");
    expect(
      findRuntimeWiringViolations("server/src/runtime/sample.ts", clean),
    ).toEqual([]);
  });

  test("rejects a runtime wiring module exceeding 800 lines", () => {
    const oversized = Array.from(
      { length: RUNTIME_WIRING_MAX_LINES + 1 },
      (_, i) => `export const v${i} = ${i};`,
    ).join("\n");
    const violations = findRuntimeWiringViolations(
      "server/src/runtime/oversized.ts",
      oversized,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("Rule 2 (domain-red-line)");
    expect(violations[0]?.file).toBe("server/src/runtime/oversized.ts");
    expect(violations[0]?.message).toContain(
      `has ${RUNTIME_WIRING_MAX_LINES + 1} lines (limit: ${RUNTIME_WIRING_MAX_LINES})`,
    );
  });

  test("rejects inline SELECT, UPDATE, CREATE TABLE, and pg_notify template literals in server/src/runtime", () => {
    const source = [
      'export const q1 = "SELECT agent_id FROM chisabot_local_threads WHERE id = $1";',
      "export const q2 = `UPDATE chisabot_run_core_bindings SET state = 'cancelled' WHERE run_id = $1`;",
      'export const q3 = "CREATE TABLE IF NOT EXISTS leak (id text)";',
      "export const q4 = (topic: string, payload: string) => `select pg_notify($" +
        "{topic}, $" +
        "{payload})`;",
    ].join("\n");
    const violations = findRuntimeWiringViolations(
      "server/src/runtime/leaky.ts",
      source,
    );
    expect(violations.map((v) => v.message)).toEqual([
      'Inline SQL literal forbidden ("SELECT")',
      'Inline SQL literal forbidden ("UPDATE")',
      'Inline SQL literal forbidden ("CREATE TABLE")',
      'Inline SQL literal forbidden ("SELECT")',
    ]);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 3, 4]);
  });

  test("does not flag comments or ordinary wiring strings", () => {
    const source = [
      "// SELECT is allowed in comments when explaining store delegation.",
      'export const status = "panel-ready";',
    ].join("\n");
    expect(
      findRuntimeWiringViolations("server/src/runtime/clean.ts", source),
    ).toEqual([]);
  });
});

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "..", "drizzle");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

describe("extracted domain store helpers (PGlite integration)", () => {
  let tempDir = "";
  let database!: Database;
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "chisabot-runtime-helpers-"));
    handle = await createPgliteDatabase(
      toPgliteUrl(path.join(tempDir, "pgdata")),
      { migrationsDir: MIGRATIONS_DIR },
    );
    database = handle.db;
    await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_threads (
      id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
      name text, archived boolean NOT NULL DEFAULT false,
      messages jsonb NOT NULL DEFAULT '[]'::jsonb, state jsonb NOT NULL DEFAULT '{}'::jsonb,
      run_id text, lock_expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_runs (
      thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
      run_id text NOT NULL, status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
      PRIMARY KEY (thread_id, run_id)
    )`);
    await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_events (
      sequence bigserial PRIMARY KEY,
      thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
      run_id text NOT NULL, event jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await ensureAllRuntimeTables(database.$client);
    await ensureTruncationTable(database);
  }, 30_000);

  afterAll(async () => {
    try {
      await handle?.close();
    } finally {
      handle = null;
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getLocalThreadAgentId and nextThreadTruncationRevision read thread metadata", async () => {
    const threadId = `th-${randomUUID()}`;
    expect(await getLocalThreadAgentId(database, threadId)).toBeNull();
    expect(await nextThreadTruncationRevision(database, threadId)).toBe(1);

    await database.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES ($1, $2, $3)",
      [threadId, "u-1", "bot-alpha"],
    );
    expect(await getLocalThreadAgentId(database, threadId)).toBe("bot-alpha");

    await database.$client.unsafe(
      "INSERT INTO chisabot_thread_truncations (thread_id, owner_user_id, from_message_id) VALUES ($1, $2, $3)",
      [threadId, "u-1", "m-1"],
    );
    expect(await nextThreadTruncationRevision(database, threadId)).toBe(2);
  });

  test("findLatestActiveBindingSessionId returns newest active session", async () => {
    const bindings = createConversationBindings(database);
    await bindings.ensure();
    const owner = `u-${randomUUID()}`;
    expect(await findLatestActiveBindingSessionId(database, owner)).toBeNull();

    const b1 = await bindings.getOrCreate({
      threadId: `th-${randomUUID()}`,
      ownerUserId: owner,
      botId: "bot-1",
      runtimeId: "rt-1",
    });
    expect(await findLatestActiveBindingSessionId(database, owner)).toBe(
      b1.sessionId,
    );
  });

  test("agentCoreStore.cancelAdmittedRunPin cancels admitted run only", async () => {
    const coreStore = createAgentCoreStore({
      database,
      bootDefaultCore: "builtin",
    });
    await coreStore.ensure();
    const runId = `run-${randomUUID()}`;
    const threadId = `th-${randomUUID()}`;
    await coreStore.pinRun({
      runId,
      threadId,
      ownerUserId: "u-1",
      botId: "bot-1",
      canonicalTarget: "native:builtin",
      instanceId: null,
      configFingerprint: "fp-test",
      configSnapshot: null,
    });
    await coreStore.cancelAdmittedRunPin(runId);
    const updated = await coreStore.getRunBinding(runId);
    expect(updated?.state).toBe("cancelled");
    expect(updated?.failureCode).toBe("core_cancelled");
  });

  test("readPanelTaskTransportStatus aggregates run status and headless waiting event", async () => {
    const threadId = `th-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES ($1, $2, $3)",
      [threadId, "u-panel", "bot-panel"],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, $3)",
      [threadId, runId, "running"],
    );
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_events (thread_id, run_id, event) VALUES ($1, $2, $3::jsonb)",
      [
        threadId,
        runId,
        JSON.stringify({ type: "CUSTOM", name: "chisabot.headless.waiting" }),
      ],
    );
    const res = await readPanelTaskTransportStatus(database, {
      actorId: "u-panel",
      botId: "bot-panel",
      threadId,
      runId,
    });
    expect(res).toEqual({ waiting: true, transportStatus: "running" });
  });

  test("upsertVoiceTurn and trimInterruptedVoiceThread persist and trim under FOR UPDATE lock", async () => {
    const threadId = `th-${randomUUID()}`;
    const turnId = `turn-${randomUUID()}`;
    const messages: Message[] = [
      { id: `voice-u-${turnId}`, role: "user", content: "hello" },
      {
        id: `voice-a-${turnId}`,
        role: "assistant",
        content: "full unspoken draft reply",
      },
    ];
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages) VALUES ($1, $2, $3, $4::jsonb)",
      [threadId, "u-voice", "bot-voice", JSON.stringify(messages)],
    );
    await upsertVoiceTurn(database, {
      turnId,
      callId: "call-1",
      userId: "u-voice",
      botId: "bot-voice",
      channelId: "ch-1",
      userText: "hello",
      spokenText: "full",
      draftText: "full unspoken draft reply",
      interrupted: true,
    });
    await trimInterruptedVoiceThread(database, {
      threadId,
      ownerUserId: "u-voice",
      turnId,
      spokenText: "full",
    });
    const [row] = await database.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    expect(row?.messages[1]?.content).toBe("full");
  });

  test("listChannelAgentIds and notifyDatabaseTopic work against PGlite", async () => {
    const channelId = `ch-${randomUUID()}`;
    await database.insert(agents).values([
      { id: "bot-a", name: "Bot A", type: "built_in", configuration: {} },
      { id: "bot-b", name: "Bot B", type: "built_in", configuration: {} },
    ]);
    await database
      .insert(channels)
      .values({ id: channelId, name: "Channel A", description: "" });
    await database.$client.unsafe(
      "INSERT INTO channel_agents (channel_id, agent_id) VALUES ($1, $2), ($1, $3)",
      [channelId, "bot-a", "bot-b"],
    );
    const ids = await listChannelAgentIds(database, channelId);
    expect(ids.sort()).toEqual(["bot-a", "bot-b"]);
    await expect(
      notifyDatabaseTopic(database, "chisabot_test_topic", "{}"),
    ).resolves.toBeDefined();
  });
});
