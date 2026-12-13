import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import {
  executionDeadline,
  withCapacityFeedback,
} from "../conversations/capacity";
import {
  assertConversationAdmissionOpenAsync,
  conversationAdmissionClosedAsync,
} from "../conversations/maintenance";
import { reasonWithoutStatement } from "../db/query-failure";
import { LocalConversationError } from "../local-conversations";
import {
  buildWorkerDeliveryPayload,
  createWorkerStepObserver,
  evaluateNonActiveCancelOutcome,
  prepareWorkerQueuedInsert,
  waitForWorkerRelease,
} from "./lifecycle-helpers";
import {
  attachWorkerWaitingOrigin,
  buildWorkerLaunchForwardedProps,
} from "./origin-context";
import { createPgWorkerRepository, type WorkerRepository } from "./repository";
import { createDelegationTools, createWorkerTools } from "./tools";
import {
  ACTIVE_WORKER_STATUSES,
  buildWorkerUserMessage,
  CANCELLED_BY_USER,
  clipText,
  describeWorkerStep,
  extractWorkerTaskInput,
  frameWorkerTask,
  GLOBAL_RUNNING,
  initialStep,
  type LiveState,
  PER_USER_BACKLOG,
  PER_USER_RUNNING,
  type PendingSettlement,
  RESULT_LIMIT,
  stripWorkerMarkers,
  textOfContent,
  toWorkerView,
  WORKER_TIMEOUT_MS,
  type WorkerCancelOutcome,
  type WorkerPlanStep,
  type WorkerRow,
  type WorkerService,
  type WorkerServiceOptions,
  type WorkerStatus,
  type WorkerTaskInput,
  type WorkerUsageSummary,
  type WorkerView,
} from "./types";

export {
  buildWorkerUserMessage,
  CANCELLED_BY_USER,
  describeWorkerStep,
  extractWorkerTaskInput,
  frameWorkerTask,
  GLOBAL_RUNNING,
  initialStep,
  PER_USER_BACKLOG,
  PER_USER_RUNNING,
  RESULT_LIMIT,
  stripWorkerMarkers,
  WORKER_TIMEOUT_MS,
  type WorkerCancelOutcome,
  type WorkerPlanStep,
  type WorkerRepository,
  type WorkerService,
  type WorkerServiceOptions,
  type WorkerStatus,
  type WorkerTaskInput,
  type WorkerView,
};

const QUEUED_SCAN_LIMIT = 50;
const OWNER_LIST_LIMIT = 30;
const PARENT_LIST_LIMIT = 20;

export function createWorkerService(
  options: WorkerServiceOptions,
): WorkerService {
  const { inbox, control, runTurn } = options;
  const deliverTurn = options.deliverTurn ?? runTurn;
  const repo =
    options.repository ??
    (() => {
      if (!options.database) {
        throw new Error("createWorkerService requires database or repository");
      }
      return createPgWorkerRepository(options.database);
    })();
  let onChanged: ((userId: string) => void) | undefined;
  const emitChanged = (userId: string | null | undefined) => {
    if (!userId) return;
    try {
      onChanged?.(userId);
    } catch {
    }
  };

  const live = new Map<string, LiveState>();
  const pendingSettlements = new Map<string, PendingSettlement>();
  const inflightDispatches = new Map<string, Promise<WorkerView>>();
  let pumping = false;
  let repumpRequested = false;
  let deferredPump: ReturnType<typeof setTimeout> | undefined;
  let deferredPumpDelayMs = 0;
  const isAdmissionClosed =
    options.isAdmissionClosed ?? conversationAdmissionClosedAsync;
  const defaultRetryMs = Math.max(10, options.pumpRetryDelayMs ?? 1_000);
  const admissionRetryMs = Math.max(10, options.pumpRetryDelayMs ?? 5_000);

  const clearDeferredPump = () => {
    if (!deferredPump) return;
    clearTimeout(deferredPump);
    deferredPump = undefined;
    deferredPumpDelayMs = 0;
  };

  const scheduleDeferredPump = (delayMs = defaultRetryMs) => {
    if (deferredPump && deferredPumpDelayMs <= delayMs) return;
    clearDeferredPump();
    deferredPumpDelayMs = delayMs;
    deferredPump = setTimeout(() => {
      deferredPump = undefined;
      deferredPumpDelayMs = 0;
      void pump();
    }, delayMs);
    deferredPump.unref?.();
  };

  const clearLiveFlush = (state: LiveState) => {
    if (!state.flush) return;
    clearTimeout(state.flush);
    state.flush = undefined;
  };

  const teardownLive = (id: string) => {
    const state = live.get(id);
    if (!state) return;
    clearLiveFlush(state);
    state.unobserve?.();
    live.delete(id);
  };

  const recovering = new Set<string>();
  const recoveryProbing = new Set<string>();
  const recoveryWakers = new Map<string, () => void>();
  const wakeRecovery = (workerId: string) => {
    const wake = recoveryWakers.get(workerId);
    if (!wake) return;
    recoveryWakers.delete(workerId);
    wake();
  };

  const sleepRecovery = (workerId: string, delayMs: number) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (recoveryWakers.get(workerId) === done)
          recoveryWakers.delete(workerId);
        resolve();
      };
      const timer = setTimeout(done, delayMs);
      timer.unref?.();
      recoveryWakers.set(workerId, done);
    });

  const cancelLiveExecution = async (
    workerId: string,
    threadId: string,
    strict = false,
  ) => {
    const state = live.get(workerId);
    if (state) {
      state.cancelled = true;
      clearLiveFlush(state);
      state.controller.abort(new Error("cancelled"));
    }
    wakeRecovery(workerId);
    if (strict) {
      await control.stop({ threadId });
      await waitForWorkerRelease(state?.done);
      return;
    }
    await control.stop({ threadId }).catch(() => false);
  };

  const owned = async (id: string, actorId: string, threadId?: string) => {
    const found = await repo.findById(id);
    if (
      !found ||
      found.owner_user_id !== actorId ||
      (threadId && found.parent_thread_id !== threadId)
    ) {
      throw new LocalConversationError("后台任务不存在", 404);
    }
    return found;
  };

  const persistLive = (id: string) => {
    const state = live.get(id);
    if (!state) return;
    if (!state.claimed || state.flush) return;
    state.flush = setTimeout(() => {
      state.flush = undefined;
      if (live.get(id) !== state || !state.claimed) return;
      void repo
        .updateLiveProgress(id, state.step ?? null, state.plan ?? [])
        .then((updated) => {
          if (updated && live.get(id) === state) {
            emitChanged(state.ownerUserId);
          }
        })
        .catch(() => {});
    }, 800);
    state.flush.unref?.();
  };

  const finish = async (
    id: string,
    status: WorkerStatus,
    fields: { result?: string | null; error?: string | null },
    planOverride?: WorkerPlanStep[],
  ) => {
    const state = live.get(id);
    const plan = planOverride ?? state?.plan;
    const settled = await repo.settleActive(id, status, fields, plan);
    teardownLive(id);
    if (settled) emitChanged(settled.owner_user_id);
    return settled;
  };

  const settleOrQueue = async (
    id: string,
    status: WorkerStatus,
    fields: { result?: string | null; error?: string | null },
    planSnapshot?: WorkerPlanStep[],
    shouldDeliver = true,
    ownerUserId?: string,
  ): Promise<WorkerRow | null> => {
    const state = live.get(id);
    const plan = planSnapshot ?? state?.plan;
    const owner = ownerUserId ?? state?.ownerUserId;
    try {
      const settled = await finish(id, status, fields, plan);
      pendingSettlements.delete(id);
      return settled;
    } catch (finishErr) {
      console.warn(
        JSON.stringify({
          type: "worker-finish-deferred",
          worker: id,
          status,
          reason: reasonWithoutStatement(finishErr),
        }),
      );
      pendingSettlements.set(id, {
        status,
        fields,
        plan,
        shouldDeliver,
        finishedAt: new Date(),
      });
      emitChanged(owner);
      scheduleDeferredPump();
      return null;
    }
  };

  const flushPendingSettlements = async (): Promise<boolean> => {
    let allFlushed = true;
    for (const [id, pending] of [...pendingSettlements]) {
      try {
        const settled = await finish(
          id,
          pending.status,
          pending.fields,
          pending.plan,
        );
        pendingSettlements.delete(id);
        if (settled && pending.shouldDeliver !== false) {
          void deliver(settled).catch((error) =>
            console.warn("worker delivery failed", error),
          );
        }
      } catch {
        allFlushed = false;
      }
    }
    return allFlushed;
  };

  const deliver = async (worker: WorkerRow) => {
    const { messageId, deliveryMeta, message } =
      buildWorkerDeliveryPayload(worker);
    await repo.setResultMessageId(worker.id, messageId);
    if (worker.result_message_id !== messageId) {
      emitChanged(worker.owner_user_id);
    }
    const enqueue = () =>
      inbox.enqueue({
        threadId: worker.parent_thread_id,
        ownerUserId: worker.owner_user_id,
        message,
        kind: "worker_result",
        deliveryMode: "steer",
      });
    if (control.isActive(worker.parent_thread_id)) {
      await enqueue();
      if (control.isActive(worker.parent_thread_id)) return;
    }
    const agentId =
      (await options.agentOfThread(worker.parent_thread_id)) ?? worker.agent_id;
    try {
      await inbox.withdraw(worker.parent_thread_id, messageId);
      await deliverTurn({
        ownerUserId: worker.owner_user_id,
        routineId: `worker:${worker.id}`,
        agentId,
        threadId: worker.parent_thread_id,
        instruction: textOfContent(message),
        initiator: { kind: "routine", id: `worker:${worker.id}` },
        userMessage: message,
        forwardedProps: deliveryMeta.forwardedProps,
      });
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "worker-delivery-queued",
          worker: worker.id,
          reason: reasonWithoutStatement(error),
        }),
      );
      await repo.requeueInboxMessage(worker.parent_thread_id, messageId);
      await enqueue().catch(() => {});
    }
  };

  const launch = async (worker: WorkerRow, state: LiveState) => {
    let timer: ReturnType<typeof executionDeadline> | null = null;
    let finished: WorkerRow | null = null;
    let waiting = false;
    try {
      if (state.cancelled || state.controller.signal.aborted) {
        return;
      }
      state.unobserve = control.observe(
        worker.thread_id,
        createWorkerStepObserver(worker.id, state, persistLive),
      );
      timer = executionDeadline(WORKER_TIMEOUT_MS, () =>
        state.controller.abort(new Error("timeout")),
      );
      const outcome = await withCapacityFeedback(
        (capState) => {
          timer?.state(capState);
        },
        () =>
          runTurn({
            ownerUserId: worker.owner_user_id,
            routineId: `worker:${worker.id}`,
            agentId: worker.agent_id,
            threadId: worker.thread_id,
            instruction: worker.task,
            initiator: { kind: "routine", id: `worker:${worker.id}` },
            signal: state.controller.signal,
            userMessage: buildWorkerUserMessage(worker),
            forwardedProps: buildWorkerLaunchForwardedProps(worker),
          }),
      );
      if (state.cancelled || state.controller.signal.aborted) {
        pendingSettlements.delete(worker.id);
        finished = null;
        return;
      }
      const text = (
        (await repo.readLastAssistantText(worker.thread_id)) ?? outcome.replyText
      ).trim();
      if (state.plan?.length) {
        state.plan = state.plan.map((step) =>
          step.status === "current" || step.status === "pending"
            ? { ...step, status: "done" }
            : step,
        );
      }
      finished = await settleOrQueue(
        worker.id,
        "done",
        {
          result: clipText(text || "（任务做完了，但没有写结果。）", RESULT_LIMIT),
        },
        state.plan,
        true,
        worker.owner_user_id,
      );
    } catch (error) {
      const current = await repo.findById(worker.id).catch(() => null);
      if (
        state.cancelled ||
        current?.status === "cancelled" ||
        (state.controller.signal.aborted &&
          String(state.controller.signal.reason).includes("cancelled"))
      ) {
        pendingSettlements.delete(worker.id);
        finished = null;
      } else if (error instanceof HeadlessToolSuspension) {
        try {
          if (
            await repo.readDurableTurn(worker.owner_user_id, worker.thread_id)
          ) {
            waiting = true;
            clearLiveFlush(state);
            const origin = attachWorkerWaitingOrigin(error.waiting, worker);
            await repo.markWaiting(worker.id, state.plan);
            control.notifyWorkerWaiting?.(worker.parent_thread_id, {
              ...origin,
              requestId: error.waiting.requestId,
              kind: error.waiting.kind,
              message: error.message,
            });
            emitChanged(worker.owner_user_id);
          } else {
            finished = await settleOrQueue(
              worker.id,
              "failed",
              {
                error: `需要你确认一个操作才能继续（${error.message}）。请在「审批」里处理后，让我重新做这件事。`,
              },
              state.plan,
              true,
              worker.owner_user_id,
            );
          }
        } catch (suspErr) {
          finished = await settleOrQueue(
            worker.id,
            "failed",
            {
              error:
                suspErr instanceof Error
                  ? clipText(suspErr.message, 400)
                  : "后台任务等待审批时出错了。",
            },
            state.plan,
            true,
            worker.owner_user_id,
          );
        }
      } else if (
        state.controller.signal.aborted &&
        String(state.controller.signal.reason).includes("timeout")
      ) {
        finished = await settleOrQueue(
          worker.id,
          "failed",
          {
            error: `超过 ${WORKER_TIMEOUT_MS / 60_000} 分钟还没做完，已停止。`,
          },
          state.plan,
          true,
          worker.owner_user_id,
        );
      } else {
        finished = await settleOrQueue(
          worker.id,
          "failed",
          {
            error:
              error instanceof Error
                ? clipText(error.message, 400)
                : "后台任务出错了。",
          },
          state.plan,
          true,
          worker.owner_user_id,
        );
      }
    } finally {
      timer?.cancel();
      teardownLive(worker.id);
    }
    if (waiting) await service.recover();
    if (finished) {
      await deliver(finished).catch((error) =>
        console.warn("worker delivery failed", error),
      );
    }
  };

  const pump = async () => {
    if (pumping) {
      repumpRequested = true;
      return;
    }
    pumping = true;
    try {
      do {
        repumpRequested = false;
        clearDeferredPump();
        const settledAll = await flushPendingSettlements();
        let admissionClosed = true;
        try {
          admissionClosed = await isAdmissionClosed();
        } catch (error) {
          console.warn(
            JSON.stringify({
              type: "worker-admission-probe-failed",
              reason: reasonWithoutStatement(error),
            }),
          );
          scheduleDeferredPump(
            settledAll
              ? admissionRetryMs
              : Math.min(defaultRetryMs, admissionRetryMs),
          );
          return;
        }
        if (admissionClosed) {
          scheduleDeferredPump(
            settledAll
              ? admissionRetryMs
              : Math.min(defaultRetryMs, admissionRetryMs),
          );
          return;
        }
        for (;;) {
          const queued = await repo.listQueued(QUEUED_SCAN_LIMIT);
          if (!queued.length) break;
          const running = await repo.countActiveByOwner();
          const per = new Map(
            running.map((item) => [item.owner_user_id, item.n]),
          );
          let total = running.reduce((sum, item) => sum + item.n, 0);
          let launched = false;
          for (const worker of queued) {
            if (total >= GLOBAL_RUNNING) break;
            if ((per.get(worker.owner_user_id) ?? 0) >= PER_USER_RUNNING) {
              continue;
            }
            const firstStep = initialStep(worker.plan ?? []);
            const state: LiveState = {
              claimed: false,
              ownerUserId: worker.owner_user_id,
              controller: new AbortController(),
              step: firstStep,
              initialStep: firstStep,
              plan: worker.plan ?? [],
            };
            // 抢占前先登记活跃占位，确保并发 cancel() 能在 launch() 前拦截执行。
            live.set(worker.id, state);
            let claimed = false;
            try {
              claimed = await repo.claimQueued(worker.id, firstStep);
            } catch (claimErr) {
              teardownLive(worker.id);
              throw claimErr;
            }
            if (!claimed || state.cancelled || state.controller.signal.aborted) {
              teardownLive(worker.id);
              continue;
            }
            state.claimed = true;
            emitChanged(worker.owner_user_id);
            per.set(
              worker.owner_user_id,
              (per.get(worker.owner_user_id) ?? 0) + 1,
            );
            total++;
            launched = true;
            const runPromise = launch(worker, state)
              .catch((error) => console.warn("worker launch failed", error))
              .finally(() => void pump());
            state.done = runPromise.then(() => undefined);
          }
          if (!launched || total >= GLOBAL_RUNNING) break;
        }
        if (!settledAll) {
          scheduleDeferredPump();
        }
      } while (repumpRequested);
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "worker-pump-failed",
          reason: reasonWithoutStatement(error),
        }),
      );
      scheduleDeferredPump();
    } finally {
      pumping = false;
    }
  };

  const viewOf = (row: WorkerRow, usage?: WorkerUsageSummary) =>
    toWorkerView(row, live.get(row.id), pendingSettlements.get(row.id), usage);

  const viewsWithUsage = async (rows: readonly WorkerRow[]): Promise<WorkerView[]> => {
    if (rows.length === 0) return [];
    const usageMap = repo.readUsageByThreadIds
      ? await repo
          .readUsageByThreadIds(rows.map((row) => row.thread_id))
          .catch(() => new Map<string, WorkerUsageSummary>())
      : new Map<string, WorkerUsageSummary>();
    return rows.map((row) => viewOf(row, usageMap.get(row.thread_id)));
  };

  const service: WorkerService = {
    async ensure() {
      await repo.ensureTables();
    },

    async recover() {
      await flushPendingSettlements();
      const rows = await repo.listActiveForRecovery();
      let interrupted = 0;
      for (const worker of rows) {
        if (
          live.has(worker.id) ||
          recovering.has(worker.id) ||
          recoveryProbing.has(worker.id) ||
          pendingSettlements.has(worker.id)
        ) {
          continue;
        }
        recoveryProbing.add(worker.id);
        try {
          const execution = await repo.readDurableTurn(
            worker.owner_user_id,
            worker.thread_id,
          );
          if (execution) {
            recovering.add(worker.id);
            void (async () => {
              try {
                let lastObservedStatus: string = worker.status;
                let pollDelayMs = worker.status === "waiting" ? 5_000 : 2_000;
                for (;;) {
                  const current = await repo.findById(worker.id);
                  if (!current || !ACTIVE_WORKER_STATUSES.includes(current.status)) {
                    return;
                  }
                  const state = await repo.readDurableTurn(
                    worker.owner_user_id,
                    worker.thread_id,
                  );
                  if (
                    !state ||
                    state.status === "failed" ||
                    state.status === "finished"
                  ) {
                    const finished = await settleOrQueue(
                      worker.id,
                      state?.status === "finished" ? "done" : "failed",
                      state?.status === "finished"
                        ? {
                            result: clipText(
                              state.replyText || "（任务做完了，但没有文字结果。）",
                              RESULT_LIMIT,
                            ),
                          }
                        : {
                            error:
                              state?.error ??
                              "原执行记录不可用，请核对已有结果。",
                          },
                      undefined,
                      true,
                      worker.owner_user_id,
                    );
                    if (finished) {
                      void pump();
                      await deliver(finished).catch((error) =>
                        console.warn("worker delivery failed", error),
                      );
                    }
                    return;
                  }
                  if (state.status !== current.status) {
                    await repo.updateRecoveryStatus(worker.id, state.status);
                    emitChanged(worker.owner_user_id);
                  }
                  if (state.status !== lastObservedStatus) {
                    lastObservedStatus = state.status;
                    pollDelayMs = state.status === "waiting" ? 5_000 : 2_000;
                  } else {
                    const maxDelay = state.status === "waiting" ? 10_000 : 3_000;
                    pollDelayMs = Math.min(
                      maxDelay,
                      Math.round(pollDelayMs * 1.5),
                    );
                  }
                  await sleepRecovery(worker.id, pollDelayMs);
                }
              } catch (error) {
                console.warn(
                  JSON.stringify({
                    type: "worker-recovery-pending",
                    worker: worker.id,
                    reason: reasonWithoutStatement(error),
                  }),
                );
              } finally {
                recoveryWakers.delete(worker.id);
                recovering.delete(worker.id);
              }
            })();
          } else {
            const cleaned = await settleOrQueue(
              worker.id,
              "failed",
              {
                error:
                  "服务重启了，原执行无法恢复；请核对已有成果后再决定是否重试。",
              },
              undefined,
              false,
              worker.owner_user_id,
            );
            if (cleaned) interrupted++;
          }
        } finally {
          recoveryProbing.delete(worker.id);
        }
      }
      void pump();
      return interrupted;
    },

    async start(input) {
      const dispatchKey =
        typeof input.dispatchKey === "string" && input.dispatchKey.trim()
          ? input.dispatchKey.trim().slice(0, 256)
          : null;
      const runStart = async (): Promise<WorkerView> => {
        if (dispatchKey && repo.findByDispatchKey) {
          const existing = await repo.findByDispatchKey(dispatchKey);
          if (
            existing &&
            existing.owner_user_id === input.ownerUserId &&
            existing.parent_thread_id === input.parentThreadId
          ) {
            return viewOf(existing);
          }
        }
        await assertConversationAdmissionOpenAsync();
        const queuedInput = prepareWorkerQueuedInsert({
          ...input,
          dispatchKey,
        });
        const backlog = await repo.countActiveForOwner(input.ownerUserId);
        if (backlog >= PER_USER_BACKLOG) {
          throw new Error(
            `后台已经有 ${PER_USER_BACKLOG} 个任务没做完，等其中一个结束再委派。`,
          );
        }
        const inserted = await repo.insertQueued(queuedInput);
        if (!inserted) {
          if (dispatchKey && repo.findByDispatchKey) {
            const existing = await repo.findByDispatchKey(dispatchKey);
            if (
              existing &&
              existing.owner_user_id === input.ownerUserId &&
              existing.parent_thread_id === input.parentThreadId
            ) {
              return viewOf(existing);
            }
          }
          throw new Error("后台任务创建后没有返回记录。");
        }
        emitChanged(inserted.owner_user_id);
        void pump();
        return viewOf(inserted);
      };
      if (!dispatchKey) return runStart();
      const pending = inflightDispatches.get(dispatchKey);
      if (pending) return pending;
      const created = runStart().finally(() => {
        if (inflightDispatches.get(dispatchKey) === created) {
          inflightDispatches.delete(dispatchKey);
        }
      });
      inflightDispatches.set(dispatchKey, created);
      return created;
    },

    async get(id) {
      const found = await repo.findById(id);
      if (!found) return null;
      const [view] = await viewsWithUsage([found]);
      return view ?? viewOf(found);
    },

    async updatePlan(id, steps) {
      const clean = steps
        .slice(0, 10)
        .map((step) => ({
          text: clipText(String(step.text ?? "").trim(), 40),
          status: (["done", "current", "pending", "blocked"] as const).includes(
            step.status,
          )
            ? step.status
            : "pending",
        }))
        .filter((step) => step.text);
      const state = live.get(id);
      if (state?.claimed) {
        state.plan = clean;
        if (state.step === state.initialStep) {
          state.step = state.initialStep = initialStep(clean);
        }
        persistLive(id);
      } else {
        const ownerUserId = await repo.updatePlanDirect(id, clean);
        emitChanged(ownerUserId);
      }
    },

    async listForOwner(actorId) {
      const rows = await repo.listForOwner(actorId, OWNER_LIST_LIMIT);
      return viewsWithUsage(rows);
    },

    async list(threadId, actorId) {
      const rows = await repo.listForParent(
        threadId,
        actorId,
        PARENT_LIST_LIMIT,
      );
      return viewsWithUsage(rows.reverse());
    },

    async steer(threadId, workerId, actorId, text) {
      const found = await owned(workerId, actorId, threadId);
      if (found.status === "queued") {
        await repo.appendQueuedTask(workerId, `\n\n补充说明：${text}`);
        return;
      }
      if (found.status !== "running") {
        throw new LocalConversationError("这个任务已经结束了", 409);
      }
      await inbox.enqueue({
        threadId: found.thread_id,
        ownerUserId: actorId,
        message: {
          id: randomUUID(),
          role: "user",
          content: `补充说明（用户通过主对话发来）：${text}`,
        } as Message,
      });
    },

    async cancel(threadId, workerId, actorId, cancelOptions) {
      const found = await owned(workerId, actorId, threadId);
      const strict = cancelOptions?.strict === true;
      const nonActive = evaluateNonActiveCancelOutcome(
        found,
        found.status,
        pendingSettlements.get(workerId),
        strict,
      );
      if (nonActive) return nonActive;
      const announce = !cancelOptions?.quiet;
      const liveState = live.get(workerId);
      if (liveState) {
        liveState.cancelled = true;
        clearLiveFlush(liveState);
        liveState.controller.abort(new Error("cancelled"));
      }
      const stopped = await repo.cancelActive(
        workerId,
        announce ? CANCELLED_BY_USER : null,
        announce,
      );
      if (!stopped) {
        const after = await repo.findById(workerId);
        return (
          evaluateNonActiveCancelOutcome(after, found.status, undefined, strict) ?? {
            cancelled: false,
            status: after?.status ?? found.status,
            irreversible: true,
          }
        );
      }
      pendingSettlements.delete(workerId);
      emitChanged(stopped.owner_user_id);
      await cancelLiveExecution(workerId, found.thread_id, strict);
      void pump();
      if (announce && stopped) {
        void deliver(stopped).catch((error) =>
          console.warn("worker stop notice failed", error),
        );
      }
      return {
        cancelled: true,
        status: "cancelled",
        irreversible: false,
      };
    },

    async stopForAgent(agentId) {
      const rows = await repo.cancelActiveForAgent(agentId);
      for (const stopped of rows) {
        pendingSettlements.delete(stopped.id);
        await cancelLiveExecution(stopped.id, stopped.thread_id);
      }
      for (const ownerId of new Set(rows.map((r) => r.owner_user_id))) {
        emitChanged(ownerId);
      }
      if (rows.length > 0) void pump();
      return rows.length;
    },

    setOnChanged(fn) {
      onChanged = fn;
    },

    async sweepOrphans() {
      return repo.sweepOrphans();
    },

    workerTools(workerId) {
      return createWorkerTools(service, workerId);
    },

    delegationTools(input) {
      return createDelegationTools(service, input);
    },
  };
  return service;
}
