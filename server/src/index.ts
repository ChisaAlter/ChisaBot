import { AsyncLocalStorage } from "node:async_hooks";
import { createHandoffIndex } from "./agents/handoff-index";
import {
  createRuntimeToolBinding,
  createTurnToolAndResolverAssembly,
} from "./agents/turn-tool-assembly";
import type { createApp } from "./app";
import {
  createApprovalRuntimeLoops,
  createApprovalRuntimeService,
  type DeliveryNotificationSender,
  wireConfirmationRuntimeHooks,
} from "./approvals/runtime-hooks";
import type { AuditInitiator } from "./audit";
import { startRetentionSweeps } from "./audit-retention";
import {
  createAuditRetentionStore,
  resolveAuditRetention,
} from "./audit-retention-setting";
import { startDraftSweeps } from "./channels/drafts";
import type { GroupConversations } from "./channels/group";
import { createStallGuard } from "./channels/stall-guard";
import { createDemonstrationStore } from "./computer/demonstration-store";
import type { HeadlessTool } from "./computer/headless-tools";
import { startEgressPolicyPush } from "./computer/policy-network";
import { type DeploymentConfig, loadConfig } from "./config";
import { mountConversationRuntime } from "./conversation-runtime";
import type { Database } from "./db/client";
import type { ReplyNotifier } from "./delivery/reply-notifier";
import type { ImService } from "./im/service";
import type { LocalAgentService } from "./local-agents/service";
import type { PanelServices } from "./panels/service";
import type { PluginStore } from "./plugins/store";
import type { ResponsibilityEngine } from "./responsibilities/engine";
import {
  createAgentCoreWiring,
  createDshCoreInfrastructure,
} from "./runtime/agent-core-wiring";
import {
  createAutomationServices,
  createWorkerComputerToolsLoader,
  createWorkerRuntime,
} from "./runtime/automation-services";
import { startBackgroundSweeps } from "./runtime/background-sweeps";
import { bootCoreFoundation } from "./runtime/boot-foundation";
import {
  createBotDomainServices,
  createConfirmationGateStack,
  createGovernedTurnRunner,
} from "./runtime/bot-services";
import { createPlatformInfrastructure } from "./runtime/core-infrastructure";
import type { ChisaBotServerHost } from "./runtime/host";
import { createMediaAndToolsServices } from "./runtime/media-and-tools-services";
import { createModelRuntimeStack } from "./runtime/model-stack";
import { createPanelAndWorkflowServices } from "./runtime/panel-and-workflow-services";
import { bootHttpServerAndLifecycle } from "./runtime/server-assembly";
import type {
  ChatShotsService,
  LivePanelService,
  SchedulesService,
  TurnRunnerFn,
} from "./runtime/service-types";
import { createSocialAndVoiceServices } from "./runtime/social-and-voice-services";
import type { SharingService } from "./sharing/service";
import type { WorkerService } from "./workers/service";
import type { WorkflowEngine } from "./workflows/engine";

export type StartedChisaBotServer = {
  app: ReturnType<typeof createApp>;
  port: number;
  config: DeploymentConfig;
  database: Database;
  desktopLocalAllowedOrigins: ReadonlySet<string>;
  shutdown: () => Promise<void>;
};

/**
 * Wiring root for the ChisaBot server.
 * Delegates all domain logic, background sweeps, HTTP route groups, and WS/server lifecycle to dedicated modules.
 */
export async function startChisaBotServer(
  host: ChisaBotServerHost,
): Promise<StartedChisaBotServer> {
  const config = host.config ?? loadConfig();

  let replyNotifierRef: ReplyNotifier | undefined;
  let pluginStoreRef: PluginStore | undefined;
  let deliveryNotificationsRef: DeliveryNotificationSender = async () => {};
  let personalNotificationSweepRef: (() => Promise<void>) | undefined;
  let approvalComputerToolsRef: (
    ownerUserId: string,
    botId: string,
    initiator: AuditInitiator,
  ) => Promise<readonly HeadlessTool[]> = async () => [];
  let approvalContinuationRunnerRef: TurnRunnerFn | undefined;
  let responsibilityEngineRef: ResponsibilityEngine | undefined;
  let workflowEngineRefInstance: WorkflowEngine | undefined;
  let workerServiceRef: WorkerService | undefined;
  let imServiceRef: ImService | undefined;
  let localAgentsRef: LocalAgentService | undefined;
  let schedulesRef: SchedulesService | undefined;
  let livePanelServiceRef: LivePanelService | undefined;
  let panelsRef: PanelServices | undefined;
  let sharingServiceRef: SharingService | undefined;
  let groupConversationsRef: GroupConversations | undefined;
  let chatShotsRef: ChatShotsService | undefined;
  let browserBookmarksRef:
    | Awaited<
        ReturnType<typeof createMediaAndToolsServices>
      >["browserBookmarks"]
    | undefined;
  let saveBrowserCompanionShot:
    | ((
        ownerUserId: string,
        botId: string,
        id: string,
        frame: { base64: string; url?: string },
      ) => Promise<{ ok: boolean; shown?: boolean; url?: string | null }>)
    | null = null;

  const foundation = await bootCoreFoundation({
    host,
    config,
    getReplyNotifier: () => replyNotifierRef,
    getPluginStore: () => pluginStoreRef,
  });
  const {
    database,
    localBackend,
    agentProfileStore,
    channelStore,
    componentStore,
    bootAuditStore,
    identity,
    checkTurnQuota,
    sources,
  } = foundation;

  const modelStack = createModelRuntimeStack({
    config,
    database,
    tenantPackage: foundation.tenantPackage,
    credentialStore: foundation.credentialStore,
    agentProfileStore,
    localBackend,
    hermeticReplay: foundation.hermeticReplay,
    quotaService: foundation.quotaService,
    resolveIsAdmin: async (userId) =>
      (await identity.actorFor(userId)).role === "admin",
  });

  const approvals = createApprovalRuntimeService({
    database,
    encryptionKey: config.keyEncryptionKey,
    actorFor: identity.actorFor,
    agentProfileStore,
    sourceForCoordinationRun: sources.sourceForCoordinationRun,
    getDeliveryNotifications: () => deliveryNotificationsRef,
    getConversationClient: () => localBackend.client,
    unpauseThread: async (threadId) => {
      await localBackend.inbox.startExplicitTurn(threadId);
    },
    getApprovalComputerTools: () => approvalComputerToolsRef,
    review: (prompt, signal, context) =>
      modelStack.reviewModel(prompt, signal, context),
  });

  const { confirmations, confirmAwareGate } = createConfirmationGateStack({
    database,
    auditStore: bootAuditStore,
    agentProfileStore,
    approvalService: approvals.approvalService,
  });

  const infra = await createPlatformInfrastructure({
    config,
    database,
    notificationDriver: foundation.notificationDriver,
    credentialStore: foundation.credentialStore,
    agentProfileStore,
    channelStore,
    auditStore: bootAuditStore,
    confirmations,
    approvalService: approvals.approvalService,
    confirmAwareGate,
    actorFor: identity.actorFor,
    getDeliveryNotifications: () => deliveryNotificationsRef,
    getDeliveryStore: () => foundation.deliveryStore,
    getResponsibilityEngine: () => {
      if (!responsibilityEngineRef)
        throw new Error("responsibilityEngine not initialized");
      return responsibilityEngineRef;
    },
    getApprovalContinuationRunner: () => {
      if (!approvalContinuationRunnerRef)
        throw new Error("approvalContinuationRunner not initialized");
      return approvalContinuationRunnerRef;
    },
  });
  pluginStoreRef = infra.pluginStore;

  const draftSweeps = startDraftSweeps(database, {
    localConversations: config.runtime.mode === "local",
  });

  const stallGuard = createStallGuard({
    stallMs: config.agentStallTimeoutMs,
    auditStore: bootAuditStore,
  });
  const imUntrustedScopeStore = new AsyncLocalStorage<boolean>();

  const runtimeToolBinding = createRuntimeToolBinding({
    dshGatewayUrl: foundation.dshGatewayUrl,
    encryptionKey: config.keyEncryptionKey,
    actorFor: identity.actorFor,
    agentProfileStore,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    computerGateway: infra.computerGateway,
    auditStore: bootAuditStore,
    signInService: infra.signInService,
    componentStore,
    pluginStore: infra.pluginStore,
    sandboxedStore: foundation.sandboxedStore,
    conversationInteractions: infra.conversationInteractions,
    getBrowserBookmarks: () => {
      if (!browserBookmarksRef)
        throw new Error("browserBookmarks not initialized");
      return browserBookmarksRef;
    },
    getImService: () => imServiceRef,
    getWorkerService: () => workerServiceRef,
    getChatShots: () => {
      if (!chatShotsRef) throw new Error("chatShots not initialized");
      return chatShotsRef;
    },
  });

  const dshInfra = await createDshCoreInfrastructure({
    config,
    database,
    runtimeToolBinding,
    resourceLocks: localBackend.resourceLocks,
  });

  const auditRetentionStore = createAuditRetentionStore(database);
  const retentionSweeps = startRetentionSweeps(
    config.databaseUrl,
    config.auditRetentionDays,
    infra.pageFrameStore,
    {
      resolveAuditRetentionDays: async () =>
        (
          await resolveAuditRetention({
            store: auditRetentionStore,
            envDays: config.auditRetentionDays,
          })
        ).days,
      localEventRetentionDays: config.localEventRetentionDays,
      localEventRetentionKeepRuns: config.localEventRetentionKeepRuns,
      database,
      coreRetention: {
        usageEventRetentionDays: config.usageEventRetentionDays,
        conversationArtifactRetentionDays:
          config.conversationArtifactRetentionDays,
        chatFileRetentionDays: config.chatFileRetentionDays,
      },
      ...(dshInfra.dshRoot ? { dshRoot: dshInfra.dshRoot } : {}),
      dshSessionRetentionDays: config.dshSessionRetentionDays,
    },
  );

  const mediaTools = await createMediaAndToolsServices({
    config,
    database,
    actorFor: identity.actorFor,
    agentProfileStore,
    channelStore,
    pluginStore: infra.pluginStore,
    confirmations,
    mcpEnhancementStore: infra.mcpEnhancementStore,
    appPackageStore: infra.appPackageStore,
    conversationInteractions: infra.conversationInteractions,
    responsibilityStore: infra.responsibilityStore,
    responsibilityTriggerStore: infra.responsibilityTriggerStore,
    computerGateway: infra.computerGateway,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    modelStack,
    getReplyNotifier: () => replyNotifierRef,
    getSaveBrowserCompanionShot: () => saveBrowserCompanionShot,
  });
  browserBookmarksRef = mediaTools.browserBookmarks;
  deliveryNotificationsRef = mediaTools.deliveryNotifications;
  personalNotificationSweepRef = mediaTools.personalNotificationSweep;

  /*
   * What delivered handoff hops asked, one index shared by the desk and the runner: the runner
   * remembers each forward hop it delivers, and the desk reads it back when a relaying run tries to
   * hand the answered ask back to the Bot that just answered it. Per process, which is the honest
   * scope — a hop delivered on another pod is simply absent, and the chain cap bounds that case.
   */
  const handoffIndex = createHandoffIndex();

  const botDomain = createBotDomainServices({
    config,
    database,
    actorFor: identity.actorFor,
    agentProfileStore,
    auditStore: bootAuditStore,
    pluginStore: infra.pluginStore,
    botReset: foundation.botReset,
    loadAgentsForActor: foundation.loadAgentsForActor,
    modelStack,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    computerGateway: infra.computerGateway,
    getWorkerService: () => workerServiceRef,
    getLivePanelService: () => livePanelServiceRef,
    handoffIndex,
    skillBaseline: mediaTools.skillBaseline,
  });

  const assembly = createTurnToolAndResolverAssembly({
    config,
    database,
    imUntrustedScopeStore,
    actorFor: identity.actorFor,
    agentProfileStore,
    channelStore,
    peopleStore: foundation.peopleStore,
    pluginStore: infra.pluginStore,
    auditStore: bootAuditStore,
    approvalService: approvals.approvalService,
    approvalQuestions: approvals.approvalQuestions,
    confirmations,
    ...botDomain,
    ...modelStack,
    stallGuard,
    quotaService: foundation.quotaService,
    loadAgentsForActor: foundation.loadAgentsForActor,
    loadAgentForActor: foundation.loadAgentForActor,
    userInstructionsStore: foundation.userInstructionsStore,
    ...mediaTools,
    appPackageStore: infra.appPackageStore,
    appSandboxRunner: infra.appSandboxRunner,
    wakeUpStore: foundation.wakeUpStore,
    workflowStore: foundation.workflowStore,
    workflowEngineRef: () => {
      if (!workflowEngineRefInstance)
        throw new Error("工作流执行器还没准备好。");
      return workflowEngineRefInstance;
    },
    ...sources,
    getDeliveryNotifications: () => deliveryNotificationsRef,
    getImService: () => imServiceRef,
    getSharingService: () => sharingServiceRef,
    getWorkerService: () => workerServiceRef,
    getLocalAgents: () => localAgentsRef,
    getSchedules: () => {
      if (!schedulesRef) throw new Error("schedules not initialized");
      return schedulesRef;
    },
    getLivePanelService: () => {
      if (!livePanelServiceRef)
        throw new Error("livePanelService not initialized");
      return livePanelServiceRef;
    },
    getPanels: () => {
      if (!panelsRef) throw new Error("panels not initialized");
      return panelsRef;
    },
  });

  const governedTurnRunner = createGovernedTurnRunner({
    localBackend,
    componentStore,
    auditStore: bootAuditStore,
    modelStack,
    checkQuota: checkTurnQuota,
    buildAgentFor: assembly.buildAgentFor,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    actorFor: identity.actorFor,
    agentProfileStore,
    computerGateway: infra.computerGateway,
    signInService: infra.signInService,
  });

  const workerComputerTools = createWorkerComputerToolsLoader({
    hasConfiguredComputer: infra.hasConfiguredComputer,
    actorFor: identity.actorFor,
    agentProfileStore,
    computerGateway: infra.computerGateway,
    auditStore: bootAuditStore,
    signInService: infra.signInService,
  });
  workerServiceRef = await createWorkerRuntime({
    config,
    database,
    localBackend,
    componentStore,
    auditStore: bootAuditStore,
    checkTurnQuota,
    buildAgentFor: assembly.buildAgentFor,
    governedTurnRunner,
    workerComputerTools,
    publishAccountSignal: foundation.publishAccountSignal,
    confirmations,
    getDshToolGateway: () => dshInfra.dshToolGateway,
    getLocalAgents: () => localAgentsRef,
  });

  localBackend.setBusySendModeReader((userId) =>
    botDomain.userPreferencesStore
      .read(userId)
      .then((prefs) => prefs.busySendMode),
  );
  localBackend.setPublishInboxChanged((userId) => {
    foundation.publishAccountSignal(userId, "inboxChanged");
  });
  localBackend.setServerTurnDispatcher(async (input) => {
    const content = input.message.content;
    const instruction =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part &&
                typeof part === "object" &&
                (part as { type?: unknown }).type === "text"
                  ? String((part as { text?: unknown }).text ?? "")
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "";
    await governedTurnRunner({
      ownerUserId: input.actorId,
      routineId: `inbox:${input.commandId}`,
      agentId: input.agentId,
      threadId: input.threadId,
      instruction: instruction || "处理排队的任务",
      userMessage: input.message,
      runId: input.runId,
      ...(input.forwardedProps ? { forwardedProps: input.forwardedProps } : {}),
    });
  });

  wireConfirmationRuntimeHooks({
    database,
    confirmations,
    localBackend,
    governedTurnRunner,
    channelStore,
    actorFor: identity.actorFor,
    getImService: () => imServiceRef,
    getWorkerService: () => workerServiceRef,
    publishAccountSignal: foundation.publishAccountSignal,
  });

  const agentCoreWiring = await createAgentCoreWiring({
    config,
    database,
    dshRoot: dshInfra.dshRoot,
    bootDefaultCore: dshInfra.bootDefaultCore,
    dshBinding: dshInfra.dshBinding,
    runtimeToolBinding,
    agentCoreStore: dshInfra.agentCoreStore,
    coreSessionLedger: dshInfra.coreSessionLedger,
    dshHealthMonitor: dshInfra.dshHealthMonitor,
    deviceHub: mediaTools.deviceHub,
    deviceStore: mediaTools.deviceStore,
    desktopBrowserBridge: mediaTools.desktopBrowserBridge,
    localBackend,
    actorFor: identity.actorFor,
    agentProfileStore,
    governedTurnRunner,
    resolveRuntimeConnectionForAgent:
      modelStack.resolveRuntimeConnectionForAgent,
    contextPolicyStore: modelStack.contextPolicyStore,
    modelCatalog: modelStack.modelCatalog,
    loadToolsForActor: assembly.loadToolsForActor,
    auditStore: bootAuditStore,
  });
  localAgentsRef = agentCoreWiring.localAgents;

  const automation = await createAutomationServices({
    config,
    database,
    localBackend,
    imUntrustedScopeStore,
    actorFor: identity.actorFor,
    agentProfileStore,
    primaryAgentService: botDomain.primaryAgentService,
    channelStore,
    componentStore,
    auditStore: bootAuditStore,
    confirmations,
    approvalService: approvals.approvalService,
    ...mediaTools,
    checkTurnQuota,
    buildAgentFor: assembly.buildAgentFor,
    governedTurnRunner,
    workerComputerTools,
    localAgents: agentCoreWiring.localAgents,
  });
  const panelWorkflow = await createPanelAndWorkflowServices({
    config,
    database,
    localBackend,
    actorFor: identity.actorFor,
    agentProfileStore,
    channelStore,
    auditStore: bootAuditStore,
    pluginStore: infra.pluginStore,
    vault: mediaTools.vault,
    modelCatalog: modelStack.modelCatalog,
    magpie: modelStack.magpie,
    resolveRuntimeConnection: modelStack.resolveRuntimeConnection,
    governedTurnRunner,
    workflowStore: foundation.workflowStore,
    channelSourceForRun: sources.channelSourceForRun,
  });
  imServiceRef = automation.imService;
  schedulesRef = automation.schedules;
  livePanelServiceRef = panelWorkflow.livePanelService;
  panelsRef = panelWorkflow.panels;
  workflowEngineRefInstance = panelWorkflow.workflowEngine;
  chatShotsRef = panelWorkflow.chatShots;
  saveBrowserCompanionShot = (ownerUserId, botId, id, frame) =>
    panelWorkflow.chatShots.saveScreenshot(ownerUserId, botId, id, frame);

  const conversationRuntime = mountConversationRuntime(
    config,
    assembly.actorAgentResolver,
    identity.identifyUser,
    identity.identifyActor,
    {
      onRunBusy: (input) => {
        void channelStore
          .signalBusy(input.threadId, input.busy)
          .catch(() => {});
      },
      localBackend,
      checkQuota: ({ id }) => checkTurnQuota(id),
    },
  );

  const approvalLoops = createApprovalRuntimeLoops({
    database,
    encryptionKey: config.keyEncryptionKey,
    localBackend,
    actorFor: identity.actorFor,
    agentProfileStore,
    channelStore,
    componentStore,
    auditStore: bootAuditStore,
    pluginStore: infra.pluginStore,
    approvalService: approvals.approvalService,
    approvalQuestions: approvals.approvalQuestions,
    confirmations,
    conversationInteractions: infra.conversationInteractions,
    responsibilityStore: infra.responsibilityStore,
    panelTaskService: panelWorkflow.panelTaskService,
    computerGateway: infra.computerGateway,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    signInService: infra.signInService,
    dshJournal: dshInfra.dshBinding?.journal,
    coordinationCall: (input) => assembly.coordination.call(input),
    sourceForCoordinationRun: sources.sourceForCoordinationRun,
    checkTurnQuota,
    buildAgentFor: assembly.buildAgentFor,
    getGroupConversations: () => {
      if (!groupConversationsRef)
        throw new Error("groupConversations not initialized");
      return groupConversationsRef;
    },
    getDeliveryNotifications: () => deliveryNotificationsRef,
    getImService: () => imServiceRef,
    getWorkerService: () => workerServiceRef,
  });
  approvalComputerToolsRef = approvalLoops.approvalComputerTools;
  approvalContinuationRunnerRef = approvalLoops.approvalContinuationRunner;

  const sweeps = await startBackgroundSweeps({
    config,
    database,
    notificationDriver: foundation.notificationDriver,
    localBackend,
    conversationRuntime,
    actorFor: identity.actorFor,
    agentProfileStore,
    channelStore,
    threadIdentity: foundation.threadIdentity,
    componentStore,
    auditStore: bootAuditStore,
    pluginStore: infra.pluginStore,
    mcpHealthStore: infra.mcpHealthStore,
    alertChannels: mediaTools.alertChannels,
    memoryNotes: mediaTools.memoryNotes,
    approvalService: approvals.approvalService,
    approvalQueue: approvalLoops.approvalQueue,
    authoriseQuestion: approvals.authoriseQuestion,
    approvalComputerTools: approvalLoops.approvalComputerTools,
    approvalContinuationRunner: approvalLoops.approvalContinuationRunner,
    responsibilityStore: infra.responsibilityStore,
    wakeUpStore: foundation.wakeUpStore,
    agentCoreStore: dshInfra.agentCoreStore,
    dshJournal: dshInfra.dshBinding?.journal,
    dshToolGateway: dshInfra.dshToolGateway,
    localAgents: agentCoreWiring.localAgents,
    computerGateway: infra.computerGateway,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    signInService: infra.signInService,
    checkTurnQuota,
    buildAgentFor: assembly.buildAgentFor,
    sourceForCoordinationRun: sources.sourceForCoordinationRun,
    getDeliveryNotifications: () => deliveryNotificationsRef,
    getPersonalNotificationSweep: () => personalNotificationSweepRef,
    handoffIndex,
    ...modelStack,
  });
  responsibilityEngineRef = sweeps.responsibilityEngine;
  groupConversationsRef = sweeps.groupConversations;

  startEgressPolicyPush({
    provider: infra.computerProvider,
    token: infra.resolveComputerToken,
  });
  const demonstrationStore = createDemonstrationStore();

  const socialVoice = await createSocialAndVoiceServices({
    config,
    database,
    actorFor: identity.actorFor,
    agentProfileStore,
    primaryAgentService: botDomain.primaryAgentService,
    channelStore,
    channelEvents: foundation.channelEvents,
    foregroundRegistry: foundation.foregroundRegistry,
    deliveryStore: foundation.deliveryStore,
    userPreferencesStore: botDomain.userPreferencesStore,
    governedTurnRunner,
    chisaSkills: mediaTools.chisaSkills,
    skillVersions: mediaTools.skillVersions,
    pluginStore: infra.pluginStore,
    schedules: automation.schedules,
    botThreads: automation.botThreads,
    memoryNotes: mediaTools.memoryNotes,
    speechSettings: mediaTools.speechSettings,
    speechService: mediaTools.speechService,
  });
  replyNotifierRef = socialVoice.replyNotifier;
  sharingServiceRef = socialVoice.sharingService;

  return bootHttpServerAndLifecycle({
    ...foundation,
    ...botDomain,
    host,
    config,
    resolveRequestActor: identity.resolveRequestActor,
    resolveOAuthSessionUserId: identity.resolveOAuthSessionUserId,
    actorFor: identity.actorFor,
    conversationRuntime,
    demonstrationStore,
    approvalService: approvals.approvalService,
    confirmations,
    deploymentToolCaller: assembly.deploymentToolCaller,
    actorAgentResolver: assembly.actorAgentResolver,
    agentCoreService: agentCoreWiring.agentCoreService,
    cleanupAgentCoreBindings: agentCoreWiring.cleanupGlobalBindings,
    probeConfiguredDsh: dshInfra.probeConfiguredDsh,
    dshToolGateway: dshInfra.dshToolGateway,
    modelStack,
    infra,
    mediaTools,
    automation,
    panelWorkflow,
    sweeps,
    socialVoice,
    approvalLoops,
    retentionSweeps,
    draftSweeps,
    workerService: workerServiceRef,
    localAgents: agentCoreWiring.localAgents,
  });
}

if (import.meta.main) {
  // 启动卡死 watchdog（借鉴 OpenBot #41615）：迁移在容器入口跑完后，api 长驻进程仍可能
  // 因为外部存储、数据库连接、单次 lease 协商或本进程内任何 await 卡住而永远不到 listen；
  // s6 / docker 看到的是「进程还在」，不会重启。在 import.meta.main 这里起一个一次性计时器：
  // 超时还没进 listening 就自杀，让 s6 / docker restart 兜底。到达 listening 后
  // bootHttpServerAndLifecycle 清掉它。
  const startupTimeoutMs = Number(process.env.CHISABOT_STARTUP_TIMEOUT_MS ?? 5 * 60_000);
  const startupWatchdog =
    Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0
      ? setTimeout(() => {
          process.stderr.write(
            `[chisabot] startup watchdog: server did not reach listening within ${startupTimeoutMs}ms; exiting so the supervisor can restart\n`,
          );
          process.exit(7);
        }, startupTimeoutMs)
      : null;
  startupWatchdog?.unref?.();
  const { createBunServerHost } = await import("./runtime/bun-host");
  try {
    await startChisaBotServer(createBunServerHost());
  } finally {
    if (startupWatchdog) clearTimeout(startupWatchdog);
  }
}
