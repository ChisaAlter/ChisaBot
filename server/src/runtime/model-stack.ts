import { MEMORY_REVIEW_LIMITS } from "../../../shared/memory-notes";
import {
  type ModelScenarioRoutingConfig,
  resolveScenarioRoute,
  type ScenarioRouteEventInput,
} from "../../../shared/model-scenario-routing";
import { selectActiveDefaultModel } from "../../../shared/model-selection";
import {
  createHarnessSettingsService,
  createPgHarnessSettingsStorage,
} from "../admin/harness-settings";
import { createAdaptiveRouter } from "../agents/adaptive-router";
import { createContextPolicyStore } from "../agents/context-policy-store";
import {
  createHistorySummaryModelService,
  createHistorySummaryModelStore,
} from "../agents/history-summary-settings";
import {
  clearModelPlanUnavailable,
  isModelPlanUnavailable,
} from "../agents/model-fallback";
import {
  createModelFallbackService,
  createModelFallbackStore,
} from "../agents/model-fallback-settings";
import { createModelObservationService } from "../agents/model-observation";
import {
  createScenarioRoutingService,
  createScenarioRoutingStore,
} from "../agents/model-scenario-routing";
import { createAgentModelService } from "../agents/model-selection";
import type { AgentProfileStore } from "../agents/profile-store";
import { createPgRoutingLogStorage } from "../agents/routing-log";
import {
  createBackgroundCognitionCompleter,
  createScenarioCompleter,
  resolveBackgroundCognitionChain,
} from "../agents/scenario-connection";
import { createPgScenarioRouteLogStorage } from "../agents/scenario-route-log";
import { readRunningBuild } from "../build-info";
import { createComposerAiSuggester } from "../composer/ai-suggestions";
import { createComposerService } from "../composer/index";
import { createInlineCompletionSuggester } from "../composer/inline-completion";
import {
  type DeploymentConfig,
  readConversationRuntimeEnvDefaults,
} from "../config";
import {
  normalizeModelBaseUrls,
  type RuntimeModelResolver,
  runtimeModelForEnvironment,
  setModelContextWindowResolver,
  setModelFallbackCatalog,
  setModelFallbackList,
  setModelFileResolver,
  setModelOutputLimitResolver,
  setModelSummaryThresholdResolver,
  setModelVisionResolver,
} from "../conversation-runtime";
import { createModelKeyPool } from "../conversations/key-pool";
import {
  createMidTurnTriageClassifier,
  TRIAGE_LLM_BUDGET_MS,
  TRIAGE_MAX_TOKENS,
} from "../conversations/mid-turn-triage";
import { resolveModelApiKey } from "../credentials";
import type { Database } from "../db/client";
import type { LocalConversationBackend } from "../local-conversations";
import { createAutoMagpieService } from "../magpie";
import { createModelCatalogService } from "../model-catalog";
import {
  resolveScopedAgentModel,
  resolveScopedAgentModelConnection,
  resolveScopedModelConnection,
} from "../model-connection-context";
import {
  createModelSettingsService,
  createModelSettingsStore,
  type ModelConnectionProjection,
  type ModelConnectionRuntime,
  type ModelSettingsService,
  modelPoolId,
} from "../model-settings";
import {
  createPgPromptWorkbenchStorage,
  createPromptWorkbenchStore,
} from "../prompts/workbench-store";
import { createModelCallMeter } from "../quotas/model-call-meter";
import type { QuotaService } from "../quotas/service";
import {
  createPgUsageBreakdownStorage,
  createUsageBreakdownService,
} from "../quotas/usage-breakdown";
import {
  createModelCompleter,
  type ModelCompleterContext,
} from "../routing/model";
import { createSystemUpdateService } from "../system-update";
import type { TenantPackage } from "../tenant-package";
import type { HermeticReplayHandle } from "../testing/hermetic-replay-model";
import type { FullCredentialStore } from "./service-types";

export type ModelRuntimeStack = ReturnType<typeof createModelRuntimeStack>;

/**
 * 解析直插分诊（triage）专用槽位的有序回退模型链：`triage → completion → default`。
 * 按序去重，确保未配置 `triage` 时优先复用低延迟的 `completion` 槽位，最后才回退部署默认模型。
 */
export function resolveTriageModelChain(
  config: ModelScenarioRoutingConfig | null | undefined,
  defaultModel: string,
): { chain: string[]; configured: boolean } {
  const triageRoute = config ? resolveScenarioRoute(config, "triage") : null;
  const completionRoute = config
    ? resolveScenarioRoute(config, "completion")
    : null;
  const triageModels = triageRoute
    ? [triageRoute.model, ...triageRoute.fallbacks].filter(Boolean)
    : [];
  const completionModels = completionRoute
    ? [completionRoute.model, ...completionRoute.fallbacks].filter(Boolean)
    : [];
  const raw = [
    ...triageModels,
    ...completionModels,
    ...(defaultModel.trim() ? [defaultModel.trim()] : []),
  ];
  const chain = raw.filter((id, index) => raw.indexOf(id) === index);
  return {
    chain,
    configured: triageModels.length > 0 || completionModels.length > 0,
  };
}

/**
 * 构造 `triage → completion → default` 专用低延迟 JSON 分诊模型调用链。
 * 若外部信号已超时中止则立即停止继续尝试，不浪费延迟预算。
 */
export function createTriageScenarioCompleter(options: {
  routing: { config(): Promise<ModelScenarioRoutingConfig> };
  baseConnection: RuntimeModelResolver;
  completerFor: (
    resolveConnection: RuntimeModelResolver,
  ) => (
    prompt: string,
    signal?: AbortSignal,
    context?: ModelCompleterContext,
  ) => Promise<string>;
  log?: (event: ScenarioRouteEventInput) => Promise<void> | void;
}): (
  prompt: string,
  signal?: AbortSignal,
  context?: ModelCompleterContext,
) => Promise<string> {
  return async (prompt, signal, context) => {
    signal?.throwIfAborted();
    const [baseConn, config] = await Promise.all([
      options.baseConnection(),
      options.routing.config().catch(() => null),
    ]);
    signal?.throwIfAborted();
    const { chain, configured } = resolveTriageModelChain(
      config,
      baseConn.model.defaultModel,
    );
    if (!chain.length) {
      return options.completerFor(options.baseConnection)(
        prompt,
        signal,
        context,
      );
    }
    let lastError: unknown = new Error("没有可用的直插分诊模型。");
    for (const [index, modelId] of chain.entries()) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("triage aborted");
      }
      const resolveConnection: RuntimeModelResolver = async () => {
        if (modelId === baseConn.model.defaultModel) return baseConn;
        return {
          ...baseConn,
          model: { ...baseConn.model, defaultModel: modelId },
        };
      };
      try {
        const text = await options.completerFor(resolveConnection)(
          prompt,
          signal,
          context,
        );
        void options
          .log?.({
            scenario: "triage",
            consumer: "triage",
            configured,
            chain,
            chosenModel: modelId,
            outcome:
              index === 0
                ? configured
                  ? "resolved"
                  : "inherited"
                : "fallback",
            detail:
              index === 0
                ? null
                : `分诊主模型 ${chain[0]} 不可用，已回退至链上第 ${index + 1} 位 ${modelId}。`,
          })
          ?.catch?.(() => {});
        return text;
      } catch (error) {
        lastError = error;
        if (signal?.aborted) break;
      }
    }
    void options
      .log?.({
        scenario: "triage",
        consumer: "triage",
        configured,
        chain,
        chosenModel: null,
        outcome: "failed",
        detail: "直插分诊模型链（triage → completion → default）全部调用失败。",
      })
      ?.catch?.(() => {});
    throw lastError;
  };
}

/**
 * Assembles the deployment's model connection pool, catalog, fallbacks, scenario routing,
 * composer/triage completers, Magpie integration, adaptive router, and observability stores.
 */
export function createModelRuntimeStack(deps: {
  config: DeploymentConfig;
  database: Database;
  tenantPackage: TenantPackage;
  credentialStore: FullCredentialStore;
  agentProfileStore: AgentProfileStore;
  localBackend: LocalConversationBackend;
  hermeticReplay?: HermeticReplayHandle;
  /** PERF-04：辅助 LLM 调用统一走配额与用量账本。 */
  quotaService?: QuotaService;
  resolveIsAdmin?: (userId: string) => Promise<boolean>;
}) {
  const {
    config,
    database,
    tenantPackage,
    credentialStore,
    agentProfileStore,
    localBackend,
    hermeticReplay,
  } = deps;

  const modelEnv: Record<string, string | undefined> = {
    ...config.environment,
  };
  normalizeModelBaseUrls(modelEnv);
  if (!config.desktopLocal) {
    normalizeModelBaseUrls();
  }
  const baseRuntimeModel = runtimeModelForEnvironment(
    tenantPackage.model,
    modelEnv,
  );
  const runtimeModel = hermeticReplay
    ? {
        provider: "openai" as const,
        defaultModel: hermeticReplay.modelId,
        baseUrl: hermeticReplay.baseUrl,
        useApiKey: true,
      }
    : baseRuntimeModel;

  const usageBreakdownService = createUsageBreakdownService(
    createPgUsageBreakdownStorage(database),
  );
  const modelCallMeter = createModelCallMeter({
    quota: deps.quotaService,
    usageBreakdown: usageBreakdownService,
    ...(deps.resolveIsAdmin ? { resolveIsAdmin: deps.resolveIsAdmin } : {}),
  });

  const resolveRuntimeModelApiKey = () =>
    hermeticReplay
      ? Promise.resolve(hermeticReplay.apiKey)
      : resolveModelApiKey({
          encryptionKey: config.keyEncryptionKey,
          reader: credentialStore,
          provider: runtimeModel.provider,
          keyId: tenantPackage.model.credentialSecretRef,
          environment: modelEnv,
        });

  const modelEnvDefaults = readConversationRuntimeEnvDefaults(modelEnv);
  const modelKeyPool = createModelKeyPool();
  const baseModelSettings = createModelSettingsService({
    store: createModelSettingsStore(database),
    encryptionKey: config.keyEncryptionKey,
    fallback: {
      provider: runtimeModel.provider,
      model: runtimeModel.defaultModel,
      baseUrl: hermeticReplay
        ? hermeticReplay.baseUrl
        : runtimeModel.provider === "anthropic"
          ? modelEnvDefaults.anthropicBaseUrl || "https://api.anthropic.com/v1"
          : modelEnvDefaults.openaiBaseUrl || "https://api.openai.com/v1",
    },
    fallbackApiKey: resolveRuntimeModelApiKey,
    keyPool: modelKeyPool,
  });
  const modelSettings: ModelSettingsService = hermeticReplay
    ? {
        get: async (): Promise<ModelConnectionProjection> => ({
          provider: "openai",
          model: hermeticReplay.modelId,
          baseUrl: hermeticReplay.baseUrl,
          useApiKey: true,
          hasApiKey: true,
          source: "environment",
        }),
        save: (input, actorUserId) =>
          baseModelSettings.save(input, actorUserId),
        test: async () => ({
          ok: true,
          message: "Hermetic replay loopback model is ready.",
          latencyMs: 1,
        }),
        discover: async () => ({
          ok: true,
          models: [
            {
              id: hermeticReplay.modelId,
              label: hermeticReplay.modelId,
              provider: "openai",
            },
          ],
          latencyMs: 1,
        }),
        resolve: async (): Promise<ModelConnectionRuntime> => ({
          provider: "openai",
          model: hermeticReplay.modelId,
          baseUrl: hermeticReplay.baseUrl,
          useApiKey: true,
          apiKey: hermeticReplay.apiKey,
          source: "saved",
        }),
      }
    : baseModelSettings;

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

  const magpie = createAutoMagpieService({
    environment: config.environment,
    updaterDir: config.updaterDir,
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
  magpie.onChange(() => modelCatalog.invalidate());

  setModelOutputLimitResolver(
    async (modelId) =>
      (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
        ?.maxOutputTokens,
  );
  setModelFallbackCatalog(async () => {
    const catalog = await modelCatalog.list();
    return { models: catalog.models, stale: catalog.stale };
  });

  const modelFallbacks = createModelFallbackService({
    store: createModelFallbackStore(database),
    catalog: async () => {
      const catalog = await modelCatalog.list();
      return { models: catalog.models, stale: catalog.stale };
    },
  });
  setModelFallbackList(() => modelFallbacks.models());

  const routingLogStorage = createPgRoutingLogStorage(database);
  const scenarioRouteLogStorage = createPgScenarioRouteLogStorage(database);
  const logScenarioRouteEvent = async (event: ScenarioRouteEventInput) => {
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

  const makeTextCompleter = (resolveConnection: RuntimeModelResolver) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "text",
      resolveConnection,
      resolveApiKey: resolveRuntimeModelApiKey,
      environment: modelEnv,
      meter: modelCallMeter,
      kind: "suggestions",
    });

  const composerSuggestModel = createScenarioCompleter({
    scenario: "suggestions",
    consumer: "suggestions",
    routing: scenarioRouting,
    baseConnection: resolveRuntimeConnection,
    completerFor: makeTextCompleter,
    log: logScenarioRouteEvent,
  });
  const composerCompletionModel = createScenarioCompleter({
    scenario: "completion",
    consumer: "completion",
    routing: scenarioRouting,
    baseConnection: resolveRuntimeConnection,
    completerFor: makeTextCompleter,
    log: logScenarioRouteEvent,
  });
  const composerService = createComposerService(database, {
    aiSuggester: createComposerAiSuggester({ completer: composerSuggestModel }),
    completionSuggester: createInlineCompletionSuggester(
      composerCompletionModel,
    ),
  });

  const makeTriageCompleter = (resolveConnection: RuntimeModelResolver) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "json",
      maxTokens: TRIAGE_MAX_TOKENS,
      disableThinking: true,
      timeoutMs: TRIAGE_LLM_BUDGET_MS,
      resolveConnection,
      resolveApiKey: resolveRuntimeModelApiKey,
      environment: modelEnv,
      meter: modelCallMeter,
      kind: "classifier",
      scenario: "triage",
    });

  const makeMemoryReviewCompleter = (resolveConnection: RuntimeModelResolver) =>
    createModelCompleter({
      model: runtimeModel,
      responseFormat: "json",
      maxTokens: 1200,
      timeoutMs: 30_000,
      resolveConnection,
      resolveApiKey: resolveRuntimeModelApiKey,
      environment: modelEnv,
      meter: modelCallMeter,
      kind: "summary",
      scenario: "memoryExtraction",
    });
  const memoryReviewModel = createBackgroundCognitionCompleter({
    scenario: "memoryExtraction",
    routing: scenarioRouting,
    baseConnection: resolveRuntimeConnection,
    completerFor: makeMemoryReviewCompleter,
    log: logScenarioRouteEvent,
  });
  const memoryReviewInputBudget = async () => {
    const config = await scenarioRouting.config().catch(() => null);
    const chain = resolveBackgroundCognitionChain(
      config,
      "memoryExtraction",
    ).chain;
    const modelId =
      chain[0] ?? (await resolveRuntimeConnection()).model.defaultModel;
    const [override, catalog] = await Promise.all([
      contextPolicyStore.get(modelId).catch(() => null),
      modelCatalog.list().catch(() => null),
    ]);
    const auxiliaryContextWindowTokens =
      override?.contextWindowTokens ??
      catalog?.models.find((entry) => entry.id === modelId)?.contextWindow ??
      null;
    return {
      keeperTokens: MEMORY_REVIEW_LIMITS.maxTranscriptChars,
      auxiliaryContextWindowTokens,
    };
  };

  const midTurnTriageModel = createTriageScenarioCompleter({
    routing: scenarioRouting,
    baseConnection: resolveRuntimeConnection,
    completerFor: makeTriageCompleter,
    log: logScenarioRouteEvent,
  });
  const triageClassifier = createMidTurnTriageClassifier({
    isAvailable: async () => {
      const conn = await resolveRuntimeConnection().catch(() => null);
      return Boolean(conn?.model?.defaultModel);
    },
    complete: (prompt, signal, context) =>
      midTurnTriageModel(prompt, signal, context),
  });
  localBackend.setTriageClassifier(triageClassifier);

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
  setModelVisionResolver(
    async (modelId) =>
      (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
        ?.supportsImages,
  );
  setModelFileResolver(
    async (modelId) =>
      (await modelCatalog.list()).models.find((entry) => entry.id === modelId)
        ?.supportsFiles,
  );

  const historySummaryModel = createHistorySummaryModelService({
    store: createHistorySummaryModelStore(database),
  });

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
    missingCredential: async () => {
      const connection = await resolveRuntimeConnection();
      return (
        connection.model.useApiKey !== false &&
        !connection.model.plan &&
        !connection.apiKey &&
        !connection.pooledKeys?.some((entry) => entry.apiKey)
      );
    },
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
        if (hermeticReplay) {
          return {
            ...connection,
            model: {
              ...connection.model,
              defaultModel: hermeticReplay.modelId,
              plan: undefined,
            },
          };
        }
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
        const availableCatalog = await modelCatalog
          .list()
          .catch(() => undefined);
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

  const chooseSkills = createModelCompleter({
    model: runtimeModel,
    resolveConnection: resolveRuntimeConnection,
    resolveApiKey: resolveRuntimeModelApiKey,
    environment: modelEnv,
    meter: modelCallMeter,
    kind: "classifier",
    scenario: "skills",
  });

  const reviewModel = createScenarioCompleter({
    scenario: "review",
    routing: scenarioRouting,
    baseConnection: resolveRuntimeConnection,
    completerFor: (resolveConnection) =>
      createModelCompleter({
        model: runtimeModel,
        resolveConnection,
        resolveApiKey: resolveRuntimeModelApiKey,
        environment: modelEnv,
        meter: modelCallMeter,
        kind: "review",
        scenario: "review",
      }),
    log: logScenarioRouteEvent,
  });

  const modelObservationService = createModelObservationService();
  const harnessSettingsService = createHarnessSettingsService(
    createPgHarnessSettingsStorage(database),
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
    meter: modelCallMeter,
  });

  return {
    runtimeModel,
    resolveRuntimeModelApiKey,
    modelSettings,
    resolveRuntimeConnection,
    resolveRuntimeConnectionForAgent,
    contextPolicyStore,
    modelCatalog,
    modelCatalogRefreshMinutes,
    modelFallbacks,
    routingLogStorage,
    scenarioRouteLogStorage,
    logScenarioRouteEvent,
    scenarioRouting,
    composerService,
    historySummaryModel,
    magpie,
    systemUpdate,
    agentModels,
    chooseSkills,
    reviewModel,
    memoryReviewModel,
    memoryReviewInputBudget,
    midTurnTriageModel,
    triageClassifier,
    usageBreakdownService,
    modelCallMeter,
    modelObservationService,
    harnessSettingsService,
    promptWorkbenchStore,
    adaptiveRouter,
  };
}
