import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Message } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import {
  findAccessibleAttachmentIdsForTurn,
  loadAttachmentForTurn,
} from "../src/channels/attachments";
import { retainInboxAttachments } from "../src/conversations/inbox-message";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  attachments,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  users,
} from "../src/db/schema";
import { ThreadInbox } from "../src/thread-inbox";

const ACCESS_ERROR = "附件不存在或你没有访问权限，请重新添加。";

type QueryRecord = {
  sql: string;
  params?: unknown[];
};

function makeMessage(urls: string[], id = `msg-${randomUUID()}`): Message {
  return {
    id,
    role: "user",
    content: urls.map((url) => ({
      type: "image",
      source: { type: "url", value: url },
    })),
  } as Message;
}

describe("batched attachment metadata checks & retainInboxAttachments", () => {
  let db: Database;
  let pg: Awaited<ReturnType<typeof createPgliteDatabase>>["pg"];
  let closeDb: () => Promise<void>;
  let inbox: ThreadInbox;

  const alice = "user-alice";
  const bob = "user-bob";
  const channelA = "channel-a";
  const channelB = "channel-b";
  const deletedChannel = "channel-deleted";
  const threadA = "thread-a";
  const threadB = "thread-b";
  const unmappedThread = "thread-unmapped";

  let recordedQueries: QueryRecord[] = [];
  let recording = false;

  async function seedAttachment(opts: {
    channelId: string;
    uploadedBy: string;
    attachedAt?: Date | null;
    bytes?: Buffer;
    name?: string;
  }): Promise<string> {
    const id = randomUUID();
    const bytes = opts.bytes ?? Buffer.alloc(1024, 0x55);
    await db.insert(attachments).values({
      id,
      channelId: opts.channelId,
      uploadedBy: opts.uploadedBy,
      name: opts.name ?? `file-${id.slice(0, 8)}.png`,
      mimeType: "image/png",
      sizeBytes: bytes.length,
      bytes,
      attachedAt: opts.attachedAt ?? null,
    });
    return id;
  }

  async function seedChatFile(opts: {
    ownerUserId: string;
    id?: string;
  }): Promise<string> {
    const id = opts.id ?? randomUUID();
    await db.$client.unsafe(
      `INSERT INTO chisabot_chat_files (id, owner_user_id, agent_id, kind, name, mime_type, size_bytes, bytes)
       VALUES ($1, $2, $3, 'image', $4, 'image/png', 16, $5)`,
      [
        id,
        opts.ownerUserId,
        "agent-1",
        `cf-${id.slice(0, 8)}.png`,
        Buffer.alloc(16, 0x33),
      ],
    );
    return id;
  }

  async function captureQueries<T>(fn: () => Promise<T>): Promise<{
    result?: T;
    error?: unknown;
    queries: QueryRecord[];
  }> {
    recordedQueries = [];
    recording = true;
    try {
      const result = await fn();
      return { result, queries: [...recordedQueries] };
    } catch (error) {
      return { error, queries: [...recordedQueries] };
    } finally {
      recording = false;
    }
  }

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    pg = handle.pg;
    closeDb = handle.close;

    await ensureAllRuntimeTables(db.$client);
    await db.$client.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_chat_files (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        kind text NOT NULL,
        name text NOT NULL,
        mime_type text NOT NULL,
        size_bytes integer NOT NULL,
        bytes bytea NOT NULL,
        workspace_path text,
        prompt text,
        model text,
        source_id text,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    inbox = new ThreadInbox(db);
    await inbox.ensure();

    await db.insert(users).values([
      { id: alice, email: "alice@example.com", name: "Alice" },
      { id: bob, email: "bob@example.com", name: "Bob" },
    ]);

    await db.insert(channels).values([
      { id: channelA, name: "Channel A", description: "" },
      { id: channelB, name: "Channel B", description: "" },
      {
        id: deletedChannel,
        name: "Deleted Channel",
        description: "",
        deletedAt: new Date("2025-01-01T00:00:00Z"),
      },
    ]);

    // Alice is a member of A, B, and deletedChannel. Bob is a member of A only.
    await db.insert(channelMemberships).values([
      { channelId: channelA, userId: alice },
      { channelId: channelB, userId: alice },
      { channelId: deletedChannel, userId: alice },
      { channelId: channelA, userId: bob },
    ]);

    await db.insert(chisabotChannelMappings).values([
      { userId: alice, channelId: channelA, threadId: threadA },
      { userId: alice, channelId: channelB, threadId: threadB },
    ]);

    // Instrument PGlite query + transaction.query to observe all SQL statements.
    const origQuery = pg.query.bind(pg);
    pg.query = (async (sqlText: string, params?: unknown[], opts?: unknown) => {
      if (recording) {
        recordedQueries.push({ sql: sqlText, params });
      }
      return origQuery(sqlText, params, opts as never);
    }) as typeof pg.query;

    const origTx = pg.transaction.bind(pg);
    pg.transaction = (async <T>(
      cb: Parameters<typeof origTx<T>>[0],
    ): Promise<T> => {
      return origTx(async (tx) => {
        const origTxQuery = tx.query.bind(tx);
        tx.query = (async (
          sqlText: string,
          params?: unknown[],
          opts?: unknown,
        ) => {
          if (recording) {
            recordedQueries.push({ sql: sqlText, params });
          }
          return origTxQuery(sqlText, params, opts as never);
        }) as typeof tx.query;
        return cb(tx);
      });
    }) as typeof pg.transaction;
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("batches mixed cf: and channel attachments into <=2 validation queries without reading attachments.bytes", async () => {
    const cf1 = await seedChatFile({ ownerUserId: alice });
    const cf2 = await seedChatFile({ ownerUserId: alice });
    const cf3 = await seedChatFile({ ownerUserId: alice });
    const att1 = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });
    const att2 = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });
    const att3 = await seedAttachment({
      channelId: channelA,
      uploadedBy: bob,
      attachedAt: new Date("2025-02-01T00:00:00Z"),
    });

    const message = makeMessage([
      `/api/chat-files/${cf1}`,
      `/api/chat-files/${cf2}`,
      `/api/chat-files/${cf3}`,
      `/api/attachments/${att1}`,
      `/api/attachments/${att2}`,
      `/api/attachments/${att3}`,
      // Duplicate ref should be deduplicated before querying.
      `/api/attachments/${att1}`,
    ]);

    const { error, queries } = await captureQueries(() =>
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        message,
      ),
    );
    expect(error).toBeUndefined();

    const chatFileQueries = queries.filter((q) =>
      q.sql.includes("chisabot_chat_files"),
    );
    const channelValidationQueries = queries.filter(
      (q) =>
        q.sql.trimStart().toUpperCase().startsWith("SELECT") &&
        q.sql.includes('"attachments"') &&
        q.sql.includes('"channels"'),
    );

    expect(chatFileQueries).toHaveLength(1);
    expect(chatFileQueries[0]?.sql).toContain("ORDER BY id");
    expect(chatFileQueries[0]?.sql).toContain("FOR UPDATE");
    expect(chatFileQueries[0]?.sql).toContain("jsonb_array_elements_text");

    expect(channelValidationQueries).toHaveLength(1);
    expect(
      chatFileQueries.length + channelValidationQueries.length,
    ).toBeLessThanOrEqual(2);

    // Must never select attachments.bytes during inbox retention.
    for (const q of queries) {
      expect(q.sql).not.toContain('"bytes"');
      expect(q.sql).not.toMatch(/\battachments\.bytes\b/i);
    }

    // Both of Alice's staged attachments should now be stamped as sent.
    for (const id of [att1, att2]) {
      const [row] = await db
        .select({ attachedAt: attachments.attachedAt })
        .from(attachments)
        .where(eq(attachments.id, id));
      expect(row?.attachedAt).not.toBeNull();
    }
  });

  test("rejects malformed cf: and channel attachment IDs before executing any SQL query", async () => {
    const validAtt = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });
    const validCf = await seedChatFile({ ownerUserId: alice });

    const malformedChannelMsg = makeMessage([
      `/api/chat-files/${validCf}`,
      `/api/attachments/${validAtt}`,
      "/api/attachments/not-a-uuid-at-all",
    ]);
    const res1 = await captureQueries(() =>
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        malformedChannelMsg,
      ),
    );
    expect(res1.error).toBeInstanceOf(Error);
    expect((res1.error as Error).message).toBe(ACCESS_ERROR);
    expect(res1.queries).toHaveLength(0);

    const malformedCfMsg = makeMessage([
      `/api/attachments/${validAtt}`,
      "/api/chat-files/bad-id",
    ]);
    const res2 = await captureQueries(() =>
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        malformedCfMsg,
      ),
    );
    expect(res2.error).toBeInstanceOf(Error);
    expect((res2.error as Error).message).toBe(ACCESS_ERROR);
    expect(res2.queries).toHaveLength(0);

    // 36-char string without canonical UUID hyphen positions must fail isUuidShaped before SQL
    const badShape36Msg = makeMessage([
      `/api/chat-files/${"-".repeat(36)}`,
    ]);
    const res3 = await captureQueries(() =>
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        badShape36Msg,
      ),
    );
    expect(res3.error).toBeInstanceOf(Error);
    expect((res3.error as Error).message).toBe(ACCESS_ERROR);
    expect(res3.queries).toHaveLength(0);
  });

  test("deduplicates case-variant duplicate UUIDs for cf: and channel attachments", async () => {
    const cfId = await seedChatFile({ ownerUserId: alice });
    const attId = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });

    const message = makeMessage([
      `/api/chat-files/${cfId.toUpperCase()}`,
      `/api/chat-files/${cfId.toLowerCase()}`,
      `/api/attachments/${attId.toUpperCase()}`,
      `/api/attachments/${attId.toLowerCase()}`,
    ]);

    const { error, queries } = await captureQueries(() =>
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        message,
      ),
    );
    expect(error).toBeUndefined();

    const cfQuery = queries.find((q) =>
      q.sql.includes("chisabot_chat_files"),
    );
    expect(cfQuery).toBeDefined();
    expect(cfQuery?.params?.[0]).toBe(JSON.stringify([cfId.toLowerCase()]));

    const [row] = await db
      .select({ attachedAt: attachments.attachedAt })
      .from(attachments)
      .where(eq(attachments.id, attId));
    expect(row?.attachedAt).not.toBeNull();

    const accessible = await findAccessibleAttachmentIdsForTurn(
      db,
      { actorId: alice, threadId: threadA },
      [attId.toUpperCase(), attId.toLowerCase()],
    );
    expect(accessible).toEqual(new Set([attId.toLowerCase()]));
  });

  test("rejects cf: files owned by another user", async () => {
    const bobsFile = await seedChatFile({ ownerUserId: bob });
    const alicesFile = await seedChatFile({ ownerUserId: alice });

    const message = makeMessage([
      `/api/chat-files/${alicesFile}`,
      `/api/chat-files/${bobsFile}`,
    ]);

    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        message,
      ),
    ).rejects.toThrow(ACCESS_ERROR);
  });

  test("rejects attachments from deleted channels, non-member channels, cross-channel refs, and other users' staged files", async () => {
    const deletedChAtt = await seedAttachment({
      channelId: deletedChannel,
      uploadedBy: alice,
    });
    const channelBAtt = await seedAttachment({
      channelId: channelB,
      uploadedBy: alice,
    });
    const bobsStagedAtt = await seedAttachment({
      channelId: channelA,
      uploadedBy: bob,
      attachedAt: null,
    });

    // Deleted channel
    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: unmappedThread },
        makeMessage([`/api/attachments/${deletedChAtt}`]),
      ),
    ).rejects.toThrow(ACCESS_ERROR);

    // Non-member (Bob is not a member of channel B)
    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: bob, threadId: unmappedThread },
        makeMessage([`/api/attachments/${channelBAtt}`]),
      ),
    ).rejects.toThrow(ACCESS_ERROR);

    // Cross-channel (Alice is in A and B, but threadA maps to channel A)
    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        makeMessage([`/api/attachments/${channelBAtt}`]),
      ),
    ).rejects.toThrow(ACCESS_ERROR);

    // Staged file from another user in the same channel
    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: threadA },
        makeMessage([`/api/attachments/${bobsStagedAtt}`]),
      ),
    ).rejects.toThrow(ACCESS_ERROR);
  });

  test("unmapped threads degrade through inTheTurnsChannel and allow actor's live-channel attachments", async () => {
    const channelBAtt = await seedAttachment({
      channelId: channelB,
      uploadedBy: alice,
    });

    await expect(
      retainInboxAttachments(
        db.$client,
        { actorId: alice, threadId: unmappedThread },
        makeMessage([`/api/attachments/${channelBAtt}`]),
      ),
    ).resolves.toBeUndefined();

    const [row] = await db
      .select({ attachedAt: attachments.attachedAt })
      .from(attachments)
      .where(eq(attachments.id, channelBAtt));
    expect(row?.attachedAt).not.toBeNull();
  });

  test("findAccessibleAttachmentIdsForTurn filters malformed IDs without querying them and matches loadAttachmentForTurn", async () => {
    const validAtt = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });
    const crossChAtt = await seedAttachment({
      channelId: channelB,
      uploadedBy: alice,
    });

    // Only malformed IDs -> empty set with 0 queries
    const onlyBad = await captureQueries(() =>
      findAccessibleAttachmentIdsForTurn(
        db,
        { actorId: alice, threadId: threadA },
        ["not-a-uuid", "", "12345"],
      ),
    );
    expect(onlyBad.error).toBeUndefined();
    expect(onlyBad.result).toEqual(new Set());
    expect(onlyBad.queries).toHaveLength(0);

    // Mixed valid, cross-channel, and malformed -> returns only accessible valid IDs
    const mixed = await captureQueries(() =>
      findAccessibleAttachmentIdsForTurn(
        db,
        { actorId: alice, threadId: threadA },
        [validAtt, crossChAtt, "not-a-uuid", validAtt],
      ),
    );
    expect(mixed.error).toBeUndefined();
    expect(mixed.result).toEqual(new Set([validAtt]));
    expect(mixed.queries).toHaveLength(1);
    expect(mixed.queries[0]?.sql).not.toContain('"bytes"');

    // Parity with loadAttachmentForTurn
    expect(
      await loadAttachmentForTurn(
        db,
        { actorId: alice, threadId: threadA },
        validAtt,
      ),
    ).not.toBeNull();
    expect(
      await loadAttachmentForTurn(
        db,
        { actorId: alice, threadId: threadA },
        crossChAtt,
      ),
    ).toBeNull();
  });

  test("ThreadInbox.enqueue rolls back inbox insertion and attachment stamps when any attachment is unauthorized", async () => {
    const validAtt = await seedAttachment({
      channelId: channelA,
      uploadedBy: alice,
    });
    const bobsStaged = await seedAttachment({
      channelId: channelA,
      uploadedBy: bob,
      attachedAt: null,
    });
    const msgId = `msg-rollback-${randomUUID()}`;
    const message = makeMessage(
      [`/api/attachments/${validAtt}`, `/api/attachments/${bobsStaged}`],
      msgId,
    );

    await expect(
      inbox.enqueue({
        threadId: threadA,
        ownerUserId: alice,
        message,
        beforeInsert: async (sql) => {
          await retainInboxAttachments(
            sql,
            { actorId: alice, threadId: threadA },
            message,
          );
        },
      }),
    ).rejects.toThrow(ACCESS_ERROR);

    // Inbox row was not inserted and validAtt was not stamped.
    expect(await inbox.get(threadA, msgId)).toBeNull();
    const [row] = await db
      .select({ attachedAt: attachments.attachedAt })
      .from(attachments)
      .where(eq(attachments.id, validAtt));
    expect(row?.attachedAt).toBeNull();
  });
});
