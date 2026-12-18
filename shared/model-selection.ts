/** Safe public projections. Model keys and connection credentials stay on the server. */
export type ModelCatalogEntry = {
  id: string;
  label: string;
  provider: string;
  /** The provider's display name when the gateway gives one (Magpie: "… · OpenCode Zen"). */
  providerName?: string;
  contextWindow?: number;
  /** 可选：管理员按模型覆写的长对话摘要触发阈值（Token）。 */
  summaryThresholdTokens?: number;
  /** 这个模型一次最多能输出多少 token（Magpie: max_output_tokens）。服务器用它给不认识的模型定输出上限。 */
  maxOutputTokens?: number;
  /** 能不能看图（目录里的 input modalities / vision 标记）；目录没说就不写（当作能）。识图模型用（DESIGN.md §59）。 */
  supportsImages?: boolean;
  /** 能不能收 `file` 文档块（目录里的 file modalities / file 能力标记）；目录没说就不写（当作不能）。QA1102-14。 */
  supportsFiles?: boolean;
  /** 能不能调工具（目录里的 function_calling / tools 标记）；目录没说就不写（当作能）。备用模型挑选用（QA1102-13）。 */
  supportsTools?: boolean;
  /** 可选：运行期/网关报告该模型暂时不可用或未订阅（如 ClinePass 缺少套餐）。 */
  available?: boolean;
};

/** Gateway-side readiness of one provider, from Magpie's admin API. Never carries keys. */
export type ModelProviderHealth = {
  id: string;
  name: string;
  ready: boolean;
  enabled: boolean;
};

export function isCatalogProviderEnabled(
  providerId: string,
  providers?: readonly ModelProviderHealth[],
): boolean {
  if (!providers?.length || !providerId) return true;
  const row = providers.find((item) => item.id === providerId);
  return row ? row.enabled : true;
}

export function isCatalogProviderAvailable(
  providerId: string,
  providers?: readonly ModelProviderHealth[],
): boolean {
  if (!providers?.length || !providerId) return true;
  const row = providers.find((item) => item.id === providerId);
  return row ? row.enabled && row.ready : true;
}

export function filterActiveCatalogModels(
  catalog: Pick<ModelCatalog, "models" | "providers">,
): ModelCatalogEntry[] {
  return catalog.models.filter(
    (entry) =>
      entry.available !== false &&
      isCatalogProviderEnabled(entry.provider, catalog.providers),
  );
}

/**
 * 为未显式覆写模型的 BOT（包含新建 BOT）解析真正生效的默认模型：
 * 1. 目录不可用/过期/为空时保留部署配置默认值（避免网关暂断时覆盖原本默认值）；
 * 2. 若配置的默认模型仍在活跃且提供方就绪的目录中，沿用它；
 * 3. 若已下线或所属提供方未就绪/已停用，则自动落到目录里第一个活跃且可用的模型。
 */
export function selectActiveDefaultModel(
  configuredDefault: string,
  catalog: Pick<ModelCatalog, "models" | "providers" | "stale"> | undefined,
): string {
  if (!catalog || catalog.stale || catalog.models.length === 0) {
    return configuredDefault;
  }
  const enabledModels = filterActiveCatalogModels(catalog);
  const readyModels = enabledModels.filter((entry) =>
    isCatalogProviderAvailable(entry.provider, catalog.providers),
  );
  if (readyModels.length > 0) {
    if (readyModels.some((entry) => entry.id === configuredDefault))
      return configuredDefault;
    return (
      readyModels.find((entry) => entry.supportsTools !== false)?.id ??
      readyModels[0].id
    );
  }
  if (enabledModels.length > 0) {
    if (enabledModels.some((entry) => entry.id === configuredDefault))
      return configuredDefault;
    return (
      enabledModels.find((entry) => entry.supportsTools !== false)?.id ??
      enabledModels[0].id
    );
  }
  return configuredDefault;
}

export type ModelCatalog = {
  models: ModelCatalogEntry[];
  fetchedAt: number;
  /** False when the deployment requires an API key and none is configured yet. */
  configured?: boolean;
  /** "magpie" when the list came from a Magpie gateway. */
  source?: "magpie" | "gateway";
  /** True when the gateway could not be reached and this is the last good list. */
  stale?: boolean;
  providers?: ModelProviderHealth[];
};

/** 管理后台 → 模型平台 Magpie. A safe projection: no keys, no upstream prose. */
export type MagpieOverview = {
  configured: boolean;
  managementAvailable: boolean;
  managementPath: string;
  reachable: boolean;
  version?: string;
  gatewayOn?: boolean;
  checkedAt: number;
  error?: string;
  providers: (ModelProviderHealth & { models: number })[];
  connection: {
    viaMagpie: boolean;
    protocol: "openai" | "anthropic";
    baseUrl: string;
    defaultModel: string;
    source: "environment" | "saved";
  } | null;
  catalog: {
    fetchedAt?: number;
    count?: number;
    source?: "magpie" | "gateway";
    lastAttemptAt?: number;
    lastError?: string;
    autoRefreshMinutes: number;
  };
};

/** The effective model and its optional persistent override belong to one BOT. */
export type AgentModelState = {
  agentId: string;
  model: string;
  overrideModel: string | null;
  defaultModel: string;
  /** This deployment runs the BOT locally and can select its model; not catalog membership. */
  available: boolean;
  canManage: boolean;
  /** Only set for a built-in connection known to need, and lack, a credential. */
  missingCredential?: boolean;
};

/** An unavailable directory is not proof of a broken model; provider-managed cores need no platform key. */
export function needsChatCredential(
  state: Pick<AgentModelState, "available" | "missingCredential"> | undefined,
  core: { modelMode: string; effectiveTarget: string } | undefined,
) {
  return state?.available === true && state.missingCredential === true &&
    core?.modelMode === "chisabot_catalog" &&
    (core.effectiveTarget === "builtin" || core.effectiveTarget === "dsh");
}

/**
 * 选中的模型还在不在模型列表里（2026-10-20：space-bunny-free 被下线那天，发出去的每一条都失败）。
 *
 * 只认「两份数据都读到了」的情况：列表没读到时一律不判，宁可发一次，也不要在网关抽风时把输入框锁死。
 * 纯函数——发送前的拦截、药丸上的「已失效」和单测都问它同一个问题。
 */
export function modelMissingFromCatalog(
  state: Pick<AgentModelState, "model"> | undefined,
  catalog: Pick<ModelCatalog, "models" | "configured"> | undefined,
): boolean {
  if (!state || !catalog || catalog.configured === false) return false;
  return !catalog.models.some((item) => item.id === state.model);
}
