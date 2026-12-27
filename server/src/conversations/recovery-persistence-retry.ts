/**
 * 恢复收尾动作的持久化重试（借鉴 OpenBot `#41967` 的思路，只借思路不借代码）。
 *
 * provider 中途退出、run 被按 interrupted 收尾时，收尾保存动作——settle 消息、
 * 关闭对话快照、释放孤立锁、journal 状态落库——可能因为数据库锁、连接抖动而失败。
 * 失败若只吞掉（`.catch(() => {})`），侧线程会永远停在「Thinking」、对话行永远
 * 不结。OpenBot 的修法是重试到保存成功为止：2 秒起步、双倍退避、封顶 60 秒。
 *
 * 这里的实现是一个进程态后台重试调度器：
 * - 每个动作（按 key 去重）失败后排队重试，不占 sweep 主循环；
 * - 退避序列 2s → 4s → 8s → … → 60s 封顶，直到成功或进程退出；
 * - 成功/失败的每一步都写结构化日志，恢复链路没有「失败即永久卡住」的环节。
 *
 * 动作必须幂等：重试意味着同一动作可能在上一次其实已部分生效后再跑一遍。
 * 恢复收尾写库（settleInterruptedRun / closeInterruptedRun / releaseOrphanedLock /
 * journal.status）本身都是幂等或无害重复的。
 */

import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import { unrefTimer } from "../lib/runtime-helpers";

/** 首次重试等待 2 秒。 */
export const RECOVERY_RETRY_INITIAL_MS = 2_000;

/** 退避封顶 60 秒。 */
export const RECOVERY_RETRY_MAX_MS = 60_000;

export type RecoveryPersistenceRetry = {
  /**
   * 跑一次收尾保存动作；失败则按 2s 起步双倍退避到 60s 在后台重试直到成功。
   * 返回的 Promise 在首次尝试结束时即兑现（不等待后台重试），调用方不阻塞。
   */
  persistUntilSaved(input: {
    /** 去重键：同一 key 的重试已在排队时不重复排。通常是 `动作名:runId`。 */
    key: string;
    /** 日志里的动作名。 */
    action: string;
    /** 日志里关联的 run。 */
    runId?: string;
    run: () => Promise<unknown>;
  }): Promise<void>;
  /** 测试用：当前还在重试队列里的 key 数。 */
  pendingCount(): number;
};

type PendingEntry = {
  action: string;
  runId?: string;
  run: () => Promise<unknown>;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export function createRecoveryPersistenceRetry(options?: {
  /** 测试可注入假时钟。默认真实 setTimeout。 */
  schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  initialMs?: number;
  maxMs?: number;
}): RecoveryPersistenceRetry {
  const initialMs = options?.initialMs ?? RECOVERY_RETRY_INITIAL_MS;
  const maxMs = options?.maxMs ?? RECOVERY_RETRY_MAX_MS;
  const schedule =
    options?.schedule ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      unrefTimer(timer);
      return timer;
    });
  const pending = new Map<string, PendingEntry>();

  const backoffMs = (attempt: number) =>
    Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt - 1));

  const execute = (key: string, entry: PendingEntry): Promise<void> => {
    return entry
      .run()
      .then(() => {
        pending.delete(key);
        if (entry.attempt > 0) {
          logger.info(
            JSON.stringify({
              type: "recovery-persistence-saved",
              action: entry.action,
              runId: entry.runId ?? null,
              attempts: entry.attempt + 1,
            }),
          );
        }
      })
      .catch((error) => {
        entry.attempt += 1;
        const delayMs = backoffMs(entry.attempt);
        logger.warn(
          JSON.stringify({
            type: "recovery-persistence-retry",
            action: entry.action,
            runId: entry.runId ?? null,
            attempt: entry.attempt,
            retryInMs: delayMs,
            reason: reasonWithoutStatement(error),
          }),
        );
        entry.timer = schedule(() => {
          entry.timer = undefined;
          void execute(key, entry);
        }, delayMs);
      });
  };

  return {
    persistUntilSaved(input) {
      const existing = pending.get(input.key);
      if (existing) {
        // 同一动作已在重试队列里：最新一次调用复用排队中的重试，不重复排。
        return Promise.resolve();
      }
      const entry: PendingEntry = {
        action: input.action,
        runId: input.runId,
        run: input.run,
        attempt: 0,
      };
      // 首次尝试不排队：先同步跑一次，失败才入队，这样常见路径（一次成功）零延迟零日志噪音。
      return input.run().then(() => undefined).catch((error) => {
        pending.set(input.key, entry);
        entry.attempt = 1;
        const delayMs = backoffMs(entry.attempt);
        logger.warn(
          JSON.stringify({
            type: "recovery-persistence-retry",
            action: input.action,
            runId: input.runId ?? null,
            attempt: entry.attempt,
            retryInMs: delayMs,
            reason: reasonWithoutStatement(error),
          }),
        );
        entry.timer = schedule(() => {
          entry.timer = undefined;
          void execute(input.key, entry);
        }, delayMs);
      });
    },
    pendingCount() {
      return pending.size;
    },
  };
}
