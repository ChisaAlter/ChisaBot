import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createDatabase, preparedStatementsEnabled } from "../src/db/client";

const PG_URL = process.env.CHISABOT_TEST_PG_URL;
const pgTest = test.skipIf(!PG_URL);

describe("PostgreSQL prepared-statement cache gate", () => {
  test("only enables the named cache on Bun 1.4.4 and newer", () => {
    expect(preparedStatementsEnabled("1.3.14")).toBe(false);
    expect(preparedStatementsEnabled("1.4.0")).toBe(false);
    expect(preparedStatementsEnabled("1.4.3")).toBe(false);
    expect(preparedStatementsEnabled("1.4.4")).toBe(true);
    expect(preparedStatementsEnabled("1.4.4-canary.1")).toBe(true);
    expect(preparedStatementsEnabled("1.4.10")).toBe(true);
    expect(preparedStatementsEnabled("1.5.0")).toBe(true);
    expect(preparedStatementsEnabled("2.0.0")).toBe(true);
    expect(preparedStatementsEnabled("0.9.9")).toBe(false);
  });

  pgTest(
    "a real PostgreSQL connection reuses named statements and survives ALTER TABLE / DEALLOCATE ALL / concurrent transactions",
    async () => {
      const url = PG_URL;
      if (!url) throw new Error("CHISABOT_TEST_PG_URL is required");
      const db = createDatabase(url, { max: 1 });
      const sql = db.$client;
      try {
        await sql.unsafe("DROP TABLE IF EXISTS hot_path_prepared_probe");
        await sql.unsafe(
          "CREATE TABLE hot_path_prepared_probe (id integer PRIMARY KEY, body text NOT NULL)",
        );
        await sql.unsafe(
          "INSERT INTO hot_path_prepared_probe (id, body) VALUES ($1, $2), ($4, $3)",
          [1, randomUUID().slice(0, 8), "second", 2],
        );

        const probeSql =
          "SELECT * FROM hot_path_prepared_probe WHERE id = $1 /* hot_path_prepared_probe */";
        const first = await sql.unsafe<{ id: number; body: string }[]>(
          probeSql,
          [1],
        );
        expect(first[0]?.id).toBe(1);
        const second = await sql.unsafe<{ id: number; body: string }[]>(
          probeSql,
          [2],
        );
        expect(second[0]?.body).toBe("second");

        const prepared = await sql.unsafe<
          { name: string; statement: string }[]
        >(
          "SELECT name, statement FROM pg_prepared_statements WHERE statement LIKE '%hot_path_prepared_probe%'",
        );
        if (preparedStatementsEnabled()) {
          expect(prepared.length).toBeGreaterThan(0);
        } else {
          expect(prepared).toHaveLength(0);
        }

        await sql.unsafe(
          "ALTER TABLE hot_path_prepared_probe ADD COLUMN extra integer NOT NULL DEFAULT 7",
        );
        const afterAlter = await sql.unsafe<
          { id: number; body: string; extra: number }[]
        >(probeSql, [1]);
        expect(afterAlter[0]?.extra).toBe(7);

        await sql.unsafe("DEALLOCATE ALL");
        const afterDeallocate = await sql.unsafe<
          { id: number; body: string }[]
        >(probeSql, [2]);
        expect(afterDeallocate[0]?.body).toBe("second");

        const marker = randomUUID().slice(0, 8);
        const mixed = await Promise.all(
          Array.from({ length: 24 }, (_, index) =>
            sql.begin(async (tx) => {
              if (index % 3 === 0) {
                const rows = await tx.unsafe<{ body: string }[]>(
                  "SELECT body FROM hot_path_prepared_probe WHERE id = $1",
                  [1],
                );
                return `one:${rows[0]?.body}`;
              }
              if (index % 3 === 1) {
                const rows = await tx.unsafe<{ value: string }[]>(
                  "SELECT $1::text AS value",
                  [`mixed-${marker}-${index}`],
                );
                return rows[0]?.value;
              }
              const rows = await tx.unsafe<{ total: number }[]>(
                "SELECT $1::integer + $2::integer AS total",
                [index, 1],
              );
              return `total:${rows[0]?.total}`;
            }),
          ),
        );
        expect(mixed).toHaveLength(24);
        expect(mixed[0]).toStartWith("one:");
        expect(mixed[1]).toBe(`mixed-${marker}-1`);
        expect(mixed[2]).toBe("total:3");
      } finally {
        await sql
          .unsafe("DROP TABLE IF EXISTS hot_path_prepared_probe")
          .catch(() => undefined);
        await sql.close();
      }
    },
    60_000,
  );
});
