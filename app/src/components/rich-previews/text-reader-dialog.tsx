/*
 * Reader body layout & styles adapted from DS-Bot (Apache-2.0),
 * Copyright 2026 Fei2411 and the DS Bot contributors:
 * - mobile/src/screens/Chat.tsx (standalone reader Modal + TopBar title/close + body-font text)
 * - app/ui/src/file-preview.js (FilePreview markdown preview/source mode and code view structure)
 * - app/ui/src/app.css (.dsb-pv-md 78ch reading measure and block rhythm; ported rules live in styles.css)
 * Source: https://github.com/Fei-Craft/DS-Bot/tree/c6720a193d72dcb337ec4756d743bedc050b4081
 * License: https://www.apache.org/licenses/LICENSE-2.0
 * Modal shell, buttons, copy and state cards are thin bindings onto ChisaBot ui/ primitives.
 */

import {
  IconAlertTriangle,
  IconDownload,
  IconFileText,
  IconMessageReply,
  IconX,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { ErrorCard } from "@/components/ui/skyglass";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import { parseWorkspaceDownloadUrl, workspaceLinks } from "@/lib/chat/workspace-links";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import {
  FILE_PREVIEW_TEXT_MAX_BYTES,
  type FileReaderItem,
} from "@/lib/file-preview-store";
import { useT } from "@/lib/i18n";
import { markdownComponents } from "@/lib/markdown";
import { formatBytes } from "@/lib/rich-previews/extract";
import { remoteFileSizeQueryOptions } from "@/lib/rich-previews/files";
import { isBinaryPreviewText } from "@/lib/rich-previews/preview-kind";
import { fetchBoundedPreviewText } from "@/lib/rich-previews/preview-text";
import { CodePreviewBody } from "./code-preview-body";
import { previewClient } from "./link-preview-query";
import { withWorkspaceLinkChips } from "./rich-previews";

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

export function TextReaderDialog({
  item,
  open,
  onClose,
}: {
  item: FileReaderItem;
  open: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const declaredBotId = useDeclaredBotId();
  const [mode, setMode] = useState<PreviewDisplayMode>("preview");
  const [prevRevision, setPrevRevision] = useState(item.revision);
  if (prevRevision !== item.revision) {
    setPrevRevision(item.revision);
    setMode("preview");
  }

  const inlineText = item.inlineText;
  const hasInlineText = typeof inlineText === "string";
  const textQuery = useQuery(
    {
      queryKey: [
        "file-reader-bounded-text",
        item.url,
        FILE_PREVIEW_TEXT_MAX_BYTES,
      ],
      staleTime: 5 * 60_000,
      retry: false,
      enabled: open && !hasInlineText && Boolean(item.url),
      queryFn: ({ signal }) =>
        fetchBoundedPreviewText(
          item.url,
          FILE_PREVIEW_TEXT_MAX_BYTES,
          signal,
        ),
    },
    previewClient,
  );

  const sizeQuery = useQuery(
    {
      ...remoteFileSizeQueryOptions(item.url),
      enabled:
        open &&
        !hasInlineText &&
        (item.size === null || item.size === undefined) &&
        item.url.startsWith("/") &&
        !item.url.startsWith("//"),
    },
    previewClient,
  );

  const resolvedBytes =
    item.size ?? sizeQuery.data ?? textQuery.data?.totalBytes ?? null;

  const inlineData = useMemo(() => {
    if (!hasInlineText) return undefined;
    const full = inlineText ?? "";
    const truncated = full.length > FILE_PREVIEW_TEXT_MAX_BYTES;
    const slice = truncated
      ? full.slice(0, FILE_PREVIEW_TEXT_MAX_BYTES)
      : full;
    return {
      text: slice,
      truncated,
      totalBytes: resolvedBytes ?? full.length,
      binary: isBinaryPreviewText(slice),
    };
  }, [hasInlineText, inlineText, resolvedBytes]);

  const data = hasInlineText ? inlineData : textQuery.data;
  const text = data?.text ?? "";
  const textReady = Boolean(data && !data.binary);

  const downloadHref = useMemo(() => {
    if (item.url) {
      return item.url.startsWith("/api/chat-files/")
        ? `${item.url}?download=1`
        : item.url;
    }
    if (
      hasInlineText &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      return URL.createObjectURL(
        new Blob([inlineText ?? ""], { type: "text/plain;charset=utf-8" }),
      );
    }
    return "";
  }, [hasInlineText, inlineText, item.url]);

  useEffect(() => {
    return () => {
      if (
        downloadHref.startsWith("blob:") &&
        typeof URL !== "undefined" &&
        typeof URL.revokeObjectURL === "function"
      ) {
        URL.revokeObjectURL(downloadHref);
      }
    };
  }, [downloadHref]);

  const isTruncated =
    Boolean(data?.truncated) ||
    (typeof resolvedBytes === "number" &&
      resolvedBytes > FILE_PREVIEW_TEXT_MAX_BYTES);

  const metaText = [
    item.ext ? item.ext.toUpperCase() : "文本",
    formatBytes(resolvedBytes),
  ]
    .filter(Boolean)
    .join(" · ");

  const activeWs = parseWorkspaceDownloadUrl(item.url);
  const effectiveBotId = declaredBotId ?? activeWs?.botId;
  const origin =
    typeof window !== "undefined" ? (window.location?.origin ?? "") : "";
  const preparedMarkdown =
    !declaredBotId && effectiveBotId
      ? workspaceLinks(text, effectiveBotId, origin)
      : text;
  const mdComponents = useMemo(
    () => withWorkspaceLinkChips(markdownComponents),
    [],
  );

  const handleFollowup = () => {
    dispatchComposerQuote({
      text: metaText ? `${item.name} (${metaText})` : item.name,
      source: `文件 · ${item.name}`,
    });
    onClose();
  };

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open={open}
    >
      <DialogContent
        className="h-[min(80svh,860px)] max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-[920px] gap-0 overflow-hidden rounded-[var(--r-lg)] p-0"
        data-reader-body-mode={item.bodyMode}
        data-testid="text-reader-dialog"
        showCloseButton={false}
      >
        <DialogHeader className="flex-row items-center justify-between gap-3 border-b border-border px-4 py-3 pr-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <IconFileText
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <DialogTitle
              className="min-w-0 truncate text-base"
              title={item.canonicalPath ?? item.name}
            >
              {item.name}
            </DialogTitle>
          </div>
          <div
            className="flex shrink-0 items-center gap-1.5"
            data-testid="text-reader-actions"
          >
            {textReady ? (
              <CopyButton
                className="h-8 px-3"
                data-testid="text-reader-copy"
                size="sm"
                value={text}
                variant="ghost"
              >
                {"复制"}
              </CopyButton>
            ) : null}
            {downloadHref ? (
              <Button
                aria-label={`下载 ${item.name}`}
                data-testid="text-reader-download"
                render={<a download={item.name} href={downloadHref} />}
                size="icon-sm"
                title={`下载 ${item.name}`}
                variant="ghost"
              >
                <IconDownload aria-hidden="true" />
              </Button>
            ) : null}
            <Button
              aria-label="关闭"
              data-testid="text-reader-close"
              onClick={onClose}
              size="icon-sm"
              title="关闭"
              type="button"
              variant="ghost"
            >
              <IconX aria-hidden="true" />
            </Button>
          </div>
        </DialogHeader>

        {isTruncated && textReady ? (
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface-inset)] px-4 py-2 text-xs text-muted-foreground"
            data-testid="file-preview-truncated-banner"
            role="status"
          >
            <span className="inline-flex items-center gap-1.5">
              <IconAlertTriangle
                aria-hidden="true"
                className="size-3.5 shrink-0 text-[var(--sem-warn)]"
              />
              <span>{"文件超过 384 KB，当前仅展示前 384 KB 内容。"}</span>
            </span>
            {downloadHref ? (
              <a
                className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
                download={item.name}
                href={downloadHref}
              >
                {"下载完整文件"}
              </a>
            ) : null}
          </div>
        ) : null}

        {textQuery.isPending && !hasInlineText ? (
          <div
            aria-busy="true"
            className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
            role="status"
          >
            {"正在加载文件内容…"}
          </div>
        ) : textQuery.isError ? (
          <div className="flex min-h-0 w-full min-w-0 flex-1 items-center justify-center p-4">
            <div className="w-full max-w-md">
              <ErrorCard
              action={
                downloadHref ? (
                  <Button
                    render={<a download={item.name} href={downloadHref} />}
                    size="sm"
                    variant="outline"
                  >
                    <IconDownload aria-hidden="true" />
                    <span>{"下载文件"}</span>
                  </Button>
                ) : undefined
              }
              data-testid="text-reader-error"
              description="文件读取失败，请下载完整文件查看。"
                headingLevel={3}
                title="无法预览该文件"
              />
            </div>
          </div>
        ) : data?.binary ? (
          <Empty
            className="min-h-0 flex-1 rounded-none border-0"
            data-testid="text-reader-binary"
          >
            <EmptyHeader>
              <EmptyTitle>{"该文件包含二进制数据，无法按文本阅读"}</EmptyTitle>
              <EmptyDescription>
                {"请下载文件后使用对应应用打开。"}
              </EmptyDescription>
            </EmptyHeader>
            {downloadHref ? (
              <EmptyContent>
                <Button
                  render={<a download={item.name} href={downloadHref} />}
                  size="sm"
                  variant="outline"
                >
                  <IconDownload aria-hidden="true" />
                  <span>{"下载文件"}</span>
                </Button>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : item.bodyMode === "code" ? (
          <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
            <CodePreviewBody
              key={item.revision}
              code={text}
              highlightKind="code"
            />
          </div>
        ) : item.bodyMode === "markdown" && mode === "preview" ? (
          <div
            key={`${item.revision}:markdown-preview`}
            className="text-reader-markdown-scroll"
            data-testid="text-reader-body"
          >
            <div
              className="text-reader-markdown"
              data-testid="file-preview-md-rendered"
            >
              <SmoothStreamdown
                components={mdComponents as never}
                streaming={false}
              >
                {preparedMarkdown}
              </SmoothStreamdown>
            </div>
          </div>
        ) : (
          <div
            key={`${item.revision}:${mode}`}
            className="text-reader-scroll"
            data-testid="text-reader-body"
          >
            <div
              className="text-reader-plain"
              data-testid={
                item.bodyMode === "markdown"
                  ? "text-reader-md-source"
                  : "text-reader-plain"
              }
              dir="auto"
            >
              {text}
            </div>
          </div>
        )}

        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {item.bodyMode === "markdown" ? (
              <GlassTabs<PreviewDisplayMode>
                ariaLabel="预览与源码切换"
                items={MODE_TAB_ITEMS}
                onValueChange={setMode}
                size="sm"
                testId="file-preview-mode-tabs"
                value={mode}
              />
            ) : null}
            <span
              className="truncate text-xs text-muted-foreground"
              title={item.canonicalPath ?? item.name}
            >
              {item.canonicalPath
                ? `${item.canonicalPath} · ${metaText}`
                : metaText}
            </span>
          </div>
          <Button
            aria-label={t("filePreview.askAria", { name: item.name })}
            data-testid="text-reader-followup-btn"
            onClick={handleFollowup}
            size="xs"
            title={t("filePreview.askTitle", { name: item.name })}
            type="button"
            variant="ghost"
          >
            <IconMessageReply aria-hidden="true" />
            <span>{t("bubbles.followup")}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
