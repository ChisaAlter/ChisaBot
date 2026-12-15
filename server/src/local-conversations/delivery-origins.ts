import type { Message } from "@ag-ui/client";
import { isWorkerResult } from "../thread-inbox";

export type AssistantDeliveryOriginItem = {
  deliveryId: string;
  workerId: string;
  title: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  replyToMessageId: string | null;
  replyToExcerpt: string | null;
};

export type AssistantOriginMetadata = {
  deliveryId?: string;
  replyToMessageId?: string;
  replyToExcerpt?: string;
  originTaskId?: string;
  originTaskTitle?: string;
  originDeliveries?: AssistantDeliveryOriginItem[];
};

function parseDeliveryOriginRecord(
  record: Record<string, unknown> | undefined,
  fallbackDeliveryId?: string,
): AssistantDeliveryOriginItem | null {
  if (!record) return null;
  const nested =
    record.chisabotWorkerResult &&
    typeof record.chisabotWorkerResult === "object" &&
    !Array.isArray(record.chisabotWorkerResult)
      ? (record.chisabotWorkerResult as Record<string, unknown>)
      : record.chisabotBackgroundToolResult &&
          typeof record.chisabotBackgroundToolResult === "object" &&
          !Array.isArray(record.chisabotBackgroundToolResult)
        ? (record.chisabotBackgroundToolResult as Record<string, unknown>)
        : undefined;
  const pickStr = (
    ...candidates: (unknown | undefined)[]
  ): string | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
    return undefined;
  };
  const replyToMessageId = pickStr(
    record.replyToMessageId,
    record.originMessageId,
    nested?.replyToMessageId,
    nested?.originMessageId,
  );
  const replyToExcerpt = pickStr(
    record.replyToExcerpt,
    record.originMessageExcerpt,
    nested?.replyToExcerpt,
    nested?.originMessageExcerpt,
  );
  const workerId = pickStr(
    record.originTaskId,
    record.workerId,
    nested?.workerId,
    record.id,
    fallbackDeliveryId,
  );
  const title = pickStr(
    record.originTaskTitle,
    record.title,
    nested?.title,
    nested?.toolName ? `后台工具「${String(nested.toolName)}」` : undefined,
  );
  const deliveryId = pickStr(
    record.deliveryId,
    nested?.deliveryId,
    fallbackDeliveryId,
    workerId ? `worker-result-${workerId}` : undefined,
  );
  if (!replyToMessageId && !replyToExcerpt && !workerId && !title) {
    return null;
  }
  return {
    deliveryId: deliveryId ?? workerId ?? "delivery",
    workerId: workerId ?? deliveryId ?? "worker",
    title: title ?? "后台任务",
    originMessageId: replyToMessageId ?? null,
    originMessageExcerpt: replyToExcerpt ?? null,
    replyToMessageId: replyToMessageId ?? null,
    replyToExcerpt: replyToExcerpt ?? null,
  };
}

function toAssistantOriginMetadata(
  item: AssistantDeliveryOriginItem,
  extras?: readonly AssistantDeliveryOriginItem[],
): AssistantOriginMetadata {
  return {
    deliveryId: item.deliveryId,
    ...(item.replyToMessageId
      ? { replyToMessageId: item.replyToMessageId }
      : {}),
    ...(item.replyToExcerpt ? { replyToExcerpt: item.replyToExcerpt } : {}),
    originTaskId: item.workerId,
    originTaskTitle: item.title,
    ...(extras && extras.length > 1
      ? { originDeliveries: extras.map((entry) => ({ ...entry })) }
      : {}),
  };
}

/**
 * 提取本批全部后台任务 / 后台只读工具回流的独立交付来源列表（按交付顺序），
 * 严禁把批量回流的多个 worker 合并覆盖成最后一条用户消息。
 */
export function extractDeliveryOrigins(
  forwardedProps: unknown,
  messages?: readonly Message[],
): AssistantDeliveryOriginItem[] {
  const out: AssistantDeliveryOriginItem[] = [];
  const seen = new Set<string>();
  const push = (item: AssistantDeliveryOriginItem | null) => {
    if (!item || seen.has(item.deliveryId)) return;
    seen.add(item.deliveryId);
    out.push(item);
  };

  if (
    forwardedProps &&
    typeof forwardedProps === "object" &&
    !Array.isArray(forwardedProps)
  ) {
    const props = forwardedProps as Record<string, unknown>;
    const delivery =
      props.chisabotWorkerDelivery &&
      typeof props.chisabotWorkerDelivery === "object" &&
      !Array.isArray(props.chisabotWorkerDelivery)
        ? (props.chisabotWorkerDelivery as Record<string, unknown>)
        : undefined;
    push(parseDeliveryOriginRecord(delivery));
  }

  if (messages?.length) {
    // 收集末尾连续的后台交付消息（遇到普通用户消息即停），按原始入队顺序输出。
    const trailingDeliveries: Message[] = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "user") continue;
      if (!isWorkerResult(message)) break;
      trailingDeliveries.push(message);
    }
    trailingDeliveries.reverse();
    for (const message of trailingDeliveries) {
      const meta = (message as Message & { metadata?: unknown }).metadata;
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        push(
          parseDeliveryOriginRecord(
            meta as Record<string, unknown>,
            message.id,
          ),
        );
      }
    }
  }
  return out;
}

export function extractDeliveryOriginMetadata(
  forwardedProps: unknown,
  messages?: readonly Message[],
): AssistantOriginMetadata | null {
  const origins = extractDeliveryOrigins(forwardedProps, messages);
  const primary = origins[0];
  if (!primary) return null;
  return toAssistantOriginMetadata(primary, origins);
}

/**
 * 按独立交付 ID 管理单次运行中的后台回流归属账本，彻底替代共享单一 `activeDeliveryOrigin`：
 * - 单条回流时精准 1:1 绑定该交付的 `deliveryId` / `originTaskId` / `replyToMessageId`；
 * - 批量多条回流时按交付队列依次精准挂载，或为汇总消息完整保留 `originDeliveries` 绝不串台覆盖；
 * - 收到新的普通用户消息时立即清空旧回流上下文，避免污染后续普通回复。
 */
export function createDeliveryOriginLedger(
  initialForwardedProps?: unknown,
  initialMessages?: readonly Message[],
) {
  const byDeliveryId = new Map<string, AssistantDeliveryOriginItem>();
  const pendingQueue: AssistantDeliveryOriginItem[] = [];
  const boundByAssistantId = new Map<string, AssistantOriginMetadata>();

  const ingest = (
    forwardedProps: unknown,
    messages?: readonly Message[],
  ): void => {
    if (
      messages?.some(
        (message) => message.role === "user" && !isWorkerResult(message),
      ) &&
      !messages.some(
        (message) => message.role === "user" && isWorkerResult(message),
      )
    ) {
      pendingQueue.length = 0;
      return;
    }
    const items = extractDeliveryOrigins(forwardedProps, messages);
    for (const entry of items) {
      if (!byDeliveryId.has(entry.deliveryId)) {
        byDeliveryId.set(entry.deliveryId, entry);
        pendingQueue.push(entry);
      }
    }
  };

  ingest(initialForwardedProps, initialMessages);

  return {
    recordBatch(forwardedProps: unknown, messages?: readonly Message[]) {
      ingest(forwardedProps, messages);
    },
    clearForUserTurn() {
      pendingQueue.length = 0;
    },
    bindAssistantMessage(
      messageId: string,
      explicitDeliveryId?: string,
    ): AssistantOriginMetadata | null {
      const existing = boundByAssistantId.get(messageId);
      if (existing) return existing;
      if (explicitDeliveryId) {
        const matched = byDeliveryId.get(explicitDeliveryId);
        if (matched) {
          const idx = pendingQueue.findIndex(
            (entry) => entry.deliveryId === explicitDeliveryId,
          );
          if (idx >= 0) pendingQueue.splice(idx, 1);
          const meta = toAssistantOriginMetadata(matched);
          boundByAssistantId.set(messageId, meta);
          return meta;
        }
      }
      const next = pendingQueue.shift();
      if (!next) return null;
      const meta = toAssistantOriginMetadata(next);
      boundByAssistantId.set(messageId, meta);
      return meta;
    },
    pendingCount() {
      return pendingQueue.length;
    },
    boundMap(): ReadonlyMap<string, AssistantOriginMetadata> {
      return boundByAssistantId;
    },
  };
}

export function applyAssistantOriginMetadata(
  messages: readonly Message[],
  originById: ReadonlyMap<string, AssistantOriginMetadata>,
): Message[] {
  if (originById.size === 0) return messages as Message[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "assistant") return message;
    const origin = originById.get(message.id);
    if (!origin) return message;
    const record = message as Message & { metadata?: unknown };
    const existing =
      record.metadata &&
      typeof record.metadata === "object" &&
      !Array.isArray(record.metadata)
        ? (record.metadata as Record<string, unknown>)
        : undefined;
    const merged: Record<string, unknown> = {
      ...existing,
      ...(origin.deliveryId ? { deliveryId: origin.deliveryId } : {}),
      ...(origin.replyToMessageId
        ? { replyToMessageId: origin.replyToMessageId }
        : {}),
      ...(origin.replyToExcerpt
        ? { replyToExcerpt: origin.replyToExcerpt }
        : {}),
      ...(origin.originTaskId ? { originTaskId: origin.originTaskId } : {}),
      ...(origin.originTaskTitle
        ? { originTaskTitle: origin.originTaskTitle }
        : {}),
      ...(origin.originDeliveries?.length
        ? { originDeliveries: origin.originDeliveries }
        : {}),
    };
    if (
      existing &&
      existing.deliveryId === merged.deliveryId &&
      existing.replyToMessageId === merged.replyToMessageId &&
      existing.replyToExcerpt === merged.replyToExcerpt &&
      existing.originTaskId === merged.originTaskId &&
      existing.originTaskTitle === merged.originTaskTitle
    ) {
      return message;
    }
    changed = true;
    return { ...message, metadata: merged } as Message;
  });
  return changed ? next : (messages as Message[]);
}
