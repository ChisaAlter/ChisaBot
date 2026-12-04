import { describe, expect, test } from "bun:test";
import type { DurableTurn } from "../src/turns/durable-outcome";
import {
  createWorkerService,
  type WorkerRepository,
} from "../src/workers/service";
import type {
  WorkerPlanStep,
  WorkerRow,
  WorkerStatus,
} from "../src/workers/types";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeWorkerRow(
  overrides: Partial<WorkerRow> & { id: string },
): WorkerRow {
  const { id, ...rest } = overrides;
  return {
    id,
    owner_user_id: "user-1",
    parent_thread_id: "thr-parent",
    agent_id: "bot-1",
    thread_id: `thr-${id}`,
    title: "测试任务",
    task: "work",
    status: "queued",
    plan: [],
    step: null,
    result: null,
    error: null,
    result_message_id: null,
    created_at: new Date(),
    started_at: null,
    finished_at: null,
    ...rest,
  };
}

type InMemoryRepoHooks = {
  extraBusyForUser?: Record<string, number>;
  onListQueued?: (rows: WorkerRow[]) => Promise<WorkerRow[]>;
  onClaimQueued?: (id: string, firstStep: string) => Promise<boolean> | boolean;
  onSettleActive?: (
    id: string,
    status: WorkerStatus,
    fields: { result?: string | null; error?: string | null },
    plan?: WorkerPlanStep[],
  ) => Promise<void> | void;
  onReadDurableTurn?: (
    ownerUserId: string,
    threadId: string,
  ) => Promise<DurableTurn | null>;
};

function createInMemoryWorkerRepo(
  initialRows: WorkerRow[],
  hooks: InMemoryRepoHooks = {},
) {
  const rows = new Map<string, WorkerRow>(initialRows.map((r) => [r.id, r]));
  let claimCalls = 0;
  let updateProgressCalls = 0;
  let settleAttempts = 0;
  const settleCalls: Array<{ id: string; plan: WorkerPlanStep[] | undefined }> =
    [];
  const activeStatuses = new Set<WorkerStatus>(["queued", "running", "waiting"]);
  const runningStatuses = new Set<WorkerStatus>(["running", "waiting"]);

  const repo: WorkerRepository = {
    async ensureTables() {},
    async findById(id) {
      const found = rows.get(id);
      return found ? { ...found } : null;
    },
    async countActiveForOwner(ownerUserId) {
      let count = 0;
      for (const row of rows.values()) {
        if (row.owner_user_id === ownerUserId && activeStatuses.has(row.status)) {
          count += 1;
        }
      }
      return count;
    },
    async insertQueued(input) {
      const created = makeWorkerRow({
        id: input.id,
        owner_user_id: input.ownerUserId,
        parent_thread_id: input.parentThreadId,
        agent_id: input.agentId,
        thread_id: input.threadId,
        title: input.title,
        task: input.task,
        status: "queued",
        plan: input.plan,
      });
      rows.set(created.id, created);
      return { ...created };
    },
    async listQueued(limit) {
      const queued = [...rows.values()]
        .filter((r) => r.status === "queued")
        .sort(
          (a, b) =>
            new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
        )
        .slice(0, limit);
      return hooks.onListQueued ? hooks.onListQueued(queued) : queued;
    },
    async countActiveByOwner() {
      const counts = new Map<string, number>();
      for (const [owner, extra] of Object.entries(
        hooks.extraBusyForUser ?? {},
      )) {
        if (extra > 0) counts.set(owner, extra);
      }
      for (const row of rows.values()) {
        if (runningStatuses.has(row.status)) {
          counts.set(row.owner_user_id, (counts.get(row.owner_user_id) ?? 0) + 1);
        }
      }
      return [...counts.entries()].map(([owner_user_id, n]) => ({
        owner_user_id,
        n,
      }));
    },
    async claimQueued(id, firstStep) {
      claimCalls += 1;
      if (hooks.onClaimQueued) {
        return await hooks.onClaimQueued(id, firstStep);
      }
      const row = rows.get(id);
      if (!row) return false;
      if (row.status !== "queued") return false;
      row.status = "running";
      row.started_at = row.started_at ?? new Date();
      row.step = firstStep;
      return true;
    },
    async listActiveForRecovery() {
      return [...rows.values()]
        .filter((r) => runningStatuses.has(r.status))
        .map((r) => ({ ...r }));
    },
    async updateLiveProgress(id, step, plan) {
      updateProgressCalls += 1;
      const row = rows.get(id);
      if (!row || (row.status !== "queued" && row.status !== "running")) {
        return false;
      }
      row.step = step;
      row.plan = plan;
      return true;
    },
    async updatePlanDirect(id, plan) {
      const row = rows.get(id);
      if (!row) return null;
      row.plan = plan;
      return row.owner_user_id;
    },
    async markWaiting(id, plan) {
      const row = rows.get(id);
      if (!row) return;
      if (row.status !== "running") return;
      row.status = "waiting";
      row.step = "等待你的确认";
      if (plan) row.plan = plan;
    },
    async updateRecoveryStatus(id, status) {
      const row = rows.get(id);
      if (!row || !runningStatuses.has(row.status)) return;
      row.status = status;
    },
    async settleActive(id, status, fields, plan) {
      settleAttempts += 1;
      settleCalls.push({ id, plan });
      await hooks.onSettleActive?.(id, status, fields, plan);
      const row = rows.get(id);
      if (!row || !activeStatuses.has(row.status)) return null;
      row.status = status;
      row.result = fields.result ?? null;
      row.error = fields.error ?? null;
      row.step = null;
      row.finished_at = new Date();
      if (plan !== undefined) row.plan = plan;
      return { ...row };
    },
    async setResultMessageId(id, messageId) {
      const row = rows.get(id);
      if (row) row.result_message_id = messageId;
    },
    async appendQueuedTask(id, suffix) {
      const row = rows.get(id);
      if (row) row.task += suffix;
    },
    async cancelActive(id, error, announce) {
      const row = rows.get(id);
      if (!row || !activeStatuses.has(row.status)) return null;
      row.status = "cancelled";
      row.finished_at = new Date();
      row.step = null;
      row.error = error;
      if (announce) row.result_message_id = `worker-result-${id}`;
      return { ...row };
    },
    async cancelActiveForAgent(agentId) {
      const cancelled: { id: string; thread_id: string; owner_user_id: string }[] =
        [];
      for (const row of rows.values()) {
        if (row.agent_id === agentId && activeStatuses.has(row.status)) {
          row.status = "cancelled";
          row.finished_at = new Date();
          row.step = null;
          cancelled.push({
            id: row.id,
            thread_id: row.thread_id,
            owner_user_id: row.owner_user_id,
          });
        }
      }
      return cancelled;
    },
    async listForOwner(actorId, limit) {
      return [...rows.values()]
        .filter((r) => r.owner_user_id === actorId)
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        )
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listForParent(threadId, actorId, limit) {
      return [...rows.values()]
        .filter((r) => r.parent_thread_id === threadId && r.owner_user_id === actorId)
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        )
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async readLastAssistantText() {
      return null;
    },
    async requeueInboxMessage() {},
    async readDurableTurn(ownerUserId, threadId) {
      return hooks.onReadDurableTurn
        ? hooks.onReadDurableTurn(ownerUserId, threadId)
        : null;
    },
    async sweepOrphans() {
      return { workers: 0, inbox: 0 };
    },
  };

  return {
    repo,
    rows,
    stats: () => ({ claimCalls, updateProgressCalls, settleAttempts, settleCalls }),
  };
}

function makeControl(onObserve?: () => void) {
  return {
    isActive: () => false,
    stop: async () => true,
    steer: async () => true,
    observe: () => {
      onObserve?.();
      return () => {};
    },
  } as never;
}

describe("workers lifecycle & concurrency", () => {
  test("pump() 单次原子 claimQueued 挂起期间并发 cancel() 立即拦截，绝不注册 observe 或启动回合", async () => {
    const workerId = "wrk-single-claim-cancel";
    let resolveClaim!: (ok: boolean) => void;
    let claimStarted!: () => void;
    const claimStartedPromise = new Promise<void>((res) => {
      claimStarted = res;
    });
    let observeCalls = 0;
    let runTurnCalls = 0;

    const { repo, rows, stats } = createInMemoryWorkerRepo(
      [makeWorkerRow({ id: workerId, status: "queued" })],
      {
        onClaimQueued: () => {
          claimStarted();
          return new Promise<boolean>((res) => {
            resolveClaim = res;
          });
        },
      },
    );

    const service = createWorkerService({
      repository: repo,
      isAdmissionClosed: async () => false,
      agentOfThread: async () => "bot-1",
      inbox: {
        enqueue: async () => ({ id: "inb-1" }) as never,
        withdraw: async () => {},
      } as never,
      control: makeControl(() => {
        observeCalls += 1;
      }),
      runTurn: async () => {
        runTurnCalls += 1;
        return { replyText: "should not run" };
      },
    });

    await service.recover();
    await claimStartedPromise;
    await service.cancel("thr-parent", workerId, "user-1", { quiet: true });
    resolveClaim(true);
    await sleep(30);

    expect(stats().claimCalls).toBe(1);
    expect(rows.get(workerId)?.status).toBe("cancelled");
    expect(observeCalls).toBe(0);
    expect(runTurnCalls).toBe(0);
  });

  test("并发触发多个 pump() 时同步互斥，严格遵守单用户 PER_USER_RUNNING=5 上限", async () => {
    const initialRows = Array.from({ length: 10 }, (_, idx) =>
      makeWorkerRow({
        id: `wrk-quota-${idx}`,
        thread_id: `thr-quota-${idx}`,
        title: `任务${idx}`,
        created_at: new Date(1700000000000 + idx * 1000),
      }),
    );
    const pendingTurns: Array<() => void> = [];
    const { repo, rows } = createInMemoryWorkerRepo(initialRows);

    const service = createWorkerService({
      repository: repo,
      isAdmissionClosed: async () => false,
      agentOfThread: async () => "bot-1",
      inbox: {
        enqueue: async () => ({ id: "inb-q" }) as never,
        withdraw: async () => {},
      } as never,
      control: makeControl(),
      runTurn: async () =>
        new Promise<{ replyText: string }>((resolve) => {
          pendingTurns.push(() => resolve({ replyText: "ok" }));
        }),
      deliverTurn: async () => ({ replyText: "delivered" }),
    });

    try {
      await Promise.all([
        service.recover(),
        service.recover(),
        service.recover(),
      ]);
      await sleep(40);

      const values = [...rows.values()];
      expect(values.filter((r) => r.status === "running")).toHaveLength(5);
      expect(values.filter((r) => r.status === "queued")).toHaveLength(5);
      expect(pendingTurns).toHaveLength(5);
    } finally {
      for (const row of rows.values()) {
        row.status = "cancelled";
      }
      for (const finishTurn of pendingTurns) finishTurn();
      await sleep(20);
    }
  });

  test("finish 失败期间读视图立刻叠加 pendingSettlements 终态，数据库恢复后仅交付一次且不覆盖 cancelled", async () => {
    for (const cancelledBeforeRecovery of [false, true]) {
      const workerId = `wrk-outage-${String(cancelledBeforeRecovery)}`;
      const siblingId = `wrk-sibling-${String(cancelledBeforeRecovery)}`;
      let finishOutage = true;
      let launchedSibling = false;
      const deliveredRoutines: string[] = [];

      const { repo, rows, stats } = createInMemoryWorkerRepo(
        [
          makeWorkerRow({
            id: workerId,
            status: "queued",
            created_at: new Date(1700000001000),
          }),
          makeWorkerRow({
            id: siblingId,
            status: "queued",
            created_at: new Date(1700000002000),
          }),
        ],
        {
          onSettleActive: async (id) => {
            if (id === workerId && finishOutage) {
              throw new Error("finish db outage");
            }
          },
        },
      );

      const service = createWorkerService({
        repository: repo,
        pumpRetryDelayMs: 20,
        isAdmissionClosed: async () => false,
        agentOfThread: async () => "bot-1",
        inbox: {
          enqueue: async (item: { message?: { id?: string } }) => {
            deliveredRoutines.push(String(item?.message?.id ?? ""));
            return { id: `inb-${workerId}` } as never;
          },
          withdraw: async () => {},
        } as never,
        control: makeControl(),
        runTurn: async (turn) => {
          if (turn.routineId === `worker:${siblingId}`) {
            launchedSibling = true;
          }
          return { replyText: `完成 ${turn.routineId}` };
        },
        deliverTurn: async (input: { routineId?: string }) => {
          deliveredRoutines.push(String(input.routineId ?? ""));
          return { replyText: "delivered" };
        },
      });

      await service.recover();
      for (let i = 0; i < 40 && stats().settleAttempts === 0; i++) {
        await sleep(10);
      }
      await sleep(20);

      expect(rows.get(workerId)?.status).toBe("running");
      const viewByGet = await service.get(workerId);
      const viewByParent = (await service.list("thr-parent", "user-1")).find(
        (v) => v.id === workerId,
      );
      const viewByOwner = (await service.listForOwner("user-1")).find(
        (v) => v.id === workerId,
      );
      expect(viewByGet?.status).toBe("done");
      expect(viewByGet?.step).toBeNull();
      expect(viewByGet?.finishedAt).not.toBeNull();
      expect(viewByParent?.status).toBe("done");
      expect(viewByOwner?.status).toBe("done");
      expect(
        deliveredRoutines.filter((id) => id === `worker:${workerId}`),
      ).toHaveLength(0);

      const attemptsBeforeRestore = stats().settleAttempts;
      if (cancelledBeforeRecovery) {
        const target = rows.get(workerId);
        if (target) target.status = "cancelled";
      }
      finishOutage = false;

      for (
        let i = 0;
        i < 80 &&
        (cancelledBeforeRecovery
          ? stats().settleAttempts <= attemptsBeforeRestore
          : rows.get(workerId)?.status === "running");
        i++
      ) {
        await sleep(10);
      }
      await sleep(30);

      if (cancelledBeforeRecovery) {
        expect(rows.get(workerId)?.status).toBe("cancelled");
        expect(
          deliveredRoutines.filter((id) => id === `worker:${workerId}`),
        ).toHaveLength(0);
      } else {
        expect(rows.get(workerId)?.status).toBe("done");
        expect(launchedSibling).toBe(true);
        expect(
          deliveredRoutines.filter((id) => id === `worker:${workerId}`),
        ).toHaveLength(1);
        await service.recover();
        await sleep(20);
        expect(
          deliveredRoutines.filter((id) => id === `worker:${workerId}`),
        ).toHaveLength(1);
      }
    }
  });

  test("pump() 扫描挂起期间二次唤醒在首次失败后自动补扫，且维护探测失败严格拒绝准入（0 unhandledRejection）", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      let queuedScanCalls = 0;
      let runTurnCalls = 0;
      let firstScanEntered!: () => void;
      const firstScanEnteredPromise = new Promise<void>((res) => {
        firstScanEntered = res;
      });
      let rejectFirstScan!: (err: Error) => void;
      const firstScanControlPromise = new Promise<never>((_res, rej) => {
        rejectFirstScan = rej;
      });

      const { repo, rows } = createInMemoryWorkerRepo(
        [makeWorkerRow({ id: "wrk-repump", status: "queued" })],
        {
          onListQueued: async (queued) => {
            queuedScanCalls += 1;
            if (queuedScanCalls === 1) {
              firstScanEntered();
              return firstScanControlPromise;
            }
            return queued;
          },
        },
      );

      const service = createWorkerService({
        repository: repo,
        pumpRetryDelayMs: 25,
        isAdmissionClosed: async () => false,
        agentOfThread: async () => "bot-1",
        inbox: {
          enqueue: async () => ({ id: "inb-repump" }) as never,
          withdraw: async () => {},
        } as never,
        control: makeControl(),
        runTurn: async () => {
          runTurnCalls += 1;
          return { replyText: "ok" };
        },
        deliverTurn: async () => ({ replyText: "delivered" }),
      });

      const p1 = service.recover();
      await firstScanEnteredPromise;
      const p2 = service.recover();
      rejectFirstScan(new Error("queued scan failed"));
      await Promise.all([p1, p2]);

      for (let i = 0; i < 60 && runTurnCalls === 0; i++) {
        await sleep(10);
      }
      await sleep(30);

      expect(queuedScanCalls).toBeGreaterThanOrEqual(2);
      expect(runTurnCalls).toBe(1);
      expect(rows.get("wrk-repump")?.status).toBe("done");
      expect(rejections).toEqual([]);

      const failClosedRepo = createInMemoryWorkerRepo([
        makeWorkerRow({ id: "wrk-fail-closed", status: "queued" }),
      ]);
      const probeFailService = createWorkerService({
        repository: failClosedRepo.repo,
        pumpRetryDelayMs: 60_000,
        isAdmissionClosed: async () => {
          throw new Error("maintenance probe down");
        },
        agentOfThread: async () => "bot-1",
        inbox: {
          enqueue: async () => ({}) as never,
          withdraw: async () => {},
        } as never,
        control: makeControl(),
        runTurn: async () => ({ replyText: "should not run" }),
      });
      await probeFailService.recover();
      await sleep(30);
      expect(failClosedRepo.stats().claimCalls).toBe(0);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("审批恢复终态写入失败后自动入队延迟重试，释放额度唤醒排队任务且保留最新 plan", async () => {
    for (const cancelledBeforeRetry of [false, true]) {
      const workerId = `wrk-approve-recover-${String(cancelledBeforeRetry)}`;
      const siblingId = `wrk-after-approve-${String(cancelledBeforeRetry)}`;
      let finishOutage = true;
      let siblingRuns = 0;
      const deliveredRoutines: string[] = [];

      const { repo, rows, stats } = createInMemoryWorkerRepo(
        [
          makeWorkerRow({
            id: workerId,
            status: "waiting",
            plan: [{ text: "审批前旧步骤", status: "current" }],
          }),
          makeWorkerRow({
            id: siblingId,
            status: "queued",
          }),
        ],
        {
          extraBusyForUser: { "user-1": 4 },
          onSettleActive: async (id) => {
            if (id === workerId && finishOutage) {
              throw new Error("recover finish outage");
            }
          },
          onReadDurableTurn: async (_owner, threadId) => {
            if (threadId !== `thr-${workerId}`) return null;
            await repo.updatePlanDirect(workerId, [
              { text: "审批续跑新步骤", status: "done" },
            ]);
            return {
              runId: "run-approve-1",
              status: "finished",
              replyText: "审批后完成",
            };
          },
        },
      );

      const service = createWorkerService({
        repository: repo,
        pumpRetryDelayMs: 15,
        isAdmissionClosed: async () => false,
        agentOfThread: async () => "bot-1",
        inbox: {
          enqueue: async (item: { message?: { id?: string } }) => {
            deliveredRoutines.push(String(item?.message?.id ?? ""));
            return { id: `inb-${workerId}` } as never;
          },
          withdraw: async () => {},
        } as never,
        control: makeControl(),
        runTurn: async () => {
          siblingRuns += 1;
          return { replyText: "sibling done" };
        },
        deliverTurn: async (input: { routineId?: string }) => {
          deliveredRoutines.push(String(input.routineId ?? ""));
          return { replyText: "delivered" };
        },
      });

      await service.recover();
      for (let i = 0; i < 40 && stats().settleAttempts === 0; i++) {
        await sleep(10);
      }
      expect(stats().settleAttempts).toBeGreaterThanOrEqual(1);
      expect(rows.get(workerId)?.status).toBe("waiting");
      expect(siblingRuns).toBe(0);

      const attemptsBeforeRestore = stats().settleAttempts;
      if (cancelledBeforeRetry) {
        const target = rows.get(workerId);
        if (target) target.status = "cancelled";
      }
      finishOutage = false;

      for (
        let i = 0;
        i < 80 &&
        (cancelledBeforeRetry
          ? stats().settleAttempts <= attemptsBeforeRestore
          : rows.get(siblingId)?.status !== "done");
        i++
      ) {
        await sleep(10);
      }
      await sleep(30);

      if (cancelledBeforeRetry) {
        expect(rows.get(workerId)?.status).toBe("cancelled");
        expect(stats().settleAttempts).toBeGreaterThanOrEqual(
          attemptsBeforeRestore + 1,
        );
        expect(
          deliveredRoutines.filter((id) => id === `worker:${workerId}`),
        ).toHaveLength(0);
      } else {
        expect(rows.get(workerId)?.status).toBe("done");
        const workerSettles = stats().settleCalls.filter(
          (call) => call.id === workerId,
        );
        expect(workerSettles.length).toBeGreaterThanOrEqual(2);
        expect(workerSettles.every((call) => call.plan === undefined)).toBe(
          true,
        );
        expect(rows.get(workerId)?.plan).toEqual([
          { text: "审批续跑新步骤", status: "done" },
        ]);
        expect(
          deliveredRoutines.filter((id) => id === `worker:${workerId}`),
        ).toHaveLength(1);
        expect(siblingRuns).toBe(1);
        expect(rows.get(siblingId)?.status).toBe("done");
      }
    }
  });

  test("并发 recover() 探测同一 worker 时受 recoveryProbing 互斥只结算一次，stopForAgent 释放名额后自动唤醒排队任务", async () => {
    const workerId = "wrk-concurrent-recover";
    const activeBotAId = "wrk-bot-a-running";
    const queuedId = "wrk-after-stop-agent";
    let probeCalls = 0;
    let releaseProbe!: () => void;
    let probeEntered!: () => void;
    const probeEnteredPromise = new Promise<void>((res) => {
      probeEntered = res;
    });
    const probeGate = new Promise<void>((res) => {
      releaseProbe = res;
    });
    let queuedRan = 0;

    const { repo, rows, stats } = createInMemoryWorkerRepo(
      [
        makeWorkerRow({ id: workerId, status: "running", agent_id: "bot-a" }),
        makeWorkerRow({
          id: activeBotAId,
          status: "running",
          agent_id: "bot-b",
        }),
        makeWorkerRow({
          id: queuedId,
          status: "queued",
          agent_id: "bot-b",
        }),
      ],
      {
        extraBusyForUser: { "user-1": 4 },
        onReadDurableTurn: async (_owner, threadId) => {
          if (threadId === `thr-${workerId}`) {
            probeCalls += 1;
            if (probeCalls === 1) probeEntered();
            await probeGate;
            return null;
          }
          if (threadId === `thr-${activeBotAId}`) {
            return { runId: "r-live", status: "running", replyText: "" };
          }
          return null;
        },
      },
    );

    const service = createWorkerService({
      repository: repo,
      isAdmissionClosed: async () => false,
      agentOfThread: async () => "bot-b",
      inbox: {
        enqueue: async () => ({ id: "inb-stop-agent" }) as never,
        withdraw: async () => {},
      } as never,
      control: makeControl(),
      runTurn: async () => {
        queuedRan += 1;
        return { replyText: "bot-b ok" };
      },
      deliverTurn: async () => ({ replyText: "delivered" }),
    });

    const r1 = service.recover();
    await probeEnteredPromise;
    const r2 = service.recover();
    releaseProbe();
    const counts = await Promise.all([r1, r2]);
    expect(probeCalls).toBe(1);
    expect(counts[0] + counts[1]).toBe(1);
    expect(
      stats().settleCalls.filter((call) => call.id === workerId),
    ).toHaveLength(1);
    await sleep(30);
    expect(queuedRan).toBe(0);

    const stoppedCount = await service.stopForAgent("bot-b");
    expect(stoppedCount).toBe(2);
    await sleep(30);
    expect(queuedRan).toBe(0);

    await repo.cancelActive(activeBotAId, null, false);
    const liveBotARow = makeWorkerRow({
      id: "wrk-bot-a-live",
      status: "running",
      agent_id: "bot-a",
    });
    const nextQueuedRow = makeWorkerRow({
      id: "wrk-next-queued",
      status: "queued",
      agent_id: "bot-b",
    });
    rows.set(liveBotARow.id, liveBotARow);
    rows.set(nextQueuedRow.id, nextQueuedRow);

    const stoppedA = await service.stopForAgent("bot-a");
    expect(stoppedA).toBe(1);
    await sleep(30);
    expect(queuedRan).toBe(1);
    expect(rows.get(nextQueuedRow.id)?.status).toBe("done");
  });
});
