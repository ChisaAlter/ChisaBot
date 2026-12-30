import {
  IconCheck,
  IconDots,
  IconDownload,
  IconMessageCircle,
  IconPencil,
  IconPlus,
  IconSparkles,
  IconTrash,
  IconUsers,
  IconWand,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { SearchBox } from "@/components/memory/memory-notes";
import { StatusPill } from "@/components/settings/settings-primitives";
import { SkillVersionsPanel } from "@/components/skills/skill-versions-panel";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { Separator } from "@/components/ui/separator";
import { ErrorCard, Toolbar } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useGuardedOpenChange } from "@/components/ui/unsaved-guard";
import { useExternalConnection } from "@/hooks";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { sendPromptToChat } from "@/lib/chat/quote-event";
import {
  type ChisaSkill,
  chisaSkillHubQueryOptions,
  chisaSkillKeys,
  chisaSkillsQueryOptions,
  deleteChisaSkill,
  importChisaSkill,
  saveChisaSkill,
} from "@/lib/chisa-skills";
import { objectConnectionKey } from "@/lib/connection-key";
import { pageHead } from "@/lib/page-title";
import { pluginKeys } from "@/lib/plugins/queries";
import { sharingKeys } from "@/lib/sharing";
import {
  normalizeSlugInput,
  SKILL_SLUG,
  slugFromTitle,
} from "@/lib/skill-slug";
import { formDirty } from "@/lib/unsaved";

type SkillsSearch = {
  new?: boolean;
  edit?: string;
};

function validateSkillsSearch(search: Record<string, unknown>): SkillsSearch {
  const out: SkillsSearch = {};
  if (typeof search.new === "boolean") out.new = search.new;
  if (typeof search.edit === "string" && search.edit.trim()) {
    out.edit = search.edit.trim();
  }
  return out;
}

export const Route = createFileRoute("/_authed/settings/skills")({
  head: () => pageHead("技能"),
  validateSearch: validateSkillsSearch,
  component: SkillsPage,
});

const SLUG = SKILL_SLUG;

/**
 * 设置 → 技能（DESIGN.md §51）：你存下来的「某类事怎么做」。所有机器人按需加载；聊天框里输入 /名字 也能直接用。
 */
function SkillsPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as SkillsSearch;
  const list = useQuery(chisaSkillsQueryOptions());
  const hub = useQuery(chisaSkillHubQueryOptions());
  const isAdmin = useQuery(currentUserQueryOptions()).data?.role === "admin";
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{
    open: boolean;
    skill: ChisaSkill | null;
  }>({ open: false, skill: null });
  const [importOpen, setImportOpen] = useState(false);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const handledSearch = useRef<string | null>(null);
  useExternalConnection(
    search.edit && list.data
      ? `edit:${search.edit}:${objectConnectionKey(list.data)}:${objectConnectionKey(navigate)}`
      : search.new
        ? `new:${objectConnectionKey(navigate)}`
        : false,
    () => {
      if (search.edit && list.data) {
        const key = `edit:${search.edit}`;
        if (handledSearch.current === key) return;
        const found = list.data.find((item) => item.slug === search.edit);
        if (found) {
          handledSearch.current = key;
          setDialog({ open: true, skill: found });
          void navigate({ to: "/settings/skills", search: {}, replace: true });
        }
        return;
      }
      if (search.new && handledSearch.current !== "new") {
        handledSearch.current = "new";
        setDialog({ open: true, skill: null });
        void navigate({ to: "/settings/skills", search: {}, replace: true });
      }
    },
  );
  const q = query.trim().toLocaleLowerCase();
  const skills = (list.data ?? []).filter(
    (skill) =>
      skill.slug !== hidden &&
      (!q ||
        [skill.slug, skill.title, skill.summary, skill.instructions].some(
          (part) => part.toLocaleLowerCase().includes(q),
        )),
  );
  const mine = skills.filter((skill) => skill.mine);
  const shared = skills.filter((skill) => !skill.mine);
  const installedSlugs = new Set((list.data ?? []).map((s) => s.slug));
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: chisaSkillKeys.all }),
      queryClient.invalidateQueries({ queryKey: chisaSkillKeys.hub }),
      queryClient.invalidateQueries({ queryKey: pluginKeys.all }),
    ]);
  };
  const openSkillInChat = (skill: { slug: string; title: string }) => {
    sendPromptToChat(
      navigate,
      `/${skill.slug} 请按「${skill.title}」技能帮我执行`,
    );
  };
  async function installFromHub(
    hubSlug: string,
    title?: string,
    asShared = false,
  ) {
    setInstallingSlug(hubSlug);
    try {
      const res = await importChisaSkill({
        hubSlug,
        ...(asShared ? { shared: true } : {}),
      });
      await refresh();
      const skipped = res.skippedCount ?? 0;
      if (res.installedCount === 0 && skipped > 0) {
        toast.error(
          "没有安装：同名技能已被他人或共享技能占用，请先在列表里处理。",
        );
      } else {
        toast.success(
          hubSlug === "all"
            ? `已一键安装 ${res.installedCount} 个${asShared ? "全局共享" : "精选"}技能${skipped ? `，另有 ${skipped} 个因重名未处理` : ""}`
            : `已安装${asShared ? "全局共享" : ""}技能「${title ?? hubSlug}」`,
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "安装失败");
    } finally {
      setInstallingSlug(null);
    }
  }
  async function remove(skill: ChisaSkill) {
    const ok = await confirmDialog({
      title: `删除技能「${skill.title}」？`,
      description: "机器人以后不会再按它做事。删除后 8 秒内可以撤销。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    setHidden(skill.slug);
    try {
      await deleteChisaSkill(skill.slug);
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
      return;
    } finally {
      setHidden(null);
    }
    toast.undo(`已删除技能「${skill.title}」`, async () => {
      try {
        await saveChisaSkill(skill.slug, {
          title: skill.title,
          summary: skill.summary,
          instructions: skill.instructions,
          requiresTools: skill.requiresTools,
          create: true,
          shared: !skill.mine,
        });
        await refresh();
      } catch {
        toast.error("恢复失败");
      }
    });
  }
  const renderSkillRow = (skill: ChisaSkill) => (
    <Item size="sm">
      <ItemMedia variant="icon">
        {skill.mine ? (
          <IconSparkles className="size-4" />
        ) : (
          <IconUsers className="size-4" />
        )}
      </ItemMedia>
      <ItemContent>
        <button
          className="block w-full rounded-sm text-left outline-none"
          onClick={() => setDialog({ open: true, skill })}
          type="button"
        >
          <ItemTitle className="flex flex-wrap items-center gap-2">
            <span>{skill.title}</span>
            <StatusPill tone="neutral">{`/${skill.slug}`}</StatusPill>
            {skill.mine ? null : (
              <StatusPill tone="accent">
                {isAdmin ? "全局共享 · 管理员可改" : "共享 · 只读"}
              </StatusPill>
            )}
            {skill.requiresTools?.length ? (
              <StatusPill tone="neutral">
                {`依赖 ${skill.requiresTools.length} 个工具`}
              </StatusPill>
            ) : null}
            {skill.fileCount ? (
              <StatusPill tone="neutral">
                {`${skill.fileCount} 个附属文件`}
              </StatusPill>
            ) : null}
          </ItemTitle>
          {skill.summary ? (
            <ItemDescription className="line-clamp-2">
              {skill.summary}
            </ItemDescription>
          ) : null}
        </button>
      </ItemContent>
      <ItemActions className="shrink-0">
        <Button
          data-testid={`skill-use-${skill.slug}`}
          onClick={() => openSkillInChat(skill)}
          size="sm"
          title={`去对话里调用 /${skill.slug}`}
          type="button"
          variant="ghost"
        >
          <IconMessageCircle className="size-3.5" />
          {"去对话使用"}
        </Button>
        {skill.mine || isAdmin ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label={`「${skill.title}」的更多操作`}
                  size="icon-sm"
                  title={"更多操作"}
                  type="button"
                  variant="ghost"
                />
              }
            >
              <IconDots className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="glass-pop w-[180px] p-1.5"
            >
              <DropdownMenuItem
                className="glass-mi"
                onClick={() => setDialog({ open: true, skill })}
              >
                <IconPencil className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">{"编辑…"}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator className="glass-sep" />
              <DropdownMenuItem
                className="glass-mi is-danger"
                onClick={() => void remove(skill)}
              >
                <IconTrash className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">{"删除…"}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </ItemActions>
    </Item>
  );

  const hubSection = hub.data?.length ? (
    <PageSection
      action={
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin ? (
            <Button
              data-testid="skill-hub-install-all-shared-btn"
              disabled={installingSlug === "all"}
              onClick={() => void installFromHub("all", undefined, true)}
              size="sm"
              variant="outline"
            >
              <IconUsers className="size-3.5" />
              {installingSlug === "all" ? "安装中…" : "为全员安装"}
            </Button>
          ) : null}
          <Button
            data-testid="skill-hub-install-all-btn"
            disabled={installingSlug === "all"}
            onClick={() => void installFromHub("all", undefined, false)}
            size="sm"
            variant="outline"
          >
            <IconSparkles className="size-3.5" />
            {installingSlug === "all" ? "安装中…" : "全部安装"}
          </Button>
        </div>
      }
      settingItem="skills.curated-hub"
      title={`精选技能 · ${hub.data.length}`}
    >
      <PageRows data-testid="skill-hub-card">
        {hub.data.map((item, index) => {
          const isInstalled = installedSlugs.has(item.slug) || item.installed;
          const existing = (list.data ?? []).find((s) => s.slug === item.slug);
          return (
            <div key={item.slug}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconSparkles className="size-4" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle className="flex flex-wrap items-center gap-2">
                    <span>{item.title}</span>
                    <StatusPill tone="neutral">{`/${item.slug}`}</StatusPill>
                    <StatusPill tone="neutral">{item.category}</StatusPill>
                  </ItemTitle>
                  <ItemDescription className="line-clamp-2">
                    {item.summary}
                  </ItemDescription>
                </ItemContent>
                <ItemActions className="shrink-0">
                  {isInstalled ? (
                    <>
                      <Button
                        data-testid={`skill-hub-use-${item.slug}`}
                        onClick={() => openSkillInChat(item)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <IconMessageCircle className="size-3.5" />
                        {"去对话使用"}
                      </Button>
                      <Button
                        data-testid={`skill-hub-installed-${item.slug}`}
                        onClick={() =>
                          existing && setDialog({ open: true, skill: existing })
                        }
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <IconCheck className="mr-1 size-3.5 text-emerald-500" />
                        {"已安装 · 查看"}
                      </Button>
                    </>
                  ) : (
                    <Button
                      data-testid={`skill-hub-install-${item.slug}`}
                      disabled={installingSlug === item.slug}
                      onClick={() => void installFromHub(item.slug, item.title)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {installingSlug === item.slug ? "安装中…" : "一键安装"}
                    </Button>
                  )}
                </ItemActions>
              </Item>
            </div>
          );
        })}
      </PageRows>
    </PageSection>
  ) : null;

  return (
    <>
      <SkillDialog
        isAdmin={isAdmin}
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        open={dialog.open}
        skill={dialog.skill}
      />
      <SkillImportDialog
        isAdmin={isAdmin}
        onImported={refresh}
        onOpenChange={setImportOpen}
        open={importOpen}
      />
      <PageShell
        action={
          /* 技能管理并入这里（DESIGN.md §57 导航收敛）：管理员从这里进入部署共享技能。 */
          <div className="flex flex-wrap gap-2">
            {isAdmin ? (
              <Button
                nativeButton={false}
                render={<Link to="/admin/skills" />}
                size="sm"
                variant="outline"
              >
                <IconUsers />
                {"共享技能"}
              </Button>
            ) : null}
            <Button
              data-setting-item="skills.import-skill"
              data-testid="skill-import-btn"
              onClick={() => setImportOpen(true)}
              size="sm"
              variant="outline"
            >
              <IconDownload />
              {"导入技能"}
            </Button>
            <Button
              data-testid="skill-new-btn"
              onClick={() => setDialog({ open: true, skill: null })}
              size="sm"
            >
              <IconPlus />
              {"新建技能"}
            </Button>
          </div>
        }
        description="机器人会按需使用技能。也可以在聊天中输入 / 和技能名。"
        title="技能"
      >
        {list.isPending ? (
          <PageSkeleton rows={3} />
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
            title="技能暂时无法读取"
          />
        ) : (
          <>
            {(list.data ?? []).length > 4 ? (
              <Toolbar className="mem-toolbar">
                <span />
                <SearchBox
                  onChange={setQuery}
                  placeholder={"搜索技能"}
                  value={query}
                />
              </Toolbar>
            ) : null}
            {mine.length === 0 && !q ? hubSection : null}
            <PageSection title={`我的技能 · ${mine.length}`}>
              {mine.length ? (
                <PageRows>
                  {mine.map((skill, index) => (
                    <div key={skill.slug}>
                      {index > 0 ? <Separator /> : null}
                      {renderSkillRow(skill)}
                    </div>
                  ))}
                </PageRows>
              ) : (
                <PageEmpty>
                  {q
                    ? "没有符合条件的技能。"
                    : "从精选技能中安装，或新建、导入自己的技能。"}
                </PageEmpty>
              )}
            </PageSection>
            {shared.length ? (
              <PageSection
                description="管理员给所有人准备的技能，只读。"
                title={`共享技能 · ${shared.length}`}
              >
                <PageRows>
                  {shared.map((skill, index) => (
                    <div key={skill.slug}>
                      {index > 0 ? <Separator /> : null}
                      {renderSkillRow(skill)}
                    </div>
                  ))}
                </PageRows>
              </PageSection>
            ) : null}
            {mine.length > 0 || q ? hubSection : null}
          </>
        )}
      </PageShell>
    </>
  );
}

/** 导入弹窗「填入示例 SKILL.md」默认 slug 与纯自然语言示例正文（DESIGN.md §69.3 / §75.2 / §46.2）。 */
export const SKILL_IMPORT_DEMO_SLUG = "daily-standup-prep";

export const SKILL_IMPORT_DEMO_MARKDOWN = [
  "---",
  `name: ${SKILL_IMPORT_DEMO_SLUG}`,
  "description: 每日站会 / 晨会发言提纲快速整理",
  "---",
  "",
  "# 每日站会发言提纲整理",
  "",
  "1. 回顾昨日完成事项与今天的日程安排，整理需要同步的关键进展。",
  "2. 按「昨日完成 · 今日计划 · 风险与阻塞」三段式生成精炼的站会发言卡片。",
].join("\n");

function SkillImportDialog({
  open,
  isAdmin = false,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  isAdmin?: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => Promise<void>;
}) {
  const [url, setUrl] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [slug, setSlug] = useState("");
  const [shared, setShared] = useState(false);

  const importAction = useAsyncAction(
    async () => {
      const res = await importChisaSkill({
        url: url.trim() || undefined,
        markdown: markdown.trim() || undefined,
        slug: slug.trim() || undefined,
        ...(isAdmin ? { shared } : {}),
      });
      await onImported();
      toast.success(
        `已导入${shared ? "全局共享" : ""}技能「${res.skill?.title ?? (slug || "新技能")}」`,
      );
      onOpenChange(false);
    },
    { errorToast: (err) => err.message },
  );
  const resetImportAction = importAction.reset;
  useExternalConnection(
    open ? objectConnectionKey(resetImportAction) : false,
    () => {
      setUrl("");
      setMarkdown("");
      setSlug("");
      setShared(false);
      resetImportAction();
    },
  );

  const valid = Boolean(url.trim() || markdown.trim());
  /* 填了链接或内容还没导入，按 Esc / 点外面先确认（审查模块 12 第 3 条）。 */
  const dirty =
    Boolean(url.trim() || markdown.trim() || slug.trim()) &&
    importAction.state !== "success";
  const guardedOpenChange = useGuardedOpenChange(dirty, onOpenChange);

  return (
    <Dialog onOpenChange={guardedOpenChange} open={open}>
      <DialogContent className="max-w-xl" data-testid="skill-import-dialog">
        <DialogHeader>
          <DialogTitle>{"从 GitHub / SKILL.md 导入技能"}</DialogTitle>
          <DialogDescription>
            {
              "支持粘贴 GitHub 上的 SKILL.md 链接（兼容 OpenClaw ClawHub / Claude Code / Cursor 技能格式，自动解析 YAML Frontmatter），或直接粘贴 Markdown 文本。"
            }
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && importAction.state !== "pending")
              void importAction.run();
          }}
        >
          <DialogBody className="mt-4">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="skill-import-url">
                  {"GitHub SKILL.md 链接 / Raw URL"}
                </FieldLabel>
                <Input
                  className="font-mono text-xs"
                  data-testid="skill-import-url-input"
                  id="skill-import-url"
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md"
                  value={url}
                />
                <FieldDescription>
                  {"支持 github.com/.../blob/.../SKILL.md"}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="skill-import-markdown">
                  {"或直接粘贴 SKILL.md 内容"}
                </FieldLabel>
                <Textarea
                  className="font-mono text-xs"
                  data-testid="skill-import-markdown-input"
                  id="skill-import-markdown"
                  onChange={(e) => setMarkdown(e.target.value)}
                  placeholder={
                    "---\nname: my-skill\ndescription: 一句话说明什么时候用\n---\n\n# 技能标题\n1. 第一步..."
                  }
                  rows={7}
                  value={markdown}
                />
                <FieldDescription>
                  {"支持 --- Frontmatter ---"}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="skill-import-slug">
                  {"自定义英文名字（可选）"}
                </FieldLabel>
                <Input
                  className="font-mono text-xs"
                  data-testid="skill-import-slug-input"
                  id="skill-import-slug"
                  maxLength={40}
                  onChange={(e) =>
                    setSlug(
                      e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
                    )
                  }
                  placeholder="my-skill"
                  value={slug}
                />
                <FieldDescription>{"留空自动从文件提取"}</FieldDescription>
              </Field>
              {isAdmin ? (
                <Item size="sm" variant="muted">
                  <ItemContent>
                    <ItemTitle>{"设为全局共享技能（全员可用）"}</ItemTitle>
                    <ItemDescription>
                      {
                        "开启后，实例中所有用户的机器人都可加载此技能，成员也能直接用 /名字 调用。"
                      }
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Switch
                      aria-label={"设为全局共享技能（全员可用）"}
                      checked={shared}
                      onCheckedChange={(checked) => setShared(Boolean(checked))}
                    />
                  </ItemActions>
                </Item>
              ) : null}
            </FieldGroup>
          </DialogBody>
          <DialogFooter className="mt-4 sm:justify-between">
            <Button
              data-testid="skill-import-fill-demo-btn"
              onClick={() => {
                setMarkdown(SKILL_IMPORT_DEMO_MARKDOWN);
                setSlug((current) =>
                  current.trim() ? current : SKILL_IMPORT_DEMO_SLUG,
                );
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconWand className="size-3.5" />
              {"填入示例 SKILL.md"}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                onClick={() => onOpenChange(false)}
                type="button"
                variant="ghost"
              >
                {"取消"}
              </Button>
              <Button
                data-testid="skill-import-submit-btn"
                disabled={!valid}
                feedback={{
                  pending: "导入中…",
                  success: "已导入",
                  error: "导入失败",
                }}
                state={importAction.state}
                type="submit"
              >
                {"解析并导入"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type SkillDialogTab = "editor" | "governance";

function parseRequiresToolsText(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function SkillDialog({
  open,
  skill,
  isAdmin = false,
  onOpenChange,
}: {
  open: boolean;
  skill: ChisaSkill | null;
  isAdmin?: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const readOnly = Boolean(skill && !skill.mine && !isAdmin);
  const empty = {
    slug: "",
    title: "",
    summary: "",
    instructions: "",
    requiresToolsText: "",
    reason: "",
    shared: false,
  };
  const [form, setForm] = useState(empty);
  const [initial, setInitial] = useState(empty);
  const [tab, setTab] = useState<SkillDialogTab>("editor");
  /* 名字没手动改过时，跟着标题自动生成（中文标题也能得到合法的名字，审查模块 12 第 5 条）。 */
  const [slugTouched, setSlugTouched] = useState(false);
  const save = useAsyncAction(
    async () => {
      await saveChisaSkill(form.slug, {
        title: form.title,
        summary: form.summary,
        instructions: form.instructions,
        requiresTools: parseRequiresToolsText(form.requiresToolsText),
        ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
        create: !skill,
        ...(isAdmin ? { shared: form.shared } : {}),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: chisaSkillKeys.all }),
        queryClient.invalidateQueries({ queryKey: chisaSkillKeys.hub }),
        queryClient.invalidateQueries({ queryKey: pluginKeys.all }),
        queryClient.invalidateQueries({
          queryKey: sharingKeys.skillRevisions(form.slug),
        }),
      ]);
      window.setTimeout(() => onOpenChange(false), 600);
    },
    { errorToast: (error) => error.message },
  );
  const resetSave = save.reset;
  useExternalConnection(
    open
      ? `${skill ? objectConnectionKey(skill) : "new"}:${objectConnectionKey(resetSave)}`
      : false,
    () => {
      const next = skill
        ? {
            slug: skill.slug,
            title: skill.title,
            summary: skill.summary,
            instructions: skill.instructions,
            requiresToolsText: (skill.requiresTools ?? []).join(", "),
            reason: "",
            shared: !skill.mine,
          }
        : {
            slug: "",
            title: "",
            summary: "",
            instructions: "",
            requiresToolsText: "",
            reason: "",
            shared: false,
          };
      setForm(next);
      setInitial(next);
      setTab("editor");
      setSlugTouched(false);
      resetSave();
    },
  );
  const slugOk = SLUG.test(form.slug);
  const valid = slugOk && form.title.trim() && form.instructions.trim();
  const dirty =
    !readOnly && save.state !== "success" && formDirty(initial, form);
  const skillTabIdPrefix = useId();
  const guardedOpenChange = useGuardedOpenChange(dirty, onOpenChange);
  return (
    <Dialog onOpenChange={guardedOpenChange} open={open}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-[1_1_14rem]">
              <DialogTitle>
                {readOnly && skill
                  ? skill.title
                  : skill
                    ? "编辑技能"
                    : "新建技能"}
              </DialogTitle>
              <DialogDescription>
                {readOnly
                  ? "共享技能，只读。可查阅版本历史与附属只读文件。"
                  : "写成以后照着就能做的方法：步骤、偏好、注意事项。保存时自动记录不可变版本快照。不要写密码。"}
              </DialogDescription>
            </div>
            {skill ? (
              <GlassTabs<"editor" | "governance">
                ariaLabel="技能编辑与治理视图"
                idPrefix={skillTabIdPrefix}
                items={[
                  {
                    value: "editor",
                    label: "编辑内容",
                    testId: "skill-tab-editor",
                  },
                  {
                    value: "governance",
                    label: "版本与多文件",
                    testId: "skill-tab-governance",
                  },
                ]}
                onValueChange={setTab}
                role="tablist"
                size="sm"
                value={tab}
              />
            ) : null}
          </div>
        </DialogHeader>
        {skill && tab === "governance" ? (
          <div
            aria-labelledby={`${skillTabIdPrefix}-tab-governance`}
            className="flex min-h-0 flex-1 flex-col"
            id={`${skillTabIdPrefix}-panel-governance`}
            role="tabpanel"
          >
            <ContentEnter
              className="flex min-h-0 flex-1 flex-col"
              key="governance"
            >
              <DialogBody className="mt-4">
                <SkillVersionsPanel
                  onRestored={(restored) => {
                    const synced = {
                      slug: restored.slug,
                      title: restored.title,
                      summary: restored.summary,
                      instructions: restored.instructions,
                      requiresToolsText: (restored.requiresTools ?? []).join(
                        ", ",
                      ),
                      reason: "",
                      shared: !restored.mine,
                    };
                    setForm(synced);
                    setInitial(synced);
                  }}
                  readOnly={readOnly}
                  skillSlug={skill.slug}
                />
              </DialogBody>
              <DialogFooter className="mt-4">
                <Button
                  onClick={() => onOpenChange(false)}
                  type="button"
                  variant="ghost"
                >
                  {"关闭"}
                </Button>
              </DialogFooter>
            </ContentEnter>
          </div>
        ) : (
          <form
            aria-labelledby={
              skill ? `${skillTabIdPrefix}-tab-editor` : undefined
            }
            className="ch-content-enter flex min-h-0 flex-1 flex-col"
            id={skill ? `${skillTabIdPrefix}-panel-editor` : undefined}
            key="editor"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && !readOnly && save.state !== "pending")
                void save.run();
            }}
            role={skill ? "tabpanel" : undefined}
          >
            <DialogBody className="mt-4">
              <FieldGroup>
                <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field className="min-w-0">
                    <FieldLabel
                      className="whitespace-nowrap"
                      htmlFor="skill-title"
                    >
                      <span className="shrink-0" data-label-text>
                        {"标题"}
                      </span>
                      <span className="font-normal text-xs text-muted-foreground">
                        {"必填"}
                      </span>
                    </FieldLabel>
                    <Input
                      disabled={readOnly}
                      id="skill-title"
                      maxLength={60}
                      onChange={(event) => {
                        const title = event.target.value;
                        setForm({
                          ...form,
                          title,
                          ...(!skill && !slugTouched
                            ? { slug: slugFromTitle(title) }
                            : {}),
                        });
                      }}
                      placeholder={"如「写周报」"}
                      value={form.title}
                    />
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel
                      className="whitespace-nowrap"
                      htmlFor="skill-slug"
                    >
                      <span className="shrink-0" data-label-text>
                        {"名字"}
                      </span>
                      <span className="font-normal text-xs text-muted-foreground">
                        {skill ? "不能改" : "必填"}
                      </span>
                    </FieldLabel>
                    <Input
                      className="font-mono"
                      disabled={Boolean(skill)}
                      id="skill-slug"
                      maxLength={40}
                      onChange={(event) => {
                        const slug = normalizeSlugInput(event.target.value);
                        setSlugTouched(slug !== "");
                        setForm({
                          ...form,
                          slug,
                        });
                      }}
                      placeholder={"weekly-report"}
                      value={form.slug}
                    />
                    <FieldDescription>
                      {!skill && form.slug && !slugOk
                        ? "小写字母、数字、连字符，2–40 个字符且首尾不能是连字符。"
                        : "小写字母、数字、连字符；按标题自动生成"}
                    </FieldDescription>
                  </Field>
                </div>
                <Field className="min-w-0">
                  <FieldLabel
                    className="whitespace-nowrap"
                    htmlFor="skill-summary"
                  >
                    <span className="shrink-0" data-label-text>
                      {"什么时候用"}
                    </span>
                  </FieldLabel>
                  <Input
                    disabled={readOnly}
                    id="skill-summary"
                    maxLength={200}
                    onChange={(event) =>
                      setForm({ ...form, summary: event.target.value })
                    }
                    placeholder={"用户让我写本周工作周报时"}
                    value={form.summary}
                  />
                  <FieldDescription>
                    {"一句话，机器人靠它判断要不要加载"}
                  </FieldDescription>
                </Field>
                <Field className="min-w-0">
                  <FieldLabel
                    className="whitespace-nowrap"
                    htmlFor="skill-instructions"
                  >
                    <span className="shrink-0" data-label-text>
                      {"方法说明"}
                    </span>
                    <span className="font-normal text-xs text-muted-foreground">
                      {"必填，支持 Markdown"}
                    </span>
                  </FieldLabel>
                  <Textarea
                    className="skill-instructions"
                    disabled={readOnly}
                    id="skill-instructions"
                    maxLength={20000}
                    onChange={(event) =>
                      setForm({ ...form, instructions: event.target.value })
                    }
                    rows={10}
                    value={form.instructions}
                  />
                </Field>
                <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field className="min-w-0">
                    <FieldLabel
                      className="whitespace-nowrap"
                      htmlFor="skill-requires-tools"
                    >
                      <span className="shrink-0" data-label-text>
                        {"依赖工具"}
                      </span>
                      <span className="font-normal text-xs text-muted-foreground">
                        {"requiresTools"}
                      </span>
                    </FieldLabel>
                    <Input
                      className="font-mono text-xs"
                      disabled={readOnly}
                      id="skill-requires-tools"
                      onChange={(event) =>
                        setForm({
                          ...form,
                          requiresToolsText: event.target.value,
                        })
                      }
                      placeholder={"如 web_search, email_send"}
                      value={form.requiresToolsText}
                    />
                    <FieldDescription>
                      {"可选，逗号分隔；缺工具时自动对模型隐身"}
                    </FieldDescription>
                  </Field>
                  {!readOnly ? (
                    <Field className="min-w-0">
                      <FieldLabel
                        className="whitespace-nowrap"
                        htmlFor="skill-reason"
                      >
                        <span className="shrink-0" data-label-text>
                          {"本次版本备注"}
                        </span>
                      </FieldLabel>
                      <Input
                        id="skill-reason"
                        maxLength={200}
                        onChange={(event) =>
                          setForm({ ...form, reason: event.target.value })
                        }
                        placeholder={"例如：补充异常重试步骤"}
                        value={form.reason}
                      />
                      <FieldDescription>
                        {"可选，写入不可变历史栈"}
                      </FieldDescription>
                    </Field>
                  ) : null}
                </div>
                {isAdmin ? (
                  <Item size="sm" variant="muted">
                    <ItemContent>
                      <ItemTitle>{"设为全局共享技能（全员可用）"}</ItemTitle>
                      <ItemDescription>
                        {
                          "开启后，实例中所有用户的机器人都可加载此技能，成员也能直接用 /名字 调用。"
                        }
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Switch
                        aria-label={"设为全局共享技能（全员可用）"}
                        checked={form.shared}
                        onCheckedChange={(checked) =>
                          setForm({ ...form, shared: Boolean(checked) })
                        }
                      />
                    </ItemActions>
                  </Item>
                ) : null}
              </FieldGroup>
            </DialogBody>
            <DialogFooter className="mt-4">
              <Button
                onClick={() => onOpenChange(false)}
                type="button"
                variant="ghost"
              >
                {readOnly ? "关闭" : "取消"}
              </Button>
              {readOnly ? null : (
                <Button
                  disabled={!valid}
                  feedback="save"
                  state={save.state}
                  type="submit"
                >
                  {"保存"}
                </Button>
              )}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
