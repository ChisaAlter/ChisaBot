import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";
import {
  assertWriteHasWhere,
  WhereLessWriteError,
  whereLessWriteViolation,
} from "../src/db/write-guard";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

describe("whereLessWriteViolation (pure scanner)", () => {
  test("allows SELECT, INSERT and DDL statements untouched", () => {
    for (const statement of [
      "SELECT * FROM users",
      "INSERT INTO users (id) VALUES ($1)",
      "CREATE TABLE foo (id text)",
      "CREATE INDEX idx ON t USING gin (grams) WITH (fastupdate = off)",
      "TRUNCATE TABLE foo",
      "DROP TABLE foo",
      "ALTER TABLE foo ADD COLUMN bar text",
      "SELECT pg_advisory_xact_lock(hashtext($1))",
    ]) {
      expect(whereLessWriteViolation(statement)).toBeNull();
    }
  });

  test("allows UPDATE/DELETE carrying a real WHERE condition", () => {
    for (const statement of [
      "UPDATE users SET name = $1 WHERE id = $2",
      "update users set name = $1 where id = $2 returning id",
      "DELETE FROM chisabot_schedule_runs WHERE schedule_id = $1",
      "DELETE FROM t WHERE ctid IN (SELECT ctid FROM t WHERE x < $1 LIMIT $2) RETURNING 1",
      "UPDATE users SET a = 1 WHERE id = (SELECT id FROM other WHERE key = $1)",
      'DELETE FROM "foo" WHERE owner_user_id = $1 AND agent_id = $2',
      "UPDATE t SET x = 1 FROM (SELECT y FROM u WHERE z = 1) s WHERE t.id = s.y",
    ]) {
      expect(whereLessWriteViolation(statement)).toBeNull();
    }
  });

  test("refuses UPDATE without WHERE", () => {
    expect(whereLessWriteViolation("UPDATE users SET admin = true")).toContain(
      "UPDATE without a WHERE clause",
    );
    expect(
      whereLessWriteViolation("update users set admin = true returning id"),
    ).toContain("UPDATE without a WHERE clause");
  });

  test("refuses DELETE without WHERE", () => {
    expect(whereLessWriteViolation("DELETE FROM users")).toContain(
      "DELETE without a WHERE clause",
    );
    expect(whereLessWriteViolation("delete from users returning id")).toContain(
      "DELETE without a WHERE clause",
    );
  });

  test("refuses trivially-true WHERE conditions", () => {
    for (const statement of [
      "DELETE FROM users WHERE 1=1",
      "DELETE FROM users WHERE true",
      "DELETE FROM users WHERE TRUE",
      "UPDATE users SET x = 1 WHERE 1 = 1",
      "UPDATE users SET x = 1 WHERE (true)",
      "UPDATE users SET x = 1 WHERE ((1=1))",
      "DELETE FROM users WHERE 1 IS NOT NULL",
    ]) {
      expect(whereLessWriteViolation(statement)).toContain("trivially-true");
    }
  });

  test("WHERE inside a subquery does not satisfy the outer statement", () => {
    expect(
      whereLessWriteViolation(
        "UPDATE users SET x = (SELECT max(y) FROM t WHERE z = 1)",
      ),
    ).toContain("UPDATE without a WHERE clause");
    expect(
      whereLessWriteViolation(
        "DELETE FROM users WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)",
      ),
    ).toBeNull();
  });

  test("literals and comments carrying keywords cannot confuse the scan", () => {
    // A literal containing "where" is not a WHERE clause.
    expect(
      whereLessWriteViolation(
        "UPDATE users SET note = 'delete from users where 1=1'",
      ),
    ).toContain("UPDATE without a WHERE clause");
    // But the same statement with a real outer WHERE passes even when the literal mimics one.
    expect(
      whereLessWriteViolation(
        "UPDATE users SET note = 'no where here' WHERE id = $1",
      ),
    ).toBeNull();
    // Comments mentioning update/delete do not trigger the guard.
    expect(
      whereLessWriteViolation("-- delete from users\nSELECT 1"),
    ).toBeNull();
    expect(
      whereLessWriteViolation("/* update users set x */ SELECT 1"),
    ).toBeNull();
    // Escaped quotes inside literals stay inside the literal.
    expect(
      whereLessWriteViolation(
        "UPDATE users SET note = 'it''s where' WHERE id = $1",
      ),
    ).toBeNull();
    // Dollar-quoted bodies are literals too.
    expect(
      whereLessWriteViolation(
        "UPDATE users SET body = $$ delete from users $$ WHERE id = $1",
      ),
    ).toBeNull();
  });

  test("multi-statement strings refuse when any one statement violates", () => {
    expect(
      whereLessWriteViolation(
        "UPDATE users SET x = 1 WHERE id = $1; DELETE FROM users",
      ),
    ).toContain("DELETE without a WHERE clause");
    expect(
      whereLessWriteViolation(
        "INSERT INTO t VALUES (1); UPDATE t SET x = 2 WHERE id = 1; DELETE FROM t WHERE id = 1",
      ),
    ).toBeNull();
  });

  test("WITH ... UPDATE/DELETE statements are guarded at the write verb", () => {
    expect(
      whereLessWriteViolation(
        "WITH moved AS (SELECT id FROM t WHERE x = 1) DELETE FROM t WHERE id IN (SELECT id FROM moved)",
      ),
    ).toBeNull();
    expect(
      whereLessWriteViolation("WITH moved AS (SELECT id FROM t) DELETE FROM t"),
    ).toContain("DELETE without a WHERE clause");
  });

  test("WHERE bounding clauses keep the condition honest", () => {
    // `where true order by` — the trivial condition is still trivial even though a clause follows.
    expect(
      whereLessWriteViolation("DELETE FROM users WHERE true ORDER BY id"),
    ).toContain("trivially-true");
    // A real condition followed by RETURNING passes.
    expect(
      whereLessWriteViolation("DELETE FROM users WHERE id = $1 RETURNING id"),
    ).toBeNull();
  });

  test("assertWriteHasWhere throws a coded error and never leaks statement text", () => {
    let thrown: unknown;
    try {
      assertWriteHasWhere("DELETE FROM secrets_table WHERE 1=1");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WhereLessWriteError);
    const err = thrown as WhereLessWriteError;
    expect(err.code).toBe("SQL_WRITE_REQUIRES_WHERE");
    expect(err.message).not.toContain("secrets_table");
  });
});

describe("write guard on the PGlite database path", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  function client() {
    if (!handle)
      throw new Error("PGlite database was not opened in beforeAll.");
    return handle.db.$client;
  }

  test("sql.unsafe refuses UPDATE without WHERE before it reaches the database", async () => {
    const sql = client();
    await expect(
      sql.unsafe("UPDATE users SET name = 'x'"),
    ).rejects.toMatchObject({
      code: "SQL_WRITE_REQUIRES_WHERE",
    });
    await expect(sql.unsafe("DELETE FROM users")).rejects.toMatchObject({
      code: "SQL_WRITE_REQUIRES_WHERE",
    });
    await expect(
      sql.unsafe("DELETE FROM users WHERE true"),
    ).rejects.toMatchObject({
      code: "SQL_WRITE_REQUIRES_WHERE",
    });
  });

  test("sql.unsafe still runs SELECT and well-formed writes fine", async () => {
    const sql = client();
    const rows = await sql.unsafe<{ one: number }[]>("SELECT 1 AS one");
    expect(rows[0]?.one).toBe(1);
    // A WHERE-guarded write against a missing table must reach the database and fail there
    // with a relation error (42P01), proving the guard did not intercept it.
    const relationError = await sql
      .unsafe("DELETE FROM chisabot_guard_probe_missing WHERE id = $1", ["x"])
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(relationError).not.toBeNull();
    expect((relationError as { code?: string }).code).not.toBe(
      "SQL_WRITE_REQUIRES_WHERE",
    );
  });

  test("guard applies inside transactions as well", async () => {
    const sql = client();
    const outcome = await sql
      .begin(async (tx) => {
        await tx.unsafe("DELETE FROM users");
        return "not reached";
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    expect((outcome as { error?: { code?: string } }).error?.code).toBe(
      "SQL_WRITE_REQUIRES_WHERE",
    );
  });

  test("drizzle query-builder writes are guarded too", async () => {
    if (!handle)
      throw new Error("PGlite database was not opened in beforeAll.");
    const db = handle.db;
    // drizzle .delete(table) with no .where() generates `delete from "x"` with no WHERE.
    // drizzle wraps driver errors in DrizzleQueryError; the guard error travels as its cause.
    const guardCode = (error: unknown) =>
      (error as { cause?: { code?: string } })?.cause?.code ??
      (error as { code?: string })?.code;
    const deleteOutcome = await Promise.resolve(db.delete(users)).then(
      () => "reached",
      (error: unknown) => error,
    );
    expect(guardCode(deleteOutcome)).toBe("SQL_WRITE_REQUIRES_WHERE");
    const updateOutcome = await Promise.resolve(
      db.update(users).set({ name: "x" }),
    ).then(
      () => "reached",
      (error: unknown) => error,
    );
    expect(guardCode(updateOutcome)).toBe("SQL_WRITE_REQUIRES_WHERE");
    // With a real condition the same builders reach the database (and pass or fail there,
    // never with the guard's code).
    const outcome = await db
      .delete(users)
      .where(eq(users.id, "nobody-with-this-id"))
      .then(
        () => "reached",
        (error: unknown) => error,
      );
    if (outcome !== "reached") {
      expect((outcome as { code?: string }).code).not.toBe(
        "SQL_WRITE_REQUIRES_WHERE",
      );
    }
  });

  test("the intended-write marker lets a deliberate full-table write through", async () => {
    const sql = client();
    const outcome = await sql
      .unsafe(
        "/* whereless write intended: guard self-check probe */ DELETE FROM chisabot_guard_probe_missing",
      )
      .then(
        () => "reached",
        (error: unknown) => error,
      );
    // The table does not exist, so PostgreSQL itself refuses — but with its own error,
    // proving the guard let the marked statement through.
    if (outcome !== "reached") {
      expect((outcome as { code?: string }).code).not.toBe(
        "SQL_WRITE_REQUIRES_WHERE",
      );
    }
    expect(outcome === "reached" || outcome instanceof Error).toBe(true);
  });
});
