import type { AbstractAgent } from "@ag-ui/client";
import type { Message } from "@ag-ui/core";
import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { isBotDeleted } from "@/lib/agents/deleted-guard";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";
import { tryClient } from "../client";
import {
  applyInboxState,
  clearServerDispatch,
  inboxState,
  markRead,
  type QueuedMessage,
  queuedFor,
  restoreFailedQueue,
  restoreQueue,
  serverDispatchMatches,
  serverDispatchPending,
  subscribeQueued,
  takeQueued,
} from "./thread-inbox";
import { mergeServerMessages, syncQuery, type ThreadSync } from "./thread-sync";
import { ACTIVE_WORKER, type WorkerView, workerKeys } from "./workers";

type RunAgent = (options: { agent: AbstractAgent }) => Promise<unknown>;

/**
 * 机器人聊天页面里收件箱和后台任务的「对账」（DESIGN.md §38）：
 *
 * 1. 排队的消息一出现在对话记录里（服务器推的快照），就从排队里拿掉，挂「已读取」。
 * 2. 整轮成功结束时还有没被读到的（入队和结束撞上了），按普通消息发出去；失败 / 停止时保留排队。
 * 3. 打开对话时把服务器上还在排队的接回来。
 * 4. 服务器自己起的一轮（后台任务把结果交回来、浏览器没在跑）：这个页面不在那一轮的流里，
 *    所以它在跑的时候每 1.2 秒把服务器存的对话记录同步过来，结果和总结就会出现，不用刷新。
 *    同步是增量的（thread-sync.ts）：没变就不传、不比、不 setMessages；变了只传、只比尾部。
 */
export function useThreadInbox(
  threadId: string | null | undefined,
  agent: AbstractAgent,
  runAgent: RunAgent,
  /**
   * 第 4 点（服务器自己起的一轮时每 1.2 秒拉一次存下的对话）要不要做。频道聊天传 false：它有 §64 的
   * `useConversationSync({ liveTail })`，服务器在回答时直接接上实时流，再整段拉一次会和流打架。
   */
  options: {
    pullServerTurns?: boolean;
    /** Whole browser turn, including frontend tools and the gaps between wire runs. */
    turnRunning?: boolean;
    /** Read refs at flush time: a timer can fire before React commits the next render. */
    canFlush?: () => boolean;
  } = {},
) {
  const pullServerTurns = options.pullServerTurns !== false;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const flushRef = useRef<(() => void) | null>(null);
  const queryClient = useQueryClient();
  const visibility = useKeptVisibility();

  useExternalConnection(
    threadId
      ? `${threadId}:${objectConnectionKey(agent)}:${objectConnectionKey(runAgent)}`
      : false,
    (_key, signal) => {
      if (!threadId) return;
      const reconcile = () => {
        const queued = queuedFor(threadId);
        if (queued.length === 0) return;
        let pending: Set<string> | null = null;
        for (const item of queued) {
          if (
            item.status !== "paused" &&
            item.status !== "held" &&
            item.status !== "failed"
          ) {
            if (!pending) pending = new Set();
            pending.add(item.id);
          }
        }
        if (!pending) return;
        const messages = agent.messages;
        for (let i = messages.length - 1; i >= 0 && pending.size > 0; i--) {
          const id = messages[i]?.id;
          if (id !== undefined && pending.delete(id)) {
            markRead(threadId, id);
          }
        }
      };
      let flushing = false;
      let failed = false;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      /** Rows a failed drain gave back; the person's retry turns one back to queued. */
      const retryable = new Set<string>();
      const accepted = (id: string) =>
        (
          agent as { isCommandAccepted?: (id: string) => boolean }
        ).isCommandAccepted?.(id) === true;
      const unadmitted = (items: readonly QueuedMessage[]) => {
        if (items.some((item) => accepted(item.id))) return false;
        const ids = new Set(items.map((item) => item.id));
        const first = agent.messages.findIndex((message) =>
          ids.has(message.id),
        );
        return (
          first >= 0 &&
          !agent.messages
            .slice(first)
            .some(
              (message) =>
                message.role === "assistant" || message.role === "tool",
            )
        );
      };
      const idle = () =>
        !signal.aborted &&
        !agent.isRunning &&
        !optionsRef.current.turnRunning &&
        optionsRef.current.canFlush?.() !== false &&
        !failed;
      const flush = async () => {
        if (!idle() || flushing) return;
        reconcile();
        if (
          !queuedFor(threadId).some(
            (item) => item.status === "queued" && !item.remote,
          )
        )
          return;
        // The server already dispatched a run for this queue (resume_queue / promote_now / drain):
        // attach to that run instead of racing it with a second client-side runAgent.
        if (serverDispatchPending(threadId)) return;
        flushing = true;
        try {
          // Wire finalization is not the end of a frontend turn. Verify the server's relay
          // state too, and reconcile claims whose snapshot has not reached this tab yet.
          const state = await inboxState(threadId);
          if (!state || !idle()) return;
          applyInboxState(threadId, state);
          reconcile();
          if (state.running || state.paused) return;
          if (serverDispatchPending(threadId)) return;
          const left = takeQueued(threadId);
          if (!left.length) return;
          for (const item of left)
            agent.addMessage(
              item.message ??
                ({ id: item.id, role: "user", content: item.text } as Message),
            );
          let threw = false;
          await runAgent({ agent }).catch(() => {
            threw = true;
          });
          if ((threw || failed) && unadmitted(left)) {
            // Never admitted and nothing came back: the send did not happen. Take the copies out of
            // the transcript and give the rows back, files included, for the person to retry.
            const ids = new Set(left.map((item) => item.id));
            agent.setMessages(
              agent.messages.filter((message) => !ids.has(message.id)),
            );
            for (const item of left) retryable.add(item.id);
            restoreFailedQueue(threadId, left);
          }
        } finally {
          flushing = false;
        }
      };
      const scheduleFlush = () => {
        clearTimeout(flushTimer);
        flushTimer = setTimeout(() => void flush(), 250);
      };
      flushRef.current = scheduleFlush;
      let activeRunId: string | null = null;
      const subscription = agent.subscribe({
        onMessagesChanged: () => reconcile(),
        onRunStartedEvent: ({ event }) => {
          failed = false;
          activeRunId = event.runId;
          if (serverDispatchMatches(threadId, event.runId))
            clearServerDispatch(threadId, event.runId);
        },
        onRunErrorEvent: () => {
          failed = true;
        },
        onRunFailed: () => {
          failed = true;
        },
        onRunFinishedEvent: ({ event }) => {
          if (event.outcome?.type === "cancelled") failed = true;
        },
        onRunFinalized: () => {
          if (activeRunId && serverDispatchMatches(threadId, activeRunId))
            clearServerDispatch(threadId, activeRunId);
          activeRunId = null;
          scheduleFlush();
        },
      });
      const unwatch = subscribeQueued(() => {
        const queued = queuedFor(threadId);
        const retried = queued.some(
          (item) => item.status === "queued" && retryable.delete(item.id),
        );
        if (retried) {
          failed = false;
          scheduleFlush();
          return;
        }
        if (queued.some((item) => item.status === "queued" && !item.remote)) {
          // 用户继续队列 / 新排入本地项时，上一轮停止或失败留下的 failed 守卫必须让路。
          failed = false;
          scheduleFlush();
        }
      });
      void restoreQueue(threadId).then((state) => {
        reconcile();
        if (state && !state.running && !state.paused) scheduleFlush();
      });
      return () => {
        clearTimeout(flushTimer);
        if (flushRef.current === scheduleFlush) flushRef.current = null;
        subscription.unsubscribe();
        unwatch();
      };
    },
  );

  // The final wire callback fires before 会话客户端 resolves frontend tool follow-ups.
  // A whole-turn transition to idle must schedule the fallback that callback deferred.
  useExternalConnection(options.turnRunning ? "running" : "idle", (state) => {
    if (state === "idle") flushRef.current?.();
  });

  useExternalConnection(
    threadId && pullServerTurns
      ? `${threadId}:${objectConnectionKey(agent)}:${objectConnectionKey(queryClient)}:${objectConnectionKey(visibility)}`
      : false,
    (_key, signal) => {
      if (!threadId) return;
      let serverRunning = false;
      let busy = false;
      let sync: ThreadSync | null = null;
      const hasAnyMissingId = (needed: Set<string>) => {
        if (needed.size === 0) return false;
        const messages = agent.messages;
        for (let i = messages.length - 1; i >= 0 && needed.size > 0; i--) {
          const id = messages[i]?.id;
          if (id !== undefined) needed.delete(id);
        }
        return needed.size > 0;
      };
      /** 有任务交回来的那条消息（结果，或用户在卡片上停掉后的「已停止」）还没出现在这边。 */
      const resultMissing = () => {
        const workers =
          queryClient.getQueryData<WorkerView[]>(workerKeys.thread(threadId)) ??
          [];
        if (workers.length === 0) return false;
        const now = Date.now();
        const needed = new Set<string>();
        for (const worker of workers) {
          if (
            typeof worker.resultMessageId === "string" &&
            worker.resultMessageId.length > 0 &&
            now - Date.parse(worker.finishedAt ?? worker.createdAt) <
              10 * 60_000
          ) {
            needed.add(worker.resultMessageId);
          }
        }
        return hasAnyMissingId(needed);
      };
      const workersNeedSync = () => {
        const workers =
          queryClient.getQueryData<WorkerView[]>(workerKeys.thread(threadId)) ??
          [];
        if (workers.length === 0) return false;
        const now = Date.now();
        const needed = new Set<string>();
        for (const worker of workers) {
          if (ACTIVE_WORKER.includes(worker.status)) return true;
          if (
            now - Date.parse(worker.finishedAt ?? worker.createdAt) >=
            10 * 60_000
          )
            continue;
          // 停掉的任务：只有用户在卡片上停的才有交回的「已停止」消息（有 resultMessageId），要等它出现。
          if (worker.status === "cancelled") {
            if (worker.resultMessageId) needed.add(worker.resultMessageId);
          } else if (!worker.resultMessageId) {
            return true;
          } else {
            needed.add(worker.resultMessageId);
          }
        }
        return hasAnyMissingId(needed);
      };
      const pull = async () => {
        if (isBotDeleted(agent.agentId)) return;
        try {
          const query = syncQuery(agent.messages, sync);
          const response = await tryClient(
            `/api/conversations/threads/${encodeURIComponent(threadId)}/messages?${query}`,
          );
          if (!response.ok || signal.aborted || agent.isRunning) return;
          const body: unknown = await response.json();
          if (signal.aborted || agent.isRunning) return;
          const merged = mergeServerMessages(agent.messages, sync, body);
          if (!merged) {
            sync = null;
            return;
          }
          if (merged.next) agent.setMessages(merged.next);
          sync =
            merged.version && merged.cursor
              ? {
                  version: merged.version,
                  cursor: merged.cursor,
                  applied: agent.messages.slice(),
                }
              : null;
        } catch {
          // A timed-out or malformed snapshot cannot erase the readable local conversation.
        }
      };
      const isHidden = () =>
        !visibility.get() ||
        (typeof document !== "undefined" && document.hidden === true);
      const tick = async () => {
        if (busy || signal.aborted || agent.isRunning || isHidden()) return;
        if (!serverRunning && !workersNeedSync()) return;
        busy = true;
        try {
          const state = await inboxState(threadId);
          const wasRunning = serverRunning;
          serverRunning = Boolean(state?.running);
          // 交付那一轮很短时可能两次轮询之间就跑完了：交回的消息还没到，也拉一次。
          if (serverRunning || wasRunning || resultMissing()) await pull();
        } catch {
          // Preserve the current transcript and let the next polling opportunity reconcile.
        } finally {
          busy = false;
        }
      };
      let timer: ReturnType<typeof setInterval> | undefined;
      const stopTimer = () => {
        if (timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
      };
      const syncTimer = (kick: boolean) => {
        if (signal.aborted || isHidden()) {
          stopTimer();
          return;
        }
        if (timer === undefined) {
          timer = setInterval(() => void tick(), 1200);
        }
        if (kick) void tick();
      };
      const onVisibility = () => syncTimer(true);
      const offKept = visibility.subscribe(onVisibility);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibility);
      }
      syncTimer(false);
      return () => {
        stopTimer();
        offKept();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibility);
        }
      };
    },
  );
}
