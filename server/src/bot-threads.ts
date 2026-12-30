import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "./auth/guards";
import type { Database } from "./db/client";
import { toIsoString as iso } from "./lib/runtime-helpers";

/**
 * 全端同步（2026-10-13，DESIGN.md §42）：每个人和每个机器人的「当前对话」存在服务器上。
 *
 * 以前机器人聊天用哪条对话只记在浏览器的 localStorage 里（`legacy bot-thread storage <agentId>`），网页、装成应用的
 * PWA、PC 客户端、安卓客户端各有各的 localStorage，于是同一个机器人在每台设备上都是另一段对话。对话本身
 * （chisabot_local_threads / events）早就在服务器上、按人存，缺的只是「现在用的是哪一条」。
 *
 * - `GET  /api/bot-threads/:agentId`        → `{ threadId | null, updatedAt }`
 * - `PUT  /api/bot-threads/:agentId`        `{ threadId, onlyIfNone? }` → 设成当前对话（「新对话」/ 迁移）。
 *   `onlyIfNone`：只有服务器还没有记录时才写（第一次打开时把这台浏览器原来的对话接过来；两台设备同时迁移，
 *   先到的赢，后到的拿回先到的那条）。
 * - `GET  /api/bot-threads/:agentId/history` → 这个人和这个机器人的对话列表（「历史对话」，最近 30 条：
 *   标题 = 对话名或第一条用户消息、消息数、最后更新时间）。共用一条当前对话后，一台设备原来的对话就看不到了，
 *   从这里切回去（切换 = PUT 当前对话）。不含后台任务的隐藏对话（worker-*）和空对话。
 * - `GET  /api/bot-threads/:agentId/sync?threadId=` → 当前对话 + 这条对话的变化戳（事件序号、消息快照更新时间、是否在回答、
 *   后台任务和收件箱最后更新时间、截断版本 revision §67）。打开的设备前台每 2 秒问一次（隐藏时降为 10 秒慢问，回到前台马上问），变了才去拉。
 *
 * 一个人一行（owner_user_id + agent_id），只存 id；对话从不因为这里被删（换「新对话」后旧对话还在库里）。
 * 只认属于自己的对话：库里已有这条对话但不是自己的（或不是这个机器人的）→ 404。还没发过消息的新对话
 * （刚铸出来、库里没有行）照样可以是当前对话——它就是一段空对话。
 */
const THREAD_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const AGENT_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export type BotThreadRunControl = { isActive(threadId: string): boolean };

export type BotThreadActivity = {
  threadId: string;
  /** 这条对话最后一个已存事件的序号（字符串，bigint）。"0" = 还没有事件。 */
  seq: string;
  /** 权威消息快照列 chisabot_local_threads.updated_at（ISO）：任何内核提交新消息快照都会推进，补 seq 未动窗口。 */
  updatedAt?: string | null;
  running: boolean;
  /** 后台任务卡片最后一次变化（ISO），没有任务为 null。 */
  workers: string | null;
  /** 收件箱（排队消息）最后一次变化（ISO），没有为 null。 */
  inbox: string | null;
  /** 对话版本：重新生成 / 编辑后重发截断过几次（DESIGN.md §67）。变了 = 别的设备该按服务器回放重建。 */
  revision: string;
};

export type BotThreadSummary = {
  threadId: string;
  title: string;
  messages: number;
  updatedAt: string | null;
};

/** 悬空空对话宽限期（1 小时，对齐 workers/service.ts）：保护 DESIGN.md §42.1 刚新建未首发的空对话。 */
export const BOT_THREAD_ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * `chisabot_bot_threads` 四类孤儿指针统计（只含计数，绝不返回消息正文或线程 ID）：
 * - `missingUsers`：对应 `users` 行已不存在；
 * - `missingOrDeletedAgents`：对应 `agents` 行不存在，或 `agent_profiles.deleted_at IS NOT NULL`；
 * - `mismatchedThreads`：对应 `thread_id` 已存在但 `owner_user_id` / `agent_id` 与指针不匹配；
 * - `staleMissingThreads`：既无 `chisabot_local_threads` 也无活跃 `chisabot_channel_mappings` 且超过宽限期；
 * - `total`：满足上述任一条件的去重总行数。
 */
export type BotThreadOrphanCounts = {
  missingUsers: number;
  missingOrDeletedAgents: number;
  mismatchedThreads: number;
  staleMissingThreads: number;
  total: number;
};

export type BotThreadOrphanOptions = {
  /** 覆盖默认的 1 小时悬空宽限期（毫秒，非负整数）。 */
  graceMs?: number;
};

export type BotThreadOrphanTables = {
  users: boolean;
  agents: boolean;
  agentProfiles: boolean;
  localThreads: boolean;
  channelMappings: boolean;
  channels: boolean;
};

export type BotThreadSqlRunner = {
  unsafe(
    query: string,
    params?: (string | number | boolean | null)[],
  ): PromiseLike<readonly Record<string, unknown>[]>;
};

const EMPTY_ORPHAN_COUNTS: BotThreadOrphanCounts = {
  missingUsers: 0,
  missingOrDeletedAgents: 0,
  mismatchedThreads: 0,
  staleMissingThreads: 0,
  total: 0,
};

function normalizeOrphanGraceMs(graceMs?: number): number {
  if (graceMs === undefined) return BOT_THREAD_ORPHAN_GRACE_MS;
  if (!Number.isFinite(graceMs) || graceMs < 0) {
    return BOT_THREAD_ORPHAN_GRACE_MS;
  }
  return Math.floor(graceMs);
}

function toOrphanCounts(
  row: Record<string, unknown> | undefined,
): BotThreadOrphanCounts {
  if (!row) return { ...EMPTY_ORPHAN_COUNTS };
  return {
    missingUsers: Number(row.missing_users) || 0,
    missingOrDeletedAgents: Number(row.missing_or_deleted_agents) || 0,
    mismatchedThreads: Number(row.mismatched_threads) || 0,
    staleMissingThreads: Number(row.stale_missing_threads) || 0,
    total: Number(row.total) || 0,
  };
}

/** 构造四类孤儿判定的共用 CTE，保证 `inspectOrphans()`、`sweepOrphans()` 与只读盘点脚本口径 100% 一致。 */
export function buildBotThreadOrphanCte(tables: BotThreadOrphanTables): string {
  const missingUserExpr = tables.users
    ? "NOT EXISTS (SELECT 1 FROM users u WHERE u.id = bt.owner_user_id)"
    : "FALSE";

  const agentClauses: string[] = [];
  if (tables.agents) {
    agentClauses.push(
      "NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = bt.agent_id)",
    );
  }
  if (tables.agentProfiles) {
    agentClauses.push(
      "EXISTS (SELECT 1 FROM agent_profiles p WHERE p.agent_id = bt.agent_id AND p.deleted_at IS NOT NULL)",
    );
  }
  const missingOrDeletedAgentExpr = agentClauses.length
    ? `(${agentClauses.join(" OR ")})`
    : "FALSE";

  const mismatchClauses: string[] = [];
  if (tables.localThreads) {
    mismatchClauses.push(
      "EXISTS (SELECT 1 FROM chisabot_local_threads t WHERE t.id = bt.thread_id AND (t.owner_user_id <> bt.owner_user_id OR t.agent_id <> bt.agent_id))",
    );
  }
  if (tables.channelMappings) {
    mismatchClauses.push(
      "EXISTS (SELECT 1 FROM chisabot_channel_mappings m WHERE m.thread_id = bt.thread_id AND m.user_id <> bt.owner_user_id)",
    );
  }
  const mismatchedThreadExpr = mismatchClauses.length
    ? `(${mismatchClauses.join(" OR ")})`
    : "FALSE";

  let staleMissingThreadExpr = "FALSE";
  if (tables.localThreads) {
    const activeMappingGuard =
      tables.channelMappings && tables.channels
        ? ` AND NOT EXISTS (
            SELECT 1 FROM chisabot_channel_mappings m
            JOIN channels c ON c.id = m.channel_id
            WHERE m.thread_id = bt.thread_id
              AND (m.user_id <> bt.owner_user_id OR c.deleted_at IS NULL)
          )`
        : tables.channelMappings
          ? ` AND NOT EXISTS (
              SELECT 1 FROM chisabot_channel_mappings m
              WHERE m.thread_id = bt.thread_id
            )`
          : "";
    staleMissingThreadExpr = `(
      bt.updated_at < now() - make_interval(secs => ($1::double precision / 1000.0))
      AND NOT EXISTS (
        SELECT 1 FROM chisabot_local_threads t
        WHERE t.id = bt.thread_id
      )${activeMappingGuard}
    )`;
  }

  return `WITH orphans AS (
    SELECT
      bt.owner_user_id,
      bt.agent_id,
      bt.thread_id,
      bt.updated_at,
      (${missingUserExpr}) AS missing_user,
      (${missingOrDeletedAgentExpr}) AS missing_or_deleted_agent,
      (${mismatchedThreadExpr}) AS mismatched_thread,
      (${staleMissingThreadExpr}) AS stale_missing_thread
    FROM chisabot_bot_threads bt
  )`;
}

async function probeBotThreadOrphanTables(
  runner: BotThreadSqlRunner,
): Promise<BotThreadOrphanTables> {
  const rows = await runner.unsafe(`SELECT
    to_regclass('public.users') IS NOT NULL AS has_users,
    to_regclass('public.agents') IS NOT NULL AS has_agents,
    to_regclass('public.agent_profiles') IS NOT NULL AS has_agent_profiles,
    to_regclass('public.chisabot_local_threads') IS NOT NULL AS has_local_threads,
    to_regclass('public.chisabot_channel_mappings') IS NOT NULL AS has_channel_mappings,
    to_regclass('public.channels') IS NOT NULL AS has_channels`);
  const row = rows[0];
  return {
    users: Boolean(row?.has_users),
    agents: Boolean(row?.has_agents),
    agentProfiles: Boolean(row?.has_agent_profiles),
    localThreads: Boolean(row?.has_local_threads),
    channelMappings: Boolean(row?.has_channel_mappings),
    channels: Boolean(row?.has_channels),
  };
}

function hasAnyOrphanCheck(tables: BotThreadOrphanTables): boolean {
  return (
    tables.users ||
    tables.agents ||
    tables.agentProfiles ||
    tables.localThreads ||
    tables.channelMappings
  );
}

/** 只读统计 `chisabot_bot_threads` 中的四类孤儿指针数量（不修改数据、不返回正文）。 */
export async function inspectBotThreadOrphans(
  runner: BotThreadSqlRunner,
  options?: BotThreadOrphanOptions,
): Promise<BotThreadOrphanCounts> {
  const tables = await probeBotThreadOrphanTables(runner);
  if (!hasAnyOrphanCheck(tables)) return { ...EMPTY_ORPHAN_COUNTS };
  const graceMs = normalizeOrphanGraceMs(options?.graceMs);
  const cte = buildBotThreadOrphanCte(tables);
  const query = `${cte}
    SELECT
      count(*) FILTER (WHERE missing_user)::int AS missing_users,
      count(*) FILTER (WHERE missing_or_deleted_agent)::int AS missing_or_deleted_agents,
      count(*) FILTER (WHERE mismatched_thread)::int AS mismatched_threads,
      count(*) FILTER (WHERE stale_missing_thread)::int AS stale_missing_threads,
      count(*) FILTER (
        WHERE missing_user OR missing_or_deleted_agent OR mismatched_thread OR stale_missing_thread
      )::int AS total
    FROM orphans`;
  const rows = tables.localThreads
    ? await runner.unsafe(query, [graceMs])
    : await runner.unsafe(query);
  return toOrphanCounts(rows[0]);
}

/** 幂等清理 `chisabot_bot_threads` 中的四类孤儿指针，受宽限期保护刚新建未首发的空对话。 */
export async function sweepBotThreadOrphans(
  runner: BotThreadSqlRunner,
  options?: BotThreadOrphanOptions,
): Promise<BotThreadOrphanCounts> {
  const tables = await probeBotThreadOrphanTables(runner);
  if (!hasAnyOrphanCheck(tables)) return { ...EMPTY_ORPHAN_COUNTS };
  const graceMs = normalizeOrphanGraceMs(options?.graceMs);
  const cte = buildBotThreadOrphanCte(tables);
  const query = `${cte},
    deleted AS (
      DELETE FROM chisabot_bot_threads bt
      USING orphans o
      WHERE bt.owner_user_id = o.owner_user_id
        AND bt.agent_id = o.agent_id
        AND bt.thread_id = o.thread_id
        AND bt.updated_at = o.updated_at
        AND (o.missing_user OR o.missing_or_deleted_agent OR o.mismatched_thread OR o.stale_missing_thread)
      RETURNING
        o.missing_user,
        o.missing_or_deleted_agent,
        o.mismatched_thread,
        o.stale_missing_thread
    )
    SELECT
      count(*) FILTER (WHERE missing_user)::int AS missing_users,
      count(*) FILTER (WHERE missing_or_deleted_agent)::int AS missing_or_deleted_agents,
      count(*) FILTER (WHERE mismatched_thread)::int AS mismatched_threads,
      count(*) FILTER (WHERE stale_missing_thread)::int AS stale_missing_threads,
      count(*)::int AS total
    FROM deleted`;
  const rows = tables.localThreads
    ? await runner.unsafe(query, [graceMs])
    : await runner.unsafe(query);
  return toOrphanCounts(rows[0]);
}

/** 用户消息的文字：字符串，或 [{type:"text", text}] 这样的分段。 */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join(" ");
  return "";
}

/** 标题：去掉 IM 渠道来源头，压成一行，最多 60 个字。 */
export function clipTitle(text: string | null | undefined): string {
  const stripped = (text ?? "").replace(/^［经[^\n]+?］\r?\n/, "");
  const line = stripped.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

type CurrentRow = { thread_id: string; updated_at: Date | string };

const MISSING_TABLE_RETRY_MS = 60_000;

type TablePresenceState =
  | { status: "unknown" }
  | { status: "present" }
  | { status: "missing"; retryAt: number };

type BotThreadTableCache = {
  localThreads: TablePresenceState;
  workers: TablePresenceState;
  truncations: TablePresenceState;
};

/** 进程级（按 DB 客户端隔离，避免测试间串态）可选表存在性缓存，消除 2s `/sync` 重复探测。 */
const tableCacheByClient = new WeakMap<object, BotThreadTableCache>();

function getTableCache(client: object): BotThreadTableCache {
  let cache = tableCacheByClient.get(client);
  if (!cache) {
    cache = {
      localThreads: { status: "unknown" },
      workers: { status: "unknown" },
      truncations: { status: "unknown" },
    };
    tableCacheByClient.set(client, cache);
  }
  return cache;
}

function isKnownMissing(state: TablePresenceState, now: number): boolean {
  return state.status === "missing" && now < state.retryAt;
}

function isResolvedState(state: TablePresenceState, now: number): boolean {
  return (
    state.status === "present" ||
    (state.status === "missing" && now < state.retryAt)
  );
}

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ((error as { code?: unknown }).code === "42P01") return true;
  const message =
    error instanceof Error
      ? error.message
      : String((error as { message?: unknown }).message ?? "");
  return /does not exist|no such table/i.test(message);
}

export async function createBotThreads(
  database: Database,
  control?: BotThreadRunControl,
) {
  const sql = database.$client;
  const tableCache = getTableCache(sql as object);
  // 正式表结构与 owner_user_id -> users(id) ON DELETE CASCADE 外键由 Drizzle schema 与迁移管理，
  // 此处仅在未跑全量迁移的轻量测试环境保底建表。
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_bot_threads (
    owner_user_id text NOT NULL, agent_id text NOT NULL, thread_id text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_user_id, agent_id)
  )`);

  async function current(ownerUserId: string, agentId: string) {
    const rows = await sql.unsafe<CurrentRow[]>(
      "SELECT thread_id, updated_at FROM chisabot_bot_threads WHERE owner_user_id = $1 AND agent_id = $2",
      [ownerUserId, agentId],
    );
    const row = rows[0];
    return row
      ? { threadId: row.thread_id, updatedAt: iso(row.updated_at) }
      : null;
  }

  /** 库里有这条对话时它必须是这个人、这个机器人的；没有（还没发过消息）也行。 */
  async function mayUse(
    ownerUserId: string,
    agentId: string,
    threadId: string,
  ): Promise<boolean> {
    const now = Date.now();
    if (isKnownMissing(tableCache.localThreads, now)) return true;
    try {
      const rows = await sql.unsafe<
        { owner_user_id: string; agent_id: string }[]
      >(
        "SELECT owner_user_id, agent_id FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      tableCache.localThreads = { status: "present" };
      const row = rows[0];
      return (
        !row || (row.owner_user_id === ownerUserId && row.agent_id === agentId)
      );
    } catch (error) {
      if (isMissingTableError(error)) {
        tableCache.localThreads = {
          status: "missing",
          retryAt: now + MISSING_TABLE_RETRY_MS,
        };
      }
      // 不是本地会话模式（没有这张表）：对话在别处，按 id 记下即可。
      return true;
    }
  }

  async function setCurrent(
    ownerUserId: string,
    agentId: string,
    threadId: string,
    onlyIfNone: boolean,
  ) {
    await sql.unsafe(
      onlyIfNone
        ? `INSERT INTO chisabot_bot_threads (owner_user_id, agent_id, thread_id) VALUES ($1, $2, $3)
           ON CONFLICT (owner_user_id, agent_id) DO NOTHING`
        : `INSERT INTO chisabot_bot_threads (owner_user_id, agent_id, thread_id) VALUES ($1, $2, $3)
           ON CONFLICT (owner_user_id, agent_id) DO UPDATE SET thread_id = EXCLUDED.thread_id, updated_at = now()`,
      [ownerUserId, agentId, threadId],
    );
    return current(ownerUserId, agentId);
  }

  async function activity(
    ownerUserId: string,
    threadId: string,
  ): Promise<BotThreadActivity | null> {
    const now = Date.now();
    if (isKnownMissing(tableCache.localThreads, now)) return null;

    // 热路径：各可选表存在性已缓存时，合并为单条 SQL（仅 1 次连接借用与 1 次 RTT）。
    if (
      tableCache.localThreads.status === "present" &&
      isResolvedState(tableCache.workers, now) &&
      isResolvedState(tableCache.truncations, now)
    ) {
      const includeWorkers = tableCache.workers.status === "present";
      const includeTruncations = tableCache.truncations.status === "present";
      try {
        const rows = await sql.unsafe<
          {
            owner: string | null;
            locked: boolean | null;
            seq: string | null;
            updated_at: Date | string | null;
            inbox: Date | null;
            workers: Date | null;
            revision: string | null;
          }[]
        >(
          `SELECT
             t.owner_user_id AS owner,
             (t.run_id IS NOT NULL AND t.lock_expires_at > now()) AS locked,
             CASE WHEN t.owner_user_id IS NOT NULL AND t.owner_user_id <> $2 THEN NULL
                  ELSE (SELECT max(sequence)::text FROM chisabot_local_events WHERE thread_id = $1) END AS seq,
                  t.updated_at AS updated_at,
             CASE WHEN t.owner_user_id IS NOT NULL AND t.owner_user_id <> $2 THEN NULL
                  ELSE (SELECT max(updated_at) FROM chisabot_thread_inbox WHERE thread_id = $1) END AS inbox,
             ${
               includeWorkers
                 ? "CASE WHEN t.owner_user_id IS NOT NULL AND t.owner_user_id <> $2 THEN NULL ELSE (SELECT max(updated_at) FROM chisabot_workers WHERE parent_thread_id = $1 AND owner_user_id = $2) END"
                 : "NULL::timestamptz"
             } AS workers,
             ${
               includeTruncations
                 ? "CASE WHEN t.owner_user_id IS NOT NULL AND t.owner_user_id <> $2 THEN NULL ELSE (SELECT count(*)::text FROM chisabot_thread_truncations WHERE thread_id = $1) END"
                 : "'0'::text"
             } AS revision
           FROM (VALUES ($1::text)) AS q(id)
           LEFT JOIN chisabot_local_threads t ON t.id = q.id`,
          [threadId, ownerUserId],
        );
        const row = rows[0];
        const owner = row?.owner ?? null;
        if (owner && owner !== ownerUserId) return null;
        return {
          threadId,
          seq: row?.seq ?? "0",
          updatedAt: iso(row?.updated_at),
          running: Boolean(control?.isActive(threadId)) || Boolean(row?.locked),
          workers: iso(row?.workers),
          inbox: iso(row?.inbox),
          revision: row?.revision ?? "0",
        };
      } catch (error) {
        if (!isMissingTableError(error)) return null;
        // 若表结构在运行期变动，重置缓存并回退到分表并发探测路径。
        tableCache.localThreads = { status: "unknown" };
        tableCache.workers = { status: "unknown" };
        tableCache.truncations = { status: "unknown" };
      }
    }

    // 首次或缓存刷新路径：并行查询主表与可选表，同时缓存表存在性。
    const corePromise = sql
      .unsafe<
        {
          owner: string | null;
          locked: boolean | null;
          seq: string | null;
          updated_at: Date | string | null;
          inbox: Date | null;
        }[]
      >(
        `SELECT
           t.owner_user_id AS owner,
           (t.run_id IS NOT NULL AND t.lock_expires_at > now()) AS locked,
           (SELECT max(sequence)::text FROM chisabot_local_events WHERE thread_id = $1) AS seq,
           t.updated_at AS updated_at,
           (SELECT max(updated_at) FROM chisabot_thread_inbox WHERE thread_id = $1) AS inbox
         FROM (VALUES ($1::text)) AS q(id)
         LEFT JOIN chisabot_local_threads t ON t.id = q.id`,
        [threadId],
      )
      .then((rows) => {
        tableCache.localThreads = { status: "present" };
        return { ok: true as const, row: rows[0] };
      })
      .catch((error: unknown) => {
        if (isMissingTableError(error)) {
          tableCache.localThreads = {
            status: "missing",
            retryAt: now + MISSING_TABLE_RETRY_MS,
          };
        }
        return { ok: false as const, row: undefined };
      });

    const workersPromise = isKnownMissing(tableCache.workers, now)
      ? Promise.resolve<string | null>(null)
      : sql
          .unsafe<{ at: Date | null }[]>(
            "SELECT max(updated_at) AS at FROM chisabot_workers WHERE parent_thread_id = $1 AND owner_user_id = $2",
            [threadId, ownerUserId],
          )
          .then((rows) => {
            tableCache.workers = { status: "present" };
            return iso(rows[0]?.at);
          })
          .catch((error: unknown) => {
            if (isMissingTableError(error)) {
              tableCache.workers = {
                status: "missing",
                retryAt: now + MISSING_TABLE_RETRY_MS,
              };
            }
            // 后台任务没启用（没有这张表）。
            return null;
          });

    const revisionPromise = isKnownMissing(tableCache.truncations, now)
      ? Promise.resolve("0")
      : sql
          .unsafe<{ n: string | null }[]>(
            "SELECT count(*)::text AS n FROM chisabot_thread_truncations WHERE thread_id = $1",
            [threadId],
          )
          .then((rows) => {
            tableCache.truncations = { status: "present" };
            return rows[0]?.n ?? "0";
          })
          .catch((error: unknown) => {
            if (isMissingTableError(error)) {
              tableCache.truncations = {
                status: "missing",
                retryAt: now + MISSING_TABLE_RETRY_MS,
              };
            }
            // 截断没启用（没有这张表）。
            return "0";
          });

    const [core, workers, revision] = await Promise.all([
      corePromise,
      workersPromise,
      revisionPromise,
    ]);
    if (!core.ok) return null;
    const owner = core.row?.owner ?? null;
    // 别人的对话：什么都不说（和对话接口一样当作不存在）。
    if (owner && owner !== ownerUserId) return null;
    return {
      threadId,
      seq: core.row?.seq ?? "0",
      updatedAt: iso(core.row?.updated_at),
      running:
        Boolean(control?.isActive(threadId)) || Boolean(core.row?.locked),
      workers,
      inbox: iso(core.row?.inbox),
      revision,
    };
  }

  /** 「历史对话」（DESIGN.md §42.6）：最近 30 条有消息的对话，新的在前。 */
  async function history(
    ownerUserId: string,
    agentId: string,
  ): Promise<BotThreadSummary[]> {
    const now = Date.now();
    if (isKnownMissing(tableCache.localThreads, now)) return [];
    try {
      const rows = await sql.unsafe<
        {
          id: string;
          name: string | null;
          first: unknown;
          count: number;
          updated_at: Date | string;
        }[]
      >(
        `SELECT id, name, jsonb_array_length(messages) AS count, updated_at,
           CASE
             WHEN name IS NOT NULL AND btrim(regexp_replace(name, '^［经[^\\n]+?］\\r?\\n', '')) <> '' THEN NULL
             WHEN messages->0->>'role' = 'user' THEN messages->0->'content'
             ELSE (SELECT m->'content' FROM jsonb_array_elements(messages) m WHERE m->>'role' = 'user' LIMIT 1)
           END AS first
         FROM chisabot_local_threads
         WHERE owner_user_id = $1 AND agent_id = $2 AND id NOT LIKE 'worker-%' AND id NOT LIKE 'im-%' AND COALESCE(thread_kind, 'primary') = 'primary' AND jsonb_array_length(messages) > 0
         ORDER BY updated_at DESC LIMIT 30`,
        [ownerUserId, agentId],
      );
      tableCache.localThreads = { status: "present" };
      return rows.map((row) => ({
        threadId: row.id,
        title:
          clipTitle(row.name) ||
          clipTitle(textOf(row.first)) ||
          "（没有文字的对话）",
        messages: Number(row.count) || 0,
        updatedAt: iso(row.updated_at),
      }));
    } catch (error) {
      if (isMissingTableError(error)) {
        tableCache.localThreads = {
          status: "missing",
          retryAt: now + MISSING_TABLE_RETRY_MS,
        };
      }
      // 不是本地会话模式：没有可列的对话。
      return [];
    }
  }

  function routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>) {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", requireUser);
    app.get("/:agentId", async (c) => {
      const agentId = c.req.param("agentId");
      if (!AGENT_ID.test(agentId))
        return c.json({ error: "机器人 id 不对" }, 400);
      const row = await current(c.var.actor.id, agentId);
      return c.json(row ?? { threadId: null, updatedAt: null });
    });
    app.put("/:agentId", async (c) => {
      const agentId = c.req.param("agentId");
      if (!AGENT_ID.test(agentId))
        return c.json({ error: "机器人 id 不对" }, 400);
      const body = (await c.req.json().catch(() => null)) as {
        threadId?: unknown;
        onlyIfNone?: unknown;
      } | null;
      const threadId = typeof body?.threadId === "string" ? body.threadId : "";
      if (!THREAD_ID.test(threadId))
        return c.json({ error: "对话 id 不对" }, 400);
      if (!(await mayUse(c.var.actor.id, agentId, threadId)))
        return c.json({ error: "没有这条对话" }, 404);
      const row = await setCurrent(
        c.var.actor.id,
        agentId,
        threadId,
        body?.onlyIfNone === true,
      );
      return c.json(row ?? { threadId, updatedAt: null });
    });
    app.get("/:agentId/history", async (c) => {
      const agentId = c.req.param("agentId");
      if (!AGENT_ID.test(agentId))
        return c.json({ error: "机器人 id 不对" }, 400);
      c.header("Cache-Control", "no-store");
      return c.json({ threads: await history(c.var.actor.id, agentId) });
    });
    app.get("/:agentId/sync", async (c) => {
      const agentId = c.req.param("agentId");
      if (!AGENT_ID.test(agentId))
        return c.json({ error: "机器人 id 不对" }, 400);
      const threadId = c.req.query("threadId") ?? "";
      const [row, thread] = await Promise.all([
        current(c.var.actor.id, agentId),
        THREAD_ID.test(threadId)
          ? activity(c.var.actor.id, threadId)
          : Promise.resolve(null),
      ]);
      c.header("Cache-Control", "no-store");
      return c.json({ current: row, thread });
    });
    return app;
  }

  const inspectOrphans = (options?: BotThreadOrphanOptions) =>
    inspectBotThreadOrphans(sql as unknown as BotThreadSqlRunner, options);

  const sweepOrphans = (options?: BotThreadOrphanOptions) =>
    sweepBotThreadOrphans(sql as unknown as BotThreadSqlRunner, options);

  return {
    routes,
    current,
    setCurrent,
    activity,
    history,
    inspectOrphans,
    sweepOrphans,
  };
}
