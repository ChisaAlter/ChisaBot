import type { UsageKind } from "../../../shared/admin-workbench";
import { normalizeModelBaseUrl } from "../../../shared/model-base-url";
import {
  mapEffortToProviderParams,
  type ResolvedReasoningEffort,
} from "../../../shared/model-routing";
import { isRecordObject as isRecord } from "../../../shared/record-guards";
import type { ModelObservationService } from "../agents/model-observation";
import { reasonWithoutStatement } from "../db/query-failure";
import {
  buildConnectionPoolKeys,
  type ModelConnectionPooledKeyRuntime,
  modelPoolId,
} from "../model-settings";
import { trustedEndpointFetch } from "../net/trusted-endpoint-fetch";
import {
  QuotaExceededError,
  type QuotaReservation,
  type RecordUsageInput,
} from "../quotas/service";
import type { ModelKeyPool, ModelPoolKey } from "./key-pool";

export type ModelProxyQuotaOptions = {
  userId: string;
  isAdmin?: boolean;
  resolveIsAdmin?: (userId: string) => Promise<boolean>;
  admit: (input: {
    userId: string;
    isAdmin: boolean;
    model: string;
    requestChars?: number;
    maxOutputTokens?: number;
    now?: number;
  }) => Promise<QuotaReservation | null>;
  recordUsage: (input: RecordUsageInput) => Promise<void>;
};

export type ModelProxyUsageBreakdownReporter = (input: {
  ownerUserId: string;
  kind: UsageKind;
  modelId: string;
  effort: ResolvedReasoningEffort;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  createdAt: number;
  provider?: string;
  agentId?: string;
  scenario?: string;
  durationMs?: number;
  status?: "ok" | "error";
  errorKind?: string;
}) => Promise<unknown> | unknown;

export type ModelConnectionProxyOptions = {
  stickyKey?: string;
  keyPool?: ModelKeyPool;
  poolId?: string;
  quota?: ModelProxyQuotaOptions;
  estimatePromptChars?: (bodyText: string) => number;
  now?: () => number;
  /** 动态思考强度（非 default 时自动映射并注入厂商请求参数）。 */
  reasoningEffort?: ResolvedReasoningEffort;
  /** 可选脱敏请求观测器（管理员热启停，绝不记录凭据与思维链）。 */
  observer?: Pick<ModelObservationService, "isEnabled" | "record">;
  /** 可选细分用量账本上报器（含 kind 与 reasoningTokens）。 */
  onUsageBreakdown?: ModelProxyUsageBreakdownReporter;
  usageKind?: UsageKind;
  ownerUserId?: string;
  /** 用量分析维度：产生用量的 agent/bot id 与路由场景名（CB-146）。 */
  agentId?: string;
  scenario?: string;
};

const RETRYABLE_KEY_STATUSES = new Set([429, 402, 401, 403]);
const MAX_JSON_USAGE_BUFFER_BYTES = 2 * 1024 * 1024;

function pickFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

export function buildQuotaExceededResponse(
  error: QuotaExceededError,
): Response {
  return Response.json(
    {
      error: error.message,
      code: error.code,
      limitType: error.limitType,
      used: error.used,
      limit: error.limit,
      resetAtUtc: error.resetAtUtc,
    },
    { status: 429, headers: { "cache-control": "no-store" } },
  );
}

function createUsageTracker(input: {
  model: string;
  requestChars: number;
  quota?: ModelProxyQuotaOptions;
  reservation: QuotaReservation | null;
  nowFn: () => number;
  onUsageBreakdown?: ModelProxyUsageBreakdownReporter;
  usageKind?: UsageKind;
  ownerUserId?: string;
  effort?: ResolvedReasoningEffort;
  startedAt?: number;
  provider?: string;
  agentId?: string;
  scenario?: string;
}) {
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens = 0;
  let reasoningTokens = 0;
  let outputChars = 0;
  let rawTextChars = 0;
  let hasStructuredPayload = false;
  let sawSse = false;
  let sawDone = false;
  let lineBuffer = "";
  let jsonBuffer = "";
  let jsonOverflow = false;
  let finalizePromise: Promise<void> | null = null;
  const decoder = new TextDecoder("utf-8");

  const inspectUsageObject = (usage: Record<string, unknown>) => {
    const inVal = pickFiniteNumber(usage.prompt_tokens, usage.input_tokens);
    if (inVal !== undefined) inputTokens = inVal;
    const outVal = pickFiniteNumber(
      usage.completion_tokens,
      usage.output_tokens,
    );
    if (outVal !== undefined) outputTokens = outVal;

    const promptDetails = isRecord(usage.prompt_tokens_details)
      ? usage.prompt_tokens_details
      : undefined;
    const inputDetails = isRecord(usage.input_tokens_details)
      ? usage.input_tokens_details
      : undefined;
    const completionDetails = isRecord(usage.completion_tokens_details)
      ? usage.completion_tokens_details
      : undefined;
    const outputDetails = isRecord(usage.output_tokens_details)
      ? usage.output_tokens_details
      : undefined;
    const cacheVal = pickFiniteNumber(
      promptDetails?.cached_tokens,
      inputDetails?.cached_tokens,
      usage.cache_read_input_tokens,
    );
    if (cacheVal !== undefined) cacheReadTokens = cacheVal;
    const reasoningVal = pickFiniteNumber(
      completionDetails?.reasoning_tokens,
      outputDetails?.reasoning_tokens,
      usage.reasoning_tokens,
    );
    if (reasoningVal !== undefined) reasoningTokens = reasoningVal;
  };

  const inspectChoices = (choices: unknown[]) => {
    for (const item of choices) {
      if (!isRecord(item)) continue;
      const container = isRecord(item.delta)
        ? item.delta
        : isRecord(item.message)
          ? item.message
          : null;
      if (!container) continue;
      if (typeof container.content === "string") {
        outputChars += container.content.length;
      }
      if (typeof container.reasoning_content === "string") {
        outputChars += container.reasoning_content.length;
      }
      if (Array.isArray(container.tool_calls)) {
        for (const call of container.tool_calls) {
          if (!isRecord(call) || !isRecord(call.function)) continue;
          if (typeof call.function.arguments === "string") {
            outputChars += call.function.arguments.length;
          }
        }
      }
    }
  };

  const inspectAnthropicContent = (content: unknown[]) => {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (typeof block.text === "string") outputChars += block.text.length;
      if (typeof block.thinking === "string") {
        outputChars += block.thinking.length;
      }
    }
  };

  const inspectPayload = (payload: unknown) => {
    if (!isRecord(payload)) return;
    hasStructuredPayload = true;

    if (isRecord(payload.usage)) {
      inspectUsageObject(payload.usage);
    }
    if (
      payload.type === "message_start" &&
      isRecord(payload.message) &&
      isRecord(payload.message.usage)
    ) {
      inspectUsageObject(payload.message.usage);
    }
    if (payload.type === "content_block_delta" && isRecord(payload.delta)) {
      if (typeof payload.delta.text === "string") {
        outputChars += payload.delta.text.length;
      }
      if (typeof payload.delta.thinking === "string") {
        outputChars += payload.delta.thinking.length;
      }
      if (typeof payload.delta.partial_json === "string") {
        outputChars += payload.delta.partial_json.length;
      }
    }
    if (Array.isArray(payload.choices)) {
      inspectChoices(payload.choices);
    }
    if (payload.type === "message" && Array.isArray(payload.content)) {
      inspectAnthropicContent(payload.content);
    }
  };

  const processLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("data:")) {
      sawSse = true;
      const body = trimmed.slice(5).trim();
      if (!body) return;
      if (body === "[DONE]") {
        sawDone = true;
        return;
      }
      try {
        inspectPayload(JSON.parse(body));
      } catch {
        // 忽略非 JSON SSE 数据行，不影响流透传与后续汇总。
      }
    }
  };

  const appendText = (text: string) => {
    if (!text) return;
    rawTextChars += text.length;
    if (!sawSse && !jsonOverflow) {
      if (jsonBuffer.length + text.length <= MAX_JSON_USAGE_BUFFER_BYTES) {
        jsonBuffer += text;
      } else {
        jsonOverflow = true;
        jsonBuffer = "";
      }
    }
    lineBuffer += text;
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      processLine(line);
      newlineIndex = lineBuffer.indexOf("\n");
    }
  };

  return {
    feedBytes(chunk: Uint8Array) {
      appendText(decoder.decode(chunk, { stream: true }));
    },
    hasSeenDone() {
      return sawDone;
    },
    finalize(): Promise<void> {
      if (finalizePromise) return finalizePromise;
      appendText(decoder.decode());
      if (lineBuffer.trim()) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      if (!sawSse && !jsonOverflow && jsonBuffer.trim()) {
        try {
          inspectPayload(JSON.parse(jsonBuffer));
        } catch {
          // 非标准 JSON 响应体回退到按字符长度估算输出 tokens。
        }
      }
      const effectiveOutputChars = hasStructuredPayload
        ? outputChars
        : rawTextChars;
      const finalInputTokens =
        inputTokens ?? Math.ceil(Math.max(0, input.requestChars) / 4);
      const finalOutputTokens =
        outputTokens ?? Math.ceil(Math.max(0, effectiveOutputChars) / 4);
      const settledAt = input.nowFn();
      const pending: Promise<unknown>[] = [];
      if (input.quota) {
        const quota = input.quota;
        pending.push(
          Promise.resolve(
            quota.recordUsage({
              userId: quota.userId,
              model: input.model,
              inputTokens: finalInputTokens,
              outputTokens: finalOutputTokens,
              cacheReadTokens,
              requests: 1,
              now: settledAt,
              ...(input.reservation ? { reservation: input.reservation } : {}),
            }),
          ).catch((error) => {
            // 流结束后异步记账失败不能打断已返回给调用方的流，但必须可观测。
            console.warn(
              JSON.stringify({
                type: "quota-usage-record-failed",
                userId: quota.userId,
                model: input.model,
                reason: reasonWithoutStatement(error),
              }),
            );
          }),
        );
      }
      const breakdownUserId = input.ownerUserId ?? input.quota?.userId;
      if (input.onUsageBreakdown && breakdownUserId) {
        pending.push(
          Promise.resolve(
            input.onUsageBreakdown({
              ownerUserId: breakdownUserId,
              kind: input.usageKind ?? "chat",
              modelId: input.model,
              effort: input.effort ?? "default",
              inputTokens: finalInputTokens,
              outputTokens: finalOutputTokens,
              reasoningTokens,
              createdAt: settledAt,
              ...(input.provider ? { provider: input.provider } : {}),
              ...(input.agentId ? { agentId: input.agentId } : {}),
              ...(input.scenario ? { scenario: input.scenario } : {}),
              ...(typeof input.startedAt === "number"
                ? { durationMs: Math.max(0, settledAt - input.startedAt) }
                : {}),
              status: "ok",
            }),
          ).catch(() => {}),
        );
      }
      finalizePromise = Promise.all(pending).then(() => undefined);
      return finalizePromise;
    },
  };
}

/** The Host spends its run capability; only configured credentials reach the model endpoint. */
export function createModelConnectionProxy(
  connection: {
    provider: "openai" | "anthropic";
    baseUrl: string;
    apiKey?: string | null;
    useApiKey?: boolean;
    pooledKeys?: readonly ModelConnectionPooledKeyRuntime[];
  },
  modelIds: readonly string[],
  toolNames: readonly string[],
  runSignal: AbortSignal,
  options?: ModelConnectionProxyOptions,
) {
  const anthropic = connection.provider === "anthropic";
  const endpoint = `${normalizeModelBaseUrl(connection.provider, connection.baseUrl)}/${anthropic ? "messages" : "chat/completions"}`;
  const models = new Set(modelIds);
  const tools = new Set(toolNames);
  const nowFn = options?.now ?? Date.now;
  const poolCandidates: ModelPoolKey[] = buildConnectionPoolKeys({
    apiKey: connection.apiKey ?? null,
    useApiKey: connection.useApiKey !== false,
    ...(connection.pooledKeys
      ? { pooledKeys: [...connection.pooledKeys] }
      : {}),
  });
  const poolId = options?.poolId ?? modelPoolId(connection);
  const useKeyPool = Boolean(
    options?.keyPool &&
      connection.useApiKey !== false &&
      (connection.pooledKeys?.length ?? 0) > 0,
  );

  return async (
    body: unknown,
    requestSignal: AbortSignal,
  ): Promise<Response> => {
    if (!body || typeof body !== "object" || Array.isArray(body))
      return Response.json(
        { error: "Model request is required." },
        { status: 400 },
      );
    const request = body as {
      model?: unknown;
      tools?: unknown;
      max_tokens?: unknown;
      max_completion_tokens?: unknown;
    };
    if (typeof request.model !== "string" || !models.has(request.model))
      return Response.json(
        { error: "This model was not selected for the run." },
        { status: 403 },
      );
    if (
      request.tools !== undefined &&
      (!Array.isArray(request.tools) ||
        request.tools.some((tool) => {
          const name = anthropic ? tool?.name : tool?.function?.name;
          return typeof name !== "string" || !tools.has(name);
        }))
    )
      return Response.json(
        { error: "The model request contains an ungranted tool." },
        { status: 403 },
      );
    if (connection.useApiKey !== false && poolCandidates.length === 0)
      return Response.json(
        { error: "The configured model API key is missing." },
        { status: 401 },
      );

    const streamAbort = new AbortController();
    const combinedSignal = AbortSignal.any([
      runSignal,
      requestSignal,
      streamAbort.signal,
    ]);
    combinedSignal.throwIfAborted();

    const effortParams =
      options?.reasoningEffort && options.reasoningEffort !== "default"
        ? mapEffortToProviderParams(
            options.reasoningEffort,
            connection.provider,
            request.model,
          )
        : {};
    let outboundBody: Record<string, unknown> = body as Record<string, unknown>;
    const effortKeys = Object.keys(effortParams);
    if (effortKeys.length > 0) {
      const merged = { ...outboundBody };
      const maxTokens =
        typeof merged.max_tokens === "number" &&
        Number.isFinite(merged.max_tokens)
          ? Math.floor(merged.max_tokens)
          : undefined;
      for (const [key, value] of Object.entries(effortParams)) {
        if (merged[key] !== undefined) continue;
        if (
          anthropic &&
          key === "thinking" &&
          isRecord(value) &&
          value.type === "enabled" &&
          typeof value.budget_tokens === "number" &&
          Number.isFinite(value.budget_tokens)
        ) {
          // Anthropic 要求 budget_tokens >= 1024 且严格小于 max_tokens；max_tokens <= 1024 时跳过开启思考。
          if (maxTokens !== undefined) {
            if (maxTokens <= 1024) continue;
            const clampedBudget = Math.min(
              Math.floor(value.budget_tokens),
              Math.max(1024, maxTokens - 1024),
            );
            merged[key] = { ...value, budget_tokens: clampedBudget };
            continue;
          }
        }
        merged[key] = value;
      }
      outboundBody = merged;
    }

    const bodyText = JSON.stringify(outboundBody);
    const requestStartedAt = nowFn();
    const requestChars = options?.estimatePromptChars
      ? Math.max(0, options.estimatePromptChars(bodyText))
      : bodyText.length;
    const declaredMaxOutput = [
      request.max_tokens,
      request.max_completion_tokens,
    ].find(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value) && value > 0,
    );

    let reservation: QuotaReservation | null = null;
    if (options?.quota) {
      try {
        const isAdmin = options.quota.resolveIsAdmin
          ? await options.quota.resolveIsAdmin(options.quota.userId)
          : (options.quota.isAdmin ?? false);
        reservation = await options.quota.admit({
          userId: options.quota.userId,
          isAdmin,
          model: request.model,
          requestChars,
          maxOutputTokens: declaredMaxOutput,
          now: nowFn(),
        });
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          return buildQuotaExceededResponse(error);
        }
        throw error;
      }
    }
    const releaseReservation = async (): Promise<void> => {
      const quota = options?.quota;
      if (!reservation || !quota) return;
      const released = reservation;
      reservation = null;
      try {
        await quota.recordUsage({
          userId: quota.userId,
          model: released.model,
          inputTokens: 0,
          outputTokens: 0,
          requests: 0,
          now: nowFn(),
          reservation: released,
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            type: "quota-reservation-release-failed",
            userId: quota.userId,
            model: released.model,
            reason: reasonWithoutStatement(error),
          }),
        );
      }
    };

    try {
      const stickyKey = options?.stickyKey ?? "default";

      const sendWithKey = (key?: string) =>
        trustedEndpointFetch("model-provider", endpoint, {
          method: "POST",
          redirect: "error",
          signal: combinedSignal,
          headers: {
            "content-type": "application/json",
            ...(anthropic ? { "anthropic-version": "2023-06-01" } : {}),
            ...(key
              ? anthropic
                ? { "x-api-key": key }
                : { authorization: `Bearer ${key}` }
              : {}),
          },
          body: bodyText,
        });

      let response: Response | null = null;
      try {
        if (useKeyPool && options?.keyPool) {
          const pool = options.keyPool;
          pool.setPool(poolId, poolCandidates);

          const exhaustedResponse = () => {
            const now = nowFn();
            const check = pool.selectKey(poolId, stickyKey, now);
            const retryAfterSeconds =
              check.nextAvailableAt !== null
                ? Math.max(1, Math.ceil((check.nextAvailableAt - now) / 1000))
                : 60;
            return Response.json(
              {
                error:
                  "当前所有模型 API Key 均处于冷却中，请稍后重试或切换备选模型。",
                code: "key_pool_exhausted",
                retryAfterSeconds,
              },
              {
                status: 429,
                headers: {
                  "cache-control": "no-store",
                  "retry-after": String(retryAfterSeconds),
                },
              },
            );
          };

          for (let attempt = 0; attempt < poolCandidates.length; attempt++) {
            const selection = pool.selectKey(poolId, stickyKey, nowFn());
            if (!selection.key) {
              return exhaustedResponse();
            }
            const candidateResponse = await sendWithKey(selection.key.apiKey);
            if (RETRYABLE_KEY_STATUSES.has(candidateResponse.status)) {
              await candidateResponse.body?.cancel().catch(() => {});
              pool.reportResult(
                poolId,
                selection.key.id,
                candidateResponse.status,
                candidateResponse.headers,
                nowFn(),
              );
              continue;
            }
            if (candidateResponse.ok) {
              pool.reportResult(
                poolId,
                selection.key.id,
                candidateResponse.status,
                candidateResponse.headers,
                nowFn(),
              );
            }
            response = candidateResponse;
            break;
          }

          if (!response) {
            return exhaustedResponse();
          }
        } else {
          const key =
            connection.useApiKey === false
              ? undefined
              : (connection.apiKey ?? poolCandidates[0]?.apiKey);
          response = await sendWithKey(key);
        }
      } catch (error) {
        const errorKind =
          error instanceof Error ? error.name || "transport_error" : "error";
        if (options?.observer?.isEnabled()) {
          options.observer.record({
            provider: connection.provider,
            model: request.model,
            effort: options.reasoningEffort ?? null,
            status: null,
            durationMs: Math.max(0, nowFn() - requestStartedAt),
            requestBody: outboundBody,
            errorCode: errorKind,
          });
        }
        const breakdownUserId = options?.ownerUserId ?? options?.quota?.userId;
        if (options?.onUsageBreakdown && breakdownUserId) {
          Promise.resolve(
            options.onUsageBreakdown({
              ownerUserId: breakdownUserId,
              kind: options.usageKind ?? "chat",
              modelId: request.model,
              effort: options.reasoningEffort ?? "default",
              inputTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              createdAt: nowFn(),
              provider: connection.provider,
              ...(options.agentId ? { agentId: options.agentId } : {}),
              ...(options.scenario ? { scenario: options.scenario } : {}),
              durationMs: Math.max(0, nowFn() - requestStartedAt),
              status: "error",
              errorKind,
            }),
          ).catch(() => {});
        }
        throw error;
      }

      if (options?.observer?.isEnabled()) {
        options.observer.record({
          provider: connection.provider,
          model: request.model,
          effort: options.reasoningEffort ?? null,
          status: response.status,
          durationMs: Math.max(0, nowFn() - requestStartedAt),
          requestId:
            response.headers.get("x-request-id") ??
            response.headers.get("request-id"),
          requestBody: outboundBody,
          errorCode: response.ok ? null : `http_${response.status}`,
        });
      }

      const headers = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "retry-after"]) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }

      const shouldTrackUsage = Boolean(
        options?.quota || options?.onUsageBreakdown,
      );
      if (!response.ok && options?.onUsageBreakdown) {
        const breakdownUserId = options.ownerUserId ?? options.quota?.userId;
        if (breakdownUserId) {
          Promise.resolve(
            options.onUsageBreakdown({
              ownerUserId: breakdownUserId,
              kind: options.usageKind ?? "chat",
              modelId: request.model,
              effort: options.reasoningEffort ?? "default",
              inputTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              createdAt: nowFn(),
              provider: connection.provider,
              ...(options.agentId ? { agentId: options.agentId } : {}),
              ...(options.scenario ? { scenario: options.scenario } : {}),
              durationMs: Math.max(0, nowFn() - requestStartedAt),
              status: "error",
              errorKind: `http_${response.status}`,
            }),
          ).catch(() => {});
        }
      }
      if (!shouldTrackUsage || !response.ok) {
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const tracker = createUsageTracker({
        model: request.model,
        requestChars,
        ...(options?.quota ? { quota: options.quota } : {}),
        reservation,
        nowFn,
        ...(options?.onUsageBreakdown
          ? { onUsageBreakdown: options.onUsageBreakdown }
          : {}),
        ...(options?.usageKind ? { usageKind: options.usageKind } : {}),
        ...(options?.ownerUserId ? { ownerUserId: options.ownerUserId } : {}),
        ...(options?.reasoningEffort
          ? { effort: options.reasoningEffort }
          : {}),
        startedAt: requestStartedAt,
        provider: connection.provider,
        ...(options?.agentId ? { agentId: options.agentId } : {}),
        ...(options?.scenario ? { scenario: options.scenario } : {}),
      });
      reservation = null;

      if (!response.body) {
        await tracker.finalize();
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const upstreamReader = response.body.getReader();
      const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await upstreamReader.read();
            if (done) {
              await tracker.finalize();
              controller.close();
              return;
            }
            tracker.feedBytes(value);
            if (tracker.hasSeenDone()) {
              await tracker.finalize();
            }
            controller.enqueue(value);
          } catch (error) {
            await tracker.finalize();
            controller.error(error);
          }
        },
        async cancel(reason) {
          streamAbort.abort(reason);
          const cancelUpstream = upstreamReader.cancel(reason).catch(() => {});
          const settleUsage = tracker.finalize();
          await Promise.all([cancelUpstream, settleUsage]);
        },
      });

      return new Response(readable, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } finally {
      await releaseReservation();
    }
  };
}
