import type { Message } from "@ag-ui/core";
import { useCallback, useSyncExternalStore } from "react";
import { draftFilesAccepted, draftFilesSubmitting } from "../chat/ui-memory";
import { type ClientOptions, tryClient } from "../client";

export type InboxMessage = Message & {
  metadata?: {
    chisabotInbox?: { skillIds?: string[]; skillInstructions?: string[] };
  };
};
export type InboxDraft = { message: InboxMessage; skillIds?: string[] };

/** Display text only; the original typed message remains the send payload. */
export function inboxMessageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
}

/**
 * 机器人回答期间又发来的消息（DESIGN.md §38.1；服务器那边是 server/src/thread-inbox.ts）。
 *
 * 发送时如果机器人正在回答，消息不进 会话客户端 的消息列表，而是 POST 到这个对话的收件箱，界面在消息
 * 列表末尾画一个淡一点的「已排队」气泡。正在跑的那一轮在下一步把它读进去，服务器推一张消息快照，
 * 这条消息出现在对话记录里它被读到的位置——排队气泡消失，那条消息下面淡出一个「已读取」。
 * 运行结束时还在排队的（入队和结束撞上了），由客户端按普通消息发出去，不会丢。
 */
export type QueuedStatus = "sending" | "queued" | "paused" | "failed";
export type QueuedSteerAction = "cut" | "next-step" | "segment-cut" | "queued";
export type QueuedMessage = {
  id: string;
  text: string;
  message?: InboxMessage;
  skillIds?: string[];
  status: QueuedStatus;
  deliveryMode?: "steer" | "queue";
  steerAction?: QueuedSteerAction;
  /** 发送失败时保留的真实错误原因，便于用户排查或编辑后重试。 */
  error?: string;
  at: number;
  /**
   * 别的设备排的（全端同步，DESIGN.md §42）：这里只显示，回答结束时不由这台设备补发——补发只归排它的那台，
   * 否则两台设备会把同一条各发一遍。
   */
  remote?: boolean;
  kind?: "message" | "worker_result";
};

/** 这台设备（这个浏览器）自己排过的消息 id，用来区分「我排的」和「别的设备排的」。 */
const OWN_KEY = "chisabot-inbox-own";
function ownIds(): string[] {
  try {
    const raw = window.localStorage.getItem(OWN_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list)
      ? list.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}
function rememberOwn(id: string) {
  try {
    window.localStorage.setItem(
      OWN_KEY,
      JSON.stringify(
        [...ownIds().filter((other) => other !== id), id].slice(-200),
      ),
    );
  } catch {
    // 存不了：最坏是刷新后这条被当作别的设备排的，不补发（服务器那一轮仍会读到它）。
  }
}

const queues = new Map<string, QueuedMessage[]>();
/** 刚被读进去的消息 id → 读到的时间（「已读取」标记几秒后淡出）。 */
const readAt = new Map<string, number>();
const readMarkListeners = new Map<string, Set<() => void>>();
const listeners = new Set<() => void>();
const EMPTY: QueuedMessage[] = [];

function emit() {
  for (const listener of listeners) listener();
}

function subscribeReadMark(messageId: string, listener: () => void) {
  let bucket = readMarkListeners.get(messageId);
  if (!bucket) {
    bucket = new Set();
    readMarkListeners.set(messageId, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = readMarkListeners.get(messageId);
    current?.delete(listener);
    if (current && current.size === 0) readMarkListeners.delete(messageId);
  };
}

function notifyReadMark(messageId: string) {
  const bucket = readMarkListeners.get(messageId);
  if (!bucket) return;
  for (const listener of [...bucket]) listener();
}

function isReadMarked(messageId: string): boolean {
  const at = readAt.get(messageId);
  return at !== undefined && Date.now() - at < 6_000;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(threadId: string, next: QueuedMessage[]) {
  if (next.length) queues.set(threadId, next);
  else queues.delete(threadId);
  emit();
}

/** Store changes for code outside React (the inbox flush watches for a person's retry). */
export function subscribeQueued(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * A drained turn whose send failed before the server admitted it: the rows go back to the queue as
 * failed, with their files, in the order they were sent. Failed rows are never sent on their own;
 * the person's 「重试」 re-queues them and the next idle flush carries them.
 */
export function restoreFailedQueue(
  threadId: string,
  items: readonly QueuedMessage[],
) {
  if (!items.length) return;
  const ids = new Set(items.map((item) => item.id));
  set(threadId, [
    ...items.map((item) => ({ ...item, status: "failed" as const })),
    ...queuedFor(threadId).filter((other) => !ids.has(other.id)),
  ]);
}

export function queuedFor(
  threadId: string | null | undefined,
): QueuedMessage[] {
  return (threadId && queues.get(threadId)) || EMPTY;
}

export function useQueuedMessages(
  threadId: string | null | undefined,
): QueuedMessage[] {
  return useSyncExternalStore(
    subscribe,
    () => queuedFor(threadId),
    () => EMPTY,
  );
}

/** 「已读取」标记要不要画（读到后 6 秒内），按单条 messageId 分桶订阅避免全局广播重渲。 */
export function useReadMark(messageId: string): boolean {
  const subscribeForMessage = useCallback(
    (listener: () => void) => subscribeReadMark(messageId, listener),
    [messageId],
  );
  return useSyncExternalStore(
    subscribeForMessage,
    () => isReadMarked(messageId),
    () => false,
  );
}

/** How long a send typed during Stop waits for the stopped turn to wind down (CB-104). */
export const STOPPING_WAIT_MS = 10_000;
const STOPPING_POLL_MS = 250;

const api = (threadId: string) =>
  `/api/conversations/threads/${encodeURIComponent(threadId)}/inbox`;

/**
 * 机器人正在回答时发一条：进收件箱。返回 "queued" = 已排队；"send" = 那一轮刚好已经结束，调用方照常发送。
 * 失败（网络、排队满）时气泡标成失败，可以重试或撤回。
 */
export async function queueMessage(
  threadId: string,
  draft: string | InboxDraft,
  id: string = typeof draft === "string"
    ? crypto.randomUUID()
    : draft.message.id,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> & {
    mode?: "steer" | "queue";
  } = {},
): Promise<"queued" | "send" | "failed"> {
  const mode = options.mode ?? "steer";
  const text =
    typeof draft === "string" ? draft : inboxMessageText(draft.message);
  const item: QueuedMessage = {
    id,
    text,
    ...(typeof draft === "string"
      ? {}
      : {
          message: { ...draft.message, id } as InboxMessage,
          skillIds: draft.skillIds,
        }),
    status: "sending",
    deliveryMode: mode,
    at: Date.now(),
  };
  rememberOwn(id);
  set(threadId, [
    ...queuedFor(threadId).filter((other) => other.id !== id),
    item,
  ]);
  const update = (
    status: QueuedStatus,
    extra?: {
      deliveryMode?: "steer" | "queue";
      steerAction?: QueuedSteerAction;
      error?: string;
    },
  ) =>
    set(
      threadId,
      queuedFor(threadId).map((other) => {
        if (other.id !== id) return other;
        const { error: _prevError, ...rest } = other;
        return { ...rest, status, ...extra };
      }),
    );
  try {
    await draftFilesSubmitting(item.message?.content, threadId);
    const post = async () => {
      const baseBody =
        typeof draft === "string"
          ? { id, text }
          : { id, message: item.message, skillIds: item.skillIds };
      const response = await tryClient(api(threadId), {
        ...options,
        method: "POST",
        body: { ...baseBody, mode },
      });
      if (!response.ok) {
        const failedBody = (await response.json().catch(() => null)) as {
          error?: unknown;
          message?: unknown;
        } | null;
        const serverMessage =
          typeof failedBody?.error === "string" && failedBody.error.trim()
            ? failedBody.error.trim()
            : typeof failedBody?.message === "string" &&
                failedBody.message.trim()
              ? failedBody.message.trim()
              : response.status === 409
                ? "待发送插话已满或状态冲突，请稍后重试。"
                : `发送失败（HTTP ${response.status}）`;
        throw new Error(serverMessage);
      }
      const body = (await response.json()) as {
        queued?: boolean;
        status?: string;
        stopping?: boolean;
        mode?: "steer" | "queue";
        steerAction?: QueuedSteerAction;
      } | null;
      if (!body || typeof body.queued !== "boolean")
        throw new Error("服务端返回了无效的收件箱响应");
      return body;
    };
    let body = await post();
    // CB-104: typed after Stop while the turn is still winding down. The user's intent is explicit,
    // so it is never parked: wait for the turn to end, then the caller sends it as a fresh turn.
    const waitUntil = Date.now() + STOPPING_WAIT_MS;
    while (
      body.stopping &&
      Date.now() < waitUntil &&
      !options.signal?.aborted
    ) {
      await new Promise((resolve) => setTimeout(resolve, STOPPING_POLL_MS));
      body = await post();
    }
    // A confirmed withdrawal can finish before the original POST response arrives.
    if (!queuedFor(threadId).some((other) => other.id === id)) return "queued";
    if (!body.queued) {
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      return "send";
    }
    if (["read", "answered", "withdrawn", "merged"].includes(body.status ?? ""))
      markRead(threadId, id);
    else
      update(
        ["paused", "owed", "stopped"].includes(body.status ?? "")
          ? "paused"
          : "queued",
        {
          ...(body.mode ? { deliveryMode: body.mode } : {}),
          ...(body.steerAction ? { steerAction: body.steerAction } : {}),
        },
      );
    draftFilesAccepted(item.message?.content);
    return "queued";
  } catch (reason) {
    const message =
      reason instanceof Error && reason.message.trim()
        ? reason.message.trim()
        : "网络异常，消息未发出";
    update("failed", { error: message });
    return "failed";
  }
}

export async function patchInboxMessage(
  threadId: string,
  payload:
    | { id: string; action: "steer" | "remove" }
    | { id: string; action: "edit"; text: string },
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<{ ok: boolean; steerAction?: QueuedSteerAction }> {
  try {
    const response = await tryClient(api(threadId), {
      ...options,
      method: "PATCH",
      body: payload,
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as {
      ok?: boolean;
      withdrawn?: boolean;
      steerAction?: QueuedSteerAction;
      item?: {
        id: string;
        status?: string;
        deliveryMode?: "steer" | "queue";
        message?: InboxMessage;
      };
    } | null;
    if (payload.action === "remove") {
      if (body?.withdrawn === true) {
        set(
          threadId,
          queuedFor(threadId).filter((other) => other.id !== payload.id),
        );
        return { ok: true };
      }
      return { ok: false };
    }
    if (payload.action === "edit") {
      const trimmed = payload.text.trim();
      set(
        threadId,
        queuedFor(threadId).map((other) =>
          other.id === payload.id
            ? {
                ...other,
                text: trimmed,
                ...(body?.item?.message
                  ? { message: body.item.message }
                  : other.message
                    ? {
                        message: {
                          ...other.message,
                          content: trimmed,
                        } as InboxMessage,
                      }
                    : {}),
              }
            : other,
        ),
      );
      return { ok: true };
    }
    set(
      threadId,
      queuedFor(threadId).map((other) =>
        other.id === payload.id
          ? {
              ...other,
              deliveryMode: "steer",
              ...(body?.steerAction ? { steerAction: body.steerAction } : {}),
            }
          : other,
      ),
    );
    return {
      ok: true,
      ...(body?.steerAction ? { steerAction: body.steerAction } : {}),
    };
  } catch {
    return { ok: false };
  }
}

/** 本地编辑一条发送失败的插话，供用户修改后直接重试，不发服务端 PATCH。 */
export function updateLocalFailedMessage(
  threadId: string,
  id: string,
  nextText: string,
): boolean {
  const trimmed = nextText.trim();
  if (!trimmed) return false;
  const current = queuedFor(threadId);
  let updated = false;
  const next = current.map((other) => {
    if (other.id !== id || other.status !== "failed") return other;
    updated = true;
    if (!other.message) {
      return { ...other, text: trimmed };
    }
    const content = other.message.content;
    const nextContent = Array.isArray(content)
      ? [
          { type: "text" as const, text: trimmed },
          ...content.filter(
            (part) =>
              !(
                part &&
                typeof part === "object" &&
                "type" in part &&
                part.type === "text"
              ),
          ),
        ]
      : trimmed;
    return {
      ...other,
      text: trimmed,
      message: { ...other.message, content: nextContent } as InboxMessage,
    };
  });
  if (updated) set(threadId, next);
  return updated;
}

export type WithdrawResult = {
  withdrawn: boolean;
  /** 服务端明确回应 withdrawn: false（消息已被 AI 读取，而非网络异常）。 */
  alreadyRead: boolean;
};

/** 撤回一条还没被读到的（返回详细状态；服务端明确返回 withdrawn: false 时自动对账队列）。 */
export async function withdrawMessageDetailed(
  threadId: string,
  id: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<WithdrawResult> {
  const item = queuedFor(threadId).find((other) => other.id === id);
  if (!item) return { withdrawn: false, alreadyRead: false };
  try {
    const response = await tryClient(
      `${api(threadId)}?id=${encodeURIComponent(id)}`,
      { ...options, method: "DELETE" },
    );
    const body = response.ok
      ? ((await response.json()) as { withdrawn?: unknown } | null)
      : null;
    const withdrawn = body?.withdrawn === true;
    if (withdrawn) {
      set(
        threadId,
        queuedFor(threadId).filter((other) => other.id !== id),
      );
      return { withdrawn: true, alreadyRead: false };
    }
    const alreadyRead = response.ok && body?.withdrawn === false;
    if (alreadyRead) {
      void restoreQueue(threadId, options);
    }
    return { withdrawn: false, alreadyRead };
  } catch {
    return { withdrawn: false, alreadyRead: false };
  }
}

/** 撤回一条还没被读到的。服务器那边已经读了就撤不回（返回 false，气泡等快照来了自己消失）。 */
export async function withdrawMessage(
  threadId: string,
  id: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<boolean> {
  const result = await withdrawMessageDetailed(threadId, id, options);
  return result.withdrawn;
}

/** 这条已经出现在对话记录里了：从排队里拿掉，挂几秒「已读取」。 */
export function markRead(threadId: string, id: string) {
  const stamped = Date.now();
  readAt.set(id, stamped);
  notifyReadMark(id);
  const current = queuedFor(threadId);
  const next = current.filter((other) => other.id !== id);
  if (next.length !== current.length) set(threadId, next);
  setTimeout(() => {
    if (readAt.get(id) !== stamped) return;
    readAt.delete(id);
    notifyReadMark(id);
  }, 6_100);
}

/** 运行结束、还在排队的：交给调用方当普通消息发出去，并从排队里拿掉。 */
export function takeQueued(threadId: string): QueuedMessage[] {
  const taken = queuedFor(threadId).filter(
    (item) => item.status === "queued" && !item.remote,
  );
  if (taken.length)
    set(
      threadId,
      queuedFor(threadId).filter(
        (item) => item.status !== "queued" || item.remote,
      ),
    );
  return taken;
}

export type InboxState = {
  running: boolean;
  paused?: boolean;
  items: {
    id: string;
    status: string;
    kind: string;
    deliveryMode?: "steer" | "queue";
    message: { content?: unknown; metadata?: InboxMessage["metadata"] };
  }[];
};

/** 打开对话时、以及同步发现收件箱变了时：另一台设备 / 刷新前排的队还在服务器上，接回来（别的设备排的标 remote）。 */
export async function restoreQueue(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<InboxState | null> {
  const state = await inboxState(threadId, options);
  if (state) applyInboxState(threadId, state);
  return state;
}

/**
 * The message a queued row may keep in the browser. A background worker result is sent by id from
 * the server's inbox, so the browser keeps only its one-line summary: the full private result never
 * enters the queue store (or anything that serializes it).
 */
function visibleMessage(item: InboxState["items"][number]): {
  message?: InboxMessage;
} {
  return item.kind === "worker_result"
    ? {}
    : { message: item.message as InboxMessage };
}

/** Reconcile local and remote ownership without promoting a durable pause back to queued. */
export function applyInboxState(threadId: string, state: InboxState) {
  const current = queuedFor(threadId);
  const own = new Set(ownIds());
  const active = new Map(
    state.items
      .filter(
        (item) =>
          ["queued", "paused", "owed", "stopped"].includes(item.status) &&
          (item.kind === "message" ||
            (item.kind === "worker_result" &&
              (state.paused || item.status !== "queued"))),
      )
      .map((item) => [item.id, item]),
  );
  const known = new Set(state.items.map((item) => item.id));
  const next: QueuedMessage[] = [];
  for (const old of current) {
    const item = active.get(old.id);
    if (item) {
      const { message: _held, ...rest } = old;
      next.push({
        ...rest,
        ...visibleMessage(item),
        skillIds: item.message.metadata?.chisabotInbox?.skillIds,
        ...(item.deliveryMode ? { deliveryMode: item.deliveryMode } : {}),
        // A failed send stays failed until the person retries it; the server still holding the
        // row as queued must not turn it back into something this tab sends on its own.
        status:
          old.status === "failed"
            ? "failed"
            : item.status === "queued" && !state.paused
              ? "queued"
              : "paused",
      });
      active.delete(old.id);
    } else if (!known.has(old.id) && !old.remote) {
      next.push(
        state.paused && old.status === "queued"
          ? { ...old, status: "paused" }
          : old,
      );
    }
  }
  for (const item of active.values()) {
    const content = inboxMessageText(item.message);
    const text =
      item.kind === "worker_result"
        ? content.replace(/^⟦chisabot:[^⟧]*⟧\s*/, "").split("\n")[0] ||
          "后台任务结果"
        : content;
    if (text || Array.isArray(item.message.content))
      next.push({
        id: item.id,
        text,
        ...visibleMessage(item),
        skillIds: item.message.metadata?.chisabotInbox?.skillIds,
        ...(item.deliveryMode ? { deliveryMode: item.deliveryMode } : {}),
        kind: item.kind === "worker_result" ? "worker_result" : "message",
        status: item.status === "queued" && !state.paused ? "queued" : "paused",
        at: Date.now(),
        ...(own.has(item.id) ? {} : { remote: true }),
      });
  }
  // CB-104: held items read in the order they were sent (a read-then-held one was re-added last).
  const order = new Map(state.items.map((item, index) => [item.id, index]));
  next.sort(
    (a, b) =>
      (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
  // CB-104: a supplement held by Stop got no reply — it must not keep a 「已读取」 mark.
  for (const item of next)
    if (item.status === "paused" && readAt.delete(item.id))
      notifyReadMark(item.id);
  if (JSON.stringify(next) !== JSON.stringify(current)) set(threadId, next);
}

/**
 * 收件箱读数里「这一段还在进行」只认 `running`（QA #519 r2 P2-2）。
 *
 * `paused` 不是「等人续」：服务端只在用户按停止、或这一轮出错 / 被 watchdog 判停滞时把收件箱暂停
 * （`inbox.pause`，留住没读的补充消息）。把它当进行中，停下的那一轮会一直挂着干活卡、计时还在走，
 * 停滞的那一轮同时出现干活卡和「重试」。真正等人的三种情况不靠它：等待一步 / 工具续来时 running 为 true，
 * 等审批 / 确认由 transcript 自己看审批收件箱（awaitingPerson）。
 */
export function inboxLive(
  state: Pick<InboxState, "running" | "paused"> | null | undefined,
): boolean {
  return state?.running === true;
}

export async function inboxState(
  threadId: string,
  options: Pick<ClientOptions, "signal" | "timeoutMs"> = {},
): Promise<InboxState | null> {
  try {
    const response = await tryClient(api(threadId), options);
    if (!response.ok) return null;
    const state = (await response.json()) as InboxState;
    return state &&
      typeof state.running === "boolean" &&
      (state.paused === undefined || typeof state.paused === "boolean") &&
      Array.isArray(state.items) &&
      state.items.every(
        (item) =>
          item &&
          typeof item.id === "string" &&
          typeof item.status === "string" &&
          typeof item.kind === "string" &&
          item.message &&
          typeof item.message === "object",
      )
      ? state
      : null;
  } catch {
    return null;
  }
}

/** UI sends a request to the mounted channel; it owns full-turn guards and model settings. */
export function sendPausedMessage(threadId: string, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let handled = false;
    window.dispatchEvent(
      new CustomEvent("chisabot-send-paused", {
        detail: {
          threadId,
          id,
          accept: (run: () => Promise<unknown>) => {
            if (handled) return;
            handled = true;
            void run().then(() => resolve(), reject);
          },
        },
      }),
    );
    if (!handled) reject(new Error("请先打开这个对话，再发送保留的消息。"));
  });
}
