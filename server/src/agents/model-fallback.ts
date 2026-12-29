/**
 * 模型额度用完 / 暂时不可用时自动换一个能用的模型（DESIGN.md §60 成熟度 1，§61 备用模型）。
 *
 * 2026-10-15 生产实测：默认模型 clinepass/cline-free/mimo-v2.6-flash 的每日免费额度一用完，
 * 每个机器人的每次回答都要等 AI SDK 重试三次（十几秒到两分多钟），然后弹一条英文报错
 * 「Failed after 3 attempts… Daily free limit reached… Try again in 19h 51m」，整整一天没法用。
 *
 * 这里包在模型外面：调用（doStream / doGenerate）在还没吐出任何内容之前就被拒（429、402，或
 * 403/400 且错误里写着额度 / quota / limit），就记下这个模型「冷却到什么时候」（错误里写了
 * 「Try again in 19h 51m」就按它，否则 10 分钟），然后立刻用候选模型重发同一个请求；冷却期内的
 * 后续回合直接跳过它，不再白等。候选模型：环境变量 CHISABOT_MODEL_FALLBACKS（逗号分隔，
 * 设为 off 关闭）；没设就从模型目录里取与当前模型同一个平台前缀（clinepass/…）的其它模型，按目录顺序。
 * 全部候选都失败时抛出原来的错误（界面照旧显示，见 app 的错误翻译）。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  defaultRuntimeEnvironment,
  readModelFallbackEnvTuning,
} from "../config";
import { logger } from "../lib/logger";
import {
  filePartsToText,
  sanitizeCallOptionsForRetry,
} from "./request-sanitize";

type Model = Record<string, unknown> & { modelId?: string };

/**
 * 为什么换了模型：额度 / 限流（quota），模型服务 5xx / 过载（unavailable），
 * 主模型拒绝了这一次请求本身（rejected：400/413/422 参数非法、上下文过长——模型没病，
 * 是这份历史 / 参数它不接收，QA1102-14），或者服务商明确拒绝了这个模型（refused：
 * 404 / model not found / model not supported 等——模型本身不可用，连续两次后长期熔断）。
 */
export type FallbackReason = "quota" | "unavailable" | "rejected" | "refused";
export type FallbackUse = { from: string; to: string; reason: FallbackReason };
type FallbackListener = (use: FallbackUse) => void;

/**
 * 「这一轮正在等限额 / 冷却」的结构化观测（竞品借鉴 R4-4.1，OpenBot #42005 同形态）：
 * 主模型撞额度进冷却、候选链逐个再撞冷却的等待，此前完全发生在模型调用内部——worker 视图 /
 * inbox / 工作流步骤状态全部冻结在 running，依赖状态聚合的 agent（list_agents / worker_status）
 * 只能看到「在跑」，误判卡住而重复开工。这里把冷却决策同步成同步观测事件，接线方
 * （agent-runner）把它落成一等公民的等待原因（与 capacity_wait 同一范式）。
 *
 * - begin：一次调用首次决定「等冷却 / 换候选」时发出一次，带主模型的冷却剩余秒数与原因；
 * - candidate-skip：候选因冷却 / 套餐不可用被跳过（可多次，附候选 id 与原因）；
 * - end：链式兜底落定（无论成功换模、主模型恢复还是耗尽抛错）时发出一次闭合。
 */
export type QuotaWaitEvent =
  | {
      phase: "begin";
      model: string;
      reason: FallbackReason;
      cooldownSeconds: number | null;
      indefinite?: boolean;
    }
  | {
      phase: "candidate-skip";
      model: string;
      candidate: string;
      reason: string;
    }
  | {
      phase: "end";
      model: string;
      outcome: "recovered" | "switched" | "exhausted";
    };
export type QuotaWaitListener = (event: QuotaWaitEvent) => void;

const quotaWaitListeners = new AsyncLocalStorage<QuotaWaitListener>();
export function withQuotaWaitListener<T>(
  listener: QuotaWaitListener,
  run: () => T,
): T {
  return quotaWaitListeners.run(listener, run);
}
function announceQuotaWait(event: QuotaWaitEvent) {
  try {
    quotaWaitListeners.getStore()?.(event);
  } catch {
    // 观测失败不影响回答。
  }
}

/*
 * 谁想知道「这一轮换了模型」：聊天运行（context-usage.ts meterRun → RUN_FINISHED 的
 * metadata.modelFallback → 对话里的淡色小字）和管理员自检（admin-smoke.ts）。AsyncLocalStorage，
 * 运行之间互不串。
 */
const listeners = new AsyncLocalStorage<FallbackListener>();
export function withFallbackListener<T>(
  listener: FallbackListener,
  run: () => T,
): T {
  return listeners.run(listener, run);
}
/**
 * 串联监听：外层（meterRun）已包了一层时，内层消费者（headless turn 的 IM/例程可见性）用串联
 * 而不是覆盖——两边的 listener 都收到同一次切换（R3-2.1：failover 可见性覆盖所有 surface）。
 */
export function chainFallbackListener<T>(
  listener: FallbackListener,
  run: () => T,
): T {
  const outer = listeners.getStore();
  if (!outer) return withFallbackListener(listener, run);
  return withFallbackListener((use) => {
    try {
      listener(use);
    } catch {
      // 内层记录失败不影响外层与回答。
    }
    try {
      outer(use);
    } catch {
      // 外层记录失败不影响回答。
    }
  }, run);
}
function announce(use: FallbackUse) {
  try {
    listeners.getStore()?.(use);
  } catch {
    // 记录失败不影响回答。
  }
}
type Call = (options: unknown) => Promise<unknown>;

export type FallbackDeps = {
  /** 候选模型 id（不含当前模型），按优先级。 */
  candidates: (primary: string) => Promise<string[]>;
  /** 用同一个连接建一个别的模型。 */
  build: (modelId: string) => unknown;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
  /**
   * 主模型多久没有任何输出就当它卡住了、换备用模型（毫秒；0 = 不限）。doStream 算到第一段真正的内容
   * （stream-start 不算），doGenerate 算到整个结果。只在有备用模型可换时生效。默认 {@link FIRST_OUTPUT_MS}。
   */
  firstOutputMs?: number;
  /**
   * 流式响应建立后，相邻两个流分片之间的最大空闲间隔（毫秒；0 = 不限）。每收到一个分片自动重置定时器，
   * 超时主动中止并抛出可重试的 {@link StreamIdleTimeout}。默认 {@link STREAM_IDLE_MS}。
   */
  streamIdleMs?: number;
  /**
   * 换到候选模型之前，把这次请求按候选模型改一遍（审查 #417：备用模型看不了图时，图片换成识图模型的描述）。
   * 改失败就用原请求。主模型那一次不经过这里。
   */
  adapt?: (modelId: string, options: unknown) => Promise<unknown>;
  /**
   * 主模型 400（invalid input / context too long）后，重试那一次之前把请求清洗 + 压缩一遍
   * （空内容占位、超长 tool 结果截断、最老整轮丢弃）。不给就用 {@link sanitizeCallOptionsForRetry}。
   */
  sanitize?: (options: unknown) => unknown | Promise<unknown>;
  /**
   * 这个模型能不能收 `file` 文档块（模型目录的 file modalities / file 能力标记）。
   * 不说就当不能：多数 OpenAI 兼容端点（DeepSeek 等）对不认识的 part 类型整单 400——
   * 所以第一次请求就把文档块换成文字 / 占位，不是等 400 之后才救（QA1102-14 r1）。
   */
  supportsFiles?: (
    modelId: string,
  ) => boolean | undefined | Promise<boolean | undefined>;
};

/**
 * 主模型卡住多久就换备用（DESIGN.md §101.10）。2026-10-18 生产：codex/gpt-6-luna 一次 45 秒一个字都没回
 * （自检 45007 ms 失败），备用模型完全没被用上——包装只在主模型「报错」时换，一直不回不算错。
 * 30 秒：正常的第一段输出 1–3 秒就到（流式时 Responses API 一开始就有 response.created），自检 45 秒的
 * 上限里还留得出时间给备用模型答完。CHISABOT_MODEL_FIRST_OUTPUT_MS 可改，0 关闭。
 */
export const FIRST_OUTPUT_MS = (() => {
  const raw = readModelFallbackEnvTuning().firstOutputMsRaw;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
})();

export const STREAM_IDLE_MS = (() => {
  const raw = defaultRuntimeEnvironment().CHISABOT_MODEL_STREAM_IDLE_MS?.trim();
  if (!raw) return 90_000;
  if (raw === "0" || raw.toLowerCase() === "off") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0
    ? Math.min(Math.floor(n), 3_600_000)
    : 90_000;
})();

class FirstOutputTimeout extends Error {
  constructor(readonly ms: number) {
    super(`model gave no output in ${Math.round(ms / 1000)}s`);
    this.name = "FirstOutputTimeout";
  }
}

export class StreamIdleTimeout extends Error {
  readonly code = "stream_idle_timeout";
  readonly errorKind = "timeout";
  readonly retryable = true;

  constructor(readonly ms: number) {
    super(`model stream stalled for more than ${ms}ms without receiving data`);
    this.name = "StreamIdleTimeout";
  }
}

type StreamResult = { stream: ReadableStream<{ type?: string }> } & Record<
  string,
  unknown
>;

/**
 * 流里算「第一段真正输出」的部分：文本 / 推理增量、工具调用（含流式的 tool-input-*）。stream-start、
 * response-metadata、start-step、raw、心跳 / keepalive 这类传输帧都不算，也不能给期限续期——
 * @ai-sdk/openai 的 Responses 流在 response.created 时就发 response-metadata，之后可以一直挂着。
 */
function isFirstOutputPart(part: { type?: string } | undefined): boolean {
  const type = part?.type ?? "";
  return (
    type === "text-delta" ||
    type === "reasoning" ||
    type === "reasoning-delta" ||
    type === "tool-call" ||
    type === "tool-result" ||
    type.startsWith("tool-input")
  );
}

type ReaderChunkResult<T> = Awaited<
  ReturnType<ReadableStreamDefaultReader<T>["read"]>
>;

function readStreamPartWithIdleTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  idleMs: number,
  onTimeoutAbort?: (error: StreamIdleTimeout) => void,
): Promise<ReaderChunkResult<T>> {
  if (idleMs <= 0) return reader.read();
  let chunkTimer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<ReaderChunkResult<T>>((resolve, reject) => {
    // Bun 运行时陷阱防护：显式 setTimeout + finally clearTimeout，严禁裸 AbortSignal.timeout。
    chunkTimer = setTimeout(() => {
      const err = new StreamIdleTimeout(idleMs);
      onTimeoutAbort?.(err);
      void reader.cancel(err).catch(() => {});
      reject(err);
    }, idleMs);
    reader.read().then(resolve, reject);
  }).finally(() => {
    if (chunkTimer !== undefined) {
      clearTimeout(chunkTimer);
      chunkTimer = undefined;
    }
  });
}

function withStreamChunkIdleTimeout(
  result: unknown,
  idleMs: number,
  parentSignal?: AbortSignal,
  onStreamError?: () => void,
): unknown {
  if (
    idleMs <= 0 ||
    !result ||
    typeof result !== "object" ||
    typeof (result as StreamResult).stream?.getReader !== "function"
  ) {
    return result;
  }
  const streamed = result as StreamResult;
  let reader: ReadableStreamDefaultReader<{ type?: string }> | null = null;
  let streamErrorNoted = false;
  const noteStreamError = () => {
    if (streamErrorNoted || parentSignal?.aborted) return;
    streamErrorNoted = true;
    onStreamError?.();
  };
  const stream = new ReadableStream<{ type?: string }>({
    async pull(out) {
      reader ??= streamed.stream.getReader();
      try {
        const next = await readStreamPartWithIdleTimeout(reader, idleMs);
        if (next.done) {
          out.close();
        } else {
          if (next.value?.type === "error") noteStreamError();
          out.enqueue(next.value);
        }
      } catch (err) {
        noteStreamError();
        throw err;
      }
    },
    cancel(reason) {
      if (!reader) return streamed.stream.cancel(reason);
      return reader.cancel(reason);
    },
  });
  return { ...streamed, stream };
}

/**
 * 带「第一段输出」期限地调用主模型。到期就中止这次请求、抛 FirstOutputTimeout；调用方自己的中止（用户点了停止）
 * 原样传下去、不当成超时。流式结果把已经读到的几段放回流的开头，下游看到的是同一条流。
 * onStreamError：已经开始输出（或流途中）再遇到错误时记一下——每次调用最多一回，用来给熔断器记连续失败。
 */
async function withFirstOutputDeadline(
  call: (options: unknown) => Promise<unknown>,
  options: unknown,
  property: "doStream" | "doGenerate",
  ms: number,
  onStreamError?: () => void,
  streamIdleMs = 0,
): Promise<unknown> {
  const parent = (options as { abortSignal?: AbortSignal } | null)?.abortSignal;
  const controller = new AbortController();
  const forward = () => controller.abort(parent?.reason);
  if (parent?.aborted) forward();
  else parent?.addEventListener("abort", forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new FirstOutputTimeout(ms));
      reject(new FirstOutputTimeout(ms));
    }, ms);
  });
  deadline.catch(() => {});
  let streaming = false;
  let openingReader: ReadableStreamDefaultReader<{ type?: string }> | undefined;
  const cleanupParent = () => parent?.removeEventListener("abort", forward);
  const callOptions =
    options && typeof options === "object" && "abortSignal" in options
      ? { ...(options as object), abortSignal: controller.signal }
      : Object.defineProperty({ ...(options as object) }, "abortSignal", {
          value: controller.signal,
          enumerable: false,
          configurable: true,
          writable: true,
        });
  let streamErrorNoted = false;
  const noteStreamError = () => {
    if (streamErrorNoted || parent?.aborted) return;
    streamErrorNoted = true;
    onStreamError?.();
  };
  try {
    const result = await Promise.race([call(callOptions), deadline]);
    if (
      property !== "doStream" ||
      !result ||
      typeof result !== "object" ||
      typeof (result as StreamResult).stream?.getReader !== "function"
    )
      return result;
    const streamed = result as StreamResult;
    const reader = streamed.stream.getReader();
    openingReader = reader;
    const head: { type?: string }[] = [];
    let done = false;
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) {
        done = true;
        break;
      }
      // Providers can report a rejected request as an error part after HTTP 200. Until real
      // output arrives this is still a request failure, so the same fallback rules apply.
      if (next.value?.type === "error")
        throw (
          (next.value as { error?: unknown }).error ??
          new Error("Model stream failed before producing output.")
        );
      head.push(next.value);
      if (isFirstOutputPart(next.value)) break;
    }
    if (!done) streaming = true;
    const stream = new ReadableStream<{ type?: string }>({
      start(out) {
        for (const part of head) out.enqueue(part);
        if (done) {
          cleanupParent();
          out.close();
        }
      },
      async pull(out) {
        try {
          const next = await readStreamPartWithIdleTimeout(
            reader,
            streamIdleMs,
            (timeoutErr) => controller.abort(timeoutErr),
          );
          if (next.done) {
            cleanupParent();
            out.close();
          } else {
            if (next.value?.type === "error") noteStreamError();
            out.enqueue(next.value);
          }
        } catch (err) {
          cleanupParent();
          noteStreamError();
          throw err;
        }
      },
      cancel(reason) {
        cleanupParent();
        return reader.cancel(reason);
      },
    });
    return { ...streamed, stream };
  } catch (error) {
    // The first-output race may abandon a pending read. Cancel the owned reader as well as
    // aborting the request so transformed streams release their upstream connection.
    if (openingReader && !streaming)
      void openingReader.cancel(error).catch(() => {});
    if (timedOut && !parent?.aborted) throw new FirstOutputTimeout(ms);
    throw error;
  } finally {
    clearTimeout(timer);
    if (!streaming) cleanupParent();
  }
}

/**
 * 服务不可用类失败的冷却基数：连续失败按指数退避（默认 60s → 120s → 240s……），封顶
 * {@link MAX_COOLDOWN_MS}。CHISABOT_MODEL_COOLDOWN_MS 改基数，CHISABOT_MODEL_MAX_COOLDOWN_MS
 * 改上限。额度类（quota）的冷却仍按错误里写的恢复时间（cooldownMs），不在这里。
 */
export const UNAVAILABLE_COOLDOWN_MS = (() => {
  const raw = readModelFallbackEnvTuning().cooldownMsRaw;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
})();
export const MAX_COOLDOWN_MS = (() => {
  const raw = readModelFallbackEnvTuning().maxCooldownMsRaw;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 10 * 60_000;
})();

const cooldown = new Map<string, number>();
/** 冷却的原因（后续回合直接跳过它时，提示仍然说得对）。 */
const cooledReason = new Map<string, FallbackReason>();
/** 连续失败次数（同一进程内所有会话共享）：指数退避的指数；成功后清零。 */
const failures = new Map<string, number>();
/** 运行期测得缺少订阅套餐的模型（如 ClinePass 403 not subscribed to required model plan）。 */
const PLAN_UNAVAILABLE_TTL_MS = 30 * 60_000;
const planUnavailable = new Map<string, number>();

/**
 * 模型连接配置版本（地址 / 令牌 / 模型设置变更时递增）。冷却、拒绝熔断、套餐不可用与连续失败
 * 都只属于产生它们的配置版本；变更后旧状态全部作废，在途的旧配置请求也不能把失败写进新配置。
 */
let modelConfigVersion = 0;

export function modelCooldownConfigVersion(): number {
  return modelConfigVersion;
}

/**
 * provider / 模型配置变更后调用：作废旧配置的冷却、熔断与套餐状态。
 * 只作废状态，不等于放行：任何挂起的审批 / 确认卡片 / 高危工具调用仍必须走各自的明确确认流程。
 */
export function invalidateModelCooldownsForConfigChange(): number {
  modelConfigVersion += 1;
  resetModelCooldowns();
  return modelConfigVersion;
}

const REDACTED_SECRET = "<REDACTED>";

/** provider 返回的 error body / headers 进模型上下文前剥离凭据、令牌字段与长密钥串。 */
export function redactProviderErrorText(text: string): string {
  if (!text) return text;
  return text
    .replace(
      /\b(authorization\s*[:=]\s*)(?:(?:bearer|basic|token|digest)\s+)?["']?[^\s"',;}]+["']?/gi,
      `$1${REDACTED_SECRET}`,
    )
    .replace(
      /\b((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
      `$1${REDACTED_SECRET}`,
    )
    .replace(
      /(?<![A-Za-z0-9_-])(["']?(?:api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|credential)["']?\s*[:=]\s*)(["']?)([^"'\s,;&}]{4,})(\2)/gi,
      (_match, prefix: string, quote: string) =>
        `${prefix}${quote}${REDACTED_SECRET}${quote}`,
    )
    .replace(
      /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|cb[pd]_[A-Za-z0-9_-]{12,})/g,
      REDACTED_SECRET,
    )
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (match) =>
      /[A-Za-z]/.test(match) && /[0-9]/.test(match) ? REDACTED_SECRET : match,
    );
}

function redactHeaderRecord(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/authorization|api[-_]?key|token|secret|cookie/i.test(key)) {
      out[key] = REDACTED_SECRET;
      changed = changed || item !== REDACTED_SECRET;
      continue;
    }
    const next =
      typeof item === "string" ? redactProviderErrorText(item) : item;
    out[key] = next;
    changed = changed || next !== item;
  }
  return changed ? out : value;
}

/** 抛给调用方 / 进模型上下文的错误对象：message、body 与 headers 中的密钥全部剥掉。 */
export function redactProviderErrorForContext(
  error: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof error === "string") return redactProviderErrorText(error);
  if (!(error instanceof Error)) return error;
  if (seen.has(error)) return error;
  seen.add(error);
  const raw = error as unknown as Record<string, unknown>;
  const message = redactProviderErrorText(error.message ?? "");
  const responseBody =
    typeof raw.responseBody === "string"
      ? redactProviderErrorText(raw.responseBody)
      : raw.responseBody;
  const body =
    typeof raw.body === "string" ? redactProviderErrorText(raw.body) : raw.body;
  const responseHeaders = redactHeaderRecord(raw.responseHeaders);
  const headers = redactHeaderRecord(raw.headers);
  const cause =
    raw.cause !== undefined
      ? redactProviderErrorForContext(raw.cause, seen)
      : undefined;
  const changed =
    message !== error.message ||
    responseBody !== raw.responseBody ||
    body !== raw.body ||
    responseHeaders !== raw.responseHeaders ||
    headers !== raw.headers ||
    (raw.cause !== undefined && cause !== raw.cause);
  if (!changed) return error;
  const clone = Object.create(Object.getPrototypeOf(error)) as Error;
  Object.defineProperties(clone, Object.getOwnPropertyDescriptors(error));
  const set = (key: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    Object.defineProperty(clone, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
    });
  };
  set("message", message);
  if (responseBody !== raw.responseBody) set("responseBody", responseBody);
  if (body !== raw.body) set("body", body);
  if (responseHeaders !== raw.responseHeaders)
    set("responseHeaders", responseHeaders);
  if (headers !== raw.headers) set("headers", headers);
  if (raw.cause !== undefined && cause !== raw.cause) set("cause", cause);
  return clone;
}

/**
 * 服务商拒绝模型（refused）的熔断：第一次拒绝冷却 10 分钟；冷却结束后再被拒绝一次，
 * 说明这个模型确实不可用，改为无限期 hold，直到主模型成功回答一轮、用户手动选择该模型
 * 或进程重启（resetModelCooldowns）。同一轮并发请求在首次 hold 期间再次被拒，保持原来的
 * 10 分钟，不升级为无限期。
 */
export const REFUSAL_HOLD_MS = 10 * 60_000;
const refusalCounts = new Map<string, number>();
const refusalHolds = new Map<string, number>();

export function resetModelCooldowns() {
  cooldown.clear();
  cooledReason.clear();
  failures.clear();
  planUnavailable.clear();
  refusalCounts.clear();
  refusalHolds.clear();
}

/** 用户手动选择模型（或恢复默认）时解除该模型的拒绝熔断；不传 modelId 时全部解除。 */
export function clearModelRefusalHold(modelId?: string) {
  if (modelId === undefined) {
    refusalCounts.clear();
    refusalHolds.clear();
    for (const [id, reason] of cooledReason) {
      if (reason !== "refused") continue;
      cooledReason.delete(id);
      cooldown.delete(id);
    }
    return;
  }
  refusalCounts.delete(modelId);
  refusalHolds.delete(modelId);
  if (cooledReason.get(modelId) === "refused") {
    cooledReason.delete(modelId);
    cooldown.delete(modelId);
  }
}

/** 这个模型是否处于拒绝熔断中（测试与诊断用）。 */
export function isModelRefusalHeld(modelId: string, now = Date.now()): boolean {
  const until = refusalHolds.get(modelId);
  if (until === undefined) return false;
  if (until <= now) {
    refusalHolds.delete(modelId);
    return false;
  }
  return true;
}

/** 拒绝熔断是否无限期（连续两次被拒后）。 */
export function isModelRefusalHoldIndefinite(modelId: string): boolean {
  return refusalHolds.get(modelId) === Number.POSITIVE_INFINITY;
}

export function clearModelPlanUnavailable(modelId?: string) {
  if (modelId === undefined) planUnavailable.clear();
  else planUnavailable.delete(modelId);
}

export function markModelPlanUnavailable(
  modelId: string,
  now = Date.now(),
  ttlMs = PLAN_UNAVAILABLE_TTL_MS,
) {
  if (!modelId) return;
  planUnavailable.set(modelId, now + ttlMs);
}

export function isModelPlanUnavailable(
  modelId: string,
  now = Date.now(),
): boolean {
  const until = planUnavailable.get(modelId);
  if (!until) return false;
  if (until <= now) {
    planUnavailable.delete(modelId);
    return false;
  }
  return true;
}

export function coolingDown(modelId: string, now = Date.now()): boolean {
  const until = cooldown.get(modelId);
  if (!until) return false;
  if (until <= now) {
    cooldown.delete(modelId);
    return false;
  }
  return true;
}

function errorParts(error: unknown): { status?: number; text: string } {
  const seen = new Set<unknown>();
  let status: number | undefined;
  const texts: string[] = [];
  let current: unknown = error;
  // RetryError → lastError / errors；APICallError → statusCode / responseBody
  for (let depth = 0; current && depth < 5 && !seen.has(current); depth++) {
    seen.add(current);
    const e = current as Record<string, unknown>;
    if (typeof e.statusCode === "number" && status === undefined)
      status = e.statusCode;
    for (const key of ["message", "responseBody"])
      if (typeof e[key] === "string") texts.push(e[key] as string);
    current = e.lastError ?? e.cause;
  }
  return { status, text: texts.join(" ") };
}

/** 日志里留一小段脱敏后的原始错误，事后能看出主模型到底为什么被拒。 */
function errorSnippet(error: unknown): string {
  const { status, text } = errorParts(error);
  return redactProviderErrorText(`${status ?? ""} ${text}`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

const QUOTA_TEXT =
  /quota|rate.?limit|daily.*limit|free (tier|limit)|limit reached|insufficient.*(credit|balance)|exceeded|额度|限额|余额/i;

/** 这个错误是不是「这个模型暂时用不了（额度 / 限流）」，换一个模型有意义。 */
export function isQuotaError(error: unknown): boolean {
  const { status, text } = errorParts(error);
  if (status === 429 || status === 402) return true;
  if (
    (status === 403 || status === 400 || status === undefined) &&
    QUOTA_TEXT.test(text) &&
    /429|limit|quota|额度|限额/i.test(text)
  )
    return true;
  return false;
}

const SUBSCRIPTION_TEXT =
  /not subscribed|subscription required|no active subscription|required model plan|requires? (?:a |the )?[\w\s-]*plan|not entitled|plan does not include|upgrade your plan|未订阅|无(?:可用)?套餐/i;

/** 模型不在当前账号订阅套餐内（如 403 not subscribed to required model plan）：短期从目录与备选中剔除。 */
export function isSubscriptionError(error: unknown): boolean {
  if (isQuotaError(error)) return false;
  const { status, text } = errorParts(error);
  if (
    status !== undefined &&
    status !== 403 &&
    status !== 402 &&
    status !== 400
  )
    return false;
  return SUBSCRIPTION_TEXT.test(text);
}

const UNAVAILABLE_TEXT =
  /overloaded|service unavailable|bad gateway|upstream (error|request failed)|temporarily unavailable/i;

const MODEL_REFUSAL_TEXT =
  /model[_\s-]*(?:not[_\s-]*found|not[_\s-]*supported|not[_\s-]*available|does[_\s-]*not[_\s-]*exist|is[_\s-]*not[_\s-]*(?:available|supported|found|offered)|unavailable)|(?:unknown|invalid|unsupported|unavailable|missing)[_\s-]*model|no such model|model_not_found|not offered|does not have access to (?:this |the )?model|model access denied|模型不存在|模型不可用|不支持(?:该|此)?模型|无权使用(?:该|此)?模型/i;

/**
 * 服务商明确拒绝了这个模型（404 / model not found / model not supported / 无权使用等）：
 * 换一个模型有意义，而且连续两次后应长期停用这个模型，避免每轮都先撞一次墙。
 */
export function isModelRefusalError(error: unknown): boolean {
  if (isQuotaError(error) || isSubscriptionError(error)) return false;
  const { status, text } = errorParts(error);
  if (
    status !== undefined &&
    status !== 404 &&
    status !== 400 &&
    status !== 403 &&
    status !== 422
  )
    return false;
  return MODEL_REFUSAL_TEXT.test(text);
}

/**
 * 这个错误值不值得换模型：额度 / 限流 → quota；模型服务 5xx / 529 过载 → unavailable；
 * 服务商拒绝该模型 → refused；其它（400 参数错、401 密钥错、网络断）→ null，照常报错
 * （换模型也救不了，或者会掩盖配置问题）。
 */
export function fallbackReason(error: unknown): FallbackReason | null {
  if (isQuotaError(error)) return "quota";
  if (
    error instanceof StreamIdleTimeout ||
    (error !== null &&
      typeof error === "object" &&
      (error as { errorKind?: unknown }).errorKind === "timeout")
  ) {
    return "unavailable";
  }
  const { status, text } = errorParts(error);
  if (
    status !== undefined &&
    (status === 529 || (status >= 500 && status <= 504))
  )
    return "unavailable";
  if (
    status === undefined &&
    /\b(50[0234]|529)\b/.test(text) &&
    UNAVAILABLE_TEXT.test(text)
  )
    return "unavailable";
  if (isModelRefusalError(error)) return "refused";
  // 400/413/422 是「这一次请求本身被拒」（invalid input、context too long）：不算模型不可用。
  if (status === 400 || status === 413 || status === 422) return "rejected";
  return null;
}

/** 一天 / 免费额度这类「短时间不会恢复」的字样；没有它的 429 多半只是一时限流。 */
const LONG_QUOTA_TEXT =
  /quota|daily|free (tier|limit)|limit reached|insufficient|exceeded|额度|限额|余额/i;

/**
 * 「Try again in 19h 51m」/「retry after 30s」→ 毫秒；读不出来返回 0（调用方按连续失败次数退避）。
 * 最多 24 小时。
 */
/** 错误里明说的恢复时间（「Try again in 19h 51m」/ Retry-After 头）→ 毫秒；没写返回 0。 */
function statedCooldownMs(error: unknown): number {
  const { text } = errorParts(error);
  const m =
    /(?:try again|retry)[^0-9]{0,20}(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s)?/i.exec(
      text,
    );
  if (m && (m[1] || m[2] || m[3])) {
    const ms =
      (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) *
      1000;
    if (ms > 0) return Math.min(ms, 24 * 3600_000);
  }
  // Retry-After 响应头（秒）：服务商明说的恢复时间（R3-2.3：观测状态优先于固定计时器）。
  const headers = (error as { responseHeaders?: Record<string, unknown> })
    ?.responseHeaders;
  const retryAfter = headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0)
      return Math.min(seconds * 1000, 24 * 3600_000);
  }
  return 0;
}

/**
 * 「Try again in 19h 51m」/「retry after 30s」→ 毫秒；读不出来时：写着额度 / 每日限额的 10 分钟，
 * 只是一时限流（429 没说原因，DESIGN.md §101）的 1 分钟——以前一律 10 分钟，主模型偶尔一次 429，
 * 后面 10 分钟的每一轮都只能用备用模型，备用模型又下线了，整整 10 分钟什么都做不了（2026-10-18 生产）。
 * 最多 24 小时。
 */
export function cooldownMs(error: unknown): number {
  const stated = statedCooldownMs(error);
  if (stated > 0) return stated;
  const { text } = errorParts(error);
  return LONG_QUOTA_TEXT.test(text) ? 10 * 60_000 : 60_000;
}

/**
 * 额度错误没有写明恢复时间时，按这个模型的连续失败次数指数退避（竞品借鉴 R3-2.3：用量读满而
 * 恢复时间未知时，固定几分钟一试只会反复刷「已切换」且排队——改成越失败等得越久）：
 * 写着额度 / 每日限额的从 10 分钟起步，一时限流（429 没说原因，DESIGN.md §101）从 1 分钟起步，
 * 每次连续失败翻倍，封顶 24 小时。
 */
export function quotaBackoffMs(error: unknown, consecutive: number): number {
  const stated = statedCooldownMs(error);
  if (stated > 0) return stated;
  const { text } = errorParts(error);
  const base = LONG_QUOTA_TEXT.test(text) ? 10 * 60_000 : 60_000;
  const exponent = Math.max(0, consecutive - 1);
  return Math.min(base * 2 ** exponent, 24 * 3600_000);
}

/** 备用模型自己坏了（不存在 / 参数不收 / 密钥不对）：这么久之内不再试它。 */
const BROKEN_CANDIDATE_MS = 30 * 60_000;

/**
 * 记一次模型失败并放进冷却，返回冷却毫秒数：额度类按错误里写的恢复时间；不可用 / 超时
 * 按连续失败次数指数退避（UNAVAILABLE_COOLDOWN_MS 起步、MAX_COOLDOWN_MS 封顶）。
 */
function holdRefusal(modelId: string, now: number): number {
  const existing = refusalHolds.get(modelId);
  if (existing !== undefined && existing > now) {
    // 首次 hold 期间（例如两个会话同时启动）再次被拒：保持原来的 hold，不升级为无限期。
    cooldown.set(modelId, existing);
    cooledReason.set(modelId, "refused");
    return existing - now;
  }
  const consecutive = (refusalCounts.get(modelId) ?? 0) + 1;
  refusalCounts.set(modelId, consecutive);
  const until =
    consecutive >= 2 ? Number.POSITIVE_INFINITY : now + REFUSAL_HOLD_MS;
  refusalHolds.set(modelId, until);
  cooldown.set(modelId, until);
  cooledReason.set(modelId, "refused");
  return until === Number.POSITIVE_INFINITY ? until : until - now;
}

function cool(
  modelId: string,
  reason: FallbackReason,
  error: unknown,
  now: number,
): number {
  if (reason === "refused") return holdRefusal(modelId, now);
  const consecutive = (failures.get(modelId) ?? 0) + 1;
  failures.set(modelId, consecutive);
  const ms =
    reason === "quota"
      ? quotaBackoffMs(error, consecutive)
      : Math.min(
          UNAVAILABLE_COOLDOWN_MS * 2 ** (consecutive - 1),
          MAX_COOLDOWN_MS,
        );
  cooldown.set(modelId, now + ms);
  cooledReason.set(modelId, reason);
  return ms;
}

/**
 * 主模型失败、备用链也没接上时的错误（竞品借鉴 R3-2.2：没有 backup 接管必须说清原因，否则用户
 * 以为在原模型跑、或看到一个没头没尾的额度错）。message 带「fallback model call failed:」前缀，
 * 客户端 friendly-error 按它匹配；`skipped` 逐个候选给出没接管的原因分类，原因是分类而不是原始
 * 错误文本——原始文本可能带内网地址 / 凭据，不出这个进程。
 */
export type FallbackSkipReason =
  | "quota" // 额度 / 限流冷却中，或自己这次也撞额度
  | "unavailable" // 服务不可用 / 超时冷却中
  | "rejected" // 请求被它拒绝（参数 / 上下文）
  | "refused" // 服务商拒绝这个模型
  | "plan-unavailable" // 不在当前订阅套餐内
  | "broken"; // 模型本身坏了（404 / 密钥 / 参数不收）

export class FallbackExhaustedError extends Error {
  readonly code = "fallback_exhausted";
  readonly skipped: { model: string; reason: FallbackSkipReason }[];
  readonly hadCandidates: boolean;

  constructor(
    cause: unknown,
    primaryId: string,
    skipped: { model: string; reason: FallbackSkipReason }[],
    hadCandidates: boolean,
  ) {
    const short = (id: string) => id.split("/").filter(Boolean).pop() || id;
    const summary = skipped.length
      ? skipped
          .slice(0, 4)
          .map((row) => `${short(row.model)}（${skipReasonText(row.reason)}）`)
          .join("、")
      : "";
    const detail = hadCandidates
      ? summary
        ? `备用模型也没能接管：${summary}${skipped.length > 4 ? ` 等 ${skipped.length} 个` : ""}。`
        : "没有备用模型能接管。"
      : "没有配置备用模型。";
    const causeMessage =
      cause instanceof Error ? cause.message : String(cause ?? "");
    super(
      `fallback model call failed: ${detail}${
        causeMessage ? ` ${redactProviderErrorText(causeMessage)}` : ""
      }`.trim(),
    );
    this.name = "FallbackExhaustedError";
    this.cause = redactProviderErrorForContext(cause);
    this.skipped = skipped;
    this.hadCandidates = hadCandidates;
    void primaryId;
  }
}

function skipReasonText(reason: FallbackSkipReason): string {
  switch (reason) {
    case "quota":
      return "额度或限流冷却中";
    case "unavailable":
      return "服务暂不可用";
    case "rejected":
      return "拒绝了这份请求";
    case "refused":
      return "服务商拒绝该模型";
    case "plan-unavailable":
      return "不在订阅套餐内";
    default:
      return "模型不可用";
  }
}

function categorizeCandidateFailure(
  reason: FallbackReason | null,
  subscription: boolean,
): FallbackSkipReason {
  if (subscription) return "plan-unavailable";
  if (reason === "quota") return "quota";
  if (reason === "refused") return "refused";
  if (reason === "rejected") return "rejected";
  if (reason === "unavailable") return "unavailable";
  return "broken";
}

export function fallbackLanguageModel<T>(
  model: T,
  primaryId: string,
  deps: FallbackDeps,
): T {
  if (!model || typeof model !== "object") return model;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line) => logger.info(JSON.stringify(line)));
  const target = model as unknown as Model;
  /**
   * 已经开始输出后流中途报错：给这个模型记一次连续失败（下一次真失败的退避更长一档），但不进冷却、
   * 不换模型——错误顺着流原样上抛，这一轮不该被换掉。
   */
  const midStreamFailure = (modelId: string, callVersion: number) => () => {
    if (callVersion !== modelConfigVersion) return;
    failures.set(modelId, (failures.get(modelId) ?? 0) + 1);
    log({
      type: "model-fallback",
      event: "stream-error",
      model: modelId,
      consecutiveFailures: failures.get(modelId),
    });
  };
  const wrap =
    (property: "doStream" | "doGenerate") => async (options: unknown) => {
      const callVersion = modelConfigVersion;
      const stillCurrent = () => callVersion === modelConfigVersion;
      const parentSignal = (options as { abortSignal?: AbortSignal } | null)
        ?.abortSignal;
      parentSignal?.throwIfAborted();
      const primaryCall = (target[property] as Call).bind(model);
      let firstError: unknown = null;
      let reason: FallbackReason = "quota";
      const list = await deps.candidates(primaryId).catch(() => [] as string[]);
      const deadlineMs = deps.firstOutputMs ?? FIRST_OUTPUT_MS;
      const idleMs = deps.streamIdleMs ?? STREAM_IDLE_MS;
      // 模型明说能收 `file` 文档块才原样发；没说 / 说不能就把文档块换成文字 / 占位
      // （DeepSeek 这类端点对不认识的 part 整单 400）——每一次调用前都换，第一次就在内。
      const prepare = async (
        modelId: string,
        opts: unknown,
      ): Promise<unknown> => {
        const accepts = await Promise.resolve(
          deps.supportsFiles?.(modelId),
        ).catch(() => undefined);
        return accepts === true ? opts : filePartsToText(opts);
      };
      const primaryOptions = await prepare(primaryId, options);
      parentSignal?.throwIfAborted();
      const until = cooldown.get(primaryId);
      if (until === undefined || until <= now()) {
        if (until !== undefined) cooldown.delete(primaryId);
        try {
          // 有备用模型可换时才给主模型设「第一段输出」期限（§101.10）；没得换就照旧等它。
          const rawResult =
            deadlineMs > 0 && list.some((id) => id !== primaryId)
              ? await withFirstOutputDeadline(
                  primaryCall,
                  primaryOptions,
                  property,
                  deadlineMs,
                  midStreamFailure(primaryId, callVersion),
                  idleMs,
                )
              : await primaryCall(primaryOptions);
          const result =
            property === "doStream" &&
            !(deadlineMs > 0 && list.some((id) => id !== primaryId))
              ? withStreamChunkIdleTimeout(
                  rawResult,
                  idleMs,
                  parentSignal,
                  midStreamFailure(primaryId, callVersion),
                )
              : rawResult;
          // 主模型答上了：探测恢复，连续失败计数与拒绝熔断清零。
          if (stillCurrent()) {
            failures.delete(primaryId);
            refusalCounts.delete(primaryId);
            refusalHolds.delete(primaryId);
          }
          return result;
        } catch (error) {
          if (parentSignal?.aborted) throw redactProviderErrorForContext(error);
          if (!stillCurrent()) throw redactProviderErrorForContext(error);
          if (isSubscriptionError(error)) {
            markModelPlanUnavailable(primaryId, now());
            log({
              type: "model-fallback",
              event: "plan-unavailable",
              model: primaryId,
              error: errorSnippet(error),
            });
            throw redactProviderErrorForContext(error);
          }
          const why =
            error instanceof FirstOutputTimeout
              ? ("unavailable" as const)
              : fallbackReason(error);
          if (!why) throw redactProviderErrorForContext(error);
          firstError = error;
          reason = why;
          if (why === "rejected") {
            /*
             * 主模型拒绝了这一次请求本身（400/413/422）：模型没病，不进冷却、不计连续失败，
             * 也不该让它按默认重试三次。先清洗 + 压缩这份请求，再用主模型重试一次；
             * 还不行才落到下面的备用模型（QA1102-14）。
             */
            const clean = deps.sanitize ?? sanitizeCallOptionsForRetry;
            const cleaned = await Promise.resolve(clean(primaryOptions)).catch(
              () => primaryOptions,
            );
            parentSignal?.throwIfAborted();
            if (!stillCurrent()) throw redactProviderErrorForContext(error);
            try {
              const rawRetryResult =
                deadlineMs > 0 && list.some((id) => id !== primaryId)
                  ? await withFirstOutputDeadline(
                      primaryCall,
                      cleaned,
                      property,
                      deadlineMs,
                      undefined,
                      idleMs,
                    )
                  : await primaryCall(cleaned);
              const result =
                property === "doStream" &&
                !(deadlineMs > 0 && list.some((id) => id !== primaryId))
                  ? withStreamChunkIdleTimeout(
                      rawRetryResult,
                      idleMs,
                      parentSignal,
                    )
                  : rawRetryResult;
              if (stillCurrent()) {
                failures.delete(primaryId);
                refusalCounts.delete(primaryId);
                refusalHolds.delete(primaryId);
              }
              return result;
            } catch (retryError) {
              if (parentSignal?.aborted)
                throw redactProviderErrorForContext(retryError);
              if (!stillCurrent())
                throw redactProviderErrorForContext(retryError);
              firstError = retryError;
              log({
                type: "model-fallback",
                event: "primary-rejected",
                model: primaryId,
                error: errorSnippet(retryError),
              });
            }
          } else {
            if (!stillCurrent()) throw redactProviderErrorForContext(error);
            const ms = cool(primaryId, why, error, now());
            log({
              type: "model-fallback",
              event:
                error instanceof FirstOutputTimeout
                  ? "primary-timeout"
                  : why === "quota"
                    ? "primary-quota"
                    : why === "refused"
                      ? "primary-refused"
                      : "primary-unavailable",
              model: primaryId,
              cooldownSeconds: Number.isFinite(ms)
                ? Math.round(ms / 1000)
                : null,
              ...(why === "refused"
                ? {
                    refusalHold: Number.isFinite(ms) ? "timed" : "indefinite",
                    consecutiveRefusals: refusalCounts.get(primaryId),
                  }
                : { consecutiveFailures: failures.get(primaryId) }),
              error:
                error instanceof FirstOutputTimeout
                  ? error.message
                  : errorSnippet(error),
            });
          }
        }
      } else {
        reason = cooledReason.get(primaryId) ?? "quota";
        // 每次跳过都留一行：冷却期内的回合一眼能看出主模型没再等。
        log({
          type: "model-fallback",
          event: "skip-primary",
          model: primaryId,
          reason,
          cooldownRemainingSeconds: Number.isFinite(until)
            ? Math.max(0, Math.round((until - now()) / 1000))
            : null,
          ...(until === Number.POSITIVE_INFINITY ? { indefinite: true } : {}),
        });
      }
      /*
       * 走到这里 = 主模型这一轮没能直接答上（冷却跳过或刚失败）：对外发出一次结构化
       * 「在等限额 / 冷却」的 begin，直到候选链落定才闭合（R4-4.1）。拒绝重试（rejected）
       * 不算等待——那次重试紧跟着发生，不把状态视图带进「等待」。
       */
      let quotaWaitOpen = false;
      if (reason !== "rejected") {
        const cooldownUntil = cooldown.get(primaryId);
        const remaining =
          cooldownUntil !== undefined && Number.isFinite(cooldownUntil)
            ? Math.max(0, Math.round((cooldownUntil - now()) / 1000))
            : null;
        announceQuotaWait({
          phase: "begin",
          model: primaryId,
          reason,
          cooldownSeconds: remaining,
          ...(cooldownUntil === Number.POSITIVE_INFINITY
            ? { indefinite: true }
            : {}),
        });
        quotaWaitOpen = true;
      }
      const closeQuotaWait = (
        outcome: "recovered" | "switched" | "exhausted",
      ) => {
        if (!quotaWaitOpen) return;
        quotaWaitOpen = false;
        announceQuotaWait({ phase: "end", model: primaryId, outcome });
      };
      const skipped: { model: string; reason: FallbackSkipReason }[] = [];
      let lastCandidateError: unknown = null;
      for (const id of list) {
        parentSignal?.throwIfAborted();
        if (id === primaryId) continue;
        if (isModelPlanUnavailable(id, now())) {
          skipped.push({ model: id, reason: "plan-unavailable" });
          if (quotaWaitOpen)
            announceQuotaWait({
              phase: "candidate-skip",
              model: primaryId,
              candidate: id,
              reason: "plan-unavailable",
            });
          continue;
        }
        if (coolingDown(id, now())) {
          const skipReason = cooledReason.get(id) ?? "unavailable";
          skipped.push({
            model: id,
            reason: skipReason,
          });
          if (quotaWaitOpen)
            announceQuotaWait({
              phase: "candidate-skip",
              model: primaryId,
              candidate: id,
              reason: skipReason,
            });
          continue;
        }
        const other = deps.build(id) as Model | null;
        const call =
          other && typeof other[property] === "function"
            ? (other[property] as Call).bind(other)
            : null;
        if (!call) continue;
        const adapted = deps.adapt
          ? await deps.adapt(id, options).catch(() => options)
          : options;
        const sent = await prepare(id, adapted);
        parentSignal?.throwIfAborted();
        try {
          const rawFallbackResult =
            deadlineMs > 0
              ? await withFirstOutputDeadline(
                  call,
                  sent,
                  property,
                  deadlineMs,
                  midStreamFailure(id, callVersion),
                  idleMs,
                )
              : await call(sent);
          const result =
            property === "doStream" && !(deadlineMs > 0)
              ? withStreamChunkIdleTimeout(
                  rawFallbackResult,
                  idleMs,
                  parentSignal,
                  midStreamFailure(id, callVersion),
                )
              : rawFallbackResult;
          if (stillCurrent()) failures.delete(id);
          log({
            type: "model-fallback",
            event: "used",
            model: primaryId,
            fallback: id,
            reason,
          });
          announce({ from: primaryId, to: id, reason });
          closeQuotaWait("switched");
          return result;
        } catch (error) {
          if (parentSignal?.aborted) throw redactProviderErrorForContext(error);
          if (!stillCurrent()) throw redactProviderErrorForContext(error);
          lastCandidateError = error;
          // 备用模型的任何错误都不该挡住下一个候选（以前 404「model not found」直接抛出，后面的候选和主模型都没机会，§101）。
          const subError = isSubscriptionError(error);
          if (subError) markModelPlanUnavailable(id, now());
          const why =
            error instanceof FirstOutputTimeout
              ? "unavailable"
              : fallbackReason(error);
          const ms = why
            ? cool(id, why, error, now())
            : subError
              ? PLAN_UNAVAILABLE_TTL_MS
              : BROKEN_CANDIDATE_MS;
          if (!why) {
            failures.set(id, (failures.get(id) ?? 0) + 1);
            cooldown.set(id, now() + ms);
          }
          cooledReason.set(id, why ?? "unavailable");
          skipped.push({
            model: id,
            reason: categorizeCandidateFailure(why, subError),
          });
          log({
            type: "model-fallback",
            event: subError ? "plan-unavailable" : "candidate-failed",
            model: primaryId,
            fallback: id,
            reason: why ?? (subError ? "plan-unavailable" : "broken"),
            cooldownSeconds: Number.isFinite(ms) ? Math.round(ms / 1000) : null,
            error: errorSnippet(error),
          });
        }
      }
      /*
       * 这一次主模型是因为冷却被跳过的（没真的试）。滞回：冷却期内不回头试探主模型——
       * 以前候选全失败时会立刻再打一次主模型，主模型仍被限流就每轮都撞一次，冷却到期前
       * 来回抖动；现在只有冷却确实已经结束（例如候选链耗时跨过了冷却终点）才探测一次。
       * 探测成功清零连续失败；探测失败按同一套退避继续延长冷却。
       */
      if (!firstError) {
        if (coolingDown(primaryId, now())) {
          log({
            type: "model-fallback",
            event: "exhausted",
            model: primaryId,
            cooling: true,
            skipped: skipped.map((row) => ({
              model: row.model,
              reason: row.reason,
            })),
            candidatesConfigured: list.length > 0,
          });
          closeQuotaWait("exhausted");
          throw new FallbackExhaustedError(
            lastCandidateError ??
              new Error(`primary model ${primaryId} is cooling down`),
            primaryId,
            skipped,
            list.length > 0,
          );
        }
        try {
          const probed = await primaryCall(primaryOptions);
          if (stillCurrent()) {
            failures.delete(primaryId);
            refusalCounts.delete(primaryId);
            refusalHolds.delete(primaryId);
          }
          closeQuotaWait("recovered");
          return probed;
        } catch (probeError) {
          if (parentSignal?.aborted)
            throw redactProviderErrorForContext(probeError);
          if (!stillCurrent()) throw redactProviderErrorForContext(probeError);
          const probeWhy =
            probeError instanceof FirstOutputTimeout
              ? ("unavailable" as const)
              : fallbackReason(probeError);
          if (probeWhy && probeWhy !== "rejected") {
            const ms = cool(primaryId, probeWhy, probeError, now());
            log({
              type: "model-fallback",
              event:
                probeError instanceof FirstOutputTimeout
                  ? "primary-timeout"
                  : probeWhy === "quota"
                    ? "primary-quota"
                    : probeWhy === "refused"
                      ? "primary-refused"
                      : "primary-unavailable",
              model: primaryId,
              cooldownSeconds: Number.isFinite(ms)
                ? Math.round(ms / 1000)
                : null,
              ...(probeWhy === "refused"
                ? {
                    refusalHold: Number.isFinite(ms) ? "timed" : "indefinite",
                    consecutiveRefusals: refusalCounts.get(primaryId),
                  }
                : { consecutiveFailures: failures.get(primaryId) }),
              error:
                probeError instanceof FirstOutputTimeout
                  ? probeError.message
                  : errorSnippet(probeError),
            });
          }
          // 探测也失败：主模型与所有候选都不可用，同样按链式兜底耗尽给出原因（R3-2.2）。
          log({
            type: "model-fallback",
            event: "exhausted",
            model: primaryId,
            probe: true,
            skipped: skipped.map((row) => ({
              model: row.model,
              reason: row.reason,
            })),
            candidatesConfigured: list.length > 0,
          });
          closeQuotaWait("exhausted");
          throw new FallbackExhaustedError(
            probeError,
            primaryId,
            skipped,
            list.length > 0,
          );
        }
      }
      // 链式兜底全部失败：把「为什么没有一个 backup 接管」讲清楚（R3-2.2），原因按分类给，
      // cause 与 message 都先剥离密钥再离开本进程（error body / headers 不进模型上下文）。
      log({
        type: "model-fallback",
        event: "exhausted",
        model: primaryId,
        skipped: skipped.map((row) => ({
          model: row.model,
          reason: row.reason,
        })),
        candidatesConfigured: list.length > 0,
      });
      closeQuotaWait("exhausted");
      throw new FallbackExhaustedError(
        firstError,
        primaryId,
        skipped,
        list.length > 0,
      );
    };
  return new Proxy(model as unknown as object, {
    get(object, property) {
      if (
        (property === "doStream" || property === "doGenerate") &&
        typeof target[property] === "function"
      )
        return wrap(property);
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  }) as unknown as T;
}

/**
 * 候选模型，按优先级：
 * 1. 管理员在 设置 → 模型 →「备用模型」里排好的列表（configured，DESIGN.md §61）；
 * 2. 环境变量 CHISABOT_MODEL_FALLBACKS（逗号分隔；off / 0 关闭自动挑选）；
 * 3. 目录里与当前模型同平台前缀的其它模型（最多 3 个；目录明说不能调工具的跳过——备用模型
 *    要接着主模型手里的工具往下跑，QA1102-13）。
 * 当前完整目录会过滤失效的显式候选；目录为空、过期或暂时读不到时保留配置。
 * 旧调用者只提供模型数组时不把它当作完整目录，继续沿用原有显式候选行为。
 */
export type FallbackCatalogEntries = readonly (
  | string
  | { id: string; supportsTools?: boolean }
)[];
export type FallbackCatalog =
  | FallbackCatalogEntries
  | { models: FallbackCatalogEntries; stale?: boolean };

export function fallbackCandidates(
  catalog: () => Promise<FallbackCatalog>,
  env: Record<string, string | undefined> = defaultRuntimeEnvironment(),
  configured: () => Promise<string[]> = async () => [],
): (primary: string) => Promise<string[]> {
  return async (primary) => {
    const admin = (await configured().catch(() => [] as string[])).filter(
      (id) => id && id !== primary,
    );
    const fromEnv = env.CHISABOT_MODEL_FALLBACKS?.trim();
    if (!admin.length && (fromEnv === "off" || fromEnv === "0")) return [];
    const explicit = admin.length
      ? admin
      : fromEnv
        ? fromEnv
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s && s !== primary)
        : undefined;
    const slash = primary.indexOf("/");
    if (!explicit && slash <= 0) return [];
    const snapshot = await catalog().catch(() => [] as FallbackCatalogEntries);
    const listed = "models" in snapshot ? snapshot.models : snapshot;
    const entries = listed
      .map((row) => (typeof row === "string" ? { id: row } : row))
      .filter((row) => !isModelPlanUnavailable(row.id));
    if (explicit) {
      // A successful full directory can rule out retired routes. An unavailable/stale
      // directory (or a legacy caller supplying only ids) cannot veto configured models.
      if (!("models" in snapshot) || snapshot.stale || !entries.length)
        return explicit;
      const available = new Set(
        entries
          .filter((row) => row.supportsTools !== false)
          .map((row) => row.id),
      );
      const candidates = explicit.filter((id) => available.has(id));
      const skipped = explicit.filter((id) => !available.has(id));
      if (skipped.length)
        logger.info(
          JSON.stringify({
            type: "model-fallback",
            event: "unavailable-candidates",
            models: skipped,
          }),
        );
      // Do not substitute a different provider when all explicitly chosen backups are gone.
      return candidates;
    }
    const prefix = primary.slice(0, slash + 1);
    return entries
      .filter(
        (row) =>
          row.id !== primary &&
          row.id.startsWith(prefix) &&
          row.supportsTools !== false,
      )
      .slice(0, 3)
      .map((row) => row.id);
  };
}

/** 对话里那行淡色小字（DESIGN.md §61）：模型 id 只留最后一段（clinepass/cline-free/step-5 → step-5）。 */
export function fallbackNotice(
  use: Pick<FallbackUse, "to" | "reason">,
): string {
  const short = use.to.split("/").filter(Boolean).pop() || use.to;
  return use.reason === "unavailable"
    ? `主模型暂时不可用，已改用 ${short}`
    : use.reason === "rejected"
      ? `请求被主模型拒绝，已改用 ${short}`
      : use.reason === "refused"
        ? `服务商拒绝了这个模型，已改用 ${short}`
        : `主模型额度用完，已改用 ${short}`;
}
