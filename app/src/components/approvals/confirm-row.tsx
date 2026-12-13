import {
  IconCreditCard,
  IconDeviceDesktop,
  IconLock,
  IconPlugConnected,
  IconSend2,
  IconTrash,
} from "@tabler/icons-react";
import { ContinuationStatus } from "@/components/chat/continuation-status";
import { StatusPill } from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { useOpenThread } from "@/lib/channels/open-thread";
import { continuationError } from "@/lib/chat/continuation";
import { decideConfirmation, retryConfirmation } from "@/lib/confirmations";
import { agoText } from "@/lib/im";
import { formatUserError } from "@/lib/user-error";
import {
  CONFIRM_CATEGORY_INFO,
  type ConfirmCategory,
  type ConfirmRequestView,
} from "../../../../shared/confirmations";
import { DecisionDetails } from "./decision-details";

export const CONFIRM_ICON: Record<ConfirmCategory, typeof IconSend2> = {
  message: IconSend2,
  delete: IconTrash,
  purchase: IconCreditCard,
  device: IconDeviceDesktop,
  admin: IconPlugConnected,
};

const STATUS_TEXT: Record<ConfirmRequestView["status"], string> = {
  pending: "等你确认",
  approved: "已确认",
  denied: "已取消",
  expired: "已过期",
  cancelled: "已停止",
};

const STATUS_TONE: Record<
  ConfirmRequestView["status"],
  "warn" | "ok" | "neutral"
> = {
  pending: "warn",
  approved: "ok",
  denied: "neutral",
  expired: "neutral",
  cancelled: "neutral",
};

/** 一张确认卡片的一行（DESIGN.md §58.3「最近的确认」、§71.1「待处理」）：等着的可以直接确认 / 取消。 */
export function ConfirmRow({
  request,
  botName,
  onDecided,
  threadTarget,
  originTaskTitle,
  selectable = false,
  selected = false,
  onSelectedChange,
}: {
  request: ConfirmRequestView;
  botName: string;
  onDecided: () => Promise<unknown>;
  /** 可选覆盖「查看对话」的跳转目标线程（例如后台任务确认应跳回父对话 `parentThreadId`）。 */
  threadTarget?: string | null;
  /** 可选多后台来源任务名提示。 */
  originTaskTitle?: string | null;
  /** 是否在待处理收件箱中显示批量勾选框。 */
  selectable?: boolean;
  /** 当前行是否已选中。 */
  selected?: boolean;
  /** 切换勾选状态回调。 */
  onSelectedChange?: (checked: boolean) => void;
}) {
  const Icon = CONFIRM_ICON[request.category];
  const categoryInfo = CONFIRM_CATEGORY_INFO[request.category];
  const locked = Boolean(categoryInfo?.locked);
  const canSelect = selectable && request.status === "pending" && !locked;
  const openThread = useOpenThread();
  const resolvedThreadId = threadTarget ?? request.threadId;
  const open = useAsyncAction(
    () => openThread(request.agentId, resolvedThreadId),
    {
      errorToast: (error) =>
        formatUserError(error, "暂时无法打开对应对话，请稍后重试。"),
    },
  );
  const approve = useAsyncAction(
    async () => {
      await decideConfirmation(request.id, "approve");
      await onDecided();
    },
    {
      errorToast: (error) =>
        formatUserError(error, "确认操作未能提交，请稍后重试。"),
    },
  );
  const deny = useAsyncAction(
    async () => {
      await decideConfirmation(request.id, "deny");
      await onDecided();
    },
    {
      errorToast: (error) =>
        formatUserError(error, "拒绝操作未能提交，请稍后重试。"),
    },
  );
  const failure = continuationError(request.continuation);
  const busy = approve.state === "pending" || deny.state === "pending";
  return (
    <Item data-testid="confirm-recent" size="sm">
      {selectable ? (
        <Checkbox
          aria-label={
            locked
              ? `${categoryInfo.label}不支持批量勾选`
              : `选择「${request.title}」`
          }
          checked={canSelect ? selected : false}
          data-testid={`confirm-select-${request.id}`}
          disabled={!canSelect}
          onCheckedChange={(checked) => {
            if (canSelect) onSelectedChange?.(Boolean(checked));
          }}
          title={locked ? `${categoryInfo.label}不支持批量勾选` : undefined}
        />
      ) : null}
      <ItemMedia variant="icon" className="max-sm:hidden">
        <Icon className="size-4" />
      </ItemMedia>
      <ItemContent className="flex-[1_1_11rem]">
        <ItemTitle className="line-clamp-none max-w-full [overflow-wrap:anywhere]">{request.title}</ItemTitle>
        <ItemDescription
          className={request.status === "pending" ? "line-clamp-none" : request.continuation ? "min-h-[2lh]" : undefined}
        >
          <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {failure ??
                `${originTaskTitle ? `来自后台任务「${originTaskTitle}」 · ` : ""}${botName} · ${categoryInfo.label}${request.target ? ` · ${request.target}` : ""} · ${agoText(request.createdAt)}`}
            </span>
            {locked && request.status === "pending" ? (
              <span
                className="inline-flex items-center gap-1 rounded-md border border-[var(--line-soft)] bg-[var(--surface-inset)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-3)]"
                data-testid={`confirm-locked-badge-${request.id}`}
              >
                <IconLock aria-hidden="true" className="size-3" />
                <span>{`${categoryInfo.label}一律先问你`}</span>
              </span>
            ) : null}
          </span>
        </ItemDescription>
        {request.status === "pending" ? <DecisionDetails details={request.details} /> : null}
      </ItemContent>
      <ItemActions className="flex max-w-full shrink-0 flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-end">
        {request.status === "pending" ? (
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy && approve.state !== "pending"}
              feedback={{
                pending: "确认中…",
                success: "已确认",
                error: "确认失败",
              }}
              onClick={() => void approve.run()}
              size="sm"
              state={approve.state}
              variant={request.category === "delete" ? "destructive" : "default"}
            >
              {"确认"}
            </Button>
            <Button
              disabled={busy && deny.state !== "pending"}
              feedback="cancel"
              onClick={() => void deny.run()}
              size="sm"
              state={deny.state}
              variant="outline"
            >
              {"取消"}
            </Button>
          </div>
        ) : request.continuation?.state === "failed" &&
          !request.continuation.retryable &&
          resolvedThreadId ? (
          <Button
            feedback={{
              pending: "打开中…",
              success: "已打开",
              error: "打开失败",
            }}
            onClick={() => void open.run()}
            size="sm"
            state={open.state}
            variant="outline"
          >
            {"查看对话"}
          </Button>
        ) : request.continuation ? (
          <ContinuationStatus
            value={request.continuation}
            onRetry={
              request.continuation.retryable
                ? async () => {
                    try {
                      await retryConfirmation(request.id);
                    } finally {
                      await onDecided();
                    }
                  }
                : undefined
            }
          />
        ) : (
          <StatusPill tone={STATUS_TONE[request.status]}>
            {STATUS_TEXT[request.status]}
          </StatusPill>
        )}
      </ItemActions>
    </Item>
  );
}
