import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Message, RunAgentInput } from "@ag-ui/client";
import { trimInputMessagesToNew } from "../src/conversations/input-trim";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import { createLocalConversations, type LocalConversationBackend } from "../src/local-conversations";
import { ConversationStore } from "../src/local-conversations/conversation-store";
import { SNAPSHOT_CHECKPOINT_MS } from "../src/local-conversations/run-support";

const msg = (id: string, role: Message["role"], content: string): Message =>
  ({ id, role, content }) as Message;

describe("PERF-02 transcript write amplification", () => {
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;
  let store: ConversationStore;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    backend = await createLocalConversations(handle.db);
    store = new ConversationStore(handle.db);
  });

  afterAll(async () => {
    await handle?.close();
  });

  test("checkpoint interval is coalesced to 5s", () => {
    expect(SNAPSHOT_CHECKPOINT_MS).toBe(5_000);
  });

  test("messages_version increments only when messages actually change", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,messages) VALUES ($1,'owner','bot',$2::text::jsonb)",
      ["version-thread", JSON.stringify([msg("u1", "user", "hi")])],
    );
    const initial = await store.threadMessagesDigest("version-thread");
    expect(initial.digest).toBe("0");

    await sql.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      ["version-thread", JSON.stringify([msg("u1", "user", "hi")])],
    );
    expect((await store.threadMessagesDigest("version-thread")).digest).toBe("0");

    await sql.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      [
        "version-thread",
        JSON.stringify([
          msg("u1", "user", "hi"),
          msg("a1", "assistant", "hello"),
        ]),
      ],
    );
    expect((await store.threadMessagesDigest("version-thread")).digest).toBe("1");
  });

  test("trimInputMessagesToNew keeps only messages the thread does not have", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,messages) VALUES ($1,'owner','bot',$2::text::jsonb)",
      [
        "trim-thread",
        JSON.stringify([
          msg("u1", "user", "old"),
          msg("a1", "assistant", "old reply"),
        ]),
      ],
    );
    const trimmed = await trimInputMessagesToNew(sql, "trim-thread", [
      msg("u1", "user", "old"),
      msg("a1", "assistant", "old reply"),
      msg("u2", "user", "new"),
    ]);
    expect(trimmed.map((m) => m.id)).toEqual(["u2"]);

    const regenerate = await trimInputMessagesToNew(sql, "trim-thread", [
      msg("u1", "user", "old"),
      msg("a1", "assistant", "old reply"),
    ]);
    expect(regenerate.map((m) => m.id)).toEqual(["u1"]);
  });

  test("commands.accept stores only new input messages", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,messages) VALUES ($1,'owner','bot',$2::text::jsonb)",
      [
        "command-thread",
        JSON.stringify([
          msg("u1", "user", "old"),
          msg("a1", "assistant", "old reply"),
        ]),
      ],
    );
    const input: RunAgentInput = {
      threadId: "command-thread",
      runId: "run-1",
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages: [
        msg("u1", "user", "old"),
        msg("a1", "assistant", "old reply"),
        msg("u2", "user", "new"),
      ],
    };
    const accepted = await backend.commands.accept("owner", "bot", input);
    expect(accepted.record.input.messages.map((m) => m.id)).toEqual(["u2"]);
    const stored = await backend.commands.get(
      "owner",
      "command-thread",
      accepted.record.command_id,
    );
    expect(stored?.input.messages.map((m) => m.id)).toEqual(["u2"]);
  });

  test("touchSnapshot advances coverage without rewriting messages", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,run_id,lock_expires_at,messages) VALUES ($1,'owner','bot','run-t',now()+interval '120 seconds',$2::text::jsonb)",
      ["touch-thread", JSON.stringify([msg("u1", "user", "hi")])],
    );
    const before = await store.threadMessagesDigest("touch-thread");
    await store.touchSnapshot("touch-thread", "run-t", 42n);
    const after = await store.threadMessagesDigest("touch-thread");
    expect(after.digest).toBe(before.digest);
    const [row] = await sql.unsafe<{ snapshot_sequence: string }[]>(
      "SELECT snapshot_sequence FROM chisabot_local_threads WHERE id=$1",
      ["touch-thread"],
    );
    expect(String(row?.snapshot_sequence)).toBe("42");
  });
});
