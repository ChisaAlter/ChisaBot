import type { Segment } from "prompt-area/helpers";
import { useCallback, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { classifyAttachment } from "@/lib/channels/attachments";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  mergeDraftAttachments,
  type PersistedDraftFile,
  writeDraftAttachments,
} from "@/lib/chat/draft-attachment-store";
import { currentDraftFileAccount, rememberedDraft } from "@/lib/chat/ui-memory";
import type { ImageSizeTransition } from "@/lib/image-normalize";
import { isPromptSegment } from "./composer-helpers";
import { toDraft } from "./draft";

type UseComposerFileDraftParams = {
  disabled: boolean;
  draftKey: string | undefined;
  initialValue: string | undefined;
};

export function useComposerFileDraft(params: UseComposerFileDraftParams) {
  const { disabled, draftKey, initialValue } = params;

  const accountId = currentDraftFileAccount();
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const conversationScope = useConversationScope();
  const fileDraft = useRef(new Map<string, PersistedDraftFile>());
  const normalizedImageSizes = useRef(new Map<string, ImageSizeTransition>());
  const localPreviewUrls = useRef(
    new Map<string, { file: File; url: string }>(),
  );
  const revokePreviewUrl = useCallback((key: string) => {
    normalizedImageSizes.current.delete(key);
    const entry = localPreviewUrls.current.get(key);
    if (!entry) return;
    localPreviewUrls.current.delete(key);
    if (
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        /* 浏览器/测试环境不支持 revokeObjectURL 时安全忽略 */
      }
    }
  }, []);
  const revokeAllPreviewUrls = useCallback(() => {
    for (const key of [...localPreviewUrls.current.keys()]) {
      revokePreviewUrl(key);
    }
  }, [revokePreviewUrl]);
  const ensurePreviewUrl = useCallback(
    (key: string, file: File) => {
      if (classifyAttachment(file.type) !== "image") return;
      if (
        typeof URL === "undefined" ||
        typeof URL.createObjectURL !== "function"
      ) {
        return;
      }
      const existing = localPreviewUrls.current.get(key);
      if (existing?.file === file) return;
      if (existing) revokePreviewUrl(key);
      try {
        localPreviewUrls.current.set(key, {
          file,
          url: URL.createObjectURL(file),
        });
      } catch {
        /* 受限环境无法创建 blob URL 时回退到占位骨架 */
      }
    },
    [revokePreviewUrl],
  );
  const fileDraftReadKey = useRef<string | null>(null);
  const lastSeenDraftKey = useRef<string | undefined>(draftKey);
  const fileDraftAlive = useRef(true);
  const restoringFiles = useRef(false);
  const acceptedDuringRestore = useRef(new Set<string>());
  const removedDuringRestore = useRef(new Set<string>());
  const activeRetries = useRef(new Map<string, object>());
  useExternalConnection(true, () => {
    fileDraftAlive.current = true;
    return () => {
      fileDraftAlive.current = false;
      revokeAllPreviewUrls();
    };
  });
  const storageErrorShown = useRef(false);
  const reportFileStorageError = useCallback(() => {
    if (storageErrorShown.current) return;
    storageErrorShown.current = true;
    toast.error("附件草稿未能保存在本机，请先发送或保留原文件后再刷新。");
  }, []);
  const persistFileDraft = useCallback(() => {
    if (!accountId || !draftKey) return Promise.resolve();
    const files = [...fileDraft.current.values()];
    const write = restoringFiles.current
      ? mergeDraftAttachments(accountId, draftKey, files, {
          removedIds: [...removedDuringRestore.current],
          acceptedTrackingIds: [...acceptedDuringRestore.current],
        })
      : writeDraftAttachments(accountId, draftKey, files);
    return write.catch(reportFileStorageError);
  }, [accountId, draftKey, reportFileStorageError]);
  const saveFileDraft = useCallback(() => {
    void persistFileDraft();
  }, [persistFileDraft]);
  const [value, setValue] = useState<Segment[]>(
    () =>
      rememberedDraft(
        draftKey,
        isPromptSegment,
        (segments) => toDraft(segments).text,
      ) ?? (initialValue ? [{ type: "text", text: initialValue }] : []),
  );
  /*
   * 草稿跟着打字记下来（§88）。第一次画出来的那一份不用写；发出去后输入框清空，记下的草稿也一起清掉。
   * 写进内存是同步的，落到 localStorage 合并 600ms（ui-memory.ts）。
   */
  const draftWritten = useRef<Segment[] | null>(value);

  return {
    acceptedDuringRestore,
    accountId,
    accountIdRef,
    activeRetries,
    conversationScope,
    disabledRef,
    draftKeyRef,
    draftWritten,
    ensurePreviewUrl,
    fileDraft,
    fileDraftAlive,
    fileDraftReadKey,
    lastSeenDraftKey,
    localPreviewUrls,
    normalizedImageSizes,
    persistFileDraft,
    removedDuringRestore,
    reportFileStorageError,
    restoringFiles,
    revokeAllPreviewUrls,
    revokePreviewUrl,
    saveFileDraft,
    setValue,
    value,
  };
}
