import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { LocalConversationError } from "../local-conversations";
import { WORKER_RESULT_MARKER } from "../thread-inbox";
import {
  buildWorkerDeliveryMetadata,
  normalizeOriginExcerpt,
} from "./origin-context";
import {
  ACTIVE_WORKER_STATUSES,
  clipText,
  describeWorkerStep,
  type LiveState,
  normalizeWorkerTaskInput,
  type PendingSettlement,
  RESULT_LIMIT,
  stripWorkerMarkers,
  type WorkerCancelOutcome,
  type WorkerDbStatus,
  type WorkerPlanStep,
  type WorkerRow,
  type WorkerStatus,
  type WorkerTaskInput,
} from "./types";

function statusZh(status: WorkerDbStatus): string {
  return status === "done"
    ? "已完成"
    : status === "failed"
      ? "没有完成"
      : status === "waiting"
        ? "在等你确认"
        : "已停止";
}

export function buildWorkerDeliveryPayload(worker: WorkerRow) {
  const messageId = `worker-result-${worker.id}`;
  const deliveryMeta = buildWorkerDeliveryMetadata(worker);
  const body =
    stripWorkerMarkers(
      worker.status === "done"
        ? worker.result || "（没有文字结果）"
        : worker.error || "（没有说明原因）",
    ) || "（没有文字结果）";
  const message = {
    id: messageId,
    role: "user",
    content: `${WORKER_RESULT_MARKER}${worker.id}:${worker.status}⟧\n后台任务「${worker.title}」${statusZh(worker.status)}。\n\n${clipText(body, RESULT_LIMIT)}`,
    metadata: deliveryMeta.messageMetadata,
  } as Message;
  return { messageId, deliveryMeta, message };
}

export function createWorkerStepObserver(
  workerId: string,
  state: LiveState,
  persistLive: (id: string) => void,
): (event: BaseEvent) => void {
  const calls = new Map<string, { name: string; args: string }>();
  return (event: BaseEvent) => {
    const e = event as BaseEvent & {
      toolCallId?: string;
      toolCallName?: string;
      delta?: string;
      role?: string;
    };
    if (
      e.type === EventType.CUSTOM &&
      "name" in e &&
      e.name === "chisabot.capacity"
    ) {
      state.step = "等待后台执行位";
      persistLive(workerId);
    } else if (e.type === EventType.TOOL_CALL_START && e.toolCallId) {
      calls.set(e.toolCallId, { name: e.toolCallName ?? "", args: "" });
    } else if (e.type === EventType.TOOL_CALL_ARGS && e.toolCallId) {
      const call = calls.get(e.toolCallId);
      if (call) call.args += e.delta ?? "";
    } else if (e.type === EventType.TOOL_CALL_END && e.toolCallId) {
      const call = calls.get(e.toolCallId);
      if (!call) return;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.args || "{}");
      } catch {
        // ignore invalid json args
      }
      const line = describeWorkerStep(call.name, args);
      if (line) {
        state.step = line;
        persistLive(workerId);
      }
    } else if (
      e.type === EventType.TEXT_MESSAGE_START &&
      (e.role ?? "assistant") === "assistant" &&
      state.step === state.initialStep &&
      !state.plan?.length
    ) {
      state.step = "正在想怎么做";
      persistLive(workerId);
    }
  };
}

export function evaluateNonActiveCancelOutcome(
  row: Pick<WorkerRow, "status" | "result_message_id"> | null,
  fallbackStatus: WorkerDbStatus,
  pending: PendingSettlement | undefined,
  strict: boolean,
): WorkerCancelOutcome | null {
  if (pending && (pending.status === "done" || pending.status === "failed")) {
    if (strict) {
      throw new LocalConversationError(
        "后台任务已完成或已产出结果，无法切回主回合修订",
        409,
      );
    }
    return { cancelled: false, status: pending.status, irreversible: true };
  }
  const rawStatus = row?.status ?? fallbackStatus;
  if (rawStatus === "staging") return null;
  const status: WorkerStatus = rawStatus;
  if (ACTIVE_WORKER_STATUSES.includes(status)) return null;
  if (status === "cancelled" && !row?.result_message_id) {
    return { cancelled: true, status: "cancelled", irreversible: false };
  }
  if (strict) {
    throw new LocalConversationError(
      "后台任务已完成或已产出结果，无法切回主回合修订",
      409,
    );
  }
  return { cancelled: false, status, irreversible: true };
}

export async function waitForWorkerRelease(
  done: Promise<void> | undefined,
  timeoutMs = 3_000,
): Promise<void> {
  if (!done) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const released = await Promise.race([
    done.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!released) {
    throw new LocalConversationError(
      "后台任务尚未释放执行权，无法安全切回主回合",
      409,
    );
  }
}

export function prepareWorkerQueuedInsert(input: {
  ownerUserId: string;
  agentId: string;
  parentThreadId: string;
  title: string;
  task: string;
  plan?: string[];
  originMessageId?: string | null;
  originMessageExcerpt?: string | null;
  dispatchKey?: string | null;
  taskInput?: WorkerTaskInput | null;
}) {
  const title = clipText(input.title.trim() || "后台任务", 40);
  const taskInput = normalizeWorkerTaskInput(input.taskInput);
  const rawTask = input.task.trim();
  const task =
    rawTask || (taskInput?.attachments?.length ? "处理用户发来的附件任务" : "");
  if (!task) throw new Error("任务说明是空的。");
  const id = randomUUID();
  const plan = (input.plan ?? [])
    .filter((text) => typeof text === "string" && text.trim())
    .slice(0, 8)
    .map(
      (text, index) =>
        ({
          text: clipText(text.trim(), 40),
          status: index === 0 ? "current" : "pending",
        }) as WorkerPlanStep,
    );
  const originMessageId =
    typeof input.originMessageId === "string" && input.originMessageId.trim()
      ? input.originMessageId.trim().slice(0, 128)
      : null;
  const originMessageExcerpt = normalizeOriginExcerpt(
    input.originMessageExcerpt,
  );
  return {
    id,
    ownerUserId: input.ownerUserId,
    parentThreadId: input.parentThreadId,
    agentId: input.agentId,
    threadId: `worker-${id}`,
    title,
    task: clipText(task, 8_000),
    plan,
    originMessageId,
    originMessageExcerpt,
    dispatchKey: input.dispatchKey ?? null,
    taskInput,
  };
}
