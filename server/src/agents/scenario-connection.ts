/**
 * 场景化连接解析包装：把「按场景配置的主模型」套用到现有的运行时连接解析上。
 *
 * 用于 titler / review / 连通性自检这类「单次模型调用」的消费方：它们每次调用前都通过
 * RuntimeModelResolver 取一份连接快照，因此只要在快照返回前按场景配置覆盖
 * `model.defaultModel`，场景主模型就生效了；其余字段（provider / baseUrl / apiKey /
 * keyPool）逐字节保留，空配置时返回值与原解析器完全一致。
 *
 * 不做的事：
 * - 不注入 fallback 链——这些消费方本身没有备用链概念（失败重试由各自队列负责）；
 * - 不改 effort / timeout——需要 per-call 动态机制的消费方各自接入（chat 已在 dsh-runtime）。
 */
import {
  type ModelScenario,
  type ModelScenarioRoutingConfig,
  resolveScenarioRoute,
  type ScenarioRouteConsumer,
  type ScenarioRouteEventInput,
  scenarioRouteOverrides,
} from "../../../shared/model-scenario-routing";
import type {
  RuntimeModelConnection,
  RuntimeModelResolver,
} from "../conversation-runtime";
import type { ModelCompleter, ModelCompleterContext } from "../routing/model";
import { redactSecretText } from "../workflows/format";
import type { ScenarioRoutingService } from "./model-scenario-routing";

/** 决策日志回调：由 composition root 注入落库策略；缺省不记。 */
export type ScenarioEventLogger = (
  event: ScenarioRouteEventInput,
) => Promise<void> | void;

export function scenarioConnectionResolver(
  scenario: ModelScenario,
  base: RuntimeModelResolver,
  routing: Pick<ScenarioRoutingService, "config">,
  log?: ScenarioEventLogger,
): RuntimeModelResolver {
  return async () => {
    const [connection, config] = await Promise.all([
      base(),
      routing.config().catch(() => null),
    ]);
    const route = config ? resolveScenarioRoute(config, scenario) : null;
    if (!route?.model) return connection;
    void log?.({
      scenario,
      consumer: scenario === "title" ? "title" : "chat",
      configured: scenarioRouteOverrides(route).length > 0,
      chain: [route.model],
      chosenModel: route.model,
      outcome: "resolved",
    })?.catch?.(() => {});
    return {
      ...connection,
      model: { ...connection.model, defaultModel: route.model },
    };
  };
}

/**
 * 场景化 completer 链：单次文本调用（审批审查这类）在场景配置了主模型时按
 * `primary → fallbacks` 顺序尝试，任一成功即返回；全部失败抛最后一次错误，
 * 由消费方自己的重试 / 降级逻辑处理。场景未配置时逐字节沿用基础 completer——
 * 也就是升级前「部署默认模型一次调用」的行为。
 *
 * 每一次尝试都独立取连接快照（与现状一致：轮换的凭据下一次调用即生效），
 * 只覆盖 `model.defaultModel` 为链上对应模型。
 */
export function createScenarioCompleter(options: {
  scenario: ModelScenario;
  routing: Pick<ScenarioRoutingService, "config">;
  baseConnection: RuntimeModelResolver;
  /** 给定连接解析器构造一个单模型 completer（通常是 createModelCompleter 的偏应用）。 */
  completerFor: (
    resolveConnection: RuntimeModelResolver,
  ) => (
    prompt: string,
    signal?: AbortSignal,
    context?: ModelCompleterContext,
  ) => Promise<string>;
  /** 决策日志里的消费方标签；历史调用方（审批审查）缺省为 review。 */
  consumer?: ScenarioRouteConsumer;
  log?: ScenarioEventLogger;
}): (
  prompt: string,
  signal?: AbortSignal,
  context?: ModelCompleterContext,
) => Promise<string> {
  const consumer = options.consumer ?? "review";
  return async (prompt, signal, context) => {
    const config = await options.routing.config().catch(() => null);
    const route = config
      ? resolveScenarioRoute(config, options.scenario)
      : null;
    const chain = route
      ? [route.model, ...route.fallbacks].filter(Boolean)
      : [];
    if (!chain.length) {
      return options.completerFor(options.baseConnection)(
        prompt,
        signal,
        context,
      );
    }
    let lastError: unknown = new Error("没有可用的模型。");
    for (const [index, modelId] of chain.entries()) {
      const resolveConnection: RuntimeModelResolver = async () => {
        const connection = await options.baseConnection();
        return {
          ...connection,
          model: { ...connection.model, defaultModel: modelId },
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
            scenario: options.scenario,
            consumer,
            configured: true,
            chain,
            chosenModel: modelId,
            outcome: index === 0 ? "resolved" : "fallback",
            detail:
              index === 0
                ? null
                : `主模型 ${chain[0]} 失败，由链上第 ${index + 1} 位接管。`,
          })
          ?.catch?.(() => {});
        return text;
      } catch (error) {
        lastError = error;
      }
    }
    void options
      .log?.({
        scenario: options.scenario,
        consumer,
        configured: true,
        chain,
        chosenModel: null,
        outcome: "failed",
        detail: "链上全部模型调用失败。",
      })
      ?.catch?.(() => {});
    throw lastError;
  };
}

/** 后台认知任务（记忆复盘等）在未配置自身场景模型时可借用的低成本辅助场景槽位。 */
export const BACKGROUND_COGNITION_AUXILIARY_SCENARIOS: readonly ModelScenario[] =
  ["completion", "triage"];

export type BackgroundCognitionChain = {
  chain: string[];
  via: ModelScenario | null;
};

function dedupeModels(models: readonly string[]): string[] {
  return models.filter(
    (id, index) => Boolean(id) && models.indexOf(id) === index,
  );
}

/**
 * 解析后台认知任务的有序模型链：优先用任务自己的场景（如 memoryExtraction），
 * 未配置时退到低成本辅助槽位（auxiliaryModel 等价机制：completion → triage），
 * 都没有则返回空链（消费方沿用部署默认连接）。
 */
export function resolveBackgroundCognitionChain(
  config: ModelScenarioRoutingConfig | null | undefined,
  scenario: ModelScenario,
  auxiliaryScenarios: readonly ModelScenario[] = BACKGROUND_COGNITION_AUXILIARY_SCENARIOS,
): BackgroundCognitionChain {
  if (!config) return { chain: [], via: null };
  const own = resolveScenarioRoute(config, scenario);
  const ownChain = dedupeModels([own.model, ...own.fallbacks].filter(Boolean));
  if (ownChain.length) return { chain: ownChain, via: scenario };
  for (const auxiliary of auxiliaryScenarios) {
    if (auxiliary === scenario) continue;
    const route = resolveScenarioRoute(config, auxiliary);
    const chain = dedupeModels(
      [route.model, ...route.fallbacks].filter(Boolean),
    );
    if (chain.length) return { chain, via: auxiliary };
  }
  return { chain: [], via: null };
}

/** 连接快照的 provider 身份（provider 族 + 规范化 baseUrl），用于识别跨 provider 回退。 */
export function modelConnectionProviderKey(
  connection: RuntimeModelConnection,
): string {
  const base = (connection.model.baseUrl ?? "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
  return `${connection.model.provider}|${base}`;
}

/**
 * 后台认知任务的场景化 completer（auxiliaryModel 路由 + 隐私 fencing）：
 * - 模型链：任务场景（memoryExtraction）→ 低成本辅助槽位（completion → triage）→ 默认连接；
 * - 隐私遮罩：每次调用前先对 prompt 做密钥脱敏；回退模型解析到不同 provider 时，
 *   从原始 prompt 重新生成一份遮罩副本再发送（跨 provider fallback 重遮罩）；
 * - 每次尝试独立取连接快照，仅覆盖 `model.defaultModel`。
 */
export function createBackgroundCognitionCompleter(options: {
  scenario: ModelScenario;
  auxiliaryScenarios?: readonly ModelScenario[];
  routing: Pick<ScenarioRoutingService, "config">;
  baseConnection: RuntimeModelResolver;
  /** 测试/多 provider 部署注入：按模型解析到不同 provider 的连接快照。 */
  connectionForModel?: (
    modelId: string,
    base: RuntimeModelResolver,
  ) => Promise<RuntimeModelConnection>;
  completerFor: (resolveConnection: RuntimeModelResolver) => ModelCompleter;
  redact?: (text: string) => string;
  consumer?: ScenarioRouteConsumer;
  log?: ScenarioEventLogger;
}): ModelCompleter {
  const consumer = options.consumer ?? "memory";
  const redact = options.redact ?? redactSecretText;
  return async (prompt, signal, context) => {
    const config = await options.routing.config().catch(() => null);
    const resolved = resolveBackgroundCognitionChain(
      config,
      options.scenario,
      options.auxiliaryScenarios,
    );
    const baselinePrompt = redact(prompt);
    if (resolved.chain.length === 0) {
      const snapshot = await options.baseConnection();
      return options.completerFor(async () => snapshot)(
        baselinePrompt,
        signal,
        context,
      );
    }
    let lastError: unknown = new Error("没有可用的模型。");
    let primaryProviderKey: string | null = null;
    for (const [index, modelId] of resolved.chain.entries()) {
      let snapshot: RuntimeModelConnection;
      try {
        snapshot = options.connectionForModel
          ? await options.connectionForModel(modelId, options.baseConnection)
          : await (async () => {
              const base = await options.baseConnection();
              return {
                ...base,
                model: { ...base.model, defaultModel: modelId },
              };
            })();
      } catch (error) {
        lastError = error;
        continue;
      }
      let attemptPrompt = baselinePrompt;
      const providerKey = modelConnectionProviderKey(snapshot);
      if (index === 0) primaryProviderKey = providerKey;
      else if (primaryProviderKey && providerKey !== primaryProviderKey) {
        attemptPrompt = redact(prompt);
      }
      const fixed = snapshot;
      try {
        const text = await options.completerFor(async () => fixed)(
          attemptPrompt,
          signal,
          context,
        );
        void options
          .log?.({
            scenario: options.scenario,
            consumer,
            configured: true,
            chain: resolved.chain,
            chosenModel: modelId,
            outcome: index === 0 ? "resolved" : "fallback",
            detail:
              index === 0
                ? resolved.via === options.scenario
                  ? null
                  : `任务场景未配置，使用辅助槽位 ${resolved.via} 的模型链。`
                : `主模型 ${resolved.chain[0]} 失败，由链上第 ${index + 1} 位接管。`,
          })
          ?.catch?.(() => {});
        return text;
      } catch (error) {
        lastError = error;
      }
    }
    void options
      .log?.({
        scenario: options.scenario,
        consumer,
        configured: true,
        chain: resolved.chain,
        chosenModel: null,
        outcome: "failed",
        detail: "链上全部模型调用失败。",
      })
      ?.catch?.(() => {});
    throw lastError;
  };
}
