import type { PromptAreaHandle } from "prompt-area";
import {
  isSegmentsEmpty,
  mergeAdjacentTextSegments,
  type Segment,
  text,
} from "prompt-area/helpers";
import type * as React from "react";
import { useCallback } from "react";
import { toast } from "@/components/ui/toast";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import type { PersistedDraftFile } from "@/lib/chat/draft-attachment-store";
import { sendTargetsStaleChannel } from "@/lib/chat/pending-switch";
import {
  type ComposerQuotePayload,
  formatComposerQuotesForPrompt,
} from "@/lib/chat/quote-event";
import {
  markDraftRejected,
  markDraftSent,
  type RestoredQuotedSend,
  setThreadUi,
} from "@/lib/chat/ui-memory";
import { recordComposerHabit } from "@/lib/composer/mutations";
import { SendDeliveryUnknownError } from "@/lib/conversations/connection-drop";
import type { DictationSession, DictationState } from "@/lib/dictation/session";
import { clearSubmittedDraftSegments, overCap } from "./composer-helpers";
import { type ComposerDraft, canSendDraft, toDraft } from "./draft";
import {
  type BusySubmitGesture,
  resolveBusySubmitMode,
} from "./submission-policy";

type UseComposerSubmitParams = {
  busySendMode?: BusySendMode;
  coarsePointer?: boolean;
  channelId: string | undefined;
  chatFileAgentId: string | null | undefined;
  configureModelBtnRef: React.RefObject<HTMLButtonElement | null>;
  dictation: {
    session: DictationSession;
    state: DictationState;
    available: boolean;
    supported: boolean;
    busy: boolean;
  };
  disabled: boolean;
  dismissRejections: () => void;
  draftKey: string | undefined;
  effectiveIsAdmin: boolean;
  fileDraft: React.RefObject<Map<string, PersistedDraftFile>>;
  isBusy: boolean;
  needsModelSetup: boolean;
  onQueue: ((draft: ComposerDraft, mode?: BusySendMode) => void) | undefined;
  onSubmit: ((draft: ComposerDraft) => void | Promise<void>) | undefined;
  promptAreaRef: React.RefObject<PromptAreaHandle | null>;
  quoteRevision: React.RefObject<number>;
  releaseStagedRows: (
    released: readonly Attachment[],
    accepted?: boolean,
  ) => void;
  removeAttachment: (id: string) => void;
  replyQuotes: ComposerQuotePayload[];
  replyQuotesRef: React.RefObject<ComposerQuotePayload[]>;
  restoredQuotedSend: React.RefObject<RestoredQuotedSend | null>;
  saveFileDraft: () => void;
  sendBlocked: boolean;
  setIsSubmitting: (value: React.SetStateAction<boolean>) => void;
  setReplyQuotes: (value: React.SetStateAction<ComposerQuotePayload[]>) => void;
  setSending: (value: React.SetStateAction<readonly string[]>) => void;
  setValue: (value: React.SetStateAction<Segment[]>) => void;
  staged: Attachment[];
  submitInFlight: React.RefObject<boolean>;
  triggerSweep: () => void;
  uncertainDraft: React.RefObject<boolean>;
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

export function useComposerSubmit(params: UseComposerSubmitParams) {
  const {
    busySendMode = "smart",
    coarsePointer = false,
    channelId,
    chatFileAgentId,
    configureModelBtnRef,
    dictation,
    disabled,
    dismissRejections,
    draftKey,
    effectiveIsAdmin,
    fileDraft,
    isBusy,
    needsModelSetup,
    onQueue,
    onSubmit,
    promptAreaRef,
    quoteRevision,
    releaseStagedRows,
    removeAttachment,
    replyQuotes,
    replyQuotesRef,
    restoredQuotedSend,
    saveFileDraft,
    sendBlocked,
    setIsSubmitting,
    setReplyQuotes,
    setSending,
    setValue,
    staged,
    submitInFlight,
    triggerSweep,
    uncertainDraft,
    uploadIdentity,
  } = params;

  /**
   * The single submit path for Enter, the send button, and the form.
   *
   * `submitInFlight` is a ref rather than `isSubmitting` because a second Enter can land before
   * React has re-rendered with the new state, which would send the message twice.
   */
  const submitDraft = useCallback(
    async (segments: Segment[], gesture: BusySubmitGesture = "enter") => {
      // `canSendDraft` rather than `isEmpty`: a screenshot with no words is a message, and an
      // upload still in flight is not one yet, whatever is typed alongside it.
      //
      // `overCap` is asked here as well as at the button, and not only there: Enter reaches this
      // function through prompt-area's own `onSubmit`, which has never looked at `canSend`. A gate
      // drawn on the button alone would refuse the press and accept the keystroke.
      const rawSubmitted = toDraft(segments, staged);
      if (
        !disabled &&
        needsModelSetup &&
        (canSendDraft(rawSubmitted) || replyQuotesRef.current.length > 0)
      ) {
        if (effectiveIsAdmin) {
          toast.info(
            "尚未配置聊天模型，草稿已保留，请先点击「配置模型」完成设置。",
          );
          configureModelBtnRef.current?.focus();
        } else {
          toast.info(
            "当前尚未配置聊天模型，草稿已保留，请联系管理员配置模型后再发送。",
          );
        }
        return;
      }
      if (
        !canSendDraft(rawSubmitted) ||
        overCap(rawSubmitted) ||
        needsModelSetup ||
        sendBlocked ||
        disabled ||
        dictation.session.getSnapshot().phase !== "idle" ||
        // 正在切会话：这个输入框属于旧会话，不发，草稿留着（FIX-PLAN P1-1）。
        sendTargetsStaleChannel(channelId)
      ) {
        return;
      }
      for (const attachment of rawSubmitted.attachments) {
        const key = uploadIdentity.keyOf(attachment);
        const original = fileDraft.current.get(key);
        if (original) fileDraft.current.set(key, { ...original, attachment });
      }

      const quoteLine = formatComposerQuotesForPrompt(replyQuotes);
      const submitted = quoteLine
        ? { ...rawSubmitted, text: `${quoteLine}${rawSubmitted.text}` }
        : rawSubmitted;
      const submittedQuotes = replyQuotes;
      const submittedQuoteRevision = quoteRevision.current;
      const clearSubmittedQuote = () => {
        uncertainDraft.current = false;
        restoredQuotedSend.current = null;
        replyQuotesRef.current = [];
        setReplyQuotes([]);
      };

      /*
       * A TURN IS IN FLIGHT, AND THIS IS THE FORK THE WHOLE AFFORDANCE HANGS ON.
       *
       * With somewhere to park it the message goes there and the box empties, so the person sees
       * their words land. Without, we are back to refusing, which is what every caller that does
       * not queue still gets.
       *
       * It returns before `submitInFlight` and `isSubmitting` are touched on purpose. Those guard
       * one send from starting twice; a send here is held open for the length of the whole run, so
       * borrowing them for a parked message would let the first turn lock out every correction
       * typed while it worked — the exact thing this exists to allow.
       */
      const submittedPlain = rawSubmitted.text;
      const clearSubmittedValue = () => {
        setValue((current) =>
          clearSubmittedDraftSegments(current, segments, submittedPlain),
        );
      };

      if (isBusy) {
        if (!onQueue) {
          return;
        }
        const resolvedMode = resolveBusySubmitMode({
          preferred: busySendMode,
          busy: true,
          gesture,
          coarsePointer,
        });
        const queueDeliveryMode: BusySendMode =
          resolvedMode === "queue" ? "queue" : "smart";
        clearSubmittedQuote();
        clearSubmittedValue();
        markDraftSent(draftKey, submitted.text);
        dismissRejections();
        // 停在输入框里：插话是这里本来的用法（一段回答里可以连着补），点过发送按钮之后只要按字就行。
        promptAreaRef.current?.focus();
        // Taken off the composer as the message is parked, so the strip empties with the words
        // rather than leaving the files looking like they are still to be sent. Only these —
        // `consumeAttachments()` takes every `ready` attachment, including ones a send already
        // in flight is riding, and that send's own `finally` still needs them to hand back if it
        // fails. `submitted.attachments` is `staged`, which already excludes those.
        //
        // Released BEFORE the chips go, and this order is not cosmetic: the parked message owns
        // these rows now and will send them later, so the reconciler must be told before it sees
        // the chips disappear — otherwise it reads a queued message's attachments as abandoned and
        // deletes the rows out from under it.
        releaseStagedRows(submitted.attachments, false);
        for (const attachment of submitted.attachments) {
          removeAttachment(attachment.id);
        }
        triggerSweep();
        onQueue(submitted, queueDeliveryMode);
        return;
      }

      if (submitInFlight.current || !onSubmit) {
        return;
      }

      submitInFlight.current = true;
      triggerSweep();
      clearSubmittedQuote();
      setIsSubmitting(true);
      // Clear only the submitted draft prefix; preserve concurrent typing if any.
      clearSubmittedValue();
      // 记下的草稿当场清掉、记下这句发过了（§88.4）：哪怕下一刻就切走 / 刷新，也不会在输入框里复活。
      markDraftSent(draftKey, submitted.text);
      /*
       * The refusals go with them, and do NOT come back if the send fails. They are about files
       * that never made it onto this message, so the words being restored has nothing to do with
       * them; putting them back would be an old complaint reappearing next to a new attempt.
       */
      dismissRejections();
      /*
       * 点发送后立刻交回焦点；回答结束时不再重新抢回光标。
       *
       * 以前点发送按钮：焦点留在按钮上，编辑器失焦 → prompt-area 150ms 后把高度收成一行，输入框整块塌一下；
       * 回答跑完再 focus 一次又弹回来。人在这段时间里是想接着打字的（排队补话 / 下一句），光标就该在这里。
       */
      promptAreaRef.current?.focus();
      // The strip is cleared optimistically too, but by hiding rather than by consuming: these
      // ids leave the composer now, so nothing on screen can send them a second time, and the
      // `finally` below is what decides whether they come back.
      const riding = submitted.attachments.map((attachment) => attachment.id);
      setSending(riding);
      try {
        await onSubmit(submitted);
        // Only once the send has become a message, and only the ones that rode on it —
        // `consumeAttachments()` would also swallow anything attached while the run was in
        // flight, which belongs to the next message and has never been sent.
        //
        // Released first, for the reason the queue branch above gives: the message carries these
        // rows now, and a reconciler that saw the chips go without being told would delete
        // attachments that have just been sent.
        if (chatFileAgentId && rawSubmitted.text) {
          void recordComposerHabit({
            botId: chatFileAgentId,
            text: rawSubmitted.text,
          });
        }
        releaseStagedRows(submitted.attachments);
        for (const id of riding) {
          removeAttachment(id);
        }
      } catch (error) {
        /*
         * THE WORDS COME BACK IN FRONT OF WHATEVER ARRIVED WHILE THE SEND WAS OUT, NOT OVER IT.
         *
         * The editor is never disabled mid-turn, and that is deliberate — it is how a correction
         * gets typed at a Bot that is already working. So by the time a send fails the box may well
         * hold something newer than the message that failed. `setValue(segments)` wrote straight
         * over it: the failed message came back and the sentence typed after it was gone, with
         * nothing said about either. Both are somebody's words, so neither may be dropped; the
         * restored ones go ahead of the newer ones and the person edits the join.
         */
        const restoreQuote =
          submittedQuotes.length > 0 &&
          quoteRevision.current === submittedQuoteRevision;
        if (restoreQuote) {
          replyQuotesRef.current = submittedQuotes;
          setReplyQuotes(submittedQuotes);
        }
        // A newer quote belongs to the next draft; retain the failed quote inline instead.
        const restoredSegments =
          quoteLine && !restoreQuote
            ? mergeAdjacentTextSegments([text(quoteLine), ...segments])
            : segments;
        const restored: RestoredQuotedSend = {
          fullText: submitted.text,
          bodyText: toDraft(restoredSegments).text,
          quote: restoreQuote ? (submittedQuotes[0] ?? null) : null,
          quotes: restoreQuote ? submittedQuotes : null,
        };
        restoredQuotedSend.current = restored;
        uncertainDraft.current = error instanceof SendDeliveryUnknownError;
        if (!uncertainDraft.current) {
          markDraftRejected(draftKey, submitted.text);
          setThreadUi(draftKey, { restoredSend: restored });
          const rejectedIds = new Set(riding);
          for (const [key, saved] of fileDraft.current) {
            if (!saved.attachment || !rejectedIds.has(saved.attachment.id))
              continue;
            const { submission: _submission, ...draftFile } = saved;
            fileDraft.current.set(key, draftFile);
          }
          saveFileDraft();
        }
        setValue((current) => {
          // An attachment-only message has no words to restore, and putting an empty segment list
          // back would clear a box somebody has since typed into.
          if (isSegmentsEmpty(restoredSegments)) {
            return current;
          }
          if (isSegmentsEmpty(current)) {
            return restoredSegments;
          }
          return mergeAdjacentTextSegments([
            ...restoredSegments,
            text(" "),
            ...current,
          ]);
        });
        /*
         * NOT RETHROWN, AND THE RETHROW THIS REPLACES REACHED NOTHING.
         *
         * `submitDraft` has exactly two callers: `handleFormSubmit`, which does
         * `void submitDraft(value)`, and PromptArea's `onSubmit`, which calls it and ignores the
         * promise. Neither awaits and neither catches, so every failed send became an unhandled
         * rejection — and in this repository's test runner, a failure attributed to whichever test
         * happened to be running when it surfaced, which is why two composer suites carry notes
         * saying a failed send could not be driven from them at all.
         *
         * Nothing is hidden by stopping. The caller is the half that knows what went wrong and it
         * already reports it: `conversation-view.tsx` shows a failed turn through its own notice,
         * and its drain path catches this same rejection under a comment saying the composer's
         * throw exists only so the composer can put the words back. Putting the words back is what
         * this catch does, so there is nothing left for the throw to carry.
         */
      } finally {
        // Handed back to the composer either way: on success they are already gone from the
        // hook's own state, and on failure this is what puts the chips back beside the restored
        // words rather than leaving somebody to re-pick files that are still staged server-side.
        setSending([]);
        submitInFlight.current = false;
        setIsSubmitting(false);
        // Sending already returned focus synchronously. Completion must not steal it back
        // after the person has moved to another input or conversation.
      }
    },
    [
      busySendMode,
      coarsePointer,
      channelId,
      chatFileAgentId,
      configureModelBtnRef,
      disabled,
      effectiveIsAdmin,
      needsModelSetup,
      sendBlocked,
      dictation.session,
      dismissRejections,
      isBusy,
      onQueue,
      onSubmit,
      releaseStagedRows,
      removeAttachment,
      replyQuotes,
      staged,
      draftKey,
      uploadIdentity,
      saveFileDraft,
      triggerSweep,
      uncertainDraft,
      submitInFlight,
      setValue,
      setSending,
      setReplyQuotes,
      setIsSubmitting,
      restoredQuotedSend,
      promptAreaRef,
      fileDraft,
      quoteRevision,
      replyQuotesRef,
    ],
  );

  return {
    submitDraft,
  };
}
