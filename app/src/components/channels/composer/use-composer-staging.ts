import type * as React from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { useReportPendingAttachments } from "@/lib/activity";
import { MAX_IMAGE_BYTES } from "@/lib/channels/attachments";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { PersistedDraftFile } from "@/lib/chat/draft-attachment-store";
import { deleteChatFile } from "@/lib/chat-files";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  getImageSizeTransition,
  type ImageSizeTransition,
  normalizePickedImages,
} from "@/lib/image-normalize";
import { chatFileRowId, stagedRowId } from "./attachments";
import { discardStagedAttachment, withMediaTypeOnly } from "./composer-helpers";
import { screenPickedFiles } from "./picked-files";
import type { RejectedFile } from "./rejected-files";

type UseComposerStagingParams = {
  abortedUploads: React.RefObject<Set<string>>;
  attachments: Attachment[];
  attachmentsEnabled: boolean;
  channelId: string | undefined;
  chatFileAgentId: string | null | undefined;
  disabled: boolean;
  disabledRef: React.RefObject<boolean>;
  draftKey: string | undefined;
  ensurePreviewUrl: (key: string, file: File) => void;
  fileDraft: React.RefObject<Map<string, PersistedDraftFile>>;
  normalizedImageSizes: React.RefObject<Map<string, ImageSizeTransition>>;
  onAttachWithoutChannel: ((files: File[]) => void) | undefined;
  pastedSources: React.RefObject<WeakMap<File, string>>;
  pastedTexts: React.RefObject<Map<string, string>>;
  processFiles: (files: File[] | FileList) => Promise<void>;
  queuedAttachmentCount: number;
  removeAttachment: (id: string) => void;
  removedDuringRestore: React.RefObject<Set<string>>;
  restoringFiles: React.RefObject<boolean>;
  revokePreviewUrl: (key: string) => void;
  saveFileDraft: () => void;
  setRejected: (value: React.SetStateAction<RejectedFile[]>) => void;
  triggerSweep: () => void;
  uploadAborts: React.RefObject<Map<string, AbortController>>;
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
  uploadedChatFiles: React.RefObject<Set<string>>;
  uploadedRows: React.RefObject<Set<string>>;
};

export function useComposerStaging(params: UseComposerStagingParams) {
  const {
    abortedUploads,
    attachments,
    attachmentsEnabled,
    channelId,
    chatFileAgentId,
    disabled,
    disabledRef,
    draftKey,
    ensurePreviewUrl,
    fileDraft,
    normalizedImageSizes,
    onAttachWithoutChannel,
    pastedSources,
    pastedTexts,
    processFiles,
    queuedAttachmentCount,
    removeAttachment,
    removedDuringRestore,
    restoringFiles,
    revokePreviewUrl,
    saveFileDraft,
    setRejected,
    triggerSweep,
    uploadAborts,
    uploadIdentity,
    uploadedChatFiles,
    uploadedRows,
  } = params;

  /**
   * THERE IS A CHANNEL TO UPLOAD TO **AND** THIS CONVERSATION CAN STILL TAKE A MESSAGE.
   *
   * `disabled` used to gate sending and nothing else, so every one of the three doors — the drop,
   * the paste, and the `+` button with its input — went on accepting files for a channel whose
   * coworker has been deleted. Each one becomes a row staged server-side that counts against that
   * channel's cap and waits for the sweeper, attached to a message the screen has already said can
   * never be sent, with nothing connecting the two.
   *
   * Every door reads this rather than `attachmentsEnabled`, and `stageFiles` re-asks it besides:
   * `onImagePaste` is PromptArea's call and not ours, so the choke point has to answer for itself.
   */
  const canAttach = attachmentsEnabled && !disabled;
  /**
   * 新话题页（A1）：这里没有对话可上传，但调用方能马上建一段。三个入口照样收文件，原样交出去；筛选、
   * 上限、拒收的说法都在跳过去之后那个输入框里（它重新放上这些文件时走的就是 `stageFiles`）。
   */
  const handsOff =
    !attachmentsEnabled && !disabled && onAttachWithoutChannel !== undefined;
  const handOffInputRef = useRef<HTMLInputElement>(null);

  /**
   * THE ATTACHMENTS A SEND IN FLIGHT IS ALREADY CARRYING, HIDDEN FOR THE LENGTH OF THE RUN.
   *
   * `onSubmit` does not resolve until the whole run does, so between the press and the answer a
   * screenshot was on screen twice — once in the transcript and once still in the strip — and
   * `canSendDraft` unlocks on attachments alone, so the text box being empty did not disable
   * anything: one more press queued the identical attachment ids into a second message. That
   * duplicate is what this exists to close.
   *
   * THE OTHER WAY TO CLOSE IT, AND WHY NOT IT. Calling `consumeAttachments()` optimistically
   * alongside `setValue([])` is three lines and loses the strip whenever a send fails. This file
   * will not make that trade: a failed send already puts the words back, and files that vanished
   * from the composer at the same moment would be exactly the thing it never does quietly — the
   * whole `RejectedFiles` apparatus above exists because a file that disappears with nothing said
   * about it is the worst outcome here, and these ones are still staged server-side, so nothing on
   * screen would connect them to the 409 they later cause. So the send takes a snapshot of the ids
   * instead, they are hidden while it runs, and the catch hands them straight back with the words.
   *
   * State rather than a ref, because `images`, `files` and `draft` are memos keyed on the
   * attachments: a ref would not invalidate them, and the chips would sit there for the whole run,
   * which is the bug itself.
   */
  const [sending, setSending] = useState<readonly string[]>([]);

  /**
   * What is on the composer right now: everything staged, less whatever a send in flight already
   * took. Every reader goes through this — the per-message cap, both halves of the strip, and the
   * draft both buttons are enabled from — so there is no path left on which an attachment that has
   * already been sent can be counted, drawn, or sent again.
   */
  const staged = useMemo(
    () => attachments.filter((attachment) => !sending.includes(attachment.id)),
    [attachments, sending],
  );

  /**
   * 「有新版本，点此刷新」靠这个登记知道输入框还有未发送附件；本机存储失败时也保留刷新前的提醒。
   */
  useReportPendingAttachments(draftKey ?? channelId, staged.length);

  /**
   * Take a chip off the strip. That is all this does, and the row it stood for is deliberately
   * somebody else's problem — `reconcileStagedRows` below.
   *
   * IT USED TO DELETE THE ROW ITSELF, AND COULD ONLY EVER DO HALF THE JOB. It read the id off the
   * attachment, so it worked for a `ready` chip and did nothing at all for one whose upload was
   * still in flight — there is no id on that one yet. The comment said the in-flight case was the
   * sweeper's and treated it as harmless. It is not: `uploadGroup` is minted once per composer and
   * lives for the whole mount, so the row that lands a moment later is counted by the server
   * against THIS composer, while the chip it belonged to is gone from the strip. The screen counts
   * seven, the server counts eight, and the next pick comes back 409 naming a file nobody can see —
   * verbatim the failure `uploadGroup` was introduced to remove, reached through a Remove button
   * instead of through a closed tab.
   *
   * Splitting the answer across two functions is what left the gap, so there is one function now,
   * and it is the one that can see both halves.
   */
  const discardAttachment = useCallback(
    // Unconditional: the person asked for the chip to be gone, and nothing here is allowed to make
    // that wait on a round trip.
    (id: string) => {
      const attachment = attachments.find((each) => each.id === id);
      if (attachment) {
        const key = uploadIdentity.keyOf(attachment);
        pastedTexts.current.delete(key);
        // Still going up: cancel the request too, so the bytes stop and no row is left behind.
        // Still waiting its turn (the SDK uploads one at a time): mark it, so it is never sent.
        if (attachment.status === "uploading") {
          const controller = uploadAborts.current.get(key);
          uploadAborts.current.delete(key);
          abortedUploads.current.add(key);
          controller?.abort();
        }
      }
      if (attachment) {
        const key = uploadIdentity.keyOf(attachment);
        if (restoringFiles.current) removedDuringRestore.current.add(key);
        fileDraft.current.delete(key);
        revokePreviewUrl(key);
      }
      saveFileDraft();
      removeAttachment(id);
    },
    [
      attachments,
      removeAttachment,
      uploadIdentity,
      saveFileDraft,
      revokePreviewUrl,
      uploadAborts,
      restoringFiles,
      fileDraft,
      removedDuringRestore,
      pastedTexts,
      abortedUploads,
    ],
  );

  /**
   * GIVE BACK EVERY ROW THAT NO LONGER HAS A CHIP — THE ONE PLACE THAT DECIDES THIS.
   *
   * A row this composer uploaded is either on the strip, or owned by a message, or nobody's. The
   * third is the leak, and it has two sources that used to be handled differently and one of them
   * not at all: a `ready` chip removed by hand, and a chip removed while its upload was still in
   * the air. Reconciling what was uploaded against what is drawn catches both without having to
   * know which happened.
   *
   * WHY IT CANNOT BE DONE AT THE MOMENT OF THE REMOVAL, WHICH IS THE OBVIOUS PLACE. `onUpload` is
   * handed a `File` and nothing else; the SDK mints the placeholder id itself and never says which
   * placeholder a given call belongs to. So at the moment somebody removes an uploading chip there
   * is no id to record, and when the upload lands there is no way to ask whether the chip it
   * belonged to is the one that went. Absence is the only signal that survives that, and it is a
   * complete one.
   *
   * WAITING FOR NOTHING TO BE UPLOADING IS THE WHOLE OF THE SAFETY. Between `onUpload` returning an
   * id and the SDK writing it onto its placeholder there is a window in which the row is known and
   * not yet drawn, and deleting there would destroy a live attachment. While that window is open
   * the placeholder is still `uploading` in committed state, so this gate closes exactly over it.
   * The gate is read off `attachments` rather than off the `staging` ref next to `stagedCount`
   * deliberately: a ref is not a render, so a ref-gated pass could skip the last commit and never
   * be woken again — a stale count self-corrects on the next commit, an un-deleted row does not.
   *
   * `attachments` and not `staged`: a send in flight only HIDES its attachments, and they are still
   * the composer's until the send becomes a message.
   */
  useExternalConnection(objectConnectionKey(attachments), () => {
    if (
      uploadedRows.current.size === 0 &&
      uploadedChatFiles.current.size === 0
    ) {
      return;
    }
    if (attachments.some((attachment) => attachment.status === "uploading")) {
      return;
    }
    const drawn = new Set<string>();
    const drawnChatFiles = new Set<string>();
    for (const attachment of attachments) {
      const rowId = stagedRowId(attachment);
      if (rowId !== undefined) {
        drawn.add(rowId);
      }
      const chatFileId = chatFileRowId(attachment);
      if (chatFileId !== undefined) {
        drawnChatFiles.add(chatFileId);
      }
    }
    for (const rowId of uploadedRows.current) {
      if (drawn.has(rowId)) {
        // Still on the strip. Left in the set on purpose: it may yet be removed, and this is the
        // only thing watching for that.
        continue;
      }
      uploadedRows.current.delete(rowId);
      discardStagedAttachment(rowId);
    }
    for (const chatFileId of uploadedChatFiles.current) {
      if (drawnChatFiles.has(chatFileId)) {
        continue;
      }
      uploadedChatFiles.current.delete(chatFileId);
      void deleteChatFile(chatFileId);
    }
  });

  /**
   * How many attachments the next screen must count, including any this tick has already accepted.
   *
   * `staged.length` is a number captured at render, and `stageFiles` is async, so two gestures in
   * one tick — two drops in a row, or a drop landing on a paste — both read the same stale count
   * and both accept a full cap's worth. Five files and five more went out as ten uploads against a
   * cap of eight, and the server refused the surplus: a 409 the person had been given no chance to
   * avoid, which is the exact failure this whole change exists to remove.
   *
   * A ref, because the correction has to be visible to the second caller in the SAME tick, and no
   * state update is.
   */
  const stagedCount = useRef(0);

  /**
   * How many accepted files are between `stageFiles` and their placeholders.
   *
   * This exists only to say when `stagedCount` may be resynced, and it is not optional: the hook
   * adds placeholders ONE AT A TIME, so mid-flight `staged.length` is a number that is still
   * climbing. Resyncing from it there would hand the reservation straight back — the first version
   * of this did, and the second gesture screened against 1 instead of 5.
   */
  const staging = useRef(0);

  /*
   * Every commit, and cheap: whenever nothing is in flight, the hook's own count is the truth, and
   * that is how a removal, a send taking its attachments off, or a file the SDK refused after we
   * accepted it all get back into the number.
   */
  useExternalConnection(
    `${staged.length}\0${staging.current}\0${stagedCount.current}`,
    () => {
      if (staging.current === 0) {
        stagedCount.current = staged.length;
      }
    },
  );

  /**
   * The one way a file gets from a person's hands into the upload queue.
   *
   * SCREENING HAPPENS HERE, BEFORE `processFiles`, AND THAT ORDER IS THE WHOLE POINT. The SDK
   * enforces `accept` and `maxSize` itself and phrases its refusals for a machine — `File
   * "logo.svg" is not accepted. Supported types: image/png,…` — where `screenPickedFiles` writes a
   * sentence naming the file and the limit it hit. Anything this refuses never reaches the SDK, so
   * a refused file produces exactly one reason, in our words.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: draftKey / uploadIdentity 等是有意的回调重建条件（上传身份换了筛文件的逻辑也换）
  const stageFiles = useCallback(
    async (picked: readonly File[]) => {
      // The last gate, and the only one `onImagePaste` passes: PromptArea decides on its own when
      // to hand an image over, so a door we do not own still arrives here.
      if (disabled) {
        return;
      }
      let filesToScreen: readonly File[] = picked;
      let normalizedTransitions: Map<File, ImageSizeTransition> | null = null;
      if (picked.some((file) => file.size > MAX_IMAGE_BYTES)) {
        const normalizedBatch = await normalizePickedImages(picked);
        if (disabledRef.current) {
          return;
        }
        filesToScreen = normalizedBatch.files;
        normalizedTransitions = normalizedBatch.transitions;
      }
      const screened = screenPickedFiles(filesToScreen, {
        // What is on the composer, not what the hook is holding: an attachment riding on a send
        // in flight belongs to that message's count, not to the one being built now.
        //
        // WHICH IS TRUE OF A SEND THAT LANDS AND NOT OF ONE THAT FAILS, and this number cannot
        // tell them apart at the moment it is read — the send is still out. A failure hands the
        // riding files back onto a strip that has filled up behind them, and the draft is then
        // over the cap however carefully this counted. `tooManyStaged` is what catches that,
        // because it asks about the strip as it actually is rather than predicting it.
        //
        // PLUS WHAT IS PARKED, which is on nobody's strip and is still counted by the server —
        // see `queuedAttachmentCount`. Without the second half the client accepts a pick the
        // server then refuses with a 409 the person was given no chance to avoid.
        alreadyStaged: stagedCount.current + queuedAttachmentCount,
        allowDocuments: Boolean(chatFileAgentId),
      });
      if (screened.rejected.length > 0) {
        setRejected((current) => [...current, ...screened.rejected]);
      }
      if (screened.accepted.length === 0) {
        return;
      }
      // Both bumps happen BEFORE the await, so a second gesture in this same tick screens against
      // a number that already includes these.
      stagedCount.current += screened.accepted.length;
      staging.current += screened.accepted.length;
      // Each file gets its own local id here, before the SDK draws its placeholder (see
      // `upload-identity.ts`); a long paste's preview text is filed under that id.
      const stagedEntries: { id: string; sent: File }[] = [];
      const outgoing = screened.accepted.map((file) => {
        const sent = withMediaTypeOnly(file);
        const id = uploadIdentity.assign(sent);
        stagedEntries.push({ id, sent });
        const sizeTransition =
          normalizedTransitions?.get(file) ?? getImageSizeTransition(file);
        if (sizeTransition) {
          normalizedImageSizes.current.set(id, sizeTransition);
        }
        fileDraft.current.set(id, { id, file });
        ensurePreviewUrl(id, file);
        const pasted = pastedSources.current.get(file);
        if (pasted !== undefined) pastedTexts.current.set(id, pasted);
        return sent;
      });
      saveFileDraft();
      try {
        await processFiles(outgoing);
      } catch (error) {
        for (const { id, sent } of stagedEntries) {
          uploadIdentity.forget(sent);
          const entry = fileDraft.current.get(id);
          if (entry && !entry.attachment && !entry.failedReason) {
            if (restoringFiles.current) removedDuringRestore.current.add(id);
            fileDraft.current.delete(id);
            revokePreviewUrl(id);
          }
        }
        saveFileDraft();
        throw error;
      } finally {
        staging.current -= screened.accepted.length;
      }
    },
    [
      disabled,
      processFiles,
      queuedAttachmentCount,
      chatFileAgentId,
      draftKey,
      uploadIdentity,
      saveFileDraft,
      triggerSweep,
    ],
  );
  const stageFilesRef = useRef(stageFiles);
  stageFilesRef.current = stageFiles;

  /** Put a failed upload back through the same door it came in by — screening, cap and all. */
  /** Tiles already retried: a double click must not put the same file up twice. */
  const retried = useRef(new Set<string>());

  return {
    canAttach,
    discardAttachment,
    handOffInputRef,
    handsOff,
    retried,
    setSending,
    stageFiles,
    stageFilesRef,
    staged,
    stagedCount,
  };
}
