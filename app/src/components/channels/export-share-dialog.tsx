import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconDownload,
  IconFileCode,
  IconFileText,
  IconLoader2,
  IconShieldCheck,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSegmentedKeys } from "@/components/ui/segmented";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  channelShareKeys,
  channelShareSummaryQueryOptions,
  createChannelShare,
  fetchChannelExport,
  revokeChannelShare,
  triggerTextFileDownload,
} from "@/lib/channels/export-api";
import { canWriteClipboard, writeClipboard } from "@/lib/clipboard";
import { type MessageKey, type TranslateParams, useT } from "@/lib/i18n";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";
import type {
  ChannelExportFormat,
  ChannelShareView,
  ShareExpiryOption,
} from "../../../../shared/channel-export";

export type ExportShareDialogProps = {
  channelId: string;
  /** 标题兜底（后端摘要未返回前先显示）。 */
  channelTitle?: string;
  /** 已知当前会话为空草稿或尚无消息时提前禁用操作。 */
  isEmpty?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type DialogTab = "export" | "share";

const DIALOG_TABS: readonly DialogTab[] = ["export", "share"];

type Translate = (key: MessageKey, params?: TranslateParams) => string;

function formatShareMeta(share: ChannelShareView, t: Translate): string {
  const created = new Date(share.createdAt);
  let createdText = "";
  if (Number.isFinite(created.getTime())) {
    const now = new Date();
    const sameDay =
      created.getFullYear() === now.getFullYear() &&
      created.getMonth() === now.getMonth() &&
      created.getDate() === now.getDate();
    const hh = String(created.getHours()).padStart(2, "0");
    const mm = String(created.getMinutes()).padStart(2, "0");
    if (sameDay) {
      createdText = t("exportShare.todayAt", { time: `${hh}:${mm}` });
    } else {
      const m = created.getMonth() + 1;
      const d = created.getDate();
      createdText = t("exportShare.dateAt", {
        month: m,
        day: d,
        time: `${hh}:${mm}`,
      });
    }
  }

  let expiryText = t("exportShare.permanent");
  if (share.expiresAt) {
    const expires = new Date(share.expiresAt);
    const diffMs = expires.getTime() - created.getTime();
    const days = Math.max(1, Math.round(diffMs / (24 * 60 * 60 * 1000)));
    expiryText = t("exportShare.daysValid", { days });
  }

  return createdText ? `${createdText} · ${expiryText}` : expiryText;
}

function buildShareUrl(path: string): string {
  if (typeof window === "undefined") return path;
  return `${window.location.origin}${path}`;
}

async function copyText(text: string): Promise<boolean> {
  if (!canWriteClipboard()) return false;
  try {
    await writeClipboard(text);
    return true;
  } catch {
    return false;
  }
}

export function ExportShareDialog({
  channelId,
  channelTitle,
  isEmpty = false,
  open,
  onOpenChange,
}: ExportShareDialogProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<DialogTab>("export");
  const [format, setFormat] = useState<ChannelExportFormat>("md");
  const [includeTimestamps, setIncludeTimestamps] = useState(true);
  const [includeToolSummaries, setIncludeToolSummaries] = useState(false);
  const [expiresIn, setExpiresIn] = useState<ShareExpiryOption>("7d");
  const [downloading, setDownloading] = useState(false);
  const [copyingMd, setCopyingMd] = useState(false);
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const summaryQuery = useQuery({
    ...channelShareSummaryQueryOptions(channelId),
    enabled: open && Boolean(channelId),
  });

  useEffect(() => {
    if (!open) {
      setCopiedMd(false);
      setCopiedShareId(null);
    }
  }, [open]);

  const tabKeys = useSegmentedKeys({
    value: tab,
    values: DIALOG_TABS,
    onChange: setTab,
  });

  const summary = summaryQuery.data;
  const isSummaryReady =
    summaryQuery.isSuccess && summary !== undefined && !summaryQuery.isFetching;
  const resolvedTitle = summary?.title || channelTitle || t("exportShare.currentChat");
  const messageCount = summary?.messageCount ?? (isEmpty ? 0 : undefined);
  const hasNoMessages =
    summary !== undefined ? summary.messageCount === 0 : isEmpty;
  const secretFindings = summary?.secretFindings ?? [];
  const activeShares = summary?.shares ?? [];

  const handleDownload = useCallback(async () => {
    if (hasNoMessages || downloading) return;
    setDownloading(true);
    try {
      const exported = await fetchChannelExport(channelId, {
        format,
        includeTimestamps,
        includeToolSummaries,
        download: true,
      });
      triggerTextFileDownload(
        exported.filename,
        exported.content,
        exported.contentType,
      );
      toast.success(
        format === "json"
          ? t("exportShare.downloadedJson")
          : t("exportShare.downloadedMarkdown"),
      );
    } catch (error) {
      toast.error(formatUserError(error, t("exportShare.exportFailed")));
    } finally {
      setDownloading(false);
    }
  }, [
    channelId,
    downloading,
    format,
    hasNoMessages,
    includeTimestamps,
    includeToolSummaries,
    t,
  ]);

  const handleCopyMarkdown = useCallback(async () => {
    if (hasNoMessages || copyingMd) return;
    setCopyingMd(true);
    try {
      const exported = await fetchChannelExport(channelId, {
        format: "md",
        includeTimestamps,
        includeToolSummaries,
      });
      const ok = await copyText(exported.content);
      if (!ok) {
        toast.error(t("exportShare.clipboardUnavailableDownload"));
        return;
      }
      setCopiedMd(true);
      toast.success(t("exportShare.copiedMarkdownToast"));
      window.setTimeout(() => setCopiedMd(false), 1800);
    } catch (error) {
      toast.error(formatUserError(error, t("exportShare.copyMarkdownFailed")));
    } finally {
      setCopyingMd(false);
    }
  }, [
    channelId,
    copyingMd,
    hasNoMessages,
    includeTimestamps,
    includeToolSummaries,
    t,
  ]);

  const createShareMutation = useMutation({
    mutationFn: () => createChannelShare(channelId, expiresIn),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({
        queryKey: channelShareKeys.summary(channelId),
      });
      const fullUrl = buildShareUrl(created.path);
      const copied = await copyText(fullUrl);
      if (copied) {
        setCopiedShareId(created.id);
        window.setTimeout(() => {
          setCopiedShareId((prev) => (prev === created.id ? null : prev));
        }, 1800);
        toast.success(t("exportShare.linkCreatedCopied"));
      } else {
        toast.success(t("exportShare.linkCreated"));
      }
    },
    onError: (error) => {
      toast.error(formatUserError(error, t("exportShare.linkCreateFailed")));
    },
  });

  const shareCreateDisabled =
    !isSummaryReady || hasNoMessages || createShareMutation.isPending;

  const handleRevoke = useCallback(
    async (shareId: string) => {
      const confirmed = await confirmDialog({
        title: t("exportShare.revokeTitle"),
        description: t("exportShare.revokeDescription"),
        confirmLabel: t("exportShare.revokeConfirm"),
        cancelLabel: t("common.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      setRevokingId(shareId);
      try {
        await revokeChannelShare(channelId, shareId);
        await queryClient.invalidateQueries({
          queryKey: channelShareKeys.summary(channelId),
        });
        toast.success(t("exportShare.revokedToast"));
      } catch (error) {
        toast.error(formatUserError(error, t("exportShare.revokeFailed")));
      } finally {
        setRevokingId((prev) => (prev === shareId ? null : prev));
      }
    },
    [channelId, queryClient, t],
  );

  const handleCopyLink = useCallback(async (share: ChannelShareView) => {
    const ok = await copyText(buildShareUrl(share.path));
    if (!ok) {
      toast.error(t("exportShare.clipboardUnavailableManual"));
      return;
    }
    setCopiedShareId(share.id);
    window.setTimeout(() => {
      setCopiedShareId((prev) => (prev === share.id ? null : prev));
    }, 1500);
  }, [t]);

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="max-w-[540px] gap-5 p-6"
        data-testid="export-share-dialog"
      >
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold">
            {t("exportShare.title")}
          </DialogTitle>
          <DialogDescription className="truncate">
            {t("exportShare.subtitle", { title: resolvedTitle })}
            {messageCount !== undefined
              ? t("exportShare.messageCount", { count: messageCount })
              : ""}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="gap-4">
          {/* Two-Segment Tab Switcher */}
          <div
            aria-label={t("exportShare.tabsAria")}
            className="grid grid-cols-2 rounded-lg border border-border/70 bg-muted/50 p-1"
            ref={tabKeys.groupRef}
            role="tablist"
            {...tabKeys.groupProps}
          >
            <button
              aria-selected={tab === "export"}
              className={cn(
                "rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150",
                tab === "export"
                  ? "border border-border/60 bg-background text-primary font-semibold shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid="export-share-tab-export"
              onClick={() => setTab("export")}
              role="tab"
              tabIndex={tabKeys.itemTabIndex("export")}
              type="button"
            >
              {t("exportShare.tabExport")}
            </button>
            <button
              aria-selected={tab === "share"}
              className={cn(
                "rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150",
                tab === "share"
                  ? "border border-border/60 bg-background text-primary font-semibold shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid="export-share-tab-share"
              onClick={() => setTab("share")}
              role="tab"
              tabIndex={tabKeys.itemTabIndex("share")}
              type="button"
            >
              {t("exportShare.tabShare")}
            </button>
          </div>

          {hasNoMessages ? (
            <div
              className="rounded-lg border border-border/70 bg-muted/40 px-4 py-3 text-xs text-muted-foreground"
              data-testid="export-share-empty-state"
            >
              {t("exportShare.empty")}
            </div>
          ) : null}

          {summaryQuery.isError ? (
            <div
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--sem-danger-border)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-xs text-[color:var(--sem-danger)]"
              data-testid="export-share-summary-error"
              role="alert"
            >
              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                {formatUserError(
                  summaryQuery.error,
                  t("exportShare.summaryLoadFailed"),
                )}
              </span>
              <Button
                className="shrink-0"
                data-testid="export-share-retry-btn"
                disabled={summaryQuery.isFetching}
                onClick={() => void summaryQuery.refetch()}
                size="xs"
                variant="outline"
              >
                {summaryQuery.isFetching
                  ? t("exportShare.retrying")
                  : t("common.retry")}
              </Button>
            </div>
          ) : null}

          {tab === "export" ? (
            <div className="flex flex-col gap-4" role="tabpanel">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("exportShare.exportFormat")}
                </span>
                <fieldset
                  aria-label={t("exportShare.chooseFormatAria")}
                  className="grid grid-cols-2 gap-2.5 border-0 p-0 m-0"
                >
                  <button
                    aria-pressed={format === "md"}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left transition-colors duration-150",
                      format === "md"
                        ? "border-primary/60 bg-primary/5 text-foreground"
                        : "border-border/80 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                    disabled={hasNoMessages}
                    onClick={() => setFormat("md")}
                    type="button"
                  >
                    <IconFileText className="size-4 shrink-0 text-primary" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-foreground">
                        {"Markdown (.md)"}
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        {t("exportShare.markdownDesc")}
                      </span>
                    </span>
                  </button>
                  <button
                    aria-pressed={format === "json"}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left transition-colors duration-150",
                      format === "json"
                        ? "border-primary/60 bg-primary/5 text-foreground"
                        : "border-border/80 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                    disabled={hasNoMessages}
                    onClick={() => setFormat("json")}
                    type="button"
                  >
                    <IconFileCode className="size-4 shrink-0 text-primary" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-foreground">
                        {"JSON (.json)"}
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        {t("exportShare.jsonDesc")}
                      </span>
                    </span>
                  </button>
                </fieldset>
              </div>

              <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-muted/30 px-3.5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-foreground">
                      {t("exportShare.includeTimestamps")}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t("exportShare.includeTimestampsDesc")}
                    </div>
                  </div>
                  <Switch
                    aria-label={t("exportShare.includeTimestamps")}
                    checked={includeTimestamps}
                    disabled={hasNoMessages}
                    onCheckedChange={setIncludeTimestamps}
                    size="sm"
                  />
                </div>
                <div className="h-px bg-border/60" />
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-foreground">
                      {t("exportShare.includeToolSummaries")}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t("exportShare.includeToolSummariesDesc")}
                    </div>
                  </div>
                  <Switch
                    aria-label={t("exportShare.includeToolSummaries")}
                    checked={includeToolSummaries}
                    disabled={hasNoMessages}
                    onCheckedChange={setIncludeToolSummaries}
                    size="sm"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
                <Button
                  data-testid="export-copy-markdown-btn"
                  disabled={hasNoMessages || copyingMd}
                  onClick={() => void handleCopyMarkdown()}
                  size="sm"
                  variant="outline"
                >
                  {copiedMd ? (
                    <IconCheck className="size-4" />
                  ) : (
                    <IconCopy className="size-4" />
                  )}
                  {copiedMd
                    ? t("exportShare.copiedMarkdown")
                    : t("exportShare.copyMarkdown")}
                </Button>
                <Button
                  data-testid="export-download-btn"
                  disabled={hasNoMessages || downloading}
                  onClick={() => void handleDownload()}
                  size="sm"
                >
                  <IconDownload className="size-4" />
                  {downloading
                    ? t("exportShare.exporting")
                    : format === "json"
                      ? t("exportShare.downloadJson")
                      : t("exportShare.downloadMarkdown")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4" role="tabpanel">
              {/* 1. Privacy & Secret Check Callout Strip */}
              {summaryQuery.isError ? (
                <div
                  className="flex items-start gap-2.5 rounded-lg border border-[var(--sem-danger-border)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-[color:var(--sem-danger)]"
                  data-testid="share-privacy-error"
                >
                  <IconAlertTriangle className="mt-0.5 size-[18px] shrink-0 text-[var(--sem-danger)]" />
                  <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[13px] leading-5">
                    {t("exportShare.privacyError")}
                  </p>
                </div>
              ) : summaryQuery.isPending || !isSummaryReady ? (
                <div
                  className="flex items-start gap-2.5 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5 text-muted-foreground"
                  data-testid="share-privacy-loading"
                >
                  <IconLoader2 className="mt-0.5 size-[18px] shrink-0 animate-spin text-muted-foreground" />
                  <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[13px] leading-5">
                    {t("exportShare.privacyLoading")}
                  </p>
                </div>
              ) : secretFindings.length > 0 ? (
                <div
                  className="flex items-start gap-2.5 rounded-lg border border-[var(--sem-warn-border)] bg-[var(--sem-warn-soft)] px-3.5 py-2.5 text-[color:var(--sem-warn)]"
                  data-testid="share-secret-warning"
                >
                  <IconAlertTriangle className="mt-0.5 size-[18px] shrink-0 text-[var(--sem-warn)]" />
                  <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[13px] leading-5">
                    {t("exportShare.privacyWarning", {
                      findings: secretFindings
                        .map((f) => `${f.label} ×${f.count}`)
                        .join("、"),
                    })}
                  </p>
                </div>
              ) : (
                <div
                  className="flex items-start gap-2.5 rounded-lg border border-[var(--sem-success-border)] bg-[var(--sem-success-soft)] px-3.5 py-2.5 text-[color:var(--sem-success)]"
                  data-testid="share-privacy-callout"
                >
                  <IconShieldCheck className="mt-0.5 size-[18px] shrink-0 text-[var(--sem-success)]" />
                  <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[13px] leading-5">
                    {t("exportShare.privacyPassed")}
                  </p>
                </div>
              )}

              {/* 2. Compact Inline Row: Expiry Dropdown + Create Primary Button */}
              <div className="flex flex-wrap items-center gap-3">
                <div className="relative min-w-[10rem] flex-1">
                  <Select
                    items={{
                      "7d": t("exportShare.expiry7d"),
                      "30d": t("exportShare.expiry30d"),
                      never: t("exportShare.expiryNever"),
                    }}
                    onValueChange={(next) => {
                      if (next) setExpiresIn(String(next) as ShareExpiryOption);
                    }}
                    value={expiresIn}
                  >
                    <SelectTrigger
                      aria-label={t("exportShare.expiryAria")}
                      className="w-full"
                      disabled={shareCreateDisabled}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="7d">{t("exportShare.expiry7d")}</SelectItem>
                      <SelectItem value="30d">{t("exportShare.expiry30d")}</SelectItem>
                      <SelectItem value="never">{t("exportShare.expiryNever")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  className="shrink-0"
                  data-testid="create-share-link-btn"
                  disabled={shareCreateDisabled}
                  onClick={() => createShareMutation.mutate()}
                >
                  {createShareMutation.isPending
                    ? t("exportShare.creating")
                    : t("exportShare.createLink")}
                </Button>
              </div>

              {/* 3. Section: 已创建的只读链接 */}
              <div className="flex flex-col gap-2.5 border-t border-border/70 pt-3">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t("exportShare.createdLinks")}
                </h3>
                {summaryQuery.isPending ? (
                  <p className="text-xs text-muted-foreground">
                    {t("exportShare.loadingLinks")}
                  </p>
                ) : activeShares.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("exportShare.noLinks")}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {activeShares.map((share) => {
                      const fullUrl = buildShareUrl(share.path);
                      const isCopied = copiedShareId === share.id;
                      const isRevoking = revokingId === share.id;
                      return (
                        <div
                          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border/80 bg-muted/40 px-3.5 py-3"
                          data-testid={`share-row-${share.slug}`}
                          key={share.id}
                        >
                          <div className="flex min-w-0 flex-[1_1_11rem] flex-col gap-0.5">
                            <a
                              className="truncate font-mono text-[13px] text-foreground hover:underline"
                              href={share.path}
                              rel="noopener noreferrer"
                              target="_blank"
                            >
                              {fullUrl}
                            </a>
                            <div className="text-xs text-muted-foreground">
                              {formatShareMeta(share, t)}
                            </div>
                          </div>
                          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              onClick={() => void handleCopyLink(share)}
                              size="sm"
                              variant="outline"
                            >
                              {isCopied ? t("exportShare.copied") : t("exportShare.copyLink")}
                            </Button>
                            <Button
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={isRevoking}
                              onClick={() => void handleRevoke(share.id)}
                              size="sm"
                              variant="ghost"
                            >
                              {isRevoking ? t("exportShare.revoking") : t("exportShare.revoke")}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
