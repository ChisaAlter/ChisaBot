import type { Database } from "../db/client";

/**
 * 删除线程时收集本线程用过的全部 DSH session 引用（OpenBot #42007 借鉴）。
 * 独立成 leaf 模块以免 runtime/thread-deletion-cascade 与 local-conversations 形成
 * import 环（check:arch Rule 1）。两个来源：runtime 绑定（活跃与历史）与 run journal——
 * 同一个 session 可能在多次 rebind 之间复用，两个来源都要查。
 */

type SqlExecutor = Pick<Database["$client"], "unsafe">;

export type ThreadSessionRef = {
  sessionId: string;
  runtimeId: string | null;
};

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/;

export async function collectThreadSessionRefs(
  sql: SqlExecutor,
  threadId: string,
): Promise<ThreadSessionRef[]> {
  const refs = new Map<string, ThreadSessionRef>();
  const add = (sessionId: unknown, runtimeId: unknown) => {
    if (typeof sessionId !== "string" || !SAFE_SESSION_ID.test(sessionId))
      return;
    if (refs.has(sessionId)) return;
    refs.set(sessionId, {
      sessionId,
      runtimeId: typeof runtimeId === "string" && runtimeId ? runtimeId : null,
    });
  };
  const tablePresent = async (table: string) => {
    const [row] = await sql.unsafe<{ present: boolean }[]>(
      "SELECT to_regclass($1) IS NOT NULL AS present",
      [`public.${table}`],
    );
    return row?.present === true;
  };
  if (await tablePresent("chisabot_runtime_bindings")) {
    const rows = await sql.unsafe<
      { session_id: string; runtime_id: string | null }[]
    >(
      "SELECT session_id, runtime_id FROM chisabot_runtime_bindings WHERE thread_id = $1",
      [threadId],
    );
    for (const row of rows) add(row.session_id, row.runtime_id);
  }
  if (await tablePresent("chisabot_dsh_runs")) {
    const rows = await sql.unsafe<{ session_id: string }[]>(
      "SELECT DISTINCT session_id FROM chisabot_dsh_runs WHERE thread_id = $1",
      [threadId],
    );
    for (const row of rows) add(row.session_id, null);
  }
  // 核心会话账本（provider/core 连续性的数据库副本）：DSH 目标的 external/candidate 会话也可能
  // 由 runtime binding 之外的路径写入（last-known runner），同样纳入穿透清理。
  if (await tablePresent("chisabot_thread_core_sessions")) {
    const rows = await sql.unsafe<
      {
        external_session_id: string | null;
        candidate_session_id: string | null;
      }[]
    >(
      `SELECT external_session_id, candidate_session_id
       FROM chisabot_thread_core_sessions
       WHERE thread_id = $1 AND canonical_target = 'native:dsh'`,
      [threadId],
    );
    for (const row of rows) {
      add(row.external_session_id, null);
      add(row.candidate_session_id, null);
    }
  }
  return [...refs.values()];
}

/**
 * provider session 的数据库副本清理（OpenBot #42176 借鉴，只借思路）：
 * 已结束线程的 core 会话账本行不区分 canonical_target —— 不能只清 `native:dsh`/`native:builtin`
 * 而让 `instance:*`（Codex / Claude 及其他外部 provider）的副本永远残留。三张表都按 thread_id
 * 删除，覆盖所有核心目标与所有写入者；缺表时跳过（老库/局部单测）。
 */
export const THREAD_CORE_SESSION_TABLES = [
  "chisabot_thread_core_sessions",
  "chisabot_run_core_bindings",
  "chisabot_run_commit_witnesses",
] as const;

export async function deleteThreadCoreSessionCopies(
  sql: SqlExecutor,
  threadIds: readonly string[],
): Promise<number> {
  const ids = [
    ...new Set(threadIds.filter((id) => typeof id === "string" && id)),
  ];
  if (ids.length === 0) return 0;
  let removed = 0;
  for (const table of THREAD_CORE_SESSION_TABLES) {
    const [row] = await sql.unsafe<{ present: boolean }[]>(
      "SELECT to_regclass($1) IS NOT NULL AS present",
      [`public.${table}`],
    );
    if (row?.present !== true) continue;
    const deleted = await sql.unsafe<{ id: string }[]>(
      `DELETE FROM ${table} WHERE thread_id = ANY($1::text[]) RETURNING thread_id AS id`,
      [ids],
    );
    removed += Array.isArray(deleted) ? deleted.length : 0;
  }
  return removed;
}
