import type { ModelContextPolicyOverride } from "../../shared/context-policy";
import { normalizeModelBaseUrl } from "../../shared/model-base-url";
import type {
  ModelCatalog,
  ModelCatalogEntry,
  ModelProviderHealth,
} from "../../shared/model-selection";
import { filterActiveCatalogModels } from "../../shared/model-selection";
import { sha256Hex } from "./lib/runtime-helpers";
import type { ModelConnectionRuntime } from "./model-settings";
import { createModelProviderFetch } from "./net/model-provider-fetch";

export type ModelCatalogSyncState = {
  /** When the last successful sync finished, if any. */
  fetchedAt?: number;
  count?: number;
  source?: "magpie" | "gateway";
  lastAttemptAt?: number;
  /** The last sync's failure, already a safe Chinese message. Cleared by a success. */
  lastError?: string;
};
export type ModelCatalogService = {
  list(options?: { refresh?: boolean }): Promise<ModelCatalog>;
  /** Forget the cached list so the next read syncs again (e.g. after Magpie changed). */
  invalidate(): void;
  sync(): ModelCatalogSyncState;
  /** Sync now and then every `intervalMs`; returns a stop function. Failures keep the last list. */
  startAutoRefresh(intervalMs: number, initialDelayMs?: number): () => void;
};
export class ModelCatalogError extends Error {
  constructor(message = "模型列表暂时无法获取，请检查模型接口配置后重试。") {
    super(message);
    this.name = "ModelCatalogError";
  }
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 10000;
const MAX_CATALOG_PAGES = 5;
const CATALOG_TIMEOUT_MS = 15_000;
// The list is also refreshed in the background (startAutoRefresh), so reads rarely wait on it.
const CACHE_MS = 10 * 60_000;

/** Heuristic for local/unauthenticated Ollama OpenAI-compat endpoints that may only expose `/api/tags`. */
export function isLikelyOllamaEndpoint(
  baseUrl: string,
  useApiKey: boolean,
): boolean {
  try {
    const url = new URL(baseUrl);
    return !useApiKey || url.port === "11434";
  } catch {
    return false;
  }
}

function resolveCatalogApiKeys(
  connection: Pick<ModelConnectionRuntime, "useApiKey" | "apiKey" | "pooledKeys">,
): string[] {
  if (!connection.useApiKey) return [];
  const keys: string[] = [];
  const push = (value: string | null | undefined) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed.length > 0 && !keys.includes(trimmed)) {
      keys.push(trimmed);
    }
  };
  push(connection.apiKey);
  for (const entry of connection.pooledKeys ?? []) {
    push(entry.apiKey);
  }
  return keys;
}

export function catalogHeadersFor(
  provider: ModelConnectionRuntime["provider"],
  apiKey: string | null,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (provider === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

const RETRYABLE_CATALOG_KEY_STATUSES = new Set([401, 402, 403, 429]);

function orderCatalogKeyCandidates(
  apiKeys: readonly string[],
  preferredKey: string | null | undefined,
): readonly (string | null)[] {
  if (apiKeys.length === 0) return [null];
  if (!preferredKey || !apiKeys.includes(preferredKey)) return apiKeys;
  return [preferredKey, ...apiKeys.filter((item) => item !== preferredKey)];
}

function catalogHttpErrorMessage(status: number): string | undefined {
  if (status === 401 || status === 403) {
    return "模型列表访问被拒绝，请检查网关密钥及模型权限。";
  }
  if (status === 402) {
    return "模型列表访问受限或账户额度不足，请检查网关密钥及账户额度。";
  }
  if (status === 429) {
    return "模型列表请求触发限流，请稍后重试。";
  }
  return undefined;
}

function nextCatalogCursor(body: unknown): string | undefined {
  return object(body) &&
    body.has_more === true &&
    safeText(body.last_id, 200)
    ? body.last_id
    : undefined;
}
const NON_CHAT = new Set([
  "image",
  "video",
  "embedding",
  "embeddings",
  "audio",
  "tts",
  "transcription",
  "rerank",
  "reranking",
]);
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function safeText(value: unknown, max = 240): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f\x7f]/u.test(value)
  );
}
/** Magpie labels a model "Display Name · Provider Name"; the tail is the provider's own name. */
function providerNameOf(label: unknown): string | undefined {
  if (!safeText(label)) return undefined;
  const at = label.lastIndexOf(" · ");
  const name = at >= 0 ? label.slice(at + 3).trim() : "";
  return name && name.length <= 80 ? name : undefined;
}
/** 目录说这个模型能不能看图：modalities.input / input_modalities / capabilities.vision / supports_vision。 */
export function imageInputOf(
  row: Record<string, unknown>,
): boolean | undefined {
  const modal = object(row.modalities)
    ? row.modalities.input
    : Array.isArray(row.modalities)
      ? row.modalities
      : undefined;
  const input =
    modal ??
    row.input_modalities ??
    (object(row.architecture) ? row.architecture.input_modalities : undefined);
  if (Array.isArray(input) && input.length)
    return input.some((m) => typeof m === "string" && /image|vision/i.test(m));
  const caps = object(row.capabilities) ? row.capabilities : undefined;
  for (const value of [
    caps?.vision,
    caps?.image_input,
    caps?.image,
    row.supports_vision,
    row.supports_image_input,
    row.supports_images,
  ]) {
    if (typeof value === "boolean") return value;
  }
  const features = row.features ?? row.supported_features;
  if (Array.isArray(features) && features.length)
    return features.some(
      (m) => typeof m === "string" && /vision|image|multimodal/i.test(m),
    );
  return undefined;
}
/**
 * 网关不声明 modalities 的模型里，实测能看图的（QA1102-14：ClinePass 的
 * deepseek-v4.1-flash-1017 经 Magpie 路由返回图只能原样上，目录没标就会走文字占位）。
 * 按完整 id 或最后一个 / 段匹配；目录明说 false 也压不过去——已知结论优先。
 */
const KNOWN_VISION_MODELS = new Set(["deepseek-v4.1-flash-1017"]);
/**
 * 目录行三个上下文字段全缺、但官方已知的窗口（QA1104-01：Devin 插件表给 swe-2 系登记
 * context:0，Magpie /models 不带 context_length，当时的 Hermes 探测落缺省 32K、卡在 64K 下限外）。
 * 值来自 `devin models` 的官方输出（SWE-2 / SWE-1.7 系均 262K）。按完整 id 或最后一个 /
 * 段匹配；目录明说了就压不过去。
 */
const KNOWN_CONTEXT_WINDOWS = new Map<string, number>([
  ["swe-2", 262_144],
  ["swe-2-medium", 262_144],
  ["swe-2-high", 262_144],
  ["swe-2-max", 262_144],
  ["swe-2-medium-lightning", 262_144],
  ["swe-2-high-lightning", 262_144],
  ["swe-2-max-lightning", 262_144],
  ["swe-1-7", 262_144],
  ["swe-1-7-medium", 262_144],
]);
function knownContextOf(row: Record<string, unknown>): number | undefined {
  const id = typeof row.id === "string" ? row.id : "";
  return knownContextWindowOf(id);
}
/** Resolve the known-window table by model id (exported for resolvers whose catalog
 *  connection is a different gateway than the runtime's — QA1104-01). */
export function knownContextWindowOf(modelId: string): number | undefined {
  return (
    KNOWN_CONTEXT_WINDOWS.get(modelId) ??
    KNOWN_CONTEXT_WINDOWS.get(modelId.split("/").pop() ?? "")
  );
}
function visionOf(row: Record<string, unknown>): boolean | undefined {
  // Case-insensitive: gateways re-case ids (QA508 vision check of the production DeepSeek id).
  const id = typeof row.id === "string" ? row.id.toLowerCase() : "";
  if (
    KNOWN_VISION_MODELS.has(id) ||
    KNOWN_VISION_MODELS.has(id.split("/").pop() ?? "")
  )
    return true;
  return imageInputOf(row);
}
/** 目录说这个模型能不能收 `file` 文档块：modalities.input / capabilities.file / supports_file_input 等。 */
export function fileInputOf(row: Record<string, unknown>): boolean | undefined {
  const modal = object(row.modalities)
    ? row.modalities.input
    : Array.isArray(row.modalities)
      ? row.modalities
      : undefined;
  const input =
    modal ??
    row.input_modalities ??
    (object(row.architecture) ? row.architecture.input_modalities : undefined);
  if (Array.isArray(input) && input.length)
    return input.some(
      (m) => typeof m === "string" && /file|document|pdf/i.test(m),
    );
  const caps = object(row.capabilities) ? row.capabilities : undefined;
  for (const value of [
    caps?.file,
    caps?.file_input,
    caps?.document,
    caps?.pdf,
    row.supports_files,
    row.supports_file_input,
    row.supports_document_input,
  ]) {
    if (typeof value === "boolean") return value;
  }
  const features = row.features ?? row.supported_features;
  if (Array.isArray(features) && features.length)
    return features.some(
      (m) => typeof m === "string" && /file|document|pdf/i.test(m),
    );
  return undefined;
}
/** 目录说这个模型能不能调工具：capabilities.function_calling / tools、supports_function_calling 等。 */
export function toolInputOf(row: Record<string, unknown>): boolean | undefined {
  const caps = object(row.capabilities) ? row.capabilities : undefined;
  for (const value of [
    caps?.function_calling,
    caps?.tools,
    caps?.tool_calling,
    row.supports_function_calling,
    row.supports_tool_choice,
    row.supports_tools,
  ]) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}
const UNAVAILABLE_STATUS = new Set([
  "disabled",
  "unavailable",
  "unsubscribed",
  "inactive",
]);

function isUnavailableCatalogRow(row: Record<string, unknown>): boolean {
  if (
    row.enabled === false ||
    row.available === false ||
    row.disabled === true ||
    row.subscribed === false ||
    row.entitled === false ||
    row.plan_available === false ||
    row.plan_eligible === false
  )
    return true;
  if (
    typeof row.status === "string" &&
    UNAVAILABLE_STATUS.has(row.status.trim().toLowerCase())
  )
    return true;
  if (object(row.subscription)) {
    const sub = row.subscription;
    if (
      sub.active === false ||
      sub.subscribed === false ||
      sub.available === false ||
      sub.entitled === false
    )
      return true;
  }
  return false;
}

export function projectCatalogModels(
  body: unknown,
  options?: { allowPartial?: boolean },
): ModelCatalogEntry[] {
  if (
    !object(body) ||
    !Array.isArray(body.data) ||
    body.data.length > MAX_MODELS ||
    (!options?.allowPartial && body.has_more === true)
  )
    throw new ModelCatalogError();
  const seen = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const row of body.data) {
    if (
      !object(row) ||
      !safeText(row.id, 200) ||
      /\s/u.test(row.id) ||
      seen.has(row.id)
    )
      continue;
    if (isUnavailableCatalogRow(row)) continue;
    if (typeof row.kind === "string" && NON_CHAT.has(row.kind.toLowerCase()))
      continue;
    const output = object(row.modalities) ? row.modalities.output : undefined;
    if (Array.isArray(output) && output.length && !output.includes("text"))
      continue;
    seen.add(row.id);
    const label = safeText(row.display_name)
      ? row.display_name
      : safeText(row.magpie_label)
        ? row.magpie_label
        : row.id;
    const slash = row.id.indexOf("/");
    const prefix = slash >= 0 ? row.id.slice(0, slash) : undefined;
    const provider =
      prefix ?? (safeText(row.owned_by, 200) ? row.owned_by : "");
    const context =
      row.context_window ??
      row.context_length ??
      row.max_input_tokens ??
      knownContextOf(row);
    const providerName = providerNameOf(row.magpie_label);
    const maxOutput = row.max_output_tokens ?? row.max_completion_tokens;
    const supportsImages = visionOf(row);
    const supportsFiles = fileInputOf(row);
    const supportsTools = toolInputOf(row);
    models.push({
      id: row.id,
      label,
      provider,
      ...(providerName ? { providerName } : {}),
      ...(typeof context === "number" &&
      Number.isInteger(context) &&
      context > 0 &&
      context <= 1e9
        ? { contextWindow: context }
        : {}),
      ...(typeof maxOutput === "number" &&
      Number.isInteger(maxOutput) &&
      maxOutput > 0 &&
      maxOutput <= 1e8
        ? { maxOutputTokens: maxOutput }
        : {}),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(supportsFiles === undefined ? {} : { supportsFiles }),
      ...(supportsTools === undefined ? {} : { supportsTools }),
    });
  }
  return models;
}

/** Parse Ollama `/api/tags` (`{ models: [{ name }] }`) into catalog entries. */
export function projectOllamaTags(body: unknown): ModelCatalogEntry[] {
  if (
    !object(body) ||
    !Array.isArray(body.models) ||
    body.models.length > MAX_MODELS
  ) {
    throw new ModelCatalogError();
  }
  const seen = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const row of body.models) {
    if (!object(row)) continue;
    const rawId = safeText(row.name, 200)
      ? row.name
      : safeText(row.model, 200)
        ? row.model
        : null;
    if (!rawId || /\s/u.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    models.push({
      id: rawId,
      label: rawId,
      provider: "ollama",
    });
  }
  return models;
}

export async function readCatalogJson(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) throw new ModelCatalogError();
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new ModelCatalogError("模型列表响应过大，超出安全限制。");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      // Bound body reads as well as opening the connection.
      const chunk = await new Promise<Awaited<ReturnType<typeof reader.read>>>(
        (resolve, reject) => {
          const abort = () =>
            reject(new ModelCatalogError("模型列表请求超时，请稍后重试。"));
          if (signal.aborted) return abort();
          signal.addEventListener("abort", abort, { once: true });
          reader
            .read()
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", abort));
        },
      );
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_BYTES)
        throw new ModelCatalogError("模型列表响应过大，超出安全限制。");
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Fetch Ollama `/api/tags` models for local OpenAI-compatible endpoints without `/v1/models`. */
export async function fetchOllamaTags(
  request: typeof fetch,
  origin: string,
  signal: AbortSignal,
): Promise<ModelCatalogEntry[] | null> {
  const response = await request(`${origin}/api/tags`, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const body = await readCatalogJson(response, signal);
  return projectOllamaTags(body);
}

/** Query only the saved private gateway; callers never supply a URL or credentials. */
export function createModelCatalogService(options: {
  resolveConnection: () => Promise<ModelConnectionRuntime>;
  fetch?: typeof fetch;
  /** 可选：叠加管理员按模型覆写的上下文容量与摘要阈值（不污染底层目录缓存）。 */
  resolveContextOverrides?: () => Promise<
    readonly ModelContextPolicyOverride[]
  >;
  /** 可选：查询提供方开关/就绪状态，自动剔除停用提供方下的模型。 */
  resolveProviders?: (
    refresh: boolean,
  ) => Promise<readonly ModelProviderHealth[] | undefined>;
  /** 可选：运行期判定暂不可用/未订阅的模型（如 403 not subscribed to required model plan）。 */
  isModelUnavailable?: (modelId: string) => boolean;
  /** 可选：目录失效或手动刷新时重置运行期不可用标记。 */
  onInvalidate?: () => void;
  /** 可选：上游目录拉取超时（毫秒，默认 15000）。 */
  timeoutMs?: number;
  /** 可选：投影依赖（提供方状态 + 上下文覆写）的合并读缓存时长（毫秒，默认 5000）。 */
  viewInputsTtlMs?: number;
}): ModelCatalogService {
  const timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS;
  const request =
    options.fetch ??
    createModelProviderFetch({
      allowPrivate: true,
      maxBytes: MAX_BYTES,
      timeoutMs,
    });
  type CatalogViewInputs = {
    providers?: readonly ModelProviderHealth[];
    overrides: readonly ModelContextPolicyOverride[];
  };
  /*
   * 投影依赖（提供方状态 + 管理员上下文覆写）是两条各自独立的冷读。冷启动时窗口/视觉/文件/输出上限
   * 四个解析器几乎同时走 list()，之前每次调用都串行各读一遍。这里把它们合并成一次并行读取，并在
   * 短 TTL 内让并发/连续读共用同一结果（invalidate 与 refresh 立刻失效），重复冷读只打一次。
   */
  const viewInputsTtlMs = options.viewInputsTtlMs ?? 5_000;
  let viewInputsMemo:
    | {
        key: string;
        generation: number;
        expiresAt: number;
        withProviders: boolean;
        pending: Promise<CatalogViewInputs>;
      }
    | undefined;
  function loadViewInputs(
    scope: { key: string; generation: number },
    refresh: boolean,
    needProviders: boolean,
  ): Promise<CatalogViewInputs> {
    const now = Date.now();
    const memo = viewInputsMemo;
    if (
      memo &&
      !refresh &&
      memo.key === scope.key &&
      memo.generation === scope.generation &&
      memo.expiresAt > now &&
      (!needProviders || memo.withProviders)
    )
      return memo.pending;
    const providersPromise =
      needProviders && options.resolveProviders
        ? options.resolveProviders(refresh).catch(() => undefined)
        : Promise.resolve(undefined);
    const overridesPromise = options.resolveContextOverrides
      ? options.resolveContextOverrides().catch(() => [])
      : Promise.resolve([]);
    const pending = Promise.all([providersPromise, overridesPromise]).then(
      ([providers, overrides]): CatalogViewInputs => ({
        ...(providers ? { providers: [...providers] } : {}),
        overrides,
      }),
    );
    viewInputsMemo = {
      key: scope.key,
      generation: scope.generation,
      expiresAt: now + viewInputsTtlMs,
      withProviders: needProviders,
      pending,
    };
    return pending;
  }
  async function projectCatalogView(
    catalog: ModelCatalog,
    refresh = false,
    scope: { key: string; generation: number } = { key: "", generation: 0 },
  ): Promise<ModelCatalog> {
    let next = catalog;
    const needProviders = Boolean(
      options.resolveProviders &&
        next.source === "magpie" &&
        !next.providers,
    );
    const inputs =
      needProviders || options.resolveContextOverrides
        ? await loadViewInputs(scope, refresh, needProviders)
        : undefined;
    if (needProviders && inputs?.providers) {
      next = { ...next, providers: [...inputs.providers] };
    }
    const filteredModels = filterActiveCatalogModels(next).filter(
      (entry) => !options.isModelUnavailable?.(entry.id),
    );
    if (filteredModels.length !== next.models.length) {
      next = { ...next, models: filteredModels };
    }
    if (!options.resolveContextOverrides) return next;
    const overrides = inputs?.overrides ?? [];
    if (!overrides.length) return next;
    const byId = new Map<string, ModelContextPolicyOverride>();
    const byTail = new Map<string, ModelContextPolicyOverride>();
    for (const policy of overrides) {
      const lower = policy.modelId.toLowerCase();
      byId.set(lower, policy);
      const tail = lower.split("/").pop() ?? lower;
      if (!byTail.has(tail)) byTail.set(tail, policy);
    }
    return {
      ...next,
      models: next.models.map((entry) => {
        const lower = entry.id.toLowerCase();
        const tail = lower.split("/").pop() ?? lower;
        const matched = byId.get(lower) ?? byTail.get(tail);
        if (!matched) return entry;
        return {
          ...entry,
          contextWindow: matched.contextWindowTokens,
          summaryThresholdTokens: matched.summaryThresholdTokens,
        };
      }),
    };
  }
  type Cache = {
    key: string;
    generation: number;
    value?: ModelCatalog;
    pending?: Promise<ModelCatalog>;
    pendingSeq?: number;
    expired?: boolean;
    preferredKey?: string | null;
  };
  let current: Cache | undefined;
  /*
   * 连发的失效通知（如 Magpie 状态 churn 一次推多条）会反复把刚起头的冷拉取作废并重启。
   * 失效是状态迁移而不是事件：缓存已经失效且上次失效之后没有新拉取开始时，后续失效折叠成一次；
   * 只有在缓存仍有效、或失效之后又起了一轮新拉取时，失效才再次生效。
   */
  let fetchSeq = 0;
  let lastInvalidateSeq = 0;
  const state: ModelCatalogSyncState = {};
  const service: ModelCatalogService = {
    invalidate() {
      if (current) {
        const freshFetchStarted =
          current.pending !== undefined &&
          (current.pendingSeq ?? 0) > lastInvalidateSeq;
        if (!current.expired || freshFetchStarted) {
          current.expired = true;
          current.pending = undefined;
          current.generation += 1;
          lastInvalidateSeq = fetchSeq;
        }
      }
      viewInputsMemo = undefined;
      options.onInvalidate?.();
    },
    sync() {
      return { ...state };
    },
    startAutoRefresh(intervalMs, initialDelayMs = 3000) {
      const tick = () => {
        void service.list({ refresh: true }).catch(() => {});
      };
      const first = setTimeout(tick, initialDelayMs);
      const every = setInterval(tick, Math.max(60_000, intervalMs));
      first.unref?.();
      every.unref?.();
      return () => {
        clearTimeout(first);
        clearInterval(every);
      };
    },
    async list(input = {}) {
      let stale: ModelCatalog | undefined;
      let activeCache: Cache | undefined;
      let activeGeneration = 0;
      try {
        const connection = await options.resolveConnection();
        const apiKeys = resolveCatalogApiKeys(connection);
        if (connection.useApiKey && apiKeys.length === 0) {
          current = undefined;
          state.fetchedAt = undefined;
          state.count = 0;
          state.source = undefined;
          state.lastError = undefined;
          return {
            configured: false,
            models: [],
            fetchedAt: Date.now(),
          };
        }
        const address = new URL(connection.baseUrl);
        if (
          !["http:", "https:"].includes(address.protocol) ||
          address.username ||
          address.password ||
          address.search ||
          address.hash
        )
          throw new ModelCatalogError();
        const baseUrl = normalizeModelBaseUrl(
          connection.provider,
          connection.baseUrl,
        );
        // Do not store credentials in cache keys or public projections. Changing either isolates requests.
        const key = sha256Hex(JSON.stringify([
              connection.provider,
              baseUrl,
              connection.useApiKey,
              apiKeys,
            ]));
        if (current?.key !== key) current = { key, generation: 0 };
        const cache = current;
        activeCache = cache;
        activeGeneration = cache.generation;
        stale = cache.value;
        if (input.refresh) options.onInvalidate?.();
        if (
          !input.refresh &&
          !cache.expired &&
          cache.value &&
          Date.now() - cache.value.fetchedAt < CACHE_MS
        )
          return projectCatalogView(structuredClone(cache.value), false, {
            key: cache.key,
            generation: cache.generation,
          });
        if (!cache.pending) {
          const generation = cache.generation;
          state.lastAttemptAt = Date.now();
          fetchSeq += 1;
          cache.pendingSeq = fetchSeq;
          const pending: Promise<ModelCatalog> = (async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const canFallbackOllama =
              connection.provider === "openai" &&
              isLikelyOllamaEndpoint(baseUrl, connection.useApiKey);
            const fetchPageWithKey = async (
              url: string,
              keyCandidates: readonly (string | null)[],
            ): Promise<{ response: Response; matchedKey: string | null }> => {
              for (let idx = 0; idx < keyCandidates.length; idx += 1) {
                const candidate = keyCandidates[idx] ?? null;
                const response = await request(url, {
                  method: "GET",
                  headers: catalogHeadersFor(connection.provider, candidate),
                  redirect: "error",
                  signal: controller.signal,
                });
                if (
                  RETRYABLE_CATALOG_KEY_STATUSES.has(response.status) &&
                  idx < keyCandidates.length - 1
                ) {
                  await response.body?.cancel().catch(() => {});
                  continue;
                }
                return { response, matchedKey: candidate };
              }
              throw new ModelCatalogError();
            };
            try {
              const firstAttempt = await fetchPageWithKey(
                `${baseUrl}/models`,
                orderCatalogKeyCandidates(apiKeys, cache.preferredKey),
              );
              const firstResponse = firstAttempt.response;
              let models: ModelCatalogEntry[];
              let magpieSource = false;
              let healthyKey: string | null | undefined;

              if (!firstResponse.ok) {
                await firstResponse.body?.cancel().catch(() => {});
                if (firstResponse.status === 404 && canFallbackOllama) {
                  const ollamaModels = await fetchOllamaTags(
                    request,
                    address.origin,
                    controller.signal,
                  ).catch(() => null);
                  if (controller.signal.aborted) {
                    throw new ModelCatalogError(
                      "模型列表请求超时，请稍后重试。",
                    );
                  }
                  if (!ollamaModels) throw new ModelCatalogError();
                  models = ollamaModels;
                } else {
                  throw new ModelCatalogError(
                    catalogHttpErrorMessage(firstResponse.status),
                  );
                }
              } else {
                const firstBody = await readCatalogJson(
                  firstResponse,
                  controller.signal,
                );
                magpieSource = isMagpie(firstBody);
                models = projectCatalogModels(firstBody, {
                  allowPartial: true,
                });
                healthyKey = firstAttempt.matchedKey;

                // 兼容分页目录（如 Anthropic `/v1/models` 默认每页 20 条并返回 has_more + last_id）：
                // 跟随 after_id 继续拉取至上限页数；若中转代理不支持 after_id，则保留已解析结果不整批报错。
                let cursor = nextCatalogCursor(firstBody);
                if (cursor && models.length < MAX_MODELS) {
                  const seenIds = new Set(models.map((entry) => entry.id));
                  const seenCursors = new Set<string>();
                  let activeKey = firstAttempt.matchedKey;
                  for (
                    let page = 1;
                    page < MAX_CATALOG_PAGES &&
                    cursor &&
                    !seenCursors.has(cursor) &&
                    models.length < MAX_MODELS;
                    page += 1
                  ) {
                    seenCursors.add(cursor);
                    try {
                      const nextAttempt = await fetchPageWithKey(
                        `${baseUrl}/models?after_id=${encodeURIComponent(cursor)}`,
                        orderCatalogKeyCandidates(apiKeys, activeKey),
                      );
                      const nextResponse = nextAttempt.response;
                      if (!nextResponse.ok) {
                        await nextResponse.body?.cancel().catch(() => {});
                        break;
                      }
                      const nextBody = await readCatalogJson(
                        nextResponse,
                        controller.signal,
                      );
                      if (isMagpie(nextBody)) magpieSource = true;
                      const nextModels = projectCatalogModels(nextBody, {
                        allowPartial: true,
                      });
                      activeKey = nextAttempt.matchedKey;
                      healthyKey = activeKey;
                      for (const entry of nextModels) {
                        if (models.length >= MAX_MODELS) break;
                        if (seenIds.has(entry.id)) continue;
                        seenIds.add(entry.id);
                        models.push(entry);
                      }
                      cursor = nextCatalogCursor(nextBody);
                    } catch {
                      break;
                    }
                  }
                }

                if (models.length === 0 && canFallbackOllama) {
                  const ollamaModels = await fetchOllamaTags(
                    request,
                    address.origin,
                    controller.signal,
                  ).catch(() => null);
                  if (ollamaModels && ollamaModels.length > 0) {
                    models = ollamaModels;
                  }
                }
              }

              const value: ModelCatalog = {
                configured: true,
                models,
                fetchedAt: Date.now(),
                source: magpieSource ? "magpie" : "gateway",
              };
              if (current === cache && cache.generation === generation) {
                if (healthyKey !== undefined) cache.preferredKey = healthyKey;
                cache.value = value;
                cache.expired = false;
                state.fetchedAt = value.fetchedAt;
                state.count = models.length;
                state.source = value.source;
                state.lastError = undefined;
              }
              return value;
            } catch (error) {
              if (
                controller.signal.aborted &&
                !(error instanceof ModelCatalogError)
              ) {
                throw new ModelCatalogError("模型列表请求超时，请稍后重试。");
              }
              throw error;
            } finally {
              clearTimeout(timer);
            }
          })().finally(() => {
            if (cache.pending === pending) cache.pending = undefined;
          });
          cache.pending = pending;
        }
        return projectCatalogView(
          structuredClone(await cache.pending),
          Boolean(input.refresh),
          { key: cache.key, generation: cache.generation },
        );
      } catch (error) {
        // Fetch, parsing and storage exceptions can contain keys or arbitrary upstream prose.
        const safe =
          error instanceof ModelCatalogError ? error : new ModelCatalogError();
        if (
          !activeCache ||
          (current === activeCache &&
            activeCache.generation === activeGeneration)
        ) {
          state.lastError = safe.message;
        }
        // A passive read keeps working on the last good list while the gateway is down; an
        // explicit 刷新 reports the failure so its button lands on ✕.
        if (!input.refresh && stale?.models.length)
          return projectCatalogView(
            { ...structuredClone(stale), stale: true },
            false,
            activeCache
              ? {
                  key: activeCache.key,
                  generation: activeCache.generation,
                }
              : undefined,
          );
        throw safe;
      }
    },
  };
  return service;
}

function isMagpie(body: unknown) {
  return (
    object(body) &&
    Array.isArray(body.data) &&
    body.data.some((row) => object(row) && typeof row.magpie_label === "string")
  );
}
