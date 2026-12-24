import { z } from "zod";
import {
  proposedSkillSchema,
  savedSkillAnswer,
} from "../../../shared/skill-authoring";
import {
  createExecutionNodeStore,
  createPgExecutionNodeStorage,
} from "../admin/execution-node-store";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import type { DeliveryNotificationSender } from "../approvals/runtime-hooks";
import type { ApprovalService } from "../approvals/service";
import {
  type AuditStore,
  createAuditStore,
  DEPLOYMENT_INITIATOR,
  PERSON_INITIATOR,
  recordAuditEvent,
} from "../audit";
import type { ChannelStore } from "../channels/routes";
import { withComputerActivity } from "../computer/activity-recorder";
import {
  createActivityStore as createComputerActivityStore,
  installActivityStore,
} from "../computer/activity-store";
import { createComputerGateway } from "../computer/gateway";
import { createPageFrameStore } from "../computer/page-frames";
import { startPolicyListener } from "../computer/policy-listener";
import {
  NO_NETWORK_POLICY,
  withPolicyPushOnWake,
} from "../computer/policy-network";
import {
  createPolicyStore,
  DEFAULT_ACTION_POLICY,
} from "../computer/policy-store";
import {
  createComputerProvider,
  createDynamicExecutionNodeProvider,
  describeComputerIsolation,
} from "../computer/provider";
import { createSnapshotStore } from "../computer/snapshot-store";
import type { DeploymentConfig } from "../config";
import { createConversationInteractions } from "../conversations/interactions";
import type { Database } from "../db/client";
import type { DatabaseNotificationDriver } from "../db/listener";
import type { DeliveryStore } from "../delivery/store";
import { logger } from "../lib/logger";
import { createSignInNotifier, createSignInResumer } from "../passwords/resume";
import { createSignInService } from "../passwords/service";
import { createPasswordStore } from "../passwords/store";
import {
  createAppPackageStore,
  createPgAppPackageStorage,
} from "../plugins/app-package";
import { createAppSandboxRunner } from "../plugins/app-sandbox-runner";
import { useComposioClient } from "../plugins/composio";
import { createComposioClient } from "../plugins/composio-adapter";
import { backfillComposioLogos } from "../plugins/logos";
import {
  createMcpEnhancementStore,
  createPgMcpEnhancementStorage,
  extractValidatedMcpImages,
} from "../plugins/mcp-enhancements";
import { createMcpHealthStore } from "../plugins/mcp-health";
import { redirectUriFor } from "../plugins/oauth";
import { createPluginStore } from "../plugins/store";
import { createPrivateShareCheck } from "../proactive/private-share";
import { createResponsibilityBindingStore } from "../responsibilities/bindings";
import {
  createEmailTriggerRoutes,
  createSnsVerifier,
  fetchText as fetchSnsText,
  inboundEmailConfigFromEnv,
} from "../responsibilities/email";
import type { ResponsibilityEngine } from "../responsibilities/engine";
import {
  createSlackTriggerIngest,
  slackAccessFrom,
  useSlackTriggerIngest,
} from "../responsibilities/slack";
import { createResponsibilityStore } from "../responsibilities/store";
import { createTriggerIngressRoutes } from "../responsibilities/trigger-routes";
import { useTriggerTools } from "../responsibilities/trigger-tools";
import { createTriggerStore } from "../responsibilities/triggers";
import { enforceSkillSafety } from "../skills-chisa/tools";
import type {
  ConfirmationsService,
  FullCredentialStore,
  TurnRunnerFn,
} from "./service-types";
/**
 * Initializes the computer execution node/provider/gateway stack, plugin/Composio store,
 * sign-in service, responsibility trigger stores, and conversation interactions.
 */
export async function createPlatformInfrastructure(deps: {
  config: DeploymentConfig;
  database: Database;
  notificationDriver?: DatabaseNotificationDriver;
  credentialStore: FullCredentialStore;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  auditStore: AuditStore;
  confirmations: ConfirmationsService;
  approvalService: ApprovalService;
  confirmAwareGate: ApprovalService["gate"];
  actorFor: (userId: string) => Promise<AgentActor>;
  getDeliveryNotifications: () => DeliveryNotificationSender;
  getDeliveryStore: () => DeliveryStore;
  getResponsibilityEngine: () => ResponsibilityEngine;
  getApprovalContinuationRunner: () => TurnRunnerFn;
}) {
  const {
    config,
    database,
    notificationDriver,
    credentialStore,
    agentProfileStore,
    channelStore,
    auditStore,
    confirmAwareGate,
    approvalService,
    actorFor,
    getDeliveryNotifications,
    getDeliveryStore,
    getResponsibilityEngine,
    getApprovalContinuationRunner,
  } = deps;

  const executionNodeStore = createExecutionNodeStore({
    storage: createPgExecutionNodeStorage(database),
    encryptionKey: config.keyEncryptionKey,
    auditStore: createAuditStore(database),
    staticFallbackProvider: config.computer?.provider ?? null,
  });
  await executionNodeStore.ensure();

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
  const resolveComputerAllowPrivateTransport = (): boolean => {
    const active = executionNodeStore.getActiveSync();
    return active ? active.allowPrivateNetwork : true;
  };
  const staticComputerProvider = config.computer
    ? createComputerProvider(config.computer)
    : undefined;
  const hasConfiguredComputer = (): boolean =>
    Boolean(staticComputerProvider || executionNodeStore.getActiveSync());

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

  const policyStore = createPolicyStore(
    config.computer?.policy ?? DEFAULT_ACTION_POLICY,
    database,
  );
  const policySource = await policyStore.load();
  const policyListener = await startPolicyListener(
    config.databaseUrl,
    policyStore,
    notificationDriver ? { notificationDriver } : {},
  );
  const pageFrameStore = createPageFrameStore(database);

  const computerActivityStore = createComputerActivityStore(
    database,
    config.databaseUrl,
    notificationDriver ? { notificationDriver } : {},
  );
  installActivityStore(computerActivityStore);

  const computerGateway = withComputerActivity(
    createComputerGateway({
      provider: computerProvider,
      auditStore,
      approvalGate: confirmAwareGate,
      policy: () => policyStore.get(),
      snapshots: createSnapshotStore(database),
      pageFrames: pageFrameStore,
      allowPrivateHosts: resolveComputerAllowPrivateHosts,
      allowPrivateTransport: resolveComputerAllowPrivateTransport,
      token: resolveComputerToken,
    }),
    { pageFrames: pageFrameStore },
  );

  const composio = config.composioApiKey
    ? createComposioClient(config.composioApiKey)
    : null;
  if (composio) useComposioClient(composio.actions);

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

  const signInService = createSignInService({
    store: createPasswordStore(database),
    gateway: computerGateway,
    encryptionKey: config.keyEncryptionKey,
    auditStore,
    notify: createSignInNotifier({
      database,
      appUrl: config.appUrl,
      notify: (scope, input) => getDeliveryNotifications()(scope, input),
    }),
    onResolved: (request) =>
      createSignInResumer({
        database,
        resumeResponsibility: (owner, runId, result) =>
          responsibilityStore.resumeWaiting(owner, runId, result),
        continueTurn: ({ ownerUserId, botId, snapshot, result, messageId }) =>
          getApprovalContinuationRunner()({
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
  });

  const mcpEnhancementStore = createMcpEnhancementStore({
    storage: createPgMcpEnhancementStorage(database),
    encryptionKey: config.keyEncryptionKey,
  });
  const mcpHealthStore = createMcpHealthStore(database);
  await mcpHealthStore.ensure();
  const appPackageStore = createAppPackageStore({
    storage: createPgAppPackageStorage(database),
    encryptionKey: config.keyEncryptionKey,
    auditStore,
  });
  const appSandboxRunner = createAppSandboxRunner({
    store: appPackageStore,
    extractImages: (content) => extractValidatedMcpImages(content).images,
  });

  const pluginStore = createPluginStore({
    database,
    auditStore,
    credentials: credentialStore,
    encryptionKey: config.keyEncryptionKey,
    policy: () => policyStore.get(),
    approvalGate: approvalService.gate,
    enhancements: mcpEnhancementStore,
    privateShareCheck: createPrivateShareCheck({
      approvals: approvalService.store,
    }),
    redirectUri: config.publicUrl
      ? redirectUriFor(config.publicUrl)
      : undefined,
    broker: composio?.broker,
  });

  if (composio) {
    void backfillComposioLogos(database, composio.broker).catch(() => {
      logger.warn(
        "Composio app logos could not be updated. Existing icons remain available; missing logos will be retried on the next restart.",
      );
    });
  }

  const slackAccess = slackAccessFrom(async (ownerUserId, teamId) => {
    const bindings = await getDeliveryStore().listBindings(ownerUserId);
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
    ingest: (event: unknown) => getResponsibilityEngine().ingest(event),
    auditStore,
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
  useSlackTriggerIngest(
    createSlackTriggerIngest({ ...triggerIngressDeps, slackAccess }),
  );
  useTriggerTools({
    triggers: responsibilityTriggerStore,
    responsibilities: responsibilityStore,
    publicUrl: config.publicUrl ?? null,
    emailDomain: inboundEmail?.domain ?? null,
  });

  const conversationInteractions = createConversationInteractions(database, {
    saveSkill: async ({
      actor,
      values,
      proposed,
      transaction,
      afterCommit,
    }) => {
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

  void recordAuditEvent(auditStore, {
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

  const isolation = describeComputerIsolation(
    hasConfiguredComputer() ? computerProvider : undefined,
  );
  void recordAuditEvent(auditStore, {
    eventType: "computer.isolation_loaded",
    targetType: "computer",
    initiator: DEPLOYMENT_INITIATOR,
    payload: {
      isolation: isolation.isolation,
      note: isolation.note,
    },
  }).catch(() => undefined);
  logger.info(
    JSON.stringify({
      type: "computer-isolation",
      provider: hasConfiguredComputer() ? computerProvider.name : "none",
      isolation: isolation.isolation,
      ...(isolation.warning ? { warning: isolation.warning } : {}),
    }),
  );

  return {
    executionNodeStore,
    resolveComputerToken,
    hasConfiguredComputer,
    computerProvider,
    policyStore,
    policyListener,
    pageFrameStore,
    computerActivityStore,
    computerGateway,
    composio,
    signInService,
    mcpEnhancementStore,
    mcpHealthStore,
    appPackageStore,
    appSandboxRunner,
    pluginStore,
    responsibilityStore,
    responsibilityBindings,
    responsibilityTriggerStore,
    responsibilityTriggers,
    conversationInteractions,
  };
}
