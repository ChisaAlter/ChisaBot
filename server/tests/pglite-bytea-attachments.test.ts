import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  resolveAttachmentParts,
  type StoredAttachment,
} from "../src/channels/attachment-parts";
import { loadAttachmentForTurn } from "../src/channels/attachments";
import { createChatFiles } from "../src/chat-files/service";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  attachments,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  users,
} from "../src/db/schema";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

describe("PGlite bytea -> Node Buffer normalization (BUG-D1)", () => {
  let db: Database;
  let closeDb: () => Promise<void>;

  const alice = "user-bytea-alice";
  const channelId = "channel-bytea-1";
  const threadId = "thread-bytea-1";

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);

    await db.insert(users).values({
      id: alice,
      email: "bytea-alice@example.com",
      name: "Bytea Alice",
    });
    await db.insert(channels).values({
      id: channelId,
      name: "Bytea Channel",
      description: "",
    });
    await db.insert(channelMemberships).values({
      channelId,
      userId: alice,
    });
    await db.insert(chisabotChannelMappings).values({
      channelId,
      userId: alice,
      threadId,
    });
  });

  afterAll(async () => {
    await closeDb?.();
  });

  test("loadAttachmentForTurn + resolveAttachmentParts produce valid base64 PNG (not comma-separated Uint8Array bytes) on PGlite", async () => {
    const id = randomUUID();
    await db.insert(attachments).values({
      id,
      channelId,
      uploadedBy: alice,
      name: "pixel.png",
      mimeType: "image/png",
      sizeBytes: PNG_1X1_BYTES.length,
      bytes: PNG_1X1_BYTES,
      attachedAt: new Date(),
    });

    const loaded = await loadAttachmentForTurn(
      db,
      { actorId: alice, threadId },
      id,
    );
    expect(loaded).not.toBeNull();
    expect(Buffer.isBuffer(loaded?.bytes)).toBe(true);
    expect(loaded?.bytes.equals(PNG_1X1_BYTES)).toBe(true);

    const resolved = (await resolveAttachmentParts(
      [
        {
          type: "image",
          source: { type: "url", value: `/api/attachments/${id}` },
        },
      ],
      (attId) => loadAttachmentForTurn(db, { actorId: alice, threadId }, attId),
    )) as Array<{
      type: string;
      source: { type: string; value: string; mimeType: string };
    }>;

    expect(resolved).toHaveLength(1);
    const value = resolved[0]?.source.value ?? "";
    expect(value).toBe(PNG_1X1_BASE64);
    expect(value.startsWith("iVBORw0")).toBe(true);
    expect(value).not.toContain(",");
    expect(() => atob(value)).not.toThrow();
    expect(Buffer.from(value, "base64").equals(PNG_1X1_BYTES)).toBe(true);
  });

  test("loadAttachmentForTurn + resolveAttachmentParts decode UTF-8 text attachments cleanly on PGlite", async () => {
    const id = randomUUID();
    const content = "你好 ChisaBot bytea UTF-8 test\nLine 2";
    const textBytes = Buffer.from(content, "utf8");
    await db.insert(attachments).values({
      id,
      channelId,
      uploadedBy: alice,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: textBytes.length,
      bytes: textBytes,
      attachedAt: new Date(),
    });

    const resolved = (await resolveAttachmentParts(
      [
        {
          type: "document",
          source: { type: "url", value: `/api/attachments/${id}` },
        },
      ],
      (attId) => loadAttachmentForTurn(db, { actorId: alice, threadId }, attId),
    )) as Array<{ type: string; text: string }>;

    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.type).toBe("text");
    expect(resolved[0]?.text).toContain(content);
  });

  test("resolveAttachmentParts defensively normalizes plain sliced Uint8Array views for both image and text", async () => {
    // Wrap PNG bytes inside a larger ArrayBuffer with non-zero byteOffset to prove
    // byteOffset/byteLength slicing is preserved without leaking surrounding bytes.
    const pngBacking = new Uint8Array(PNG_1X1_BYTES.length + 10);
    pngBacking.fill(0xaa);
    pngBacking.set(PNG_1X1_BYTES, 4);
    const pngSlice = new Uint8Array(
      pngBacking.buffer,
      4,
      PNG_1X1_BYTES.length,
    );
    expect(Buffer.isBuffer(pngSlice)).toBe(false);

    const textRaw = new TextEncoder().encode("hello sliced utf8");
    const textBacking = new Uint8Array(textRaw.length + 8);
    textBacking.fill(0x5a);
    textBacking.set(textRaw, 3);
    const textSlice = new Uint8Array(textBacking.buffer, 3, textRaw.length);
    expect(Buffer.isBuffer(textSlice)).toBe(false);

    const pngId = randomUUID();
    const textId = randomUUID();
    const fakeStore = new Map<string, StoredAttachment>([
      [
        pngId,
        {
          name: "sliced.png",
          mimeType: "image/png",
          bytes: pngSlice as unknown as Buffer,
        },
      ],
      [
        textId,
        {
          name: "sliced.txt",
          mimeType: "text/plain",
          bytes: textSlice as unknown as Buffer,
        },
      ],
    ]);

    const resolved = (await resolveAttachmentParts(
      [
        {
          type: "image",
          source: { type: "url", value: `/api/attachments/${pngId}` },
        },
        {
          type: "document",
          source: { type: "url", value: `/api/attachments/${textId}` },
        },
      ],
      async (id) => fakeStore.get(id) ?? null,
    )) as Array<
      | {
          type: "image";
          source: { type: "data"; value: string; mimeType: string };
        }
      | { type: "text"; text: string }
    >;

    const imgPart = resolved[0];
    expect(imgPart?.type).toBe("image");
    if (imgPart?.type === "image") {
      expect(imgPart.source.value).toBe(PNG_1X1_BASE64);
      expect(() => atob(imgPart.source.value)).not.toThrow();
    }

    const txtPart = resolved[1];
    expect(txtPart?.type).toBe("text");
    if (txtPart?.type === "text") {
      expect(txtPart.text).toBe('Attached file "sliced.txt":\n\nhello sliced utf8');
    }
  });

  test("chatFiles.row returns Node Buffer for bytea bytes on PGlite", async () => {
    const chatFiles = createChatFiles(db, {
      encryptionKey: Buffer.alloc(32, 7).toString("base64"),
      ownsBot: async () => true,
    });
    await chatFiles.ensure();

    const stored = await chatFiles.store(alice, "bot-bytea", {
      kind: "upload",
      name: "chat-pixel.png",
      mimeType: "image/png",
      bytes: PNG_1X1_BYTES,
    });

    const row = await chatFiles.row(alice, stored.id, true);
    expect(row).not.toBeNull();
    expect(row?.bytes).toBeDefined();
    expect(Buffer.isBuffer(row?.bytes)).toBe(true);
    if (row?.bytes && Buffer.isBuffer(row.bytes)) {
      expect(row.bytes.toString("base64")).toBe(PNG_1X1_BASE64);
    }
  });
});
