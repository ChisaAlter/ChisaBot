import { describe, expect, test } from "bun:test";
import { canonicalJson as sharedCanonicalJson } from "../../shared/panels/state-schema";
import {
  ensureGroupTodosTable,
  GROUP_TODOS_SCHEMA_SQL,
} from "../src/db/runtime-tables/group-todo";
import { USAGE_EVENTS_SCHEMA_SQL } from "../src/db/runtime-tables/usage-events";
import { canonicalJson as registryCanonicalJson } from "../src/local-agents/runtime-registry";

describe("shared mirror and runtime DDL convergence", () => {
  test("runtime-registry canonicalJson is the shared implementation", () => {
    expect(registryCanonicalJson).toBe(sharedCanonicalJson);
    expect(registryCanonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(
      '{"a":[2,{"c":3,"d":4}],"b":1}',
    );
  });

  test("usage events DDL keeps the created_at index after dedup", () => {
    expect(USAGE_EVENTS_SCHEMA_SQL).toContain(
      "idx_chisabot_usage_events_created",
    );
  });

  test("group todos ensure reuses the single DDL template with conditional FKs", async () => {
    const calls: string[] = [];
    const client = {
      async unsafe(sqlText: string) {
        calls.push(sqlText);
        if (sqlText.includes("to_regclass")) return [{ exists: true }];
        return [];
      },
    };
    await ensureGroupTodosTable(client);
    expect(calls.find((sql) => sql.includes("CREATE TABLE"))).toBe(
      GROUP_TODOS_SCHEMA_SQL,
    );

    const missingCalls: string[] = [];
    const missingClient = {
      async unsafe(sqlText: string) {
        missingCalls.push(sqlText);
        if (sqlText.includes("to_regclass")) return [{ exists: false }];
        return [];
      },
    };
    await ensureGroupTodosTable(missingClient);
    const ddl = missingCalls.find((sql) => sql.includes("CREATE TABLE"));
    expect(ddl).not.toContain("REFERENCES channels");
    expect(ddl).not.toContain("REFERENCES users");
  });
});
