/**
 * How long this deployment keeps its audit trail.
 *
 * Every click, keystroke, scroll, tool call, refusal, command and sign-in is a row, so the trail
 * becomes the largest table in the deployment within weeks of real use and nothing in the product
 * ever removed one. That is two problems wearing one hat. The table outgrows its disk, and an
 * enterprise buyer asking "what is your retention policy" had no answer to be given: the honest one
 * was "we keep everything forever and you cannot express anything else".
 *
 * The deployment default is 365 days (see `audit-retention-setting.ts`); an administrator can
 * change it in the admin UI or set `AUDIT_RETENTION_DAYS`, and can explicitly choose to keep the
 * trail forever. A caller that passes no window and no resolver still sweeps nothing, so tests and
 * embedded callers that only exercise other sweepers do not delete audit rows by accident.
 *
 * The trail stays append-only. The database refuses every delete unless the transaction declares a
 * retention window, and refuses any row inside that window whatever it is set to, so "we removed the
 * rows about the incident" is still impossible and an UPDATE still is under every condition. See
 * migration 0007.
 *
 * One server sweeps, not all of them, decided by a Postgres advisory lock. Without it, N servers run
 * the same delete over the same rows every hour: N times the work for one outcome, on the one table
 * every action writes to.
 */
import postgres from "postgres";
import { syncDirectThreadSearchMessages } from "./channels/search-index";
import {
  FRAME_RETENTION_MS,
  type PageFrameStore,
} from "./computer/page-frames";
import type { Database } from "./db/client";
import { isPgliteUrl } from "./db/pglite-client";
import { sweepCoreRetention } from "./db/retention";
import { logger } from "./lib/logger";
import {
  applyResolvedMessageTimestamps,
  collectMissingMessageTimestampIds,
  resolveAuthoritativeMessageTimestamps,
  type TimestampRow,
} from "./message-timestamps";
import { pruneDshSessions } from "./runtime/dsh-session-retention";

/**
 * The advisory lock this takes, as an arbitrary but fixed number.
 *
 * Session-scoped, on a connection this module owns for the length of the sweep. It cannot go through
 * the shared pool: a session lock belongs to one connection, so a pool would happily take it on one
 * and try to release it on another, and the lock would leak until that connection died.
 */
const SWEEP_LOCK = 4_192_004;

/** Separate session advisory lock for pruning archived intermediate local conversation events (CB-031). */
export const LOCAL_EVENTS_SWEEP_LOCK = 4_192_005;

/** Default retention window for archived streaming intermediate rows in chisabot_local_events. */
export const DEFAULT_LOCAL_EVENT_RETENTION_DAYS = 14;

/** Default minimum number of most recent runs per thread whose full intermediate events are always retained. */
export const DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS = 2;

/**
 * How many rows one delete removes.
 *
 * Batched because the alternative is a single statement holding locks on millions of rows on the
 * table every action writes to. A deployment that has never swept has years to remove and should not
 * take its own audit trail offline doing it.
 */
const BATCH = 5_000;

/** How many batches one sweep runs before leaving the rest for the next one. */
const MAX_BATCHES = 200;

/** How many candidate threads one local-event retention sweep visits before yielding to the next tick. */
const DEFAULT_MAX_THREADS = 200;

/** Page size when scanning distinct candidate thread IDs via the partial created_at index. */
const CANDIDATE_PAGE_SIZE = 100;

export type RetentionResult = {
  /** Null when another server was already sweeping. Distinguished from having deleted nothing. */
  deleted: number | null;
};

export type LocalEventsSkipReason =
  | "locked_or_missing"
  | "missing_snapshot"
  | "active_lease"
  | "active_local_run"
  | "active_dsh_run"
  | "active_command"
  | "unsnapshotted_tail"
  | "invalid_messages";

export type LocalEventsThreadSweepResult = {
  deleted: number;
  materializedTimestamps: number;
  skippedReason?: LocalEventsSkipReason;
};

export type LocalEventsRetentionResult = RetentionResult & {
  materializedTimestamps?: number;
  scannedThreads?: number;
  skippedThreads?: number;
};

export type LocalEventsSweepConnection = {
  tryAdvisoryLock: (lockId: number) => Promise<boolean>;
  listCandidateThreads: (params: {
    retentionDays: number;
    keepRuns: number;
    afterThreadId: string | null;
    limit: number;
  }) => Promise<string[]>;
  sweepThreadBatch: (params: {
    threadId: string;
    retentionDays: number;
    keepRuns: number;
    batchSize: number;
  }) => Promise<LocalEventsThreadSweepResult>;
  end: () => Promise<void>;
};

export type LocalEventsSweepOptions = {
  keepRuns?: number;
  batchSize?: number;
  maxBatches?: number;
  maxThreads?: number;
  connect?: (databaseUrl: string) => LocalEventsSweepConnection;
  /** Injected database handle used when running against embedded PGlite instead of opening a TCP socket. */
  database?: Database;
};

function parseThreadMessages(raw: unknown): unknown[] | null {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function databaseLocalEventsConnection(
  database: Database,
): LocalEventsSweepConnection {
  let reserved: Awaited<ReturnType<Database["$client"]["reserve"]>> | undefined;
  let heldLockId: number | null = null;
  const getReserved = async () => {
    if (!reserved) reserved = await database.$client.reserve();
    return reserved;
  };
  return {
    async tryAdvisoryLock(lockId: number): Promise<boolean> {
      const conn = await getReserved();
      const [lock] = await conn.unsafe<{ held: boolean }[]>(
        "select pg_try_advisory_lock($1) as held",
        [lockId],
      );
      if (lock?.held) {
        heldLockId = lockId;
        return true;
      }
      return false;
    },
    async listCandidateThreads({
      retentionDays,
      keepRuns,
      afterThreadId,
      limit,
    }): Promise<string[]> {
      const rows =
        afterThreadId === null
          ? await database.$client.unsafe<{ thread_id: string }[]>(
              `select c.thread_id
               from (
                 select distinct e.thread_id
                 from chisabot_local_events e
                 where e.created_at < now() - make_interval(days => $1::int)
                   and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
               ) c
               where exists (
                 select 1
                 from chisabot_local_events e2
                 where e2.thread_id = c.thread_id
                   and e2.created_at < now() - make_interval(days => $1::int)
                   and coalesce(e2.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                   and e2.run_id <> all(
                     array(
                       select r.run_id
                       from chisabot_local_events r
                       where r.thread_id = c.thread_id
                       group by r.run_id
                       order by max(r.sequence) desc
                       limit $2
                     )
                   )
               )
               order by c.thread_id asc
               limit $3`,
              [retentionDays, keepRuns, limit],
            )
          : await database.$client.unsafe<{ thread_id: string }[]>(
              `select c.thread_id
               from (
                 select distinct e.thread_id
                 from chisabot_local_events e
                 where e.created_at < now() - make_interval(days => $1::int)
                   and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                   and e.thread_id > $2
               ) c
               where exists (
                 select 1
                 from chisabot_local_events e2
                 where e2.thread_id = c.thread_id
                   and e2.created_at < now() - make_interval(days => $1::int)
                   and coalesce(e2.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                   and e2.run_id <> all(
                     array(
                       select r.run_id
                       from chisabot_local_events r
                       where r.thread_id = c.thread_id
                       group by r.run_id
                       order by max(r.sequence) desc
                       limit $3
                     )
                   )
               )
               order by c.thread_id asc
               limit $4`,
              [retentionDays, afterThreadId, keepRuns, limit],
            );
      return rows.map((row) => row.thread_id);
    },
    async sweepThreadBatch({
      threadId,
      retentionDays,
      keepRuns,
      batchSize,
    }): Promise<LocalEventsThreadSweepResult> {
      return await database.$client.begin(async (tx) => {
        const [thread] = await tx.unsafe<
          {
            id: string;
            messages: unknown;
            snapshot_sequence: string | number | bigint | null;
            run_id: string | null;
            lease_active: boolean;
          }[]
        >(
          `select
             id,
             messages,
             snapshot_sequence,
             run_id,
             (lock_expires_at is not null and lock_expires_at > now()) as lease_active
           from chisabot_local_threads
           where id = $1
           for update skip locked`,
          [threadId],
        );
        if (!thread) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "locked_or_missing" as const,
          };
        }
        if (
          thread.snapshot_sequence === null ||
          thread.snapshot_sequence === undefined
        ) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "missing_snapshot" as const,
          };
        }
        if (thread.run_id !== null || thread.lease_active) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_lease" as const,
          };
        }
        const snapshotSeq = String(thread.snapshot_sequence);
        const [guards] = await tx.unsafe<
          {
            has_active_local_run: boolean;
            has_active_dsh_run: boolean;
            has_active_command: boolean;
            has_unsnapshotted_tail: boolean;
          }[]
        >(
          `select
             exists (
               select 1 from chisabot_local_runs
               where thread_id = $1
                 and status in ('running', 'reserved', 'capacity_wait')
             ) as has_active_local_run,
             exists (
               select 1 from chisabot_dsh_runs
               where thread_id = $1
                 and status in ('admitting', 'observing', 'projecting', 'waiting')
             ) as has_active_dsh_run,
             exists (
               select 1 from chisabot_conversation_commands
               where thread_id = $1
                 and status in ('accepted', 'queued', 'dispatched')
             ) as has_active_command,
             exists (
               select 1 from chisabot_local_events
               where thread_id = $1
                 and sequence > $2::bigint
             ) as has_unsnapshotted_tail`,
          [threadId, snapshotSeq],
        );
        if (guards?.has_active_local_run) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_local_run" as const,
          };
        }
        if (guards?.has_active_dsh_run) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_dsh_run" as const,
          };
        }
        if (guards?.has_active_command) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_command" as const,
          };
        }
        if (guards?.has_unsnapshotted_tail) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "unsnapshotted_tail" as const,
          };
        }

        const messages = parseThreadMessages(thread.messages);
        if (messages === null) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "invalid_messages" as const,
          };
        }
        let materializedTimestamps = 0;
        if (messages.length > 0) {
          const { missingAssistantIds, missingUserIds } =
            collectMissingMessageTimestampIds(messages);
          if (missingAssistantIds.length > 0 || missingUserIds.length > 0) {
            const resolved = await resolveAuthoritativeMessageTimestamps({
              threadId,
              missingAssistantIds,
              missingUserIds,
              query: (sqlText, params) =>
                tx.unsafe<TimestampRow[]>(sqlText, [...params]),
              hasInboxTable: async () => {
                const [reg] = await tx.unsafe<{ present: boolean }[]>(
                  `select to_regclass('public.chisabot_thread_inbox') is not null as present`,
                );
                return Boolean(reg?.present);
              },
            });
            const applied = applyResolvedMessageTimestamps(messages, resolved);
            if (applied.materializedCount > 0) {
              const messagesJson = JSON.stringify(applied.messages);
              await tx.unsafe(
                `update chisabot_local_threads
                 set messages = $1::text::jsonb
                 where id = $2`,
                [messagesJson, threadId],
              );
              await syncDirectThreadSearchMessages(tx, {
                threadId,
                messages: applied.messages,
              });
              materializedTimestamps = applied.materializedCount;
            }
          }
        }

        const protectedRunRows = await tx.unsafe<{ run_id: string }[]>(
          `select run_id
           from chisabot_local_events
           where thread_id = $1
           group by run_id
           order by max(sequence) desc
           limit $2`,
          [threadId, keepRuns],
        );
        const keepRunIdsJson = JSON.stringify(
          protectedRunRows.map((row) => row.run_id),
        );
        const removed = await tx.unsafe(
          `delete from chisabot_local_events
           where sequence in (
             select e.sequence
             from chisabot_local_events e
             where e.thread_id = $1
               and e.sequence <= $2::bigint
               and e.created_at < now() - make_interval(days => $3::int)
               and e.run_id <> all(
                 array(select jsonb_array_elements_text($4::text::jsonb))
               )
               and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
             order by e.sequence asc
             limit $5
           )`,
          [threadId, snapshotSeq, retentionDays, keepRunIdsJson, batchSize],
        );
        return {
          deleted: removed.count ?? 0,
          materializedTimestamps,
        };
      });
    },
    async end(): Promise<void> {
      if (!reserved) return;
      const conn = reserved;
      reserved = undefined;
      try {
        if (heldLockId !== null) {
          const lockId = heldLockId;
          heldLockId = null;
          await conn
            .unsafe("select pg_advisory_unlock($1)", [lockId])
            .catch(() => undefined);
        }
      } finally {
        await conn.release();
      }
    },
  };
}

function defaultLocalEventsConnection(
  databaseUrl: string,
): LocalEventsSweepConnection {
  const connection = postgres(databaseUrl, { max: 1 });
  return {
    async tryAdvisoryLock(lockId: number): Promise<boolean> {
      const [lock] = await connection`
        select pg_try_advisory_lock(${lockId}) as held
      `;
      return Boolean(lock?.held);
    },
    async listCandidateThreads({
      retentionDays,
      keepRuns,
      afterThreadId,
      limit,
    }): Promise<string[]> {
      const rows =
        afterThreadId === null
          ? await connection<{ thread_id: string }[]>`
              select c.thread_id
              from (
                select distinct e.thread_id
                from chisabot_local_events e
                where e.created_at < now() - make_interval(days => ${retentionDays}::int)
                  and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
              ) c
              where exists (
                select 1
                from chisabot_local_events e2
                where e2.thread_id = c.thread_id
                  and e2.created_at < now() - make_interval(days => ${retentionDays}::int)
                  and coalesce(e2.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                  and e2.run_id <> all(
                    array(
                      select r.run_id
                      from chisabot_local_events r
                      where r.thread_id = c.thread_id
                      group by r.run_id
                      order by max(r.sequence) desc
                      limit ${keepRuns}
                    )
                  )
              )
              order by c.thread_id asc
              limit ${limit}
            `
          : await connection<{ thread_id: string }[]>`
              select c.thread_id
              from (
                select distinct e.thread_id
                from chisabot_local_events e
                where e.created_at < now() - make_interval(days => ${retentionDays}::int)
                  and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                  and e.thread_id > ${afterThreadId}
              ) c
              where exists (
                select 1
                from chisabot_local_events e2
                where e2.thread_id = c.thread_id
                  and e2.created_at < now() - make_interval(days => ${retentionDays}::int)
                  and coalesce(e2.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
                  and e2.run_id <> all(
                    array(
                      select r.run_id
                      from chisabot_local_events r
                      where r.thread_id = c.thread_id
                      group by r.run_id
                      order by max(r.sequence) desc
                      limit ${keepRuns}
                    )
                  )
              )
              order by c.thread_id asc
              limit ${limit}
            `;
      return rows.map((row) => row.thread_id);
    },
    async sweepThreadBatch({
      threadId,
      retentionDays,
      keepRuns,
      batchSize,
    }): Promise<LocalEventsThreadSweepResult> {
      return await connection.begin(async (tx) => {
        // 1. 线程级非阻塞行锁：不阻塞前台聊天与截断，持锁冲突时立即跳过。
        const [thread] = await tx<
          {
            id: string;
            messages: unknown;
            snapshot_sequence: string | number | bigint | null;
            run_id: string | null;
            lease_active: boolean;
          }[]
        >`
          select
            id,
            messages,
            snapshot_sequence,
            run_id,
            (lock_expires_at is not null and lock_expires_at > now()) as lease_active
          from chisabot_local_threads
          where id = ${threadId}
          for update skip locked
        `;
        if (!thread) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "locked_or_missing" as const,
          };
        }

        // 2. 6 重空闲与崩溃 tail 守卫：任一不满足立即跳过，确保绝不干扰在飞运行或崩溃恢复。
        if (
          thread.snapshot_sequence === null ||
          thread.snapshot_sequence === undefined
        ) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "missing_snapshot" as const,
          };
        }
        if (thread.run_id !== null || thread.lease_active) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_lease" as const,
          };
        }
        const snapshotSeq = String(thread.snapshot_sequence);

        const [guards] = await tx<
          {
            has_active_local_run: boolean;
            has_active_dsh_run: boolean;
            has_active_command: boolean;
            has_unsnapshotted_tail: boolean;
          }[]
        >`
          select
            exists (
              select 1 from chisabot_local_runs
              where thread_id = ${threadId}
                and status in ('running', 'reserved', 'capacity_wait')
            ) as has_active_local_run,
            exists (
              select 1 from chisabot_dsh_runs
              where thread_id = ${threadId}
                and status in ('admitting', 'observing', 'projecting', 'waiting')
            ) as has_active_dsh_run,
            exists (
              select 1 from chisabot_conversation_commands
              where thread_id = ${threadId}
                and status in ('accepted', 'queued', 'dispatched')
            ) as has_active_command,
            exists (
              select 1 from chisabot_local_events
              where thread_id = ${threadId}
                and sequence > ${snapshotSeq}::bigint
            ) as has_unsnapshotted_tail
        `;
        if (guards?.has_active_local_run) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_local_run" as const,
          };
        }
        if (guards?.has_active_dsh_run) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_dsh_run" as const,
          };
        }
        if (guards?.has_active_command) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_command" as const,
          };
        }
        if (guards?.has_unsnapshotted_tail) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "unsnapshotted_tail" as const,
          };
        }

        // 3. CB-160 权威时间戳先具化写回：在删除任何 TEXT_MESSAGE_START 之前，
        //    将缺失 metadata.createdAt 的 user/assistant 消息按同源精确 SQL 写回
        //    chisabot_local_threads.messages，且显式保持 updated_at 不变（防止打乱侧栏排序）。
        const messages = parseThreadMessages(thread.messages);
        if (messages === null) {
          return {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "invalid_messages" as const,
          };
        }
        let materializedTimestamps = 0;
        if (messages.length > 0) {
          const { missingAssistantIds, missingUserIds } =
            collectMissingMessageTimestampIds(messages);
          if (missingAssistantIds.length > 0 || missingUserIds.length > 0) {
            const resolved = await resolveAuthoritativeMessageTimestamps({
              threadId,
              missingAssistantIds,
              missingUserIds,
              query: (sqlText, params) =>
                tx.unsafe<TimestampRow[]>(sqlText, [...params]),
              hasInboxTable: async () => {
                const [reg] = await tx<{ present: boolean }[]>`
                  select to_regclass('public.chisabot_thread_inbox') is not null as present
                `;
                return Boolean(reg?.present);
              },
            });
            const applied = applyResolvedMessageTimestamps(messages, resolved);
            if (applied.materializedCount > 0) {
              const messagesJson = JSON.stringify(applied.messages);
              await tx`
                update chisabot_local_threads
                set messages = ${messagesJson}::text::jsonb
                where id = ${threadId}
              `;
              await syncDirectThreadSearchMessages(tx, {
                threadId,
                messages: applied.messages,
              });
              materializedTimestamps = applied.materializedCount;
            }
          }
        }

        // 4. 安全裁剪：保留该线程最近 keepRuns 个 run_id 的完整事件与全部生命周期行，
        //    仅删其余满足 sequence <= snapshot_sequence 且 created_at < cutoff 的过期间隔事件。
        const protectedRunRows = await tx<{ run_id: string }[]>`
          select run_id
          from chisabot_local_events
          where thread_id = ${threadId}
          group by run_id
          order by max(sequence) desc
          limit ${keepRuns}
        `;
        const keepRunIdsJson = JSON.stringify(
          protectedRunRows.map((row) => row.run_id),
        );
        const removed = await tx`
          delete from chisabot_local_events
          where sequence in (
            select e.sequence
            from chisabot_local_events e
            where e.thread_id = ${threadId}
              and e.sequence <= ${snapshotSeq}::bigint
              and e.created_at < now() - make_interval(days => ${retentionDays}::int)
              and e.run_id <> all(
                array(select jsonb_array_elements_text(${keepRunIdsJson}::text::jsonb))
              )
              and coalesce(e.event->>'type', '') not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')
            order by e.sequence asc
            limit ${batchSize}
          )
        `;
        return {
          deleted: removed.count ?? 0,
          materializedTimestamps,
        };
      });
    },
    async end(): Promise<void> {
      await connection.end({ timeout: 5 }).catch(() => undefined);
    },
  };
}

/**
 * Remove expired intermediate streaming rows from `chisabot_local_events` per idle, fully snapshotted
 * thread: first materializing missing CB-160 authoritative message timestamps into
 * `chisabot_local_threads.messages` (without touching `updated_at`), then pruning expired
 * non-lifecycle rows outside the thread's most recent `keepRuns` runs while permanently preserving
 * lifecycle rows (`RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`).
 */
export async function sweepLocalEvents(
  databaseUrl: string,
  retentionDays: number = DEFAULT_LOCAL_EVENT_RETENTION_DAYS,
  options: LocalEventsSweepOptions = {},
): Promise<LocalEventsRetentionResult> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    return { deleted: null };
  }
  const keepRuns =
    options.keepRuns === undefined
      ? DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS
      : options.keepRuns;
  if (!Number.isInteger(keepRuns) || keepRuns < 1) {
    return { deleted: null };
  }
  const batchSize =
    options.batchSize &&
    Number.isInteger(options.batchSize) &&
    options.batchSize > 0
      ? options.batchSize
      : BATCH;
  const maxBatches =
    options.maxBatches &&
    Number.isInteger(options.maxBatches) &&
    options.maxBatches > 0
      ? options.maxBatches
      : MAX_BATCHES;
  const maxThreads =
    options.maxThreads &&
    Number.isInteger(options.maxThreads) &&
    options.maxThreads > 0
      ? options.maxThreads
      : DEFAULT_MAX_THREADS;
  if (!options.connect && isPgliteUrl(databaseUrl) && !options.database) {
    return { deleted: null };
  }
  const connection = options.connect
    ? options.connect(databaseUrl)
    : options.database && isPgliteUrl(databaseUrl)
      ? databaseLocalEventsConnection(options.database)
      : defaultLocalEventsConnection(databaseUrl);
  try {
    const held = await connection.tryAdvisoryLock(LOCAL_EVENTS_SWEEP_LOCK);
    if (!held) return { deleted: null };

    let deleted = 0;
    let materializedTimestamps = 0;
    let scannedThreads = 0;
    let skippedThreads = 0;
    let batchesExecuted = 0;
    let afterThreadId: string | null = null;

    while (scannedThreads < maxThreads && batchesExecuted < maxBatches) {
      const remainingThreads = maxThreads - scannedThreads;
      const pageLimit = Math.min(remainingThreads, CANDIDATE_PAGE_SIZE);
      const candidates = await connection.listCandidateThreads({
        retentionDays,
        keepRuns,
        afterThreadId,
        limit: pageLimit,
      });
      if (candidates.length === 0) break;

      for (const threadId of candidates) {
        if (scannedThreads >= maxThreads || batchesExecuted >= maxBatches) {
          break;
        }
        scannedThreads += 1;
        afterThreadId = threadId;

        while (batchesExecuted < maxBatches) {
          batchesExecuted += 1;
          const outcome = await connection.sweepThreadBatch({
            threadId,
            retentionDays,
            keepRuns,
            batchSize,
          });
          deleted += outcome.deleted;
          materializedTimestamps += outcome.materializedTimestamps;
          if (outcome.skippedReason) {
            skippedThreads += 1;
            break;
          }
          if (outcome.deleted < batchSize) break;
        }
      }

      if (candidates.length < pageLimit) break;
    }

    return {
      deleted,
      materializedTimestamps,
      scannedThreads,
      skippedThreads,
    };
  } finally {
    await connection.end();
  }
}

/**
 * Remove audit rows older than the retention window.
 *
 * Returns what it did so a caller can log it. Its own connection, released whatever happens.
 */
export async function sweepAuditTrail(
  databaseUrl: string,
  retentionDays: number,
  options: { database?: Database } = {},
): Promise<RetentionResult> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    return { deleted: null };
  }

  if (isPgliteUrl(databaseUrl)) {
    if (!options.database) return { deleted: null };
    const database = options.database;
    const reserved = await database.$client.reserve();
    let held = false;
    try {
      const [lock] = await reserved.unsafe<{ held: boolean }[]>(
        "select pg_try_advisory_lock($1) as held",
        [SWEEP_LOCK],
      );
      held = Boolean(lock?.held);
      if (!held) return { deleted: null };

      let deleted = 0;
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        const removed = await database.$client.begin(async (tx) => {
          await tx.unsafe(
            "select set_config('chisabot.audit_retention_days', $1, true)",
            [String(retentionDays)],
          );
          return await tx.unsafe(
            `delete from audit_events where ctid in (
               select ctid from audit_events
               where created_at < now() - ($1::text || ' days')::interval
               limit $2
             )`,
            [String(retentionDays), BATCH],
          );
        });
        const count = removed.count ?? 0;
        deleted += count;
        if (count < BATCH) break;
      }
      return { deleted };
    } finally {
      try {
        if (held) {
          await reserved
            .unsafe("select pg_advisory_unlock($1)", [SWEEP_LOCK])
            .catch(() => undefined);
        }
      } finally {
        await reserved.release();
      }
    }
  }

  const connection = postgres(databaseUrl, { max: 1 });

  try {
    const [lock] = await connection`
      select pg_try_advisory_lock(${SWEEP_LOCK}) as held
    `;
    if (!lock?.held) return { deleted: null };

    let deleted = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const removed = await connection.begin(async (tx) => {
        /*
         * Declared to the trigger, transaction-locally.
         *
         * Retention is the one narrow exception to an append-only table and it has to say so. `true`
         * makes the setting local to this transaction, so the permission cannot outlive the
         * statement that asked for it.
         */
        await tx`select set_config('chisabot.audit_retention_days', ${String(retentionDays)}, true)`;

        /*
         * `ctid` rather than a plain `delete ... where created_at <`.
         *
         * The subquery picks a bounded set using the `created_at` index and the delete removes
         * exactly those, so each statement is short and the table stays writable between them.
         */
        return await tx`
          delete from audit_events where ctid in (
            select ctid from audit_events
            where created_at < now() - (${retentionDays} || ' days')::interval
            limit ${BATCH}
          )
        `;
      });

      const count = removed.count ?? 0;
      deleted += count;
      if (count < BATCH) break;
    }

    return { deleted };
  } finally {
    // Ending the connection releases the lock with it, so a sweep that threw halfway does not leave
    // the lock held and every later sweep skipped.
    await connection.end({ timeout: 5 }).catch(() => undefined);
  }
}

export type RetentionSweeper = { stop: () => void };

/**
 * Sweep on an interval, starting shortly after boot.
 *
 * Not immediately at boot: a deployment rolling several servers would have all of them contend for
 * the lock in the same second, and the one that wins would compete with start-up for the database.
 */
export function startRetentionSweeps(
  databaseUrl: string,
  retentionDays: number | undefined,
  // Swept whatever the audit policy is: their only other caller runs in `computers.mode: sandbox` alone.
  pageFrames?: PageFrameStore,
  options: {
    intervalMs?: number;
    firstRunMs?: number;
    /** 显式透传时才启用本地事件裁剪（默认天数由 `config.ts` 唯一决定，避免仅测其他清扫器的调用方触发跨表副作用）。 */
    localEventRetentionDays?: number | null;
    localEventRetentionKeepRuns?: number;
    localEventConnect?: (databaseUrl: string) => LocalEventsSweepConnection;
    /** Injected database handle used when running against embedded PGlite. */
    database?: Database;
    /** PERF-03：核心表保留天数；未传则跳过对应表。 */
    coreRetention?: {
      usageEventRetentionDays?: number | null;
      conversationArtifactRetentionDays?: number | null;
      chatFileRetentionDays?: number | null;
    };
    /** PERF-03：DSH 会话目录根与保留天数。 */
    dshRoot?: string;
    dshSessionRetentionDays?: number | null;
    /**
     * 每次清扫时解析当前生效的审计保留天数（管理后台设置 > 环境变量 > 默认 365 天）。
     * 返回 null 表示显式永久保留，跳过审计清扫。
     */
    resolveAuditRetentionDays?: () => Promise<number | null | undefined>;
  } = {},
): RetentionSweeper {
  const sweepsAudit =
    Boolean(options.resolveAuditRetentionDays) ||
    Boolean(retentionDays && retentionDays >= 1);
  const localEventDays = options.localEventRetentionDays;
  const localEventKeepRuns =
    options.localEventRetentionKeepRuns ??
    DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS;
  const sweepsLocalEvents =
    Boolean(databaseUrl) &&
    typeof localEventDays === "number" &&
    Number.isInteger(localEventDays) &&
    localEventDays >= 1 &&
    Number.isInteger(localEventKeepRuns) &&
    localEventKeepRuns >= 1;
  const coreRetention = options.coreRetention;
  const sweepsCore = Boolean(
    options.database &&
      coreRetention &&
      [
        coreRetention.usageEventRetentionDays,
        coreRetention.conversationArtifactRetentionDays,
        coreRetention.chatFileRetentionDays,
      ].some((days) => typeof days === "number" && days >= 1),
  );
  const dshSessionDays = options.dshSessionRetentionDays;
  const sweepsDshSessions = Boolean(
    options.dshRoot &&
      typeof dshSessionDays === "number" &&
      Number.isInteger(dshSessionDays) &&
      dshSessionDays >= 1,
  );
  if (
    !sweepsAudit &&
    !pageFrames &&
    !sweepsLocalEvents &&
    !sweepsCore &&
    !sweepsDshSessions
  )
    return { stop: () => undefined };

  const intervalMs = options.intervalMs ?? 60 * 60_000;
  const firstRunMs = options.firstRunMs ?? 60_000;
  const timers: ReturnType<typeof setInterval>[] = [];

  const run = () => {
    if (pageFrames) {
      void pageFrames
        .purge(FRAME_RETENTION_MS)
        .then((removed) => {
          if (removed === 0) return;
          logger.info(JSON.stringify({ type: "page-frames-swept", removed }));
        })
        .catch((error) => {
          logger.error(
            JSON.stringify({
              type: "page-frames-sweep-failed",
              note: "Old turn screenshots were not removed. Nothing is broken; the table is larger than it should be.",
              error: String(error),
            }),
          );
        });
    }
    if (sweepsLocalEvents && typeof localEventDays === "number") {
      void sweepLocalEvents(databaseUrl, localEventDays, {
        keepRuns: localEventKeepRuns,
        ...(options.localEventConnect
          ? { connect: options.localEventConnect }
          : {}),
        ...(options.database ? { database: options.database } : {}),
      })
        .then((result) => {
          if (
            result.deleted === null ||
            (result.deleted === 0 && (result.materializedTimestamps ?? 0) === 0)
          ) {
            return;
          }
          logger.info(
            JSON.stringify({
              type: "local-events-retention-swept",
              deleted: result.deleted,
              retentionDays: localEventDays,
              keepRuns: localEventKeepRuns,
              ...(result.materializedTimestamps
                ? { materializedTimestamps: result.materializedTimestamps }
                : {}),
            }),
          );
        })
        .catch((error) => {
          logger.error(
            JSON.stringify({
              type: "local-events-retention-failed",
              note: "Archived intermediate conversation events were not pruned. Conversation history is intact.",
              error: String(error),
            }),
          );
        });
    }
    if (sweepsCore && options.database && coreRetention) {
      void sweepCoreRetention(options.database, {
        usageEventRetentionDays: coreRetention.usageEventRetentionDays,
        conversationArtifactRetentionDays:
          coreRetention.conversationArtifactRetentionDays,
        chatFileRetentionDays: coreRetention.chatFileRetentionDays,
      })
        .then((result) => {
          const total = Object.values(result).reduce((sum, n) => sum + n, 0);
          if (total === 0) return;
          logger.info(
            JSON.stringify({ type: "core-retention-swept", ...result }),
          );
        })
        .catch((error) => {
          logger.error(
            JSON.stringify({
              type: "core-retention-failed",
              note: "Old conversation artifacts or usage events were not pruned.",
              error: String(error),
            }),
          );
        });
    }
    if (
      sweepsDshSessions &&
      options.dshRoot &&
      typeof dshSessionDays === "number"
    ) {
      void pruneDshSessions(options.dshRoot, dshSessionDays)
        .then(({ removed }) => {
          if (removed === 0) return;
          logger.info(
            JSON.stringify({
              type: "dsh-sessions-retention-swept",
              removed,
              retentionDays: dshSessionDays,
            }),
          );
        })
        .catch((error) => {
          logger.error(
            JSON.stringify({
              type: "dsh-sessions-retention-failed",
              note: "Old DSH session directories were not pruned.",
              error: String(error),
            }),
          );
        });
    }
    if (!sweepsAudit) return;
    const resolveAuditDays = async (): Promise<number | null> => {
      if (options.resolveAuditRetentionDays) {
        const resolved = await options.resolveAuditRetentionDays();
        return typeof resolved === "number" &&
          Number.isInteger(resolved) &&
          resolved >= 1
          ? resolved
          : null;
      }
      return typeof retentionDays === "number" &&
        Number.isInteger(retentionDays) &&
        retentionDays >= 1
        ? retentionDays
        : null;
    };
    void resolveAuditDays()
      .then(async (days) => {
        if (days === null) return;
        const { deleted } = await sweepAuditTrail(databaseUrl, days, {
          ...(options.database ? { database: options.database } : {}),
        });
        if (deleted === null || deleted === 0) return;
        logger.info(
          JSON.stringify({
            type: "audit-retention-swept",
            deleted,
            retentionDays: days,
          }),
        );
      })
      .catch((error) => {
        logger.error(
          JSON.stringify({
            type: "audit-retention-failed",
            note: "Old audit rows were not removed. The trail is intact; it is only larger than the policy asks for.",
            error: String(error),
          }),
        );
      });
  };

  const first = setTimeout(() => {
    run();
    const repeating = setInterval(run, intervalMs);
    // Housekeeping should not hold the process open.
    repeating.unref?.();
    timers.push(repeating);
  }, firstRunMs);
  first.unref?.();

  return {
    stop: () => {
      clearTimeout(first);
      for (const timer of timers) clearInterval(timer);
    },
  };
}
