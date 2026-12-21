import { AsyncLocalStorage } from "node:async_hooks";
import type { Message } from "@ag-ui/client";
import type { Database } from "../db/client";

export const ORIGIN_EXCERPT_LIMIT = 120;

export type OriginMessageRef = {
  id: string;
  shortCode: string;
  excerpt: string;
};

export type OriginMessageCatalog = {
  refs: OriginMessageRef[];
  byId: Map<string, OriginMessageRef>;
  byShortCode: Map<string, OriginMessageRef>;
  latest: OriginMessageRef | null;
};

export type TurnOriginContext = {
  messages: Message[];
  record: (messages: readonly Message[]) => void;
  catalog: () => OriginMessageCatalog;
};

const turnOriginStorage = new AsyncLocalStorage<TurnOriginContext>();

function plainTextOfMessage(message: Pick<Message, "content">): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join(" ");
}

export function normalizeOriginExcerpt(
  text: string | null | undefined,
  limit = ORIGIN_EXCERPT_LIMIT,
): string | null {
  if (typeof text !== "string") return null;
  const cleaned = text
    .replace(/⟦chisabot:[^⟧\n]{0,200}⟧[ \t]*/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > limit
    ? `${cleaned.slice(0, Math.max(1, limit - 1))}…`
    : cleaned;
}

export function isRealUserOriginMessage(message: Message): boolean {
  if (message.role !== "user") return false;
  if (typeof message.id !== "string" || !message.id.trim()) return false;
  if (
    message.id.startsWith("worker-result-") ||
    message.id.startsWith("worker-task-") ||
    message.id.startsWith("bgtool:")
  ) {
    return false;
  }
  const text = plainTextOfMessage(message).trim();
  if (text.startsWith("⟦chisabot:")) return false;
  return true;
}

export function extractOriginExcerptFromMessage(
  message: Message,
  limit = ORIGIN_EXCERPT_LIMIT,
): string | null {
  const normalized = normalizeOriginExcerpt(plainTextOfMessage(message), limit);
  if (normalized) return normalized;
  if (Array.isArray(message.content) && message.content.length > 0) {
    return "[附件]";
  }
  return null;
}

export function buildOriginMessageCatalog(
  messages: readonly Message[],
): OriginMessageCatalog {
  const refs: OriginMessageRef[] = [];
  const byId = new Map<string, OriginMessageRef>();
  const byShortCode = new Map<string, OriginMessageRef>();
  let seq = 0;

  for (const message of messages) {
    if (!isRealUserOriginMessage(message)) continue;
    if (byId.has(message.id)) continue;
    seq += 1;
    const shortCode = `M${seq}`;
    const ref: OriginMessageRef = {
      id: message.id,
      shortCode,
      excerpt: extractOriginExcerptFromMessage(message) ?? "",
    };
    refs.push(ref);
    byId.set(ref.id, ref);
    byShortCode.set(shortCode.toLowerCase(), ref);
  }

  return {
    refs,
    byId,
    byShortCode,
    latest: refs.at(-1) ?? null,
  };
}

/**
 * 确定性解析模型传入的 `originMessageId`（支持 `M1`/`#1`/`1` 短号、精确 UUID 或唯一前缀），
 * 防模型抄错 UUID：无法匹配任何已知真实用户消息时自动回退至最新触发消息。
 */
export function resolveOriginMessageRef(
  catalog: OriginMessageCatalog,
  hint?: string | null,
): OriginMessageRef | null {
  const raw = typeof hint === "string" ? hint.trim() : "";
  if (!raw) return catalog.latest;

  const exact = catalog.byId.get(raw);
  if (exact) return exact;

  const shortMatch = /^(?:m|#)?(\d+)$/i.exec(raw);
  if (shortMatch?.[1]) {
    const byShort = catalog.byShortCode.get(`m${shortMatch[1]}`);
    if (byShort) return byShort;
  }

  if (raw.length >= 6) {
    const prefixMatches = catalog.refs.filter((ref) =>
      ref.id.startsWith(raw),
    );
    if (prefixMatches.length === 1) {
      return prefixMatches[0] ?? null;
    }
  }

  return catalog.latest;
}

/**
 * 在消息历史中定位触发指定 `toolCallId` 的最近一条真实用户消息，供只读工具转后台回投时确定性绑定来源。
 */
export function findOriginMessageForToolCall(
  messages: readonly Message[],
  toolCallId: string,
): OriginMessageRef | null {
  const catalog = buildOriginMessageCatalog(messages);
  let anchorIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (
      message.role === "assistant" &&
      message.toolCalls?.some((call) => call.id === toolCallId)
    ) {
      anchorIndex = index;
      break;
    }
    if (
      message.role === "tool" &&
      (message as Message & { toolCallId?: string }).toolCallId === toolCallId
    ) {
      anchorIndex = index;
      break;
    }
  }
  const searchEnd = anchorIndex >= 0 ? anchorIndex : messages.length;
  for (let index = searchEnd - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || !isRealUserOriginMessage(message)) continue;
    return catalog.byId.get(message.id) ?? null;
  }
  return catalog.latest;
}

export function formatOriginShortCodeHint(
  messages: readonly Message[],
  catalog?: OriginMessageCatalog,
): string {
  const activeCatalog = catalog ?? buildOriginMessageCatalog(messages);
  const refs: OriginMessageRef[] = [];
  for (const message of messages) {
    if (!isRealUserOriginMessage(message)) continue;
    const found = activeCatalog.byId.get(message.id);
    if (found) refs.push(found);
  }
  if (!refs.length) return "";
  // 系统提示严禁拼入裸用户自由文本：仅输出结构化短号 -> 消息 ID 与角色映射，原话保留在消息数据层。
  const lines = refs.map(
    (ref) => `- ${ref.shortCode} -> messageId=${ref.id} (role=user)`,
  );
  return [
    "本批用户消息引用短号映射（仅含结构化短号、消息 ID 与角色，不含正文；调用 delegate_task 派生独立后台任务时，可通过 originMessageId 传入对应短号精准绑定来源；不传则默认绑定最新一条用户消息）：",
    ...lines,
  ].join("\n");
}

export function createTurnOriginContext(
  initialMessages: readonly Message[] = [],
): TurnOriginContext {
  const messages = [...initialMessages];
  const seenIds = new Set(messages.map((message) => message.id));
  return {
    messages,
    record(incoming) {
      for (const message of incoming) {
        if (!message?.id || seenIds.has(message.id)) continue;
        seenIds.add(message.id);
        messages.push(message);
      }
    },
    catalog() {
      return buildOriginMessageCatalog(messages);
    },
  };
}

export function withTurnOriginContext<T>(
  context: TurnOriginContext,
  run: () => T,
): T {
  return turnOriginStorage.run(context, run);
}

export function currentTurnOriginContext(): TurnOriginContext | undefined {
  return turnOriginStorage.getStore();
}

export type WorkerOriginSnapshot = {
  id: string;
  title: string;
  parent_thread_id: string;
  status: string;
  origin_message_id?: string | null;
  origin_message_excerpt?: string | null;
  source_kind?: string | null;
  demoted_from_run_id?: string | null;
  demoted_by_message_id?: string | null;
  demotion_mode?: string | null;
  adopted_dsh_session_id?: string | null;
  adopted_local_agent_task_id?: string | null;
};

export function buildWorkerOriginMetadata(worker: WorkerOriginSnapshot) {
  const originMessageId = worker.origin_message_id ?? null;
  const originMessageExcerpt = worker.origin_message_excerpt ?? null;
  return {
    workerId: worker.id,
    title: worker.title,
    originTaskId: worker.id,
    originTaskTitle: worker.title,
    originMessageId,
    originMessageExcerpt,
    replyToMessageId: originMessageId,
    replyToExcerpt: originMessageExcerpt,
  };
}

export function buildWorkerDeliveryMetadata(worker: WorkerOriginSnapshot) {
  const origin = buildWorkerOriginMetadata(worker);
  const deliveryId = `worker-result-${worker.id}`;
  return {
    deliveryId,
    messageMetadata: {
      deliveryId,
      ...(origin.replyToMessageId
        ? { replyToMessageId: origin.replyToMessageId }
        : {}),
      ...(origin.replyToExcerpt
        ? { replyToExcerpt: origin.replyToExcerpt }
        : {}),
      originTaskId: origin.originTaskId,
      originTaskTitle: origin.originTaskTitle,
      chisabotWorkerResult: {
        deliveryId,
        workerId: worker.id,
        title: worker.title,
        status: worker.status,
        originMessageId: origin.originMessageId,
        originMessageExcerpt: origin.originMessageExcerpt,
      },
    },
    forwardedProps: {
      chisabotWorkerDelivery: {
        deliveryId,
        id: worker.id,
        workerId: worker.id,
        title: worker.title,
        originMessageId: origin.originMessageId,
        originMessageExcerpt: origin.originMessageExcerpt,
      },
    },
  };
}

export type DecisionOriginMetadata = {
  originTaskId?: string;
  originTaskTitle?: string;
  replyToMessageId?: string;
  replyToExcerpt?: string;
};

/** 从 forwardedProps / chisabotWorker 提取标准来源归属（审批、提问、挂起通用）。 */
export function extractDecisionOriginFromForwardedProps(
  forwardedProps: unknown,
): DecisionOriginMetadata {
  if (
    !forwardedProps ||
    typeof forwardedProps !== "object" ||
    Array.isArray(forwardedProps)
  ) {
    return {};
  }
  const props = forwardedProps as Record<string, unknown>;
  const worker =
    props.chisabotWorker &&
    typeof props.chisabotWorker === "object" &&
    !Array.isArray(props.chisabotWorker)
      ? (props.chisabotWorker as Record<string, unknown>)
      : undefined;
  const originTaskId =
    typeof props.originTaskId === "string" && props.originTaskId.trim()
      ? props.originTaskId.trim()
      : typeof worker?.workerId === "string" && worker.workerId.trim()
        ? worker.workerId.trim()
        : typeof worker?.id === "string" && worker.id.trim()
          ? worker.id.trim()
          : undefined;
  const originTaskTitle =
    typeof props.originTaskTitle === "string" && props.originTaskTitle.trim()
      ? props.originTaskTitle.trim()
      : typeof worker?.title === "string" && worker.title.trim()
        ? worker.title.trim()
        : undefined;
  const replyToMessageId =
    typeof props.replyToMessageId === "string" && props.replyToMessageId.trim()
      ? props.replyToMessageId.trim()
      : typeof props.originMessageId === "string" &&
          props.originMessageId.trim()
        ? props.originMessageId.trim()
        : typeof worker?.originMessageId === "string" &&
            worker.originMessageId.trim()
          ? worker.originMessageId.trim()
          : undefined;
  const replyToExcerpt =
    typeof props.replyToExcerpt === "string" && props.replyToExcerpt.trim()
      ? props.replyToExcerpt.trim()
      : typeof props.originMessageExcerpt === "string" &&
          props.originMessageExcerpt.trim()
        ? props.originMessageExcerpt.trim()
        : typeof worker?.originMessageExcerpt === "string" &&
            worker.originMessageExcerpt.trim()
          ? worker.originMessageExcerpt.trim()
          : undefined;
  return {
    ...(originTaskId ? { originTaskId } : {}),
    ...(originTaskTitle ? { originTaskTitle } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(replyToExcerpt ? { replyToExcerpt } : {}),
  };
}

/**
 * 解析后台任务或当前审批上下文的持久化来源归属（含 parentThreadId），
 * 供确认卡片与待回答提问写入读取模型时统一调用。
 */
export async function resolveWorkerDecisionOrigin(
  database: Database,
  ownerUserId: string,
  threadId: string | null | undefined,
  forwardedProps?: unknown,
): Promise<DecisionOriginMetadata & { parentThreadId?: string }> {
  const fromProps = extractDecisionOriginFromForwardedProps(forwardedProps);
  let originTaskId = fromProps.originTaskId;
  let originTaskTitle = fromProps.originTaskTitle;
  let replyToMessageId = fromProps.replyToMessageId;
  let replyToExcerpt = fromProps.replyToExcerpt;
  let parentThreadId: string | undefined;
  if (typeof threadId === "string" && threadId.startsWith("worker-")) {
    const workerId = threadId.slice("worker-".length);
    originTaskId ??= workerId;
    try {
      const [workerRow] = await database.$client.unsafe<
        {
          id: string;
          title: string | null;
          parent_thread_id: string | null;
          origin_message_id: string | null;
          origin_message_excerpt: string | null;
        }[]
      >(
        "SELECT id, title, parent_thread_id, origin_message_id, origin_message_excerpt FROM chisabot_workers WHERE id = $1 AND owner_user_id = $2 LIMIT 1",
        [workerId, ownerUserId],
      );
      if (workerRow) {
        originTaskId ??= workerRow.id;
        originTaskTitle ??= workerRow.title ?? undefined;
        replyToMessageId ??= workerRow.origin_message_id ?? undefined;
        replyToExcerpt ??= workerRow.origin_message_excerpt ?? undefined;
        parentThreadId = workerRow.parent_thread_id ?? undefined;
      }
    } catch {
      // 隔离测试无 chisabot_workers 表时退回 forwardedProps。
    }
  }
  return {
    ...(originTaskId ? { originTaskId } : {}),
    ...(originTaskTitle ? { originTaskTitle } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(replyToExcerpt ? { replyToExcerpt } : {}),
    ...(parentThreadId ? { parentThreadId } : {}),
  };
}

export function buildWorkerLaunchForwardedProps(worker: WorkerOriginSnapshot) {
  const origin = buildWorkerOriginMetadata(worker);
  return {
    chisabotWorker: {
      id: worker.id,
      workerId: worker.id,
      title: worker.title,
      parentThreadId: worker.parent_thread_id,
      originMessageId: origin.originMessageId,
      originMessageExcerpt: origin.originMessageExcerpt,
      ...(worker.source_kind ? { originKind: worker.source_kind } : {}),
      ...(worker.demotion_mode ? { demotionMode: worker.demotion_mode } : {}),
      ...(worker.adopted_dsh_session_id
        ? { adoptedDshSessionId: worker.adopted_dsh_session_id }
        : {}),
      ...(worker.adopted_local_agent_task_id
        ? { adoptedLocalAgentTaskId: worker.adopted_local_agent_task_id }
        : {}),
    },
    ...(worker.adopted_dsh_session_id
      ? { adoptedDshSessionId: worker.adopted_dsh_session_id }
      : {}),
    originTaskId: origin.originTaskId,
    originTaskTitle: origin.originTaskTitle,
    ...(origin.replyToMessageId
      ? {
          replyToMessageId: origin.replyToMessageId,
          originMessageId: origin.originMessageId,
        }
      : {}),
    ...(origin.replyToExcerpt
      ? {
          replyToExcerpt: origin.replyToExcerpt,
          originMessageExcerpt: origin.originMessageExcerpt,
        }
      : {}),
  };
}

export function attachWorkerWaitingOrigin(
  waiting: Record<string, unknown>,
  worker: WorkerOriginSnapshot,
) {
  const origin = buildWorkerOriginMetadata(worker);
  Object.assign(waiting, {
    originTaskId: origin.originTaskId,
    originTaskTitle: origin.originTaskTitle,
    ...(origin.originMessageId
      ? {
          originMessageId: origin.originMessageId,
          replyToMessageId: origin.originMessageId,
        }
      : {}),
    ...(origin.originMessageExcerpt
      ? {
          originMessageExcerpt: origin.originMessageExcerpt,
          replyToExcerpt: origin.originMessageExcerpt,
        }
      : {}),
  });
  return origin;
}
