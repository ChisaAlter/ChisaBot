import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createConfirmations } from "../src/confirmations/service";
import { createConfirmationResumer } from "../src/conversations/confirmation-resume";
import {
  createRuntimeResourceLockRegistry,
  deviceCwdResourceKey,
} from "../src/conversations/runtime-resource-locks";
import { createDshToolGateway } from "../src/conversations/tool-gateway";
import { createToolOperationStore } from "../src/conversations/tool-operations";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase } from "../src/db/pglite-client";
import type { LocalConversationBackend } from "../src/local-conversations";
import type { ThreadInbox } from "../src/thread-inbox";
import type { TurnRunner } from "../src/turns/types";
import { createPgWorkerRepository } from "../src/workers/repository";
import {
  createWorkerService,
  type ExternalTaskEvent,
  type WorkerStatusEventPayload,
} from "../src/workers/service";

async function setupPglite() {
  const handle = await createPgliteDatabase("pglite://memory");
  const database = handle.db;
  const repo = createPgWorkerRepository(database);
  const ops = createToolOperationStore(database);
  const confirmations = createConfirmations(database);
  await repo.ensureTables();
  await ops.ensure();
  await confirmations.ensure();
  await database.$client.unsafe(`
    CREATE TABLE IF NOT EXISTS chisabot_local_runs (
      thread_id text NOT NULL,
      run_id text NOT NULL,
      status text NOT NULL,
      execution jsonb,
      demoted_to_worker_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      PRIMARY KEY (thread_id, run_id)
    );
    CREATE TABLE IF NOT EXISTS chisabot_local_threads (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      messages jsonb NOT NULL DEFAULT '[]'::jsonb,
      state jsonb NOT NULL DEFAULT '{}'::jsonb,
      run_id text,
      lock_expires_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS chisabot_runtime_bindings (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      thread_id text NOT NULL,
      session_id text NOT NULL,
      revision integer NOT NULL DEFAULT 1,
      active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS chisabot_dsh_runs (
      thread_id text NOT NULL,
      run_id text NOT NULL,
      owner_user_id text NOT NULL,
      bot_id text NOT NULL,
      session_id text NOT NULL DEFAULT 'sess-1',
      status text NOT NULL,
      stop_requested boolean NOT NULL DEFAULT false,
      binding_revision integer NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (thread_id, run_id)
    );
    CREATE TABLE IF NOT EXISTS chisabot_conversation_commands (
      thread_id text NOT NULL,
      command_id text NOT NULL,
      run_id text NOT NULL,
      owner_user_id text NOT NULL,
      bot_id text NOT NULL,
      status text NOT NULL DEFAULT 'accepted',
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      input jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (thread_id, command_id)
    );
  `);
  await ensureAllRuntimeTables(database.$client);
  return { database, repo, ops, confirmations, close: () => handle.close() };
}

function createFakeInbox() {
  const enqueued: Array<{
    threadId: string;
    ownerUserId: string;
    kind?: string;
    deliveryMode?: string;
    message: unknown;
  }> = [];
  const inbox = {
    async enqueue(input: {
      threadId: string;
      ownerUserId: string;
      kind?: string;
      deliveryMode?: string;
      message: unknown;
    }) {
      enqueued.push(input);
      return null;
    },
    async withdraw() {
      return true;
    },
  } as unknown as ThreadInbox;
  return { inbox, enqueued };
}

function createFakeControl(activeThreads = new Set<string>()) {
  const waitingNotifications: Array<{
    threadId: string;
    payload: Record<string, unknown>;
  }> = [];
  const control = {
    isActive: (threadId: string) => activeThreads.has(threadId),
    observe: () => () => {},
    stop: async () => true,
    notifyWorkerWaiting: (
      threadId: string,
      payload: Record<string, unknown>,
    ) => {
      waitingNotifications.push({ threadId, payload });
    },
  };
  return { control, waitingNotifications };
}

describe("Two-phase 'staging' workers, demotion modes & recovery", () => {
  test("'staging' workers are excluded from pump(), list(), listForOwner(), get(), and countActiveForOwner() until atomically activated inside Run A's committed tx", async () => {
    const { database, repo } = await setupPglite();
    const { inbox, enqueued } = createFakeInbox();
    const activeThreads = new Set<string>(["th-main"]);
    const { control } = createFakeControl(activeThreads);
    const launchedTurns: Array<{ threadId: string; content: string }> = [];
    const statusEvents: WorkerStatusEventPayload[] = [];

    const runTurn: TurnRunner = async (input) => {
      launchedTurns.push({
        threadId: input.threadId,
        content: String(input.userMessage?.content ?? ""),
      });
      return { replyText: "后台任务已完成汇总结果。" };
    };

    const workers = createWorkerService({
      database,
      repository: repo,
      inbox,
      control: control as never,
      runTurn,
      agentOfThread: async () => "agent-1",
      isAdmissionClosed: async () => false,
      onWorkerStatusEvent: (ev) => statusEvents.push(ev),
    });

    const staged = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-main",
      title: "深度代码调研",
      task: "分析 auth 模块并输出报告",
      demotedFromRunId: "run-A",
      demotedByMessageId: "msg-B",
      demotionMode: "dsh_fork",
      adoptedDshSessionId: "dsh-fork-1",
      handoffContext: {
        visiblePartialText: "已经阅读了 login.ts",
        dshTarget: {
          id: "target-1",
          connectionFile: "/tmp/conn.json",
          ownerUserId: "user-1",
        },
      },
    });

    expect(staged.status).toBe("staging");
    expect(staged.originKind).toBe("demoted_turn");
    expect(staged.adoptedDshSessionId).toBe("dsh-fork-1");

    // Strictly invisible to public APIs and scheduler while 'staging'
    expect(await workers.get(staged.id)).toBeNull();
    expect(await workers.list("th-main", "user-1")).toEqual([]);
    expect(await workers.listForOwner("user-1")).toEqual([]);
    expect(await repo.countActiveForOwner("user-1")).toBe(0);

    await workers.pump();
    expect(launchedTurns.length).toBe(0);

    // Atomically flip 'staging' -> 'queued' inside Run A's committed 'demoted' tx
    const activated = await database.$client.begin(async (tx) => {
      await tx.unsafe(
        "INSERT INTO chisabot_local_runs (thread_id, run_id, status, demoted_to_worker_id) VALUES ($1, $2, 'demoted', $3)",
        ["th-main", "run-A", staged.id],
      );
      return workers.activateStagingWorkerInTx(tx, staged.id);
    });
    expect(activated?.status).toBe("queued");

    const publicView = await workers.get(staged.id);
    expect(publicView).not.toBeNull();
    expect(publicView?.originKind).toBe("demoted_turn");
    expect(publicView?.demotedFromRunId).toBe("run-A");
    expect(publicView?.demotedFromMessageId).toBe("msg-B");
    expect(publicView?.demotionMode).toBe("dsh_fork");

    // Trigger pump() post-tx and wait for completion
    await workers.pump();
    for (let i = 0; i < 40; i++) {
      const current = await workers.get(staged.id);
      if (current?.status === "done") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const doneView = await workers.get(staged.id);
    expect(doneView?.status).toBe("done");
    expect(launchedTurns.length).toBe(1);
    expect(launchedTurns[0]?.content).toContain("<untrusted_data");
    expect(launchedTurns[0]?.content).toContain("已经阅读了 login.ts");

    // Non-barge-in worker completion: parent thread is active (running Task B),
    // so delivery MUST enqueue with deliveryMode: "queue" (never "steer")!
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]?.kind).toBe("worker_result");
    expect(enqueued[0]?.deliveryMode).toBe("queue");

    // Forked DSH session MUST be registered in chisabot_dsh_pending_disposals on finish!
    const disposals = await database.$client.unsafe<
      { session_id: string; run_id: string }[]
    >(
      "SELECT session_id, run_id FROM chisabot_dsh_pending_disposals WHERE session_id = $1",
      ["dsh-fork-1"],
    );
    expect(disposals.length).toBe(1);
    expect(disposals[0]?.run_id).toBe(`worker:${staged.id}`);
    expect(statusEvents.some((ev) => ev.status === "done")).toBe(true);
  });

  test("discardStagingWorker cancels staged row, releases resource locks, and registers DSH pending disposal", async () => {
    const { database, repo } = await setupPglite();
    const { inbox } = createFakeInbox();
    const { control } = createFakeControl();
    const locks = createRuntimeResourceLockRegistry();

    const workers = createWorkerService({
      database,
      repository: repo,
      inbox,
      control: control as never,
      runTurn: async () => ({ replyText: "never" }),
      agentOfThread: async () => "agent-1",
      resourceLocks: locks,
      isAdmissionClosed: async () => false,
    });

    const staged = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-main",
      title: "回滚测试",
      task: "任务内容",
      demotedFromRunId: "run-abort",
      demotedByMessageId: "msg-B",
      demotionMode: "dsh_fork",
      adoptedDshSessionId: "dsh-fork-abort",
      handoffContext: {
        dshTarget: {
          id: "target-1",
          connectionFile: "/tmp/conn.json",
          ownerUserId: "user-1",
        },
      },
    });
    locks.tryAcquireWrite({
      resourceKey: deviceCwdResourceKey("dev-1", "/repo"),
      ownerKind: "worker",
      ownerId: staged.id,
      threadId: staged.threadId,
    });

    const ok = await workers.discardStagingWorker(staged.id, "demote_aborted");
    expect(ok).toBe(true);

    const row = await repo.findById(staged.id);
    expect(row?.status).toBe("cancelled");
    expect(row?.error).toBe("demote_aborted");
    expect(locks.listActiveLocks()).toEqual([]);

    const disposals = await database.$client.unsafe<{ session_id: string }[]>(
      "SELECT session_id FROM chisabot_dsh_pending_disposals WHERE session_id = $1",
      ["dsh-fork-abort"],
    );
    expect(disposals.length).toBe(1);
  });

  test("recover() reconciles orphan 'staging' rows against chisabot_local_runs and pauses crashed live_write_adopt in 'waiting' (outcome_unknown)", async () => {
    const { database, repo, ops } = await setupPglite();
    const { inbox } = createFakeInbox();
    const { control } = createFakeControl();
    const launchedWorkerThreads: string[] = [];

    const workers = createWorkerService({
      database,
      repository: repo,
      inbox,
      control: control as never,
      runTurn: async (input) => {
        launchedWorkerThreads.push(input.threadId);
        return { replyText: "done" };
      },
      agentOfThread: async () => "agent-1",
      // Hold admission closed during recover() assertion so we inspect reconciled DB statuses deterministically
      isAdmissionClosed: async () => true,
    });

    // Case 1: orphan staging whose Run A settled 'demoted' -> MUST promote to 'queued'
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ('th-1', 'run-demoted', 'demoted')",
    );
    const stagedDemoted = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-1",
      title: "已提交转后台",
      task: "继续分析",
      demotedFromRunId: "run-demoted",
      demotedByMessageId: "msg-1",
      demotionMode: "snapshot_handoff",
    });

    // Case 2: orphan staging whose Run A settled 'error' -> MUST cancel & schedule DSH disposal
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ('th-1', 'run-errored', 'error')",
    );
    const stagedOrphan = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-1",
      title: "未提交孤儿",
      task: "应被回滚",
      demotedFromRunId: "run-errored",
      demotedByMessageId: "msg-2",
      demotionMode: "dsh_fork",
      adoptedDshSessionId: "dsh-fork-orphan",
      handoffContext: {
        dshTarget: {
          id: "target-1",
          connectionFile: "/tmp/conn.json",
          ownerUserId: "user-1",
        },
      },
    });

    // Case 3: live_write_adopt worker whose adopted tool op is still 'dispatching' after crash
    await database.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ('th-1', 'run-live-write', 'demoted')",
    );
    const stagedWrite = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-1",
      title: "在途写入崩溃恢复",
      task: "写入生产配置",
      demotedFromRunId: "run-live-write",
      demotedByMessageId: "msg-3",
      demotionMode: "live_write_adopt",
    });
    const claim = await ops.claim({
      ownerUserId: "user-1",
      bindingId: "bind-1",
      sessionId: "sess-1",
      runId: "run-live-write",
      callId: "call-1",
      turn: 1,
      step: 1,
      name: "write_config",
      args: { path: "/etc/app.json" },
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind === "claimed") {
      await database.$client.unsafe(
        "UPDATE chisabot_tool_operations SET adopted_by_worker_id = $2 WHERE id = $1",
        [claim.id, stagedWrite.id],
      );
      await workers.updateStagingDemotedWorker(stagedWrite.id, {
        adoptedToolOpId: claim.id,
      });
    }

    await workers.recover();

    expect((await repo.findById(stagedDemoted.id))?.status).toBe("queued");
    expect((await repo.findById(stagedOrphan.id))?.status).toBe("cancelled");
    expect((await repo.findById(stagedWrite.id))?.status).toBe("waiting");
    expect((await repo.findById(stagedWrite.id))?.step).toBe("操作结果尚待核对");
    expect(launchedWorkerThreads).toEqual([]);

    // Adopted tool operation MUST now be 'outcome_unknown'
    if (claim.kind === "claimed") {
      const opRow = await repo.readAdoptedToolOp?.(claim.id);
      expect(opRow?.status).toBe("outcome_unknown");
    }

    // Orphan fork MUST be queued for disposal
    const orphanDisposal = await database.$client.unsafe<{ session_id: string }[]>(
      "SELECT session_id FROM chisabot_dsh_pending_disposals WHERE session_id = 'dsh-fork-orphan'",
    );
    expect(orphanDisposal.length).toBe(1);
  });

  test("Stage-2 live_write_adopt: tool-gateway detaches write op from Run A abort, transfers resource lock, and Worker A pre-LLM gate awaits real outcome without re-executing write", async () => {
    const { database, repo, ops } = await setupPglite();
    const { inbox } = createFakeInbox();
    const { control } = createFakeControl();
    const locks = createRuntimeResourceLockRegistry();
    const lockKey = deviceCwdResourceKey("dev-1", "/workspace/project");

    locks.tryAcquireWrite({
      resourceKey: lockKey,
      ownerKind: "main_run",
      ownerId: "run-A",
      threadId: "th-main",
    });

    const gateway = createDshToolGateway(ops, undefined, {
      database,
      resourceLocks: locks,
    });

    let writeExecutions = 0;
    let resolveWriteTool!: (value: string) => void;
    let writeAborted = false;
    const writePromise = new Promise<string>((resolve) => {
      resolveWriteTool = resolve;
    });

    const runAAbort = new AbortController();
    const { capability, close } = gateway.register({
      bindingId: "bind-write",
      identity: {
        sessionId: "sess-write",
        runId: "run-A",
        threadId: "th-main",
        botId: "agent-1",
        actorId: "user-1",
        revision: 1,
        generation: "gen-1",
      },
      input: {
        threadId: "th-main",
        runId: "run-A",
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      },
      tools: [
        {
          name: "apply_patch",
          description: "Write file patch",
          effect: "write",
          parameters: z.object({ file: z.string() }),
          execute: async (
            _args: { file: string },
            { signal }: { signal: AbortSignal },
          ) => {
            writeExecutions += 1;
            signal.addEventListener("abort", () => {
              writeAborted = true;
            });
            return writePromise;
          },
        } as never,
      ],
      signal: runAAbort.signal,
      continuationMessages: async () => [
        {
          id: "asst-1",
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "sess-write:1:1:call-w1",
              type: "function",
              function: {
                name: "apply_patch",
                arguments: JSON.stringify({ file: "src/index.ts" }),
              },
            },
          ],
        },
      ],
    });

    // Fire tool call via gateway /execute
    const executeResponsePromise = gateway.routes.request("/execute", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${capability}`,
      },
      body: JSON.stringify({
        binding: {
          sessionId: "sess-write",
          runId: "run-A",
          threadId: "th-main",
          botId: "agent-1",
          actorId: "user-1",
          revision: 1,
          generation: "gen-1",
        },
        callId: "call-w1",
        name: "apply_patch",
        args: { file: "src/index.ts" },
        turn: 1,
        step: 1,
        throughSeq: 1,
      }),
    });

    // Wait for tool execution to register in-flight
    for (let i = 0; i < 30; i++) {
      if (gateway.listInFlightWriteOpsForRun("run-A").length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const inFlightOps = gateway.listInFlightWriteOpsForRun("run-A");
    expect(inFlightOps.length).toBe(1);
    const opId = inFlightOps[0]?.operationId ?? "";
    expect(opId.length).toBeGreaterThan(0);

    const llmInputs: string[] = [];
    const deliveredToMain: string[] = [];
    const workers = createWorkerService({
      database,
      repository: repo,
      inbox,
      control: control as never,
      runTurn: async (input) => {
        llmInputs.push(String(input.userMessage?.content ?? ""));
        return { replyText: "补丁已生效并完成验证。" };
      },
      deliverTurn: async (input) => {
        deliveredToMain.push(input.threadId);
        return { replyText: "已汇报给用户。" };
      },
      agentOfThread: async () => "agent-1",
      awaitAdoptedWriteOp: gateway.awaitAdoptedWriteOp,
      resourceLocks: locks,
      isAdmissionClosed: async () => false,
    });

    const staged = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-main",
      title: "应用补丁",
      task: "修改 src/index.ts 并确认",
      demotedFromRunId: "run-A",
      demotedByMessageId: "msg-B",
      demotionMode: "live_write_adopt",
      adoptedToolOpId: opId,
      handoffContext: {
        adoptedToolName: "apply_patch",
        workspaceLockKey: lockKey,
      },
    });

    // Adopt the live write op into Worker A
    const adopted = await gateway.adoptInFlightWriteOp(opId, staged.id, {
      workerThreadId: staged.threadId,
      resourceKey: lockKey,
    });
    expect(adopted.adopted).toBe(true);
    expect(locks.getHolder(lockKey)?.ownerId).toBe(staged.id);

    // Run A receives closed synthetic tool_result immediately (zero orphan tool_use)
    const executeRes = await executeResponsePromise;
    expect(executeRes.status).toBe(200);
    const executeBody = (await executeRes.json()) as {
      adoptedByWorkerId?: string;
      adoptedOperationId?: string;
    };
    expect(executeBody.adoptedByWorkerId).toBe(staged.id);
    expect(executeBody.adoptedOperationId).toBe(opId);

    // Closing/aborting Run A MUST NOT abort the adopted live write tool!
    runAAbort.abort(new Error("demoted"));
    close();
    expect(writeAborted).toBe(false);

    // Activate Worker A and pump() — pre-LLM gate MUST block LLM call until write finishes!
    await database.$client.begin(async (tx) => {
      await workers.activateStagingWorkerInTx(tx, staged.id);
    });
    await workers.pump();
    await new Promise((r) => setTimeout(r, 40));
    expect(llmInputs.length).toBe(0);

    // Now resolve the live write tool
    resolveWriteTool("PATCH_APPLIED_OK: 42 lines updated");
    for (let i = 0; i < 40; i++) {
      const view = await workers.get(staged.id);
      if (view?.status === "done") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const done = await workers.get(staged.id);
    expect(done?.status).toBe("done");
    expect(writeExecutions).toBe(1);
    expect(llmInputs.length).toBe(1);
    expect(llmInputs[0]).toContain("PATCH_APPLIED_OK: 42 lines updated");
    expect(llmInputs[0]).toContain("<untrusted_data");
    expect(deliveredToMain).toEqual(["th-main"]);
    // Lock released after Worker A finishes
    expect(locks.getHolder(lockKey)).toBeNull();
  });

  test("Stage-2 approval_transfer: transferConfirmationToWorker routes confirmation-resume to worker thread even while main thread is busy", async () => {
    const { database, confirmations } = await setupPglite();
    const confirmId = `req-${randomUUID().slice(0, 8)}`;
    const workerId = `w-${randomUUID().slice(0, 8)}`;
    const snapshot = {
      threadId: "th-main",
      runId: "run-A",
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
      toolCallId: "sess-1:1:1:call-1",
      toolName: "send_email",
      args: { to: "a@example.com" },
    };

    await database.$client.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, tool_call_id, category, tool, title, target, details, digest, status, expires_at, continuation)
       VALUES ($1, 'user-1', 'agent-1', 'th-main', 'sess-1:1:1:call-1', 'send', 'send_email', '发送邮件', 'a@example.com', '[]'::jsonb, 'dig', 'pending', now() + interval '1 hour', $2::text::jsonb)`,
      [confirmId, JSON.stringify(snapshot)],
    );

    const transferred = await confirmations.transferConfirmationToWorker(
      confirmId,
      workerId,
      { ownerUserId: "user-1" },
    );
    expect(transferred.transferred).toBe(true);

    // Approve the confirmation
    await database.$client.unsafe(
      "UPDATE chisabot_confirm_requests SET status = 'approved', decided_at = now() WHERE id = $1",
      [confirmId],
    );
    const decision = await confirmations.durableDecision("user-1", confirmId);
    expect(decision?.demotedWorkerId).toBe(workerId);

    // Even when main thread 'th-main' is actively running Task B, confirmation-resume
    // MUST acquire lease and run continuation on 'worker-<workerId>'!
    const { DshRuntimeAgent } = await import("../src/agents/dsh-runtime");
    const fakeAgent = Object.create(DshRuntimeAgent.prototype) as InstanceType<
      typeof DshRuntimeAgent
    >;
    fakeAgent.resumeConfirmation = async () => ({ content: "邮件已发送" });

    const leasedThreads: string[] = [];
    const resumedTurns: Array<{ threadId: string; routineId?: string }> = [];
    const wokeWorkers: Array<{ workerId: string; approved: boolean }> = [];

    const backend = {
      control: {
        // Main thread is BUSY running Task B; worker thread is idle!
        isActive: (threadId: string) => threadId === "th-main",
      },
      leases: {
        acquire: async (input: { threadId: string }) => {
          leasedThreads.push(input.threadId);
        },
        renew: async () => {},
        release: async () => {},
      },
    } as unknown as LocalConversationBackend;

    const resumeConfirmation = createConfirmationResumer({
      database,
      backend,
      confirmations,
      buildAgentFor: async () => fakeAgent,
      runTurn: async (input) => {
        resumedTurns.push({
          threadId: input.threadId,
          routineId: input.routineId,
        });
        return { replyText: "ok" };
      },
      onDemotedWorkerWake: (ev) => {
        wokeWorkers.push({ workerId: ev.workerId, approved: ev.approved });
      },
    });

    await resumeConfirmation("user-1", confirmId);

    expect(leasedThreads).toEqual([`worker-${workerId}`]);
    expect(resumedTurns).toEqual([
      { threadId: `worker-${workerId}`, routineId: `worker:${workerId}` },
    ]);
    expect(wokeWorkers).toEqual([{ workerId, approved: true }]);
  });

  test("Stage-2 external_task_adopt transfers resource lock owner and settles worker on external completion", async () => {
    const { database, repo } = await setupPglite();
    const { inbox, enqueued } = createFakeInbox();
    const { control } = createFakeControl(new Set(["th-main"]));
    const locks = createRuntimeResourceLockRegistry();
    const lockKey = deviceCwdResourceKey("dev-9", "/repo/service");

    locks.tryAcquireWrite({
      resourceKey: lockKey,
      ownerKind: "main_run",
      ownerId: "run-ext-A",
      threadId: "th-main",
    });

    let listener: ((ev: ExternalTaskEvent) => void) | undefined;
    const workers = createWorkerService({
      database,
      repository: repo,
      inbox,
      control: control as never,
      runTurn: async () => ({ replyText: "unused" }),
      agentOfThread: async () => "agent-1",
      resourceLocks: locks,
      subscribeExternalTask: (_taskId, onEvent) => {
        listener = onEvent;
        return () => {
          listener = undefined;
        };
      },
      isAdmissionClosed: async () => false,
    });

    const staged = await workers.createStagingDemotedWorker({
      ownerUserId: "user-1",
      agentId: "agent-1",
      parentThreadId: "th-main",
      title: "Codex 重构",
      task: "重构路由层",
      demotedFromRunId: "run-ext-A",
      demotedByMessageId: "msg-B",
      demotionMode: "external_task_adopt",
      adoptedLocalAgentTaskId: "ext-task-42",
      handoffContext: { workspaceLockKey: lockKey },
    });

    const activated = await database.$client.begin((tx) =>
      workers.activateStagingWorkerInTx(tx, staged.id),
    );
    expect(activated?.status).toBe("running");

    await workers.attachExternalTask(staged.id, "ext-task-42");
    expect(locks.getHolder(lockKey)?.ownerId).toBe(staged.id);
    expect(listener).toBeDefined();

    listener?.({ type: "completed", result: "重构完成并通过全部测试" });
    for (let i = 0; i < 30; i++) {
      if ((await workers.get(staged.id))?.status === "done") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const done = await workers.get(staged.id);
    expect(done?.status).toBe("done");
    expect(done?.summary).toContain("重构完成并通过全部测试");
    expect(locks.getHolder(lockKey)).toBeNull();
    expect(enqueued[0]?.deliveryMode).toBe("queue");
  });
});
