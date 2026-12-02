import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { BotReset } from "../src/agents/lifecycle-reset";
import { createBotReset } from "../src/agents/lifecycle-reset";
import { createAgentPurge } from "../src/agents/purge";
import type { AppVariables } from "../src/auth/guards";
import {
  BOT_THREAD_ORPHAN_GRACE_MS,
  buildBotThreadOrphanCte,
  createBotThreads,
} from "../src/bot-threads";
import type { Database } from "../src/db/client";

/**
 * 全端同步（DESIGN.md §42）：服务器上的「当前对话」指针。用一个只认这几条 SQL 的假库测路由行为：
 * 迁移只在为空时写、「新对话」覆盖、别人的对话不能设、同步回复带上变化戳。
 */
type ThreadRow = {
  owner_user_id: string;
  agent_id: string;
  locked?: boolean;
  name?: string;
  updated?: number;
  messages?: { role: string; content: unknown }[];
};

function fakeDatabase(
  threads: Record<string, ThreadRow> = {},
  events: Record<string, number> = {},
  options: {
    hasWorkersTable?: boolean;
    hasTruncationsTable?: boolean;
    onQuery?: (query: string, params: unknown[]) => void;
  } = {},
) {
  const hasWorkersTable = options.hasWorkersTable ?? true;
  const hasTruncationsTable = options.hasTruncationsTable ?? true;
  const pointers = new Map<string, { thread_id: string; updated_at: Date }>();
  const queries: string[] = [];
  const unsafe = async (query: string, params: unknown[] = []) => {
    const q = query.replace(/\s+/g, " ").trim();
    queries.push(q);
    options.onQuery?.(q, params);
    if (q.startsWith("CREATE TABLE")) return [];
    if (
      q.startsWith("SELECT thread_id, updated_at FROM chisabot_bot_threads")
    ) {
      const row = pointers.get(`${params[0]}|${params[1]}`);
      return row ? [row] : [];
    }
    if (q.startsWith("INSERT INTO chisabot_bot_threads")) {
      const key = `${params[0]}|${params[1]}`;
      if (q.includes("DO NOTHING") && pointers.has(key)) return [];
      pointers.set(key, {
        thread_id: String(params[2]),
        updated_at: new Date(),
      });
      return [];
    }
    if (
      q.startsWith("SELECT owner_user_id, agent_id FROM chisabot_local_threads")
    ) {
      const row = threads[String(params[0])];
      return row ? [row] : [];
    }
    if (
      q.startsWith("SELECT t.owner_user_id AS owner") &&
      q.includes("AS revision")
    ) {
      const row = threads[String(params[0])];
      const owner = row?.owner_user_id ?? null;
      const caller = String(params[1]);
      if (owner && owner !== caller) {
        return [
          {
            owner,
            locked: row?.locked ?? null,
            seq: null,
            inbox: null,
            workers: null,
            revision: null,
          },
        ];
      }
      const seq = events[String(params[0])];
      const includesTruncations = q.includes("chisabot_thread_truncations");
      return [
        {
          owner,
          locked: row?.locked ?? null,
          seq: seq ? String(seq) : null,
          inbox: null,
          workers: null,
          revision: includesTruncations
            ? params[0] === "t1"
              ? "3"
              : "0"
            : "0",
        },
      ];
    }
    if (q.startsWith("SELECT t.owner_user_id AS owner")) {
      const row = threads[String(params[0])];
      const seq = events[String(params[0])];
      return [
        {
          owner: row?.owner_user_id ?? null,
          locked: row?.locked ?? null,
          seq: seq ? String(seq) : null,
          inbox: null,
        },
      ];
    }
    if (q.startsWith("SELECT max(updated_at) AS at FROM chisabot_workers")) {
      if (!hasWorkersTable) {
        throw Object.assign(
          new Error('relation "chisabot_workers" does not exist'),
          { code: "42P01" },
        );
      }
      return [{ at: null }];
    }
    if (
      q.startsWith(
        "SELECT count(*)::text AS n FROM chisabot_thread_truncations",
      )
    ) {
      if (!hasTruncationsTable) {
        throw Object.assign(
          new Error('relation "chisabot_thread_truncations" does not exist'),
          { code: "42P01" },
        );
      }
      return [{ n: params[0] === "t1" ? "3" : "0" }];
    }
    if (q.startsWith("SELECT id, name, jsonb_array_length(messages)")) {
      // 只模拟 WHERE 条件：自己的、这个机器人的、不是 worker-*、有消息；按 updated 倒序。
      return Object.entries(threads)
        .filter(
          ([id, row]) =>
            row.owner_user_id === params[0] &&
            row.agent_id === params[1] &&
            !id.startsWith("worker-") &&
            (row.messages?.length ?? 0) > 0,
        )
        .sort((a, b) => (b[1].updated ?? 0) - (a[1].updated ?? 0))
        .map(([id, row]) => ({
          id,
          name: row.name ?? null,
          count: row.messages?.length ?? 0,
          updated_at: new Date(row.updated ?? 0),
          first: row.messages?.find((m) => m.role === "user")?.content ?? null,
        }));
    }
    throw new Error(`unexpected query: ${q}`);
  };
  return Object.assign({ $client: { unsafe } } as unknown as Database, {
    queries,
  });
}

const asUser =
  (id: string): MiddlewareHandler<{ Variables: AppVariables }> =>
  async (c, next) => {
    c.set("actor", {
      id,
      email: `${id}@example.com`,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };

async function app(database: Database, user = "u1", active: string[] = []) {
  const threads = await createBotThreads(database, {
    isActive: (id) => active.includes(id),
  });
  return threads.routes(asUser(user));
}

const put = (body: unknown) => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("bot thread pointer", () => {
  test("starts empty, then the first device's thread is adopted and a later migration does not overwrite it", async () => {
    const routes = await app(fakeDatabase());
    expect(await (await routes.request("/bot-a")).json()).toEqual({
      threadId: null,
      updatedAt: null,
    });
    const first = await (
      await routes.request(
        "/bot-a",
        put({ threadId: "t-web", onlyIfNone: true }),
      )
    ).json();
    expect(first.threadId).toBe("t-web");
    const second = await (
      await routes.request(
        "/bot-a",
        put({ threadId: "t-phone", onlyIfNone: true }),
      )
    ).json();
    expect(second.threadId).toBe("t-web");
  });

  test("新对话 replaces the current thread for every device", async () => {
    const routes = await app(fakeDatabase());
    await routes.request("/bot-a", put({ threadId: "t-old" }));
    await routes.request("/bot-a", put({ threadId: "t-new" }));
    expect((await (await routes.request("/bot-a")).json()).threadId).toBe(
      "t-new",
    );
  });

  test("pointers are per person and per bot", async () => {
    const database = fakeDatabase();
    const mine = await app(database, "u1");
    const theirs = await app(database, "u2");
    await mine.request("/bot-a", put({ threadId: "t1" }));
    expect((await (await theirs.request("/bot-a")).json()).threadId).toBeNull();
    expect((await (await mine.request("/bot-b")).json()).threadId).toBeNull();
  });

  test("someone else's thread, or another bot's, cannot be made current", async () => {
    const routes = await app(
      fakeDatabase({
        "t-x": { owner_user_id: "u2", agent_id: "bot-a" },
        "t-y": { owner_user_id: "u1", agent_id: "bot-b" },
      }),
    );
    expect(
      (await routes.request("/bot-a", put({ threadId: "t-x" }))).status,
    ).toBe(404);
    expect(
      (await routes.request("/bot-a", put({ threadId: "t-y" }))).status,
    ).toBe(404);
    expect(
      (await routes.request("/bot-a", put({ threadId: "bad id with spaces" })))
        .status,
    ).toBe(400);
  });

  test("sync reports the current thread and the shown thread's change stamps", async () => {
    const routes = await app(
      fakeDatabase(
        { t1: { owner_user_id: "u1", agent_id: "bot-a" } },
        { t1: 42 },
      ),
      "u1",
      ["t1"],
    );
    await routes.request("/bot-a", put({ threadId: "t1" }));
    const reply = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(reply.current.threadId).toBe("t1");
    expect(reply.thread).toEqual({
      threadId: "t1",
      seq: "42",
      running: true,
      workers: null,
      inbox: null,
      revision: "3",
    });
  });

  test("sync on a brand-new thread (no row yet) is an empty, idle conversation", async () => {
    const routes = await app(fakeDatabase());
    const reply = await (
      await routes.request("/bot-a/sync?threadId=t-fresh")
    ).json();
    expect(reply.thread).toEqual({
      threadId: "t-fresh",
      seq: "0",
      running: false,
      workers: null,
      inbox: null,
      revision: "0",
    });
  });

  test("sync never describes someone else's thread", async () => {
    const routes = await app(
      fakeDatabase(
        { t1: { owner_user_id: "u2", agent_id: "bot-a" } },
        { t1: 7 },
      ),
    );
    const reply = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(reply.thread).toBeNull();
  });

  test("history lists this person's threads with this bot, newest first, titled by the first user message", async () => {
    const say = (text: unknown) => [
      { role: "user", content: text },
      { role: "assistant", content: "好的" },
    ];
    const routes = await app(
      fakeDatabase({
        old: {
          owner_user_id: "u1",
          agent_id: "bot-a",
          updated: 1,
          messages: say("  帮我查一下\n 明天的天气  "),
        },
        recent: {
          owner_user_id: "u1",
          agent_id: "bot-a",
          updated: 3,
          messages: say([{ type: "text", text: "写一封邮件" }]),
        },
        named: {
          owner_user_id: "u1",
          agent_id: "bot-a",
          updated: 2,
          name: "周报",
          messages: say("x"),
        },
        empty: {
          owner_user_id: "u1",
          agent_id: "bot-a",
          updated: 4,
          messages: [],
        },
        "worker-1": {
          owner_user_id: "u1",
          agent_id: "bot-a",
          updated: 5,
          messages: say("任务"),
        },
        other: {
          owner_user_id: "u2",
          agent_id: "bot-a",
          updated: 6,
          messages: say("别人的"),
        },
        otherBot: {
          owner_user_id: "u1",
          agent_id: "bot-b",
          updated: 7,
          messages: say("别的机器人"),
        },
      }),
    );
    const reply = await (await routes.request("/bot-a/history")).json();
    expect(
      reply.threads.map(
        (t: { threadId: string; title: string; messages: number }) => [
          t.threadId,
          t.title,
          t.messages,
        ],
      ),
    ).toEqual([
      ["recent", "写一封邮件", 2],
      ["named", "周报", 2],
      ["old", "帮我查一下 明天的天气", 2],
    ]);
  });

  test("sync caches optional table presence and collapses steady-state activity into one SQL query", async () => {
    const db = fakeDatabase(
      {
        t1: { owner_user_id: "u1", agent_id: "bot-a" },
        tOther: { owner_user_id: "u2", agent_id: "bot-a" },
      },
      { t1: 11, tOther: 99 },
    );
    const routes = await app(db, "u1");
    db.queries.length = 0;

    // 首次 /sync：并发探测主表与可选表（1 current + 3 activity = 4 queries）
    const first = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(first.thread).toEqual({
      threadId: "t1",
      seq: "11",
      running: false,
      workers: null,
      inbox: null,
      revision: "3",
    });
    expect(db.queries).toHaveLength(4);

    // 热路径 /sync：可选表存在性已缓存，activity 合并为单条 SQL（仅 1 current + 1 activity = 2 queries）
    db.queries.length = 0;
    const second = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(second.thread).toEqual(first.thread);
    expect(db.queries).toHaveLength(2);

    // 热路径同样严守所有权隔离：他人对话返回 null
    const other = await (
      await routes.request("/bot-a/sync?threadId=tOther")
    ).json();
    expect(other.thread).toBeNull();
  });

  test("sync caches missing optional tables (42P01) and skips re-probing them on subsequent polls", async () => {
    const db = fakeDatabase(
      { t1: { owner_user_id: "u1", agent_id: "bot-a" } },
      { t1: 5 },
      { hasWorkersTable: false, hasTruncationsTable: false },
    );
    const routes = await app(db, "u1");
    db.queries.length = 0;

    const first = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(first.thread).toEqual({
      threadId: "t1",
      seq: "5",
      running: false,
      workers: null,
      inbox: null,
      revision: "0",
    });

    db.queries.length = 0;
    const second = await (
      await routes.request("/bot-a/sync?threadId=t1")
    ).json();
    expect(second.thread).toEqual(first.thread);
    expect(db.queries).toHaveLength(2);
    expect(
      db.queries.some(
        (q) =>
          q.includes("chisabot_workers") ||
          q.includes("chisabot_thread_truncations"),
      ),
    ).toBe(false);
  });
});

type OrphanPointerRow = {
  owner_user_id: string;
  agent_id: string;
  thread_id: string;
  updated_at: Date;
};

type OrphanFixture = {
  now?: Date;
  tables?: Partial<{
    users: boolean;
    agents: boolean;
    agentProfiles: boolean;
    localThreads: boolean;
    channelMappings: boolean;
    channels: boolean;
  }>;
  users?: string[];
  agents?: string[];
  deletedAgents?: string[];
  localThreads?: Record<string, { owner_user_id: string; agent_id: string }>;
  channelMappings?: Record<string, { user_id: string; channel_id: string }>;
  channels?: Record<string, { deleted_at: Date | null }>;
  pointers: OrphanPointerRow[];
};

function fakeOrphanDatabase(fixture: OrphanFixture) {
  const nowMs = (fixture.now ?? new Date()).getTime();
  const tables = {
    users: fixture.tables?.users ?? true,
    agents: fixture.tables?.agents ?? true,
    agentProfiles: fixture.tables?.agentProfiles ?? true,
    localThreads: fixture.tables?.localThreads ?? true,
    channelMappings: fixture.tables?.channelMappings ?? true,
    channels: fixture.tables?.channels ?? true,
  };
  const usersSet = new Set(fixture.users ?? []);
  const agentsSet = new Set(fixture.agents ?? []);
  const deletedAgentsSet = new Set(fixture.deletedAgents ?? []);
  const localThreads = fixture.localThreads ?? {};
  const channelMappings = fixture.channelMappings ?? {};
  const channels = fixture.channels ?? {};
  const pointers = fixture.pointers.map((row) => ({ ...row }));
  const queries: string[] = [];

  const classify = (row: OrphanPointerRow, graceMs: number) => {
    const missingUser = tables.users && !usersSet.has(row.owner_user_id);
    const missingOrDeletedAgent =
      (tables.agents && !agentsSet.has(row.agent_id)) ||
      (tables.agentProfiles && deletedAgentsSet.has(row.agent_id));
    const thread = localThreads[row.thread_id];
    const mapping = channelMappings[row.thread_id];
    const mismatchedThread =
      (tables.localThreads &&
        Boolean(thread) &&
        (thread.owner_user_id !== row.owner_user_id ||
          thread.agent_id !== row.agent_id)) ||
      (tables.channelMappings &&
        Boolean(mapping) &&
        mapping.user_id !== row.owner_user_id);
    const hasActiveOrMismatchMapping = (() => {
      if (!tables.channelMappings || !mapping) return false;
      if (!tables.channels) return true;
      const channel = channels[mapping.channel_id];
      if (!channel) return false;
      return (
        mapping.user_id !== row.owner_user_id || channel.deleted_at === null
      );
    })();
    const staleMissingThread =
      tables.localThreads &&
      row.updated_at.getTime() < nowMs - graceMs &&
      !thread &&
      !hasActiveOrMismatchMapping;
    return {
      missingUser,
      missingOrDeletedAgent,
      mismatchedThread,
      staleMissingThread,
      isOrphan:
        missingUser ||
        missingOrDeletedAgent ||
        mismatchedThread ||
        staleMissingThread,
    };
  };

  const unsafe = async (query: string, params: unknown[] = []) => {
    const q = query.replace(/\s+/g, " ").trim();
    queries.push(q);
    if (q.startsWith("CREATE TABLE")) return [];
    if (q.includes("to_regclass('public.users')")) {
      return [
        {
          has_users: tables.users,
          has_agents: tables.agents,
          has_agent_profiles: tables.agentProfiles,
          has_local_threads: tables.localThreads,
          has_channel_mappings: tables.channelMappings,
          has_channels: tables.channels,
        },
      ];
    }
    if (
      q.startsWith("WITH orphans AS") &&
      q.includes("DELETE FROM chisabot_bot_threads")
    ) {
      const graceMs = Number(params[0] ?? BOT_THREAD_ORPHAN_GRACE_MS);
      const removed = [];
      for (let i = pointers.length - 1; i >= 0; i--) {
        const row = pointers[i];
        if (!row) continue;
        const c = classify(row, graceMs);
        if (c.isOrphan) {
          removed.push(c);
          pointers.splice(i, 1);
        }
      }
      return [
        {
          missing_users: removed.filter((r) => r.missingUser).length,
          missing_or_deleted_agents: removed.filter(
            (r) => r.missingOrDeletedAgent,
          ).length,
          mismatched_threads: removed.filter((r) => r.mismatchedThread).length,
          stale_missing_threads: removed.filter((r) => r.staleMissingThread)
            .length,
          total: removed.length,
        },
      ];
    }
    if (q.startsWith("WITH orphans AS")) {
      const graceMs = Number(params[0] ?? BOT_THREAD_ORPHAN_GRACE_MS);
      const evaluated = pointers.map((row) => classify(row, graceMs));
      return [
        {
          missing_users: evaluated.filter((r) => r.missingUser).length,
          missing_or_deleted_agents: evaluated.filter(
            (r) => r.missingOrDeletedAgent,
          ).length,
          mismatched_threads: evaluated.filter((r) => r.mismatchedThread)
            .length,
          stale_missing_threads: evaluated.filter((r) => r.staleMissingThread)
            .length,
          total: evaluated.filter((r) => r.isOrphan).length,
        },
      ];
    }
    throw new Error(`unexpected orphan query: ${q}`);
  };

  return {
    database: { $client: { unsafe } } as unknown as Database,
    pointers,
    queries,
  };
}

describe("bot thread orphan inspection and sweep (CB-026)", () => {
  test("inspectOrphans is read-only, protects fresh empty threads within 1h grace, and sweepOrphans is idempotent", async () => {
    const now = new Date("2026-12-02T12:00:00.000Z");
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const singleClassFixture = fakeOrphanDatabase({
      now,
      users: ["u1", "u2"],
      agents: [
        "bot-live",
        "bot-tombstone",
        "bot-other",
        "bot-mismatch-u",
        "bot-mismatch-b",
        "bot-mismatch-m",
        "bot-stale-delch",
      ],
      deletedAgents: ["bot-tombstone"],
      localThreads: {
        "t-valid": { owner_user_id: "u1", agent_id: "bot-live" },
        "t-other-user": { owner_user_id: "u2", agent_id: "bot-mismatch-u" },
        "t-other-bot": { owner_user_id: "u1", agent_id: "bot-live" },
      },
      channelMappings: {
        "t-empty-active-channel": { user_id: "u1", channel_id: "ch-active" },
        "t-empty-deleted-channel": { user_id: "u2", channel_id: "ch-deleted" },
        "t-mapping-other-user": { user_id: "u2", channel_id: "ch-u2" },
      },
      channels: {
        "ch-active": { deleted_at: null },
        "ch-deleted": { deleted_at: ago(120) },
        "ch-u2": { deleted_at: null },
      },
      pointers: [
        {
          owner_user_id: "u1",
          agent_id: "bot-live",
          thread_id: "t-valid",
          updated_at: ago(300),
        },
        {
          owner_user_id: "u2",
          agent_id: "bot-live",
          thread_id: "t-fresh-empty",
          updated_at: ago(30),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-other",
          thread_id: "t-empty-active-channel",
          updated_at: ago(180),
        },
        {
          owner_user_id: "u-gone",
          agent_id: "bot-live",
          thread_id: "t-fresh-u-gone",
          updated_at: ago(5),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-missing",
          thread_id: "t-fresh-missing-bot",
          updated_at: ago(5),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-tombstone",
          thread_id: "t-fresh-tombstone",
          updated_at: ago(5),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-mismatch-u",
          thread_id: "t-other-user",
          updated_at: ago(1),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-mismatch-b",
          thread_id: "t-other-bot",
          updated_at: ago(1),
        },
        {
          owner_user_id: "u1",
          agent_id: "bot-mismatch-m",
          thread_id: "t-mapping-other-user",
          updated_at: ago(90),
        },
        {
          owner_user_id: "u2",
          agent_id: "bot-other",
          thread_id: "t-stale-dangling",
          updated_at: ago(61),
        },
        {
          owner_user_id: "u2",
          agent_id: "bot-stale-delch",
          thread_id: "t-empty-deleted-channel",
          updated_at: ago(75),
        },
      ],
    });

    const botThreads = await createBotThreads(singleClassFixture.database);
    const inspected = await botThreads.inspectOrphans();
    expect(inspected).toEqual({
      missingUsers: 1,
      missingOrDeletedAgents: 2,
      mismatchedThreads: 3,
      staleMissingThreads: 2,
      total: 8,
    });
    // 只读统计绝不删行，且不返回正文/线程 ID
    expect(Object.keys(inspected).sort()).toEqual([
      "mismatchedThreads",
      "missingOrDeletedAgents",
      "missingUsers",
      "staleMissingThreads",
      "total",
    ]);
    expect(singleClassFixture.pointers).toHaveLength(11);

    // 首次 sweep 清理全部 8 条孤儿，保留 3 条合法行
    const firstSweep = await botThreads.sweepOrphans();
    expect(firstSweep).toEqual(inspected);
    expect(
      singleClassFixture.pointers.map((row) => row.thread_id).sort(),
    ).toEqual(["t-empty-active-channel", "t-fresh-empty", "t-valid"]);
    // 校验并发防误删守卫：DELETE 必须同时校验 thread_id 与 updated_at 未被并发刷新改写
    const sweepSql = singleClassFixture.queries.find((q) =>
      q.includes("DELETE FROM chisabot_bot_threads"),
    );
    expect(sweepSql).toContain("bt.thread_id = o.thread_id");
    expect(sweepSql).toContain("bt.updated_at = o.updated_at");

    // 第二次 sweep 完全幂等
    const secondSweep = await botThreads.sweepOrphans();
    expect(secondSweep).toEqual({
      missingUsers: 0,
      missingOrDeletedAgents: 0,
      mismatchedThreads: 0,
      staleMissingThreads: 0,
      total: 0,
    });
    expect(await botThreads.inspectOrphans()).toEqual(secondSweep);
  });

  test("does not treat missing threads as stale when chisabot_local_threads table is absent", async () => {
    const now = new Date("2026-12-02T12:00:00.000Z");
    const fixture = fakeOrphanDatabase({
      now,
      tables: {
        users: true,
        agents: true,
        agentProfiles: true,
        localThreads: false,
        channelMappings: false,
        channels: false,
      },
      users: ["u1"],
      agents: ["bot-a"],
      pointers: [
        {
          owner_user_id: "u1",
          agent_id: "bot-a",
          thread_id: "external-thread",
          updated_at: new Date(now.getTime() - 24 * 60 * 60_000),
        },
      ],
    });
    const botThreads = await createBotThreads(fixture.database);
    expect(await botThreads.inspectOrphans()).toEqual({
      missingUsers: 0,
      missingOrDeletedAgents: 0,
      mismatchedThreads: 0,
      staleMissingThreads: 0,
      total: 0,
    });
    const cteWithoutLocal = buildBotThreadOrphanCte({
      users: true,
      agents: true,
      agentProfiles: true,
      localThreads: false,
      channelMappings: false,
      channels: false,
    });
    expect(cteWithoutLocal).toContain("(FALSE) AS stale_missing_thread");
    expect(cteWithoutLocal).not.toContain("chisabot_local_threads");
  });

  test("purge clears chisabot_bot_threads even when bot stays a tombstone with shared conversations", async () => {
    const executedSql: string[] = [];
    const tx = {
      execute: async (statement: unknown) => {
        const text = JSON.stringify(statement);
        executedSql.push(text);
        if (text.includes("to_regclass('public.chisabot_bot_threads')")) {
          return [{ present: true }];
        }
        return [];
      },
    };
    const fakeDatabase = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            // 存在 2 条共享群聊 → 机器人保持墓碑不走 removeForGood()
            where: async () => [{ total: 2 }],
          }),
          where: () => ({
            limit: async () => [
              { deletedAt: new Date("2026-12-02T00:00:00.000Z") },
            ],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
      transaction: async <T>(fn: (trx: typeof tx) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const purge = createAgentPurge({
      database: fakeDatabase,
      reset: { execute: async () => null } as unknown as BotReset,
      profilesDir: "C:/non-existent-chisabot-profiles-dir",
    });

    const report = await purge.purge(
      { id: "ownerA", role: "admin" },
      "bot-tombstone",
    );
    expect(report.removed).toBe(false);
    expect(report.sharedConversationsKept).toBe(2);
    expect(
      executedSql.some((s) => s.includes("delete from chisabot_bot_threads")),
    ).toBe(true);
  });

  test("lifecycle-reset deletes only the resetting user's chisabot_bot_threads pointer", async () => {
    const executed: string[] = [];
    const tx = {
      execute: async (statement: unknown) => {
        const text = JSON.stringify(statement);
        executed.push(text);
        if (text.includes("to_regclass('public.chisabot_bot_threads')")) {
          return [{ t: "chisabot_bot_threads" }];
        }
        if (text.includes("to_regclass('chisabot_schedules')")) {
          return [{ t: null }];
        }
        return [];
      },
      delete: () => ({
        where: () => ({
          returning: async () => [],
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
    };
    const fakeDatabase = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              where: async () => [
                {
                  id: "ch-private-1",
                  packageId: null,
                  otherBots: 0,
                  otherMembers: 0,
                },
              ],
            }),
          }),
        }),
      }),
      transaction: async <T>(fn: (trx: typeof tx) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const softDeleted: string[] = [];
    const reset = createBotReset({
      database: fakeDatabase,
      softDeleteChannel: async (_actor, channelId) => {
        softDeleted.push(channelId);
      },
    });
    const plan = await reset.execute(
      { id: "owner-1", role: "user" },
      "bot-reset-target",
    );
    expect(softDeleted).toEqual(["ch-private-1"]);
    expect(plan.conversations).toBe(1);
    expect(
      executed.some(
        (s) =>
          s.includes("DELETE FROM chisabot_bot_threads") &&
          s.includes("owner-1") &&
          s.includes("bot-reset-target"),
      ),
    ).toBe(true);
  });
});
