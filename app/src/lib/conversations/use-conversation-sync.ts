import type { AbstractAgent } from "@ag-ui/client";
import type { Message } from "@ag-ui/core";
import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { isBotDeleted } from "@/lib/agents/deleted-guard";
import {
  type PendingHandoffRun,
  subscribeWorkerStatusSignal,
  syncLiveMessagesFromSnapshot,
} from "@/lib/chat/session-client";
import { tryClient } from "@/lib/client";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  readMessageBranch,
  sameMessageBranch,
  withMessageBranch,
} from "../../../../shared/message-branch";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../../shared/message-timestamp";
import type { ThreadActivity } from "./bot-thread";
import { createJoinBackoff } from "./join-backoff";
import { restoreQueue, subscribeInboxAccountSignal } from "./thread-inbox";
import { readStoredRows } from "./thread-messages";
import { workerKeys } from "./workers";

/** SSE 流静默超过该时长且 /sync 连续回报空闲时，主动 detachActiveRun 打破半开卡死。 */
export const STALE_STREAM_QUIET_MS = 10_000;
/** /sync 连续回报 running === false 达到该次数后确认服务端已结束。 */
export const STALE_STREAM_IDLE_STRIKES = 2;

export function shouldForceDetachStaleStream(input: {
  agentRunning: boolean;
  connecting: boolean;
  activityRunning: boolean;
  silentMs: number;
  consecutiveIdleTicks: number;
}): { detach: boolean; nextIdleTicks: number } {
  if (
    !(input.agentRunning || input.connecting) ||
    input.activityRunning ||
    input.silentMs < STALE_STREAM_QUIET_MS
  ) {
    return { detach: false, nextIdleTicks: 0 };
  }
  const nextIdleTicks = input.consecutiveIdleTicks + 1;
  return {
    detach: nextIdleTicks >= STALE_STREAM_IDLE_STRIKES,
    nextIdleTicks,
  };
}

/** 合并式接入时，这台已有的消息 / 工具调用的这些回放事件跳过。 */
const KNOWN_MESSAGE_EVENTS = new Set([
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "REASONING_START",
  "REASONING_MESSAGE_START",
  "REASONING_MESSAGE_CONTENT",
  "REASONING_MESSAGE_END",
  "REASONING_END",
]);
const KNOWN_TOOL_EVENTS = new Set([
  "TOOL_CALL_START",
  "TOOL_CALL_ARGS",
  "TOOL_CALL_END",
]);

type Msg = { id: string };

function deepEqualSnapshotValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualSnapshotValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let definedA = 0;
  for (const key in objA) {
    if (!Object.hasOwn(objA, key)) continue;
    const valA = objA[key];
    if (valA === undefined) continue;
    definedA++;
    if (!Object.hasOwn(objB, key) || !deepEqualSnapshotValue(valA, objB[key])) {
      return false;
    }
  }
  let definedB = 0;
  for (const key in objB) {
    if (!Object.hasOwn(objB, key)) continue;
    if (objB[key] !== undefined) definedB++;
  }
  return definedA === definedB;
}

type ComparableMsg = {
  id: string;
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
  toolCalls?: unknown;
  activityType?: unknown;
};

/**
 * 判断两组消息列表在渲染核心结构（数量、id、role、核心内容）上是否等价，
 * 用于在回合结束 600ms/800ms 同步拉取合并前短路无意义的 setMessages，避免整列重排跳动。
 */
export function messagesStructurallyEqual(
  a: readonly ComparableMsg[],
  b: readonly ComparableMsg[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left.id !== right.id || left.role !== right.role) return false;
    if (!deepEqualSnapshotValue(left.content, right.content)) return false;
    if (left.toolCallId !== right.toolCallId) return false;
    if (!deepEqualSnapshotValue(left.toolCalls, right.toolCalls)) return false;
    if (left.activityType !== right.activityType) return false;
    if (readMessageCreatedAt(left) !== readMessageCreatedAt(right))
      return false;
    if (!sameMessageBranch(readMessageBranch(left), readMessageBranch(right)))
      return false;
  }
  return true;
}

/** 把快照里这台没有的消息按快照里的位置插进来（跟在它前面最近一条这台也有的消息后面）；这台已有的不动、不删。 */
export function mergeSnapshot<T extends Msg>(
  local: readonly T[],
  snapshot: readonly T[],
  replaceExisting = false,
): T[] {
  if (snapshot.length === 0) return local as T[];
  const localIndex = new Map<string, number>();
  for (let i = 0; i < local.length; i++) {
    const item = local[i];
    if (item) localIndex.set(item.id, i);
  }

  let replaced: T[] | null = null;
  let leading: T[] | null = null;
  let afterLocal: Map<number, T[]> | null = null;
  let inserted: Map<
    string,
    { list: T[]; offset: number; anchor: number | null }
  > | null = null;
  let currentAnchor: number | null = null;
  let changed = false;

  for (let at = 0; at < snapshot.length; at++) {
    const message = snapshot[at];
    if (!message) continue;
    const existing = localIndex.get(message.id);
    if (existing !== undefined) {
      const current = replaced ? replaced[existing] : local[existing];
      if (replaceExisting) {
        if (!deepEqualSnapshotValue(current, message)) {
          if (!replaced) replaced = [...local];
          replaced[existing] = message;
          changed = true;
        }
      } else if (current) {
        let nextCurrent = current;
        const snapshotCreatedAt = readMessageCreatedAt(message);
        if (snapshotCreatedAt && !readMessageCreatedAt(nextCurrent)) {
          nextCurrent = withMessageCreatedAt(nextCurrent, snapshotCreatedAt);
        }
        const snapshotBranch = readMessageBranch(message);
        if (
          snapshotBranch &&
          !sameMessageBranch(readMessageBranch(nextCurrent), snapshotBranch)
        ) {
          nextCurrent = withMessageBranch(nextCurrent, snapshotBranch);
        }
        if (nextCurrent !== current) {
          if (!replaced) replaced = [...local];
          replaced[existing] = nextCurrent;
          changed = true;
        }
      }
      currentAnchor = existing;
      continue;
    }
    const prior = inserted?.get(message.id);
    if (prior) {
      const priorMessage = prior.list[prior.offset];
      if (replaceExisting) {
        if (!deepEqualSnapshotValue(priorMessage, message)) {
          prior.list[prior.offset] = message;
          changed = true;
        }
      } else if (priorMessage) {
        let nextPrior = priorMessage;
        const snapshotCreatedAt = readMessageCreatedAt(message);
        if (snapshotCreatedAt && !readMessageCreatedAt(nextPrior)) {
          nextPrior = withMessageCreatedAt(nextPrior, snapshotCreatedAt);
        }
        const snapshotBranch = readMessageBranch(message);
        if (
          snapshotBranch &&
          !sameMessageBranch(readMessageBranch(nextPrior), snapshotBranch)
        ) {
          nextPrior = withMessageBranch(nextPrior, snapshotBranch);
        }
        if (nextPrior !== priorMessage) {
          prior.list[prior.offset] = nextPrior;
          changed = true;
        }
      }
      currentAnchor = prior.anchor;
      continue;
    }

    let bucket: T[];
    if (currentAnchor === null) {
      if (!leading) leading = [];
      bucket = leading;
    } else {
      if (!afterLocal) afterLocal = new Map();
      let list = afterLocal.get(currentAnchor);
      if (!list) {
        list = [];
        afterLocal.set(currentAnchor, list);
      }
      bucket = list;
    }
    const offset = bucket.length;
    bucket.push(message);
    if (!inserted) inserted = new Map();
    inserted.set(message.id, { list: bucket, offset, anchor: currentAnchor });
    changed = true;
  }

  if (!changed) return local as T[];
  if (!leading && !afterLocal) return replaced ?? (local as T[]);

  const base = replaced ?? local;
  const result: T[] = [];
  if (leading) {
    for (const item of leading) result.push(item);
  }
  for (let i = 0; i < base.length; i++) {
    const item = base[i];
    if (item !== undefined) result.push(item);
    const tail = afterLocal?.get(i);
    if (tail) {
      for (const extra of tail) result.push(extra);
    }
  }
  return result;
}

/**
 * 本机和服务器的用户消息先后是否不一致（只比两边都有的那些）。
 *
 * 只在一边有的不算：这台发了但服务器没存下来的（这一轮在上游 / 网络上失败了）留在这台，照旧显示，
 * 不为它重建——重建会把它从列表里删掉，整段聊天跟着往回跳一截（DESIGN.md §42.7）；服务器有、这台没有的
 * 由合并式接入补进来，也不用重建。
 */
export function userOrderDiffers(
  local: readonly string[],
  server: readonly string[],
): boolean {
  const inServer = new Set(server);
  const inLocal = new Set(local);
  const a = local.filter((id) => inServer.has(id));
  const b = server.filter((id) => inLocal.has(id));
  if (a.length !== b.length) return true;
  return a.some((id, at) => id !== b[at]);
}

type Role = { id: string; role: string };

/**
 * 一轮结束后的顺序核对要不要重接、怎么重接（2026-11-09 重连循环事故的根因修复）。
 *
 * 只比「这台手里那一段」：服务器的整份历史里，从这台已有的最早一条往后。更早的那些这台本来就没拿
 * （打开时只取尾部，发消息 / 接入的快照封顶 400 条），不能算「别的设备刚发的」。以前拿整份历史
 * （1500+ 条里 ~780 条用户消息）去比手里的 ~200 条，永远「缺 578 条」→ 合并式接入 → 快照还是那 400 条
 * → 还缺 → 再接……一个闲着的对话每秒一次 connect、每次几百 KB，停不下来。
 *
 * - "rebuild"：两边都有的用户消息先后不一致（§38.1 两台几乎同时发）。
 * - "merge"：这段里服务器有、这台没有的用户消息（别的设备刚发的）。
 * - null：什么都不用做。
 */
export function reconcileDecision(
  local: readonly Role[],
  server: readonly Role[],
): { action: "rebuild" | "merge"; key: string } | null {
  const users = (list: readonly Role[]) =>
    list
      .filter((message) => message.role === "user")
      .map((message) => message.id);
  const localIds = new Set(local.map((message) => message.id));
  const start = server.findIndex((message) => localIds.has(message.id));
  // 这台手里一条服务器上的消息都没有（全是本机还没存下的，或者还没接上）：整份都算。
  const window = start < 0 ? server : server.slice(start);
  const serverUsers = users(window);
  if (!serverUsers.length) return null;
  const localUsers = users(local);
  if (userOrderDiffers(localUsers, serverUsers))
    return { action: "rebuild", key: `rebuild:${serverUsers.join(",")}` };
  const missing = serverUsers.filter((id) => !localIds.has(id));
  if (missing.length)
    return { action: "merge", key: `merge:${missing.join(",")}` };
  return null;
}

/**
 * 合并式接入时告诉服务器「这台已经有到哪了」：最近几条消息的 id，服务器从其中最早一条它也有的开始发，
 * 不再每次都发最近 400 条（几百 KB）。服务器一条都对不上时照旧发封顶快照。
 */
export function snapshotAnchors(
  messages: readonly { id: string; role: string }[],
  count = 8,
): string[] {
  return messages
    .filter((message) => message.role !== "system")
    .slice(-count)
    .map((message) => message.id);
}

type Connect = (options: {
  agent: AbstractAgent;
  /** 见 snapshotAnchors；不给就要完整（封顶）快照。 */
  snapshotAfter?: string[];
}) => Promise<unknown>;

/** 同步自己开的接入（不是一轮回答）在跑时，发消息前可以先把它停掉让路。 */
export type ConversationSyncControl = {
  /** sync 自己开的、不是在跟一轮实时回答的接入正在跑。 */
  idleJoinInFlight(): boolean;
  /** 发消息前调用：停掉还没开始的核对 / 退避中的重接，正在跑的闲置接入断开并等它收尾。 */
  yieldForSend(): Promise<void>;
  /** 服务端发起新回合（队列出队 / 转后台接续 / 空闲 promote_now / resume_queue）后零退避直连 nextRunId。 */
  attachNextRun?(nextRunId: string, commandId?: string): boolean;
};

/**
 * 本机自己截断（重新生成 / 编辑后重发，DESIGN.md §67）后服务器回的对话版本。本机已经截好了，同步看到这个
 * 版本时不再重建；别的版本（别的设备截的）才重建。
 */
const ownRevisions = new Map<string, string>();
export function noteOwnRevision(threadId: string, revision: string) {
  ownRevisions.set(threadId, revision);
}

/**
 * 版本变化要不要重建：第一次看到（还没有基线）不算；和基线一样不算；是本机自己截出来的那个版本不算。
 */
export function revisionNeedsRebuild(
  known: string | null,
  seen: string | undefined,
  own: string | undefined,
): boolean {
  if (seen === undefined || known === null) return false;
  if (seen === known) return false;
  return seen !== own;
}

/**
 * 合并式接入时哪些消息算「这台已经有了」（回放里它们的事件跳过）。
 *
 * `liveTail`（频道聊天，DESIGN.md §64）：服务器正在回答时，最后一条用户消息之后的那几条（正在写的回答、
 * 思考、工具调用）不算——这台手里的只是刷新 / 切后台前收到的半截，跳过它们的事件就会一直停在半截上。
 * 不跳过时由 `tailReplayPatch` 在「开始」事件里先清空这条（SDK 自己不清，§90.3），再按回放重建，然后接着实时往下写。
 */
export function knownForMerge(
  messages: readonly {
    id: string;
    role: string;
    toolCalls?: { id: string }[];
  }[],
  liveTail = false,
): { messages: Set<string>; toolCalls: Set<string> } {
  let keep = messages.length;
  if (liveTail) {
    const lastUser = messages
      .map((message) => message.role)
      .lastIndexOf("user");
    keep = lastUser + 1;
  }
  const kept = messages.slice(0, keep);
  return {
    messages: new Set(kept.map((message) => message.id)),
    toolCalls: new Set(
      kept.flatMap((message) =>
        (message.toolCalls ?? []).map((call) => call.id),
      ),
    ),
  };
}

/**
 * `liveTail` 接入时「这台手里只有半截」的那几条（最后一条用户消息之后）：回放从头重建它们。
 *
 * 以前以为 SDK 在 TEXT_MESSAGE_START 时会清空已有的同 id 消息——它不会（@ag-ui/client：已有就不新建，
 * 正文照样往后追加），于是回放把整段又接了一遍：「刚才安装调用中断了…刚才安装调用中断了…」（DESIGN.md §90.3）。
 * 工具调用同理（参数追加成两份 JSON），工具结果会多插一条同 id 的消息。这里在回放到它们时：
 *  - 文字 / 思考的「开始」：先把这条的正文清空（每次接入每条只清一次），后面的正文按回放重新写；
 *  - 工具调用的「开始」：参数清空；
 *  - 工具结果：已经有同 id / 同一个调用的结果就原地换内容，不再插第二条。
 */
export type TailReplay = {
  messages: Set<string>;
  toolCalls: Set<string>;
  reset: Set<string>;
  /**
   * 正在回放重播的尾部消息累计正文，避免在 TEXT_MESSAGE_START / REASONING_MESSAGE_START 时
   * 先把屏幕上已有的文字清成空串导致「文字撤回再重打」闪烁，同时仍防止重复拼接。
   */
  buffers?: Map<string, string>;
};

export function liveTailOf(
  messages: readonly {
    id: string;
    role: string;
    toolCalls?: { id: string }[];
  }[],
): TailReplay {
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const tail = messages.slice(lastUser + 1);
  return {
    messages: new Set(tail.map((message) => message.id)),
    toolCalls: new Set(
      tail.flatMap((message) =>
        (message.toolCalls ?? []).map((call) => call.id),
      ),
    ),
    reset: new Set(),
    buffers: new Map(),
  };
}

type TailMsg = {
  id: string;
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolCalls?: { id: string; function: { name: string; arguments: string } }[];
};

export function tailReplayPatch<T extends TailMsg>(
  event: {
    type: string;
    messageId?: string;
    toolCallId?: string;
    delta?: unknown;
    content?: unknown;
  },
  messages: readonly T[],
  tail: TailReplay,
): { messages?: T[]; stopPropagation?: true } | undefined {
  if (
    (event.type === "TEXT_MESSAGE_START" ||
      event.type === "REASONING_MESSAGE_START") &&
    event.messageId
  ) {
    const id = event.messageId;
    if (!tail.messages.has(id) || tail.reset.has(id)) return;
    if (!messages.some((message) => message.id === id)) return;
    if (!tail.buffers) tail.buffers = new Map();
    tail.buffers.set(id, "");
    // 不清空已有 content，防止文字撤回重打；后续回放由下方 CONTENT 增量追平或替换。
    return { stopPropagation: true };
  }
  if (
    (event.type === "TEXT_MESSAGE_CONTENT" ||
      event.type === "REASONING_MESSAGE_CONTENT") &&
    event.messageId &&
    tail.buffers?.has(event.messageId)
  ) {
    const id = event.messageId;
    const delta = typeof event.delta === "string" ? event.delta : "";
    const nextBuf = `${tail.buffers.get(id) ?? ""}${delta}`;
    tail.buffers.set(id, nextBuf);
    const existing = messages.find((message) => message.id === id);
    if (!existing) return { stopPropagation: true };
    const existingText =
      typeof existing.content === "string" ? existing.content : "";
    // 回放仍在追赶屏幕已有前缀：不改动 content，零闪烁零重打。
    if (existingText.startsWith(nextBuf)) {
      return { stopPropagation: true };
    }
    return {
      messages: messages.map((message) =>
        message.id === id ? { ...message, content: nextBuf } : message,
      ),
      stopPropagation: true,
    };
  }
  if (
    (event.type === "TEXT_MESSAGE_END" ||
      event.type === "REASONING_MESSAGE_END") &&
    event.messageId &&
    tail.buffers?.has(event.messageId)
  ) {
    const id = event.messageId;
    tail.buffers.delete(id);
    tail.reset.add(id);
    return { stopPropagation: true };
  }
  if (event.type === "TOOL_CALL_START" && event.toolCallId) {
    const id = event.toolCallId;
    const key = `tool:${id}`;
    if (!tail.toolCalls.has(id) || tail.reset.has(key)) return;
    tail.reset.add(key);
    if (
      !messages.some((message) =>
        message.toolCalls?.some((call) => call.id === id),
      )
    )
      return;
    return {
      messages: messages.map((message) =>
        message.toolCalls?.some((call) => call.id === id)
          ? {
              ...message,
              toolCalls: message.toolCalls.map((call) =>
                call.id === id
                  ? { ...call, function: { ...call.function, arguments: "" } }
                  : call,
              ),
            }
          : message,
      ),
    };
  }
  if (event.type === "TOOL_CALL_RESULT") {
    const at = messages.findIndex(
      (message) =>
        (event.messageId !== undefined && message.id === event.messageId) ||
        (message.role === "tool" &&
          event.toolCallId !== undefined &&
          message.toolCallId === event.toolCallId),
    );
    const target = at >= 0 ? messages[at] : undefined;
    if (!target) return;
    const next = [...messages];
    next[at] = { ...target, content: event.content };
    return { messages: next, stopPropagation: true };
  }
  return;
}

/**
 * 全端同步（DESIGN.md §42）：同一段对话在别的设备上有了动静，把它拉到这台设备。
 *
 * `useBotThread` 每 2 秒（前台时）问一次服务器这条对话的变化戳（事件序号、是否在回答、后台任务 / 收件箱
 * 最后更新时间），这里比较：
 *
 * - 事件序号变了，或者服务器正在回答而这台没在跟：`connectAgent` 重新接上这条对话——和刷新页面时一样，
 *   服务器先回放已存的事件，正在跑的那一轮接着实时推过来（另一台设备上的回答在这里同样一个字一个字出来，
 *   输入框也进入「回答中」，这时发的消息进收件箱）。不重挂聊天组件，输入框里没发的草稿不丢。
 * - 后台任务戳变了：刷新任务卡片。
 * - 收件箱戳变了：把别的设备排的消息接过来显示（标 remote，结束时不由这台补发）。
 *
 * 这台自己在跑（发消息 / 正在接）时什么都不做；跑完后下一次同步只记下新的基线，不重复回放自己刚收到的东西。
 */
export function useConversationSync(
  threadId: string | undefined,
  agent: AbstractAgent,
  connect: Connect,
  onActivity: (listener: (activity: ThreadActivity) => void) => () => void,
  options: {
    liveTail?: boolean;
    /** Local Conversation streams start at a durable snapshot and emit only its suffix. */
    snapshotContinuations?: boolean;
    /**
     * 本机正在发消息 / 等回答：不要再开一次 connect。
     * `agent.isRunning` 只在 run/connect 真正开始后才为 true；`say` 里还有 joinGate /
     * panelAuthoring 等空档，这段空档里 sync 若重接，会和即将发出的 `/run` 抢同一条 agent
     *（会话客户端 `runAgent` 会先 `detachActiveRun`，超大回放时主线程卡住，/run 迟迟发不出）。
     */
    suppressConnect?: () => boolean;
    /**
     * 这次 run 结束不是本机的一轮、不必核对顺序：打开时的那次接入由调用方自己发起，它已经和接入同时读过
     * 一份存下的对话，接入一结束再核对一遍只是把整份历史再拉一次。
     */
    skipReconcile?: () => boolean;
    /**
     * SSE 流静默超 10s 且 `/sync` 连续 2 次回报 `running: false` 触发主动 detach 后调用，
     * 供调用方立刻拉取存储尾部对账，补齐流丢失的终态内容。
     */
    onStaleDetach?: () => void;
  } = {},
) {
  const liveTail = options.liveTail === true;
  const snapshotContinuations = options.snapshotContinuations === true;
  const suppressConnect = options.suppressConnect;
  const skipReconcile = options.skipReconcile;
  const onStaleDetachRef = useRef(options.onStaleDetach);
  onStaleDetachRef.current = options.onStaleDetach;
  const queryClient = useQueryClient();
  const control = useRef<ConversationSyncControl>({
    idleJoinInFlight: () => false,
    yieldForSend: async () => {},
    attachNextRun: () => false,
  });
  useExternalConnection(
    threadId
      ? `${threadId}:${objectConnectionKey(agent)}:${objectConnectionKey(connect)}:${objectConnectionKey(onActivity)}:${objectConnectionKey(queryClient)}:${liveTail ? 1 : 0}:${snapshotContinuations ? 1 : 0}:${objectConnectionKey(suppressConnect)}`
      : false,
    (_key, signal) => {
      if (!threadId) return;
      let last: ThreadActivity | null = null;
      /** 下一次同步只记基线（刚打开 / 本机刚跑完一轮或刚接完）。 */
      let rebase = true;
      let connecting = false;
      /** 正在跑的这次接入是在跟服务器上正在进行的一轮（不能为发消息让路）。 */
      let connectingLive = false;
      const backoff = createJoinBackoff();
      /** 退避中、等着发起的那次重接（多次请求合成一次；要过重建就按重建）。 */
      let deferred: { mode: "merge" | "rebuild"; running: boolean } | null =
        null;
      let deferTimer: ReturnType<typeof setTimeout> | undefined;
      /** 上一次由核对发起重接时的判断；同样的判断再来一次说明那次重接没补上，不再重接（防循环）。 */
      let reconcileJoinedFor: string | null = null;
      /** 合并式接入时，接入前这台已经有的消息 / 工具调用（回放里它们的内容不再追加一遍）。 */
      let merge: { messages: Set<string>; toolCalls: Set<string> } | null =
        null;
      /** liveTail 接入时要按回放重建的那几条（§90.3）。 */
      let tail: TailReplay | null = null;
      /** 对话版本基线（§67）；版本变了（别的设备截断过）就按服务器回放重建，本机在跑时等它结束再重建。 */
      let knownRevision: string | null = null;
      let rebuildPending = false;
      let lastOwnFinishAt = 0;
      /** 最近一次 SSE 进站事件时间戳（用于与 /sync 交叉收敛半开僵尸流）。 */
      let lastStreamEventAt = Date.now();
      /** 流静默期间连续收到 /sync running === false 的次数。 */
      let consecutiveIdleTicks = 0;
      let detachingStale = false;
      const readLastStreamEventAt = () => {
        const sessionLast =
          (
            agent as AbstractAgent & { lastActivityTimestamp?: () => number }
          ).lastActivityTimestamp?.() ?? 0;
        return Math.max(lastStreamEventAt, sessionLast);
      };
      /**
       * 上一次问到变化戳的时间。前台每 2 秒问一次（被外壳收起的聊天 10 秒一次）；页面切到后台时完全不问，
       * 回到前台 / 网络恢复时才马上问。所以隔得太久，说明中间断过线或在后台待过。
       */

      /**
       * 最近一次问到的序号，本机在跑时问到的也算。新的空对话第一轮从这台发：跑的时候问到的戳只让它等，
       * `last` 一直是空的；结束后紧接着断线，回来那一次也要能和它比、补齐（没有它就只能当基线吞掉）。
       */
      let seenSeq: string | null = null;
      /**
       * mode "merge"（平时）：不清空列表，只把新的接上——见下面的 onEvent。
       * mode "rebuild"（顺序和服务器不一致时）：照 SDK 原样，先清空再按服务器回放重建。
       */
      /** 开始了（或排进了退避）就是 true；这台在跑 / 正在接 / 正在发时什么都不做，false。 */
      const join = (
        mode: "merge" | "rebuild" = "merge",
        running = false,
        handoff?: { nextRunId: string; commandId?: string },
      ): boolean => {
        if (
          connecting ||
          agent.isRunning ||
          (!handoff && suppressConnect?.()) ||
          isBotDeleted(agent.agentId)
        )
          return false;
        const wait = handoff ? 0 : backoff.wait();
        if (wait > 0) {
          deferred = {
            mode: deferred?.mode === "rebuild" ? "rebuild" : mode,
            running: running || deferred?.running === true,
          };
          if (!deferTimer)
            deferTimer = setTimeout(() => {
              deferTimer = undefined;
              const next = deferred;
              deferred = null;
              if (!signal.aborted && next) join(next.mode, next.running);
            }, wait);
          return true;
        }
        backoff.started();
        const before = `${agent.messages.length}:${agent.messages.at(-1)?.id ?? ""}`;
        connecting = true;
        connectingLive = running;
        lastStreamEventAt = Date.now();
        consecutiveIdleTicks = 0;
        merge =
          mode === "merge"
            ? knownForMerge(agent.messages as never, liveTail && running)
            : null;
        tail =
          mode === "merge" && liveTail && running
            ? liveTailOf(agent.messages as never)
            : null;
        if (handoff) {
          (
            agent as AbstractAgent & {
              setNextConnectRun?: (target?: {
                runId?: string;
                commandId?: string;
              }) => void;
            }
          ).setNextConnectRun?.({
            runId: handoff.nextRunId,
            ...(handoff.commandId ? { commandId: handoff.commandId } : {}),
          });
        }
        void connect(
          mode === "merge"
            ? { agent, snapshotAfter: snapshotAnchors(agent.messages as never) }
            : { agent },
        )
          .catch(() => {})
          .finally(() => {
            const after = `${agent.messages.length}:${agent.messages.at(-1)?.id ?? ""}`;
            // 跟的是一轮实时回答，或者真接回来了新东西：不是空转，退避清零。
            if (running || after !== before) backoff.progressed();
            connecting = false;
            connectingLive = false;
            merge = null;
            tail = null;
            rebase = true;
            const pending = (
              agent as AbstractAgent & {
                consumePendingHandoffRun?: () => PendingHandoffRun | null;
              }
            ).consumePendingHandoffRun?.();
            if (pending && !signal.aborted) {
              queueMicrotask(() => {
                if (!signal.aborted) {
                  join("merge", true, {
                    nextRunId: pending.nextRunId,
                    ...(pending.commandId
                      ? { commandId: pending.commandId }
                      : {}),
                  });
                }
              });
            }
          });
        return true;
      };
      control.current = {
        idleJoinInFlight: () => connecting && !connectingLive,
        yieldForSend: async () => {
          if (reconcileTimer) clearTimeout(reconcileTimer);
          reconcileTimer = undefined;
          if (deferTimer) clearTimeout(deferTimer);
          deferTimer = undefined;
          deferred = null;
          if (connecting && !connectingLive) await agent.detachActiveRun();
        },
        attachNextRun: (nextRunId: string, commandId?: string) => {
          const trimmed = nextRunId.trim();
          if (!trimmed || signal.aborted) return false;
          if (connecting || agent.isRunning) {
            (
              agent as AbstractAgent & {
                setPendingHandoffRun?: (runId: string, cmdId?: string) => void;
              }
            ).setPendingHandoffRun?.(trimmed, commandId);
            return true;
          }
          return join("merge", true, {
            nextRunId: trimmed,
            ...(commandId ? { commandId } : {}),
          });
        },
      };
      /*
       * 本机一轮结束后对一次顺序：两台设备几乎同时发时，服务器只开一轮，后到的那条被读进这一轮的中间
       * （§38.1）；但后到那台本地是把自己的消息先放在末尾的，消息快照只换内容不换顺序，于是两台设备看到的
       * 顺序不一样。比较两边都有的用户消息的先后（userOrderDiffers），和服务器不一样就重新接一次（服务器回放，以它为准）。只读一次消息列表，
       * 平时顺序一致什么都不做。
       */
      const hasResult = (toolCallId: string) =>
        agent.messages.some(
          (message) =>
            message.role === "tool" &&
            (message as { toolCallId?: string }).toolCallId === toolCallId,
        );
      let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
      const reconcile = () => {
        if (reconcileTimer) clearTimeout(reconcileTimer);
        reconcileTimer = setTimeout(async () => {
          if (
            signal.aborted ||
            agent.isRunning ||
            connecting ||
            isBotDeleted(agent.agentId)
          )
            return;
          // 增量读（readStoredRows）：每轮结束后的这一次核对不再拉整份，只拉变了的尾部；请求仍是原来的 fetch。
          const windowFromId = agent.messages.find(
            (message) => message.role !== "system",
          )?.id;
          const rows = await readStoredRows(
            threadId,
            undefined,
            (path) => tryClient(path),
            windowFromId ? { from: windowFromId } : {},
          ).catch(() => null);
          if (signal.aborted || !rows || agent.isRunning || connecting) return;
          const decision = reconcileDecision(
            agent.messages as never,
            rows as readonly Role[],
          );
          if (!decision) {
            reconcileJoinedFor = null;
            return;
          }
          // 上一次为同一个判断重接过、接完还是这样：再接也补不上，停（以前就是在这里无限循环）。
          if (decision.key === reconcileJoinedFor) return;
          // 顺序不一致：按服务器回放重建；服务器有、这台还没有的用户消息（别的设备刚发的）：合并式接上，不清空。
          if (join(decision.action)) reconcileJoinedFor = decision.key;
        }, 800);
      };
      const subscription = agent.subscribe({
        /*
         * 合并式接入（为什么不直接用 SDK 的重连）：HTTP 重连的回放先发一个空的消息快照、再一条条重建，
         * 每一步都是一次同步渲染——列表在几帧里先变短再变回来，滚动位置被浏览器夹到顶上，另一台设备上
         * 一发消息这台就往回跳一大截（实测 1068px）。所以由这里接手：丢掉开头那个空快照；这台已经有的
         * 消息，回放里的正文 / 工具参数 / 工具结果不再追加（否则会重复一遍），新消息照常接上、照常流式。
         */
        onEvent: ({ event, messages }) => {
          lastStreamEventAt = Date.now();
          consecutiveIdleTicks = 0;
          if (!merge) return;
          const e = event as {
            type: string;
            messages?: unknown[];
            messageId?: string;
            toolCallId?: string;
          };
          if (e.type === "MESSAGES_SNAPSHOT" && Array.isArray(e.messages)) {
            // 空快照（HTTP 重连开头那个）丢掉；回放里的历史快照只用来「补」这台没有的消息、按服务器的位置插进去，
            // 不删这台已有的（历史快照比现在短，照 SDK 原样会把之后的消息全删掉）。顺序不一致由 reconcile 重建。
            if (!e.messages.length) return { stopPropagation: true };
            if (snapshotContinuations && tail) {
              // These bodies already include everything before the durable cursor. A synthetic
              // START only reopens the stream; clearing that body would lose the recovered prefix.
              for (const message of e.messages as TailMsg[]) {
                tail.reset.add(message.id);
                for (const call of message.toolCalls ?? [])
                  tail.reset.add(`tool:${call.id}`);
              }
            }
            const current = messages as readonly ComparableMsg[];
            const next = mergeSnapshot<ComparableMsg>(
              current,
              e.messages as readonly ComparableMsg[],
              snapshotContinuations,
            );
            syncLiveMessagesFromSnapshot(threadId, next as readonly Message[]);
            if (next === current || messagesStructurallyEqual(next, current)) {
              return { stopPropagation: true };
            }
            return {
              messages: next as never,
              stopPropagation: true,
            };
          }
          // 这台已经有的消息：开始 / 正文 / 结束整组都跳过（SDK 在「开始」时会把已有消息的正文清空，只跳正文会留下空气泡）。
          if (
            e.messageId &&
            KNOWN_MESSAGE_EVENTS.has(e.type) &&
            merge.messages.has(e.messageId)
          )
            return { stopPropagation: true };
          if (
            e.toolCallId &&
            KNOWN_TOOL_EVENTS.has(e.type) &&
            merge.toolCalls.has(e.toolCallId)
          )
            return { stopPropagation: true };
          if (
            e.type === "TOOL_CALL_RESULT" &&
            ((e.messageId && merge.messages.has(e.messageId)) ||
              (e.toolCallId &&
                merge.toolCalls.has(e.toolCallId) &&
                hasResult(e.toolCallId)))
          )
            return { stopPropagation: true };
          if (tail) {
            const patch = tailReplayPatch(e, messages as never, tail);
            if (patch?.stopPropagation) {
              syncLiveMessagesFromSnapshot(
                threadId,
                (patch.messages ?? messages) as readonly Message[],
              );
            }
            return patch as never;
          }
          return;
        },
        onRunStartedEvent: () => {
          lastStreamEventAt = Date.now();
          consecutiveIdleTicks = 0;
        },
        onRunFinalized: () => {
          rebase = true;
          consecutiveIdleTicks = 0;
          lastOwnFinishAt = Date.now();
          const pending = (
            agent as AbstractAgent & {
              consumePendingHandoffRun?: () => PendingHandoffRun | null;
            }
          ).consumePendingHandoffRun?.();
          if (pending && !signal.aborted) {
            queueMicrotask(() => {
              if (!signal.aborted) {
                join("merge", true, {
                  nextRunId: pending.nextRunId,
                  ...(pending.commandId
                    ? { commandId: pending.commandId }
                    : {}),
                });
              }
            });
            return;
          }
          if (!connecting && !skipReconcile?.()) reconcile();
        },
        onRunFailed: () => {
          rebase = true;
          consecutiveIdleTicks = 0;
          lastOwnFinishAt = Date.now();
        },
      });
      const off = onActivity((activity) => {
        if (signal.aborted || activity.threadId !== threadId) return;
        const seenBefore = seenSeq;
        seenSeq = activity.seq;
        if (
          revisionNeedsRebuild(
            knownRevision,
            activity.revision,
            ownRevisions.get(threadId),
          )
        )
          rebuildPending = true;
        if (activity.revision !== undefined) knownRevision = activity.revision;
        if (
          rebuildPending &&
          !agent.isRunning &&
          !connecting &&
          !suppressConnect?.()
        ) {
          // 别的设备重新生成 / 编辑重发截断了这段对话：清空，按服务器回放重建（截掉的气泡、卡片一起消失）。
          rebuildPending = false;
          last = activity;
          rebase = false;
          join("rebuild");
          return;
        }
        if (agent.isRunning || connecting || suppressConnect?.()) {
          // SSE + /sync 权威交叉收敛：流静默超 10s 且 /sync 连续 2 次回报 running: false
          // （且无本地前端工具在执行），主动 detachActiveRun 并拉取存储尾部对账，消灭 18 分钟盲区。
          const staleDecision = shouldForceDetachStaleStream({
            agentRunning: agent.isRunning,
            connecting,
            activityRunning: activity.running,
            silentMs: Date.now() - readLastStreamEventAt(),
            consecutiveIdleTicks,
          });
          consecutiveIdleTicks = staleDecision.nextIdleTicks;
          if (staleDecision.detach && !detachingStale) {
            detachingStale = true;
            consecutiveIdleTicks = 0;
            last = activity;
            rebase = false;
            void agent
              .detachActiveRun()
              .catch(() => {})
              .finally(() => {
                detachingStale = false;
                if (signal.aborted) return;
                onStaleDetachRef.current?.();
                void restoreQueue(threadId);
                if (!skipReconcile?.()) reconcile();
              });
            return;
          }
          // 本机在跑 / 正在接 / 本机刚点了发送：它收到的就是最新的，等它结束再记基线。
          rebase = true;
          return;
        }
        consecutiveIdleTicks = 0;
        const previous = last;
        last = activity;
        if (rebase || !previous) {
          rebase = false;
          // 服务器在回答、这台却没在跟（刚回到前台、刚打开时那一轮还没开始）：接上。
          // 本机刚跑完一轮（3 秒内）收到的在途 running=true 是本机那一轮的尾声，不重接实时流（否则会清空刚流完的回答）。
          if (activity.running && Date.now() - lastOwnFinishAt > 3000) {
            join("merge", true);
          } else if (!activity.running) {
            // 只记基线不能吞掉服务器已落库的增量：审批/凭据等后台续跑可能在两次 /sync 间隔内开始并结束
            //（running=false，而 local_events seq 已推进，且恰好落在本机 rebase 窗口或跑中轮询窗口）。
            // merge 接入按消息/工具调用 id 去重（不重复已有正文/结果、不清空已有快照），
            // 因此已知基线序号与服务器不一致即做一次 merge 合并，不再依赖「恰好轮询到 running」。
            const baselineSeq = previous?.seq ?? seenBefore;
            const baselineUpdatedAt = previous?.updatedAt;
            const hasBaseline =
              baselineSeq !== null || baselineUpdatedAt != null;
            if (
              hasBaseline &&
              ((baselineSeq !== null && baselineSeq !== activity.seq) ||
                (activity.updatedAt != null &&
                  baselineUpdatedAt !== activity.updatedAt))
            )
              join("merge", false);
          }
          return;
        }
        if (activity.workers !== previous.workers) {
          void queryClient.invalidateQueries({
            queryKey: workerKeys.thread(threadId),
          });
          void queryClient.invalidateQueries({
            queryKey: workerKeys.owner,
          });
        }
        if (activity.inbox !== previous.inbox) void restoreQueue(threadId);
        if (
          activity.seq !== previous.seq ||
          (activity.updatedAt != null &&
            previous.updatedAt != null &&
            activity.updatedAt !== previous.updatedAt) ||
          activity.running
        )
          join("merge", activity.running);
      });
      const offWorkerSignal = subscribeWorkerStatusSignal((signalThreadId) => {
        if (signal.aborted || signalThreadId !== threadId) return;
        void queryClient.invalidateQueries({
          queryKey: workerKeys.thread(threadId),
        });
        void queryClient.invalidateQueries({
          queryKey: workerKeys.owner,
        });
      });
      const offInboxSignal = subscribeInboxAccountSignal((signalThreadId) => {
        if (signal.aborted || (signalThreadId && signalThreadId !== threadId)) {
          return;
        }
        void restoreQueue(threadId);
      });
      return () => {
        if (reconcileTimer) clearTimeout(reconcileTimer);
        if (deferTimer) clearTimeout(deferTimer);
        off();
        offWorkerSignal();
        offInboxSignal();
        subscription.unsubscribe();
      };
    },
  );
  return control;
}
