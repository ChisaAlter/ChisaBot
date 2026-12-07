import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AbstractAgent, BaseEvent, Message } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import { z } from "zod";
import type { CanonicalTargetId, NativeCoreKind } from "../../shared/agent-core";
import { COMPUTER_GUIDANCE } from "../../shared/bot-prompt";
import { isBrowserCompanionOperation } from "../../shared/browser-companion";
import { connectSnapshotAnchors } from "../../shared/connect-snapshot";
import { DICTATION_HTTP_IDLE_SECONDS } from "../../shared/dictation";
import { RENDER_UI_TOOL } from "../../shared/json-render/catalog";
import { resolveScenarioRoute } from "../../shared/model-scenario-routing";
import { selectActiveDefaultModel } from "../../shared/model-selection";
import { guardedFetch } from "../../shared/net/guarded-fetch";
import { OPS_CODES } from "../../shared/ops-codes";
import { bumpOps } from "../../shared/ops-counters";
import { type PanelCapability, PanelError } from "../../shared/panels/types";
import { buildResponsibilityTurn } from "../../shared/responsibility-turn";
import {
  proposedSkillSchema,
  savedSkillAnswer,
} from "../../shared/skill-authoring";
import { workOwner } from "../../shared/work-owner";
import { createActivityStore } from "./activity/activity";
import {
  createExecutionNodeStore,
  createPgExecutionNodeStorage,
} from "./admin/execution-node-store";
import {
  createHarnessSettingsService,
  createPgHarnessSettingsStorage,
} from "./admin/harness-settings";
import { createAdminSmokeRoutes } from "./admin-smoke";
import { createAdaptiveRouter } from "./agents/adaptive-router";
import {
  CoworkerUnavailableError,
  createActorAgentResolver,
} from "./agents/agent-resolver";
import {
  createBotFactory,
  createBotFactoryQueries,
} from "./agents/bot-factory";
import {
  mintRunAssertion,
  type RunAssertion,
  readApprovedRunAssertion,
  readRunAssertion,
} from "./agents/callback-token";
import { canUseComputer } from "./agents/computer-access";
import { createContextPolicyStore } from "./agents/context-policy-store";
import {
  AgentCoreError,
  createAgentCoreEngineService,
} from "./agents/core-engine-service";
import { createCoreSessionLedger } from "./agents/core-session-ledger";
import { createAgentCoreStore } from "./agents/core-store";
import { currentDateContext, USER_TIME_ZONE } from "./agents/current-date";
import { createDshHealthMonitor } from "./agents/dsh-health";
import { createDshSubagentRunner } from "./agents/dsh-subagent-runner";
import { createAgentFetch } from "./agents/endpoint";
import { createHandoffDesk, HANDOFF_KIND } from "./agents/handoff";
import { createHandoffDelivery } from "./agents/handoff-delivery";
import { createHandoffExecutions } from "./agents/handoff-execution";
import { createHandoffRunner } from "./agents/handoff-runner";
import {
  bindHandoffExecution,
  refreshApprovedHandoffRun,
  signHandoffDeliveryRun,
} from "./agents/handoff-signing";
import {
  authoriseCoordinationRun,
  createCoordinationTools,
  readCoordinationHandoffClaim,
} from "./agents/handoff-tool";
import {
  createPgHistorySummaryStore,
  lastMeasuredUsage,
} from "./agents/history-budget";
import { historyRecoverTools } from "./agents/history-recover";
import {
  createHistorySummaryModelService,
  createHistorySummaryModelStore,
} from "./agents/history-summary-settings";
import { createRuntimeKernelRoutes } from "./agents/kernel-status";
import {
  BotPausedError,
  configureBotLifecycle,
  createBotLifecycleStore,
} from "./agents/lifecycle";
import { createBotReset } from "./agents/lifecycle-reset";
import {
  clearModelPlanUnavailable,
  isModelPlanUnavailable,
} from "./agents/model-fallback";
import {
  createModelFallbackService,
  createModelFallbackStore,
} from "./agents/model-fallback-settings";
import { createModelObservationService } from "./agents/model-observation";
import {
  createScenarioRoutingService,
  createScenarioRoutingStore,
} from "./agents/model-scenario-routing";
import { createAgentModelService } from "./agents/model-selection";
import { createPrimaryAgentService } from "./agents/primary-agent-service";
import { createAgentProfileStore } from "./agents/profile-store";
import type { AgentActor } from "./agents/profile-types";
import { createAgentPurge } from "./agents/purge";
import {
  createPgRoutingLogStorage,
  createRoutingAdminRoutes,
} from "./agents/routing-log";
import { createRuntimeAgentLoader } from "./agents/runtime-agents";
import {
  createScenarioCompleter,
  scenarioConnectionResolver,
} from "./agents/scenario-connection";
import { createPgScenarioRouteLogStorage } from "./agents/scenario-route-log";
import { createCoworkerService } from "./agents/service";
import {
  createWakeUpRunner,
  createWakeUpStore,
  wakeUpTools,
} from "./agents/wake-up";
import { createApp } from "./app";
import { createApprovedActionExecutor } from "./approvals/execute";
import {
  PERSON_QUESTION_WAITING,
  resumePersonQuestion,
} from "./approvals/question-resume";
import {
  createApprovalQuestions,
  type PersonQuestion,
  personQuestionSchema,
  questionConversationBot,
} from "./approvals/questions";
import {
  type ApprovalResumeDependencies,
  createApprovalService,
  isApprovalRecheck,
} from "./approvals/service";
import { createApprovalStore } from "./approvals/store";
import {
  ApprovalRefusedError,
  currentApprovalContext,
  parseApprovalContinuation,
  parseApprovalResult,
} from "./approvals/types";
import { shrinkAvatarImageToJpeg } from "./audio/ffmpeg-transcode";
import { createSpeechService } from "./audio/speech-service";
import { createSpeechSettingsStore } from "./audio/speech-settings";
import {
  type AuditInitiator,
  createAuditReader,
  createAuditStore,
  DEPLOYMENT_INITIATOR,
  PERSON_INITIATOR,
  recordAuditEvent,
} from "./audit";
import { startRetentionSweeps } from "./audit-retention";
import { createAuth } from "./auth";
import {
  buildDesktopLocalAllowedOrigins,
  createDesktopLocalRequireUser,
  verifyDesktopLocalRequest,
} from "./auth/desktop-local-guard";
import { DEV_ACTOR, initializeDevActorUser } from "./auth/dev-actor";
import {
  createGatewayRoleSyncRoutes,
  createGatewayRoleVersionCoordinator,
  parseGatewayRoleVersionEntry,
} from "./auth/gateway-role-sync";
import {
  createGatewayRequireUser,
  GATEWAY_IDENTITY_HEADER,
  GatewayReplayCache,
  gatewaySecretFromEnvironment,
  isReplayedGatewayIdentity,
  resolveGatewayRequest,
  verifyGatewayIdentity,
} from "./auth/gateway-identity";
import type { AuthenticatedActor, AuthService } from "./auth/guards";
import { createRoleRepository, requireAdmin } from "./auth/guards";
import {
  type ChisaBotRole,
  setRoleInTx,
  syncExistingUserRoleInTx,
} from "./auth/roles";
import { createBotAvatars } from "./bot-avatars/service";
import { createBotThreads } from "./bot-threads";
import { createBrowserBookmarks } from "./browser-bookmarks/service";
import { readRunningBuild } from "./build-info";
import { runWithConcurrency } from "./lib/concurrency";
import {
  loadAttachmentForTurn,
  markAttachmentsSent,
  setChannelUploadMirror,
} from "./channels/attachments";
import { startDraftSweeps } from "./channels/drafts";
import {
  type AccountSignalKind,
  type ChannelActivityEvent,
  createChannelEventHub,
  publishChannelAccountSignal,
  startChannelActivityListener,
} from "./channels/events";
import {
  createGroupConversations,
  createGroupStore,
  groupSourceForRun,
} from "./channels/group";
import { createChannelStore } from "./channels/routes";
import { websocket as channelSocket } from "./channels/socket";
import { createStallGuard } from "./channels/stall-guard";
import {
  forgetSettledSummaries,
  offerChannelsAwaitingSummary,
  summariseClaimedChannels,
} from "./channels/summary";
import { createThreadIdentity } from "./channels/thread-identity";
import { createChannelTitler } from "./channels/titler";
import { createChannelUploadMirror } from "./chat-files/channel-mirror";
import { createChunkedUploadService } from "./chat-files/chunked-upload";
import { createBotLibraryService } from "./chat-files/library-service";
import { createMediaPoolService } from "./chat-files/media-pool-service";
import { createChatFiles, fileView } from "./chat-files/service";
import { turnAttachmentLoader } from "./chat-files/turn-attachments";
import { createChatShots } from "./chat-shots";
import { createHeadlessComponentTools } from "./components/headless";
import { createSandboxedStore } from "./components/sandboxed";
import { createComponentStore } from "./components/store";
import { createComposerAiSuggester } from "./composer/ai-suggestions";
import { createComposerService } from "./composer/index";
import { createInlineCompletionSuggester } from "./composer/inline-completion";
import { withComputerActivity } from "./computer/activity-recorder";
import {
  createActivityStore as createComputerActivityStore,
  installActivityStore,
} from "./computer/activity-store";
import { onControlReleased } from "./computer/control-blocks";
import {
  buildComputerStreamUrl,
  createDemonstrationStore,
  parseDemonstrationActionFrame,
} from "./computer/demonstration-store";
import { createDesktopBrowserBridge } from "./computer/desktop-browser-bridge";
import { createComputerGateway } from "./computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
  HeadlessToolsMiddleware,
} from "./computer/headless-tools";
import { createPageFrameStore } from "./computer/page-frames";
import { startPolicyListener } from "./computer/policy-listener";
import {
  NO_NETWORK_POLICY,
  startEgressPolicyPush,
  withPolicyPushOnWake,
} from "./computer/policy-network";
import {
  createPolicyStore,
  DEFAULT_ACTION_POLICY,
} from "./computer/policy-store";
import {
  createComputerProvider,
  createDynamicExecutionNodeProvider,
  describeComputerIsolation,
} from "./computer/provider";
import { createSnapshotStore } from "./computer/snapshot-store";
import {
  type DeploymentConfig,
  loadConfig,
  readConversationRuntimeEnvDefaults,
} from "./config";
import {
  isTurnTainted,
  markTurnTainted,
  withTurnTaint,
} from "./confirmations/context";
import {
  createComputerConfirmGate,
  createConfirmations,
} from "./confirmations/service";
import {
  currentAgentCoreRuntime,
  currentAgentKernel,
  type IdentifyActor,
  type IdentifyUser,
  isCoreRoutedAgent,
  mountConversationRuntime,
  normalizeModelBaseUrls,
  type RuntimeModelResolver,
  runtimeModelForEnvironment,
  setAgentCoreRuntime,
  setAgentKernel,
  setHistorySummaries,
  setModelContextWindowResolver,
  setModelFallbackCatalog,
  setModelFallbackList,
  setModelFileResolver,
  setModelOutputLimitResolver,
  setModelSummaryThresholdResolver,
  setModelVisionResolver,
  setPreviousRunUsageResolver,
  type ToolSelection,
} from "./conversation-runtime";
import { createConversationBindings } from "./conversations/bindings";
import {
  currentExecutionCapacityCorePinner,
  setExecutionCapacityCorePinner,
} from "./conversations/capacity";
import { createConfirmationResumer } from "./conversations/confirmation-resume";
import { dispatchContinuationWork } from "./conversations/continuation-work";
import { createConversationInteractions } from "./conversations/interactions";
import { createModelKeyPool } from "./conversations/key-pool";
import {
  assertConversationAdmissionOpenAsync,
  conversationAdmissionClosedAsync,
} from "./conversations/maintenance";
import { createMidTurnTriageClassifier } from "./conversations/mid-turn-triage";
import {
  authenticationRequired,
  isConversationPath,
  runAssertionValue,
} from "./conversations/protocol";
import { recoverConversations } from "./conversations/recovery";
import { eventStream } from "./conversations/routes";
import { createDshRunJournal } from "./conversations/run-journal";
import { loadDshTargets } from "./conversations/runtime-targets";
import { createSessionSearchTools } from "./conversations/session-search";
import {
  createSideThreadRoutes,
  createSideThreadStore,
} from "./conversations/side-threads";
import { createConversationSurfaceTools } from "./conversations/surface-tools";
import { createDshToolGateway } from "./conversations/tool-gateway";
import { createToolOperationStore } from "./conversations/tool-operations";
import {
  createCredentialAdminService,
  createCredentialStore,
  resolveModelApiKey,
} from "./credentials";
import type { Database } from "./db/client";
import { isPgliteUrl, parsePgliteDataDir } from "./db/pglite-client";
import { reasonWithoutStatement } from "./db/query-failure";
import {
  agents,
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  enterpriseSettings,
  responsibilityRuns,
  users,
} from "./db/schema";
import { panelTaskRequests } from "./db/schema/panels";
import { createForegroundRegistry } from "./delivery/foreground-registry";
import { createHostNotifications } from "./delivery/host-notifications";
import { createPersonalNotifications } from "./delivery/personal-notifications";
import { createPushService } from "./delivery/push-service";
import { createQuickIntents } from "./delivery/quick-intents";
import {
  createReplyNotifier,
  type ReplyNotifier,
} from "./delivery/reply-notifier";
import { createDeliveryStore } from "./delivery/store";
import type { DeliveryScope } from "./delivery/types";
import {
  createBrowserCompanionService,
  extractBrowserCompanionProps,
} from "./devices/browser-companion";
import { createDeviceHub } from "./devices/hub";
import { createPcReleaseWatcher } from "./devices/pc-release-watcher";
import {
  type CompanionRouteBridge,
  createDeviceRoutes,
} from "./devices/routes";
import { createDeviceStore } from "./devices/store";
import { deviceTools } from "./devices/tools";
import {
  createFederationRoutes,
  createFederationService,
} from "./federation/routes";
import { createFleetAudit } from "./fleet-audit/service";
import { executeRenderUi, renderUiTools } from "./generative-ui/render-ui";
import { createGithub } from "./github/service";
import { createImService, type ImService, imConnectionOf } from "./im/service";
import { createLinkPreviews } from "./link-preview/service";
import { createLivePanelService } from "./live-panels/service";
import { createLivePanelStore } from "./live-panels/store";
import {
  createLocalAgentService,
  type LocalAgentService,
} from "./local-agents/service";
import { createLocalConversations } from "./local-conversations";
import { createAutoMagpieService } from "./magpie";
import {
  createPersonalMemoryLoader,
  type LoadPersonalMemory,
} from "./memory/tools";
import { createMemoryNotes } from "./memory-notes/service";
import { createModelCatalogService } from "./model-catalog";
import {
  resolveScopedAgentModel,
  resolveScopedAgentModelConnection,
  resolveScopedModelConnection,
} from "./model-connection-context";
import {
  createModelSettingsService,
  createModelSettingsStore,
  modelPoolId,
} from "./model-settings";
import { createOpsBudgetRoutes } from "./ops-budget";
import {
  createAssistantSignalsProbe,
  createDatabasePinger,
  createOpsHealthRoutes,
} from "./ops-health";
import { flushOpsMetrics, startOpsMetricsStore } from "./ops-metrics-store";
import { createPages } from "./pages/service";
import { createNormalPanelTaskService } from "./panels/normal-task-service";
import { createPanelServices } from "./panels/service";
import { createGovernedPanelTaskAdapter } from "./panels/task-adapter";
import { recoverPanelTaskStatus } from "./panels/task-status";
import { createSignInNotifier, createSignInResumer } from "./passwords/resume";
import { createSignInService } from "./passwords/service";
import { createPasswordStore } from "./passwords/store";
import { createOnboardingStore } from "./people/onboarding";
import { createPeopleStore } from "./people/store";
import { createPersonalSources } from "./personal-sources/service";
import {
  buildActiveAppSkillsPrompt,
  createAppBuilderRoutes,
  createAppBuilderTools,
  createApprovedAppTools,
} from "./plugins/app-builder";
import {
  createAppPackageStore,
  createPgAppPackageStorage,
} from "./plugins/app-package";
import { createAppSandboxRunner } from "./plugins/app-sandbox-runner";
import { useComposioClient } from "./plugins/composio";
import { createComposioClient } from "./plugins/composio-adapter";
import { connectServiceTools } from "./plugins/connect-service";
import { backfillComposioLogos } from "./plugins/logos";
import {
  createMcpEnhancementRoutes,
  createMcpEnhancementStore,
  createPgMcpEnhancementStorage,
  extractValidatedMcpImages,
} from "./plugins/mcp-enhancements";
import { redirectUriFor } from "./plugins/oauth";
import { createPluginStore } from "./plugins/store";
import {
  type GrantedTool,
  grantedSkills,
  grantedTools,
  REFUSAL_MARKER,
  vendorAnswer,
} from "./plugins/tools";
import {
  createPrivateShareCheck,
  PRIVATE_SHARE_TOOL_REF,
} from "./proactive/private-share";
import { createPromptWorkbenchRoutes } from "./prompts/routes";
import {
  createPgPromptWorkbenchStorage,
  createPromptWorkbenchStore,
} from "./prompts/workbench-store";
import { createProviderOAuthProxy } from "./provider-oauth";
import { createPgQuotaStorage, createQuotaService } from "./quotas/service";
import {
  createPgUsageBreakdownStorage,
  createUsageBreakdownService,
} from "./quotas/usage-breakdown";
import { createResponsibilityBindingStore } from "./responsibilities/bindings";
import {
  createEmailTriggerRoutes,
  createSnsVerifier,
  fetchText as fetchSnsText,
  inboundEmailConfigFromEnv,
} from "./responsibilities/email";
import {
  createResponsibilityEngine,
  type ResponsibilityEngine,
} from "./responsibilities/engine";
import {
  createSlackTriggerIngest,
  slackAccessFrom,
  useSlackTriggerIngest,
} from "./responsibilities/slack";
import { createResponsibilityStore } from "./responsibilities/store";
import { responsibilityTools } from "./responsibilities/tools";
import { createTriggerIngressRoutes } from "./responsibilities/trigger-routes";
import { useTriggerTools } from "./responsibilities/trigger-tools";
import { createTriggerStore } from "./responsibilities/triggers";
import type { Responsibility } from "./responsibilities/types";
import {
  createPgWebhookPanelStore,
  createWebhookPanelRoutes,
} from "./responsibilities/webhook-panel-routes";
import { createModelCompleter, runtimeModelEndpoint } from "./routing/model";
import { sleepMs } from "./runtime/compat";
import type { ChisaBotServerHost } from "./runtime/host";
import {
  createInternalQuiesceRoutes,
  getRuntimeQuiesceController,
} from "./runtime/quiesce";
import { createSchedules, ScheduleError } from "./schedules/service";
import { liveConnections, liveDisconnectWsClose } from "./security/http-hardening";
import { SharePackageError } from "./sharing/package";
import { createSharingRoutes } from "./sharing/routes";
import {
  createPgShareImportStore,
  createSharingService,
  type SharingService,
} from "./sharing/service";
import { createChisaSkills, enforceSkillSafety } from "./skills-chisa/tools";
import { createSkillVersionStore } from "./skills-chisa/version-store";
import {
  createSystemUpdateRoutes,
  createSystemUpdateService,
} from "./system-update";
import { createLocalAgentRun } from "./task-center/local-agent-runner";
import { createTaskCenterRoots } from "./task-center/roots";
import { createTaskCenterRuntime } from "./task-center/runtime";
import {
  createPackageStatusReader,
  loadTenantPackage,
  synchronizeTenantPackage,
} from "./tenant-package";
import { createTurnRunner } from "./turns/run-turn";
import { markUntrusted } from "./untrusted-content";
import {
  type ComputerStreamSocketData,
  createUpgradeDispatcher,
} from "./upgrade-routes";
import { createUserInstructionsStore } from "./user-instructions";
import { createUserPreferencesStore } from "./user-preferences";
import { createVault, VAULT_GUIDANCE } from "./vault/service";
import {
  createVoiceCallService,
  isVoiceSocketData,
  type VoiceSocketData,
} from "./voice/voice-routes";
import { trimInterruptedVoiceTurnMessages } from "./voice/voice-session";
import { createVoiceStreamTts } from "./voice/voice-stream-tts";
import { createWebSearchSettingsStore } from "./web/search-settings";
import {
  createWebSearchRoutes,
  searchWeb,
  webSearch,
  webToolsForModel,
} from "./web/tools";
import { repeatAfterEach } from "./work/loop";
import {
  createWorkQueue,
  DEFAULT_MAX_ATTEMPTS,
  startWorkOfferedListener,
  type WorkOfferedListener,
} from "./work/queue";
import { createWorkerOwnerRoutes } from "./workers/routes";
import { createWorkerService, type WorkerService } from "./workers/service";
import { resolveWorkerDecisionOrigin } from "./workers/origin-context";
import { createWorkflowEngine, type WorkflowEngine } from "./workflows/engine";
import {
  filterHeadlessForWorkflow,
  guardWorkflowCallback,
  restrictNamedToolsForWorkflow,
  restrictToolsForWorkflow,
  workflowToolAllowed,
} from "./workflows/policy";
import { createWorkflowRoutes } from "./workflows/routes";
import { createWorkflowStore } from "./workflows/store";
import {
  createInspectToolSchemaTool,
  workflowChatTools,
} from "./workflows/tools";

export type StartedChisaBotServer = {
  app: ReturnType<typeof createApp>;
  port: number;
  config: DeploymentConfig;
  database: Database;
  desktopLocalAllowedOrigins: ReadonlySet<string>;
  shutdown: () => Promise<void>;
};

export async function startChisaBotServer(
  host: ChisaBotServerHost,
): Promise<StartedChisaBotServer> {
  const config = host.config ?? loadConfig();
  const { serve } = host;
  const desktopLocalAllowedOrigins = new Set<string>(
    config.desktopLocal
      ? buildDesktopLocalAllowedOrigins(
          config.port,
          (config.environment.TRUSTED_ORIGINS ?? "")
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
        )
      : [],
  );

  /**
   * Who is asking, for a conversation runtime request.
   *
   * One resolver, because a run has two questions to answer about the same person: whose threads and
   * memory these are, and which coworkers they may run. Answering them from different places is how
   * one person ends up running another's private coworker, or reading their thread.
   */
  async function resolveRequestActor(request: Request): Promise<{
    id: string;
    name: string;
    role: ChisaBotRole;
  }> {
    if (config.singleUser) {
      if (config.desktopLocal && config.desktopLocalToken) {
        const verdict = verifyDesktopLocalRequest(
          request,
          config.desktopLocalToken,
          desktopLocalAllowedOrigins,
        );
        if (!verdict.ok) {
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        }
        return {
          id: DEV_ACTOR.id,
          name: DEV_ACTOR.email,
          role: DEV_ACTOR.role,
        };
      }
      if (gatewaySecret) {
        const resolved = resolveGatewayRequest(gatewaySecret, request.headers);
        if (resolved.kind === "refuse")
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        const rawHeader = request.headers.get(GATEWAY_IDENTITY_HEADER);
        const issuedAt = rawHeader
          ? verifyGatewayIdentity(gatewaySecret, rawHeader)?.issuedAt
          : undefined;
        const actor = await provisionGatewayUser(resolved.actor, {
          ...(resolved.version !== undefined
            ? { version: resolved.version }
            : {}),
          ...(issuedAt !== undefined ? { issuedAt } : {}),
        });
        if (!actor)
          throw new Error(
            "A conversation runtime run requires a signed-in user.",
          );
        return {
          id: actor.id,
          name:
            actor.id === DEV_ACTOR.id
              ? DEV_ACTOR.email
              : (actor.name ?? actor.id),
          role: actor.role,
        };
      }
      return { id: DEV_ACTOR.id, name: DEV_ACTOR.email, role: DEV_ACTOR.role };
    }
    const session = await auth?.api.getSession({ headers: request.headers });
    const user = session?.user;
    if (!user) {
      throw new Error("A conversation runtime run requires a signed-in user.");
    }
    const roles = user.role
      ? [user.role]
      : await roleRepository.rolesForUser(user.id);
    if (!roles.includes("admin") && !roles.includes("user")) {
      throw new Error("A conversation runtime run requires an authorized user.");
    }
    return {
      id: user.id,
      name: user.name ?? user.email ?? user.id,
      role: roles.includes("admin") ? "admin" : "user",
    };
  }

  /** The Intelligence projection of {@link resolveRequestActor}: threads are scoped to this person. */
  const identifyUser: IdentifyUser = async (request) => {
    const { id, name } = await resolveRequestActor(request);
    return { id, name };
  };

  /**
   * The authorization projection of the same person: agent visibility is decided from this.
   *
   * An unauthenticated request resolves to a person who owns nothing rather than an error, so the
   * runtime can still describe itself, `/info` reports the licence and the public roster, which is
   * what a deployment check reads to tell "the licence is invalid" apart from "chat is silently
   * broken". It grants nothing: this actor matches no private profile and is not an administrator,
   * and a run still fails in `identifyUser`, which has no anonymous case because a thread must belong
   * to somebody.
   */
  const ANONYMOUS_ACTOR = { id: "", role: "user" } as const;

  const identifyActor: IdentifyActor = async (request) => {
    try {
      const { id, role } = await resolveRequestActor(request);
      return { id, role };
    } catch {
      return ANONYMOUS_ACTOR;
    }
  };

  // The environment seeds local policy once. The SDK fallback must not reapply an old revision
  // after an administrator clears a pin to follow the latest published Skills.
  // Read with the rest of the configuration, where an empty variable is an absent one. See
  // `serverPort` in config.ts for what `process.env.PORT ?? …` did with `PORT=` instead.
  const port = config.port;
  const {
    db: database,
    notificationDriver,
    close: closeDatabase,
  } = await host.createDatabase(config);
  const localBackend = await createLocalConversations(database);
  // Every dispatch point asks this database whether its person paused the Bot. See agents/lifecycle.ts.
  configureBotLifecycle({ database });
  await initializeDevActorUser(database, config.singleUser);
  // The vault, built before the agent store because a customer's agent may sit behind a key and that
  // key belongs here rather than on the agent row. See agents/auth-header.ts.
  const credentialStore = createCredentialStore(database);
  const agentVault = {
    store: credentialStore,
    reader: credentialStore,
    encryptionKey: config.keyEncryptionKey,
  };
  const agentProfileStore = createAgentProfileStore(
    database,
    config.managedAgent?.endpoint,
    agentVault,
  );
  // Read here rather than beside the synchronise below, because the package names the deployment and
  // the channel store needs that name before it can mint a thread id.
  const tenantPackage = await loadTenantPackage(config.tenantPackageDirectory);
  const threadIdentity = createThreadIdentity(
    config.deploymentId ?? tenantPackage.tenantId,
  );
  const channelStore = createChannelStore(
    database,
    agentProfileStore,
    threadIdentity,
    { localConversations: config.runtime.mode === "local" },
  );
  let replyNotifierRef: ReplyNotifier | undefined;
  const dispatchChannelActivityToNotifier = (event: ChannelActivityEvent) => {
    if (
      !replyNotifierRef ||
      !event.lastMessageAgentId ||
      !event.lastMessage ||
      !event.lastMessageAt ||
      event.deleted ||
      event.pinned !== undefined ||
      event.busy !== undefined ||
      event.summary !== undefined
    ) {
      return;
    }
    const messageId = `${event.channelId}:${event.lastMessageAt}`;
    for (const userId of event.memberIds) {
      void replyNotifierRef
        .notifyReply({
          userId,
          channelId: event.channelId,
          agentId: event.lastMessageAgentId,
          messageId,
          text: event.lastMessage,
          kind: "reply",
          createdAt: event.lastMessageAt,
        })
        .catch(() => {});
    }
  };
  const foregroundRegistry = createForegroundRegistry({
    hasUserLiveConnection: (userId) => channelEvents.connectionCount(userId) > 0,
  });
  const channelEvents = createChannelEventHub({
    onConnection: (userId, deviceId) =>
      foregroundRegistry.trackConnection(userId, deviceId),
    onActivity: dispatchChannelActivityToNotifier,
  });
  const publishAccountSignal = (userId: string, kind: AccountSignalKind) => {
    void publishChannelAccountSignal(
      (topic, payload) =>
        database.execute(sql`select pg_notify(${topic}, ${payload})`),
      channelEvents,
      userId,
      kind,
    );
  };
  // One reset for the profile screen's "重置" and for deleting a Bot, which starts with the same reset.
  const botReset = createBotReset({
    database,
    softDeleteChannel: (actor, channelId) =>
      channelStore.softDelete(actor, channelId),
  });
  /**
   * Which components each Bot may answer with.
   *
   * Nothing is seeded here. The catalogue is a fact about the build; a fork that ships four components
   * of its own should start with four rows, and the only thing that can enumerate them is
   * the app that compiled them. It announces itself on load; this process learns what exists from that,
   * and owns only what may be done with it.
   */
  const componentStore = createComponentStore(database);
  // Its own connection is held for the life of the process; announced activity from any instance
  // arrives here and is fanned out to connected members.
  const channelActivityListener = await startChannelActivityListener(
    config.databaseUrl,
    channelEvents,
    notificationDriver ? { notificationDriver } : {},
  );
  const roleRepository = createRoleRepository(database);
/**
 * 多账号（CB-040，docs/adr/0009-gateway-accounts.md）：单用户部署前面的登录网关签名告诉应用「这是谁」。
 * 第一次见到的朋友账号在 users / user_roles 建行；角色以网关为准（管理员在网关里改）。
 */
const gatewaySecret = config.singleUser
  ? gatewaySecretFromEnvironment(config.environment)
  : undefined;
const provisionedGatewayUsers = new Map<
  string,
  { role: ChisaBotRole; version: number | null; at: number }
>();
const gatewayRoleCoordinator = createGatewayRoleVersionCoordinator({
  store: {
    async withTransaction(userId, run) {
      const stateKey = `gateway_role_state:${userId}`;
      const postCommit: {
        invalidate: boolean;
        provisioned: AuthenticatedActor | null;
        onboardingUserId: string | null;
      } = {
        invalidate: false,
        provisioned: null,
        onboardingUserId: null,
      };
      let currentVersion: number | null = null;
      const result = await database.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${stateKey}))`,
        );
        return run({
          async readState() {
            const [row] = await tx
              .select({ value: enterpriseSettings.value })
              .from(enterpriseSettings)
              .where(eq(enterpriseSettings.key, stateKey))
              .limit(1);
            const parsed = parseGatewayRoleVersionEntry(row?.value);
            currentVersion = parsed?.version ?? null;
            return parsed;
          },
          async writeState(entry) {
            currentVersion = entry.version;
            await tx
              .insert(enterpriseSettings)
              .values({
                key: stateKey,
                value: entry,
                updatedBy: "gateway",
                updatedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: enterpriseSettings.key,
                set: {
                  value: entry,
                  updatedBy: "gateway",
                  updatedAt: new Date(),
                },
              });
          },
          async syncRole(role) {
            await syncExistingUserRoleInTx(tx, userId, role);
            postCommit.invalidate = true;
          },
          async provisionUser(actor, provisionOptions) {
            if (actor.id === DEV_ACTOR.id) return;
            const seen = provisionedGatewayUsers.get(actor.id);
            if (
              !provisionOptions?.force &&
              seen &&
              seen.role === actor.role &&
              seen.version === currentVersion &&
              currentVersion !== null &&
              Date.now() - seen.at < 5 * 60_000
            ) {
              return;
            }
            const inserted = await tx
              .insert(users)
              .values({
                id: actor.id,
                email: actor.email,
                name: actor.name ?? actor.id,
                emailVerified: false,
              })
              .onConflictDoNothing()
              .returning({ id: users.id });
            await setRoleInTx(tx, actor.id, actor.role);
            postCommit.provisioned = actor;
            if (inserted.length) postCommit.onboardingUserId = actor.id;
          },
        });
      });
      if (postCommit.invalidate) provisionedGatewayUsers.delete(userId);
      // 朋友第一次进来直接到聊天（自己的「助手」），不走上游的英文引导页；名字已在邀请页设好。
      if (postCommit.onboardingUserId) {
        await createOnboardingStore(database)
          .complete(postCommit.onboardingUserId)
          .catch(() => undefined);
      }
      if (postCommit.provisioned && !postCommit.invalidate) {
        if (provisionedGatewayUsers.size > 5000)
          provisionedGatewayUsers.clear();
        provisionedGatewayUsers.set(postCommit.provisioned.id, {
          role: postCommit.provisioned.role,
          version: currentVersion,
          at: Date.now(),
        });
      }
      return result;
    },
  },
});
function provisionGatewayUser(
  actor: AuthenticatedActor,
  meta?: { version?: number; issuedAt?: number },
): Promise<AuthenticatedActor | null> {
  return gatewayRoleCoordinator.applySignedRequest(actor, meta);
}
if (gatewaySecret)
  console.info(JSON.stringify({ type: "gateway-identity", enabled: true }));
const loadAgentsForActor = createRuntimeAgentLoader(
  database,
  agentVault,
  config.managedAgent,
);
await synchronizeTenantPackage(database, tenantPackage);
/*
 * Built before `auth`, because the deny list is consulted during sign-in and the store is what
 * holds it. It needs the administrator list too, so it can tell the screen which people the
 * deployment's configuration has already decided about.
 */
const peopleStore = createPeopleStore(
  database,
  config.auth?.initialAdminEmails ?? [],
  /*
   * Removing somebody retires the credentials they granted this deployment.
   *
   * A closure rather than the method itself, because the plugin store is built further down: this
   * has to exist before `auth` does, and that one needs the vault and the policy. Nothing calls this
   * during module initialisation — it runs when an administrator removes somebody, over HTTP — so by
   * then the binding is there.
   */
  (userId, by) => pluginStore.retireConnectionsFor(userId, by),
);
/*
 * Built before `auth` for the same reason the people store is: sign-in writes to the trail, and the
 * store that receives those rows has to exist before anything can sign in.
 */
const signInAuditStore = createAuditStore(database);
const auth: AuthService | undefined = config.auth
  ? createAuth(
      config,
      database,
      (email) => peopleStore.isRevoked(email),
      signInAuditStore,
    )
  : undefined;
// 远程执行节点可视化热切换存储（未激活时无缝回退既有环境变量静态模式）。
const executionNodeStore = createExecutionNodeStore({
  storage: createPgExecutionNodeStorage(database),
  encryptionKey: config.keyEncryptionKey,
  auditStore: createAuditStore(database),
  staticFallbackProvider: config.computer?.provider ?? null,
});
await executionNodeStore.ensure();
// 当已热切换激活远程执行节点时，绝不因新节点未配 token 而回退泄露静态环境变量机密令牌
const resolveComputerToken = (): string | undefined => {
  const active = executionNodeStore.getActiveSync();
  return active ? active.token : config.computer?.token;
};
const resolveComputerAllowPrivateHosts = (): boolean => {
  const active = executionNodeStore.getActiveSync();
  return active
    ? active.allowPrivateNetwork
    : config.computer?.allowPrivateHosts === true;
};
const staticComputerProvider = config.computer
  ? createComputerProvider(config.computer)
  : undefined;
const hasConfiguredComputer = (): boolean =>
  Boolean(staticComputerProvider || executionNodeStore.getActiveSync());

// 始终实例化动态 computerProvider（支持冷启动无静态配置时在管理台热新增并立即激活远程执行节点，无需重启）。
// Each computer is pushed its network policy on the way to the action that woke it, because a
// computer refuses every connection until one arrives (see `withPolicyPushOnWake`).
const computerProvider = withPolicyPushOnWake(
  createDynamicExecutionNodeProvider({
    resolveActiveNode: () => executionNodeStore.getActive(),
    ...(staticComputerProvider ? { fallback: staticComputerProvider } : {}),
  }),
  {
    policyForBot: async () => NO_NETWORK_POLICY,
    token: resolveComputerToken,
  },
);

if (hasConfiguredComputer() && computerProvider.warm) {
  void computerProvider.warm();
}
// What Bots may do on their computers. Configuration supplies the deployment's default; an
// administrator can change it while running, and a restart returns to the configured one.
const policyStore = createPolicyStore(
  config.computer?.policy ?? DEFAULT_ACTION_POLICY,
  database,
);
// A boundary an administrator set is read back before the first action is decided, so a restart no
// longer silently returns to the configured default.
const policySource = await policyStore.load();
/*
 * And kept current afterwards.
 *
 * A boundary an administrator changes arrives at one server. Without this, every other server keeps
 * enforcing what it read at boot, so a new deny rule stops roughly one action in N while the screen
 * and the audit row both report success. See policy-listener.ts.
 */
const policyListener = await startPolicyListener(
  config.databaseUrl,
  policyStore,
  notificationDriver ? { notificationDriver } : {},
);

/*
 * Record which boundary this process started with.
 *
 * The trail records the boundary a process starts with, so later audit reads can distinguish the
 * configured default from any administrator-updated policy that was persisted before restart.
 *
 * Not awaited and never fatal. A deployment must not fail to start because its audit trail is
 * unavailable, and the row is a note for a reader rather than something the server depends on.
 */
const bootAuditStore = createAuditStore(database);
// One store: the gateway writes through it, a route reads it, and the sweep below takes the old ones out.
const pageFrameStore = createPageFrameStore(database);
let deliveryNotifications: (
  scope: DeliveryScope,
  input: {
    id: string;
    text: string;
    kind: "reply" | "question" | "approval";
    requestId?: string;
  },
) => Promise<void> = async () => {};
let personalNotificationSweep: (() => Promise<void>) | undefined;
const authoriseQuestion = async (question: PersonQuestion) => {
  const source = await sourceForCoordinationRun({
    ...question,
    botId: questionConversationBot(question),
    depth: 0,
  });
  if (question.channelId && source?.channelId !== question.channelId)
    throw new ApprovalRefusedError("The saved question source has changed.");
  if (!source)
    throw new ApprovalRefusedError(
      "That conversation is no longer available to this Bot and person.",
    );
  if (
    !(await agentProfileStore.get(
      await actorFor(question.actorId),
      question.botId,
    ))
  )
    throw new ApprovalRefusedError("That Bot is no longer available to you.");
};
const storedApprovals = createApprovalStore(database);
const approvalQuestions = createApprovalQuestions(database, authoriseQuestion);
const approvalService = createApprovalService(
  {
    ...storedApprovals,
    open: async (action) => {
      const request = await storedApprovals.open(action);
      if (request.status === "pending") {
        const forwarded = action.continuation?.forwardedProps;
        const signed =
          forwarded &&
          typeof forwarded === "object" &&
          runAssertionValue(forwarded) !== undefined
            ? readRunAssertion(
                runAssertionValue(forwarded),
                config.keyEncryptionKey,
              )
            : null;
        const run =
          signed &&
          signed.actorId === action.actorId &&
          signed.botId === action.botId
            ? signed
            : {
                actorId: action.actorId,
                botId: action.botId,
                runId: action.runId,
                threadId: action.threadId,
                depth: 0,
              };
        const source = await sourceForCoordinationRun(run);
        const botName = source
          ? ((
              await agentProfileStore
                .get(await actorFor(action.actorId), action.botId)
                .catch(() => null)
            )?.name ?? action.botId)
          : action.botId;
        if (source && run.threadId)
          await deliveryNotifications(
            {
              ownerUserId: action.actorId,
              channelId: source.channelId,
              agentId: source.botId,
              threadId: run.threadId,
            },
            {
              id: request.id,
              kind: "approval",
              requestId: request.id,
              text: `${botName} asks for approval to use ${action.toolRef}. Open your ChisaBot approval inbox to review this action.`,
            },
          );
      }
      return request;
    },
  },
  approvalQuestions,
  async (ownerUserId, botId, snapshot, signal) => {
    signal.throwIfAborted();
    const source = await sourceForCoordinationRun({
      actorId: ownerUserId,
      botId,
      threadId: snapshot.threadId,
      runId: snapshot.runId,
      depth: 0,
      initiator: PERSON_INITIATOR,
    });
    if (!source)
      throw new ApprovalRefusedError(
        "That conversation is no longer available to this Bot and person.",
      );
    // Intelligence saves a streaming run's messages a moment behind the stream, and the browser runs
    // the tool as soon as the call arrives. A call that is not saved yet is waited for briefly; one
    // that never appears is refused below.
    let history = await conversationClient.getThreadMessages({
      threadId: snapshot.threadId,
      userId: ownerUserId,
    });
    const findCall = () =>
      history.messages
        .flatMap((message) => message.toolCalls ?? [])
        .find((call) => call.id === snapshot.toolCallId);
    for (let attempt = 0; !findCall() && attempt < 10; attempt++) {
      await sleepMs(500);
      signal.throwIfAborted();
      history = await conversationClient.getThreadMessages({
        threadId: snapshot.threadId,
        userId: ownerUserId,
      });
    }
    const canonicalCall = findCall();
    if (
      !canonicalCall ||
      canonicalCall.name !== snapshot.toolName ||
      !isDeepStrictEqual(JSON.parse(canonicalCall.args), snapshot.args) ||
      history.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === snapshot.toolCallId,
      )
    )
      throw new ApprovalRefusedError(
        "That unanswered tool call is not saved in this conversation.",
      );
    const tools = await approvalComputerTools(
      ownerUserId,
      botId,
      PERSON_INITIATOR,
    );
    const tool = tools.find(
      (tool) => tool.definition.name === snapshot.toolName,
    );
    if (!tool)
      throw new ApprovalRefusedError("That computer tool is not available.");
    return tool.execute(snapshot.args, {
      toolCallId: snapshot.toolCallId,
      signal,
    });
  },
  { review: (prompt, signal) => reviewModel(prompt, signal) },
);
// Housekeeping on a schedule: audit rows when asked for, local events & screenshots by policy, one timer. See audit-retention.ts.
const retentionSweeps = startRetentionSweeps(
  config.databaseUrl,
  config.auditRetentionDays,
  pageFrameStore,
  {
    localEventRetentionDays: config.localEventRetentionDays,
    localEventRetentionKeepRuns: config.localEventRetentionKeepRuns,
    database,
  },
);
// 新话题页提前建的草稿对话（A1）：24 小时还没说过话的空草稿每小时清一次。见 channels/drafts.ts。
const draftSweeps = startDraftSweeps(database, {
  localConversations: config.runtime.mode === "local",
});
/**
 * 确认卡片 + 审批偏好（server/src/confirmations，DESIGN.md §58）。云端浏览器：用户在聊天里确认过付款
 * （confirm_action 类别 purchase）之后，这段对话 20 分钟内的浏览器操作不再被上游的付款安全规则交还给人。
 */
const confirmations = createConfirmations(database, {
  auditStore: bootAuditStore,
});
// 机器人权限（输入框「请求批准 / 完全访问」，§97）：看得到这个机器人（自己的或共享给自己的）就能改自己那一份。
confirmations.setBotAccess(async (actor, agentId) => {
  const profile = await agentProfileStore.get(
    { id: actor.id, role: actor.role === "admin" ? "admin" : "user" },
    agentId,
  );
  return Boolean(profile && profile.deletedAt === null);
});
const confirmAwareGate: typeof approvalService.gate = createComputerConfirmGate(
  {
    confirmations,
    nextGate: (candidate) => approvalService.gate(candidate),
    isRecheck: isApprovalRecheck,
    isTainted: isTurnTainted,
    refuse: (message) => new ApprovalRefusedError(message),
    fallbackContext: currentApprovalContext,
  },
);
// CB-101：计算机活动记录。gateway 外包一层，每个动作写一条；每小时清 90 天前的记录。
const computerActivityStore = createComputerActivityStore(
  database,
  config.databaseUrl,
  notificationDriver ? { notificationDriver } : {},
);
installActivityStore(computerActivityStore);
const computerGateway = withComputerActivity(
  createComputerGateway({
    provider: computerProvider,
    auditStore: bootAuditStore,
    approvalGate: confirmAwareGate,
    policy: () => policyStore.get(),
    // In Postgres, so the ref a click carries resolves against the snapshot that produced it even
    // when the snapshot was taken by another server. A Map here would be blank on every replica
    // but the one that snapshotted, and the boundary would decide with no element to look at.
    snapshots: createSnapshotStore(database),
    // So wiping a profile takes the pictures of its signed-in pages with it, which is what the
    // sentence on that button already promised.
    pageFrames: pageFrameStore,
    allowPrivateHosts: resolveComputerAllowPrivateHosts,
    token: resolveComputerToken,
  }),
  { pageFrames: pageFrameStore },
);

/**
 * What a Bot can reach beyond its own computer.
 *
 * Built here rather than beside the component store because it needs the policy, and it needs the
 * same policy the computer gateway enforces rather than one of its own. A deployment that has said
 * "this Bot may not change anything in Jira" has said one thing, and it should not matter whether
 * the change would arrive through a browser or through a tool call.
 */
const sandboxedStore = createSandboxedStore(database, bootAuditStore);

/**
 * Composio, built ONCE: the client the transport calls through and the broker behind the app
 * directory are the same client, and the store below and the routes further down share it.
 *
 * ONE CLIENT, TWO SEAMS, INSTALLED TWO DIFFERENT WAYS, because the two are reached two different
 * ways. The transport is reached as a MODULE — `transportFor` maps a kind to one, exactly as the
 * builtin routines transport above is reached — so there is no constructor to hand a client to and
 * the registry is built at IMPORT TIME, long before there is configuration to read. That is why the
 * actions seam is installed globally, from here, the one place that has the key. The broker has no
 * such problem: it is an ordinary argument, passed to the store and to `createApp`.
 *
 * A DEPLOYMENT WITH NO KEY INSTALLS NEITHER, which is the state the transport is written for rather
 * than an edge of it. The seam stays null and every Composio listing and call refuses saying the
 * connector is not configured here; the store gets no broker and the app directory says the same.
 * Installing a client built from an absent key would turn all of that into a vendor error at first
 * use, which sends an operator looking for a broken Composio instead of at their own configuration.
 */
const composio = config.composioApiKey
  ? createComposioClient(config.composioApiKey)
  : null;
if (composio) useComposioClient(composio.actions);

/**
 * The private sign-in form and the Passwords vault. A Bot asks to be signed in; the person answers
 * in a form outside the conversation; the computer types the login. See passwords/service.ts.
 */
const signInService = computerGateway
  ? createSignInService({
      store: createPasswordStore(database),
      gateway: computerGateway,
      encryptionKey: config.keyEncryptionKey,
      auditStore: bootAuditStore,
      notify: createSignInNotifier({
        database,
        appUrl: config.appUrl,
        notify: (scope, input) => deliveryNotifications(scope, input),
      }),
      onResolved: (request) =>
        createSignInResumer({
          database,
          resumeResponsibility: (owner, runId, result) =>
            responsibilityStore.resumeWaiting(owner, runId, result),
          continueTurn: ({ ownerUserId, botId, snapshot, result, messageId }) =>
            approvalContinuationRunner({
              ownerUserId,
              routineId: "sign-in",
              agentId: botId,
              threadId: snapshot.threadId,
              instruction: "",
              initiator: snapshot.initiator ?? PERSON_INITIATOR,
              continuation: { snapshot, result, messageId },
            }),
          recordReply: async ({
            ownerUserId,
            channelId,
            botId,
            text,
            messageId,
          }) => {
            await channelStore.recordActivity(
              await actorFor(ownerUserId),
              channelId,
              { text, agentId: botId, at: new Date() },
              { id: messageId },
            );
          },
        })(request),
    })
  : undefined;

/** 工作流（docs/workflows.md）。执行器在 governedTurnRunner 之后建，这里先给聊天工具一个取用口。 */
const workflowStore = createWorkflowStore(database);
let workflowEngineInstance: WorkflowEngine | undefined;
const workflowEngineRef = (): WorkflowEngine => {
  if (!workflowEngineInstance) throw new Error("工作流执行器还没准备好。");
  return workflowEngineInstance;
};

const mcpEnhancementStore = createMcpEnhancementStore({
  storage: createPgMcpEnhancementStorage(database),
  encryptionKey: config.keyEncryptionKey,
});

const appPackageStore = createAppPackageStore({
  storage: createPgAppPackageStorage(database),
  encryptionKey: config.keyEncryptionKey,
  auditStore: bootAuditStore,
});

const appSandboxRunner = createAppSandboxRunner({
  store: appPackageStore,
  extractImages: (content) => extractValidatedMcpImages(content).images,
});

const pluginStore = createPluginStore({
  database,
  auditStore: bootAuditStore,
  credentials: credentialStore,
  encryptionKey: config.keyEncryptionKey,
  policy: () => policyStore.get(),
  approvalGate: approvalService.gate,
  enhancements: mcpEnhancementStore,
  // A connector send to other people asks the owner first. See plugins/share-target.ts.
  privateShareCheck: createPrivateShareCheck({
    approvals: approvalService.store,
  }),
  /*
   * Where a vendor sends people back, for a vendor whose client this deployment registers itself.
   *
   * The same value the connect and callback routes build, from the same config field, because it has
   * to match what was registered character for character. Undefined without a public URL, which is
   * the honest state: there is nowhere for a consent flow to come back to, so there is nothing worth
   * registering.
   */
  redirectUri: config.publicUrl ? redirectUriFor(config.publicUrl) : undefined,
  /*
   * The same client the transport seam above was installed with, never a second one. Enabling an
   * app writes the row here and creates the auth config at the vendor, and a store holding a
   * different client from the one the call goes out through is two deployments' worth of state
   * behind one screen. Undefined without a key, which leaves enabling an app refused rather than
   * attempted.
   */
  broker: composio?.broker,
});

// Logo metadata is optional; a vendor outage must not prevent the API from starting.
if (composio) {
  void backfillComposioLogos(database, composio.broker).catch(() => {
    console.warn(
      "Composio app logos could not be updated. Existing icons remain available; missing logos will be retried on the next restart.",
    );
  });
}

const responsibilityStore = createResponsibilityStore(database, {
  resolveTarget: async (ownerUserId, agentId, channelId) => {
    const actor = await actorFor(ownerUserId);
    const [bot, channel] = await Promise.all([
      agentProfileStore.get(actor, agentId),
      channelStore.get(actor, channelId),
    ]);
    return bot && channel?.active && channel.agentIds.includes(agentId)
      ? { threadId: channel.threadId }
      : null;
  },
});
const responsibilityBindings = createResponsibilityBindingStore(database, {
  store: credentialStore,
  reader: credentialStore,
  encryptionKey: config.keyEncryptionKey,
});
/*
 * Event triggers. Every kind authenticates with its vendor's own scheme and then goes through the
 * responsibility engine's one ingest (event + run + queue in one transaction), so dispatch is the
 * same headless AG-UI path as every other responsibility run. `responsibilityEngine` is read at
 * delivery time, long after it is constructed further down.
 */
/*
 * Slack access: the owner's own linked Slack identity comes from the delivery bindings (read at call
 * time; `deliveryStore` is built further down), and channel membership from the Slack pairing via
 * `useSlackChannelMembership`, which nothing installs since slimming P4b removed the Slack pairing, so Slack triggers are refused.
 */
const slackAccess = slackAccessFrom(async (ownerUserId, teamId) => {
  const bindings = await deliveryStore.listBindings(ownerUserId);
  return (
    bindings.find(
      (binding) =>
        binding.transport === "slack" &&
        binding.realm === teamId &&
        binding.enabled,
    )?.identity ?? null
  );
});
const responsibilityTriggerStore = createTriggerStore(
  database,
  {
    store: credentialStore,
    reader: credentialStore,
    encryptionKey: config.keyEncryptionKey,
  },
  { slackAccess },
);
const triggerIngressDeps = {
  directory: responsibilityTriggerStore.directory,
  ingest: (event: unknown) => responsibilityEngine.ingest(event),
  auditStore: bootAuditStore,
};
const inboundEmail = inboundEmailConfigFromEnv(config.environment);
const responsibilityTriggers = {
  store: responsibilityTriggerStore,
  emailDomain: inboundEmail?.domain ?? null,
  ingressRoutes: createTriggerIngressRoutes(triggerIngressDeps),
  emailRoutes: inboundEmail
    ? createEmailTriggerRoutes({
        ...triggerIngressDeps,
        config: inboundEmail,
        verify: createSnsVerifier(fetchSnsText),
        confirmSubscription: fetchSnsText,
      })
    : null,
};
// The Slack pairing calls `ingestSlackEvent` from responsibilities/slack.ts; this installs it.
useSlackTriggerIngest(
  createSlackTriggerIngest({ ...triggerIngressDeps, slackAccess }),
);
// Bots manage triggers from chat through the builtin Routines transport; keys never reach the model.
useTriggerTools({
  triggers: responsibilityTriggerStore,
  responsibilities: responsibilityStore,
  publicUrl: config.publicUrl ?? null,
  emailDomain: inboundEmail?.domain ?? null,
});

/**
 * Where a Bot handing work to another gets decided.
 *
 * The queue is the one #216 shipped, shared with the idle-computer culler and with routines: durable
 * work claimed by whichever replica gets to it, leased so a dead replica's work comes back. A hop is
 * that, because the Bot being addressed will very likely run on a different pod from the Bot that
 * addressed it, and a hop held in memory is lost the moment either is rescheduled.
 */
const handoffDesk = createHandoffDesk({
  queue: createWorkQueue(database),
  profiles: agentProfileStore,
  // Read per hop and never held, so revoking a grant applies to the next hop rather than after a
  // restart.
  mayAddress: async (fromBotId, toBotId) =>
    (
      await pluginStore
        .botsReachableFrom(fromBotId)
        // A grant that cannot be read is not a grant. Failing closed here costs a hop; failing open
        // would let a Bot address one nobody gave it because the database blinked.
        .catch(() => [] as string[])
    ).includes(toBotId),
  /*
   * Deferred rather than passed directly, because `actorFor` is defined further down with the rest
   * of the run-building collaborators. It is only ever called during a hop, long after this module
   * has finished loading.
   */
  actorFor: (userId) =>
    // Null rather than a throw: see the seam's own note. A role that cannot be read is not a role,
    // and the hop is refused with a sentence rather than ending the run in silence.
    actorFor(userId).catch(() => null),
  auditStore: bootAuditStore,
  caps: config.handoff,
});

void recordAuditEvent(bootAuditStore, {
  eventType: "computer.policy_loaded",
  targetType: "policy",
  initiator: DEPLOYMENT_INITIATOR,
  payload: {
    ...policyStore.get(),
    source:
      policySource === "the database"
        ? "an administrator, saved in this deployment"
        : config.computer?.policy
          ? "configuration"
          : "the built-in default",
    note:
      policySource === "the database"
        ? "Set while running and kept. A restart returns to this."
        : "The deployment default. Anything an administrator sets from here is kept.",
  },
}).catch(() => undefined);

/*
 * Record whether each Bot has a computer of its own.
 *
 * A shared provider is a fine way to run on a laptop, but the shared isolation state must be visible
 * rather than inferred.
 */
const isolation = describeComputerIsolation(
  hasConfiguredComputer() ? computerProvider : undefined,
);

void recordAuditEvent(bootAuditStore, {
  eventType: "computer.isolation_loaded",
  targetType: "computer",
  initiator: DEPLOYMENT_INITIATOR,
  payload: {
    isolation: isolation.isolation,
    note: isolation.note,
  },
}).catch(() => undefined);

console.info(
  JSON.stringify({
    type: "computer-isolation",
    provider: hasConfiguredComputer() ? computerProvider.name : "none",
    isolation: isolation.isolation,
    ...(isolation.warning ? { warning: isolation.warning } : {}),
  }),
);
/**
 * One Bot's endpoint must not take down the platform.
 *
 * Restarting a remote agent while a run is in flight resets the socket. The rejection reaches the top
 * of the process, and Bun kills the whole server: every other person's conversation, every other Bot
 * and the admin surface go with it, because somebody redeployed their own agent.
 *
 * That blast radius is created by design the moment people can register their own endpoints,
 * so it belongs to that feature. A remote agent is untrusted infrastructure: it will restart, it will
 * time out, it will close a stream halfway through, and none of that is exceptional.
 *
 * Logged loudly rather than swallowed. A process that hides unhandled rejections is worse than one
 * that dies, so this prints the full reason and keeps serving; what it must never do is stay quiet.
 */
process.on("unhandledRejection", (reason) => {
  console.error(
    JSON.stringify({
      type: "unhandled-rejection",
      message: reason instanceof Error ? reason.message : String(reason),
      code:
        reason && typeof reason === "object" && "code" in reason
          ? String((reason as { code: unknown }).code)
          : undefined,
      note: "The server kept running. A remote agent's connection failing must not stop everyone else.",
    }),
  );
});

/**
 * The watch on Bot streams, built once and shared by every run.
 *
 * It has to outlive the request that opens a stream: the sweep that notices a silent one is still
 * running long after the run request has been answered, because in Intelligence mode that request is
 * answered in about a second and the Bot keeps writing for as long as it has something to say.
 *
 * The same audit store as everything else, so a Bot that hangs is recorded beside what Bots do.
 */
const stallGuard = createStallGuard({
  stallMs: config.agentStallTimeoutMs,
  auditStore: bootAuditStore,
});

normalizeModelBaseUrls();
const runtimeModel = runtimeModelForEnvironment(tenantPackage.model);

const resolveRuntimeModelApiKey = () =>
  resolveModelApiKey({
    encryptionKey: config.keyEncryptionKey,
    reader: credentialStore,
    provider: runtimeModel.provider,
    keyId: tenantPackage.model.credentialSecretRef,
    environment: config.environment,
  });
const modelKeyPool = createModelKeyPool();
const modelSettings = createModelSettingsService({
  store: createModelSettingsStore(database),
  encryptionKey: config.keyEncryptionKey,
  fallback: {
    provider: runtimeModel.provider,
    model: runtimeModel.defaultModel,
    baseUrl:
      runtimeModel.provider === "anthropic"
        ? readConversationRuntimeEnvDefaults().anthropicBaseUrl ||
          "https://api.anthropic.com/v1"
        : readConversationRuntimeEnvDefaults().openaiBaseUrl ||
          "https://api.openai.com/v1",
  },
  fallbackApiKey: resolveRuntimeModelApiKey,
  keyPool: modelKeyPool,
});
const resolveRuntimeConnection = () =>
  resolveScopedModelConnection(async () => {
    const connection = await modelSettings.resolve();
    return {
      model: {
        provider: connection.provider,
        defaultModel: connection.model,
        baseUrl: connection.baseUrl,
        useApiKey: connection.useApiKey,
        ...(connection.source === "environment" && runtimeModel.plan
          ? { plan: runtimeModel.plan }
          : {}),
      },
      apiKey: connection.apiKey,
      ...(connection.pooledKeys ? { pooledKeys: connection.pooledKeys } : {}),
      keyPool: modelKeyPool,
      poolId: modelPoolId(connection),
    };
  });

const contextPolicyStore = createContextPolicyStore(database);
const modelCatalog = createModelCatalogService({
  resolveConnection: () => modelSettings.resolve(),
  resolveContextOverrides: () => contextPolicyStore.list(),
  resolveProviders: async (refresh) => {
    if (!magpie?.managementAvailable) return undefined;
    const status = await magpie.status({ refresh }).catch(() => null);
    return status?.reachable
      ? status.providers.map(({ id, name, ready, enabled }) => ({
          id,
          name,
          ready,
          enabled,
        }))
      : undefined;
  },
  isModelUnavailable: (modelId) => isModelPlanUnavailable(modelId),
  onInvalidate: () => clearModelPlanUnavailable(),
});
// 不认识的模型（走 Anthropic 协议的非 Claude 模型）按目录里的 max_output_tokens 定输出上限，别被截在 4096。
setModelOutputLimitResolver(
  async (modelId) =>
    (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
      ?.maxOutputTokens,
);
// 目录项带 supportsTools 标记（有的话）：自动挑备用模型时跳过明说不能调工具的（QA1102-13）。
setModelFallbackCatalog(async () => {
  const catalog = await modelCatalog.list();
  return { models: catalog.models, stale: catalog.stale };
});
// 设置 → 模型 →「备用模型」（DESIGN.md §61）：管理员排好的顺序优先于环境变量 / 同平台自动挑选。
const modelFallbacks = createModelFallbackService({
  store: createModelFallbackStore(database),
});
setModelFallbackList(() => modelFallbacks.models());
// 场景化模型路由（chat / review / title / vision / suggestions / completion …）：
// 运行时消费方已接入 chat / summarization / review / title / vision；空配置 = 全部场景继承当前行为。
// PR3：决策日志只记有信号的事件（配置了覆盖、走了 fallback、失败或 dry-run 本身），
// 全继承的常规决议不落库，避免每轮聊天一行噪音。
const scenarioRouteLogStorage = createPgScenarioRouteLogStorage(database);
const logScenarioRouteEvent = async (
  event: import("../../shared/model-scenario-routing").ScenarioRouteEventInput,
) => {
  if (
    !event.configured &&
    event.outcome !== "fallback" &&
    event.outcome !== "failed" &&
    !event.dryRun
  )
    return;
  await scenarioRouteLogStorage.append(event).catch(() => {});
};
const scenarioRouting = createScenarioRoutingService({
  store: createScenarioRoutingStore(database),
  log: scenarioRouteLogStorage,
  dryRunContext: {
    baseModel: async () =>
      (await resolveRuntimeConnection()).model.defaultModel,
    globalFallbacks: () => modelFallbacks.models(),
    adaptiveAvailable: async () =>
      (await routingLogStorage.readPolicy()).mode === "adaptive",
  },
});

// 输入框效率第一层：快捷短语 + 本地候选（CB-145）；表开机 ensure，全部 owner 隔离。
// 第二层 AI 建议（PR5）：经场景路由 suggestions 场景的单次文本调用，由建议器自带
// 限流 / 在飞去重 / 60s 缓存 / 8s 超时兜住成本；未配置场景时逐字节沿用部署默认模型。
const composerSuggestModel = createScenarioCompleter({
  scenario: "suggestions",
  consumer: "suggestions",
  routing: scenarioRouting,
  baseConnection: resolveRuntimeConnection,
  completerFor: (resolveConnection) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "text",
      resolveConnection,
      resolveApiKey: () =>
        resolveModelApiKey({
          encryptionKey: config.keyEncryptionKey,
          reader: credentialStore,
          provider: runtimeModel.provider,
          keyId: tenantPackage.model.credentialSecretRef,
          environment: config.environment,
        }),
    }),
  log: logScenarioRouteEvent,
});
const composerCompletionModel = createScenarioCompleter({
  scenario: "completion",
  consumer: "completion",
  routing: scenarioRouting,
  baseConnection: resolveRuntimeConnection,
  completerFor: (resolveConnection) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "text",
      resolveConnection,
      resolveApiKey: () =>
        resolveModelApiKey({
          encryptionKey: config.keyEncryptionKey,
          reader: credentialStore,
          provider: runtimeModel.provider,
          keyId: tenantPackage.model.credentialSecretRef,
          environment: config.environment,
        }),
    }),
  log: logScenarioRouteEvent,
});
const composerService = createComposerService(database, {
  aiSuggester: createComposerAiSuggester({ completer: composerSuggestModel }),
  completionSuggester: createInlineCompletionSuggester(composerCompletionModel),
});
// 写工具/审批阻塞期的旁路轻分类器（≤300ms 超时自动降级确定性规则）：
// 优先采用 triage 场景路由配置，未单独配置时复用 completion 场景或部署默认轻量模型。
const midTurnTriageModel = createScenarioCompleter({
  scenario: "triage",
  consumer: "triage",
  routing: scenarioRouting,
  baseConnection: resolveRuntimeConnection,
  completerFor: (resolveConnection) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "text",
      resolveConnection,
      resolveApiKey: () =>
        resolveModelApiKey({
          encryptionKey: config.keyEncryptionKey,
          reader: credentialStore,
          provider: runtimeModel.provider,
          keyId: tenantPackage.model.credentialSecretRef,
          environment: config.environment,
        }),
    }),
  log: logScenarioRouteEvent,
});
localBackend.setTriageClassifier(
  createMidTurnTriageClassifier({
    isAvailable: async () => {
      const conn = await resolveRuntimeConnection().catch(() => null);
      return Boolean(conn?.model?.defaultModel);
    },
    complete: (prompt, signal) => midTurnTriageModel(prompt, signal),
  }),
);
// 估算每轮 token 的上下文窗口来自模型目录（经 modelInfo 下发给内核）。
// 注意：「摘要模型」设置（下方 historySummaryModel）在 DSH 内核下没有读取方——connectionSummarizer /
// compactHistory 无调用者，是 Hermes 时代的遗留链路，待决定删除或接回。
setModelContextWindowResolver(async (modelId) => {
  const override = await contextPolicyStore.get(modelId).catch(() => null);
  if (override) return override.contextWindowTokens;
  return (await modelCatalog.list()).models.find(
    (entry) => entry.id === modelId,
  )?.contextWindow;
});
setModelSummaryThresholdResolver(async (modelId) => {
  const override = await contextPolicyStore.get(modelId).catch(() => null);
  return override?.summaryThresholdTokens;
});
// 内核按目录的 supportsImages 处理图片/文档块（经 modelInfo 下发；QA1102-14）：没说就当能看。
setModelVisionResolver(
  async (modelId) =>
    (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
      ?.supportsImages,
);
// 内置内核按目录的 supportsFiles 决定 `file` 文档块是原样发还是换文字占位（QA1102-14 r1）。
setModelFileResolver(
  async (modelId) =>
    (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
      ?.supportsFiles,
);
const historySummaryModel = createHistorySummaryModelService({
  store: createHistorySummaryModelStore(database),
});
setHistorySummaries({
  store: createPgHistorySummaryStore(database),
  model: () => historySummaryModel.model(),
});
setPreviousRunUsageResolver((threadId) =>
  lastMeasuredUsage(database, threadId),
);
/* Both runtime adapters use the same actor-bound host tools and business policy. */
const conversationInteractions = createConversationInteractions(database, {
  saveSkill: async ({ actor, values, proposed, transaction, afterCommit }) => {
    const skill = proposedSkillSchema
      .extend({
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/),
        title: z.string().trim().min(1).max(120),
        summary: z.string().max(200).default(""),
        instructions: z.string().trim().min(1),
        tools: z.array(z.string().trim().min(1)).default([]),
      })
      .parse(values);
    const original = proposedSkillSchema.parse(proposed);
    if (skill.slug !== original.slug)
      throw new Error("技能名称与原卡片不一致。");
    const owner = await pluginStore.skillOwner(skill.slug);
    if (actor.role !== "admin" && owner !== undefined && owner !== actor.id)
      throw new Error("这项技能属于其他用户或部署，无法替换。");
    enforceSkillSafety(skill);
    await pluginStore.installSkill(
      { ...skill, ownerUserId: actor.id, by: actor.id },
      { database: transaction, afterCommit },
    );
    return savedSkillAnswer(skill.slug);
  },
});
const imUntrustedScopeStore = new AsyncLocalStorage<boolean>();
const isUntrustedImThread = (threadId: string | undefined | null): boolean =>
  Boolean(
    threadId &&
      (threadId.startsWith("im-grp-") || threadId.startsWith("im-ext-")),
  );
const bootDefaultCore: NativeCoreKind = config.dshKernel ? "dsh" : "builtin";
const dshTargetsFile =
  config.dshKernel?.targetsFile ??
  (config.environment.CHISABOT_DSH_TARGETS_FILE?.trim() || undefined);
const dshRoot =
  config.dshKernel?.root ??
  (config.environment.CHISABOT_DSH_ROOT?.trim() ||
    (!dshTargetsFile && !config.isTestRuntime ? ".data/dsh" : undefined));
const dshGatewayUrl =
  config.dshKernel?.gatewayUrl ??
  (config.environment.CHISABOT_DSH_TOOL_GATEWAY_URL?.trim().replace(
    /\/+$/,
    "",
  ) ||
    `http://127.0.0.1:${config.port}/api/internal/dsh-tools`);

const runtimeToolBinding: import("./agents/dsh-runtime").RuntimeToolBinding = {
  toolGatewayUrl: dshGatewayUrl,
  readRun: (value) => readRunAssertion(value, config.keyEncryptionKey),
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
      (!imUntrusted && imService?.allowsDevices(imConnection) === true);
    const computer =
      hasConfiguredComputer() && allowDevices && canUseComputer(profile, actor)
        ? createHeadlessComputerTools({
            gateway: computerGateway,
            botId: scope.botId,
            actor: { id: actor.id, userId: actor.id, initiator },
            auditStore: bootAuditStore,
            ...(signInService ? { signIn: signInService } : {}),
          })
        : [];
    const components = !imConnection
      ? await createHeadlessComponentTools({
          store: componentStore,
          botId: scope.botId,
          ownerUserId: scope.actorId,
          initiator,
          auditStore: bootAuditStore,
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
                  bookmarks: browserBookmarks,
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
        ? (workerService?.workerTools(scope.threadId.slice(7)) ?? [])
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
          return chatShots.saveScreenshot(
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
let dshToolGateway: ReturnType<typeof createDshToolGateway> | undefined;
let dshBinding: import("./agents/dsh-runtime").DshRuntimeBinding | undefined;
let managedDsh:
  | import("./conversations/managed-runtime").ManagedDshRuntimes
  | undefined;
let staticDshTargetFor:
  | import("./agents/dsh-runtime").DshRuntimeBinding["targetFor"]
  | undefined;

const agentCoreStore = createAgentCoreStore({
  database,
  bootDefaultCore,
});
await agentCoreStore.ensure();
const coreSessionLedger = createCoreSessionLedger({
  database,
  store: agentCoreStore,
});

// 轻量 DSH 基础设施与默认引擎解耦：只要具备 DSH root 或 targetsFile 即挂载网关与懒托管器，零闲置拉起。
if (dshTargetsFile || dshRoot) {
  const bindings = createConversationBindings(database);
  const operations = createToolOperationStore(database);
  const journal = createDshRunJournal(database);
  await Promise.all([
    journal.ensure(),
    bindings.ensure(),
    operations.ensure(),
  ]);
  dshToolGateway = createDshToolGateway(operations, journal);
  let dshTargetFor: import("./agents/dsh-runtime").DshRuntimeBinding["targetFor"];
  if (dshTargetsFile) {
    staticDshTargetFor = await loadDshTargets(dshTargetsFile);
    dshTargetFor = staticDshTargetFor;
  } else {
    if (!dshRoot) {
      throw new Error(
        "DSH kernel root is required when targetsFile is not configured.",
      );
    }
    managedDsh = (
      await import("./conversations/managed-runtime")
    ).createManagedDshRuntimes({
      root: dshRoot,
      gatewayUrl: dshGatewayUrl,
    });
    dshTargetFor = managedDsh.targetFor;
  }
  dshBinding = {
    ...runtimeToolBinding,
    bindings,
    journal,
    gateway: dshToolGateway,
    toolGatewayUrl: dshGatewayUrl,
    coreSessionLedger,
    coreStore: agentCoreStore,
    revisionFor: async (threadId) => {
      const [row] = await database.$client.unsafe<{ revision: number }[]>(
        "SELECT (count(*)+1)::integer AS revision FROM chisabot_thread_truncations WHERE thread_id=$1",
        [threadId],
      );
      // count(*) always returns one row; a fresh thread is revision 1.
      return row?.revision ?? 1;
    },
    targetFor: dshTargetFor,
  };
}
if (config.dshKernel && dshBinding) {
  setAgentKernel({ kind: "dsh", binding: dshBinding });
} else {
  setAgentKernel({ kind: "builtin", binding: runtimeToolBinding });
}
const dshHealthMonitor = createDshHealthMonitor({
  managed: managedDsh,
  staticTargetFor: staticDshTargetFor,
  recentSessionFor: async (actorId) => {
    const [row] = await database.$client.unsafe<{ session_id: string }[]>(
      "SELECT session_id FROM chisabot_runtime_bindings WHERE owner_user_id=$1 AND active=true ORDER BY created_at DESC LIMIT 1",
      [actorId],
    );
    return row?.session_id ?? null;
  },
});
const probeConfiguredDsh =
  managedDsh || staticDshTargetFor
    ? (actorId: string) => dshHealthMonitor.opsHealthCheck(actorId)
    : undefined;
/*
 * Magpie, the model gateway. MAGPIE_ADMIN_URL (e.g. http://magpie:3430) plus its web key
 * (MAGPIE_WEB_KEY_FILE, readable only by the API user) turn on 管理后台 → 模型平台 Magpie and the
 * embedded console; without them, a Magpie installed from that page is picked up on its own. The model list syncs on start and every MODEL_CATALOG_REFRESH_MINUTES (10).
 */
const magpie = createAutoMagpieService({
  environment: config.environment,
  // 一键安装（管理后台 → 模型平台 Magpie）由宿主机把管理密钥放进更新程序的 state 目录，不用重启就接上。
  updaterDir: config.updaterDir,
});
magpie.onChange(() => modelCatalog.invalidate());

/**
 * 管理后台 → 系统更新：和宿主机更新程序共享的目录（CHISABOT_UPDATER_DIR，compose 里挂
 * /var/lib/chisabot-updater）。没挂就显示「未安装」，其余照常。docs/online-update.md。
 */
const systemUpdate = createSystemUpdateService({
  dir: config.updaterDir,
  sourceDir: config.sourceDir,
  running: readRunningBuild(),
});
const modelCatalogRefreshMinutes = config.modelCatalogRefreshMinutes;
if (modelCatalogRefreshMinutes > 0)
  modelCatalog.startAutoRefresh(modelCatalogRefreshMinutes * 60_000);
const agentModels = createAgentModelService({
  database,
  profiles: agentProfileStore,
  resolveDefaultModel: async () =>
    (await resolveRuntimeConnection()).model.defaultModel,
  catalog: modelCatalog,
});
const resolveRuntimeConnectionForAgent = (
  agentId: string,
  modelOverride?: string | null,
) => {
  const normalizedOverride = modelOverride?.trim() || null;
  return resolveScopedAgentModelConnection(
    agentId,
    async () => {
      const [connection, selected] = await Promise.all([
        resolveRuntimeConnection(),
        normalizedOverride
          ? Promise.resolve(null)
          : resolveScopedAgentModel(agentId, () =>
              agentModels.resolveModel(agentId),
            ),
      ]);
      const effective = normalizedOverride ?? selected;
      if (effective !== null) {
        return {
          ...connection,
          model: {
            ...connection.model,
            defaultModel: effective,
            plan: undefined,
          },
        };
      }
      if (connection.model.plan) return connection;
      const availableCatalog = await modelCatalog.list().catch(() => undefined);
      const resolvedDefault = selectActiveDefaultModel(
        connection.model.defaultModel,
        availableCatalog,
      );
      return resolvedDefault === connection.model.defaultModel
        ? connection
        : {
            ...connection,
            model: {
              ...connection.model,
              defaultModel: resolvedDefault,
            },
          };
    },
    normalizedOverride,
  );
};

/**
 * Pass one of tool selection: which skills a message needs, on the deployment's own model.
 *
 * Built once rather than per request, because it holds nothing about a person: the key is resolved
 * on every call, so a credential rotated a moment ago is used by the next run.
 */
const chooseSkills = createModelCompleter({
  model: runtimeModel,
  resolveConnection: resolveRuntimeConnection,
  resolveApiKey: () =>
    resolveModelApiKey({
      encryptionKey: config.keyEncryptionKey,
      reader: credentialStore,
      provider: runtimeModel.provider,
      keyId: tenantPackage.model.credentialSecretRef,
      environment: config.environment,
    }),
});

const reviewModelConnection = (resolveConnection: RuntimeModelResolver) =>
  createModelCompleter({
    model: runtimeModel,
    resolveConnection,
    resolveApiKey: () =>
      resolveModelApiKey({
        encryptionKey: config.keyEncryptionKey,
        reader: credentialStore,
        provider: runtimeModel.provider,
        keyId: tenantPackage.model.credentialSecretRef,
        environment: config.environment,
      }),
  });
const reviewModel = createScenarioCompleter({
  scenario: "review",
  routing: scenarioRouting,
  baseConnection: resolveRuntimeConnection,
  completerFor: reviewModelConnection,
  log: logScenarioRouteEvent,
});

// Named collaborators are bound once in actorAgentResolver for chat, hops, and headless turns.

// PC 节点（docs/pc-node.md）：设备登记在数据库，在线连接在内存里的 hub。
const deviceStore = createDeviceStore(database);
// 启动 DDL 第一批（<=6 并发，拓扑早于 adoptAskDefaults 与后续存储构建）。
await runWithConcurrency(
  [
    () => confirmations.ensure(),
    () => mcpEnhancementStore.ensure(),
    () => appPackageStore.ensure(),
    () => contextPolicyStore.ensure(),
    () => composerService.ensure(),
    () => conversationInteractions.ensure(),
    () => deviceStore.ensure(),
  ],
  6,
);
const deviceHub = createDeviceHub({
  store: deviceStore,
  confirm: confirmations.deviceHook,
});
let saveBrowserCompanionShot:
  | ((
      ownerUserId: string,
      botId: string,
      id: string,
      frame: { base64: string; url?: string },
    ) => Promise<{ ok: boolean; shown?: boolean; url?: string | null }>)
  | null = null;
const browserCompanion = createBrowserCompanionService({
  store: deviceStore,
  hub: deviceHub,
  saveScreenshot: async (ownerUserId, botId, id, frame) => {
    if (!saveBrowserCompanionShot) {
      throw new Error("chatShots not ready");
    }
    return saveBrowserCompanionShot(ownerUserId, botId, id, frame);
  },
});
deviceHub.setCompanionHooks({
  getState: (deviceId) => browserCompanion.getStateReport(deviceId),
  onStateReport: (record, report) => {
    browserCompanion.applyStateReport(record, report);
  },
  onDisconnect: (deviceId) => {
    browserCompanion.onDisconnect(deviceId);
  },
  onKillSwitch: (deviceId) => {
    browserCompanion.onKillSwitch(deviceId);
  },
  onRevoke: (deviceId) => {
    browserCompanion.onRevoke(deviceId);
  },
});
const pcReleaseWatcher = createPcReleaseWatcher({
  hub: deviceHub,
  feedUrl: config.pcUpdateFeedUrl,
  intervalMs: config.pcUpdateWatchIntervalMs,
  runningVersion: readRunningBuild().version,
});
deviceHub.setLatestClientVersionProvider(() =>
  pcReleaseWatcher.getKnownLatestVersion(),
);
if (!config.isTestRuntime) pcReleaseWatcher.start();
confirmations.setDeviceDecider((approvalId, approved) =>
  deviceHub.decide(approvalId, approved, "web"),
);
// 2026-10-14：旧版登记、能力仍是出厂「全部关闭」且没人改过配置的电脑 → 新默认「全部询问」（每次审批）。
// 幂等，用户自己关掉的不动；CHISABOT_DEVICE_ASK_DEFAULTS=0 关掉。
if (config.deviceAskDefaultsEnabled) {
  try {
    const adopted = await deviceStore.adoptAskDefaults();
    if (adopted.length)
      console.log(
        JSON.stringify({ type: "device-defaults-ask", count: adopted.length }),
      );
  } catch (error) {
    console.warn("adopting device ask defaults failed", error);
  }
}
const deviceToolsFor = async (
  actorId: string,
  botId: string,
  initiator?: AuditInitiator,
) => {
  try {
    // 设备属于账号：这个人的任何机器人都能用他名下的在线设备（能力 / 文件夹 / 审批 / 紧急停止仍逐台生效）。
    // 例外：别人发布的团队机器人（agent_profiles 的主人是另一个人）不能碰这个人的电脑。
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
    // device_upload / device_download：机器人自己的云端工作区（和聊天文件同一个通道）。
    const gateway = computerGateway;
    const workspace =
      hasConfiguredComputer() && gateway.writeBytes
        ? {
            write: async (path: string, bytes: Buffer) => {
              if (!gateway.writeBytes) {
                throw new Error("computerGateway.writeBytes is unavailable.");
              }
              await gateway.writeBytes(
                botId,
                { id: actorId, userId: actorId, initiator: PERSON_INITIATOR },
                { path, base64: bytes.toString("base64") },
              );
              return true;
            },
            read: async (path: string) => {
              const file = await gateway.downloadFile(
                botId,
                { id: actorId, userId: actorId, initiator: PERSON_INITIATOR },
                { path },
              );
              if (file.bytes > 200 * 1024 * 1024) {
                await file.body.cancel().catch(() => {});
                throw new Error(`文件 ${path} 超过 200 MB。`);
              }
              return {
                bytes: Buffer.from(await new Response(file.body).arrayBuffer()),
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
    console.error(
      JSON.stringify({
        type: "device-tools-load-failed",
        error: error instanceof Error ? error.name : "UnknownError",
        timestamp: new Date().toISOString(),
      }),
    );
    return [];
  }
};

// Tools run here, not in the browser. Each connector still executes through the plugin store, so the
// grant, the policy and the audit row are exactly where they were. Host-folder tools are also
// server-dispatched: the selected Bot and the signed-in owner are bound here, then the desktop worker
// receives only opaque grant ids and relative paths.
/** 长期记忆（DESIGN.md §50）：每轮开头的记忆用法 + 笔记；上游 personal_memories 不再给机器人。 */
const memoryNotes = createMemoryNotes(database, { timeZone: USER_TIME_ZONE });
/** 机器人头像（DESIGN.md §81）：上传的图片 / 表情 / 首字；没有 = 花纹头像。 */
const botAvatars = createBotAvatars(database, agentProfileStore);
// 浏览器收藏夹（DESIGN §95）：每个用户一份，推给机器人浏览器的起始页。
const browserBookmarks = createBrowserBookmarks(database, {
  agents: agentProfileStore,
  ...(computerGateway.startLinks
    ? {
        pushStartLinks: async (
          botId: string,
          links: { title: string; url: string }[],
        ) => {
          if (!hasConfiguredComputer() || !computerGateway.startLinks) {
            return { ok: false, count: 0 };
          }
          return computerGateway.startLinks(botId, links);
        },
      }
    : {}),
});
/** 密钥保险箱（DESIGN.md §52）：API 密钥 / 令牌，值不进模型；api_request 按域名替换。 */
const vault = createVault(database, { encryptionKey: config.keyEncryptionKey });
/** GitHub 账号连接（DESIGN.md §53）：令牌在保险箱（保留名 github），读直接做，写先在聊天里确认。 */
const github = createGithub(database, {
  vault,
  apiBase: config.githubApiBase,
});
/** 个人日程与收件箱只读接入（CB-013）+ 每日晨报（CB-014）。 */
const personalSources = createPersonalSources(database, {
  encryptionKey: config.keyEncryptionKey,
});
const personalNotifications = createPersonalNotifications({
  database,
  sources: personalSources,
  publicUrl: config.rawPublicUrl,
});
const hostNotificationSweep = createHostNotifications({
  updaterDir: config.updaterDir,
  database,
  deliver: personalNotifications.deliver,
});
deliveryNotifications = async (scope, input) => {
  try {
    await personalNotifications.deliver({
      id: input.id,
      owner: scope.ownerUserId,
      message: input.text,
      title: input.kind === "reply" ? "ChisaBot 提醒" : "ChisaBot 等待你的确认",
      thread_id: scope.threadId,
      agent_id: scope.agentId,
      path:
        input.kind === "reply"
          ? `/channel/${encodeURIComponent(scope.channelId)}`
          : "/approvals",
    });
  } catch {
    // A notification transport must not replay an already completed action or block an approval.
    console.warn(
      JSON.stringify({
        type: "personal-notification",
        id: input.id,
        state: "staging_failed",
      }),
    );
  }
  if (replyNotifierRef) {
    await replyNotifierRef
      .notifyReply({
        userId: scope.ownerUserId,
        channelId: scope.channelId,
        agentId: scope.agentId,
        messageId: input.id,
        text: input.text,
        kind:
          input.kind === "approval" || input.kind === "question"
            ? "needs-input"
            : "task-complete",
      })
      .catch(() => {});
  }
};
/** 页面（DESIGN.md §54）：机器人做的单页网页，/p/<随机串>/ 公开可看（沙箱 CSP），设置 → 页面。 */
const pages = createPages(database, {
  publicUrl: config.rawPublicUrl ?? null,
  ...(computerGateway
    ? {
        readBotFile: async ({
          ownerUserId,
          botId,
          path,
          initiator,
        }: {
          ownerUserId: string;
          botId: string;
          path: string;
          initiator?: AuditInitiator;
        }) => {
          const actor = await actorFor(ownerUserId);
          if (!(await agentProfileStore.get(actor, botId)))
            throw new Error("That Bot is not available to this owner.");
          const file = await computerGateway.downloadFile(
            botId,
            {
              id: actor.id,
              userId: actor.id,
              ...(initiator ? { initiator } : {}),
            },
            { path },
          );
          if (file.bytes > 8 * 1024 * 1024 + 1) {
            await file.body.cancel().catch(() => {});
            throw new Error(`file too large: ${path}`);
          }
          return {
            bytes: new Uint8Array(await new Response(file.body).arrayBuffer()),
            name: file.name,
          };
        },
      }
    : {}),
});
/** 聊天文件 + 图片生成（DESIGN.md §56）：上传进工作区、file_share 文件卡、image_generate / image_edit。 */
const chatFiles = createChatFiles(database, {
  encryptionKey: config.keyEncryptionKey,
  // 识图模型（DESIGN.md §59）：主模型能不能看图看模型目录（Magpie 的 input modalities），不知道就当能。
  // 看这一轮实际用的模型（审查 #417）：调用方给了就用它（备用模型、已经解析好的这一轮模型）；没给就和建机器人
  // 用同一个解析——同一请求里的快照，含面板 / 个人选的模型和机器人自己的设置，所以提示词和发过去的东西一致。
  scenarioVision: async () => {
    const routes = await scenarioRouting.config().catch(() => null);
    const route = routes ? resolveScenarioRoute(routes, "vision") : null;
    if (!route?.model) return null;
    const connection = await resolveRuntimeConnection().catch(() => null);
    // 识图走 OpenAI 兼容端点（vision-provider.ts）；Anthropic 原生端点形状不同，
    // 场景 vision 只在主连接是 OpenAI 兼容形状时合成，其余情况由管理员在媒体设置里单独配。
    if (connection?.model.provider !== "openai") return null;
    if (!connection.apiKey && connection.model.useApiKey !== false) return null;
    const endpoint = runtimeModelEndpoint(connection.model);
    const baseUrl = endpoint.endsWith("/chat/completions")
      ? endpoint.slice(0, -"/chat/completions".length)
      : endpoint;
    void logScenarioRouteEvent({
      scenario: "vision",
      consumer: "vision",
      configured: true,
      chain: [route.model],
      chosenModel: route.model,
      outcome: "resolved",
    });
    return {
      kind: "model" as const,
      config: { baseUrl, model: route.model, apiKey: connection.apiKey ?? "" },
      source: "default" as const,
      label: route.model,
    };
  },
  mainModelSupportsImages: async (agentId, modelId) => {
    const id =
      modelId ??
      (await resolveRuntimeConnectionForAgent(agentId)
        .then((connection) => connection.model.defaultModel)
        .catch(
          async () =>
            (await agentModels.resolveModel(agentId).catch(() => null)) ??
            (
              await resolveRuntimeConnection()
            ).model.defaultModel,
        ));
    return (await modelCatalog.list()).models.find((entry) => entry.id === id)
      ?.supportsImages;
  },
  isAdmin: async (userId) => (await actorFor(userId)).role === "admin",
  ownsBot: async (owner, bot) =>
    (await agentProfileStore
      .get(await actorFor(owner), bot)
      .catch(() => null)) !== null,
  ...(computerGateway.writeBytes
    ? {
        workspace: {
          write: async (
            owner: string,
            bot: string,
            path: string,
            bytes: Buffer,
          ) => {
            if (!hasConfiguredComputer() || !computerGateway.writeBytes) {
              return false;
            }
            await computerGateway.writeBytes(
              bot,
              { id: owner, userId: owner, initiator: PERSON_INITIATOR },
              { path, base64: bytes.toString("base64") },
            );
            return true;
          },
          read: async (owner: string, bot: string, path: string) => {
            if (!hasConfiguredComputer()) {
              throw new Error("未配置云端电脑执行节点。");
            }
            const file = await computerGateway.downloadFile(
              bot,
              { id: owner, userId: owner, initiator: PERSON_INITIATOR },
              { path },
            );
            if (file.bytes > 20 * 1024 * 1024) {
              await file.body.cancel().catch(() => {});
              throw new Error(`文件 ${path} 超过 20 MB。`);
            }
            return {
              bytes: Buffer.from(await new Response(file.body).arrayBuffer()),
              name: file.name,
            };
          },
        },
      }
    : {}),
});
const chunkedUploads = createChunkedUploadService({
  ownsBot: async (owner, bot) => {
    const profile = await agentProfileStore
      .get(await actorFor(owner), bot)
      .catch(() => null);
    return Boolean(profile && !profile.deletedAt);
  },
  commitFile: (owner, agentId, file) =>
    chatFiles.store(owner, agentId, {
      kind: "upload",
      name: file.name,
      mimeType: file.mimeType,
      bytes: file.bytes,
    }),
});
const botLibrary = createBotLibraryService({
  database,
  chatFiles,
  profiles: agentProfileStore,
});
const webSearchSettings = createWebSearchSettingsStore(database, {
  encryptionKey: config.keyEncryptionKey,
  builtinSearch: (query, count, signal, timeoutMs) =>
    searchWeb(query, count, signal, { timeoutMs }),
});
const webhookPanelStore = createPgWebhookPanelStore({
  database,
  responsibilities: responsibilityStore,
  triggers: responsibilityTriggerStore,
  resolveDirectChannel: async (actor, agentId) => ({
    channelId: (await channelStore.direct(actor, agentId)).id,
  }),
});
const speechSettings = createSpeechSettingsStore(database, {
  encryptionKey: config.keyEncryptionKey,
  ...(config.speech ? { envSpeechConfig: config.speech } : {}),
});
const speechService = createSpeechService({
  getConfig: () => speechSettings.resolveConfig(),
  settingsStore: speechSettings,
  persistAudio: (actorId, agentId, file) =>
    chatFiles.upload(actorId, agentId, {
      name: file.name,
      bytes: file.bytes,
    }),
  ...(config.rawPublicUrl ? { publicOrigin: config.rawPublicUrl } : {}),
});
// Wave 4：自适应难度路由 + 细粒度用量账本 + 按需脱敏观测器 + Harness 开关台 + 多角色提示词工作台。
const routingLogStorage = createPgRoutingLogStorage(database);
const usageBreakdownService = createUsageBreakdownService(
  createPgUsageBreakdownStorage(database),
);
const modelObservationService = createModelObservationService();
const harnessSettingsService = createHarnessSettingsService(
  createPgHarnessSettingsStorage(database),
);
const desktopBrowserBridge = createDesktopBrowserBridge({
  deviceStore,
  hub: deviceHub,
  getHarnessFlags: () => harnessSettingsService.currentFlags(),
});
deviceHub.setScopeResolver((record) =>
  desktopBrowserBridge.peekDeviceScopes(record.ownerUserId, record.id),
);
const promptWorkbenchStore = createPromptWorkbenchStore(
  createPgPromptWorkbenchStorage(database),
);
const adaptiveRouter = createAdaptiveRouter({
  getPolicy: async () =>
    routingLogStorage.readPolicy(
      (await resolveRuntimeConnection()).model.defaultModel,
    ),
  getDefaultModel: async () =>
    (await resolveRuntimeConnection()).model.defaultModel,
  resolveClassifierConnection: async () => {
    const resolved = await modelSettings.resolve();
    return {
      provider: resolved.provider,
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      useApiKey: resolved.useApiKey,
    };
  },
  onDecisionLog: (payload) => routingLogStorage.appendLog(payload),
  onClassifierUsage: async (usage) => {
    await usageBreakdownService.record({
      ownerUserId: usage.ownerUserId ?? DEV_ACTOR.id,
      kind: "classifier",
      modelId: usage.model,
      effort: "default",
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
    });
  },
});

/** 多模态创作模型池（多生图/多参考图/视频生成与理解/AI 生成 Bot 头像）。 */
const mediaPool = createMediaPoolService(database, {
  encryptionKey: config.keyEncryptionKey,
  agents: agentProfileStore,
  botAvatars,
  shrinkAvatarBytes: (bytes) => shrinkAvatarImageToJpeg(bytes),
  storeFile: (owner, agentId, file) =>
    chatFiles.store(owner, agentId, {
      kind: file.kind,
      name: file.name,
      mimeType: file.mimeType,
      bytes: file.bytes,
      prompt: file.prompt ?? null,
      model: file.model ?? null,
    }),
  getFileView: async (owner, fileId) => {
    const found = await chatFiles.row(owner, fileId, false);
    return found ? fileView(found) : null;
  },
  loadFile: async (owner, agentId, source, opts) => {
    const ref = source?.trim() ?? "";
    const id = ref.replace(/^.*\/api\/chat-files\//, "").replace(/[?#].*$/, "");
    if (/^[0-9a-f-]{36}$/i.test(id)) {
      const found = await chatFiles.row(owner, id, true);
      if (!found?.bytes) return null;
      return {
        id: found.id,
        name: found.name,
        mimeType: found.mime_type,
        bytes: Buffer.from(found.bytes),
      };
    }
    if (!ref) {
      const recent = await chatFiles.list(owner, agentId, {
        imagesOnly: opts?.kind === "image",
        limit: 20,
      });
      const hit =
        opts?.kind === "video"
          ? recent.find((item) =>
              item.mimeType.toLowerCase().startsWith("video/"),
            )
          : recent[0];
      if (!hit) return null;
      const found = await chatFiles.row(owner, hit.id, true);
      if (!found?.bytes) return null;
      return {
        id: found.id,
        name: found.name,
        mimeType: found.mime_type,
        bytes: Buffer.from(found.bytes),
      };
    }
    if (!hasConfiguredComputer() || !computerGateway.downloadFile) return null;
    const wsFile = await computerGateway
      .downloadFile(
        agentId,
        {
          id: owner,
          userId: owner,
          initiator: opts?.initiator ?? PERSON_INITIATOR,
        },
        { path: ref },
      )
      .catch(() => null);
    const MAX_WORKSPACE_MEDIA_BYTES = 20 * 1024 * 1024;
    if (!wsFile || wsFile.bytes > MAX_WORKSPACE_MEDIA_BYTES) {
      if (wsFile) await wsFile.body.cancel().catch(() => {});
      return null;
    }
    const reader = wsFile.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_WORKSPACE_MEDIA_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const wsBytes = Buffer.concat(chunks, totalBytes);
    const lower = wsFile.name.toLowerCase();
    const mimeType = lower.endsWith(".mp4")
      ? "video/mp4"
      : lower.endsWith(".webm")
        ? "video/webm"
        : lower.endsWith(".mov")
          ? "video/quicktime"
          : "application/octet-stream";
    return {
      id: null,
      name: wsFile.name,
      mimeType,
      bytes: wsBytes,
    };
  },
  fallbackGenerateImage: async (actorId, agentId, prompt) => {
    const chosen = await chatFiles.media.imageFor(actorId).catch(() => null);
    if (!chosen) return null;
    const file = await chatFiles.makeImage(actorId, agentId, {
      prompt,
      aspect: "1:1",
    });
    const saved = await chatFiles.row(actorId, file.id, true);
    if (!saved?.bytes) return null;
    return { bytes: Buffer.from(saved.bytes), model: chosen.config.model };
  },
  fallbackVisionModel: async (owner, agentId) => {
    const vision = await chatFiles.media
      .visionFor(owner, agentId)
      .catch(() => null);
    return vision?.kind === "model" ? vision.config : null;
  },
  transcribeVideoAudio: async (bytes, mimeType, name) => {
    try {
      const res = await speechService.transcribeAudio({
        data: bytes,
        mimeType,
        fileName: name,
      });
      return res.text || null;
    } catch {
      return null;
    }
  },
});
/** 频道聊天的上传也存进机器人工作区 uploads/（CB-046，DESIGN.md §68），和旧 /bot 一样。 */
setChannelUploadMirror(
  createChannelUploadMirror({
    botsInChannel: async (channelId) =>
      (
        await database.$client.unsafe<{ agent_id: string }[]>(
          "SELECT agent_id FROM channel_agents WHERE channel_id = $1",
          [channelId],
        )
      ).map((row) => row.agent_id),
    upload: (owner, agentId, file) => chatFiles.upload(owner, agentId, file),
  }),
);
/** 技能（DESIGN.md §51）：用户自己的 + 部署共享的，所有机器人按需加载，不用逐个授权；接入不可变版本栈与多文件只读包。 */
const skillVersions = createSkillVersionStore(database);
// 启动 DDL 第二批（<=6 并发）：保持 chatFiles 先于 botLibrary（外键 REFERENCES chisabot_chat_files）。
await runWithConcurrency(
  [
    () => memoryNotes.ensure(),
    () => botAvatars.ensure(),
    () => browserBookmarks.ensure(),
    () => vault.ensure(),
    () => github.ensure(),
    () => personalSources.ensure(),
    () => pages.ensure(),
    () => chatFiles.ensure().then(() => botLibrary.ensure()),
    () => webSearchSettings.ensure(),
    () => speechSettings.ensure(),
    () => routingLogStorage.ensure(),
    () => scenarioRouteLogStorage.ensure(),
    () => usageBreakdownService.ensure(),
    () => harnessSettingsService.ensure(),
    () => promptWorkbenchStore.ensure(),
    () => mediaPool.ensure(),
    () => skillVersions.ensure(),
  ],
  6,
);
const chisaSkills = createChisaSkills({
  store: pluginStore,
  actorFor: async (userId) => {
    const actor = await actorFor(userId);
    return { id: actor.id, isAdmin: actor.role === "admin" };
  },
  versionStore: skillVersions,
});
let sharingService: SharingService | undefined;
/** 微应用访问与执行归属判定：管理员可使用全站已批准微应用，普通用户仅限本人提交并经管理员审批通过的微应用。 */
const canActorAccessApp = async (
  actorId: string,
  app: { createdBy: string },
): Promise<boolean> => {
  const actor = await actorFor(actorId);
  if (actor.role === "admin") return true;
  return app.createdBy === actor.id;
};
// 几段互不相干的读同时发出（原来一段等一段，每轮 /run 前都串着这几次数据库往返）；拼接顺序不变。
// 当轮实际装载的工具名集合由 agent-resolver 在单次 resolveRegisteredAgents 作用域内传入，避免跨上下文串味。
const loadPersonalMemoryForActor =
  (
    ownerUserId: string,
    getAvailableToolNames?: (botId: string) => ReadonlySet<string> | undefined,
  ): LoadPersonalMemory =>
  async (botId, question, options) => {
    const personalMemory = createPersonalMemoryLoader(memoryNotes, ownerUserId);
    const availableToolNames = getAvailableToolNames?.(botId);
    return (
      await Promise.all([
        currentDateContext(),
        personalMemory(botId, question, options).catch(() => ""),
        chisaSkills
          .catalog(
            ownerUserId,
            question,
            availableToolNames ? { availableToolNames } : undefined,
          )
          .catch(() => ""),
        buildActiveAppSkillsPrompt({
          store: appPackageStore,
          availableToolNames: availableToolNames ?? new Set<string>(),
          canExposeApp: (app) => canActorAccessApp(ownerUserId, app),
        }).catch(() => ""),
        VAULT_GUIDANCE,
        github.guidance(ownerUserId).catch(() => ""),
        chatFiles.guidance(ownerUserId, botId).catch(() => ""),
        botLibrary
          .buildBotLibraryPromptSection(ownerUserId, botId)
          .catch(() => ""),
        confirmations.context(ownerUserId, botId).catch(() => ""),
      ])
    )
      .filter(Boolean)
      .join("\n\n");
  };
// Follow-ups a Bot schedules for itself, on the shared work queue. See agents/wake-up.ts.
const wakeUpStore = createWakeUpStore(database, { auditStore: bootAuditStore });

/** IM 接入（server/src/im，DESIGN.md §49）：下面才建；IM 回合的工具按连接的开关裁剪。 */
let imService: ImService | undefined;
const loadToolsForActor =
  (
    actorId: string,
    initiator: AuditInitiator = PERSON_INITIATOR,
    options?: { isGroupChat?: boolean },
  ) =>
  async (botId: string) => {
    // IM 回合（initiator = routine「im:<连接>」）：网页才能显示的工具（render_ui、面板）不给；
    // 电脑 / 设备类工具只有连接里打开了「允许使用电脑和设备」且非群聊/非外部成员才给。
    const imConnection = imConnectionOf(initiator);
    const imUntrusted =
      Boolean(imConnection) && imUntrustedScopeStore.getStore() === true;
    const isPanelRefresh =
      initiator.kind === "routine" && initiator.id.startsWith("lp_");
    const stripOwnerPrivate = isPanelRefresh || imUntrusted;
    const imDevices =
      !imConnection ||
      (!imUntrusted && imService?.allowsDevices(imConnection) === true);
    const shouldCheckMcpAdd = !imConnection && !isPanelRefresh;
    const enableApps = !imUntrusted && !isPanelRefresh;

    // 先同步裁决开关与作用域，再对独立异步工具装配按有界并发（<=6）加载并按原顺序拼接。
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
            selected ?? (await modelSettings.resolve().catch(() => null))?.model;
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
        () =>
          enableApps
            ? createApprovedAppTools({
                store: appPackageStore,
                runner: appSandboxRunner,
                botId,
                actorId,
                canExposeApp: (app) => canActorAccessApp(actorId, app),
                authorize: async (call) => {
                  const detail = await appPackageStore
                    .get(call.appId)
                    .catch(() => null);
                  const rejectApp = (reasonKey: string, reason: string) =>
                    recordAuditEvent(bootAuditStore, {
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
                  await recordAuditEvent(bootAuditStore, {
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
              })
            : emptyTools(),
        async () => {
          if (shouldCheckMcpAdd) {
            // mcp_add 只对「本人是管理员」的网页对话提供：非管理员看不到工具（不是看到了再拒绝），
            // IM / 后台面板回合没有可交互的确认卡片场景，也不放。
            offerMcpAdd =
              (await actorFor(actorId).catch(() => null))?.role === "admin";
          }
          return [];
        },
      ],
      6,
    );

    // 有后果的工具（删除 / 付款 / 对外发消息）按审批偏好先出确认卡片（server/src/confirmations）。
    const rawTools: GrantedTool[] = [
      ...(stripOwnerPrivate
        ? []
        : confirmations.tools(actorId, botId, initiator)),
      ...(stripOwnerPrivate
        ? []
        : wakeUpTools({
            store: wakeUpStore,
            ownerUserId: actorId,
            agentId: botId,
            initiator,
          })),
      // 长期记忆（server/src/memory-notes，DESIGN.md §50）：群聊 / IM 群聊/非号主私聊按群聊只读共享隔离，后台刷新面板不给。
      ...(isPanelRefresh
        ? []
        : memoryNotes.tools(
            actorId,
            botId,
            imUntrusted || options?.isGroupChat
              ? { isGroupChat: true }
              : undefined,
          )),
      // 车队模型审计（server/src/fleet-audit）：只读，评估每个 bot 的模型是否匹配它的活动；后台刷新面板与 IM 隔离回合不给。
      ...(stripOwnerPrivate ? [] : fleetAudit.tools(actorId)),
      ...(isPanelRefresh
        ? []
        : chisaSkills.tools(actorId, botId, {
            availableToolNames: () => rawTools.flatMap((t) => [t.name, t.ref]),
          })),
      ...(!stripOwnerPrivate && sharingService
        ? sharingService.tools(actorId, botId)
        : []),
      ...(stripOwnerPrivate ? [] : vault.tools(actorId, botId, initiator)),
      ...githubTools,
      ...(stripOwnerPrivate ? [] : personalSources.tools(actorId)),
      ...(isPanelRefresh ? [] : pages.tools(actorId, botId, initiator)),
      ...chatFilesTools,
      ...mediaPoolTools,
      ...ttsTools,
      ...mcpGrantedTools,
      ...devices,
      // 生成式界面（json-render，取代 A2UI）：与 /api/capabilities 的 generativeUi 同一个开关。
      ...(config.generativeUi && !imConnection
        ? renderUiTools({ replySources: config.replySources === true })
        : []),
      // 内置联网（web_search / web_fetch）：支持多供应商与按模型覆写（native 模式关闭内置搜改走模型原生联网）。
      ...webTools,
      // 「把这个服务接进来」：先查这个部署里已启用的连接器和授权，再查官方 API / MCP 的接法。
      // 26 个工具时模型会去挑 device_list / connector_call 这类近邻，只有这个对口的工具才稳定被选中。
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
      // 内置 app-builder 3 工具（指南 / 静态预检 / 只入目录草稿不执行）+ 已审阅批准的沙箱微应用工具（带归属/角色与摘要锚定治理及审计）。
      ...(enableApps
        ? createAppBuilderTools({
            store: appPackageStore,
            actorId,
            isAdmin: async () => (await actorFor(actorId)).role === "admin",
          })
        : []),
      ...appTools,
      // 实时面板（server/src/live-panels）：右栏会自己刷新的卡片，规范与 render_ui 同一套组件。
      // 后台刷新面板的无头回合（initiator 是 lp_… 的 routine）只拿 panel_update / panel_fail / panel_list，且只能动那一张：
      // 以前它也拿到 panel_refresh，刷新里又触发一次刷新，回合叠回合（2026-10-13 实测）。
      ...(config.generativeUi && !imConnection
        ? livePanelService.tools(actorId, botId, {
            ...(initiator.kind === "routine" && initiator.id.startsWith("lp_")
              ? { refreshOf: initiator.id }
              : {}),
            // 懒查：只有机器人真的交上数据源时才读一次角色（命令源只给管理员）。
            isAdmin: async () => (await actorFor(actorId)).role === "admin",
          })
        : []),
      // 工作流（docs/workflows.md）：在聊天和长期任务里运行工作流；工作流自己的步骤拿不到。
      // 功能精简（DESIGN.md §74）：默认隐藏，CHISABOT_EXTRAS 含 workflows 才给机器人这几个工具。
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

/** One person's standing instructions, for both the /api/settings routes and every run they start. */
const userInstructionsStore = createUserInstructionsStore(database);

/*
 * What this person has told every built-in coworker they run.
 *
 * Per actor and read per build, for the reason every other per-person fact here is: somebody who
 * edits their instructions and sends a message expects the message to land on the new ones, and a
 * value captured at boot would serve the whole deployment whatever the first person to sign in had
 * written.
 */
const loadInstructionsForActor = (actorId: string) => () =>
  userInstructionsStore.read(actorId);

/*
 * The file behind an attachment reference, read when a turn turns out to name one.
 *
 * Read per turn rather than held, for the reason the bytes are in the database at all: a message
 * carries a `/api/attachments/<id>` URL, and a model provider is not going to go and fetch it. The
 * row is fetched here and the bytes go up inline, so the Bot sees the file the person attached
 * instead of a link it cannot follow.
 *
 * Built per actor and passed to both turn paths — the request path through `mountConversationRuntime` and
 * a routine's turn through `buildAgentFor` — so a routine firing at three in the morning inlines
 * exactly as a person's chat turn does, on exactly the same footing.
 *
 * NARROWED BY ACTOR AND BY CONVERSATION, and not silent. The reference reaches the loader out of
 * browser-supplied message content, so a turn can name an attachment in a channel the asker was
 * never in — or in one they ARE in but which is not the channel this turn is running in.
 * `loadAttachmentForTurn` answers both with the same membership join the fetch route uses plus the
 * run's own thread, and null when there is no row this person may see here.
 * `resolveAttachmentParts` fails the turn on that null rather than letting a Bot read a file back
 * to somebody who cannot open it.
 *
 * The thread is the CLOSURE'S ARGUMENT rather than something baked in beside the actor, because one
 * of these is built per actor per request and then used for however many runs that request makes;
 * a thread captured here would be the first run's, silently, for all of them.
 *
 * A PURE READ. `attachedAt` is written by the send rather than by anything here; see
 * `markAttachmentsSentForActor` below.
 */
const loadAttachmentForActor = turnAttachmentLoader(
  chatFiles,
  (actorId, threadId, id) =>
    loadAttachmentForTurn(database, { actorId, threadId }, id),
);

/**
 * That the files on a message went out in it, recorded when a turn turns out to be a send.
 *
 * Bound per actor and handed to the same two turn paths as the reader above, so a routine's send at
 * three in the morning is recorded exactly as a person's chat turn is. `inlineAttachments`
 * (conversation-runtime.ts) calls it with the ids on the message being asked about and no others: history is
 * replayed on every turn and by whoever is running it, so nothing behind that message is evidence
 * of a send.
 *
 * NARROWED BY ACTOR, and more strictly than the reader is. Reading is scoped to channel
 * membership, because members are meant to see each other's sent files; recording a send is scoped
 * to the UPLOADER, because `attachedAt` is what the sweeper, the upload cap and the withdrawal
 * route all read as "this file rode in a message somebody sent" — and a member who could write it
 * on a colleague's staged row would freeze that colleague's own withdrawal at 409 and leave the row
 * unsweepable. See `markAttachmentsSent` in channels/attachments.ts.
 *
 * AND NARROWED BY CONVERSATION, taking the thread as an argument for the reason the reader does.
 * A stamp written against a channel that never saw the file freezes the row the same way, and is
 * reached without any colleague being involved: one person, two channels of their own, a file
 * named from the wrong one.
 */
const markAttachmentsSentForActor =
  (actorId: string) => (ids: readonly string[], threadId: string) =>
    markAttachmentsSent(database, { actorId, threadId }, ids);

/*
 * What the deployment tells a remote Bot about the run it is starting.
 *
 * Signed here, where the encryption key lives, so the runtime module never holds a secret. The Bot
 * hands this back when it calls a tool, and it is where the Bot id and the person's name come
 * from: its own token proves which agent is calling, this proves who it is calling for, and
 * neither is read out of the request body any more.
 */
const signRunForActor =
  (
    actorId: string,
    initiator: AuditInitiator = PERSON_INITIATOR,
    // How deep in a Bot-to-Bot chain a headless turn already is; see createGroupConversations.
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
        .dismissForThread(actorId, threadId)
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

/*
 * Which vendors this deployment connects to, held by a Bot or not.
 *
 * A Bot holding no grants used to be told nothing about connectors at all, so it treated a
 * connected vendor as an ordinary website and browsed to it: a Bot with no Drive grant opened
 * Google's sign-in page and asked a person to sign in to an account the deployment had already
 * connected. Naming them lets it say which one it has not been granted instead.
 *
 * Read per request rather than held, because a connector added a minute ago has to count.
 * Let failures reach buildAgents, which reports the missing guidance once and keeps the run usable.
 */
const loadVendors = async () =>
  (await pluginStore.listServers()).map((server) => server.id);

/*
 * How a run's tools are narrowed to the ones it is about.
 *
 * A model picks the right tool reliably out of about ten, and a deployment of this template
 * clears that as soon as it connects a second vendor. Past it the wrong tool gets called, or
 * none does and the answer comes from memory, and neither says so. So a Bot holding more than a
 * handful is offered the tools of the skills that match the message rather than everything at
 * once. See `plugins/selection.ts`.
 *
 * This narrows the offer and nothing else. What a Bot may call is the grant, checked in
 * `callTool` with the policy and the audit row exactly as before, so every path through here can
 * be wrong without a Bot gaining anything. That is also why every failure below is silent and
 * lands on the whole catalogue: the narrowing is worth an accuracy point, never a capability.
 */
const selectionForActor = (actorId: string): ToolSelection => ({
  loadSkills: (botId) => grantedSkills({ store: pluginStore, botId }),
  // The deployment's own model and key, the same pair the intent router uses, so selection is
  // never a second thing to configure. It throws on a missing key, which reads as "could not
  // choose" and leaves the whole catalogue offered.
  choose: chooseSkills,
  record: async (botId, selection) => {
    await recordAuditEvent(bootAuditStore, {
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

// Every run dials the stored endpoint again, so the check that was applied when it was
// registered has to be applied to wherever it redirects now.
// Absent computer configuration means nothing opted into private hosts, which is the safe
// reading and the same one `createApp` takes.
const agentFetch = createAgentFetch({
  allowPrivateHosts: config.computer?.allowPrivateHosts === true,
  // Named addresses are reachable on every hop, not only the one that was registered.
  allowedHosts: config.agentEndpointAllowedHosts,
  // The refusal is what the run already knows; this is what the deployment knows. Written here
  // rather than in `endpoint.ts` so that file keeps deciding and nothing else, the way the
  // target check it reuses does.
  onRefusal: ({ address, reason }) => {
    void recordAuditEvent(bootAuditStore, {
      eventType: "agent.dial_refused",
      targetType: "agent_endpoint",
      targetId: address,
      payload: { address, reason },
    }).catch((error) => {
      // A trail that cannot be written must not take a refusal down with it: the request is
      // already refused by the time this runs, and the alternative to a logged failure here is
      // an unhandled rejection.
      console.error("Could not record a refused agent dial.", error);
    });
  },
});

/**
 * Who a routine acts as, resolved the way {@link resolveRequestActor} resolves it.
 *
 * THE ROLE IS READ, NOT ASSUMED. Which coworkers exist is decided per person and an administrator
 * sees Bots a user does not, so hardcoding `role: "user"` here would hide an administrator's own Bots
 * from their own routine — the routine would fail with "that Bot is no longer registered" for a Bot
 * sitting in front of them in chat. This asks the same repository the request path asks, so a routine
 * sees exactly the coworkers its owner sees.
 */
const actorFor = async (ownerUserId: string): Promise<AgentActor> => {
  // One person, and they are an administrator. The id stays the routine owner's rather than being
  // rewritten to DEV_ACTOR's: in this mode they are the same person, and if they ever were not,
  // silently borrowing the dev actor's identity would be worse than finding nothing.
  // 多账号（CB-040）：朋友账号的定时任务按他自己的角色跑，不再一律当管理员。
  if (config.singleUser && (!gatewaySecret || ownerUserId === DEV_ACTOR.id)) {
    return { id: ownerUserId, role: DEV_ACTOR.role };
  }
  const roles = await roleRepository.rolesForUser(ownerUserId);
  if (!roles.includes("admin") && !roles.includes("user")) {
    throw new Error("A routine requires an authorized owner.");
  }
  return {
    id: ownerUserId,
    role: roles.includes("admin") ? "admin" : "user",
  };
};
const quotaService = createQuotaService(createPgQuotaStorage(database));
const checkTurnQuota = async (ownerUserId: string) => {
  const actor = await actorFor(ownerUserId);
  await quotaService.checkAdmission(actor.id, actor.role === "admin");
};

// 车队模型审计（server/src/fleet-audit）：只读工具，把每个 bot 的职责、生效模型、定时任务和
// 模型目录摊给机器人看，机器人评估「谁的模型配贵了 / 配弱了 / 缺能力」并给换模型建议。
const fleetAudit = createFleetAudit({
  database,
  loadAgents: loadAgentsForActor,
  actorFor,
  profiles: agentProfileStore,
  agentModels,
  resolveDefaultModel: async () =>
    (await resolveRuntimeConnection()).model.defaultModel,
  catalog: modelCatalog,
});

/*
 * A run's source conversation: a channel's own thread, or a Bot's thread in a group conversation.
 * The group lookup applies the same live-membership and own-Bot checks. See channels/group.ts.
 */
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
const personQuestions = createWorkQueue(database);
/*
 * The shared coworker write path (`POST`/`PATCH /api/agents`) and the lifecycle store, built once
 * here because the bot factory's tools reach both through the coordination channel below.
 */

const coworkerService = createCoworkerService({
  store: agentProfileStore,
  allowPrivateHosts: config.computer?.allowPrivateHosts ?? false,
  allowedHosts: config.agentEndpointAllowedHosts,
  auditStore: bootAuditStore,
});
const botLifecycle = createBotLifecycleStore(database);
const userPreferencesStore = createUserPreferencesStore(database);
const primaryAgentService = createPrimaryAgentService({
  userPreferences: userPreferencesStore,
  agentProfileStore,
  isPaused: async (userId, agentId) =>
    (await botLifecycle.get(userId, agentId)).paused,
  actorForUser: actorFor,
});
/*
 * Constructed before the coordination channel, while its callbacks are inert until a delete
 * actually runs. By then the worker and panel services they close over have been initialised;
 * binding the same object here keeps a Bot-initiated delete byte-for-byte the lifecycle delete.
 */
const agentPurge = createAgentPurge({
  database,
  reset: botReset,
  profilesDir: config.profilesDir,
  stopWorkers: async (agentId) => workerService?.stopForAgent(agentId),
  retirePanels: async (agentId) => livePanelService.retireBot(agentId),
  forgetComputer: async (agentId: string, actor: { id: string }) => {
    if (!hasConfiguredComputer()) return { cleared: false };
    return computerGateway.forgetComputer(
      agentId,
      // 不写 userId：内置管理员不一定是 users 表里的行（审计表外键），是谁记在内容里。
      { id: actor.id },
      "机器人被删除，它的浏览器（配置文件、登录状态、接管记录）随之删除",
    );
  },
});
const coordination = createCoordinationTools({
  desk: handoffDesk,
  caps: config.handoff,
  approvalGate: approvalService.gate,
  privateShare: {
    check: createPrivateShareCheck({ approvals: approvalService.store }),
    // Resolved the way the desk resolves it: an id wins, then a single visible name. Null for the
    // owner's own Bot or a deployment Bot, since nobody else reads that work.
    audienceFor: async (from, target) => {
      const roster = await agentProfileStore.list(await actorFor(from.actorId));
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
    // A question from a conversation other people are in reaches them too, so it is held like a
    // handoff to another person. Only the owner reading it is the ordinary, unheld case.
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
        // A channel thread is the conversation itself; a group Bot's own thread also holds context
        // only its owner has seen.
        origin: channel
          ? { kind: "shared_conversation", sharedWithUserIds: members }
          : { kind: "private_conversation" },
      };
    },
  },
  botsReachableFrom: (botId) => pluginStore.botsReachableFrom(botId),
  /*
   * One Bot minting another. The factory rides the same channel as `message_bot` — signature
   * assertion, source thread, approval card and `approval.resume` — and the coworker service it
   * writes through is the one `POST /api/agents` uses, so a Bot-made Bot is byte-for-byte what the
   * form makes. Its only reach beyond a person's own is the pair of `kind="bot"` grants it is born
   * holding, written inside the creation transaction.
   */
  factory: createBotFactory({
    queries: createBotFactoryQueries(database),
    queriesWithin: (executor) => createBotFactoryQueries(executor),
    coworker: coworkerService,
    // The run's owner, with the email the grant rows and audit trail record alongside the id.
    actorFor: async (userId) => ({
      ...(await actorFor(userId)),
      email: (await peopleStore.find(userId))?.email,
    }),
    caps: config.botFactory,
    auditStore: bootAuditStore,
    approvalGate: approvalService.gate,
    grant: (kind, ref, agentId, by, executor) =>
      pluginStore.grant(kind, ref, agentId, by, executor),
    pause: (ownerUserId, agentId) => botLifecycle.pause(ownerUserId, agentId),
    purge: agentPurge,
    catalog: modelCatalog,
    setModel: (actor, agentId, model) => agentModels.set(actor, agentId, model),
    // The Approvals page an IM summary links to, on the app's own origin (CHISABOT_APP_URL / first
    // trusted origin) — never on the API's, where no page exists.
    approvalsUrl: config.appUrl ? `${config.appUrl}/approvals` : undefined,
  }),
  auditStore: bootAuditStore,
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
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          question.actorId,
          question.botId,
          question.runId,
          question.question,
        ]),
      )
      .digest("hex");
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
      // A person reads this in Slack or on their phone, where "general-assistant" is an id, not a name.
      const botName =
        (
          await agentProfileStore
            .get(await actorFor(question.actorId), question.botId)
            .catch(() => null)
        )?.name ?? question.botId;
      await deliveryNotifications(
        {
          ownerUserId: question.actorId,
          channelId: source.channelId,
          agentId: source.botId,
          threadId: question.threadId,
        },
        {
          id: key,
          text: `${botName} asks: ${question.question}`,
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
  async (botId: string, input: import("@ag-ui/client").RunAgentInput) => {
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
        if (!result) throw new Error("A coordination tool was not dispatched.");
        /*
         * A responsibility's question pauses its run, the way an approval does.
         *
         * Left running, the run ended "succeeded" the moment the question was saved, and the answer
         * came back to a run that was already over: the Bot read it, and then the store refused its
         * progress because it was not from the responsibility's current run, so the goal stayed
         * open for ever. Suspended, the run waits, and the answer resumes that same run as this
         * tool's result, with the right to record progress and finish.
         */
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

/**
 * One Bot, built for a routine's turn, as its owner.
 *
 * Per turn rather than per boot, for the same reason the request path rebuilds: a Bot registered or
 * edited since the last firing has to count, and a private coworker must be absent for everybody but
 * its owner. No header and no request are involved — the owner is asserted by construction, from the
 * routine row — which is the whole point of doing it here rather than adding an impersonation path to
 * a public route.
 */
const buildAgentFor = async ({
  ownerUserId,
  agentId,
  initiator,
  depth,
  isGroupChat,
  model,
  runId,
  pinnedTarget,
}: {
  ownerUserId: string;
  agentId: string;
  initiator: AuditInitiator;
  depth?: number;
  isGroupChat?: boolean;
  model?: string | null;
  runId?: string;
  threadId?: string;
  pinnedTarget?: CanonicalTargetId;
}) => {
  const actor = await actorFor(ownerUserId);
  let agent: AbstractAgent | undefined;
  try {
    agent = await actorAgentResolver.resolveAgentForActor(actor, agentId, {
      initiator,
      depth,
      isGroupChat,
      modelOverride: model,
    });
  } catch (error) {
    if (!(error instanceof CoworkerUnavailableError)) throw error;
  }
  if (!agent) {
    /*
     * Named, and raised rather than swallowed. The routine's Bot was deleted, or made private by
     * somebody else, or the owner lost the role that could see it. The runner turns this into a
     * failed run row with this sentence on it, the first failure is said once in the channel, and
     * the fatigue rule switches the routine off after ten — which is exactly the right handling for
     * a routine pointed at something that is not coming back.
     */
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

// Browser and background work share one execution owner and the same owner-scoped history.
const conversationClient = localBackend.client;
const routineAgentRunner = localBackend.runner;

const dshRecoverySweep = localBackend
  ? repeatAfterEach(async () => {
      try {
        await recoverConversations({
          backend: localBackend,
          ...(dshBinding ? { journal: dshBinding.journal } : {}),
          coreStore: agentCoreStore,
          settleInterrupted: async (record) => {
            await dshToolGateway?.abandonRun(record.run_id);
            await localAgents?.stopChildrenForParentRun(record.run_id);
          },
          buildAgentFor,
        });
      } finally {
        await personalNotificationSweep?.().catch(() => {
          console.warn(
            JSON.stringify({
              type: "personal-notification-sweep",
              state: "failed",
            }),
          );
        });
      }
    }, 15_000)
  : undefined;

const governedTurnRunner = createTurnRunner({
  conversations: conversationClient,
  runner: routineAgentRunner,
  components: { store: componentStore, auditStore: bootAuditStore },
  auditStore: bootAuditStore,
  resolveModelForAudit: async ({ agentId, model }) => {
    const connection = await resolveRuntimeConnectionForAgent(agentId, model);
    return connection.model.defaultModel;
  },
  checkQuota: checkTurnQuota,
  buildAgentFor,
  toolsForTurn: async ({ ownerUserId, agentId, initiator }) => {
    if (!hasConfiguredComputer()) return [];
    const actor = await actorFor(ownerUserId);
    const profile = await agentProfileStore.get(actor, agentId);
    if (!profile) throw new Error("That Bot is not available to this owner.");
    // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
    if (!canUseComputer(profile, actor)) return [];
    return createHeadlessComputerTools({
      gateway: computerGateway,
      botId: agentId,
      actor: { id: actor.id, userId: actor.id, initiator },
      auditStore: bootAuditStore,
      ...(signInService ? { signIn: signInService } : {}),
    });
  },
});
/*
 * 后台任务（DESIGN.md §38，workers/service.ts）：只在本地对话后端下有。工人的回合用自己的一个回合运行器
 * （超时 15 分钟、多一个 worker_plan 工具），结果交回主对话用上面的 governedTurnRunner。
 */
const workerComputerTools = async ({
  ownerUserId,
  agentId,
  initiator,
}: {
  ownerUserId: string;
  agentId: string;
  initiator: AuditInitiator;
}) => {
  if (!hasConfiguredComputer()) return [];
  const actor = await actorFor(ownerUserId);
  const profile = await agentProfileStore.get(actor, agentId);
  if (!profile || !canUseComputer(profile, actor)) return [];
  return createHeadlessComputerTools({
    gateway: computerGateway,
    botId: agentId,
    actor: { id: actor.id, userId: actor.id, initiator },
    auditStore: bootAuditStore,
    ...(signInService ? { signIn: signInService } : {}),
  });
};
let workerService: WorkerService | undefined;
if (localBackend) {
  const workerTurnRunner = createTurnRunner({
    conversations: conversationClient,
    runner: routineAgentRunner,
    components: { store: componentStore, auditStore: bootAuditStore },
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
  // 删机器人以前不清后台任务记录和收件箱：开机顺手清掉孤儿行（幂等；CHISABOT_WORKER_ORPHAN_SWEEP=0 关掉）。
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
}
/*
 * 确认卡片：工具已经不等了（超时 / 服务重启）之后用户才点「确认」——往那段对话里发一条「用户确认了」，
 * 叫机器人接着做（和后台任务交回结果同一条路：正在回答就进收件箱，空着就起一轮）。
 */
confirmations.setResume(
  async ({ ownerUserId, agentId, threadId, requestId, text }) => {
    const message = {
      id: `confirm-resume-${requestId}`,
      role: "user",
      content: text,
    } as Message;
    if (localBackend?.control.isActive(threadId)) {
      await localBackend.inbox.enqueue({ threadId, ownerUserId, message });
      if (localBackend.control.isActive(threadId)) return;
      await localBackend.inbox.withdraw(threadId, message.id);
    }
    const rows = await database.$client.unsafe<{ agent_id: string }[]>(
      "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    const resolvedAgentId = rows[0]?.agent_id ?? agentId;
    const result = await governedTurnRunner({
      ownerUserId,
      routineId: `confirm:${requestId}`,
      agentId: resolvedAgentId,
      threadId,
      instruction: text,
      initiator: { kind: "routine", id: `confirm:${requestId}` },
      userMessage: message,
      forwardedProps: { chisabotConfirmResume: { id: requestId } },
    });
    const replyText = result.replyText?.trim();
    if (replyText) {
      const [source] = await database
        .select({ channelId: chisabotChannelMappings.channelId })
        .from(chisabotChannelMappings)
        .where(
          and(
            eq(chisabotChannelMappings.userId, ownerUserId),
            eq(chisabotChannelMappings.threadId, threadId),
          ),
        )
        .limit(1);
      if (source) {
        await channelStore
          .recordActivity(
            await actorFor(ownerUserId),
            source.channelId,
            { text: replyText, agentId: resolvedAgentId, at: new Date() },
            { id: `confirm-resume-reply:${requestId}` },
          )
          .catch(() => {});
      }
      void imService
        ?.pushToThread(threadId, replyText, { privateOnly: true })
        .catch(() => {});
    }
  },
);
confirmations.setOnOpened((req) => {
  if (!req.threadId) return;
  const targetStr = req.target ? `（${req.target}）` : "";
  const detailLines = (req.details ?? [])
    .slice(0, 2)
    .map((d) => `${d.label}：${d.value.slice(0, 140)}`)
    .join("\n");
  const msg = [
    `⚠️ 待确认操作：「${req.title}」${targetStr}`,
    ...(detailLines ? [detailLines] : []),
    "请直接回复「允许」或「拒绝」处理（也可在电脑弹窗或网页端确认）。",
  ].join("\n");
  // RV-02：待确认详情只推私聊，不落进群聊。
  void imService
    ?.pushToThread(req.threadId, msg, { privateOnly: true })
    .catch(() => {});
});
confirmations.setOnChanged((userId) => {
  publishAccountSignal(userId, "confirmationsChanged");
});

/**
 * 本地 agent 与权限档位（server/src/local-agents，docs/local-agents.md）：设备的只读 / 工作区 / 完全访问档位挂在
 * 设备 hub 上（档位之外的 device_* 操作改成先审批）；机器人用 device_agent_run 把任务交给电脑上的 Claude Code /
 * Codex / 内置循环，进度回到聊天卡片，结果回到对话。
 */
const defaultWorkspaceBaseDir = isPgliteUrl(config.databaseUrl)
  ? path.dirname(parsePgliteDataDir(config.databaseUrl))
  : dshRoot
    ? path.dirname(path.resolve(dshRoot))
    : undefined;

let localAgents: LocalAgentService | undefined;
try {
  localAgents = createLocalAgentService({
    database,
    hub: deviceHub,
    deviceStore,
    encryptionKey: config.keyEncryptionKey,
    // 桌面本地模式仅走本机桌面设备通道，绝不额外拉起重复的 server host。
    enableServerHost: !config.isTestRuntime && !config.desktopLocal,
    ...(defaultWorkspaceBaseDir ? { defaultWorkspaceBaseDir } : {}),
    roleForUser: async (userId) => (await actorFor(userId)).role,
    botAccessible: async (actorId, botId) =>
      agentProfileStore
        .get(await actorFor(actorId), botId)
        .then((p) => p !== null)
        .catch(() => false),
    ...(localBackend
      ? { inbox: localBackend.inbox, control: localBackend.control }
      : {}),
    deliverTurn: governedTurnRunner,
    agentOfThread: async (threadId) => {
      const rows = await database.$client.unsafe<{ agent_id: string }[]>(
        "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      return rows[0]?.agent_id ?? null;
    },
    resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
  });
  await localAgents.ensure();
  const interrupted = await localAgents.recover();
  if (interrupted)
    console.log(
      JSON.stringify({
        type: "local-agent-tasks-interrupted-by-restart",
        count: interrupted,
      }),
    );
  deviceHub.setExtension({
    onMessage: async (record, message) => {
      if (await desktopBrowserBridge.handleDeviceMessage(record, message)) {
        return;
      }
      await localAgents?.extension.onMessage?.(record, message);
    },
    onHello: (record) => localAgents?.extension.onHello?.(record),
    gate: (record, operation, args) =>
      localAgents?.extension.gate?.(record, operation, args) ?? null,
  });
} catch (error) {
  console.warn("local agents unavailable", error);
  localAgents = undefined;
  deviceHub.setExtension({
    onMessage: async (record, message) => {
      await desktopBrowserBridge.handleDeviceMessage(record, message);
    },
  });
}

const dshSubagentRunner = dshBinding
  ? createDshSubagentRunner({
      targetFor: dshBinding.targetFor,
      gateway: dshBinding.gateway,
      toolGatewayUrl: dshBinding.toolGatewayUrl,
      resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
      modelInfo: async (modelId) => {
        const [override, catalog] = await Promise.all([
          contextPolicyStore.get(modelId).catch(() => null),
          modelCatalog.list().catch(() => ({ models: [] })),
        ]);
        const entry = catalog.models.find((m) => m.id === modelId);
        return {
          ...(override?.contextWindowTokens
            ? { contextWindow: override.contextWindowTokens }
            : entry?.contextWindow
              ? { contextWindow: entry.contextWindow }
              : {}),
          ...(entry?.supportsImages !== undefined
            ? { supportsImages: entry.supportsImages }
            : {}),
        };
      },
      resolveChildTools: async ({
        ownerUserId,
        botId,
        taskId,
        parentRunId,
        childDepth,
        childAncestors,
        effectiveMaxDepth,
        allowNestedSubagents,
        parentInitiator,
        parentAllowedToolNames,
      }) => {
        // 严禁按 PERSON_INITIATOR 无条件重装工具导致提权：
        // 仅沿用经验证的父 initiator（缺省降级为最小权限 routine），并与父回合工具集合严格取交集。
        const effectiveInitiator: AuditInitiator = parentInitiator ?? {
          kind: "routine",
          id: `dsh-sub:${taskId}`,
        };
        let baseTools: readonly GrantedTool[] = [];
        if (
          parentAllowedToolNames === null ||
          parentAllowedToolNames.length > 0
        ) {
          const loaded = await restrictToolsForWorkflow(
            effectiveInitiator,
            loadToolsForActor(ownerUserId, effectiveInitiator),
          )(botId).catch(() => []);
          if (parentAllowedToolNames !== null) {
            const allowedSet = new Set(parentAllowedToolNames);
            baseTools = loaded.filter((tool) => allowedSet.has(tool.name));
          } else {
            baseTools = loaded;
          }
        }
        const inheritedBaseNames = baseTools.map((tool) => tool.name);
        if (
          !localAgents ||
          !allowNestedSubagents ||
          childDepth >= effectiveMaxDepth
        ) {
          return baseTools;
        }
        const actor = await actorFor(ownerUserId);
        const profile = await agentProfileStore
          .get(actor, botId)
          .catch(() => null);
        const nestedTools = await localAgents
          .tools({
            ownerUserId,
            botId,
            botName: profile?.name ?? null,
            threadId: `dsh-subagent-nested:${botId}`,
            parentTaskId: taskId,
            parentRunId,
            parentDepth: childDepth,
            parentAncestors: childAncestors,
            effectiveMaxDepth,
            parentInitiator: effectiveInitiator,
            parentAllowedToolNames: inheritedBaseNames,
          })
          .catch(() => []);
        return [...baseTools, ...nestedTools];
      },
    })
  : undefined;

const agentCoreService = createAgentCoreEngineService({
  database,
  store: agentCoreStore,
  ledger: coreSessionLedger,
  profiles: agentProfileStore,
  bootDefaultCore,
  desktopLocal: Boolean(config.desktopLocal),
  dshHealth: dshHealthMonitor,
  ...(localAgents ? { localAgents: localAgents.createCoreAgentsBridge() } : {}),
  auditStore: bootAuditStore,
});

if (localAgents) {
  localAgents.attachCoreContext({
    ...(dshSubagentRunner ? { dshSubagentRunner } : {}),
    getDshSubagentConfig: () => agentCoreService.getDshSubagentConfig(),
    getDshHealthPassive: (actorId) => dshHealthMonitor.inspectPassive(actorId),
    getEffectiveBotCanonicalTarget: async (actor, botId) => {
      const view = await agentCoreService.getBotCore(actor, botId);
      return agentCoreService.toCanonicalTargetId(view.effectiveTarget);
    },
    listSubagentTargetsForBot: async (actor, botId, opts) =>
      agentCoreService.listSubagentTargetsForBot(actor, botId, opts),
    getPinnedRunTarget: async (runId) => {
      const pin = await agentCoreService.getPinnedRun(runId);
      return pin?.canonicalTarget ?? null;
    },
  });
}

if (dshBinding && localAgents) {
  const activeLocalAgents = localAgents;
  dshBinding.onParentStop = async (runId) => {
    await activeLocalAgents.stopChildrenForParentRun(runId);
  };
}

const capacityCorePinner: NonNullable<
  Parameters<typeof setExecutionCapacityCorePinner>[0]
> = {
  prepareForThread: async ({ threadId, runId, ownerUserId, botId }) => {
    const actor = await actorFor(ownerUserId);
    return agentCoreService.prepareAdmissionPin({
      actor,
      botId,
      threadId,
      runId,
    });
  },
  commitInTx: (prepared, tx) => agentCoreService.commitAdmissionPin(prepared, tx),
  cancelRunPin: async (runId, tx) => {
    await tx.unsafe(
      `UPDATE chisabot_run_core_bindings
       SET state = 'cancelled', failure_code = 'core_cancelled', updated_at = now()
       WHERE run_id = $1 AND state = 'admitted'`,
      [runId],
    );
  },
};
setExecutionCapacityCorePinner(capacityCorePinner);

const agentCoreRuntimeBinding: NonNullable<
  Parameters<typeof setAgentCoreRuntime>[0]
> = {
  coreEngineService: agentCoreService,
  ...(dshBinding ? { dshBinding } : {}),
  toolBinding: runtimeToolBinding,
  ...(localAgents
    ? {
        localAgents: {
          dispatchCoreAttempt: (input) =>
            localAgents.dispatchCoreAttempt(input),
          stopAttempt: (input) => localAgents.stopAttempt(input),
          stopChildrenForParentRun: (parentRunId) =>
            localAgents.stopChildrenForParentRun(parentRunId),
          subscribeTaskEvents: (taskId, opts) =>
            localAgents.subscribeTaskEvents(taskId, opts),
        },
      }
    : {}),
  actorFor,
};
setAgentCoreRuntime(agentCoreRuntimeBinding);
/** 群聊（频道）的对话不给委派：交回结果要走频道的记录，这一版只做机器人私聊。 */
/**
 * 群聊（一个频道里不止一个机器人）的对话：不给委派、定时任务、本地 agent。
 * CB-046（DESIGN.md §68）起和一个机器人的频道聊天是唯一的聊天入口，所以只排除多机器人的频道；
 * 以前这里排除所有频道对话，频道聊天里就没有后台任务和定时任务。
 */
const isGroupChannelThread = async (threadId: string) =>
  (
    await database.$client.unsafe(
      "SELECT 1 FROM chisabot_channel_mappings m JOIN channel_agents a ON a.channel_id = m.channel_id WHERE m.thread_id = $1 GROUP BY m.channel_id HAVING count(*) > 1 LIMIT 1",
      [threadId],
    )
  ).length > 0;

/*
 * IM 接入（server/src/im，DESIGN.md §49，docs/im.md）：QQ / 微信 / 飞书 / 企业微信 / 钉钉 / Telegram 的消息
 * 交给连接选的机器人回答。回合用自己的运行器：电脑工具只在连接打开「允许使用电脑和设备」时给，单轮最长 10 分钟。
 */
const rawImTurnRunner = createTurnRunner({
  conversations: conversationClient,
  runner: routineAgentRunner,
  components: { store: componentStore, auditStore: bootAuditStore },
  checkQuota: checkTurnQuota,
  buildAgentFor,
  toolsForTurn: async (input) => {
    const connection = imConnectionOf(input.initiator);
    if (
      !connection ||
      !imService?.allowsDevices(connection) ||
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
// 全端同步：每个人每个机器人的「当前对话」存在服务器上，网页 / PC / 手机 / IM 打开同一段（bot-threads.ts，DESIGN.md §42）。
const botThreads = await createBotThreads(database, localBackend?.control);
if (config.botThreadOrphanSweepEnabled) {
  // 开机异步幂等清理 chisabot_bot_threads 孤儿指针行（CB-026；CHISABOT_BOT_THREAD_ORPHAN_SWEEP=0 关掉）。
  void botThreads
    .sweepOrphans()
    .then((swept) => {
      if (swept.total > 0)
        console.log(
          JSON.stringify({
            type: "bot-thread-orphans-swept",
            ...swept,
          }),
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
imService = createImService({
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
  resolveApproval: async (ownerUserId, threadId, decision) => {
    // RV-02：只批属于当前这段 IM 对话的待确认；对不上就不动，绝不兜底最近一条。
    if (!threadId) return null;
    const allPending = (
      await confirmations.list(ownerUserId, { limit: 20 })
    ).filter((r) => r.status === "pending");
    const target = allPending.find((r) => r.threadId === threadId);
    if (target) {
      const decided = await confirmations.decide(
        ownerUserId,
        target.id,
        decision,
      );
      return { title: decided.title, target: decided.target };
    }
    const pendingRequests = (
      await approvalService.store.list(ownerUserId).catch(() => [])
    ).filter((r) => r.status === "pending");
    const matchedAction = pendingRequests.find(
      (r) => r.action.continuation?.threadId === threadId,
    );
    if (matchedAction) {
      const handOff = matchedAction.action.policy?.behaviour === "hand_off";
      await approvalService.decide(
        ownerUserId,
        matchedAction.id,
        decision === "approve" ? (handOff ? "handled" : "allow_once") : "deny",
      );
      return {
        title: matchedAction.action.toolRef,
        target:
          typeof matchedAction.action.target === "string"
            ? matchedAction.action.target
            : null,
      };
    }
    return null;
  },
  // 审批卡发到 IM 时附上的内容摘要：卡片工具自己把给人看的说明存在 action.target.imSummary 里，
  // 这里只负责按 id 读回来；没有摘要的卡（比如别的工具）照发原来的提示。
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
const readyImService = imService;
if (!readyImService) {
  throw new Error("imService unavailable");
}

/*
 * 定时任务 / 提醒（server/src/schedules，DESIGN.md §55，docs/schedules.md）：在对话里设，到点回到那段对话；
 * IM 来的同时推回 IM。进程内每 15 秒扫一次（比较交换，不会重复触发）；CHISABOT_SCHEDULES_SWEEP=0 关掉扫描。
 */
const schedules = createSchedules(database, {
  runTurn: governedTurnRunner,
  runImTurn: imTurnRunner,
  pushToIm: (threadId, text, options) =>
    readyImService.pushToThread(threadId, text, options),
  isThreadActive: (threadId) =>
    localBackend?.control.isActive(threadId) ?? false,
  ...(localBackend
    ? {
        enqueueToThread: (input: {
          threadId: string;
          ownerUserId: string;
          message: Message;
        }) => localBackend.inbox.enqueue({ ...input, kind: "message" }),
      }
    : {}),
  // FIX-02：定时回合结束后若仍占着对话锁，放开，避免输入框一直灰、消息发不出去。
  releaseThread: async (threadId) => {
    if (!localBackend) return;
    await localBackend.control.stop({ threadId }).catch(() => undefined);
  },
  // 模块 13 M3：读资料出错要抛出去（定时任务按 BUSY_RETRY 重试），只有确实查到不在 / 已删才返回 false。
  botAvailable: async (ownerUserId, agentId) => {
    const profile = await agentProfileStore.get(
      await actorFor(ownerUserId),
      agentId,
    );
    return Boolean(profile && !profile.deletedAt);
  },
  isSuspension: (error) => error instanceof HeadlessToolSuspension,
  isPaused: (error) => error instanceof BotPausedError,
  ...(localAgents
    ? {
        runAgentInstance: async (input) => {
          if (!localAgents) throw new Error("localAgents unavailable");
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

/*
 * 任务中心（server/src/task-center，docs/research/task-center-core-handoff.md）：统一 Inbox / Outbox。
 * 巡检信息源（日历 / 邮箱 / GitHub / 文档 / 消息 / 定时任务 / Webhook）发现事项进 Inbox；
 * 执行复用 governedTurnRunner 的无头回合，跑在隐藏的 task-center:<taskId> 线程里；
 * 对外 / 敏感 / 发布类动作先进 Outbox 等人点头。CHISABOT_TASK_CENTER=0 关掉调度与扫描。
 */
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
    // The persisted decision is picked up by the existing recovery sweep and sent only to the
    // owner's explicitly configured notification target, using the same stable decision id.
  },
  localRoots: async (ownerUserId) => {
    const roots = new Set<string>();
    const raw = config.taskCenterRootsRaw;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed))
          for (const p of parsed)
            if (typeof p === "string" && p.trim()) roots.add(p.trim());
      } catch {
        for (const p of raw.split(/[;\n]/)) if (p.trim()) roots.add(p.trim());
      }
    }
    // 用户在任务中心设置里加的授权目录与 env 白名单取并集（都是「允许读」语义）。
    for (const p of await taskCenterRoots
      .list(ownerUserId)
      .catch(() => [] as string[]))
      roots.add(p);
    return [...roots];
  },
  localConversationsAvailable: config.runtime.mode === "local",
  memoryNotes,
  ...(localAgents
    ? {
        localAgentRun: createLocalAgentRun({
          database,
          localAgents,
          botNameFor: async (ownerUserId, agentId) =>
            (await agentProfileStore.get(await actorFor(ownerUserId), agentId))
              ?.name ?? null,
        }),
        listAgentInstances: (ownerUserId: string) => {
          if (!localAgents) throw new Error("localAgents unavailable");
          return localAgents.listInstances(ownerUserId);
        },
      }
    : {}),
});
const taskCenterRoots = createTaskCenterRoots(database);
// 启动 DDL 第三批（<=6 并发）：保持 taskCenterRoots 先于 taskCenter，且在各调度器启动前完成。
await runWithConcurrency(
  [
    () => imService.ensure(),
    () => schedules.ensure(),
    () => taskCenterRoots.ensure().then(() => taskCenter.ensure()),
  ],
  6,
);
personalNotificationSweep = async () => {
  await personalNotifications.sweep();
  await hostNotificationSweep();
};
if (!config.isTestRuntime && config.schedulesSweepEnabled) schedules.start();
if (!config.isTestRuntime && config.taskCenterEnabled) taskCenter.start();

const panelTaskService = createNormalPanelTaskService({
  database,
  createConversation: async (request) => {
    const channel = await channelStore.create(await actorFor(request.actorId), [
      request.botId,
    ]);
    return { channelId: channel.id, threadId: channel.threadId };
  },
  isWaiting: (error) => error instanceof HeadlessToolSuspension,
  run: async (input) => {
    const runId = input.runId;
    if (!runId) throw new Error("panelTaskService run requires runId");
    const actor = await actorFor(input.ownerUserId),
      source = await channelSourceForRun({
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
  stop: async (input) => {
    const stopped = await routineAgentRunner.stop(input);
    if (!localBackend && !stopped)
      throw new PanelError("normal_run_cancel_unconfirmed", 409);
    return stopped;
  },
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
    let transportStatus: string | undefined,
      waiting = false;
    if (threadId && task.runId) {
      const approvals = await database.$client.unsafe<{ waiting: boolean }[]>(
        `SELECT EXISTS(SELECT 1 FROM approval_requests WHERE owner_user_id=$1 AND run_id=$2
          AND action->>'botId'=$3 AND action->>'threadId'=$4
          AND action->'continuation'->>'runId'=$2 AND action->'continuation'->>'threadId'=$4
          AND status IN ('pending','approved','consumed','completed','denied')) AS waiting`,
        [task.actorId, task.runId, task.botId, threadId],
      );
      waiting = approvals[0]?.waiting === true;
    }
    if (localBackend && threadId && task.runId) {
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
        !!threadId && (await routineAgentRunner.isRunning({ threadId })),
    });
    if (!threadId) return { status };
    let replyText: string | undefined;
    try {
      const history = await conversationClient.getThreadMessages({
        threadId,
        userId: request.actorId,
      });
      const message = history.messages
        .filter((m) => m.role === "assistant" && typeof m.content === "string")
        .at(-1);
      if (message && typeof message.content === "string")
        replyText = message.content.slice(0, 16000);
    } catch {
      /* A new or interrupted run may not yet have a transcript. */
    }
    return { status, ...(replyText ? { replyText } : {}) };
  },
});
const panelOverviewCapability: PanelCapability = {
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
const panelTaskCapability: PanelCapability = {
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
      definition: panelOverviewCapability,
      read: async (ctx) => {
        const profile = await agentProfileStore.get(
          await actorFor(ctx.actorId),
          ctx.botId,
        );
        if (!profile) throw new PanelError("panel_bot_unavailable", 404);
        return { name: profile.name };
      },
    },
    createGovernedPanelTaskAdapter(panelTaskCapability, panelTaskService),
  ],
  audit: async (event) => {
    await recordAuditEvent(bootAuditStore, {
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

/**
 * The runtime, and the two things beside it a hop needs.
 *
 * `agentFor` builds the addressed Bot exactly the way a person's run builds it, and `history` reads
 * the conversation through the same client. Taken from here rather than assembled again, because a
 * Bot built by parallel wiring drifts the first time one of these arguments changes, and the drift is
 * invisible: it runs, and quietly holds different tools or a different role from the one the person
 * is talking to.
 */
/**
 * 工作流执行器（docs/workflows.md）：每一步 = 某个机器人在一个新对话里跑一个无头回合，用的就是
 * 定时任务 / 长期任务 / 面板任务那条 governedTurnRunner；步骤对话用完即删（软删除）。
 */
workflowEngineInstance = createWorkflowEngine({
  store: workflowStore,
  runTurn: governedTurnRunner,
  audit: bootAuditStore,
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
    // 管理员能列出所有人的技能；工作流只用部署的和自己的。
    return skills
      .filter(
        (skill) => skill.ownerUserId === null || skill.ownerUserId === actor.id,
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
/**
 * 实时面板：store + 工具 + 每分钟一次的刷新循环。刷新 = 同一个机器人在一个用完即删的对话里跑一个
 * 无头回合（与工作流同一条 governedTurnRunner），用 web_search / web_fetch 取数后 panel_update。
 */
// 对话里的截图缩略图按人存在服务器上，换设备也看得到（chat-shots.ts）。
const chatShots = await createChatShots(database);
saveBrowserCompanionShot = (ownerUserId, botId, id, frame) =>
  chatShots.saveScreenshot(ownerUserId, botId, id, frame);
// 聊天里的链接预览卡（link-preview/service.ts，DESIGN.md §31 / §48）：只连公网；没有 og:image 时的截图默认关闭，
// CHISABOT_LINK_PREVIEW_SHOTS=1 才由内置浏览器截（仅共享计算机部署）。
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
  // 直连数据源（docs/live-panel-sources.md）：HTTP 走保险箱的 request，{{secret:名}} 只发往它绑定的域名、
  // guardedFetch 钉死 DNS、不跟重定向、回来的正文抹掉密钥值。命令源只给管理员（tools 的 isAdmin）。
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
// 用户点「交还」：因为有人接管被推迟的面板马上重刷（control-blocks.ts onControlReleased）。
onControlReleased(
  (ownerUserId) => void livePanelService.resumeAfterHandback(ownerUserId),
);
// CHISABOT_LIVE_PANEL_SWEEP=0：不跑后台刷新循环（只给并排的预览容器用，免得它替正式实例刷新面板）。
if (config.livePanelSweepEnabled) livePanelService.start();

void workflowEngineInstance.recover().catch((error) =>
  console.error(
    JSON.stringify({
      type: "workflow-recover-failed",
      reason: String(error),
    }),
  ),
);

const actorAgentResolver = createActorAgentResolver({
  loadAgents: loadAgentsForActor,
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
  describeImageForActor: (actorId) => async (agentId, part) => {
    const vision = await chatFiles.media
      .visionFor(actorId, agentId)
      .catch(() => null);
    if (vision?.kind !== "model") return null;
    try {
      return await chatFiles.media.describeTransient(
        { bytes: Buffer.from(part.data, "base64"), mimeType: part.mediaType },
        vision.config,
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
  handoffForActor: (actorId, initiator, depth) => {
    const coordination = restrictNamedToolsForWorkflow(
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
        (initiator?.kind === "routine" && initiator.id.startsWith("schedule:"));
      const canUseNonWorkerThread =
        Boolean(threadId) && !isWorkerProp && !threadId.startsWith("worker-");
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
        coordination(botId, input),
        needsGroupCheck && threadId
          ? isGroupChannelThread(threadId).catch(() => true)
          : Promise.resolve(false),
      ]);

      // 后台任务的委派工具：只给机器人私聊里人自己的回合和交付结果的回合（工人回合、群聊不给）。
      const delegating = canDelegateCandidate && !isGroupThread;
      // 定时任务（DESIGN.md §55）：人自己的回合、IM 回合、定时任务到点的回合、后台结果交回的回合；
      // 后台任务本身、面板刷新、群聊不给。工具要知道「这段对话」，所以从这里给（这里有 threadId）。
      const scheduling = canScheduleCandidate && !isGroupThread;
      const isPersonPrimaryTurn =
        isPersonPrimaryCandidate && (!threadId || !isGroupThread);
      if (isPersonPrimaryTurn && threadId && !isDeliveryProp) {
        deviceHub.advanceDirectionEpoch(actorId, threadId);
      }

      const companionProps = extractBrowserCompanionProps(input.forwardedProps);
      const imUntrustedForCompanion =
        Boolean(imOf) && imUntrustedScopeStore.getStore() === true;
      const allowCompanionRouting =
        !isWorkerProp &&
        !imUntrustedForCompanion &&
        (!imOf || Boolean(imService?.allowsDevices(imOf))) &&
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
      ) => restrictNamedToolsForWorkflow(initiator, async () => [...(await fn())]);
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
                  schedules.tools({
                    owner: actorId,
                    agentId: botId,
                    threadId,
                    imConnectionId: imOf,
                    firing,
                  }),
                )()
              : emptyTools(),
          // 本地 agent 与可配置子代理提供方（docs/local-agents.md）：人自己的回合、IM、定时巡检和交付回合可用。
          () =>
            localAgents && (delegating || scheduling)
              ? wrapTools(async () => {
                  const owner = await getAgentOwner();
                  if (typeof owner === "string" && owner !== actorId) return [];
                  const effectiveInitiator = initiator ?? PERSON_INITIATOR;
                  const parentBaseTools = await restrictToolsForWorkflow(
                    effectiveInitiator,
                    loadToolsForActor(actorId, effectiveInitiator),
                  )(botId).catch(() => []);
                  return localAgents.tools({
                    ownerUserId: actorId,
                    botId,
                    botName: await getBotName(),
                    threadId,
                    parentRunId: input.runId,
                    parentDepth: depth ?? 0,
                    parentInitiator: effectiveInitiator,
                    parentAllowedToolNames: parentBaseTools.map(
                      (tool) => tool.name,
                    ),
                  });
                })().catch(() => [])
              : emptyTools(),
          // 长对话取回（agents/history-recover.ts）：预算裁掉 / 摘要代替的内容按 id 取回原文。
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
          // 浏览器伴侣扩展双模路由：扩展侧栏附着优先，跨端显式点名且开启 allowRemoteDispatch 也可调度本机 Chrome。
          () =>
            allowCompanionRouting
              ? wrapTools(async () => {
                  const owner = await getAgentOwner();
                  if (typeof owner === "string" && owner !== actorId) return [];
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
                      if (typeof msg.content === "string" && msg.content.trim()) {
                        return msg.content.trim();
                      }
                      if (Array.isArray(msg.content)) {
                        const joined = msg.content
                          .map((p) =>
                            p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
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
                  panels.authoring.tools({ actorId, botId }, validSessionId),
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

const conversationRuntime = mountConversationRuntime(
  config,
  actorAgentResolver,
  identifyUser,
  identifyActor,
  {
    onRunBusy: (input) => {
      void channelStore.signalBusy(input.threadId, input.busy).catch(() => {});
    },
    localBackend,
    checkQuota: ({ id }) => checkTurnQuota(id),
  },
);

const responsibilityQueue = createWorkQueue(database);
const responsibilityEngine: ResponsibilityEngine = createResponsibilityEngine({
  store: responsibilityStore,
  queue: responsibilityQueue,
  runTurn: async (context) => {
    const initiator: AuditInitiator = {
      kind: "responsibility",
      id: context.responsibilityId,
    };
    const tools = responsibilityTools({
      store: responsibilityStore,
      engine: responsibilityEngine,
      ownerUserId: context.ownerUserId,
      agentId: context.agentId,
      channelId: context.channelId,
      responsibilityRunId: context.runId,
    });
    const runner = createTurnRunner({
      conversations: conversationClient,
      runner: routineAgentRunner,
      components: { store: componentStore, auditStore: bootAuditStore },
      checkQuota: checkTurnQuota,
      buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
      toolsForTurn: async () => {
        const actor = await actorFor(context.ownerUserId);
        // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
        const computer =
          hasConfiguredComputer() &&
          canUseComputer(
            await agentProfileStore
              .get(actor, context.agentId)
              .catch(() => null),
            actor,
          )
            ? createHeadlessComputerTools({
                gateway: computerGateway,
                botId: context.agentId,
                actor: { id: actor.id, userId: actor.id, initiator },
                auditStore: bootAuditStore,
                ...(signInService ? { signIn: signInService } : {}),
              })
            : [];
        return [
          ...computer,
          ...tools.map((tool) => ({
            definition: {
              name: tool.name,
              description: tool.description,
              parameters: z.toJSONSchema(tool.parameters),
            },
            ...(tool.effect ? { effect: tool.effect } : {}),
            execute: (args: unknown) => tool.execute(args),
          })),
        ];
      },
    });
    const saved = context.continuation;
    const snapshot = saved
      ? parseApprovalContinuation(saved.waiting.continuation)
      : undefined;
    const toolResult = saved ? parseApprovalResult(saved.response) : undefined;
    return runner({
      ownerUserId: context.ownerUserId,
      routineId: context.responsibilityId,
      agentId: context.agentId,
      threadId: context.threadId,
      initiator,
      signal: context.signal,
      ...(snapshot && toolResult
        ? {
            continuation: {
              snapshot,
              result: toolResult,
              messageId: `responsibility-result:${context.runId}:${snapshot.toolCallId}`,
            },
          }
        : {}),
      instruction: buildResponsibilityTurn({
        instruction: context.instruction,
        successCriteria: context.successCriteria,
        progress: context.progress,
        trigger: context.event,
        eventData: markUntrusted(
          JSON.stringify(context.event.payload),
          `${context.event.source} event`,
        ),
        responsibilityId: context.responsibilityId,
      }),
    });
  },
  onReply: async (context, text) => {
    await channelStore.recordActivity(
      await actorFor(context.ownerUserId),
      context.channelId,
      { text, agentId: context.agentId, at: new Date() },
      { id: `responsibility:${context.runId}` },
    );
    await deliveryNotifications(
      {
        ownerUserId: context.ownerUserId,
        channelId: context.channelId,
        agentId: context.agentId,
        threadId: context.threadId,
      },
      { id: `responsibility:${context.runId}`, kind: "reply", text },
    );
  },
});
/**
 * A turn for a responsibility that is not one of the engine's own firings: a person answering the
 * question its run asked. Same tools, same initiator and the same run to report progress against,
 * so the Bot can carry on with the goal instead of being unable to record it.
 */
const responsibilityAnswerTurn = ({
  responsibility,
  responsibilityRunId,
}: {
  responsibility: Responsibility;
  responsibilityRunId: string | undefined;
}) => {
  const initiator: AuditInitiator = {
    kind: "responsibility",
    id: responsibility.id,
  };
  const tools = responsibilityTools({
    store: responsibilityStore,
    engine: responsibilityEngine,
    ownerUserId: responsibility.ownerUserId,
    agentId: responsibility.agentId,
    channelId: responsibility.channelId,
    ...(responsibilityRunId ? { responsibilityRunId } : {}),
  });
  return createTurnRunner({
    conversations: conversationClient,
    runner: routineAgentRunner,
    components: { store: componentStore, auditStore: bootAuditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
    toolsForTurn: async () => [
      ...(await approvalComputerTools(
        responsibility.ownerUserId,
        responsibility.agentId,
        initiator,
      )),
      ...tools.map((tool) => ({
        definition: {
          name: tool.name,
          description: tool.description,
          parameters: z.toJSONSchema(tool.parameters),
        },
        execute: (args: unknown) => tool.execute(args),
      })),
    ],
  });
};
const responsibilitySweep = repeatAfterEach(async () => {
  try {
    const report = await responsibilityEngine.dispatch({
      owner: workOwner("responsibility"),
      limit: 1,
    });
    if (
      report.succeeded.length ||
      report.failed.length ||
      report.waiting.length
    )
      console.info(
        JSON.stringify({ type: "responsibility-dispatch", ...report }),
      );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "responsibility-dispatch-error",
        error: reasonWithoutStatement(error).slice(0, 300),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}, 2_000);

const approvalQueue = createWorkQueue(database);
const approvalOwner = workOwner("approval");
const approvalComputerTools = async (
  ownerUserId: string,
  agentId: string,
  initiator: AuditInitiator,
) => {
  const actor = await actorFor(ownerUserId);
  const profile = await agentProfileStore.get(actor, agentId);
  if (!profile)
    throw new ApprovalRefusedError("That Bot is no longer available to you.");
  // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
  return hasConfiguredComputer() && canUseComputer(profile, actor)
    ? createHeadlessComputerTools({
        gateway: computerGateway,
        botId: agentId,
        actor: { id: actor.id, userId: actor.id, initiator },
        auditStore: bootAuditStore,
        ...(signInService ? { signIn: signInService } : {}),
      })
    : [];
};
const executeApprovedAction = createApprovedActionExecutor({
  sourceFor: sourceForCoordinationRun,
  gate: approvalService.gate,
  computerTools: approvalComputerTools,
  callTool: (input) => pluginStore.callTool(input),
  credentialActorFor: async (actorId) => actorId,
  coordinationCall: (input) => coordination.call(input),
  readRun: (value) => readApprovedRunAssertion(value, config.keyEncryptionKey),
  answer: vendorAnswer,
  privateShareToolRef: PRIVATE_SHARE_TOOL_REF,
  refusalMarker: REFUSAL_MARKER,
  personInitiator: PERSON_INITIATOR,
});
const approvalTurnRunner = createTurnRunner({
  conversations: conversationClient,
  runner: routineAgentRunner,
  components: { store: componentStore, auditStore: bootAuditStore },
  checkQuota: checkTurnQuota,
  buildAgentFor,
  toolsForTurn: async ({ ownerUserId, agentId, initiator }) =>
    approvalComputerTools(ownerUserId, agentId, initiator),
});
const approvalContinuationRunner: typeof approvalTurnRunner = (input) =>
  panelTaskService.runContinuation(input, approvalTurnRunner);
const resumeConfirmation = localBackend
  ? createConfirmationResumer({
      database,
      backend: localBackend,
      confirmations,
      buildAgentFor: async (input) => {
        const agent = await buildAgentFor(input);
        return isCoreRoutedAgent(agent)
          ? agent.createDshAgentForConfirmation()
          : agent;
      },
      runTurn: approvalContinuationRunner,
      refreshRunAssertion: (signed, ownerUserId, agentId) =>
        refreshApprovedHandoffRun(
          signed,
          ownerUserId,
          agentId,
          config.keyEncryptionKey,
        ),
    })
  : undefined;
const confirmationOwner = workOwner("conversation-confirmation");
const confirmationSweep = repeatAfterEach(async () => {
  if (await conversationAdmissionClosedAsync()) return;
  if (!resumeConfirmation) return;
  const [item] = await approvalQueue.claim({
    kind: "conversation.confirmation-response",
    owner: confirmationOwner,
    leaseMs: 15 * 60_000,
    limit: 1,
  });
  if (!item) return;
  await dispatchContinuationWork(
    database,
    approvalQueue,
    item,
    confirmationOwner,
    async (onAdmitted) => {
      const payload = z
        .object({
          ownerUserId: z.string().min(1),
          requestId: z.string().min(1),
        })
        .parse(item.payload);
      await resumeConfirmation(
        payload.ownerUserId,
        payload.requestId,
        onAdmitted,
      );
    },
  );
}, 1000);
const interactionOwner = workOwner("conversation-interaction");
const interactionSweep = repeatAfterEach(async () => {
  if (await conversationAdmissionClosedAsync()) return;
  const [item] = await approvalQueue.claim({
    kind: "conversation.interaction-response",
    owner: interactionOwner,
    leaseMs: 15 * 60_000,
    limit: 1,
  });
  if (!item) return;
  await dispatchContinuationWork(
    database,
    approvalQueue,
    item,
    interactionOwner,
    (onAdmitted) =>
      conversationInteractions.resume(
        item.key,
        approvalContinuationRunner,
        onAdmitted,
      ),
  );
}, 1000);
const approvalSweep = repeatAfterEach(async () => {
  if (await conversationAdmissionClosedAsync()) return;
  try {
    const [item] = await approvalQueue.claim({
      kind: "approval.resume",
      owner: approvalOwner,
      leaseMs: 15 * 60_000,
      limit: 1,
    });
    if (!item) return;
    // Set once the item is understood, so its last failed try can still tell the Bot.
    let abandon: ((reason: string) => Promise<void>) | undefined;
    try {
      const input = z
        .object({
          ownerUserId: z.string().min(1),
          approvalId: z.string().min(1),
        })
        .parse(item.payload);
      const dshJournal = dshBinding?.journal;
      const resumeDependencies: ApprovalResumeDependencies = {
        refusal: async (action) =>
          dshJournal
            ? dshJournal.continuationRefusal(action.threadId, action.runId)
            : null,
        validate: async (action) => {
          const refusal = dshJournal
            ? await dshJournal.continuationRefusal(
                action.threadId,
                action.runId,
              )
            : null;
          if (refusal) throw new ApprovalRefusedError(refusal);
          return approvalService.validateReentry(action, () =>
            executeApprovedAction(action),
          );
        },
        execute: async (action) => {
          const refusal = dshJournal
            ? await dshJournal.continuationRefusal(
                action.threadId,
                action.runId,
              )
            : null;
          if (refusal) throw new ApprovalRefusedError(refusal);
          return executeApprovedAction(action);
        },
        continue: async ({
          continuation: snapshot,
          result,
          messageId,
          approvalId,
        }) => {
          if (dshJournal) {
            await database.$client.unsafe(
              `UPDATE chisabot_tool_operations SET status='completed',result=$2::text::jsonb,updated_at=now()
              WHERE owner_user_id=$1 AND status='waiting_approval' AND (session_id||':'||turn_number||':'||step_number||':'||call_id)=$3`,
              [input.ownerUserId, JSON.stringify(result), snapshot.toolCallId],
            );
            if (
              await dshJournal.continuationRefusal(
                snapshot.threadId,
                snapshot.runId,
              )
            )
              return;
          }
          const [waitingRun] = await database
            .select({ id: responsibilityRuns.id })
            .from(responsibilityRuns)
            .where(
              and(
                eq(responsibilityRuns.status, "waiting"),
                sql`${responsibilityRuns.waiting}->>'approvalId' = ${approvalId}`,
              ),
            )
            .limit(1);
          if (waitingRun) {
            await responsibilityStore.resumeWaiting(
              input.ownerUserId,
              waitingRun.id,
              result,
            );
            return;
          }
          const request = await approvalService.store.get(
            input.ownerUserId,
            approvalId,
          );
          // A group turn's approval also writes the resumed reply into the shared transcript.
          const outcome = await groupConversations.continueWaiting(
            approvalId,
            () =>
              approvalContinuationRunner({
                ownerUserId: input.ownerUserId,
                routineId: "approval",
                agentId: request.action.botId,
                threadId: snapshot.threadId,
                instruction: "",
                initiator: snapshot.initiator ?? PERSON_INITIATOR,
                continuation: { snapshot, result, messageId },
              }),
          );
          const [source] = await database
            .select({ channelId: chisabotChannelMappings.channelId })
            .from(chisabotChannelMappings)
            .where(
              and(
                eq(chisabotChannelMappings.userId, input.ownerUserId),
                eq(chisabotChannelMappings.threadId, snapshot.threadId),
              ),
            )
            .limit(1);
          if (source && outcome.replyText)
            await channelStore.recordActivity(
              await actorFor(input.ownerUserId),
              source.channelId,
              {
                text: outcome.replyText,
                agentId: request.action.botId,
                at: new Date(),
              },
              { id: messageId },
            );
          // A decision made in Slack, SMS or the phone gets its result back there too.
          if (source && outcome.replyText)
            await deliveryNotifications(
              {
                ownerUserId: input.ownerUserId,
                channelId: source.channelId,
                agentId: request.action.botId,
                threadId: snapshot.threadId,
              },
              { id: messageId, text: outcome.replyText, kind: "reply" },
            );
          if (outcome.replyText?.trim()) {
            void imService
              ?.pushToThread(snapshot.threadId, outcome.replyText.trim(), {
                privateOnly: true,
                deliveryId: `approval:${approvalId}`,
              })
              .catch(() => {});
          }
        },
      };
      abandon = (reason) =>
        approvalService.abandon(
          input.ownerUserId,
          input.approvalId,
          reason,
          resumeDependencies,
        );
      await approvalService.resume(
        input.ownerUserId,
        input.approvalId,
        resumeDependencies,
      );
      if (
        !(await approvalQueue.finish({
          kind: item.kind,
          key: item.key,
          owner: approvalOwner,
        }))
      )
        throw new Error("The approval work lease was lost before completion.");
    } catch (error) {
      const reason = reasonWithoutStatement(error);
      // The queue will not hand this item out again, so the conversation hears now or never.
      if (abandon && item.attempts >= DEFAULT_MAX_ATTEMPTS) {
        try {
          await abandon(reason);
          await approvalQueue.finish({
            kind: item.kind,
            key: item.key,
            owner: approvalOwner,
          });
          return;
        } catch (failure) {
          console.error(
            JSON.stringify({
              type: "approval-abandon-error",
              error:
                failure instanceof Error ? failure.message : String(failure),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }
      await approvalQueue.release({
        kind: item.kind,
        key: item.key,
        owner: approvalOwner,
        delayMs: 10_000,
        reason,
      });
      throw error;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "approval-resume-error",
        error: reasonWithoutStatement(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}, 2_000);
const deliveryStore = createDeliveryStore(database);

/*
 * Follow-ups a Bot scheduled for itself: one headless turn each, through the same turn runner as a
 * routine, into the person's conversation with that Bot. See agents/wake-up.ts.
 */
const wakeUpQueue = createWorkQueue(database);
const wakeUpRunner = createWakeUpRunner({
  queue: wakeUpQueue,
  store: wakeUpStore,
  owner: workOwner("wake-up"),
  actorFor,
  channels: channelStore,
  runTurn: createTurnRunner({
    conversations: conversationClient,
    runner: routineAgentRunner,
    components: { store: componentStore, auditStore: bootAuditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async ({ ownerUserId, agentId, initiator }) => {
      if (!hasConfiguredComputer()) return [];
      const actor = await actorFor(ownerUserId);
      const profile = await agentProfileStore.get(actor, agentId);
      if (!profile) throw new Error("That Bot is not available to this owner.");
      // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
      if (!canUseComputer(profile, actor)) return [];
      return createHeadlessComputerTools({
        gateway: computerGateway,
        botId: agentId,
        actor: { id: actor.id, userId: actor.id, initiator },
        auditStore: bootAuditStore,
        ...(signInService ? { signIn: signInService } : {}),
      });
    },
  }),
  notify: (scope, input) => deliveryNotifications(scope, input),
});
const wakeUpSweep = repeatAfterEach(async () => {
  try {
    const report = await wakeUpRunner.sweep();
    if (report.ran.length || report.skipped.length)
      console.info(JSON.stringify({ type: "bot-follow-up", ...report }));
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "bot-follow-up-error",
        error: reasonWithoutStatement(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}, 5_000);
const wakeUpReaper = repeatAfterEach(async () => {
  await wakeUpRunner.reap().catch(() => 0);
}, 60 * 60_000);

const personResponseOwner = workOwner("person-response");
/**
 * Conversations with several Bots. Each Bot turn is an ordinary headless AG-UI turn into that Bot's
 * own group thread, built exactly as a routine's is, so governance, learning and the computer tools
 * apply unchanged; Bots answering each other reuse the handoff desk's grant and caps.
 */
const groupConversations = createGroupConversations({
  store: createGroupStore(database, () => threadIdentity.mint()),
  queue: createWorkQueue(database),
  owner: workOwner("group"),
  checkQuota: checkTurnQuota,
  roster: async (ownerUserId, channelId) => {
    const actor = await actorFor(ownerUserId);
    const channel = await channelStore.get(actor, channelId);
    if (!channel || channel.agentIds.length < 2) return null;
    const bots: { id: string; name: string }[] = [];
    for (const agentId of channel.agentIds) {
      const profile = await agentProfileStore.get(actor, agentId);
      if (profile) bots.push({ id: agentId, name: profile.name });
    }
    return bots;
  },
  runTurn: createTurnRunner({
    conversations: conversationClient,
    runner: routineAgentRunner,
    components: { store: componentStore, auditStore: bootAuditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async ({ ownerUserId, agentId, initiator }) => {
      if (!hasConfiguredComputer()) return [];
      const actor = await actorFor(ownerUserId);
      const profile = await agentProfileStore.get(actor, agentId);
      if (!profile) throw new Error("That Bot is not available to this owner.");
      // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
      if (!canUseComputer(profile, actor)) return [];
      return createHeadlessComputerTools({
        gateway: computerGateway,
        botId: agentId,
        actor: { id: actor.id, userId: actor.id, initiator },
        auditStore: bootAuditStore,
        ...(signInService ? { signIn: signInService } : {}),
      });
    },
  }),
  caps: config.handoff,
  // The handoff desk's own grant check, read per hop and failing closed.
  mayAddress: async (fromBotId, toBotId) =>
    (
      await pluginStore.botsReachableFrom(fromBotId).catch(() => [] as string[])
    ).includes(toBotId),
  auditStore: bootAuditStore,
  activity: async (turn, agentId, text, sourceId) =>
    channelStore.recordActivity(
      await actorFor(turn.ownerUserId),
      turn.channelId,
      { text, agentId, at: new Date() },
      { id: sourceId },
    ),
  busy: async (turn, busy) =>
    channelStore.signalChannelBusy(
      await actorFor(turn.ownerUserId),
      turn.channelId,
      busy,
    ),
  createChannel: async (ownerUserId, agentIds) =>
    channelStore.create(await actorFor(ownerUserId), agentIds),
  // The owner says whether a Bot's words may reach the other people in a group.
  privateShare: createPrivateShareCheck({ approvals: approvalService.store }),
});
const groupSweep = repeatAfterEach(async () => {
  try {
    while (await groupConversations.sweep()) {}
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "group-sweep-error",
        error: reasonWithoutStatement(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}, 1_000);

const sideThreadTurnRunner = createTurnRunner({
  conversations: conversationClient,
  runner: routineAgentRunner,
  components: { store: componentStore, auditStore: bootAuditStore },
  checkQuota: checkTurnQuota,
  buildAgentFor,
  toolsForTurn: async () => [],
});
const sideThreads = createSideThreadStore(database, {
  runTurn: sideThreadTurnRunner,
});
const steerParentFromSideThread = async (input: {
  ownerUserId: string;
  parentThreadId: string;
  id: string;
  text: string;
}) => {
  await conversationClient.getThread({
    threadId: input.parentThreadId,
    userId: input.ownerUserId,
  });
  const message = {
    id: input.id,
    role: "user" as const,
    content: input.text,
  };
  await localBackend.inbox.enqueue({
    threadId: input.parentThreadId,
    ownerUserId: input.ownerUserId,
    message,
    deliveryMode: "steer",
  });
  if (
    localBackend.control.isActive(input.parentThreadId) &&
    localBackend.control.steerActive
  ) {
    const steered = await localBackend.control.steerActive(
      input.parentThreadId,
      message,
    );
    return { ok: true, steered: true, steerAction: steered.action };
  }
  return { ok: true, steered: false };
};

const personResponseSweep = repeatAfterEach(async () => {
  try {
    const [item] = await approvalQueue.claim({
      kind: "person.response",
      owner: personResponseOwner,
      leaseMs: 10 * 60_000,
      limit: 1,
      maxAttempts: 1,
    });
    if (!item) return;
    try {
      const payload = z
        .object({
          ownerUserId: z.string().min(1),
          // The saved question, initiator included, so the answer resumes the turn that asked.
          question: personQuestionSchema,
          response: z.string().min(1).max(6000),
        })
        .parse(item.payload);
      if (payload.ownerUserId !== payload.question.actorId)
        throw new ApprovalRefusedError(
          "The saved question owner does not match.",
        );
      await authoriseQuestion(payload.question);
      const outcome = await resumePersonQuestion({
        ownerUserId: payload.ownerUserId,
        question: payload.question,
        response: payload.response,
        messageId: `person-response:${item.key}`,
        runTurn: approvalContinuationRunner,
        responsibilities: responsibilityStore,
        responsibilityTurn: responsibilityAnswerTurn,
      });
      const source = await sourceForCoordinationRun({
        ...payload.question,
        botId: questionConversationBot(payload.question),
        depth: 0,
      });
      if (source && outcome.replyText)
        await channelStore.recordActivity(
          await actorFor(payload.ownerUserId),
          source.channelId,
          {
            text: outcome.replyText,
            agentId: questionConversationBot(payload.question),
            at: new Date(),
          },
          { id: `person-response:${item.key}` },
        );
      if (source && outcome.replyText)
        await deliveryNotifications(
          {
            ownerUserId: payload.ownerUserId,
            channelId: source.channelId,
            agentId: questionConversationBot(payload.question),
            threadId: payload.question.threadId,
          },
          {
            id: `person-response:${item.key}`,
            text: outcome.replyText,
            kind: "reply",
          },
        );
      if (
        !(await approvalQueue.finish({
          kind: item.kind,
          key: item.key,
          owner: personResponseOwner,
        }))
      )
        throw new Error(
          "The question response lease was lost before completion.",
        );
    } catch (error) {
      await approvalQueue.release({
        kind: item.kind,
        key: item.key,
        owner: personResponseOwner,
        delayMs: 0,
        reason: reasonWithoutStatement(error),
      });
      throw error;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "person-response-error",
        error: reasonWithoutStatement(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}, 2_000);

/**
 * Delivering hops, on every replica.
 *
 * A loop rather than a schedule, because a hop is somebody waiting for an answer rather than
 * housekeeping: the culler's minute-granularity CronJob would be an unexplainable pause in a
 * conversation. Every replica sweeps, and the queue decides which of them gets which hop, so adding a
 * replica adds delivery capacity rather than contention.
 *
 * Only where the capability is switched on. A deployment with a depth cap of zero never has a hop to
 * deliver, and a loop polling for work that cannot exist is a query a second for nothing.
 */
/*
 * Both zeros switch the capability off, so both have to stop the loop.
 *
 * Gated on the depth alone, a deployment that set the fan-out cap to zero still swept every two
 * seconds for hops that can never be offered: roughly forty thousand claim transactions per replica
 * per day, for a feature it had turned off.
 */
/**
 * The queue's own wake-up, when handing work between Bots is switched on at all.
 *
 * Held at module scope so the shutdown below can give its connection back. Undefined on a
 * deployment with the capability off, which is a deployment that never started one.
 */
let workOfferedListener: WorkOfferedListener | undefined;
let handoffSweep: { stop: () => void } | undefined;

if (config.handoff.maxDepth > 0 && config.handoff.maxPerRun > 0) {
  const runner = createHandoffRunner({
    queue: createWorkQueue(database),
    owner: workOwner("handoff"),
    executions: createHandoffExecutions(
      database,
      () => threadIdentity.mint(),
      (value) =>
        readRunAssertion(value, config.keyEncryptionKey, Date.now(), {
          ignoreExpiry: true,
        }),
    ),
    auditStore: bootAuditStore,
    /*
     * The signed statement of the run the addressed Bot is about to start, carrying how deep the
     * chain has gone. Minted here, where the key lives, and one deeper than the run that asked.
     */
    sign: (work, claim) =>
      signHandoffDeliveryRun(work, config.keyEncryptionKey, undefined, claim),
    delivery: createHandoffDelivery({
      /*
       * Built as the person, WITH THEIR ROLE. The desk resolved it to decide the hop was allowed; a
       * delivery that then rebuilt them as an ordinary user could not find the Bot the desk had just
       * agreed to, and the person was told it never answered.
       */
      agentFor: async ({ actorId, botId, fromBotId, initiator, depth }) => {
        const actor = await actorFor(actorId).catch(() => null);
        if (!actor) {
          throw new Error(
            "who this is for could not be confirmed, so the Bot was not run",
          );
        }
        return conversationRuntime.agentFor({
          actor,
          botId,
          initiator: initiator ?? { kind: "handoff", id: fromBotId },
          depth,
        });
      },
      history: conversationRuntime.history,
      lock: conversationRuntime.threadLock,
      /*
       * A scratch thread of the addressed Bot's own, one per hop.
       *
       * An Intelligence thread has exactly one agent, so a second Bot cannot answer inside the first
       * Bot's conversation however it asks. Its turn runs here instead, unmapped to any channel, and
       * what it said comes back to the conversation that asked through the relay — in the asking
       * Bot's voice, which is the only voice that thread admits. Minted with the deployment's own
       * identity, like every thread this deployment starts.
       */
      mintThreadId: () => threadIdentity.mint(),
      /*
       * The roster, told that a relayed answer landed. The delivery knows only the thread it ran
       * in; this resolves which channel shows that thread — a scratch thread maps to nothing and
       * announces nowhere, which is the point of a scratch thread.
       */
      announce: async (input) => {
        const [mapped] = await database
          .select({ channelId: chisabotChannelMappings.channelId })
          .from(chisabotChannelMappings)
          .where(eq(chisabotChannelMappings.threadId, input.threadId))
          .limit(1);
        // A Bot's group thread maps to no channel; its answer goes to the shared transcript.
        if (!mapped) {
          await groupConversations.announceHandoff(input);
          return;
        }
        const actor = await actorFor(input.actorId).catch(() => null);
        if (!actor) return;
        await channelStore.recordActivity(actor, mapped.channelId, {
          text: input.text,
          agentId: input.agentId,
          at: new Date(),
        });
      },
      // The asking conversation shown as working while a hop runs in it. Keyed by thread, resolved
      // to its channel by the store; a scratch thread maps to none and signals nowhere.
      setBusy: (input) => channelStore.signalBusy(input.threadId, input.busy),
      newRunId: () => randomUUID(),
      // The same address and the same token the runtime uses. Assembling either from configuration
      // produced a runner every join was refused for, because the thread's active run is a lock the
      // platform issues rather than something an API key can claim.
      runner: conversationRuntime.runner as never,
    }),
  });

  const sweep = async () => {
    try {
      const report = await runner.sweep();
      if (report.delivered.length > 0 || report.skipped.length > 0) {
        console.info(JSON.stringify({ type: "bot-handoff", ...report }));
      }
    } catch (error) {
      // A sweep that failed must not take the loop with it: the next one may find the database back.
      console.warn(
        "[handoff] a sweep could not run:",
        reasonWithoutStatement(error),
      );
    }
  };

  /*
   * ONE SWEEP AT A TIME ON THIS REPLICA, from both callers below. A sweep poked while one is
   * running is remembered rather than started, and runs once the current one ends — a wake-up
   * that arrived mid-sweep may be for a hop the running sweep's claim already missed.
   */
  let sweeping = false;
  let sweepAgain = false;
  const kick = async () => {
    if (sweeping) {
      sweepAgain = true;
      return;
    }
    sweeping = true;
    try {
      do {
        sweepAgain = false;
        await sweep();
      } while (sweepAgain);
    } finally {
      sweeping = false;
    }
  };

  /*
   * Woken by the queue itself, from any replica: a person is waiting through every hop, and the
   * poll below would spend up to two seconds per leg doing nothing. The poll stays as the
   * backstop — a notification is a latency optimisation, and one lost in transit costs one
   * interval, never the work. See repeatAfterEach for why an interval must not be used: an
   * interval would start another sweep every two seconds while a five-minute delivery runs, each
   * claiming a different batch, and this replica's concurrent agent runs would grow with the
   * backlog rather than stopping at the limit it was asked for.
   */
  workOfferedListener = await startWorkOfferedListener(
    config.databaseUrl,
    (kind) => {
      if (kind === HANDOFF_KIND) void kick();
    },
    notificationDriver ? { notificationDriver } : {},
  );
  handoffSweep = repeatAfterEach(kick, 2_000);
}

/*
 * And dropping the hops that are over, whether or not the capability is switched on.
 *
 * OUTSIDE THE GATE ABOVE, deliberately. A deployment that switches handing work off still has
 * whatever it made while it was on, and rows that stop being reaped are rows that stay at the head
 * of the queue: switched back on a month later, the first thing that happens is a month-old question
 * being delivered to somebody who has long since stopped waiting. Reaping is housekeeping about the
 * past rather than part of the feature.
 *
 * Every replica reaps; the statement is a delete by age, so two doing it is the same as one doing it.
 * Its own loop rather than a phase of the sweep, so an hour of failing to reap never delays an answer.
 */
const reaper = createHandoffRunner({
  queue: createWorkQueue(database),
  owner: workOwner("reaper"),
  sign: () => "",
  auditStore: bootAuditStore,
  // Never called: `reap` deletes rows by age and claims nothing.
  delivery: {
    deliver: async () => {
      throw new Error("the reaper does not deliver hops");
    },
  },
});
const handoffReapSweep = repeatAfterEach(
  async () => {
    try {
      const purged = await reaper.reap();
      if (purged > 0) {
        console.info(JSON.stringify({ type: "bot-handoff-reaped", purged }));
      }
    } catch (error) {
      console.warn(
        "[handoff] hops that are over could not be dropped:",
        reasonWithoutStatement(error),
      );
    }
  },
  60 * 60 * 1_000,
);

/*
 * Naming conversations, in the API process rather than `worker/`, which the single-image container
 * does not run. Its own loop, so a slow model never delays a hop.
 */
const channelSummaries = {
  database,
  queue: createWorkQueue(database),
  transcript: conversationClient,
  title: createChannelTitler({
    model: runtimeModel.defaultModel,
    resolveApiKey: resolveRuntimeModelApiKey,
    resolveConnection: scenarioConnectionResolver(
      "title",
      resolveRuntimeConnection,
      scenarioRouting,
      logScenarioRouteEvent,
    ),
  }),
  owner: workOwner("summariser"),
};
const channelSummarySweep = repeatAfterEach(async () => {
  try {
    await offerChannelsAwaitingSummary(channelSummaries);
    const report = await summariseClaimedChannels(channelSummaries);
    if (report.written.length > 0) {
      console.info(
        JSON.stringify({ type: "channel-summaries", written: report.written }),
      );
    }
    // Same pass: one statement, deletes by age, and two replicas running it changes nothing.
    await forgetSettledSummaries(channelSummaries);
  } catch (error) {
    // Never fatal, and never loud enough to drown the log: a deployment with no model configured
    // reaches this on every pass, and it has not gone wrong, it simply has no titles.
    console.warn(
      "[channels] conversations could not be named:",
      reasonWithoutStatement(error),
    );
  }
}, 10_000);

// Bot computers refuse egress until a policy arrives; ChisaBot has no network policy screen, so every
// running computer is kept on "allow all" (the upstream default with no organization row).
startEgressPolicyPush({
  ...(computerProvider ? { provider: computerProvider } : {}),
  token: resolveComputerToken,
});

const demonstrationStore = createDemonstrationStore();

const pushService = createPushService({
  store: deliveryStore,
  encryptionKey: config.keyEncryptionKey,
});
const replyNotifier = createReplyNotifier({
  foregroundRegistry,
  getFrequency: async (userId) =>
    (await userPreferencesStore.read(userId)).notificationFrequency,
  resolveAgentName: async (_userId, agentId) =>
    (await agentProfileStore.record?.(agentId))?.name ?? null,
  pushService,
  onInAppNotification: (userId, event) => {
    channelEvents.deliverNotification?.(userId, event);
  },
});
replyNotifierRef = replyNotifier;
// 启动基线：将已有频道最近一条 Bot 消息写入去重基线，防止重启或重连时重发旧回复。
try {
  const baselineRows = await database
    .select({
      userId: channelMemberships.userId,
      channelId: channels.id,
      agentId: channels.lastMessageAgentId,
      lastMessageAt: channels.lastMessageAt,
    })
    .from(channels)
    .innerJoin(
      channelMemberships,
      eq(channelMemberships.channelId, channels.id),
    )
    .where(
      and(
        isNull(channels.deletedAt),
        sql`${channels.lastMessageAgentId} is not null`,
        sql`${channels.lastMessageAt} is not null`,
      ),
    )
    .limit(2000);
  await replyNotifier.seedBaseline(
    baselineRows.flatMap((row) =>
      row.agentId && row.lastMessageAt
        ? [
            {
              userId: row.userId,
              agentId: row.agentId,
              messageId: `${row.channelId}:${row.lastMessageAt.toISOString()}`,
            },
          ]
        : [],
    ),
  );
} catch {
  await replyNotifier.seedBaseline([]);
}

const quickIntents = createQuickIntents({
  agentProfileStore,
  channelStore,
  getMainBotId: async (userId) =>
    (await userPreferencesStore.read(userId)).mainBotId,
  dispatchTurn: async ({
    actor,
    agent,
    channelId,
    threadId,
    messageId,
    clientNonce,
    text,
  }) => {
    const outcome = await governedTurnRunner({
      ownerUserId: actor.id,
      routineId: `intent:${clientNonce}`,
      agentId: agent.id,
      threadId,
      instruction: text,
      initiator: PERSON_INITIATOR,
      userMessage: {
        id: messageId,
        role: "user",
        content: text,
      },
    });
    const replyAt = new Date();
    if (outcome.replyText) {
      await channelStore
        .recordActivity(
          actor,
          channelId,
          { text: outcome.replyText, agentId: agent.id, at: replyAt },
          { id: messageId },
        )
        .catch(() => {});
      await replyNotifier
        .notifyReply({
          userId: actor.id,
          channelId,
          agentId: agent.id,
          agentName: agent.name,
          messageId: `${channelId}:${replyAt.toISOString()}`,
          text: outcome.replyText,
          kind: "task-complete",
          createdAt: replyAt.toISOString(),
        })
        .catch(() => {});
    }
    return { replyText: outcome.replyText };
  },
});

const sharingCheckpoints = createPgShareImportStore(database);
sharingService = createSharingService({
  checkpoints: sharingCheckpoints,
  actorFor: async (userId) => {
    const actor = await actorFor(userId);
    return {
      id: actor.id,
      role: actor.role === "admin" ? "admin" : "user",
    };
  },
  adapters: {
    async getBot(actor, botId) {
      const profile = await agentProfileStore.get(actor, botId);
      if (!profile) return null;
      return {
        name: profile.name,
        title: profile.title,
        roleDescription: profile.roleDescription,
        avatarSeed: profile.avatarSeed,
      };
    },
    async createBot(actor, profile) {
      const created = await agentProfileStore.create(actor, {
        name: profile.name.slice(0, 80),
        title: (profile.title || profile.name).slice(0, 120),
        roleDescription: (
          profile.roleDescription ||
          profile.title ||
          profile.name
        ).slice(0, 1000),
        visibility: "private",
        ...(profile.roleDescription.trim()
          ? { systemPrompt: profile.roleDescription.trim() }
          : {}),
      });
      return { id: created.id, name: created.name };
    },
    async listSkills(actor) {
      const rows = await chisaSkills.visible(actor.id);
      const filesBySlug = await Promise.all(
        rows.map(
          async (row) =>
            [
              row.slug,
              await skillVersions.listSkillFiles(row.slug).catch(() => []),
            ] as const,
        ),
      );
      const fileMap = new Map(filesBySlug);
      return rows.map((row) => {
        const aux = fileMap.get(row.slug) ?? [];
        return {
          slug: row.slug,
          title: row.title,
          summary: row.summary,
          instructions: row.instructions,
          ownerUserId: row.ownerUserId,
          ...(row.requiresTools && row.requiresTools.length > 0
            ? { requiresTools: row.requiresTools }
            : {}),
          ...(aux.length > 0
            ? {
                files: aux.map((f) => ({
                  path: f.path,
                  content: f.content,
                  sha256: f.sha256,
                  bytes: f.bytes,
                })),
              }
            : {}),
        };
      });
    },
    skillOwner: (slug) => pluginStore.skillOwner(slug),
    async installSkill(actor, skill, reason) {
      // 纵深防御：写入前复验归属，杜绝越权覆盖他人或部署共享技能
      const existingOwner = await pluginStore.skillOwner(skill.slug);
      const canWrite =
        existingOwner === undefined ||
        existingOwner === actor.id ||
        (actor.role === "admin" && existingOwner === null);
      if (!canWrite) {
        throw new SharePackageError("无权覆盖他人或共享技能。", 403);
      }
      enforceSkillSafety({
        slug: skill.slug,
        title: skill.title,
        summary: skill.summary,
        instructions: skill.instructions,
      });
      await pluginStore.installSkill({
        slug: skill.slug,
        title: skill.title,
        summary: skill.summary,
        instructions: skill.instructions,
        ownerUserId:
          existingOwner === null && actor.role === "admin" ? null : actor.id,
        by: actor.id,
      });
      await skillVersions.recordRevision({
        skillSlug: skill.slug,
        title: skill.title,
        summary: skill.summary,
        instructions: skill.instructions,
        ...(skill.requiresTools ? { requiresTools: skill.requiresTools } : {}),
        author: actor.id,
        reason,
      });
      if (skill.files && skill.files.length > 0) {
        await skillVersions.setSkillFiles(
          skill.slug,
          skill.files.map((f) => ({ path: f.path, content: f.content })),
          actor.id,
        );
      }
    },
    async listSchedules(ownerUserId, botId) {
      const rows = await schedules.list(ownerUserId, {
        agentId: botId,
        includeEnded: false,
      });
      return rows.map((item) => ({
        title: item.title,
        instruction: item.instruction,
        kind: item.kind,
        cron: item.cron,
        timezone: item.timezone,
      }));
    },
    async createPausedSchedule(actor, botId, schedule) {
      let targetBotId = botId;
      if (!targetBotId) {
        targetBotId = await primaryAgentService
          .resolveForBackground(actor.id)
          .catch(() => null);
      }
      if (!targetBotId) {
        const profiles = await agentProfileStore.list(actor);
        targetBotId = profiles[0]?.id ?? null;
      }
      if (!targetBotId) {
        throw new SharePackageError(
          "当前账号下没有可用机器人，无法导入定时任务。",
          400,
        );
      }
      const current = await botThreads
        .current(actor.id, targetBotId)
        .catch(() => null);
      const threadId = current?.threadId
        ? current.threadId
        : (await channelStore.direct(actor, targetBotId)).threadId;
      const cronExpr =
        schedule.kind === "cron" && schedule.cron?.trim()
          ? schedule.cron.trim()
          : "0 9 * * *";
      try {
        const paused = await schedules.create({
          owner: actor.id,
          agentId: targetBotId,
          threadId,
          title: schedule.title,
          instruction: schedule.instruction,
          when: { repeat: "cron", cron: cronExpr },
          ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
          paused: true,
        });
        return { id: paused.id, enabled: false };
      } catch (error) {
        if (error instanceof ScheduleError) {
          throw new SharePackageError(error.message, 400);
        }
        throw error;
      }
    },
    async listCandidateMemories(ownerUserId, botId) {
      const notes = await memoryNotes.search(ownerUserId, "", undefined, 200, {
        agentId: botId,
      });
      return notes.map((note) => ({
        id: note.id,
        kind: note.kind,
        subject: note.subject,
        content: note.content,
        context: note.context,
        createdAt: new Date(note.created_at).toISOString(),
      }));
    },
    async createMemory(actor, botId, memory) {
      const allowedKinds = new Set([
        "profile",
        "preference",
        "person",
        "project",
        "place",
        "daily",
        "note",
      ]);
      const kind = (
        allowedKinds.has(memory.kind) ? memory.kind : "note"
      ) as Parameters<typeof memoryNotes.create>[1]["kind"];
      const created = await memoryNotes.create(
        actor.id,
        {
          kind,
          subject: memory.subject ?? null,
          content: memory.content,
          context: memory.context ?? null,
          visibility: "private",
        },
        botId,
        actor.role === "admin",
      );
      return { id: created.note.id };
    },
    async listBotDependencies(_actor, botId) {
      const servers = await pluginStore.listServers();
      const deps = [];
      for (const server of servers) {
        const matched = server.tools.filter(
          (t) => server.autoGrantAll === true || t.grantedTo.includes(botId),
        );
        if (matched.length === 0) continue;
        deps.push({
          pluginId: server.id,
          name: server.title,
          ...(server.vendor ? { vendor: server.vendor } : {}),
          ...(server.summary ? { summary: server.summary } : {}),
          tools: matched.map((t) => `${server.id}/${t.name}`),
        });
      }
      return deps;
    },
    async listInstalledPlugins() {
      const servers = await pluginStore.listServers();
      return servers.map((server) => ({
        pluginId: server.id,
        name: server.title,
        tools: server.tools.map((t) => `${server.id}/${t.name}`),
      }));
    },
  },
});
await Promise.all([
  sharingService.ensure(),
  // Wave 7：全链路双向实时语音通话（独立流式 PCM TTS + 复用主 Bot 上下文与工具链 + 仅已播报入史）。
  database.$client.unsafe(`
    CREATE TABLE IF NOT EXISTS chisabot_voice_turns (
      turn_id text PRIMARY KEY,
      call_id text NOT NULL,
      user_id text NOT NULL,
      bot_id text NOT NULL,
      channel_id text NOT NULL,
      user_text text NOT NULL,
      spoken_text text NOT NULL DEFAULT '',
      draft_text text,
      interrupted boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `),
]);
const voiceStreamTts = createVoiceStreamTts({
  resolveConfig: async () => (await speechSettings.resolveConfig()).tts,
});
const voiceCallService = createVoiceCallService({
  checkReady: async () => {
    const status = await speechService.statusView();
    return { asrReady: status.asrReady, ttsReady: status.ttsReady };
  },
  resolveTargetChannel: async (actor, botId, channelId) => {
    const profile = await agentProfileStore.get(actor, botId);
    if (!profile || profile.deletedAt) return null;
    if (channelId) {
      const existing = await channelStore
        .get(actor, channelId)
        .catch(() => null);
      if (!existing?.agentIds.includes(botId)) return null;
      return { channelId: existing.id };
    }
    const direct = await channelStore.direct(actor, botId);
    return { channelId: direct.id };
  },
  transcribe: async ({ wav, signal }) =>
    speechService.transcribeAudio({
      data: wav,
      mimeType: "audio/wav",
      fileName: "voice-turn.wav",
      signal,
    }),
  synthesizeStream: (input) => voiceStreamTts.stream(input),
  runBotTurn: async ({
    botId,
    userId,
    channelId,
    turnId,
    text,
    signal,
    onTextDelta,
  }) => {
    const actor = await actorFor(userId);
    const channel =
      (await channelStore.get(actor, channelId).catch(() => null)) ??
      (await channelStore.direct(actor, botId));
    let previousText = "";
    const result = await governedTurnRunner({
      ownerUserId: userId,
      routineId: `voice:${turnId}`,
      agentId: botId,
      threadId: channel.threadId,
      instruction: text,
      initiator: PERSON_INITIATOR,
      signal,
      userMessage: {
        id: `voice-u-${turnId}`,
        role: "user",
        content: text,
      } as Message,
      onText: (accumulated) => {
        if (accumulated.length <= previousText.length) return;
        const delta = accumulated.startsWith(previousText)
          ? accumulated.slice(previousText.length)
          : accumulated;
        previousText = accumulated;
        if (delta) onTextDelta(delta);
      },
    });
    return { replyText: result.replyText };
  },
  recordSpokenTurn: async (record) => {
    await database.$client.unsafe(
      `INSERT INTO chisabot_voice_turns
        (turn_id, call_id, user_id, bot_id, channel_id, user_text, spoken_text, draft_text, interrupted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (turn_id) DO UPDATE SET
        spoken_text = EXCLUDED.spoken_text,
        draft_text = EXCLUDED.draft_text,
        interrupted = EXCLUDED.interrupted`,
      [
        record.turnId,
        record.callId,
        record.userId,
        record.botId,
        record.channelId,
        record.userText,
        record.spokenText,
        record.draftText ?? null,
        record.interrupted,
      ],
    );
    const actor = await actorFor(record.userId);
    const channel = await channelStore
      .get(actor, record.channelId)
      .catch(() => null);
    if (channel && record.interrupted && record.draftText) {
      // 单事务 + 行锁 + owner_user_id 校验：仅裁剪本回合（至下一条 user 消息前）的助手消息，绝不跨回合篡改后续轮次。
      await database.$client
        .begin(async (tx) => {
          const rows = await tx.unsafe<{ messages: Message[] }[]>(
            "SELECT messages FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL FOR UPDATE",
            [channel.threadId, record.userId],
          );
          const current = rows[0]?.messages;
          if (!Array.isArray(current)) return;
          const { updated, changed } = trimInterruptedVoiceTurnMessages(
            current,
            record.turnId,
            record.spokenText,
          );
          if (!changed) return;
          await tx.unsafe(
            "UPDATE chisabot_local_threads SET messages = $3::text::jsonb, updated_at = now() WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL",
            [channel.threadId, record.userId, JSON.stringify(updated)],
          );
        })
        .catch(() => {});
    }
    if (record.spokenText.trim()) {
      await channelStore
        .recordActivity(
          actor,
          record.channelId,
          {
            text: record.spokenText.slice(0, 500),
            agentId: record.botId,
            at: new Date(),
          },
          { id: `voice-spoken:${record.turnId}` },
        )
        .catch(() => {});
    }
  },
  ...(config.auth?.trustedOrigins
    ? { trustedOrigins: config.auth.trustedOrigins }
    : {}),
});

const federationService = createFederationService({
  encryptionKey: config.keyEncryptionKey,
  ...(config.publicUrl ? { hostUrl: config.publicUrl } : {}),
});

const resolveOAuthSessionUserId = async (
  headers: Headers,
): Promise<string | null> => {
  try {
    const actor = await resolveRequestActor(
      new Request("http://chisabot.local/oauth/callback", { headers }),
    );
    return actor.id;
  } catch {
    return null;
  }
};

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
  // The runtime call: the model, per-actor agent loading, and the two identity
  // functions are how a run is attributed to a person.
  conversationRuntime.handler,
  // The only path to an acting call.
  computerGateway,
  policyStore,
  // Bots as durable objects, and the channels they run in.
  agentProfileStore,
  channelStore,
  channelEvents,
  // The same store the boot row uses, so a Bot's own refusal lands in the trail beside its actions.
  bootAuditStore,
  componentStore,
  // MCP servers and packaged skills. Judged by the same policy the computer actions are, read
  // fresh on every call for the same reason: a rule added a moment ago applies to the next call.
  pluginStore,
  // Components authored in the browser. Their governance is the component store's; this owns only
  // the source, which is the part a rebuild would otherwise have owned.
  sandboxedStore,
  // How a thread that has no channel is named, so the direct Bot chat is in the same namespace.
  threadIdentity,
  // Who has signed in, and what an administrator may do about them.
  peopleStore,
  // 位置占位参数（保持后续入参下标不变）。
  undefined,
  // 位置占位参数（保持后续入参下标不变）。
  undefined,
  // What a browsing turn's screen looked like when it finished, so the transcript can show it later.
  pageFrameStore,
  // Positional slots of the removed upstream routines runner + store (slimming P4c: merged into
  // ChisaBot schedules, server/src/schedules).
  undefined,
  undefined,
  // Where each person is in first-run onboarding, read by /api/me and written by the wizard.
  createOnboardingStore(database),
  // The same store every run reads through `loadInstructionsForActor`, so the screen a person edits
  // and the prompt their coworker is built from can never be two different pieces of text.
  userInstructionsStore,
  // The same database every other store here is built from, so a channel's staged and sent files
  // live behind the same connection as the messages that reference them.
  database,
  // Positional slot of the removed native host-folder broker (slimming P6-4, upstream desktop app).
  undefined,
  config.desktopHostToken,
  async (input) => {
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
    const memory = [
      // 整理记忆（memory_dream）算「删除」，这条路径也要先过审批（server/src/confirmations/classify.ts）。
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
      // skill_* 工具统一走下方 imUntrustedScopeStore.run(imUntrusted, loadToolsForActor) 实时构造可用工具集，
      // 既消除跨上下文缓存串味，也防止重启冷启动绕过 requiresTools 动态隐身。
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
        (imConnection && !imService?.allowsDevices(imConnection))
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
        (imConnection && !imService?.allowsDevices(imConnection))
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
  },
  // The app directory, behind the same client the plugin store and the transport already share.
  // Absent without a key, which leaves the routes reporting no broker rather than listing apps
  // nobody could connect.
  composio ? { broker: composio.broker } : undefined,
  config.modelOauthFile
    ? createProviderOAuthProxy(config.modelOauthFile)
    : undefined,
  userPreferencesStore,
  undefined, // 位置占位参数
  undefined, // 位置占位参数
  {
    approvals: approvalService,
    ...(signInService ? { passwords: signInService } : {}),
    responsibilities: {
      store: responsibilityStore,
      engine: responsibilityEngine,
      bindings: responsibilityBindings,
      triggers: responsibilityTriggers,
    },
    groups: groupConversations,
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
  modelSettings,
  agentModels,
  modelCatalog,
  panels,
  magpie,
  {
    modelCatalogRefreshMinutes,
    primaryAgentService,
    agentCoreService,
    quotaService,
    demonstrationStore,
    dictation: {
      isReady: async () => (await speechService.statusView()).asrReady,
      transcribe: async (file, signal) => {
        const result = await speechService.transcribeAudio({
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
            listBots: async (actor) => {
              const rows = await agentProfileStore.list(actor);
              return rows.map((row) => ({
                id: row.id,
                name: row.name,
                title: row.title,
              }));
            },
            countSkills: async (actor) =>
              (await chisaSkills.visible(actor.id)).length,
            countMemories: async (ownerUserId, botId) =>
              (
                await memoryNotes.search(ownerUserId, "", undefined, 200, {
                  agentId: botId,
                })
              ).length,
            countSchedules: async (ownerUserId, botId) =>
              (
                await schedules.list(ownerUserId, {
                  agentId: botId,
                  includeEnded: false,
                })
              ).length,
            modelSettings,
            readUserInstructions: (ownerUserId) =>
              userInstructionsStore.read(ownerUserId),
          },
        }
      : gatewaySecret
        ? {
            singleUserGuard: createGatewayRequireUser(
              gatewaySecret,
              provisionGatewayUser,
            ),
          }
        : {}),
    resolveSessionUserId: resolveOAuthSessionUserId,
    extraRoutes: ({ requireUser }) => [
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
          resolveConnection: resolveRuntimeConnection,
          resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
        }),
      ],
      ["/api/ops/budget", createOpsBudgetRoutes({ requireUser })],
      [
        "/api/admin/health",
        createOpsHealthRoutes({
          requireUser,
          pingDatabase: createDatabasePinger(database),
          probeAssistant: createAssistantSignalsProbe(database),
          magpie,
          gatewayMode: gatewaySecret ? "on" : "off",
          dshRequired: !!config.dshKernel,
          ...(probeConfiguredDsh ? { probeDsh: probeConfiguredDsh } : {}),
          probeComputer: async () => {
            if (!hasConfiguredComputer()) {
              return { ok: null, configured: false as const };
            }
            try {
              // list() proves the provider answers. Do NOT invent a fake bot id:
              // agent-computer /health with x-chisabot-bot-id opens a session and 500s.
              const list = await computerProvider.list();
              let reachable = list.length === 0;
              let error: string | undefined;
              if (list[0]) {
                const status = await computerProvider.status(list[0].botId);
                reachable = status.state === "ready";
                if (!reachable && status.reason)
                  error = status.reason.slice(0, 200);
              }
              return {
                // Provider reachable (list worked). Per-bot ready is informational.
                ok: true as const,
                configured: true as const,
                provider: computerProvider.name,
                reachable,
                running: list.filter((c) => c.status === "running").length,
                total: list.length,
                ...(error ? { error } : {}),
              };
            } catch (error) {
              return {
                ok: false,
                configured: true as const,
                provider: computerProvider.name,
                error: reasonWithoutStatement(error),
              };
            }
          },
        }),
      ],
      ["/api/admin/model-fallbacks", modelFallbacks.routes(requireUser)],
      ["/api/admin/scenario-routing", scenarioRouting.routes(requireUser)],
      ["/api/composer", composerService.routes(requireUser)],
      [
        "/api/conversation-interactions",
        conversationInteractions.routes(requireUser),
      ],
      [
        "/api/admin/history-summary-model",
        historySummaryModel.routes(requireUser),
      ],
      ["/api/admin/context-policies", contextPolicyStore.routes(requireUser)],
      [
        "/api/web-search",
        createWebSearchRoutes({ store: webSearchSettings, requireUser }),
      ],
      [
        "/api/webhooks",
        createWebhookPanelRoutes({ store: webhookPanelStore, requireUser }),
      ],
      ["/api/bots", botLibrary.routes(requireUser)],
      [
        "/api/admin/runtime-kernel",
        createRuntimeKernelRoutes({
          requireUser,
          kernel: bootDefaultCore,
          ...(probeConfiguredDsh ? { probeDsh: probeConfiguredDsh } : {}),
        }),
      ],
      [
        "/api/admin/system-update",
        createSystemUpdateRoutes({
          service: systemUpdate,
          requireUser,
          auditStore: bootAuditStore,
        }),
      ],
      ["/api/live-panels", livePanelService.routes(requireUser)],
      ...(workerService
        ? [
            [
              "/api/workers",
              createWorkerOwnerRoutes(workerService, requireUser),
            ] as [string, ReturnType<typeof createWorkerOwnerRoutes>],
          ]
        : []),
      ["/api/chat-shots", chatShots.routes(requireUser)],
      ["/api/bot-threads", botThreads.routes(requireUser)],
      [
        "/api/side-threads",
        createSideThreadRoutes(sideThreads, requireUser, {
          steerParentThread: steerParentFromSideThread,
        }),
      ],
      ["/api/im", readyImService.routes(requireUser)],
      ["/api/speech", speechService.routes(requireUser, requireAdmin)],
      ["/api/voice", voiceCallService.routes(requireUser)],
      ["/api/memory-notes", memoryNotes.routes(requireUser)],
      ["/api/bot-avatars", botAvatars.routes(requireUser)],
      ["/api/browser-bookmarks", browserBookmarks.routes(requireUser)],
      ["/api/chisa-skills", chisaSkills.routes(requireUser)],
      ["/api/vault", vault.routes(requireUser)],
      ["/api/github", github.routes(requireUser)],
      ["/api/personal-sources", personalSources.routes(requireUser)],
      ["/api/pages", pages.routes(requireUser)],
      // 公开页面：不用登录（沙箱 CSP，见 server/src/pages/service.ts）。
      ["/p", pages.publicRoutes()],
      ["/api/schedules", schedules.routes(requireUser)],
      ["/api/task-center", taskCenter.routes(requireUser)],
      ...(localAgents
        ? [
            ["/api/local-agents", localAgents.routes(requireUser)] satisfies [
              string,
              unknown,
            ],
          ]
        : []),
      ["/api/chat-files/chunked", chunkedUploads.routes(requireUser)],
      ["/api/chat-files", chatFiles.routes(requireUser)],
      ["/api/desktop-browser", desktopBrowserBridge.routes(requireUser)],
      ["/api/confirmations", confirmations.routes(requireUser)],
      ["/api/media-models", chatFiles.media.routes(requireUser)],
      ["/api/media-pool", mediaPool.routes(requireUser)],
      ["/api/bots", mediaPool.botAvatarRoutes(requireUser)],
      ["/api/link-preview", linkPreviews.routes(requireUser)],
      [
        "/api/workflows",
        createWorkflowRoutes({
          store: workflowStore,
          engine: workflowEngineRef(),
          requireUser,
          auditStore: bootAuditStore,
          librarySkillSlugs: async (actorId) => {
            const actor = await actorFor(actorId);
            const skills = await pluginStore.listSkills({
              id: actor.id,
              isAdmin: actor.role === "admin",
            });
            return new Set(
              skills
                .filter(
                  (skill) =>
                    skill.ownerUserId === null ||
                    skill.ownerUserId === actor.id,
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
            const current = await botThreads
              .current(ownerUserId, botId)
              .catch(() => null);
            const threadId = current?.threadId
              ? current.threadId
              : (await channelStore.direct(actor, botId)).threadId;
            const created = await schedules.create({
              owner: ownerUserId,
              agentId: botId,
              threadId,
              title,
              instruction: `执行工作流：${title}`,
              when: { repeat: "cron", cron },
            });
            const paused = await schedules.update(ownerUserId, created.id, {
              paused: true,
            });
            return { id: paused.id, status: "paused" as const };
          },
        }),
      ],
      [
        "/api/devices",
        createDeviceRoutes({
          store: deviceStore,
          hub: deviceHub,
          requireUser,
          auditStore: bootAuditStore,
          toolsFor: (actorId, botId) => deviceToolsFor(actorId, botId),
          checkPcRelease: (opts) => pcReleaseWatcher.checkNow(opts),
          companion: browserCompanion,
          companionBridge: ((): CompanionRouteBridge => {
            async function resolveCompanionChannel(
              actor: AgentActor,
              input: { botId?: string; threadId?: string; fresh?: boolean },
            ) {
              let resolvedBotId = input.botId;
              if (!resolvedBotId && input.threadId) {
                const existingThread = await localBackend.client
                  .getThread({
                    threadId: input.threadId,
                    userId: actor.id,
                  })
                  .catch(() => null);
                if (existingThread?.agentId) {
                  resolvedBotId = existingThread.agentId;
                }
              }
              if (!resolvedBotId) {
                const primary = await primaryAgentService
                  .getStatus(actor)
                  .catch(() => null);
                resolvedBotId = primary?.primaryAgent?.id ?? undefined;
              }
              if (!resolvedBotId) {
                const profiles = await agentProfileStore.list(actor, false);
                resolvedBotId = profiles[0]?.id;
              }
              if (!resolvedBotId) {
                return {
                  ok: false as const,
                  status: 404 as const,
                  error: "当前账号下没有可用机器人。",
                };
              }
              const profile = await agentProfileStore
                .get(actor, resolvedBotId)
                .catch(() => null);
              if (!profile || profile.deletedAt) {
                return {
                  ok: false as const,
                  status: 404 as const,
                  error: "找不到这个机器人。",
                };
              }
              if (input.fresh) {
                const created = await channelStore.create(actor, [profile.id]);
                await botThreads
                  .setCurrent(actor.id, profile.id, created.threadId, false)
                  .catch(() => {});
                return { ok: true as const, profile, channel: created };
              }
              if (input.threadId) {
                const opened = await channelStore
                  .openThread?.(actor, profile.id, input.threadId)
                  .catch(() => null);
                if (!opened) {
                  return {
                    ok: false as const,
                    status: 404 as const,
                    error: "找不到这段对话。",
                  };
                }
                await botThreads
                  .setCurrent(actor.id, profile.id, opened.threadId, false)
                  .catch(() => {});
                return { ok: true as const, profile, channel: opened };
              }
              const synced = await botThreads
                .current(actor.id, profile.id)
                .catch(() => null);
              if (synced?.threadId) {
                const opened = await channelStore
                  .openThread?.(actor, profile.id, synced.threadId)
                  .catch(() => null);
                if (opened) {
                  return { ok: true as const, profile, channel: opened };
                }
              }
              const direct = await channelStore.direct(actor, profile.id);
              await botThreads
                .setCurrent(actor.id, profile.id, direct.threadId, true)
                .catch(() => {});
              return { ok: true as const, profile, channel: direct };
            }

            return {
              async bootstrap(device) {
                const actor = await actorFor(device.ownerUserId);
                const [userRows, profiles, primary, prefs] = await Promise.all([
                  database
                    .select({
                      id: users.id,
                      name: users.name,
                      email: users.email,
                      image: users.image,
                    })
                    .from(users)
                    .where(eq(users.id, device.ownerUserId))
                    .limit(1)
                    .catch(() => []),
                  agentProfileStore.list(actor, false).catch(() => []),
                  primaryAgentService.getStatus(actor).catch(() => null),
                  userPreferencesStore
                    .read(device.ownerUserId)
                    .catch(() => null),
                ]);
                const userRow = userRows[0];
                const companionConfig = browserCompanion.getConfig(
                  device.id,
                  device.ownerUserId,
                );
                const defaultBotId =
                  primary?.primaryAgent?.id ??
                  prefs?.mainBotId ??
                  profiles[0]?.id ??
                  null;
                const pendingApprovals = deviceHub.listApprovals(
                  device.ownerUserId,
                );
                return {
                  user: {
                    id: actor.id,
                    name: userRow?.name ?? userRow?.email ?? "用户",
                    email: userRow?.email ?? null,
                    role: actor.role,
                    image: userRow?.image ?? null,
                  },
                  device: {
                    id: device.id,
                    name: device.name,
                    platform: device.platform,
                    paused: device.paused,
                    revoked: device.revoked,
                  },
                  bots: profiles.map((p) => ({
                    id: p.id,
                    name: p.name,
                    title: p.title ?? null,
                    hidden: p.hidden,
                    // 扩展侧栏运行在 chrome-extension:// 协议下，避免返回依赖 Cookie 会话的相对路径导致 404 破图。
                    avatarUrl: null,
                    description: p.roleDescription ?? null,
                  })),
                  defaultBotId,
                  config: companionConfig,
                  companionConfig,
                  appearance: {
                    theme: "sky",
                    colorMode: "system",
                    material: "glass",
                  },
                  pendingApprovals,
                  approvals: pendingApprovals,
                  state: browserCompanion.getStateReport(device.id),
                };
              },

              async openThread(device, input) {
                const actor = await actorFor(device.ownerUserId);
                const resolved = await resolveCompanionChannel(actor, input);
                if (!resolved.ok) return resolved;
                const { profile, channel } = resolved;
                const [loaded, history] = await Promise.all([
                  localBackend.client
                    .getThreadMessages({
                      threadId: channel.threadId,
                      userId: actor.id,
                    })
                    .catch(() => ({ messages: [] })),
                  botThreads.history(actor.id, profile.id).catch(() => []),
                ]);
                return {
                  ok: true,
                  data: {
                    channelId: channel.id,
                    threadId: channel.threadId,
                    botId: profile.id,
                    botName: profile.name,
                    running: localBackend.control.isActive(channel.threadId),
                    messages: loaded.messages,
                    history,
                  },
                };
              },

              async send(device, input) {
                const actor = await actorFor(device.ownerUserId);
                try {
                  await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
                  await quotaService.checkAdmission(
                    actor.id,
                    actor.role === "admin",
                  );
                } catch (error) {
                  const status =
                    error &&
                    typeof error === "object" &&
                    "status" in error &&
                    typeof error.status === "number" &&
                    (error.status === 429 || error.status === 503)
                      ? error.status
                      : 503;
                  return {
                    ok: false,
                    status,
                    error:
                      error instanceof Error
                        ? error.message
                        : "当前暂时无法发起对话。",
                  };
                }
                const resolved = await resolveCompanionChannel(actor, {
                  ...(input.botId ? { botId: input.botId } : {}),
                  ...(input.threadId ? { threadId: input.threadId } : {}),
                });
                if (!resolved.ok) return resolved;
                const { profile, channel } = resolved;

                browserCompanion.noteAttachedTab(
                  device,
                  input.attached !== false,
                  input.attachedTab,
                );
                browserCompanion.bindThreadAttachment({
                  ownerUserId: actor.id,
                  threadId: channel.threadId,
                  deviceId: device.id,
                  attached: input.attached !== false,
                });

                const runInput = RunAgentInputSchema.parse({
                  threadId: channel.threadId,
                  runId: input.runId ?? randomUUID(),
                  state: {},
                  messages: [
                    {
                      id: input.messageId ?? randomUUID(),
                      role: "user",
                      content: input.text,
                    },
                  ],
                  tools: [],
                  context: [],
                  forwardedProps: {
                    attachedExtensionDeviceId: device.id,
                    ...(input.attached !== undefined
                      ? { attached: input.attached }
                      : {}),
                    ...(input.attachedTab !== undefined
                      ? { attachedTab: input.attachedTab }
                      : {}),
                    browserCompanion: {
                      deviceId: device.id,
                      attached: input.attached !== false,
                      ...(input.attachedTab !== undefined
                        ? { tab: input.attachedTab }
                        : {}),
                    },
                  },
                });

                const agent = await actorAgentResolver.resolveAgentForActor(
                  actor,
                  profile.id,
                  { initiator: PERSON_INITIATOR },
                );
                if (isCoreRoutedAgent(agent)) {
                  // CoreRoutedAgent 在 per-turn 路由确定为 builtin 核心时自动按需装载表面与电脑工具。
                  agent.enableChatSurfaceTools();
                } else if (
                  currentAgentKernel().kind !== "dsh" &&
                  hasConfiguredComputer() &&
                  canUseComputer(profile, actor)
                ) {
                  agent.use(
                    new HeadlessToolsMiddleware(
                      [
                        ...createHeadlessComputerTools({
                          gateway: computerGateway,
                          botId: profile.id,
                          actor: {
                            id: actor.id,
                            userId: actor.id,
                            initiator: PERSON_INITIATOR,
                          },
                          auditStore: bootAuditStore,
                          ...(signInService ? { signIn: signInService } : {}),
                        }),
                      ],
                      PERSON_INITIATOR,
                    ),
                  );
                }

                await localBackend.client.getOrCreateThread({
                  threadId: channel.threadId,
                  userId: actor.id,
                  agentId: profile.id,
                });
                const companionMsgId = runInput.messages.findLast(
                  (m) => m.role === "user",
                )?.id;
                const existingCompanionCommand =
                  isCoreRoutedAgent(agent) && companionMsgId
                    ? await localBackend.commands.get(
                        actor.id,
                        channel.threadId,
                        companionMsgId,
                      )
                    : undefined;
                let admission: Awaited<
                  ReturnType<typeof localBackend.commands.accept>
                >;
                if (isCoreRoutedAgent(agent) && !existingCompanionCommand) {
                  const companionRunId = randomUUID();
                  let preparedPin: Awaited<
                    ReturnType<typeof agent.prepareAdmissionPin>
                  > = null;
                  try {
                    preparedPin = await agent.prepareAdmissionPin({
                      actorId: actor.id,
                      threadId: channel.threadId,
                      runId: companionRunId,
                    });
                  } catch (error) {
                    if (error instanceof AgentCoreError) {
                      return {
                        ok: false,
                        status: error.status,
                        error: error.message,
                      };
                    }
                    throw error;
                  }
                  admission = await localBackend.commands.accept(
                    actor.id,
                    profile.id,
                    runInput,
                    preparedPin
                      ? {
                          runId: companionRunId,
                          onAcceptedInTx: async (_rec, tx) => {
                            await agentCoreService.commitAdmissionPin(
                              preparedPin,
                              tx,
                            );
                          },
                        }
                      : { runId: companionRunId },
                  );
                } else {
                  admission = await localBackend.commands.accept(
                    actor.id,
                    profile.id,
                    runInput,
                  );
                }
                const { record } = admission;
                if (!admission.alreadyAccepted) {
                  localBackend.runner
                    .run({
                      threadId: record.thread_id,
                      agent,
                      input: record.input,
                    })
                    .subscribe({
                      error: (error) =>
                        console.warn(
                          JSON.stringify({
                            type: "companion-dispatch-error",
                            runId: record.run_id,
                            reason: reasonWithoutStatement(error),
                          }),
                        ),
                    });
                }
                void channelStore
                  .recordActivity(actor, channel.id, {
                    text: input.text.slice(0, 500),
                    agentId: null,
                    at: new Date(),
                  })
                  .catch(() => {});

                const receipt = {
                  accepted: true,
                  alreadyAccepted: admission.alreadyAccepted,
                  commandId: record.command_id,
                  runId: record.run_id,
                  threadId: record.thread_id,
                  channelId: channel.id,
                  botId: profile.id,
                  status: record.status,
                };
                if (!input.wantsStream) {
                  return {
                    ok: true,
                    status: admission.alreadyAccepted ? 200 : 202,
                    body: receipt,
                  };
                }
                const liveSource = localBackend.runner.connect({
                  threadId: record.thread_id,
                  agentId: profile.id,
                  commandId: record.command_id,
                });
                const withAdmission = new Observable<BaseEvent>(
                  (subscriber) => {
                    let admissionSent = false;
                    const emitAdmission = () => {
                      if (admissionSent) return;
                      admissionSent = true;
                      subscriber.next({
                        type: "CUSTOM",
                        name: "chisabot.admission",
                        value: {
                          commandId: record.command_id,
                          runId: record.run_id,
                        },
                      } as BaseEvent);
                    };
                    const sub = liveSource.subscribe({
                      next: (event) => {
                        subscriber.next(event);
                        if (event.type === "RUN_STARTED") emitAdmission();
                      },
                      error: (error) => subscriber.error(error),
                      complete: () => {
                        emitAdmission();
                        subscriber.complete();
                      },
                    });
                    return () => sub.unsubscribe();
                  },
                );
                return {
                  ok: true,
                  response: eventStream(withAdmission, {
                    "x-chisabot-command-id": record.command_id,
                    "x-chisabot-run-id": record.run_id,
                  }),
                };
              },

              async events(device, input) {
                let thread: { agentId: string };
                try {
                  thread = await localBackend.client.getThread({
                    threadId: input.threadId,
                    userId: device.ownerUserId,
                  });
                } catch {
                  return {
                    ok: false,
                    status: 404,
                    error: "找不到这段对话。",
                  };
                }
                if (input.commandId) {
                  const cmd = await localBackend.commands.get(
                    device.ownerUserId,
                    input.threadId,
                    input.commandId,
                  );
                  if (!cmd) {
                    return {
                      ok: false,
                      status: 404,
                      error: "找不到这条会话指令。",
                    };
                  }
                }
                const anchors = connectSnapshotAnchors(input.snapshotAfter);
                return {
                  ok: true,
                  response: eventStream(
                    localBackend.runner.connect({
                      threadId: input.threadId,
                      agentId: input.agentId ?? thread.agentId,
                      ...(input.commandId
                        ? { commandId: input.commandId }
                        : {}),
                      ...(anchors ? { snapshotAfter: anchors } : {}),
                    }),
                  ),
                };
              },

              async stop(device, input) {
                if (!input.threadId) {
                  return { ok: true, stopped: false };
                }
                try {
                  await localBackend.client.getThread({
                    threadId: input.threadId,
                    userId: device.ownerUserId,
                  });
                } catch {
                  return {
                    ok: false,
                    status: 404,
                    error: "找不到这段对话。",
                  };
                }
                const stopped = await localBackend.runner.stop({
                  threadId: input.threadId,
                  ...(input.runId ? { runId: input.runId } : {}),
                });
                return { ok: true, stopped: Boolean(stopped) };
              },

              async decideConfirmation(ownerUserId, requestId, decision) {
                try {
                  await confirmations.decide(
                    ownerUserId,
                    requestId,
                    decision,
                    "device",
                  );
                  return true;
                } catch {
                  return false;
                }
              },

              async readShot(ownerUserId, shotId) {
                const rows = await database.$client.unsafe<
                  { mime: string; data: Uint8Array; url: string | null }[]
                >(
                  "SELECT mime, data, url FROM chisabot_chat_shots WHERE owner_user_id = $1 AND id = $2",
                  [ownerUserId, shotId],
                );
                const row = rows[0];
                return row
                  ? { mime: row.mime, data: row.data, url: row.url }
                  : null;
              },
            };
          })(),
          ...(config.appDistDir ? { appDistDir: config.appDistDir } : {}),
          ...(config.sourceDir ? { sourceDir: config.sourceDir } : {}),
          ...(gatewaySecret ? { localCallerSecret: gatewaySecret } : {}),
        }),
      ],
      ["/api/push", pushService.routes(requireUser)],
      ["/api/notifications/foreground", foregroundRegistry.routes(requireUser)],
      ["/api/intents", quickIntents.routes(requireUser)],
      [
        "/api/admin/routing",
        createRoutingAdminRoutes({
          storage: routingLogStorage,
          router: adaptiveRouter,
          requireUser,
          getDefaultModel: async () =>
            (await resolveRuntimeConnection()).model.defaultModel,
          getProviderKind: async () =>
            (await resolveRuntimeConnection()).model.provider,
        }),
      ],
      ["/api/usage", usageBreakdownService.routes(requireUser)],
      ["/api/admin/observation", modelObservationService.routes(requireUser)],
      ["/api/admin/harness", harnessSettingsService.routes(requireUser)],
      [
        "/api/admin/prompts",
        createPromptWorkbenchRoutes({
          store: promptWorkbenchStore,
          requireUser,
        }),
      ],
      ["/api/sharing", createSharingRoutes(sharingService, requireUser)],
      [
        "/api/apps",
        createAppBuilderRoutes({
          store: appPackageStore,
          runner: appSandboxRunner,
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
          store: mcpEnhancementStore,
          requireUser,
        }),
      ],
      ["/api/admin/execution-nodes", executionNodeStore.routes(requireUser)],
      [
        "/api/internal/gateway",
        createGatewayRoleSyncRoutes({
          gatewaySecret,
          syncAccountRole: (userId, role, version) =>
            gatewayRoleCoordinator.applyAuthoritativeSync(
              userId,
              role,
              version,
            ),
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
          service: federationService,
          requireUser,
        }),
      ],
    ],
  },
);

/**
 * The live screen, proxied.
 *
 * Proxied rather than connected directly. `agent-computer` authenticates its callers with a
 * shared token, not with a person's session, and it must never be reachable from a browser. So the
 * socket terminates here, behind the same session guard as every other route, and this process opens
 * a second socket inward carrying the token.
 *
 * Not a Hono route because an upgrade is not a request/response: Bun hands it over before Hono sees a
 * body, so it is handled in `fetch` ahead of the app.
 */
const toStreamUrl = (baseUrl: string, botId: string, recordingId?: string) =>
  // The Bot travels in the query, because a websocket upgrade carries no custom header for the
  // computer to read and every call it serves is per Bot. The secret travels the same way and for the
  // same reason, this socket is the one a person can type into, so it is the last thing that should
  // be reachable without it.
  buildComputerStreamUrl(
    baseUrl,
    botId,
    resolveComputerToken() ?? "",
    recordingId,
  );

/** What each proxied socket carries: where to connect inward, and the socket once opened. */
type StreamData = ComputerStreamSocketData;

const handleUpgrade = createUpgradeDispatcher({
  voiceCallService,
  isComputerConfigured: hasConfiguredComputer,
  resolveRequestActor,
  agentProfiles: agentProfileStore,
  isActiveRecording: (ownerUserId, botId, recordingId) =>
    demonstrationStore.isActiveRecording(ownerUserId, botId, recordingId),
  locateComputer: (botId) =>
    hasConfiguredComputer()
      ? computerGateway.locate(botId)
      : Promise.resolve(undefined),
  toStreamUrl,
});

/**
 * Bun takes exactly one WebSocket handler for the server, and two features need one: the app proxies
 * the computer stream, and it pushes channel activity through Hono's adapter. So this one
 * dispatches on what the upgrade attached, a proxy socket carries `upstream`, a Hono socket does
 * not, rather than either feature quietly taking the slot and breaking the other on connect.
 */
type ChannelSocket = Parameters<typeof channelSocket.open>[0];
type SocketData = StreamData | VoiceSocketData | ChannelSocket["data"];

const isProxiedStream = (data: SocketData): data is StreamData =>
  typeof (data as StreamData).upstream === "string";

// Hono owns the socket's data once it has upgraded it; this hands its own back to it.
const asChannelSocket = (ws: { data: SocketData }) =>
  ws as unknown as ChannelSocket;

// 审计 #5：网关身份头一次性（每个进来的 HTTP 请求在这里消费一次）。
const gatewayReplayCache = new GatewayReplayCache();

const runningServer = await serve<SocketData>({
  port,
  hostname: config.bindHost,
  async fetch(request, server) {
    if (
      gatewaySecret &&
      isReplayedGatewayIdentity(
        gatewaySecret,
        request.headers,
        gatewayReplayCache,
      )
    ) {
      return Response.json(
        { ok: false, error: "请先登录。", ...authenticationRequired() },
        { status: 401 },
      );
    }
    const url = new URL(request.url);
    if (
      url.pathname === "/api/audio/transcriptions" ||
      url.pathname === "/api/speech/asr"
    ) {
      server.timeout(request, DICTATION_HTTP_IDLE_SECONDS);
    }
    // 计算机工具（打开网页、执行命令、接管）常常超过 Bun 默认的 10 秒空闲超时，被切断后用户看到
    // “计算机无法访问”而浏览器其实还在工作。由 agent-computer 自己的超时兜底。
    if (
      url.pathname.startsWith("/api/computers/") &&
      !request.headers.get("upgrade")
    )
      server.timeout(request, 0);
    // §102：网页聊天里的计算机动作（含最长 600 秒的前台命令）经审批网关同步执行，同样不设空闲超时。
    if (url.pathname.startsWith("/api/approvals/computer/"))
      server.timeout(request, 0);
    // DSH waits on governed long-running tools and approvals; the run owns cancellation.
    if (url.pathname.startsWith("/api/internal/dsh-tools/"))
      server.timeout(request, 0);
    // IM 接入：微信扫码状态是长轮询（约 25 秒），「测试连接」要等平台握手（最多 15 秒），超过 Bun 默认的 10 秒空闲。
    if (url.pathname.startsWith("/api/im/") && !request.headers.get("upgrade"))
      server.timeout(request, 60);
    // 模型回合是流式的（SSE）：免费 / 慢模型首个 token 前常常要想十几秒，带很多工具时更久。Bun 默认
    // 10 秒没有字节就切断连接，用户看到的就是「network error」、回合半途而废（2026-10-13 实测）。
    // 流式接口不设空闲超时，由运行本身的超时 / 停止兜底。
    const isKnownStreamPath =
      isConversationPath(url.pathname) ||
      url.pathname.startsWith("/api/channels/") ||
      url.pathname.startsWith("/api/approvals/");
    const hasSessionOrToken = Boolean(
      request.headers.get("cookie") ||
        request.headers.get("authorization") ||
        request.headers.get("x-chisabot-gateway-sig") ||
        request.headers.get("x-chisabot-local-token"),
    );
    if (
      isConversationPath(url.pathname) ||
      ((isKnownStreamPath || hasSessionOrToken) &&
        request.headers.get("accept")?.includes("text/event-stream"))
    )
      server.timeout(request, 0);
    const upgradeResponse = await handleUpgrade(request, url, server);
    if (upgradeResponse !== null) {
      return upgradeResponse as Response;
    }
    return app.fetch(request, { server });
  },
  websocket: {
    // CR-P2-12: browser ↔ proxy must not die on a static screencast. Bun auto-pings; idleTimeout
    // matches agent-computer. Application `{type:"ping"}` from the computer also crosses this hop
    // as a data frame (protocol pings do not).
    sendPings: true,
    idleTimeout: 120,
    open(ws) {
      if (isVoiceSocketData(ws.data)) {
        voiceCallService.handleOpen(ws, ws.data);
        return;
      }
      if (!isProxiedStream(ws.data)) {
        channelSocket.open(asChannelSocket(ws));
        return;
      }
      const stream = ws.data;
      // CR-P2-09：构造失败 / 两端错误都要收口，慢客户端靠 send 抛错丢帧（不排队）。
      let inward: WebSocket;
      try {
        inward = new WebSocket(stream.upstream);
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "computer-stream-upstream-open-failed",
            error: reasonWithoutStatement(error).slice(0, 200),
          }),
        );
        bumpOps(OPS_CODES.STREAM_DISCONNECT, {
          fields: { reason: "upstream-open-failed" },
        });
        ws.close(1011, "upstream unavailable");
        return;
      }
      stream.inward = inward;
      stream.detachLive = liveConnections.track(
        [stream.ownerUserId, `user:${stream.ownerUserId}`],
        {
          kind: "ws",
          close: (reason, disconnectKind) => {
            try {
              inward.close();
            } catch {
              /* ignore */
            }
            try {
              const closeFrame = liveDisconnectWsClose(reason, disconnectKind);
              ws.close(closeFrame.code, closeFrame.reason);
            } catch {
              /* ignore */
            }
          },
        },
      );
      // Frames outward, input inward. Buffered by neither side: a frame the browser is too slow for
      // should be dropped, not queued, because a stale frame is worse than a missing one.
      // Bun's ws.send throws when the socket is not OPEN; if a future runtime queues instead,
      // drop when bufferedAmount is already large rather than grow without bound.
      inward.onmessage = (event) => {
        try {
          const payload = String(event.data);
          if (
            stream.recordingId &&
            payload.startsWith('{"type":"demonstration.action"')
          ) {
            const action = parseDemonstrationActionFrame(
              payload,
              stream.recordingId,
            );
            if (action) {
              demonstrationStore.appendAction(
                stream.ownerUserId,
                stream.botId,
                stream.recordingId,
                action,
              );
            }
          }
          const buffered = (ws as unknown as { bufferedAmount?: number })
            .bufferedAmount;
          if (typeof buffered === "number" && buffered > 2_000_000) {
            return; // drop stale frame rather than queue forever
          }
          ws.send(payload);
        } catch {
          try {
            inward.close();
          } catch {
            /* ignore */
          }
        }
      };
      inward.onclose = () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
      inward.onerror = () => {
        bumpOps(OPS_CODES.STREAM_DISCONNECT, {
          fields: { reason: "upstream-error" },
        });
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
    },
    message(ws, raw) {
      if (isVoiceSocketData(ws.data)) {
        voiceCallService.handleMessage(ws, ws.data, raw);
        return;
      }
      if (!isProxiedStream(ws.data)) {
        channelSocket.message(asChannelSocket(ws), raw);
        return;
      }
      if (ws.data.inward?.readyState === 1) ws.data.inward.send(String(raw));
    },
    pong(ws) {
      if (isVoiceSocketData(ws.data)) {
        voiceCallService.handlePong(ws.data);
      }
    },
    close(ws, code, reason) {
      if (isVoiceSocketData(ws.data)) {
        voiceCallService.handleClose(ws.data, code, reason);
        return;
      }
      if (!isProxiedStream(ws.data)) {
        channelSocket.close(asChannelSocket(ws), code, reason);
        return;
      }
      // 1000/1001 = clean; anything else is a budget event (idle kick, proxy death, …).
      if (code !== 1000 && code !== 1001) {
        bumpOps(OPS_CODES.STREAM_DISCONNECT, {
          fields: { reason: "ws-close", code },
        });
      }
      ws.data.detachLive?.();
      ws.data.detachLive = undefined;
      ws.data.inward?.close();
    },
  },
});

const boundPort = runningServer.port;
if (config.desktopLocal && boundPort > 0 && boundPort !== port) {
  for (const origin of buildDesktopLocalAllowedOrigins(boundPort)) {
    desktopLocalAllowedOrigins.add(origin);
  }
}

if (config.singleUser && !config.desktopLocal) {
  // Loud, every boot. A server that is not checking who is asking should never be a quiet default.
  console.warn(
    "No identity provider is configured, so every request is treated as " +
      `${DEV_ACTOR.email} (administrator). Configure GOOGLE_OAUTH_*, ` +
      "MICROSOFT_OAUTH_* or OKTA_OAUTH_* before anybody else can reach this.",
  );
}

// IM 接入：服务起来以后再连各平台（适配器自己断线重连）。CHISABOT_IM=0 关掉（不连任何平台）。
let imStartTimer: ReturnType<typeof setTimeout> | undefined;
if (config.imEnabled) {
  imStartTimer = setTimeout(() => {
    void imService
      ?.startAll()
      .then(
        (count) =>
          count &&
          console.info(
            JSON.stringify({ type: "im-started", connections: count }),
          ),
      )
      .catch((error) =>
        console.error(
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
    responsibilitySweep.stop();
    pcReleaseWatcher.stop();
    livePanelService.stop();
    wakeUpSweep.stop();
    schedules.stop();
    wakeUpReaper.stop();
    approvalSweep.stop();
    interactionSweep.stop();
    confirmationSweep.stop();
    dshRecoverySweep?.stop();
    personResponseSweep.stop();
    groupSweep.stop();
    handoffSweep?.stop();
    handoffReapSweep.stop();
    channelSummarySweep.stop();
    await Promise.allSettled([
      Promise.resolve(runningServer.stop()),
      flushOpsMetrics().catch(() => {}),
      Promise.resolve(taskCenter.stop()),
      voiceCallService.closeAll(),
      Promise.resolve(voiceStreamTts.close()),
      appSandboxRunner.shutdown(),
      imService?.stopAll() ?? Promise.resolve(),
      channelActivityListener.stop(),
      policyListener.stop(),
      computerActivityStore.stop(),
      // Started only where handing work between Bots is switched on, so it is often not there.
      workOfferedListener?.stop() ?? Promise.resolve(),
      Promise.resolve(retentionSweeps.stop()),
      Promise.resolve(draftSweeps.stop()),
      chunkedUploads.dispose().catch(() => {}),
      Promise.resolve(desktopBrowserBridge.dispose()),
    ]);
    if (currentExecutionCapacityCorePinner() === capacityCorePinner) {
      setExecutionCapacityCorePinner(null);
    }
    if (currentAgentCoreRuntime() === agentCoreRuntimeBinding) {
      setAgentCoreRuntime(undefined);
    }
    await closeDatabase?.().catch(() => {});
  })();
  return shutdownPromise;
};

// Each listener holds a connection of its own for the life of the process. Released on the way out,
// so a watch-mode restart does not leave two behind on every reload.
if (host.registerProcessSignals !== false) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown().finally(() => process.exit(0));
    });
  }
}

console.info(`ChisaBot server listening on http://${config.bindHost}:${boundPort}`);

void startOpsMetricsStore(
  config.opsMetricsPath ? { path: config.opsMetricsPath } : undefined,
)
  .then(({ path: metricsPath, loaded }) => {
    console.info(
      JSON.stringify({
        type: "ops-metrics",
        path: metricsPath,
        loaded,
      }),
    );
  })
  .catch((error) => {
    console.warn(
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

if (import.meta.main) {
  const { createBunServerHost } = await import("./runtime/bun-host");
  await startChisaBotServer(createBunServerHost());
}
