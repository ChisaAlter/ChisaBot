/**
 * 用量分析深化纯函数（CB-146）：维度分组 / 失败率 / 耗时分布 / 成本估算 / Prompt Cache observed 命中率 / TTFT 与生成吞吐 / CSV 导出。
 *
 * 全部为 metadata-only 聚合——事件本身不含任何 prompt/输出内容，导出亦然。
 * 纯函数设计，内存与 PG 存储共用一套逻辑，便于无库单元测试。
 */

import { estimateEventCostUsd } from "../../../shared/usage-pricing";
import type { UsageEventRecord } from "./usage-breakdown";

export type UsageAnalyticsBucket = {
  key: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** 已收录单价事件的估算成本合计（美元）；窗口内无一收录则为 null。 */
  costUsd: number | null;
  /** 成本估算覆盖率（有单价事件的请求占比 0..1）——低价覆盖率下的成本合计偏低估。 */
  costCoverage: number;
  avgDurationMs: number;
  /** 累计 Prompt Cache 读取命中 token 数。 */
  cacheReadTokens: number;
  /** 累计 Prompt Cache 写入创建 token 数。 */
  cacheWriteTokens: number;
  /** 上报了 cacheReadTokens（非 null）的请求输入 token 分母（observed 口径）。 */
  cacheReadObservedInputTokens: number;
  /** 上报了 cacheWriteTokens（非 null）的请求输入 token 分母（observed 口径）。 */
  cacheWriteObservedInputTokens: number;
  /** observed 分母口径缓存命中率 = cacheReadTokens / cacheReadObservedInputTokens；无观测样本时为 null。 */
  cacheHitRate: number | null;
  /** observed 分母口径缓存写入率 = cacheWriteTokens / cacheWriteObservedInputTokens；无观测样本时为 null。 */
  cacheWriteRate: number | null;
  /** 平均首字到达时间（TTFT，毫秒）；无流式 TTFT 样本时为 null。 */
  avgTtftMs: number | null;
  /** P50 首字到达时间（TTFT，毫秒）；无流式 TTFT 样本时为 null。 */
  p50TtftMs: number | null;
  /** 累计生成阶段耗时（毫秒，仅统计 generationMs > 0 的样本）。 */
  totalGenerationMs: number;
  /** 与 totalGenerationMs 对应的输出 token 合计。 */
  measuredOutputTokens: number;
  /** 生成吞吐（output tokens / second）；无有效生成耗时样本时为 null。 */
  outputTokensPerSec: number | null;
};

export type UsageAnalyticsSummary = {
  requests: number;
  errors: number;
  failureRate: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
  costCoverage: number;
  latency: {
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
    samples: number;
  };
};

export type UsageCacheSummary = {
  /** 全部请求总输入 token（保留完整明细，无论是否支持 Prompt Cache）。 */
  totalInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 实际上报了 cache_read_tokens（非 null）的请求输入 token 合计（observed 命中率分母）。 */
  cacheReadObservedInputTokens: number;
  /** 实际上报了 cache_write_tokens（非 null）的请求输入 token 合计（observed 写入率分母）。 */
  cacheWriteObservedInputTokens: number;
  /** 未上报 cache_read_tokens（为 null，如不支持缓存的模型或历史旧行）的请求输入 token 合计。 */
  cacheUnobservedInputTokens: number;
  /** 上报了 cache_read_tokens（非 null）的请求次数。 */
  observedRequests: number;
  /** observed 分母口径缓存命中率；分母为 0 时为 null。 */
  cacheHitRate: number | null;
  /** observed 分母口径缓存写入率；分母为 0 时为 null。 */
  cacheWriteRate: number | null;
};

export type UsageStreamingSummary = {
  ttft: {
    avgMs: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
    maxMs: number | null;
    samples: number;
  };
  generation: {
    totalGenerationMs: number;
    avgGenerationMs: number | null;
    p50GenerationMs: number | null;
    measuredOutputTokens: number;
    outputTokensPerSec: number | null;
    samples: number;
  };
};

export type UsageAnalyticsReport = {
  summary: UsageAnalyticsSummary;
  cache?: UsageCacheSummary;
  streaming?: UsageStreamingSummary;
  byProvider: UsageAnalyticsBucket[];
  byAgent: UsageAnalyticsBucket[];
  byScenario: UsageAnalyticsBucket[];
  byModel: UsageAnalyticsBucket[];
  byKind: UsageAnalyticsBucket[];
};

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(ratio * sorted.length));
  return sorted[index] ?? 0;
}

function normalizeOptionalMetric(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

type BucketAccum = {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costSum: number;
  priced: number;
  durationSum: number;
  durationCount: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadObservedInputTokens: number;
  cacheWriteObservedInputTokens: number;
  cacheUnobservedInputTokens: number;
  cacheObservedRequests: number;
  ttftSamples: number[];
  generationSamples: number[];
  totalGenerationMs: number;
  measuredOutputTokens: number;
};

function createAccum(): BucketAccum {
  return {
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costSum: 0,
    priced: 0,
    durationSum: 0,
    durationCount: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadObservedInputTokens: 0,
    cacheWriteObservedInputTokens: 0,
    cacheUnobservedInputTokens: 0,
    cacheObservedRequests: 0,
    ttftSamples: [],
    generationSamples: [],
    totalGenerationMs: 0,
    measuredOutputTokens: 0,
  };
}

function accumulate(accum: BucketAccum, event: UsageEventRecord): void {
  const safeInput = Math.max(0, event.inputTokens);
  const safeOutput = Math.max(0, event.outputTokens);
  accum.requests += 1;
  if (event.status === "error") accum.errors += 1;
  accum.inputTokens += safeInput;
  accum.outputTokens += safeOutput;
  accum.reasoningTokens += event.reasoningTokens;
  const cost = estimateEventCostUsd(event.modelId, safeInput, safeOutput);
  if (cost !== null) {
    accum.costSum += cost;
    accum.priced += 1;
  }
  if (event.durationMs > 0) {
    accum.durationSum += event.durationMs;
    accum.durationCount += 1;
  }

  const cacheRead = normalizeOptionalMetric(event.cacheReadTokens);
  if (cacheRead !== null) {
    accum.cacheReadTokens += cacheRead;
    accum.cacheReadObservedInputTokens += safeInput;
    accum.cacheObservedRequests += 1;
  } else {
    accum.cacheUnobservedInputTokens += safeInput;
  }

  const cacheWrite = normalizeOptionalMetric(event.cacheWriteTokens);
  if (cacheWrite !== null) {
    accum.cacheWriteTokens += cacheWrite;
    accum.cacheWriteObservedInputTokens += safeInput;
  }

  const ttft = normalizeOptionalMetric(event.ttftMs);
  if (ttft !== null) {
    accum.ttftSamples.push(ttft);
  }

  const genMs = normalizeOptionalMetric(event.generationMs);
  if (genMs !== null) {
    accum.generationSamples.push(genMs);
    if (genMs > 0) {
      accum.totalGenerationMs += genMs;
      accum.measuredOutputTokens += safeOutput;
    }
  }
}

function computeThroughput(
  measuredOutputTokens: number,
  totalGenerationMs: number,
): number | null {
  if (totalGenerationMs <= 0) return null;
  return (
    Math.round((measuredOutputTokens / (totalGenerationMs / 1000)) * 100) / 100
  );
}

function finalizeBucket(key: string, accum: BucketAccum): UsageAnalyticsBucket {
  const sortedTtft = [...accum.ttftSamples].sort((a, b) => a - b);
  return {
    key,
    requests: accum.requests,
    errors: accum.errors,
    inputTokens: accum.inputTokens,
    outputTokens: accum.outputTokens,
    reasoningTokens: accum.reasoningTokens,
    costUsd: accum.priced > 0 ? Math.round(accum.costSum * 1e6) / 1e6 : null,
    costCoverage: accum.requests > 0 ? accum.priced / accum.requests : 0,
    avgDurationMs:
      accum.durationCount > 0
        ? Math.round(accum.durationSum / accum.durationCount)
        : 0,
    cacheReadTokens: accum.cacheReadTokens,
    cacheWriteTokens: accum.cacheWriteTokens,
    cacheReadObservedInputTokens: accum.cacheReadObservedInputTokens,
    cacheWriteObservedInputTokens: accum.cacheWriteObservedInputTokens,
    cacheHitRate:
      accum.cacheReadObservedInputTokens > 0
        ? accum.cacheReadTokens / accum.cacheReadObservedInputTokens
        : null,
    cacheWriteRate:
      accum.cacheWriteObservedInputTokens > 0
        ? accum.cacheWriteTokens / accum.cacheWriteObservedInputTokens
        : null,
    avgTtftMs:
      sortedTtft.length > 0
        ? Math.round(
            sortedTtft.reduce((sum, ms) => sum + ms, 0) / sortedTtft.length,
          )
        : null,
    p50TtftMs: sortedTtft.length > 0 ? percentile(sortedTtft, 0.5) : null,
    totalGenerationMs: accum.totalGenerationMs,
    measuredOutputTokens: accum.measuredOutputTokens,
    outputTokensPerSec: computeThroughput(
      accum.measuredOutputTokens,
      accum.totalGenerationMs,
    ),
  };
}

function groupBy(
  events: readonly UsageEventRecord[],
  keyOf: (event: UsageEventRecord) => string,
): UsageAnalyticsBucket[] {
  const groups = new Map<string, BucketAccum>();
  for (const event of events) {
    const key = keyOf(event) || "（未标注）";
    let accum = groups.get(key);
    if (!accum) {
      accum = createAccum();
      groups.set(key, accum);
    }
    accumulate(accum, event);
  }
  return [...groups.entries()]
    .map(([key, accum]) => finalizeBucket(key, accum))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
}

/** 从明细事件构建维度化分析报告（纯函数）。 */
export function buildUsageAnalytics(
  events: readonly UsageEventRecord[],
): UsageAnalyticsReport {
  const total = createAccum();
  const durations: number[] = [];
  for (const event of events) {
    accumulate(total, event);
    if (event.durationMs > 0) durations.push(event.durationMs);
  }
  durations.sort((a, b) => a - b);
  const sortedTtft = [...total.ttftSamples].sort((a, b) => a - b);
  const sortedGen = [...total.generationSamples].sort((a, b) => a - b);

  const summary: UsageAnalyticsSummary = {
    requests: total.requests,
    errors: total.errors,
    failureRate: total.requests > 0 ? total.errors / total.requests : 0,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    reasoningTokens: total.reasoningTokens,
    costUsd: total.priced > 0 ? Math.round(total.costSum * 1e6) / 1e6 : null,
    costCoverage: total.requests > 0 ? total.priced / total.requests : 0,
    latency: {
      avgMs:
        durations.length > 0
          ? Math.round(
              durations.reduce((sum, ms) => sum + ms, 0) / durations.length,
            )
          : 0,
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      maxMs: durations.length > 0 ? (durations[durations.length - 1] ?? 0) : 0,
      samples: durations.length,
    },
  };

  const cache: UsageCacheSummary = {
    totalInputTokens: total.inputTokens,
    cacheReadTokens: total.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens,
    cacheReadObservedInputTokens: total.cacheReadObservedInputTokens,
    cacheWriteObservedInputTokens: total.cacheWriteObservedInputTokens,
    cacheUnobservedInputTokens: total.cacheUnobservedInputTokens,
    observedRequests: total.cacheObservedRequests,
    cacheHitRate:
      total.cacheReadObservedInputTokens > 0
        ? total.cacheReadTokens / total.cacheReadObservedInputTokens
        : null,
    cacheWriteRate:
      total.cacheWriteObservedInputTokens > 0
        ? total.cacheWriteTokens / total.cacheWriteObservedInputTokens
        : null,
  };

  const streaming: UsageStreamingSummary = {
    ttft: {
      avgMs:
        sortedTtft.length > 0
          ? Math.round(
              sortedTtft.reduce((sum, ms) => sum + ms, 0) / sortedTtft.length,
            )
          : null,
      p50Ms: sortedTtft.length > 0 ? percentile(sortedTtft, 0.5) : null,
      p95Ms: sortedTtft.length > 0 ? percentile(sortedTtft, 0.95) : null,
      maxMs:
        sortedTtft.length > 0
          ? (sortedTtft[sortedTtft.length - 1] ?? null)
          : null,
      samples: sortedTtft.length,
    },
    generation: {
      totalGenerationMs: total.totalGenerationMs,
      avgGenerationMs:
        sortedGen.length > 0
          ? Math.round(
              sortedGen.reduce((sum, ms) => sum + ms, 0) / sortedGen.length,
            )
          : null,
      p50GenerationMs: sortedGen.length > 0 ? percentile(sortedGen, 0.5) : null,
      measuredOutputTokens: total.measuredOutputTokens,
      outputTokensPerSec: computeThroughput(
        total.measuredOutputTokens,
        total.totalGenerationMs,
      ),
      samples: sortedGen.length,
    },
  };

  return {
    summary,
    cache,
    streaming,
    byProvider: groupBy(events, (event) => event.provider),
    byAgent: groupBy(events, (event) => event.agentId),
    byScenario: groupBy(events, (event) => event.scenario),
    byModel: groupBy(events, (event) => event.modelId),
    byKind: groupBy(events, (event) => event.kind),
  };
}

function csvCell(value: string | number): string {
  const text = String(value);
  if (!/[",\n\r]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function optionalCsvNumber(value: number | null | undefined): string | number {
  const normalized = normalizeOptionalMetric(value);
  return normalized === null ? "" : normalized;
}

export const USAGE_CSV_HEADER = [
  "created_at",
  "kind",
  "scenario",
  "provider",
  "agent_id",
  "model_id",
  "effort",
  "status",
  "error_kind",
  "cache_read_tokens",
  "cache_write_tokens",
  "ttft_ms",
  "generation_ms",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "duration_ms",
  "cost_usd_estimate",
].join(",");

/** metadata-only CSV 数据行（不含表头与末尾 CRLF），供流式导出分页复用。 */
export function buildUsageCsvRows(
  events: readonly UsageEventRecord[],
): string[] {
  return events.map((event) => {
    const cost = estimateEventCostUsd(
      event.modelId,
      event.inputTokens,
      event.outputTokens,
    );
    return [
      event.createdAt,
      event.kind,
      event.scenario,
      event.provider,
      event.agentId,
      event.modelId,
      event.effort,
      event.status,
      event.errorKind,
      optionalCsvNumber(event.cacheReadTokens),
      optionalCsvNumber(event.cacheWriteTokens),
      optionalCsvNumber(event.ttftMs),
      optionalCsvNumber(event.generationMs),
      event.inputTokens,
      event.outputTokens,
      event.reasoningTokens,
      event.durationMs,
      cost === null ? "" : cost.toFixed(6),
    ]
      .map(csvCell)
      .join(",");
  });
}

/** metadata-only CSV 导出（绝无 prompt/内容列——事件结构本身就没有）。 */
export function buildUsageCsv(events: readonly UsageEventRecord[]): string {
  const lines = [USAGE_CSV_HEADER, ...buildUsageCsvRows(events)];
  return `${lines.join("\r\n")}\r\n`;
}

/** 明细分页的 metadata-only 投影（剔除 ownerUserId 等内部字段后形状即全部）。 */
export function toUsageDetailRow(
  event: UsageEventRecord,
): Omit<UsageEventRecord, "ownerUserId"> {
  const { ownerUserId: _owner, ...rest } = event;
  return rest;
}
