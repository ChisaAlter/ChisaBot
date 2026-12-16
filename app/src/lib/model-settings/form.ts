import { normalizeModelBaseUrl } from "../../../../shared/model-base-url";

export type PooledApiKeyProjection = {
  id: string;
  label: string;
  hasApiKey: boolean;
  healthy: boolean;
  cooldownUntil: number | null;
  lastStatus?: number;
};

export type PooledApiKeySubmission = {
  id?: string;
  label: string;
  apiKey?: string;
  remove?: boolean;
};

export type PooledKeyDraft =
  | {
      kind: "existing";
      id: string;
      label: string;
      hasApiKey: boolean;
      newApiKey: string;
      removed: boolean;
    }
  | {
      kind: "new";
      clientKey: string;
      label: string;
      apiKey: string;
    };

export type PooledKeyFieldErrors = {
  label?: string;
  apiKey?: string;
};

export type ModelSettingsDraft = {
  provider: "openai" | "anthropic";
  model: string;
  baseUrl: string;
  useApiKey: boolean;
  apiKey: string;
  pooledKeys?: PooledKeyDraft[];
};

export type ModelSettingsCurrent = Omit<
  ModelSettingsDraft,
  "apiKey" | "pooledKeys"
> & {
  hasApiKey: boolean;
  source: "environment" | "saved";
  pooledKeys?: PooledApiKeyProjection[];
};

/** Whether the saved connection can request a catalog, independent of the selected model. */
export function canLoadModelCatalog(config: ModelSettingsCurrent): boolean {
  return Boolean(
    config.baseUrl.trim() &&
      (!config.useApiKey || config.hasApiKey || config.pooledKeys?.some((entry) => entry.hasApiKey)),
  );
}

export type ModelSettingsErrors = Partial<
  Record<"provider" | "model" | "baseUrl" | "apiKey", string>
> & {
  pooledKeys?: Record<string, PooledKeyFieldErrors>;
};

export type ModelSettingsInput = Omit<
  ModelSettingsDraft,
  "apiKey" | "pooledKeys"
> & {
  apiKey?: string;
  pooledKeys?: PooledApiKeySubmission[];
};

export function pooledKeyDraftKey(entry: PooledKeyDraft): string {
  return entry.kind === "existing" ? entry.id : entry.clientKey;
}

export function pooledKeyDraftsFromCurrent(
  pooledKeys?: readonly PooledApiKeyProjection[],
): PooledKeyDraft[] {
  if (!pooledKeys?.length) return [];
  return pooledKeys.map((entry) => ({
    kind: "existing",
    id: entry.id,
    label: entry.label,
    hasApiKey: entry.hasApiKey,
    newApiKey: "",
    removed: false,
  }));
}

export function pooledKeysInputFromDraft(
  draft: ModelSettingsDraft,
): PooledApiKeySubmission[] | undefined {
  if (!draft.useApiKey || !draft.pooledKeys?.length) return undefined;
  const submissions: PooledApiKeySubmission[] = [];
  for (const entry of draft.pooledKeys) {
    if (entry.kind === "existing") {
      if (entry.removed) {
        submissions.push({
          id: entry.id,
          label: entry.label.trim(),
          remove: true,
        });
        continue;
      }
      const nextKey = entry.newApiKey.trim();
      submissions.push({
        id: entry.id,
        label: entry.label.trim(),
        ...(nextKey ? { apiKey: nextKey } : {}),
      });
    } else {
      submissions.push({
        label: entry.label.trim(),
        apiKey: entry.apiKey.trim(),
      });
    }
  }
  return submissions.length > 0 ? submissions : undefined;
}

export type PooledKeyHealthView = {
  state: "healthy" | "cooldown" | "ready" | "unhealthy";
  tone: "ok" | "warn" | "danger";
  label: string;
  detail?: string;
  dotClass: string;
};

export function describePooledKeyHealth(
  key: PooledApiKeyProjection,
  nowMs: number,
): PooledKeyHealthView {
  const statusDetail =
    typeof key.lastStatus === "number"
      ? `最近状态码 HTTP ${key.lastStatus}`
      : undefined;
  if (key.healthy) {
    return {
      state: "healthy",
      tone: "ok",
      label: "健康",
      detail: statusDetail,
      dotClass: "model-health-dot is-ok",
    };
  }
  if (key.cooldownUntil !== null) {
    if (key.cooldownUntil > nowMs) {
      const remainingSec = Math.max(
        1,
        Math.ceil((key.cooldownUntil - nowMs) / 1000),
      );
      return {
        state: "cooldown",
        tone: "warn",
        label: `冷却中，剩余 ${remainingSec} 秒`,
        detail: statusDetail,
        dotClass: "model-health-dot is-off",
      };
    }
    return {
      state: "ready",
      tone: "warn",
      label: "冷却已结束（待恢复）",
      detail: statusDetail,
      dotClass: "model-health-dot is-off",
    };
  }
  return {
    state: "unhealthy",
    tone: "danger",
    label: key.lastStatus ? `异常（HTTP ${key.lastStatus}）` : "异常",
    detail: statusDetail,
    dotClass: "model-health-dot is-bad",
  };
}

export type ModelDiscoverySubmission = Omit<ModelSettingsInput, "model">;

export function modelDiscoveryInput(
  draft: ModelSettingsDraft,
): ModelDiscoverySubmission {
  const apiKey = draft.apiKey.trim();
  const pooledKeys = pooledKeysInputFromDraft(draft);
  return {
    provider: draft.provider,
    baseUrl:
      normalizedEndpoint(draft.baseUrl, draft.provider) ?? draft.baseUrl.trim(),
    useApiKey: draft.useApiKey,
    ...(draft.useApiKey && apiKey ? { apiKey } : {}),
    ...(pooledKeys ? { pooledKeys } : {}),
  };
}

export function canReuseSavedModelApiKey(
  draft: Pick<ModelSettingsDraft, "provider" | "baseUrl">,
  current: Pick<
    ModelSettingsCurrent,
    "provider" | "baseUrl" | "useApiKey" | "hasApiKey"
  >,
): boolean {
  if (!current.useApiKey || !current.hasApiKey) return false;
  if (draft.provider !== current.provider) return false;
  const endpoint = normalizedEndpoint(draft.baseUrl, draft.provider);
  if (!endpoint) return false;
  return endpoint === normalizedEndpoint(current.baseUrl, current.provider);
}

export function modelDiscoveryValidation(
  draft: ModelSettingsDraft,
  current: ModelSettingsCurrent,
): Pick<ModelSettingsErrors, "baseUrl" | "apiKey"> {
  const errors: Pick<ModelSettingsErrors, "baseUrl" | "apiKey"> = {};
  const endpoint = normalizedEndpoint(draft.baseUrl, draft.provider);
  if (!endpoint) {
    errors.baseUrl =
      "请输入完整的 HTTP 或 HTTPS 地址，地址中不要包含密钥、查询参数或片段。";
  }
  if (
    draft.useApiKey &&
    !draft.apiKey.trim() &&
    !canReuseSavedModelApiKey(draft, current)
  ) {
    errors.apiKey = "请先填写 API Key，或关闭“需要 API Key”后再获取模型列表。";
  }
  return errors;
}

export function modelSettingsInput(
  draft: ModelSettingsDraft,
  options: { includePooledKeys?: boolean } = {},
): ModelSettingsInput {
  const apiKey = draft.apiKey.trim();
  const includePooledKeys = options.includePooledKeys ?? true;
  const pooledKeys = includePooledKeys
    ? pooledKeysInputFromDraft(draft)
    : undefined;
  return {
    provider: draft.provider,
    model: draft.model.trim(),
    baseUrl:
      normalizedEndpoint(draft.baseUrl, draft.provider) ?? draft.baseUrl.trim(),
    useApiKey: draft.useApiKey,
    ...(draft.useApiKey && apiKey ? { apiKey } : {}),
    ...(pooledKeys ? { pooledKeys } : {}),
  };
}

function pooledKeysValidation(
  draft: ModelSettingsDraft,
): Record<string, PooledKeyFieldErrors> | undefined {
  if (!draft.pooledKeys?.length) return undefined;
  const pooledErrors: Record<string, PooledKeyFieldErrors> = {};
  if (!draft.useApiKey) {
    for (const entry of draft.pooledKeys) {
      if (entry.kind === "existing" && entry.removed) continue;
      pooledErrors[pooledKeyDraftKey(entry)] = {
        apiKey: "已选择不使用 API Key，请清空备选 API Key 配置。",
      };
    }
    return Object.keys(pooledErrors).length > 0 ? pooledErrors : undefined;
  }
  for (const entry of draft.pooledKeys) {
    if (entry.kind === "existing" && entry.removed) continue;
    const entryErrors: PooledKeyFieldErrors = {};
    if (!entry.label.trim()) {
      entryErrors.label = "请填写备选 Key 的别名。";
    }
    if (entry.kind === "new" && !entry.apiKey.trim()) {
      entryErrors.apiKey = "请填写新增备选 Key 的 API Key。";
    } else if (
      entry.kind === "existing" &&
      !entry.hasApiKey &&
      !entry.newApiKey.trim()
    ) {
      entryErrors.apiKey = "请填写此备选 Key 的 API Key，或将其移除。";
    }
    if (entryErrors.label || entryErrors.apiKey) {
      pooledErrors[pooledKeyDraftKey(entry)] = entryErrors;
    }
  }
  return Object.keys(pooledErrors).length > 0 ? pooledErrors : undefined;
}

export function modelSettingsValidation(
  draft: ModelSettingsDraft,
  current: ModelSettingsCurrent,
): ModelSettingsErrors {
  const errors: ModelSettingsErrors = {};
  if (!draft.model.trim()) errors.model = "请输入模型名称。";
  const endpoint = normalizedEndpoint(draft.baseUrl, draft.provider);
  if (!endpoint) {
    errors.baseUrl =
      "请输入完整的 HTTP 或 HTTPS 地址，地址中不要包含密钥、查询参数或片段。";
  }
  if (
    draft.useApiKey &&
    !draft.apiKey.trim() &&
    !canReuseSavedModelApiKey(draft, current)
  ) {
    errors.apiKey = "请为此接口填写 API Key，或关闭“此接口需要 API Key”。";
  }
  const pooledErrors = pooledKeysValidation(draft);
  if (pooledErrors) {
    errors.pooledKeys = pooledErrors;
  }
  return errors;
}

export type ScopedValidationResult = {
  errors: ModelSettingsErrors;
  summaryError: string | null;
};

/**
 * 备选 API Key 池弹窗专用校验：先校验当前弹窗内的备选 Key 字段，
 * 再检查主模型必填项，避免对隐藏字段抛出笼统的「请先修正标出的字段」。
 */
export function pooledKeysSaveValidation(
  draft: ModelSettingsDraft,
  current: ModelSettingsCurrent,
): ScopedValidationResult {
  const pooledErrors = pooledKeysValidation(draft);
  if (pooledErrors) {
    return {
      errors: { pooledKeys: pooledErrors },
      summaryError: !draft.useApiKey
        ? "已选择不使用 API Key，请先在「聊天模型配置」中开启「此接口需要 API Key」或清空备选 Key。"
        : "请先修正标出的备选 Key 字段。",
    };
  }

  const fullErrors = modelSettingsValidation(draft, current);
  const missingPrimaryFields: string[] = [];
  if (fullErrors.model) missingPrimaryFields.push("模型名称");
  if (fullErrors.baseUrl) missingPrimaryFields.push("接口地址（Base URL）");
  if (fullErrors.apiKey) missingPrimaryFields.push("主 API Key");

  if (missingPrimaryFields.length > 0) {
    return {
      errors: {},
      summaryError: `无法保存备选密钥池：请先在「聊天模型配置」中完善${missingPrimaryFields.join("、")}。`,
    };
  }

  return { errors: {}, summaryError: null };
}

function normalizedEndpoint(
  value: string,
  provider: ModelSettingsDraft["provider"],
): string | null {
  try {
    const url = new URL(value.trim());
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    return normalizeModelBaseUrl(provider, url.toString());
  } catch {
    return null;
  }
}
