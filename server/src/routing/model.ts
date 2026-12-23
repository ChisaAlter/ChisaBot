import type { UsageKind } from "../../../shared/admin-workbench";
import { mapEffortToProviderParams } from "../../../shared/model-routing";
import { defaultRuntimeEnvironment } from "../config";
import type {
  RuntimeModel,
  RuntimeModelResolver,
} from "../conversation-runtime";
import { trustedEndpointFetch } from "../net/trusted-endpoint-fetch";
import type {
  ModelCallContext,
  ModelCallMeter,
  ModelCallUsage,
} from "../quotas/model-call-meter";

export type ModelCompleterContext = Partial<
  Pick<ModelCallContext, "userId" | "isAdmin" | "kind" | "scenario" | "agentId">
>;

export type ModelCompleter = (
  prompt: string,
  signal?: AbortSignal,
  context?: ModelCompleterContext,
) => Promise<string>;

export type CompleterUsage = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** 从 OpenAI / Anthropic 非流式响应体读取用量；没有 usage 字段时返回 null。 */
export function readCompleterUsage(
  body: unknown,
  anthropic: boolean,
): CompleterUsage | null {
  if (!body || typeof body !== "object") return null;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;
  const raw = usage as Record<string, unknown>;
  if (anthropic) {
    const input = finiteCount(raw.input_tokens) ?? 0;
    const output = finiteCount(raw.output_tokens) ?? 0;
    const cacheRead = finiteCount(raw.cache_read_input_tokens);
    const cacheWrite = finiteCount(raw.cache_creation_input_tokens);
    return {
      inputTokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0),
      outputTokens: output,
      reasoningTokens: 0,
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    };
  }
  const prompt = finiteCount(raw.prompt_tokens) ?? 0;
  const completion = finiteCount(raw.completion_tokens) ?? 0;
  const promptDetails =
    raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object"
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    raw.completion_tokens_details &&
    typeof raw.completion_tokens_details === "object"
      ? (raw.completion_tokens_details as Record<string, unknown>)
      : undefined;
  const cacheRead = finiteCount(promptDetails?.cached_tokens);
  const reasoning = finiteCount(completionDetails?.reasoning_tokens) ?? 0;
  return {
    inputTokens: Math.max(prompt, cacheRead ?? 0),
    outputTokens: completion,
    reasoningTokens: reasoning,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
  };
}

/**
 * The one model call the router makes, kept apart from the routing logic so that logic stays a pure
 * function the tests drive without a network. This reuses the deployment's own model and key — the
 * same ones the built-in coworkers answer on — so a router is never a second thing to configure.
 *
 * It throws on a missing key or a bad response on purpose: the router treats a throw as "not sure"
 * and lands on the default, so failure here is a soft landing, not an error a person sees.
 */
export function createModelCompleter(deps: {
  model: RuntimeModel;
  resolveApiKey: () => Promise<string | null>;
  resolveConnection?: RuntimeModelResolver;
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * 默认 "json"：路由/工具选择这类结构化判决消费方，请求带 response_format json_object。
   * 自由文本消费方（composer 的 AI 建议/行内补全）必须传 "text"——强制 JSON 化会让
   * 推理模型直接报错或产出 JSON 壳，补全解析恒空，功能静默死亡。
   */
  responseFormat?: "json" | "text";
  /** 可选输出 token 硬上限（如直插分诊严格限制 160）。 */
  maxTokens?: number;
  /** 为 true 时按厂商契约显式禁用推理/思考 token（triage 等低延迟场景）。 */
  disableThinking?: boolean;
  /** 单次请求超时预算（毫秒，默认 10_000）。 */
  timeoutMs?: number;
  /** PERF-04：统一配额预留与用量账本。 */
  meter?: ModelCallMeter;
  kind?: UsageKind;
  scenario?: string;
  agentId?: string;
}): ModelCompleter {
  return async (
    prompt: string,
    signal?: AbortSignal,
    context?: ModelCompleterContext,
  ) => {
    signal?.throwIfAborted();
    const connection = await deps.resolveConnection?.();
    const model = connection?.model ?? deps.model;
    const key = connection ? connection.apiKey : await deps.resolveApiKey();
    signal?.throwIfAborted();
    if (!key && model.useApiKey !== false) throw new Error("no model key");
    const anthropic = model.provider === "anthropic";
    const maxTokens =
      typeof deps.maxTokens === "number" &&
      Number.isFinite(deps.maxTokens) &&
      deps.maxTokens >= 1
        ? Math.floor(deps.maxTokens)
        : undefined;
    const callContext: ModelCallContext = {
      ...(context?.userId ? { userId: context.userId } : {}),
      ...(context?.isAdmin !== undefined ? { isAdmin: context.isAdmin } : {}),
      kind: context?.kind ?? deps.kind ?? "chat",
      ...(context?.scenario ?? deps.scenario
        ? { scenario: context?.scenario ?? deps.scenario }
        : {}),
      ...(context?.agentId ?? deps.agentId
        ? { agentId: context?.agentId ?? deps.agentId }
        : {}),
      model: model.defaultModel,
      requestChars: prompt.length,
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
    };
    let reservation = null;
    if (deps.meter) {
      reservation = await deps.meter.admit(callContext);
    }
    let settled = false;
    const settle = async (
      usage: ModelCallUsage,
      reservationToSettle: typeof reservation,
    ) => {
      if (!deps.meter || settled) return;
      settled = true;
      await deps.meter.record(callContext, usage, reservationToSettle);
    };
    const thinkingParams = deps.disableThinking
      ? mapEffortToProviderParams("none", model.provider, model.defaultModel)
      : {};
    const effectiveTimeoutMs =
      typeof deps.timeoutMs === "number" &&
      Number.isFinite(deps.timeoutMs) &&
      deps.timeoutMs > 0
        ? Math.floor(deps.timeoutMs)
        : 10_000;
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(
        new Error(`router model timed out after ${effectiveTimeoutMs}ms`),
      );
    }, effectiveTimeoutMs);
    timeoutTimer.unref?.();
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;
    const startedAt = Date.now();
    try {
      const response = await trustedEndpointFetch(
        "model-provider",
        runtimeModelEndpoint(model, deps.environment),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(anthropic ? { "anthropic-version": "2023-06-01" } : {}),
            ...(model.useApiKey === false
              ? {}
              : anthropic
                ? { "x-api-key": key ?? "" }
                : { authorization: `Bearer ${key}` }),
          },
          body: JSON.stringify({
            model: model.defaultModel,
            ...thinkingParams,
            /*
             * No temperature.
             *
             * It was zero, for a router that answers the same way twice. Reasoning models refuse the
             * setting outright — "Unsupported value: 'temperature' does not support 0 with this model.
             * Only the default (1) value is supported" — and this call treats a throw as "not sure", so
             * every routing decision quietly became the default coworker and the roster was never
             * consulted. A question naming Google Drive went to a Bot holding no Drive tools, which is
             * the exact failure the roster exists to prevent, and nothing said so.
             *
             * Omitted rather than set per model, because a list of which models accept it is a list that
             * goes stale. `response_format` and a prompt that asks for one object keep the answer tight,
             * and the confidence floor still sends an unsure match to the default.
             */
            ...(anthropic
              ? { max_tokens: maxTokens ?? 1024 }
              : {
                  ...(deps.responseFormat === "text"
                    ? {}
                    : { response_format: { type: "json_object" } }),
                  ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
                }),
            messages: [{ role: "user", content: prompt }],
          }),
          signal: requestSignal,
          redirect: "error",
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        await settle(
          {
            inputTokens: 0,
            outputTokens: 0,
            status: "error",
            errorKind: `http_${response.status}`,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
          reservation,
        );
        throw new Error(`router model answered ${response.status}`);
      }
      const body = (await response.json()) as {
        choices?: { message?: { content?: unknown } }[];
        content?: { type?: string; text?: unknown }[];
      };
      const content = anthropic
        ? body.content
            ?.filter(
              (block) => block.type === "text" && typeof block.text === "string",
            )
            .map((block) => block.text)
            .join("") || undefined
        : body.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        await settle(
          {
            inputTokens: 0,
            outputTokens: 0,
            status: "error",
            errorKind: "empty_response",
            durationMs: Math.max(0, Date.now() - startedAt),
          },
          reservation,
        );
        throw new Error("router model returned no text");
      }
      const usage = readCompleterUsage(body, anthropic);
      await settle(
        {
          inputTokens: usage?.inputTokens ?? Math.ceil(prompt.length / 4),
          outputTokens: usage?.outputTokens ?? Math.ceil(content.length / 4),
          reasoningTokens: usage?.reasoningTokens ?? 0,
          ...(usage?.cacheReadTokens !== undefined
            ? { cacheReadTokens: usage.cacheReadTokens }
            : {}),
          ...(usage?.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: usage.cacheWriteTokens }
            : {}),
          status: "ok",
          durationMs: Math.max(0, Date.now() - startedAt),
        },
        reservation,
      );
      return content;
    } catch (error) {
      if (!settled && deps.meter) {
        settled = true;
        await deps.meter.release(callContext, reservation);
      }
      throw error;
    } finally {
      clearTimeout(timeoutTimer);
    }
  };
}

export function runtimeModelEndpoint(
  model: RuntimeModel,
  environment: Record<string, string | undefined> = defaultRuntimeEnvironment(),
): string {
  if (model.baseUrl)
    return `${model.baseUrl.replace(/\/+$/, "")}/${model.provider === "anthropic" ? "messages" : "chat/completions"}`;
  return model.provider === "anthropic"
    ? anthropicMessagesUrl(environment)
    : chatCompletionsUrl(environment);
}

/**
 * Where this deployment's `/chat/completions` actually is.
 *
 * `/v1` USED TO BE APPENDED UNCONDITIONALLY, and that was wrong for every deployment that set the
 * variable. `.env.example` documents it with the version in it
 * (`https://gateway.internal/v1`), because that is the shape the AI SDK wants: it takes `baseURL`
 * verbatim and asks for `/chat/completions` under it, which is how the built-in Bots reach the same
 * endpoint. Appending here produced `/v1/v1/chat/completions`, so on a gateway — the entire reason
 * the variable exists — every call from this function 404'd.
 *
 * That failure was invisible, which is the worst part. The router treats a throw as "not sure" and
 * lands on the default coworker, so a deployment behind a gateway silently stopped routing and
 * nothing anywhere said why. Tool selection reads through the same function and would have failed
 * the same way, offering the whole catalogue on the deployments most likely to have a big one.
 *
 * So the version segment is added only when the configured URL does not already end in one, and the
 * unset case keeps the public API's own `https://api.openai.com/v1`.
 */
export function chatCompletionsUrl(
  environment: Record<string, string | undefined>,
): string {
  const base = (environment.OPENAI_BASE_URL?.trim() || "https://api.openai.com")
    // A trailing slash is the difference between `/v1` and `/v1/`, and no more than that.
    .replace(/\/+$/, "");
  return /\/v\d+$/.test(base)
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
}

/** Native Anthropic endpoint, accepting the same versioned base URL as the runtime. */
export function anthropicMessagesUrl(
  environment: Record<string, string | undefined>,
): string {
  const base = (
    environment.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com"
  ).replace(/\/+$/, "");
  return /\/v\d+$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
}
