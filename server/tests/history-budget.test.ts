import { describe, expect, test } from "bun:test";
import {
  forgetHistorySummaries,
  HISTORY_RECOVER_TOOL,
} from "../src/agents/history-budget";
import type { Database } from "../src/db/client";

function mockDatabase(
  unsafe: (query: string, params?: unknown[]) => Promise<{ id: string }[]>,
): Database {
  return { $client: { unsafe } } as unknown as Database;
}

describe("history-budget", () => {
  test("exports the history recovery tool name", () => {
    expect(HISTORY_RECOVER_TOOL).toBe("history_recover");
  });

  test("forgetHistorySummaries returns 0 without querying when removedIds is empty", async () => {
    let called = false;
    const database = mockDatabase(async () => {
      called = true;
      return [{ id: "1" }];
    });

    const deleted = await forgetHistorySummaries(database, "thread-1", []);
    expect(deleted).toBe(0);
    expect(called).toBe(false);
  });

  test("forgetHistorySummaries returns 0 when chisabot_history_summaries table does not exist", async () => {
    const database = mockDatabase(async () => {
      throw new Error('relation "chisabot_history_summaries" does not exist');
    });

    const deleted = await forgetHistorySummaries(database, "thread-1", [
      "msg-1",
      "msg-2",
    ]);
    expect(deleted).toBe(0);
  });

  test("forgetHistorySummaries deletes matching legacy rows and returns deleted count", async () => {
    const calls: { query: string; params?: unknown[] }[] = [];
    const database = mockDatabase(async (query, params) => {
      calls.push({ query, params });
      return [{ id: "10" }, { id: "11" }];
    });

    const deleted = await forgetHistorySummaries(database, "thread-42", [
      "msg-a",
      "msg-b",
    ]);

    expect(deleted).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toContain("DELETE FROM chisabot_history_summaries");
    expect(calls[0]?.params).toEqual([
      "thread-42",
      JSON.stringify(["msg-a", "msg-b"]),
    ]);
  });
});
