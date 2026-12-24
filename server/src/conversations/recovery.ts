import type { AbstractAgent } from "@ag-ui/client";
import type { CanonicalTargetId } from "../../../shared/agent-core";
import type { AgentCoreStore } from "../agents/core-store";
import type { AuditInitiator } from "../audit";
import { isCoreRoutedAgent } from "../conversation-runtime";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import { isGroupChatProps } from "../memory/tools";
import { executionClass } from "./capacity";
import { ACTIVE_CORE_PIN_STATES } from "./dsh-settlement-kernel";
import { conversationAdmissionClosedAsync } from "./maintenance";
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
}) {
  const { backend } = options;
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
    if (count < RECOVERY_FAILURE_LIMIT) {
      recoveryFailures.set(record.run_id, count);
      return;
    }
    recoveryFailures.delete(record.run_id);
    await options.journal
      ?.status(record.thread_id, record.run_id, "interrupted")
      .catch(() => {});
    const failedPin = await options.coreStore
      ?.getRunBinding(record.run_id)
      .catch(() => null);
    if (failedPin) {
      await options.coreStore
        ?.transitionRunState({
          runId: record.run_id,
          attempt: failedPin.attempt,
          fromStates: ACTIVE_CORE_PIN_STATES,
          nextState: "failed",
        })
        .catch(() => {});
    }
    await options.settleInterrupted?.(record).catch(() => {});
    if (!backend.control.isActive(record.thread_id)) {
      await backend.client
        .releaseOrphanedLock(record.thread_id, record.run_id)
        .catch(() => {});
      await backend.client
        .closeInterruptedRun(record.thread_id, record.run_id)
        .catch(() => {});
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
  for (const record of pending) {
    await start(record, record.initiator, false, "native:dsh");
  }
  if (await conversationAdmissionClosedAsync({ ttlMs: 0 })) return;
  for (const record of await backend.capacity.queued()) {
    if (occupied.has(record.thread_id)) continue;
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
  for (const command of await backend.commands.pending()) {
    if (occupied.has(command.thread_id)) continue;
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
}
