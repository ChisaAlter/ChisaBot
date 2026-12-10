import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { SchedulePreview, ScheduleView } from "../../shared/schedules";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createSchedules } from "../src/schedules/service";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

function toPgliteUrl(dirPath: string): string {
  return `pglite://${dirPath.replace(/\\/g, "/")}`;
}

function fakeAuth(userId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

describe("Schedules POST / and POST /preview routes", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  const fixedNow = new Date("2026-12-10T01:00:00.000Z"); // 2026-12-10 09:00 Asia/Shanghai (Thu)

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-schedules-routes-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-owner", email: "owner@example.com", name: "Owner" },
    ]);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  });

  function makeApp(options?: {
    resolvedThread?: { agentId: string; threadId: string };
    availableBots?: Set<string>;
  }) {
    if (!handle) throw new Error("PGlite handle unavailable");
    const available = options?.availableBots ?? new Set(["bot-default", "bot-dev"]);
    const resolvedCalls: Array<{ owner: string; agentId?: string }> = [];
    const schedules = createSchedules(handle.db, {
      now: () => fixedNow,
      runTurn: async () => ({ replyText: "ok" }),
      botAvailable: async (_owner, agentId) => available.has(agentId),
      resolveThread: async (owner, agentId) => {
        resolvedCalls.push({ owner, agentId });
        const targetBot = agentId || "bot-default";
        if (!available.has(targetBot)) {
          const { ScheduleError } = await import("../src/schedules/service");
          throw new ScheduleError("所选机器人不可用，请重新选择。");
        }
        return (
          options?.resolvedThread ?? {
            agentId: targetBot,
            threadId: `th-auto-${targetBot}`,
          }
        );
      },
    });
    const app = schedules.routes(fakeAuth("u-owner"));
    return { app, schedules, resolvedCalls };
  }

  test("POST /preview returns Chinese summary and up to 3 next run times for all 8 modes", async () => {
    const { app } = makeApp();
    const cases: Array<{
      label: string;
      when: Record<string, unknown>;
      expectedSummary: string;
      expectedCount: number;
    }> = [
      {
        label: "once",
        when: { repeat: "once", at: "2026-12-11 09:00" },
        expectedSummary: "明天 09:00（一次）",
        expectedCount: 1,
      },
      {
        label: "daily",
        when: { repeat: "daily", at: "08:30" },
        expectedSummary: "每天 08:30",
        expectedCount: 3,
      },
      {
        label: "weekdays",
        when: { repeat: "weekdays", at: "18:00" },
        expectedSummary: "工作日 18:00",
        expectedCount: 3,
      },
      {
        label: "weekly",
        when: { repeat: "weekly", days: [1, 5], at: "09:00" },
        expectedSummary: "每周一、周五 09:00",
        expectedCount: 3,
      },
      {
        label: "monthly",
        when: { repeat: "monthly", day: 15, at: "10:30" },
        expectedSummary: "每月 15 日 10:30",
        expectedCount: 3,
      },
      {
        label: "hourly",
        when: { repeat: "hourly", at: "30" },
        expectedSummary: "每小时第 30 分",
        expectedCount: 3,
      },
      {
        label: "every_minutes",
        when: { repeat: "every_minutes", every: 15 },
        expectedSummary: "每 15 分钟",
        expectedCount: 3,
      },
      {
        label: "cron",
        when: { repeat: "cron", cron: "0 */3 * * *" },
        expectedSummary: "每 3 小时（第 0 分）",
        expectedCount: 3,
      },
    ];

    for (const tc of cases) {
      const res = await app.request("/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ when: tc.when, timezone: "Asia/Shanghai" }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { preview: SchedulePreview };
      expect(json.preview.summary).toBe(tc.expectedSummary);
      expect(json.preview.timezone).toBe("Asia/Shanghai");
      expect(json.preview.nextRuns.length).toBe(tc.expectedCount);
      for (let i = 1; i < json.preview.nextRuns.length; i += 1) {
        const prev = Date.parse(json.preview.nextRuns[i - 1] ?? "");
        const curr = Date.parse(json.preview.nextRuns[i] ?? "");
        expect(curr).toBeGreaterThan(prev);
      }
    }
  });

  test("POST /preview returns HTTP 400 with Chinese error for invalid cron and sub-15-min intervals", async () => {
    const { app } = makeApp();

    const invalidCases = [
      { repeat: "cron", cron: "not a cron" },
      { repeat: "cron", cron: "*/5 * * * *" },
      { repeat: "every_minutes", every: 5 },
      { repeat: "every_minutes", every: 25 },
      { repeat: "weekly", days: [], at: "09:00" },
      { repeat: "once", at: "2026-12-09 09:00" },
    ];

    for (const when of invalidCases) {
      const res = await app.request("/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ when, timezone: "Asia/Shanghai" }),
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error?: string };
      expect(typeof json.error).toBe("string");
      expect((json.error ?? "").length).toBeGreaterThan(0);
      // Verify Chinese error copy
      expect(/[\u4e00-\u9fff]/.test(json.error ?? "")).toBe(true);
    }
  });

  test("POST / creates active and paused schedules with automatic thread resolution and returns 201", async () => {
    const { app, schedules, resolvedCalls } = makeApp();
    await schedules.ensure();

    // Active schedule with omitted threadId → auto-resolves thread
    const activeRes = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot-dev",
        title: "每周项目进度汇总",
        instruction: "整理本周未完成任务并发送简报",
        when: { repeat: "weekly", days: [1, 5], at: "09:00" },
        timezone: "Asia/Shanghai",
      }),
    });
    expect(activeRes.status).toBe(201);
    const activeJson = (await activeRes.json()) as { schedule: ScheduleView };
    expect(activeJson.schedule.title).toBe("每周项目进度汇总");
    expect(activeJson.schedule.agentId).toBe("bot-dev");
    expect(activeJson.schedule.threadId).toBe("th-auto-bot-dev");
    expect(activeJson.schedule.status).toBe("active");
    expect(activeJson.schedule.cron).toBe("0 9 * * 1,5");
    expect(activeJson.schedule.nextRunAt).toBeTruthy();
    expect(resolvedCalls).toEqual([{ owner: "u-owner", agentId: "bot-dev" }]);

    // Paused schedule with explicit threadId
    const pausedRes = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot-default",
        threadId: "th-explicit-1",
        title: "暂停的月度盘点",
        instruction: "导出本月账单",
        when: { repeat: "monthly", day: 1, at: "10:00" },
        paused: true,
      }),
    });
    expect(pausedRes.status).toBe(201);
    const pausedJson = (await pausedRes.json()) as { schedule: ScheduleView };
    expect(pausedJson.schedule.status).toBe("paused");
    expect(pausedJson.schedule.nextRunAt).toBeNull();
    expect(pausedJson.schedule.threadId).toBe("th-explicit-1");
    expect(pausedJson.schedule.cron).toBe("0 10 1 * *");

    // Unavailable bot is rejected with 400
    const badBotRes = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot-missing",
        title: "无效机器人",
        instruction: "测试",
        when: { repeat: "daily", at: "09:00" },
      }),
    });
    expect(badBotRes.status).toBe(400);
  });
});
