import {
  IconArrowBackUp,
  IconBook,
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
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  MEMORY_KIND_LABELS,
  MEMORY_KINDS,
  type MemoryKind,
  type MemoryNoteView,
} from "../../../../../shared/memory-notes";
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
  matches,
  MemoryBots,
  type NoteForm,
  type NotePreset,
  NoteDialog,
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
import { ContentEnter } from "@/components/ui/motion-primitives";
import { useSegmentedKeys } from "@/components/ui/segmented";
import { Separator } from "@/components/ui/separator";
import { ErrorCard, Toolbar } from "@/components/ui/skyglass";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  memoryNoteKeys,
  memoryNotesQueryOptions,
  memoryTidyLastQueryOptions,
} from "@/lib/memory-notes";

export const Route = createFileRoute("/_authed/settings/memory")({
  // ?undoTidy=<batchId>：机器人整理完记忆在聊天里给的撤销链接（shared/memory-notes.ts tidyUndoHref）。
  validateSearch: (search: Record<string, unknown>): { undoTidy?: string } =>
    typeof search.undoTidy === "string" && search.undoTidy
      ? { undoTidy: search.undoTidy }
      : {},
  component: MemoryPage,
});

/**
 * 设置 → 记忆（DESIGN.md §50）：机器人替你记住的笔记。你的所有机器人共用；可以按机器人关掉。
 * 管理员还可直接录入与维护「公共知识库（🌐）」，供全员及所有机器人共享。
 */
function MemoryPage() {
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
  const filterKeys = useSegmentedKeys<MemoryKind | "all">({
    value: filter,
    values: kindOptions,
    onChange: setFilter,
  });

  /*
   * 整理记忆（审计 12-settings 必修 1 / 可选 7）：收进「更多」菜单，不和「添加」并排；点了先预览、确认，整理后可撤销。
   * 菜单打开时才查一次「最近一次还能撤销的整理」（机器人在聊天里整理的也能在这里撤销）。
   */
  const [moreOpen, setMoreOpen] = useState(false);
  const lastTidy = useQuery(memoryTidyLastQueryOptions());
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
          <div className="flex flex-wrap gap-2">
            {isAdmin ? (
              <Button
                data-testid="memory-add-shared-knowledge-btn"
                onClick={() =>
                  openNoteDialog(null, {
                    kind: "note",
                    subject: "[知识库] ",
                    context: "公共知识库 · 管理员统一配置",
                    shared: true,
                  })
                }
                size="sm"
                variant="outline"
              >
                <IconWorld />
                {"录入公共知识库"}
              </Button>
            ) : null}
            <Button
              data-setting-item="memory.knowledge-base"
              data-testid="memory-add-knowledge-btn"
              onClick={() =>
                openNoteDialog(null, {
                  kind: "note",
                  subject: "[知识库] ",
                  context: "个人知识库 · 手动录入",
                  shared: false,
                })
              }
              size="sm"
              variant="outline"
            >
              <IconBook />
              {"录入个人知识库"}
            </Button>
            <Button
              data-testid="memory-add-note-btn"
              onClick={() => openNoteDialog(null, null)}
              size="sm"
            >
              <IconPlus />
              {"添加"}
            </Button>
            <DropdownMenu onOpenChange={setMoreOpen} open={moreOpen}>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label={"更多记忆操作"}
                    data-testid="memory-more-btn"
                    size="sm"
                    variant="outline"
                  >
                    <IconDots />
                    {"更多"}
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="memory-dream-btn"
                  disabled={tidyAction.state === "pending"}
                  onClick={() => void tidyAction.run()}
                >
                  <IconSparkles />
                  {"整理记忆…"}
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
                      {"撤销上次整理"}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
        description="机器人记住的关于你的事：你的情况、偏好、身边的人、常去的地方、在做的事、每天的日志与知识库条目（📚 个人知识库 / 🌐 公共知识库）。所有机器人共用这份记忆；管理员配置的公共知识库对全员共享。"
        title="记忆"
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
                {"重试"}
              </Button>
            }
            description={list.error.message}
            title="记忆暂时无法读取"
          />
        ) : (
          <>
            <Toolbar className="mem-toolbar">
              <div
                aria-label={"按种类筛选"}
                className="sg-segmented mem-seg"
                {...filterKeys.groupProps}
                ref={filterKeys.groupRef}
                role="radiogroup"
              >
                {kindOptions.map((kind) => {
                  const count =
                    kind === "all" ? notes.length : (counts.get(kind) ?? 0);
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
                    <button
                      aria-checked={filter === kind}
                      className="sg-segmented-item"
                      key={kind}
                      onClick={() => setFilter(kind)}
                      role="radio"
                      tabIndex={filterKeys.itemTabIndex(kind)}
                      type="button"
                    >
                      <T>
                        {kind === "all" ? "全部" : MEMORY_KIND_LABELS[kind]}
                      </T>
                      <span className="mem-count">
                        <T>{count}</T>
                      </span>
                    </button>
                  );
                })}
              </div>
              <SearchBox onChange={setQuery} value={query} />
            </Toolbar>
            {query.trim() && shown.length ? (
              <div className="mem-bulk">
                <span>{`找到 ${shown.length} 条和「${query.trim()}」有关的记忆`}</span>
                <Button
                  onClick={async () => {
                    if (await confirmBulkDelete(shown.length, query.trim()))
                      deleteWithUndo(shown, refresh);
                  }}
                  size="sm"
                  variant="outline"
                >
                  {"全部删除…"}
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
                      title={`${MEMORY_KIND_LABELS[group.kind]} · ${group.notes.length}`}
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
                          {`显示其余 ${group.notes.length - visible.length} 条`}
                        </Button>
                      ) : null}
                    </PageSection>
                  );
                })}
              </ContentEnter>
            ) : (
              <PageEmpty>
                {notes.length
                  ? "没有符合条件的记忆。"
                  : "还没有记忆。和机器人聊天时，它会安静地记下值得记住的事；你也可以说「记住…」，或点右上角「添加」。"}
              </PageEmpty>
            )}
            <PageSection
              description="合并重复笔记并去掉冗余条目；整理后 7 天内支持整批撤销。"
              title="整理与恢复"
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
                          {"撤销上次整理"}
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
                          ? "整理中…"
                          : "整理记忆…"}
                      </Button>
                    </div>
                  }
                  description="按主题扫描重复或可合并的记忆，确认后再执行合并，不会静默覆盖。"
                  icon={IconSparkles}
                  kind="control"
                  settingItem="memory.memory-dream"
                  title="整理记忆"
                />
              </PageRows>
            </PageSection>
            <PageSection
              description="关掉的机器人不读也不写共用记忆。"
              settingItem="memory.memory-bots"
              title="哪些机器人用记忆"
            >
              <MemoryBots disabled={disabledBots} />
            </PageSection>
          </>
        )}
      </PageShell>
    </>
  );
}
