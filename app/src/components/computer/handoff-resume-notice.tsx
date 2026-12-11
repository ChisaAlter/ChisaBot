import {
  IconAlertCircle,
  IconAlertTriangle,
  IconLoader2,
} from "@tabler/icons-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useExternalConnection } from "@/hooks";
import {
  forgetHandoff,
  hasActiveHandoff,
  type PendingHandoff,
  pendingHandoff,
  rememberHandoff,
} from "@/lib/computers/handoff";
import { useComputerControl } from "@/lib/computers/use-control";
import {
  findPendingTool,
  type HandoffAgent,
  resumeHandoffTask,
} from "@/lib/conversations/handoff-resume";

/** SDK reconnect replays human-in-the-loop tools only; ordinary frontend handlers need this action. */
export function HandoffResumeNotice({
  botId,
  agent,
  ready,
  run,
}: {
  botId: string;
  agent: HandoffAgent;
  ready: boolean;
  run: () => Promise<unknown>;
}) {
  const [pending, setPending] = useState<PendingHandoff | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  // CB-103：不再自己每秒 readControl——和右栏、按钮共用同一个带退避的 store（每个 bot 只有一个轮询源）。
  // 聊天被外壳藏着时 store 不轮询（DESIGN.md §98.3），回来时它马上补读一次。
  const { control: state } = useComputerControl(botId, ready);
  const [syncDeps, setSyncDeps] = useState({ botId, agent, ready, state });
  const [syncEpoch, setSyncEpoch] = useState(0);
  if (
    syncDeps.botId !== botId ||
    syncDeps.agent !== agent ||
    syncDeps.ready !== ready ||
    syncDeps.state !== state
  ) {
    setSyncDeps({ botId, agent, ready, state });
    setSyncEpoch(syncEpoch + 1);
  }
  useExternalConnection(ready ? syncEpoch : null, () => {
    let stored = pendingHandoff(botId);
    if (!stored) {
      const request = state?.request;
      if (request?.toolCallId && request.status === "waiting") {
        const candidate = {
          requestId: request.id,
          toolCallId: request.toolCallId,
        };
        if (findPendingTool(agent.messages, candidate)) {
          rememberHandoff(botId, candidate.requestId, candidate.toolCallId);
          stored = candidate;
        }
      }
    }
    // FIX-06：控制权已回到机器人或请求已中断时，清掉本地「请点交还」残留，不假装当前还在等。
    if (
      stored &&
      state &&
      (state.request?.status === "interrupted" ||
        state.request?.status === "completed" ||
        state.request?.status === "cancelled" ||
        state.request?.status === "expired" ||
        (state.holder === "bot" && !state.requested))
    ) {
      forgetHandoff(botId, stored.requestId);
      stored = null;
    }
    if (stored && !findPendingTool(agent.messages, stored)) {
      const toolCallId = stored.toolCallId;
      const answered = agent.messages.some(
        (m) => m.role === "tool" && m.toolCallId === toolCallId,
      );
      if (answered) forgetHandoff(botId, stored.requestId);
      stored = null;
    }
    setPending(
      stored && !hasActiveHandoff(botId, stored.requestId) ? stored : null,
    );
  });

  // 正在继续的任务只在换了机器人 / 对话或卸载时放弃——藏起来不算。
  const [detachDeps, setDetachDeps] = useState({ botId, agent });
  const [detachEpoch, setDetachEpoch] = useState(0);
  if (detachDeps.botId !== botId || detachDeps.agent !== agent) {
    setDetachDeps({ botId, agent });
    setDetachEpoch(detachEpoch + 1);
  }
  useExternalConnection(detachEpoch, () => () => {
    controller.current?.abort("detached");
  });

  const resume = async () => {
    if (!pending || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setProblem(null);
    try {
      await resumeHandoffTask(botId, pending, agent, run, abort.signal);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "任务无法继续。");
    } finally {
      setBusy(false);
      controller.current = null;
    }
  };
  if (!pending && !busy && !problem) return null;
  const isError = Boolean(problem);
  return (
    <div
      className={
        isError
          ? "hr-card mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--sem-danger)_34%,transparent)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-[13px] text-[var(--ink-1)]"
          : "hr-card mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--sem-warn)_34%,transparent)] bg-[var(--sem-warn-soft)] px-3.5 py-2.5 text-[13px] text-[var(--ink-1)]"
      }
      data-surface="bubble"
      data-tone={isError ? "danger" : "warn"}
      role={isError ? "alert" : "status"}
    >
      <div className="flex min-w-0 flex-[1_1_13rem] items-start gap-2">
        {isError ? (
          <IconAlertCircle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-[var(--sem-danger)]"
          />
        ) : busy ? (
          <IconLoader2
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 animate-spin text-[var(--sem-warn)]"
          />
        ) : (
          <IconAlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-[var(--sem-warn)]"
          />
        )}
        <span className="min-w-0 break-words [overflow-wrap:anywhere] leading-5">
          {problem ??
            (busy ? "等待此浏览器切换完成。" : "此会话中浏览器任务已暂停。")}
        </span>
      </div>
      {busy ? (
        <Button
          className="ml-auto shrink-0"
          onClick={() => controller.current?.abort()}
          size="sm"
          type="button"
          variant="outline"
        >
          {"停止等待"}
        </Button>
      ) : (
        <Button
          className="ml-auto shrink-0"
          disabled={!pending || agent.isRunning}
          onClick={() => void resume()}
          size="sm"
          type="button"
          variant="outline"
        >
          {"恢复任务"}
        </Button>
      )}
    </div>
  );
}
