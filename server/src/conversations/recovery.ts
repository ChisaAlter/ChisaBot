import type { AbstractAgent } from "@ag-ui/client";
import type { CanonicalTargetId } from "../../../shared/agent-core";
import type { AgentCoreStore } from "../agents/core-store";
import type { AuditInitiator } from "../audit";
import { isCoreRoutedAgent } from "../conversation-runtime";
import { reasonWithoutStatement } from "../db/query-failure";
import { mapWithConcurrency } from "../lib/concurrency";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import { isGroupChatProps } from "../memory/tools";
import { executionClass } from "./capacity";
import { ACTIVE_CORE_PIN_STATES } from "./dsh-settlement-kernel";
import { conversationAdmissionClosedAsync } from "./maintenance";
import {
  createRecoveryPersistenceRetry,
  type RecoveryPersistenceRetry,
} from "./recovery-persistence-retry";
import type { DshRunJournal } from "./run-journal";

/**
 * 恢复接管连续失败的计数（进程态，重启后从零再来）。
 * 连接不上执行内核的回合每轮 sweep 都会重试；没有上限的话 pending 行会
 * 永远占着观察位、把部署排空卡死。
 */
const recoveryFailures = new Map<string, number>();

/** 15s 一轮的 sweep 连续失败约 5 分钟后按 interrupted 收尾。 */
const RECOVERY_FAILURE_LIMIT = 20;

export type PendingRunRecord = {
  thread_id: string;
  run_id: string;
  owner_user_id: string;
  bot_id: string;
  input: import("@ag-ui/client").RunAgentInput;
};

/** Recover execution owners first; queued sends may only start after their predecessors settle. */
export async function recoverConversations(options: {
  backend: LocalConversationBackend;
  journal?: DshRunJournal;
  /** 按 runId 固定的核心绑定存储；恢复阶段优先遵循入队时的固定核心，不受全局配置变更影响。 */
  coreStore?: Pick<AgentCoreStore, "getRunBinding" | "transitionRunState">;
  /** run 被按 interrupted 收尾时，把还在 dispatching 的操作落 outcome_unknown。 */
  settleInterrupted?: (record: PendingRunRecord) => Promise<void>;
  buildAgentFor(input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    /** 恢复群聊回合时保持私密记忆隔离。 */
    isGroupChat?: boolean;
    /** 固定执行核心恢复提示（可选）。 */
    runId?: string;
    threadId?: string;
    pinnedTarget?: CanonicalTargetId;
  }): Promise<AbstractAgent>;
  /** 测试注入：收尾保存动作的退避重试器；默认进程内建一个。 */
  persistenceRetry?: RecoveryPersistenceRetry;
  /** 测试注入：连续恢复失败多少次后按 interrupted 收尾；默认 20（15s sweep × 20 ≈ 5 分钟）。 */
  recoveryFailureLimit?: number;
}) {
  const { backend } = options;
  // 恢复收尾保存（settle 消息 / 关对话快照 / 释放孤立锁 / journal 落库）失败必须重试到
  // 保存成功为止（OpenBot #41967 同类），否则侧线程永远停在「Thinking」。
  const persistenceRetry =
    options.persistenceRetry ?? createRecoveryPersistenceRetry();
  const recoveryFailureLimit =
    options.recoveryFailureLimit ?? RECOVERY_FAILURE_LIMIT;
  if (options.journal) {
    await options.journal
      .reconcileCorruptedCompletedRuns()
      .catch((error) => {
        logger.warn(
          JSON.stringify({
            type: "dsh-corrupted-runs-reconcile-failed",
            reason: reasonWithoutStatement(error),
          }),
        );
      });
    await options.journal.reconcileSettled().catch((error) => {
      logger.warn(
        JSON.stringify({
          type: "dsh-settled-runs-reconcile-failed",
          reason: reasonWithoutStatement(error),
        }),
      );
    });
  }
  await backend.commands.reconcile();
  const pending = options.journal ? await options.journal.pending() : [];
  const occupied = new Set(pending.map((record) => record.thread_id));
  const pendingIds = new Set(pending.map((record) => record.run_id));
  for (const runId of recoveryFailures.keys())
    if (!pendingIds.has(runId)) recoveryFailures.delete(runId);
  const fail = async (
    record: PendingRunRecord,
    type: string,
    error: unknown,
  ) => {
    logger.warn(
      JSON.stringify({
        type,
        runId: record.run_id,
        reason: reasonWithoutStatement(error),
      }),
    );
    const count = (recoveryFailures.get(record.run_id) ?? 0) + 1;
    if (count < recoveryFailureLimit) {
      recoveryFailures.set(record.run_id, count);
      return;
    }
    recoveryFailures.delete(record.run_id);
    // 收尾保存链路不再「失败即吞掉」：每一步失败都排进 2s 起步、双倍退避到 60s 的
    // 后台重试直到落库成功（OpenBot #41967）。首次失败不阻塞 sweep——重试在后台进行。
    await persistenceRetry.persistUntilSaved({
      key: `journal-interrupted:${record.run_id}`,
      action: "journal-interrupted",
      runId: record.run_id,
      run: async () => {
        await options.journal?.status(
          record.thread_id,
          record.run_id,
          "interrupted",
        );
      },
    });
    const failedPin = await options.coreStore
      ?.getRunBinding(record.run_id)
      .catch(() => null);
    if (failedPin) {
      await persistenceRetry.persistUntilSaved({
        key: `core-pin-failed:${record.run_id}`,
        action: "core-pin-failed",
        runId: record.run_id,
        run: async () => {
          await options.coreStore?.transitionRunState({
            runId: record.run_id,
            attempt: failedPin.attempt,
            fromStates: ACTIVE_CORE_PIN_STATES,
            nextState: "failed",
          });
        },
      });
    }
    if (options.settleInterrupted) {
      const settle = options.settleInterrupted;
      await persistenceRetry.persistUntilSaved({
        key: `settle-interrupted:${record.run_id}`,
        action: "settle-interrupted",
        runId: record.run_id,
        run: () => settle(record),
      });
    }
    if (!backend.control.isActive(record.thread_id)) {
      await persistenceRetry.persistUntilSaved({
        key: `release-orphaned-lock:${record.run_id}`,
        action: "release-orphaned-lock",
        runId: record.run_id,
        run: () =>
          backend.client.releaseOrphanedLock(record.thread_id, record.run_id),
      });
      await persistenceRetry.persistUntilSaved({
        key: `close-interrupted-run:${record.run_id}`,
        action: "close-interrupted-run",
        runId: record.run_id,
        run: () =>
          backend.client.closeInterruptedRun(record.thread_id, record.run_id),
      });
    }
  };
  const start = async (
    record: PendingRunRecord,
    initiator: AuditInitiator,
    chatSurface = false,
    fallbackPinnedTarget?: CanonicalTargetId,
  ) => {
    if (backend.control.isActive(record.thread_id)) return;
    const hasUserInput =
      Array.isArray(record.input?.messages) &&
      record.input.messages.some(
        (message) => message && message.role === "user",
      );
    if (!hasUserInput) {
      await backend.commands
        .status(record.thread_id, record.run_id, "failed")
        .catch(() => {});
      return;
    }
    try {
      const pinned = await options.coreStore
        ?.getRunBinding(record.run_id)
        .catch(() => null);
      const effectivePinnedTarget =
        pinned?.canonicalTarget ?? fallbackPinnedTarget;
      const agent = await options.buildAgentFor({
        ownerUserId: record.owner_user_id,
        agentId: record.bot_id,
        initiator,
        runId: record.run_id,
        threadId: record.thread_id,
        ...(effectivePinnedTarget
          ? { pinnedTarget: effectivePinnedTarget }
          : {}),
        ...(isGroupChatProps(record.input?.forwardedProps)
          ? { isGroupChat: true }
          : {}),
      });
      if (chatSurface && isCoreRoutedAgent(agent)) {
        agent.enableChatSurfaceTools();
      }
      backend.runner
        .run({
          threadId: record.thread_id,
          agent,
          input: record.input,
          recover: true,
          join: false,
          execution: executionClass(initiator),
        })
        .subscribe({
          error: (error) =>
            void fail(record, "conversation-recovery-failed", error),
        });
    } catch (error) {
      await fail(record, "conversation-recovery-pending", error);
    }
  };
  await mapWithConcurrency(
    recentThreadGroups(pending),
    RECOVERY_CONCURRENCY,
    async (group) => {
      for (const record of group) {
        await start(record, record.initiator, false, "native:dsh");
      }
    },
  );
  if (await conversationAdmissionClosedAsync({ ttlMs: 0 })) return;
  const queued = (await backend.capacity.queued()).filter(
    (record) => !occupied.has(record.thread_id),
  );
  await mapWithConcurrency(
    recentThreadGroups(queued),
    RECOVERY_CONCURRENCY,
    async (group) => {
      for (const record of group) {
        const saved = record.execution;
        try {
          const pinned = await options.coreStore
            ?.getRunBinding(record.run_id)
            .catch(() => null);
          const agent = await options.buildAgentFor({
            ownerUserId: record.owner_user_id,
            agentId: record.bot_id,
            initiator: saved.initiator,
            runId: record.run_id,
            threadId: record.thread_id,
            ...(pinned ? { pinnedTarget: pinned.canonicalTarget } : {}),
            ...(isGroupChatProps(saved.input?.forwardedProps)
              ? { isGroupChat: true }
              : {}),
          });
          if (saved.initiator.kind === "person" && isCoreRoutedAgent(agent)) {
            agent.enableChatSurfaceTools();
          }
          backend.runner
            .run({
              threadId: record.thread_id,
              agent,
              input: saved.input,
              execution: saved,
              persistedInputMessages: saved.persistedInputMessages,
              continuationRunId: saved.continuationRunId,
              join: false,
            })
            .subscribe({
              error: (error) =>
                logger.warn(
                  JSON.stringify({
                    type: "capacity-recovery-pending",
                    runId: record.run_id,
                    reason: reasonWithoutStatement(error),
                  }),
                ),
            });
        } catch (error) {
          logger.warn(
            JSON.stringify({
              type: "capacity-recovery-pending",
              runId: record.run_id,
              reason: reasonWithoutStatement(error),
            }),
          );
        }
      }
    },
  );
  const commands = (await backend.commands.pending()).filter(
    (command) => !occupied.has(command.thread_id),
  );
  await mapWithConcurrency(
    recentThreadGroups(commands),
    RECOVERY_CONCURRENCY,
    async (group) => {
      for (const command of group) {
        const hasUserInput =
          Array.isArray(command.input?.messages) &&
          command.input.messages.some(
            (message) => message && message.role === "user",
          );
        if (!hasUserInput) {
          await backend.commands
            .status(command.thread_id, command.run_id, "failed")
            .catch(() => {});
          continue;
        }
        await start(command, { kind: "person" }, true);
      }
    },
  );
}

/**
 * Startup recovery must show the freshest room first: the SQL sources return oldest-first, so
 * reverse them, keep one thread's records in order, and let the caller run groups with bounded
 * concurrency — a backlog of N interrupted turns no longer costs N serial agent builds before the
 * user's most recent conversation recovers.
 */
const RECOVERY_CONCURRENCY = 4;

function recentThreadGroups<T extends { thread_id: string }>(
  records: readonly T[],
): T[][] {
  const byThread = new Map<string, T[]>();
  for (const record of [...records].reverse()) {
    const group = byThread.get(record.thread_id);
    if (group) group.push(record);
    else byThread.set(record.thread_id, [record]);
  }
  return [...byThread.values()];
}
