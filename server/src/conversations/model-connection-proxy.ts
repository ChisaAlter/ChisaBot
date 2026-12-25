import type { UsageKind } from "../../../shared/admin-workbench";
import { normalizeModelBaseUrl } from "../../../shared/model-base-url";
import {
  mapEffortToProviderParams,
  type ResolvedReasoningEffort,
} from "../../../shared/model-routing";
import { isRecordObject as isRecord } from "../../../shared/record-guards";
import type { ModelObservationService } from "../agents/model-observation";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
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
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  ttftMs?: number | null;
  generationMs?: number | null;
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
  /** Anthropic 原生请求是否自动注入稳定前缀 Prompt Cache 断点（默认 true）。 */
  autoCacheControl?: boolean;
  /** 流式响应逐分片空闲超时（毫秒；默认 90_000，设 0 禁用）。 */
  streamIdleTimeoutMs?: number;
  /** 工具名校验之后、厂商参数与缓存断点处理之前的请求体变换（如 MCP schema 按需折叠）。 */
  transformRequest?: (body: Record<string, unknown>) => Record<string, unknown>;
};

const RETRYABLE_KEY_STATUSES = new Set([429, 402, 401, 403]);
const MAX_JSON_USAGE_BUFFER_BYTES = 2 * 1024 * 1024;
export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
const MAX_STREAM_IDLE_TIMEOUT_MS = 3_600_000;

export class ModelStreamIdleTimeoutError extends Error {
  readonly code = "stream_idle_timeout";
  readonly errorKind = "timeout";
  readonly retryable = true;
  readonly statusCode = 504;
  readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs: number) {
    super(
      `Model stream stalled for more than ${idleTimeoutMs}ms without receiving data.`,
    );
    this.name = "ModelStreamIdleTimeoutError";
    this.idleTimeoutMs = idleTimeoutMs;
  }
}

export class AnthropicStreamTruncatedError extends Error {
  readonly code = "incomplete_stream";
  readonly errorKind: string;
  readonly retryable = true;
  readonly statusCode = 502;

  constructor(
    message = "Anthropic SSE stream ended before a valid stop_reason and message_stop were received.",
    errorKind = "incomplete_stream",
  ) {
    super(message);
    this.name = "AnthropicStreamTruncatedError";
    this.errorKind = errorKind;
  }
}

export function resolveStreamIdleTimeoutMs(
  overrideMs?: number,
  envRaw: string | undefined = process.env.CHISABOT_MODEL_STREAM_IDLE_MS,
): number {
  if (typeof overrideMs === "number") {
    if (!Number.isFinite(overrideMs) || overrideMs <= 0) return 0;
    return Math.min(Math.floor(overrideMs), MAX_STREAM_IDLE_TIMEOUT_MS);
  }
  const trimmed = envRaw?.trim();
  if (!trimmed) return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  if (trimmed === "0" || trimmed.toLowerCase() === "off") return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }
  return Math.min(Math.floor(parsed), MAX_STREAM_IDLE_TIMEOUT_MS);
}

function isCacheableAnthropicContentBlock(
  block: unknown,
): block is Record<string, unknown> {
  if (!isRecord(block)) return false;
  const type = typeof block.type === "string" ? block.type : "";
  // Anthropic 拒绝在 thinking / redacted_thinking 或空白 text 块上附加 cache_control。
  if (type === "thinking" || type === "redacted_thinking") return false;
  if (
    (type === "text" || ("text" in block && typeof block.text === "string")) &&
    typeof block.text === "string" &&
    block.text.length === 0
  ) {
    return false;
  }
  return true;
}

function countAnthropicCacheBreakpoints(body: Record<string, unknown>): number {
  let total = 0;
  if (isRecord(body.cache_control)) total += 1;

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (isRecord(tool) && isRecord(tool.cache_control)) {
        total += 1;
      }
    }
  }

  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (isRecord(block) && isRecord(block.cache_control)) {
        total += 1;
      }
    }
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isRecord(msg)) continue;
      if (isRecord(msg.cache_control)) total += 1;
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (!isRecord(block)) continue;
        if (isRecord(block.cache_control)) total += 1;
        if (Array.isArray(block.content)) {
          for (const sub of block.content) {
            if (isRecord(sub) && isRecord(sub.cache_control)) {
              total += 1;
            }
          }
        }
      }
    }
  }

  return total;
}

function extractAnthropicToolName(tool: unknown): string {
  if (!isRecord(tool)) return "";
  if (typeof tool.name === "string") return tool.name;
  if (isRecord(tool.function) && typeof tool.function.name === "string") {
    return tool.function.name;
  }
  return "";
}

/**
 * 为原生 Anthropic Messages API 请求在稳定前缀处不可变注入 `cache_control: { type: "ephemeral" }`：
 * - 严格保留调用方已显式携带的所有 `cache_control`，绝不覆盖或原地修改入参对象；
 * - 注入后全请求 `cache_control` 断点总数严格 `<= 4`；
 * - 优先覆盖：tools 列表末尾工具、system 提示末尾块、messages 倒数第二条稳定历史前缀块（余量充足时补齐内置/MCP 工具分界点）。
 */
export function applyAnthropicCacheControl(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (isRecord(body.cache_control)) return body;
  const existingCount = countAnthropicCacheBreakpoints(body);
  let remaining = MAX_ANTHROPIC_CACHE_BREAKPOINTS - existingCount;
  if (remaining <= 0) return body;

  let nextTools: unknown[] | undefined;
  let nextSystem: unknown[] | undefined;
  let nextMessages: unknown[] | undefined;

  // 1. tools 末尾工具（缓存整份工具定义表）
  if (remaining > 0 && Array.isArray(body.tools) && body.tools.length > 0) {
    const tailIdx = body.tools.length - 1;
    const tailTool = body.tools[tailIdx];
    if (isRecord(tailTool) && !isRecord(tailTool.cache_control)) {
      nextTools = [...body.tools];
      nextTools[tailIdx] = {
        ...tailTool,
        cache_control: { type: "ephemeral" },
      };
      remaining -= 1;
    }
  }

  // 2. system 提示块末尾
  if (remaining > 0) {
    if (typeof body.system === "string" && body.system.length > 0) {
      nextSystem = [
        {
          type: "text",
          text: body.system,
          cache_control: { type: "ephemeral" },
        },
      ];
      remaining -= 1;
    } else if (Array.isArray(body.system) && body.system.length > 0) {
      for (let i = body.system.length - 1; i >= 0; i -= 1) {
        const block = body.system[i];
        if (!isCacheableAnthropicContentBlock(block)) continue;
        if (!isRecord(block.cache_control)) {
          nextSystem = [...body.system];
          nextSystem[i] = { ...block, cache_control: { type: "ephemeral" } };
          remaining -= 1;
        }
        break;
      }
    }
  }

  // 3. messages 历史稳定前缀块（倒数第二条消息末尾可缓存块，不触碰最后一条当前轮增量消息）
  if (
    remaining > 0 &&
    Array.isArray(body.messages) &&
    body.messages.length >= 2
  ) {
    for (let msgIdx = body.messages.length - 2; msgIdx >= 0; msgIdx -= 1) {
      const msg = body.messages[msgIdx];
      if (!isRecord(msg)) continue;
      if (isRecord(msg.cache_control)) break;
      const content = msg.content;
      if (typeof content === "string" && content.length > 0) {
        nextMessages = [...body.messages];
        nextMessages[msgIdx] = {
          ...msg,
          content: [
            {
              type: "text",
              text: content,
              cache_control: { type: "ephemeral" },
            },
          ],
        };
        remaining -= 1;
        break;
      }
      if (Array.isArray(content) && content.length > 0) {
        let targetBlockIdx = -1;
        for (let bIdx = content.length - 1; bIdx >= 0; bIdx -= 1) {
          if (isCacheableAnthropicContentBlock(content[bIdx])) {
            targetBlockIdx = bIdx;
            break;
          }
        }
        if (targetBlockIdx >= 0) {
          const block = content[targetBlockIdx] as Record<string, unknown>;
          if (!isRecord(block.cache_control)) {
            const clonedContent = [...content];
            clonedContent[targetBlockIdx] = {
              ...block,
              cache_control: { type: "ephemeral" },
            };
            nextMessages = [...body.messages];
            nextMessages[msgIdx] = { ...msg, content: clonedContent };
            remaining -= 1;
          }
          break;
        }
      }
    }
  }

  // 4. 若仍有断点余量且存在内置工具与 mcp_ 工具分界点，在最后一个非 mcp_ 工具处补断点
  const activeTools =
    nextTools ?? (Array.isArray(body.tools) ? body.tools : undefined);
  if (remaining > 0 && activeTools && activeTools.length >= 2) {
    const tailIdx = activeTools.length - 1;
    let lastBuiltinIdx = -1;
    for (let i = tailIdx; i >= 0; i -= 1) {
      if (!extractAnthropicToolName(activeTools[i]).startsWith("mcp_")) {
        lastBuiltinIdx = i;
        break;
      }
    }
    if (lastBuiltinIdx >= 0 && lastBuiltinIdx < tailIdx) {
      const builtinTool = activeTools[lastBuiltinIdx];
      if (isRecord(builtinTool) && !isRecord(builtinTool.cache_control)) {
        const clonedTools = nextTools ?? [...activeTools];
        clonedTools[lastBuiltinIdx] = {
          ...builtinTool,
          cache_control: { type: "ephemeral" },
        };
        nextTools = clonedTools;
        remaining -= 1;
      }
    }
  }

  if (!nextTools && !nextSystem && !nextMessages) {
    return body;
  }

  return {
    ...body,
    ...(nextTools ? { tools: nextTools } : {}),
    ...(nextSystem ? { system: nextSystem } : {}),
    ...(nextMessages ? { messages: nextMessages } : {}),
  };
}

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
  anthropic: boolean;
  expectAnthropicSse: boolean;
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
  let rawInputTokens: number | undefined;
  let outputTokens: number | undefined;
  let observedCacheReadTokens: number | null = null;
  let observedCacheWriteTokens: number | null = null;
  let sawAnthropicCacheFields = false;
  let reasoningTokens = 0;
  let outputChars = 0;
  let rawTextChars = 0;
  let hasStructuredPayload = false;
  let sawSse = false;
  let sawDone = false;
  let anthropicStopReason: string | null = null;
  let sawAnthropicMessageStop = false;
  let anthropicSseError: { type: string; message: string } | null = null;
  let firstOutputAt: number | null = null;
  let markedErrorKind: string | null = null;
  let flushed = false;
  let lineBuffer = "";
  let jsonBuffer = "";
  let jsonOverflow = false;
  let finalizePromise: Promise<void> | null = null;
  const decoder = new TextDecoder("utf-8");

  const markFirstOutput = () => {
    if (firstOutputAt === null) {
      firstOutputAt = input.nowFn();
    }
  };

  const inspectUsageObject = (usage: Record<string, unknown>) => {
    const inVal = pickFiniteNumber(usage.prompt_tokens, usage.input_tokens);
    if (inVal !== undefined) rawInputTokens = inVal;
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
    if (
      "cache_read_input_tokens" in usage ||
      "cache_creation_input_tokens" in usage
    ) {
      sawAnthropicCacheFields = true;
    }
    const cacheReadVal = pickFiniteNumber(
      promptDetails?.cached_tokens,
      inputDetails?.cached_tokens,
      usage.cache_read_input_tokens,
      usage.cache_read_tokens,
    );
    if (cacheReadVal !== undefined) observedCacheReadTokens = cacheReadVal;

    const cacheWriteVal = pickFiniteNumber(
      usage.cache_creation_input_tokens,
      usage.cache_write_input_tokens,
      usage.cache_write_tokens,
      promptDetails?.cache_creation_tokens,
      promptDetails?.cache_write_tokens,
      inputDetails?.cache_creation_tokens,
      inputDetails?.cache_write_tokens,
    );
    if (cacheWriteVal !== undefined) observedCacheWriteTokens = cacheWriteVal;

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
      const delta = isRecord(item.delta) ? item.delta : null;
      const isDelta = delta !== null;
      const container = delta ?? (isRecord(item.message) ? item.message : null);
      if (!container) continue;
      if (
        typeof container.content === "string" &&
        container.content.length > 0
      ) {
        outputChars += container.content.length;
        if (isDelta) markFirstOutput();
      }
      if (
        typeof container.reasoning_content === "string" &&
        container.reasoning_content.length > 0
      ) {
        outputChars += container.reasoning_content.length;
        if (isDelta) markFirstOutput();
      }
      if (
        Array.isArray(container.tool_calls) &&
        container.tool_calls.length > 0
      ) {
        if (isDelta) markFirstOutput();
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

  const recordStopReason = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      anthropicStopReason = value.trim();
    }
  };

  const inspectPayload = (payload: unknown) => {
    if (!isRecord(payload)) return;
    hasStructuredPayload = true;

    if (isRecord(payload.usage)) {
      inspectUsageObject(payload.usage);
    }
    if (payload.type === "message_start" && isRecord(payload.message)) {
      if (isRecord(payload.message.usage)) {
        inspectUsageObject(payload.message.usage);
      }
      recordStopReason(payload.message.stop_reason);
    }
    if (
      payload.type === "content_block_start" &&
      isRecord(payload.content_block) &&
      payload.content_block.type === "tool_use"
    ) {
      markFirstOutput();
    }
    if (payload.type === "content_block_delta" && isRecord(payload.delta)) {
      if (
        typeof payload.delta.text === "string" &&
        payload.delta.text.length > 0
      ) {
        outputChars += payload.delta.text.length;
        markFirstOutput();
      }
      if (
        typeof payload.delta.thinking === "string" &&
        payload.delta.thinking.length > 0
      ) {
        outputChars += payload.delta.thinking.length;
        markFirstOutput();
      }
      if (
        typeof payload.delta.partial_json === "string" &&
        payload.delta.partial_json.length > 0
      ) {
        outputChars += payload.delta.partial_json.length;
        markFirstOutput();
      }
    }
    if (payload.type === "message_delta") {
      if (isRecord(payload.delta)) {
        recordStopReason(payload.delta.stop_reason);
      }
      recordStopReason(payload.stop_reason);
    }
    if (payload.type === "message_stop") {
      sawAnthropicMessageStop = true;
      recordStopReason(payload.stop_reason);
    }
    if (payload.type === "error") {
      const errObj = isRecord(payload.error) ? payload.error : null;
      anthropicSseError = {
        type:
          typeof errObj?.type === "string" && errObj.type.trim()
            ? errObj.type.trim()
            : "upstream_sse_error",
        message:
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : "Anthropic SSE stream reported an error event.",
      };
    }
    if (Array.isArray(payload.choices)) {
      inspectChoices(payload.choices);
    }
    if (payload.type === "message") {
      recordStopReason(payload.stop_reason);
      if (Array.isArray(payload.content)) {
        inspectAnthropicContent(payload.content);
      }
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

  const flushBuffers = () => {
    if (flushed) return;
    flushed = true;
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
  };

  return {
    feedBytes(chunk: Uint8Array) {
      appendText(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      flushBuffers();
    },
    hasSeenDone() {
      return sawDone;
    },
    isCompletedCleanly() {
      if (markedErrorKind !== null) return false;
      if (input.anthropic && (sawSse || input.expectAnthropicSse)) {
        return (
          anthropicSseError === null &&
          Boolean(anthropicStopReason) &&
          sawAnthropicMessageStop
        );
      }
      return sawDone || !sawSse;
    },
    markError(errorKind: string) {
      if (!markedErrorKind) {
        markedErrorKind = errorKind || "stream_error";
      }
    },
    validateStreamCompletion(): AnthropicStreamTruncatedError | null {
      flushBuffers();
      if (!input.anthropic) return null;
      if (!sawSse && !input.expectAnthropicSse) return null;
      // 若调用方传了 stream: true 但上游实际返回了完整非 SSE JSON message（带有效 stop_reason），予以放行。
      if (
        !sawSse &&
        hasStructuredPayload &&
        anthropicStopReason !== null &&
        anthropicSseError === null
      ) {
        return null;
      }
      if (anthropicSseError) {
        return new AnthropicStreamTruncatedError(
          anthropicSseError.message,
          anthropicSseError.type,
        );
      }
      if (!anthropicStopReason) {
        return new AnthropicStreamTruncatedError(
          "Anthropic SSE stream ended before a valid stop_reason was received.",
          "incomplete_stream",
        );
      }
      if (!sawAnthropicMessageStop) {
        return new AnthropicStreamTruncatedError(
          "Anthropic SSE stream ended before message_stop was received.",
          "incomplete_stream",
        );
      }
      return null;
    },
    finalize(): Promise<void> {
      if (finalizePromise) return finalizePromise;
      flushBuffers();
      const effectiveOutputChars = hasStructuredPayload
        ? outputChars
        : rawTextChars;
      const cacheReadTokens = observedCacheReadTokens ?? 0;
      const cacheWriteTokens = observedCacheWriteTokens ?? 0;
      let computedInputTokens: number | undefined;
      if (
        (input.anthropic || sawAnthropicCacheFields) &&
        (rawInputTokens !== undefined ||
          observedCacheReadTokens !== null ||
          observedCacheWriteTokens !== null)
      ) {
        // Anthropic 的 input_tokens 仅为最后一个断点之后的未缓存部分；逻辑总输入 = input + cache_read + cache_write。
        computedInputTokens =
          (rawInputTokens ?? 0) + cacheReadTokens + cacheWriteTokens;
      } else if (rawInputTokens !== undefined) {
        computedInputTokens = Math.max(
          rawInputTokens,
          cacheReadTokens + cacheWriteTokens,
        );
      }
      const finalInputTokens =
        computedInputTokens ?? Math.ceil(Math.max(0, input.requestChars) / 4);
      const finalOutputTokens =
        outputTokens ?? Math.ceil(Math.max(0, effectiveOutputChars) / 4);
      const settledAt = input.nowFn();
      const ttftMs =
        firstOutputAt !== null && typeof input.startedAt === "number"
          ? Math.max(0, firstOutputAt - input.startedAt)
          : null;
      const generationMs =
        firstOutputAt !== null ? Math.max(0, settledAt - firstOutputAt) : null;
      const finalStatus: "ok" | "error" =
        markedErrorKind !== null ? "error" : "ok";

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
            logger.warn(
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
              cacheReadTokens: observedCacheReadTokens,
              cacheWriteTokens: observedCacheWriteTokens,
              ttftMs,
              generationMs,
              status: finalStatus,
              ...(markedErrorKind ? { errorKind: markedErrorKind } : {}),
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
  const idleTimeoutMs = resolveStreamIdleTimeoutMs(
    options?.streamIdleTimeoutMs,
  );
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
    if (options?.transformRequest) {
      outboundBody = options.transformRequest(outboundBody);
    }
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

    if (anthropic && options?.autoCacheControl !== false) {
      outboundBody = applyAnthropicCacheControl(outboundBody);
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
        logger.warn(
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

      if (!response.ok) {
        if (options?.onUsageBreakdown) {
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
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const contentType = (
        response.headers.get("content-type") ?? ""
      ).toLowerCase();
      const isStreamResponse =
        outboundBody.stream === true ||
        contentType.includes("text/event-stream") ||
        contentType.includes("application/x-ndjson");
      const expectAnthropicSse =
        anthropic &&
        (outboundBody.stream === true ||
          contentType.includes("text/event-stream"));
      const shouldInspectBody = Boolean(
        options?.quota ||
          options?.onUsageBreakdown ||
          isStreamResponse ||
          expectAnthropicSse,
      );

      if (!shouldInspectBody) {
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const tracker = createUsageTracker({
        model: request.model,
        anthropic,
        expectAnthropicSse,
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
        const truncationError = tracker.validateStreamCompletion();
        if (truncationError) {
          tracker.markError(truncationError.errorKind);
          await tracker.finalize();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(truncationError);
              },
            }),
            {
              status: response.status,
              statusText: response.statusText,
              headers,
            },
          );
        }
        await tracker.finalize();
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const upstreamReader = response.body.getReader();
      const effectiveChunkIdleMs = isStreamResponse ? idleTimeoutMs : 0;

      type UpstreamReadResult = Awaited<ReturnType<typeof upstreamReader.read>>;
      const readNextChunk = async (): Promise<UpstreamReadResult> => {
        if (effectiveChunkIdleMs <= 0) {
          return upstreamReader.read();
        }
        const deadlinePerfMs = performance.now() + effectiveChunkIdleMs;
        for (;;) {
          if (combinedSignal.aborted) {
            throw (
              combinedSignal.reason ??
              new DOMException("The operation was aborted.", "AbortError")
            );
          }
          const remainingMs = Math.max(
            1,
            Math.ceil(deadlinePerfMs - performance.now()),
          );
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          let onExternalAbort: (() => void) | undefined;
          try {
            const next = await new Promise<UpstreamReadResult>(
              (resolve, reject) => {
                onExternalAbort = () => {
                  if (streamAbort.signal.aborted) return;
                  reject(
                    combinedSignal.reason ??
                      new DOMException(
                        "The operation was aborted.",
                        "AbortError",
                      ),
                  );
                };
                combinedSignal.addEventListener("abort", onExternalAbort, {
                  once: true,
                });
                // Bun 运行时陷阱防护：严禁使用唯一活跃的 AbortSignal.timeout，统一使用显式 setTimeout + finally clearTimeout。
                idleTimer = setTimeout(() => {
                  const timeoutErr = new ModelStreamIdleTimeoutError(
                    effectiveChunkIdleMs,
                  );
                  streamAbort.abort(timeoutErr);
                  void upstreamReader.cancel(timeoutErr).catch(() => {});
                  reject(timeoutErr);
                }, remainingMs);
                upstreamReader.read().then(resolve, reject);
              },
            );
            if (next.done) return next;
            if (next.value && next.value.byteLength > 0) {
              return next;
            }
            if (performance.now() >= deadlinePerfMs) {
              const timeoutErr = new ModelStreamIdleTimeoutError(
                effectiveChunkIdleMs,
              );
              streamAbort.abort(timeoutErr);
              void upstreamReader.cancel(timeoutErr).catch(() => {});
              throw timeoutErr;
            }
          } finally {
            if (idleTimer !== undefined) {
              clearTimeout(idleTimer);
              idleTimer = undefined;
            }
            if (onExternalAbort) {
              combinedSignal.removeEventListener("abort", onExternalAbort);
              onExternalAbort = undefined;
            }
          }
        }
      };

      const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await readNextChunk();
            if (done) {
              const truncationError = tracker.validateStreamCompletion();
              if (truncationError) {
                tracker.markError(truncationError.errorKind);
                await tracker.finalize();
                controller.error(truncationError);
                return;
              }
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
            const errKind =
              error instanceof ModelStreamIdleTimeoutError
                ? "timeout"
                : error instanceof AnthropicStreamTruncatedError
                  ? error.errorKind
                  : runSignal.aborted || requestSignal.aborted
                    ? "aborted"
                    : "stream_error";
            tracker.markError(errKind);
            await tracker.finalize();
            controller.error(error);
          }
        },
        async cancel(reason) {
          streamAbort.abort(reason);
          if (!tracker.isCompletedCleanly()) {
            tracker.markError("cancelled");
          }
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
