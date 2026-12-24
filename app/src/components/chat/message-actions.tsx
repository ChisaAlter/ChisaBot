import {
  IconArrowBackUp,
  IconChevronLeft,
  IconChevronRight,
  IconLoader2,
  IconPencil,
  IconPlayerStop,
  IconRefresh,
  IconVolume,
  IconX,
} from "@tabler/icons-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useElementSync, useExternalConnection } from "@/hooks";
import { useSpeechPlayback } from "@/hooks/use-speech-playback";
import {
  MAX_SPEECH_TTS_CHARS,
  stripMarkdownForSpeech,
  truncateForSpeech,
} from "@/lib/audio/speech";
import { isComposing } from "@/lib/composing";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  type EditableAttachment,
  useMessageActions,
} from "@/lib/conversations/regenerate";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { MessageBranchInfo } from "../../../../shared/message-branch";

/**
 * 消息下面的「重新生成」「编辑」和原地编辑框（DESIGN.md §67，CB-042）。频道聊天用。
 *
 * 样式跟「复制」一样是消息下面的淡色小胶囊（`.chat-msg-action`，悬停 / 聚焦才显，触屏常显），
 * 异步的那个走按钮状态机：重新生成 → 圈「生成中…」→ 成功时这条回答本来就被换掉了；失败 ✕ + toast 原因。
 */

const FAILED = (error: Error) => error.message || t("msg.regenerateFailed");

/** 一个无框轻操作钮；固定 14px 图标槽原位变形，文字按自然宽渲染，失败一律走 errorToast。 */
function PillAction({
  icon,
  label,
  pending,
  run,
  testId,
  held = false,
  onPendingChange,
}: {
  /** 现在不能做（在回答）：按钮留着位置但看不见、点不到——拿掉它，每条消息矮 30px，发送那一刻整页跳（§68.4）。 */
  held?: boolean;
  icon: ReactNode;
  label: string;
  onPendingChange?: ((pending: boolean) => void) | undefined;
  pending: string;
  run: () => Promise<unknown> | undefined;
  testId: string;
}) {
  const action = useAsyncAction(
    async () => {
      await run();
    },
    { errorToast: FAILED },
  );
  const state = action.state;
  const isPending = state === "pending";
  const pendingChangeRef = useRef(onPendingChange);
  pendingChangeRef.current = onPendingChange;
  useExternalConnection(
    onPendingChange
      ? `${testId}:${isPending ? 1 : 0}:${objectConnectionKey(onPendingChange)}`
      : false,
    () => {
      pendingChangeRef.current?.(isPending);
      return () => {
        pendingChangeRef.current?.(false);
      };
    },
  );
  return (
    <button
      aria-label={isPending ? pending : label}
      aria-hidden={held || undefined}
      className="chat-msg-action"
      data-btn-state={state}
      data-held={held || undefined}
      data-testid={held ? undefined : testId}
      disabled={held || isPending}
      tabIndex={held ? -1 : undefined}
      onClick={() => void action.run()}
      type="button"
    >
      <span aria-hidden="true" className="icon-slot-14">
        {isPending ? (
          <IconLoader2 className="size-3.5 motion-safe:animate-spin" />
        ) : (
          icon
        )}
      </span>
      <span>{isPending ? pending : label}</span>
    </button>
  );
}

/** 助手回答下面的「重新生成」。支持任意已完成助手回答按 messageId 重新生成分支。 */
export function RegenerateAction({
  messageId,
  onPendingChange,
}: {
  messageId?: string | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
} = {}) {
  const t = useT();
  const actions = useMessageActions();
  if (!actions) return null;
  return (
    <PillAction
      held={!actions.canAct}
      icon={<IconRefresh className="size-3.5" />}
      label={t("msg.regenerate")}
      onPendingChange={onPendingChange}
      pending={t("msg.generating")}
      run={() => actions.regenerate(messageId)}
      testId="msg-regenerate"
    />
  );
}

/**
 * 紧凑内联同级分支切换器（`< 2 / 2 >`）：仅在 `branchCount > 1` 时渲染。
 * 切换过程中禁用左右箭头防止并发竞争，失败通过统一 toast 提示。
 */
export function BranchSwitcher({
  branch,
  onPendingChange,
}: {
  branch?: MessageBranchInfo | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
}) {
  const t = useT();
  const actions = useMessageActions();
  const [switching, setSwitching] = useState(false);
  const pendingChangeRef = useRef(onPendingChange);
  pendingChangeRef.current = onPendingChange;
  useExternalConnection(
    onPendingChange
      ? `branch:${switching ? 1 : 0}:${objectConnectionKey(onPendingChange)}`
      : false,
    () => {
      pendingChangeRef.current?.(switching);
      return () => {
        pendingChangeRef.current?.(false);
      };
    },
  );
  if (!branch || branch.branchCount <= 1) return null;
  const canSwitch = Boolean(
    actions?.canAct && actions?.selectBranch && !switching,
  );
  const hasPrev = branch.branchIndex > 0;
  const hasNext = branch.branchIndex < branch.branchCount - 1;
  const prevId = hasPrev
    ? branch.siblingIds[branch.branchIndex - 1]
    : undefined;
  const nextId = hasNext
    ? branch.siblingIds[branch.branchIndex + 1]
    : undefined;

  const goTo = async (targetId: string | undefined) => {
    if (!targetId || !actions?.selectBranch || !actions.canAct || switching) {
      return;
    }
    setSwitching(true);
    try {
      await actions.selectBranch(targetId);
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t("msg.branchSwitchFailed"),
      );
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div
      className="chat-branch-switcher"
      data-pending={switching || undefined}
      data-testid="msg-branch-switcher"
    >
      <button
        aria-label={t("msg.branchPrev")}
        className="chat-branch-nav"
        data-testid="msg-branch-prev"
        disabled={!canSwitch || !hasPrev}
        onClick={() => void goTo(prevId)}
        type="button"
      >
        <IconChevronLeft className="size-3.5" />
      </button>
      <span className="chat-branch-count" data-testid="msg-branch-counter">
        {branch.branchIndex + 1} / {branch.branchCount}
      </span>
      <button
        aria-label={t("msg.branchNext")}
        className="chat-branch-nav"
        data-testid="msg-branch-next"
        disabled={!canSwitch || !hasNext}
        onClick={() => void goTo(nextId)}
        type="button"
      >
        <IconChevronRight className="size-3.5" />
      </button>
    </div>
  );
}

/** 助手消息下面的「朗读 / 停止」：一键清理 Markdown 并按句末截断后走统一 TTS 播放，全页单路互斥。 */
export function SpeakAction({
  messageId,
  text,
  onActiveChange,
}: {
  messageId: string;
  text: string;
  /** 朗读加载或播放活跃态变化回调，用于页脚操作行打标 `data-pinned="true"` 常显。 */
  onActiveChange?: ((active: boolean) => void) | undefined;
}) {
  const t = useT();
  const playback = useSpeechPlayback({
    onError: (message) => toast.error(message),
  });
  const isLoading = playback.status === "loading";
  const isPlaying = playback.status === "playing";
  const isActive = isLoading || isPlaying;
  const activeChangeRef = useRef(onActiveChange);
  activeChangeRef.current = onActiveChange;
  useExternalConnection(
    onActiveChange
      ? `${messageId}:${isActive ? 1 : 0}:${objectConnectionKey(onActiveChange)}`
      : false,
    () => {
      activeChangeRef.current?.(isActive);
      return () => {
        activeChangeRef.current?.(false);
      };
    },
  );
  const readableText = truncateForSpeech(
    stripMarkdownForSpeech(text),
    MAX_SPEECH_TTS_CHARS,
  );
  if (!readableText) return null;

  const ariaLabel = isLoading
    ? t("msg.cancelSpeakAria")
    : isPlaying
      ? t("msg.stopSpeakAria")
      : t("msg.speakAria");
  const label = isLoading
    ? t("msg.synthesizing")
    : isPlaying
      ? t("msg.speaking")
      : t("msg.speak");

  return (
    <button
      aria-label={ariaLabel}
      aria-pressed={isActive}
      className={cn("chat-msg-action", isActive && "is-active")}
      data-active={isActive || undefined}
      data-speech-state={playback.status}
      data-testid="msg-speak"
      onClick={() => {
        if (isActive) {
          playback.stop();
        } else {
          void playback.speak({ id: messageId, text: readableText });
        }
      }}
      title={playback.error ?? ariaLabel}
      type="button"
    >
      <span aria-hidden="true" className="icon-slot-14">
        {isLoading ? (
          <IconLoader2 className="size-3.5 motion-safe:animate-spin" />
        ) : isPlaying ? (
          <IconPlayerStop className="size-3.5" />
        ) : (
          <IconVolume className="size-3.5" />
        )}
      </span>
      <span>{label}</span>
    </button>
  );
}

/** 用户消息下面的「编辑」：只是打开编辑框（同步）。 */
export function EditAction({ onEdit }: { onEdit: () => void }) {
  const t = useT();
  const actions = useMessageActions();
  if (!actions) return null;
  // 在回答时占位不显示（同 PillAction 的 held）：发送那一刻每条用户消息不能矮一截。
  const held = !actions.canAct;
  return (
    <button
      aria-hidden={held || undefined}
      aria-label={t("msg.editAria")}
      className="chat-msg-action"
      data-held={held || undefined}
      data-testid={held ? undefined : "msg-edit"}
      disabled={held}
      onClick={onEdit}
      tabIndex={held ? -1 : undefined}
      type="button"
    >
      <span aria-hidden="true" className="icon-slot-14">
        <IconPencil className="size-3.5" />
      </span>
      <span>{t("msg.edit")}</span>
    </button>
  );
}

/** 用户消息下面的「撤回」：从这条消息起撤掉，不立即重发。 */
export function WithdrawAction({
  messageId,
  onPendingChange,
}: {
  messageId: string;
  onPendingChange?: ((pending: boolean) => void) | undefined;
}) {
  const t = useT();
  const actions = useMessageActions();
  if (!actions?.withdraw) return null;
  const withdraw = actions.withdraw;
  return (
    <PillAction
      held={!actions.canAct}
      icon={<IconArrowBackUp className="size-3.5" />}
      label={t("msg.withdraw")}
      onPendingChange={onPendingChange}
      pending={t("msg.withdrawing")}
      run={() => withdraw(messageId)}
      testId="msg-withdraw"
    />
  );
}

/**
 * 用户气泡原地变成的编辑框：文字框（自动长高）+ 已有附件移除条 + 一行说明 + 取消 / 发送（§2 状态机：发送中… → 成功后这条
 * 就被新的一条替换，编辑框随之卸载）。Enter 发送、Shift+Enter 换行、Esc 取消；输入法组字时 Enter 不发。
 */
export function MessageEditor({
  attachments,
  initial,
  messageId,
  onClose,
}: {
  attachments?: readonly EditableAttachment[] | undefined;
  initial: string;
  messageId: string;
  onClose: () => void;
}) {
  const t = useT();
  const actions = useMessageActions();
  const [text, setText] = useState(initial);
  const [removedIndices, setRemovedIndices] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useElementSync(ref, true, (element) => {
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  });
  const keptAttachments = (attachments ?? []).filter(
    (item) => !removedIndices.has(item.partIndex),
  );
  const send = useAsyncAction(
    async () => {
      if (!actions) throw new Error(t("msg.cannotResend"));
      await actions.edit(
        messageId,
        text,
        removedIndices.size > 0 ? removedIndices : undefined,
      );
      onClose();
    },
    { errorToast: FAILED },
  );
  const hasContent = Boolean(text.trim()) || keptAttachments.length > 0;
  const hasChanges = text.trim() !== initial.trim() || removedIndices.size > 0;
  const blocked = !hasContent || !hasChanges || !actions?.canAct;
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (send.state !== "pending") onClose();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !isComposing(event)) {
      event.preventDefault();
      if (!blocked) void send.run();
    }
  };
  return (
    <div className="chat-msg-editor" data-testid="msg-editor">
      {keptAttachments.length > 0 ? (
        <div
          className="chat-msg-editor-attachments"
          data-testid="msg-editor-attachments"
        >
          {keptAttachments.map((item) => (
            <span className="chat-msg-editor-chip" key={item.partIndex}>
              <span className="truncate">{item.label}</span>
              <button
                aria-label={t("msg.removeAttachmentAria", {
                  label: item.label,
                })}
                className="chat-msg-editor-chip-remove"
                data-testid="msg-editor-remove-attachment"
                onClick={() =>
                  setRemovedIndices((previous) => {
                    const next = new Set(previous);
                    next.add(item.partIndex);
                    return next;
                  })
                }
                type="button"
              >
                <IconX className="size-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {/* 刷新会丢掉正在改的这一版：`lib/activity.ts` 的「有新版本」确认只认带这个标记的输入。 */}
      <Textarea
        aria-label={t("msg.editAriaLabel")}
        dir="auto"
        className="chat-msg-editor-input"
        data-unsent-watch
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={
          keptAttachments.length === 0 && (attachments?.length ?? 0) > 0
            ? t("msg.editPlaceholder")
            : undefined
        }
        ref={ref}
        rows={2}
        value={text}
      />
      <div className="chat-msg-editor-bar">
        <span className="chat-msg-editor-hint">
          {!hasContent && (attachments?.length ?? 0) > 0
            ? t("msg.editHintEmpty")
            : t("msg.editHint")}
        </span>
        <Button
          onClick={onClose}
          size="sm"
          type="button"
          variant="ghost"
          disabled={send.state === "pending"}
        >
          {t("common.cancel")}
        </Button>
        <Button
          data-testid="msg-editor-send"
          disabled={blocked}
          feedback="send"
          onClick={() => void send.run()}
          size="sm"
          state={send.state}
          type="button"
        >
          {t("msg.send")}
        </Button>
      </div>
    </div>
  );
}
