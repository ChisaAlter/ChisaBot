import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createImageDims } from "../src/image-dims";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import { createMessageTimestamps } from "../src/message-timestamps";
import {
  createThreadMessagesCache,
  DEFAULT_HISTORY_PAGE_MESSAGES,
  extendPrefixHashes,
  findDivergedIndex,
  messagesDelta,
  messagesPageBefore,
  prefixHashes,
  readCachedThreadMessages,
  tailMessagesPage,
} from "../src/thread-messages-delta";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-cache-test";
const BOT_ID = "bot-cache-test";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

function makeMessages(count: number, prefix = "msg"): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      id: `${prefix}-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Message content #${i} ${"x".repeat(64)}`,
      metadata: {
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      },
    });
  }
  return out;
}

describe("extendPrefixHashes & findDivergedIndex", () => {
  test("produces bit-identical prefix hashes across appends, edits, truncations, and key-order changes", () => {
    const base = makeMessages(50);
    const basePrefix = prefixHashes(base);

    // 1. Identical cloned array
    const cloned = JSON.parse(JSON.stringify(base)) as unknown[];
    expect(findDivergedIndex(base, cloned)).toBe(50);
    expect(extendPrefixHashes(base, basePrefix, cloned)).toEqual(basePrefix);

    // 2. Single-message append
    const appended = [
      ...cloned,
      { id: "msg-50", role: "user", content: "new tail message" },
    ];
    expect(findDivergedIndex(base, appended)).toBe(50);
    expect(extendPrefixHashes(base, basePrefix, appended)).toEqual(
      prefixHashes(appended),
    );

    // 3. Streaming update of last message
    const streamed = JSON.parse(JSON.stringify(base)) as Record<
      string,
      unknown
    >[];
    const last = streamed[49];
    if (last) last.content = `${String(last.content)} + streaming chunk`;
    expect(findDivergedIndex(base, streamed)).toBe(49);
    expect(extendPrefixHashes(base, basePrefix, streamed)).toEqual(
      prefixHashes(streamed),
    );

    // 4. Mid-thread edit
    const edited = JSON.parse(JSON.stringify(base)) as Record<
      string,
      unknown
    >[];
    const mid = edited[17];
    if (mid) mid.content = "edited in the middle";
    expect(findDivergedIndex(base, edited)).toBe(17);
    expect(extendPrefixHashes(base, basePrefix, edited)).toEqual(
      prefixHashes(edited),
    );

    // 5. Truncation to shorter prefix
    const truncated = cloned.slice(0, 20);
    expect(findDivergedIndex(base, truncated)).toBe(20);
    expect(extendPrefixHashes(base, basePrefix, truncated)).toEqual(
      prefixHashes(truncated),
    );

    // 6. Empty array transitions
    expect(extendPrefixHashes(base, basePrefix, [])).toEqual(prefixHashes([]));
    expect(extendPrefixHashes([], prefixHashes([]), base)).toEqual(basePrefix);

    // 7. Object key-order difference must be detected as diverged
    const reorderedA = [{ a: 1, b: 2 }];
    const reorderedB = [{ b: 2, a: 1 }];
    expect(findDivergedIndex(reorderedA, reorderedB)).toBe(0);
    expect(
      extendPrefixHashes(reorderedA, prefixHashes(reorderedA), reorderedB),
    ).toEqual(prefixHashes(reorderedB));
  });
});

describe("createThreadMessagesCache LRU & memory bounds", () => {
  test("enforces maxEntries with LRU eviction and refreshes recency on get", () => {
    const cache = createThreadMessagesCache({
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    });
    const m1 = makeMessages(2, "t1");
    const m2 = makeMessages(2, "t2");
    const m3 = makeMessages(2, "t3");

    expect(
      cache.set("t1", {
        digest: "d1:2",
        rawMessages: m1,
        rawPrefix: null,
        annotatedMessages: m1,
        annotatedPrefix: prefixHashes(m1),
        annotatedComplete: true,
      }),
    ).toBe(true);
    expect(
      cache.set("t2", {
        digest: "d2:2",
        rawMessages: m2,
        rawPrefix: null,
        annotatedMessages: m2,
        annotatedPrefix: prefixHashes(m2),
        annotatedComplete: true,
      }),
    ).toBe(true);
    // Touch t1 so t2 becomes least-recently-used
    expect(cache.get("t1")?.digest).toBe("d1:2");

    expect(
      cache.set("t3", {
        digest: "d3:2",
        rawMessages: m3,
        rawPrefix: null,
        annotatedMessages: m3,
        annotatedPrefix: prefixHashes(m3),
        annotatedComplete: true,
      }),
    ).toBe(true);

    expect(cache.size()).toBe(2);
    expect(cache.get("t1")).toBeDefined();
    expect(cache.get("t2")).toBeUndefined();
    expect(cache.get("t3")).toBeDefined();
  });

  test("enforces maxBytes budget and refuses oversized single entries", () => {
    const small = makeMessages(2, "s");
    const smallPrefix = prefixHashes(small);
    const probeCache = createThreadMessagesCache();
    probeCache.set("probe", {
      digest: "d:2",
      rawMessages: small,
      rawPrefix: null,
      annotatedMessages: small,
      annotatedPrefix: smallPrefix,
      annotatedComplete: true,
    });
    const singleBytes = probeCache.bytes();

    const cache = createThreadMessagesCache({
      maxEntries: 10,
      maxBytes: Math.floor(singleBytes * 1.5),
    });

    expect(
      cache.set("t1", {
        digest: "d1:2",
        rawMessages: small,
        rawPrefix: null,
        annotatedMessages: small,
        annotatedPrefix: smallPrefix,
        annotatedComplete: true,
      }),
    ).toBe(true);
    expect(cache.size()).toBe(1);
    expect(cache.bytes()).toBeLessThanOrEqual(Math.floor(singleBytes * 1.5));

    // Second entry forces eviction of t1 due to byte budget
    expect(
      cache.set("t2", {
        digest: "d2:2",
        rawMessages: small,
        rawPrefix: null,
        annotatedMessages: small,
        annotatedPrefix: smallPrefix,
        annotatedComplete: true,
      }),
    ).toBe(true);
    expect(cache.size()).toBe(1);
    expect(cache.get("t1")).toBeUndefined();
    expect(cache.get("t2")).toBeDefined();

    // Oversized entry is rejected and removes any stale entry for that threadId
    const huge = makeMessages(50, "huge");
    expect(
      cache.set("t2", {
        digest: "huge:50",
        rawMessages: huge,
        rawPrefix: null,
        annotatedMessages: huge,
        annotatedPrefix: prefixHashes(huge),
        annotatedComplete: true,
      }),
    ).toBe(false);
    expect(cache.get("t2")).toBeUndefined();
    expect(cache.size()).toBe(0);
    expect(cache.bytes()).toBe(0);
  });
});

describe("readCachedThreadMessages unit behaviors", () => {
  test("short-circuits unchanged ?since polls with zero loadMessages and zero annotate calls", async () => {
    const cache = createThreadMessagesCache();
    const msgs = makeMessages(30);
    let digest = "digest-v1";
    let loadCalls = 0;
    const annotatedSizes: number[] = [];

    const runRead = (since: string | null, cursor: string | null) =>
      readCachedThreadMessages({
        cache,
        params: {
          threadId: "t-poll",
          hasSince: true,
          hasCursor: cursor !== null,
          hasTail: false,
          hasBefore: false,
          hasFrom: false,
          since,
          cursor,
          tail: null,
          before: null,
          from: null,
          limit: DEFAULT_HISTORY_PAGE_MESSAGES,
        },
        loadDigest: async () => ({ digest, count: msgs.length }),
        loadMessages: async () => {
          loadCalls += 1;
          return JSON.parse(JSON.stringify(msgs)) as unknown[];
        },
        annotate: async (list) => {
          annotatedSizes.push(list.length);
          return { messages: [...list], complete: true };
        },
      });

    // Cold read
    const first = await runRead("", null);
    if (first.kind !== "delta") throw new Error("Expected delta result");
    expect(loadCalls).toBe(1);
    expect(annotatedSizes).toEqual([30]);
    const version = first.body.version as string;
    const cursor = first.body.cursor as string;

    // Unchanged poll: zero loadMessages, zero annotate
    const unchanged = await runRead(version, cursor);
    expect(unchanged).toEqual({
      kind: "delta",
      body: { unchanged: true, version, cursor },
    });
    expect(loadCalls).toBe(1);
    expect(annotatedSizes).toEqual([30]);

    // Append 1 message: only the 1 appended suffix message is annotated
    msgs.push({ id: "msg-30", role: "user", content: "appended message" });
    digest = "digest-v2";
    const afterAppend = await runRead(version, cursor);
    expect(afterAppend.kind).toBe("delta");
    expect(loadCalls).toBe(2);
    expect(annotatedSizes).toEqual([30, 1]);
    expect(afterAppend.body).toEqual(messagesDelta(msgs, version, cursor));
  });

  test("does not double-hash when tail covers the entire thread (hasMore: false)", async () => {
    // 1. Direct tailMessagesPage check: when hasMore is false, prefixHashes is not needed
    const small = makeMessages(10);
    const page = tailMessagesPage(small, 40);
    expect(page.hasMore).toBe(false);
    expect(page.olderCursor).toBeUndefined();

    // 2. readCachedThreadMessages check: cold tail=40 on 10 messages computes rawPrefix/annotatedPrefix at most once
    const cache = createThreadMessagesCache();
    let annotateCalls = 0;
    const result = await readCachedThreadMessages({
      cache,
      params: {
        threadId: "t-tail-full",
        hasSince: false,
        hasCursor: false,
        hasTail: true,
        hasBefore: false,
        hasFrom: false,
        since: null,
        cursor: null,
        tail: 40,
        before: null,
        from: null,
        limit: DEFAULT_HISTORY_PAGE_MESSAGES,
      },
      loadDigest: async () => ({ digest: "d-small", count: small.length }),
      loadMessages: async () => small,
      annotate: async (list) => {
        annotateCalls += 1;
        return {
          messages: list.map((m) => ({
            ...(m as Record<string, unknown>),
            annotated: true,
          })),
          complete: true,
        };
      },
    });
    expect(result.kind).toBe("delta");
    expect(annotateCalls).toBe(1);
    // Because tail had hasMore: false, rawPrefix was never eagerly computed!
    const cachedEntry = cache.get("t-tail-full");
    expect(cachedEntry?.annotatedComplete).toBe(true);
    expect(cachedEntry?.annotatedPrefix).not.toBeNull();
    expect(cachedEntry?.rawPrefix).toBeNull();
  });

  test("skips caching annotated snapshot as complete when annotate returns complete: false, then upgrades on recovery", async () => {
    const cache = createThreadMessagesCache();
    const msgs = makeMessages(5);
    let failAnnotation = true;
    let loadCalls = 0;
    let annotateCalls = 0;

    const read = (since: string | null) =>
      readCachedThreadMessages({
        cache,
        params: {
          threadId: "t-incomplete",
          hasSince: true,
          hasCursor: false,
          hasTail: false,
          hasBefore: false,
          hasFrom: false,
          since,
          cursor: null,
          tail: null,
          before: null,
          from: null,
          limit: DEFAULT_HISTORY_PAGE_MESSAGES,
        },
        loadDigest: async () => ({ digest: "d-inc", count: msgs.length }),
        loadMessages: async () => {
          loadCalls += 1;
          return msgs;
        },
        annotate: async (list) => {
          annotateCalls += 1;
          if (failAnnotation) {
            return { messages: [...list], complete: false };
          }
          return {
            messages: list.map((m) => ({
              ...(m as Record<string, unknown>),
              recovered: true,
            })),
            complete: true,
          };
        },
      });

    // First call: incomplete -> cached entry has annotatedComplete: false
    const r1 = await read("");
    if (r1.kind !== "delta") throw new Error("Expected delta result");
    expect(loadCalls).toBe(1);
    expect(annotateCalls).toBe(1);
    expect(cache.get("t-incomplete")?.annotatedComplete).toBe(false);

    // Second call with same digest after DB recovers: reuses cached rawMessages (0 loadMessages), re-annotates and upgrades cache
    failAnnotation = false;
    const r2 = await read(r1.body.version as string);
    if (r2.kind !== "delta") throw new Error("Expected delta result");
    expect(loadCalls).toBe(1);
    expect(annotateCalls).toBe(2);
    expect(cache.get("t-incomplete")?.annotatedComplete).toBe(true);
    expect(r2.body.unchanged).toBeUndefined();

    // Third call with new version: short-circuits completely!
    const r3 = await read(r2.body.version as string);
    if (r3.kind !== "delta") throw new Error("Expected delta result");
    expect(r3.body.unchanged).toBe(true);
    expect(loadCalls).toBe(1);
    expect(annotateCalls).toBe(2);
  });

  test("slow concurrent read with older digest does not overwrite newer hot cache entry", async () => {
    const cache = createThreadMessagesCache();
    const olderMsgs = makeMessages(4, "old");
    const newerMsgs = makeMessages(5, "new");

    let releaseSlowLoad!: () => void;
    const slowLoadGate = new Promise<void>((resolve) => {
      releaseSlowLoad = resolve;
    });

    const params = {
      threadId: "t-race",
      hasSince: true,
      hasCursor: false,
      hasTail: false,
      hasBefore: false,
      hasFrom: false,
      since: "",
      cursor: null,
      tail: null,
      before: null,
      from: null,
      limit: DEFAULT_HISTORY_PAGE_MESSAGES,
    };

    // Request A reads D1:4 and pauses during loadMessages
    const slowReq = readCachedThreadMessages({
      cache,
      params,
      loadDigest: async () => ({ digest: "d-old", count: olderMsgs.length }),
      loadMessages: async () => {
        await slowLoadGate;
        return olderMsgs;
      },
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });

    // Request B reads D2:5 and completes immediately, warming the cache
    const fastRes = await readCachedThreadMessages({
      cache,
      params,
      loadDigest: async () => ({ digest: "d-new", count: newerMsgs.length }),
      loadMessages: async () => newerMsgs,
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });
    if (fastRes.kind !== "delta") throw new Error("Expected delta result");
    expect(cache.get("t-race")?.digest).toBe("d-new:5");

    // Release slow Request A; its saveCache must not clobber d-new:5
    releaseSlowLoad();
    const slowRes = await slowReq;
    expect(slowRes.kind).toBe("delta");
    expect(cache.get("t-race")?.digest).toBe("d-new:5");

    // Subsequent poll on d-new:5 short-circuits with 0 loadMessages and 0 annotate
    let pollLoadCalls = 0;
    let pollAnnotateCalls = 0;
    const pollRes = await readCachedThreadMessages({
      cache,
      params: {
        ...params,
        hasCursor: true,
        since: fastRes.body.version as string,
        cursor: fastRes.body.cursor as string,
      },
      loadDigest: async () => ({ digest: "d-new", count: newerMsgs.length }),
      loadMessages: async () => {
        pollLoadCalls += 1;
        return newerMsgs;
      },
      annotate: async (list) => {
        pollAnnotateCalls += 1;
        return { messages: [...list], complete: true };
      },
    });
    expect(pollRes).toEqual({
      kind: "delta",
      body: {
        unchanged: true,
        version: fastRes.body.version,
        cursor: fastRes.body.cursor,
      },
    });
    expect(pollLoadCalls).toBe(0);
    expect(pollAnnotateCalls).toBe(0);
  });

  test("same-digest concurrent tail read does not clear annotatedComplete written by concurrent delta read", async () => {
    const cache = createThreadMessagesCache();
    const msgs = makeMessages(12, "same");

    let releaseTailLoad!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTailLoad = resolve;
    });

    const tailReq = readCachedThreadMessages({
      cache,
      params: {
        threadId: "t-same-race",
        hasSince: false,
        hasCursor: false,
        hasTail: true,
        hasBefore: false,
        hasFrom: false,
        since: null,
        cursor: null,
        tail: 5,
        before: null,
        from: null,
        limit: DEFAULT_HISTORY_PAGE_MESSAGES,
      },
      loadDigest: async () => ({ digest: "d-same", count: msgs.length }),
      loadMessages: async () => {
        await tailGate;
        return msgs;
      },
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });

    const deltaRes = await readCachedThreadMessages({
      cache,
      params: {
        threadId: "t-same-race",
        hasSince: true,
        hasCursor: false,
        hasTail: false,
        hasBefore: false,
        hasFrom: false,
        since: "",
        cursor: null,
        tail: null,
        before: null,
        from: null,
        limit: DEFAULT_HISTORY_PAGE_MESSAGES,
      },
      loadDigest: async () => ({ digest: "d-same", count: msgs.length }),
      loadMessages: async () => msgs,
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });
    expect(deltaRes.kind).toBe("delta");
    expect(cache.get("t-same-race")?.annotatedComplete).toBe(true);

    releaseTailLoad();
    const tailRes = await tailReq;
    expect(tailRes.kind).toBe("delta");
    const entry = cache.get("t-same-race");
    expect(entry?.annotatedComplete).toBe(true);
    expect(entry?.annotatedMessages).not.toBeNull();
    expect(entry?.rawPrefix).not.toBeNull();
  });
});

describe("image-dims and message-timestamps completeness status", () => {
  test(
    "image-dims reports complete: false when missing legacy images exceed LAZY_PER_CALL (64) and on DB errors",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "chisabot-img-complete-"));
      const handle = await createPgliteDatabase(toPgliteUrl(dir), {
        migrationsDir: MIGRATIONS_DIR,
      });
      try {
        await ensureAllRuntimeTables(handle.db.$client);
        const dims = createImageDims(handle.db);

        // 70 unique missing legacy attachment URLs (> LAZY_PER_CALL = 64)
        const messages = Array.from({ length: 70 }, (_, i) => {
          const hex = i.toString(16).padStart(12, "0");
          return {
            id: `img-${i}`,
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "url",
                  value: `/api/attachments/00000000-0000-0000-0000-${hex}`,
                },
              },
            ],
          };
        });

        const pass1 = await dims.annotateMessagesWithStatus(messages);
        expect(pass1.complete).toBe(false);

        // Second pass resolves the remaining 6 images -> complete: true
        const pass2 = await dims.annotateMessagesWithStatus(messages);
        expect(pass2.complete).toBe(true);
      } finally {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("message-timestamps reports complete: false on transient DB lookup error and recovers when DB succeeds", async () => {
    let shouldFail = true;
    const fakeDb = {
      $client: {
        unsafe: async () => {
          if (shouldFail) throw new Error("transient DB failure");
          return [];
        },
      },
    } as unknown as Parameters<typeof createMessageTimestamps>[0];

    const timestamps = createMessageTimestamps(fakeDb);
    const messages = [{ id: "u-1", role: "user", content: "hello" }];

    const failed = await timestamps.annotateMessagesWithStatus(
      "t-ts-err",
      messages,
    );
    expect(failed.complete).toBe(false);

    shouldFail = false;
    const recovered = await timestamps.annotateMessagesWithStatus(
      "t-ts-err",
      messages,
    );
    expect(recovered.complete).toBe(true);
  });
});

describe("local-conversations PGlite integration: cache parity & invalidation", () => {
  let dir: string;
  let handle: PgliteDatabaseHandle;
  let cachedBackend: LocalConversationBackend;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "chisabot-delta-cache-"));
    handle = await createPgliteDatabase(toPgliteUrl(dir), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    cachedBackend = await createLocalConversations(handle.db);
  }, 30_000);

  afterAll(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function createUncachedBackend(): Promise<LocalConversationBackend> {
    return createLocalConversations(handle.db);
  }

  async function seedThread(
    threadId: string,
    messages: readonly Record<string, unknown>[],
  ): Promise<void> {
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::text::jsonb)
       ON CONFLICT (id) DO UPDATE SET messages = EXCLUDED.messages`,
      [threadId, OWNER_ID, BOT_ID, JSON.stringify(messages)],
    );
  }

  async function fetchMessages(
    backend: LocalConversationBackend,
    threadId: string,
    query = "",
  ): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
    const req = new Request(
      `http://localhost/api/conversations/threads/${threadId}/messages${query}`,
      { method: "GET" },
    );
    const res = await backend.handle(req, OWNER_ID);
    if (!res) throw new Error("Expected response from local-conversations");
    const text = await res.text();
    return {
      status: res.status,
      text,
      json: JSON.parse(text) as Record<string, unknown>,
    };
  }

  test("cache hits return byte-identical responses to uncached reads across plain, ?since, ?cursor, ?tail, ?before, and ?from", async () => {
    const threadId = "thread-parity-1";
    const messages = makeMessages(60);
    await seedThread(threadId, messages);

    const queries = [
      "",
      "?since=",
      "?tail=20",
      "?tail=100",
      `?from=${String(messages[25]?.id)}`,
      `?from=${String(messages[25]?.id)}&tail=10`,
    ];

    // Warm the cache on cachedBackend
    for (const q of queries) {
      await fetchMessages(cachedBackend, threadId, q);
    }

    // Compare cached hit vs fresh uncached backend byte-for-byte
    for (const q of queries) {
      const fresh = await createUncachedBackend();
      const cachedRes = await fetchMessages(cachedBackend, threadId, q);
      const uncachedRes = await fetchMessages(fresh, threadId, q);
      expect(cachedRes.status).toBe(uncachedRes.status);
      expect(cachedRes.text).toBe(uncachedRes.text);
    }

    // Also verify ?since + ?cursor unchanged and ?before pagination
    const deltaInit = await fetchMessages(cachedBackend, threadId, "?since=");
    const version = deltaInit.json.version as string;
    const cursor = deltaInit.json.cursor as string;
    const sinceQuery = `?since=${encodeURIComponent(version)}&cursor=${encodeURIComponent(cursor)}`;
    const cachedSince = await fetchMessages(cachedBackend, threadId, sinceQuery);
    const uncachedSince = await fetchMessages(
      await createUncachedBackend(),
      threadId,
      sinceQuery,
    );
    expect(cachedSince.text).toBe(uncachedSince.text);
    expect(cachedSince.json.unchanged).toBe(true);

    const tailRes = await fetchMessages(cachedBackend, threadId, "?tail=20");
    const olderCursor = tailRes.json.olderCursor as string;
    expect(olderCursor).toBeTruthy();
    const beforeQuery = `?before=${encodeURIComponent(olderCursor)}&limit=15`;
    const cachedBefore = await fetchMessages(
      cachedBackend,
      threadId,
      beforeQuery,
    );
    const uncachedBefore = await fetchMessages(
      await createUncachedBackend(),
      threadId,
      beforeQuery,
    );
    expect(cachedBefore.status).toBe(200);
    expect(cachedBefore.text).toBe(uncachedBefore.text);
  });

  test("invalidates cache on message edits, truncations, audit-retention timestamp backfills, and schedules silent-run removals without updated_at changes", async () => {
    const threadId = "thread-invalidation-1";
    const messages = makeMessages(50);
    await seedThread(threadId, messages);

    // Warm cache and obtain version, cursor, and olderCursor
    const initDelta = await fetchMessages(cachedBackend, threadId, "?since=");
    const v1 = initDelta.json.version as string;
    const c1 = initDelta.json.cursor as string;
    const initTail = await fetchMessages(cachedBackend, threadId, "?tail=15");
    const olderCursorV1 = initTail.json.olderCursor as string;

    // 1. Mid-thread edit (even without updating updated_at)
    const edited = JSON.parse(JSON.stringify(messages)) as Record<
      string,
      unknown
    >[];
    if (edited[10]) edited[10].content = "edited message #10";
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb WHERE id = $1",
      [threadId, JSON.stringify(edited)],
    );

    const afterEditDelta = await fetchMessages(
      cachedBackend,
      threadId,
      `?since=${encodeURIComponent(v1)}&cursor=${encodeURIComponent(c1)}`,
    );
    expect(afterEditDelta.json.unchanged).toBeUndefined();
    expect(afterEditDelta.json.start).toBe(0);
    expect((afterEditDelta.json.messages as Record<string, unknown>[])[10]?.content).toBe(
      "edited message #10",
    );

    // Stale before cursor must return HTTP 409
    const staleBeforeEdit = await fetchMessages(
      cachedBackend,
      threadId,
      `?before=${encodeURIComponent(olderCursorV1)}&limit=10`,
    );
    expect(staleBeforeEdit.status).toBe(409);

    // 2. audit-retention.ts-style timestamp backfill (sets metadata.createdAt without touching updated_at)
    const v2 = afterEditDelta.json.version as string;
    const tailV2 = await fetchMessages(cachedBackend, threadId, "?tail=15");
    const olderCursorV2 = tailV2.json.olderCursor as string;

    const backfilled = JSON.parse(JSON.stringify(edited)) as Record<
      string,
      unknown
    >[];
    if (backfilled[5]) {
      backfilled[5].metadata = { createdAt: "2026-01-01T00:00:00.000Z" };
    }
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb WHERE id = $1",
      [threadId, JSON.stringify(backfilled)],
    );

    const afterBackfill = await fetchMessages(
      cachedBackend,
      threadId,
      `?since=${encodeURIComponent(v2)}`,
    );
    expect(afterBackfill.json.unchanged).toBeUndefined();
    expect(
      (
        (afterBackfill.json.messages as Record<string, unknown>[])[5]
          ?.metadata as Record<string, unknown>
      )?.createdAt,
    ).toBe("2026-01-01T00:00:00.000Z");

    const staleBeforeBackfill = await fetchMessages(
      cachedBackend,
      threadId,
      `?before=${encodeURIComponent(olderCursorV2)}&limit=10`,
    );
    expect(staleBeforeBackfill.status).toBe(409);

    // 3. schedules/service.ts removeSilentRunMessages SQL (truncates tail without touching updated_at)
    const v3 = afterBackfill.json.version as string;
    const c3 = afterBackfill.json.cursor as string;
    const silentMsgId = String(backfilled[48]?.id);
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads t
          SET messages = (
            SELECT coalesce(jsonb_agg(e.m ORDER BY e.i), '[]'::jsonb)
              FROM jsonb_array_elements(t.messages) WITH ORDINALITY AS e(m, i)
             WHERE e.i < (
               SELECT min(x.i) FROM jsonb_array_elements(t.messages) WITH ORDINALITY AS x(m, i)
                WHERE x.m->>'id' = $3
             )
          )
        WHERE t.id = $1 AND t.owner_user_id = $2`,
      [threadId, OWNER_ID, silentMsgId],
    );

    const afterSilentRemoval = await fetchMessages(
      cachedBackend,
      threadId,
      `?since=${encodeURIComponent(v3)}&cursor=${encodeURIComponent(c3)}`,
    );
    expect(afterSilentRemoval.json.unchanged).toBeUndefined();
    expect(afterSilentRemoval.json.start).toBe(0);
    expect((afterSilentRemoval.json.messages as unknown[]).length).toBe(48);

    // 4. Truncation to 10 messages invalidates cursor at index 48 -> HTTP 409
    const tailV3 = await fetchMessages(cachedBackend, threadId, "?tail=10");
    const olderCursorV3 = tailV3.json.olderCursor as string;
    const truncated = backfilled.slice(0, 10);
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb WHERE id = $1",
      [threadId, JSON.stringify(truncated)],
    );
    const staleAfterTruncate = await fetchMessages(
      cachedBackend,
      threadId,
      `?before=${encodeURIComponent(olderCursorV3)}&limit=10`,
    );
    expect(staleAfterTruncate.status).toBe(409);
    const freshAfterTruncate = await fetchMessages(cachedBackend, threadId, "");
    expect((freshAfterTruncate.json.messages as unknown[]).length).toBe(10);
    expect(messagesPageBefore(truncated, olderCursorV3, 10)).toBeNull();
  });
});
