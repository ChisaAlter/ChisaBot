import type { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AbstractAgent, Message } from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import { guardedFetch } from "../../../shared/net/guarded-fetch";
import { type PanelCapability, PanelError } from "../../../shared/panels/types";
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
import { PERSON_INITIATOR, recordAuditEvent } from "../audit";
import { createBotThreads } from "../bot-threads";
import type { AccountSignalKind } from "../channels/events";
import type { ChannelStore } from "../channels/routes";
import { createChatShots } from "../chat-shots";
import type { ComponentStore } from "../components/store";
import { onControlReleased } from "../computer/control-blocks";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
} from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import { markTurnTainted, withTurnTaint } from "../confirmations/context";
import type { RuntimeModelConnection } from "../conversation-runtime";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { agents, chisabotChannelMappings } from "../db/schema";
import { panelTaskRequests } from "../db/schema/panels";
import { createImService, type ImService, imConnectionOf } from "../im/service";
import { runWithConcurrency } from "../lib/concurrency";
import { createLinkPreviews } from "../link-preview/service";
import { createLivePanelService } from "../live-panels/service";
import { createLivePanelStore } from "../live-panels/store";
import type { LocalAgentService } from "../local-agents/service";
import type { LocalConversationBackend } from "../local-conversations";
import type { MagpieService } from "../magpie";
import type { ModelCatalogService } from "../model-catalog";
import { createNormalPanelTaskService } from "../panels/normal-task-service";
import { createPanelServices } from "../panels/service";
import { createGovernedPanelTaskAdapter } from "../panels/task-adapter";
import { recoverPanelTaskStatus } from "../panels/task-status";
import type { SignInService } from "../passwords/service";
import type { PersonalSourcesService } from "../personal-sources/service";
import type { PluginStore } from "../plugins/store";
import { createSchedules, ScheduleError } from "../schedules/service";
import { createLocalAgentRun } from "../task-center/local-agent-runner";
import { createTaskCenterRoots } from "../task-center/roots";
import { createTaskCenterRuntime } from "../task-center/runtime";
import { createTurnRunner } from "../turns/run-turn";
import { createWorkerService, type WorkerService } from "../workers/service";
import { createWorkflowEngine, type WorkflowEngine } from "../workflows/engine";
import type { WorkflowStore } from "../workflows/store";
import type {
  ConfirmationsService,
  GithubService,
  MemoryNotesService,
  PersonalNotificationsService,
  TurnRunnerFn,
  VaultService,
} from "./service-types";

const PANEL_OVERVIEW_CAPABILITY: PanelCapability = {
  id: "overview",
  adapter: "bot",
  action: "overview",
  effect: "read",
  inputSchema: { type: "object", additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  scope: { actor: "current", bot: "current" },
};

const PANEL_TASK_CAPABILITY: PanelCapability = {
  id: "task",
  adapter: "bot",
  action: "task",
  effect: "write",
  inputSchema: {
    type: "object",
    properties: {
      instruction: { type: "string", minLength: 1, maxLength: 5000 },
    },
    required: ["instruction"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", additionalProperties: false },
  scope: { actor: "current", bot: "current" },
};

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
    agentOfThread: async (threadId) => {
      const rows = await database.$client.unsafe<{ agent_id: string }[]>(
        "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      return rows[0]?.agent_id ?? null;
    },
  });

  await workerService.ensure();
  try {
    const interrupted = await workerService.recover();
    if (interrupted)
      console.log(
        JSON.stringify({
          type: "workers-interrupted-by-restart",
          count: interrupted,
        }),
      );
  } catch (error) {
    console.warn("marking interrupted workers failed", error);
  }
  if (config.workerOrphanSweepEnabled) {
    try {
      const swept = await workerService.sweepOrphans();
      if (swept.workers || swept.inbox)
        console.log(JSON.stringify({ type: "worker-orphans-swept", ...swept }));
    } catch (error) {
      console.warn("sweeping orphaned worker rows failed", error);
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
  pluginStore: PluginStore;
  confirmations: ConfirmationsService;
  approvalService: ApprovalService;
  personalSources: PersonalSourcesService;
  personalNotifications: PersonalNotificationsService;
  github: GithubService;
  memoryNotes: MemoryNotesService;
  speechService: SpeechService;
  vault: VaultService;
  modelCatalog: ModelCatalogService;
  magpie: MagpieService;
  resolveRuntimeConnection: () => Promise<RuntimeModelConnection>;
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
  workflowStore: WorkflowStore;
  channelSourceForRun: (run: {
    actorId: string;
    botId: string;
    threadId: string;
    runId: string;
    depth: number;
  }) => Promise<{ channelId: string; botId: string } | null>;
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
    pluginStore,
    confirmations,
    approvalService,
    personalSources,
    personalNotifications,
    github,
    memoryNotes,
    speechService,
    vault,
    modelCatalog,
    magpie,
    resolveRuntimeConnection,
    checkTurnQuota,
    buildAgentFor,
    governedTurnRunner,
    workerComputerTools,
    localAgents,
    workflowStore,
    channelSourceForRun,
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
          console.log(
            JSON.stringify({ type: "bot-thread-orphans-swept", ...swept }),
          );
      })
      .catch((error) => {
        console.warn(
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

  const panelTaskService = createNormalPanelTaskService({
    database,
    createConversation: async (request) => {
      const channel = await channelStore.create(
        await actorFor(request.actorId),
        [request.botId],
      );
      return { channelId: channel.id, threadId: channel.threadId };
    },
    isWaiting: (error) => error instanceof HeadlessToolSuspension,
    run: async (input) => {
      const runId = input.runId;
      if (!runId) throw new Error("panelTaskService run requires runId");
      const actor = await actorFor(input.ownerUserId);
      const source = await channelSourceForRun({
        actorId: input.ownerUserId,
        botId: input.agentId,
        threadId: input.threadId,
        runId,
        depth: 0,
      });
      if (!source) throw new PanelError("task_binding_refused", 403);
      await channelStore.recordActivity(
        actor,
        source.channelId,
        { text: input.instruction, agentId: null, at: new Date() },
        { id: `${runId}:input` },
      );
      const outcome = await governedTurnRunner({
        ...input,
        userMessage: {
          id: `${runId}:input`,
          role: "user",
          content: input.instruction,
        },
      });
      if (outcome.replyText)
        await channelStore.recordActivity(
          actor,
          source.channelId,
          { text: outcome.replyText, agentId: input.agentId, at: new Date() },
          { id: `${runId}:reply` },
        );
      return outcome;
    },
    stop: async (input) => localBackend.runner.stop(input),
    read: async (request) => {
      const [task] = await database
        .select()
        .from(panelTaskRequests)
        .where(
          and(
            eq(panelTaskRequests.id, request.id),
            eq(panelTaskRequests.actorId, request.actorId),
            eq(panelTaskRequests.botId, request.botId),
          ),
        );
      if (!task) throw new PanelError("task_binding_refused", 403);
      const threadId = task.threadId;
      let transportStatus: string | undefined;
      let waiting = false;
      if (threadId && task.runId) {
        const approvals = await database.$client.unsafe<{ waiting: boolean }[]>(
          `SELECT EXISTS(SELECT 1 FROM approval_requests WHERE owner_user_id=$1 AND run_id=$2
            AND action->>'botId'=$3 AND action->>'threadId'=$4
            AND action->'continuation'->>'runId'=$2 AND action->'continuation'->>'threadId'=$4
            AND status IN ('pending','approved','consumed','completed','denied')) AS waiting`,
          [task.actorId, task.runId, task.botId, threadId],
        );
        waiting = approvals[0]?.waiting === true;
        const runs = await database.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, task.runId],
        );
        transportStatus = runs[0]?.status;
        const events = await database.$client.unsafe<{ waiting: boolean }[]>(
          `SELECT EXISTS(SELECT 1 FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2
            AND event->>'type'='CUSTOM' AND event->>'name'='chisabot.headless.waiting') AS waiting`,
          [threadId, task.runId],
        );
        waiting ||= events[0]?.waiting === true;
      }
      const status = recoverPanelTaskStatus({
        savedStatus: task.status,
        ageMs: Date.now() - task.createdAt.getTime(),
        bound: !!threadId && !!task.runId,
        waiting,
        transportStatus,
        isRunning:
          !!threadId && (await localBackend.runner.isRunning({ threadId })),
      });
      if (!threadId) return { status };
      let replyText: string | undefined;
      try {
        const history = await localBackend.client.getThreadMessages({
          threadId,
          userId: request.actorId,
        });
        const message = history.messages
          .filter((m) => m.role === "assistant" && typeof m.content === "string")
          .at(-1);
        if (message && typeof message.content === "string")
          replyText = message.content.slice(0, 16000);
      } catch {
        /* ignore */
      }
      return { status, ...(replyText ? { replyText } : {}) };
    },
  });

  const panels = createPanelServices({
    database,
    permissions: async (ctx) => {
      const actor = await actorFor(ctx.actorId);
      const profile = await agentProfileStore.get(actor, ctx.botId);
      if (!profile) throw new PanelError("panel_bot_unavailable", 404);
      return {
        canInteract: true,
        canManage:
          actor.role === "admin" ||
          (!profile.systemOwned && profile.ownerUserId === actor.id),
      };
    },
    adapters: [
      {
        definition: PANEL_OVERVIEW_CAPABILITY,
        read: async (ctx) => {
          const profile = await agentProfileStore.get(
            await actorFor(ctx.actorId),
            ctx.botId,
          );
          if (!profile) throw new PanelError("panel_bot_unavailable", 404);
          return { name: profile.name };
        },
      },
      createGovernedPanelTaskAdapter(PANEL_TASK_CAPABILITY, panelTaskService),
    ],
    audit: async (event) => {
      await recordAuditEvent(auditStore, {
        eventType: "panel.action",
        targetType: "panel",
        targetId:
          typeof event.instanceId === "string"
            ? event.instanceId
            : typeof event.resourceId === "string"
              ? event.resourceId
              : undefined,
        actorUserId: String(event.actorId),
        initiator: PERSON_INITIATOR,
        payload: event,
      });
    },
  });

  const workflowEngine: WorkflowEngine = createWorkflowEngine({
    store: workflowStore,
    runTurn: governedTurnRunner,
    audit: auditStore,
    createConversation: async (ownerUserId, botId) => {
      const channel = await channelStore.create(await actorFor(ownerUserId), [
        botId,
      ]);
      return { channelId: channel.id, threadId: channel.threadId };
    },
    deleteConversation: async (ownerUserId, channelId) => {
      await channelStore.softDelete(await actorFor(ownerUserId), channelId);
    },
    botInfo: async (ownerUserId, botId) => {
      const profile = await agentProfileStore
        .get(await actorFor(ownerUserId), botId)
        .catch(() => null);
      return profile && !profile.deletedAt
        ? { id: profile.id, name: profile.name }
        : null;
    },
    librarySkills: async (ownerUserId) => {
      const actor = await actorFor(ownerUserId);
      const skills = await pluginStore.listSkills({
        id: actor.id,
        isAdmin: actor.role === "admin",
      });
      return skills
        .filter(
          (skill) =>
            skill.ownerUserId === null || skill.ownerUserId === actor.id,
        )
        .map(({ slug, title, instructions }) => ({ slug, title, instructions }));
    },
    beginPanelSession: async (ownerUserId, botId) => {
      const actor = await actorFor(ownerUserId);
      const session = await panels.authoring.beginPanelAuthoring({
        actorId: actor.id,
        botId,
        isAdmin: actor.role === "admin",
      });
      return session?.sessionId ?? null;
    },
  });

  const chatShots = await createChatShots(database);
  const linkPreviews = await createLinkPreviews(database, {
    screenshots: config.linkPreviewShotsEnabled,
    ...(config.computer?.provider === "shared"
      ? {
          computer: {
            baseUrl: config.computer.baseUrl,
            ...(config.computer.token ? { token: config.computer.token } : {}),
          },
        }
      : {}),
  });

  const livePanelStore = createLivePanelStore(database);
  const livePanelService = createLivePanelService({
    store: livePanelStore,
    modelCatalog,
    resolveBotForActor: async (actor, botId) => {
      const profile = await agentProfileStore.get(actor, botId);
      if (!profile || profile.deletedAt !== null) return null;
      const [row] = await database
        .select({ type: agents.type })
        .from(agents)
        .where(eq(agents.id, botId))
        .limit(1);
      return row ? { type: row.type } : null;
    },
    magpieStatus: () => magpie.status(),
    resolveModelConnection: () => resolveRuntimeConnection(),
    requestHttp: (ownerUserId, input, signal) =>
      vault.request(ownerUserId, input, signal),
    runHeadless: async ({
      ownerUserId,
      botId,
      instruction,
      panelId,
      model,
      modelFallback,
      signal,
    }) => {
      const actor = await actorFor(ownerUserId);
      const channel = await channelStore.create(actor, [botId]);
      try {
        await governedTurnRunner({
          ownerUserId,
          routineId: panelId,
          agentId: botId,
          threadId: channel.threadId,
          instruction,
          initiator: { kind: "routine", id: panelId },
          signal,
          model: model ?? null,
          ...(modelFallback ? { modelFallback } : {}),
          userMessage: {
            id: `${panelId}:${Date.now()}`,
            role: "user",
            content: instruction,
          },
        });
      } finally {
        await channelStore.softDelete(actor, channel.id).catch(() => {});
      }
    },
  });

  onControlReleased(
    (ownerUserId) => void livePanelService.resumeAfterHandback(ownerUserId),
  );
  if (config.livePanelSweepEnabled) livePanelService.start();

  void workflowEngine.recover().catch((error) =>
    console.error(
      JSON.stringify({
        type: "workflow-recover-failed",
        reason: String(error),
      }),
    ),
  );

  return {
    botThreads,
    imService,
    schedules,
    taskCenter,
    panelTaskService,
    panels,
    workflowEngine,
    chatShots,
    linkPreviews,
    livePanelService,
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
