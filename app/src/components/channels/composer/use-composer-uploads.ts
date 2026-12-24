import type * as React from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { type Attachment, useAttachments } from "@/lib/chat/attachment-state";
import type { PersistedDraftFile } from "@/lib/chat/draft-attachment-store";
import { objectConnectionKey } from "@/lib/connection-key";
import { t } from "@/lib/i18n";
import { newId } from "@/lib/new-id";
import type { FailedUpload } from "./attachment-strip";
import {
  attachmentsConfigFor,
  chatFileRowId,
  stagedRowId,
} from "./attachments";
import type { DroppedAttachments, UploadFailure } from "./composer-helpers";
import { draftTrackingId, droppedReason } from "./composer-helpers";
import type { RejectedFile } from "./rejected-files";
import { createUploadIdentity } from "./upload-identity";
import { createUploadProgressStore } from "./upload-progress";

type UseComposerUploadsParams = {
  acceptedDuringRestore: React.RefObject<Set<string>>;
  channelId: string | undefined;
  chatFileAgentId: string | null | undefined;
  droppedAttachments: DroppedAttachments | undefined;
  fileDraft: React.RefObject<Map<string, PersistedDraftFile>>;
  removedDuringRestore: React.RefObject<Set<string>>;
  restoringFiles: React.RefObject<boolean>;
  revokePreviewUrl: (key: string) => void;
  saveFileDraft: () => void;
};

export function useComposerUploads(params: UseComposerUploadsParams) {
  const {
    acceptedDuringRestore,
    channelId,
    chatFileAgentId,
    droppedAttachments,
    fileDraft,
    removedDuringRestore,
    restoringFiles,
    revokePreviewUrl,
    saveFileDraft,
  } = params;

  /**
   * EVERY REFUSAL THIS COMPOSER HAS EVER MADE, BECAUSE NOTHING ELSE REMEMBERS THEM.
   *
   * An `Attachment` has no error state and the hook has no retry: a failed upload removes the
   * placeholder from the strip and calls `onUploadFailed` exactly once, so a refusal that is not
   * kept here is a file that vanished from the composer with nothing said about it. Our own
   * pre-check adds to the same list, so the two sources of "no" read as one list of reasons.
   */
  const [rejected, setRejected] = useState<RejectedFile[]>([]);

  const dismissRejections = useCallback(() => setRejected([]), []);
  /** How far each upload has got — outside React state, see `upload-progress.ts`. */
  const [progressStore] = useState(createUploadProgressStore);
  /**
   * Which upload is which: every per-upload record below is keyed by the attachment's own local id,
   * not its file name + size — see `upload-identity.ts`.
   */
  const [uploadIdentity] = useState(() => createUploadIdentity(newId));
  /**
   * Each in-flight upload's AbortController, keyed by local id like the progress store, so taking a
   * chip off mid-upload cancels ITS request (and only its) instead of letting a megabyte finish
   * going up for nothing. An entry leaves when its upload lands, fails or is cancelled.
   */
  const uploadAborts = useRef(new Map<string, AbortController>());
  /** Uploads cancelled on purpose: their rejection is the person's own doing, not news. */
  const abortedUploads = useRef(new Set<string>());
  /** The full text of each long paste that became a card, for its preview; see `handleRawPaste`. */
  const pastedTexts = useRef(new Map<string, string>());
  /** A pasted-text file's text until `stageFiles` gives it a local id to be filed under. */
  const pastedSources = useRef(new WeakMap<File, string>());
  /** Uploads that failed on the way to the server, kept as tiles with a retry (audit M4-3). */
  const [failedUploads, setFailedUploads] = useState<
    (Omit<FailedUpload, "name"> & { file: File; saved?: PersistedDraftFile })[]
  >([]);

  /**
   * `newId()` rather than `crypto.randomUUID()`, for the reason `uploadGroup` below sets out at
   * length: the function is ABSENT outside a secure context, so on a deployment served over plain
   * `http://<address>` this throws rather than returning something worse.
   *
   * The throw would land in the worst possible place. This is the SDK's `onUploadFailed`, called
   * from inside `processFiles` — so the report of a failed upload would itself fail, the file
   * would leave the strip the way a failed upload always does, and the sentence explaining it
   * would never arrive. Every upload refusal in the app comes through here.
   */
  const recordRejection = useCallback(
    (failure: UploadFailure) => {
      const failedKey = uploadIdentity.keyOfFile(failure.file);
      uploadIdentity.forget(failure.file);
      progressStore.clear(failedKey);
      uploadAborts.current.delete(failedKey);
      pastedTexts.current.delete(failedKey);
      revokePreviewUrl(failedKey);
      if (abortedUploads.current.delete(failedKey)) return;
      /*
       * A FAILED UPLOAD KEEPS ITS TILE (audit M4-3). The SDK has already taken the placeholder off the
       * strip, but the `File` is still in hand here, so it goes back on as a failed tile with the
       * reason and a retry rather than vanishing and leaving the person to find the file again.
       * Refusals of the file itself (type, size) are still news about a file that will never go, so
       * they stay in the refusal list.
       */
      if (failure.reason === "upload-failed") {
        const existing = fileDraft.current.get(failedKey);
        if (existing) {
          const { attachment: _attachment, ...rest } = existing;
          fileDraft.current.set(failedKey, {
            ...rest,
            failedReason: failure.message,
          });
        } else {
          fileDraft.current.set(failedKey, {
            id: failedKey,
            file: failure.file,
            failedReason: failure.message,
          });
        }
        saveFileDraft();
        setFailedUploads((current) => [
          ...current,
          { id: failedKey, file: failure.file, reason: failure.message },
        ]);
        return;
      }
      if (restoringFiles.current) removedDuringRestore.current.add(failedKey);
      fileDraft.current.delete(failedKey);
      saveFileDraft();
      setRejected((current) => [
        ...current,
        {
          id: newId(),
          name: failure.file.name,
          reason: failure.message,
        },
      ]);
    },
    [
      uploadIdentity,
      progressStore,
      saveFileDraft,
      revokePreviewUrl,
      removedDuringRestore,
      restoringFiles,
      fileDraft,
    ],
  );

  /**
   * THIS COMPOSER'S UPLOAD GROUP: one key, minted once, sent with every upload it makes.
   *
   * The per-message cap has two enforcers, and before this they counted different sets. The client
   * counts what is on its own screen; the server counted every unsent row this person had in this
   * channel. They agree only while nothing has been left behind — and a closed tab, a stopped run
   * or a removed queued message leaves exactly that. The client would then accept a pick the server
   * refused with a 409 naming files nobody could see, and eight orphans locked uploads in that
   * channel until the sweeper's 24-hour window expired. Grouping the rows by the composer that
   * staged them is what makes both sides count the same set.
   *
   * The upload group is per mount. Draft persistence separately retains originals and uploaded
   * references, so a reload can reuse surviving staged rows without reusing this upload group.
   *
   * `newId()` rather than `crypto.randomUUID()`, which does not exist outside a secure context —
   * on a deployment reached at plain `http://<address>` the call is not merely wrong, it throws,
   * and the throw here would abort the whole screening pass rather than fail one upload. See
   * `lib/new-id.ts`.
   *
   * Lazy `useState` rather than `useRef(newId())`, whose argument would be evaluated on every
   * render to be thrown away — cheap, but it would also mean the id nobody keeps is minted
   * hundreds of times per composer.
   */
  const [uploadGroup] = useState(newId);

  /**
   * EVERY SERVER ROW THIS COMPOSER HAS CREATED AND NOT YET ACCOUNTED FOR.
   *
   * A row leaves this set exactly one of two ways: a message takes ownership of it
   * (`releaseStagedRows`, on send and on queue), or the reconciler below finds it has no chip left
   * and gives it back to the server. Anything still in here is a row whose fate is undecided.
   *
   * A ref rather than state: nothing on screen is drawn from it, and a set that re-rendered the
   * composer on every upload would invalidate all four attachment memos for no visible reason.
   */
  const uploadedRows = useRef<Set<string>>(new Set());
  /** 与 `uploadedRows` 对称：记录本输入框直传至 `/api/chat-files`、尚未随消息发出的文档 id。 */
  const uploadedChatFiles = useRef<Set<string>>(new Set());

  const recordUpload = useCallback(
    (attachmentId: string, file: File) => {
      uploadedRows.current.add(attachmentId);
      // Landed: nothing left to cancel or to count up.
      const key = uploadIdentity.keyOfFile(file);
      uploadAborts.current.delete(key);
      abortedUploads.current.delete(key);
      progressStore.clear(key);
    },
    [uploadIdentity, progressStore],
  );

  const recordChatFileUpload = useCallback(
    (chatFileId: string, file: File) => {
      uploadedChatFiles.current.add(chatFileId);
      const key = uploadIdentity.keyOfFile(file);
      uploadAborts.current.delete(key);
      abortedUploads.current.delete(key);
      progressStore.clear(key);
    },
    [uploadIdentity, progressStore],
  );

  /**
   * These rows belong to a message now, not to this composer, so it must stop offering to delete
   * them. Called before the chips are taken off, on both paths where a draft carries its
   * attachments away — the send that became a message, and the parked message the queue now owns.
   *
   * Getting this wrong in the other direction is the expensive one: leave a row in the set and the
   * reconciler will notice the chip has gone and DELETE an attachment that has just been sent, or
   * that a queued message is still waiting to send.
   */
  const releaseStagedRows = useCallback(
    (released: readonly Attachment[], accepted = true) => {
      for (const attachment of released) {
        const rowId = stagedRowId(attachment);
        if (rowId !== undefined) {
          uploadedRows.current.delete(rowId);
        }
        const chatFileId = chatFileRowId(attachment);
        if (chatFileId !== undefined) {
          uploadedChatFiles.current.delete(chatFileId);
        }
        pastedTexts.current.delete(uploadIdentity.keyOf(attachment));
      }
      if (accepted) {
        if (restoringFiles.current) {
          for (const attachment of released) {
            const trackingId = draftTrackingId(attachment);
            if (trackingId) acceptedDuringRestore.current.add(trackingId);
            removedDuringRestore.current.add(uploadIdentity.keyOf(attachment));
          }
        }
        const releasedIds = new Set(
          released.map((attachment) => attachment.id),
        );
        for (const [key, saved] of fileDraft.current)
          if (saved.attachment && releasedIds.has(saved.attachment.id)) {
            if (restoringFiles.current) removedDuringRestore.current.add(key);
            fileDraft.current.delete(key);
            revokePreviewUrl(key);
          }
        saveFileDraft();
      }
    },
    [
      uploadIdentity,
      saveFileDraft,
      revokePreviewUrl,
      fileDraft,
      restoringFiles,
      removedDuringRestore,
      acceptedDuringRestore,
    ],
  );

  const attachmentsConfig = useMemo(
    () =>
      channelId
        ? attachmentsConfigFor(
            channelId,
            uploadGroup,
            recordRejection,
            recordUpload,
            (file, fraction) =>
              progressStore.set(uploadIdentity.keyOfFile(file), fraction * 100),
            (file) => {
              const key = uploadIdentity.keyOfFile(file);
              const controller = new AbortController();
              // Its chip was taken off while it still waited in the SDK's queue: never send it.
              if (abortedUploads.current.has(key)) controller.abort();
              else uploadAborts.current.set(key, controller);
              return controller.signal;
            },
            chatFileAgentId,
            recordChatFileUpload,
          )
        : undefined,
    [
      channelId,
      uploadGroup,
      recordRejection,
      recordUpload,
      progressStore,
      uploadIdentity,
      chatFileAgentId,
      recordChatFileUpload,
    ],
  );

  /**
   * The queue just left these behind, and they need the same rejection treatment a pick-time
   * refusal gets — see `droppedAttachments` above for why staying quiet is not an option.
   *
   * Keyed on the object itself rather than on something derived from it, because the caller is
   * expected to hand over a fresh one only when a new drop actually happened; an empty one on
   * mount, or between drops, runs this once for nothing and then not again until the next real
   * drop.
   */
  useExternalConnection(
    droppedAttachments && droppedAttachments.attachments.length > 0
      ? `${objectConnectionKey(droppedAttachments)}\0${objectConnectionKey(releaseStagedRows)}`
      : false,
    () => {
      if (!droppedAttachments || droppedAttachments.attachments.length === 0) {
        return;
      }
      const reason = droppedReason(droppedAttachments.cause);
      releaseStagedRows(droppedAttachments.attachments);
      setRejected((current) => [
        ...current,
        ...droppedAttachments.attachments.map((attachment) => ({
          // `newId()` again, and this is the least survivable of the three sites: an effect body
          // that throws propagates out of React's commit, so on a deployment served over plain
          // `http://` a queue drop would answer by tearing down the tree that was about to explain
          // it — a blank conversation instead of a list of the files it just lost.
          id: newId(),
          name: attachment.filename ?? t("attachments.label"),
          reason,
        })),
      ]);
    },
  );

  /**
   * Called unconditionally, with a config only when there is a channel to upload to. The hook
   * reads no React context — it is state, refs and one `document` paste listener that it does not
   * install while disabled — so an undefined config is a hook that does nothing, not a hook that
   * throws.
   */
  const {
    attachments,
    dragOver,
    enabled: attachmentsEnabled,
    fileInputRef,
    processFiles,
    handleDragOver,
    handleDragLeave,
    removeAttachment,
    restoreAttachments,
  } = useAttachments({ config: attachmentsConfig });
  // Every render, before anything reads a card's key: match new placeholders to their uploads.
  uploadIdentity.bind(attachments);

  return {
    abortedUploads,
    attachments,
    attachmentsEnabled,
    dismissRejections,
    dragOver,
    failedUploads,
    fileInputRef,
    handleDragLeave,
    handleDragOver,
    pastedSources,
    pastedTexts,
    processFiles,
    progressStore,
    rejected,
    releaseStagedRows,
    removeAttachment,
    restoreAttachments,
    setFailedUploads,
    setRejected,
    uploadAborts,
    uploadIdentity,
    uploadedChatFiles,
    uploadedRows,
  };
}
