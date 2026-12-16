import {
  IconAlertCircle,
  IconCheck,
  IconFileText,
  IconFileUpload,
  IconFileZip,
  IconLoader2,
  IconMessageShare,
  IconSearch,
  IconUpload,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { useOpenThread } from "@/lib/channels/open-thread";
import { botThreadKeys } from "@/lib/conversations/bot-thread";
import {
  commitChatHistoryImport,
  previewChatHistoryImport,
} from "@/lib/conversations/history-import";
import { cn } from "@/lib/utils";
import {
  CHAT_HISTORY_FORMAT_LABELS,
  CHAT_HISTORY_IMPORT_LIMITS,
  type ChatHistoryImportCommitResult,
  type ChatHistoryImportPreview,
} from "../../../../shared/chat-history-import";
import { formatByteSize } from "../../../../shared/format-bytes";

function formatDateZh(iso: string | null): string {
  if (!iso) return "未知日期";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "未知日期";
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}年${month}月${day}日`;
}

const SUPPORTED_SOURCES = [
  "ChatGPT (conversations.json / .zip)",
  "Claude (conversations.json / .zip)",
  "Open WebUI (.json)",
  "LobeChat (.json)",
  "Cherry Studio (.json)",
  "通用 JSON",
] as const;

/**
 * 聊天记录两阶段导入工作台（Preview + Commit）：
 * - 拖拽或选择 `.json` / `.zip`（≤ 25 MB）自动识别格式并预览；
 * - 选择目标机器人、按标题筛选、隐藏重复项（重复项默认不勾选）；
 * - 确认导入后直接写入原生历史会话，并支持一键打开最新导入的对话。
 */
export function ChatHistoryImportWorkbench({
  initialBotId,
}: {
  initialBotId?: string;
}) {
  const queryClient = useQueryClient();
  const openThread = useOpenThread();
  const botsQuery = useQuery(agentListQueryOptions());
  const bots = botsQuery.data ?? [];

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ChatHistoryImportPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [selectedBotId, setSelectedBotId] = useState(initialBotId ?? "");
  const [searchQuery, setSearchQuery] = useState("");
  const [hideDuplicates, setHideDuplicates] = useState(false);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  );

  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] =
    useState<ChatHistoryImportCommitResult | null>(null);

  // 初始化或更新默认目标机器人（优先匹配路由传入的 botId）
  useEffect(() => {
    if (bots.length === 0) return;
    if (initialBotId && bots.some((b) => b.id === initialBotId)) {
      setSelectedBotId((prev) =>
        prev && bots.some((b) => b.id === prev) ? prev : initialBotId,
      );
      return;
    }
    setSelectedBotId((prev) => {
      if (prev && bots.some((b) => b.id === prev)) return prev;
      return bots[0]?.id ?? "";
    });
  }, [bots, initialBotId]);

  const handleFileSelected = async (chosen: File | null | undefined) => {
    if (!chosen) return;
    setErrorMessage(null);
    setCommitResult(null);

    if (chosen.size > CHAT_HISTORY_IMPORT_LIMITS.maxUploadBytes) {
      setErrorMessage("文件大小超出 25 MB 同步导入上限，请拆分导出文件后重试。");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      return;
    }

    const seq = ++previewSeqRef.current;
    setFile(chosen);
    setPreview(null);
    setSelectedIndices(new Set());
    setPreviewLoading(true);
    try {
      const nextPreview = await previewChatHistoryImport(chosen);
      if (seq !== previewSeqRef.current) return;
      setPreview(nextPreview);
      // 非重复项默认勾选，已存在重复项默认不勾选
      const initialSelected = new Set<number>();
      for (const conv of nextPreview.conversations) {
        if (!conv.isDuplicate) {
          initialSelected.add(conv.index);
        }
      }
      setSelectedIndices(initialSelected);
      setSearchQuery("");
      setHideDuplicates(false);
    } catch (error) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      setFile(null);
      const msg =
        error instanceof Error && error.message
          ? error.message
          : "无法解析该文件，请确认上传的是有效的聊天记录导出文件。";
      setErrorMessage(msg);
    } finally {
      if (seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const resetWorkbench = () => {
    previewSeqRef.current += 1;
    setPreviewLoading(false);
    setFile(null);
    setPreview(null);
    setErrorMessage(null);
    setCommitResult(null);
    setSelectedIndices(new Set());
    setSearchQuery("");
    setHideDuplicates(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const filteredConversations = useMemo(() => {
    if (!preview) return [];
    const q = searchQuery.trim().toLowerCase();
    return preview.conversations.filter((conv) => {
      if (hideDuplicates && conv.isDuplicate) return false;
      if (q && !conv.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [preview, searchQuery, hideDuplicates]);

  const selectionSummary = useMemo(() => {
    if (!preview) return { count: 0, messages: 0 };
    let count = 0;
    let messages = 0;
    for (const conv of preview.conversations) {
      if (selectedIndices.has(conv.index)) {
        count += 1;
        messages += conv.messageCount;
      }
    }
    return { count, messages };
  }, [preview, selectedIndices]);

  const visibleSelectionSummary = useMemo(() => {
    let count = 0;
    let messages = 0;
    for (const conv of filteredConversations) {
      if (selectedIndices.has(conv.index)) {
        count += 1;
        messages += conv.messageCount;
      }
    }
    return { count, messages };
  }, [filteredConversations, selectedIndices]);

  const hasActiveFilter = searchQuery.trim().length > 0 || hideDuplicates;
  const hiddenSelectedCount =
    selectionSummary.count - visibleSelectionSummary.count;
  const allVisibleSelected =
    filteredConversations.length > 0 &&
    visibleSelectionSummary.count === filteredConversations.length;

  const toggleIndex = (index: number, checked: boolean) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (checked) next.add(index);
      else next.delete(index);
      return next;
    });
  };

  const handleHideDuplicatesChange = (checked: boolean) => {
    setHideDuplicates(checked);
    if (checked && preview) {
      setSelectedIndices((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const conv of preview.conversations) {
          if (conv.isDuplicate && next.has(conv.index)) {
            next.delete(conv.index);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  };

  const toggleVisibleSelection = () => {
    if (filteredConversations.length === 0) return;
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const conv of filteredConversations) next.delete(conv.index);
      } else {
        for (const conv of filteredConversations) next.add(conv.index);
      }
      return next;
    });
  };

  const clearAllSelection = () => {
    setSelectedIndices(new Set());
  };

  const handleCommit = async () => {
    if (
      previewLoading ||
      committing ||
      !file ||
      !preview ||
      !selectedBotId ||
      selectedIndices.size === 0
    ) {
      return;
    }
    setErrorMessage(null);
    setCommitting(true);
    try {
      const hasSelectedDuplicate = preview.conversations.some(
        (conv) => conv.isDuplicate && selectedIndices.has(conv.index),
      );
      const result = await commitChatHistoryImport({
        file,
        agentId: selectedBotId,
        selectedIndices: [...selectedIndices].sort((a, b) => a - b),
        fileDigest: preview.fileDigest,
        skipDuplicates: !hasSelectedDuplicate,
      });
      setCommitResult(result);
      void queryClient.invalidateQueries({
        queryKey: botThreadKeys.history(selectedBotId),
      });
      toast.success(
        result.importedCount > 0
          ? `已成功导入 ${result.importedCount} 段对话`
          : "未新增对话（所选会话已存在）",
      );
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : "导入失败，请稍后重试。";
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setCommitting(false);
    }
  };

  const selectedBotName =
    bots.find((b) => b.id === selectedBotId)?.name ?? "默认助手";

  return (
    <div className="flex flex-col gap-5">
      <input
        accept=".json,.zip,application/json,application/zip"
        className="hidden"
        onChange={(e) => void handleFileSelected(e.target.files?.[0])}
        ref={fileInputRef}
        type="file"
      />

      {errorMessage ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive text-sm"
          data-slot="banner"
          role="alert"
        >
          <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            {errorMessage}
          </span>
        </div>
      ) : null}

      {/* 状态三：提交完成摘要 */}
      {commitResult ? (
        <section
          className="flex flex-col gap-5 rounded-xl border border-border/80 bg-card/80 p-6"
          data-surface="control"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3.5">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                <IconCheck className="size-5" />
              </div>
              <div className="flex flex-col gap-0.5">
                <h2 className="font-semibold text-base text-foreground">
                  {"聊天记录导入完成"}
                </h2>
                <p className="text-muted-foreground text-sm tabular-nums">
                  {`已导入 ${commitResult.importedCount} 段对话到「${selectedBotName}」`}
                  {commitResult.skippedDuplicateCount > 0
                    ? ` · 跳过重复 ${commitResult.skippedDuplicateCount} 段`
                    : ""}
                  {commitResult.failedCount > 0
                    ? ` · 失败 ${commitResult.failedCount} 段`
                    : ""}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={resetWorkbench} size="sm" variant="outline">
                {"继续导入其他文件"}
              </Button>
              {commitResult.latestThreadId ? (
                <Button
                  onClick={() =>
                    void openThread(
                      commitResult.agentId,
                      commitResult.latestThreadId,
                    )
                  }
                  size="sm"
                >
                  <IconMessageShare className="mr-1.5 size-4" />
                  {"打开最新导入的对话"}
                </Button>
              ) : null}
            </div>
          </div>

          {commitResult.imported.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-border/70">
              <div className="divide-y divide-border/60">
                {commitResult.imported.slice(0, 10).map((item) => (
                  <div
                    className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
                    key={item.threadId}
                  >
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium text-foreground">
                        {item.title}
                      </span>
                      <span className="text-muted-foreground text-xs tabular-nums">
                        {`${item.messageCount} 条消息 · ${formatDateZh(item.updatedAt)}`}
                      </span>
                    </div>
                    <Button
                      onClick={() =>
                        void openThread(commitResult.agentId, item.threadId)
                      }
                      size="sm"
                      variant="ghost"
                    >
                      {"打开"}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {commitResult.failed.length > 0 ? (
            <div
              className="break-words rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-destructive text-xs [overflow-wrap:anywhere]"
              data-slot="banner"
              role="alert"
            >
              <p className="font-medium">{"以下对话导入失败："}</p>
              <ul className="mt-1 list-disc pl-4">
                {commitResult.failed.map((fail) => (
                  <li key={`${fail.index}:${fail.title}`}>
                    {`${fail.title}：${fail.reason}`}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : !preview ? (
        /* 状态一：空态拖放上传区 */
        <button
          className={cn(
            "flex w-full cursor-pointer flex-col items-center justify-center gap-4 rounded-xl border-2 border-dashed bg-card/80 px-6 py-12 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-70",
            dragActive
              ? "border-primary bg-primary/5"
              : "border-border/80 hover:border-border",
          )}
          data-testid="chat-history-import-dropzone"
          disabled={previewLoading}
          onClick={() => fileInputRef.current?.click()}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragActive(false);
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (!dragActive) setDragActive(true);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            void handleFileSelected(e.dataTransfer.files?.[0]);
          }}
          type="button"
        >
          <div className="flex size-12 items-center justify-center rounded-xl border border-border/70 bg-muted/60 text-primary">
            {previewLoading ? (
              <IconLoader2 className="size-6 animate-spin" />
            ) : (
              <IconUpload className="size-6" />
            )}
          </div>
          <div className="flex flex-col gap-1">
            <p className="font-semibold text-base text-foreground">
              {previewLoading
                ? "正在解析聊天记录文件…"
                : "拖放聊天记录导出文件到此处，或点击选择文件"}
            </p>
            <p className="text-muted-foreground text-sm">
              {"自动识别导出格式并保留原始时间戳；单次同步导入上限 25 MB，仅导入文本内容。"}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {SUPPORTED_SOURCES.map((label) => (
              <span
                className="inline-flex items-center rounded-lg border border-border/70 bg-muted/50 px-2.5 py-1 text-muted-foreground text-xs"
                key={label}
              >
                {label}
              </span>
            ))}
          </div>
          <span className="inline-flex h-9 items-center justify-center rounded-lg bg-primary px-4 font-medium text-primary-foreground text-sm shadow-xs">
            <IconFileUpload className="mr-1.5 size-4" />
            {previewLoading ? "解析中…" : "选择导出文件"}
          </span>
        </button>
      ) : (
        /* 状态二：解析完成预览与勾选工作台（对齐锁定原型布局） */
        <>
          {/* 1. Top File Summary Card */}
          <section
            className="flex flex-col justify-between gap-4 rounded-xl border border-border/80 bg-card/80 p-5 sm:flex-row sm:items-center"
            data-surface="control"
          >
            <div className="flex min-w-0 items-center gap-4">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-primary">
                {preview.fileName.toLowerCase().endsWith(".zip") ? (
                  <IconFileZip className="size-5" />
                ) : (
                  <IconFileText className="size-5" />
                )}
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="truncate font-semibold text-foreground text-sm tabular-nums">
                    {`${preview.fileName} (${formatByteSize(preview.fileSize)})`}
                  </span>
                  <span className="inline-flex items-center rounded-lg border border-border/70 bg-muted/60 px-2 py-0.5 font-medium text-muted-foreground text-xs">
                    {`已识别格式：${CHAT_HISTORY_FORMAT_LABELS[preview.format]}`}
                  </span>
                </div>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {`共解析 ${preview.totalConversations} 段历史对话，包含 ${preview.totalMessages} 条消息`}
                </span>
              </div>
            </div>
            <Button
              className="shrink-0"
              disabled={previewLoading || committing}
              onClick={() => fileInputRef.current?.click()}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconFileUpload className="mr-1.5 size-4" />
              {"重新选择文件"}
            </Button>
          </section>

          {/* 2. Compact Configuration Row */}
          <section
            className="flex flex-col justify-between gap-4 rounded-xl border border-border/80 bg-card/80 p-4 md:flex-row md:items-center"
            data-surface="control"
          >
            <div className="flex flex-1 flex-wrap items-center gap-4">
              <div className="flex items-center gap-2.5">
                <span className="whitespace-nowrap font-medium text-foreground text-sm">
                  {"导入到机器人"}
                </span>
                <Select
                  onValueChange={(val) => {
                    if (val) setSelectedBotId(val);
                  }}
                  value={selectedBotId}
                >
                  <SelectTrigger className="h-9 min-w-[140px]">
                    <SelectValue placeholder="选择机器人">
                      {selectedBotId ? selectedBotName : "选择机器人"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {bots.map((bot) => (
                      <SelectItem key={bot.id} value={bot.id}>
                        {bot.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="relative w-full min-w-0 flex-none sm:min-w-[200px] sm:max-w-xs sm:flex-1">
                <IconSearch
                  aria-hidden
                  className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground"
                />
                <Input
                  aria-label="搜索对话标题"
                  className="h-9 pl-9"
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索对话标题"
                  type="text"
                  value={searchQuery}
                />
              </div>
            </div>

            <label className="inline-flex shrink-0 cursor-pointer select-none items-center gap-2.5">
              <Switch
                checked={hideDuplicates}
                onCheckedChange={(checked) =>
                  handleHideDuplicatesChange(Boolean(checked))
                }
              />
              <span className="font-medium text-foreground text-sm">
                {"隐藏已导入重复项"}
              </span>
            </label>
          </section>

          {/* 3. Clean Bordered List of Parsed Conversations */}
          <section
            className="overflow-hidden rounded-xl border border-border/80 bg-card/80"
            data-surface="control"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-border/60 border-b px-4 py-2.5 text-xs sm:px-5">
              <span className="text-muted-foreground tabular-nums">
                {hasActiveFilter
                  ? `当前筛选命中 ${filteredConversations.length} 段（可见已选 ${visibleSelectionSummary.count} 段）`
                  : `共 ${preview.conversations.length} 段（已选 ${selectionSummary.count} 段）`}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  data-testid="chat-history-toggle-visible-btn"
                  disabled={
                    filteredConversations.length === 0 ||
                    previewLoading ||
                    committing
                  }
                  onClick={toggleVisibleSelection}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {allVisibleSelected
                    ? hasActiveFilter
                      ? "取消当前筛选"
                      : "取消全选"
                    : hasActiveFilter
                      ? "全选当前筛选"
                      : "全选"}
                </Button>
                {selectionSummary.count > 0 ? (
                  <Button
                    data-testid="chat-history-clear-selection-btn"
                    disabled={previewLoading || committing}
                    onClick={clearAllSelection}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {"清空已选"}
                  </Button>
                ) : null}
              </div>
            </div>
            {filteredConversations.length === 0 ? (
              <div className="px-6 py-10 text-center text-muted-foreground text-sm">
                {"没有符合当前筛选条件的对话。"}
              </div>
            ) : (
              <div className="max-h-[460px] divide-y divide-border/60 overflow-y-auto">
                {filteredConversations.map((conv) => {
                  const checked = selectedIndices.has(conv.index);
                  return (
                    <label
                      className="flex cursor-pointer flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-3.5 transition-colors hover:bg-muted/40 sm:px-5"
                      key={conv.sourceDigest}
                    >
                      <div className="flex min-w-0 flex-[1_1_11rem] items-center gap-3.5">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(val) =>
                            toggleIndex(conv.index, Boolean(val))
                          }
                        />
                        <span
                          className={cn(
                            "truncate font-medium text-sm",
                            conv.isDuplicate
                              ? "text-muted-foreground"
                              : "text-foreground",
                          )}
                        >
                          {conv.title}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-muted-foreground text-xs tabular-nums">
                        <span>{`${conv.messageCount} 条消息`}</span>
                        <span aria-hidden>{"·"}</span>
                        <span>
                          {formatDateZh(conv.updatedAt ?? conv.createdAt)}
                        </span>
                        {conv.isDuplicate ? (
                          <span className="ml-1 inline-flex items-center rounded-lg bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 text-xs dark:text-amber-300">
                            {"已存在"}
                          </span>
                        ) : null}
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </section>

          {/* 4. Bottom Action Bar */}
          <footer className="flex flex-col justify-end gap-4 pt-1 sm:flex-row sm:items-center">
            <span
              className="text-muted-foreground text-xs tabular-nums sm:mr-auto"
              data-testid="chat-history-selection-summary"
            >
              {hiddenSelectedCount > 0
                ? `已选 ${selectionSummary.count} 段对话（${selectionSummary.messages} 条消息；当前可见 ${visibleSelectionSummary.count} 段，另有 ${hiddenSelectedCount} 段被筛选隐藏）`
                : `已选 ${selectionSummary.count} 段对话（${selectionSummary.messages} 条消息）`}
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                disabled={previewLoading || committing}
                onClick={resetWorkbench}
                type="button"
                variant="ghost"
              >
                {"取消"}
              </Button>
              <Button
                disabled={
                  previewLoading ||
                  committing ||
                  selectionSummary.count === 0 ||
                  !selectedBotId
                }
                onClick={() => void handleCommit()}
                type="button"
              >
                {committing ? (
                  <>
                    <IconLoader2 className="mr-1.5 size-4 animate-spin" />
                    {"正在导入…"}
                  </>
                ) : (
                  "导入选中的对话"
                )}
              </Button>
            </div>
          </footer>
        </>
      )}
    </div>
  );
}
