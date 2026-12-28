import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TaskCenterSource } from "../../shared/task-center";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createSchedules,
  listScheduleAnomalies,
} from "../src/schedules/service";
import { createTaskCenter } from "../src/task-center/service";
import { createTaskSourceCollectors } from "../src/task-center/sources";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const OWNER = "user-owner";
const OTHER_OWNER = "user-other";

function toPgliteUrl(dirPath: string): string {
  return `pglite://${dirPath.replace(/\\/g, "/")}`;
}

describe("task-center schedule source reads through schedules service", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-tc-schedule-source-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    const schedules = createSchedules(handle.db, {
      runTurn: async () => ({ replyText: "ok" }),
    });
    await schedules.ensure();
    const taskCenter = createTaskCenter(handle.db, {
      collect: async () => [],
      execute: async () => ({ summary: "ok" }),
    });
    await taskCenter.ensure();
  }, 30_000);

  beforeEach(async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    await handle.db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_schedules",
    );
    await handle.db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_task_center_tasks",
    );
  });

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

  function db() {
    if (!handle) throw new Error("PGlite handle unavailable");
    return handle.db;
  }

  async function insertSchedule(input: {
    id: string;
    owner?: string;
    title?: string;
    instruction?: string;
    status: string;
    lastStatus: string | null;
    lastResult?: string | null;
    lastRunAt?: string | null;
    updatedAt: string;
  }) {
    await db().$client.unsafe(
      `INSERT INTO chisabot_schedules
        (id,owner_user_id,agent_id,thread_id,title,instruction,kind,status,last_status,last_result,last_run_at,updated_at)
       VALUES ($1,$2,'bot-a','th-1',$3,$4,'once',$5,$6,$7,$8::timestamptz,$9::timestamptz)`,
      [
        input.id,
        input.owner ?? OWNER,
        input.title ?? `任务 ${input.id}`,
        input.instruction ?? `处理 ${input.id}`,
        input.status,
        input.lastStatus,
        input.lastResult ?? null,
        input.lastRunAt ?? null,
        input.updatedAt,
      ],
    );
  }

  function tasksSource(
    config: Record<string, unknown> = { includeMemory: false, limit: 20 },
  ): TaskCenterSource {
    return {
      id: "src-tasks",
      ownerUserId: OWNER,
      kind: "tasks",
      label: "项目任务与记忆",
      enabled: true,
      intervalMinutes: 60,
      autoStart: false,
      agentId: null,
      executor: "bot",
      workspace: null,
      config,
      nextRunAt: "2026-12-28T00:00:00.000Z",
      lastRunAt: null,
      lastStatus: "idle",
      lastError: null,
      failures: 0,
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };
  }

  function collectors() {
    return createTaskSourceCollectors({
      database: db(),
      personalSources: {
        scanCalendar: async () => [],
        scanEmails: async () => [],
        status: async () => ({ calendar: false, email: null, inboundWebhook: false }),
      } as never,
      github: {
        listOpenItems: async () => [],
        status: "disconnected",
      } as never,
    });
  }

  test("listScheduleAnomalies keeps active/paused + failed/waiting filter and updated_at DESC order", async () => {
    await insertSchedule({
      id: "s-active-failed",
      status: "active",
      lastStatus: "failed",
      lastResult: "boom",
      lastRunAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
    });
    await insertSchedule({
      id: "s-paused-waiting",
      status: "paused",
      lastStatus: "waiting",
      lastResult: "等待确认",
      updatedAt: "2026-12-27T12:00:00.000Z",
    });
    await insertSchedule({
      id: "s-active-ok",
      status: "active",
      lastStatus: "ok",
      updatedAt: "2026-12-27T13:00:00.000Z",
    });
    await insertSchedule({
      id: "s-done-failed",
      status: "done",
      lastStatus: "failed",
      updatedAt: "2026-12-27T14:00:00.000Z",
    });
    await insertSchedule({
      id: "s-cancelled-waiting",
      status: "cancelled",
      lastStatus: "waiting",
      updatedAt: "2026-12-27T15:00:00.000Z",
    });
    await insertSchedule({
      id: "s-active-interrupted",
      status: "active",
      lastStatus: "interrupted",
      updatedAt: "2026-12-27T16:00:00.000Z",
    });
    await insertSchedule({
      id: "s-other-owner",
      owner: OTHER_OWNER,
      status: "active",
      lastStatus: "failed",
      updatedAt: "2026-12-27T17:00:00.000Z",
    });

    const rows = await listScheduleAnomalies(db(), OWNER);
    expect(rows.map((row) => row.id)).toEqual([
      "s-paused-waiting",
      "s-active-failed",
    ]);
    expect(rows[0]).toEqual({
      id: "s-paused-waiting",
      title: "任务 s-paused-waiting",
      instruction: "处理 s-paused-waiting",
      status: "paused",
      last_status: "waiting",
      last_result: "等待确认",
      last_run_at: null,
    });
    const second = rows[1];
    if (!second) throw new Error("expected second anomaly row");
    expect(second.last_run_at).toBeInstanceOf(Date);
    expect((second.last_run_at as Date).toISOString()).toBe(
      "2026-12-27T10:00:00.000Z",
    );
  });

  test("listScheduleAnomalies caps at 100 by default and honors an explicit limit", async () => {
    await db().$client.unsafe(
      `INSERT INTO chisabot_schedules
        (id,owner_user_id,agent_id,thread_id,title,instruction,kind,status,last_status,updated_at)
       SELECT 'bulk-' || lpad(g::text, 3, '0'), $1, 'bot-a', 'th-1', 'Bulk ' || g, 'instr', 'once', 'active', 'failed',
              now() - (g || ' minutes')::interval
       FROM generate_series(1, 105) AS g`,
      [OWNER],
    );

    const capped = await listScheduleAnomalies(db(), OWNER);
    expect(capped).toHaveLength(100);
    expect(capped[0]?.id).toBe("bulk-001");
    expect(capped[99]?.id).toBe("bulk-100");

    const limited = await listScheduleAnomalies(db(), OWNER, 3);
    expect(limited.map((row) => row.id)).toEqual([
      "bulk-001",
      "bulk-002",
      "bulk-003",
    ]);
  });

  test("task-center tasks source emits the same schedule discoveries through the service", async () => {
    await insertSchedule({
      id: "s-failed",
      title: "日报",
      instruction: "汇总日报",
      status: "active",
      lastStatus: "failed",
      lastResult: "模型超时",
      lastRunAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
    });
    await insertSchedule({
      id: "s-waiting",
      title: "周报",
      instruction: "汇总周报",
      status: "paused",
      lastStatus: "waiting",
      lastResult: null,
      updatedAt: "2026-12-27T11:00:00.000Z",
    });
    await insertSchedule({
      id: "s-ok",
      status: "active",
      lastStatus: "ok",
      updatedAt: "2026-12-27T12:00:00.000Z",
    });

    const found = await collectors().collect(OWNER, tasksSource());
    expect(found.map((item) => item.sourceRef)).toEqual([
      "schedule:s-waiting:waiting",
      "schedule:s-failed:2026-12-27T10:00:00.000Z",
    ]);
    expect(found[0]?.title).toBe("处理任务异常：周报");
    expect(found[1]?.title).toBe("处理任务异常：日报");
    expect(found[1]?.description).toContain("汇总日报");
    expect(found[1]?.description).toContain('"last_status":"failed"');
    expect(found[1]?.description).toContain('"last_result":"模型超时"');
    expect(found[1]?.description).toContain(
      '"last_run_at":"2026-12-27T10:00:00.000Z"',
    );
    expect(found[1]?.description).toContain("已暂停的任务只能由用户恢复，不自动重启。");

    const limited = await collectors().collect(
      OWNER,
      tasksSource({ includeMemory: false, limit: 1 }),
    );
    expect(limited.map((item) => item.sourceRef)).toEqual([
      "schedule:s-waiting:waiting",
    ]);
  });
});
