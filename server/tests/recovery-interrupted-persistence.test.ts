import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { RunAgentInput } from "@ag-ui/client";
import { recoverConversations } from "../src/conversations/recovery";
import { createRecoveryPersistenceRetry } from "../src/conversations/recovery-persistence-retry";
import type { LocalConversationBackend } from "../src/local-conversations";

/**
 * R4-2.3（OpenBot #41967 同类）行为回归：provider 中途退出的 run 被按 interrupted
 * 收尾时，settle 消息 / 关对话 / 释放孤立锁 / journal 落库这些保存动作失败不能吞掉——
 * 必须按 2s 起步、双倍退避到 60s 的后台重试直到保存成功，否则侧线程永远停在「Thinking」。
 *
 * 这里用轻量 mock backend 驱动 fail() 收尾路径（recoveryFailureLimit 注入为 1，
 * 第一轮 sweep 失败即触发收尾），验证每个保存动作的失败都进入了重试器并最终落库。
 */

function makeInput(threadId: string, runId: string): RunAgentInput {
  return {
    threadId,
    runId,
    state: {},
    messages: [{ id: `m-${randomUUID()}`, role: "user", content: "继续" }],
    tools: [],
    context: [],
    forwardedProps: {},
  } as RunAgentInput;
}

function makeBackend(overrides: {
  releaseOrphanedLock?: (threadId: string, runId: string) => Promise<unknown>;
  closeInterruptedRun?: (threadId: string, runId: string) => Promise<unknown>;
}) {
  const calls = { releaseOrphanedLock: 0, closeInterruptedRun: 0 };
  const backend = {
    commands: {
      reconcile: async () => {},
      pending: async () => [],
      status: async () => {},
    },
    capacity: {
      queued: async () => [],
    },
    control: {
      isActive: () => false,
    },
    client: {
      releaseOrphanedLock: async (threadId: string, runId: string) => {
        calls.releaseOrphanedLock += 1;
        return overrides.releaseOrphanedLock?.(threadId, runId);
      },
      closeInterruptedRun: async (threadId: string, runId: string) => {
        calls.closeInterruptedRun += 1;
        return overrides.closeInterruptedRun?.(threadId, runId);
      },
    },
    runner: {
      run: () => {
        throw new Error("not used in this test");
      },
    },
  } as unknown as LocalConversationBackend;
  return { backend, calls };
}

describe("recovery interrupted-run persistence retry (R4-2.3)", () => {
  test("settle / closeInterruptedRun / releaseOrphanedLock / journal writes retry until saved instead of being swallowed", async () => {
    const threadId = `th-persist-${randomUUID()}`;
    const runId = `run-persist-${randomUUID()}`;

    // journal.status 前 2 次失败第 3 次成功；closeInterruptedRun 前 1 次失败第 2 次成功；settle 前 1 次失败。
    const attempts = {
      journal: 0,
      close: 0,
      release: 0,
      settle: 0,
    };
    const journal = {
      reconcileCorruptedCompletedRuns: async () => {},
      reconcileSettled: async () => {},
      pending: async () => [
        {
          thread_id: threadId,
          run_id: runId,
          owner_user_id: "user-1",
          bot_id: "bot-1",
          input: makeInput(threadId, runId),
          initiator: { kind: "person" },
        },
      ],
      status: async () => {
        attempts.journal += 1;
        if (attempts.journal <= 2) throw new Error("database is locked");
      },
    };

    const { backend, calls } = makeBackend({
      closeInterruptedRun: async () => {
        attempts.close += 1;
        if (attempts.close <= 1) throw new Error("deadlock detected");
        return true;
      },
      releaseOrphanedLock: async () => {
        attempts.release += 1;
        return { released: true };
      },
    });

    // 假时钟收集重试，稍后手动推进
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const persistenceRetry = createRecoveryPersistenceRetry({
      schedule: (fn, delayMs) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });

    const settleInterrupted = async () => {
      attempts.settle += 1;
      if (attempts.settle <= 1) throw new Error("connection reset");
    };

    // buildAgentFor 抛错 → start() 走 fail()；recoveryFailureLimit=1 直接触发收尾。
    const runRecovery = () =>
      recoverConversations({
        backend,
        journal: journal as never,
        persistenceRetry,
        recoveryFailureLimit: 1,
        settleInterrupted,
        buildAgentFor: async () => {
          throw new Error("execution core unreachable");
        },
      });

    await runRecovery();

    // 首轮：每个动作都试过至少一次；失败的已排进重试队列。
    expect(attempts.journal).toBe(1);
    expect(attempts.close).toBe(1);
    expect(attempts.release).toBe(1);
    expect(attempts.settle).toBe(1);
    expect(persistenceRetry.pendingCount()).toBeGreaterThan(0);
    // 首次重试 delay 必须是 2s 起步
    expect(scheduled.every((s) => s.delayMs === 2_000)).toBe(true);

    // 手动推进所有排队的重试，直到队列清空（每轮重试失败会再排，最多几十轮内收敛）。
    let rounds = 0;
    while (scheduled.length > 0 && rounds < 100) {
      rounds += 1;
      const batch = scheduled.splice(0, scheduled.length);
      for (const item of batch) item.fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(rounds).toBeLessThan(100);

    // 最终全部保存成功：journal 试了 3 次（2 败 1 成），close 试了 2 次（1 败 1 成），
    // settle 试了 2 次（1 败 1 成），release 1 次成功。
    expect(attempts.journal).toBe(3);
    expect(attempts.close).toBe(2);
    expect(attempts.settle).toBe(2);
    expect(attempts.release).toBe(1);
    expect(calls.closeInterruptedRun).toBe(2);
    expect(persistenceRetry.pendingCount()).toBe(0);
  });

  test("first-attempt success persists zero retry-queue noise (common path stays synchronous)", async () => {
    const threadId = `th-clean-${randomUUID()}`;
    const runId = `run-clean-${randomUUID()}`;
    const attempts = { journal: 0, close: 0, release: 0 };
    const journal = {
      reconcileCorruptedCompletedRuns: async () => {},
      reconcileSettled: async () => {},
      pending: async () => [
        {
          thread_id: threadId,
          run_id: runId,
          owner_user_id: "user-1",
          bot_id: "bot-1",
          input: makeInput(threadId, runId),
          initiator: { kind: "person" },
        },
      ],
      status: async () => {
        attempts.journal += 1;
      },
    };
    const { backend } = makeBackend({
      closeInterruptedRun: async () => {
        attempts.close += 1;
        return true;
      },
      releaseOrphanedLock: async () => {
        attempts.release += 1;
        return { released: true };
      },
    });
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const persistenceRetry = createRecoveryPersistenceRetry({
      schedule: (fn, delayMs) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });

    await recoverConversations({
      backend,
      journal: journal as never,
      persistenceRetry,
      recoveryFailureLimit: 1,
      settleInterrupted: async () => {},
      buildAgentFor: async () => {
        throw new Error("execution core unreachable");
      },
    });

    expect(attempts.journal).toBe(1);
    expect(attempts.close).toBe(1);
    expect(attempts.release).toBe(1);
    // 全部一次成功：零重试排队、零延迟
    expect(scheduled).toHaveLength(0);
    expect(persistenceRetry.pendingCount()).toBe(0);
  });
});
