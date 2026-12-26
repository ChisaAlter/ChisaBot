import {
  IconArrowBackUp,
  IconBook,
  IconClock,
  IconDots,
  IconPlus,
  IconSparkles,
  IconWorld,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  confirmBulkDelete,
  confirmNoteDelete,
  deleteWithUndo,
  initialNoteForm,
  MemoryBots,
  matches,
  memoryKindLabel,
  NoteDialog,
  type NoteForm,
  type NotePreset,
  NoteRow,
  pendingMemoryDeletes,
  SearchBox,
  visibleNotes,
} from "@/components/memory/memory-notes";
import {
  runMemoryTidy,
  undoTidy,
  undoTidyFromLink,
} from "@/components/memory/memory-tidy";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button, T } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { ContentEnter } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard, Toolbar } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { objectConnectionKey } from "@/lib/connection-key";
import { useT } from "@/lib/i18n";
import { agoText } from "@/lib/im";
import {
  memoryNoteKeys,
  memoryNotesQueryOptions,
  memoryReviewQueryOptions,
  memoryTidyLastQueryOptions,
  setMemoryNoteEssential,
  setMemoryReviewConfig,
  undoMemoryReview,
} from "@/lib/memory-notes";
import { pageHeadKey } from "@/lib/page-title";
import {
  MEMORY_KINDS,
  type MemoryKind,
  type MemoryNoteView,
  type MemoryReviewConfig,
} from "../../../../../shared/memory-notes";

export const Route = createFileRoute("/_authed/settings/memory")({
  head: () => pageHeadKey("settings.page.memory.title"),
  // ?undoTidy=<batchId>：机器人整理完记忆在聊天里给的撤销链接（shared/memory-notes.ts tidyUndoHref）。
  validateSearch: (
    search: Record<string, unknown>,
  ): { undoTidy?: string; undoReview?: string } => ({
    ...(typeof search.undoTidy === "string" && search.undoTidy
      ? { undoTidy: search.undoTidy }
      : {}),
    ...(typeof search.undoReview === "string" && search.undoReview
      ? { undoReview: search.undoReview }
      : {}),
  }),
  component: MemoryPage,
});

/**
 * 设置 → 记忆（DESIGN.md §50）：机器人替你记住的笔记。你的所有机器人共用；可以按机器人关掉。
 * 管理员还可直接录入与维护「公共知识库（🌐）」，供全员及所有机器人共享。
 */
function MemoryPage() {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: user } = useQuery(currentUserQueryOptions());
  const isAdmin = user?.role === "admin";
  const list = useQuery(memoryNotesQueryOptions());
  const bots = useQuery(agentListQueryOptions());
  const [filter, setFilter] = useState<MemoryKind | "all">("all");
  const [query, setQuery] = useState("");
  const hidden = useSyncExternalStore(
    pendingMemoryDeletes.subscribe,
    pendingMemoryDeletes.snapshot,
    pendingMemoryDeletes.snapshot,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<MemoryKind>>(new Set());
  const [dialog, setDialog] = useState<{
    open: boolean;
    note: MemoryNoteView | null;
    preset: NotePreset | null;
    initial: NoteForm;
    form: NoteForm;
  }>(() => {
    const empty = initialNoteForm(null, null);
    return {
      open: false,
      note: null,
      preset: null,
      initial: empty,
      form: empty,
    };
  });

  function openNoteDialog(
    note: MemoryNoteView | null,
    preset: NotePreset | null = null,
  ) {
    const nextInitial = initialNoteForm(note, preset);
    setDialog({
      open: true,
      note,
      preset,
      initial: nextInitial,
      form: nextInitial,
    });
  }
  const botName = useMemo(
    () => new Map((bots.data ?? []).map((bot) => [bot.id, bot.name])),
    [bots.data],
  );
  const notes = useMemo(
    () => (list.data?.notes ?? []).filter((note) => !hidden.has(note.id)),
    [list.data?.notes, hidden],
  );
  const counts = useMemo(() => {
    const out = new Map<MemoryKind, number>();
    for (const note of notes) out.set(note.kind, (out.get(note.kind) ?? 0) + 1);
    return out;
  }, [notes]);
  const shown = useMemo(
    () =>
      notes.filter(
        (note) =>
          (filter === "all" || note.kind === filter) && matches(note, query),
      ),
    [notes, filter, query],
  );
  const disabledBots = useMemo(
    () =>
      new Set(
        (list.data?.bots ?? [])
          .filter((bot) => !bot.enabled)
          .map((bot) => bot.agentId),
      ),
    [list.data],
  );
  const refresh = useMemo(
    () => () => queryClient.invalidateQueries({ queryKey: memoryNoteKeys.all }),
    [queryClient],
  );
  const groups = useMemo(() => {
    const byKind = new Map<MemoryKind, typeof shown>();
    for (const note of shown) {
      const listForKind = byKind.get(note.kind);
      if (listForKind) listForKind.push(note);
      else byKind.set(note.kind, [note]);
    }
    return MEMORY_KINDS.filter(
      (kind) => (filter === "all" || kind === filter) && byKind.has(kind),
    ).map((kind) => ({ kind, notes: byKind.get(kind) ?? [] }));
  }, [filter, shown]);
  /*
   * 筛选条是 radiogroup（2026-10-20）：渲染出来的只有「有记录的种类」，方向键要按**渲染顺序**走，
   * 所以先把可见项算出来，钩子和 map 用同一份，不然焦点会落到不存在的项上。
   */
  const kindOptions = useMemo(
    () =>
      (["all", ...MEMORY_KINDS] as const).filter(
        (kind) => kind === "all" || (counts.get(kind) ?? 0) > 0,
      ),
    [counts],
  );

  /*
   * 整理记忆（审计 12-settings 必修 1 / 可选 7）：收进「更多」菜单，不和「添加」并排；点了先预览、确认，整理后可撤销。
   * 菜单打开时才查一次「最近一次还能撤销的整理」（机器人在聊天里整理的也能在这里撤销）。
   */
  const [moreOpen, setMoreOpen] = useState(false);
  const lastTidy = useQuery(memoryTidyLastQueryOptions({ enabled: moreOpen }));
  // 从聊天里的撤销链接进来：先问一句再撤销，然后把 ?undoTidy 去掉（刷新页面不会再问）。
  const { undoTidy: undoLink } = useSearch({ strict: false }) as {
    undoTidy?: string;
  };
  const navigate = useNavigate({ from: "/settings/memory" });
  const handledLink = useRef<string | null>(null);
  useExternalConnection(
    undoLink && handledLink.current !== undoLink
      ? `${undoLink}\0${objectConnectionKey(navigate)}\0${objectConnectionKey(refresh)}`
      : false,
    () => {
      if (!undoLink || handledLink.current === undoLink) return;
      handledLink.current = undoLink;
      void navigate({ search: {}, replace: true });
      void undoTidyFromLink(undoLink, refresh);
    },
  );
  const tidyAction = useAsyncAction(
    async () => {
      await runMemoryTidy({
        refresh,
        botName: (id) => botName.get(id) ?? null,
      });
    },
    { errorToast: (err) => err.message },
  );
  const review = useQuery(memoryReviewQueryOptions());
  const [reviewSaving, setReviewSaving] = useState(false);
  const updateReviewConfig = async (patch: Partial<MemoryReviewConfig>) => {
    setReviewSaving(true);
    try {
      await setMemoryReviewConfig(patch);
      await queryClient.invalidateQueries({ queryKey: memoryNoteKeys.review });
      toast.success(t("memoryPage.reviewSaved"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("memoryPage.saveFailed"));
    } finally {
      setReviewSaving(false);
    }
  };
  const undoReviewAction = useAsyncAction(
    async (batchId: string) => {
      const result = await undoMemoryReview(batchId);
      await refresh().catch(() => undefined);
      await queryClient.invalidateQueries({ queryKey: memoryNoteKeys.review });
      if (!result.restored && !result.skipped) {
        toast.info(t("memoryPage.reviewUndoEmpty"));
      } else if (result.skipped) {
        toast.success(
          t("memoryPage.reviewUndoPartial", {
            restored: result.restored,
            skipped: result.skipped,
          }),
        );
      } else {
        toast.success(
          t("memoryPage.reviewUndoRestored", { restored: result.restored }),
        );
      }
    },
    { errorToast: (err) => err.message },
  );
  const { undoReview: undoReviewLink } = useSearch({ strict: false }) as {
    undoReview?: string;
  };
  const handledReviewLink = useRef<string | null>(null);
  useExternalConnection(
    undoReviewLink && handledReviewLink.current !== undoReviewLink
      ? `${undoReviewLink}\0${objectConnectionKey(navigate)}\0${objectConnectionKey(refresh)}`
      : false,
    () => {
      if (!undoReviewLink || handledReviewLink.current === undoReviewLink)
        return;
      handledReviewLink.current = undoReviewLink;
      void navigate({ search: {}, replace: true });
      void undoReviewAction.run(undoReviewLink);
    },
  );

  return (
    <>
      <NoteDialog
        form={dialog.form}
        initial={dialog.initial}
        isAdmin={isAdmin}
        note={dialog.note}
        onFormChange={(form) => setDialog((current) => ({ ...current, form }))}
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        open={dialog.open}
        preset={dialog.preset}
      />
      <PageShell
        action={
          <div
            className="flex flex-wrap gap-2"
            data-setting-item="memory.knowledge-base"
          >
            <Button
              data-testid="memory-add-note-btn"
              onClick={() => openNoteDialog(null, null)}
              size="sm"
            >
              <IconPlus />
              {t("memoryPage.add")}
            </Button>
            <DropdownMenu onOpenChange={setMoreOpen} open={moreOpen}>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label={t("memoryPage.moreAria")}
                    data-testid="memory-more-btn"
                    size="sm"
                    variant="outline"
                  >
                    <IconDots />
                    {t("memoryPage.more")}
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="memory-add-knowledge-btn"
                  onClick={() =>
                    openNoteDialog(null, {
                      kind: "note",
                      subject: "[知识库] ",
                      context: t("memoryPage.personalKnowledgeContext"),
                      shared: false,
                    })
                  }
                >
                  <IconBook />
                  {t("memoryPage.addPersonalKnowledge")}
                </DropdownMenuItem>
                {isAdmin ? (
                  <DropdownMenuItem
                    data-testid="memory-add-shared-knowledge-btn"
                    onClick={() =>
                      openNoteDialog(null, {
                        kind: "note",
                        subject: "[知识库] ",
                        context: t("memoryPage.sharedKnowledgeContext"),
                        shared: true,
                      })
                    }
                  >
                    <IconWorld />
                    {t("memoryPage.addSharedKnowledge")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="memory-dream-btn"
                  disabled={tidyAction.state === "pending"}
                  onClick={() => void tidyAction.run()}
                >
                  <IconSparkles />
                  {t("memoryPage.tidy")}
                </DropdownMenuItem>
                {lastTidy.data ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-testid="memory-dream-undo-btn"
                      onClick={() => {
                        const batchId = lastTidy.data?.batchId;
                        if (batchId) void undoTidy(batchId, refresh);
                      }}
                    >
                      <IconArrowBackUp />
                      {t("memoryPage.undoTidy")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
        description={t("memoryPage.description")}
        title={t("memoryPage.title")}
      >
        {list.isPending ? (
          <PageSkeleton rows={4} />
        ) : list.isError ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void list.refetch()}
                size="sm"
                variant="outline"
              >
                {t("common.retry")}
              </Button>
            }
            description={list.error.message}
            title={t("memoryPage.loadFailedTitle")}
          />
        ) : (
          <>
            <Toolbar className="mem-toolbar">
              <GlassTabs<MemoryKind | "all">
                ariaLabel={t("memoryPage.filterAria")}
                className="mem-seg"
                items={kindOptions.map((kind) => {
                  const count =
                    kind === "all" ? notes.length : (counts.get(kind) ?? 0);
                  return {
                    value: kind,
                    label: (
                      <>
                        <T>
                          {kind === "all" ? t("memoryPage.all") : memoryKindLabel(kind)}
                        </T>
                        <span className="mem-count">
                          <T>{count}</T>
                        </span>
                      </>
                    ),
                  };
                })}
                onValueChange={setFilter}
                role="radiogroup"
                size="default"
                value={filter}
              />
              <SearchBox onChange={setQuery} value={query} />
            </Toolbar>
            {query.trim() && shown.length ? (
              <div className="mem-bulk">
                <span>{t("memoryPage.searchSummary", { count: shown.length, query: query.trim() })}</span>
                <Button
                  onClick={async () => {
                    if (await confirmBulkDelete(shown.length, query.trim()))
                      deleteWithUndo(shown, refresh);
                  }}
                  size="sm"
                  variant="outline"
                >
                  {t("memoryPage.deleteAll")}
                </Button>
              </div>
            ) : null}
            {groups.length ? (
              <ContentEnter key={filter}>
                {groups.map((group) => {
                  const visible = visibleNotes(
                    group.notes,
                    expanded.has(group.kind) || query.trim() !== "",
                  );
                  return (
                    <PageSection
                      key={group.kind}
                      title={`${memoryKindLabel(group.kind)} · ${group.notes.length}`}
                    >
                      <PageRows>
                        {visible.map((note, index) => (
                          <div key={note.id}>
                            {index > 0 ? <Separator /> : null}
                            <NoteRow
                              botName={
                                note.agentId
                                  ? (botName.get(note.agentId) ?? null)
                                  : null
                              }
                              isAdmin={isAdmin}
                              note={note}
                              onDelete={async () => {
                                if (await confirmNoteDelete(note))
                                  deleteWithUndo([note], refresh);
                              }}
                              onEdit={() => openNoteDialog(note, null)}
                              onToggleEssential={async (essential) => {
                                try {
                                  await setMemoryNoteEssential(note.id, essential);
                                  await refresh();
                                } catch {
                                  toast.error(t("memoryNotes.pinFailed"));
                                }
                              }}
                            />
                          </div>
                        ))}
                      </PageRows>
                      {visible.length < group.notes.length ? (
                        <Button
                          className="mt-2"
                          data-testid={`memory-show-more-${group.kind}`}
                          onClick={() =>
                            setExpanded((current) =>
                              new Set(current).add(group.kind),
                            )
                          }
                          size="sm"
                          variant="ghost"
                        >
                          {t("memoryPage.showMore", { count: group.notes.length - visible.length })}
                        </Button>
                      ) : null}
                    </PageSection>
                  );
                })}
              </ContentEnter>
            ) : (
              <PageEmpty>
                {notes.length
                  ? t("memoryPage.emptyFiltered")
                  : t("memoryPage.empty")}
              </PageEmpty>
            )}
            <PageSection
              description={t("memoryPage.tidySectionDesc")}
              title={t("memoryPage.tidySectionTitle")}
            >
              <PageRows>
                <SettingsRow
                  actions={
                    <div className="flex flex-wrap gap-2">
                      {lastTidy.data ? (
                        <Button
                          onClick={() => {
                            const batchId = lastTidy.data?.batchId;
                            if (batchId) void undoTidy(batchId, refresh);
                          }}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <IconArrowBackUp className="size-3.5" />
                          {t("memoryPage.undoTidy")}
                        </Button>
                      ) : null}
                      <Button
                        disabled={tidyAction.state === "pending"}
                        onClick={() => void tidyAction.run()}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <IconSparkles className="size-3.5" />
                        {tidyAction.state === "pending"
                          ? t("memoryPage.tidying")
                          : t("memoryPage.tidy")}
                      </Button>
                    </div>
                  }
                  description={t("memoryPage.tidyRowDesc")}
                  icon={IconSparkles}
                  kind="control"
                  settingItem="memory.memory-dream"
                  title={t("memoryPage.tidyRowTitle")}
                />
              </PageRows>
            </PageSection>
            <PageSection
              description={t("memoryPage.reviewSectionDesc")}
              settingItem="memory.memory-review"
              title={t("memoryPage.reviewSectionTitle")}
            >
              <PageRows>
                <SettingsRow
                  actions={
                    <Switch
                      checked={review.data?.config.enabled ?? false}
                      data-testid="memory-review-enabled"
                      disabled={review.isPending || reviewSaving}
                      onCheckedChange={(checked) =>
                        void updateReviewConfig({ enabled: checked })
                      }
                    />
                  }
                  description={t("memoryPage.reviewEnabledDesc")}
                  icon={IconSparkles}
                  kind="control"
                  settingItem="memory.memory-review-enabled"
                  title={t("memoryPage.reviewEnabledTitle")}
                />
                <SettingsRow
                  actions={
                    <Select
                      onValueChange={(value) => {
                        if (value !== null)
                          void updateReviewConfig({
                            idleMinutes: Number(value),
                          });
                      }}
                      value={String(review.data?.config.idleMinutes ?? 30)}
                    >
                      <SelectTrigger
                        className="w-[150px]"
                        data-testid="memory-review-idle-minutes"
                        disabled={review.isPending || reviewSaving}
                      >
                        <SelectValue>
                          {t("memoryPage.minutes", { count: review.data?.config.idleMinutes ?? 30 })}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from(
                          new Set([
                            5,
                            15,
                            30,
                            60,
                            120,
                            240,
                            720,
                            1440,
                            review.data?.config.idleMinutes ?? 30,
                          ]),
                        )
                          .sort((a, b) => a - b)
                          .map((minutes) => (
                            <SelectItem key={minutes} value={String(minutes)}>
                              {minutes >= 60
                                ? t("memoryPage.hours", { count: minutes / 60 })
                                : t("memoryPage.minutes", { count: minutes })}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  }
                  description={t("memoryPage.reviewIdleDesc")}
                  icon={IconClock}
                  kind="control"
                  settingItem="memory.memory-review-idle"
                  title={t("memoryPage.reviewIdleTitle")}
                />
                {review.data?.last ? (
                  <SettingsRow
                    actions={
                      <Button
                        data-testid="memory-review-undo-btn"
                        disabled={undoReviewAction.state === "pending"}
                        onClick={() => {
                          const batchId = review.data?.last?.batchId;
                          if (batchId) void undoReviewAction.run(batchId);
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <IconArrowBackUp className="size-3.5" />
                        {t("memoryPage.reviewUndo")}
                      </Button>
                    }
                    description={`${review.data.last.summary} · ${agoText(review.data.last.createdAt)}`}
                    icon={IconArrowBackUp}
                    kind="control"
                    settingItem="memory.memory-review-undo"
                    title={t("memoryPage.reviewLastTitle")}
                  />
                ) : null}
              </PageRows>
            </PageSection>
            <PageSection
              description={t("memoryPage.botsSectionDesc")}
              settingItem="memory.memory-bots"
              title={t("memoryPage.botsSectionTitle")}
            >
              <MemoryBots disabled={disabledBots} />
            </PageSection>
          </>
        )}
      </PageShell>
    </>
  );
}
