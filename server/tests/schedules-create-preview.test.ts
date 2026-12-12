import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import type {
  ScheduleEvent,
  SchedulePreview,
  ScheduleView,
} from "../../shared/schedules";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import {
  createSchedules,
  isTransientScheduleError,
  ScheduleError,
} from "../src/schedules/service";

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

    // Schedule with conditionPrompt, conditionMode, and cooldownMs is persisted on POST /
    const condRes = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "bot-dev",
        title: "超期任务告警",
        instruction: "整理并汇报超期任务",
        when: { repeat: "weekly", days: [1, 5], at: "09:00" },
        timezone: "America/New_York",
        conditionPrompt: "存在超期未完成任务时才发送",
        conditionMode: "each_time_met",
        cooldownMs: 3_600_000,
      }),
    });
    expect(condRes.status).toBe(201);
    const condJson = (await condRes.json()) as { schedule: ScheduleView };
    expect(condJson.schedule.timezone).toBe("America/New_York");
    expect(condJson.schedule.conditionPrompt).toBe("存在超期未完成任务时才发送");
    expect(condJson.schedule.conditionMode).toBe("each_time_met");
    expect(condJson.schedule.cooldownMs).toBe(3_600_000);
  });

  test("isTransientScheduleError classifies transient vs non-transient errors", () => {
    expect(isTransientScheduleError(new Error("fetch failed: ECONNRESET"))).toBe(
      true,
    );
    expect(isTransientScheduleError(new Error("HTTP 503 Service Unavailable"))).toBe(
      true,
    );
    expect(
      isTransientScheduleError(
        Object.assign(new Error("Too Many Requests"), { status: 429 }),
      ),
    ).toBe(true);
    expect(
      isTransientScheduleError(
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      ),
    ).toBe(true);

    expect(isTransientScheduleError(new ScheduleError("参数不对"))).toBe(false);
    expect(
      isTransientScheduleError(
        Object.assign(new Error("Forbidden"), { status: 403 }),
      ),
    ).toBe(false);
    expect(
      isTransientScheduleError(new Error("Permission denied for tool call")),
    ).toBe(false);
    expect(
      isTransientScheduleError(new Error("Invalid instruction payload")),
    ).toBe(false);
  });

  test("fire() retries transient errors with bounded backoff and fast-fails non-transient errors", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");

    let transientCalls = 0;
    const retryService = createSchedules(handle.db, {
      now: () => fixedNow,
      transientRetryDelaysMs: [1, 2, 4],
      runTurn: async () => ({ replyText: "ok" }),
      runImTurn: async () => {
        transientCalls += 1;
        if (transientCalls <= 2) {
          throw new Error("503 Service Unavailable");
        }
        return { replyText: "重试后成功" };
      },
    });
    await retryService.ensure();

    const transientSch = await retryService.create({
      owner: "u-owner",
      agentId: "bot-default",
      threadId: "th-retry-1",
      imConnectionId: "im-conn-retry",
      title: "瞬态重试测试",
      instruction: "检查服务状态",
      when: { repeat: "daily", at: "09:00" },
    });
    await retryService.runNow("u-owner", transientSch.id);

    // Wait for async fire() to complete
    let settled: ScheduleView | null = null;
    for (let i = 0; i < 40; i += 1) {
      const current = await retryService.get("u-owner", transientSch.id);
      if (!current.running && current.lastStatus !== "running" && current.lastStatus !== null) {
        settled = current;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(transientCalls).toBe(3);
    expect(settled?.lastStatus).toBe("ok");
    expect(settled?.lastResult).toBe("重试后成功");

    // Non-transient error fails immediately without retries
    let permCalls = 0;
    const fastFailService = createSchedules(handle.db, {
      now: () => fixedNow,
      transientRetryDelaysMs: [1, 2, 4],
      runTurn: async () => ({ replyText: "ok" }),
      runImTurn: async () => {
        permCalls += 1;
        throw Object.assign(new Error("Permission denied"), { status: 403 });
      },
    });
    const permSch = await fastFailService.create({
      owner: "u-owner",
      agentId: "bot-default",
      threadId: "th-perm-1",
      imConnectionId: "im-conn-perm",
      title: "权限拒绝快速失败",
      instruction: "执行受限操作",
      when: { repeat: "daily", at: "09:00" },
    });
    await fastFailService.runNow("u-owner", permSch.id);

    let permSettled: ScheduleView | null = null;
    for (let i = 0; i < 40; i += 1) {
      const current = await fastFailService.get("u-owner", permSch.id);
      if (!current.running && current.lastStatus !== "running" && current.lastStatus !== null) {
        permSettled = current;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(permCalls).toBe(1);
    expect(permSettled?.lastStatus).toBe("failed");
  });

  test("auto-pause after 3 consecutive failures pushes IM alert, tolerates IM outage, and sets autoPaused on events()", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");

    const imPushes: Array<{ threadId: string; text: string; deliveryId?: string }> = [];
    const imService = createSchedules(handle.db, {
      now: () => fixedNow,
      transientRetryDelaysMs: [1, 2, 4],
      runTurn: async () => {
        throw new Error("Permission denied");
      },
      runImTurn: async () => {
        throw new Error("Permission denied");
      },
      pushToIm: async (threadId, text, options) => {
        imPushes.push({
          threadId,
          text,
          deliveryId: options?.deliveryId,
        });
      },
    });
    await imService.ensure();

    const imSch = await imService.create({
      owner: "u-owner",
      agentId: "bot-default",
      threadId: "th-im-autopause",
      imConnectionId: "im-conn-1",
      title: "IM 巡检任务",
      instruction: "汇报指标",
      when: { repeat: "daily", at: "09:00" },
    });

    const beforeEvents = new Date(Date.now() - 5_000);
    for (let runIdx = 0; runIdx < 3; runIdx += 1) {
      await imService.runNow("u-owner", imSch.id);
      for (let i = 0; i < 40; i += 1) {
        const cur = await imService.get("u-owner", imSch.id);
        if (!cur.running && (cur.recentRuns?.length ?? 0) >= runIdx + 1 && cur.recentRuns?.[0]?.status === "failed") {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    const pausedView = await imService.get("u-owner", imSch.id);
    expect(pausedView.status).toBe("paused");
    expect(pausedView.nextRunAt).toBeNull();
    expect(imPushes.length).toBe(1);
    expect(imPushes[0]?.threadId).toBe("th-im-autopause");
    expect(imPushes[0]?.text).toContain("IM 巡检任务");
    expect(imPushes[0]?.text).toContain("自动暂停");
    expect(imPushes[0]?.deliveryId).toContain("schedule-autopause:");

    const evs: ScheduleEvent[] = await imService.events("u-owner", beforeEvents);
    const matching = evs.filter((e) => e.scheduleId === imSch.id);
    expect(matching.some((e) => e.autoPaused === true)).toBe(true);

    // IM outage during auto-pause alert must not leave the run stuck in running
    const failingImService = createSchedules(handle.db, {
      now: () => fixedNow,
      transientRetryDelaysMs: [1, 2, 4],
      runTurn: async () => {
        throw new Error("Permission denied");
      },
      runImTurn: async () => {
        throw new Error("Permission denied");
      },
      pushToIm: async () => {
        throw new Error("IM gateway down");
      },
    });
    const outageSch = await failingImService.create({
      owner: "u-owner",
      agentId: "bot-default",
      threadId: "th-im-outage",
      imConnectionId: "im-conn-2",
      title: "IM 故障兜底任务",
      instruction: "汇报指标",
      when: { repeat: "daily", at: "09:00" },
    });
    for (let runIdx = 0; runIdx < 3; runIdx += 1) {
      await failingImService.runNow("u-owner", outageSch.id);
      for (let i = 0; i < 40; i += 1) {
        const cur = await failingImService.get("u-owner", outageSch.id);
        if (!cur.running && (cur.recentRuns?.length ?? 0) >= runIdx + 1 && cur.recentRuns?.[0]?.status === "failed") {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const outageView = await failingImService.get("u-owner", outageSch.id);
    expect(outageView.status).toBe("paused");
    expect(outageView.running).toBe(false);
    expect(outageView.lastStatus).toBe("failed");
  });
});
