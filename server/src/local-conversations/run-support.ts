import {
  type AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
} from "@ag-ui/client";
import { Observable, type ReplaySubject, type Subject } from "rxjs";
import { filter } from "rxjs/operators";
import type { ActiveToolSummary } from "../../../shared/interaction-protocol";
import type { DemotionMode } from "../conversations/mid-turn-control";
import { type TranscriptInjection, textOfMessage } from "../thread-inbox";

/** A wire run can end while its frontend tools are still executing in the browser. */
export function pendingFrontendCalls(
  messages: readonly Message[],
  tools: readonly { name: string }[],
): string[] {
  const frontend = new Set(tools.map((tool) => tool.name));
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "tool" ? [message.toolCallId] : [],
    ),
  );
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.toolCalls ?? [])
          .filter(
            (call) =>
              frontend.has(call.function.name) && !answered.has(call.id),
          )
          .map((call) => call.id)
      : [],
  );
}

export type FrontendRelay = {
  runId: string;
  inboxRunIds: string[];
  callIds: string[];
  startedAtMs: number;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  currentTaskGoal: string;
  timer: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
};
export type DemoteTarget = {
  workerId: string;
  replacedByMessageId: string;
  mode: DemotionMode;
  nextRunId?: string;
  commandId?: string;
  title?: string;
  rationaleZh?: string;
  deferredToSafeBoundary?: boolean;
};
export type PendingQueuedDrain = {
  itemId: string;
  nextRunId: string;
  commandId: string;
  message: Message;
};
export type LiveEvent = {
  sequence: bigint | null;
  liveOrder?: number;
  event: BaseEvent;
};
export type ActiveRun = {
  runId: string;
  epoch: number;
  agent: AbstractAgent;
  stream: ReplaySubject<BaseEvent>;
  live: Subject<LiveEvent>;
  stopped: boolean;
  settled: boolean;
  startedAtMs: number;
  attemptStartedAtMs: number;
  lastEventAtMs: number;
  hasEmittedFirstChunkInAttempt: boolean;
  visiblePartialText: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  currentTaskGoal: string;
  recentTools: ActiveToolSummary[];
  demoteTarget?: DemoteTarget;
  pendingQueuedDrain?: PendingQueuedDrain;
  liveOrder: number;
  flushedLiveOrderHighWater: number;
  dbSeqToLiveOrder: Map<bigint, number>;
  flushDurable: () => Promise<void>;
  freezeStopped?: () => void;
  done: Promise<void>;
  inputReady: Promise<void>;
  markInputReady: () => void;
  /** 用户按停止时 abort：工具（web_search 等）通过 currentToolAbort 收到（FIX-04）。 */
  abort: AbortController;
  /** 当前分段（segment）的取消控制器：用户中途发来「打断/换方向」指令时只中断当前段，接着开下一段处理新指令。 */
  segmentAbort?: AbortController;
  segmentInterrupted?: boolean;
  /** 这一轮里读进来的插话（排队消息 / 后台任务结果），存档和推给界面前织进消息列表。 */
  injections: TranscriptInjection[];
  /** 已通过 POST /inbox 正式落库的直插用户消息（含自动派生并行任务），snapshot 必须保留但不强塞进主模型输入。 */
  persistedTranscriptMessages: Message[];
  /** 直接经 steerActive 推入 DSH 的后台交付消息回流通知，确保交付归属账本及时登记。 */
  onDeliveryInjected?: (message: Message) => void;
  /** Inbox claims belong to the logical turn, including earlier frontend handoffs. */
  inboxRunIds: string[];
  inputMessageIds: Set<string>;
};

export const DELTA_FLUSH_MS = 50;

export function deltaCoalesceKey(event: BaseEvent): string | null {
  if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
    return `text:${(event as BaseEvent & { messageId?: string }).messageId ?? ""}`;
  }
  if (event.type === EventType.REASONING_MESSAGE_CONTENT) {
    return `reasoning:${(event as BaseEvent & { messageId?: string }).messageId ?? ""}`;
  }
  if (event.type === EventType.TOOL_CALL_ARGS) {
    return `tool:${(event as BaseEvent & { toolCallId?: string }).toolCallId ?? ""}`;
  }
  return null;
}

/** 一次运行最多接着跑几段（每段 = 一次完整的模型循环；段与段之间读进新排队的消息）。 */

/** The failures @ag-ui/client itself swallows without logging (cancellation shapes). */
export function quietAgUiFailure(error: Error): boolean {
  return (
    error.name === "AbortError" ||
    error.message === "Fetch is aborted" ||
    error.message === "signal is aborted without reason" ||
    error.message === "component unmounted" ||
    String(error) === "component unmounted"
  );
}
export const MAX_SEGMENTS = 12;

/** Events remain durable individually (50ms delta flush); the full transcript is checkpointed every 1s to cut PG WAL write amplification. */
export const SNAPSHOT_CHECKPOINT_MS = 1_000;

export function cloneCapturedMessage(message: Readonly<Message>): Message {
  return "toolCalls" in message && Array.isArray(message.toolCalls)
    ? ({
        ...message,
        toolCalls: message.toolCalls.map((call) => ({
          ...call,
          function: { ...call.function },
        })),
      } as Message)
    : ({ ...message } as Message);
}

export type CapturedEventHint = {
  type: string;
  messageId?: string;
  toolCallId?: string;
};

/**
 * 流式消息增量快照器：
 * - 严禁将拷贝推迟到 flushCheckpoint（会破坏 Stop 冻结边界与 watermark 覆盖不变量）；
 * - 末尾活跃消息流式增长时复用前 M-1 条已定型历史消息引用（O(M)→O(1)），同时即时克隆变更的末尾消息并生成新数组外壳；
 * - 遇 MESSAGES_SNAPSHOT、非末尾消息改动或消息缩短自动回退全量克隆。
 */
export function createIncrementalMessageCapture() {
  let prevSnapshot: Message[] | undefined;

  return {
    reset() {
      prevSnapshot = undefined;
    },
    current(): Message[] | undefined {
      return prevSnapshot;
    },
    capture(
      messages: readonly Readonly<Message>[],
      hint?: CapturedEventHint,
    ): Message[] {
      const count = messages.length;
      if (count === 0) {
        prevSnapshot = [];
        return prevSnapshot;
      }
      if (prevSnapshot && hint) {
        const prevCount = prevSnapshot.length;
        const tail = messages[count - 1];
        if (tail) {
          const sameLengthTailUpdate =
            count === prevCount &&
            (hint.type === EventType.TEXT_MESSAGE_CONTENT ||
              hint.type === EventType.TEXT_MESSAGE_END ||
              hint.type === EventType.REASONING_MESSAGE_CONTENT ||
              hint.type === EventType.REASONING_MESSAGE_END) &&
            typeof hint.messageId === "string" &&
            tail.id === hint.messageId &&
            prevSnapshot[prevCount - 1]?.id === hint.messageId;

          const sameLengthToolUpdate =
            count === prevCount &&
            (hint.type === EventType.TOOL_CALL_ARGS ||
              hint.type === EventType.TOOL_CALL_START ||
              hint.type === EventType.TOOL_CALL_END) &&
            prevSnapshot[prevCount - 1]?.id === tail.id &&
            ((typeof hint.messageId === "string" &&
              tail.id === hint.messageId) ||
              (typeof hint.toolCallId === "string" &&
                "toolCalls" in tail &&
                Array.isArray(tail.toolCalls) &&
                tail.toolCalls.some((call) => call.id === hint.toolCallId)));

          if (sameLengthTailUpdate || sameLengthToolUpdate) {
            const next = prevSnapshot.slice();
            next[count - 1] = cloneCapturedMessage(tail);
            prevSnapshot = next;
            return next;
          }

          const appendedOne =
            count === prevCount + 1 &&
            (hint.type === EventType.TEXT_MESSAGE_START ||
              hint.type === EventType.REASONING_MESSAGE_START ||
              hint.type === EventType.TOOL_CALL_START ||
              hint.type === EventType.TOOL_CALL_RESULT) &&
            (prevCount === 0 ||
              messages[prevCount - 1]?.id === prevSnapshot[prevCount - 1]?.id);

          if (appendedOne) {
            const next = prevSnapshot.slice();
            if (prevCount > 0) {
              const prevTail = messages[prevCount - 1];
              if (prevTail) {
                next[prevCount - 1] = cloneCapturedMessage(prevTail);
              }
            }
            next.push(cloneCapturedMessage(tail));
            prevSnapshot = next;
            return next;
          }
        }
      }
      const full = messages.map(cloneCapturedMessage);
      prevSnapshot = full;
      return full;
    },
  };
}

/**
 * Track B：交互回合墙钟上限。锁心跳每 30s 续 120s，挂死的 agent 会一直占着锁 → 永久 busy。
 * 到期强制 stop（与 headless turnTimeout 同思路，略宽于常见长工具回合）。
 */
export const MAX_RUN_WALL_MS = 25 * 60_000;

/** 到期锁 / 无内存条目的残留 run_id 多久扫一次。 */
export const STALE_LOCK_SWEEP_MS = 60_000;

/** 对话还不存在时这些只读接口回的空结果（和存在但什么都没有时一样）。 */
export const EMPTY_THREAD_READS: Record<string, unknown> = {
  context: { context: null },
  stopped: { userMessageIds: [] },
  fallbacks: { turns: [] },
  inbox: { running: false, paused: false, items: [] },
  workers: { workers: [] },
  "sent-at": { userMessageId: null, at: null, now: null },
};

/**
 * 等上一轮收尾（内存回合 done / 前端接力 closing）的最长时间：超时如实 RUN_ERROR，
 * 不能静默无限等——以前死等的请求在流上一片死寂，浏览器 12 秒发送看门狗把它当「没发出去」毙掉。
 */
export const RESUME_WAIT_MS = 60_000;

/** 前端接力收尾（settle/停轮落账）重试的最长时间：到点让位，不能让一个卡住的 settle 永久堵死这条对话。 */
export const FRONTEND_CLOSE_GIVE_UP_MS = 60_000;

/** How long a stopped segment may keep running before the runner stops waiting for it (CB-104). */
export const STOP_GRACE_MS = 1_500;

/** Resolves `true` once `signal` has been aborted for `ms`; never resolves otherwise. */
export const afterStopGrace = (
  signal: AbortSignal,
  ms: number,
  shouldSuppress?: () => boolean,
): Promise<true> =>
  new Promise((resolve) => {
    const arm = () => {
      const timer = setTimeout(() => {
        if (!shouldSuppress?.()) resolve(true);
      }, ms);
      timer.unref?.();
    };
    if (signal.aborted) arm();
    else signal.addEventListener("abort", arm, { once: true });
  });

/**
 * 「受理回执」。AG-UI 校验器要求流上第一个事件是 RUN_STARTED，浏览器的 12 秒发送看门狗
 * 要的是「流上有动静」。服务端从受理到真正开跑之间有一段静默前置（等上一轮收尾、前端接力
 * settle、抢锁、读收件箱、落快照），以前这段超过 12 秒就被误判成「没发出去」并停掉在途回合。
 * 订阅一建立就先发一条 RUN_STARTED——请求此刻确实已经到服务端手里；后面真正的那条
 * RUN_STARTED（写日记的那条）在这里被去重，订阅者从头到尾只看到一条。
 * `runId` 取订阅者本会看到的那个：新回合是请求的 runId，接入在跑回合是那个回合的 runId。
 * 回执只发给这个订阅者，不进事件日志、不推快照，旁听者也不可见。
 */
export function withRunStartedAck(
  request: { threadId: string },
  runId: string,
  source: Observable<BaseEvent>,
): Observable<BaseEvent> {
  return new Observable<BaseEvent>((subscriber) => {
    subscriber.next({
      type: EventType.RUN_STARTED,
      threadId: request.threadId,
      runId,
    } as BaseEvent);
    const subscription = source
      .pipe(filter((event) => event.type !== EventType.RUN_STARTED))
      .subscribe(subscriber);
    return () => subscription.unsubscribe();
  });
}

/** Public OSS runner with our own PostgreSQL transcript and per-thread lease. */
export const STOPPED_MEANINGFUL_TEXT_RE = /[^\s\-*_=~.·•…。—–─━]/u;

export function stoppedTurnHasAnswer(
  messages: readonly Message[],
  noticeId: string,
): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      message.id !== noticeId &&
      STOPPED_MEANINGFUL_TEXT_RE.test(textOfMessage(message)),
  );
}
