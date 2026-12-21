import { mapEffortToProviderParams } from "../../../shared/model-routing";
import { defaultRuntimeEnvironment } from "../config";
import type {
  RuntimeModel,
  RuntimeModelResolver,
} from "../conversation-runtime";
import { trustedEndpointFetch } from "../net/trusted-endpoint-fetch";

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
}): (prompt: string, signal?: AbortSignal) => Promise<string> {
  return async (prompt: string, signal?: AbortSignal) => {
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
      if (typeof content !== "string")
        throw new Error("router model returned no text");
      return content;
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
