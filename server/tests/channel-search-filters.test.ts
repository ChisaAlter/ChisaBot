import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import {
  type ChannelStore,
  createChannelRoutes,
} from "../src/channels/routes";
import {
  markChannelSearchBackfillComplete,
  syncDirectThreadSearchMessages,
} from "../src/channels/search-index";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createThreadMessagesCache,
  messagesWindowAround,
  readCachedThreadMessages,
} from "../src/thread-messages-delta";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

const aliceActor: AuthenticatedActor = {
  id: "user-alice",
  email: "alice@example.com",
  role: "user",
};
const outsiderActor: AuthenticatedActor = {
  id: "user-outsider",
  email: "outsider@example.com",
  role: "user",
};

function buildRoutesApp(
  db: PgliteDatabaseHandle["db"],
  actorRef: { current: AuthenticatedActor },
) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    c,
    next,
  ) => {
    c.set("actor", actorRef.current);
    await next();
  };
  return createChannelRoutes(
    {} as unknown as ChannelStore,
    requireUser,
    undefined,
    undefined,
    db,
  );
}

describe("channel search filters, channel-scoped search, and anchor window", () => {
  let handle: PgliteDatabaseHandle;
  const currentActor = { current: aliceActor };

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await markChannelSearchBackfillComplete(handle.db.$client);

    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES
         ('user-alice', 'alice@example.com', 'Alice'),
         ('user-outsider', 'outsider@example.com', 'Outsider')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES
         ('agent-code', '代码助手', 'built_in', '{}'::jsonb),
         ('agent-ops', '运维助手', 'built_in', '{}'::jsonb)`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO channels (id, name, description, summary, last_message, last_message_at)
       VALUES
         ('ch-pg', '数据库性能调优', '', 'PostgreSQL 索引调优', '覆盖索引', '2026-06-10T10:00:00Z'),
         ('ch-ops', '线上告警排查', '', 'PostgreSQL 锁冲突', '重跑任务', '2026-06-02T10:00:00Z')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id) VALUES
         ('ch-pg', 'user-alice'),
         ('ch-ops', 'user-alice')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO channel_agents (channel_id, agent_id) VALUES
         ('ch-pg', 'agent-code'),
         ('ch-ops', 'agent-ops')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, updated_at) VALUES
         ('th-pg', 'user-alice', 'agent-code', '[]'::jsonb, '2026-06-10T10:00:00Z'),
         ('th-ops', 'user-alice', 'agent-ops', '[]'::jsonb, '2026-06-02T10:00:00Z')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_channel_mappings (channel_id, user_id, thread_id) VALUES
         ('ch-pg', 'user-alice', 'th-pg'),
         ('ch-ops', 'user-alice', 'th-ops')`,
    );

    await syncDirectThreadSearchMessages(handle.db.$client, {
      threadId: "th-pg",
      messages: [
        {
          id: "m-pg-1",
          role: "user",
          content: "PostgreSQL 15 订单表慢查询怎么加索引？",
          createdAt: "2026-06-08T08:00:00Z",
        },
        {
          id: "m-pg-2",
          role: "assistant",
          content: "针对 PostgreSQL 复合索引请遵循最左前缀原则。",
          createdAt: "2026-06-09T09:00:00Z",
        },
        {
          id: "m-pg-3",
          role: "assistant",
          content: "PostgreSQL 覆盖索引 INCLUDE 可以触发 Index Only Scan。",
          createdAt: "2026-06-10T10:00:00Z",
        },
        {
          id: "m-pg-tool",
          role: "tool",
          content: "PostgreSQL internal tool output should never be indexed",
          createdAt: "2026-06-10T10:01:00Z",
        },
      ],
    });

    await syncDirectThreadSearchMessages(handle.db.$client, {
      threadId: "th-ops",
      messages: [
        {
          id: "m-ops-1",
          role: "user",
          content: "PostgreSQL 并发重建索引会锁表吗？",
          createdAt: "2026-06-01T10:00:00Z",
        },
      ],
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  test("GET /search preserves default 1-hit-per-channel and exposes channelMatchCount", async () => {
    currentActor.current = aliceActor;
    const app = buildRoutesApp(handle.db, currentActor);
    const res = await app.request("/search?q=PostgreSQL");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      hits: {
        channelId: string;
        messageId: string | null;
        channelMatchCount?: number;
      }[];
    };
    expect(body.hits.length).toBe(2);
    const pgHit = body.hits.find((h) => h.channelId === "ch-pg");
    expect(pgHit?.messageId).toBe("m-pg-3");
    expect(pgHit?.channelMatchCount).toBe(3);
  });

  test("GET /search filters accurately by channelId, agentId, role, from, to, and returns multiple hits when channelId is set", async () => {
    currentActor.current = aliceActor;
    const app = buildRoutesApp(handle.db, currentActor);

    // channelId -> multiple hits in ch-pg ordered newest first
    const chRes = await app.request("/search?q=PostgreSQL&channelId=ch-pg");
    expect(chRes.status).toBe(200);
    const chBody = (await chRes.json()) as {
      hits: { channelId: string; messageId: string | null; role: string }[];
    };
    expect(chBody.hits.map((h) => h.messageId)).toEqual([
      "m-pg-3",
      "m-pg-2",
      "m-pg-1",
    ]);

    // role=assistant + agentId=agent-code
    const roleRes = await app.request(
      "/search?q=PostgreSQL&channelId=ch-pg&role=assistant&agentId=agent-code",
    );
    expect(roleRes.status).toBe(200);
    const roleBody = (await roleRes.json()) as {
      hits: { messageId: string | null }[];
    };
    expect(roleBody.hits.map((h) => h.messageId)).toEqual(["m-pg-3", "m-pg-2"]);

    // date range [2026-06-01, 2026-06-05] matches only ch-ops
    const dateRes = await app.request(
      "/search?q=PostgreSQL&from=2026-06-01&to=2026-06-05",
    );
    expect(dateRes.status).toBe(200);
    const dateBody = (await dateRes.json()) as {
      hits: { channelId: string; messageId: string | null }[];
    };
    expect(dateBody.hits.map((h) => h.messageId)).toEqual(["m-ops-1"]);
  });

  test("GET /search rejects invalid filter values with HTTP 400", async () => {
    currentActor.current = aliceActor;
    const app = buildRoutesApp(handle.db, currentActor);

    expect((await app.request("/search?q=pg&role=tool")).status).toBe(400);
    expect((await app.request("/search?q=pg&from=not-a-date")).status).toBe(
      400,
    );
    expect(
      (await app.request("/search?q=pg&from=2026-06-10&to=2026-06-01")).status,
    ).toBe(400);
    expect((await app.request("/search?q=pg&limit=abc")).status).toBe(400);
  });

  test("GET /:channelId/search returns paginated hits and enforces channel membership", async () => {
    currentActor.current = aliceActor;
    const app = buildRoutesApp(handle.db, currentActor);

    const page1 = await app.request("/ch-pg/search?q=PostgreSQL&limit=2&offset=0");
    expect(page1.status).toBe(200);
    const body1 = (await page1.json()) as {
      hits: { messageId: string | null; role: string }[];
      total: number;
      hasMore: boolean;
      backfillComplete: boolean;
    };
    expect(body1.total).toBe(3);
    expect(body1.hasMore).toBe(true);
    expect(body1.backfillComplete).toBe(true);
    expect(body1.hits.map((h) => h.messageId)).toEqual(["m-pg-3", "m-pg-2"]);

    const page2 = await app.request("/ch-pg/search?q=PostgreSQL&limit=2&offset=2");
    expect(page2.status).toBe(200);
    const body2 = (await page2.json()) as {
      hits: { messageId: string | null }[];
      hasMore: boolean;
    };
    expect(body2.hasMore).toBe(false);
    expect(body2.hits.map((h) => h.messageId)).toEqual(["m-pg-1"]);

    // Non-member cannot search ch-pg
    currentActor.current = outsiderActor;
    const forbidden = await app.request("/ch-pg/search?q=PostgreSQL");
    expect(forbidden.status).toBe(404);
  });

  test("messagesWindowAround and readCachedThreadMessages support aroundMessageId on >120-message threads", async () => {
    const messages = Array.from({ length: 300 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Turn ${i}`,
    }));

    const window = messagesWindowAround(messages, "msg-25", 40);
    expect(window).not.toBeNull();
    expect(window?.start).toBe(5);
    expect(window?.end).toBe(45);
    expect(window?.messages.length).toBe(40);
    expect(window?.hasMore).toBe(true);
    expect(window?.hasNewer).toBe(true);
    expect(window?.anchorIndex).toBe(20);
    expect(messagesWindowAround(messages, "missing-id", 40)).toBeNull();

    const cache = createThreadMessagesCache();
    const res = await readCachedThreadMessages({
      cache,
      params: {
        threadId: "th-long",
        hasSince: false,
        hasCursor: false,
        hasTail: false,
        hasBefore: false,
        hasAroundMessageId: true,
        hasFrom: false,
        since: null,
        cursor: null,
        tail: null,
        before: null,
        aroundMessageId: "msg-10",
        from: null,
        limit: 30,
      },
      loadDigest: async () => ({ digest: "d1", count: messages.length }),
      loadMessages: async () => messages,
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });
    expect(res.kind).toBe("delta");
    if (res.kind === "delta") {
      const slice = res.body.messages as { id: string }[];
      expect(slice.some((m) => m.id === "msg-10")).toBe(true);
      expect(slice.length).toBe(30);
    }

    const notFound = await readCachedThreadMessages({
      cache,
      params: {
        threadId: "th-long",
        hasSince: false,
        hasCursor: false,
        hasTail: false,
        hasBefore: false,
        hasAroundMessageId: true,
        hasFrom: false,
        since: null,
        cursor: null,
        tail: null,
        before: null,
        aroundMessageId: "nope",
        from: null,
        limit: 30,
      },
      loadDigest: async () => ({ digest: "d1", count: messages.length }),
      loadMessages: async () => messages,
      annotate: async (list) => ({ messages: [...list], complete: true }),
    });
    expect(notFound.kind).toBe("not_found");
  });
});
