import { type KeyboardEvent, useMemo } from "react";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { shouldStopOnEscape } from "@/lib/conversations/held-supplements";
import { desktopWindow } from "@/lib/desktop-window";
import type { DictationSession, DictationState } from "@/lib/dictation/session";
import { getLocale, t, useT } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/quick-ask-shortcut";
import { UploadingHint } from "./composer-helpers";
import { type ComposerDraft, canSendDraft } from "./draft";
import { busySendAriaLabel, busySendTitle } from "./submission-policy";

type UseComposerSendabilityParams = {
  busySendMode?: BusySendMode;
  dictation: {
    session: DictationSession;
    state: DictationState;
    available: boolean;
    supported: boolean;
    busy: boolean;
  };
  disabled: boolean;
  draft: {
    text: string;
    agentId: string | null;
    commandIds: string[];
    isEmpty: boolean;
    attachments: Attachment[];
  };
  isBusy: boolean;
  needsModelSetup: boolean;
  onQueue: ((draft: ComposerDraft, mode?: BusySendMode) => void) | undefined;
  onStop: (() => void) | undefined;
  onSubmit: ((draft: ComposerDraft) => void | Promise<void>) | undefined;
  pending: boolean;
  progressStore: {
    set(key: string, percent: number): void;
    clear(key: string): void;
    get(key: string): number | undefined;
    subscribe(listener: () => void): () => void;
  };
  sendBlocked: boolean;
  stoppable: boolean | undefined;
  stopping: boolean;
  tooManyStaged: boolean;
  uploadIdentity: {
    assign(file: File): string;
    keyOfFile(file: File): string;
    forget(file: File): void;
    bind(
      attachments: readonly { id: string; filename?: string; size?: number }[],
    ): void;
    keyOf(attachment: { id: string; filename?: string; size?: number }): string;
    restore(file: File, id: string, attachmentId: string): void;
  };
};

export function useComposerSendability(params: UseComposerSendabilityParams) {
  useT();
  const {
    busySendMode = "smart",
    dictation,
    disabled,
    draft,
    isBusy,
    needsModelSetup,
    onQueue,
    onStop,
    onSubmit,
    pending,
    progressStore,
    sendBlocked,
    stoppable,
    stopping,
    tooManyStaged,
    uploadIdentity,
  } = params;

  /**
   * There is a turn in flight and somewhere to park what is being typed.
   *
   * Not the same question as "is anything typed" — an empty composer mid-turn can queue nothing,
   * and the button it wants is Stop.
   */
  const canQueue = Boolean(onQueue) && isBusy && !disabled;
  /**
   * There is a message here to send or to park.
   *
   * `canSendDraft` rather than a local "is anything typed": it is the half of this answer that
   * knows about attachments — an image on its own is a message, and one still uploading is not
   * one yet. Both buttons read it, so Send and Queue can never disagree about whether there is
   * anything to do.
   */
  const sendable = canSendDraft(draft) && !tooManyStaged;
  /** Something to send, mid-turn, with a queue to put it in. */
  const parking = canQueue && sendable;
  const canSend =
    !disabled &&
    !sendBlocked &&
    !needsModelSetup &&
    !dictation.busy &&
    sendable &&
    (!isBusy || canQueue);
  const canSendRecording =
    !disabled &&
    !sendBlocked &&
    !needsModelSetup &&
    !tooManyStaged &&
    !draft.attachments.some(
      (attachment) => attachment.status === "uploading",
    ) &&
    (!isBusy || canQueue) &&
    Boolean(onSubmit || onQueue);
  /**
   * Stop lives in its own fixed slot for the whole running turn and never yields to Send when the
   * draft changes. `stoppable` rather than `pending`, because a turn is in flight before its run is,
   * and a button that cannot do the thing it names is worse than no button at all.
   */
  const canStopWhileRunning = Boolean(onStop) && Boolean(stoppable ?? pending);
  const isMac = isMacPlatform(desktopWindow()?.platform);
  const newlineHint =
    getLocale() === "zh-CN"
      ? "Shift+Enter 换行"
      : "Shift+Enter: new line";
  const sendLabel = parking
    ? busySendAriaLabel(busySendMode)
    : t("composer.sendMessage");
  const sendTitle = parking
    ? busySendTitle(busySendMode, { isMac })
    : t("chat.composer.sendTitle");
  const editorTitle =
    isBusy && canQueue && !disabled
      ? `${busySendTitle(busySendMode, { isMac })} · ${newlineHint} · ${t("chat.composer.stopTitle")}`
      : `${t("chat.composer.sendTitle")} · ${newlineHint}`;
  const preventFocusLoss = (event: { preventDefault: () => void }) => {
    event.preventDefault();
  };
  /**
   * WHY SEND IS GREY WHILE A FILE IS UPLOADING, said next to it (audit M4-2). The button used to go
   * grey for twenty seconds on a slow link with nothing on screen explaining it.
   */
  const uploadingNow = useMemo(
    () =>
      draft.attachments
        .filter((attachment) => attachment.status === "uploading")
        .map((attachment) => ({
          key: uploadIdentity.keyOf(attachment),
          size: attachment.size ?? 0,
        })),
    [draft.attachments, uploadIdentity],
  );
  const uploadHint =
    uploadingNow.length > 0 ? (
      <UploadingHint progress={progressStore} uploading={uploadingNow} />
    ) : null;
  const actionClassName = "composer-send-btn";
  // CB-104: Esc in a focused composer stops the running turn (a menu that handles Esc prevents it).
  const handleEscapeStop = (event: KeyboardEvent<HTMLFormElement>) => {
    const running = Boolean(onStop) && Boolean(stoppable ?? pending);
    if (
      !shouldStopOnEscape({
        key: event.key,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.nativeEvent.keyCode,
        running,
        stopping,
      })
    )
      return;
    event.preventDefault();
    onStop?.();
  };

  return {
    actionClassName,
    canQueue,
    canSend,
    canSendRecording,
    canStopWhileRunning,
    editorTitle,
    handleEscapeStop,
    parking,
    preventFocusLoss,
    sendLabel,
    sendTitle,
    uploadHint,
  };
}
