import { sql } from "drizzle-orm";
import type { Hono as HonoApp, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { MAX_IMAGE_BYTES } from "../../shared/attachments";
import { createPlatformAdminRoutes } from "./admin/platform-routes";
import { computerAccessCheck } from "./agents/computer-access";
import type { AgentCoreEngineService } from "./agents/core-engine-service";
import type { AgentModelService } from "./agents/model-selection";
import {
  createPrimaryAgentService,
  type PrimaryAgentService,
} from "./agents/primary-agent-service";
import type { BotAccessCheck } from "./agents/profile-policy";
import type { AgentProfileStore } from "./agents/profile-store";
import { createAgentRoutes } from "./agents/routes";
import { withRequestTiming } from "./agents/run-timing";
import {
  createAgentToolCallRoute,
  type DeploymentToolCaller,
  type DeploymentToolCallInput,
} from "./agents/tool-call-route";
import { createApiVersionMiddleware } from "./api-version";
import type { AuditReader, AuditStore } from "./audit";
import { createAuditRetentionService } from "./audit-retention-setting";
import { createDevRequireUser } from "./auth/dev-actor";
import {
  type AppVariables,
  type AuthService,
  createRequireUser,
  type RoleRepository,
  requireAdmin,
} from "./auth/guards";
import { readRunningBuild, versionPayload } from "./build-info";
import type { ChannelEventHub } from "./channels/events";
import { type ChannelStore, createChannelRoutes } from "./channels/routes";
import type { ThreadIdentity } from "./channels/thread-identity";
import { createThreadRoutes } from "./channels/thread-routes";
import { createThreadReader } from "./channels/thread-status";
import { createComponentRoutes } from "./components/routes";
import type { SandboxedStore } from "./components/sandboxed";
import { createSandboxedRoutes } from "./components/sandboxed-routes";
import type { ComponentStore } from "./components/store";
import type { DemonstrationStore } from "./computer/demonstration-store";
import type { ComputerGateway } from "./computer/gateway";
import type { PageFrameStore } from "./computer/page-frames";
import type { PolicyStore } from "./computer/policy-store";
import { createComputerRoutes } from "./computer/routes";
import {
  configuredAuthProviders,
  type DeploymentConfig,
  localAuthCapabilities,
} from "./config";
import { createLocalConversationGuardMiddleware } from "./conversations/local-guard-middleware";
import type { CredentialAdminService } from "./credentials";
import { createCredentialRoutes } from "./credentials-routes";
import type { Database } from "./db/client";
import { mountDesktopConnectionFailure } from "./desktop-connection-failure";
import { createTranscriptionProvider } from "./dictation/provider";
import { createDictationRoutes } from "./dictation/routes";
import { markEventStreamUnbuffered } from "./event-stream-headers";
import { createExternalMcpRoutes } from "./external-api/mcp";
import {
  createApiTokenRoutes,
  createExternalApiRoutes,
} from "./external-api/routes";
import { createApiTokenStore } from "./external-api/token-store";
import { localizeMessageForRequest } from "./i18n";
import { logger } from "./lib/logger";
import { sseConnections } from "./lib/sse";
import type { LocalConversationBackend } from "./local-conversations";
import {
  createLocalMigrationRoutes,
  type LocalMigrationDeps,
} from "./local-migration";
import type { MagpieService } from "./magpie";
import type { ModelCatalogService } from "./model-catalog";
import { withModelConnectionScope } from "./model-connection-context";
import type { ModelSettingsService } from "./model-settings";
import { captureError } from "./observability/error-tracking";
import {
  normalizeRoute,
  renderPrometheusMetrics,
} from "./observability/metrics";
import {
  createRequestObservabilityMiddleware,
  requestIdFor,
} from "./observability/request-observability";
import { collectRuntimeMetrics } from "./observability/runtime-metrics";
import { createOrganizationRoutes } from "./organizations/routes";
import {
  createOrganizationStore,
  type OrganizationStore,
} from "./organizations/store";
import type { PanelServices } from "./panels/service";
import { createMeRoutes } from "./people/me-routes";
import type { OnboardingStore } from "./people/onboarding";
import type { PeopleStore } from "./people/store";
import type { ComposioBroker } from "./plugins/broker";
import { createPluginRoutes } from "./plugins/routes";
import type { PluginStore } from "./plugins/store";
import {
  type ModelProviderProxy,
  mountProviderOAuthProxy,
} from "./provider-oauth";
import { createQuotaRoutes } from "./quotas/routes";
import type { QuotaService } from "./quotas/service";
import { createApiRateLimitMiddleware } from "./rate-limit";
import {
  type CoworkerRouteDeps,
  mountAttachmentAndCoworkerRoutes,
} from "./runtime/app-coworker-routes";
import { mountStaticApp } from "./runtime/static-app";
import { cancelSchedulesForDeletedThreads } from "./schedules/service";
import {
  applySecurityHeaders,
  createPrincipalRateLimiter,
  requestIsHttps,
} from "./security/http-hardening";
import { createSandboxRenderRoutes } from "./security/sandbox-render";
import { createAgentCoreRoutes } from "./settings/agent-core-routes";
import { createPrimaryAgentRoutes } from "./settings/primary-agent-routes";
import type { PackageStatusReader } from "./tenant-package";
import { threadMessagesDelta } from "./thread-messages-delta";
import type { UserInstructionsStore } from "./user-instructions";
import type { UserPreferencesStore } from "./user-preferences";
import { userPreferencesRoutes } from "./user-preferences-routes";

const MULTIPART_FRAMING_ALLOWANCE = 64 * 1024;
export const UPLOAD_BODY_LIMIT_BYTES =
  MAX_IMAGE_BYTES + MULTIPART_FRAMING_ALLOWANCE;

export type { DeploymentToolCaller, DeploymentToolCallInput };

export function createApp(
  config: DeploymentConfig,
  auth?: AuthService,
  roleRepository?: RoleRepository,
  auditReader?: AuditReader,
  credentialService?: CredentialAdminService,
  packageStatusReader?: PackageStatusReader,
  conversationHandler?: HonoApp,
  computerGateway?: ComputerGateway,
  computerPolicy?: PolicyStore,
  agentProfileStore?: AgentProfileStore,
  channelStore?: ChannelStore,
  channelEvents?: ChannelEventHub,
  auditStore?: AuditStore,
  componentStore?: ComponentStore,
  pluginStore?: PluginStore,
  sandboxedStore?: SandboxedStore,
  threadIdentity?: ThreadIdentity,
  peopleStore?: PeopleStore,
  _removedIdentityProviders?: undefined,
  _intentRouter?: undefined,
  pageFrames?: PageFrameStore,
  _removedRoutineRunner?: unknown,
  _removedRoutineStore?: unknown,
  onboardingStore?: OnboardingStore,
  userInstructions?: UserInstructionsStore,
  attachmentDatabase?: Database,
  _removedHostAccessBroker?: unknown,
  desktopHostToken?: string,
  deploymentToolCaller?: DeploymentToolCaller,
  composio?: { broker: ComposioBroker },
  modelProviderProxy?: ModelProviderProxy,
  userPreferences?: UserPreferencesStore,
  _removedVoiceSessions?: undefined,
  _removedLearning?: undefined,
  coworker?: CoworkerRouteDeps,
  localBackend?: LocalConversationBackend,
  modelSettings?: ModelSettingsService,
  agentModels?: AgentModelService,
  modelCatalog?: ModelCatalogService,
  panels?: PanelServices,
  magpie?: MagpieService,
  options: {
    hasConfiguredComputer?: () => boolean;
    modelCatalogRefreshMinutes?: number;
    extraRoutes?: (deps: {
      requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
      // biome-ignore lint/suspicious/noExplicitAny: 各路由组 Env 不一致（有的挂了 AppVariables），any 是协变逃生口
    }) => Array<[path: string, routes: Hono<any>]>;
    singleUserGuard?: MiddlewareHandler<{ Variables: AppVariables }>;
    resolveSessionUserId?: (headers: Headers) => Promise<string | null>;
    primaryAgentService?: PrimaryAgentService;
    agentCoreService?: AgentCoreEngineService;
    quotaService?: QuotaService;
    demonstrationStore?: DemonstrationStore;
    dictation?: {
      isReady: () => Promise<boolean>;
      transcribe: (file: File, signal: AbortSignal) => Promise<string>;
    };
    localMigration?: LocalMigrationDeps;
    pingDatabase?: () => Promise<void>;
    organizationStore?: OrganizationStore;
  } = {},
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.onError((error, context) => {
    const requestId = requestIdFor(context.req.raw);
    captureError(error, {
      ...(requestId ? { requestId } : {}),
      method: context.req.method,
      path: context.req.path,
      status: 500,
    });
    if (requestId) context.header("x-request-id", requestId);
    return context.json(
      { error: "Internal Server Error", ...(requestId ? { requestId } : {}) },
      500,
    );
  });
  app.use("*", async (_context, next) => withModelConnectionScope(next));
  app.use("*", async (context, next) => {
    await next();
    applySecurityHeaders(context.res.headers, {
      https: requestIsHttps(context.req.raw.headers),
    });
  });
  app.use("*", createRequestObservabilityMiddleware());
  app.use("/api/*", createApiRateLimitMiddleware());
  app.use("/api/*", createApiVersionMiddleware());
  app.use("/api/*", async (context, next) => {
    const start = performance.now();
    await next();
    const durationMs = Math.round(performance.now() - start);
    const threshold = Number(process.env.CHISABOT_SLOW_REQUEST_MS ?? 1000);
    if (Number.isFinite(threshold) && threshold > 0 && durationMs > threshold) {
      logger.info(
        JSON.stringify({
          type: "slow-request",
          requestId: requestIdFor(context.req.raw) ?? null,
          method: context.req.method,
          path: context.req.path,
          route: context.req.routePath || normalizeRoute(context.req.path),
          durationMs,
        }),
      );
    }
  });

  const compressApi = compress();
  app.use("/api/*", async (context, next) => {
    if (context.req.path.startsWith("/api/conversations/")) return next();
    return compressApi(context, next);
  });

  mountDesktopConnectionFailure(app, desktopHostToken);
  mountProviderOAuthProxy(app, modelProviderProxy);

  const resolveRequestUserId = options.resolveSessionUserId
    ? (headers: Headers) =>
        options.resolveSessionUserId?.(headers) ?? Promise.resolve(null)
    : auth
      ? async (headers: Headers) =>
          (await auth.api.getSession({ headers }).catch(() => null))?.user
            ?.id ?? null
      : undefined;
  const openSingleUser = config.singleUser && !options.singleUserGuard && !auth;
  const isAuthenticatedRequest = async (headers: Headers): Promise<boolean> => {
    if (openSingleUser) return true;
    if (!resolveRequestUserId) return false;
    return Boolean(await resolveRequestUserId(headers).catch(() => null));
  };

  app.get("/health/live", (context) => context.json({ status: "ok" }));
  app.get("/health", async (context) => {
    const started = performance.now();
    const ping =
      options.pingDatabase ??
      (attachmentDatabase
        ? async () => {
            await attachmentDatabase.execute(sql`SELECT 1`);
          }
        : undefined);
    if (!ping) {
      return context.json({
        status: "ok",
        checks: { database: { ok: true, configured: false } },
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ping(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), 2000);
        }),
      ]);
      return context.json({
        status: "ok",
        checks: {
          database: {
            ok: true,
            latencyMs: Math.round(performance.now() - started),
          },
        },
      });
    } catch {
      return context.json(
        { status: "degraded", checks: { database: { ok: false } } },
        503,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  app.get("/api/version", async (context) => {
    context.header("Cache-Control", "no-store");
    const payload = versionPayload(readRunningBuild());
    if (!(await isAuthenticatedRequest(context.req.raw.headers))) {
      return context.json(payload);
    }
    return context.json({
      ...payload,
      ...(options.singleUserGuard && !config.desktopLocal
        ? { gatewayIdentity: true }
        : {}),
    });
  });

  app.get("/api/capabilities", async (context) => {
    const authProviders = configuredAuthProviders(config.auth);
    const localAuth = localAuthCapabilities(config.auth);
    context.header("Cache-Control", "no-store");
    if (!(await isAuthenticatedRequest(context.req.raw.headers))) {
      return context.json({
        mode: config.runtime.mode,
        deploymentMode: config.desktopLocal ? "desktop-local" : "server",
        authProviders,
        localAuth,
      });
    }
    const transcription = options.dictation
      ? await options.dictation.isReady().catch(() => false)
      : Boolean(config.transcription);
    return context.json({
      mode: config.runtime.mode,
      deploymentMode: config.desktopLocal ? "desktop-local" : "server",
      computerAvailable:
        options.hasConfiguredComputer?.() ?? Boolean(config.computer),
      updaterAvailable: !config.desktopLocal && Boolean(config.updaterDir),
      durableHistory: config.runtime.durableHistory,
      learning: false,
      generativeUi: config.generativeUi,
      replySources: config.replySources === true,
      accountsUi: config.accountsUi === true,
      extras: [...(config.extras ?? [])],
      transcription,
      authProviders,
      localAuth,
    });
  });

  app.on(["GET", "POST"], "/api/auth/*", async (context) => {
    if (!auth) {
      return context.json(
        { error: "No identity provider is configured." },
        503,
      );
    }
    return auth.handler(context.req.raw);
  });

  const authenticationUnavailable: MiddlewareHandler<{
    Variables: AppVariables;
  }> = async (context) =>
    context.json({ error: "No identity provider is configured." }, 503);
  const requireUser = config.singleUser
    ? (options.singleUserGuard ?? createDevRequireUser())
    : auth && roleRepository
      ? createRequireUser(auth, roleRepository)
      : authenticationUnavailable;

  app.route("/api/sandbox/render", createSandboxRenderRoutes(requireUser));
  app.get("/metrics", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    context.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    const runtimeLines = await collectRuntimeMetrics(attachmentDatabase);
    return context.body(
      renderPrometheusMetrics({
        extra: [
          "# HELP chisabot_sse_connections_active Active SSE/WS connections.",
          "# TYPE chisabot_sse_connections_active gauge",
          `chisabot_sse_connections_active ${sseConnections.totalCount()}`,
          ...runtimeLines,
        ],
      }),
    );
  });

  const jsonWriteBodyLimit = bodyLimit({
    maxSize: 256 * 1024,
    onError: (context) =>
      context.json(
        { error: localizeMessageForRequest(context.req.raw, "请求体过大。") },
        413,
      ),
  });
  const agentToolBodyLimit = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (context) =>
      context.json(
        {
          error: localizeMessageForRequest(
            context.req.raw,
            "工具调用请求体过大。",
          ),
        },
        413,
      ),
  });
  const conversationRunBodyLimit = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (context) =>
      context.json(
        { error: localizeMessageForRequest(context.req.raw, "请求体过大。") },
        413,
      ),
  });

  app.route(
    "/api/audio",
    createDictationRoutes(
      requireUser,
      options.dictation ??
        (config.transcription
          ? createTranscriptionProvider(config.transcription)
          : undefined),
    ),
  );

  app.route(
    "/",
    createMeRoutes({
      requireUser,
      jsonWriteBodyLimit,
      onboardingStore,
      userInstructions,
      auditStore,
      database: attachmentDatabase,
    }),
  );

  const organizationStore =
    options.organizationStore ??
    (attachmentDatabase
      ? createOrganizationStore(attachmentDatabase, { auditStore })
      : undefined);
  app.route(
    "/",
    createOrganizationRoutes({
      requireUser,
      jsonWriteBodyLimit,
      store: organizationStore,
      baseUrl: config.appUrl,
    }),
  );

  const lifecycleStore = coworker?.lifecycle?.lifecycle;
  const primaryAgentService =
    options.primaryAgentService ??
    (userPreferences && agentProfileStore
      ? createPrimaryAgentService({
          userPreferences,
          agentProfileStore,
          ...(lifecycleStore
            ? {
                isPaused: async (userId: string, agentId: string) =>
                  (await lifecycleStore.get(userId, agentId)).paused,
              }
            : {}),
        })
      : undefined);

  app.route(
    "/api/settings/preferences",
    userPreferencesRoutes(requireUser, userPreferences, {
      ...(primaryAgentService
        ? {
            validateMainBot: (actor, agentId) =>
              primaryAgentService.validateCandidate(actor, agentId),
          }
        : {}),
    }),
  );
  app.route(
    "/api/settings/primary-agent",
    createPrimaryAgentRoutes({
      requireUser,
      ...(primaryAgentService ? { primaryAgentService } : {}),
      ...(config.managedAgent?.endpoint !== undefined
        ? { managedAgentEndpoint: config.managedAgent.endpoint.toString() }
        : {}),
      ...(auditStore ? { auditStore } : {}),
    }),
  );
  app.route(
    "/api/settings/agent-core",
    createAgentCoreRoutes({
      requireUser,
      ...(options.agentCoreService
        ? { agentCoreService: options.agentCoreService }
        : {}),
    }),
  );

  app.route(
    "/",
    createPlatformAdminRoutes({
      requireUser,
      jsonWriteBodyLimit,
      auditReader,
      auditStore,
      database: attachmentDatabase,
      modelCatalog,
      magpie,
      modelSettings,
      agentModels,
      agentCoreService: options.agentCoreService,
      packageStatusReader,
      modelCatalogRefreshMinutes: options.modelCatalogRefreshMinutes,
      auth,
      config,
    }),
  );

  if (attachmentDatabase) {
    app.route(
      "/api/admin/audit-retention",
      createAuditRetentionService({
        database: attachmentDatabase,
        envDays: config.auditRetentionDays,
        auditStore,
      }).routes(requireUser),
    );
  }

  app.route(
    "/",
    createQuotaRoutes({
      requireUser,
      jsonWriteBodyLimit,
      quotaService: options.quotaService,
      peopleStore,
      auditStore,
    }),
  );

  app.route(
    "/api/admin/credentials",
    createCredentialRoutes({
      requireUser,
      jsonWriteBodyLimit,
      credentialService,
    }),
  );

  if (conversationHandler) {
    app.use("/api/conversations/*", markEventStreamUnbuffered);
    app.use("/api/conversations/*", (_context, next) =>
      withRequestTiming(() => next()),
    );
    app.use("/api/conversations/*", async (context, next) => {
      if (
        context.req.method === "POST" &&
        /^\/api\/conversations\/(?:agent\/[^/]+\/run|[^/]+\/commands)$/.test(
          context.req.path,
        )
      ) {
        return conversationRunBodyLimit(context, next);
      }
      return next();
    });
    app.use("/api/conversations/*", threadMessagesDelta);
    if (config.runtime.mode === "local") {
      if (!localBackend)
        throw new Error("The local conversation backend is required.");
      app.use(
        "/api/conversations/*",
        requireUser,
        createLocalConversationGuardMiddleware({
          localBackend,
          agentProfileStore,
        }),
      );
    }
    app.route("/", conversationHandler);
  }

  const canUseBot: BotAccessCheck = agentProfileStore
    ? async (actor, botId) =>
        (await agentProfileStore.get(actor, botId)) !== null
    : async () => true;

  if (computerGateway && computerPolicy) {
    app.route(
      "/api/computers",
      createComputerRoutes(
        computerGateway,
        computerPolicy,
        requireUser,
        agentProfileStore ? computerAccessCheck(agentProfileStore) : canUseBot,
        pageFrames,
        auditReader,
        agentProfileStore
          ? async (actor, botId) => {
              const profile = await agentProfileStore.get(actor, botId);
              if (profile) return { name: profile.name };
              const record = await agentProfileStore.record?.(botId);
              return record && !record.deleted ? { name: record.name } : null;
            }
          : undefined,
        options.demonstrationStore,
      ),
    );
  }

  if (agentProfileStore) {
    const coreService = options.agentCoreService;
    app.route(
      "/api/agents",
      createAgentRoutes(
        agentProfileStore,
        requireUser,
        config.computer?.allowPrivateHosts ?? false,
        auditStore,
        config.agentEndpointAllowedHosts,
        pluginStore
          ? {
              enabled:
                config.handoff.maxDepth > 0 && config.handoff.maxPerRun > 0,
              reachableFrom: (agentId) =>
                pluginStore.botsReachableFrom(agentId),
              canHandOn: (agentId) => pluginStore.agentCanHandOn(agentId),
            }
          : undefined,
        config.managedAgent?.endpoint !== undefined,
        config.managedAgent?.endpoint?.toString(),
        coworker?.lifecycle?.purge,
        coreService
          ? (actor, bots) => coreService.summarizeBotsForActor(actor, bots)
          : undefined,
      ),
    );
  }

  if (panels) app.route("/api/panels", panels.routes(requireUser));
  if (channelStore) {
    app.route(
      "/api/channels",
      createChannelRoutes(
        channelStore,
        requireUser,
        channelEvents,
        auditStore,
        attachmentDatabase,
        primaryAgentService,
        // D11 / OpenBot #39691 同族：频道软删时停收尾——停止进行中回合 + 取消挂载例程，
        // 与单聊线程删除的生命周期处理对齐。缺 localBackend（非 local 运行时模式）时退化为仅盖 deletedAt。
        localBackend && attachmentDatabase
          ? {
              stopActiveTurn: async (threadId) => {
                await localBackend.control.stop({ threadId }).catch(() => {});
              },
              cancelSchedules: (ownerUserId, threadIds) =>
                cancelSchedulesForDeletedThreads(
                  attachmentDatabase.$client,
                  ownerUserId,
                  threadIds,
                ),
            }
          : undefined,
      ),
    );
  }

  mountAttachmentAndCoworkerRoutes(app, {
    requireUser,
    canUseBot,
    agentProfileStore,
    attachmentDatabase,
    uploadBodyLimitBytes: UPLOAD_BODY_LIMIT_BYTES,
    attachmentsUserQuotaBytes: config.attachmentsUserQuotaBytes,
    coworker,
  });

  if (componentStore) {
    app.route(
      "/api/components",
      createComponentRoutes(
        componentStore,
        requireUser,
        auditStore,
        canUseBot,
        sandboxedStore,
      ),
    );
  }

  if (pluginStore) {
    const resolveSessionUserId = options.resolveSessionUserId
      ? (request: Request) =>
          options.resolveSessionUserId?.(request.headers) ??
          Promise.resolve(null)
      : auth
        ? async (request: Request) =>
            (
              await auth.api
                .getSession({ headers: request.headers })
                .catch(() => null)
            )?.user?.id ?? null
        : options.singleUserGuard || !config.singleUser
          ? async () => null
          : undefined;
    app.route(
      "/api/plugins",
      createPluginRoutes(
        pluginStore,
        requireUser,
        canUseBot,
        {
          encryptionKey: config.keyEncryptionKey,
          personHasAccess: async (userId) => {
            if (!peopleStore) return false;
            const person = await peopleStore.find(userId);
            return person !== undefined && !person.revoked;
          },
          botsMayCallBack: Boolean(config.agentToolToken),
          publicUrl: config.publicUrl,
          appUrl: config.appUrl,
          ...(resolveSessionUserId ? { resolveSessionUserId } : {}),
        },
        composio,
      ),
    );
  }

  if (pluginStore || deploymentToolCaller) {
    app.route(
      "/api/agent-tools",
      createAgentToolCallRoute({
        agentToolBodyLimit,
        encryptionKey: config.keyEncryptionKey,
        legacyToken: config.agentToolToken ?? "",
        agentProfileStore,
        auditStore,
        pluginStore,
        deploymentToolCaller,
      }),
    );
  }

  if (sandboxedStore) {
    app.route(
      "/api/sandboxed",
      createSandboxedRoutes(sandboxedStore, requireUser),
    );
  }

  if (threadIdentity) {
    if (!localBackend) {
      throw new Error("The local conversation backend is required.");
    }
    app.route(
      "/api/threads",
      createThreadRoutes(
        threadIdentity,
        requireUser,
        createThreadReader(localBackend.client),
      ),
    );
  }

  if (config.desktopLocal && options.localMigration) {
    app.route(
      "/api/local/migration",
      createLocalMigrationRoutes(options.localMigration, requireUser),
    );
  }

  const externalApiTokenStore = attachmentDatabase
    ? createApiTokenStore(attachmentDatabase)
    : undefined;
  app.route(
    "/api/settings/api-tokens",
    createApiTokenRoutes({
      config,
      database: attachmentDatabase,
      requireUser,
      ...(auditStore ? { auditStore } : {}),
    }),
  );
  const externalApiRateLimiter =
    config.externalApi.rateLimitPerMinute > 0
      ? createPrincipalRateLimiter({
          limit: config.externalApi.rateLimitPerMinute,
          windowMs: 60_000,
        })
      : null;
  const externalApiDeps = {
    config,
    database: attachmentDatabase,
    limiter: externalApiRateLimiter,
    ...(externalApiTokenStore ? { tokenStore: externalApiTokenStore } : {}),
    ...(auditStore ? { auditStore } : {}),
    ...(roleRepository ? { roleRepository } : {}),
    ...(conversationHandler ? { conversationHandler } : {}),
    ...(localBackend ? { localBackend } : {}),
    ...(agentProfileStore ? { agentProfileStore } : {}),
  };
  app.route("/api/v1", createExternalApiRoutes(externalApiDeps));
  app.route("/api/mcp", createExternalMcpRoutes(externalApiDeps));

  for (const [path, routes] of options.extraRoutes?.({ requireUser }) ?? []) {
    app.route(path, routes);
  }

  if (config.appDistDir) {
    mountStaticApp(app, config.appDistDir);
  }

  return app;
}
