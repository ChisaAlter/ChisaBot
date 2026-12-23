import type * as React from "react";
import { useCallback, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { attachmentUrl } from "@/lib/channels/attachments";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { ConversationScope } from "@/lib/chat/conversation-scope";
import {
  type PersistedDraftFile,
  readDraftAttachments,
} from "@/lib/chat/draft-attachment-store";
import {
  attachmentIdsInContent,
  listenDraftFileSubmissions,
  listenDraftFiles,
  listenDraftFilesAccepted,
  listenDraftFilesRejected,
  stashDraftFiles,
  takeDraftFiles,
} from "@/lib/chat/ui-memory";
import { tryClient } from "@/lib/client";
import { objectConnectionKey } from "@/lib/connection-key";
import { inboxState } from "@/lib/conversations/thread-inbox";
import { chatFileUrl } from "../../../../../shared/chat-files";
import type { FailedUpload } from "./attachment-strip";
import { chatFileRowId, stagedRowId } from "./attachments";
import { draftTrackingId } from "./composer-helpers";

type UseComposerFileRestoreParams = {
  acceptedDuringRestore: React.RefObject<Set<string>>;
  accountId: string | null;
  accountIdRef: React.RefObject<string | null>;
  attachments: Attachment[];
  canAttach: boolean;
  conversationScope: ConversationScope | null;
  draftKey: string | undefined;
  ensurePreviewUrl: (key: string, file: File) => void;
  fileDraft: React.RefObject<Map<string, PersistedDraftFile>>;
  fileDraftReadKey: React.RefObject<string | null>;
  lastSeenDraftKey: React.RefObject<string | undefined>;
  persistFileDraft: () => Promise<void>;
  removedDuringRestore: React.RefObject<Set<string>>;
  reportFileStorageError: () => void;
  restoreAttachments: (restored: readonly Attachment[]) => void;
  restoringFiles: React.RefObject<boolean>;
  revokeAllPreviewUrls: () => void;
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
  stageFilesRef: React.RefObject<(picked: readonly File[]) => Promise<void>>;
  stagedCount: React.RefObject<number>;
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

export function useComposerFileRestore(params: UseComposerFileRestoreParams) {
  const {
    acceptedDuringRestore,
    accountId,
    accountIdRef,
    attachments,
    canAttach,
    conversationScope,
    draftKey,
    ensurePreviewUrl,
    fileDraft,
    fileDraftReadKey,
    lastSeenDraftKey,
    persistFileDraft,
    removedDuringRestore,
    reportFileStorageError,
    restoreAttachments,
    restoringFiles,
    revokeAllPreviewUrls,
    revokePreviewUrl,
    saveFileDraft,
    setFailedUploads,
    stageFilesRef,
    stagedCount,
    uploadIdentity,
    uploadedChatFiles,
    uploadedRows,
  } = params;

  // Persist original files as soon as picked, then replace their upload references when ready.
  // A reload reuses a staged row; it never uploads another copy to discover whether Send landed.
  useExternalConnection(
    `${objectConnectionKey(attachments)}\0${objectConnectionKey(uploadIdentity)}\0${objectConnectionKey(saveFileDraft)}`,
    () => {
      let changed = false;
      for (const attachment of attachments) {
        const key = uploadIdentity.keyOf(attachment);
        const saved = fileDraft.current.get(key);
        if (
          !saved ||
          attachment.status !== "ready" ||
          saved.attachment === attachment
        )
          continue;
        const { failedReason: _failedReason, ...rest } = saved;
        fileDraft.current.set(key, { ...rest, attachment });
        changed = true;
      }
      if (changed) saveFileDraft();
    },
  );
  useExternalConnection(objectConnectionKey(saveFileDraft), () =>
    listenDraftFilesAccepted((ids) => {
      let changed = false;
      const accepted = new Set(ids);
      if (restoringFiles.current)
        for (const id of ids) acceptedDuringRestore.current.add(id);
      for (const [key, saved] of fileDraft.current) {
        const trackingId = draftTrackingId(saved.attachment);
        if (!trackingId || !accepted.has(trackingId)) continue;
        if (restoringFiles.current) removedDuringRestore.current.add(key);
        fileDraft.current.delete(key);
        revokePreviewUrl(key);
        const rowId = stagedRowId(saved.attachment);
        if (rowId) uploadedRows.current.delete(rowId);
        const chatFileId = chatFileRowId(saved.attachment);
        if (chatFileId) uploadedChatFiles.current.delete(chatFileId);
        changed = true;
      }
      if (changed) {
        saveFileDraft();
      }
    }),
  );
  useExternalConnection(
    accountId && draftKey
      ? `${accountId}\0${draftKey}\0${objectConnectionKey(persistFileDraft)}`
      : false,
    () => {
      const offSubmissions = listenDraftFileSubmissions(
        async (ids, submission) => {
          if (!accountId || !draftKey) return;
          const matching = new Set(ids);
          let changed = false;
          for (const [key, saved] of fileDraft.current) {
            const trackingId = draftTrackingId(saved.attachment);
            if (!trackingId || !matching.has(trackingId)) continue;
            fileDraft.current.set(key, { ...saved, submission });
            changed = true;
          }
          if (changed) {
            await persistFileDraft();
          }
        },
      );
      const offRejected = listenDraftFilesRejected(async (ids) => {
        if (!accountId || !draftKey) return;
        const matching = new Set(ids);
        let changed = false;
        for (const [key, saved] of fileDraft.current) {
          const trackingId = draftTrackingId(saved.attachment);
          if (!trackingId || !matching.has(trackingId) || !saved.submission)
            continue;
          const { submission: _submission, ...rest } = saved;
          fileDraft.current.set(key, rest);
          changed = true;
        }
        if (changed) {
          await persistFileDraft();
        }
      });
      return () => {
        offSubmissions();
        offRejected();
      };
    },
  );

  const restoreSavedFile = useCallback(
    async (saved: PersistedDraftFile, signal?: AbortSignal) => {
      if (saved.submission?.commandId) {
        const { threadId, commandId } = saved.submission;
        const receipt = await tryClient(
          `/api/conversations/${encodeURIComponent(threadId)}/commands/${encodeURIComponent(commandId)}`,
          { signal },
        );
        if (receipt.ok) return "accepted" as const;
        // The original POST can still be committing while this independent lookup returns 404.
        throw new Error("尚未确认这条消息是否已接纳，联网后点重试。");
      }
      if (saved.submission)
        throw new Error("尚未确认附件的排队状态，联网后点重试。");
      const attachment = saved.attachment;
      if (!attachment) return "interrupted" as const;
      const chatFileId = chatFileRowId(attachment);
      if (chatFileId) {
        const response = await tryClient(chatFileUrl(chatFileId), {
          method: "HEAD",
          signal,
        });
        if (response.status === 404) return "missing" as const;
        if (!response.ok)
          throw new Error("尚未确认附件的发送状态，联网后点重试。");
        return "staged" as const;
      }
      const rowId = stagedRowId(attachment);
      if (!rowId) return "interrupted" as const;
      const response = await tryClient(attachmentUrl(rowId), {
        method: "HEAD",
        signal,
      });
      if (response.status === 404) return "missing" as const;
      if (!response.ok)
        throw new Error("尚未确认附件的发送状态，联网后点重试。");
      const status = response.headers.get("X-ChisaBot-Attachment-State");
      if (status === "attached") return "accepted" as const;
      if (status !== "staged")
        throw new Error("服务器尚未提供附件状态，请更新服务器后重试。");
      return "staged" as const;
    },
    [],
  );
  const restoreSavedRef = useRef(restoreSavedFile);
  restoreSavedRef.current = restoreSavedFile;
  useExternalConnection(
    draftKey && canAttach
      ? [
          accountId ?? "",
          draftKey,
          conversationScope?.threadId ?? "",
          objectConnectionKey(restoreSavedFile),
          objectConnectionKey(restoreAttachments),
          objectConnectionKey(uploadIdentity),
          objectConnectionKey(saveFileDraft),
          objectConnectionKey(reportFileStorageError),
        ].join("\0")
      : false,
    (_activeKey, signal) => {
      if (lastSeenDraftKey.current !== draftKey) {
        if (lastSeenDraftKey.current !== undefined) {
          fileDraft.current.clear();
          revokeAllPreviewUrls();
        }
        acceptedDuringRestore.current.clear();
        removedDuringRestore.current.clear();
        fileDraftReadKey.current = null;
        lastSeenDraftKey.current = draftKey;
      }
      if (!draftKey || !canAttach || fileDraftReadKey.current === draftKey)
        return;
      const stagedInMemory = takeDraftFiles(draftKey);
      if (stagedInMemory.length) {
        fileDraftReadKey.current = draftKey;
        void stageFilesRef.current(stagedInMemory);
        return;
      }
      if (!accountId) return;
      const activeDraftKey = draftKey;
      fileDraftReadKey.current = activeDraftKey;
      let alive = true;
      let completed = false;
      restoringFiles.current = true;
      const current = () => alive && !signal.aborted;
      void (async () => {
        const saved = await readDraftAttachments(accountId, activeDraftKey);
        if (!current()) return;
        if (!saved?.files.length) {
          if (fileDraft.current.size > 0) {
            restoringFiles.current = false;
            saveFileDraft();
          }
          return;
        }
        // Queued supplements can still be staged: consult the existing inbox before restoring.
        const state = conversationScope?.threadId
          ? await inboxState(conversationScope.threadId, { signal })
          : undefined;
        if (!current()) return;
        const queuedIds = new Set(
          state?.items.flatMap((item) =>
            attachmentIdsInContent(item.message.content),
          ) ?? [],
        );
        const restored: {
          entry: PersistedDraftFile;
          attachment: Attachment;
        }[] = [];
        const restoredDraft = new Map<string, PersistedDraftFile>();
        const interrupted: (Omit<FailedUpload, "name"> & {
          file: File;
          saved?: PersistedDraftFile;
        })[] = [];
        for (const entry of saved.files) {
          if (!current()) return;
          if (removedDuringRestore.current.has(entry.id)) continue;
          const trackingId = draftTrackingId(entry.attachment);
          if (
            trackingId &&
            (queuedIds.has(trackingId) ||
              acceptedDuringRestore.current.has(trackingId))
          ) {
            continue;
          }
          try {
            if (trackingId && conversationScope?.threadId && !state)
              throw new Error("尚未确认附件的排队状态，联网后点重试。");
            const status =
              entry.failedReason && !entry.attachment
                ? ("failed" as const)
                : await restoreSavedFile(entry, signal);
            if (!current()) return;
            if (status === "accepted") continue;
            if (
              removedDuringRestore.current.has(entry.id) ||
              (trackingId && acceptedDuringRestore.current.has(trackingId))
            ) {
              continue;
            }
            restoredDraft.set(entry.id, entry);
            if (status === "staged" && entry.attachment) {
              restored.push({ entry, attachment: entry.attachment });
            } else {
              interrupted.push({
                id: entry.id,
                file: entry.file,
                reason:
                  status === "failed" && entry.failedReason
                    ? entry.failedReason
                    : status === "missing"
                      ? "附件已失效，点击重试。"
                      : "上传尚未完成，点击重试。",
              });
            }
          } catch (error) {
            if (!current()) return;
            if (
              removedDuringRestore.current.has(entry.id) ||
              (trackingId && acceptedDuringRestore.current.has(trackingId))
            ) {
              continue;
            }
            restoredDraft.set(entry.id, entry);
            interrupted.push({
              id: entry.id,
              file: entry.file,
              saved: entry,
              reason:
                error instanceof Error
                  ? error.message
                  : "附件状态暂时无法核对，请重试。",
            });
          }
        }
        if (!current()) return;
        const mergedDraft = new Map<string, PersistedDraftFile>();
        const restoredIds = new Set<string>();
        for (const [key, entry] of restoredDraft) {
          if (removedDuringRestore.current.has(key)) continue;
          const trackingId = draftTrackingId(entry.attachment);
          if (trackingId && acceptedDuringRestore.current.has(trackingId))
            continue;
          if (fileDraft.current.has(key)) continue;
          mergedDraft.set(key, entry);
          restoredIds.add(key);
        }
        for (const [key, entry] of fileDraft.current) {
          mergedDraft.set(key, entry);
        }
        fileDraft.current = mergedDraft;
        const ready: Attachment[] = [];
        for (const { entry, attachment } of restored) {
          if (!restoredIds.has(entry.id)) continue;
          ensurePreviewUrl(entry.id, entry.file);
          uploadIdentity.restore(entry.file, entry.id, attachment.id);
          const rowId = stagedRowId(attachment);
          if (rowId) uploadedRows.current.add(rowId);
          const chatFileId = chatFileRowId(attachment);
          if (chatFileId) uploadedChatFiles.current.add(chatFileId);
          ready.push(attachment);
        }
        if (ready.length) {
          stagedCount.current += ready.length;
          restoreAttachments(ready);
        }
        if (interrupted.length) {
          const toAdd = interrupted.filter((entry) =>
            restoredIds.has(entry.id),
          );
          if (toAdd.length) {
            setFailedUploads((old) => {
              const existingIds = new Set(old.map((upload) => upload.id));
              const fresh = toAdd.filter(
                (upload) => !existingIds.has(upload.id),
              );
              return fresh.length ? [...old, ...fresh] : old;
            });
          }
        }
        restoringFiles.current = false;
        saveFileDraft();
      })()
        .catch(() => {
          if (alive && !signal.aborted) reportFileStorageError();
        })
        .finally(() => {
          if (!alive || signal.aborted) return;
          completed = true;
          restoringFiles.current = false;
          acceptedDuringRestore.current.clear();
          removedDuringRestore.current.clear();
        });
      return () => {
        alive = false;
        restoringFiles.current = false;
        if (completed) {
          acceptedDuringRestore.current.clear();
          removedDuringRestore.current.clear();
        } else if (fileDraftReadKey.current === activeDraftKey) {
          fileDraftReadKey.current = null;
        }
      };
    },
  );
  useExternalConnection(draftKey && canAttach ? draftKey : false, () =>
    draftKey
      ? listenDraftFiles(draftKey, (files) => void stageFilesRef.current(files))
      : undefined,
  );
  useExternalConnection(`${accountId ?? ""}\0${draftKey ?? ""}`, () => () => {
    // Account-scoped persistence owns the files; old in-memory handoffs must not replay them.
    if (accountIdRef.current) return;
    if (draftKey)
      stashDraftFiles(
        draftKey,
        [...fileDraft.current.values()].map((item) => item.file),
      );
  });

  return {
    restoreSavedRef,
  };
}
