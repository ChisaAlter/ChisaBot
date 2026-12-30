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
import { CopyButton } from "@/components/ui/copy-button";
import { lazyPart } from "@/components/ui/lazy-part";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import {
  type FileCopyTargets,
  resolveFileCopyTargets,
} from "@/lib/chat/workspace-links";
import {
  FILE_PREVIEW_TEXT_MAX_BYTES,
  type FilePreviewStore,
  type FilePreviewTab,
  useFilePreviewState,
} from "@/lib/file-preview-store";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/rich-previews/extract";
import { remoteFileSizeQueryOptions } from "@/lib/rich-previews/files";
import { fetchBoundedPreviewText } from "@/lib/rich-previews/preview-text";
import { cn } from "@/lib/utils";
import { CodePreviewBody } from "./code-preview-body";
import { Lightbox } from "./lightbox";
import { previewClient } from "./link-preview-query";
import { PdfPreviewFrame } from "./pdf-preview";
import { FilePathContextMenu, fileIcon } from "./rich-previews";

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

function buildSafeHtmlPreviewDoc(rawHtml: string): string {
  const csp =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'">';
  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<head([\s>])/i, `<head$1${csp}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${csp}<style>body{margin:16px;font:14px/1.6 system-ui,sans-serif;color:#111827;background:#ffffff;overflow-wrap:anywhere}</style></head><body>${rawHtml}</body></html>`;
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
        className="group relative flex max-h-[68vh] max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-lg border border-border/60 p-1 outline-none"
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
        className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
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
  const t = useT();
  const baseId = useId();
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

  const isHtmlTab = activeTab !== null && activeTab.kind === "html";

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
      enabled: isHtmlTab && Boolean(activeTab?.url),
      queryFn: ({ signal }) =>
        fetchBoundedPreviewText(
          activeTab ? activeTab.url : "",
          FILE_PREVIEW_TEXT_MAX_BYTES,
          signal,
        ),
    },
    previewClient,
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

  const supportsPreviewToggle = activeTab.kind === "html";

  const isTruncated =
    Boolean(textQuery.data?.truncated) ||
    (typeof resolvedBytes === "number" &&
      resolvedBytes > FILE_PREVIEW_TEXT_MAX_BYTES);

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
                  className="relative target-min-24 flex h-full min-w-0 items-center gap-1.5 rounded-l-lg pr-1 pl-2.5 font-medium outline-none"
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
                    "relative target-min-24 mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,opacity] duration-150 hover:bg-muted hover:text-foreground focus-visible:opacity-100",
                    !selected &&
                      "opacity-60 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100",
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
            className="relative target-min-24 inline-flex h-7 shrink-0 items-center justify-center rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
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
          {isHtmlTab && typeof textQuery.data?.text === "string" ? (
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
            aria-label={t("filePreview.askAria", { name: activeTab.name })}
            className="relative target-min-24 inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
            data-testid="drawer-followup-btn"
            onClick={() => {
              dispatchComposerQuote({
                text: metaText
                  ? `${activeTab.name} (${metaText})`
                  : activeTab.name,
                source: `文件 · ${activeTab.name}`,
              });
            }}
            title={t("filePreview.askTitle", { name: activeTab.name })}
            type="button"
          >
            <IconMessageReply aria-hidden="true" className="size-3.5" />
            <span>{t("bubbles.followup")}</span>
          </button>
          <a
            aria-label={`下载 ${activeTab.name}`}
            className="relative target-min-24 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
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
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          activeTab.kind === "html" && activeMode === "source"
            ? "overflow-hidden"
            : "overflow-y-auto",
        )}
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
        ) : activeTab.kind === "html" && textQuery.isPending ? (
          <div
            aria-busy="true"
            className="p-6 text-sm text-muted-foreground"
            role="status"
          >
            {"正在加载文件内容…"}
          </div>
        ) : activeTab.kind === "html" && textQuery.isError ? (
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
        ) : activeTab.kind === "html" ? (
          <div className="flex min-h-0 flex-1 flex-col">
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

            {activeMode === "preview" ? (
              <iframe
                className="min-h-[380px] w-full flex-1 border-0 bg-white"
                data-testid="file-preview-html-frame"
                referrerPolicy="no-referrer"
                sandbox=""
                srcDoc={buildSafeHtmlPreviewDoc(textQuery.data?.text ?? "")}
                title={activeTab.name}
              />
            ) : (
              <CodePreviewBody
                code={textQuery.data?.text ?? ""}
                highlightKind="code"
              />
            )}
          </div>
        ) : null}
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
