import { describe, expect, test } from "bun:test";
import type { BotReset } from "../src/agents/lifecycle-reset";
import { createAgentPurge } from "../src/agents/purge";
import type { Database } from "../src/db/client";

type ScheduleRow = {
  id: string;
  owner_user_id: string;
  agent_id: string;
  status: "active" | "paused" | "done" | "cancelled";
};

type ScheduleRunRow = {
  id: string;
  schedule_id: string;
};

function unpackSql(queryObj: unknown): { text: string; params: unknown[] } {
  if (typeof queryObj === "string") return { text: queryObj, params: [] };
  if (queryObj && typeof queryObj === "object" && "queryChunks" in queryObj) {
    const chunks = (queryObj as { queryChunks: unknown[] }).queryChunks;
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const chunk of chunks) {
      if (
        chunk &&
        typeof chunk === "object" &&
        "value" in chunk &&
        Array.isArray((chunk as { value: unknown }).value)
      ) {
        parts.push((chunk as { value: string[] }).value.join(""));
      } else {
        params.push(chunk);
        parts.push("$param");
      }
    }
    return { text: parts.join(""), params };
  }
  return { text: String(queryObj ?? ""), params: [] };
}

function createSchedulePurgeHarness(opts: {
  sharedConversationsKept: number;
  hasSchedulesTable?: boolean;
  hasScheduleRunsTable?: boolean;
  schedules?: ScheduleRow[];
  runs?: ScheduleRunRow[];
  onResetExecute?: (
    actorId: string,
    agentId: string,
    schedules: ScheduleRow[],
  ) => void;
}) {
  const schedules = opts.schedules ?? [];
  const runs = opts.runs ?? [];
  const executedSql: string[] = [];

  const tx = {
    select: () => ({
      from: () => ({
        where: async () => [],
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => [],
      }),
    }),
    execute: async (queryObj: unknown) => {
      const { text, params } = unpackSql(queryObj);
      const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
      executedSql.push(normalized);

      if (normalized.includes("to_regclass('public.chisabot_schedules')")) {
        return [{ present: opts.hasSchedulesTable ?? true }];
      }
      if (normalized.includes("to_regclass('public.chisabot_schedule_runs')")) {
        return [{ present: opts.hasScheduleRunsTable ?? true }];
      }
      if (normalized.includes("to_regclass(")) {
        return [{ present: false }];
      }

      if (normalized.startsWith("delete from chisabot_schedule_runs")) {
        const ownerScoped = normalized.includes("owner_user_id =");
        const matchedScheduleIds = new Set(
          schedules
            .filter((row) => {
              if (ownerScoped) {
                const ownerId = String(params[0] ?? "");
                const agentId = String(params[1] ?? "");
                return (
                  row.owner_user_id === ownerId &&
                  row.agent_id === agentId &&
                  (row.status === "done" || row.status === "cancelled")
                );
              }
              const agentId = String(params[0] ?? "");
              return row.agent_id === agentId;
            })
            .map((row) => row.id),
        );
        for (let i = runs.length - 1; i >= 0; i--) {
          const run = runs[i];
          if (run && matchedScheduleIds.has(run.schedule_id)) {
            runs.splice(i, 1);
          }
        }
        return [];
      }

      if (normalized.startsWith("delete from chisabot_schedules")) {
        const ownerScoped = normalized.includes("owner_user_id =");
        for (let i = schedules.length - 1; i >= 0; i--) {
          const row = schedules[i];
          if (!row) continue;
          if (ownerScoped) {
            const ownerId = String(params[0] ?? "");
            const agentId = String(params[1] ?? "");
            if (
              row.owner_user_id === ownerId &&
              row.agent_id === agentId &&
              (row.status === "done" || row.status === "cancelled")
            ) {
              schedules.splice(i, 1);
            }
          } else {
            const agentId = String(params[0] ?? "");
            if (row.agent_id === agentId) {
              schedules.splice(i, 1);
            }
          }
        }
        return [];
      }

      return [];
    },
  };

  const fakeDatabase = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () => [{ total: opts.sharedConversationsKept }],
        }),
        where: () => ({
          limit: async () => [
            { deletedAt: new Date("2026-12-02T00:00:00.000Z") },
          ],
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => [],
        }),
      }),
    }),
    transaction: async <T>(fn: (trx: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as Database;

  const purge = createAgentPurge({
    database: fakeDatabase,
    reset: {
      execute: async (actor: { id: string }, agentId: string) => {
        opts.onResetExecute?.(actor.id, agentId, schedules);
        return null;
      },
    } as unknown as BotReset,
    profilesDir: "C:/non-existent-chisabot-profiles-dir",
  });

  return { purge, schedules, runs, executedSql };
}

describe("AgentPurge schedule cleanup", () => {
  test("removes finished and reset-cancelled schedules plus runs for actor when deleting a bot (including tombstone)", async () => {
    const schedules: ScheduleRow[] = [
      { id: "s-done", owner_user_id: "u1", agent_id: "bot-1", status: "done" },
      {
        id: "s-active-self",
        owner_user_id: "u1",
        agent_id: "bot-1",
        status: "active",
      },
      {
        id: "s-paused-self",
        owner_user_id: "u1",
        agent_id: "bot-1",
        status: "paused",
      },
      {
        id: "s-other-user-active",
        owner_user_id: "u2",
        agent_id: "bot-1",
        status: "active",
      },
      {
        id: "s-other-bot-done",
        owner_user_id: "u1",
        agent_id: "bot-2",
        status: "done",
      },
    ];
    const runs: ScheduleRunRow[] = [
      { id: "r-done", schedule_id: "s-done" },
      { id: "r-active-self", schedule_id: "s-active-self" },
      { id: "r-other-user", schedule_id: "s-other-user-active" },
      { id: "r-other-bot", schedule_id: "s-other-bot-done" },
    ];

    const harness = createSchedulePurgeHarness({
      sharedConversationsKept: 1,
      schedules,
      runs,
      onResetExecute: (actorId, agentId, rows) => {
        for (const row of rows) {
          if (
            row.owner_user_id === actorId &&
            row.agent_id === agentId &&
            (row.status === "active" || row.status === "paused")
          ) {
            row.status = "cancelled";
          }
        }
      },
    });

    const report = await harness.purge.purge(
      { id: "u1", role: "admin" },
      "bot-1",
    );

    expect(report.removed).toBe(false);
    expect(schedules.map((s) => s.id)).toEqual([
      "s-other-user-active",
      "s-other-bot-done",
    ]);
    expect(runs.map((r) => r.id)).toEqual(["r-other-user", "r-other-bot"]);
  });

  test("removeForGood clears all schedules and runs of permanently deleted bot", async () => {
    const schedules: ScheduleRow[] = [
      { id: "s1", owner_user_id: "u1", agent_id: "bot-1", status: "done" },
      { id: "s2", owner_user_id: "u2", agent_id: "bot-1", status: "paused" },
      { id: "s3", owner_user_id: "u1", agent_id: "bot-keep", status: "done" },
    ];
    const runs: ScheduleRunRow[] = [
      { id: "r1", schedule_id: "s1" },
      { id: "r2", schedule_id: "s2" },
      { id: "r3", schedule_id: "s3" },
    ];

    const harness = createSchedulePurgeHarness({
      sharedConversationsKept: 0,
      schedules,
      runs,
    });

    const report = await harness.purge.purge(
      { id: "u1", role: "admin" },
      "bot-1",
    );

    expect(report.removed).toBe(true);
    expect(schedules.map((s) => s.id)).toEqual(["s3"]);
    expect(runs.map((r) => r.id)).toEqual(["r3"]);
  });

  test("skips schedule cleanup cleanly when boot-created schedule tables are absent", async () => {
    const harness = createSchedulePurgeHarness({
      sharedConversationsKept: 0,
      hasSchedulesTable: false,
      hasScheduleRunsTable: false,
    });

    const report = await harness.purge.purge(
      { id: "u1", role: "admin" },
      "bot-1",
    );

    expect(report.removed).toBe(true);
    expect(
      harness.executedSql.some((q) =>
        q.startsWith("delete from chisabot_schedules"),
      ),
    ).toBe(false);
    expect(
      harness.executedSql.some((q) =>
        q.startsWith("delete from chisabot_schedule_runs"),
      ),
    ).toBe(false);
  });
});
