import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconEdit,
  IconList,
  IconPlayerPlay,
  IconSend2,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import {
  patchInboxMessage,
  type QueuedMessage,
  removeLocalFailedMessage,
  retryFailedMessage,
  serverMoveOrderFor,
  updateLocalFailedMessage,
  useInboxPaused,
  useInboxRunning,
  useQueuedMessages,
} from "@/lib/conversations/thread-inbox";
import { cn } from "@/lib/utils";
import type { QueueHoldReason } from "../../../../../shared/interaction-protocol";

export type QueueDockProps = {
  threadId?: string | null;
  /** 可选外部覆盖列表（供纯组件单测使用；缺省直接订阅 `useQueuedMessages(threadId)`，流式 token 零重渲）。 */
  items?: readonly QueuedMessage[];
  /** 服务端已发起新回合时，通知会话同步层零退避直连 `nextRunId`。 */
  onAttachNextRun?: (nextRunId: string, commandId?: string) => void;
  /** 可选自定义操作回调（未传时默认调用 `patchInboxMessage`）。 */
  onEditItem?: (id: string, text: string) => Promise<boolean> | boolean;
  onMoveItem?: (id: string, toIndex: number) => Promise<boolean> | boolean;
  onRemoveItem?: (id: string) => Promise<boolean> | boolean;
  onPromoteItem?: (id: string) => Promise<boolean> | boolean;
  onRetryItem?: (id: string) => Promise<boolean> | boolean;
  onResumeQueue?: () => Promise<boolean> | boolean;
  onClearHeld?: () => Promise<boolean> | boolean;
  className?: string;
};

export function holdReasonLabel(reason?: QueueHoldReason | string | null): string {
  switch (reason) {
    case "user_stop":
      return "已停止当前回复，队列已暂停";
    case "run_error":
      return "上一轮未完成，队列已暂停";
    case "server_restart":
      return "服务已重启，请确认是否继续发送队列";
    case "demote_aborted":
      return "原任务转后台未完成，队列已暂停";
    default:
      return "队列已暂停，等待继续发送";
  }
}

function inboxErrorText(error: string | undefined, fallback: string): string {
  if (!error) return fallback;
  if (/no longer pending|not found|已不在/i.test(error))
    return "这条消息已不在待发队列中，请刷新后查看。";
  if (/queue is full|too many/i.test(error))
    return "待发队列已满，请稍后重试。";
  if (/too long/i.test(error)) return "消息太长，无法保存。";
  if (/[\u4e00-\u9fa5]/.test(error)) return error;
  return fallback;
}

/** 仅保留归属 QueueDock 的队列 / 暂停 / 失败项；正在流式直插的 `smart` 消息归主对话流。 */
export function selectQueueDockItems(
  items: readonly QueuedMessage[],
  options: { includeQueued?: boolean } = {},
): QueuedMessage[] {
  return items.filter((item) => {
    if (item.kind === "worker_result") return false;
    if (
      item.deliveryMode === "queue" ||
      item.status === "held" ||
      item.status === "paused" ||
      item.status === "failed" ||
      (options.includeQueued === true && item.status === "queued")
    ) {
      return true;
    }
    return false;
  });
}

/**
 * 输入框上方的紧凑待发队列条（对齐 dsbot `QueueDock` 交互与 AGENTS.md Rule 8）：
 * - 0 条时返回 `null`，零占位留白；
 * - 1 条且非 held 时直接单行渲染，零冗余折叠头；
 * - 2 条及以上默认折叠为 32px 计数头，展开后支持内联编辑、上移/下移、立刻发送（`promote_now`）与移除；
 * - 遇到 Stop / Error 进入 `held` 时呈现冷静暂停条与「继续队列」「清空队列」，彻底杜绝死锁与假错误。
 */
function QueueDockImpl({
  threadId,
  items: externalItems,
  onAttachNextRun,
  onEditItem,
  onMoveItem,
  onRemoveItem,
  onPromoteItem,
  onRetryItem,
  onResumeQueue,
  onClearHeld,
  className,
}: QueueDockProps) {
  const subscribedItems = useQueuedMessages(
    externalItems === undefined ? threadId : null,
  );
  const inboxRunning = useInboxRunning(threadId);
  const inboxPaused = useInboxPaused(threadId);
  const allItems = externalItems ?? subscribedItems;
  const dockItems = useMemo(
    () =>
      selectQueueDockItems(allItems, {
        includeQueued: !inboxRunning || inboxPaused,
      }),
    [allItems, inboxPaused, inboxRunning],
  );

  const [collapsed, setCollapsed] = useState(true);
  const [toggled, setToggled] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState<"resume" | "clear" | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    text: string;
    original: string;
  } | null>(null);
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();

  const heldItems = useMemo(
    () =>
      dockItems.filter(
        (item) => item.status === "held" || item.status === "paused",
      ),
    [dockItems],
  );
  const hasHeld = heldItems.length > 0;
  const primaryHoldReason = heldItems.find((item) => item.holdReason)
    ?.holdReason;

  // 若用户在编辑期间该条已被服务端认领出队，把未保存修改退回输入框，避免丢字。
  useEffect(() => {
    if (dockItems.length === 0) {
      if (!collapsed) setCollapsed(true);
      if (toggled) setToggled(false);
    }
    if (!editing || busyId === editing.id) return;
    if (dockItems.some((item) => item.id === editing.id)) return;
    if (editing.text.trim() && editing.text !== editing.original) {
      dispatchComposerPrefill(editing.text.trim());
      toast.info("原排队消息已发出，未保存的修改已暂存到输入框");
    }
    setEditing(null);
  }, [busyId, collapsed, dockItems, editing, toggled]);

  const editingId = editing?.id;
  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
    }
  }, [editingId]);

  const handleEditSave = useCallback(async () => {
    if (!editing) return;
    const trimmed = editing.text.trim();
    if (!trimmed) return;
    setBusyId(editing.id);
    try {
      let ok = false;
      const target = allItems.find((item) => item.id === editing.id);
      if (onEditItem) {
        ok = Boolean(await onEditItem(editing.id, trimmed));
      } else if (target?.status === "failed" && threadId) {
        ok = updateLocalFailedMessage(threadId, editing.id, trimmed);
      } else if (threadId) {
        const res = await patchInboxMessage(threadId, {
          id: editing.id,
          action: "edit",
          text: trimmed,
        });
        ok = res.ok;
        if (!ok) {
          toast.error(
            inboxErrorText(res.error, "保存队列修改失败，请重试"),
          );
          return;
        }
      }
      if (ok) {
        setEditing(null);
      } else {
        toast.error("保存队列修改失败，请重试");
      }
    } finally {
      setBusyId((cur) => (cur === editing.id ? null : cur));
    }
  }, [allItems, editing, onEditItem, threadId]);

  const handleMove = useCallback(
    async (id: string, toIndex: number) => {
      if (toIndex < 0 || toIndex >= dockItems.length) return;
      const targetDockItem = dockItems[toIndex];
      const movableStatuses = new Set([
        "queued",
        "held",
        "paused",
        "owed",
        "stopped",
      ]);
      const localOrder = allItems
        .filter((item) => movableStatuses.has(item.status))
        .map((item) => item.id);
      const serverOrder = threadId ? serverMoveOrderFor(threadId) : undefined;
      const orderIds = serverOrder?.includes(id) ? serverOrder : localOrder;
      const currentIndex = orderIds.indexOf(id);
      const dockIndex = dockItems.findIndex((item) => item.id === id);
      let serverToIndex = toIndex;
      if (currentIndex >= 0) {
        const targetIndex = targetDockItem
          ? orderIds.indexOf(targetDockItem.id)
          : -1;
        if (targetIndex >= 0) {
          serverToIndex = targetIndex;
        } else if (dockIndex >= 0) {
          serverToIndex = Math.max(
            0,
            Math.min(orderIds.length - 1, currentIndex + (toIndex - dockIndex)),
          );
        }
      }
      setBusyId(id);
      try {
        let ok = false;
        if (onMoveItem) {
          ok = Boolean(await onMoveItem(id, serverToIndex));
        } else if (threadId) {
          const res = await patchInboxMessage(threadId, {
            id,
            action: "move",
            toIndex: serverToIndex,
          });
          ok = res.ok;
          if (!ok) {
            toast.error(inboxErrorText(res.error, "调整队列顺序失败"));
            return;
          }
        }
        if (!ok) toast.error("调整队列顺序失败");
      } finally {
        setBusyId((cur) => (cur === id ? null : cur));
      }
    },
    [allItems, dockItems, onMoveItem, threadId],
  );

  const handleRemove = useCallback(
    async (id: string) => {
      setBusyId(id);
      try {
        let ok = false;
        const target = allItems.find((item) => item.id === id);
        if (onRemoveItem) {
          ok = Boolean(await onRemoveItem(id));
        } else if (target?.status === "failed" && threadId) {
          ok = removeLocalFailedMessage(threadId, id);
        } else if (threadId) {
          const res = await patchInboxMessage(threadId, {
            id,
            action: "remove",
          });
          ok = res.ok;
          if (!ok) {
            toast.error(
              inboxErrorText(
                res.error,
                "移除排队消息失败，可能已被 AI 读取",
              ),
            );
            return;
          }
        }
        if (!ok) toast.error("移除排队消息失败，可能已被 AI 读取");
      } finally {
        setBusyId((cur) => (cur === id ? null : cur));
      }
    },
    [allItems, onRemoveItem, threadId],
  );

  const handleRetry = useCallback(
    async (id: string) => {
      setBusyId(id);
      try {
        let ok = false;
        if (onRetryItem) {
          ok = Boolean(await onRetryItem(id));
        } else if (threadId) {
          ok = await retryFailedMessage(threadId, id);
        }
        if (!ok) toast.error("重试发送失败，请稍后重试");
      } finally {
        setBusyId((cur) => (cur === id ? null : cur));
      }
    },
    [onRetryItem, threadId],
  );

  const handlePromote = useCallback(
    async (id: string) => {
      setBusyId(id);
      try {
        if (onPromoteItem) {
          const ok = Boolean(await onPromoteItem(id));
          if (!ok) toast.error("立刻发送失败，请稍后重试");
          return;
        }
        if (!threadId) return;
        const res = await patchInboxMessage(threadId, {
          id,
          action: "promote_now",
        });
        if (!res.ok) {
          toast.error(inboxErrorText(res.error, "立刻发送失败，请稍后重试"));
          return;
        }
        if (res.nextRunId) {
          onAttachNextRun?.(res.nextRunId, res.commandId);
        }
      } finally {
        setBusyId((cur) => (cur === id ? null : cur));
      }
    },
    [onAttachNextRun, onPromoteItem, threadId],
  );

  const handleResumeQueue = useCallback(async () => {
    setBatchBusy("resume");
    try {
      if (onResumeQueue) {
        const ok = Boolean(await onResumeQueue());
        if (!ok) toast.error("继续队列失败，请稍后重试");
        return;
      }
      if (!threadId) return;
      const res = await patchInboxMessage(threadId, {
        action: "resume_queue",
      });
      if (!res.ok) {
        toast.error(inboxErrorText(res.error, "继续队列失败，请稍后重试"));
        return;
      }
      if (res.nextRunId) {
        onAttachNextRun?.(res.nextRunId, res.commandId);
      }
    } finally {
      setBatchBusy((cur) => (cur === "resume" ? null : cur));
    }
  }, [onAttachNextRun, onResumeQueue, threadId]);

  const handleClearHeld = useCallback(async () => {
    setBatchBusy("clear");
    try {
      let ok = false;
      if (onClearHeld) {
        ok = Boolean(await onClearHeld());
      } else if (threadId) {
        const res = await patchInboxMessage(threadId, {
          action: "clear_held",
        });
        ok = res.ok;
      }
      if (!ok) toast.error("清空队列失败，请稍后重试");
    } finally {
      setBatchBusy((cur) => (cur === "clear" ? null : cur));
    }
  }, [onClearHeld, threadId]);

  if (dockItems.length === 0) return null;

  const isSingleSimple = dockItems.length === 1 && !hasHeld;
  const interactionLocked = editing !== null || busyId !== null;
  const expanded =
    isSingleSimple || !collapsed || interactionLocked || (hasHeld && !toggled);
  const firstPreview = dockItems[0]?.text.trim() || "附件消息";

  return (
    <div
      className={cn("queue-dock", className)}
      data-held={hasHeld ? "true" : undefined}
      data-open={expanded ? "true" : "false"}
      data-surface="bubble"
      data-testid="queue-dock"
    >
      {hasHeld ? (
        <div
          className="queue-dock-held-bar"
          data-testid="queue-dock-held-banner"
          role="status"
        >
          <span className="queue-dock-held-info">
            <span aria-hidden="true" className="triage-dot is-warn" />
            <span className="min-w-0 truncate">
              {holdReasonLabel(primaryHoldReason)}
            </span>
          </span>
          <div className="queue-dock-held-ops">
            <button
              className="queue-dock-pill is-primary"
              data-testid="queue-dock-resume"
              disabled={batchBusy !== null || busyId !== null}
              onClick={() => void handleResumeQueue()}
              type="button"
            >
              <IconPlayerPlay aria-hidden="true" className="size-3 shrink-0" />
              <span>{batchBusy === "resume" ? "继续中…" : "继续队列"}</span>
            </button>
            <button
              className="queue-dock-pill"
              data-testid="queue-dock-clear-held"
              disabled={batchBusy !== null || busyId !== null}
              onClick={() => void handleClearHeld()}
              type="button"
            >
              <span>{batchBusy === "clear" ? "清空中…" : "清空队列"}</span>
            </button>
          </div>
        </div>
      ) : null}

      {!isSingleSimple ? (
        <button
          aria-controls={listId}
          aria-expanded={expanded}
          className="queue-dock-head"
          data-testid="queue-dock-toggle"
          disabled={interactionLocked}
          onClick={() => {
            setToggled(true);
            setCollapsed(expanded);
          }}
          type="button"
        >
          <span className="queue-dock-head-left">
            <IconList
              aria-hidden="true"
              className="size-3.5 shrink-0 text-[var(--ink-3)]"
            />
            <span className="queue-dock-title">
              {`待发队列 · ${dockItems.length} 条`}
            </span>
            {!expanded ? (
              <span className="queue-dock-brief" title={firstPreview}>
                {firstPreview}
              </span>
            ) : null}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-3)]">
            <span>{expanded ? "收起" : "展开"}</span>
            <IconChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </span>
        </button>
      ) : null}

      {expanded ? (
        <ul
          aria-label="待发送消息队列"
          className="queue-dock-list m-0 list-none"
          id={listId}
        >
          {dockItems.map((item, index) => {
            const isEditing = editing?.id === item.id;
            const isSending = item.status === "sending";
            const isFailed = item.status === "failed";
            const isPaused = item.status === "paused";
            const rowDisabled =
              isSending || busyId !== null || batchBusy !== null;
            const displayText = item.text.trim() || "附件消息";

            return (
              <li
                className={cn(
                  "queue-dock-row",
                  isSending && "is-sending",
                  isFailed && "is-failed",
                )}
                data-item-id={item.id}
                data-status={item.status}
                data-testid={`queue-dock-item-${item.id}`}
                key={item.id}
              >
                {isSingleSimple ? (
                  <IconList
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-[var(--ink-3)]"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="queue-dock-index tabular-nums"
                  >
                    {index + 1}
                  </span>
                )}

                {isEditing ? (
                  <input
                    aria-label="编辑排队消息"
                    className="queue-dock-edit-input"
                    data-testid={`queue-dock-edit-input-${item.id}`}
                    dir="auto"
                    onChange={(event) =>
                      setEditing((cur) =>
                        cur ? { ...cur, text: event.target.value } : null,
                      )
                    }
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.nativeEvent.isComposing &&
                        event.keyCode !== 229
                      ) {
                        event.preventDefault();
                        void handleEditSave();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setEditing(null);
                      }
                    }}
                    ref={editInputRef}
                    type="text"
                    value={editing.text}
                  />
                ) : (
                  <span className="queue-dock-preview" title={displayText}>
                    {displayText}
                  </span>
                )}

                {isSending ? (
                  <span className="queue-dock-status" role="status">
                    {"排队中…"}
                  </span>
                ) : isFailed ? (
                  <span className="queue-dock-status is-danger" role="status">
                    {item.error || "发送失败"}
                  </span>
                ) : isPaused ? (
                  <span className="queue-dock-status" role="status">
                    {"已暂停"}
                  </span>
                ) : item.remote ? (
                  <span className="queue-dock-status">{"其他设备"}</span>
                ) : null}

                <div className="queue-dock-actions">
                  {isEditing ? (
                    <>
                      <button
                        aria-label="保存修改"
                        className="queue-dock-icon-btn"
                        data-testid={`queue-dock-save-${item.id}`}
                        disabled={
                          busyId !== null || editing.text.trim().length === 0
                        }
                        onClick={() => void handleEditSave()}
                        title="保存 (Enter)"
                        type="button"
                      >
                        <IconCheck aria-hidden="true" className="size-3.5" />
                      </button>
                      <button
                        aria-label="取消编辑"
                        className="queue-dock-icon-btn"
                        data-testid={`queue-dock-cancel-edit-${item.id}`}
                        disabled={busyId !== null}
                        onClick={() => setEditing(null)}
                        title="取消 (Esc)"
                        type="button"
                      >
                        <IconX aria-hidden="true" className="size-3.5" />
                      </button>
                    </>
                  ) : isPaused ? (
                    <button
                      aria-label="移除暂停消息"
                      className="queue-dock-icon-btn is-danger"
                      data-testid={`queue-dock-remove-${item.id}`}
                      disabled={rowDisabled}
                      onClick={() => void handleRemove(item.id)}
                      title="移除"
                      type="button"
                    >
                      <IconTrash aria-hidden="true" className="size-3.5" />
                    </button>
                  ) : isFailed ? (
                    <>
                      <button
                        aria-label="重试发送"
                        className="queue-dock-pill"
                        data-testid={`queue-dock-retry-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() => void handleRetry(item.id)}
                        title="重新发送"
                        type="button"
                      >
                        <IconSend2
                          aria-hidden="true"
                          className="size-3 shrink-0"
                        />
                        <span>{"重试"}</span>
                      </button>
                      <button
                        aria-label="编辑失败消息"
                        className="queue-dock-icon-btn"
                        data-testid={`queue-dock-edit-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() =>
                          setEditing({
                            id: item.id,
                            text: item.text,
                            original: item.text,
                          })
                        }
                        title="编辑"
                        type="button"
                      >
                        <IconEdit aria-hidden="true" className="size-3.5" />
                      </button>
                      <button
                        aria-label="移除失败消息"
                        className="queue-dock-icon-btn is-danger"
                        data-testid={`queue-dock-remove-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() => void handleRemove(item.id)}
                        title="移除"
                        type="button"
                      >
                        <IconTrash aria-hidden="true" className="size-3.5" />
                      </button>
                    </>
                  ) : (
                    <>
                      {dockItems.length > 1 ? (
                        <>
                          <button
                            aria-label={`上移第 ${index + 1} 条消息`}
                            className="queue-dock-icon-btn"
                            data-testid={`queue-dock-up-${item.id}`}
                            disabled={rowDisabled || index === 0}
                            onClick={() => void handleMove(item.id, index - 1)}
                            title="上移"
                            type="button"
                          >
                            <IconArrowUp
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          </button>
                          <button
                            aria-label={`下移第 ${index + 1} 条消息`}
                            className="queue-dock-icon-btn"
                            data-testid={`queue-dock-down-${item.id}`}
                            disabled={
                              rowDisabled || index === dockItems.length - 1
                            }
                            onClick={() => void handleMove(item.id, index + 1)}
                            title="下移"
                            type="button"
                          >
                            <IconArrowDown
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          </button>
                        </>
                      ) : null}
                      <button
                        aria-label="编辑排队消息"
                        className="queue-dock-icon-btn"
                        data-testid={`queue-dock-edit-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() =>
                          setEditing({
                            id: item.id,
                            text: item.text,
                            original: item.text,
                          })
                        }
                        title="编辑"
                        type="button"
                      >
                        <IconEdit aria-hidden="true" className="size-3.5" />
                      </button>
                      <button
                        aria-label="立刻发送"
                        className="queue-dock-pill"
                        data-testid={`queue-dock-promote-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() => void handlePromote(item.id)}
                        title="插队立刻发送"
                        type="button"
                      >
                        <IconSend2
                          aria-hidden="true"
                          className="size-3 shrink-0"
                        />
                        <span>{"立刻发送"}</span>
                      </button>
                      <button
                        aria-label="移除排队消息"
                        className="queue-dock-icon-btn is-danger"
                        data-testid={`queue-dock-remove-${item.id}`}
                        disabled={rowDisabled}
                        onClick={() => void handleRemove(item.id)}
                        title="移除"
                        type="button"
                      >
                        <IconTrash aria-hidden="true" className="size-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

QueueDockImpl.displayName = "QueueDock";
export const QueueDock = memo(QueueDockImpl);
