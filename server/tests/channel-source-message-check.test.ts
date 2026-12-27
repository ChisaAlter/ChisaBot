import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AuditStore } from "../src/audit";
import {
  createGroupConversations,
  createGroupStore,
  type GroupStore,
  type GroupTurn,
} from "../src/channels/group";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import type { WorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const OWNER = "u-src";
const CHANNEL = "ch-src";

let handle: PgliteDatabaseHandle;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
  await handle.db.$client.unsafe(
    `INSERT INTO users (id, email, name) VALUES ('${OWNER}', 'src@example.com', 'Src')`,
  );
  await handle.db.$client.unsafe(
    `INSERT INTO channels (id, name, description) VALUES ('${CHANNEL}', '源消息检查', 'check'), ('ch-other', '另一个频道', 'other')`,
  );
});

afterAll(async () => {
  await handle.close();
});

describe("GroupStore.hasSourceMessage indexed dedup check", () => {
  test("finds a bot reply by message id or details.sourceMessageId, ignores other channels and user rows", async () => {
    const store = createGroupStore(handle.db, () => "thread-minted");
    await handle.db.$client.unsafe(
      `INSERT INTO group_messages (id, channel_id, owner_user_id, agent_id, thread_id, text, status, details)
       VALUES
         ('gm1:bot-a', '${CHANNEL}', '${OWNER}', 'bot-a', 't-1', 'answer', 'completed', '{"sourceMessageId":"src-1"}'),
         ('gm2', '${CHANNEL}', '${OWNER}', NULL, NULL, 'person message', 'completed', '{"sourceMessageId":"src-2"}'),
         ('other:bot-a', 'ch-other', '${OWNER}', 'bot-a', 't-2', 'other', 'completed', '{"sourceMessageId":"src-3"}')`,
    );

    expect(await store.hasSourceMessage(CHANNEL, "gm1:bot-a")).toBe(true);
    expect(await store.hasSourceMessage(CHANNEL, "src-1")).toBe(true);
    // 人发的消息（无 agentId）不算 Bot 回复
    expect(await store.hasSourceMessage(CHANNEL, "gm2")).toBe(false);
    expect(await store.hasSourceMessage(CHANNEL, "src-2")).toBe(false);
    // 另一个频道的来源不串
    expect(await store.hasSourceMessage(CHANNEL, "src-3")).toBe(false);
    expect(await store.hasSourceMessage(CHANNEL, "missing")).toBe(false);
  });

  test("the supporting index exists after runtime table bootstrap", async () => {
    const rows = await handle.db.$client.unsafe<{ indexname: string }[]>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'group_messages' AND indexname = 'group_messages_source_idx'",
    );
    expect(rows.length).toBe(1);
  });
});

describe("channel send dedup uses the indexed check, not the whole transcript", () => {
  test("send never reads the transcript to decide dedup", async () => {
    let listCalls = 0;
    let hasSourceCalls = 0;
    const submitted: GroupTurn[] = [];
    const store: GroupStore = {
      list: async () => {
        listCalls += 1;
        return [];
      },
      hasSourceMessage: async (_channelId, sourceKey) => {
        hasSourceCalls += 1;
        return sourceKey === "dup-source";
      },
      thread: async () => "thread",
      submit: async (turn) => {
        submitted.push(turn);
      },
      start: async () => "run",
      finish: async () => {},
      progress: async () => {},
      seedOrder: async () => {},
      order: async () => ["bot-a"],
      waitingFor: async () => null,
      resetWaiting: async () => 0,
      threadRow: async () => null,
      append: async () => false,
      addMember: async () => ({ userId: OWNER }),
      members: async () => [OWNER],
      people: async () => [],
      removeMember: async () => {},
    };
    const queue = {
      offer: async () => "queued",
    } as unknown as WorkQueue;
    const auditStore = {
      record: async () => {},
    } as unknown as AuditStore;
    const conversations = createGroupConversations({
      store,
      queue,
      owner: "replica-1",
      roster: async () => [{ id: "bot-a", name: "Bot A" }],
      runTurn: async () => {
        throw new Error("no turn expected");
      },
      caps: { maxDepth: 3, maxPerRun: 3 },
      mayAddress: async () => true,
      auditStore,
    });

    const deduped = await conversations.send(OWNER, CHANNEL, {
      id: "msg-dup",
      text: "hello",
      sourceMessageId: "dup-source",
    });
    expect(deduped).toEqual({ id: "msg-dup", queued: false, deduplicated: true });
    expect(hasSourceCalls).toBe(1);
    expect(listCalls).toBe(0);

    const queued = await conversations.send(OWNER, CHANNEL, {
      id: "msg-new",
      text: "hello again",
      agentId: "bot-a",
    });
    expect(queued.queued).toBe(true);
    expect(submitted).toHaveLength(1);
    expect(listCalls).toBe(0);
  });
});
