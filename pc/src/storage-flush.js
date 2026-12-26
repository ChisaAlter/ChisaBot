"use strict";
/**
 * 崩溃安全的草稿落盘（桌面端 localStorage flush）。
 *
 * 背景：Chromium 的 localStorage 写入先留在内存里，首次约 5 秒、之后最长约 1 分钟才落盘，
 * 只有干净退出才主动 flush。桌面端崩溃 / 强杀（杀进程、断电、OOM）时，输入框里没发出去的草稿
 * （app 侧 DraftMemory 存在 localStorage）会丢掉最后一次落盘之后的全部输入。
 *
 * 这里在主进程周期性调用 session.flushStorageData()，把崩溃时的最坏丢失窗口压到 flush 间隔内。
 * 只在有配置过的会话分区上 flush；flush 失败（会话已销毁、磁盘错误）记一条诊断，不影响任何功能。
 */

const DEFAULT_FLUSH_INTERVAL_MS = 5000;

function createStorageFlushController({
  session,
  resolvePartitions,
  intervalMs = DEFAULT_FLUSH_INTERVAL_MS,
  diagnosticsLog = null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let timer = null;
  let flushing = false;
  let lastErrorNoteAt = 0;

  function partitions() {
    try {
      const list = resolvePartitions?.() || [];
      return [...new Set(list.filter((part) => typeof part === "string" && part))];
    } catch {
      return [];
    }
  }

  async function flushNow() {
    if (flushing) return { flushed: 0, skipped: true };
    flushing = true;
    let flushed = 0;
    try {
      for (const partition of partitions()) {
        try {
          const ses = session?.fromPartition?.(partition);
          if (typeof ses?.flushStorageData === "function") {
            await ses.flushStorageData();
            flushed += 1;
          }
        } catch (error) {
          // 单个分区失败不拖垮其它分区；错误按 1 分钟节流记一条诊断。
          const nowMs = Date.now();
          if (nowMs - lastErrorNoteAt > 60_000) {
            lastErrorNoteAt = nowMs;
            diagnosticsLog?.record?.({
              category: "system",
              level: "warn",
              event: "storage_flush_failed",
              message: `会话存储落盘失败（${partition}）`,
              detail: { partition, error: String(error?.message || error || "unknown") },
            });
          }
        }
      }
    } finally {
      flushing = false;
    }
    return { flushed };
  }

  function start() {
    if (timer) return;
    timer = setIntervalFn(() => {
      void flushNow();
    }, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    if (!timer) return;
    clearIntervalFn(timer);
    timer = null;
  }

  return {
    start,
    stop,
    flushNow,
    get running() {
      return timer !== null;
    },
  };
}

module.exports = {
  DEFAULT_FLUSH_INTERVAL_MS,
  createStorageFlushController,
};
