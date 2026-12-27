import type { ImPlatform } from "../../../shared/im";
import type { TurnContext } from "../../../shared/turn-context";
import {
  canFlushStreamingPrefix,
  parseSilentControlToken,
} from "../agents/reply-gate";
import { errorText, markdownToPlain, splitText } from "./text";
import type {
  ImAdapter,
  ImDeliveryReceipt,
  ImInbound,
  ImReply,
  ImStreamSession,
} from "./types";

export type ImStreamThrottle = {
  /** 两次流式更新之间的最小间隔（毫秒）。 */
  minIntervalMs: number;
  /** 两次流式更新之间的最小字数增量。 */
  minDeltaChars: number;
};

/** 各流式平台默认节流参数（兼顾流畅度与平台速率限制）。 */
export const IM_STREAM_THROTTLE_DEFAULTS: Readonly<
  Record<ImPlatform, ImStreamThrottle>
> = {
  wecom_bot: { minIntervalMs: 500, minDeltaChars: 16 },
  telegram: { minIntervalMs: 1200, minDeltaChars: 24 },
  discord: { minIntervalMs: 1000, minDeltaChars: 24 },
  slack: { minIntervalMs: 1200, minDeltaChars: 24 },
  feishu: { minIntervalMs: 1200, minDeltaChars: 24 },
  dingtalk: { minIntervalMs: 1500, minDeltaChars: 32 },
  qq_official: { minIntervalMs: 1500, minDeltaChars: 32 },
  onebot: { minIntervalMs: 1500, minDeltaChars: 32 },
  weixin: { minIntervalMs: 1500, minDeltaChars: 32 },
};

export function streamThrottleForPlatform(
  platform: ImPlatform,
  override?: Partial<ImStreamThrottle>,
): ImStreamThrottle {
  const base = IM_STREAM_THROTTLE_DEFAULTS[platform] ?? {
    minIntervalMs: 1000,
    minDeltaChars: 24,
  };
  return {
    minIntervalMs: Math.max(0, override?.minIntervalMs ?? base.minIntervalMs),
    minDeltaChars: Math.max(1, override?.minDeltaChars ?? base.minDeltaChars),
  };
}

/** 与 service.ts 保持一致的 IM 出站格式整理，避免循环导入。 */
function formatStreamText(
  text: string,
  adapter: Pick<ImAdapter, "markdown">,
): string {
  const strippedWebSyntax = text
    .replace(/\r\n/g, "\n")
    .replace(/```(?:doc|draft)[^\n]*\n([\s\S]*?)```/gi, (_, inner: string) =>
      inner.trim(),
    )
    .replace(/⟦chisabot:silent⟧/gi, "")
    .trim();
  return adapter.markdown
    ? strippedWebSyntax
    : markdownToPlain(strippedWebSyntax);
}

/** 增量流式更新时将内容限定在单条消息上限内，超长部分待 finish 时统一按边界拆段补发。 */
function previewWithinMaxChunk(formatted: string, maxChunk: number): string {
  if (formatted.length <= maxChunk) return formatted;
  return splitText(formatted, maxChunk)[0] ?? formatted.slice(0, maxChunk);
}

export type ImStreamFinalizeResult =
  | { delivered: true; receipt?: ImDeliveryReceipt }
  | { delivered: false };

export interface ImStreamCoordinator {
  /** 接收 TurnRunner 推送的累计文本。 */
  onText(cumulativeText: string): void;
  /** 是否已经成功建立流式会话且未降级失败。 */
  isActive(): boolean;
  /** 使用最终裁决后的完整回复结束流式会话；若未激活或失败则返回 delivered: false 以回退到单次 send。 */
  finalize(reply: ImReply): Promise<ImStreamFinalizeResult>;
  /** 中止流式会话并清理定时器。 */
  abort(reason?: string): Promise<void>;
}

export type ImStreamCoordinatorOptions = {
  adapter: ImAdapter;
  inbound: ImInbound;
  turnContext: TurnContext;
  throttle?: Partial<ImStreamThrottle>;
  now?: () => number;
  onWarn?: (message: string) => void;
};

/**
 * 跨平台 IM 流式协调器：
 * - 严格遵守 `canFlushStreamingPrefix` 与静默控制标记门禁，防止群聊静默/空承诺泄漏；
 * - 按平台最小间隔与最小字数增量节流，并串行化所有异步更新；
 * - 任意 `beginStream` / `update` / `finish` 失败都只降级回退到单次 `queueReply`，绝不中断底层回合。
 */
export function createImStreamCoordinator(
  options: ImStreamCoordinatorOptions,
): ImStreamCoordinator {
  const { adapter, inbound, turnContext } = options;
  const throttle = streamThrottleForPlatform(
    adapter.platform,
    options.throttle,
  );
  const now = options.now ?? Date.now;
  const warn = options.onWarn ?? (() => {});

  let session: ImStreamSession | null = null;
  let started = false;
  let failed = false;
  let closed = false;
  let lastSentPreview = "";
  let latestPreview = "";
  let latestRaw = "";
  let formattedRawLength = 0;
  let gatePassed = false;
  let lastFlushAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  /**
   * 只在真要刷出时才整理全文（Markdown→纯文本 / 去围栏是 O(N)）：每 token 都整理会把整条回复
   * 变成 O(N²)（OpenBot #42046 同族，只借思路不复制代码）。返回预览是否有变化。
   */
  const refreshPreview = (): boolean => {
    const raw = latestRaw;
    if (!raw) return false;
    const formatted = formatStreamText(raw, adapter);
    if (!formatted) return false;
    const preview = previewWithinMaxChunk(formatted, adapter.maxChunk);
    formattedRawLength = raw.length;
    if (!preview || preview === latestPreview) return false;
    latestPreview = preview;
    return true;
  };

  const clearPendingTimer = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const enqueue = (task: () => Promise<void>) => {
    chain = chain.then(task, task);
    return chain;
  };

  const markFailed = (stage: string, error: unknown) => {
    if (!failed) {
      failed = true;
      clearPendingTimer();
      warn(
        `流式回复在 ${stage} 阶段降级为最终单次发送：${errorText(error)}`,
      );
    }
  };

  const flushLatest = () => {
    clearPendingTimer();
    if (closed || failed || !adapter.beginStream) return;
    const target = latestPreview;
    if (!target || target === lastSentPreview) return;

    const alreadyStarted = started;
    started = true;
    lastFlushAt = now();

    void enqueue(async () => {
      if (closed || failed) return;
      const textToSend = latestPreview;
      if (!textToSend || textToSend === lastSentPreview) return;
      try {
        if (!session) {
          if (!alreadyStarted && !adapter.beginStream) {
            failed = true;
            return;
          }
          const created = await adapter.beginStream?.(inbound);
          if (!created) {
            failed = true;
            clearPendingTimer();
            return;
          }
          session = created;
          if (closed || failed) {
            await session.abort("closed_during_begin").catch(() => {});
            return;
          }
        }
        await session.update(textToSend);
        lastSentPreview = textToSend;
        lastFlushAt = now();
      } catch (error) {
        markFailed(session ? "update" : "beginStream", error);
        if (session) {
          const activeSession = session;
          session = null;
          await activeSession.abort("update_failed").catch(() => {});
        }
      }
    });
  };

  const scheduleTrailingFlush = (delayMs: number) => {
    if (pendingTimer || closed || failed) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (refreshPreview()) flushLatest();
    }, Math.max(0, delayMs));
  };

  return {
    onText(cumulativeText: string) {
      if (closed || failed || !adapter.beginStream) return;
      // 门控只读有界头部（canFlushStreamingPrefix 内部截断）并在首次放行后锁存，不再对全文反复扫描。
      if (!gatePassed) {
        if (!cumulativeText.trim()) return;
        if (parseSilentControlToken(cumulativeText) !== null) return;
        if (!canFlushStreamingPrefix(cumulativeText, turnContext, false)) return;
        gatePassed = true;
      }
      latestRaw = cumulativeText;

      if (!started) {
        if (!refreshPreview()) return;
        flushLatest();
        return;
      }

      const elapsed = now() - lastFlushAt;
      const deltaChars = cumulativeText.length - formattedRawLength;
      if (
        elapsed >= throttle.minIntervalMs &&
        deltaChars >= throttle.minDeltaChars
      ) {
        if (refreshPreview()) flushLatest();
      } else {
        scheduleTrailingFlush(Math.max(0, throttle.minIntervalMs - elapsed));
      }
    },

    isActive() {
      return started && !failed && !closed;
    },

    async finalize(reply: ImReply): Promise<ImStreamFinalizeResult> {
      clearPendingTimer();
      await chain;
      if (closed || failed || !session) {
        closed = true;
        return { delivered: false };
      }
      closed = true;
      const activeSession = session;
      session = null;
      try {
        const receipt = await activeSession.finish(reply);
        return { delivered: true, receipt };
      } catch (error) {
        markFailed("finish", error);
        await activeSession.abort("finish_failed").catch(() => {});
        return { delivered: false };
      }
    },

    async abort(reason?: string): Promise<void> {
      clearPendingTimer();
      closed = true;
      await chain;
      if (session) {
        const activeSession = session;
        session = null;
        await activeSession.abort(reason).catch(() => {});
      }
    },
  };
}
