import postgres from "postgres";

import { logger } from "../lib/logger";
export type SingleInstanceMode = "warn" | "reject" | "off";

export type SingleInstanceLease = {
  acquired: boolean;
  mode: SingleInstanceMode;
  release: () => Promise<void>;
};

const LOCK_KEY = "727274001001";

export function readSingleInstanceMode(
  env: Record<string, string | undefined>,
): SingleInstanceMode {
  const raw = env.CHISABOT_SINGLE_INSTANCE_GUARD?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "reject" || raw === "strict") return "reject";
  return "warn";
}

const CONFLICT_MESSAGE =
  "Another ChisaBot instance is active on this database. Single-instance is the only supported topology: SSE replay, live-connection revocation, rate limits, anti-replay and ops metrics are process-local. Do not run replicas against the same database.";

async function defaultTryLock(databaseUrl: string) {
  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    const [row] = await sql`
      select pg_try_advisory_lock(${LOCK_KEY}::bigint) as acquired
    `;
    const acquired = Boolean(row?.acquired);
    return {
      acquired,
      release: async () => {
        if (acquired) {
          await sql`select pg_advisory_unlock(${LOCK_KEY}::bigint)`.catch(
            () => {},
          );
        }
        await sql.end({ timeout: 5 }).catch(() => {});
      },
    };
  } catch (error) {
    await sql.end({ timeout: 5 }).catch(() => {});
    throw error;
  }
}

/**
 * Detect a second ChisaBot process sharing the same PostgreSQL database.
 * The advisory lock is held for the process lifetime on a dedicated connection.
 * `warn` (default) records a structured warning and keeps serving; `reject`
 * refuses to start; `off` skips the check.
 */
export async function acquireSingleInstanceLease(options: {
  databaseUrl: string;
  mode: SingleInstanceMode;
  log?: (line: string) => void;
  tryLock?: () => Promise<{
    acquired: boolean;
    release: () => Promise<void>;
  }>;
}): Promise<SingleInstanceLease> {
  const log = options.log ?? ((line: string) => logger.warn(line));
  const noop = async () => {};
  if (options.mode === "off") {
    return { acquired: true, mode: "off", release: noop };
  }
  const tryLock =
    options.tryLock ?? (() => defaultTryLock(options.databaseUrl));
  let result: { acquired: boolean; release: () => Promise<void> };
  try {
    result = await tryLock();
  } catch (error) {
    log(
      JSON.stringify({
        type: "single-instance-check-failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return { acquired: true, mode: options.mode, release: noop };
  }
  if (result.acquired) {
    return { acquired: true, mode: options.mode, release: result.release };
  }
  if (options.mode === "reject") {
    await result.release().catch(() => {});
    throw new Error(CONFLICT_MESSAGE);
  }
  log(
    JSON.stringify({
      type: "single-instance-conflict",
      mode: "warn",
      message: CONFLICT_MESSAGE,
    }),
  );
  return { acquired: false, mode: options.mode, release: result.release };
}
