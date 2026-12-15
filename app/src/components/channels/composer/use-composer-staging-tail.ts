import type * as React from "react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  useCallback,
  useMemo,
  useRef,
} from "react";
import {
  MAX_EXTRACTED_CHARACTERS,
  MAX_FILE_BYTES,
} from "@/lib/channels/attachments";
import type { PersistedDraftFile } from "@/lib/chat/draft-attachment-store";
import { newId } from "@/lib/new-id";
import type { FailedUpload } from "./attachment-strip";
import { PASTED_TEXT_NAME, pasteTooLongReason } from "./composer-helpers";
import { LONG_PASTE_CHARS, pastedTextFile } from "./picked-files";
import type { RejectedFile } from "./rejected-files";

type UseComposerStagingTailParams = {
  activeRetries: React.RefObject<Map<string, object>>;
  canAttach: boolean;
  failedUploads: (Omit<FailedUpload, "name"> & {
    file: File;
    saved?: PersistedDraftFile;
  })[];
  fileDraft: React.RefObject<Map<string, PersistedDraftFile>>;
  pastedSources: React.RefObject<WeakMap<File, string>>;
  removedDuringRestore: React.RefObject<Set<string>>;
  restoringFiles: React.RefObject<boolean>;
  revokePreviewUrl: (key: string) => void;
  saveFileDraft: () => void;
  setFailedUploads: (
    value: React.SetStateAction<
      (Omit<FailedUpload, "name"> & {
        file: File;
        saved?: PersistedDraftFile;
      })[]
    >,
  ) => void;
  setRejected: (value: React.SetStateAction<RejectedFile[]>) => void;
  stageFiles: (picked: readonly File[]) => Promise<void>;
};

export function useComposerStagingTail(params: UseComposerStagingTailParams) {
  const {
    activeRetries,
    canAttach,
    failedUploads,
    fileDraft,
    pastedSources,
    removedDuringRestore,
    restoringFiles,
    revokePreviewUrl,
    saveFileDraft,
    setFailedUploads,
    setRejected,
    stageFiles,
  } = params;

  const dismissFailedUpload = useCallback(
    (id: string) => {
      activeRetries.current.delete(id);
      if (restoringFiles.current) removedDuringRestore.current.add(id);
      fileDraft.current.delete(id);
      revokePreviewUrl(id);
      saveFileDraft();
      setFailedUploads((current) =>
        current.filter((upload) => upload.id !== id),
      );
    },
    [
      saveFileDraft,
      revokePreviewUrl,
      restoringFiles,
      setFailedUploads,
      removedDuringRestore,
      fileDraft,
      activeRetries,
    ],
  );
  const failedTiles = useMemo(
    () =>
      failedUploads.map(({ id, file, reason }) => ({
        id,
        name: file.name,
        reason,
      })),
    [failedUploads],
  );

  /**
   * LONG PASTES FOLD INTO A CARD (audit M4-11, like Hark). A paste over `LONG_PASTE_CHARS` becomes a
   * text attachment instead of thousands of characters in the editor: it still goes with the message
   * (the model reads text attachments), and the card opens to show the whole text.
   *
   * Three outcomes, by length:
   * - up to `LONG_PASTE_CHARS`, or when this composer cannot attach: typed into the box as usual;
   * - up to `MAX_EXTRACTED_CHARACTERS` (all of it is what the model reads): a card;
   * - longer: refused out loud with the length, never turned into a card the model would read only
   *   part of. (A paste that fits the character limit but not `MAX_FILE_BYTES` stays inline.)
   */
  const pasteCount = useRef(0);
  const handleRawPaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      const clipboard = event.clipboardData;
      const pasted = clipboard.getData("text/plain");
      if (
        pasted &&
        (clipboard.files.length ||
          Array.from(clipboard.items).some((item) => item.kind === "file"))
      ) {
        // PromptArea checks images before text. Give only its synthetic event a text payload:
        // native clipboard stays untouched, and the editor keeps selection, chips and undo.
        const textOnly = new DataTransfer();
        textOnly.setData("text/plain", pasted);
        event.clipboardData = textOnly;
        event.stopPropagation();
      }
      if (!canAttach) return;
      if (pasted.length <= LONG_PASTE_CHARS) return;
      /*
       * THE MODEL READS AT MOST MAX_EXTRACTED_CHARACTERS OF A TEXT ATTACHMENT, so a card made from a
       * longer paste would go out looking whole and arrive cut. Refused out loud instead, with the
       * length, so nobody sends a document believing all of it was read.
       */
      if (pasted.length > MAX_EXTRACTED_CHARACTERS) {
        event.preventDefault();
        setRejected((current) => [
          ...current,
          {
            id: newId(),
            name: PASTED_TEXT_NAME,
            reason: pasteTooLongReason(pasted.length),
          },
        ]);
        return;
      }
      if (new Blob([pasted]).size > MAX_FILE_BYTES) return;
      event.preventDefault();
      pasteCount.current += 1;
      const file = pastedTextFile(pasted, pasteCount.current);
      pastedSources.current.set(file, pasted);
      void stageFiles([file]);
    },
    [canAttach, stageFiles, setRejected, pastedSources],
  );

  return {
    dismissFailedUpload,
    failedTiles,
    handleRawPaste,
  };
}
