import type { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AbstractAgent, Message } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { guardedFetch } from "../../../shared/net/guarded-fetch";
import { canUseComputer } from "../agents/computer-access";
import { BotPausedError } from "../agents/lifecycle";
import type { PrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { isUntrustedImThread } from "../agents/turn-tool-assembly";
import type { ApprovalService } from "../approvals/service";
import type { ApprovalRecord } from "../approvals/types";
import type { SpeechService } from "../audio/speech-service";
import type { AuditInitiator, AuditStore } from "../audit";
import { createBotThreads } from "../bot-threads";
import type { AccountSignalKind } from "../channels/events";
import type { ChannelStore } from "../channels/routes";
import type { ComponentStore } from "../components/store";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
} from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import { markTurnTainted, withTurnTaint } from "../confirmations/context";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { chisabotChannelMappings } from "../db/schema";
import { createImService, type ImService, imConnectionOf } from "../im/service";
import { runWithConcurrency } from "../lib/concurrency";
import { logger } from "../lib/logger";
import type { LocalAgentService } from "../local-agents/service";
import {
  getLocalAgentTaskSnapshot,
  getLocalThreadAgentId,
  type LocalConversationBackend,
} from "../local-conversations";
import type { SignInService } from "../passwords/service";
import type { PersonalSourcesService } from "../personal-sources/service";
import { createSchedules, ScheduleError } from "../schedules/service";
import { createLocalAgentRun } from "../task-center/local-agent-runner";
import { createTaskCenterRoots } from "../task-center/roots";
import { createTaskCenterRuntime } from "../task-center/runtime";
import { createTurnRunner } from "../turns/run-turn";
import { createWorkerService, type WorkerService } from "../workers/service";
import type {
  ConfirmationsService,
  GithubService,
  MemoryNotesService,
  PersonalNotificationsService,
  TurnRunnerFn,
} from "./service-types";
export async function createWorkerRuntime(deps: {
  config: DeploymentConfig;
  database: Database;
  localBackend: LocalConversationBackend;
  componentStore: ComponentStore;
  auditStore: AuditStore;
  checkTurnQuota: (ownerUserId: string) => Promise<void>;
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }) => Promise<AbstractAgent>;
  governedTurnRunner: TurnRunnerFn;
  workerComputerTools: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }) => Promise<ReturnType<typeof createHeadlessComputerTools>>;
  publishAccountSignal: (userId: string, kind: AccountSignalKind) => void;
  confirmations?: Pick<ConfirmationsService, "transferConfirmationToWorker">;
  getDshToolGateway?: () => ReturnType<typeof createDshToolGateway> | undefined;
  getLocalAgents?: () => LocalAgentService | undefined;
}): Promise<WorkerService> {
  const {
    config,
    database,
    localBackend,
    componentStore,
    auditStore,
    checkTurnQuota,
    buildAgentFor,
    governedTurnRunner,
    workerComputerTools,
    publishAccountSignal,
    confirmations,
    getDshToolGateway,
    getLocalAgents,
  } = deps;

  let workerService: WorkerService | undefined;
  const workerTurnRunner = createTurnRunner({
    conversations: localBackend.client,
    runner: localBackend.runner,
    components: { store: componentStore, auditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async (input) => [
      ...(await workerComputerTools(input)),
      ...(workerService && input.threadId.startsWith("worker-")
        ? workerService.workerTools(input.threadId.slice("worker-".length))
        : []),
    ],
    turnTimeoutMs: 15 * 60_000 + 30_000,
  });

  workerService = createWorkerService({
    database,
    inbox: localBackend.inbox,
    control: localBackend.control,
    runTurn: workerTurnRunner,
    deliverTurn: governedTurnRunner,
    agentOfThread: (threadId) => getLocalThreadAgentId(database, threadId),
    resourceLocks: localBackend.resourceLocks,
    ...(confirmations
      ? {
          transferConfirmationToWorker: (confirmId, workerId, options) =>
            confirmations.transferConfirmationToWorker(confirmId, workerId, {
              ...(options?.ownerUserId
                ? { ownerUserId: options.ownerUserId }
                : {}),
              ...(options?.tx
                ? {
                    tx: options.tx as unknown as Pick<
                      Database["$client"],
                      "unsafe"
                    >,
                  }
                : {}),
            }),
        }
      : {}),
    awaitAdoptedWriteOp: (operationId, options) =>
      getDshToolGateway?.()?.awaitAdoptedWriteOp(operationId, options) ??
      Promise.resolve(null),
    subscribeExternalTask: (taskId, onEvent) => {
      const localAgents = getLocalAgents?.();
      if (!localAgents) return () => {};
      return localAgents.subscribeTaskEvents(taskId, {
        onEvent: (event) => {
          if (event.type === "terminal") {
            onEvent({
              type:
                event.status === "done"
                  ? "completed"
                  : event.status === "cancelled"
                    ? "cancelled"
                    : "failed",
              result: event.summary,
              error: event.error,
            });
            return;
          }
          if (event.type === "tool" || event.type === "status") {
            onEvent({
              type: "progress",
              step: event.step ?? event.text,
            });
          }
        },
      });
    },
    readExternalTaskState: (taskId: string) =>
      getLocalAgentTaskSnapshot(database, taskId),
  });

  await workerService.ensure();
  try {
    const interrupted = await workerService.recover();
    if (interrupted)
      logger.info(
        JSON.stringify({
          type: "workers-interrupted-by-restart",
          count: interrupted,
        }),
      );
  } catch (error) {
    logger.warn("marking interrupted workers failed", error);
  }
  if (config.workerOrphanSweepEnabled) {
    try {
      const swept = await workerService.sweepOrphans();
      if (swept.workers || swept.inbox)
        logger.info(JSON.stringify({ type: "worker-orphans-swept", ...swept }));
    } catch (error) {
      logger.warn("sweeping orphaned worker rows failed", error);
    }
  }
  localBackend.setWorkers(workerService);
  workerService.setOnChanged((userId) => {
    publishAccountSignal(userId, "workersChanged");
  });
  return workerService;
}

export async function createAutomationServices(deps: {
  config: DeploymentConfig;
  database: Database;
  localBackend: LocalConversationBackend;
  imUntrustedScopeStore: AsyncLocalStorage<boolean>;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  primaryAgentService: PrimaryAgentService;
  channelStore: ChannelStore;
  componentStore: ComponentStore;
  auditStore: AuditStore;
  confirmations: ConfirmationsService;
  approvalService: ApprovalService;
  personalSources: PersonalSourcesService;
  personalNotifications: PersonalNotificationsService;
  github: GithubService;
  memoryNotes: MemoryNotesService;
  speechService: SpeechService;
  checkTurnQuota: (ownerUserId: string) => Promise<void>;
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    model?: string | null;
  }) => Promise<AbstractAgent>;
  governedTurnRunner: TurnRunnerFn;
  workerComputerTools: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }) => Promise<ReturnType<typeof createHeadlessComputerTools>>;
  localAgents: LocalAgentService | undefined;
}) {
  const {
    config,
    database,
    localBackend,
    imUntrustedScopeStore,
    actorFor,
    agentProfileStore,
    primaryAgentService,
    channelStore,
    componentStore,
    auditStore,
    confirmations,
    approvalService,
    personalSources,
    personalNotifications,
    github,
    memoryNotes,
    speechService,
    checkTurnQuota,
    buildAgentFor,
    governedTurnRunner,
    workerComputerTools,
    localAgents,
  } = deps;

  let imServiceRef: ImService | undefined;
  const rawImTurnRunner = createTurnRunner({
    conversations: localBackend.client,
    runner: localBackend.runner,
    components: { store: componentStore, auditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async (input) => {
      const connection = imConnectionOf(input.initiator);
      if (
        !connection ||
        !imServiceRef?.allowsDevices(connection) ||
        isUntrustedImThread(input.threadId)
      )
        return [];
      return workerComputerTools(input);
    },
    turnTimeoutMs: 10 * 60_000,
  });

  const imTurnRunner: typeof rawImTurnRunner = (params) => {
    const untrusted =
      isUntrustedImThread(params.threadId) ||
      params.forwardedProps?.imUntrustedScope === true;
    if (!untrusted) return rawImTurnRunner(params);
    return imUntrustedScopeStore.run(true, () =>
      withTurnTaint(() => {
        markTurnTainted("im_untrusted_sender");
        return rawImTurnRunner(params);
      }),
    );
  };

  const botThreads = await createBotThreads(database, localBackend.control);
  if (config.botThreadOrphanSweepEnabled) {
    void botThreads
      .sweepOrphans()
      .then((swept) => {
        if (swept.total > 0)
          logger.info(
            JSON.stringify({ type: "bot-thread-orphans-swept", ...swept }),
          );
      })
      .catch((error) => {
        logger.warn(
          JSON.stringify({
            type: "bot-thread-orphan-sweep-failed",
            reason: reasonWithoutStatement(error),
          }),
        );
      });
  }

  const imService = createImService({
    database,
    encryptionKey: config.keyEncryptionKey,
    runTurn: imTurnRunner,
    // DS-Bot #4524：机器人忙时 IM 新消息默认即时插进当前回合（/queue 前缀显式排队），
    // 复用网页端同一条 thread-inbox + steerActive 链路与「写工具/审批期不强切」红线。
    threadBusy: (threadId) => localBackend.control.isActive(threadId),
    steerBusyThread: async (threadId, input) => {
      if (!localBackend.control.isActive(threadId)) return false;
      const message = input.message;
      const inserted = await localBackend.inbox
        .enqueue({
          threadId,
          ownerUserId: input.ownerUserId,
          message: message as never,
          deliveryMode: input.queue ? "queue" : "steer",
        })
        .catch(() => false);
      if (!inserted) return false;
      if (!input.queue && localBackend.control.steerActive) {
        await localBackend.control
          .steerActive(threadId, message as never)
          .catch(() => {});
      }
      return true;
    },
    countQueued: async (threadId) =>
      (await localBackend.inbox.queued(threadId).catch(() => [])).length,
    botAvailable: async (ownerUserId, agentId) => {
      try {
        const profile = await agentProfileStore.get(
          await actorFor(ownerUserId),
          agentId,
        );
        return Boolean(profile && !profile.deletedAt);
      } catch {
        return false;
      }
    },
    resolveBotConversation: async (ownerUserId, agentId, fresh = false) => {
      const actor = await actorFor(ownerUserId);
      if (fresh) {
        const created = await channelStore.create(actor, [agentId]);
        await botThreads
          .setCurrent(ownerUserId, agentId, created.threadId, false)
          .catch(() => {});
        return created.threadId;
      }
      const synced = await botThreads
        .current(ownerUserId, agentId)
        .catch(() => null);
      if (synced?.threadId) {
        const opened = await channelStore
          .openThread?.(actor, agentId, synced.threadId)
          .catch(() => null);
        if (opened?.threadId) return opened.threadId;
      }
      const direct = await channelStore.direct(actor, agentId);
      await botThreads
        .setCurrent(ownerUserId, agentId, direct.threadId, true)
        .catch(() => {});
      return direct.threadId;
    },
    recordChannelActivity: async (threadId, actorOrAgentId, text) => {
      const [source] = await database
        .select({
          channelId: chisabotChannelMappings.channelId,
          userId: chisabotChannelMappings.userId,
        })
        .from(chisabotChannelMappings)
        .where(eq(chisabotChannelMappings.threadId, threadId))
        .limit(1);
      if (!source) return;
      const actor = await actorFor(source.userId);
      const isUser = actorOrAgentId === source.userId;
      await channelStore.recordActivity(actor, source.channelId, {
        text: text.slice(0, 500),
        agentId: isUser ? null : actorOrAgentId,
        at: new Date(),
      });
    },
    signalThreadBusy: (threadId, busy) => {
      void channelStore.signalBusy(threadId, busy).catch(() => {});
    },
    isSuspension: (error) => error instanceof HeadlessToolSuspension,
    resolveApproval: async (ownerUserId, threadId, decision, approvalId) =>
      resolveThreadApproval(
        { confirmations, approvalService },
        ownerUserId,
        threadId,
        decision,
        approvalId,
      ),
    approvalSummary: async (ownerUserId, approvalId) => {
      const record = await approvalService.store
        .get(ownerUserId, approvalId)
        .catch(() => null);
      const target = record?.status === "pending" ? record.action.target : null;
      return target &&
        typeof target === "object" &&
        typeof (target as { imSummary?: unknown }).imSummary === "string"
        ? (target as { imSummary: string }).imSummary
        : null;
    },
    transcribeVoice: async ({ attachment }) => {
      const preset = attachment.transcript?.trim();
      if (preset) return preset;
      if (!config.speech?.asr) return null;
      try {
        let data: Uint8Array | null = null;
        const inlineBase64 = attachment.dataBase64?.trim();
        if (inlineBase64) {
          data = Uint8Array.from(Buffer.from(inlineBase64, "base64"));
        } else if (attachment.url?.trim()) {
          const fetched = await guardedFetch(attachment.url.trim(), {
            maxBytes: 25 * 1024 * 1024,
            timeoutMs: 15_000,
          });
          if (
            fetched.status >= 200 &&
            fetched.status < 300 &&
            !fetched.truncated
          ) {
            data = new Uint8Array(fetched.body);
          }
        }
        if (!data || data.byteLength === 0) return null;
        const transcribed = await speechService.transcribeAudio({
          data,
          mimeType: attachment.mimeType || "audio/ogg",
          ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
        });
        return transcribed.text.trim() || null;
      } catch {
        return null;
      }
    },
    onWindowExpired: async (record, reason) => {
      await personalNotifications
        .deliver({
          id: `im-winexp:${record.id}`,
          owner: record.owner_user_id,
          title: "IM 被动回复窗口已过期",
          message: `未能将消息推送至 IM 会话（${reason.slice(0, 160)}），原回复已保存在对话中。`,
          thread_id: record.thread_id,
          agent_id: record.agent_id,
        })
        .catch(() => {});
    },
  });
  imServiceRef = imService;

  const schedules = createSchedules(database, {
    runTurn: governedTurnRunner,
    runImTurn: imTurnRunner,
    pushToIm: (threadId, text, options) =>
      imService.pushToThread(threadId, text, options),
    isThreadActive: (threadId) => localBackend.control.isActive(threadId),
    enqueueToThread: (input: {
      threadId: string;
      ownerUserId: string;
      message: Message;
    }) => localBackend.inbox.enqueue({ ...input, kind: "message" }),
    releaseThread: async (threadId) => {
      await localBackend.control.stop({ threadId }).catch(() => undefined);
    },
    botAvailable: async (ownerUserId, agentId) => {
      const profile = await agentProfileStore.get(
        await actorFor(ownerUserId),
        agentId,
      );
      return Boolean(profile && !profile.deletedAt);
    },
    resolveThread: async (ownerUserId, requestedAgentId) => {
      const actor = await actorFor(ownerUserId);
      let botId = requestedAgentId?.trim() || null;
      if (botId) {
        const profile = await agentProfileStore.get(actor, botId);
        if (!profile || profile.deletedAt) {
          throw new ScheduleError("所选机器人不可用，请重新选择。");
        }
      } else {
        botId = await primaryAgentService
          .resolveForBackground(ownerUserId)
          .catch(() => null);
        if (!botId) {
          const profiles = await agentProfileStore.list(actor);
          botId = profiles[0]?.id ?? null;
        }
        if (!botId) {
          throw new ScheduleError("当前账号下没有可用机器人，无法创建定时任务。");
        }
      }
      const current = await botThreads
        .current(ownerUserId, botId)
        .catch(() => null);
      const threadId = current?.threadId
        ? current.threadId
        : (await channelStore.direct(actor, botId)).threadId;
      return { agentId: botId, threadId };
    },
    isSuspension: (error) => error instanceof HeadlessToolSuspension,
    isPaused: (error) => error instanceof BotPausedError,
    ...(localAgents
      ? {
          runAgentInstance: async (input) => {
            const botName = await agentProfileStore
              .get(await actorFor(input.ownerUserId), input.botId)
              .then((profile) => profile?.name ?? null)
              .catch(() => null);
            const { task, timedOut } = await localAgents.runSubagent({
              ownerUserId: input.ownerUserId,
              botId: input.botId,
              botName,
              threadId: input.threadId,
              instance: input.instanceRef,
              title: input.title,
              task: input.instruction,
              mode: "wait",
              waitTimeoutMs: 15 * 60_000,
              bypassBotGrant: true,
            });
            if (timedOut) {
              return {
                ok: true,
                timedOut: true,
                text: `子代理任务「${task.title}」（#${task.id.slice(0, 8)}）仍在后台运行，完成后会回到对话。`,
              };
            }
            if (task.status === "done") {
              return {
                ok: true,
                text:
                  task.summary?.trim() ||
                  `子代理「${task.instanceName || task.agent}」已完成任务。`,
              };
            }
            return {
              ok: false,
              text:
                task.error ||
                task.summary ||
                `子代理执行结束（状态：${task.status}）`,
              error: task.error || `子代理状态：${task.status}`,
            };
          },
        }
      : {}),
  });

  const taskCenterRoots = createTaskCenterRoots(database);
  const taskCenter = createTaskCenterRuntime({
    database,
    runTurn: governedTurnRunner,
    personalSources,
    github,
    botAvailable: async (ownerUserId, agentId) => {
      const profile = await agentProfileStore.get(
        await actorFor(ownerUserId),
        agentId,
      );
      return Boolean(profile && !profile.deletedAt);
    },
    defaultAgentFor: async (ownerUserId) =>
      primaryAgentService.resolveForBackground(ownerUserId),
    recordNotice: async (ownerUserId, agentId, text, context) => {
      const actor = await actorFor(ownerUserId);
      const channel = await channelStore.direct(actor, agentId);
      await channelStore.recordActivity(
        actor,
        channel.id,
        { text, agentId, at: new Date() },
        { id: context?.id ?? `task-center-notice:${randomUUID()}` },
      );
    },
    localRoots: async (ownerUserId) =>
      resolveAdminTaskCenterLocalRoots({
        ownerUserId,
        actorFor,
        taskCenterRootsRaw: config.taskCenterRootsRaw,
        listUserRoots: (id) => taskCenterRoots.list(id),
      }),
    localConversationsAvailable: config.runtime.mode === "local",
    memoryNotes,
    ...(localAgents
      ? {
          localAgentRun: createLocalAgentRun({
            database,
            localAgents,
            botNameFor: async (ownerUserId, agentId) =>
              (
                await agentProfileStore.get(
                  await actorFor(ownerUserId),
                  agentId,
                )
              )?.name ?? null,
          }),
          listAgentInstances: (ownerUserId: string) =>
            localAgents.listInstances(ownerUserId),
        }
      : {}),
  });

  await runWithConcurrency(
    [
      () => imService.ensure(),
      () => schedules.ensure(),
      () => taskCenterRoots.ensure().then(() => taskCenter.ensure()),
    ],
    6,
  );
  if (!config.isTestRuntime && config.schedulesSweepEnabled) schedules.start();
  if (!config.isTestRuntime && config.taskCenterEnabled) taskCenter.start();

  return {
    botThreads,
    imService,
    schedules,
    taskCenter,
  };
}

export async function resolveThreadApproval(
  deps: {
    confirmations: Pick<ConfirmationsService, "list" | "decide">;
    approvalService: {
      store: {
        list: (ownerUserId: string) => Promise<ApprovalRecord[]>;
        get: (ownerUserId: string, id: string) => Promise<ApprovalRecord>;
      };
      decide: ApprovalService["decide"];
    };
  },
  ownerUserId: string,
  threadId: string | null,
  decision: "approve" | "deny",
  approvalId?: string,
): Promise<{ title: string; target?: string | null } | null> {
  if (!threadId) return null;
  const explicitId = typeof approvalId === "string" ? approvalId.trim() : "";

  const matchesThread = (record: ApprovalRecord) =>
    (record.action.threadId || record.action.continuation?.threadId) ===
    threadId;

  const decideApprovalRecord = async (record: ApprovalRecord) => {
    const handOff = record.action.policy?.behaviour === "hand_off";
    try {
      await deps.approvalService.decide(
        ownerUserId,
        record.id,
        decision === "approve" ? (handOff ? "handled" : "allow_once") : "deny",
      );
    } catch {
      return null;
    }
    return {
      title: record.action.toolRef,
      target:
        typeof record.action.target === "string" ? record.action.target : null,
    };
  };

  if (explicitId) {
    const pendingConfirmations = (
      await deps.confirmations.list(ownerUserId, { limit: 100 }).catch(() => [])
    ).filter((r) => r.status === "pending");
    const target = pendingConfirmations.find(
      (r) => r.id === explicitId && r.threadId === threadId,
    );
    if (target) {
      try {
        const decided = await deps.confirmations.decide(
          ownerUserId,
          target.id,
          decision,
        );
        return { title: decided.title, target: decided.target };
      } catch {
        return null;
      }
    }
    const record = await deps.approvalService.store
      .get(ownerUserId, explicitId)
      .catch(() => null);
    if (record && record.status === "pending" && matchesThread(record)) {
      return decideApprovalRecord(record);
    }
    return null;
  }

  const allPending = (
    await deps.confirmations.list(ownerUserId, { limit: 20 })
  ).filter((r) => r.status === "pending");
  const target = allPending.find((r) => r.threadId === threadId);
  if (target) {
    try {
      const decided = await deps.confirmations.decide(
        ownerUserId,
        target.id,
        decision,
      );
      return { title: decided.title, target: decided.target };
    } catch {
      return null;
    }
  }
  const pendingRequests = (
    await deps.approvalService.store.list(ownerUserId).catch(() => [])
  ).filter((r) => r.status === "pending");
  const matchedAction = pendingRequests.find(matchesThread);
  if (matchedAction) {
    return decideApprovalRecord(matchedAction);
  }
  return null;
}

export function createWorkerComputerToolsLoader(deps: {
  hasConfiguredComputer: () => boolean;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  computerGateway: ComputerGateway;
  auditStore: AuditStore;
  signInService?: SignInService;
}) {
  return async ({
    ownerUserId,
    agentId,
    initiator,
  }: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }) => {
    if (!deps.hasConfiguredComputer()) return [];
    const actor = await deps.actorFor(ownerUserId);
    const profile = await deps.agentProfileStore.get(actor, agentId);
    if (!profile || !canUseComputer(profile, actor)) return [];
    return createHeadlessComputerTools({
      gateway: deps.computerGateway,
      botId: agentId,
      actor: { id: actor.id, userId: actor.id, initiator },
      auditStore: deps.auditStore,
      ...(deps.signInService ? { signIn: deps.signInService } : {}),
    });
  };
}

export async function resolveAdminTaskCenterLocalRoots(options: {
  ownerUserId: string;
  actorFor: (userId: string) => Promise<Pick<AgentActor, "role">>;
  taskCenterRootsRaw?: string;
  listUserRoots: (ownerUserId: string) => Promise<string[]>;
}): Promise<string[]> {
  const actor = await options.actorFor(options.ownerUserId).catch(() => null);
  if (actor?.role !== "admin") return [];
  const roots = new Set<string>();
  const raw = options.taskCenterRootsRaw;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const p of parsed) {
          if (typeof p === "string" && p.trim()) roots.add(p.trim());
        }
      }
    } catch {
      for (const p of raw.split(/[;\n]/)) {
        if (p.trim()) roots.add(p.trim());
      }
    }
  }
  for (const p of await options
    .listUserRoots(options.ownerUserId)
    .catch(() => [] as string[])) {
    roots.add(p);
  }
  return [...roots];
}
