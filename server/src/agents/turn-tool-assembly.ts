import type { AsyncLocalStorage } from "node:async_hooks";
import type { AbstractAgent, RunAgentInput } from "@ag-ui/client";
import { and, eq, isNull } from "drizzle-orm";
import type { CanonicalTargetId } from "../../../shared/agent-core";
import { COMPUTER_GUIDANCE } from "../../../shared/bot-prompt";
import { isBrowserCompanionOperation } from "../../../shared/browser-companion";
import { RENDER_UI_TOOL } from "../../../shared/json-render/catalog";
import {
  resolveScenarioRoute,
  type ScenarioRouteEventInput,
} from "../../../shared/model-scenario-routing";
import { encodeNotificationDescriptor } from "../../../shared/notifications";
import {
  isGroupTurnContext,
  isImTurnContext,
  resolveTurnContext,
  type TurnContext,
} from "../../../shared/turn-context";
import { createPermissionDecision } from "../approvals/decision";
import { PERSON_QUESTION_WAITING } from "../approvals/question-resume";
import type { ApprovalQuestions } from "../approvals/questions";
import type { DeliveryNotificationSender } from "../approvals/runtime-hooks";
import type { ApprovalService } from "../approvals/service";
import { ApprovalRefusedError, currentApprovalContext } from "../approvals/types";
import type { SpeechService } from "../audio/speech-service";
import {
  type AuditInitiator,
  type AuditStore,
  PERSON_INITIATOR,
  recordAuditEvent,
} from "../audit";
import type { BrowserBookmarks } from "../browser-bookmarks/service";
import {
  loadAttachmentForTurn,
  markAttachmentsSent,
} from "../channels/attachments";
import { groupSourceForRun } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import type { StallGuard } from "../channels/stall-guard";
import { turnAttachmentLoader } from "../chat-files/turn-attachments";
import { createHeadlessComponentTools } from "../components/headless";
import type { SandboxedStore } from "../components/sandboxed";
import type { ComponentStore } from "../components/store";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
} from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import {
  isCoreRoutedAgent,
  type RuntimeModel,
  type RuntimeModelConnection,
  type ToolSelection,
} from "../conversation-runtime";
import { runAssertionValue } from "../conversations/protocol";
import { createSessionSearchTools } from "../conversations/session-search";
import { createConversationSurfaceTools } from "../conversations/surface-tools";
import type { Database } from "../db/client";
import {
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
} from "../db/schema";
import { panelTaskRequests } from "../db/schema/panels";
import {
  type BrowserCompanionService,
  extractBrowserCompanionProps,
} from "../devices/browser-companion";
import type { DeviceHub } from "../devices/hub";
import type { DeviceStore } from "../devices/store";
import { deviceTools } from "../devices/tools";
import { executeRenderUi, renderUiTools } from "../generative-ui/render-ui";
import { type ImService, imConnectionOf } from "../im/service";
import { runWithConcurrency } from "../lib/concurrency";
import { logger } from "../lib/logger";
import { sha256Hex } from "../lib/runtime-helpers";
import type { LocalAgentService } from "../local-agents/service";
import {
  createPersonalMemoryLoader,
  type LoadPersonalMemory,
} from "../memory/tools";
import type { ModelCatalogService } from "../model-catalog";
import { resolveScopedAgentModel } from "../model-connection-context";
import type { ModelSettingsService } from "../model-settings";
import type { PanelServices } from "../panels/service";
import type { SignInService } from "../passwords/service";
import type { PeopleStore } from "../people/store";
import type { PersonalSourcesService } from "../personal-sources/service";
import {
  buildActiveAppSkillsPrompt,
  createAppBuilderTools,
  createApprovedAppTools,
} from "../plugins/app-builder";
import type { AppPackageStore } from "../plugins/app-package";
import type { AppSandboxRunner } from "../plugins/app-sandbox-runner";
import { connectServiceTools } from "../plugins/connect-service";
import type { PluginStore } from "../plugins/store";
import {
  type GrantedTool,
  grantedSkills,
  grantedTools,
  REFUSAL_MARKER,
} from "../plugins/tools";
import { createPrivateShareCheck } from "../proactive/private-share";
import type { PromptWorkbenchStore } from "../prompts/workbench-store";
import type { QuotaService } from "../quotas/service";
import type { UsageBreakdownService } from "../quotas/usage-breakdown";
import type {
  BotLibraryService,
  ChatFilesService,
  ChatShotsService,
  ChisaSkillsService,
  ConfirmationsService,
  ConversationInteractionsService,
  FleetAuditService,
  GithubService,
  LivePanelService,
  MediaPoolService,
  MemoryNotesService,
  PagesService,
  SchedulesService,
  VaultService,
} from "../runtime/service-types";
import { createImaTools } from "../services/ima/tools";
import type { SharingService } from "../sharing/service";
import type { UserInstructionsStore } from "../user-instructions";
import { VAULT_GUIDANCE } from "../vault/service";
import type { WebSearchSettingsStore } from "../web/search-settings";
import { webSearch, webToolsForModel } from "../web/tools";
import { createWorkQueue } from "../work/queue";
import { resolveWorkerDecisionOrigin } from "../workers/origin-context";
import type { WorkerService } from "../workers/service";
import type { WorkflowEngine } from "../workflows/engine";
import {
  filterHeadlessForWorkflow,
  guardWorkflowCallback,
  restrictNamedToolsForWorkflow,
  restrictToolsForWorkflow,
  workflowToolAllowed,
} from "../workflows/policy";
import type { WorkflowStore } from "../workflows/store";
import {
  createInspectToolSchemaTool,
  workflowChatTools,
} from "../workflows/tools";
import type { AdaptiveRouter } from "./adaptive-router";
import {
  CoworkerUnavailableError,
  createActorAgentResolver,
  type TurnAssemblyAppScope,
} from "./agent-resolver";
import { createBotFactory, createBotFactoryQueries } from "./bot-factory";
import {
  mintRunAssertion,
  type RunAssertion,
  readRunAssertion,
} from "./callback-token";
import { canUseComputer } from "./computer-access";
import { currentDateContext } from "./current-date";
import type { RuntimeToolBinding } from "./dsh-runtime";
import { createAgentFetch } from "./endpoint";
import type { HandoffDesk } from "./handoff";
import { bindHandoffExecution } from "./handoff-signing";
import {
  authoriseCoordinationRun,
  createCoordinationTools,
  readCoordinationHandoffClaim,
} from "./handoff-tool";
import { historyRecoverTools } from "./history-recover";
import type { BotLifecycleStore } from "./lifecycle";
import type { ModelObservationService } from "./model-observation";
import type { ScenarioRoutingService } from "./model-scenario-routing";
import type { AgentModelService } from "./model-selection";
import type { AgentProfileStore } from "./profile-store";
import type { AgentActor } from "./profile-types";
import type { AgentPurge } from "./purge";
import type { CoworkerService } from "./service";
import type { DeploymentToolCaller } from "./tool-call-route";
import { type WakeUpStore, wakeUpTools } from "./wake-up";
export const isUntrustedImThread = (
  threadId: string | undefined | null,
): boolean =>
  Boolean(
    threadId &&
      (threadId.startsWith("im-grp-") || threadId.startsWith("im-ext-")),
  );

export function createSourceResolvers(database: Database) {
  const channelSourceForRun = async (run: RunAssertion) => {
    if (!run.threadId) return null;
    const sources = await database
      .select({ channelId: channels.id, botId: channelAgents.agentId })
      .from(chisabotChannelMappings)
      .innerJoin(channels, eq(channels.id, chisabotChannelMappings.channelId))
      .innerJoin(
        channelMemberships,
        and(
          eq(channelMemberships.channelId, channels.id),
          eq(channelMemberships.userId, run.actorId),
        ),
      )
      .innerJoin(channelAgents, eq(channelAgents.channelId, channels.id))
      .where(
        and(
          eq(chisabotChannelMappings.threadId, run.threadId),
          eq(chisabotChannelMappings.userId, run.actorId),
          isNull(channels.deletedAt),
        ),
      );
    return (
      sources.find((source) => source.botId === run.botId) ??
      (run.handoff ? (sources[0] ?? null) : null)
    );
  };

  const sourceForCoordinationRun = async (run: RunAssertion) => {
    if (run.threadId) {
      const [task] = await database
        .select({
          actorId: panelTaskRequests.actorId,
          status: panelTaskRequests.status,
        })
        .from(panelTaskRequests)
        .where(eq(panelTaskRequests.threadId, run.threadId));
      if (
        task &&
        (task.actorId !== run.actorId ||
          ["cancelled", "failed", "succeeded"].includes(task.status))
      )
        return null;
    }
    return (await channelSourceForRun(run)) ?? groupSourceForRun(database, run);
  };

  const isGroupChannelThread = async (threadId: string) =>
    (
      await database.$client.unsafe(
        "SELECT 1 FROM chisabot_channel_mappings m JOIN channel_agents a ON a.channel_id = m.channel_id WHERE m.thread_id = $1 GROUP BY m.channel_id HAVING count(*) > 1 LIMIT 1",
        [threadId],
      )
    ).length > 0;

  return {
    channelSourceForRun,
    sourceForCoordinationRun,
    isGroupChannelThread,
  };
}

export function createRuntimeToolBinding(deps: {
  dshGatewayUrl: string;
  encryptionKey: string;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  hasConfiguredComputer: () => boolean;
  computerGateway: ComputerGateway;
  auditStore: AuditStore;
  signInService?: SignInService;
  componentStore: ComponentStore;
  pluginStore: PluginStore;
  sandboxedStore: SandboxedStore;
  conversationInteractions: ConversationInteractionsService;
  getBrowserBookmarks: () => BrowserBookmarks;
  getImService: () => ImService | undefined;
  getWorkerService: () => WorkerService | undefined;
  getChatShots: () => ChatShotsService;
}): RuntimeToolBinding {
  const {
    dshGatewayUrl,
    encryptionKey,
    actorFor,
    agentProfileStore,
    hasConfiguredComputer,
    computerGateway,
    auditStore,
    signInService,
    componentStore,
    pluginStore,
    sandboxedStore,
    conversationInteractions,
    getBrowserBookmarks,
    getImService,
    getWorkerService,
    getChatShots,
  } = deps;

  return {
    toolGatewayUrl: dshGatewayUrl,
    readRun: (value) => readRunAssertion(value, encryptionKey),
    loadSurfaceTools: async (scope) => {
      const actor = await actorFor(scope.actorId);
      const profile = await agentProfileStore.get(actor, scope.botId);
      if (!profile)
        throw new Error("That Bot is no longer available to this actor.");
      const initiator = scope.initiator ?? PERSON_INITIATOR;
      const imConnection = imConnectionOf(initiator);
      const imUntrusted =
        Boolean(imConnection) && isUntrustedImThread(scope.threadId);
      const allowDevices =
        !imConnection ||
        (!imUntrusted && getImService()?.allowsDevices(imConnection) === true);
      const computer =
        hasConfiguredComputer() && allowDevices && canUseComputer(profile, actor)
          ? createHeadlessComputerTools({
              gateway: computerGateway,
              botId: scope.botId,
              actor: { id: actor.id, userId: actor.id, initiator },
              auditStore,
              ...(signInService ? { signIn: signInService } : {}),
            })
          : [];
      const components = !imConnection
        ? await createHeadlessComponentTools({
            store: componentStore,
            botId: scope.botId,
            ownerUserId: scope.actorId,
            initiator,
            auditStore,
          })
        : [];
      const surfaces = !imConnection
        ? await createConversationSurfaceTools({
            actor,
            botId: scope.botId,
            plugins: pluginStore,
            components: componentStore,
            sandboxed: sandboxedStore,
            interactions: conversationInteractions,
            ...(hasConfiguredComputer() &&
            allowDevices &&
            canUseComputer(profile, actor)
              ? {
                  computer: {
                    gateway: computerGateway,
                    bookmarks: getBrowserBookmarks(),
                    initiator,
                  },
                }
              : {}),
          })
        : [];
      const worker =
        scope.threadId?.startsWith("worker-") &&
        initiator.kind === "routine" &&
        initiator.id === `worker:${scope.threadId.slice(7)}`
          ? (getWorkerService()?.workerTools(scope.threadId.slice(7)) ?? [])
          : [];
      const allowed = filterHeadlessForWorkflow(initiator, [
        ...computer,
        ...components,
        ...surfaces,
        ...worker,
      ]);
      return allowed.map((tool) => ({
        ...tool,
        execute: async (args, context) => {
          if (!workflowToolAllowed(initiator, tool.definition.name))
            throw new ApprovalRefusedError(
              "This workflow no longer permits that tool.",
            );
          const fresh = await agentProfileStore.get(actor, scope.botId);
          if (
            !fresh ||
            (tool.definition.name.startsWith("computer_") &&
              !canUseComputer(fresh, actor))
          )
            throw new ApprovalRefusedError(
              "That Bot or computer is no longer available to this actor.",
            );
          const result = await tool.execute(args, context);
          if (
            tool.definition.name === "computer_screenshot" &&
            result &&
            typeof result === "object" &&
            "base64" in result &&
            typeof result.base64 === "string"
          ) {
            return getChatShots().saveScreenshot(
              scope.actorId,
              scope.botId,
              context.toolCallId,
              result as { base64: string; url?: string },
            );
          }
          return result;
        },
      }));
    },
  };
}

export function createDeviceToolsLoader(deps: {
  pluginStore: PluginStore;
  deviceStore: DeviceStore;
  deviceHub: DeviceHub;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  hasConfiguredComputer: () => boolean;
  computerGateway: ComputerGateway;
}) {
  const {
    pluginStore,
    deviceStore,
    deviceHub,
    actorFor,
    agentProfileStore,
    hasConfiguredComputer,
    computerGateway,
  } = deps;

  return async (
    actorId: string,
    botId: string,
    initiator?: AuditInitiator,
  ) => {
    try {
      const [owner, devices] = await Promise.all([
        pluginStore.agentOwner(botId).catch(() => undefined),
        deviceStore.forOwner(actorId),
      ]);
      if ((typeof owner === "string" && owner !== actorId) || !devices.length) {
        return [];
      }
      const botName = await actorFor(actorId)
        .then((actor) => agentProfileStore.get(actor, botId))
        .then((profile) => profile?.name ?? null)
        .catch(() => null);
      const workspace =
        hasConfiguredComputer() && computerGateway.writeBytes
          ? {
              write: async (filePath: string, bytes: Buffer) => {
                if (!computerGateway.writeBytes) {
                  throw new Error("computerGateway.writeBytes is unavailable.");
                }
                await computerGateway.writeBytes(
                  botId,
                  { id: actorId, userId: actorId, initiator: PERSON_INITIATOR },
                  { path: filePath, base64: bytes.toString("base64") },
                );
                return true;
              },
              read: async (filePath: string) => {
                const file = await computerGateway.downloadFile(
                  botId,
                  { id: actorId, userId: actorId, initiator: PERSON_INITIATOR },
                  { path: filePath },
                );
                if (file.bytes > 200 * 1024 * 1024) {
                  await file.body.cancel().catch(() => {});
                  throw new Error(`文件 ${filePath} 超过 200 MB。`);
                }
                return {
                  bytes: Buffer.from(
                    await new Response(file.body).arrayBuffer(),
                  ),
                  name: file.name,
                };
              },
            }
          : undefined;
      return deviceTools({
        store: deviceStore,
        hub: deviceHub,
        botId,
        actorId,
        devices,
        botName,
        ...(initiator ? { initiator } : {}),
        ...(workspace ? { workspace } : {}),
      });
    } catch (error) {
      logger.error(
        JSON.stringify({
          type: "device-tools-load-failed",
          error: error instanceof Error ? error.name : "UnknownError",
          timestamp: new Date().toISOString(),
        }),
      );
      return [];
    }
  };
}

export function createTurnToolAndResolverAssembly(deps: {
  config: DeploymentConfig;
  database: Database;
  imUntrustedScopeStore: AsyncLocalStorage<boolean>;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  peopleStore: PeopleStore;
  pluginStore: PluginStore;
  auditStore: AuditStore;
  approvalService: ApprovalService;
  approvalQuestions: ApprovalQuestions;
  confirmations: ConfirmationsService;
  handoffDesk: HandoffDesk;
  coworkerService: CoworkerService;
  botLifecycle: BotLifecycleStore;
  agentPurge: AgentPurge;
  modelCatalog: ModelCatalogService;
  modelSettings: ModelSettingsService;
  agentModels: AgentModelService;
  runtimeModel: RuntimeModel;
  resolveRuntimeModelApiKey: () => Promise<string | null>;
  resolveRuntimeConnection: () => Promise<RuntimeModelConnection>;
  resolveRuntimeConnectionForAgent: (
    agentId: string,
    modelOverride?: string | null,
  ) => Promise<RuntimeModelConnection>;
  chooseSkills: (
    prompt: string,
    signal?: AbortSignal,
    context?: import("../routing/model").ModelCompleterContext,
  ) => Promise<string | null>;
  adaptiveRouter: AdaptiveRouter;
  scenarioRouting: ScenarioRoutingService;
  logScenarioRouteEvent: (event: ScenarioRouteEventInput) => Promise<void>;
  modelObservationService: ModelObservationService;
  usageBreakdownService: UsageBreakdownService;
  promptWorkbenchStore: PromptWorkbenchStore;
  stallGuard: StallGuard;
  quotaService: QuotaService;
  loadAgentsForActor: Parameters<typeof createActorAgentResolver>[0]["loadAgents"];
  loadAgentForActor?: Parameters<typeof createActorAgentResolver>[0]["loadAgent"];
  userInstructionsStore: UserInstructionsStore;
  memoryNotes: MemoryNotesService;
  chisaSkills: ChisaSkillsService;
  vault: VaultService;
  github: GithubService;
  personalSources: PersonalSourcesService;
  pages: PagesService;
  chatFiles: ChatFilesService;
  botLibrary: BotLibraryService;
  mediaPool: MediaPoolService;
  speechService: SpeechService;
  webSearchSettings: WebSearchSettingsStore;
  appPackageStore: AppPackageStore;
  appSandboxRunner: AppSandboxRunner;
  deviceHub: DeviceHub;
  browserCompanion: BrowserCompanionService;
  deviceToolsFor: ReturnType<typeof createDeviceToolsLoader>;
  fleetAudit: FleetAuditService;
  wakeUpStore: WakeUpStore;
  workflowStore: WorkflowStore;
  workflowEngineRef: () => WorkflowEngine;
  channelSourceForRun: (
    run: RunAssertion,
  ) => Promise<{ channelId: string; botId: string } | null>;
  sourceForCoordinationRun: (
    run: RunAssertion,
  ) => Promise<{ channelId: string; botId: string } | null>;
  isGroupChannelThread: (threadId: string) => Promise<boolean>;
  getDeliveryNotifications: () => DeliveryNotificationSender;
  getImService: () => ImService | undefined;
  getSharingService: () => SharingService | undefined;
  getWorkerService: () => WorkerService | undefined;
  getLocalAgents: () => LocalAgentService | undefined;
  getSchedules: () => SchedulesService;
  getLivePanelService: () => LivePanelService;
  getPanels: () => PanelServices;
}) {
  const {
    config,
    database,
    imUntrustedScopeStore,
    actorFor,
    agentProfileStore,
    channelStore,
    peopleStore,
    pluginStore,
    auditStore,
    approvalService,
    approvalQuestions,
    confirmations,
    handoffDesk,
    coworkerService,
    botLifecycle,
    agentPurge,
    modelCatalog,
    modelSettings,
    agentModels,
    runtimeModel,
    resolveRuntimeModelApiKey,
    resolveRuntimeConnection,
    resolveRuntimeConnectionForAgent,
    chooseSkills,
    adaptiveRouter,
    scenarioRouting,
    logScenarioRouteEvent,
    modelObservationService,
    usageBreakdownService,
    promptWorkbenchStore,
    stallGuard,
    quotaService,
    loadAgentsForActor,
    loadAgentForActor,
    userInstructionsStore,
    memoryNotes,
    chisaSkills,
    vault,
    github,
    personalSources,
    pages,
    chatFiles,
    botLibrary,
    mediaPool,
    speechService,
    webSearchSettings,
    appPackageStore,
    appSandboxRunner,
    deviceHub,
    browserCompanion,
    deviceToolsFor,
    fleetAudit,
    wakeUpStore,
    workflowStore,
    workflowEngineRef,
    channelSourceForRun,
    sourceForCoordinationRun,
    isGroupChannelThread,
    getDeliveryNotifications,
    getImService,
    getSharingService,
    getWorkerService,
    getLocalAgents,
    getSchedules,
    getLivePanelService,
    getPanels,
  } = deps;

  const canActorAccessApp = async (
    actorId: string,
    app: { createdBy: string },
  ): Promise<boolean> => {
    const actor = await actorFor(actorId);
    if (actor.role === "admin") return true;
    return app.createdBy === actor.id;
  };

  const resolveTurnActor = (
    actorId: string,
    turnAppScope?: TurnAssemblyAppScope,
  ): Promise<{ id: string; role: string }> => {
    if (turnAppScope) {
      turnAppScope.actorPromise ??= actorFor(actorId);
      return turnAppScope.actorPromise;
    }
    return actorFor(actorId);
  };

  const loadActiveApprovedApps = async () => {
    if (typeof appPackageStore.listActiveApprovedForTurn === "function") {
      return appPackageStore.listActiveApprovedForTurn();
    }
    // 兼容仅桩化 `list()` 的轻量测试替身。
    const listed = await appPackageStore.list();
    return listed
      .filter(
        (
          app,
        ): app is typeof app & {
          installed: true;
          enabled: true;
          approvedDigest: string;
        } =>
          app.installed &&
          app.enabled &&
          !app.needsReview &&
          Boolean(app.approvedDigest) &&
          app.approvedDigest === app.currentDigest,
      )
      .map((app) => ({
        id: app.id,
        status: app.status,
        installed: true as const,
        enabled: true as const,
        needsReview: false as const,
        currentDigest: app.currentDigest,
        approvedDigest: app.approvedDigest,
        createdBy: app.createdBy,
        version: app.version,
        name: app.name,
        runtime: app.runtime,
        skills: app.skills,
        files: [],
      }));
  };

  const resolveTurnActiveApps = (
    turnAppScope?: TurnAssemblyAppScope,
  ) => {
    if (turnAppScope) {
      turnAppScope.activeAppsPromise ??= loadActiveApprovedApps();
      return turnAppScope.activeAppsPromise;
    }
    return loadActiveApprovedApps();
  };

  const loadPersonalMemoryForActor =
    (
      ownerUserId: string,
      getAvailableToolNames?: (botId: string) => ReadonlySet<string> | undefined,
      memoryOptions?: { turnAppScope?: TurnAssemblyAppScope },
    ): LoadPersonalMemory =>
    async (botId, question, options) => {
      const personalMemory = createPersonalMemoryLoader(
        memoryNotes,
        ownerUserId,
      );
      const availableToolNames = getAvailableToolNames?.(botId);
      const turnAppScope = memoryOptions?.turnAppScope;
      const [
        dateContext,
        memoryParts,
        skillsCatalog,
        activeAppSkills,
        vaultGuidance,
        githubGuidance,
        chatFilesGuidance,
        botLibrarySection,
        confirmationsContext,
      ] = await Promise.all([
        currentDateContext(),
        personalMemory(botId, question, options).catch(() => ({
          stable: "",
          recall: "",
        })),
        chisaSkills
          .catalog(
            ownerUserId,
            question,
            availableToolNames ? { availableToolNames } : undefined,
          )
          .catch(() => ""),
        (async () => {
          const [actor, activeApps] = await Promise.all([
            resolveTurnActor(ownerUserId, turnAppScope),
            resolveTurnActiveApps(turnAppScope),
          ]);
          return buildActiveAppSkillsPrompt({
            store: appPackageStore,
            preloadedApps: activeApps,
            availableToolNames: availableToolNames ?? new Set<string>(),
            canExposeApp: (app) =>
              actor.role === "admin" || app.createdBy === actor.id,
          });
        })().catch(() => ""),
        VAULT_GUIDANCE,
        github.guidance(ownerUserId).catch(() => ""),
        chatFiles.guidance(ownerUserId, botId).catch(() => ""),
        botLibrary
          .buildBotLibraryPromptSection(ownerUserId, botId)
          .catch(() => ""),
        confirmations.context(ownerUserId, botId).catch(() => ""),
      ]);
      const memory =
        typeof memoryParts === "string"
          ? { stable: memoryParts, recall: "" }
          : { stable: memoryParts.stable, recall: memoryParts.recall ?? "" };
      const stable = [
        dateContext,
        memory.stable,
        skillsCatalog,
        activeAppSkills,
        vaultGuidance,
        githubGuidance,
        chatFilesGuidance,
        botLibrarySection,
        confirmationsContext,
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        stable,
        ...(memory.recall ? { recall: memory.recall } : {}),
      };
    };

  const loadToolsForActor =
    (
      actorId: string,
      initiator: AuditInitiator = PERSON_INITIATOR,
      options?: {
        isGroupChat?: boolean;
        turnContext?: TurnContext;
        turnAppScope?: TurnAssemblyAppScope;
      },
    ) =>
    async (botId: string) => {
      const imConnection = imConnectionOf(initiator);
      const imUntrusted =
        Boolean(imConnection) && imUntrustedScopeStore.getStore() === true;
      const turnContext =
        options?.turnContext ??
        resolveTurnContext({
          ...(imConnection ? { surface: "im" as const } : {}),
          ...(options?.isGroupChat ? { isGroupChat: true } : {}),
          ...(imUntrusted ? { imUntrustedScope: true } : {}),
          ...(initiator.kind === "routine" &&
          initiator.id.startsWith("schedule:")
            ? { isSchedule: true }
            : {}),
          ...(initiator.kind === "routine" &&
          initiator.id.startsWith("follow-up:")
            ? { isWakeUp: true }
            : {}),
          ...(initiator.kind === "routine"
            ? { conversationId: initiator.id }
            : {}),
        });
      const isGroupScope =
        Boolean(options?.isGroupChat) || isGroupTurnContext(turnContext);
      const isImScope = Boolean(imConnection) || isImTurnContext(turnContext);
      const isPanelRefresh =
        initiator.kind === "routine" && initiator.id.startsWith("lp_");
      const stripOwnerPrivate = isPanelRefresh || imUntrusted;
      // A scheduled task firing is not the person speaking, so it may not see the follow-up tools.
      const scheduleFiring =
        turnContext.kind === "conversation" && turnContext.trigger === "schedule";
      const imDevices =
        !imConnection ||
        (!imUntrusted && getImService()?.allowsDevices(imConnection) === true);
      const shouldCheckMcpAdd = !imConnection && !isPanelRefresh;
      const enableApps = !imUntrusted && !isPanelRefresh;

      let offerMcpAdd = false;
      const emptyTools = () => Promise.resolve<GrantedTool[]>([]);
      const [
        mcpGrantedTools,
        webTools,
        githubTools,
        chatFilesTools,
        mediaPoolTools,
        ttsTools,
        devices,
        appTools,
      ] = await runWithConcurrency<GrantedTool[]>(
        [
          () =>
            grantedTools({ store: pluginStore, botId, actorId, initiator }),
          async () => {
            const selected = await resolveScopedAgentModel(botId, () =>
              agentModels.resolveModel(botId),
            ).catch(() => null);
            const modelId =
              selected ??
              (await modelSettings.resolve().catch(() => null))?.model;
            return webToolsForModel({ settings: webSearchSettings, modelId });
          },
          () =>
            stripOwnerPrivate
              ? emptyTools()
              : github.tools(actorId, botId, initiator).catch(() => []),
          () =>
            isPanelRefresh
              ? emptyTools()
              : chatFiles.tools(actorId, botId, initiator).catch(() => []),
          async () => {
            try {
              return isPanelRefresh || stripOwnerPrivate
                ? []
                : await mediaPool.tools(actorId, botId, initiator);
            } catch {
              return [];
            }
          },
          async () =>
            !isPanelRefresh && (await speechService.isTtsReady())
              ? speechService.tools({ actorId, agentId: botId })
              : [],
          () =>
            imDevices ? deviceToolsFor(actorId, botId, initiator) : emptyTools(),
          async () => {
            if (!enableApps) return [];
            const [actor, activeApps] = await Promise.all([
              resolveTurnActor(actorId, options?.turnAppScope),
              resolveTurnActiveApps(options?.turnAppScope),
            ]);
            return createApprovedAppTools({
              store: appPackageStore,
              runner: appSandboxRunner,
              preloadedApps: activeApps,
              botId,
              actorId,
              canExposeApp: (app) =>
                actor.role === "admin" || app.createdBy === actor.id,
              authorize: async (call) => {
                    const detail = await appPackageStore
                      .get(call.appId)
                      .catch(() => null);
                    const rejectApp = (reasonKey: string, reason: string) =>
                      recordAuditEvent(auditStore, {
                        eventType: "mcp.call_rejected",
                        targetType: "app_package",
                        targetId: `${call.appId}/${call.toolName}`,
                        actorUserId: call.actorId,
                        initiator,
                        payload: {
                          bot: call.botId,
                          appId: call.appId,
                          digest: call.digest,
                          tool: call.toolName,
                          reason: reasonKey,
                        },
                      })
                        .catch(() => {})
                        .then(() => ({ allowed: false as const, reason }));
                    if (
                      !detail?.installed ||
                      !detail.enabled ||
                      detail.approvedDigest !== call.digest ||
                      detail.currentDigest !== call.digest
                    ) {
                      return rejectApp(
                        "digest_or_state_invalid",
                        "该微应用已被停用或发生版本变更，需经管理员重新审阅当前摘要后方可调用。",
                      );
                    }
                    if (!(await canActorAccessApp(call.actorId, detail))) {
                      return rejectApp(
                        "actor_not_authorized",
                        "当前账号无权调用此微应用（仅管理员或该微应用创建者可调用）。",
                      );
                    }
                    await recordAuditEvent(auditStore, {
                      eventType: "mcp.call_succeeded",
                      targetType: "app_package",
                      targetId: `${call.appId}/${call.toolName}`,
                      actorUserId: call.actorId,
                      initiator,
                      payload: {
                        bot: call.botId,
                        appId: call.appId,
                        digest: call.digest,
                        tool: call.toolName,
                        effect: call.effect,
                      },
                    }).catch(() => {});
                    return { allowed: true };
                  },
                });
          },
          async () => {
            if (shouldCheckMcpAdd) {
              offerMcpAdd =
                (
                  await resolveTurnActor(actorId, options?.turnAppScope).catch(
                    () => null,
                  )
                )?.role === "admin";
            }
            return [];
          },
        ],
        6,
      );

      const sharingService = getSharingService();
      const rawTools: GrantedTool[] = [
        ...(stripOwnerPrivate
          ? []
          : confirmations.tools(actorId, botId, initiator)),
        ...(stripOwnerPrivate || scheduleFiring
          ? []
          : wakeUpTools({
              store: wakeUpStore,
              ownerUserId: actorId,
              agentId: botId,
              initiator,
            })),
        ...(isPanelRefresh
          ? []
          : memoryNotes.tools(
              actorId,
              botId,
              imUntrusted || isGroupScope ? { isGroupChat: true } : undefined,
            )),
        ...(stripOwnerPrivate ? [] : fleetAudit.tools(actorId)),
        ...(isPanelRefresh
          ? []
          : chisaSkills.tools(actorId, botId, {
              availableToolNames: () =>
                rawTools.flatMap((t) => [t.name, t.ref]),
            })),
        ...(!stripOwnerPrivate && sharingService
          ? sharingService.tools(actorId, botId)
          : []),
        ...(stripOwnerPrivate ? [] : vault.tools(actorId, botId, initiator)),
        ...(stripOwnerPrivate ? [] : createImaTools(actorId, { vault })),
        ...githubTools,
        ...(stripOwnerPrivate ? [] : personalSources.tools(actorId)),
        ...(isPanelRefresh ? [] : pages.tools(actorId, botId, initiator)),
        ...chatFilesTools,
        ...mediaPoolTools,
        ...ttsTools,
        ...mcpGrantedTools,
        ...devices,
        ...(config.generativeUi && !isImScope
          ? renderUiTools({ replySources: config.replySources === true })
          : []),
        ...webTools,
        ...connectServiceTools({
          store: pluginStore,
          ownerUserId: actorId,
          botId,
          search: (query, count) => webSearch(query, count ?? 5),
          builtinSources: async () => {
            if (imUntrusted) {
              return {
                email: { connected: false, email: null, imapHost: null },
                calendar: { connected: false, label: null, eventCount: 0 },
                github: { connected: false, login: null },
              };
            }
            const [ps, gh] = await Promise.all([
              personalSources.status(actorId).catch(() => null),
              github.status(actorId).catch(() => null),
            ]);
            return {
              email: {
                connected: Boolean(ps?.email),
                email: ps?.email?.email ?? null,
                imapHost: ps?.email?.imapHost ?? null,
              },
              calendar: {
                connected: Boolean(ps?.calendar),
                label: ps?.calendar?.label ?? null,
                eventCount: ps?.calendar?.eventCount ?? 0,
              },
              github: {
                connected: Boolean(gh),
                login: gh?.login ?? null,
              },
            };
          },
          canAutoEnable: async () => {
            const actor = await actorFor(actorId);
            return {
              allowed: actor.role === "admin",
              by: actor.id,
            };
          },
          offerMcpAdd,
        }),
        ...(enableApps
          ? createAppBuilderTools({
              store: appPackageStore,
              actorId,
              isAdmin: async () => (await actorFor(actorId)).role === "admin",
            })
          : []),
        ...appTools,
        ...(config.generativeUi && !isImScope
          ? getLivePanelService().tools(actorId, botId, {
              ...(initiator.kind === "routine" && initiator.id.startsWith("lp_")
                ? { refreshOf: initiator.id }
                : {}),
              isAdmin: async () => (await actorFor(actorId)).role === "admin",
            })
          : []),
        ...(config.extras?.includes("workflows")
          ? workflowChatTools({
              store: workflowStore,
              engine: workflowEngineRef,
              ownerUserId: actorId,
              botId,
              initiator,
            })
          : []),
      ];
      rawTools.push(createInspectToolSchemaTool(() => rawTools));
      return confirmations.wrap(rawTools, {
        ownerUserId: actorId,
        agentId: botId,
        initiator,
      });
    };

  const loadInstructionsForActor = (actorId: string) => () =>
    userInstructionsStore.read(actorId);

  const loadAttachmentForActor = turnAttachmentLoader(
    chatFiles,
    (actorId, threadId, id) =>
      loadAttachmentForTurn(database, { actorId, threadId }, id),
  );

  const markAttachmentsSentForActor =
    (actorId: string) => (ids: readonly string[], threadId: string) =>
      markAttachmentsSent(database, { actorId, threadId }, ids);

  const signRunForActor =
    (
      actorId: string,
      initiator: AuditInitiator = PERSON_INITIATOR,
      depth?: number,
    ) =>
    (
      botId: string,
      runId: string,
      threadId?: string,
      previousAssertion?: unknown,
    ) => {
      const previous = readRunAssertion(
        previousAssertion,
        config.keyEncryptionKey,
      );
      if (previous?.handoff) {
        return bindHandoffExecution(
          previous,
          { botId, actorId, runId, threadId },
          config.keyEncryptionKey,
        );
      }
      if (initiator.kind === "person" && threadId) {
        void approvalQuestions
          .markAnsweredInPlace(actorId, threadId, runId)
          .catch(() => undefined);
      }
      return mintRunAssertion(
        {
          botId,
          actorId,
          runId,
          threadId,
          initiator,
          ...(depth ? { depth } : {}),
        },
        config.keyEncryptionKey,
      );
    };

  const loadVendors = async () => pluginStore.serverIds();

  const selectionForActor = (actorId: string): ToolSelection => ({
    loadSkills: (botId) => grantedSkills({ store: pluginStore, botId }),
    choose: (prompt, signal) =>
      chooseSkills(prompt, signal, {
        userId: actorId,
        kind: "classifier",
        scenario: "skills",
      }),
    record: async (botId, selection) => {
      await recordAuditEvent(auditStore, {
        eventType: "mcp.tools_discovered",
        targetType: "bot",
        targetId: botId,
        actorUserId: actorId,
        payload: {
          bot: botId,
          reason: selection.reason,
          granted: selection.granted,
          offered: selection.offered.length,
          skills: selection.skills,
        },
      });
    },
  });

  const agentFetch = createAgentFetch({
    allowPrivateHosts: config.computer?.allowPrivateHosts === true,
    allowedHosts: config.agentEndpointAllowedHosts,
    onRefusal: ({ address, reason }) => {
      void recordAuditEvent(auditStore, {
        eventType: "agent.dial_refused",
        targetType: "agent_endpoint",
        targetId: address,
        payload: { address, reason },
      }).catch((error) => {
        logger.error("Could not record a refused agent dial.", error);
      });
    },
  });

  const personQuestions = createWorkQueue(database);
  /*
   * 权限判定的统一入口（`approvals/decision.ts`：边界 `action_policy` → 确认 `confirmations` →
   * 审批 `approvals`）。协调工具（交接、向用户提问、Bot 工厂）不在确认类别里，确认层不适用，
   * 由审批层决定；这里不再把审批层单独交给调用方去拼。
   */
  const permissionGate = createPermissionDecision({
    approve: approvalService.gate,
  });
  const coordination = createCoordinationTools({
    desk: handoffDesk,
    caps: config.handoff,
    approvalGate: permissionGate,
    privateShare: {
      check: createPrivateShareCheck({ approvals: approvalService.store }),
      audienceFor: async (from, target) => {
        const roster = await agentProfileStore.list(
          await actorFor(from.actorId),
        );
        const wanted = target.trim().toLowerCase();
        const found =
          roster.find((candidate) => candidate.id.toLowerCase() === wanted) ??
          roster.find(
            (candidate) =>
              !candidate.hidden &&
              candidate.deletedAt === null &&
              candidate.name.toLowerCase() === wanted,
          );
        if (!found?.ownerUserId || found.ownerUserId === from.actorId)
          return null;
        return {
          kind: "handoff",
          id: found.ownerUserId,
          recipientUserIds: [found.ownerUserId],
          label: found.name,
        };
      },
      questionAudience: async (from) => {
        const channel = await channelSourceForRun(from);
        const group = channel ? null : await groupSourceForRun(database, from);
        const source = channel ?? group;
        if (!source) return null;
        const members = (
          await database
            .select({ userId: channelMemberships.userId })
            .from(channelMemberships)
            .where(eq(channelMemberships.channelId, source.channelId))
        ).map((row) => row.userId);
        if (members.every((userId) => userId === from.actorId)) return null;
        return {
          audience: {
            kind: group ? "group" : "channel",
            id: source.channelId,
            recipientUserIds: members,
          },
          origin: channel
            ? { kind: "shared_conversation", sharedWithUserIds: members }
            : { kind: "private_conversation" },
        };
      },
    },
    botsReachableFrom: (botId) => pluginStore.botsReachableFrom(botId),
    factory: createBotFactory({
      queries: createBotFactoryQueries(database),
      queriesWithin: (executor) => createBotFactoryQueries(executor),
      coworker: coworkerService,
      actorFor: async (userId) => ({
        ...(await actorFor(userId)),
        email: (await peopleStore.find(userId))?.email,
      }),
      caps: config.botFactory,
      auditStore,
      approvalGate: permissionGate,
      grant: (kind, ref, agentId, by, executor) =>
        pluginStore.grant(kind, ref, agentId, by, executor),
      pause: (ownerUserId, agentId) => botLifecycle.pause(ownerUserId, agentId),
      purge: agentPurge,
      catalog: modelCatalog,
      setModel: (actor, agentId, model) =>
        agentModels.set(actor, agentId, model),
      approvalsUrl: config.appUrl ? `${config.appUrl}/approvals` : undefined,
    }),
    auditStore,
    authoriseRun: (run) =>
      authoriseCoordinationRun(run, {
        canUseBot: async (scope) => {
          const person = await peopleStore.find(scope.actorId);
          if (!person || person.revoked) return false;
          return (
            (await agentProfileStore.get(
              await actorFor(scope.actorId),
              scope.botId,
            )) !== null
          );
        },
        sourceThread: sourceForCoordinationRun,
        delegationFor: (claim, run) =>
          readCoordinationHandoffClaim(database, claim, run),
      }),
    route: async (question) => {
      const workerOrigin = await resolveWorkerDecisionOrigin(
        database,
        question.actorId,
        question.threadId,
      );
      const source =
        (await sourceForCoordinationRun(question)) ??
        (workerOrigin.parentThreadId
          ? await sourceForCoordinationRun({
              ...question,
              threadId: workerOrigin.parentThreadId,
            })
          : null);
      if (!source)
        return {
          refusal: "That question could not reach its source conversation.",
        };
      const key = sha256Hex(JSON.stringify([
            question.actorId,
            question.botId,
            question.runId,
            question.question,
          ]));
      const queued = await personQuestions.offer({
        kind: "person.question",
        key,
        payload: {
          ...question,
          sourceBotId: source.botId,
          channelId: source.channelId,
          mode: "completed_question",
          ...(workerOrigin.originTaskId
            ? { originTaskId: workerOrigin.originTaskId }
            : {}),
          ...(workerOrigin.originTaskTitle
            ? { originTaskTitle: workerOrigin.originTaskTitle }
            : {}),
          ...(workerOrigin.replyToMessageId
            ? { replyToMessageId: workerOrigin.replyToMessageId }
            : {}),
          ...(workerOrigin.replyToExcerpt
            ? { replyToExcerpt: workerOrigin.replyToExcerpt }
            : {}),
          toolName: "ask_person",
          args: {
            question: question.question,
            ...(question.why ? { why: question.why } : {}),
          },
        },
      });
      if (queued === "refused")
        return { refusal: "The question could not be saved for its person." };
      await channelStore.recordActivity(
        await actorFor(question.actorId),
        source.channelId,
        {
          text: `A question needs your answer: ${question.question}`,
          agentId: source.botId,
          at: new Date(),
        },
        { id: `question:${key}` },
      );
      if (question.threadId) {
        const botName =
          (
            await agentProfileStore
              .get(await actorFor(question.actorId), question.botId)
              .catch(() => null)
          )?.name ?? question.botId;
        await getDeliveryNotifications()(
          {
            ownerUserId: question.actorId,
            channelId: source.channelId,
            agentId: source.botId,
            threadId: question.threadId,
          },
          {
            id: key,
            text: encodeNotificationDescriptor({
              type: "question-asked",
              botName,
              question: question.question,
            }),
            kind: "question",
            requestId: key,
          },
        );
      }
      return {
        reached:
          "the person in the source conversation; the question is saved awaiting their reply",
      };
    },
  });

  const coordinationForActor =
    (
      actorId: string,
      initiator: AuditInitiator = PERSON_INITIATOR,
      baseDepth = 0,
    ) =>
    async (botId: string, input: RunAgentInput) => {
      const assertion = readRunAssertion(
        runAssertionValue(input.forwardedProps),
        config.keyEncryptionKey,
      );
      if (
        assertion &&
        (assertion.botId !== botId || assertion.actorId !== actorId)
      )
        throw new Error("The run assertion does not match this Bot and owner.");
      const run: RunAssertion = assertion?.handoff
        ? assertion
        : {
            botId,
            actorId,
            runId: input.runId,
            threadId: input.threadId,
            depth: assertion?.depth ?? baseDepth,
            initiator: assertion?.initiator ?? initiator,
          };
      const tools = await coordination.toolsForRun(run);
      return tools.map((tool) => ({
        ...tool,
        execute: async (args: unknown) => {
          if (!args || typeof args !== "object" || Array.isArray(args))
            return `${REFUSAL_MARKER} Tool arguments must be an object.`;
          const result = await coordination.call({
            name: tool.name,
            args: args as Record<string, unknown>,
            run,
          });
          if (!result)
            throw new Error("A coordination tool was not dispatched.");
          const snapshot = currentApprovalContext();
          if (
            tool.name === "ask_person" &&
            run.initiator?.kind === "responsibility" &&
            snapshot &&
            !result.text.startsWith(REFUSAL_MARKER)
          )
            throw new HeadlessToolSuspension(
              "This responsibility is waiting for the person's answer.",
              {
                kind: PERSON_QUESTION_WAITING,
                continuation: snapshot,
              },
            );
          return result.text;
        },
      }));
    };

  const actorAgentResolver = createActorAgentResolver({
    loadAgents: loadAgentsForActor,
    ...(loadAgentForActor ? { loadAgent: loadAgentForActor } : {}),
    model: runtimeModel,
    resolveModelApiKey: resolveRuntimeModelApiKey,
    resolveConnection: resolveRuntimeConnection,
    resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
    quota: {
      resolveIsAdmin: async (userId) =>
        (await actorFor(userId)).role === "admin",
      admit: quotaService.admit,
      recordUsage: quotaService.recordUsage,
    },
    adaptiveRouter,
    scenarioFor: async (scenario) =>
      resolveScenarioRoute(await scenarioRouting.config(), scenario),
    scenarioLog: logScenarioRouteEvent,
    modelObserver: modelObservationService,
    usageBreakdown: usageBreakdownService,
    promptWorkbench: promptWorkbenchStore,
    environment: config.environment,
    describeImageForActor: (actorId) => async (agentId, part) => {
      const vision = await chatFiles.media
        .visionFor(actorId, agentId)
        .catch(() => null);
      if (vision?.kind !== "model") return null;
      try {
        return await chatFiles.media.describeTransient(
          { bytes: Buffer.from(part.data, "base64"), mimeType: part.mediaType },
          vision.config,
          { guardPublic: vision.guardPublic },
        );
      } catch {
        return null;
      }
    },
    stallGuard,
    loadToolsForActor: (actorId, initiator, options) =>
      restrictToolsForWorkflow(
        initiator,
        loadToolsForActor(actorId, initiator, options),
      ),
    signRunForActor,
    computerGuidance: config.computer ? COMPUTER_GUIDANCE : undefined,
    loadVendors,
    selectionForActor,
    agentFetch,
    handoffForActor: (actorId, initiator, depth, getBaseToolNames) => {
      const coordinationTools = restrictNamedToolsForWorkflow(
        initiator,
        coordinationForActor(actorId, initiator, depth),
      );
      return async (botId, input) => {
        const props = input.forwardedProps as
          | {
              panelAuthoring?: { sessionId?: unknown };
              chisabotWorker?: unknown;
              chisabotWorkerDelivery?: unknown;
              chisabotSchedule?: unknown;
            }
          | undefined;
        const threadId = input.threadId;
        const isWorkerProp = Boolean(props?.chisabotWorker);
        const isDeliveryProp = Boolean(props?.chisabotWorkerDelivery);
        const isPerson = !initiator || initiator.kind === "person";
        const imOf = imConnectionOf(initiator);
        const firing =
          Boolean(props?.chisabotSchedule) ||
          (initiator?.kind === "routine" &&
            initiator.id.startsWith("schedule:"));
        const canUseNonWorkerThread =
          Boolean(threadId) && !isWorkerProp && !threadId.startsWith("worker-");
        const workerService = getWorkerService();
        const localAgents = getLocalAgents();
        const canDelegateCandidate =
          Boolean(workerService) &&
          (isPerson || isDeliveryProp) &&
          canUseNonWorkerThread;
        const canScheduleCandidate =
          canUseNonWorkerThread &&
          (isPerson || Boolean(imOf) || firing || isDeliveryProp);
        const isPersonPrimaryCandidate = isPerson && !isWorkerProp;
        const needsGroupCheck =
          Boolean(threadId) &&
          (canDelegateCandidate ||
            canScheduleCandidate ||
            isPersonPrimaryCandidate);

        const [coordinated, isGroupThread] = await Promise.all([
          coordinationTools(botId, input),
          needsGroupCheck && threadId
            ? isGroupChannelThread(threadId).catch(() => true)
            : Promise.resolve(false),
        ]);

        const handoffTurnContext = resolveTurnContext({
          threadId,
          forwardedProps: input.forwardedProps,
          ...(imOf ? { surface: "im" as const } : {}),
          ...(isGroupThread ? { isGroupChat: true } : {}),
        });
        const inGroupScope = isGroupTurnContext(handoffTurnContext);
        const delegating = canDelegateCandidate && !inGroupScope;
        const scheduling = canScheduleCandidate && !inGroupScope;
        const isPersonPrimaryTurn =
          isPersonPrimaryCandidate && (!threadId || !inGroupScope);
        if (isPersonPrimaryTurn && threadId && !isDeliveryProp) {
          deviceHub.advanceDirectionEpoch(actorId, threadId);
        }

        const companionProps = extractBrowserCompanionProps(
          input.forwardedProps,
        );
        const imUntrustedForCompanion =
          Boolean(imOf) && imUntrustedScopeStore.getStore() === true;
        const allowCompanionRouting =
          !isWorkerProp &&
          !imUntrustedForCompanion &&
          (!imOf || Boolean(getImService()?.allowsDevices(imOf))) &&
          (isPerson || Boolean(imOf) || isDeliveryProp);

        let agentOwnerPromise: Promise<string | null | undefined> | undefined;
        const getAgentOwner = () =>
          (agentOwnerPromise ??= pluginStore
            .agentOwner(botId)
            .catch(() => undefined));
        let botNamePromise: Promise<string | null> | undefined;
        const getBotName = () =>
          (botNamePromise ??= actorFor(actorId)
            .then((actor) => agentProfileStore.get(actor, botId))
            .then((profile) => profile?.name ?? null)
            .catch(() => null));

        const emptyTools = () => Promise.resolve<readonly GrantedTool[]>([]);
        const wrapTools = (
          fn: () => Promise<readonly GrantedTool[]> | readonly GrantedTool[],
        ) =>
          restrictNamedToolsForWorkflow(initiator, async () => [
            ...(await fn()),
          ]);
        const sessionId = props?.panelAuthoring?.sessionId;
        const validSessionId =
          typeof sessionId === "string" && sessionId && sessionId.length <= 128
            ? sessionId
            : null;

        const slices = await runWithConcurrency<readonly GrantedTool[]>(
          [
            () =>
              delegating && workerService
                ? wrapTools(() =>
                    workerService.delegationTools({
                      ownerUserId: actorId,
                      agentId: botId,
                      threadId,
                      messages: input.messages,
                    }),
                  )()
                : emptyTools(),
            () =>
              scheduling
                ? wrapTools(() =>
                    getSchedules().tools({
                      owner: actorId,
                      agentId: botId,
                      threadId,
                      imConnectionId: imOf,
                      firing,
                    }),
                  )()
                : emptyTools(),
            () =>
              localAgents && (delegating || scheduling)
                ? wrapTools(async () => {
                    const owner = await getAgentOwner();
                    if (typeof owner === "string" && owner !== actorId)
                      return [];
                    const effectiveInitiator = initiator ?? PERSON_INITIATOR;
                    const preloadedNames = getBaseToolNames?.(botId);
                    return localAgents.tools({
                      ownerUserId: actorId,
                      botId,
                      botName: await getBotName(),
                      threadId,
                      parentRunId: input.runId,
                      parentDepth: depth ?? 0,
                      parentInitiator: effectiveInitiator,
                      ...(preloadedNames !== undefined
                        ? { parentAllowedToolNames: preloadedNames }
                        : {
                            resolveParentAllowedToolNames: () =>
                              restrictToolsForWorkflow(
                                effectiveInitiator,
                                loadToolsForActor(actorId, effectiveInitiator),
                              )(botId)
                                .then((loaded) =>
                                  loaded.map((tool) => tool.name),
                                )
                                .catch(() => []),
                          }),
                    });
                  })().catch(() => [])
                : emptyTools(),
            () =>
              threadId
                ? wrapTools(() =>
                    historyRecoverTools({ database, threadId }),
                  )().catch(() => [])
                : emptyTools(),
            () =>
              isPersonPrimaryTurn
                ? wrapTools(() =>
                    createSessionSearchTools({
                      database,
                      ownerUserId: actorId,
                      ...(threadId ? { currentThreadId: threadId } : {}),
                    }),
                  )().catch(() => [])
                : emptyTools(),
            () =>
              allowCompanionRouting
                ? wrapTools(async () => {
                    const owner = await getAgentOwner();
                    if (typeof owner === "string" && owner !== actorId)
                      return [];
                    if (threadId && companionProps.attachedExtensionDeviceId) {
                      browserCompanion.bindThreadAttachment({
                        ownerUserId: actorId,
                        threadId,
                        deviceId: companionProps.attachedExtensionDeviceId,
                        attached: companionProps.attached !== false,
                      });
                    }
                    const latestPromptText = (() => {
                      if (!Array.isArray(input.messages)) return null;
                      for (let i = input.messages.length - 1; i >= 0; i -= 1) {
                        const msg = input.messages[i];
                        if (msg?.role !== "user") continue;
                        if (
                          typeof msg.content === "string" &&
                          msg.content.trim()
                        ) {
                          return msg.content.trim();
                        }
                        if (Array.isArray(msg.content)) {
                          const joined = msg.content
                            .map((p) =>
                              p &&
                              typeof p === "object" &&
                              typeof (p as { text?: unknown }).text === "string"
                                ? (p as { text: string }).text
                                : "",
                            )
                            .join(" ")
                            .trim();
                          if (joined) return joined;
                        }
                      }
                      return null;
                    })();
                    const route = await browserCompanion.resolveRoute({
                      ownerUserId: actorId,
                      attachedExtensionDeviceId:
                        companionProps.attachedExtensionDeviceId,
                      ...(companionProps.attached !== undefined
                        ? { attached: companionProps.attached }
                        : {}),
                      ...(companionProps.attachedTab !== undefined
                        ? { attachedTab: companionProps.attachedTab }
                        : {}),
                      ...(companionProps.attachedTabs !== undefined
                        ? { attachedTabs: companionProps.attachedTabs }
                        : {}),
                      ...(companionProps.preferLocalChrome
                        ? { preferLocalChrome: true }
                        : {}),
                      userPromptText: latestPromptText,
                    });
                    if (route.mode !== "extension") return [];
                    return browserCompanion.toolsForRoute({
                      route,
                      actorId,
                      botId,
                      botName: await getBotName(),
                      ...(initiator ? { initiator } : {}),
                    });
                  })().catch(() => [])
                : emptyTools(),
            () =>
              validSessionId
                ? wrapTools(() =>
                    getPanels().authoring.tools(
                      { actorId, botId },
                      validSessionId,
                    ),
                  )()
                : emptyTools(),
          ],
          6,
        );

        return [coordinated, ...slices].flat();
      };
    },
    loadInstructionsForActor,
    loadAttachmentForActor,
    markAttachmentsSentForActor,
    loadPersonalMemoryForActor,
  });

  const buildAgentFor = async ({
    ownerUserId,
    agentId,
    initiator,
    depth,
    isGroupChat,
    turnContext,
    model,
    runId,
    pinnedTarget,
  }: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    isGroupChat?: boolean;
    turnContext?: TurnContext;
    model?: string | null;
    runId?: string;
    threadId?: string;
    pinnedTarget?: CanonicalTargetId;
  }) => {
    const actor = await actorFor(ownerUserId);
    const isGroupScope =
      Boolean(isGroupChat) ||
      (turnContext ? isGroupTurnContext(turnContext) : false);
    let agent: AbstractAgent | undefined;
    try {
      agent = await actorAgentResolver.resolveAgentForActor(actor, agentId, {
        initiator,
        depth,
        isGroupChat: isGroupScope,
        ...(turnContext ? { turnContext } : {}),
        modelOverride: model,
      });
    } catch (error) {
      if (!(error instanceof CoworkerUnavailableError)) throw error;
    }
    if (!agent) {
      const error = new Error(
        `That Bot is no longer registered, so this routine has nothing to run: ${agentId}.`,
      );
      error.name = "RoutineBotNotRegistered";
      throw error;
    }
    if (pinnedTarget && isCoreRoutedAgent(agent)) {
      agent.setPinnedTargetHint(pinnedTarget, runId);
    }
    return agent;
  };

  const deploymentToolCaller: DeploymentToolCaller = async (input) => {
    const workflowRefusal = guardWorkflowCallback(input.initiator, input.name);
    if (workflowRefusal) return workflowRefusal;
    const coordinated = await coordination.call(input);
    if (coordinated) return coordinated;
    const imConnection = imConnectionOf(input.initiator);
    const imUntrusted =
      Boolean(imConnection) && isUntrustedImThread(input.run.threadId);
    const followUp = !imUntrusted
      ? wakeUpTools({
          store: wakeUpStore,
          ownerUserId: input.actorId,
          agentId: input.botId,
          ...(input.initiator ? { initiator: input.initiator } : {}),
        }).find((candidate) => candidate.name === input.name)
      : undefined;
    if (followUp) {
      const text = await followUp.execute(input.args);
      return { text, isError: text.startsWith(REFUSAL_MARKER) };
    }
    const { name, args, botId, actorId, initiator } = input;
    const sharingService = getSharingService();
    const memory = [
      ...confirmations.wrap(
        memoryNotes.tools(
          actorId,
          botId,
          imUntrusted ? { isGroupChat: true } : undefined,
        ),
        {
          ownerUserId: actorId,
          agentId: botId,
          ...(initiator ? { initiator } : {}),
        },
      ),
      ...(!imUntrusted ? fleetAudit.tools(actorId) : []),
      ...(!imUntrusted
        ? vault.tools(actorId, botId, initiator ?? undefined)
        : []),
      ...pages.tools(actorId, botId, initiator ?? undefined),
      ...(!imUntrusted
        ? confirmations.wrap(personalSources.tools(actorId), {
            ownerUserId: actorId,
            agentId: botId,
            ...(initiator ? { initiator } : {}),
          })
        : []),
      ...(!imUntrusted && name.startsWith("github_")
        ? await github.tools(actorId, botId, initiator ?? undefined)
        : []),
      ...(/^(image_|file_share$|chat_file_search$|chat_files_)/.test(name)
        ? await chatFiles
            .tools(actorId, botId, initiator ?? undefined)
            .catch(() => [])
        : []),
      ...(!imUntrusted &&
      /^(media_pool_list$|image_generate_multi$|video_generate$|video_inspect$)/.test(
        name,
      )
        ? await mediaPool
            .tools(actorId, botId, initiator ?? undefined)
            .catch(() => [])
        : []),
      ...(!imUntrusted && name === "session_search"
        ? createSessionSearchTools({
            database,
            ownerUserId: actorId,
            ...(input.run.threadId
              ? { currentThreadId: input.run.threadId }
              : {}),
          })
        : []),
      ...(name === "speech_synthesize"
        ? speechService.tools({ actorId, agentId: botId })
        : []),
      ...(!imUntrusted && name === "export_bot_template" && sharingService
        ? sharingService.tools(actorId, botId)
        : []),
    ].find((candidate) => candidate.name === name);
    if (memory) {
      const text = await memory.execute(args);
      return { text, isError: text.startsWith(REFUSAL_MARKER) };
    }
    if (name === RENDER_UI_TOOL) {
      if (!config.generativeUi)
        return {
          text: `${REFUSAL_MARKER} 这个部署关闭了生成式界面。`,
          isError: true,
        };
      const text = executeRenderUi(args);
      return { text, isError: text.startsWith(REFUSAL_MARKER) };
    }
    if (name.startsWith("browser_") && isBrowserCompanionOperation(name)) {
      if (
        imUntrusted ||
        (imConnection && !getImService()?.allowsDevices(imConnection))
      ) {
        return {
          text: `${REFUSAL_MARKER} IM 群聊、非号主私聊或未开启设备开关的连接不可操作主人本机浏览器扩展。`,
          isError: true,
        };
      }
      const owner = await pluginStore.agentOwner(botId).catch(() => undefined);
      if (typeof owner === "string" && owner !== actorId) {
        return {
          text: `${REFUSAL_MARKER} 团队共享机器人不可操作你的本机浏览器扩展。`,
          isError: true,
        };
      }
      const botName = await agentProfileStore
        .get(await actorFor(actorId), botId)
        .then((profile) => profile?.name ?? null)
        .catch(() => null);
      return browserCompanion.executeAgentToolCall({
        ownerUserId: actorId,
        botId,
        botName,
        ...(input.run.threadId ? { threadId: input.run.threadId } : {}),
        operation: name,
        args,
        ...(initiator ? { initiator } : {}),
      });
    }
    if (name.startsWith("device_")) {
      if (
        imUntrusted ||
        (imConnection && !getImService()?.allowsDevices(imConnection))
      ) {
        return {
          text: `${REFUSAL_MARKER} IM 群聊、非号主私聊或未开启设备开关的连接不可操作主人设备。`,
          isError: true,
        };
      }
      const rawDeviceTools = await deviceToolsFor(
        actorId,
        botId,
        initiator ?? undefined,
      );
      const deviceTool = confirmations
        .wrap(rawDeviceTools, {
          ownerUserId: actorId,
          agentId: botId,
          ...(initiator ? { initiator } : {}),
        })
        .find((candidate) => candidate.name === name);
      if (!deviceTool) {
        return {
          text: `${REFUSAL_MARKER} 这项设备工具现在不可用：用户的电脑不在线，或这项能力在所有在线设备上都是关闭的（设置 → 设备 → 权限）。`,
          isError: true,
        };
      }
      const text = await deviceTool.execute(args);
      return { text, isError: text.startsWith(REFUSAL_MARKER) };
    }
    const actorOutcome = await imUntrustedScopeStore.run(
      imUntrusted,
      async () => {
        const actorTool = (
          await restrictToolsForWorkflow(
            initiator ?? PERSON_INITIATOR,
            loadToolsForActor(actorId, initiator ?? PERSON_INITIATOR),
          )(botId)
        ).find(
          (candidate) => candidate.name === name || candidate.ref === name,
        );
        if (!actorTool) return null;
        const text = await actorTool.execute(args);
        return { text, isError: text.startsWith(REFUSAL_MARKER) };
      },
    );
    if (actorOutcome) return actorOutcome;
    return null;
  };

  return {
    canActorAccessApp,
    loadToolsForActor,
    coordination,
    actorAgentResolver,
    buildAgentFor,
    deploymentToolCaller,
  };
}
