import { configureBotLifecycle } from "../agents/lifecycle";
import { createBotReset } from "../agents/lifecycle-reset";
import { createAgentProfileStore } from "../agents/profile-store";
import {
  createRuntimeAgentLoader,
  createRuntimeSingleAgentLoader,
} from "../agents/runtime-agents";
import { createSourceResolvers } from "../agents/turn-tool-assembly";
import { createWakeUpStore } from "../agents/wake-up";
import { createAuditStore } from "../audit";
import { createAuth } from "../auth";
import { buildDesktopLocalAllowedOrigins } from "../auth/desktop-local-guard";
import { DEV_ACTOR, initializeDevActorUser } from "../auth/dev-actor";
import { gatewaySecretFromEnvironment } from "../auth/gateway-identity";
import {
  createActorIdentityResolvers,
  createGatewayProvisioner,
} from "../auth/gateway-provision";
import { type AuthService, createRoleRepository } from "../auth/guards";
import { readRunningBuild } from "../build-info";
import {
  type AccountSignalKind,
  type ChannelActivityEvent,
  createChannelEventHub,
  publishChannelAccountSignal,
  startChannelActivityListener,
} from "../channels/events";
import { createChannelStore } from "../channels/routes";
import { createThreadIdentity } from "../channels/thread-identity";
import { createSandboxedStore } from "../components/sandboxed";
import { createComponentStore } from "../components/store";
import type { DeploymentConfig } from "../config";
import { createCredentialStore } from "../credentials";
import {
  assertDataFormatTableReadable,
  writeDataFormatTable,
} from "../data-format";
import { notifyDatabaseTopic } from "../db/listener";
import { isPgliteUrl } from "../db/pglite-client";
import { createForegroundRegistry } from "../delivery/foreground-registry";
import type { ReplyNotifier } from "../delivery/reply-notifier";
import { createDeliveryStore } from "../delivery/store";
import { logger } from "../lib/logger";
import { createLocalConversations } from "../local-conversations";
import {
  acquireSingleInstanceLease,
  readSingleInstanceMode,
} from "../ops/single-instance";
import {
  createOrganizationStore,
  ensureOrganizationMemberships,
} from "../organizations/store";
import { createPeopleStore } from "../people/store";
import type { PluginStore } from "../plugins/store";
import { createPgQuotaStorage, createQuotaService } from "../quotas/service";
import { loadTenantPackage, synchronizeTenantPackage } from "../tenant-package";
import {
  type HermeticReplayHandle,
  startHermeticReplayModelServer,
} from "../testing/hermetic-replay-model";
import { createUserInstructionsStore } from "../user-instructions";
import { createWorkflowStore } from "../workflows/store";
import { resolveDshRoot } from "./agent-core-wiring";
import type { ChisaBotServerHost } from "./host";
/** Initializes database, identity, core stores, channel event hub, and tenant package. */
export async function bootCoreFoundation(deps: {
  host: ChisaBotServerHost;
  config: DeploymentConfig;
  getReplyNotifier: () => ReplyNotifier | undefined;
  getPluginStore: () => PluginStore | undefined;
}) {
  const { host, config, getReplyNotifier, getPluginStore } = deps;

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

  const {
    db: database,
    notificationDriver,
    close: closeDatabase,
  } = await host.createDatabase(config);
  const singleInstanceLease =
    isPgliteUrl(config.databaseUrl) || config.desktopLocal
      ? { acquired: true, mode: "off" as const, release: async () => {} }
      : await acquireSingleInstanceLease({
          databaseUrl: config.databaseUrl,
          mode: readSingleInstanceMode(config.environment),
        });
  if (!isPgliteUrl(config.databaseUrl)) {
    await assertDataFormatTableReadable(database.$client);
    await writeDataFormatTable(database.$client, readRunningBuild().version);
  }
  const localBackend = await createLocalConversations(database, {
    releaseLocksOnStart: config.releaseLocksOnStart,
    deletionCascade: {
      // 与 createDshCoreInfrastructure 解析出的根是同一套纯配置逻辑（resolveDshRoot 无状态），
      // 提前解析用于删除穿透；targetsFile 静态部署解析为 undefined 时穿透退化为仅库内删除。
      dshRoot: resolveDshRoot(
        config,
        config.dshKernel?.targetsFile ??
          (config.environment.CHISABOT_DSH_TARGETS_FILE?.trim() || undefined),
      ),
    },
  });
  configureBotLifecycle({ database });
  await initializeDevActorUser(database, config.singleUser);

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
  const tenantPackage = await loadTenantPackage(
    config.tenantPackageDirectory,
    config.environment,
  );
  const threadIdentity = createThreadIdentity(
    config.deploymentId ?? tenantPackage.tenantId,
  );
  const channelStore = createChannelStore(
    database,
    agentProfileStore,
    threadIdentity,
    { localConversations: config.runtime.mode === "local" },
  );

  const foregroundRegistry = createForegroundRegistry({
    hasUserLiveConnection: (userId) =>
      channelEvents.connectionCount(userId) > 0,
  });
  const channelEvents = createChannelEventHub({
    onConnection: (userId, deviceId) =>
      foregroundRegistry.trackConnection(userId, deviceId),
    onActivity: (event: ChannelActivityEvent) => {
      const replyNotifierRef = getReplyNotifier();
      if (
        !replyNotifierRef ||
        !event.lastMessageAgentId ||
        !event.lastMessage ||
        !event.lastMessageAt ||
        event.deleted ||
        event.pinned !== undefined ||
        event.busy !== undefined ||
        event.summary !== undefined
      )
        return;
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
    },
  });
  const publishAccountSignal = (userId: string, kind: AccountSignalKind) => {
    void publishChannelAccountSignal(
      (topic, payload) => notifyDatabaseTopic(database, topic, payload),
      channelEvents,
      userId,
      kind,
    );
  };

  const botReset = createBotReset({
    database,
    softDeleteChannel: (actor, channelId) =>
      channelStore.softDelete(actor, channelId),
  });
  const componentStore = createComponentStore(database);
  const channelActivityListener = await startChannelActivityListener(
    config.databaseUrl,
    channelEvents,
    notificationDriver ? { notificationDriver } : {},
  );
  const roleRepository = createRoleRepository(database);

  const gatewaySecret = config.singleUser
    ? gatewaySecretFromEnvironment(config.environment)
    : undefined;
  const { gatewayRoleCoordinator, provisionGatewayUser } =
    createGatewayProvisioner(database);
  if (gatewaySecret)
    logger.info(JSON.stringify({ type: "gateway-identity", enabled: true }));

  let auth: AuthService | undefined;
  const identity = createActorIdentityResolvers({
    config,
    desktopLocalAllowedOrigins,
    gatewaySecret,
    roleRepository,
    getAuth: () => auth,
    provisionGatewayUser,
  });

  const loadAgentsForActor = createRuntimeAgentLoader(
    database,
    agentVault,
    config.managedAgent,
  );
  const loadAgentForActor = createRuntimeSingleAgentLoader(
    database,
    agentVault,
    config.managedAgent,
  );
  await synchronizeTenantPackage(database, tenantPackage);

  const peopleStore = createPeopleStore(
    database,
    config.auth?.initialAdminEmails ?? [],
    (userId, by) => {
      const pluginStoreRef = getPluginStore();
      if (!pluginStoreRef) throw new Error("pluginStore not initialized");
      return pluginStoreRef.retireConnectionsFor(userId, by);
    },
  );
  const bootAuditStoreForOrg = createAuditStore(database);
  const organizationStore = createOrganizationStore(database, {
    auditStore: bootAuditStoreForOrg,
  });
  await organizationStore.ensureDefaultOrganization(
    config.singleUser ? { ownerUserId: DEV_ACTOR.id } : undefined,
  );
  await ensureOrganizationMemberships(database);
  auth = config.auth
    ? createAuth(
        config,
        database,
        (email) => peopleStore.isRevoked(email),
        createAuditStore(database),
      )
    : undefined;

  const bootAuditStore = createAuditStore(database);
  const sandboxedStore = createSandboxedStore(database, bootAuditStore);
  const workflowStore = createWorkflowStore(database);
  const deliveryStore = createDeliveryStore(database);
  const userInstructionsStore = createUserInstructionsStore(database);
  const wakeUpStore = createWakeUpStore(database, {
    auditStore: bootAuditStore,
  });
  const quotaService = createQuotaService(createPgQuotaStorage(database));
  const checkTurnQuota = async (ownerUserId: string) => {
    const actor = await identity.actorFor(ownerUserId);
    await quotaService.checkAdmission(actor.id, actor.role === "admin");
  };
  const sources = createSourceResolvers(database);

  process.on("unhandledRejection", (reason) => {
    logger.error(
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

  const dshGatewayUrl =
    config.dshKernel?.gatewayUrl ??
    (config.environment.CHISABOT_DSH_TOOL_GATEWAY_URL?.trim().replace(
      /\/+$/,
      "",
    ) ||
      `http://127.0.0.1:${config.port}/api/internal/dsh-tools`);

  const hermeticReplay: HermeticReplayHandle | undefined = config.hermeticReplay
    ?.enabled
    ? await startHermeticReplayModelServer({
        gate: {
          environment: config.environment,
          bindHost: config.bindHost,
          databaseUrl: config.databaseUrl,
          singleUser: config.singleUser,
          hasAuth: config.auth !== undefined,
        },
      })
    : undefined;

  return {
    dshGatewayUrl,
    hermeticReplay,
    desktopLocalAllowedOrigins,
    database,
    notificationDriver,
    closeDatabase,
    singleInstanceLease,
    localBackend,
    credentialStore,
    agentProfileStore,
    tenantPackage,
    threadIdentity,
    channelStore,
    foregroundRegistry,
    channelEvents,
    publishAccountSignal,
    botReset,
    componentStore,
    channelActivityListener,
    roleRepository,
    gatewaySecret,
    gatewayRoleCoordinator,
    provisionGatewayUser,
    auth,
    identity,
    loadAgentsForActor,
    loadAgentForActor,
    peopleStore,
    organizationStore,
    bootAuditStore,
    sandboxedStore,
    workflowStore,
    deliveryStore,
    userInstructionsStore,
    wakeUpStore,
    quotaService,
    checkTurnQuota,
    sources,
  };
}
