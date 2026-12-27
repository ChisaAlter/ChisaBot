import { IconAdjustmentsHorizontal } from "@tabler/icons-react";
import { useRouter } from "@tanstack/react-router";
import { hasChips, isSegmentsEmpty, type Segment } from "prompt-area/helpers";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import { ModelPickerOpenRequestContext } from "@/components/agents/model-picker";
import {
  useModelSetupReturnTo,
  useOptionalModelAdmin,
} from "@/components/agents/model-setup-hint";
import { useElementSync, useExternalConnection } from "@/hooks";
import { useBusySendMode } from "@/lib/chat/busy-send-mode";
import {
  attachmentIdsInContent,
  listenSendLanded,
  setThreadUi,
  wasJustSent,
} from "@/lib/chat/ui-memory";
import { objectConnectionKey } from "@/lib/connection-key";
import { inboxState } from "@/lib/conversations/thread-inbox";
import { useHotkey } from "@/lib/hotkeys/use-hotkey";
import { useT } from "@/lib/i18n";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import { cn } from "@/lib/utils";
import { AttachmentStrip } from "./attachment-strip";
import { chatFileRowId, stagedRowId } from "./attachments";
import type { ComposerProps } from "./composer-helpers";
import {
  COMPACT_MAX_HEIGHT_PX,
  COMPACT_MIN_HEIGHT_PX,
  COMPOSER_NARROW_KEY,
  draftTrackingId,
  MAX_HEIGHT_PX,
  NO_AGENTS,
  PILL_MIN_HEIGHT_PX,
  readComposerNarrow,
  retrySavedDecision,
} from "./composer-helpers";
import { ComposerShell } from "./composer-shell";
import { DictationButton } from "./dictation-controls";
import { appendDictation } from "./dictation-draft";
import { DictationNotice } from "./dictation-notice";
import { retractRestoredDraft, toDraft } from "./draft";
import { InlineCompletionGhost } from "./inline-completion";
import { PortalPromptArea } from "./portal-prompt-area";
import { PromptTemplatePopover } from "./prompt-template-popover";
import { RejectedFiles } from "./rejected-files";
import { placeholderCommands } from "./sources";
import { useComposerActionSections } from "./use-composer-action-sections";
import { useComposerDerivedDraft } from "./use-composer-derived-draft";
import { useComposerDragDrop } from "./use-composer-drag-drop";
import { useComposerExpansion } from "./use-composer-expansion";
import { useComposerFileDraft } from "./use-composer-file-draft";
import { useComposerFileRestore } from "./use-composer-file-restore";
import { useComposerIme } from "./use-composer-ime";
import { useComposerPlaceholder } from "./use-composer-placeholder";
import { useComposerPostSubmit } from "./use-composer-post-submit";
import { useComposerReplyQuote } from "./use-composer-reply-quote";
import { useComposerReplyQuoteBar } from "./use-composer-reply-quote-bar";
import { useComposerSendability } from "./use-composer-sendability";
import { useComposerShape } from "./use-composer-shape";
import { useComposerStaging } from "./use-composer-staging";
import { useComposerStagingTail } from "./use-composer-staging-tail";
import { useComposerSubmit } from "./use-composer-submit";
import { useComposerTemplates } from "./use-composer-templates";
import { useComposerUploads } from "./use-composer-uploads";
import { useDictation } from "./use-dictation";

export type {
  ComposerProps,
  DroppedAttachmentCause,
  DroppedAttachments,
} from "./composer-helpers";
export {
  clearSubmittedDraftSegments,
  isPromptSegment,
  PASTED_TEXT_NAME,
  pasteTooLongReason,
  resolveComposerPlaceholder,
  StopFailedButton,
} from "./composer-helpers";
export type { ComposerShellProps } from "./composer-shell";
export { ComposerShell } from "./composer-shell";

function ComposerImpl({
  agentName,
  workspaceControl,
  conversation = false,
  className,
  modelControl,
  leadingControl,
  contextControl,
  sendBlocked = false,
  needsModelSetup = false,
  isModelAdmin,
  onConfigureModel,
  onAgentChange,
  editorClassName,
  compact = false,
  agents = NO_AGENTS,
  commands = placeholderCommands(),
  onSubmit,
  onQueue,
  onStop,
  disabled = false,
  pending = false,
  autoFocus = false,
  channelId,
  chatFileAgentId,
  candidatesBotId,
  candidatesAiContext,
  stoppable,
  stopping = false,
  stopFailed = false,
  onRetryStop,
  initialValue,
  draftKey,
  onAttachWithoutChannel,
  droppedAttachments,
  // Nothing parked is the right answer for every caller without a queue, which is most of them.
  queuedAttachmentCount = 0,
  onShapeChange,
}: ComposerProps) {
  const t = useT();
  const router = useRouter({ warn: false });
  const [conversationNarrow, setConversationNarrowState] = useState(
    () => conversation && readComposerNarrow(),
  );
  const setConversationNarrow = useCallback((next: boolean) => {
    setConversationNarrowState(next);
    try {
      window.localStorage.setItem(COMPOSER_NARROW_KEY, next ? "1" : "0");
    } catch {
      /* 存储不可用时只影响本次挂载，不挡切换。 */
    }
  }, []);
  const detectedModelAdmin = useOptionalModelAdmin();
  const effectiveIsAdmin = isModelAdmin ?? detectedModelAdmin;
  const configureModelBtnRef = useRef<HTMLButtonElement | null>(null);
  const {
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
  } = useComposerFileDraft({
    disabled,
    draftKey,
    initialValue,
  });
  useExternalConnection(
    draftKey ? `${draftKey}\0${objectConnectionKey(value)}` : false,
    () => {
      if (!draftKey || draftWritten.current === value) return;
      draftWritten.current = value;
      const keep =
        !isSegmentsEmpty(value) && !wasJustSent(draftKey, toDraft(value).text);
      setThreadUi(draftKey, { draft: keep ? value : undefined });
    },
  );
  /*
   * 「没发出去」判错、这句其实落地了（channel-chat 的迟到对账 → sendLanded）：失败时塞回来的
   * 这份草稿是多余的——消息在对话里、回答可能正在写，留着它再按一次发送就是同一句话发两遍。
   * 只在「字没被动过」时收：塞回来之后他又编辑 / 续打了，那些是他自己的字，照 §88.4 的规矩不碰。
   */
  useExternalConnection(draftKey || null, (activeKey) =>
    listenSendLanded(activeKey, (landed) => {
      const restored = restoredQuotedSend.current;
      if (restored && landed.trim() === restored.fullText.trim()) {
        setValue(
          (current) =>
            retractRestoredDraft(current, restored.bodyText) ?? current,
        );
        if (
          restored.quotes &&
          JSON.stringify(replyQuotesRef.current) ===
            JSON.stringify(restored.quotes)
        ) {
          replyQuotesRef.current = [];
          setReplyQuotes([]);
        } else if (
          restored.quote &&
          replyQuotesRef.current.length === 1 &&
          replyQuotesRef.current[0] === restored.quote
        ) {
          replyQuotesRef.current = [];
          setReplyQuotes([]);
        }
        restoredQuotedSend.current = null;
        uncertainDraft.current = false;
        setThreadUi(activeKey, { restoredSend: undefined });
      } else {
        setValue((current) => retractRestoredDraft(current, landed) ?? current);
      }
    }),
  );
  const {
    expanded,
    isSubmitting,
    modelPickerOpenRequest,
    modelPickerSeqRef,
    morphing,
    setExpanded,
    setIsSubmitting,
    setModelPickerOpenRequestId,
    submitInFlight,
    sweeping,
    triggerSweep,
  } = useComposerExpansion({
    compact: compact && !conversation,
  });
  const {
    acceptInlineCompletion,
    candidateStrip,
    composerFormRef,
    handleCancelPromptTemplate,
    handleInsertPromptTemplate,
    hasCandidates,
    pendingTemplate,
    promptAreaRef,
    reportDockShape,
    setPendingTemplate,
    setWrappedMultiline,
    wrappedMultiline,
  } = useComposerTemplates({
    candidatesAiContext,
    candidatesBotId,
    draftKey,
    setValue,
    value,
  });
  const {
    activeComposerRef,
    clearAllReplyQuotes,
    quoteRevision,
    removeReplyQuote,
    replyQuotes,
    replyQuotesRef,
    restoredQuotedSend,
    setReplyQuotes,
    targetPath,
    uncertainDraft,
  } = useComposerReplyQuote({
    channelId,
    disabled,
    draftKey,
    modelPickerSeqRef,
    onRevealModelPicker: conversation
      ? () => setConversationNarrow(false)
      : compact
        ? () => setExpanded(true)
        : undefined,
    promptAreaRef,
    setModelPickerOpenRequestId,
    setValue,
  });
  const modelSetupReturnTo = useModelSetupReturnTo(targetPath);
  const handleConfigureModel = useCallback(() => {
    if (onConfigureModel) {
      onConfigureModel(modelSetupReturnTo);
      return;
    }
    const search = modelSetupReturnTo
      ? { open: "1" as const, returnTo: modelSetupReturnTo }
      : { open: "1" as const };
    if (router) {
      void router.navigate({ to: "/admin/models", search });
    } else if (typeof window !== "undefined") {
      const params = new URLSearchParams({ open: "1" });
      if (modelSetupReturnTo) params.set("returnTo", modelSetupReturnTo);
      window.location.assign(`/admin/models?${params.toString()}`);
    }
  }, [modelSetupReturnTo, onConfigureModel, router]);
  const focusComposerEditor = useCallback(() => {
    promptAreaRef.current?.focus();
  }, [promptAreaRef]);
  /*
   * IME state, kept outside React.
   *
   * `prompt-area` renders the controlled `value` back into the contenteditable on every change. With
   * a Chinese/Japanese input method the first composing character arrives through `onChange` while
   * the composition is still open; writing it back into the DOM at that moment cancels the
   * composition, which is why the first character looked like it never reached the input. Hold the
   * change until `compositionend` instead, and let the editor's own DOM keep the composing text.
   */
  const composingRef = useRef(false);
  const pendingChangeRef = useRef<Segment[] | null>(null);
  /**
   * WHETHER THE PLACEHOLDER HAS TO STEP ASIDE, as React sees it. The ref above is what decides to
   * hold the change; this is only what the placeholder is drawn from.
   *
   * WHY IT IS NEEDED AT ALL: `prompt-area` draws its placeholder when the controlled `value` is
   * empty — and during a composition the value deliberately IS empty, because the composing text is
   * not committed until `compositionend`. The placeholder therefore sat on top of the pinyin the
   * input method was still drawing. Hiding it takes a render, and a render is safe here only
   * because nothing it changes touches the editor: `value` keeps its identity, so prompt-area's
   * write-back effect does not run, and the only thing that changes is the placeholder string.
   */
  const [composing, setComposing] = useState(false);
  /**
   * The composer's outer element, and the reason the hook's own `containerRef` is left on the
   * floor.
   *
   * `useAttachments` scopes its `document` paste listener with exactly this test — is the event's
   * target inside the element holding my ref — so an unheld ref is a listener that returns on
   * every paste. That is the point. This composer deliberately does its own paste handling (see
   * the listener below for why), and while ours claimed every paste carrying a file the SDK's
   * never got a look in. It does now, on the pastes we decline, and it does not decline them: a
   * spreadsheet cell was staged TWICE, once by us and once by it, and a Word paste that we
   * correctly let through as text had its picture attached anyway. Holding the ref ourselves is
   * what makes this composer the only thing in the app that decides what a paste means.
   */
  const containerRef = useRef<HTMLDivElement>(null);
  useHotkey(
    "focus-composer",
    () => {
      const el = containerRef.current;
      if (!el?.isConnected || el.closest("[inert],[hidden]")) return false;
      promptAreaRef.current?.focus();
    },
    {
      enabled: () => {
        const el = containerRef.current;
        return Boolean(el?.isConnected && !el.closest("[inert],[hidden]"));
      },
    },
  );
  /**
   * ON A TOUCH SCREEN, ENTER IS A NEWLINE (audit M4-1). A soft keyboard has no Shift, so with Enter
   * bound to send there was no way to type a second line; Send is the button. The keyboard's Enter
   * key is labelled to match through `enterkeyhint`, which PromptArea does not forward, so it is
   * set on the editable element directly.
   */
  const coarsePointer = useCoarsePointer();
  useElementSync(
    containerRef,
    { coarsePointer, compact },
    (container, next) => {
      const editor = container.querySelector("[contenteditable]");
      editor?.setAttribute(
        "enterkeyhint",
        next.coarsePointer ? "enter" : "send",
      );
    },
  );
  /** Dictation returns the caret once the editor can accept it. */
  const wantsFocus = useRef(false);
  const sendDictatedDraft = useRef(false);
  const dictation = useDictation((transcript, intent) => {
    setValue((current) => appendDictation(current, transcript));
    sendDictatedDraft.current = intent === "send";
    wantsFocus.current = true;
  }, disabled);
  /** `autoFocus` has been honoured once, and is not owed again for the life of this composer. */
  const claimedAutoFocus = useRef(false);
  const {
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
  } = useComposerUploads({
    acceptedDuringRestore,
    channelId,
    chatFileAgentId,
    droppedAttachments,
    fileDraft,
    removedDuringRestore,
    restoringFiles,
    revokePreviewUrl,
    saveFileDraft,
  });
  const {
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
  } = useComposerStaging({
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
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: restoreSavedRef is a stable useRef object declared later in HEAD order; adding it here would be a TDZ read
  const retryUpload = useCallback(
    (id: string) => {
      const failed = failedUploads.find((upload) => upload.id === id);
      if (!failed || retried.current.has(id)) return;
      if (!failed.saved && disabledRef.current) return;
      const original = fileDraft.current.get(id);
      const token = {};
      const startingDraftKey = draftKeyRef.current;
      let handedOffToStage = false;
      const stillOwned = () =>
        fileDraftAlive.current &&
        draftKeyRef.current === startingDraftKey &&
        activeRetries.current.get(id) === token &&
        (handedOffToStage ||
          original === undefined ||
          fileDraft.current.get(id) === original);
      retried.current.add(id);
      activeRetries.current.set(id, token);
      void (async () => {
        let status: "staged" | "accepted" | "missing" | "interrupted" =
          "interrupted";
        let savedForRestore = failed.saved;
        if (failed.saved) {
          const trackingId = draftTrackingId(failed.saved.attachment);
          const state = conversationScope?.threadId
            ? await inboxState(conversationScope.threadId)
            : undefined;
          if (trackingId && conversationScope?.threadId && !state)
            throw new Error(t("chat.composer.uploadPending"));
          const queued =
            trackingId &&
            state?.items.some((item) =>
              attachmentIdsInContent(item.message.content).includes(trackingId),
            );
          const decision = retrySavedDecision(failed.saved, Boolean(queued));
          if (decision.status === "accepted") {
            status = "accepted";
          } else {
            savedForRestore = decision.saved;
            if (decision.clearedSubmission) {
              const current = fileDraft.current.get(id);
              if (current) {
                const { submission: _currentSubmission, ...currentRest } =
                  current;
                fileDraft.current.set(id, currentRest);
              }
              saveFileDraft();
            }
            status = await restoreSavedRef.current(savedForRestore);
          }
        }
        if (!stillOwned()) return;
        const saved = savedForRestore;
        const restoredAttachment = saved?.attachment;
        if (status === "staged" && saved && restoredAttachment) {
          setFailedUploads((current) =>
            current.filter((upload) => upload.id !== id),
          );
          if (!fileDraft.current.has(saved.id)) {
            fileDraft.current.set(saved.id, saved);
          }
          ensurePreviewUrl(saved.id, saved.file);
          uploadIdentity.restore(saved.file, saved.id, restoredAttachment.id);
          const rowId = stagedRowId(restoredAttachment);
          if (rowId) uploadedRows.current.add(rowId);
          const chatFileId = chatFileRowId(restoredAttachment);
          if (chatFileId) uploadedChatFiles.current.add(chatFileId);
          stagedCount.current++;
          restoreAttachments([restoredAttachment]);
          return;
        }
        if (status !== "accepted" && disabledRef.current) return;
        setFailedUploads((current) =>
          current.filter((upload) => upload.id !== id),
        );
        if (restoringFiles.current) removedDuringRestore.current.add(id);
        fileDraft.current.delete(id);
        revokePreviewUrl(id);
        saveFileDraft();
        if (status !== "accepted") {
          handedOffToStage = true;
          await stageFilesRef.current([failed.file]);
        }
      })()
        .catch((error) => {
          if (!stillOwned()) return;
          const reason =
            error instanceof Error
              ? error.message
              : handedOffToStage
                ? t("chat.composer.uploadFailed")
                : t("chat.composer.attachmentCheckFailed");
          if (handedOffToStage) {
            if (restoringFiles.current) removedDuringRestore.current.delete(id);
            fileDraft.current.set(id, {
              id,
              file: failed.file,
              failedReason: reason,
            });
            saveFileDraft();
            setFailedUploads((current) =>
              current.some((upload) => upload.id === id)
                ? current.map((upload) =>
                    upload.id === id ? { ...upload, reason } : upload,
                  )
                : [...current, { id, file: failed.file, reason }],
            );
            return;
          }
          setFailedUploads((current) =>
            current.map((upload) =>
              upload.id === id ? { ...upload, reason } : upload,
            ),
          );
        })
        .finally(() => {
          if (activeRetries.current.get(id) === token) {
            activeRetries.current.delete(id);
          }
          retried.current.delete(id);
        });
    },
    [
      failedUploads,
      conversationScope?.threadId,
      uploadIdentity,
      restoreAttachments,
      saveFileDraft,
      ensurePreviewUrl,
      revokePreviewUrl,
      retried,
      setFailedUploads,
      stageFilesRef,
      stagedCount,
      uploadedChatFiles,
      restoringFiles,
      uploadedRows,
      removedDuringRestore,
      fileDraftAlive,
      fileDraft,
      draftKeyRef,
      activeRetries,
      disabledRef,
    ],
  );
  const { dismissFailedUpload, failedTiles, handleRawPaste } =
    useComposerStagingTail({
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
    });
  const { restoreSavedRef } = useComposerFileRestore({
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
  });
  const {
    handOff,
    handOffPastedImage,
    handleDrop,
    handleDropZoneLeave,
    handlePickedFiles,
    refuseDragOver,
    refuseDrop,
    stagePastedImage,
  } = useComposerDragDrop({
    canAttach,
    chatFileAgentId,
    containerRef,
    disabled,
    disabledRef,
    draftKey,
    handleDragLeave,
    handsOff,
    onAttachWithoutChannel,
    setRejected,
    stageFiles,
    value,
  });
  const { commandsRef, draft, files, images, isBusy, tooManyStaged, triggers } =
    useComposerDerivedDraft({
      agents,
      commands,
      isSubmitting,
      localPreviewUrls,
      normalizedImageSizes,
      onAgentChange,
      pastedTexts,
      pending,
      staged,
      uploadIdentity,
      value,
    });
  const { handleChange } = useComposerIme({
    commandsRef,
    compact,
    composingRef,
    containerRef,
    pendingChangeRef,
    setComposing,
    setPendingTemplate,
    setValue,
  });
  const busySendMode = useBusySendMode();
  const { submitDraft } = useComposerSubmit({
    busySendMode,
    coarsePointer,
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
  });
  const { handleFormSubmit } = useComposerPostSubmit({
    activeComposerRef,
    autoFocus,
    claimedAutoFocus,
    dictation,
    disabled,
    isBusy,
    promptAreaRef,
    sendDictatedDraft,
    submitDraft,
    value,
    wantsFocus,
  });
  const {
    actionClassName,
    canQueue,
    canSend,
    canSendRecording,
    canStop,
    canStopWhileRunning,
    handleEscapeStop,
    parking,
    preventFocusLoss,
    sendLabel,
    sendTitle,
    uploadHint,
  } = useComposerSendability({
    busySendMode,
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
  });
  const {
    dropZone,
    filePicker,
    openFilePicker,
    primaryAction,
    replyQuoteOpen,
    tooManyStagedNotice,
  } = useComposerActionSections({
    actionClassName,
    attachmentsEnabled,
    busySendMode,
    canAttach,
    canSend,
    canStop,
    canStopWhileRunning,
    chatFileAgentId,
    configureModelBtnRef,
    disabled,
    draft,
    effectiveIsAdmin,
    fileInputRef,
    handOff,
    handOffInputRef,
    handleConfigureModel,
    handleDragOver,
    handleDrop,
    handleDropZoneLeave,
    handlePickedFiles,
    handsOff,
    modelSetupReturnTo,
    needsModelSetup,
    onRetryStop,
    onStop,
    parking,
    preventFocusLoss,
    refuseDragOver,
    refuseDrop,
    replyQuotes,
    sendLabel,
    sendTitle,
    stopFailed,
    stopping,
    tooManyStaged,
  });
  const { hasAttachments, hasNewline, plainText, replyQuoteBar } =
    useComposerReplyQuoteBar({
      clearAllReplyQuotes,
      containerRef,
      failedTiles,
      files,
      images,
      removeReplyQuote,
      replyQuotes,
      setWrappedMultiline,
      value,
    });
  const {
    conversationShapeToggle,
    expandToggle,
    renderAttachButton,
    shape,
    spotlightButton,
  } = useComposerShape({
    attachmentsEnabled,
    compact: compact && !conversation,
    conversation,
    conversationNarrow,
    containerRef,
    disabled,
    expanded,
    handsOff,
    hasAttachments,
    hasCandidates,
    hasNewline,
    onConversationNarrowChange: setConversationNarrow,
    onShapeChange,
    openFilePicker,
    replyQuoteOpen,
    reportDockShape,
    setExpanded,
    wrappedMultiline,
  });
  const { placeholder } = useComposerPlaceholder({
    agentName,
    busySendMode,
    canQueue,
    compact,
    composing,
    disabled,
    isBusy,
  });
  const handleEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        !isBusy ||
        !canQueue ||
        event.key !== "Enter" ||
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.altKey ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      event.preventDefault();
      void submitDraft(value, "mod-enter");
    },
    [canQueue, isBusy, submitDraft, value],
  );

  const modelPicker = modelControl ? (
    <div className="glass-composer-model-group flex min-w-0 items-center">
      <ModelPickerOpenRequestContext value={modelPickerOpenRequest}>
        {modelControl}
      </ModelPickerOpenRequestContext>
    </div>
  ) : null;
  const dictationButton = (
    <DictationButton dictation={dictation} disabled={disabled} />
  );

  return (
    <ComposerShell
      attachmentsNode={
        <AttachmentStrip
          embedded
          failed={failedTiles}
          files={files}
          images={images}
          onDismissFailed={dismissFailedUpload}
          onRemove={discardAttachment}
          onRetry={retryUpload}
          onReturnFocusToEditor={focusComposerEditor}
          progress={progressStore}
        />
      }
      candidateStrip={candidateStrip}
      canSendRecording={canSendRecording}
      className={className}
      compact={compact}
      extraTools={
        conversation && shape === "card" && expanded ? (
          <div className="chat-composer-tools">
            {spotlightButton}
            {leadingControl}
            {contextControl}
          </div>
        ) : null
      }
      containerRef={containerRef}
      dictation={dictation}
      dragOver={canAttach && dragOver}
      dropZone={dropZone}
      templatePopover={
        pendingTemplate ? (
          <PromptTemplatePopover
            key={pendingTemplate.template.id}
            onCancel={handleCancelPromptTemplate}
            onInsert={handleInsertPromptTemplate}
            template={pendingTemplate.template}
          />
        ) : null
      }
      editorNode={
        <PortalPromptArea
          aria-label={t("chat.composer.messageAria")}
          className={cn(
            "glass-composer-editor min-w-0 border-0 bg-transparent p-0 text-sm shadow-none",
            shape === "pill" ? "flex-1" : "w-full flex-1",
            editorClassName,
          )}
          disabled={disabled}
          maxHeight={compact ? COMPACT_MAX_HEIGHT_PX : MAX_HEIGHT_PX}
          minHeight={
            shape === "pill"
              ? PILL_MIN_HEIGHT_PX
              : compact
                ? COMPACT_MIN_HEIGHT_PX * 2
                : 46
          }
          onChange={handleChange}
          onImagePaste={
            canAttach
              ? stagePastedImage
              : handsOff
                ? handOffPastedImage
                : undefined
          }
          onKeyDown={handleEditorKeyDown}
          onRawPaste={handleRawPaste}
          onSubmit={submitDraft}
          placeholder={placeholder}
          ref={promptAreaRef}
          submitOnEnter={!coarsePointer}
          triggers={triggers}
          value={value}
        />
      }
      filePicker={filePicker}
      formRef={composerFormRef}
      inlineCompletion={
        candidatesBotId === undefined ? null : (
          <InlineCompletionGhost
            composing={composing}
            containerRef={containerRef}
            hasChips={hasChips(value)}
            onAccept={acceptInlineCompletion}
            text={plainText}
          />
        )
      }
      isBusy={isBusy}
      morphing={morphing}
      onFormKeyDown={handleEscapeStop}
      onFormSubmit={handleFormSubmit}
      pillLeading={renderAttachButton(false)}
      pillTrailing={
        <>
          {uploadHint}
          {dictationButton}
          {conversationShapeToggle}
          {expandToggle}
          {primaryAction}
        </>
      }
      rejectedNotice={
        <>
          <DictationNotice dictation={dictation} />
          <RejectedFiles onDismiss={dismissRejections} rejected={rejected} />
          {tooManyStagedNotice}
        </>
      }
      replyQuoteBar={replyQuoteBar}
      shape={shape}
      sweeping={sweeping}
      toolbarEnd={
        <>
          {modelPicker}
          {!conversation && contextControl}
          {dictationButton}
          {conversationShapeToggle}
          {expandToggle}
          {uploadHint}
          {primaryAction}
        </>
      }
      toolbarStart={
        conversation ? (
          <>
            {renderAttachButton(true)}
            <button
              aria-expanded={expanded}
              aria-label={t(
                expanded
                  ? "chat.composer.collapseTools"
                  : "chat.composer.expandTools",
              )}
              className="composer-tools-toggle"
              data-testid={expanded ? "composer-collapse" : "composer-expand"}
              onClick={() => setExpanded(!expanded)}
              type="button"
            >
              <IconAdjustmentsHorizontal aria-hidden size={17} stroke={1.8} />
              <span>{t("chat.composer.tools")}</span>
            </button>
            {workspaceControl}
          </>
        ) : (
          <>
            {renderAttachButton(true)}
            {spotlightButton}
            {leadingControl}
          </>
        )
      }
    />
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
ComposerImpl.displayName = "Composer";
export const Composer = memo(ComposerImpl);
