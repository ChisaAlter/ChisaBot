import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import { createActivityStore } from "../src/activity/activity";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createBotLifecycleRoutes } from "../src/agents/lifecycle-routes";
import { WAKE_UP_KIND } from "../src/agents/wake-up";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import type { Database } from "../src/db/client";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { responsibilityRuns, workItems } from "../src/db/schema";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const OWNER: AuthenticatedActor = {
  id: "user-marker",
  email: "marker@example.com",
  name: "Marker",
  role: "admin",
  image: null,
};
const AGENT = "agent-marker";

describe("sidebar Bot error marker source", () => {
  let handle: PgliteDatabaseHandle;
  let db: Database;
  let activity: ReturnType<typeof createActivityStore>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    db = handle.db;
    activity = createActivityStore(db);
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`,
      [OWNER.id, OWNER.email, OWNER.name],
    );
    await db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ($1, $2, 'built_in', $3::jsonb)`,
      [AGENT, "Marker Bot", JSON.stringify({})],
    );
    await db.$client.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_schedules (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        title text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chisabot_schedule_runs (
        id text PRIMARY KEY,
        schedule_id text NOT NULL,
        owner_user_id text NOT NULL,
        started_at timestamptz NOT NULL,
        finished_at timestamptz,
        status text NOT NULL
      );
    `);
    await db.$client.unsafe(
      `INSERT INTO chisabot_schedules (id, owner_user_id, agent_id, title)
       VALUES ('sched-marker', $1, $2, '定时的巡检')`,
      [OWNER.id, AGENT],
    );
  }, 30_000);

  afterAll(async () => {
    if (handle) await handle.close();
  });

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_schedule_runs",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM responsibility_runs",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM responsibility_events",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM responsibilities",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
    );
  });

  async function errorAt(agentId = AGENT): Promise<string | null> {
    const rows = await activity.attention(OWNER.id);
    return rows.find((row) => row.agentId === agentId)?.errorAt ?? null;
  }

  async function scheduleRun(
    id: string,
    status: string,
    startedAt: string,
    finishedAt: string | null,
  ) {
    await db.$client.unsafe(
      `INSERT INTO chisabot_schedule_runs
         (id, schedule_id, owner_user_id, started_at, finished_at, status)
       VALUES ($1, 'sched-marker', $2, $3, $4, $5)`,
      [id, OWNER.id, startedAt, finishedAt, status],
    );
  }

  test("a failed schedule run surfaces as the Bot error", async () => {
    await scheduleRun(
      "run-failed",
      "failed",
      "2026-12-01T10:00:00.000Z",
      "2026-12-01T10:05:00.000Z",
    );
    expect(await errorAt()).toBe("2026-12-01T10:05:00.000Z");
  });

  test("a later successful run clears the error", async () => {
    await scheduleRun(
      "run-failed",
      "failed",
      "2026-12-01T10:00:00.000Z",
      "2026-12-01T10:05:00.000Z",
    );
    expect(await errorAt()).toBe("2026-12-01T10:05:00.000Z");
    await scheduleRun(
      "run-recovered",
      "ok",
      "2026-12-01T11:00:00.000Z",
      "2026-12-01T11:04:00.000Z",
    );
    expect(await errorAt()).toBeNull();
  });

  test("a new failure after a success turns the error back on", async () => {
    await scheduleRun(
      "run-ok",
      "ok",
      "2026-12-01T10:00:00.000Z",
      "2026-12-01T10:04:00.000Z",
    );
    await scheduleRun(
      "run-failed-later",
      "failed",
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T12:06:00.000Z",
    );
    expect(await errorAt()).toBe("2026-12-01T12:06:00.000Z");
  });

  test("a run stuck in running past the stale deadline is an error", async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    await scheduleRun("run-stuck", "running", startedAt.toISOString(), null);
    expect(await errorAt()).toBe(startedAt.toISOString());
  });

  test("a failed responsibility run is an error only until a later success", async () => {
    await db.$client.unsafe(
      `INSERT INTO responsibilities
         (id, owner_user_id, agent_id, channel_id, thread_id, title, instruction, success_criteria)
       VALUES ('resp-marker', $1, $2, 'channel-marker', 'thread-marker', '跟进', '跟进', '完成')`,
      [OWNER.id, AGENT],
    );
    await db.$client.unsafe(
      `INSERT INTO responsibility_events
         (id, owner_user_id, source, external_id, type, payload)
       VALUES ('evt-marker', $1, 'manual', 'external-marker', 'message', '{}'::jsonb)`,
      [OWNER.id],
    );
    await db.insert(responsibilityRuns).values({
      id: "rr-failed",
      responsibilityId: "resp-marker",
      eventId: "evt-marker",
      status: "failed",
      startedAt: new Date("2026-12-02T09:00:00.000Z"),
      finishedAt: new Date("2026-12-02T09:03:00.000Z"),
    });
    expect(await errorAt()).toBe("2026-12-02T09:03:00.000Z");
    await db.$client.unsafe(
      `INSERT INTO responsibility_events
         (id, owner_user_id, source, external_id, type, payload)
       VALUES ('evt-marker-2', $1, 'manual', 'external-marker-2', 'message', '{}'::jsonb)`,
      [OWNER.id],
    );
    await db.insert(responsibilityRuns).values({
      id: "rr-succeeded",
      responsibilityId: "resp-marker",
      eventId: "evt-marker-2",
      status: "succeeded",
      startedAt: new Date("2026-12-02T10:00:00.000Z"),
      finishedAt: new Date("2026-12-02T10:02:00.000Z"),
    });
    expect(await errorAt()).toBeNull();
  });

  test("a failed follow-up surfaces as an error", async () => {
    await db.insert(workItems).values({
      kind: WAKE_UP_KIND,
      key: "wakeup-marker",
      runAt: new Date("2026-12-03T08:00:00.000Z"),
      finishedAt: new Date("2026-12-03T08:06:00.000Z"),
      payload: {
        ownerUserId: OWNER.id,
        agentId: AGENT,
        reason: "提醒我复盘",
        dueAt: "2026-12-03T08:00:00.000Z",
        scheduledAt: "2026-12-03T07:00:00.000Z",
        outcome: {
          status: "failed",
          at: "2026-12-03T08:06:00.000Z",
        },
      },
    });
    expect(await errorAt()).toBe("2026-12-03T08:06:00.000Z");
  });

  test("a stuck handoff keeps its own yellow-input count rather than becoming an error", async () => {
    await db.insert(workItems).values({
      kind: HANDOFF_KIND,
      key: "handoff-marker",
      runAt: new Date("2026-12-03T08:00:00.000Z"),
      attempts: 99,
      payload: {
        actorId: OWNER.id,
        fromBotId: AGENT,
        toBotId: "other-bot",
      },
    });
    const row = (await activity.attention(OWNER.id)).find(
      (found) => found.agentId === AGENT,
    );
    expect(row?.handoffs).toBe(1);
    expect(row?.errorAt ?? null).toBeNull();
  });

  test("the attention route carries the error to the sidebar and only reachable Bots", async () => {
    await scheduleRun(
      "run-route",
      "failed",
      "2026-12-04T10:00:00.000Z",
      "2026-12-04T10:05:00.000Z",
    );
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", OWNER);
      await next();
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/bots",
      createBotLifecycleRoutes(
        {
          lifecycle: {
            pausedFor: async () => [],
            notifyFor: async () => ({}),
          } as never,
          reset: {} as never,
          activity,
          wakeUps: {} as never,
          profiles: {
            get: async (_actor, id) =>
              id === AGENT
                ? ({ id: AGENT, name: "Marker Bot" } as never)
                : null,
          },
        },
        requireUser,
      ),
    );
    const response = await app.request("/api/bots/attention");
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      bots: { agentId: string; errorAt: string | null }[];
    };
    expect(payload.bots).toContainEqual(
      expect.objectContaining({
        agentId: AGENT,
        errorAt: "2026-12-04T10:05:00.000Z",
      }),
    );
  });
});
