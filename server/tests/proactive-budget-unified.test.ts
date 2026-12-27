import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROACTIVE_BUDGET_POLICY,
  evaluateWakeUpBudget,
} from "../../shared/task-center-proactive";
import { createWakeUpStore } from "../src/agents/wake-up";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createProactiveBudgetLedger } from "../src/task-center/proactive-budget";
import { createTaskCenterProactiveGate } from "../src/task-center/proactive-gate";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

const OWNER = "user-owner";
const BOT = "bot-a";
const OTHER_BOT = "bot-b";

function wipe(db: Database) {
  return db.$client.unsafe(
    "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
  );
}

describe("proactive budget: wake-up and task-center share one ledger (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;
  let gate: ReturnType<typeof createTaskCenterProactiveGate>;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-proactive-budget-"));
    const dbDir = join(tempRoot, "pg");
    handle = await createPgliteDatabase(
      `pglite://${dbDir.replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    gate = createTaskCenterProactiveGate(db);
    await gate.ensure();
  });

  beforeEach(async () => {
    await wipe(db);
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_task_center_budget_policies",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_task_center_budget_usage",
    );
  });

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("default policy carries the old wake-up caps so behavior is unchanged", () => {
    expect(DEFAULT_PROACTIVE_BUDGET_POLICY.maxWakeUpsPerDay).toBe(20);
    expect(DEFAULT_PROACTIVE_BUDGET_POLICY.maxWakeUpsPending).toBe(5);
    expect(evaluateWakeUpBudget(DEFAULT_PROACTIVE_BUDGET_POLICY, { pending: 4, today: 0 })).toEqual({
      allowed: true,
    });
    expect(
      evaluateWakeUpBudget(DEFAULT_PROACTIVE_BUDGET_POLICY, { pending: 5, today: 0 }),
    ).toEqual({ allowed: false, reason: "wakeups_pending_exhausted" });
    expect(
      evaluateWakeUpBudget(DEFAULT_PROACTIVE_BUDGET_POLICY, { pending: 0, today: 20 }),
    ).toEqual({ allowed: false, reason: "wakeups_today_exhausted" });
  });

  test("a scheduled follow-up shows up in the task-center budget view and in getBudgetStatus", async () => {
    const store = createWakeUpStore(db);
    const future = new Date(Date.now() + 10 * 60_000);
    await store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "check build", dueAt: future });

    const status = await gate.getBudgetStatus(OWNER);
    expect(status.wakeUps).toEqual({ pending: 1, today: 1 });
    expect(status.remainingWakeUpsPending).toBe(DEFAULT_PROACTIVE_BUDGET_POLICY.maxWakeUpsPending - 1);
    expect(status.remainingWakeUpsToday).toBe(DEFAULT_PROACTIVE_BUDGET_POLICY.maxWakeUpsPerDay - 1);
    expect(status.remainingSurfaced).toBe(DEFAULT_PROACTIVE_BUDGET_POLICY.maxSurfacedPerDay);
  });

  test("the pending cap from the shared policy stops a second wake-up for the same Bot", async () => {
    await gate.setBudgetPolicy(OWNER, { maxWakeUpsPending: 1 });
    const store = createWakeUpStore(db);
    const dueAt = new Date(Date.now() + 10 * 60_000);
    await store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "first", dueAt });
    await expect(
      store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "second", dueAt }),
    ).rejects.toThrow("follow-ups waiting");
    // Another Bot has its own per-Bot pending allowance.
    await expect(
      store.schedule({ ownerUserId: OWNER, agentId: OTHER_BOT, reason: "other bot", dueAt }),
    ).resolves.toMatchObject({ state: "scheduled" });
  });

  test("the daily cap counts rows created today across finished ones too", async () => {
    await gate.setBudgetPolicy(OWNER, { maxWakeUpsPerDay: 1, maxWakeUpsPending: 5 });
    const store = createWakeUpStore(db);
    const dueAt = new Date(Date.now() + 10 * 60_000);
    const first = await store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "a", dueAt });
    // Finish it: pending drops, today does not.
    await db.$client.unsafe("UPDATE work_items SET finished_at = now() WHERE key = $1", [first.id]);
    const status = await gate.getBudgetStatus(OWNER);
    expect(status.wakeUps).toEqual({ pending: 0, today: 1 });
    await expect(
      store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "b", dueAt }),
    ).rejects.toThrow("today");
  });

  test("concurrent schedules cannot both pass the pending cap", async () => {
    await gate.setBudgetPolicy(OWNER, { maxWakeUpsPending: 1 });
    const store = createWakeUpStore(db);
    const dueAt = new Date(Date.now() + 10 * 60_000);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_, index) =>
        store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: `r${index}`, dueAt }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [row] = await db.$client.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM work_items WHERE kind = 'bot.wakeup'",
    );
    expect(row?.count).toBe(1);
  });

  test("rows written before the ledger existed (same payload shape) still count and stay runnable", async () => {
    /*
     * 旧数据兼容：升级前 schedule() 直接 INSERT 的 work_items 行形状不变
     * （kind=bot.wakeup，payload 含 ownerUserId/agentId/reason/dueAt/scheduledAt），
     * 账本只读同一张表，所以老行天然被计入 pending/today，不需要迁移或回填。
     */
    const legacyId = 'wake:["user-owner","bot-a"]:legacy-1';
    await db.$client.unsafe(
      "INSERT INTO work_items(kind,key,run_at,payload,created_at) VALUES('bot.wakeup',$1,now() + interval '5 minutes',$2::text::jsonb, now() - interval '2 minutes')",
      [
        legacyId,
        JSON.stringify({
          ownerUserId: OWNER,
          agentId: BOT,
          reason: "legacy follow-up",
          dueAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          scheduledAt: new Date().toISOString(),
        }),
      ],
    );
    expect(await gate.countWakeUps(OWNER, BOT)).toEqual({ pending: 1, today: 1 });
    const ledger = createProactiveBudgetLedger(db);
    expect(await ledger.getBudgetStatus(OWNER)).toMatchObject({
      wakeUps: { pending: 1, today: 1 },
    });

    // Restart recovery: a fresh store over the same database lists the legacy row.
    const restarted = createWakeUpStore(db);
    const rows = await restarted.list(OWNER, BOT);
    expect(rows.map((r) => r.id)).toContain(legacyId);
    expect(rows[0]?.state).toBe("scheduled");
  });

  test("refused schedules write nothing; the ledger is the only count", async () => {
    await gate.setBudgetPolicy(OWNER, { maxWakeUpsPerDay: 0 });
    const store = createWakeUpStore(db);
    const dueAt = new Date(Date.now() + 10 * 60_000);
    await expect(
      store.schedule({ ownerUserId: OWNER, agentId: BOT, reason: "no", dueAt }),
    ).rejects.toThrow("today");
    const [row] = await db.$client.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM work_items WHERE kind = 'bot.wakeup'",
    );
    expect(row?.count).toBe(0);
  });
});
