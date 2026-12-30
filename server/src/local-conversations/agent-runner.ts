import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { Observable, ReplaySubject, Subject } from "rxjs";
import { concatMap, take } from "rxjs/operators";
import {
  capConnectMessages,
  snapshotSince,
} from "../../../shared/connect-snapshot";
import type {
  QueueHoldReason,
  StatusSnapshot,
  TriageExecutionPhase,
  TurnHandoffEventPayload,
} from "../../../shared/interaction-protocol";
import { RunTimer } from "../agents/run-timing";
import { buildStopSummaryFromDb } from "../agents/stop-summary";
import { cancelPendingConfirmations } from "../confirmations/service";
import {
  CAPACITY_WAIT_MESSAGE,
  createExecutionCapacity,
  reportCapacityState,
} from "../conversations/capacity";
import { createConversationCommands } from "../conversations/commands";
import { agentAcknowledgesStop } from "../conversations/dsh-settlement-kernel";
import { stripInboxContext } from "../conversations/inbox-message";
import { createConversationInteractions } from "../conversations/interactions";
import { assertConversationAdmissionOpen } from "../conversations/maintenance";
import {
  type ActiveTurnTriageContext,
  type DemoteActiveTurnResult,
  readMidTurnControl,
} from "../conversations/mid-turn-control";
import { createDshRunJournal } from "../conversations/run-journal";
import {
  type AgentRunnerConnectRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
  type ConversationRunner,
  createEventLifecycles,
} from "../conversations/runner";
import { imageDimsFor } from "../image-dims";
import { logger } from "../lib/logger";
import { sanitizeWireEvent } from "../lib/wire-events";
import { messageTimestampsFor } from "../message-timestamps";
import { publicErrorMessage } from "../public-error";
import { beginTurn } from "../runtime/quiesce";
import { annotateMessagesWithBranches } from "../thread-branches";
import {
  classifyMidTurnIntent,
  type InboxItem,
  isWorkerResult,
  type ThreadInbox,
  textOfMessage,
} from "../thread-inbox";
import { dropTombstoned, tombstones } from "../thread-truncate";
import { cancelVaultForRun } from "../vault/service";
import type { LocalConversationClient } from "./conversation-client";
import type { ConversationStore, EventRow } from "./conversation-store";
import { LocalConversationError } from "./message-preparation";
import { executeRun, type RunExecutionHost } from "./run-execution";
import {
  type ActiveRun,
  type DemoteTarget,
  FRONTEND_CLOSE_GIVE_UP_MS,
  type FrontendRelay,
  type LiveEvent,
  type PendingQueuedDrain,
  pendingFrontendCalls,
  RESUME_WAIT_MS,
  STOP_GRACE_MS,
  withRunStartedAck,
} from "./run-support";

const PENDING_HANDOFF_TTL_MS = 5_000;
/** 中途接入时补看的在途回合步骤事件上限（借鉴 OpenBot #41325；只回放步骤类小事件）。 */
const CONNECT_RUN_HISTORY_EVENT_LIMIT = 200;

type PendingHandoffWaiter = {
  nextRunId: string;
  ready: Promise<void>;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
};

export type WorkerWaitingNotice = {
  workerId: string;
  title: string;
  originTaskId: string;
  originTaskTitle: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  replyToMessageId: string | null;
  replyToExcerpt: string | null;
  requestId?: string;
  kind?: string;
  message?: string;
};

export class PostgresAgentRunner implements ConversationRunner {
  readonly ownsThreadLease = true;
  private readonly active = new Map<string, ActiveRun>();
  /** Runs started by server-side queue drain / demote handoff (not an explicit user turn). */
  private readonly serverDispatchedRuns = new Set<string>();
  /** 全局单调递增栅栏代次，彻底替代无限增长的 threadEpochs Map。 */
  private nextEpoch = 0;
  /** Kept between wire runs, until all dispatched frontend results arrive or the turn is stopped. */
  private readonly frontend = new Map<string, FrontendRelay>();
  /** Observers of persisted capacity waits, not execution slots or thread owners. */
  private readonly capacityWaits = new Map<string, ReplaySubject<BaseEvent>>();
  private clearFrontend(threadId: string): FrontendRelay | undefined {
    const relay = this.frontend.get(threadId);
    if (relay) clearTimeout(relay.timer);
    this.frontend.delete(threadId);
    return relay;
  }
  /** Keep the old relay busy until its durable pause is committed, before any fresh turn starts. */
  private closeFrontend(
    threadId: string,
    relay: FrontendRelay,
    outcome: "owed" | "stopped",
    recordStop = false,
  ): Promise<void> {
    if (relay.closing) return relay.closing;
    clearTimeout(relay.timer);
    relay.closing = (async () => {
      const giveUpAt = Date.now() + FRONTEND_CLOSE_GIVE_UP_MS;
      while (this.frontend.get(threadId) === relay) {
        try {
          // These state transitions are idempotent, including an unknown COMMIT result.
          for (const runId of relay.inboxRunIds)
            await this.inbox.settle(threadId, runId, outcome);
          if (recordStop)
            await this.store.database.$client.unsafe(
              "UPDATE chisabot_local_runs SET status = 'stopped', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [threadId, relay.runId],
            );
          if (this.frontend.get(threadId) === relay)
            this.clearFrontend(threadId);
          return;
        } catch (error) {
          if (Date.now() >= giveUpAt) {
            /*
             * 收尾写可以重试但不是没有上限：以前每秒重试、永不落地，等它的 /run 全部静默吊死，
             * 这条对话看起来永远忙碌。到点让位：腾出槽位让新回合进得来；
             * 没收尾的收件箱行维持原状（queued 的由下一轮 claim 读走，read 的留痕可查）。
             */
            logger.warn(
              JSON.stringify({
                type: "frontend-close-gave-up",
                threadId,
                runId: relay.runId,
                outcome,
                error: publicErrorMessage(error, "unknown").slice(0, 200),
              }),
            );
            if (this.frontend.get(threadId) === relay)
              this.clearFrontend(threadId);
            return;
          }
          // The database bounds each attempt. Keep one closing owner while it recovers;
          // retry only inbox/Stop bookkeeping, never a model request or tool execution.
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
        }
      }
    })();
    return relay.closing;
  }
  private pendingFrontend(
    entry: ActiveRun,
    tools: readonly { name: string }[],
  ): string[] {
    const fresh = entry.agent.messages.filter(
      (message) => !entry.inputMessageIds.has(message.id),
    );
    return pendingFrontendCalls(fresh, tools);
  }
  private readonly observers = new Map<
    string,
    Set<(event: BaseEvent) => void>
  >();
  /** 串行化单对话的打断 / 转后台 / 停止交接，防止与自然结束并发竞态。 */
  private readonly handoffLocks = new Map<string, Promise<unknown>>();
  /** 桥接 Run A 释放租约与服务端派生 Run B 抢占之间的 50–150ms 空窗（有界 5s TTL）。 */
  private readonly pendingHandoffs = new Map<string, PendingHandoffWaiter>();
  private readonly runCommittedListeners: {
    id: number;
    priority: number;
    listener: (event: {
      threadId: string;
      runId: string;
      pendingQueuedDrain?: PendingQueuedDrain;
    }) => void;
  }[] = [];
  private readonly postDemoteListeners: ((event: {
    threadId: string;
    runId: string;
    demoteTarget: DemoteTarget;
  }) => void)[] = [];
  private demoteStagingHooks?: {
    activateStagingWorkerInTx?: NonNullable<
      RunExecutionHost["activateStagingWorkerInTx"]
    >;
    discardStagingWorker?: NonNullable<
      RunExecutionHost["discardStagingWorker"]
    >;
  };
  private queueDrainHooks?: {
    prepareQueuedDrain?: NonNullable<RunExecutionHost["prepareQueuedDrain"]>;
    hasQueueDrainer?: () => boolean;
  };
  private nextRunCommittedListenerId = 0;
  private legacyRunCommittedDispose?: () => void;
  private readonly executionHost: RunExecutionHost;

  /**
   * 注册 canonical run 提交完成（finished + 租约释放）后的有序多订阅回调。
   * 优先级数值越小越先执行（如 `coreSessionLedger` 使用 `priority: 0`，队列/交接调度器使用 `priority: 10`）；
   * 同优先级按注册先后执行；单个订阅者抛错不影响后续订阅者。
   */
  addRunCommittedListener(
    listener: (event: {
      threadId: string;
      runId: string;
      pendingQueuedDrain?: PendingQueuedDrain;
    }) => void,
    options?: { priority?: number },
  ): () => void {
    const priority =
      typeof options?.priority === "number" && Number.isFinite(options.priority)
        ? options.priority
        : 100;
    const entry = {
      id: ++this.nextRunCommittedListenerId,
      priority,
      listener,
    };
    this.runCommittedListeners.push(entry);
    this.runCommittedListeners.sort(
      (a, b) => a.priority - b.priority || a.id - b.id,
    );
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.runCommittedListeners.indexOf(entry);
      if (idx >= 0) this.runCommittedListeners.splice(idx, 1);
    };
  }

  /** 注册原任务安全转后台（local_runs='demoted' + 租约释放）后的后置调度回调（独立于 onRunCommitted）。 */
  addPostDemoteListener(
    listener: (event: {
      threadId: string;
      runId: string;
      demoteTarget: DemoteTarget;
    }) => void,
  ): () => void {
    this.postDemoteListeners.push(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.postDemoteListeners.indexOf(listener);
      if (idx >= 0) this.postDemoteListeners.splice(idx, 1);
    };
  }

  setDemoteStagingHooks(
    hooks:
      | {
          activateStagingWorkerInTx?: NonNullable<
            RunExecutionHost["activateStagingWorkerInTx"]
          >;
          discardStagingWorker?: NonNullable<
            RunExecutionHost["discardStagingWorker"]
          >;
        }
      | undefined,
  ): void {
    this.demoteStagingHooks = hooks;
  }

  setQueueDrainHooks(
    hooks:
      | {
          prepareQueuedDrain?: NonNullable<
            RunExecutionHost["prepareQueuedDrain"]
          >;
          hasQueueDrainer?: () => boolean;
        }
      | undefined,
  ): void {
    this.queueDrainHooks = hooks;
  }

  /** 向后兼容旧单槽注册接口；新代码应优先调用 `addRunCommittedListener`。 */
  setRunCommittedListener(
    listener:
      | ((event: { threadId: string; runId: string }) => void)
      | undefined,
  ): void {
    this.legacyRunCommittedDispose?.();
    this.legacyRunCommittedDispose = undefined;
    if (listener) {
      this.legacyRunCommittedDispose = this.addRunCommittedListener(listener, {
        priority: 0,
      });
    }
  }

  private dispatchRunCommitted(event: {
    threadId: string;
    runId: string;
    pendingQueuedDrain?: PendingQueuedDrain;
  }): void {
    for (const item of [...this.runCommittedListeners]) {
      try {
        item.listener(event);
      } catch {
        /* post-commit listener must never disrupt subsequent subscribers or run completion */
      }
    }
  }

  private dispatchPostDemote(event: {
    threadId: string;
    runId: string;
    demoteTarget: DemoteTarget;
  }): void {
    for (const listener of [...this.postDemoteListeners]) {
      try {
        listener(event);
      } catch {
        /* post-demote listener must never disrupt run completion */
      }
    }
  }

  /** 按 threadId 串行化交接决策，杜绝自然结束、Stop 与转后台的并发竞态。 */
  async withHandoffLock<T>(
    threadId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.handoffLocks.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.handoffLocks.set(threadId, next);
    try {
      return await next;
    } finally {
      if (this.handoffLocks.get(threadId) === next) {
        this.handoffLocks.delete(threadId);
      }
    }
  }

  /** 登记即将启动的下一回合 nextRunId，供 connect() 零空窗桥接（有界 5s TTL）。 */
  registerPendingHandoff(threadId: string, nextRunId: string): void {
    const existing = this.pendingHandoffs.get(threadId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.resolve();
    }
    let resolveFn = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    const waiter: PendingHandoffWaiter = {
      nextRunId,
      ready,
      resolve: () => {
        clearTimeout(waiter.timer);
        if (this.pendingHandoffs.get(threadId) === waiter) {
          this.pendingHandoffs.delete(threadId);
        }
        resolveFn();
      },
      timer: setTimeout(() => {
        waiter.resolve();
      }, PENDING_HANDOFF_TTL_MS),
    };
    waiter.timer.unref?.();
    this.pendingHandoffs.set(threadId, waiter);
  }

  resolvePendingHandoff(threadId: string, runId?: string): void {
    const waiter = this.pendingHandoffs.get(threadId);
    if (!waiter) return;
    if (runId && waiter.nextRunId !== runId) return;
    waiter.resolve();
  }

  constructor(
    private readonly store: ConversationStore,
    private readonly client: LocalConversationClient,
    readonly inbox: ThreadInbox,
  ) {
    this.executionHost = {
      active: this.active,
      frontend: this.frontend,
      observers: this.observers,
      store,
      client,
      inbox,
      onRunCommitted: (event) => this.dispatchRunCommitted(event),
      onPostDemoteHandoff: (event) => this.dispatchPostDemote(event),
      activateStagingWorkerInTx: (tx, workerId, mode) =>
        this.demoteStagingHooks?.activateStagingWorkerInTx
          ? this.demoteStagingHooks.activateStagingWorkerInTx(
              tx,
              workerId,
              mode,
            )
          : Promise.resolve(),
      discardStagingWorker: (workerId, reason) =>
        this.demoteStagingHooks?.discardStagingWorker
          ? this.demoteStagingHooks.discardStagingWorker(workerId, reason)
          : Promise.resolve(),
      prepareQueuedDrain: (threadId, ownerUserId) =>
        this.queueDrainHooks?.prepareQueuedDrain
          ? this.queueDrainHooks.prepareQueuedDrain(threadId, ownerUserId)
          : Promise.resolve(null),
      hasQueueDrainer: () => Boolean(this.queueDrainHooks?.hasQueueDrainer?.()),
      clearFrontend: (threadId) => this.clearFrontend(threadId),
      closeFrontend: (threadId, relay, outcome, recordStop) =>
        this.closeFrontend(threadId, relay, outcome, recordStop),
      pendingFrontend: (entry, tools) => this.pendingFrontend(entry, tools),
      steerActive: (threadId, message, options) =>
        this.steerActive(threadId, message, options),
    };
  }

  /** Includes browser tools running between two server requests in the same logical turn. */
  isActive(threadId: string): boolean {
    return this.active.has(threadId) || this.frontend.has(threadId);
  }

  activeRunId(threadId: string) {
    return (
      this.active.get(threadId)?.runId ?? this.frontend.get(threadId)?.runId
    );
  }

  /** Stop was accepted for the running turn; it is only winding down (CB-104). */
  isStopping(threadId: string): boolean {
    return Boolean(this.active.get(threadId)?.stopped);
  }

  /**
   * 用户在运行中途发来「打断之前需求的新指令」（classifyMidTurnIntent === "interrupt"）：
   * 立即中止当前正在执行的分段（停掉旧方向的模型生成和工具调用），不把整轮标成 stopped，
   * 让分段循环立刻进入下一段读取收件箱里的新指令并执行。
   */
  interruptSegment(threadId: string): boolean {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return false;
    entry.segmentInterrupted = true;
    try {
      entry.segmentAbort?.abort(new Error("segment_interrupted_by_user"));
    } catch {
      /* ignore */
    }
    try {
      entry.agent.abortRun();
    } catch {
      /* ignore */
    }
    return true;
  }

  /** 在活跃回合内存态登记一条已正式落库的直插用户消息，防止运行中 checkpoint/finalize 将其覆盖丢失。 */
  recordPersistedUserMessage(threadId: string, message: Message): void {
    const entry = this.active.get(threadId);
    if (!entry) return;
    const clean = stripInboxContext(message);
    const idx = entry.persistedTranscriptMessages.findIndex(
      (item) => item.id === clean.id,
    );
    if (idx >= 0) {
      entry.persistedTranscriptMessages[idx] = clean;
    } else {
      entry.persistedTranscriptMessages.push(clean);
    }
  }

  removePersistedUserMessage(threadId: string, messageId: string): void {
    const entry = this.active.get(threadId);
    if (!entry) return;
    const idx = entry.persistedTranscriptMessages.findIndex(
      (item) => item.id === messageId,
    );
    if (idx >= 0) {
      entry.persistedTranscriptMessages.splice(idx, 1);
    }
  }

  /** 将一条补充指令即时引导进正在运行的回合（DSH 走阶段感知抢占且绝不裸切分段；Classic 写工具/审批期绝不强切）。 */
  async steerActive(
    threadId: string,
    message: Message,
    options?: { mode?: "steer" | "queue"; forceCut?: boolean },
  ): Promise<{ action: "cut" | "next-step" | "segment-cut" | "queued" }> {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return { action: "queued" };
    const mode = options?.mode ?? "steer";
    if (isWorkerResult(message)) {
      entry.onDeliveryInjected?.(message);
    }
    const control = readMidTurnControl(entry.agent);
    if (control?.pushMidTurn) {
      const result = await control.pushMidTurn({
        id: message.id,
        message,
        mode,
      });
      if (result.delivered) {
        await this.inbox
          .merge(threadId, entry.runId, [message.id])
          .catch(() => {});
        return { action: result.action ?? "queued" };
      }
      // DSH 下绝不裸调 interruptSegment()（否则会 abortRun 破坏 chisabot_dsh_runs 状态），
      // 保留在收件箱由 pre-step /steer 或后续分段安全消费。
      return { action: "queued" };
    }
    if (mode === "queue") {
      return { action: "queued" };
    }
    // LangGraph 红线（Classic 修复）：写工具或审批阻塞期绝不强切分段，等待当前写操作安全返回后在步边界注入。
    const activePhase = this.inspectActivePhase(threadId);
    if (
      activePhase === "write_tool" ||
      activePhase === "waiting_approval" ||
      activePhase === "frontend_handoff"
    ) {
      return { action: "queued" };
    }
    // Classic 内核：显式 AI 路由切入（forceCut）或极窄无歧义硬急停切分分段；其余插话留给 steerLanguageModel 软注入。
    if (
      !options?.forceCut &&
      classifyMidTurnIntent(textOfMessage(message)) !== "interrupt"
    ) {
      return { action: "queued" };
    }
    return this.interruptSegment(threadId)
      ? { action: "segment-cut" }
      : { action: "queued" };
  }

  /** 同步更新运行中会话待处理队列里的某条消息。 */
  async updateActiveQueueItem(
    threadId: string,
    input: {
      itemId: string;
      action:
        | { kind: "steer" }
        | { kind: "remove" }
        | { kind: "edit"; text: string };
    },
  ): Promise<{
    updated: boolean;
    action?: "cut" | "next-step" | "queued";
  }> {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return { updated: false };
    const control = readMidTurnControl(entry.agent);
    if (control?.updateMidTurnQueue) {
      return control.updateMidTurnQueue(input);
    }
    return { updated: false };
  }

  /** 查询当前活跃回合的执行阶段（含 frontend_handoff 与 external_core；零 DB 查询、绝不触碰租约）。 */
  inspectActivePhase(threadId: string): TriageExecutionPhase {
    if (this.frontend.has(threadId)) return "frontend_handoff";
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return "boundary";
    const control = readMidTurnControl(entry.agent);
    if (control) {
      try {
        return control.inspectExecutionPhase();
      } catch {
        return "boundary";
      }
    }
    return "boundary";
  }

  /** 零 DB 查询提取当前活跃主回合完整分诊上下文（覆盖 DSH / Classic / FrontendRelay / ProviderCore）。 */
  inspectActiveContext(
    threadId: string,
    options?: { activeWorkersCount?: number; workerBacklogFull?: boolean },
  ): ActiveTurnTriageContext | null {
    const now = Date.now();
    const activeWorkersCount = options?.activeWorkersCount ?? 0;
    const workerBacklogFull = Boolean(options?.workerBacklogFull);
    const relay = this.frontend.get(threadId);
    if (relay) {
      const elapsedMs = Math.max(0, now - relay.startedAtMs);
      return {
        runId: relay.runId,
        phase: "frontend_handoff",
        kernel: "classic",
        currentTaskGoal: relay.currentTaskGoal,
        originMessageId: relay.originMessageId,
        originMessageExcerpt: relay.originMessageExcerpt,
        recentTools: [
          {
            name: "frontend_tool",
            effect: "write",
            status: "running",
            elapsedMs,
          },
        ],
        partialOutputExcerpt: "",
        elapsedMs,
        msSinceLastEvent: elapsedMs,
        msSinceAttemptStart: elapsedMs,
        hasEmittedFirstChunkInAttempt: true,
        activeWorkersCount,
        canDemoteCurrent: false,
        canDelegateNew: !workerBacklogFull,
        demoteBlockReason: "frontend_handoff",
      };
    }
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return null;
    const control = readMidTurnControl(entry.agent);
    const inner = control?.inspectActiveContext?.() ?? null;
    const phase = inner?.phase ?? this.inspectActivePhase(threadId);
    const kernel = inner?.kernel ?? control?.kernel ?? "classic";
    const demoteBlockReason = entry.demoteTarget
      ? ("handoff_in_progress" as const)
      : workerBacklogFull
        ? ("worker_backlog_full" as const)
        : undefined;
    return {
      runId: entry.runId,
      phase,
      kernel,
      currentTaskGoal: entry.currentTaskGoal,
      originMessageId: entry.originMessageId,
      originMessageExcerpt: entry.originMessageExcerpt,
      recentTools: inner?.recentTools ?? entry.recentTools,
      partialOutputExcerpt:
        inner?.partialOutputExcerpt ?? entry.visiblePartialText.slice(-600),
      elapsedMs: inner?.elapsedMs ?? Math.max(0, now - entry.startedAtMs),
      msSinceLastEvent:
        inner?.msSinceLastEvent ?? Math.max(0, now - entry.lastEventAtMs),
      msSinceAttemptStart:
        inner?.msSinceAttemptStart ??
        Math.max(0, now - entry.attemptStartedAtMs),
      hasEmittedFirstChunkInAttempt:
        inner?.hasEmittedFirstChunkInAttempt ??
        entry.hasEmittedFirstChunkInAttempt,
      waitingApprovalRequestId: inner?.waitingApprovalRequestId ?? null,
      workspaceLockKey: inner?.workspaceLockKey ?? null,
      activeWorkersCount,
      canDemoteCurrent: !demoteBlockReason,
      canDelegateNew: !workerBacklogFull,
      ...(demoteBlockReason ? { demoteBlockReason } : {}),
    };
  }

  /** 启动当前活跃主回合的转后台降级（支持 DSH / Classic / ProviderCore）。 */
  async initiateDemoteActive(
    threadId: string,
    target: DemoteTarget,
  ): Promise<DemoteActiveTurnResult> {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) {
      return { accepted: false, reason: "no_active_run" };
    }
    if (entry.demoteTarget) {
      return { accepted: false, reason: "demote_already_in_progress" };
    }
    entry.demoteTarget = target;
    const control = readMidTurnControl(entry.agent);
    if (control?.demoteActiveTurn) {
      const result = await control.demoteActiveTurn({
        workerId: target.workerId,
        replacedByMessageId: target.replacedByMessageId,
        ...(target.rationaleZh ? { reason: target.rationaleZh } : {}),
      });
      if (!result.accepted) {
        entry.demoteTarget = undefined;
      } else {
        if (result.mode) entry.demoteTarget.mode = result.mode;
        entry.demoteTarget.deferredToSafeBoundary = Boolean(
          result.deferredToSafeBoundary,
        );
      }
      return result;
    }
    const phase = this.inspectActivePhase(threadId);
    if (phase === "write_tool" || phase === "waiting_approval") {
      entry.demoteTarget.deferredToSafeBoundary = true;
      return {
        accepted: true,
        mode: "snapshot_handoff",
        deferredToSafeBoundary: true,
        visiblePartialText: entry.visiblePartialText.slice(-600),
      };
    }
    try {
      entry.segmentAbort?.abort("chisabot/demote");
    } catch {
      /* ignore */
    }
    try {
      entry.agent.abortRun();
    } catch {
      /* ignore */
    }
    return {
      accepted: true,
      mode: "snapshot_handoff",
      deferredToSafeBoundary: false,
      visiblePartialText: entry.visiblePartialText.slice(-600),
    };
  }

  /** 向当前对话的实时流与旁听者广播规范点号自定义事件（纯事件，零锁、零 DB 写）。 */
  emitThreadEvent(threadId: string, event: BaseEvent): void {
    const listeners = this.observers.get(threadId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          /* ignore */
        }
      }
    }
    const active = this.active.get(threadId);
    if (active && !active.stopped) {
      active.live.next({
        sequence: null,
        liveOrder: ++active.liveOrder,
        event,
      });
    }
  }

  emitInboxUpdated(
    threadId: string,
    items: readonly InboxItem[],
    heldReason: QueueHoldReason | null = null,
  ): void {
    this.emitThreadEvent(threadId, {
      type: EventType.CUSTOM,
      name: "chisabot.inbox.updated",
      value: { threadId, items, heldReason },
    } as BaseEvent);
  }

  emitTurnHandoff(threadId: string, payload: TurnHandoffEventPayload): void {
    this.emitThreadEvent(threadId, {
      type: EventType.CUSTOM,
      name: "chisabot.turn.handoff",
      value: payload,
    } as BaseEvent);
  }

  emitStatusReply(
    threadId: string,
    payload: StatusSnapshot & {
      threadId: string;
      messageId: string;
      text?: string;
      statusSnapshot?: StatusSnapshot;
      phaseLabel?: string;
      summary?: string;
      deepThinkingNotice?: boolean;
      approvalNudge?: boolean;
      recommendedActions?: readonly string[];
    },
  ): void {
    this.emitThreadEvent(threadId, {
      type: EventType.CUSTOM,
      name: "chisabot.turn.status_reply",
      value: payload,
    } as BaseEvent);
  }

  emitWorkerStatus(
    threadId: string,
    payload: {
      threadId: string;
      workerId: string;
      status: string;
      step?: string | null;
      summary?: string | null;
      originKind: "delegated" | "demoted_turn";
      demotedFromRunId?: string | null;
      demotedFromMessageId?: string | null;
      resultMessageId?: string | null;
    },
  ): void {
    this.emitThreadEvent(threadId, {
      type: EventType.CUSTOM,
      name: "chisabot.worker.status",
      value: payload,
    } as BaseEvent);
  }

  /** 向父对话广播后台任务等待审批的来源归属通知（纯事件，零锁、零 DB 写）。 */
  notifyWorkerWaiting(parentThreadId: string, info: WorkerWaitingNotice): void {
    this.emitThreadEvent(parentThreadId, {
      type: EventType.CUSTOM,
      name: "chisabot.worker.waiting",
      value: info,
    } as BaseEvent);
  }

  /** 在进程内旁听一个对话的事件（后台任务卡片读它的步骤）。返回取消函数。 */
  observe(threadId: string, listener: (event: BaseEvent) => void): () => void {
    let set = this.observers.get(threadId);
    if (!set) {
      set = new Set();
      this.observers.set(threadId, set);
    }
    const listeners = set;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.observers.get(threadId) === listeners)
        this.observers.delete(threadId);
    };
  }

  /**
   * 等一个收尾中的承诺落地后重进 run()（内存回合 done / 前端接力 closing）。等待必须有界：
   * 以前死等，closing 卡住时这条请求在流上一片死寂；超时如实报错——此刻消息确实没被受理，
   * 让浏览器去重发，而不是陪着一个可能死掉的前置承诺挂下去。
   */
  private resumeAfter(
    request: AgentRunnerRunRequest,
    pending: Promise<unknown>,
  ): Observable<BaseEvent> {
    return withRunStartedAck(
      request,
      request.input.runId,
      new Observable<BaseEvent>((subscriber) => {
        let subscription: { unsubscribe(): void } | undefined;
        let closed = false;
        const timer = setTimeout(() => {
          if (!closed)
            subscriber.error(
              new LocalConversationError("上一轮收尾超时，请再发一次", 409),
            );
        }, RESUME_WAIT_MS);
        timer.unref?.();
        void pending
          .then(() => {
            clearTimeout(timer);
            if (!closed) subscription = this.run(request).subscribe(subscriber);
          })
          .catch((error) => {
            clearTimeout(timer);
            if (!closed) subscriber.error(error);
          });
        return () => {
          closed = true;
          clearTimeout(timer);
          subscription?.unsubscribe();
        };
      }),
    );
  }

  run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    if (!request.recover) assertConversationAdmissionOpen();
    if (request.input.threadId !== request.threadId || !request.input.runId)
      throw new LocalConversationError(
        "Run thread and runId are required",
        400,
      );
    if (
      request.execution?.kind === "background" &&
      !request.capacityReserved &&
      !request.recover
    )
      return this.waitForCapacity(request, request.execution);
    const running = this.active.get(request.threadId);
    if (
      request.join === false &&
      (running || this.frontend.has(request.threadId))
    )
      throw new LocalConversationError("Thread already running", 409);
    // 正在回答时又发来消息：不拒绝、不打断。新的用户消息进收件箱（下一步读进去），这个请求接上正在跑的那一轮。
    if (running) {
      // CB-104: 停止已受理但旧 run 仍在收尾（wind-down）时，join 会把新用户消息塞进已被
      // inbox.pause 锁住的收件箱并订阅旧流的收尾帧。显式新请求统一走 resumeAfter：等 running.done
      // 落地（旧 active 已摘除、settle 已完成）再重进 run() 开新一轮，由 startExplicitTurn 解暂停并回答。
      if (running.stopped && !request.recover) {
        return this.resumeAfter(request, running.done);
      }
      // RUN_FINISHED can reach the browser a few awaits before execute's cleanup finishes.
      // A frontend result in that window must resume after cleanup, rather than join and lose it.
      const pending = this.pendingFrontend(running, request.input.tools);
      const answered = new Set(
        request.input.messages.flatMap((message) =>
          message.role === "tool" ? [message.toolCallId] : [],
        ),
      );
      if (pending.length && pending.every((id) => answered.has(id)))
        return this.resumeAfter(request, running.done);
      return withRunStartedAck(
        request,
        running.runId,
        this.join(request, running),
      );
    }
    const relay = this.frontend.get(request.threadId);
    if (relay) {
      if (relay.closing) return this.resumeAfter(request, relay.closing);
      const answered = new Set(
        request.input.messages.flatMap((message) =>
          message.role === "tool" ? [message.toolCallId] : [],
        ),
      );
      // A concurrent user send is not a tool continuation. Park it without replaying the old
      // tool events (which would dispatch those tools again on the joining browser).
      if (!relay.callIds.every((id) => answered.has(id))) {
        return withRunStartedAck(
          request,
          request.input.runId,
          new Observable<BaseEvent>((subscriber) => {
            void (async () => {
              const row = await this.store.thread(request.threadId);
              const known = new Set(row.messages.map((message) => message.id));
              const dead = await tombstones(
                this.store.database,
                request.threadId,
              );
              for (const message of dropTombstoned(
                request.input.messages,
                dead,
              )) {
                if (message.role !== "user" || known.has(message.id)) continue;
                await this.inbox.enqueue({
                  threadId: request.threadId,
                  ownerUserId: row.owner_user_id,
                  message,
                });
              }
              subscriber.next({
                type: EventType.RUN_STARTED,
                threadId: request.threadId,
                runId: request.input.runId,
              } as BaseEvent);
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: request.threadId,
                runId: request.input.runId,
              } as BaseEvent);
              subscriber.complete();
            })().catch((error) => subscriber.error(error));
          }),
        );
      }
    }
    // 先通过排空准入登记（recover 恢复回合亦计入 runningTurns 以便排空等待完成），再清理前端中继状态。
    const releaseQuiesceTurn = beginTurn(request.input.runId, {
      allowDuringQuiesce: Boolean(request.recover),
    });
    let entry: ActiveRun;
    try {
      if (relay) {
        this.clearFrontend(request.threadId);
      }
      const epoch = ++this.nextEpoch;
      let markInputReady = () => {};
      const inputReady = new Promise<void>((resolve) => {
        markInputReady = resolve;
      });
      const startedAtMs = Date.now();
      entry = {
        runId: request.input.runId,
        epoch,
        agent: request.agent,
        stream: new ReplaySubject<BaseEvent>(),
        live: new Subject<LiveEvent>(),
        stopped: false,
        settled: false,
        startedAtMs,
        attemptStartedAtMs: startedAtMs,
        lastEventAtMs: startedAtMs,
        hasEmittedFirstChunkInAttempt: false,
        visiblePartialText: "",
        originMessageId: null,
        originMessageExcerpt: null,
        currentTaskGoal: "",
        recentTools: [],
        liveOrder: 0,
        flushedLiveOrderHighWater: 0,
        dbSeqToLiveOrder: new Map(),
        flushDurable: () => Promise.resolve(),
        abort: new AbortController(),
        done: Promise.resolve(),
        inputReady,
        markInputReady,
        injections: [],
        persistedTranscriptMessages: [],
        inboxRunIds: [...(relay?.inboxRunIds ?? []), request.input.runId],
        inputMessageIds: new Set(),
      };
      this.active.set(request.threadId, entry);
      const forwarded = request.input.forwardedProps as
        | Record<string, unknown>
        | undefined;
      if (
        forwarded?.chisabotQueueDrain ||
        forwarded?.chisabotDemoteHandoff ||
        forwarded?.chisabotWorkerDelivery
      ) {
        this.serverDispatchedRuns.add(entry.runId);
      }
      this.resolvePendingHandoff(request.threadId, entry.runId);
      const timer = new RunTimer(entry.runId);
      entry.done = timer
        .run(() => this.execute(request, entry, timer))
        .finally(() => {
          entry.settled = true;
          this.serverDispatchedRuns.delete(entry.runId);
          entry.markInputReady();
        })
        .finally(releaseQuiesceTurn);
    } catch (error) {
      releaseQuiesceTurn();
      throw error;
    }
    // Do not let a fast frontend continuation overtake the old lease cleanup.
    return withRunStartedAck(
      request,
      request.input.runId,
      entry.stream.pipe(
        concatMap(async (event) => {
          if (
            event.type === EventType.RUN_FINISHED ||
            event.type === EventType.RUN_ERROR
          )
            await entry.done;
          return event;
        }),
      ),
    );
  }

  private waitForCapacity(
    request: AgentRunnerRunRequest,
    execution: NonNullable<AgentRunnerRunRequest["execution"]>,
  ): Observable<BaseEvent> {
    const key = `${request.threadId}:${request.input.runId}`;
    let stream = this.capacityWaits.get(key);
    if (stream) {
      // The shared wait is created before its INSERT. Its first real frame follows durable
      // enqueue; the synthetic subscriber acknowledgement must not complete the handoff.
      if (request.onAdmitted)
        stream.pipe(take(1)).subscribe({
          next: request.onAdmitted,
          error: () => {},
        });
      return withRunStartedAck(request, request.input.runId, stream);
    }
    stream = new ReplaySubject<BaseEvent>();
    this.capacityWaits.set(key, stream);
    const pending = stream;
    void (async () => {
      const identity = await this.store.threadMeta(request.threadId);
      if (request.agent.agentId && request.agent.agentId !== identity.agent_id)
        throw new LocalConversationError(
          "Thread belongs to a different agent",
          409,
        );
      const capacity = createExecutionCapacity(this.store.database);
      await capacity.enqueue(request.threadId, request.input.runId, {
        ...execution,
        input: request.input,
        ...(request.persistedInputMessages
          ? { persistedInputMessages: request.persistedInputMessages }
          : {}),
        ...(request.continuationRunId
          ? { continuationRunId: request.continuationRunId }
          : {}),
      });
      request.onAdmitted?.();
      let announced = false;
      for (;;) {
        if (
          request.continuationRunId &&
          (await createDshRunJournal(this.store.database).continuationRefusal(
            request.threadId,
            request.continuationRunId,
          ))
        )
          await capacity.stop(request.threadId, request.input.runId);
        const result = await capacity.claim(
          identity.owner_user_id,
          request.threadId,
          request.input.runId,
          this.isActive(request.threadId),
        );
        if (result === "stopped") {
          pending.next({
            type: EventType.RUN_FINISHED,
            threadId: request.threadId,
            runId: request.input.runId,
            outcome: { type: "cancelled" },
          } as BaseEvent);
          pending.complete();
          return;
        }
        if (result === "claimed") {
          reportCapacityState("admitted");
          pending.next({
            type: EventType.CUSTOM,
            name: "chisabot.capacity",
            value: { status: "admitted" },
          } as BaseEvent);
          this.capacityWaits.delete(key);
          try {
            this.run({
              ...request,
              capacityReserved: true,
              join: false,
              onAdmitted: undefined,
            }).subscribe(pending);
          } catch (error) {
            await capacity.releaseReservation(
              request.threadId,
              request.input.runId,
            );
            throw error;
          }
          return;
        }
        if (!announced) {
          reportCapacityState("waiting");
          const event = {
            type: EventType.CUSTOM,
            name: "chisabot.capacity",
            value: { status: "queued", message: CAPACITY_WAIT_MESSAGE },
          } as BaseEvent;
          await this.store.database.$client.unsafe(
            `INSERT INTO chisabot_local_events(thread_id,run_id,event)
            SELECT $1,$2,$3::text::jsonb WHERE EXISTS(SELECT 1 FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2 AND status='capacity_wait')`,
            [request.threadId, request.input.runId, JSON.stringify(event)],
          );
          pending.next(event);
          for (const listener of this.observers.get(request.threadId) ?? [])
            listener(event);
          announced = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    })()
      .catch((error) => pending.error(error))
      .finally(() => {
        if (this.capacityWaits.get(key) === pending)
          this.capacityWaits.delete(key);
      });
    return withRunStartedAck(request, request.input.runId, pending);
  }

  private join(
    request: AgentRunnerRunRequest,
    running: ActiveRun,
  ): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let subscription: { unsubscribe(): void } | undefined;
      let closed = false;
      void (async () => {
        const row = await this.store.thread(request.threadId);
        const known = new Set([
          ...row.messages.map((message) => message.id),
          ...running.injections.map((item) => item.message.id),
        ]);
        // 截断过的消息（旧设备还拿着）不进收件箱（DESIGN.md §67）。
        const dead = await tombstones(this.store.database, request.threadId);
        for (const message of dropTombstoned(request.input.messages, dead)) {
          if (known.has(message.id) || message.role !== "user") continue;
          const inserted = await this.inbox.enqueue({
            threadId: request.threadId,
            ownerUserId: row.owner_user_id,
            message,
            deliveryMode: "steer",
          });
          if (inserted) {
            await this.steerActive(request.threadId, message).catch(() => {});
          }
        }
        await createConversationCommands(this.store.database).join(
          request.threadId,
          request.input.runId,
          running.runId,
        );
        if (closed) return;
        subscription = running.stream
          .pipe(
            concatMap(async (event) => {
              if (
                event.type === EventType.RUN_FINISHED ||
                event.type === EventType.RUN_ERROR
              )
                await running.done;
              return event;
            }),
          )
          .subscribe(subscriber);
      })().catch((error) => subscriber.error(error));
      return () => {
        closed = true;
        subscription?.unsubscribe();
      };
    });
  }

  private async execute(
    request: AgentRunnerRunRequest,
    entry: ActiveRun,
    timer: RunTimer,
  ): Promise<void> {
    return executeRun(this.executionHost, request, entry, timer);
  }

  connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let entry = this.active.get(request.threadId);
      const pending: LiveEvent[] = [];
      let ready = false;
      let lastSequence = 0n;
      let maxSeenLiveOrder = 0;
      let coveredLiveOrder = 0;
      let doneHooked = false;
      let observedRunId: string | undefined;
      let streamRunId: string | undefined;
      let syntheticStreamRunId: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let checking = false;
      let recheckNeeded = false;
      const lifecycles = createEventLifecycles();
      const publish = (item: LiveEvent) => {
        if (item.sequence === null) {
          if (item.liveOrder !== undefined) {
            if (item.liveOrder <= Math.max(coveredLiveOrder, maxSeenLiveOrder))
              return;
            maxSeenLiveOrder = Math.max(maxSeenLiveOrder, item.liveOrder);
          }
        } else {
          if (item.sequence <= lastSequence) return;
          lastSequence = item.sequence;
          const mappedOrder = entry?.dbSeqToLiveOrder.get(item.sequence);
          if (mappedOrder !== undefined) {
            if (mappedOrder <= maxSeenLiveOrder) return;
            maxSeenLiveOrder = Math.max(maxSeenLiveOrder, mappedOrder);
          }
        }
        // The durable run row, rather than the HTTP/live subscription, decides completion.
        if (
          (
            [
              EventType.RUN_STARTED,
              EventType.RUN_FINISHED,
              EventType.RUN_ERROR,
            ] as readonly string[]
          ).includes(item.event.type)
        )
          return;
        const event = sanitizeWireEvent(item.event);
        if (lifecycles.accept(event)) subscriber.next(event);
      };
      const selectRun = (runId: string | undefined) => {
        if (!runId || runId === observedRunId) return;
        observedRunId = runId;
        if (!streamRunId) {
          streamRunId = runId;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: request.threadId,
            runId,
          } as BaseEvent);
        }
        subscriber.next({
          type: EventType.CUSTOM,
          name: "chisabot.execution",
          value: { threadId: request.threadId, runId },
        } as BaseEvent);
      };
      // Subscribe before reading; sequence IDs remove overlap without losing a live event.
      let live: { unsubscribe(): void } | undefined;
      const attachLive = (target: ActiveRun | undefined) => {
        if (!target || live) return;
        entry = target;
        live = target.live.subscribe({
          next: (item) => {
            if (!ready) pending.push(item);
            else publish(item);
          },
          error: () => {
            /* Read persisted state; another observer can recover the execution. */
          },
        });
      };
      attachLive(entry);
      const check = async () => {
        if (subscriber.closed) return;
        if (checking) {
          recheckNeeded = true;
          return;
        }
        checking = true;
        recheckNeeded = false;
        try {
          const [command] = request.commandId
            ? await this.store.database.$client.unsafe<
                {
                  status: string;
                  run_id: string;
                  execution_run_id: string | null;
                  inbox_closed: boolean;
                }[]
              >(
                `SELECT c.status,c.run_id,c.execution_run_id,
                  EXISTS(
                    SELECT 1 FROM chisabot_thread_inbox i
                    WHERE i.thread_id=c.thread_id AND i.id=c.command_id
                      AND i.status IN ('withdrawn','answered','held','paused','stopped','delegated')
                  ) AS inbox_closed
                 FROM chisabot_conversation_commands c
                 WHERE c.thread_id=$1 AND c.command_id=$2`,
                [request.threadId, request.commandId],
              )
            : [];
          const commandPending =
            command &&
            !command.inbox_closed &&
            ["accepted", "queued", "dispatched"].includes(command.status);
          const runLookupId = commandPending
            ? (command.execution_run_id ?? command.run_id)
            : (request.runId ??
              command?.execution_run_id ??
              command?.run_id ??
              observedRunId ??
              null);
          const [run] = await this.store.database.$client.unsafe<
            { run_id: string; status: string; pending: boolean }[]
          >(
            `SELECT r.run_id,r.status,EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id AND d.status IN ('admitting','observing','projecting')) AS pending
             FROM chisabot_local_runs r WHERE r.thread_id=$1 AND ($2::text IS NULL OR r.run_id=$2) ORDER BY r.created_at DESC LIMIT 1`,
            [request.threadId, runLookupId],
          );
          selectRun(run?.run_id);
          const uncovered = await this.store.database.$client.unsafe<
            EventRow[]
          >(
            "SELECT sequence,event FROM chisabot_local_events WHERE thread_id=$1 AND sequence>$2::bigint ORDER BY sequence",
            [request.threadId, String(lastSequence)],
          );
          for (const item of uncovered)
            publish({
              sequence: BigInt(item.sequence),
              event: item.event,
            });
          if (commandPending || run?.pending || run?.status === "running")
            return;
          for (const closing of lifecycles.closeStreams()) {
            if (lifecycles.accept(closing)) subscriber.next(closing);
          }
          if (run) {
            const [terminal] = await this.store.database.$client.unsafe<
              { event: BaseEvent }[]
            >(
              "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type' IN ('RUN_FINISHED','RUN_ERROR') ORDER BY sequence DESC LIMIT 1",
              [request.threadId, run.run_id],
            );
            if (terminal) {
              const event = sanitizeWireEvent(terminal.event);
              subscriber.next(
                event.type === EventType.RUN_FINISHED
                  ? ({
                      ...event,
                      runId: streamRunId,
                      threadId: request.threadId,
                    } as BaseEvent)
                  : event,
              );
            } else
              subscriber.next({
                type: EventType.RUN_ERROR,
                code: "RUN_INTERRUPTED",
                message: "这一轮缺少完成记录，请查看已保存的输出后再继续。",
              } as BaseEvent);
          } else if (command)
            subscriber.next({
              type: EventType.RUN_ERROR,
              code: "ADMISSION_FAILED",
              message: "消息已保存，但执行未能开始。",
            } as BaseEvent);
          else if (syntheticStreamRunId) {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: request.threadId,
              runId: syntheticStreamRunId,
            } as BaseEvent);
          }
          subscriber.complete();
        } catch (error) {
          subscriber.error(error);
        } finally {
          checking = false;
          if (!subscriber.closed) {
            if (recheckNeeded) {
              recheckNeeded = false;
              void check();
            } else if (entry && !entry.settled) {
              if (!doneHooked) {
                doneHooked = true;
                void entry.done.finally(() => {
                  if (!subscriber.closed) void check();
                });
              }
            } else {
              timer = setTimeout(() => void check(), 500);
            }
          }
        }
      };
      void (async () => {
        // 桥接 50-150ms 租约交接空窗：若当前线程刚释放 Run A 并登记了 nextRunId，等待 Run B 挂载（有界 5s）。
        if (!entry) {
          const waiter = this.pendingHandoffs.get(request.threadId);
          if (
            waiter &&
            (!request.runId || waiter.nextRunId === request.runId)
          ) {
            await waiter.ready;
            if (subscriber.closed) return;
            attachLive(this.active.get(request.threadId));
          }
        }
        if (entry && !entry.settled) {
          await entry.inputReady;
        }
        if (subscriber.closed) return;
        if (entry && entry.liveOrder > 0) {
          await entry.flushDurable();
        }
        /*
         * DOG-01 follow-up（2026-10-18）：长对话的事件日志可达数千条 / ~1MB。旧逻辑把 slimReplay 后的
         * 全量事件回放给浏览器——实测 星灵 一条对话 connect 仍 ~825KB、3882 条事件。浏览器主线程解析 /
         * apply 这些事件时，发消息的 `/run` 被拖住（busy/activity 已发出、/run 迟迟不到 nginx），乐观气泡
         * 干等几十秒；sync 仍 200，v0.1.18 的「连不上」路径也不会触发。
         *
         * 存档消息列才是权威快照（和 GET .../messages 同源）。接入时发一条 MESSAGES_SNAPSHOT + STATE，
         * 再接上正在跑的那一轮的 live 事件即可；历史事件日志不再整段下发。仍保留 events() 给调试接口。
         */
        const row = await this.store.thread(request.threadId);
        if (request.agentId && row.agent_id !== request.agentId)
          throw new LocalConversationError("Thread not found", 404);
        const [command] = request.commandId
          ? await this.store.database.$client.unsafe<
              { run_id: string; execution_run_id: string | null }[]
            >(
              "SELECT run_id,execution_run_id FROM chisabot_conversation_commands WHERE thread_id=$1 AND command_id=$2",
              [request.threadId, request.commandId],
            )
          : [];
        const [previous] =
          !entry && !request.runId && !row.run_id && !command
            ? await this.store.database.$client.unsafe<{ run_id: string }[]>(
                "SELECT run_id FROM chisabot_local_runs WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1",
                [request.threadId],
              )
            : [];
        selectRun(
          command?.execution_run_id ??
            entry?.runId ??
            request.runId ??
            row.run_id ??
            command?.run_id ??
            previous?.run_id,
        );
        lastSequence = BigInt(row.snapshot_sequence ?? 0);
        if (entry) {
          for (const [seq, order] of entry.dbSeqToLiveOrder) {
            if (seq <= lastSequence && order > coveredLiveOrder) {
              coveredLiveOrder = order;
            }
          }
        }
        const dims = imageDimsFor(this.store.database);
        const timestamps = messageTimestampsFor(this.store.database);
        /*
         * Track B：长对话压力——全量 annotate 上千条再一次塞进浏览器仍会拖住 `/run`。
         * 先按条数/体积封顶，只给最近一段标宽高；完整历史仍走 GET .../messages。
         */
        const since = snapshotSince(row.messages ?? [], request.snapshotAfter);
        const capped = capConnectMessages(since ?? row.messages ?? [], {
          ...(request.snapshotLimit
            ? { maxMessages: request.snapshotLimit }
            : {}),
        });
        if (since)
          logger.info(
            JSON.stringify({
              type: "connect-snapshot-delta",
              thread: request.threadId,
              sent: capped.messages.length,
              total: row.messages?.length ?? 0,
            }),
          );
        else if (capped.truncated) {
          logger.info(
            JSON.stringify({
              type: "connect-snapshot-capped",
              thread: request.threadId,
              kept: capped.messages.length,
              dropped: capped.dropped,
            }),
          );
        }
        const messages = await annotateMessagesWithBranches(
          this.store.database,
          request.threadId,
          await timestamps.annotateMessages(
            request.threadId,
            await dims.annotateMessages(capped.messages),
          ),
        );
        if (!streamRunId) {
          syntheticStreamRunId = `connect:${request.threadId}:${crypto.randomUUID()}`;
          streamRunId = syntheticStreamRunId;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: request.threadId,
            runId: streamRunId,
          } as BaseEvent);
        }
        subscriber.next({
          type: EventType.MESSAGES_SNAPSHOT,
          messages,
        } as BaseEvent);
        subscriber.next({
          type: EventType.STATE_SNAPSHOT,
          snapshot: row.state ?? {},
        } as BaseEvent);
        if (observedRunId) {
          const before = await this.store.database.$client.unsafe<
            { event: BaseEvent }[]
          >(
            "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND sequence<=$3::bigint AND event->>'type' IN (SELECT jsonb_array_elements_text($4::text::jsonb)) ORDER BY sequence",
            [
              request.threadId,
              observedRunId,
              String(lastSequence),
              JSON.stringify(lifecycles.eventTypes),
            ],
          );
          for (const item of before) lifecycles.accept(item.event);
          for (const opening of lifecycles.openings()) subscriber.next(opening);
          /*
           * 借鉴 OpenBot #41325（只借思路）：中途接入的客户端应能补看本轮已经跑过的步骤，
           * 否则只看到「Live · 0 steps」像卡死。MESSAGES_SNAPSHOT 的存档是快照水位线之前的
           * 权威记录，但本轮快照水位线之后、且已被 checkpoint 覆盖的事件并不会逐条重放
           * （check() 只发 sequence>lastSequence 的）。这里把本轮在快照水位线之内的
           * 步骤类事件（工具/步骤/子代理生命周期，跳过大体积增量）有界回放一遍，
           * 让接入方还原「已经做了什么」；上限防止长回合回放拖住 connect。
           */
          if (entry && !entry.settled) {
            const history = await this.store.database.$client.unsafe<
              { event: BaseEvent }[]
            >(
              `SELECT event FROM chisabot_local_events
               WHERE thread_id=$1 AND run_id=$2 AND sequence<=$3::bigint
                 AND event->>'type' IN (
                   'TOOL_CALL_START','TOOL_CALL_END','TOOL_CALL_RESULT',
                   'STEP_STARTED','STEP_FINISHED',
                   'SUBAGENT_STARTED','SUBAGENT_FINISHED','SUBAGENT_ERROR'
                 )
               ORDER BY sequence DESC LIMIT $4`,
              [
                request.threadId,
                observedRunId,
                String(lastSequence),
                CONNECT_RUN_HISTORY_EVENT_LIMIT,
              ],
            );
            const steps: {
              toolCallId: string;
              toolCallName: string;
              status: "done" | "running";
            }[] = [];
            const order: string[] = [];
            const byId = new Map<
              string,
              { toolCallName: string; status: "done" | "running" }
            >();
            let stepEvents = 0;
            let subagentEvents = 0;
            // Rows arrive newest-first; walk them oldest-first to reconstruct step order.
            for (const row of history.reverse()) {
              const event = row.event as BaseEvent & {
                toolCallId?: unknown;
                toolCallName?: unknown;
              };
              if (
                event.type === EventType.STEP_STARTED ||
                event.type === EventType.STEP_FINISHED
              ) {
                stepEvents += 1;
                continue;
              }
              if (
                event.type === EventType.SUBAGENT_STARTED ||
                event.type === EventType.SUBAGENT_FINISHED ||
                event.type === EventType.SUBAGENT_ERROR
              ) {
                subagentEvents += 1;
                continue;
              }
              const toolCallId =
                typeof event.toolCallId === "string" ? event.toolCallId : "";
              if (!toolCallId) continue;
              if (event.type === EventType.TOOL_CALL_START) {
                const toolCallName =
                  typeof event.toolCallName === "string"
                    ? event.toolCallName
                    : "tool";
                if (!byId.has(toolCallId)) order.push(toolCallId);
                byId.set(toolCallId, { toolCallName, status: "running" });
              } else if (event.type === EventType.TOOL_CALL_RESULT) {
                // 只有 RESULT 代表这一步真的执行完；END 只是参数流收尾，执行可能仍在途。
                const existing = byId.get(toolCallId);
                if (existing) existing.status = "done";
              }
            }
            for (const toolCallId of order) {
              const step = byId.get(toolCallId);
              if (step) steps.push({ toolCallId, ...step });
            }
            if (steps.length > 0 || stepEvents > 0 || subagentEvents > 0) {
              subscriber.next({
                type: EventType.CUSTOM,
                name: "chisabot.run_history",
                value: {
                  threadId: request.threadId,
                  runId: observedRunId,
                  steps,
                  counts: {
                    tools: steps.length,
                    steps: stepEvents,
                    subagents: subagentEvents,
                  },
                  truncated:
                    history.length >= CONNECT_RUN_HISTORY_EVENT_LIMIT,
                },
              } as BaseEvent);
            }
          }
        }
        // Fill the snapshot suffix before releasing buffered live frames.
        await check();
        ready = true;
        for (const item of pending) publish(item);
      })().catch((error) => subscriber.error(error));
      return () => {
        clearTimeout(timer);
        live?.unsubscribe();
      };
    });
  }

  async isRunning({ threadId }: { threadId: string }): Promise<boolean> {
    if (this.isActive(threadId)) return true;
    const rows = await this.store.database.$client.unsafe(
      "SELECT id FROM chisabot_local_threads WHERE id = $1 AND ((run_id IS NOT NULL AND lock_expires_at > now()) OR EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.status IN ('admitting','observing','projecting')))",
      [threadId],
    );
    return rows.length > 0;
  }

  /** A failed frontend handler has a real result, but conversation runtime does not open a follow-up run. */
  async finishFrontend(
    threadId: string,
    results: readonly Message[],
  ): Promise<boolean> {
    const relay = this.frontend.get(threadId);
    if (!relay) return false;
    const allowed = new Set(relay.callIds);
    const accepted = results.filter(
      (message): message is Message & { role: "tool"; toolCallId: string } =>
        message.role === "tool" && allowed.has(message.toolCallId),
    );
    const answered = new Set(accepted.map((message) => message.toolCallId));
    if (!relay.callIds.every((id) => answered.has(id))) return false;
    const row = await this.store.thread(threadId);
    if (this.frontend.get(threadId) !== relay) return false;
    // Preserve call/result adjacency without inventing a second model run just to persist an error.
    const messages = [...row.messages];
    for (const result of accepted) {
      if (
        messages.some(
          (message) =>
            message.id === result.id ||
            (message.role === "tool" &&
              message.toolCallId === result.toolCallId),
        )
      )
        continue;
      const at = messages.findIndex(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some((call) => call.id === result.toolCallId),
      );
      if (at < 0) continue;
      let insertAt = at + 1;
      while (messages[insertAt]?.role === "tool") insertAt++;
      messages.splice(insertAt, 0, result);
    }
    const changed = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads t SET messages = $2::text::jsonb, updated_at = now()
       WHERE t.id = $1 AND t.run_id IS NULL AND t.messages = $3::text::jsonb
       AND EXISTS (SELECT 1 FROM chisabot_local_runs r WHERE r.thread_id = t.id
         AND r.run_id = $4 AND r.status = 'finished')
       AND (SELECT r.run_id FROM chisabot_local_runs r WHERE r.thread_id = t.id
         ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1) = $4
       RETURNING t.id`,
      [
        threadId,
        JSON.stringify(messages),
        JSON.stringify(row.messages),
        relay.runId,
      ],
    );
    if (!changed.length || this.frontend.get(threadId) !== relay) return false;
    await this.closeFrontend(threadId, relay, "owed");
    return true;
  }

  async stop({ threadId, runId }: AgentRunnerStopRequest): Promise<boolean> {
    // CB-104: winding down starts the moment Stop is accepted, before the durable bookkeeping
    // below; a message sent in that window is told to wait instead of being queued and held.
    const current = this.active.get(threadId);
    const claimed =
      current !== undefined &&
      !current.stopped &&
      (runId === undefined ||
        current.runId === runId ||
        this.serverDispatchedRuns.has(current.runId));
    // 服务端排队的续跑（队列续跑 / 降级交接 / worker 投递）用新的 runId 执行，客户端手里的
    // 还是原来那一轮的 runId；Stop 必须落到真正在跑的那个进程上。
    const targetRunId = claimed ? current.runId : runId;
    if (claimed) {
      current.stopped = true;
      current.freezeStopped?.();
    }
    const queued = await createExecutionCapacity(this.store.database).stop(
      threadId,
      targetRunId,
    );
    const persistent = await createDshRunJournal(this.store.database).stop(
      threadId,
      targetRunId,
    );
    await createConversationInteractions(this.store.database).cancel(
      threadId,
      targetRunId,
    );
    await cancelVaultForRun(this.store.database, threadId, targetRunId);
    const relay = this.frontend.get(threadId);
    const runStartedAt = targetRunId
      ? await this.store.database.$client
          .unsafe<{ created_at: Date | string }[]>(
            "SELECT created_at FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
            [threadId, targetRunId],
          )
          .then((rows) => rows[0]?.created_at ?? null)
          .catch(() => null)
      : null;
    const includeUnscoped =
      claimed ||
      (targetRunId !== undefined &&
        !current &&
        (!relay || relay.runId === targetRunId) &&
        runStartedAt !== null);
    await cancelPendingConfirmations(this.store.database, threadId, {
      ...(targetRunId !== undefined ? { runId: targetRunId } : {}),
      includeUnscoped,
      since: runStartedAt,
    }).catch(() => {});
    const entry = this.active.get(threadId);
    if (!entry) {
      if (persistent) {
        await this.inbox.pause(threadId, targetRunId);
        // 在开事务锁前预计算规则停止摘要，避免持锁期间执行额外聚合查询。
        const candidateRuns = await this.store.database.$client
          .unsafe<{ run_id: string }[]>(
            `SELECT r.run_id
             FROM chisabot_local_runs r
             JOIN chisabot_dsh_runs d ON d.thread_id=r.thread_id AND d.run_id=r.run_id
             WHERE d.thread_id=$1 AND ($2::text IS NULL OR d.run_id=$2)
               AND d.stop_requested AND d.status='settled' AND r.status<>'stopped'`,
            [threadId, targetRunId ?? null],
          )
          .catch(() => []);
        const summaryByRunId = new Map<string, string>();
        for (const candidate of candidateRuns) {
          summaryByRunId.set(
            candidate.run_id,
            await buildStopSummaryFromDb(this.store.database, {
              threadId,
              runId: candidate.run_id,
              baseMessage: "用户已停止这一轮。",
            }),
          );
        }
        await this.store.database.$client.begin(async (tx) => {
          const stopped = await tx.unsafe<{ run_id: string }[]>(
            `UPDATE chisabot_local_runs r SET status='stopped',finished_at=now()
            FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.thread_id=r.thread_id AND d.run_id=r.run_id
              AND ($2::text IS NULL OR d.run_id=$2)
              AND d.stop_requested AND d.status='settled' AND r.status<>'stopped' RETURNING r.run_id`,
            [threadId, targetRunId ?? null],
          );
          for (const run of stopped) {
            await tx.unsafe(
              "INSERT INTO chisabot_local_events(thread_id,run_id,event) VALUES($1,$2,$3::text::jsonb)",
              [
                threadId,
                run.run_id,
                JSON.stringify({
                  type: EventType.RUN_ERROR,
                  code: "DSH_RUN_CANCELLED",
                  message:
                    summaryByRunId.get(run.run_id) ?? "用户已停止这一轮。",
                }),
              ],
            );
            await tx.unsafe(
              "UPDATE chisabot_conversation_commands SET status='stopped',updated_at=now() WHERE thread_id=$1 AND run_id=$2",
              [threadId, run.run_id],
            );
          }
        });
        return true;
      }
      const activeRelay = this.frontend.get(threadId);
      if (
        activeRelay &&
        targetRunId !== undefined &&
        activeRelay.runId !== targetRunId
      )
        return false;
      if (activeRelay) {
        await this.closeFrontend(threadId, activeRelay, "stopped", true);
        return true;
      }
      // Stop in a browser tool/idle gap still durably holds unseen supplements.
      // pause() itself refuses to re-pause a successor run that already claimed the thread.
      await this.inbox.pause(threadId, targetRunId);
      return (
        (await this.client.releaseOrphanedLock(threadId, targetRunId)) || queued
      );
    }
    if (!claimed || entry !== current) return queued;
    entry.abort.abort();
    entry.agent.abortRun();
    await this.inbox.pause(threadId, entry.runId);
    // Persistent kernels confirm their own termination. Keep the observer/lease until that fact.
    if (agentAcknowledgesStop(entry.agent)) return true;
    // A runtime that ignores the abort must not hold the Stop request open (CB-104).
    const detached = Promise.resolve(entry.agent.detachActiveRun()).catch(
      () => {},
    );
    await Promise.race([
      detached,
      new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS).unref?.()),
    ]);
    return true;
  }
}
