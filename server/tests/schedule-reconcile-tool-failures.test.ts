import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createSchedules,
  toolFailureMessagesFromTurnMessages,
} from "../src/schedules/service";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const SILENT = "⟦chisabot:silent⟧";

describe("schedule reconcile path tool-failure and silent parity", () => {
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

  test("derives failures from durable messages like the live runner", () => {
    expect(
      toolFailureMessagesFromTurnMessages([
        {
          id: "a",
          role: "assistant",
          toolCalls: [{ id: "call-1", type: "function", function: { name: "x", arguments: "{}" } }],
        },
        { id: "t", role: "tool", toolCallId: "call-1", content: "Error: permission denied" },
        { id: "r", role: "assistant", content: SILENT },
      ]),
    ).toEqual(["Error: permission denied"]);
    expect(
      toolFailureMessagesFromTurnMessages([
        { id: "a", role: "assistant", content: "好的" },
      ]),
    ).toEqual([]);
    const incomplete = toolFailureMessagesFromTurnMessages([
      {
        id: "a",
        role: "assistant",
        toolCalls: [{ id: "call-2", type: "function", function: { name: "x", arguments: "{}" } }],
      },
    ]);
    expect(incomplete.some((m) => m.includes("计划没有执行完"))).toBe(true);
  });

  test("recovery records tool-failure + pure silent as failed, not silent success", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const sql = handle.db.$client;
    const service = createSchedules(handle.db, {
      runTurn: async () => ({ replyText: "unused" }),
      botAvailable: async () => true,
      resolveThread: async (_owner, agentId) => ({
        agentId: agentId || "bot-sched",
        threadId: "th-unused",
      }),
    });
    await service.ensure();

    await sql.unsafe(
      `INSERT INTO chisabot_schedules (id, owner_user_id, agent_id, thread_id, title, instruction, kind, cron, timezone, status, next_run_at) VALUES
       ('sch-bad-silent', 'u-rec', 'bot-sched', 'th-bad-silent', '失败巡检', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-good-silent', 'u-rec', 'bot-sched', 'th-good-silent', '干净巡检', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-incomplete', 'u-rec', 'bot-sched', 'th-incomplete', '未完成巡检', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_schedule_runs (id, schedule_id, owner_user_id, scheduled_for, status, manual) VALUES
       ('sr-bad-silent', 'sch-bad-silent', 'u-rec', now(), 'running', false),
       ('sr-good-silent', 'sch-good-silent', 'u-rec', now(), 'running', false),
       ('sr-incomplete', 'sch-incomplete', 'u-rec', now(), 'running', false)`,
    );

    const badThreadMessages = [
      {
        id: "bad-a",
        role: "assistant",
        toolCalls: [
          { id: "call-1", type: "function", function: { name: "device_shell", arguments: "{}" } },
        ],
      },
      { id: "bad-t", role: "tool", toolCallId: "call-1", content: "Error: permission denied" },
      { id: "bad-r", role: "assistant", content: SILENT },
    ];
    const goodThreadMessages = [
      { id: "good-r", role: "assistant", content: SILENT },
    ];
    const incompleteThreadMessages = [
      {
        id: "inc-a",
        role: "assistant",
        toolCalls: [
          { id: "call-2", type: "function", function: { name: "device_shell", arguments: "{}" } },
        ],
      },
      { id: "inc-r", role: "assistant", content: "巡检完成，没有异常。" },
    ];
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages) VALUES
       ('th-bad-silent', 'u-rec', 'bot-sched', $1::jsonb),
       ('th-good-silent', 'u-rec', 'bot-sched', $2::jsonb),
       ('th-incomplete', 'u-rec', 'bot-sched', $3::jsonb)`,
      [
        JSON.stringify(badThreadMessages),
        JSON.stringify(goodThreadMessages),
        JSON.stringify(incompleteThreadMessages),
      ],
    );
    const dshInput = (runId: string) =>
      JSON.stringify({
        forwardedProps: { chisabotSchedule: { runId } },
        messages: [],
      });
    await sql.unsafe(
      `INSERT INTO chisabot_dsh_runs (thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision, generation, baseline, input, status) VALUES
       ('th-bad-silent', 'dr-bad-silent', 'u-rec', 'bot-sched', 's-bad', 1, 'g-1', 0, $1::jsonb, 'settled'),
       ('th-good-silent', 'dr-good-silent', 'u-rec', 'bot-sched', 's-good', 1, 'g-1', 0, $2::jsonb, 'settled'),
       ('th-incomplete', 'dr-incomplete', 'u-rec', 'bot-sched', 's-inc', 1, 'g-1', 0, $3::jsonb, 'settled')`,
      [
        dshInput("sr-bad-silent"),
        dshInput("sr-good-silent"),
        dshInput("sr-incomplete"),
      ],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES
       ('th-bad-silent', 'dr-bad-silent', 'finished'),
       ('th-good-silent', 'dr-good-silent', 'finished'),
       ('th-incomplete', 'dr-incomplete', 'finished')`,
    );
    const snapshotEvent = (type: string, messages: { id: string }[]) =>
      JSON.stringify({ type, messages });
    await sql.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event) VALUES
       ('th-bad-silent', 'dr-bad-silent', 3001, $1::jsonb),
       ('th-bad-silent', 'dr-bad-silent', 3002, '{"type":"RUN_FINISHED"}'::jsonb),
       ('th-good-silent', 'dr-good-silent', 3003, $2::jsonb),
       ('th-good-silent', 'dr-good-silent', 3004, '{"type":"RUN_FINISHED"}'::jsonb),
       ('th-incomplete', 'dr-incomplete', 3005, $3::jsonb),
       ('th-incomplete', 'dr-incomplete', 3006, '{"type":"RUN_FINISHED"}'::jsonb)`,
      [
        snapshotEvent("MESSAGES_SNAPSHOT", badThreadMessages),
        snapshotEvent("MESSAGES_SNAPSHOT", goodThreadMessages),
        snapshotEvent("MESSAGES_SNAPSHOT", incompleteThreadMessages),
      ],
    );

    await service.sweep();

    const rows = await sql.unsafe<
      { id: string; status: string; result: string | null }[]
    >(
      `SELECT id, status, result FROM chisabot_schedule_runs
       WHERE id IN ('sr-bad-silent','sr-good-silent','sr-incomplete') ORDER BY id`,
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId["sr-bad-silent"]?.status).toBe("failed");
    expect(byId["sr-bad-silent"]?.result).toBe("巡检未完成：本次有工具执行失败。");
    expect(byId["sr-good-silent"]?.status).toBe("ok");
    expect(byId["sr-good-silent"]?.result).toBe("巡检完成：暂无需要打扰用户的事项");
    expect(byId["sr-incomplete"]?.status).toBe("failed");
  });
});
