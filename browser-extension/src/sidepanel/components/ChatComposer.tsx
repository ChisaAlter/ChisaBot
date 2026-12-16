import {
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ACCEPTED_IMAGE_MIME,
  ACCEPTED_TEXT_MIME,
  classifyAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  shouldClaimPaste,
  unsupportedImageReason,
} from "../../../../shared/attachments";
import {
  type ComposerAttachment,
  MAX_COMPANION_ATTACHED_TABS,
  type OpenTabOption,
  type PendingQuickAction,
  type TabContextSummary,
  type ThreadSummary,
} from "../../types/protocol";

const FILE_INPUT_ACCEPT = [
  ...ACCEPTED_IMAGE_MIME,
  ...ACCEPTED_TEXT_MIME,
  ".txt",
  ".md",
  ".csv",
  ".json",
].join(",");

interface ChatComposerProps {
  draftThread?: Pick<ThreadSummary, "id" | "botId">;
  onListDrafts?: (threads: ThreadSummary[]) => void;
  attached: boolean;
  activeTab: TabContextSummary | null;
  attachedTabs?: TabContextSummary[];
  running: boolean;
  liveStepLabel: string | null;
  disabled: boolean;
  canSend?: boolean;
  clearDraftToken?: {
    seq: number;
    text: string;
    attachmentIds?: readonly string[];
  } | null;
  prefillAction?: PendingQuickAction | null;
  onPrefillConsumed?: (actionId: string) => void;
  onToggleAttached: () => void;
  onListOpenTabs?: () => Promise<OpenTabOption[]>;
  onChangeAttachedTabs?: (tabs: TabContextSummary[]) => void;
  onCaptureScreenshot?: (
    mode: "viewport" | "full_page",
  ) => Promise<ComposerAttachment | null>;
  onSend: (
    text: string,
    attachments?: ComposerAttachment[],
    attachedTabs?: TabContextSummary[],
  ) => Promise<boolean> | boolean;
  onStop: () => void;
}

function summarizeTab(tab: TabContextSummary | null): string {
  if (!tab) return "未检测到可附着网页";
  if (tab.title.trim()) return tab.title.trim();
  try {
    return new URL(tab.url).hostname;
  } catch {
    return tab.url || "当前标签页";
  }
}

function summarizeTabHost(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))}MB`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function inferMimeTypeForFile(file: File): string {
  if (file.type?.trim()) return file.type.trim();
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "md":
      return "text/markdown";
    case "csv":
      return "text/csv";
    case "json":
      return "application/json";
    case "txt":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

async function readFileAsAttachment(
  file: File,
): Promise<{ attachment?: ComposerAttachment; error?: string }> {
  const name = file.name?.trim() || "未命名文件";
  const mimeType = inferMimeTypeForFile(file);
  const kind = classifyAttachment(mimeType);

  if (kind === "unsupported-image") {
    return { error: unsupportedImageReason(name, mimeType) };
  }
  if (kind === "unsupported") {
    return {
      error: `「${name}」暂不支持上传。支持 JPG/PNG/GIF/WebP 图片，以及 TXT/MD/CSV/JSON 文本文件。`,
    };
  }
  if (file.size <= 0) {
    return { error: `「${name}」是空文件，无法附加。` };
  }
  if (kind === "image" && file.size > MAX_IMAGE_BYTES) {
    return {
      error: `图片「${name}」超过 ${formatMegabytes(MAX_IMAGE_BYTES)} 上限，请压缩后再试。`,
    };
  }
  if (kind === "text" && file.size > MAX_FILE_BYTES) {
    return {
      error: `文件「${name}」超过 ${formatMegabytes(MAX_FILE_BYTES)} 上限。`,
    };
  }

  const buffer = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(buffer);
  return {
    attachment: {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      mimeType,
      data: base64,
      sizeBytes: file.size,
      kind,
      ...(kind === "image"
        ? { previewUrl: `data:${mimeType};base64,${base64}` }
        : {}),
    },
  };
}

// Each callback closes over the original key. Pending file reads, screenshots and receipts
// therefore finish in their own editor even if the user has already opened another chat.
function useDraftField<T>(key: string, initial: T) {
  const [rows, setRows] = useState(() => new Map<string, T>());
  const set = useCallback((update: SetStateAction<T>) => {
    setRows((prev) => {
      const value = prev.get(key) ?? initial;
      const next = typeof update === "function" ? (update as (value: T) => T)(value) : update;
      if (Object.is(value, next)) return prev;
      const copy = new Map(prev);
      if (next === initial || (Array.isArray(next) && !next.length)) copy.delete(key);
      else copy.set(key, next);
      return copy;
    });
  }, [key, initial]);
  return [rows.get(key) ?? initial, set, rows] as const;
}

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_TEXT = { text: "" };

export function ChatComposer({
  draftThread,
  onListDrafts,
  attached,
  activeTab,
  attachedTabs,
  running,
  liveStepLabel,
  disabled,
  canSend = true,
  clearDraftToken,
  prefillAction,
  onPrefillConsumed,
  onToggleAttached,
  onListOpenTabs,
  onChangeAttachedTabs,
  onCaptureScreenshot,
  onSend,
  onStop,
}: ChatComposerProps) {
  // Text entered before bootstrap belongs to the first successfully opened thread only.
  const selectedKey = draftThread && JSON.stringify(draftThread);
  const firstKey = useRef<string | undefined>(undefined);
  if (selectedKey && !firstKey.current) firstKey.current = selectedKey;
  const draftKey = !firstKey.current || firstKey.current === selectedKey
    ? "initial"
    : selectedKey ?? "switching";
  const [revision, setRevision, texts] = useDraftField(draftKey, EMPTY_TEXT);
  const draft = revision.text;
  const [submitting, setSubmitting] = useDraftField(draftKey, false);
  const [attachments, setAttachments, files] = useDraftField(draftKey, EMPTY_ATTACHMENTS);
  const [attachmentError, setAttachmentError] = useDraftField<string | null>(draftKey, null);
  const [reading, setReading, uploads] = useDraftField(draftKey, 0);
  const [captureMenuOpen, setCaptureMenuOpen] = useState(false);
  const [tabPickerOpen, setTabPickerOpen] = useState(false);
  const [tabOptions, setTabOptions] = useState<OpenTabOption[]>([]);
  const [loadingTabs, setLoadingTabs] = useState(false);
  const [tabPickerError, setTabPickerError] = useState<string | null>(null);
  const [capturingMode, setCapturingMode, captures] = useDraftField<
    "viewport" | "full_page" | null
  >(draftKey, null);

  // The server lists only conversations with messages. Expose unsent drafts locally
  // while the drawer is open, without putting their text or files in remote history.
  useEffect(() => {
    if (!onListDrafts) return;
    const keys = new Set([...texts.keys(), ...files.keys(), ...uploads.keys(), ...captures.keys()]);
    const drafts: ThreadSummary[] = [];
    for (const key of keys) {
      const scope = key === "initial" ? firstKey.current : key;
      if (!scope || scope === "switching") continue;
      const title = texts.get(key)?.text.trim() || files.get(key)?.[0]?.name || "正在添加附件";
      drafts.push({ ...JSON.parse(scope), title: title.slice(0, 70) });
    }
    onListDrafts(drafts);
  }, [onListDrafts, texts, files, uploads, captures]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captureWrapRef = useRef<HTMLDivElement | null>(null);
  const tabPickerWrapRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const multiTabMode = Boolean(onListOpenTabs || attachedTabs !== undefined);
  const explicitTabs = attachedTabs ?? [];
  const displayedAttachedTabs: TabContextSummary[] = multiTabMode
    ? explicitTabs.length > 0
      ? explicitTabs
      : attached && activeTab
        ? [activeTab]
        : []
    : [];
  const selectedTabIdSet = new Set(
    displayedAttachedTabs.map((tab) => tab.tabId),
  );
  const tabLimitReached =
    displayedAttachedTabs.length >= MAX_COMPANION_ATTACHED_TABS;

  useEffect(() => {
    if (!clearDraftToken) return;
    setRevision((prev) => prev.text.trim() === clearDraftToken.text ? EMPTY_TEXT : prev);
    if (
      clearDraftToken.attachmentIds &&
      clearDraftToken.attachmentIds.length > 0
    ) {
      const clearedIds = new Set(clearDraftToken.attachmentIds);
      setAttachments((prev) => prev.filter((att) => !clearedIds.has(att.id)));
    }
  }, [clearDraftToken, setRevision, setAttachments]);

  useEffect(() => {
    if (!prefillAction) return;
    if (prefillAction.prompt) {
      const prompt = prefillAction.prompt;
      setRevision((prev) => ({
        text: prev.text ? `${prev.text}\n${prompt}` : prompt,
      }));
    }
    const incomingAttachments = prefillAction.attachments;
    let overflowError: string | null = null;
    if (incomingAttachments && incomingAttachments.length > 0) {
      const room = MAX_ATTACHMENTS_PER_MESSAGE - attachmentsRef.current.length;
      if (room <= 0) {
        overflowError = `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件。`;
      } else {
        if (incomingAttachments.length > room) {
          overflowError = `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件，已保留前 ${room} 个。`;
        }
        setAttachments((prev) => {
          const currentRoom = MAX_ATTACHMENTS_PER_MESSAGE - prev.length;
          if (currentRoom <= 0) return prev;
          return [...prev, ...incomingAttachments.slice(0, currentRoom)];
        });
      }
    }
    setAttachmentError(overflowError);
    onPrefillConsumed?.(prefillAction.id);
    textareaRef.current?.focus();
  }, [
    prefillAction,
    onPrefillConsumed,
    setRevision,
    setAttachments,
    setAttachmentError,
  ]);

  useEffect(() => {
    if (!captureMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        captureWrapRef.current &&
        !captureWrapRef.current.contains(event.target as Node)
      ) {
        setCaptureMenuOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setCaptureMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
    };
  }, [captureMenuOpen]);

  useEffect(() => {
    if (!tabPickerOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        tabPickerWrapRef.current &&
        !tabPickerWrapRef.current.contains(event.target as Node)
      ) {
        setTabPickerOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setTabPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
    };
  }, [tabPickerOpen]);

  async function handleToggleTabPicker() {
    if (tabPickerOpen) {
      setTabPickerOpen(false);
      return;
    }
    setCaptureMenuOpen(false);
    setTabPickerOpen(true);
    if (!onListOpenTabs) return;
    setLoadingTabs(true);
    setTabPickerError(null);
    try {
      const items = await onListOpenTabs();
      setTabOptions(items);
    } catch {
      setTabPickerError("无法读取当前窗口标签页，请重试。");
    } finally {
      setLoadingTabs(false);
    }
  }

  function commitAttachedTabs(nextTabs: TabContextSummary[]) {
    if (onChangeAttachedTabs) {
      onChangeAttachedTabs(nextTabs.slice(0, MAX_COMPANION_ATTACHED_TABS));
      return;
    }
    if (nextTabs.length === 0 && attached) {
      onToggleAttached();
    } else if (nextTabs.length > 0 && !attached) {
      onToggleAttached();
    }
  }

  function handleToggleTabOption(option: OpenTabOption) {
    if (!option.selectable) return;
    const exists = selectedTabIdSet.has(option.tabId);
    if (exists) {
      const next = displayedAttachedTabs.filter(
        (item) => item.tabId !== option.tabId,
      );
      commitAttachedTabs(next);
      return;
    }
    if (displayedAttachedTabs.length >= MAX_COMPANION_ATTACHED_TABS) return;
    const summary: TabContextSummary = {
      tabId: option.tabId,
      windowId: option.windowId,
      url: option.url,
      title: option.title,
      ...(option.favIconUrl ? { favIconUrl: option.favIconUrl } : {}),
      inBotGroup: option.inBotGroup,
    };
    commitAttachedTabs([...displayedAttachedTabs, summary]);
  }

  function handleRemoveAttachedTab(tabId: number) {
    const next = displayedAttachedTabs.filter((item) => item.tabId !== tabId);
    commitAttachedTabs(next);
  }

  async function appendFiles(files: readonly File[]) {
    if (files.length === 0) return;
    setAttachmentError(null);
    const remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - attachments.length;
    if (remainingSlots <= 0) {
      setAttachmentError(
        `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件。`,
      );
      return;
    }

    const accepted: ComposerAttachment[] = [];
    let firstError: string | null = null;
    const slice = files.slice(0, remainingSlots);
    if (files.length > remainingSlots) {
      firstError = `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件，已保留前 ${remainingSlots} 个。`;
    }

    setReading((n) => n + 1);
    try {
      for (const file of slice) {
        const result = await readFileAsAttachment(file);
        if (result.error) {
          if (!firstError) firstError = result.error;
        } else if (result.attachment) {
          accepted.push(result.attachment);
        }
      }
    } catch {
      firstError = "无法读取文件，请重新选择。";
    } finally {
      setReading((n) => n - 1);
    }

    if (accepted.length > 0) {
      setAttachments((prev) =>
        [...prev, ...accepted].slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
      );
    }
    if (firstError) {
      setAttachmentError(firstError);
    }
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const list = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    void appendFiles(list);
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else if (clipboard.files && clipboard.files.length > 0) {
      files.push(...Array.from(clipboard.files));
    }
    if (files.length === 0) return;

    const plainText = clipboard.getData("text/plain") ?? "";
    const kinds = files.map((file) =>
      classifyAttachment(inferMimeTypeForFile(file)),
    );
    if (!shouldClaimPaste({ kinds, plainText })) return;

    event.preventDefault();
    void appendFiles(files);
  }

  async function handleCapture(mode: "viewport" | "full_page") {
    setCaptureMenuOpen(false);
    if (!onCaptureScreenshot || capturingMode) return;
    if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      setAttachmentError(
        `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件。`,
      );
      return;
    }
    setAttachmentError(null);
    setCapturingMode(mode);
    try {
      const shot = await onCaptureScreenshot(mode);
      if (shot) {
        setAttachments((prev) =>
          [...prev, shot].slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
        );
      }
    } catch (error) {
      setAttachmentError(
        error instanceof Error ? error.message : "页面截图失败，请稍后重试。",
      );
    } finally {
      setCapturingMode(null);
    }
  }

  function handleRemoveAttachment(id: string) {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
    setAttachmentError(null);
  }

  async function submitMessage() {
    const clean = draft.trim();
    if (
      (!clean && attachments.length === 0) ||
      disabled ||
      running ||
      !canSend ||
      submitting ||
      reading ||
      capturingMode
    ) {
      return;
    }
    const outgoingAttachments =
      attachments.length > 0 ? [...attachments] : undefined;
    const outgoingTabs = multiTabMode ? [...displayedAttachedTabs] : undefined;
    setSubmitting(true);
    try {
      const ok = await onSend(clean, outgoingAttachments, outgoingTabs);
      if (ok !== false) {
        setRevision((current) => current === revision ? EMPTY_TEXT : current);
        const sent = new Set(outgoingAttachments?.map((file) => file.id));
        setAttachments((current) => current.filter((file) => !sent.has(file.id)));
      }
    } catch {
      // 发送异常时保留草稿与附件，避免用户输入丢失
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submitMessage();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void submitMessage();
    }
  }

  const canSubmit =
    !disabled &&
    canSend &&
    !running &&
    !submitting &&
    !reading &&
    !capturingMode &&
    (draft.trim().length > 0 || attachments.length > 0);

  return (
    <div className="sp-bottom">
      {/* 输入框正上方实时状态横条 */}
      {liveStepLabel ? (
        <div className="sp-live-strip" data-surface="panel" role="status">
          <div className="sp-live-strip-main">
            <span aria-hidden="true">🌐</span>
            <span className="sp-live-strip-text">浏览器 · {liveStepLabel}</span>
          </div>
          {running ? (
            <span style={{ fontSize: 11, color: "var(--accent-ink)" }}>
              实时同步中
            </span>
          ) : null}
        </div>
      ) : null}

      <form
        className="sp-composer"
        data-surface="panel"
        onSubmit={handleSubmit}
      >
        {/* 已选标签页芯片条 */}
        {multiTabMode && displayedAttachedTabs.length > 0 ? (
          <ul className="sp-tab-chip-strip" aria-label="已附着的标签页">
            {displayedAttachedTabs.map((tab) => {
              const label = summarizeTab(tab);
              return (
                <li
                  key={tab.tabId}
                  className="sp-tab-chip"
                  data-surface="inset"
                >
                  {tab.favIconUrl ? (
                    <img
                      className="sp-tab-chip-favicon"
                      src={tab.favIconUrl}
                      alt=""
                      aria-hidden="true"
                    />
                  ) : (
                    <span className="sp-tab-chip-icon" aria-hidden="true">
                      🌐
                    </span>
                  )}
                  <span className="sp-tab-chip-title" title={label}>
                    {label}
                  </span>
                  <button
                    type="button"
                    className="sp-tab-chip-remove"
                    aria-label={`移除标签页 ${label}`}
                    onClick={() => handleRemoveAttachedTab(tab.tabId)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}

        {/* 附件预览条 */}
        {attachments.length > 0 ? (
          <ul className="sp-attachment-strip" aria-label="已添加的附件">
            {attachments.map((att) => (
              <li
                key={att.id}
                className="sp-attachment-chip"
                data-surface="inset"
              >
                {att.kind === "image" && att.previewUrl ? (
                  <img
                    className="sp-attachment-thumb"
                    src={att.previewUrl}
                    alt={att.name}
                  />
                ) : (
                  <span className="sp-attachment-file-badge" aria-hidden="true">
                    📄
                  </span>
                )}
                <span className="sp-attachment-name" title={att.name}>
                  {att.name}
                </span>
                <button
                  type="button"
                  className="sp-attachment-remove"
                  aria-label={`移除附件 ${att.name}`}
                  onClick={() => handleRemoveAttachment(att.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {attachmentError ? (
          <div className="sp-attachment-error" role="alert">
            <span>{attachmentError}</span>
            <button
              type="button"
              className="sp-attachment-error-close"
              aria-label="关闭错误提示"
              onClick={() => setAttachmentError(null)}
            >
              ×
            </button>
          </div>
        ) : null}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={FILE_INPUT_ACCEPT}
          hidden
          aria-label="选择本地图片或文件"
          onChange={handleFileInputChange}
        />

        <textarea
          ref={textareaRef}
          className="sp-textarea"
          aria-label="输入消息"
          placeholder={
            multiTabMode
              ? displayedAttachedTabs.length > 1
                ? `已附着 ${displayedAttachedTabs.length} 个标签页，向助手提问以跨页对比或总结…（Enter 发送）`
                : displayedAttachedTabs.length === 1
                  ? "向助手提问，或让它查看并协作操作已附着网页…（Enter 发送）"
                  : "输入消息与助手对话…（可点击下方选择标签页）"
              : attached
                ? "向助手提问，或让它查看并协作操作当前网页…（Enter 发送）"
                : "输入消息与助手对话…（当前页未附着）"
          }
          value={draft}
          onChange={(e) => setRevision(e.target.value ? { text: e.target.value } : EMPTY_TEXT)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          rows={2}
          disabled={disabled}
        />

        <div className="sp-composer-bar">
          <div className="sp-composer-tools">
            {multiTabMode ? (
              <div className="sp-tab-picker-wrap" ref={tabPickerWrapRef}>
                {tabPickerOpen ? (
                  <div
                    className="sp-tab-picker-popover"
                    data-surface="elevated"
                    role="dialog"
                    aria-label="选择附着标签页"
                  >
                    <div className="sp-tab-picker-head">
                      <span className="sp-tab-picker-title">选择标签页</span>
                      <div className="sp-tab-picker-meta">
                        <span className="sp-tab-picker-count">
                          {displayedAttachedTabs.length} /{" "}
                          {MAX_COMPANION_ATTACHED_TABS}
                        </span>
                        {displayedAttachedTabs.length > 0 ? (
                          <button
                            type="button"
                            className="sp-tab-picker-clear"
                            onClick={() => commitAttachedTabs([])}
                          >
                            清空
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {loadingTabs ? (
                      <div className="sp-tab-picker-empty">
                        正在加载当前窗口标签页…
                      </div>
                    ) : tabPickerError ? (
                      <div className="sp-tab-picker-empty" role="alert">
                        {tabPickerError}
                      </div>
                    ) : tabOptions.length === 0 ? (
                      <div className="sp-tab-picker-empty">
                        当前窗口暂无可用标签页
                      </div>
                    ) : (
                      <ul
                        className="sp-tab-picker-list"
                        aria-label="当前窗口打开的标签页"
                      >
                        {tabOptions.map((option) => {
                          const checked = selectedTabIdSet.has(option.tabId);
                          const blockedOrDisabled =
                            !option.selectable ||
                            (!checked && tabLimitReached);
                          const label = summarizeTab(option);
                          const subtext = !option.selectable
                            ? option.disabledReason || "不可附着"
                            : summarizeTabHost(option.url);
                          return (
                            <li key={option.tabId}>
                              <label
                                className="sp-tab-picker-row"
                                data-selected={checked}
                                data-blocked={!option.selectable}
                                data-disabled={blockedOrDisabled}
                              >
                                <input
                                  type="checkbox"
                                  className="sp-tab-picker-checkbox"
                                  checked={checked}
                                  disabled={blockedOrDisabled}
                                  onChange={() => handleToggleTabOption(option)}
                                />
                                {option.favIconUrl ? (
                                  <img
                                    className="sp-tab-picker-favicon"
                                    src={option.favIconUrl}
                                    alt=""
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <span
                                    className="sp-tab-picker-icon"
                                    aria-hidden="true"
                                  >
                                    🌐
                                  </span>
                                )}
                                <span className="sp-tab-picker-text">
                                  <span className="sp-tab-picker-row-top">
                                    <span
                                      className="sp-tab-picker-row-title"
                                      title={label}
                                    >
                                      {label}
                                    </span>
                                    {option.active ? (
                                      <span className="sp-tab-picker-badge">
                                        当前页
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className="sp-tab-picker-row-sub">
                                    {subtext}
                                  </span>
                                </span>
                              </label>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : null}

                <button
                  type="button"
                  className="sp-attach-pill"
                  data-attached={displayedAttachedTabs.length > 0}
                  aria-haspopup="dialog"
                  aria-expanded={tabPickerOpen}
                  aria-label={
                    displayedAttachedTabs.length > 0
                      ? `选择附着标签页（已选 ${displayedAttachedTabs.length} 个）`
                      : "选择附着标签页（未选择）"
                  }
                  title={
                    displayedAttachedTabs.length > 0
                      ? `已附着 ${displayedAttachedTabs.length} 个标签页，点击管理`
                      : "点击选择要附着的浏览器标签页（最多 5 个）"
                  }
                  disabled={disabled}
                  onClick={() => void handleToggleTabPicker()}
                >
                  <span aria-hidden="true">
                    {displayedAttachedTabs.length > 0 ? "●" : "○"}
                  </span>
                  <span className="sp-attach-label">
                    {displayedAttachedTabs.length > 0
                      ? `已附着标签`
                      : "选择标签页"}
                  </span>
                  {displayedAttachedTabs.length > 0 ? (
                    <span className="sp-tab-count-badge">
                      {displayedAttachedTabs.length}
                    </span>
                  ) : null}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="sp-attach-pill"
                data-attached={attached}
                aria-pressed={attached}
                title={
                  attached
                    ? `点击断开当前页附着（${summarizeTab(activeTab)}）`
                    : "点击附着当前浏览器标签页"
                }
                onClick={onToggleAttached}
              >
                <span aria-hidden="true">{attached ? "●" : "○"}</span>
                <span className="sp-attach-label">
                  {attached
                    ? `当前页已附着 · ${summarizeTab(activeTab)}`
                    : "当前页未附着"}
                </span>
              </button>
            )}

            <button
              type="button"
              className="sp-composer-icon-btn"
              aria-label="上传图片或文件"
              title="上传图片或文件"
              disabled={disabled || running || submitting}
              onClick={() => fileInputRef.current?.click()}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </button>

            {onCaptureScreenshot ? (
              <div className="sp-capture-wrap" ref={captureWrapRef}>
                {captureMenuOpen ? (
                  <div
                    className="sp-capture-popover"
                    data-surface="elevated"
                    role="menu"
                    aria-label="选择截图方式"
                  >
                    <button
                      type="button"
                      className="sp-capture-option"
                      role="menuitem"
                      disabled={Boolean(capturingMode)}
                      onClick={() => void handleCapture("viewport")}
                    >
                      <span aria-hidden="true">⛶</span>
                      <span>截取可见区域</span>
                    </button>
                    <button
                      type="button"
                      className="sp-capture-option"
                      role="menuitem"
                      disabled={Boolean(capturingMode)}
                      onClick={() => void handleCapture("full_page")}
                    >
                      <span aria-hidden="true">⤢</span>
                      <span>截取整页</span>
                    </button>
                  </div>
                ) : null}

                <button
                  type="button"
                  className="sp-composer-icon-btn"
                  data-active={captureMenuOpen || Boolean(capturingMode)}
                  aria-label="截取当前网页"
                  aria-haspopup="menu"
                  aria-expanded={captureMenuOpen}
                  title={capturingMode ? "正在截取页面…" : "截取当前网页"}
                  disabled={
                    disabled || running || submitting || Boolean(capturingMode)
                  }
                  onClick={() => setCaptureMenuOpen((prev) => !prev)}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                </button>
              </div>
            ) : null}
          </div>

          {submitting ? (
            <button
              type="submit"
              className="sp-send-btn"
              data-sending="true"
              aria-busy="true"
              disabled
            >
              发送中…
            </button>
          ) : running ? (
            <button type="button" className="sp-stop-btn" onClick={onStop}>
              停止
            </button>
          ) : (
            <button type="submit" className="sp-send-btn" disabled={!canSubmit}>
              发送
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
