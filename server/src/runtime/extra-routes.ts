import type { Hono, MiddlewareHandler } from "hono";
import { createAdminSmokeRoutes } from "../admin-smoke";
import type { ActorAgentResolver } from "../agents/agent-resolver";
import type { AgentCoreEngineService } from "../agents/core-engine-service";
import type { DshHealthCheck } from "../agents/dsh-health";
import type { PrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { createRoutingAdminRoutes } from "../agents/routing-log";
import type { AuditStore } from "../audit";
import { createGatewayRoleSyncRoutes } from "../auth/gateway-role-sync";
import { type AppVariables, requireAdmin } from "../auth/guards";
import type { ChisaBotRole } from "../auth/roles";
import { createPublicShareRoutes } from "../channels/export-service";
import type { ChannelStore } from "../channels/routes";
import type { DeploymentConfig } from "../config";
import { createChatHistoryImportRoutes } from "../conversations/history-import-routes";
import { createChatHistoryImportService } from "../conversations/history-import-service";
import { createSideThreadRoutes } from "../conversations/side-threads";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import type { ForegroundRegistry } from "../delivery/foreground-registry";
import { createCompanionRouteBridge } from "../devices/companion-bridge";
import { createDeviceRoutes } from "../devices/routes";
import { createFederationRoutes } from "../federation/routes";
import type { LocalAgentService } from "../local-agents/service";
import type { LocalConversationBackend } from "../local-conversations";
import { collectOpsRuntimeSnapshot } from "../observability/runtime-metrics";
import { createOpsBudgetRoutes } from "../ops-budget";
import {
  createAssistantSignalsProbe,
  createDatabasePinger,
  createOpsHealthRoutes,
} from "../ops-health";
import { createAppBuilderRoutes } from "../plugins/app-builder";
import { createMcpEnhancementRoutes } from "../plugins/mcp-enhancements";
import { createPromptWorkbenchRoutes } from "../prompts/routes";
import type { QuotaService } from "../quotas/service";
import { createWebhookPanelRoutes } from "../responsibilities/webhook-panel-routes";
import { createSharingRoutes } from "../sharing/routes";
import { createSkillBaselineRoutes } from "../skills-chisa/baseline";
import { createSystemUpdateRoutes } from "../system-update";
import type { UserPreferencesStore } from "../user-preferences";
import { createWebSearchRoutes } from "../web/tools";
import { createWorkerOwnerRoutes } from "../workers/routes";
import type { WorkerService } from "../workers/service";
import { createWorkflowRoutes } from "../workflows/routes";
import type { WorkflowStore } from "../workflows/store";
import type { createAutomationServices } from "./automation-services";
import type { startBackgroundSweeps } from "./background-sweeps";
import type { createPlatformInfrastructure } from "./core-infrastructure";
import { createMaintenanceRoutes } from "./maintenance-routes";
import type { createMediaAndToolsServices } from "./media-and-tools-services";
import type { ModelRuntimeStack } from "./model-stack";
import type { createPanelAndWorkflowServices } from "./panel-and-workflow-services";
import {
  createInternalQuiesceRoutes,
  getRuntimeQuiesceController,
} from "./quiesce";
import type { ConfirmationsService } from "./service-types";
import type { createSocialAndVoiceServices } from "./social-and-voice-services";

export function buildExtraRoutesFactory(deps: {
  config: DeploymentConfig;
  database: Database;
  localBackend: LocalConversationBackend;
  gatewaySecret: string | undefined;
  syncAccountRole: (
    userId: string,
    role: ChisaBotRole | null,
    version?: number,
  ) => Promise<{ applied: boolean; currentVersion: number }>;
  resolveOAuthSessionUserId: (headers: Headers) => Promise<string | null>;
  probeConfiguredDsh?: (actorId: string) => Promise<DshHealthCheck>;
  dshToolGateway?: ReturnType<typeof createDshToolGateway>;
  modelStack: ModelRuntimeStack;
  infra: Awaited<ReturnType<typeof createPlatformInfrastructure>>;
  mediaTools: Awaited<ReturnType<typeof createMediaAndToolsServices>>;
  automation: Awaited<ReturnType<typeof createAutomationServices>>;
  panelWorkflow: Awaited<ReturnType<typeof createPanelAndWorkflowServices>>;
  sweeps: Awaited<ReturnType<typeof startBackgroundSweeps>>;
  socialVoice: Awaited<ReturnType<typeof createSocialAndVoiceServices>>;
  workerService?: WorkerService;
  localAgents?: LocalAgentService;
  confirmations: ConfirmationsService;
  workflowStore: WorkflowStore;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  primaryAgentService: PrimaryAgentService;
  channelStore: ChannelStore;
  userPreferencesStore: UserPreferencesStore;
  quotaService: QuotaService;
  actorAgentResolver: ActorAgentResolver;
  agentCoreService: AgentCoreEngineService;
  auditStore: AuditStore;
  foregroundRegistry: ForegroundRegistry;
}) {
  const {
    config,
    database,
    localBackend,
    gatewaySecret,
    syncAccountRole,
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
    auditStore,
    foregroundRegistry,
  } = deps;

  return ({
    requireUser,
  }: {
    requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
    // biome-ignore lint/suspicious/noExplicitAny: 各路由组 Env 不一致，any 为协变逃生口
  }): Array<[path: string, routes: Hono<any>]> => [
    ...(dshToolGateway
      ? [
          ["/api/internal/dsh-tools", dshToolGateway.routes] as [
            string,
            typeof dshToolGateway.routes,
          ],
        ]
      : []),
    [
      "/api/admin/smoke",
      createAdminSmokeRoutes({
        requireUser,
        resolveConnection: modelStack.resolveRuntimeConnection,
        resolveConnectionForAgent: modelStack.resolveRuntimeConnectionForAgent,
      }),
    ],
    ["/api/ops/budget", createOpsBudgetRoutes({ requireUser })],
    [
      "/api/admin/maintenance",
      createMaintenanceRoutes({ requireUser, auditStore }),
    ],
    [
      "/api/admin/health",
      createOpsHealthRoutes({
        requireUser,
        pingDatabase: createDatabasePinger(database),
        probeAssistant: createAssistantSignalsProbe(database),
        probeRuntime: () => collectOpsRuntimeSnapshot(database),
        magpie: modelStack.magpie,
        gatewayMode: gatewaySecret ? "on" : "off",
        dshRequired: !!config.dshKernel,
        ...(probeConfiguredDsh ? { probeDsh: probeConfiguredDsh } : {}),
        probeComputer: async () => {
          if (!infra.hasConfiguredComputer()) {
            return { ok: null, configured: false as const };
          }
          try {
            const list = await infra.computerProvider.list();
            let reachable = list.length === 0;
            let error: string | undefined;
            if (list[0]) {
              const status = await infra.computerProvider.status(list[0].botId);
              reachable = status.state === "ready";
              if (!reachable && status.reason)
                error = status.reason.slice(0, 200);
            }
            return {
              ok: true as const,
              configured: true as const,
              provider: infra.computerProvider.name,
              reachable,
              running: list.filter((c) => c.status === "running").length,
              total: list.length,
              ...(error ? { error } : {}),
            };
          } catch (error) {
            return {
              ok: false,
              configured: true as const,
              provider: infra.computerProvider.name,
              error: reasonWithoutStatement(error),
            };
          }
        },
      }),
    ],
    [
      "/api/admin/model-fallbacks",
      modelStack.modelFallbacks.routes(requireUser),
    ],
    [
      "/api/admin/scenario-routing",
      modelStack.scenarioRouting.routes(requireUser),
    ],
    ["/api/composer", modelStack.composerService.routes(requireUser)],
    [
      "/api/conversation-interactions",
      infra.conversationInteractions.routes(requireUser),
    ],
    [
      "/api/admin/history-summary-model",
      modelStack.historySummaryModel.routes(requireUser),
    ],
    [
      "/api/admin/context-policies",
      modelStack.contextPolicyStore.routes(requireUser),
    ],
    [
      "/api/web-search",
      createWebSearchRoutes({
        store: mediaTools.webSearchSettings,
        requireUser,
      }),
    ],
    [
      "/api/webhooks",
      createWebhookPanelRoutes({
        store: mediaTools.webhookPanelStore,
        requireUser,
      }),
    ],
    ["/api/bots", mediaTools.botLibrary.routes(requireUser)],
    [
      "/api/admin/system-update",
      createSystemUpdateRoutes({
        service: modelStack.systemUpdate,
        requireUser,
        auditStore,
      }),
    ],
    ["/api/live-panels", panelWorkflow.livePanelService.routes(requireUser)],
    ...(workerService
      ? [
          [
            "/api/workers",
            createWorkerOwnerRoutes(workerService, requireUser),
          ] as [string, ReturnType<typeof createWorkerOwnerRoutes>],
        ]
      : []),
    ["/api/chat-shots", panelWorkflow.chatShots.routes(requireUser)],
    ["/api/bot-threads", automation.botThreads.routes(requireUser)],
    [
      "/api/side-threads",
      createSideThreadRoutes(sweeps.sideThreads, requireUser, {
        steerParentThread: sweeps.steerParentFromSideThread,
      }),
    ],
    ["/api/im", automation.imService.routes(requireUser)],
    ["/api/speech", mediaTools.speechService.routes(requireUser, requireAdmin)],
    ["/api/voice", socialVoice.voiceCallService.routes(requireUser)],
    ["/api/memory-notes", mediaTools.memoryNotes.routes(requireUser)],
    ["/api/bot-avatars", mediaTools.botAvatars.routes(requireUser)],
    ["/api/browser-bookmarks", mediaTools.browserBookmarks.routes(requireUser)],
    ["/api/chisa-skills", mediaTools.chisaSkills.routes(requireUser)],
    ["/api/vault", mediaTools.vault.routes(requireUser)],
    ["/api/github", mediaTools.github.routes(requireUser)],
    ["/api/personal-sources", mediaTools.personalSources.routes(requireUser)],
    ["/api/pages", mediaTools.pages.routes(requireUser)],
    ["/p", mediaTools.pages.publicRoutes()],
    ["/s", createPublicShareRoutes(database)],
    ["/api/schedules", automation.schedules.routes(requireUser)],
    ["/api/task-center", automation.taskCenter.routes(requireUser)],
    ...(localAgents
      ? [
          ["/api/local-agents", localAgents.routes(requireUser)] as [
            string,
            ReturnType<LocalAgentService["routes"]>,
          ],
        ]
      : []),
    ["/api/chat-files/chunked", mediaTools.chunkedUploads.routes(requireUser)],
    ["/api/chat-files", mediaTools.chatFiles.routes(requireUser)],
    [
      "/api/desktop-browser",
      mediaTools.desktopBrowserBridge.routes(requireUser),
    ],
    ["/api/confirmations", confirmations.routes(requireUser)],
    ["/api/media-models", mediaTools.chatFiles.media.routes(requireUser)],
    ["/api/media-pool", mediaTools.mediaPool.routes(requireUser)],
    ["/api/bots", mediaTools.mediaPool.botAvatarRoutes(requireUser)],
    ["/api/link-preview", panelWorkflow.linkPreviews.routes(requireUser)],
    [
      "/api/workflows",
      createWorkflowRoutes({
        store: workflowStore,
        engine: panelWorkflow.workflowEngine,
        requireUser,
        auditStore,
        librarySkillSlugs: async (actorId) => {
          const actor = await actorFor(actorId);
          const skills = await infra.pluginStore.listSkills({
            id: actor.id,
            isAdmin: actor.role === "admin",
          });
          return new Set(
            skills
              .filter(
                (skill) =>
                  skill.ownerUserId === null || skill.ownerUserId === actor.id,
              )
              .map((skill) => skill.slug),
          );
        },
        createPausedSchedule: async (ownerUserId, cron, title) => {
          const actor = await actorFor(ownerUserId);
          let botId = await primaryAgentService
            .resolveForBackground(ownerUserId)
            .catch(() => null);
          if (!botId) {
            const profiles = await agentProfileStore.list(actor);
            botId = profiles[0]?.id ?? null;
          }
          if (!botId) {
            throw new Error("当前账号下没有可用机器人，无法创建定时任务");
          }
          const current = await automation.botThreads
            .current(ownerUserId, botId)
            .catch(() => null);
          const threadId = current?.threadId
            ? current.threadId
            : (await channelStore.direct(actor, botId)).threadId;
          const created = await automation.schedules.create({
            owner: ownerUserId,
            agentId: botId,
            threadId,
            title,
            instruction: `执行工作流：${title}`,
            when: { repeat: "cron", cron },
          });
          const paused = await automation.schedules.update(
            ownerUserId,
            created.id,
            { paused: true },
          );
          return { id: paused.id, status: "paused" as const };
        },
      }),
    ],
    [
      "/api/devices",
      createDeviceRoutes({
        store: mediaTools.deviceStore,
        hub: mediaTools.deviceHub,
        requireUser,
        auditStore,
        toolsFor: (actorId, botId) => mediaTools.deviceToolsFor(actorId, botId),
        checkPcRelease: (opts) => mediaTools.pcReleaseWatcher.checkNow(opts),
        companion: mediaTools.browserCompanion,
        companionBridge: createCompanionRouteBridge({
          database,
          localBackend,
          actorFor,
          agentProfileStore,
          primaryAgentService,
          channelStore,
          botThreads: automation.botThreads,
          userPreferencesStore,
          browserCompanion: mediaTools.browserCompanion,
          deviceHub: mediaTools.deviceHub,
          quotaService,
          actorAgentResolver,
          agentCoreService,
          confirmations,
          hasConfiguredComputer: infra.hasConfiguredComputer,
          computerGateway: infra.computerGateway,
          auditStore,
          signInService: infra.signInService,
        }),
        ...(config.appDistDir ? { appDistDir: config.appDistDir } : {}),
        ...(config.sourceDir ? { sourceDir: config.sourceDir } : {}),
        ...(gatewaySecret ? { localCallerSecret: gatewaySecret } : {}),
      }),
    ],
    ["/api/push", socialVoice.pushService.routes(requireUser)],
    ["/api/notifications/foreground", foregroundRegistry.routes(requireUser)],
    ["/api/intents", socialVoice.quickIntents.routes(requireUser)],
    [
      "/api/admin/routing",
      createRoutingAdminRoutes({
        storage: modelStack.routingLogStorage,
        router: modelStack.adaptiveRouter,
        requireUser,
        getDefaultModel: async () =>
          (await modelStack.resolveRuntimeConnection()).model.defaultModel,
      }),
    ],
    ["/api/usage", modelStack.usageBreakdownService.routes(requireUser)],
    [
      "/api/admin/observation",
      modelStack.modelObservationService.routes(requireUser),
    ],
    [
      "/api/admin/harness",
      modelStack.harnessSettingsService.routes(requireUser),
    ],
    [
      "/api/admin/skill-baseline",
      createSkillBaselineRoutes({
        baseline: mediaTools.skillBaseline,
        store: infra.pluginStore,
        requireUser,
      }),
    ],
    [
      "/api/admin/prompts",
      createPromptWorkbenchRoutes({
        store: modelStack.promptWorkbenchStore,
        requireUser,
      }),
    ],
    [
      "/api/sharing",
      createSharingRoutes(socialVoice.sharingService, requireUser),
    ],
    [
      "/api/conversations/import",
      createChatHistoryImportRoutes({
        service: createChatHistoryImportService({
          database,
          agentProfileStore,
        }),
        requireUser,
      }),
    ],
    [
      "/api/apps",
      createAppBuilderRoutes({
        store: infra.appPackageStore,
        runner: infra.appSandboxRunner,
        requireUser,
        encryptionKey: config.keyEncryptionKey,
        publicUrl: config.publicUrl,
        appUrl: config.appUrl,
        resolveSessionUserId: resolveOAuthSessionUserId,
      }),
    ],
    [
      "/api/mcp-enhancements",
      createMcpEnhancementRoutes({
        store: infra.mcpEnhancementStore,
        requireUser,
      }),
    ],
    [
      "/api/admin/execution-nodes",
      infra.executionNodeStore.routes(requireUser),
    ],
    [
      "/api/internal/gateway",
      createGatewayRoleSyncRoutes({
        gatewaySecret,
        auditStore,
        syncAccountRole,
      }),
    ],
    [
      "/api/internal",
      createInternalQuiesceRoutes({
        controller: getRuntimeQuiesceController(),
        ...(config.internalQuiesceToken
          ? { internalToken: config.internalQuiesceToken }
          : {}),
        requireUser,
      }),
    ],
    [
      "/api/federation",
      createFederationRoutes({
        service: socialVoice.federationService,
        requireUser,
      }),
    ],
  ];
}
