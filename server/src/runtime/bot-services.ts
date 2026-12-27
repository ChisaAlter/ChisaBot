import { canUseComputer } from "../agents/computer-access";
import { createHandoffDesk } from "../agents/handoff";
import type { HandoffIndex } from "../agents/handoff-index";
import { createBotLifecycleStore } from "../agents/lifecycle";
import type { BotReset } from "../agents/lifecycle-reset";
import { createPrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { createAgentPurge } from "../agents/purge";
import type { createRuntimeAgentLoader } from "../agents/runtime-agents";
import { createCoworkerService } from "../agents/service";
import { type ApprovalService, isApprovalRecheck } from "../approvals/service";
import {
  ApprovalRefusedError,
  currentApprovalContext,
} from "../approvals/types";
import type { AuditStore } from "../audit";
import type { ComponentStore } from "../components/store";
import type { ComputerGateway } from "../computer/gateway";
import { createHeadlessComputerTools } from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import { isTurnTainted } from "../confirmations/context";
import {
  createComputerConfirmGate,
  createConfirmations,
} from "../confirmations/service";
import type { Database } from "../db/client";
import { createFleetAudit } from "../fleet-audit/service";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import type { SignInService } from "../passwords/service";
import type { PluginStore } from "../plugins/store";
import {
  installBaselineSkills,
  type SkillBaselineStore,
} from "../skills-chisa/baseline";
import { createTurnRunner } from "../turns/run-turn";
import { createUserPreferencesStore } from "../user-preferences";
import { createWorkQueue } from "../work/queue";
import type { WorkerService } from "../workers/service";
import type { createModelRuntimeStack } from "./model-stack";
import type { LivePanelService } from "./service-types";

/** Creates confirmations store + confirmation-aware approval gate. */
export function createConfirmationGateStack(deps: {
  database: Database;
  auditStore: AuditStore;
  agentProfileStore: AgentProfileStore;
  approvalService: ApprovalService;
}) {
  const { database, auditStore, agentProfileStore, approvalService } = deps;
  const confirmations = createConfirmations(database, { auditStore });
  confirmations.setBotAccess(async (actor, agentId) => {
    const profile = await agentProfileStore.get(
      { id: actor.id, role: actor.role === "admin" ? "admin" : "user" },
      agentId,
    );
    return Boolean(profile && profile.deletedAt === null);
  });
  const confirmAwareGate: typeof approvalService.gate =
    createComputerConfirmGate({
      confirmations,
      nextGate: (candidate) => approvalService.gate(candidate),
      isRecheck: isApprovalRecheck,
      isTainted: isTurnTainted,
      refuse: (message) => new ApprovalRefusedError(message),
      fallbackContext: currentApprovalContext,
    });
  return { confirmations, confirmAwareGate };
}

/** Creates bot domain stores and services (handoff, fleetAudit, coworker, lifecycle, preferences, primaryAgent, purge). */
export function createBotDomainServices(deps: {
  config: DeploymentConfig;
  database: Database;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  auditStore: AuditStore;
  pluginStore: PluginStore;
  botReset: BotReset;
  loadAgentsForActor: ReturnType<typeof createRuntimeAgentLoader>;
  modelStack: ReturnType<typeof createModelRuntimeStack>;
  hasConfiguredComputer: () => boolean;
  computerGateway: ComputerGateway;
  getWorkerService: () => WorkerService | undefined;
  getLivePanelService: () => LivePanelService | undefined;
  /** What delivered hops asked, shared with the runner so the lifecycle refusal has entries. */
  handoffIndex?: HandoffIndex;
  /** 新 Bot 默认技能基线的配置存储（与 media-and-tools 共享同一实例，读同一张表）。 */
  skillBaseline?: SkillBaselineStore;
}) {
  const {
    config,
    database,
    actorFor,
    agentProfileStore,
    auditStore,
    pluginStore,
    botReset,
    loadAgentsForActor,
    modelStack,
    hasConfiguredComputer,
    computerGateway,
    getWorkerService,
    getLivePanelService,
    skillBaseline,
  } = deps;

  const handoffDesk = createHandoffDesk({
    queue: createWorkQueue(database),
    profiles: agentProfileStore,
    mayAddress: async (fromBotId, toBotId) =>
      (
        await pluginStore
          .botsReachableFrom(fromBotId)
          .catch(() => [] as string[])
      ).includes(toBotId),
    actorFor: (userId) => actorFor(userId).catch(() => null),
    auditStore,
    caps: config.handoff,
    ...(deps.handoffIndex
      ? { relayedTaskOf: deps.handoffIndex.relayedTaskOf }
      : {}),
  });

  const fleetAudit = createFleetAudit({
    database,
    loadAgents: loadAgentsForActor,
    actorFor,
    profiles: agentProfileStore,
    agentModels: modelStack.agentModels,
    resolveDefaultModel: async () =>
      (await modelStack.resolveRuntimeConnection()).model.defaultModel,
    catalog: modelStack.modelCatalog,
  });

  const coworkerService = createCoworkerService({
    store: agentProfileStore,
    allowPrivateHosts: config.computer?.allowPrivateHosts ?? false,
    allowedHosts: config.agentEndpointAllowedHosts,
    auditStore,
    ...(skillBaseline
      ? {
          installSkillBaseline: async (ownerUserId: string) => {
            const outcome = await installBaselineSkills({
              store: pluginStore,
              baseline: skillBaseline,
              userId: ownerUserId,
              actorFor: async (userId: string) => {
                const actor = await actorFor(userId);
                return { id: actor.id, isAdmin: actor.role === "admin" };
              },
              by: "skill-baseline",
            });
            if (outcome.installed.length || outcome.failed.length) {
              logger.info(
                JSON.stringify({
                  type: "skill-baseline-on-bot-created",
                  userId: ownerUserId,
                  installed: outcome.installed,
                  failed: outcome.failed,
                }),
              );
            }
          },
        }
      : {}),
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

  const agentPurge = createAgentPurge({
    database,
    reset: botReset,
    profilesDir: config.profilesDir,
    stopWorkers: async (agentId) => getWorkerService()?.stopForAgent(agentId),
    retirePanels: async (agentId) => getLivePanelService()?.retireBot(agentId),
    forgetComputer: async (agentId: string, actor: { id: string }) =>
      hasConfiguredComputer()
        ? computerGateway.forgetComputer(
            agentId,
            { id: actor.id },
            "机器人被删除，它的浏览器（配置文件、登录状态、接管记录）随之删除",
          )
        : { cleared: false },
  });

  return {
    handoffDesk,
    fleetAudit,
    coworkerService,
    botLifecycle,
    userPreferencesStore,
    primaryAgentService,
    agentPurge,
  };
}

/** Creates the governed turn runner wired with headless computer tool checks and model audit resolution. */
export function createGovernedTurnRunner(deps: {
  localBackend: LocalConversationBackend;
  componentStore: ComponentStore;
  auditStore: AuditStore;
  modelStack: ReturnType<typeof createModelRuntimeStack>;
  checkQuota: (ownerUserId: string) => Promise<void>;
  buildAgentFor: Parameters<typeof createTurnRunner>[0]["buildAgentFor"];
  hasConfiguredComputer: () => boolean;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  computerGateway: ComputerGateway;
  signInService: SignInService;
}) {
  const {
    localBackend,
    componentStore,
    auditStore,
    modelStack,
    checkQuota,
    buildAgentFor,
    hasConfiguredComputer,
    actorFor,
    agentProfileStore,
    computerGateway,
    signInService,
  } = deps;
  return createTurnRunner({
    conversations: localBackend.client,
    runner: localBackend.runner,
    components: { store: componentStore, auditStore },
    auditStore,
    resolveModelForAudit: async ({ agentId, model }) =>
      (await modelStack.resolveRuntimeConnectionForAgent(agentId, model)).model
        .defaultModel,
    checkQuota,
    buildAgentFor,
    toolsForTurn: async ({ ownerUserId, agentId, initiator }) => {
      if (!hasConfiguredComputer()) return [];
      const actor = await actorFor(ownerUserId);
      const profile = await agentProfileStore.get(actor, agentId);
      if (!profile) throw new Error("That Bot is not available to this owner.");
      if (!canUseComputer(profile, actor)) return [];
      return createHeadlessComputerTools({
        gateway: computerGateway,
        botId: agentId,
        actor: { id: actor.id, userId: actor.id, initiator },
        auditStore,
        signIn: signInService,
      });
    },
  });
}
