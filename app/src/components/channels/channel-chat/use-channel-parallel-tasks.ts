import { useCallback, useMemo } from "react";
import { toast } from "@/components/ui/toast";
import { useFallbackTurns } from "@/lib/conversations/turn-compaction";
import {
  ACTIVE_WORKER,
  useThreadWorkers,
  useWorkerAction,
} from "@/lib/conversations/workers";
import { t } from "@/lib/i18n";
import type { ParallelTaskSummary } from "../../../../../shared/interaction-protocol";

type UseChannelParallelTasksParams = {
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
};

export function useChannelParallelTasks(params: UseChannelParallelTasksParams) {
  const { channel } = params;

  // 主模型额度用完、这一轮换了备用模型：那一轮末尾一行淡色小字（DESIGN.md §61）。
  const fallbackTurns = useFallbackTurns(channel.threadId);

  // 并行后台任务摘要（供输入框上方轻量 ParallelTaskStrip 展示）与直插分诊状态。
  const threadWorkers = useThreadWorkers(channel.threadId);
  const workerAction = useWorkerAction(channel.threadId);
  const parallelTasks = useMemo<ParallelTaskSummary[]>(() => {
    const workers = threadWorkers.data ?? [];
    return workers
      .filter((worker) => ACTIVE_WORKER.includes(worker.status))
      .map((worker) => {
        return {
          id: worker.id,
          title: worker.title,
          status: worker.status,
          step: worker.step,
          ...(worker.originKind ? { originKind: worker.originKind } : {}),
          demotedFromRunId: worker.demotedFromRunId ?? null,
          demotedFromMessageId: worker.demotedFromMessageId ?? null,
          originMessageId:
            worker.demotedFromMessageId ?? worker.originMessageId ?? null,
          originMessageExcerpt: worker.originMessageExcerpt ?? null,
          resultMessageId: worker.resultMessageId,
          startedAt: worker.startedAt,
          finishedAt: worker.finishedAt,
          canStop: true,
        };
      });
  }, [threadWorkers.data]);
  const handleStopParallelTask = useCallback(
    async (taskId: string) => {
      try {
        await workerAction(taskId, "cancel");
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : t("channelChat.stopBackgroundFailed"),
        );
      }
    },
    [workerAction],
  );

  return {
    fallbackTurns,
    handleStopParallelTask,
    parallelTasks,
    threadWorkers,
  };
}
