import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getProviderCoreStopBridge,
  retireOtherEngineSessions,
  stopRetiredDshSession,
} from "../src/agents/core-engine-service";
import { createAgentCoreStore } from "../src/agents/core-store";
import { ProviderCoreRuntimeAgent } from "../src/agents/provider-core-runtime";
import { createDshRunJournal } from "../src/conversations/run-journal";
import type { Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);
const OWNER = "user-provider-switch";
const BOT = "bot-provider-switch";
const THREAD = "thread-provider-switch";

describe("provider/core switch truly stops the old session", () => {
  let tempRoot: string;
  let handle: PgliteDatabaseHandle;
  let db: Database;
  let coreStore: ReturnType<typeof createAgentCoreStore>;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-provider-switch-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    coreStore = createAgentCoreStore({ database: db, bootDefaultCore: "dsh" });
    await coreStore.ensure();
    await createDshRunJournal(db).ensure();
  });

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping private PGlite tables between cases */ DELETE FROM chisabot_local_agent_tasks",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping private PGlite tables between cases */ DELETE FROM chisabot_thread_core_sessions",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping private PGlite tables between cases */ DELETE FROM chisabot_dsh_runs",
    );
  });

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function insertCoreTask(input: {
    id: string;
    parentRunId: string;
    status?: string;
  }) {
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_agent_tasks (
         id, owner_user_id, device_id, agent_id, agent, title, task,
         profile, isolation, status, execution_role, parent_run_id, thread_id
       ) VALUES ($1,$2,'device-1',$3,'codex','title','task','workspace','none',$4,'core',$5,$6)`,
      [
        input.id,
        OWNER,
        BOT,
        input.status ?? "running",
        input.parentRunId,
        THREAD,
      ],
    );
  }

  async function insertSession(input: {
    target: string;
    externalSessionId: string | null;
    status?: string;
  }) {
    await db.$client.unsafe(
      `INSERT INTO chisabot_thread_core_sessions (
         thread_id, owner_user_id, bot_id, canonical_target, external_session_id,
         canonical_prefix_sha256, config_fingerprint, status
       ) VALUES ($1,$2,$3,$4,$5,'sha','cfg',$6)`,
      [
        THREAD,
        OWNER,
        BOT,
        input.target,
        input.externalSessionId,
        input.status ?? "ready",
      ],
    );
  }

  test("switching to a new provider stops the old provider task and old DSH session before invalidating", async () => {
    await insertCoreTask({ id: "task-old", parentRunId: "run-old" });
    await insertCoreTask({ id: "task-current", parentRunId: "run-new" });
    await insertSession({
      target: "native:dsh",
      externalSessionId: "dsh-session-old",
    });
    await insertSession({
      target: "instance:old",
      externalSessionId: "provider-session-old",
    });
    await insertSession({
      target: "instance:new",
      externalSessionId: "provider-session-new",
    });
    await db.$client.unsafe(
      `INSERT INTO chisabot_dsh_runs (
         thread_id, run_id, owner_user_id, bot_id, session_id,
         binding_revision, generation, baseline, input, status
       ) VALUES ($1,'run-dsh-old',$2,$3,'dsh-session-old',1,'gen-1',0,'{}'::jsonb,'settled')`,
      [THREAD, OWNER, BOT],
    );

    let oldProviderWorking = true;
    let oldDshWorking = true;
    const stoppedTasks: string[] = [];
    const stoppedDsh: { sessionId: string; runId: string }[] = [];
    const bridge = {
      stopAttempt: async (input: { taskId: string }) => {
        stoppedTasks.push(input.taskId);
        oldProviderWorking = false;
        await db.$client.unsafe(
          "UPDATE chisabot_local_agent_tasks SET status='cancelled', finished_at=now() WHERE id=$1",
          [input.taskId],
        );
        return {
          confirmed: true,
          unknownRemoteState: false,
          status: "cancelled",
        };
      },
    };

    const result = await retireOtherEngineSessions({
      runInTx: coreStore.runInTx,
      ownerUserId: OWNER,
      botId: BOT,
      threadId: THREAD,
      keepCanonicalTarget: "instance:new",
      keepRunId: "run-new",
      localAgents: bridge,
      stopDshSession: async (input) => {
        stoppedDsh.push({ sessionId: input.sessionId, runId: input.runId });
        oldDshWorking = false;
        return { stopped: true };
      },
      reason: "switch to new provider",
    });

    expect(stoppedTasks).toEqual(["task-old"]);
    expect(stoppedDsh).toEqual([
      { sessionId: "dsh-session-old", runId: "run-dsh-old" },
    ]);
    expect(result.stoppedProviderTasks).toBe(1);
    expect(result.stoppedDshSessions).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.invalidatedSessions).toBe(2);
    // The old sessions are no longer doing work, not merely marked inactive.
    expect(oldProviderWorking).toBe(false);
    expect(oldDshWorking).toBe(false);

    const sessions = await db.$client.unsafe<
      { canonical_target: string; status: string }[]
    >(
      "SELECT canonical_target, status FROM chisabot_thread_core_sessions WHERE thread_id=$1 ORDER BY canonical_target",
      [THREAD],
    );
    expect(
      Object.fromEntries(
        sessions.map((row: { canonical_target: string; status: string }) => [
          row.canonical_target,
          row.status,
        ]),
      ),
    ).toEqual({
      "instance:new": "ready",
      "instance:old": "invalidated",
      "native:dsh": "invalidated",
    });
    const currentTask = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_agent_tasks WHERE id='task-current'",
    );
    expect(currentTask[0]?.status).toBe("running");

    // Repeating the switch is idempotent: nothing active remains to stop.
    const second = await retireOtherEngineSessions({
      runInTx: coreStore.runInTx,
      ownerUserId: OWNER,
      botId: BOT,
      threadId: THREAD,
      keepCanonicalTarget: "instance:new",
      keepRunId: "run-new",
      localAgents: bridge,
      stopDshSession: async () => ({ stopped: true }),
    });
    expect(second.stoppedProviderTasks).toBe(0);
    expect(second.stoppedDshSessions).toBe(0);
    expect(second.invalidatedSessions).toBe(0);
  });

  test("stopRetiredDshSession sends stop with the owning run and releases the host handle", async () => {
    const calls: { sessionId?: string; runId?: string }[] = [];
    const result = await stopRetiredDshSession({
      ownerUserId: OWNER,
      sessionId: "dsh-session-1",
      runId: "run-1",
      acquireHost: async () =>
        ({
          client: {} as never,
          endpoint: "http://dsh.local",
          health: {} as never,
        }) as never,
      stop: async (input) => {
        calls.push({ sessionId: input.sessionId, runId: input.runId });
        return true;
      },
      release: async () => ({ released: true }),
    });
    expect(result).toEqual({ stopped: true, released: true });
    expect(calls).toEqual([{ sessionId: "dsh-session-1", runId: "run-1" }]);
  });

  test("stopRetiredDshSession reports failure instead of pretending the old session stopped", async () => {
    const result = await stopRetiredDshSession({
      ownerUserId: OWNER,
      sessionId: "dsh-session-2",
      runId: "run-2",
      acquireHost: async () => {
        throw new Error("host unreachable");
      },
      stop: async () => true,
      release: async () => ({ released: true }),
    });
    expect(result.stopped).toBe(false);
    expect(result.released).toBe(false);
    expect(result.error).toContain("host unreachable");
  });

  test("ProviderCoreRuntimeAgent registers its stop bridge for core switches", () => {
    const localAgents = {
      dispatchCoreAttempt: async () => {
        throw new Error("unused");
      },
      stopAttempt: async () => ({
        confirmed: true,
        unknownRemoteState: false,
        status: "cancelled",
      }),
      subscribeTaskEvents: () => () => {},
    };
    new ProviderCoreRuntimeAgent({
      botId: BOT,
      botName: "Bot",
      ownerUserId: OWNER,
      instance: { id: "instance-1", name: "Codex", driver: "codex" },
      workspaceRoot: null,
      profileOverride: null,
      configFingerprint: "cfg",
      pinnedRun: {
        runId: "run-1",
        threadId: THREAD,
        ownerUserId: OWNER,
        botId: BOT,
        canonicalTarget: "instance:instance-1",
        instanceId: "instance-1",
        configFingerprint: "cfg",
        configSnapshot: null,
        attempt: 1,
        state: "admitted",
        taskId: null,
        failureCode: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      systemPrompt: "system",
      coreStore,
      coreSessionLedger: {} as never,
      localAgents,
    } as never);
    expect(getProviderCoreStopBridge(OWNER)).toBe(localAgents);
  });
});
