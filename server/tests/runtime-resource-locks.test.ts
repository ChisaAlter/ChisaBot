import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import {
  isAccountSignalKind,
  parseAccountSignalEvent,
  toAccountSignalEvent,
} from "../../shared/channel-signals";
import {
  isQueueHoldReason,
  isTriageAction,
  isTriageCommittedAction,
  isTriageExecutionPhase,
  isTriageOverrideAction,
  isTriageSubIntent,
  isWorkerOriginKind,
} from "../../shared/interaction-protocol";
import {
  DEFAULT_BUSY_SEND_MODE,
  DEFAULT_USER_PREFERENCES,
  isBusySendMode,
  normalizeBusySendMode,
  type UserPreferences,
} from "../../shared/user-preferences";
import type { AppVariables } from "../src/auth/guards";
import {
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
  type MidTurnControlParticipant,
  readMidTurnControl,
} from "../src/conversations/mid-turn-control";
import {
  computerBrowserResourceKey,
  computerFsResourceKey,
  createRuntimeResourceLockRegistry,
  deviceCwdResourceKey,
  deviceGuiResourceKey,
} from "../src/conversations/runtime-resource-locks";
import { createToolOperationStore } from "../src/conversations/tool-operations";
import {
  ensureAllRuntimeTables,
  ensureBusyHandoffTables,
} from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase } from "../src/db/pglite-client";
import { createLocalConversations } from "../src/local-conversations";
import type { UserPreferencesStore } from "../src/user-preferences";
import { userPreferencesRoutes } from "../src/user-preferences-routes";
import { createPgWorkerRepository } from "../src/workers/repository";

describe("RuntimeResourceLockRegistry", () => {
  test("enforces exclusive write lock, re-entrancy for same owner, and conflict inspection", () => {
    const locks = createRuntimeResourceLockRegistry();
    const key = computerBrowserResourceKey("env-1");

    const first = locks.tryAcquireWrite({
      resourceKey: key,
      ownerKind: "main_run",
      ownerId: "run-A",
      threadId: "thread-1",
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    // Re-entrant acquisition by the same owner increments refCount cleanly.
    const reentrant = locks.tryAcquireWrite({
      resourceKey: key,
      ownerKind: "main_run",
      ownerId: "run-A",
      threadId: "thread-1",
    });
    expect(reentrant.acquired).toBe(true);

    // Different owner sees conflict.
    const blocked = locks.tryAcquireWrite({
      resourceKey: key,
      ownerKind: "worker",
      ownerId: "worker-1",
      threadId: "worker-worker-1",
    });
    expect(blocked.acquired).toBe(false);
    if (!blocked.acquired) {
      expect(blocked.conflict.ownerId).toBe("run-A");
    }

    // Conflict check excludes self and reports others.
    expect(locks.checkConflicts([key], "run-A")).toEqual([]);
    expect(locks.checkConflicts([key], "worker-1")).toHaveLength(1);

    // Releasing one re-entrant handle still holds the lock until all are released.
    first.lease.release();
    expect(locks.getHolder(key)?.ownerId).toBe("run-A");
    if (reentrant.acquired) reentrant.lease.release();
    expect(locks.getHolder(key)).toBeNull();
  });

  test("transfers lock ownership atomically without waking waiting contenders", async () => {
    const locks = createRuntimeResourceLockRegistry();
    const cwdKey = deviceCwdResourceKey("dev-1", "/tmp/project/../project");
    expect(cwdKey).toBe(deviceCwdResourceKey("dev-1", "/tmp/project"));

    const initial = locks.tryAcquireWrite({
      resourceKey: cwdKey,
      ownerKind: "main_run",
      ownerId: "run-A",
      threadId: "thread-1",
    });
    expect(initial.acquired).toBe(true);

    let waiterAcquired = false;
    const waiterPromise = locks
      .acquireWriteWait({
        resourceKey: cwdKey,
        ownerKind: "main_run",
        ownerId: "run-B",
        threadId: "thread-1",
        timeoutMs: 2_000,
      })
      .then((res) => {
        waiterAcquired = res.acquired;
        return res;
      });

    // Transfer lock from run-A to demoted worker-A while run-B is waiting.
    const transferred = locks.transferOwner(cwdKey, "run-A", {
      ownerKind: "worker",
      ownerId: "worker-A",
      threadId: "worker-worker-A",
    });
    expect(transferred).not.toBeNull();
    expect(locks.getHolder(cwdKey)?.ownerId).toBe("worker-A");

    // Old lease release is now a no-op because ownership transferred.
    if (initial.acquired) initial.lease.release();
    expect(locks.getHolder(cwdKey)?.ownerId).toBe("worker-A");
    expect(waiterAcquired).toBe(false);

    // Releasing worker-A wakes run-B in FIFO order.
    transferred?.release();
    const resB = await waiterPromise;
    expect(resB.acquired).toBe(true);
    if (resB.acquired) {
      expect(resB.lease.holder.ownerId).toBe("run-B");
      resB.lease.release();
    }
    expect(locks.listActiveLocks()).toEqual([]);
  });

  test("acquireWriteWait respects timeout, AbortSignal, and releaseByOwner", async () => {
    const locks = createRuntimeResourceLockRegistry();
    const fsKey = computerFsResourceKey("env-2");
    const guiKey = deviceGuiResourceKey("dev-2");

    const heldFs = locks.tryAcquireWrite({
      resourceKey: fsKey,
      ownerKind: "worker",
      ownerId: "worker-1",
      threadId: "worker-worker-1",
    });
    const heldGui = locks.tryAcquireWrite({
      resourceKey: guiKey,
      ownerKind: "worker",
      ownerId: "worker-1",
      threadId: "worker-worker-1",
    });
    expect(heldFs.acquired && heldGui.acquired).toBe(true);

    const timedOut = await locks.acquireWriteWait({
      resourceKey: fsKey,
      ownerKind: "main_run",
      ownerId: "run-B",
      threadId: "thread-1",
      timeoutMs: 25,
    });
    expect(timedOut.acquired).toBe(false);
    if (!timedOut.acquired) {
      expect(timedOut.reason).toBe("timeout");
      expect(timedOut.conflict?.ownerId).toBe("worker-1");
    }

    const abortController = new AbortController();
    const waitAborted = locks.acquireWriteWait({
      resourceKey: guiKey,
      ownerKind: "main_run",
      ownerId: "run-B",
      threadId: "thread-1",
      timeoutMs: 5_000,
      signal: abortController.signal,
    });
    abortController.abort();
    const abortedRes = await waitAborted;
    expect(abortedRes.acquired).toBe(false);
    if (!abortedRes.acquired) {
      expect(abortedRes.reason).toBe("aborted");
    }

    expect(locks.releaseByOwner("worker-1")).toBe(2);
    expect(locks.listActiveLocks()).toEqual([]);
  });
});

describe("Phase 1 shared contracts, preferences API, Symbol protocol & DDL", () => {
  test("BusySendMode defaults to smart and persists via /api/settings/preferences", async () => {
    expect(DEFAULT_BUSY_SEND_MODE).toBe("smart");
    expect(DEFAULT_USER_PREFERENCES.busySendMode).toBe("smart");
    expect(isBusySendMode("smart")).toBe(true);
    expect(isBusySendMode("queue")).toBe(true);
    expect(isBusySendMode("invalid")).toBe(false);
    expect(normalizeBusySendMode("queue")).toBe("queue");
    expect(normalizeBusySendMode("unknown")).toBe("smart");

    let current: UserPreferences = { ...DEFAULT_USER_PREFERENCES };
    const store: UserPreferencesStore = {
      read: async () => ({ ...current }),
      patch: async (_userId, patch) => {
        current = { ...current, ...patch };
        return { ...current };
      },
    };
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "user-1",
        email: "u@example.com",
        name: "User",
        role: "user",
      });
      await next();
    };
    const app = userPreferencesRoutes(requireUser, store);

    const getRes = await app.request("/");
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { preferences: UserPreferences };
    expect(getBody.preferences.busySendMode).toBe("smart");

    const patchRes = await app.request("/", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busySendMode: "queue" }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      preferences: UserPreferences;
    };
    expect(patchBody.preferences.busySendMode).toBe("queue");

    const badRes = await app.request("/", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busySendMode: "bogus" }),
    });
    expect(badRes.status).toBe(400);
  });

  test("interaction-protocol & channel-signals guards cover canonical #13 enums", () => {
    expect(isTriageAction("demote_current_to_background")).toBe(true);
    expect(isTriageAction("status_check")).toBe(true);
    expect(isTriageSubIntent("explicit_demote_a")).toBe(true);
    expect(isTriageExecutionPhase("frontend_handoff")).toBe(true);
    expect(isTriageExecutionPhase("external_core")).toBe(true);
    expect(isTriageCommittedAction("demote_pending_safe_boundary")).toBe(true);
    expect(isTriageOverrideAction("restore_interrupted_to_background")).toBe(
      true,
    );
    expect(isTriageOverrideAction("stop_demoted_worker")).toBe(true);
    expect(isQueueHoldReason("user_stop")).toBe(true);
    expect(isWorkerOriginKind("demoted_turn")).toBe(true);

    expect(isAccountSignalKind("inboxChanged")).toBe(true);
    expect(toAccountSignalEvent("inboxChanged")).toEqual({
      inboxChanged: true,
    });
    expect(
      parseAccountSignalEvent({ workersChanged: true, inboxChanged: true }),
    ).toEqual({ workersChanged: true, inboxChanged: true });
  });

  test("MID_TURN_CONTROL_PROTOCOL reads capability without duck-typing", () => {
    expect(readMidTurnControl(null)).toBeNull();
    expect(readMidTurnControl({ inspectExecutionPhase: () => "boundary" })).toBeNull();

    const capability: MidTurnControlCapability = {
      kernel: "dsh",
      inspectExecutionPhase: () => "model_streaming",
    };
    const participant: MidTurnControlParticipant = {
      [MID_TURN_CONTROL_PROTOCOL]: () => capability,
    };
    expect(readMidTurnControl(participant)?.kernel).toBe("dsh");
    expect(readMidTurnControl(participant)?.inspectExecutionPhase()).toBe(
      "model_streaming",
    );
  });

  test("DDL extensions are idempotent and addRunCommittedListener executes in priority order", async () => {
    const handle = await createPgliteDatabase("pglite://memory");
    try {
      const localBackend = await createLocalConversations(handle.db);
      const workerRepo = createPgWorkerRepository(handle.db);
      await workerRepo.ensureTables();
      const toolOps = createToolOperationStore(handle.db);
      await toolOps.ensure();
      await ensureAllRuntimeTables(handle.db.$client);
      await ensureBusyHandoffTables(handle.db.$client);

      const cols = await handle.db.$client.unsafe<
        { table_name: string; column_name: string }[]
      >(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN (
             'chisabot_thread_inbox',
             'chisabot_workers',
             'chisabot_local_runs',
             'chisabot_tool_operations',
             'chisabot_confirm_requests'
           )`,
      );
      const hasCol = (table: string, col: string) =>
        cols.some((c) => c.table_name === table && c.column_name === col);

      expect(hasCol("chisabot_thread_inbox", "queue_order")).toBe(true);
      expect(hasCol("chisabot_thread_inbox", "hold_reason")).toBe(true);
      expect(hasCol("chisabot_thread_inbox", "route_strategy")).toBe(true);
      expect(hasCol("chisabot_thread_inbox", "demoted_worker_id")).toBe(true);
      expect(hasCol("chisabot_thread_inbox", "status_snapshot")).toBe(true);
      expect(hasCol("chisabot_workers", "source_kind")).toBe(true);
      expect(hasCol("chisabot_workers", "demoted_from_run_id")).toBe(true);
      expect(hasCol("chisabot_workers", "demoted_by_message_id")).toBe(true);
      expect(hasCol("chisabot_workers", "demotion_mode")).toBe(true);
      expect(hasCol("chisabot_workers", "handoff_context")).toBe(true);
      expect(hasCol("chisabot_workers", "adopted_local_agent_task_id")).toBe(
        true,
      );
      expect(hasCol("chisabot_workers", "adopted_dsh_session_id")).toBe(true);
      expect(hasCol("chisabot_local_runs", "demoted_to_worker_id")).toBe(true);
      expect(hasCol("chisabot_tool_operations", "adopted_by_worker_id")).toBe(
        true,
      );
      expect(hasCol("chisabot_confirm_requests", "demoted_worker_id")).toBe(
        true,
      );

      // Verify priority-ordered multi-subscriber run-committed dispatch via runner.
      const order: string[] = [];
      const d2 = localBackend.addRunCommittedListener(
        () => {
          order.push("p10-drain");
        },
        { priority: 10 },
      );
      const d1 = localBackend.addRunCommittedListener(
        () => {
          order.push("p0-ledger");
          throw new Error("boom should not break next listener");
        },
        { priority: 0 },
      );
      const d3 = localBackend.addRunCommittedListener(() => {
        order.push("p100-default");
      });
      // Invoke the internal dispatcher via runner's executionHost callback.
      const runnerWithHost = localBackend.runner as unknown as {
        executionHost: {
          onRunCommitted?: (event: { threadId: string; runId: string }) => void;
        };
      };
      runnerWithHost.executionHost.onRunCommitted?.({
        threadId: "t1",
        runId: "r1",
      });
      expect(order).toEqual(["p0-ledger", "p10-drain", "p100-default"]);

      d1();
      order.length = 0;
      runnerWithHost.executionHost.onRunCommitted?.({
        threadId: "t1",
        runId: "r2",
      });
      expect(order).toEqual(["p10-drain", "p100-default"]);
      d2();
      d3();
    } finally {
      await handle.close();
    }
  });
});
