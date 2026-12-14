import {
  IconAlertTriangle,
  IconDownload,
  IconMessageReply,
  IconPhotoOff,
  IconX,
  IconZoomIn,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { CopyButton } from "@/components/ui/copy-button";
import { lazyPart } from "@/components/ui/lazy-part";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import {
  type FileCopyTargets,
  parseWorkspaceDownloadUrl,
  resolveFileCopyTargets,
  workspaceLinks,
} from "@/lib/chat/workspace-links";
import { tryClient } from "@/lib/client";
import {
  HIGHLIGHT_MAX_CHARS,
  type HighlightKind,
  type HighlightToken,
  type HighlightTokenKind,
  highlightKindOfFile,
  tokenizePreviewText,
} from "@/lib/computers/text-highlight";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import {
  FILE_PREVIEW_TEXT_MAX_BYTES,
  type FilePreviewStore,
  type FilePreviewTab,
  useFilePreviewState,
} from "@/lib/file-preview-store";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { markdownComponents } from "@/lib/markdown";
import { formatBytes } from "@/lib/rich-previews/extract";
import { remoteFileSizeQueryOptions } from "@/lib/rich-previews/files";
import { cn } from "@/lib/utils";
import { Lightbox } from "./lightbox";
import { previewClient } from "./link-preview-query";
import { PdfPreviewFrame } from "./pdf-preview";
import {
  FilePathContextMenu,
  fileIcon,
  withWorkspaceLinkChips,
} from "./rich-previews";

const LazyDocxPreviewBody = lazyPart(() =>
  import("./docx-preview").then((m) => m.DocxPreviewBody),
);

type PreviewDisplayMode = "preview" | "source";

const MODE_TAB_ITEMS: readonly GlassTabItem<PreviewDisplayMode>[] = [
  {
    value: "preview",
    label: "渲染预览",
    testId: "file-preview-mode-preview",
  },
  {
    value: "source",
    label: "源码",
    testId: "file-preview-mode-source",
  },
];

export type BoundedPreviewTextResult = {
  text: string;
  truncated: boolean;
  totalBytes: number | null;
};

/**
 * 若字节切片停在多字节 UTF-8 字符中间，退回至最后一个完整码点边界，避免截断末尾出现乱码字符。
 */
function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;
  let back = 0;
  while (back < 4 && back < len) {
    const byte = bytes[len - 1 - back] ?? 0;
    if ((byte & 0x80) === 0) {
      return bytes;
    }
    if ((byte & 0xc0) === 0xc0) {
      const expectedLen =
        (byte & 0xf8) === 0xf0
          ? 4
          : (byte & 0xf0) === 0xe0
            ? 3
            : (byte & 0xe0) === 0xc0
              ? 2
              : 1;
      const actualLen = back + 1;
      return actualLen < expectedLen
        ? bytes.subarray(0, len - actualLen)
        : bytes;
    }
    back += 1;
  }
  return bytes;
}

/**
 * 流式读取最多 `maxBytes`（默认 384 KiB）的文本内容：
 * 超出上限时立即中止后续响应流并返回 `truncated: true`，既可预览前段文本又不会撑爆主线程。
 */
export async function fetchBoundedPreviewText(
  url: string,
  maxBytes = FILE_PREVIEW_TEXT_MAX_BYTES,
  signal?: AbortSignal,
): Promise<BoundedPreviewTextResult> {
  const response = await tryClient(url, { signal, timeoutMs: 0 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(String(response.status));
  }

  const rawContentLength = response.headers.get("content-length");
  const parsedLen =
    rawContentLength !== null && rawContentLength.trim() !== ""
      ? Number(rawContentLength)
      : Number.NaN;
  const declaredBytes =
    Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null;

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const fullBytes = new Uint8Array(await response.arrayBuffer());
    const truncated =
      fullBytes.byteLength > maxBytes ||
      (declaredBytes !== null && declaredBytes > maxBytes);
    const slice =
      fullBytes.byteLength > maxBytes
        ? trimIncompleteUtf8Tail(fullBytes.subarray(0, maxBytes))
        : fullBytes;
    const text = new TextDecoder("utf-8").decode(slice);
    return {
      text,
      truncated,
      totalBytes: declaredBytes ?? fullBytes.byteLength,
    };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalRead = 0;
  let exceededStream = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalRead;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalRead += remaining;
        }
        exceededStream = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalRead += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalRead);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const truncated =
    exceededStream || (declaredBytes !== null && declaredBytes > maxBytes);
  const cleanBytes = truncated ? trimIncompleteUtf8Tail(merged) : merged;
  return {
    text: new TextDecoder("utf-8").decode(cleanBytes),
    truncated,
    totalBytes: declaredBytes ?? (exceededStream ? null : totalRead),
  };
}

type CodeLineSegment = {
  kind: HighlightTokenKind;
  text: string;
  key: string;
};

type HighlightedCodeLine = {
  lineNumber: number;
  segments: CodeLineSegment[];
};

function tokenizeUpToPreviewLimit(
  text: string,
  kind: HighlightKind,
): readonly HighlightToken[] {
  if (!text || kind === "plain") {
    return [{ kind: "plain", text, offset: 0 }];
  }
  if (text.length <= HIGHLIGHT_MAX_CHARS) {
    return tokenizePreviewText(text, kind);
  }
  if (text.length > FILE_PREVIEW_TEXT_MAX_BYTES) {
    return [{ kind: "plain", text, offset: 0 }];
  }
  const splitNewline = text.lastIndexOf("\n", HIGHLIGHT_MAX_CHARS);
  const boundary = splitNewline > 0 ? splitNewline + 1 : HIGHLIGHT_MAX_CHARS;
  const firstPart = text.slice(0, boundary);
  const secondPart = text.slice(boundary);
  const firstTokens = tokenizePreviewText(firstPart, kind);
  const secondTokens = tokenizePreviewText(secondPart, kind).map((tok) => ({
    ...tok,
    offset: tok.offset + boundary,
  }));
  return [...firstTokens, ...secondTokens];
}

export function buildHighlightedLines(
  rawText: string,
  kind: HighlightKind,
): HighlightedCodeLine[] {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const trimmedEof =
    normalized.length > 0 && normalized.endsWith("\n")
      ? normalized.slice(0, -1)
      : normalized;

  if (trimmedEof.length === 0) {
    return [{ lineNumber: 1, segments: [] }];
  }

  const tokens = tokenizeUpToPreviewLimit(trimmedEof, kind);
  const lines: HighlightedCodeLine[] = [{ lineNumber: 1, segments: [] }];

  for (const token of tokens) {
    const parts = token.text.split("\n");
    let partOffset = token.offset;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      if (i > 0) {
        lines.push({ lineNumber: lines.length + 1, segments: [] });
      }
      const currentLine = lines[lines.length - 1];
      if (currentLine && part.length > 0) {
        currentLine.segments.push({
          kind: token.kind,
          text: part,
          key: `${partOffset}:${token.kind}`,
        });
      }
      partOffset += part.length + 1;
    }
  }

  return lines;
}

function buildSafeHtmlPreviewDoc(rawHtml: string): string {
  const csp =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'">';
  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<head([\s>])/i, `<head$1${csp}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${csp}<style>body{margin:16px;font:14px/1.6 system-ui,sans-serif;color:#111827;background:#ffffff;overflow-wrap:anywhere}</style></head><body>${rawHtml}</body></html>`;
}

function CodeWithLineNumbers({
  code,
  highlightKind,
}: {
  code: string;
  highlightKind: HighlightKind;
}) {
  const lines = useMemo(
    () => buildHighlightedLines(code, highlightKind),
    [code, highlightKind],
  );

  return (
    <div
      className="min-h-full overflow-x-auto py-2.5 font-mono text-[12.5px] leading-[1.65]"
      data-highlight-kind={highlightKind}
      data-testid="file-preview-code-view"
    >
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((line) => (
            <tr className="hover:bg-muted/30" key={line.lineNumber}>
              <td
                aria-hidden="true"
                className="w-11 shrink-0 pr-3 pl-3 text-right align-top text-muted-foreground/70 tabular-nums select-none"
                data-line-number={line.lineNumber}
              >
                {line.lineNumber}
              </td>
              <td className="pr-4 whitespace-pre text-foreground">
                {line.segments.length > 0 ? (
                  line.segments.map((seg) =>
                    seg.kind === "plain" ? (
                      seg.text
                    ) : (
                      <span
                        className={`cf-tok cf-tok-${seg.kind}`}
                        key={seg.key}
                      >
                        {seg.text}
                      </span>
                    ),
                  )
                ) : (
                  <br />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ImagePreviewBody({ tab }: { tab: FilePreviewTab }) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground"
        role="status"
      >
        <IconPhotoOff aria-hidden="true" className="size-6" />
        <p>{"图片加载失败，请点击右上角下载查看。"}</p>
      </div>
    );
  }

  return (
    <div
      className="flex min-h-full flex-col items-center justify-center gap-3 p-4"
      data-testid="file-preview-image-view"
    >
      <button
        aria-label={`查看大图 ${tab.name}`}
        className="group relative flex max-h-[68vh] max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-lg border border-border/60 p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-surface="inset"
        onClick={() => setLightboxOpen(true)}
        type="button"
      >
        <img
          alt={tab.name}
          className="max-h-[65vh] max-w-full rounded object-contain"
          decoding="async"
          onError={() => setFailed(true)}
          src={tab.url}
        />
      </button>
      <button
        className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setLightboxOpen(true)}
        type="button"
      >
        <IconZoomIn aria-hidden="true" className="size-3.5" />
        <span>{"查看大图"}</span>
      </button>
      {lightboxOpen ? (
        <Lightbox
          images={[{ src: tab.url, name: tab.name, alt: tab.name }]}
          onClose={() => setLightboxOpen(false)}
          startIndex={0}
        />
      ) : null}
    </div>
  );
}

export function FilePreviewDrawer({
  scopeKey,
  store,
}: {
  scopeKey?: string | null | undefined;
  store?: FilePreviewStore | undefined;
}) {
  const baseId = useId();
  const declaredBotId = useDeclaredBotId();
  const { state, selectTab, closeTab, closeAll } = useFilePreviewState(
    scopeKey,
    store,
  );
  const { tabs, activeId } = state;
  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeId) ?? tabs[0] ?? null,
    [activeId, tabs],
  );

  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusTabIdRef = useRef<string | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  const [modeByTabId, setModeByTabId] = useState<
    Record<string, PreviewDisplayMode>
  >({});
  const activeMode: PreviewDisplayMode = activeTab
    ? (modeByTabId[activeTab.id] ?? "preview")
    : "preview";

  const setActiveMode = useCallback(
    (nextMode: PreviewDisplayMode) => {
      if (!activeTab) return;
      setModeByTabId((prev) =>
        prev[activeTab.id] === nextMode
          ? prev
          : { ...prev, [activeTab.id]: nextMode },
      );
    },
    [activeTab],
  );

  useEffect(() => {
    if (pendingFocusTabIdRef.current) {
      const targetBtn = tabButtonRefs.current.get(pendingFocusTabIdRef.current);
      if (targetBtn) targetBtn.focus();
      pendingFocusTabIdRef.current = null;
    }
    if (activeTab) {
      tabButtonRefs.current
        .get(activeTab.id)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [activeTab]);

  const scrollResetKey = activeTab ? `${activeTab.id}:${activeMode}` : null;
  useLayoutEffect(() => {
    if (scrollResetKey !== null && scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
  }, [scrollResetKey]);

  const [tabMenuState, setTabMenuState] = useState<{
    open: boolean;
    point: { x: number; y: number };
    targets: FileCopyTargets | null;
    opener: HTMLElement | null;
  }>({
    open: false,
    point: { x: 0, y: 0 },
    targets: null,
    opener: null,
  });

  const handleCloseSingleTab = useCallback(
    (tab: FilePreviewTab, index: number, moveFocus: boolean) => {
      if (moveFocus) {
        const remaining = tabs.filter((item) => item.id !== tab.id);
        pendingFocusTabIdRef.current =
          tab.id === activeTab?.id
            ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null)
            : (activeTab?.id ?? null);
      }
      closeTab(tab.id);
    },
    [activeTab?.id, closeTab, tabs],
  );

  const isTextLike =
    activeTab !== null &&
    (activeTab.kind === "code" ||
      activeTab.kind === "text" ||
      activeTab.kind === "markdown" ||
      activeTab.kind === "html");

  const sizeQuery = useQuery(
    {
      ...remoteFileSizeQueryOptions(activeTab?.url ?? ""),
      enabled:
        activeTab !== null &&
        (activeTab.size === null || activeTab.size === undefined) &&
        activeTab.url.startsWith("/") &&
        !activeTab.url.startsWith("//"),
    },
    previewClient,
  );
  const resolvedBytes = activeTab?.size ?? sizeQuery.data ?? null;

  const textQuery = useQuery(
    {
      queryKey: [
        "file-drawer-bounded-text",
        activeTab?.url ?? "",
        FILE_PREVIEW_TEXT_MAX_BYTES,
      ],
      staleTime: 5 * 60_000,
      retry: false,
      enabled: isTextLike && Boolean(activeTab?.url),
      queryFn: ({ signal }) =>
        fetchBoundedPreviewText(
          activeTab ? activeTab.url : "",
          FILE_PREVIEW_TEXT_MAX_BYTES,
          signal,
        ),
    },
    previewClient,
  );

  const drawerMarkdownComponents = useMemo(
    () => withWorkspaceLinkChips(markdownComponents),
    [],
  );

  if (!activeTab) return null;

  const downloadHref = activeTab.url.startsWith("/api/chat-files/")
    ? `${activeTab.url}?download=1`
    : activeTab.url;
  const totalBytesForMeta =
    textQuery.data?.totalBytes ?? resolvedBytes ?? null;
  const metaText = [
    activeTab.ext ? activeTab.ext.toUpperCase() : "文件",
    formatBytes(totalBytesForMeta),
    activeTab.metaSuffix,
  ]
    .filter(Boolean)
    .join(" · ");

  const supportsPreviewToggle =
    activeTab.kind === "markdown" || activeTab.kind === "html";

  const resolvedHighlightKind: HighlightKind =
    activeTab.kind === "markdown"
      ? "markdown"
      : activeTab.kind === "code" ||
          activeTab.kind === "html" ||
          highlightKindOfFile(activeTab.name) === "code"
        ? "code"
        : "plain";

  const isTruncated =
    Boolean(textQuery.data?.truncated) ||
    (typeof resolvedBytes === "number" &&
      resolvedBytes > FILE_PREVIEW_TEXT_MAX_BYTES);

  const activeWs = parseWorkspaceDownloadUrl(activeTab.url);
  const effectiveBotId = declaredBotId ?? activeWs?.botId;
  const origin =
    typeof window !== "undefined" ? (window.location?.origin ?? "") : "";
  const markdownSource = textQuery.data?.text ?? "";
  const preparedMarkdown =
    !declaredBotId && effectiveBotId
      ? workspaceLinks(markdownSource, effectiveBotId, origin)
      : markdownSource;

  const activeIndex = Math.max(
    0,
    tabs.findIndex((item) => item.id === activeTab.id),
  );
  const panelId = `${baseId}-panel`;
  const activeTabDomId = `${baseId}-tab-${activeIndex}`;

  return (
    <section
      aria-label="文件预览抽屉"
      className="flex h-full min-h-full flex-col overflow-hidden"
      data-file-preview-drawer=""
      data-testid="file-preview-drawer"
    >
      {/* 顶部多标签栏 */}
      <div
        className="flex shrink-0 items-center gap-1 border-b border-[var(--stage-border)] px-2 py-1.5"
        data-surface="inset"
      >
        <div
          aria-label="打开的文件标签"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
        >
          {tabs.map((tab, index) => {
            const selected = tab.id === activeTab.id;
            const TabIcon = fileIcon(tab.ext);
            const tabTargets = resolveFileCopyTargets({
              url: tab.url,
              name: tab.name,
              workspacePath: tab.canonicalPath,
            });
            return (
              <div
                className={cn(
                  "group flex h-8 max-w-52 shrink-0 items-center rounded-lg border text-xs transition-colors duration-150",
                  selected
                    ? "border-border/80 text-foreground shadow-2xs"
                    : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
                data-active={selected ? "true" : undefined}
                data-surface={selected ? "control" : undefined}
                data-testid="file-preview-tab-item"
                key={tab.id}
                role="presentation"
              >
                <button
                  aria-controls={panelId}
                  aria-selected={selected}
                  className="relative target-min-24 flex h-full min-w-0 items-center gap-1.5 rounded-l-lg pr-1 pl-2.5 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="file-preview-tab"
                  id={`${baseId}-tab-${index}`}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      handleCloseSingleTab(tab, index, false);
                    }
                  }}
                  onClick={() => selectTab(tab.id)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setTabMenuState({
                      open: true,
                      point: { x: event.clientX, y: event.clientY },
                      targets: tabTargets,
                      opener: event.currentTarget,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "ContextMenu" ||
                      (event.key === "F10" && event.shiftKey)
                    ) {
                      markKeyboardFocus(event.currentTarget.ownerDocument);
                      event.preventDefault();
                      event.stopPropagation();
                      const bounds =
                        event.currentTarget.getBoundingClientRect();
                      setTabMenuState({
                        open: true,
                        point: { x: bounds.left, y: bounds.bottom },
                        targets: tabTargets,
                        opener: event.currentTarget,
                      });
                      return;
                    }
                    let nextIdx: number | null = null;
                    if (event.key === "ArrowRight") {
                      nextIdx = (index + 1) % tabs.length;
                    } else if (event.key === "ArrowLeft") {
                      nextIdx = (index - 1 + tabs.length) % tabs.length;
                    } else if (event.key === "Home") {
                      nextIdx = 0;
                    } else if (event.key === "End") {
                      nextIdx = tabs.length - 1;
                    } else if (
                      event.key === "Delete" ||
                      event.key === "Backspace"
                    ) {
                      event.preventDefault();
                      handleCloseSingleTab(tab, index, true);
                      return;
                    }
                    if (nextIdx !== null) {
                      event.preventDefault();
                      const nextTab = tabs[nextIdx];
                      if (nextTab) {
                        selectTab(nextTab.id);
                        tabButtonRefs.current.get(nextTab.id)?.focus();
                      }
                    }
                  }}
                  ref={(node) => {
                    if (node) tabButtonRefs.current.set(tab.id, node);
                    else tabButtonRefs.current.delete(tab.id);
                  }}
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  title={tab.canonicalPath ?? tab.name}
                  type="button"
                >
                  <TabIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">{tab.name}</span>
                </button>
                <button
                  aria-label={`关闭 ${tab.name}`}
                  className={cn(
                    "relative target-min-24 mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,opacity] duration-150 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    !selected &&
                      "opacity-60 group-hover:opacity-100 group-focus-within:opacity-100",
                  )}
                  data-testid="file-preview-tab-close"
                  onClick={() => handleCloseSingleTab(tab, index, false)}
                  tabIndex={selected ? 0 : -1}
                  title={`关闭 ${tab.name}`}
                  type="button"
                >
                  <IconX aria-hidden="true" className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
        {tabs.length > 1 ? (
          <button
            aria-label="关闭全部标签"
            className="relative target-min-24 inline-flex h-7 shrink-0 items-center justify-center rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="file-preview-close-all"
            onClick={closeAll}
            title="关闭全部标签"
            type="button"
          >
            {"全部关闭"}
          </button>
        ) : null}
      </div>

      {/* 当前文件动作栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--stage-border)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          {supportsPreviewToggle ? (
            <GlassTabs<PreviewDisplayMode>
              ariaLabel="预览与源码切换"
              items={MODE_TAB_ITEMS}
              onValueChange={setActiveMode}
              role="tablist"
              size="sm"
              testId="file-preview-mode-tabs"
              value={activeMode}
            />
          ) : (
            <span
              className="truncate text-xs text-muted-foreground"
              title={activeTab.canonicalPath ?? activeTab.name}
            >
              {activeTab.canonicalPath
                ? `${activeTab.canonicalPath} · ${metaText}`
                : metaText}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isTextLike && typeof textQuery.data?.text === "string" ? (
            <CopyButton
              className="h-7 px-2 text-xs"
              size="sm"
              value={textQuery.data.text}
              variant="ghost"
            >
              {"复制"}
            </CopyButton>
          ) : null}
          <button
            aria-label={`在对话中追问 ${activeTab.name}`}
            className="relative target-min-24 inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="drawer-followup-btn"
            onClick={() => {
              dispatchComposerQuote({
                text: metaText
                  ? `${activeTab.name} (${metaText})`
                  : activeTab.name,
                source: `文件 · ${activeTab.name}`,
              });
            }}
            title={`针对「${activeTab.name}」在对话中追问`}
            type="button"
          >
            <IconMessageReply aria-hidden="true" className="size-3.5" />
            <span>{"追问"}</span>
          </button>
          <a
            aria-label={`下载 ${activeTab.name}`}
            className="relative target-min-24 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="drawer-download-link"
            download={activeTab.name}
            href={downloadHref}
            title={`下载 ${activeTab.name}`}
          >
            <IconDownload aria-hidden="true" className="size-4" />
          </a>
        </div>
      </div>

      {/* 主体预览面板 */}
      <div
        aria-labelledby={activeTabDomId}
        className="min-h-0 flex-1 overflow-auto"
        id={panelId}
        ref={scrollBodyRef}
        role="tabpanel"
      >
        {activeTab.kind === "pdf" ? (
          <PdfPreviewFrame
            key={activeTab.url}
            knownBytes={resolvedBytes}
            label={activeTab.name}
            url={activeTab.url}
          />
        ) : activeTab.kind === "docx" ? (
          <LazyDocxPreviewBody
            key={activeTab.url}
            knownBytes={resolvedBytes}
            url={activeTab.url}
          />
        ) : activeTab.kind === "image" ? (
          <ImagePreviewBody key={activeTab.url} tab={activeTab} />
        ) : textQuery.isPending ? (
          <div
            aria-busy="true"
            className="p-6 text-sm text-muted-foreground"
            role="status"
          >
            {"正在加载文件内容…"}
          </div>
        ) : textQuery.isError ? (
          <div
            className="flex flex-col items-start gap-2 p-6 text-sm text-muted-foreground"
            role="alert"
          >
            <p>{"无法预览该文件，请点击下载查看完整内容。"}</p>
            <a
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/60"
              download={activeTab.name}
              href={downloadHref}
            >
              <IconDownload aria-hidden="true" className="size-3.5" />
              <span>{"下载文件"}</span>
            </a>
          </div>
        ) : (
          <div className="flex min-h-full flex-col">
            {isTruncated ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--stage-border)] px-4 py-2 text-xs text-muted-foreground"
                data-surface="inset"
                data-testid="file-preview-truncated-banner"
                role="status"
              >
                <span className="inline-flex items-center gap-1.5">
                  <IconAlertTriangle
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-[var(--sem-warn)]"
                  />
                  <span>
                    {"文件超过 384 KB，当前仅展示前 384 KB 内容。"}
                  </span>
                </span>
                <a
                  className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 hover:no-underline"
                  download={activeTab.name}
                  href={downloadHref}
                >
                  <IconDownload aria-hidden="true" className="size-3.5" />
                  <span>{"下载完整文件"}</span>
                </a>
              </div>
            ) : null}

            {activeTab.kind === "markdown" && activeMode === "preview" ? (
              <div
                className="chat-doc-inner px-4 py-3 [overflow-wrap:anywhere]"
                data-testid="file-preview-md-rendered"
              >
                <SmoothStreamdown
                  components={drawerMarkdownComponents as never}
                  streaming={false}
                >
                  {preparedMarkdown}
                </SmoothStreamdown>
              </div>
            ) : activeTab.kind === "html" && activeMode === "preview" ? (
              <iframe
                className="min-h-[380px] w-full flex-1 border-0 bg-white"
                data-testid="file-preview-html-frame"
                referrerPolicy="no-referrer"
                sandbox=""
                srcDoc={buildSafeHtmlPreviewDoc(textQuery.data?.text ?? "")}
                title={activeTab.name}
              />
            ) : (
              <CodeWithLineNumbers
                code={textQuery.data?.text ?? ""}
                highlightKind={resolvedHighlightKind}
              />
            )}
          </div>
        )}
      </div>

      {tabMenuState.targets ? (
        <FilePathContextMenu
          onOpenChange={(nextOpen) =>
            setTabMenuState((prev) => ({ ...prev, open: nextOpen }))
          }
          open={tabMenuState.open}
          opener={tabMenuState.opener}
          point={tabMenuState.point}
          targets={tabMenuState.targets}
        />
      ) : null}
    </section>
  );
}
