import {
  mapEffortToProviderParams,
  type RoutingEffortSetting,
} from "../../../shared/model-routing";
import { defaultRuntimeEnvironment, readMaxOutputTokens } from "../config";
import { currentThreadTurnOverride } from "../conversations/thread-turn-override";
import { knownContextWindowOf } from "../model-catalog";
import { type PlanModelConfig, planModelForEnvironment } from "./plan-model";

export type RuntimeModel = {
  provider: "openai" | "anthropic";
  defaultModel: string;
  plan?: PlanModelConfig;
  /** A saved connection's exact API base; scoped to this run rather than process.env. */
  baseUrl?: string;
  useApiKey?: boolean;
};

export const MAX_OUTPUT_CAP = readMaxOutputTokens();
type OutputLimitResolver = (modelId: string) => Promise<number | undefined>;
let outputLimitFor: OutputLimitResolver = async () => undefined;
/** index.ts 接上模型目录。 */
export function setModelOutputLimitResolver(
  resolver: OutputLimitResolver,
): void {
  outputLimitFor = resolver;
}
export async function resolveOutputLimit(
  modelId: string,
): Promise<number | undefined> {
  try {
    const limit = await Promise.race([
      outputLimitFor(modelId),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 1500).unref?.(),
      ),
    ]);
    return typeof limit === "number" && limit > 0
      ? Math.min(limit, MAX_OUTPUT_CAP)
      : undefined;
  } catch {
    return undefined;
  }
}
/**
 * 上下文窗口（模型目录的 context_window；index.ts 接上）。经 modelInfo 下发给内核，内核按它估算
 * 这一轮要发多少 token、决定要不要压缩前文。不知道窗口就不压缩。
 */
type ContextWindowResolver = (modelId: string) => Promise<number | undefined>;
let contextWindowFor: ContextWindowResolver = async () => undefined;
export function setModelContextWindowResolver(
  resolver: ContextWindowResolver,
): void {
  contextWindowFor = resolver;
}
export async function resolveContextWindow(
  modelId: string,
): Promise<number | undefined> {
  try {
    const window = await Promise.race([
      contextWindowFor(modelId),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 1500).unref?.(),
      ),
    ]);
    if (typeof window === "number" && Number.isFinite(window) && window > 0)
      return window;
  } catch {
    // Fall through to the known-window table.
  }
  // The settings catalog can be a different gateway than the one the runtime actually
  // serves the model from (settings → MiniMax; the runtime → local Magpie). A miss there
  // must not lose the declared window entirely (QA1104-01).
  return knownContextWindowOf(modelId);
}

/** 管理员按模型覆写的长对话摘要触发阈值（Token；index.ts 接上）。 */
type SummaryThresholdResolver = (
  modelId: string,
) => Promise<number | undefined>;
let summaryThresholdFor: SummaryThresholdResolver = async () => undefined;
export function setModelSummaryThresholdResolver(
  resolver: SummaryThresholdResolver,
): void {
  summaryThresholdFor = resolver;
}
export async function resolveSummaryThreshold(
  modelId: string,
): Promise<number | undefined> {
  try {
    const threshold = await Promise.race([
      summaryThresholdFor(modelId),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 1500).unref?.(),
      ),
    ]);
    if (
      typeof threshold === "number" &&
      Number.isFinite(threshold) &&
      threshold > 0
    ) {
      return threshold;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
/**
 * 模型目录说这一轮模型能不能看图（DESIGN.md §59 supportsImages；index.ts 接上）。
 * 经 modelInfo 下发给内核，内核按它处理历史/当前消息里的图片与文档块（QA1102-14）：false → 文字占位，
 * undefined → 目录没说就当能看（和识图回退的判断一致），不下发标记。
 */
type VisionResolver = (modelId: string) => Promise<boolean | undefined>;
let visionFor: VisionResolver = async () => undefined;
export function setModelVisionResolver(resolver: VisionResolver): void {
  visionFor = resolver;
}
export async function resolveModelVisionSupport(
  modelId: string,
): Promise<boolean | undefined> {
  try {
    const value = await Promise.race([
      visionFor(modelId),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 1500).unref?.(),
      ),
    ]);
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 目录说这一轮模型能不能收 `file` 文档块（QA1102-14；index.ts 接上）。没说就当不能收。 */
type FilesResolver = (modelId: string) => Promise<boolean | undefined>;
let filesFor: FilesResolver = async () => undefined;
export function setModelFileResolver(resolver: FilesResolver): void {
  filesFor = resolver;
}
export async function resolveModelFileSupport(
  modelId: string,
): Promise<boolean | undefined> {
  try {
    const value = await Promise.race([
      filesFor(modelId),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), 1500).unref?.(),
      ),
    ]);
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 思考预算（token）：Anthropic 协议开启 thinking 时，thinking 与正文共享 max_tokens 额度。
 * 其它厂商只传 reasoning_effort，没有独立数字预算，返回 0。
 */
export function thinkingBudgetForEffort(
  effort: RoutingEffortSetting | null | undefined,
  provider: "openai" | "anthropic",
  modelId?: string,
): number {
  const params = mapEffortToProviderParams(effort, provider, modelId);
  const thinking = params.thinking;
  if (!thinking || typeof thinking !== "object") return 0;
  const budget = (thinking as { budget_tokens?: unknown }).budget_tokens;
  return typeof budget === "number" && Number.isFinite(budget) && budget > 0
    ? Math.floor(budget)
    : 0;
}

/**
 * 把 thinking 预算计入输出上限（竞品借鉴 OpenBot #43655）：Anthropic 的 max_tokens 包含
 * thinking token，只按正文上限设置时，Medium 档 6144 的预算会超过 4096 的默认上限
 * （400 max_tokens must be greater than thinking.budget_tokens），或把正文额度挤到只剩一点。
 * 返回 正文上限 + 思考预算；没有思考预算时原样返回。
 */
export function outputLimitWithThinking(
  outputLimit: number | undefined,
  effort: RoutingEffortSetting | null | undefined,
  provider: "openai" | "anthropic",
  modelId?: string,
): number | undefined {
  if (outputLimit === undefined) return undefined;
  const budget = thinkingBudgetForEffort(effort, provider, modelId);
  return budget > 0 ? outputLimit + budget : outputLimit;
}

export type OutputLimitLanguageModelOptions = {
  provider?: "openai" | "anthropic";
  effort?: RoutingEffortSetting | null;
};

export function outputLimitLanguageModel<T>(
  model: T,
  modelId: string,
  options?: OutputLimitLanguageModelOptions,
): T {
  if (!model || typeof model !== "object") return model;
  const target = model as unknown as Record<string, unknown>;
  const isClaude = /^claude-/i.test(modelId);
  const fill = async (callOptions: unknown) => {
    const call = callOptions as { maxOutputTokens?: number } | undefined;
    if (!call || call.maxOutputTokens != null) return callOptions;
    const baseLimit = await resolveOutputLimit(modelId);
    const effort =
      options?.effort ??
      currentThreadTurnOverride()?.reasoningEffort ??
      "default";
    const provider = options?.provider ?? "anthropic";
    const budget = thinkingBudgetForEffort(effort, provider, modelId);
    if (isClaude) {
      // SDK 自己知道 Claude 的真实上限；只有开启思考且目录给了正文上限时，才把预算加到上限上。
      if (!baseLimit || budget <= 0) return callOptions;
      return { ...call, maxOutputTokens: baseLimit + budget };
    }
    const limit =
      baseLimit === undefined
        ? undefined
        : outputLimitWithThinking(baseLimit, effort, provider, modelId);
    return limit ? { ...call, maxOutputTokens: limit } : callOptions;
  };
  return new Proxy(model as unknown as object, {
    get(object, property) {
      if (
        (property === "doStream" || property === "doGenerate") &&
        typeof target[property] === "function"
      ) {
        const method = target[property] as (
          options: unknown,
        ) => Promise<unknown>;
        return async (options: unknown) =>
          method.call(object, await fill(options));
      }
      // 不传 receiver：模型类的私有字段只认它自己（同 meterLanguageModel）。
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  }) as unknown as T;
}

/** Optional desktop environment values may be present but blank; SDKs treat them as URLs. */
export function normalizeModelBaseUrls(
  environment: Record<string, string | undefined> = defaultRuntimeEnvironment(),
): void {
  for (const key of ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"]) {
    const value = environment[key]?.trim();
    if (!value) {
      delete environment[key];
    } else if (key === "ANTHROPIC_BASE_URL") {
      // The SDK appends only /messages; match the selector's versioned-base contract.
      const base = value.replace(/\/+$/, "");
      environment[key] = /\/v\d+$/.test(base) ? base : `${base}/v1`;
    } else {
      environment[key] = value;
    }
  }
}

export function runtimeModelForEnvironment(
  packageModel: RuntimeModel,
  environment: Record<string, string | undefined> = defaultRuntimeEnvironment(),
): RuntimeModel {
  const selectedModel = environment.BOT_MODEL?.trim();
  const selectedProvider = environment.BOT_PROVIDER?.trim().toLowerCase();
  // The desktop writes an empty provider when switching back to OpenAI. An absent
  // choice leaves the tenant package authoritative.
  const provider =
    selectedProvider === "anthropic"
      ? "anthropic"
      : selectedProvider === "openai" || selectedProvider === ""
        ? "openai"
        : packageModel.provider;
  const defaultModel =
    provider === packageModel.provider
      ? packageModel.defaultModel
      : provider === "anthropic"
        ? "claude-sonnet-4-5"
        : "gpt-5.6-terra";
  const selectedModelApplies =
    provider === "anthropic" ||
    ((!selectedProvider || selectedProvider === "openai") &&
      !!environment.OPENAI_BASE_URL?.trim());
  return {
    provider,
    plan: planModelForEnvironment(environment),
    defaultModel:
      selectedModelApplies && selectedModel ? selectedModel : defaultModel,
  };
}
