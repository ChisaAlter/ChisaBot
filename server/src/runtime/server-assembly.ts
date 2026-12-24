import { createActivityStore } from "../activity/activity";
import type { ActorAgentResolver } from "../agents/agent-resolver";
import type { AgentCoreEngineService } from "../agents/core-engine-service";
import type { DshHealthCheck } from "../agents/dsh-health";
import type { BotLifecycleStore } from "../agents/lifecycle";
import type { BotReset } from "../agents/lifecycle-reset";
import type { PrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import type { AgentPurge } from "../agents/purge";
import type { DeploymentToolCaller } from "../agents/tool-call-route";
import type { WakeUpStore } from "../agents/wake-up";
import { createApp } from "../app";
import type { ApprovalService } from "../approvals/service";
import { type AuditStore, createAuditReader, createAuditStore } from "../audit";
import {
  buildDesktopLocalAllowedOrigins,
  createDesktopLocalRequireUser,
} from "../auth/desktop-local-guard";
import { DEV_ACTOR } from "../auth/dev-actor";
import { createGatewayRequireUser } from "../auth/gateway-identity";
import type { GatewayProvisioner } from "../auth/gateway-provision";
import type { AuthService, RoleRepository } from "../auth/guards";
import type { OrgRole, Permission } from "../auth/permissions";
import type { ChisaBotRole } from "../auth/roles";
import type { ChannelEventHub } from "../channels/events";
import type { ChannelStore } from "../channels/routes";
import type { ThreadIdentity } from "../channels/thread-identity";
import type { SandboxedStore } from "../components/sandboxed";
import type { ComponentStore } from "../components/store";
import type { DemonstrationStore } from "../computer/demonstration-store";
import type { DeploymentConfig } from "../config";
import type { mountConversationRuntime } from "../conversation-runtime";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import { createCredentialAdminService } from "../credentials";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import type { ForegroundRegistry } from "../delivery/foreground-registry";
import { logger } from "../lib/logger";
import type { LocalAgentService } from "../local-agents/service";
import type { LocalConversationBackend } from "../local-conversations";
import type { SingleInstanceLease } from "../ops/single-instance";
import { flushOpsMetrics, startOpsMetricsStore } from "../ops-metrics-store";
import type { OrganizationStore } from "../organizations/store";
import { createOnboardingStore } from "../people/onboarding";
import type { PeopleStore } from "../people/store";
import { createProviderOAuthProxy } from "../provider-oauth";
import type { QuotaService } from "../quotas/service";
import { liveConnections } from "../security/http-hardening";
import { createPackageStatusReader } from "../tenant-package";
import type { HermeticReplayHandle } from "../testing/hermetic-replay-model";
import type { UserInstructionsStore } from "../user-instructions";
import type { UserPreferencesStore } from "../user-preferences";
import type { WorkerService } from "../workers/service";
import type { WorkflowStore } from "../workflows/store";
import type { createAutomationServices } from "./automation-services";
import type { startBackgroundSweeps } from "./background-sweeps";
import type { createPlatformInfrastructure } from "./core-infrastructure";
import { buildExtraRoutesFactory } from "./extra-routes";
import type { ChisaBotServerHost } from "./host";
import { startHttpAndWebSocketServer } from "./http-server";
import type { createMediaAndToolsServices } from "./media-and-tools-services";
import type { ModelRuntimeStack } from "./model-stack";
import type { createPanelAndWorkflowServices } from "./panel-and-workflow-services";
import { getRuntimeQuiesceController } from "./quiesce";
import type {
  ConfirmationsService,
  FullCredentialStore,
} from "./service-types";
import type { createSocialAndVoiceServices } from "./social-and-voice-services";
/**
 * Assembles the HTTP Hono app, starts Bun HTTP/WebSocket server, registers startup logs/timers,
 * and returns a unified idempotent shutdown handler.
 */
export async function bootHttpServerAndLifecycle(deps: {
  host: ChisaBotServerHost;
  config: DeploymentConfig;
  database: Database;
  closeDatabase?: () => Promise<void>;
  singleInstanceLease?: SingleInstanceLease;
  hermeticReplay?: HermeticReplayHandle;
  desktopLocalAllowedOrigins: Set<string>;
  gatewaySecret: string | undefined;
  gatewayRoleCoordinator: GatewayProvisioner["gatewayRoleCoordinator"];
  provisionGatewayUser: GatewayProvisioner["provisionGatewayUser"];
  resolveRequestActor: (request: Request) => Promise<{
    id: string;
    name: string;
    role: ChisaBotRole;
    organizationId?: string;
    orgRole?: OrgRole;
    permissions?: readonly Permission[];
  }>;
  resolveOAuthSessionUserId: (headers: Headers) => Promise<string | null>;
  actorFor: (userId: string) => Promise<AgentActor>;
  auth: AuthService | undefined;
  roleRepository: RoleRepository;
  credentialStore: FullCredentialStore;
  localBackend: LocalConversationBackend;
  conversationRuntime: ReturnType<typeof mountConversationRuntime>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  channelEvents: ChannelEventHub;
  channelActivityListener: { stop: () => Promise<void> };
  bootAuditStore: AuditStore;
  componentStore: ComponentStore;
  sandboxedStore: SandboxedStore;
  threadIdentity: ThreadIdentity;
  peopleStore: PeopleStore;
  organizationStore: OrganizationStore;
  userInstructionsStore: UserInstructionsStore;
  userPreferencesStore: UserPreferencesStore;
  primaryAgentService: PrimaryAgentService;
  quotaService: QuotaService;
  demonstrationStore: DemonstrationStore;
  approvalService: ApprovalService;
  confirmations: ConfirmationsService;
  botLifecycle: BotLifecycleStore;
  botReset: BotReset;
  agentPurge: AgentPurge;
  wakeUpStore: WakeUpStore;
  workflowStore: WorkflowStore;
  foregroundRegistry: ForegroundRegistry;
  deploymentToolCaller: DeploymentToolCaller;
  actorAgentResolver: ActorAgentResolver;
  agentCoreService: AgentCoreEngineService;
  cleanupAgentCoreBindings: () => void;
  probeConfiguredDsh?: (actorId: string) => Promise<DshHealthCheck>;
  dshToolGateway?: ReturnType<typeof createDshToolGateway>;
  modelStack: ModelRuntimeStack;
  infra: Awaited<ReturnType<typeof createPlatformInfrastructure>>;
  mediaTools: Awaited<ReturnType<typeof createMediaAndToolsServices>>;
  automation: Awaited<ReturnType<typeof createAutomationServices>>;
  panelWorkflow: Awaited<ReturnType<typeof createPanelAndWorkflowServices>>;
  sweeps: Awaited<ReturnType<typeof startBackgroundSweeps>>;
  socialVoice: Awaited<ReturnType<typeof createSocialAndVoiceServices>>;
  approvalLoops: {
    approvalSweep: { stop: () => void };
    interactionSweep: { stop: () => void };
    confirmationSweep: { stop: () => void };
  };
  retentionSweeps: { stop: () => void };
  draftSweeps: { stop: () => void };
  workerService?: WorkerService;
  localAgents?: LocalAgentService;
}) {
  const {
    host,
    config,
    database,
    closeDatabase,
    singleInstanceLease,
    hermeticReplay,
    desktopLocalAllowedOrigins,
    gatewaySecret,
    gatewayRoleCoordinator,
    provisionGatewayUser,
    resolveRequestActor,
    resolveOAuthSessionUserId,
    actorFor,
    auth,
    roleRepository,
    credentialStore,
    localBackend,
    conversationRuntime,
    agentProfileStore,
    channelStore,
    channelEvents,
    channelActivityListener,
    bootAuditStore,
    componentStore,
    sandboxedStore,
    threadIdentity,
    peopleStore,
    organizationStore,
    userInstructionsStore,
    userPreferencesStore,
    primaryAgentService,
    quotaService,
    demonstrationStore,
    approvalService,
    confirmations,
    botLifecycle,
    botReset,
    agentPurge,
    wakeUpStore,
    workflowStore,
    foregroundRegistry,
    deploymentToolCaller,
    actorAgentResolver,
    agentCoreService,
    cleanupAgentCoreBindings,
    probeConfiguredDsh,
    dshToolGateway,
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
    workerService,
    localAgents,
  } = deps;

  const app = createApp(
    config,
    auth,
    roleRepository,
    createAuditReader(database),
    createCredentialAdminService(
      config.keyEncryptionKey,
      credentialStore,
      createAuditStore(database),
    ),
    createPackageStatusReader(database),
    conversationRuntime.handler,
    infra.computerGateway,
    infra.policyStore,
    agentProfileStore,
    channelStore,
    channelEvents,
    bootAuditStore,
    componentStore,
    infra.pluginStore,
    sandboxedStore,
    threadIdentity,
    peopleStore,
    undefined,
    undefined,
    infra.pageFrameStore,
    undefined,
    undefined,
    createOnboardingStore(database),
    userInstructionsStore,
    database,
    undefined,
    config.desktopHostToken,
    deploymentToolCaller,
    infra.composio ? { broker: infra.composio.broker } : undefined,
    config.modelOauthFile
      ? createProviderOAuthProxy(config.modelOauthFile)
      : undefined,
    userPreferencesStore,
    undefined,
    undefined,
    {
      approvals: approvalService,
      passwords: infra.signInService,
      responsibilities: {
        store: infra.responsibilityStore,
        engine: sweeps.responsibilityEngine,
        bindings: infra.responsibilityBindings,
        triggers: infra.responsibilityTriggers,
      },
      groups: sweeps.groupConversations,
      lifecycle: {
        lifecycle: botLifecycle,
        reset: botReset,
        purge: agentPurge,
        activity: createActivityStore(database),
        wakeUps: wakeUpStore,
        profiles: agentProfileStore,
        auditStore: bootAuditStore,
      },
    },
    localBackend,
    modelStack.modelSettings,
    modelStack.agentModels,
    modelStack.modelCatalog,
    panelWorkflow.panels,
    modelStack.magpie,
    {
      hasConfiguredComputer: infra.hasConfiguredComputer,
      modelCatalogRefreshMinutes: modelStack.modelCatalogRefreshMinutes,
      primaryAgentService,
      agentCoreService,
      quotaService,
      demonstrationStore,
      organizationStore,
      dictation: {
        isReady: async () =>
          (await mediaTools.speechService.statusView()).asrReady,
        transcribe: async (file, signal) => {
          const result = await mediaTools.speechService.transcribeAudio({
            data: file,
            mimeType: file.type,
            fileName: file.name,
            signal,
          });
          return result.text;
        },
      },
      ...(config.desktopLocal && config.desktopLocalToken
        ? {
            singleUserGuard: createDesktopLocalRequireUser(
              config.desktopLocalToken,
              desktopLocalAllowedOrigins,
            ),
            localMigration: {
              listBots: async (actor) =>
                (await agentProfileStore.list(actor)).map((row) => ({
                  id: row.id,
                  name: row.name,
                  title: row.title,
                })),
              countSkills: async (actor) =>
                (await mediaTools.chisaSkills.visible(actor.id)).length,
              countMemories: async (ownerUserId, botId) =>
                (
                  await mediaTools.memoryNotes.search(
                    ownerUserId,
                    "",
                    undefined,
                    200,
                    { agentId: botId },
                  )
                ).length,
              countSchedules: async (ownerUserId, botId) =>
                (
                  await automation.schedules.list(ownerUserId, {
                    agentId: botId,
                    includeEnded: false,
                  })
                ).length,
              modelSettings: modelStack.modelSettings,
              readUserInstructions: (ownerUserId) =>
                userInstructionsStore.read(ownerUserId),
            },
          }
        : gatewaySecret
          ? {
              singleUserGuard: createGatewayRequireUser(
                gatewaySecret,
                provisionGatewayUser,
                roleRepository,
              ),
            }
          : {}),
      resolveSessionUserId: resolveOAuthSessionUserId,
      extraRoutes: buildExtraRoutesFactory({
        config,
        database,
        localBackend,
        gatewaySecret,
        syncAccountRole: (userId, role, version) =>
          gatewayRoleCoordinator.applyAuthoritativeSync(userId, role, version),
        resolveOAuthSessionUserId,
        probeConfiguredDsh,
        dshToolGateway,
        modelStack,
        infra,
        mediaTools,
        automation,
        panelWorkflow,
        sweeps,
        socialVoice,
        workerService,
        localAgents,
        confirmations,
        workflowStore,
        actorFor,
        agentProfileStore,
        primaryAgentService,
        channelStore,
        userPreferencesStore,
        quotaService,
        actorAgentResolver,
        agentCoreService,
        auditStore: bootAuditStore,
        foregroundRegistry,
      }),
    },
  );

  const runningServer = await startHttpAndWebSocketServer({
    serve: host.serve,
    config,
    app,
    gatewaySecret,
    voiceCallService: socialVoice.voiceCallService,
    hasConfiguredComputer: infra.hasConfiguredComputer,
    resolveComputerToken: infra.resolveComputerToken,
    resolveRequestActor,
    agentProfileStore,
    demonstrationStore,
    computerGateway: infra.computerGateway,
  });

  const boundPort = runningServer.port;
  if (config.desktopLocal && boundPort > 0 && boundPort !== config.port) {
    for (const origin of buildDesktopLocalAllowedOrigins(boundPort)) {
      desktopLocalAllowedOrigins.add(origin);
    }
  }

  if (config.singleUser && !config.desktopLocal) {
    logger.warn(
      "No identity provider is configured, so every request is treated as " +
        `${DEV_ACTOR.email} (administrator). Configure GOOGLE_OAUTH_*, ` +
        "MICROSOFT_OAUTH_* or OKTA_OAUTH_* before anybody else can reach this.",
    );
  }

  let imStartTimer: ReturnType<typeof setTimeout> | undefined;
  if (config.imEnabled) {
    imStartTimer = setTimeout(() => {
      void automation.imService
        .startAll()
        .then(
          (count) =>
            count &&
            logger.info(
              JSON.stringify({ type: "im-started", connections: count }),
            ),
        )
        .catch((error) =>
          logger.error(
            JSON.stringify({ type: "im-start-failed", reason: String(error) }),
          ),
        );
    }, 3000);
    imStartTimer.unref?.();
  }

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (imStartTimer) {
        clearTimeout(imStartTimer);
        imStartTimer = undefined;
      }
      getRuntimeQuiesceController().markQuiescing();
      liveConnections.closeAll("shutdown");
      sweeps.stopSyncSweeps();
      mediaTools.pcReleaseWatcher.stop();
      panelWorkflow.livePanelService.stop();
      automation.schedules.stop();
      approvalLoops.approvalSweep.stop();
      approvalLoops.interactionSweep.stop();
      approvalLoops.confirmationSweep.stop();
      await Promise.allSettled([
        Promise.resolve(runningServer.stop()),
        flushOpsMetrics().catch(() => {}),
        Promise.resolve(automation.taskCenter.stop()),
        socialVoice.voiceCallService.closeAll(),
        Promise.resolve(socialVoice.voiceStreamTts.close()),
        infra.appSandboxRunner.shutdown(),
        automation.imService.stopAll(),
        channelActivityListener.stop(),
        infra.policyListener.stop(),
        infra.computerActivityStore.stop(),
        sweeps.workOfferedListener?.stop() ?? Promise.resolve(),
        Promise.resolve(retentionSweeps.stop()),
        Promise.resolve(draftSweeps.stop()),
        mediaTools.chunkedUploads.dispose().catch(() => {}),
        Promise.resolve(mediaTools.desktopBrowserBridge.dispose()),
      ]);
      cleanupAgentCoreBindings();
      await hermeticReplay?.close().catch(() => {});
      await singleInstanceLease?.release().catch(() => {});
      await closeDatabase?.().catch(() => {});
    })();
    return shutdownPromise;
  };

  if (host.registerProcessSignals !== false) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        void shutdown().finally(() => process.exit(0));
      });
    }
  }

  logger.info(
    `ChisaBot server listening on http://${config.bindHost}:${boundPort}`,
  );
  void startOpsMetricsStore(
    config.opsMetricsPath ? { path: config.opsMetricsPath } : undefined,
  )
    .then(({ path: metricsPath, loaded }) => {
      logger.info(
        JSON.stringify({ type: "ops-metrics", path: metricsPath, loaded }),
      );
    })
    .catch((error) => {
      logger.warn(
        `[ops-metrics] start failed: ${reasonWithoutStatement(error)}`,
      );
    });

  return {
    app,
    port: boundPort,
    config,
    database,
    desktopLocalAllowedOrigins,
    shutdown,
  };
}
