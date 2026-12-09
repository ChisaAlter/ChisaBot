import {
  IconCopy,
  IconDots,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconHistory,
  IconMessageReply,
  IconPencil,
  IconPhoto,
  IconTrash,
  IconUpload,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import type { PageView } from "../../../../../shared/pages";
import { sendPromptToChat } from "@/lib/chat/quote-event";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { PageThumb } from "@/components/pages/page-card";
import {
  SettingsDialog,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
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
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { writeClipboard } from "@/components/ui/copy-button";
import { agoText } from "@/lib/im";
import { useRetainedValue } from "@/lib/motion";
import {
  deletePage,
  deletePageAsset,
  pageAssetsQueryOptions,
  pageKeys,
  pagesQueryOptions,
  pageUrl,
  pageVersionsQueryOptions,
  patchPage,
  reportPageOrigin,
  restorePageVersion,
  undoDeletePage,
  uploadPageAsset,
} from "@/lib/pages";

export const Route = createFileRoute("/_authed/settings/pages")({
  component: PagesPage,
});

/** 「让机器人做个页面」填进输入框的起手句（DESIGN.md §46.2，对齐定时任务 S4）：中性、只填不发，用户补完再发送。 */
export const PAGE_STARTER = "帮我做一个可分享的网页页面：";

/** 空状态的起手句：不预设虚构主题，留空让用户补内容；只填进输入框，不发送。 */
export const PAGE_PRESETS = [
  {
    id: "trip",
    label: "做个行程页面…",
    prompt: "帮我做一个行程页面：",
  },
  {
    id: "board",
    label: "做个进度看板页…",
    prompt: "帮我做一个进度看板页面：",
  },
  {
    id: "invite",
    label: "做个活动邀请函…",
    prompt: "帮我做一个活动邀请函页面：",
  },
] as const;

const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`;

/** 设置 → 页面（DESIGN.md §54）：机器人做的网页。打开、复制链接、版本历史、素材、下线、删除。 */
function PagesPage() {
  const navigate = useNavigate();
  const list = useQuery(pagesQueryOptions());
  const queryClient = useQueryClient();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<{
    kind: "rename" | "versions" | "assets";
    page: PageView;
  } | null>(null);
  const [renameForm, setRenameForm] = useState({ title: "", description: "" });
  useExternalConnection(true, () => {
    reportPageOrigin();
  });
  const pages = (list.data ?? []).filter((page) => !hidden.has(page.id));
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: pageKeys.all });

  function openRename(page: PageView) {
    setRenameForm({ title: page.title, description: page.description ?? "" });
    setDialog({ kind: "rename", page });
  }

  async function togglePublished(page: PageView) {
    if (page.published) {
      const ok = await confirmDialog({
        title: `下线「${page.title}」？`,
        description: "下线后链接打不开，内容保留，随时可以重新发布。",
        confirmLabel: "下线",
      });
      if (!ok) return;
    }
    try {
      await patchPage(page.id, { published: !page.published });
      await refresh();
      toast.success(
        page.published
          ? `已下线「${page.title}」`
          : `已重新发布「${page.title}」`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  async function remove(page: PageView) {
    const ok = await confirmDialog({
      title: `删除「${page.title}」？`,
      description: "链接会立刻失效，所有版本和素材一起删除。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    setHidden((current) => new Set(current).add(page.id));
    try {
      await deletePage(page.id);
      toast.undo(`已删除「${page.title}」`, () => {
        void undoDeletePage(page.id)
          .then(refresh)
          .then(() =>
            setHidden((current) => {
              const next = new Set(current);
              next.delete(page.id);
              return next;
            }),
          )
          .catch((error) =>
            toast.error(error instanceof Error ? error.message : "撤销失败"),
          );
      });
      await refresh();
    } catch (error) {
      setHidden((current) => {
        const next = new Set(current);
        next.delete(page.id);
        return next;
      });
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  }

  async function copy(page: PageView) {
    try {
      await writeClipboard(pageUrl(page));
      toast.success("链接已复制");
    } catch {
      toast.error("复制失败，请手动复制");
    }
  }

  return (
    <>
      <RenameDialog
        form={renameForm}
        onFormChange={setRenameForm}
        onOpenChange={(open) => !open && setDialog(null)}
        page={dialog?.kind === "rename" ? dialog.page : null}
      />
      <VersionsDialog
        onOpenChange={(open) => !open && setDialog(null)}
        page={dialog?.kind === "versions" ? dialog.page : null}
      />
      <AssetsDialog
        onOpenChange={(open) => !open && setDialog(null)}
        page={dialog?.kind === "assets" ? dialog.page : null}
      />
      <PageShell
        action={
          <Button
            data-testid="pages-go-chat-btn"
            onClick={() => sendPromptToChat(navigate, PAGE_STARTER)}
            size="sm"
            title="打开对话，把起手句填进输入框，补完再发送"
            type="button"
            variant="outline"
          >
            <IconMessageReply className="size-3.5" />
            {"让机器人做个页面"}
          </Button>
        }
        description="机器人做的网页：行程、邀请函、报告、作品集……每个页面一个不公开列出的链接，拿到链接的人不用登录就能看。在聊天里让机器人「做个页面」或「改一下页面」即可，每次改动都存成新的一版。"
        title="页面"
      >
        {list.isPending ? (
          <PageSkeleton rows={2} tall />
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
            title="页面列表暂时无法读取"
          />
        ) : pages.length ? (
          <PageSection title={`我的页面 · ${pages.length}`}>
            <PageRows>
              {pages.map((page, index) => (
                <div key={page.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item data-off={page.published ? undefined : ""} size="sm">
                    <ItemMedia>
                      <PageThumb
                        className="page-row-thumb"
                        page={page}
                        scale={0.1}
                      />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-2">
                        {page.published ? (
                          <a
                            aria-label={`打开「${page.title}」`}
                            className="truncate font-medium hover:underline"
                            href={pageUrl(page)}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            {page.title}
                          </a>
                        ) : (
                          <span className="truncate font-medium">
                            {page.title}
                          </span>
                        )}
                        <StatusPill tone={page.published ? "ok" : "neutral"}>
                          {page.published ? "已发布" : "已下线"}
                        </StatusPill>
                      </ItemTitle>
                      <ItemDescription className="line-clamp-2">
                        {`第 ${page.version} 版 · ${agoText(page.updatedAt) ?? ""}更新${page.assets ? ` · ${page.assets} 个素材` : ""}`}
                        {page.published
                          ? ` · ${pageUrl(page).replace(/^https?:\/\//, "")}`
                          : ""}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      {page.published ? (
                        <Button
                          aria-label={`复制「${page.title}」的链接`}
                          onClick={() => void copy(page)}
                          size="icon-sm"
                          title={"复制链接"}
                          type="button"
                          variant="ghost"
                        >
                          <IconCopy className="size-4" />
                        </Button>
                      ) : null}
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              aria-label={`「${page.title}」的更多操作`}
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
                          className="glass-pop w-[188px] p-1.5"
                        >
                          {page.published ? (
                            <DropdownMenuItem
                              className="glass-mi"
                              onClick={() =>
                                window.open(
                                  pageUrl(page),
                                  "_blank",
                                  "noopener,noreferrer",
                                )
                              }
                            >
                              <IconExternalLink className="size-[18px] shrink-0 opacity-80" />
                              <span className="min-w-0 flex-1">{"打开"}</span>
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            className="glass-mi"
                            onClick={() => openRename(page)}
                          >
                            <IconPencil className="size-[18px] shrink-0 opacity-80" />
                            <span className="min-w-0 flex-1">{"改标题…"}</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="glass-mi"
                            onClick={() =>
                              setDialog({ kind: "versions", page })
                            }
                          >
                            <IconHistory className="size-[18px] shrink-0 opacity-80" />
                            <span className="min-w-0 flex-1">
                              {"版本历史…"}
                            </span>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="glass-mi"
                            onClick={() => setDialog({ kind: "assets", page })}
                          >
                            <IconPhoto className="size-[18px] shrink-0 opacity-80" />
                            <span className="min-w-0 flex-1">{"素材…"}</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="glass-mi"
                            onClick={() => void togglePublished(page)}
                          >
                            {page.published ? (
                              <IconEyeOff className="size-[18px] shrink-0 opacity-80" />
                            ) : (
                              <IconEye className="size-[18px] shrink-0 opacity-80" />
                            )}
                            <span className="min-w-0 flex-1">
                              {page.published ? "下线…" : "重新发布"}
                            </span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator className="glass-sep" />
                          <DropdownMenuItem
                            className="glass-mi is-danger"
                            onClick={() => void remove(page)}
                          >
                            <IconTrash className="size-[18px] shrink-0 opacity-80" />
                            <span className="min-w-0 flex-1">{"删除…"}</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </ItemActions>
                  </Item>
                </div>
              ))}
            </PageRows>
          </PageSection>
        ) : (
          <PageEmpty>
            <span className="flex flex-col items-center gap-3">
              <span>
                {
                  "还没有页面。在聊天里跟机器人说「把这个内容做成一个页面」，或选一个起手句填入输入框补完："
                }
              </span>
              <span className="flex flex-wrap items-center justify-center gap-2">
                {PAGE_PRESETS.map((preset) => (
                  <Button
                    data-testid={`page-preset-${preset.id}`}
                    key={preset.id}
                    onClick={() => sendPromptToChat(navigate, preset.prompt)}
                    size="sm"
                    title={`打开对话，把「${preset.prompt}」填进输入框，补完再发送`}
                    type="button"
                    variant="outline"
                  >
                    {preset.label}
                  </Button>
                ))}
              </span>
            </span>
          </PageEmpty>
        )}
      </PageShell>
    </>
  );
}

function RenameDialog({
  page,
  form,
  onFormChange,
  onOpenChange,
}: {
  page: PageView | null;
  form: { title: string; description: string };
  onFormChange: (next: { title: string; description: string }) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const save = useAsyncAction(
    async () => {
      if (!page) return;
      await patchPage(page.id, {
        title: form.title.trim(),
        description: form.description.trim() || null,
      });
      await queryClient.invalidateQueries({ queryKey: pageKeys.all });
      onOpenChange(false);
    },
    { errorToast: (error) => error.message },
  );
  const dirty =
    page !== null &&
    (form.title !== page.title ||
      form.description !== (page.description ?? ""));
  return (
    <SettingsDialog
      className="max-w-lg"
      description={"标题显示在浏览器标签和分享预览上。改标题会存成新的一版。"}
      dirty={dirty}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!form.title.trim()}
            feedback="save"
            state={save.state}
            type="submit"
          >
            {"保存"}
          </Button>
        </>
      }
      onOpenChange={(open) => {
        if (!open) save.reset();
        onOpenChange(open);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (form.title.trim() && save.state !== "pending") void save.run();
      }}
      open={Boolean(page)}
      title={"改标题"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="page-title">{"标题"}</FieldLabel>
          <Input
            id="page-title"
            maxLength={80}
            onChange={(event) =>
              onFormChange({ ...form, title: event.target.value })
            }
            value={form.title}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="page-desc">{"简介"}</FieldLabel>
          <Input
            id="page-desc"
            maxLength={200}
            onChange={(event) =>
              onFormChange({ ...form, description: event.target.value })
            }
            value={form.description}
          />
          <FieldDescription>{"可选，分享预览里的一句话。"}</FieldDescription>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function VersionsDialog({
  page,
  onOpenChange,
}: {
  page: PageView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const retainedPage = useRetainedValue(page);
  const versions = useQuery({
    ...pageVersionsQueryOptions(retainedPage?.id ?? ""),
    enabled: Boolean(page),
  });
  const [restoring, setRestoring] = useState<number | null>(null);
  async function restore(version: number) {
    if (!page) return;
    setRestoring(version);
    try {
      await restorePageVersion(page.id, version);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: pageKeys.all }),
        versions.refetch(),
      ]);
      toast.success(`已恢复到第 ${version} 版（存成了新的一版）`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复失败");
    } finally {
      setRestoring(null);
    }
  }
  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "每次改动一版，保留最近 50 版。恢复旧版不会删掉后来的版本，而是把旧版复制成最新的一版。"
      }
      footer={
        <Button
          onClick={() => onOpenChange(false)}
          type="button"
          variant="ghost"
        >
          {"关闭"}
        </Button>
      }
      onOpenChange={onOpenChange}
      open={Boolean(page)}
      title={`版本历史 · ${retainedPage?.title ?? ""}`}
    >
      {versions.isPending ? (
        <PageSkeleton rows={3} />
      ) : versions.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void versions.refetch()}
              size="sm"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={versions.error.message}
          title="版本历史暂时无法读取"
        />
      ) : (versions.data ?? []).length ? (
        <PageRows>
          {(versions.data ?? []).map((v, index) => (
            <div key={v.version}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">{`第 ${v.version} 版`}</span>
                    <span className="truncate">{v.note || v.title}</span>
                    {v.current ? (
                      <StatusPill tone="ok">{"当前"}</StatusPill>
                    ) : null}
                  </ItemTitle>
                  <ItemDescription>{`${agoText(v.createdAt) ?? ""} · ${sizeText(v.bytes)}`}</ItemDescription>
                </ItemContent>
                {v.current ? null : (
                  <ItemActions>
                    <Button
                      disabled={restoring !== null}
                      onClick={() => void restore(v.version)}
                      size="sm"
                      state={restoring === v.version ? "pending" : undefined}
                      type="button"
                      variant="outline"
                    >
                      {"恢复"}
                    </Button>
                  </ItemActions>
                )}
              </Item>
            </div>
          ))}
        </PageRows>
      ) : (
        <PageEmpty>{"暂无版本记录。"}</PageEmpty>
      )}
    </SettingsDialog>
  );
}

function AssetsDialog({
  page,
  onOpenChange,
}: {
  page: PageView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const retainedPage = useRetainedValue(page);
  const assets = useQuery({
    ...pageAssetsQueryOptions(retainedPage?.id ?? ""),
    enabled: Boolean(page),
  });
  const input = useRef<HTMLInputElement>(null);
  const upload = useAsyncAction(
    async (files: File[]) => {
      if (!page) return;
      const names: string[] = [];
      for (const file of files)
        names.push(await uploadPageAsset(page.id, file));
      await Promise.all([
        assets.refetch(),
        queryClient.invalidateQueries({ queryKey: pageKeys.all }),
      ]);
      toast.success(`已上传：${names.map((n) => `assets/${n}`).join("、")}`);
    },
    { errorToast: (error) => error.message },
  );
  async function remove(name: string) {
    if (!page) return;
    const ok = await confirmDialog({
      title: `删除素材「${name}」？`,
      description: "页面里引用它的地方会显示不出来。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deletePageAsset(page.id, name);
      await Promise.all([
        assets.refetch(),
        queryClient.invalidateQueries({ queryKey: pageKeys.all }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  }
  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "页面里用 assets/名字 引用的图片等文件（每个 ≤ 8MB）。上传后告诉机器人用在哪里。"
      }
      footer={
        <>
          <input
            accept="image/*,audio/*,video/mp4,video/webm,application/pdf"
            className="hidden"
            multiple
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              if (files.length) void upload.run(files);
            }}
            ref={input}
            type="file"
          />
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"关闭"}
          </Button>
          <Button
            feedback={{
              pending: "上传中…",
              success: "已上传",
              error: "上传失败",
            }}
            onClick={() => input.current?.click()}
            state={upload.state}
            type="button"
          >
            <IconUpload />
            {"上传素材"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      open={Boolean(page)}
      title={`素材 · ${retainedPage?.title ?? ""}`}
    >
      {assets.isPending ? (
        <PageSkeleton rows={2} />
      ) : assets.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void assets.refetch()}
              size="sm"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={assets.error.message}
          title="素材列表暂时无法读取"
        />
      ) : assets.data?.length ? (
        <PageRows>
          {assets.data.map((asset, index) => (
            <div key={asset.name}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemContent>
                  <ItemTitle className="font-mono text-xs">{`assets/${asset.name}`}</ItemTitle>
                  <ItemDescription>{`${sizeText(asset.bytes)} · ${agoText(asset.createdAt) ?? ""}`}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    aria-label={`删除素材 ${asset.name}`}
                    onClick={() => void remove(asset.name)}
                    size="icon-sm"
                    title={"删除"}
                    type="button"
                    variant="ghost"
                  >
                    <IconTrash className="size-4" />
                  </Button>
                </ItemActions>
              </Item>
            </div>
          ))}
        </PageRows>
      ) : (
        <PageEmpty>{"还没有素材。"}</PageEmpty>
      )}
    </SettingsDialog>
  );
}
