import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PGlite,
  type QueryOptions,
  type Results,
  type Transaction,
} from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import {
  assertDataFormatFileReadable,
  writeDataFormatFile,
} from "../data-format";
import { sha256Hex } from "../lib/runtime-helpers";
import type { Database } from "./client";
import { ensureAllRuntimeTables } from "./ensure-runtime-tables";
import * as schema from "./schema";
import { assertWriteHasWhere } from "./write-guard";

const PGLITE_SCHEME = "pglite://";
const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

type JournalEntry = {
  idx: number;
  version?: string;
  when: number;
  tag: string;
  breakpoints?: boolean;
};

type MigrationJournal = {
  entries: JournalEntry[];
};

export type PgliteResultArray<T = Record<string, unknown>> = T[] & {
  count: number;
  rows: T[];
  affectedRows: number | undefined;
  fields?: Results["fields"];
};

export type PgliteUnsafeExecutor = {
  unsafe<T = Record<string, unknown>[]>(
    sqlText: string,
    params?: unknown[],
  ): Promise<T & { count: number }>;
};

export type PgliteReservedConnection = PgliteUnsafeExecutor & {
  release(): Promise<void> | void;
};

export type PgliteCompatClient = PgliteUnsafeExecutor & {
  begin<T>(fn: (tx: PgliteUnsafeExecutor) => Promise<T>): Promise<T>;
  reserve(): Promise<PgliteReservedConnection>;
  close(): Promise<void>;
  end(): Promise<void>;
};

export type PgliteDatabaseHandle = {
  db: Database;
  pg: PGlite;
  close: () => Promise<void>;
};

/** Returns true when `databaseUrl` uses the embedded `pglite://` scheme. */
export function isPgliteUrl(databaseUrl: string): boolean {
  return databaseUrl.trim().toLowerCase().startsWith(PGLITE_SCHEME);
}

/**
 * Parses a `pglite://` URL into a PGlite `dataDir` argument:
 * - `pglite://memory` -> `"memory://"`
 * - `pglite:///abs/path` -> `"/abs/path"`
 * - `pglite:///C:/path` or `pglite://C:/path` -> `"C:/path"`
 */
export function parsePgliteDataDir(databaseUrl: string): string {
  const trimmed = databaseUrl.trim();
  if (!isPgliteUrl(trimmed)) {
    throw new TypeError(
      "Invalid PGlite DATABASE_URL. Expected pglite://memory or pglite:///absolute/path.",
    );
  }
  const withoutScheme = trimmed.slice(PGLITE_SCHEME.length);
  const pathPart = withoutScheme.split(/[?#]/, 1)[0] ?? "";
  if (
    pathPart === "" ||
    pathPart === "memory" ||
    pathPart === ":memory:" ||
    pathPart === "/memory"
  ) {
    return "memory://";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    throw new TypeError(
      "PGlite DATABASE_URL contains invalid percent-encoding.",
    );
  }

  // Windows drive paths: pglite:///C:/Users/..., pglite://C:/Users/... or pglite://C:\Users\...
  const normalized = decoded.replace(/\\/g, "/");
  if (/^\/[A-Za-z]:\//.test(normalized)) {
    return normalized.slice(1);
  }
  if (/^[A-Za-z]:\//.test(normalized)) {
    return normalized;
  }
  if (decoded.startsWith("/")) {
    return decoded;
  }

  throw new TypeError(
    "Invalid PGlite DATABASE_URL path. Expected pglite://memory or an absolute path like pglite:///path/to/pgdata.",
  );
}

function wrapResultRows<T>(
  rows: T[],
  affectedRows?: number,
  fields?: Results["fields"],
): PgliteResultArray<T> {
  const arr = [...rows] as PgliteResultArray<T>;
  const count =
    typeof affectedRows === "number" && affectedRows > 0
      ? affectedRows
      : rows.length;
  Object.defineProperties(arr, {
    count: {
      value: count,
      enumerable: false,
      configurable: true,
    },
    rows: {
      value: arr,
      enumerable: false,
      configurable: true,
    },
    affectedRows: {
      value: affectedRows,
      enumerable: false,
      configurable: true,
    },
    ...(fields !== undefined
      ? {
          fields: {
            value: fields,
            enumerable: false,
            configurable: true,
          },
        }
      : {}),
  });
  return arr;
}

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (Buffer.isBuffer(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

function normalizeParams(params?: unknown[]): unknown[] | undefined {
  if (!params || params.length === 0) return undefined;
  return params.map(normalizeParam);
}

const TRY_ADVISORY_LOCK_RE =
  /^\s*select\s+pg_try_advisory_lock\s*\(([\s\S]+?)\)(?:\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*))?\s*;?\s*$/i;

const ADVISORY_UNLOCK_RE =
  /^\s*select\s+pg_advisory_unlock\s*\(([\s\S]+?)\)(?:\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*))?\s*;?\s*$/i;

function resolveAdvisoryLockKey(expr: string, params?: unknown[]): string {
  const compact = expr.trim();
  const paramOnly = /^\$(\d+)$/.exec(compact);
  if (paramOnly && params) {
    const idx = Number(paramOnly[1]) - 1;
    return `id:${String(params[idx] ?? "")}`;
  }
  if (/^-?\d+$/.test(compact)) {
    return `id:${compact}`;
  }
  const hashCall =
    /^hashtext(?:extended)?\s*\(\s*\$(\d+)(?:\s*,\s*(\d+))?\s*\)$/i.exec(
      compact,
    );
  if (hashCall && params) {
    const idx = Number(hashCall[1]) - 1;
    const seed = hashCall[2] ?? "0";
    return `hash:${String(params[idx] ?? "")}:${seed}`;
  }
  const literalHashCall =
    /^hashtext(?:extended)?\s*\(\s*'([^']*)'(?:\s*,\s*(\d+))?\s*\)$/i.exec(
      compact,
    );
  if (literalHashCall) {
    const seed = literalHashCall[2] ?? "0";
    return `hash:${literalHashCall[1] ?? ""}:${seed}`;
  }
  return `expr:${compact.replace(/\s+/g, " ").toLowerCase()}:${JSON.stringify(params ?? [])}`;
}

type QueryExecutor =
  | Pick<PGlite, "query" | "exec">
  | Pick<Transaction, "query" | "exec">;

/**
 * Executes a single or multi-statement SQL string on a PGlite instance or transaction,
 * returning an Array with `.count` (matching `postgres.js` / `Bun.SQL`'s `unsafe()` contract).
 */
async function executeUnsafe<T>(
  executor: QueryExecutor,
  sqlText: string,
  params: unknown[] | undefined,
  advisoryState?: {
    globalLocks: Set<string>;
    heldByHandle?: Set<string>;
  },
): Promise<T & { count: number }> {
  // Structural write guard: a shared-table UPDATE/DELETE without a real WHERE must never reach
  // the database, however it was constructed. See db/write-guard.ts.
  assertWriteHasWhere(sqlText);
  if (advisoryState) {
    const lockMatch = TRY_ADVISORY_LOCK_RE.exec(sqlText);
    if (lockMatch) {
      const expr = lockMatch[1] ?? "";
      const alias = lockMatch[2] ?? "pg_try_advisory_lock";
      const key = resolveAdvisoryLockKey(expr, params);
      if (advisoryState.globalLocks.has(key)) {
        return wrapResultRows([{ [alias]: false }], 1) as unknown as T & {
          count: number;
        };
      }
      // Synchronous check-and-insert guarantees mutual exclusion across concurrent async callers.
      advisoryState.globalLocks.add(key);
      advisoryState.heldByHandle?.add(key);
      return wrapResultRows([{ [alias]: true }], 1) as unknown as T & {
        count: number;
      };
    }

    const unlockMatch = ADVISORY_UNLOCK_RE.exec(sqlText);
    if (unlockMatch) {
      const expr = unlockMatch[1] ?? "";
      const alias = unlockMatch[2] ?? "pg_advisory_unlock";
      const key = resolveAdvisoryLockKey(expr, params);
      const released = advisoryState.globalLocks.delete(key);
      advisoryState.heldByHandle?.delete(key);
      return wrapResultRows([{ [alias]: released }], 1) as unknown as T & {
        count: number;
      };
    }
  }

  const normalized = normalizeParams(params);
  if (!normalized) {
    const results = await executor.exec(sqlText);
    const last = results.at(-1);
    if (!last) {
      return wrapResultRows([], 0) as unknown as T & { count: number };
    }
    return wrapResultRows(
      last.rows,
      last.affectedRows,
      last.fields,
    ) as unknown as T & { count: number };
  }

  const result = await executor.query(sqlText, normalized);
  return wrapResultRows(
    result.rows,
    result.affectedRows,
    result.fields,
  ) as unknown as T & { count: number };
}

function wrapDrizzleTarget(
  target: Pick<PGlite, "query" | "exec" | "transaction"> | Transaction,
): Pick<PGlite, "query" | "exec"> & {
  transaction?: PGlite["transaction"];
} {
  const wrappedQuery = async <T>(
    query: string,
    params?: unknown[],
    options?: QueryOptions,
  ): Promise<Results<T>> => {
    // Same write guard as executeUnsafe, covering drizzle query-builder writes
    // (which flow through `query`, not `unsafe`) on the PGlite path.
    assertWriteHasWhere(query);
    const normalized = normalizeParams(params);
    const result = await target.query<T>(query, normalized, options);
    if (options?.rowMode === "array") {
      return result;
    }
    return wrapResultRows(
      result.rows,
      result.affectedRows,
      result.fields,
    ) as unknown as Results<T>;
  };

  if ("transaction" in target && typeof target.transaction === "function") {
    return {
      query: wrappedQuery,
      exec: (query: string, options?: QueryOptions) =>
        target.exec(query, options),
      transaction: <T>(callback: (tx: Transaction) => Promise<T>) =>
        target.transaction((tx) =>
          callback(wrapDrizzleTarget(tx) as unknown as Transaction),
        ),
    };
  }

  return {
    query: wrappedQuery,
    exec: (query: string, options?: QueryOptions) =>
      target.exec(query, options),
  };
}

/**
 * Applies all Drizzle SQL migrations in `migrationsDir` idempotently onto a PGlite instance,
 * maintaining `drizzle.__drizzle_migrations` with the same schema and SHA-256 hashes as `drizzle-orm`.
 */
export async function runPgliteMigrations(
  pg: PGlite,
  migrationsDir: string,
): Promise<{ applied: number; total: number }> {
  const journalPath = join(migrationsDir, "meta", "_journal.json");
  const journal = JSON.parse(
    readFileSync(journalPath, "utf8"),
  ) as MigrationJournal;
  const entries = Array.isArray(journal.entries) ? journal.entries : [];

  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS "drizzle";
    CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    );
  `);

  const existing = await pg.query<{
    hash: string;
    created_at: string | number | bigint | null;
  }>(
    `SELECT hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY created_at DESC`,
  );

  const appliedHashes = new Set<string>();
  let maxCreatedAt: number | null = null;
  for (const row of existing.rows) {
    if (typeof row.hash === "string") appliedHashes.add(row.hash);
    if (row.created_at !== null && row.created_at !== undefined) {
      const numeric = Number(row.created_at);
      if (Number.isFinite(numeric)) {
        maxCreatedAt =
          maxCreatedAt === null ? numeric : Math.max(maxCreatedAt, numeric);
      }
    }
  }

  let applied = 0;
  for (const entry of entries) {
    const sqlPath = join(migrationsDir, `${entry.tag}.sql`);
    const sqlContent = readFileSync(sqlPath, "utf8");
    const hash = sha256Hex(sqlContent);

    if (
      appliedHashes.has(hash) ||
      (maxCreatedAt !== null && Number(entry.when) <= maxCreatedAt)
    ) {
      continue;
    }

    const statements = sqlContent
      .split(STATEMENT_BREAKPOINT)
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.length > 0);

    await pg.transaction(async (tx) => {
      for (const stmt of statements) {
        await tx.exec(stmt);
      }
      await tx.query(
        `INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)`,
        [hash, entry.when],
      );
    });

    appliedHashes.add(hash);
    maxCreatedAt =
      maxCreatedAt === null
        ? Number(entry.when)
        : Math.max(maxCreatedAt, Number(entry.when));
    applied += 1;
  }

  // Idempotently ensure all unified runtime tables through the same guarded path as PostgreSQL migrate.ts.
  await ensureAllRuntimeTables({
    unsafe: (sqlText, params) => executeUnsafe(pg, sqlText, params),
  });

  return { applied, total: entries.length };
}

/**
 * Wraps an already-opened `PGlite` instance with Drizzle ORM + ChisaBot's `$client`
 * (`unsafe`, `begin`, `reserve` with in-process advisory-lock exclusion).
 */
export function createPgliteDatabaseFromInstance(
  pg: PGlite,
): PgliteDatabaseHandle {
  const advisoryLocks = new Set<string>();
  const wrappedPg = wrapDrizzleTarget(pg);
  const rawDb = drizzle(wrappedPg as unknown as PGlite, { schema });

  const compatClient: PgliteCompatClient & { asDrizzle: () => Database } = {
    asDrizzle(): Database {
      return rawDb as unknown as Database;
    },

    unsafe<T = Record<string, unknown>[]>(
      sqlText: string,
      params?: unknown[],
    ): Promise<T & { count: number }> {
      return executeUnsafe<T>(pg, sqlText, params, {
        globalLocks: advisoryLocks,
      });
    },

    begin<T>(fn: (tx: PgliteUnsafeExecutor) => Promise<T>): Promise<T> {
      return pg.transaction(async (tx) => {
        let txDrizzle: Database | undefined;
        const txAdapter: PgliteUnsafeExecutor & { asDrizzle: () => Database } =
          {
            asDrizzle(): Database {
              if (!txDrizzle) {
                txDrizzle = drizzle(
                  wrapDrizzleTarget(tx) as unknown as PGlite,
                  { schema },
                ) as unknown as Database;
              }
              return txDrizzle;
            },
            unsafe<R = Record<string, unknown>[]>(
              sqlText: string,
              params?: unknown[],
            ): Promise<R & { count: number }> {
              return executeUnsafe<R>(tx, sqlText, params);
            },
          };
        return await fn(txAdapter);
      });
    },

    async reserve(): Promise<PgliteReservedConnection> {
      const heldByHandle = new Set<string>();
      let released = false;
      return {
        unsafe<T = Record<string, unknown>[]>(
          sqlText: string,
          params?: unknown[],
        ): Promise<T & { count: number }> {
          if (released) {
            return Promise.reject(
              new Error(
                "Reserved PGlite connection has already been released.",
              ),
            );
          }
          return executeUnsafe<T>(pg, sqlText, params, {
            globalLocks: advisoryLocks,
            heldByHandle,
          });
        },
        release(): void {
          if (released) return;
          released = true;
          for (const key of heldByHandle) {
            advisoryLocks.delete(key);
          }
          heldByHandle.clear();
        },
      };
    },

    async close(): Promise<void> {
      await pg.close();
    },

    async end(): Promise<void> {
      await pg.close();
    },
  };

  Object.defineProperty(rawDb, "$client", {
    value: compatClient,
    enumerable: true,
    configurable: true,
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    advisoryLocks.clear();
    await pg.close();
  };

  return {
    db: rawDb as unknown as Database,
    pg,
    close,
  };
}

/**
 * Opens an embedded PGlite database (`pglite://memory` or `pglite:///abs/path`) with the `pgvector`
 * extension preloaded, optionally runs Drizzle migrations, and returns a `Database`-compatible handle.
 */
export async function createPgliteDatabase(
  databaseUrl: string,
  options: { migrationsDir?: string; version?: string } = {},
): Promise<PgliteDatabaseHandle> {
  const dataDir = parsePgliteDataDir(databaseUrl);
  if (dataDir !== "memory://") {
    assertDataFormatFileReadable(dataDir);
    mkdirSync(dataDir, { recursive: true });
  }

  const pg = await PGlite.create({
    dataDir,
    extensions: { vector },
  });

  try {
    if (options.migrationsDir) {
      await runPgliteMigrations(pg, options.migrationsDir);
    }
    if (dataDir !== "memory://") {
      writeDataFormatFile(dataDir, options.version ?? "unknown");
    }
    return createPgliteDatabaseFromInstance(pg);
  } catch (error) {
    await pg.close().catch(() => undefined);
    throw error;
  }
}
