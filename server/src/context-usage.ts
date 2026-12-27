import { AsyncLocalStorage } from "node:async_hooks";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import { estimateEventCostUsd } from "../../shared/usage-pricing";
import {
  type FallbackUse,
  type QuotaWaitEvent,
  withFallbackListener,
  withQuotaWaitListener,
} from "./agents/model-fallback";
import type { ModelCallContext, ModelCallMeter } from "./quotas/model-call-meter";
import type { QuotaReservation } from "./quotas/service";

/**
 * 输入框里的「上下文」读数（DESIGN.md §25）：这一轮对话现在有多大。
 *
 * AG-UI 的 RUN_FINISHED 自带 `usage`，但那是一次运行里所有模型调用的**累加**：机器人调了两次工具，
 * 输入 token 就被算了三遍，拿它当「上下文占用」会虚高好几倍。真正的占用是这次运行**最后一次**模型
 * 调用的输入 + 输出（下一轮会原样带上它们）。模型调用在 AI SDK 里，RUN_FINISHED 在 AG-UI 里，
 * 中间没有现成的接缝，所以：
 *
 * - `meterLanguageModel` 包住语言模型，每次 doStream / doGenerate 结束时把这一步的用量记到当前运行
 *   的计量器里（AsyncLocalStorage，运行之间互不串）；
 * - `meterRun` 让一次运行在计量器里跑，并在 RUN_FINISHED 上补一个 `metadata.contextUsage`。
 *
 * 事件照常写进本地会话表，所以刷新页面以后也读得到（`GET /api/conversations/threads/:id/context`）。
 * 提供方没有给用量时什么也不补，读数退回到「约」的估算，绝不编数字。
 */
export type ContextUsage = {
  /** 最后一次模型调用的输入 token（含缓存命中）。 */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  ttftMs?: number;
  generationMs?: number;
  /** 实际回答这一步的模型 id（提供方返回的，或连接上配置的）。 */
  model?: string;
};

type Meter = { last?: ContextUsage; fallback?: FallbackUse };
const meters = new AsyncLocalStorage<Meter>();

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

/** AI SDK 两代用量形状都认：V3 是 `{ total, … }` 对象，V2 是数字。 */
export function readStepUsage(
  usage: unknown,
): Omit<ContextUsage, "model"> | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const raw = usage as Record<string, unknown>;
  const pick = (key: string, sub: string) => {
    const value = raw[key];
    if (value && typeof value === "object")
      return count((value as Record<string, unknown>)[sub]);
    return count(value);
  };
  const inputTokens = pick("inputTokens", "total");
  const outputTokens = pick("outputTokens", "total");
  if (inputTokens === undefined || inputTokens === 0) return undefined;
  const cached =
    raw.inputTokens && typeof raw.inputTokens === "object"
      ? count((raw.inputTokens as Record<string, unknown>).cacheRead)
      : (count(raw.cachedInputTokens) ??
        count(raw.cacheReadTokens) ??
        count(raw.cache_read_input_tokens) ??
        count(raw.cache_read_tokens));
  const cacheWrite =
    raw.inputTokens && typeof raw.inputTokens === "object"
      ? count((raw.inputTokens as Record<string, unknown>).cacheWrite)
      : (count(raw.cacheWriteTokens) ??
        count(raw.cacheWriteInputTokens) ??
        count(raw.cacheCreationInputTokens) ??
        count(raw.cache_creation_input_tokens) ??
        count(raw.cache_write_tokens));
  const ttftMs = count(raw.ttftMs) ?? count(raw.ttft_ms);
  const generationMs = count(raw.generationMs) ?? count(raw.generation_ms);
  return {
    inputTokens,
    outputTokens: outputTokens ?? 0,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(generationMs !== undefined ? { generationMs } : {}),
  };
}

function isStreamOutputChunk(type: string | undefined): boolean {
  if (!type) return false;
  return (
    type === "text-delta" ||
    type === "reasoning" ||
    type === "reasoning-delta" ||
    type === "tool-call" ||
    type === "tool-result" ||
    type.startsWith("tool-input")
  );
}

function record(
  usage: unknown,
  model: string | undefined,
  timing?: { ttftMs?: number; generationMs?: number },
) {
  const meter = meters.getStore();
  if (!meter) return;
  const step = readStepUsage(usage);
  if (step) {
    meter.last = {
      ...step,
      ...(timing?.ttftMs !== undefined && step.ttftMs === undefined
        ? { ttftMs: timing.ttftMs }
        : {}),
      ...(timing?.generationMs !== undefined && step.generationMs === undefined
        ? { generationMs: timing.generationMs }
        : {}),
      ...(model ? { model } : {}),
    };
  }
}

type StreamResult = { stream: ReadableStream<unknown> } & Record<
  string,
  unknown
>;
type MeterableModel = {
  modelId?: string;
  doStream?: (options: unknown) => PromiseLike<StreamResult>;
  doGenerate?: (options: unknown) => PromiseLike<Record<string, unknown>>;
};

const METERED_LANGUAGE_MODEL = Symbol("chisabot.meteredLanguageModel");

type MeteredLanguageModelMarker = {
  meter?: ModelCallMeter;
};

/**
 * 同一个模型对象，只是每一步结束时记一下用量。不改请求、不改流里的任何一块。
 * 不是对象（网关字符串 id）就原样返回。
 *
 * PERF-04：传入 `meter` 时同时走配额预留与用量账本（builtin kernel 的模型调用不再绕过配额）。
 */
export function meterLanguageModel<T>(
  model: T,
  options?: {
    now?: () => number;
    meter?: ModelCallMeter;
    context?: Omit<ModelCallContext, "model">;
  },
): T {
  if (!model || typeof model !== "object") return model;
  const existing = (model as unknown as Record<symbol, unknown>)[
    METERED_LANGUAGE_MODEL
  ] as MeteredLanguageModelMarker | undefined;
  if (existing?.meter) return model;
  const target = model as unknown as MeterableModel;
  const nowFn = options?.now ?? Date.now;
  const meter = options?.meter;
  const baseContext = options?.context;
  const callContextFor = (modelId?: string): ModelCallContext | undefined =>
    meter
      ? {
          ...baseContext,
          kind: baseContext?.kind ?? "chat",
          model: modelId ?? target.modelId ?? "unknown",
        }
      : undefined;
  const proxy = new Proxy(model as unknown as object, {
    get(object, property) {
      if (property === "doStream") {
        const doStream = target.doStream;
        if (typeof doStream === "function") {
          return async (callOptions: unknown) => {
            const startedAt = nowFn();
            const callContext = callContextFor();
            let reservation: QuotaReservation | null = null;
            if (meter && callContext) {
              reservation = await meter.admit(callContext);
            }
            let result: StreamResult;
            try {
              result = await doStream.call(object, callOptions);
            } catch (error) {
              if (meter && callContext && reservation) {
                await meter.release(callContext, reservation).catch(() => {});
              }
              throw error;
            }
            if (!meters.getStore() && !meter) return result;
            if (!(result?.stream instanceof ReadableStream)) {
              if (meter && callContext && reservation) {
                await meter.release(callContext, reservation).catch(() => {});
              }
              return result;
            }
            let responseModel: string | undefined;
            let firstTokenAt: number | undefined;
            let upstreamReader: ReadableStreamDefaultReader<unknown> | null =
              null;
            let settled = false;
            const settle = async (
              usage: unknown,
              modelId: string | undefined,
              timing?: { ttftMs?: number; generationMs?: number },
            ) => {
              if (settled) return;
              settled = true;
              record(usage, modelId, timing);
              if (meter && callContext) {
                const step = readStepUsage(usage);
                await meter
                  .record(
                    callContext,
                    {
                      inputTokens: step?.inputTokens ?? 0,
                      outputTokens: step?.outputTokens ?? 0,
                      cacheReadTokens: step?.cachedInputTokens ?? 0,
                      cacheWriteTokens: step?.cacheWriteTokens ?? 0,
                      status: "ok",
                      durationMs: Math.max(0, nowFn() - startedAt),
                      ...(timing?.ttftMs !== undefined
                        ? { ttftMs: timing.ttftMs }
                        : {}),
                      ...(timing?.generationMs !== undefined
                        ? { generationMs: timing.generationMs }
                        : {}),
                    },
                    reservation,
                  )
                  .catch(() => {});
              }
            };
            const releaseIfUnsettled = async () => {
              if (settled) return;
              settled = true;
              if (meter && callContext && reservation) {
                await meter.release(callContext, reservation).catch(() => {});
              }
            };
            const stream = new ReadableStream<unknown>({
              async pull(controller) {
                upstreamReader ??= result.stream.getReader();
                let part: unknown;
                let done: boolean;
                try {
                  const read = await upstreamReader.read();
                  part = read.value;
                  done = read.done;
                } catch (error) {
                  await releaseIfUnsettled();
                  controller.error(error);
                  return;
                }
                if (done) {
                  await releaseIfUnsettled();
                  controller.close();
                  return;
                }
                const chunk = part as {
                  type?: string;
                  usage?: unknown;
                  modelId?: unknown;
                };
                if (
                  firstTokenAt === undefined &&
                  isStreamOutputChunk(chunk?.type)
                ) {
                  firstTokenAt = nowFn();
                }
                if (
                  chunk?.type === "response-metadata" &&
                  typeof chunk.modelId === "string"
                ) {
                  responseModel = chunk.modelId;
                }
                if (chunk?.type === "finish") {
                  const finishedAt = nowFn();
                  await settle(
                    chunk.usage,
                    responseModel ?? target.modelId,
                    firstTokenAt !== undefined
                      ? {
                          ttftMs: Math.max(0, firstTokenAt - startedAt),
                          generationMs: Math.max(0, finishedAt - firstTokenAt),
                        }
                      : undefined,
                  );
                }
                controller.enqueue(part);
              },
              async cancel(reason) {
                await releaseIfUnsettled();
                if (!upstreamReader) return result.stream.cancel(reason);
                return upstreamReader.cancel(reason);
              },
            });
            return { ...result, stream };
          };
        }
      }
      if (property === "doGenerate") {
        const doGenerate = target.doGenerate;
        if (typeof doGenerate === "function") {
          return async (callOptions: unknown) => {
            const startedAt = nowFn();
            const callContext = callContextFor();
            let reservation: QuotaReservation | null = null;
            if (meter && callContext) {
              reservation = await meter.admit(callContext);
            }
            try {
              const result = await doGenerate.call(object, callOptions);
              const response = result?.response as
                | { modelId?: unknown }
                | undefined;
              const modelId =
                typeof response?.modelId === "string"
                  ? response.modelId
                  : target.modelId;
              record(result?.usage, modelId);
              if (meter && callContext) {
                const step = readStepUsage(result?.usage);
                await meter
                  .record(
                    callContext,
                    {
                      inputTokens: step?.inputTokens ?? 0,
                      outputTokens: step?.outputTokens ?? 0,
                      cacheReadTokens: step?.cachedInputTokens ?? 0,
                      cacheWriteTokens: step?.cacheWriteTokens ?? 0,
                      status: "ok",
                      durationMs: Math.max(0, nowFn() - startedAt),
                    },
                    reservation,
                  )
                  .catch(() => {});
              }
              return result;
            } catch (error) {
              if (meter && callContext && reservation) {
                await meter.release(callContext, reservation).catch(() => {});
              }
              throw error;
            }
          };
        }
      }
      // 不传 receiver：模型类的私有字段只认它自己，getter / 方法都在原对象上跑。
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  }) as unknown as T;
  (proxy as unknown as Record<symbol, unknown>)[METERED_LANGUAGE_MODEL] = {
    meter,
  } satisfies MeteredLanguageModelMarker;
  return proxy;
}

/**
 * 让一次运行在自己的计量器里跑，RUN_FINISHED 带上最后一步的用量。
 * 订阅发生在 `meters.run` 里，AI SDK 之后的所有异步调用都继承这个上下文。
 */
export function meterRun(
  run: () => Observable<BaseEvent>,
): Observable<BaseEvent> {
  return new Observable<BaseEvent>((subscriber) => {
    const meter: Meter = {};
    /*
     * 这一轮主模型额度用完 / 不可用、换了备用模型（agents/model-fallback.ts）：记在 RUN_FINISHED 的
     * metadata.modelFallback，对话里那一轮末尾显示一行淡色小字（DESIGN.md §61）。第一次换的为准。
     */
    const onFallback = (use: FallbackUse) => {
      meter.fallback ??= use;
    };
    /*
     * 限额 / 冷却等待（R4-4.1）：模型调用内部的配额退避此前对外界完全不可见——worker 步骤、inbox
     * 快照、状态聚合工具在几十秒到几分钟里只能显示 running，依赖它的 agent 误判「卡住」重复开工。
     * 这里把 model-fallback 的同步观测落成事件流里的一等公民 CUSTOM 事件（与 chisabot.capacity
     * 同一范式），下游 worker 步骤观察器 / 无头回合 deadline / 前端各自按已存通道消费。
     */
    const onQuotaWait = (wait: QuotaWaitEvent) => {
      if (subscriber.closed) return;
      subscriber.next({
        type: EventType.CUSTOM,
        name: "chisabot.quota-wait",
        value: wait,
      } as BaseEvent);
    };
    const subscription = meters.run(meter, () =>
      withFallbackListener(onFallback, () =>
        withQuotaWaitListener(onQuotaWait, () =>
        run().subscribe({
          next: (event) => {
            if (
              event.type === EventType.RUN_FINISHED &&
              (meter.last || meter.fallback)
            ) {
              const finished = event as BaseEvent & {
                metadata?: Record<string, unknown>;
              };
              subscriber.next({
                ...finished,
                metadata: {
                  ...(finished.metadata ?? {}),
                  ...(meter.last ? { contextUsage: meter.last } : {}),
                  ...(meter.fallback ? { modelFallback: meter.fallback } : {}),
                },
              } as BaseEvent);
              return;
            }
            subscriber.next(event);
          },
          error: (error) => subscriber.error(error),
          complete: () => subscriber.complete(),
        }),
        ),
      ),
    );
    return () => subscription.unsubscribe();
  });
}

export type ThreadTurnUsageSummary = {
  at: string;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  model?: string;
  costUsd: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  ttftMs?: number | null;
  generationMs?: number | null;
};

export type ThreadSessionSpend = {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number | null;
  hasUnpricedTurns: boolean;
  recentTurns: ThreadTurnUsageSummary[];
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheReadObservedInputTokens?: number;
  cacheHitRate?: number | null;
  avgTtftMs?: number | null;
  p50TtftMs?: number | null;
  outputTokensPerSec?: number | null;
};

/** 读数的来源，界面据此决定要不要写「约」。 */
export type ThreadContextReading = {
  /** 当前对话占用（最后一步输入 + 输出）。 */
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  ttftMs?: number;
  generationMs?: number;
  model?: string;
  /**
   * measured：最后一次模型调用的实测值；
   * run-total：旧事件只有整次运行的累加用量（有工具调用时偏大）；
   * estimate：没有任何实测用量，按消息文字粗估（不含系统提示与工具定义）。
   */
  source: "measured" | "run-total" | "estimate";
  at?: string;
  /** 本线程多轮累计 token 与估算费用汇总（按 RUN_FINISHED 聚合）。 */
  session?: ThreadSessionSpend;
};

type RunFinishedRow = {
  event: Record<string, unknown>;
  created_at: Date | string;
};

const MAX_RECENT_TURNS = 5;

function turnSummaryFromRunFinished(
  row: RunFinishedRow,
): ThreadTurnUsageSummary | undefined {
  const at = new Date(row.created_at).toISOString();
  const usageList = Array.isArray(row.event.usage)
    ? (row.event.usage as Record<string, unknown>[])
    : [];

  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;
  let model: string | undefined;
  let knownCost = 0;
  let hasUnpriced = false;

  for (const entry of usageList) {
    if (!entry || typeof entry !== "object") continue;
    const entryIn = count(entry.inputTokens) ?? 0;
    const entryOut = count(entry.outputTokens) ?? 0;
    if (entryIn <= 0 && entryOut <= 0) continue;
    hasUsage = true;
    inputTokens += entryIn;
    outputTokens += entryOut;
    const entryModel =
      typeof entry.model === "string" && entry.model.trim()
        ? entry.model.trim()
        : undefined;
    if (entryModel) model = entryModel;
    const entryCost = entryModel
      ? estimateEventCostUsd(entryModel, entryIn, entryOut)
      : null;
    if (entryCost === null) {
      hasUnpriced = true;
    } else {
      knownCost += entryCost;
    }
  }

  const metadata = row.event.metadata as Record<string, unknown> | undefined;
  const measured = metadata?.contextUsage as
    | Record<string, unknown>
    | undefined;
  const measuredCacheRead = measured
    ? (count(measured.cachedInputTokens) ?? count(measured.cacheReadTokens))
    : undefined;
  const measuredCacheWrite = measured
    ? count(measured.cacheWriteTokens)
    : undefined;
  const measuredTtft = measured ? count(measured.ttftMs) : undefined;
  const measuredGen = measured ? count(measured.generationMs) : undefined;

  if (hasUsage) {
    let entryCacheReadSum = 0;
    let hasEntryCacheRead = false;
    let entryCacheWriteSum = 0;
    let hasEntryCacheWrite = false;
    for (const entry of usageList) {
      if (!entry || typeof entry !== "object") continue;
      const cr =
        count(entry.cacheReadTokens) ??
        count(entry.cachedInputTokens) ??
        count(entry.cache_read_input_tokens);
      if (cr !== undefined) {
        hasEntryCacheRead = true;
        entryCacheReadSum += cr;
      }
      const cw =
        count(entry.cacheWriteTokens) ??
        count(entry.cache_creation_input_tokens);
      if (cw !== undefined) {
        hasEntryCacheWrite = true;
        entryCacheWriteSum += cw;
      }
    }
    const cacheReadTokens = hasEntryCacheRead
      ? entryCacheReadSum
      : (measuredCacheRead ?? null);
    const cacheWriteTokens = hasEntryCacheWrite
      ? entryCacheWriteSum
      : (measuredCacheWrite ?? null);
    return {
      at,
      inputTokens,
      outputTokens,
      tokens: inputTokens + outputTokens,
      ...(model ? { model } : {}),
      costUsd: hasUnpriced ? null : knownCost,
      cacheReadTokens,
      cacheWriteTokens,
      ttftMs: measuredTtft ?? null,
      generationMs: measuredGen ?? null,
    };
  }

  if (!measured) return undefined;
  const measuredIn = count(measured.inputTokens) ?? 0;
  const measuredOut = count(measured.outputTokens) ?? 0;
  if (measuredIn <= 0 && measuredOut <= 0) return undefined;
  const measuredModel =
    typeof measured.model === "string" && measured.model.trim()
      ? measured.model.trim()
      : undefined;
  const costUsd = measuredModel
    ? estimateEventCostUsd(measuredModel, measuredIn, measuredOut)
    : null;
  return {
    at,
    inputTokens: measuredIn,
    outputTokens: measuredOut,
    tokens: measuredIn + measuredOut,
    ...(measuredModel ? { model: measuredModel } : {}),
    costUsd,
    cacheReadTokens: measuredCacheRead ?? null,
    cacheWriteTokens: measuredCacheWrite ?? null,
    ttftMs: measuredTtft ?? null,
    generationMs: measuredGen ?? null,
  };
}

/**
 * 聚合一组按时间倒序（最新在前）的 `RUN_FINISHED` 行，得出线程累计 token、估算费用与近期回合明细。
 * 若某回合模型不在 `BUILTIN_MODEL_PRICING` 内，则该回合 `costUsd` 为 `null` 并标记 `hasUnpricedTurns`。
 */
export function aggregateSessionSpend(
  rows: readonly RunFinishedRow[],
): ThreadSessionSpend | undefined {
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let pricedTurns = 0;
  let knownCost = 0;
  let hasUnpricedTurns = false;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadObservedInputTokens = 0;
  let totalGenMs = 0;
  let measuredGenOutTokens = 0;
  const ttftSamples: number[] = [];
  const recentTurns: ThreadTurnUsageSummary[] = [];

  for (const row of rows) {
    const turn = turnSummaryFromRunFinished(row);
    if (!turn) continue;
    turns += 1;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    if (turn.cacheReadTokens !== null && turn.cacheReadTokens !== undefined) {
      cacheReadTokens += turn.cacheReadTokens;
      cacheReadObservedInputTokens += turn.inputTokens;
    }
    if (turn.cacheWriteTokens !== null && turn.cacheWriteTokens !== undefined) {
      cacheWriteTokens += turn.cacheWriteTokens;
    }
    if (turn.ttftMs !== null && turn.ttftMs !== undefined) {
      ttftSamples.push(turn.ttftMs);
    }
    if (
      turn.generationMs !== null &&
      turn.generationMs !== undefined &&
      turn.generationMs > 0
    ) {
      totalGenMs += turn.generationMs;
      measuredGenOutTokens += turn.outputTokens;
    }
    if (turn.costUsd === null) {
      hasUnpricedTurns = true;
    } else {
      pricedTurns += 1;
      knownCost += turn.costUsd;
    }
    if (recentTurns.length < MAX_RECENT_TURNS) {
      recentTurns.push(turn);
    }
  }

  if (turns === 0) return undefined;
  ttftSamples.sort((a, b) => a - b);
  const p50Index =
    ttftSamples.length > 0
      ? Math.min(ttftSamples.length - 1, Math.floor(0.5 * ttftSamples.length))
      : -1;
  return {
    turns,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: pricedTurns > 0 ? knownCost : null,
    hasUnpricedTurns,
    recentTurns,
    cacheReadTokens,
    cacheWriteTokens,
    cacheReadObservedInputTokens,
    cacheHitRate:
      cacheReadObservedInputTokens > 0
        ? cacheReadTokens / cacheReadObservedInputTokens
        : null,
    avgTtftMs:
      ttftSamples.length > 0
        ? Math.round(
            ttftSamples.reduce((sum, ms) => sum + ms, 0) / ttftSamples.length,
          )
        : null,
    p50TtftMs: p50Index >= 0 ? (ttftSamples[p50Index] ?? null) : null,
    outputTokensPerSec:
      totalGenMs > 0
        ? Math.round((measuredGenOutTokens / (totalGenMs / 1000)) * 100) / 100
        : null,
  };
}

/** 从一条 RUN_FINISHED 里读读数：优先 `metadata.contextUsage`，否则退到 AG-UI 的累加 `usage`。 */
export function readingFromRunFinished(
  row: RunFinishedRow,
): ThreadContextReading | undefined {
  const at = new Date(row.created_at).toISOString();
  const metadata = row.event.metadata as Record<string, unknown> | undefined;
  const measured = metadata?.contextUsage as
    | Record<string, unknown>
    | undefined;
  const measuredInputTokens = measured ? count(measured.inputTokens) : undefined;
  if (measured && measuredInputTokens) {
    const outputTokens = count(measured.outputTokens) ?? 0;
    const cached = count(measured.cachedInputTokens);
    const cacheWrite = count(measured.cacheWriteTokens);
    const ttftMs = count(measured.ttftMs);
    const generationMs = count(measured.generationMs);
    return {
      tokens: measuredInputTokens + outputTokens,
      inputTokens: measuredInputTokens,
      outputTokens,
      ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
      ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(generationMs !== undefined ? { generationMs } : {}),
      ...(typeof measured.model === "string" ? { model: measured.model } : {}),
      source: "measured",
      at,
    };
  }
  const usage = Array.isArray(row.event.usage)
    ? (row.event.usage as Record<string, unknown>[])
    : [];
  const last = usage[usage.length - 1];
  const lastInputTokens = last ? count(last.inputTokens) : undefined;
  if (last && lastInputTokens) {
    const outputTokens = count(last.outputTokens) ?? 0;
    return {
      tokens: lastInputTokens + outputTokens,
      inputTokens: lastInputTokens,
      outputTokens,
      ...(typeof last.model === "string" ? { model: last.model } : {}),
      source: "run-total",
      at,
    };
  }
  return undefined;
}

/**
 * 没有实测用量时的粗估：中日韩文字约 1 token / 字，其余约 4 字符 / token。
 * 只数消息文字（含工具参数与结果），系统提示、工具定义不在其中，所以只会偏小，界面上标「约」。
 */
export function estimateTokens(messages: readonly unknown[]): number {
  let cjk = 0;
  let other = 0;
  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === "string") {
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x3000) {
          other += 1;
          continue;
        }
        if (
          code <= 0x9fff ||
          (code >= 0xac00 && code <= 0xd7af) ||
          (code >= 0xf900 && code <= 0xfaff) ||
          (code >= 0xff00 && code <= 0xffef)
        ) {
          cjk += 1;
          continue;
        }
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
          const next = value.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            i += 1;
          }
        }
        other += 1;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      // 图片 / 文件的内联字节不是「文字」，按字符数估会离谱，跳过。
      if (
        record.type === "image" ||
        record.type === "file" ||
        record.type === "binary"
      )
        return;
      for (const key of [
        "content",
        "text",
        "arguments",
        "args",
        "toolCalls",
        "function",
        "result",
      ])
        if (key in record) visit(record[key], depth + 1);
    }
  };
  for (const message of messages) {
    visit(message, 0);
    other += 16; // 每条消息的角色与格式开销
  }
  return Math.round(cjk + other / 4);
}
