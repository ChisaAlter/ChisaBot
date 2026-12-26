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
  return [...refs.values()];
}
