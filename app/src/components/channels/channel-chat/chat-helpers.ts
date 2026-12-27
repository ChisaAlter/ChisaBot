import type { Message } from "@ag-ui/core";
import { uploadedAttachment } from "@/components/channels/attachment-parts";
import type { Attachment } from "@/lib/chat/attachment-state";
import { reportFrontendResultsFinished } from "@/lib/conversations/frontend-tool-activity";
import { t } from "@/lib/i18n";
import {
  type MessageBranchInfo,
  readMessageBranch,
  sameMessageBranch,
  withMessageBranch,
  withoutMessageBranch,
} from "../../../../../shared/message-branch";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../../../shared/message-timestamp";

export function interruptWaitingKind(
  metadata: Record<string, unknown> | undefined,
): unknown {
  const waiting = metadata?.chisabotWaiting;
  return waiting && typeof waiting === "object"
    ? (waiting as { kind?: unknown }).kind
    : undefined;
}

/**
 * How long a stalled thread join is worth waiting for before it is ended.
 *
 * Ended, not outrun. See `lib/conversations/join-thread.ts` for what a connect left in flight does to the
 * next message sent.
 */
export const JOIN_DEADLINE_MS = 1500;

/**
 * Backstop for a message typed before the runtime agent exists; it must not be discarded.
 */
export const SEND_WITHOUT_RUNTIME_AFTER_MS = 1500;

export type ChannelActivitySignature = {
  agentId: string;
  at: string;
  text: string;
};

export function sameActivity(
  left: ChannelActivitySignature | null,
  right: ChannelActivitySignature | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.agentId === right.agentId &&
    left.at === right.at &&
    left.text === right.text
  );
}

/** Failed frontend handlers do not request a continuation. */
export async function persistFailedFrontendResults(
  threadId: string,
  messages: readonly Message[],
) {
  // Only the last wire segment can still own a relay. Older errors are ordinary history.
  let callAt = -1;
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at];
    if (message?.role === "assistant") {
      if (!message.toolCalls?.length) return;
      callAt = at;
      break;
    }
    if (message?.role === "user") return;
  }
  if (callAt < 0) return false;
  const results = messages
    .slice(callAt + 1)
    .filter((message) => message.role === "tool");
  if (
    !results.some(
      (message) =>
        typeof message.content === "string" &&
        message.content.startsWith("Error:"),
    )
  )
    return;
  await reportFrontendResultsFinished(threadId, results);
  return true;
}

/** 恢复中、手里还什么都没有时画的（骨架）。模块级，免得每次渲染一个新数组。 */
export const EMPTY_MESSAGES: readonly Message[] = [];

export const HISTORY_UNAVAILABLE_NOTICE = "较早的消息暂时无法加载。";

export function channelHistoryNotice({
  restoring,
  messageCount,
  lastMessageAt,
  historyAvailability,
  historyReadFailed = false,
  unreadable,
}: {
  restoring: boolean;
  messageCount: number;
  lastMessageAt: string | null;
  historyAvailability: "ready" | "unavailable";
  historyReadFailed?: boolean;
  unreadable: number;
}): string | null {
  if (restoring) return null;

  /*
   * 只在「什么都没恢复出来」时才说。读取失败但会话里已经有消息（网关快照、刚发出的消息、后台重试
   * 成功的部分）时，多一句「无法加载」只会让人以为丢了东西；后台还会继续重试。
   */
  if (
    historyAvailability === "unavailable" &&
    messageCount === 0 &&
    (historyReadFailed || lastMessageAt !== null)
  ) {
    return HISTORY_UNAVAILABLE_NOTICE;
  }

  if (unreadable > 0) {
    return unreadable === 1
      ? t("history.unreadableOne")
      : t("history.unreadableMany", { count: unreadable });
  }

  return null;
}

/** 一条消息里的文字（多段内容只取文字段）。 */
export function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      part &&
      typeof part === "object" &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

/** 左栏「最后一句」（可能被截短、空白被压过）是不是已经在这段对话里了：比较最后几条机器人消息的开头。 */
export function saysActivity(
  messages: readonly Message[],
  text: string,
): boolean {
  const squash = (value: string) => value.replace(/\s+/g, " ").trim();
  const head = squash(text)
    .replace(/[….]+$/, "")
    .slice(0, 24);
  if (!head) return false;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0 && seen < 3; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    seen += 1;
    if (squash(messageText(message)).startsWith(head)) return true;
  }
  return false;
}

/**
 * Insert missing durable messages before their next shared ID, keeping local content and order.
 * A shorter read can still contain missing turns after unreadable rows are filtered out. Without a
 * following shared anchor, append the missing tail: the store cannot place it among local-only rows.
 * Return the original array when nothing was added so refreshes can wait for the store to catch up.
 */
export function mergeStoredMessages(
  local: Message[],
  stored: Message[],
): Message[] {
  const localById = new Map(local.map((message) => [message.id, message]));
  const seenStored = new Set<string>();
  const before = new Map<string, Message[]>();
  const syncedCreatedAt = new Map<string, string>();
  const syncedBranches = new Map<string, MessageBranchInfo | undefined>();
  let pending: Message[] = [];
  for (const message of stored) {
    if (seenStored.has(message.id)) continue;
    seenStored.add(message.id);
    const existing = localById.get(message.id);
    if (existing) {
      const storedCreatedAt = readMessageCreatedAt(message);
      if (
        storedCreatedAt &&
        storedCreatedAt !== readMessageCreatedAt(existing)
      ) {
        syncedCreatedAt.set(message.id, storedCreatedAt);
      }
      const storedBranch = readMessageBranch(message);
      if (!sameMessageBranch(readMessageBranch(existing), storedBranch)) {
        syncedBranches.set(message.id, storedBranch);
      }
      if (pending.length > 0) before.set(message.id, pending);
      pending = [];
    } else {
      pending.push(message);
    }
  }
  if (
    before.size === 0 &&
    pending.length === 0 &&
    syncedCreatedAt.size === 0 &&
    syncedBranches.size === 0
  ) {
    return local;
  }
  return [
    ...local.flatMap((message) => {
      const stamped = syncedCreatedAt.get(message.id);
      let current = stamped ? withMessageCreatedAt(message, stamped) : message;
      if (syncedBranches.has(message.id)) {
        const branch = syncedBranches.get(message.id);
        current = branch
          ? withMessageBranch(current, branch)
          : withoutMessageBranch(current);
      }
      const prefix = before.get(message.id);
      return prefix ? [...prefix, current] : [current];
    }),
    ...pending,
  ];
}

/**
 * Prepend one contiguous older page. The server cursor already places it before the loaded
 * window, so unlike `mergeStoredMessages` an absence of overlap is the normal case rather than a
 * reason to append. Rows already present (a cached transcript or an overlapping retry) are filtered.
 */
export function prependStoredMessages(
  local: Message[],
  older: Message[],
): Message[] {
  if (older.length === 0) return local;
  const localIds = new Set(local.map((message) => message.id));
  const prepend = older.filter((message) => !localIds.has(message.id));
  return prepend.length === 0 ? local : [...prepend, ...local];
}

/**
 * Merge an anchor-window slice fetched via `?aroundMessageId=` into the loaded transcript while
 * preserving exact chronological order across multiple non-contiguous jumps and keeping the live tail.
 */
export function mergeWindowedMessages(
  local: Message[],
  windowMessages: Message[],
  windowStart: number | undefined,
  orderMap: Map<string, number>,
): Message[] {
  if (windowMessages.length === 0) return local;
  if (typeof windowStart === "number" && windowStart >= 0) {
    for (let i = 0; i < windowMessages.length; i += 1) {
      const msg = windowMessages[i];
      if (msg) orderMap.set(msg.id, windowStart + i);
    }
  }
  const byId = new Map<string, Message>();
  const insertionRank = new Map<string, number>();
  let rank = 0;
  // Place newly fetched older window first when server indices are unknown.
  for (const msg of windowMessages) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
      insertionRank.set(msg.id, rank++);
    }
  }
  let added = false;
  for (const msg of local) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
      insertionRank.set(msg.id, rank++);
    } else {
      // Preserve live local instance if already present (e.g. streaming or annotated state).
      byId.set(msg.id, msg);
    }
  }
  const localIdSet = new Set(local.map((m) => m.id));
  for (const msg of windowMessages) {
    if (!localIdSet.has(msg.id)) {
      added = true;
      break;
    }
  }
  if (!added) return local;
  return Array.from(byId.values()).sort((a, b) => {
    const orderA = orderMap.get(a.id);
    const orderB = orderMap.get(b.id);
    if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
      return orderA - orderB;
    }
    if (orderA !== undefined && orderB === undefined) return -1;
    if (orderA === undefined && orderB !== undefined) return 1;
    return (insertionRank.get(a.id) ?? 0) - (insertionRank.get(b.id) ?? 0);
  });
}

/** What the roster's "last thing said" reads when a message carried no caption. */
export function describeAttachments(
  attachments: readonly Attachment[],
): string {
  if (attachments.length === 1) {
    const { filename } = uploadedAttachment(attachments[0]);
    return filename
      ? t("history.sentFile", { name: filename })
      : t("history.sentAttachment");
  }
  return t("history.sentAttachments", { count: attachments.length });
}

/**
 * One channel's conversation with one coworker.
 *
 * The local agent id is channel-scoped so two channels with the same coworker keep separate
 * durable threads.
 */
export function nextIdleInboxCheck(
  wasRunning: boolean | undefined,
  running: boolean,
): { nextRunning: boolean; shouldFetchInbox: boolean } {
  if (running) return { nextRunning: true, shouldFetchInbox: false };
  if (wasRunning === false) {
    return { nextRunning: false, shouldFetchInbox: false };
  }
  return { nextRunning: false, shouldFetchInbox: true };
}

/** 静默 45s 后触发服务端运行活检（借鉴 CopilotKit/OpenBot watchQuietRun）。 */
export const QUIET_RUN_PROBE_MS = 45_000;

/** 连续不可达达到该次数后终结本地挂起流并提示断连。 */
export const QUIET_RUN_UNANSWERED_LIMIT = 3;

/** 单次活检请求超时，防止 fetch 自身无限挂起。 */
export const QUIET_RUN_PROBE_TIMEOUT_MS = 15_000;

export type QuietRunProbeAction =
  | { kind: "continue"; nextUnanswered: 0 }
  | { kind: "finished"; nextUnanswered: 0 }
  | { kind: "retry"; nextUnanswered: number }
  | { kind: "unreachable"; nextUnanswered: number };

/** 静默 45s 服务端活检响应决策（纯函数，便于回归单测）。 */
export function decideQuietRunProbeAction(
  probeResult: boolean | null | "unsupported",
  unansweredCount: number,
  limit = QUIET_RUN_UNANSWERED_LIMIT,
): QuietRunProbeAction {
  if (probeResult === true) {
    return { kind: "continue", nextUnanswered: 0 };
  }
  if (probeResult === false) {
    return { kind: "finished", nextUnanswered: 0 };
  }
  const nextUnanswered = unansweredCount + 1;
  if (nextUnanswered >= limit) {
    return { kind: "unreachable", nextUnanswered };
  }
  return { kind: "retry", nextUnanswered };
}

export type IdleInboxEpochState = {
  wasRunning: boolean | undefined;
  epoch: number;
};

/**
 * 仅按 running -> idle 边沿与首次挂载对齐收件箱，并用单调 `epoch` 防止乱序返回的旧请求
 * 把 `threadLive` 永久锁死在 `true`；在 `running === false` 稳态下始终收敛为 `false`。
 */
export function applyIdleInboxTick(
  state: IdleInboxEpochState,
  running: boolean,
  onLive: (live: boolean) => void,
  fetchInbox: (epoch: number) => void,
): IdleInboxEpochState {
  const step = nextIdleInboxCheck(state.wasRunning, running);
  const nextEpoch = state.epoch + 1;
  if (running) {
    onLive(true);
    return { wasRunning: step.nextRunning, epoch: nextEpoch };
  }
  if (step.shouldFetchInbox) {
    fetchInbox(nextEpoch);
  } else {
    // 稳态 running: false 直接收敛 threadLive，防止乱序响应遗留卡死。
    onLive(false);
  }
  return { wasRunning: step.nextRunning, epoch: nextEpoch };
}

/** 最后一条用户消息之后已经有回答或工具调用（这一轮机器人已经接着它做了事）。 */
export function turnAnswered(list: readonly Message[]): boolean {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message) continue;
    if (message.role === "user") return false;
    if (message.role === "assistant" || message.role === "tool") return true;
  }
  return false;
}

/**
 * 一次在飞的工具调用替整轮「作证」多久。前端工具有 frontend-tool-activity 的 15 分钟额度；
 * 服务端工具（device_run_shell 最长 620s、后台持有的 computer 调用、MCP）在飞时 AG-UI 流一个字节
 * 都不出，以前没有任何证言——一条超过看门狗静默上限（180s）的设备命令必被掐死（在 PC 上喂
 * `devin login` 的 code 实测连环失败，命令其实还在跑）。对齐同一口径：在飞就从调用开始再授
 * `MAX_TOOL_CREDIT_MS`；更久才算真卡死，静默重新累计照常兜底，只是晚点报。
 */
export const OPEN_TOOL_CALL_CREDIT_MS = 15 * 60_000;

/**
 * 消息里现在有没有「发起了、结果还没回来」的工具调用。
 *
 * 倒序扫：先收集调用之后到的 tool 结果 id，碰到发出调用的那条 assistant 就判定（它的调用
 * 若都有结果，说明在飞的不是这条——更老的空洞是历史遗留，由修复层管，不算本轮在飞）；
 * 碰到 user 说明调用的结果不可能跨过来（结果先于下一轮），同样没有在飞。
 */
export function openToolCallPending(list: readonly Message[]): boolean {
  const answeredCounts = new Map<string, number>();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message) continue;
    if (message.role === "tool") {
      if (typeof message.toolCallId === "string") {
        answeredCounts.set(
          message.toolCallId,
          (answeredCounts.get(message.toolCallId) ?? 0) + 1,
        );
      }
      continue;
    }
    if (message.role === "assistant") {
      const seen = new Map<string, number>();
      return (message.toolCalls ?? []).some((call) => {
        if (call.id == null) return false;
        const index = seen.get(call.id) ?? 0;
        seen.set(call.id, index + 1);
        return (answeredCounts.get(call.id) ?? 0) <= index;
      });
    }
    if (message.role === "user") return false;
  }
  return false;
}
