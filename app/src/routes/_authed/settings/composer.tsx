import { pageHead } from "@/lib/page-title";
import {
  IconArrowDown,
  IconArrowUp,
  IconBulb,
  IconFileText,
  IconKeyboard,
  IconPlus,
  IconSparkles,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsDialog,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Field,
  FieldDescription,
  FieldError,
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
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  clearComposerHabitsMutationOptions,
  createPromptTemplateMutationOptions,
  createQuickPhraseMutationOptions,
  deletePromptTemplateMutationOptions,
  deleteQuickPhraseMutationOptions,
  reorderPromptTemplatesMutationOptions,
  reorderQuickPhrasesMutationOptions,
  updateComposerSettingsMutationOptions,
  updatePromptTemplateMutationOptions,
  updateQuickPhraseMutationOptions,
} from "@/lib/composer/mutations";
import {
  normalizeTemplateSlug,
  PROMPT_TEMPLATE_CONTENT_MAX,
  parseTemplateVariables,
  validatePromptTemplateInput,
} from "@/lib/composer/prompt-templates";
import {
  composerSettingsQueryOptions,
  type PromptTemplate,
  promptTemplatesQueryOptions,
  type QuickPhrase,
  quickPhrasesQueryOptions,
} from "@/lib/composer/queries";

export const Route = createFileRoute("/_authed/settings/composer")({
  head: () => pageHead("输入助手"),
  component: ComposerSettingsPage,
});

/**
 * 设置 → 输入助手（CB-144 PR4/PR5）：本地候选、快捷短语、学习习惯与 AI 建议的开关和维护。
 * 全部开关均为真实开关。
 */
function ComposerSettingsPage() {
  const queryClient = useQueryClient();
  const settings = useQuery(composerSettingsQueryOptions());
  const phrases = useQuery(quickPhrasesQueryOptions());
  const templates = useQuery(promptTemplatesQueryOptions());
  const updateSettings = useMutation(
    updateComposerSettingsMutationOptions(queryClient),
  );
  const createPhrase = useMutation(
    createQuickPhraseMutationOptions(queryClient),
  );
  const updatePhrase = useMutation(
    updateQuickPhraseMutationOptions(queryClient),
  );
  const deletePhrase = useMutation(
    deleteQuickPhraseMutationOptions(queryClient),
  );
  const reorder = useMutation(reorderQuickPhrasesMutationOptions(queryClient));
  const createTemplate = useMutation(
    createPromptTemplateMutationOptions(queryClient),
  );
  const updateTemplate = useMutation(
    updatePromptTemplateMutationOptions(queryClient),
  );
  const deleteTemplate = useMutation(
    deletePromptTemplateMutationOptions(queryClient),
  );
  const reorderTemplates = useMutation(
    reorderPromptTemplatesMutationOptions(queryClient),
  );
  const clearHabits = useMutation(
    clearComposerHabitsMutationOptions(queryClient),
  );
  const [newPhrase, setNewPhrase] = useState("");
  const [editing, setEditing] = useState<QuickPhrase | null>(null);
  const [editText, setEditText] = useState("");

  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<PromptTemplate | null>(
    null,
  );
  const [templateSlug, setTemplateSlug] = useState("");
  const [templateTitle, setTemplateTitle] = useState("");
  const [templateDescription, setTemplateDescription] = useState("");
  const [templateContent, setTemplateContent] = useState("");
  const [templateSubmitted, setTemplateSubmitted] = useState(false);
  const [templateServerError, setTemplateServerError] = useState<string | null>(
    null,
  );

  const openCreateTemplate = () => {
    setEditingTemplate(null);
    setTemplateSlug("");
    setTemplateTitle("");
    setTemplateDescription("");
    setTemplateContent("");
    setTemplateSubmitted(false);
    setTemplateServerError(null);
    setTemplateDialogOpen(true);
  };

  const openEditTemplate = (template: PromptTemplate) => {
    setEditingTemplate(template);
    setTemplateSlug(template.slug);
    setTemplateTitle(template.title);
    setTemplateDescription(template.description);
    setTemplateContent(template.content);
    setTemplateSubmitted(false);
    setTemplateServerError(null);
    setTemplateDialogOpen(true);
  };

  const closeTemplateDialog = () => {
    setTemplateDialogOpen(false);
    setEditingTemplate(null);
    setTemplateSubmitted(false);
    setTemplateServerError(null);
  };

  const otherTemplateSlugs = useMemo(() => {
    const slugs = new Set<string>();
    for (const item of templates.data ?? []) {
      if (editingTemplate && item.id === editingTemplate.id) continue;
      slugs.add(item.slug);
    }
    return slugs;
  }, [templates.data, editingTemplate]);

  const templateErrors = useMemo(
    () =>
      validatePromptTemplateInput(
        {
          slug: templateSlug,
          title: templateTitle,
          description: templateDescription,
          content: templateContent,
        },
        otherTemplateSlugs,
      ),
    [
      templateSlug,
      templateTitle,
      templateDescription,
      templateContent,
      otherTemplateSlugs,
    ],
  );

  const detectedVariables = useMemo(
    () => parseTemplateVariables(templateContent),
    [templateContent],
  );

  const templateCharCount = useMemo(
    () => [...templateContent.replace(/\r\n/g, "\n").trim()].length,
    [templateContent],
  );

  const templateDirty = editingTemplate
    ? normalizeTemplateSlug(templateSlug) !== editingTemplate.slug ||
      templateTitle !== editingTemplate.title ||
      templateDescription !== editingTemplate.description ||
      templateContent !== editingTemplate.content
    : Boolean(
        templateSlug.trim() ||
          templateTitle.trim() ||
          templateDescription.trim() ||
          templateContent.trim(),
      );

  const templateSaving = createTemplate.isPending || updateTemplate.isPending;

  const moveTemplate = (
    list: readonly PromptTemplate[],
    id: string,
    delta: -1 | 1,
  ) => {
    const index = list.findIndex((item) => item.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return;
    const ids = list.map((item) => item.id);
    const a = ids[index];
    const b = ids[target];
    if (a === undefined || b === undefined) return;
    ids[index] = b;
    ids[target] = a;
    reorderTemplates.mutate(ids, {
      onError: (error) =>
        toast.error(error instanceof Error ? error.message : "排序保存失败"),
    });
  };

  async function removeTemplate(template: PromptTemplate) {
    const ok = await confirmDialog({
      title: "删除这条提示词模板？",
      description: `「/${template.slug} · ${template.title}」删除后，输入框 / 菜单不再显示。`,
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    deleteTemplate.mutate(template.id, {
      onSuccess: () => toast.success("已删除提示词模板"),
      onError: (error) =>
        toast.error(error instanceof Error ? error.message : "删除失败"),
    });
  }

  const submitTemplate = () => {
    setTemplateSubmitted(true);
    setTemplateServerError(null);
    if (Object.keys(templateErrors).length > 0 || templateSaving) return;
    const input = {
      slug: normalizeTemplateSlug(templateSlug),
      title: templateTitle.trim(),
      description: templateDescription.trim(),
      content: templateContent,
    };
    if (editingTemplate) {
      updateTemplate.mutate(
        { id: editingTemplate.id, input },
        {
          onSuccess: () => {
            toast.success("已保存提示词模板");
            closeTemplateDialog();
          },
          onError: (error) => {
            const msg = error instanceof Error ? error.message : "保存失败";
            setTemplateServerError(msg);
            toast.error(msg);
          },
        },
      );
    } else {
      createTemplate.mutate(input, {
        onSuccess: () => {
          toast.success("已创建提示词模板");
          closeTemplateDialog();
        },
        onError: (error) => {
          const msg = error instanceof Error ? error.message : "创建失败";
          setTemplateServerError(msg);
          toast.error(msg);
        },
      });
    }
  };

  const move = (list: readonly QuickPhrase[], id: string, delta: -1 | 1) => {
    const index = list.findIndex((phrase) => phrase.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return;
    const ids = list.map((phrase) => phrase.id);
    const a = ids[index];
    const b = ids[target];
    if (a === undefined || b === undefined) return;
    ids[index] = b;
    ids[target] = a;
    reorder.mutate(ids);
  };

  const submitNewPhrase = () => {
    if (!newPhrase.trim()) return;
    createPhrase.mutate(
      { text: newPhrase.trim() },
      { onSuccess: () => setNewPhrase("") },
    );
  };

  async function removePhrase(id: string, text: string) {
    const ok = await confirmDialog({
      title: "删除这条快捷短语？",
      description: `「${text}」删除后，输入框不再自动提示。`,
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    deletePhrase.mutate(id, {
      onSuccess: () => toast.success("已删除快捷短语"),
      onError: (error) =>
        toast.error(error instanceof Error ? error.message : "删除失败"),
    });
  }

  return (
    <PageShell
      description={
        "输入时优先匹配你的快捷短语和常用输入，全部在本机服务器完成，不请求模型。"
      }
      title={"输入助手"}
    >
      <PageSection
        description={"关掉「学习习惯」后不再记录新习惯，已记录的也不再出候选。"}
        settingItem="composer.composer-enabled"
        title={"输入候选"}
      >
        {settings.isPending ? (
          <PageRows>
            <PageSkeleton rows={3} />
          </PageRows>
        ) : settings.error || !settings.data ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void settings.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={
              settings.error instanceof Error
                ? settings.error.message
                : "无法加载输入助手设置。"
            }
            title="输入助手设置暂时无法读取"
          />
        ) : (
          <PageRows>
            <Item size="sm">
                <ItemMedia variant="icon">
                  <IconKeyboard />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{"输入助手"}</ItemTitle>
                  <ItemDescription>
                    {settings.data.enabled
                      ? "输入时显示快捷短语与常用输入候选。"
                      : "输入候选、学习与候选条全部停止。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={"输入助手"}
                    checked={settings.data.enabled}
                    disabled={updateSettings.isPending}
                    onCheckedChange={(enabled) =>
                      updateSettings.mutate({ enabled })
                    }
                  />
                </ItemActions>
              </Item>
              <Separator />
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconBulb />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{"本地候选"}</ItemTitle>
                  <ItemDescription>
                    {settings.data.localCompletionEnabled
                      ? "输入前缀匹配快捷短语与常用输入。"
                      : "不再按输入前缀出候选。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={"本地候选"}
                    checked={settings.data.localCompletionEnabled}
                    disabled={updateSettings.isPending}
                    onCheckedChange={(localCompletionEnabled) =>
                      updateSettings.mutate({ localCompletionEnabled })
                    }
                  />
                </ItemActions>
              </Item>
              <Separator />
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconBulb />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{"学习习惯"}</ItemTitle>
                  <ItemDescription>
                    {settings.data.learningEnabled
                      ? "发送过的消息按机器人记住，常用地排在前面。"
                      : "不记录新习惯，已有习惯也不出候选。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={"学习习惯"}
                    checked={settings.data.learningEnabled}
                    disabled={updateSettings.isPending}
                    onCheckedChange={(learningEnabled) =>
                      updateSettings.mutate({ learningEnabled })
                    }
                  />
                </ItemActions>
              </Item>
              <Separator />
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconSparkles />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{"AI 建议"}</ItemTitle>
                  <ItemDescription>
                    {settings.data.aiEnabled
                      ? "最近几条对话会发给部署方配置的模型，预判你下一步想发送的消息。"
                      : "起草内容不离开本机，不出 AI 建议。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={"AI 建议"}
                    checked={settings.data.aiEnabled}
                    disabled={updateSettings.isPending}
                    onCheckedChange={(aiEnabled) =>
                      updateSettings.mutate({ aiEnabled })
                    }
                  />
                </ItemActions>
              </Item>
              <Separator />
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconSparkles />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{"行内补全"}</ItemTitle>
                  <ItemDescription>
                    {settings.data.completionEnabled
                      ? "打字停顿时草稿会发给部署方配置的模型，灰色续写接在文本末尾，Tab 接受。"
                      : "不出行内续写。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={"行内补全"}
                    checked={settings.data.completionEnabled}
                    disabled={updateSettings.isPending}
                    onCheckedChange={(completionEnabled) =>
                      updateSettings.mutate({ completionEnabled })
                    }
                  />
                </ItemActions>
              </Item>
          </PageRows>
        )}
      </PageSection>

      <PageSection
        action={
          <Button
            data-testid="prompt-template-create"
            onClick={openCreateTemplate}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconPlus className="size-3.5" />
            {"新建模板"}
          </Button>
        }
        description={
          "在对话输入框开头输入 / 触发词即可调用多行提示词；使用 {{变量}} 或 {{变量|默认值}} 可在插入前弹出快速填写框。"
        }
        settingItem="composer.prompt-templates"
        title={"提示词模板"}
      >
        {templates.isPending ? (
          <PageRows>
            <PageSkeleton rows={2} />
          </PageRows>
        ) : templates.error ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void templates.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={
              templates.error instanceof Error
                ? templates.error.message
                : "无法加载个人提示词模板。"
            }
            title="提示词模板暂时无法读取"
          />
        ) : (
          <PageRows>
            {(templates.data ?? []).length === 0 ? (
              <PageEmpty>
                {"还没有个人提示词模板，点击右上角「新建模板」添加常用多行指令。"}
              </PageEmpty>
            ) : (
              (templates.data ?? []).map((template, index, list) => {
                const vars = parseTemplateVariables(template.content);
                return (
                  <div key={template.id}>
                    {index > 0 ? <Separator /> : null}
                    <Item
                      data-setting-item={`composer.template.${template.id}`}
                      data-testid={`prompt-template-row-${template.slug}`}
                      size="sm"
                    >
                      <ItemMedia variant="icon">
                        <IconFileText />
                      </ItemMedia>
                      <ItemContent>
                        <button
                          className="block w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => openEditTemplate(template)}
                          type="button"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <code className="rounded bg-[var(--control-bg)] px-1.5 py-0.5 font-mono text-xs text-[var(--ink-1)]">
                              {`/${template.slug}`}
                            </code>
                            <ItemTitle className="line-clamp-1">
                              {template.title}
                            </ItemTitle>
                            {vars.map((variable) => (
                              <StatusPill key={variable.name} tone="accent">
                                {`{{${variable.name}}}`}
                              </StatusPill>
                            ))}
                          </div>
                          <ItemDescription className="line-clamp-1">
                            {template.description || template.content}
                          </ItemDescription>
                        </button>
                      </ItemContent>
                      <ItemActions>
                        <Button
                          aria-label={"上移模板"}
                          disabled={index === 0 || reorderTemplates.isPending}
                          onClick={(event) => {
                            event.stopPropagation();
                            moveTemplate(list, template.id, -1);
                          }}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <IconArrowUp />
                        </Button>
                        <Button
                          aria-label={"下移模板"}
                          disabled={
                            index === list.length - 1 ||
                            reorderTemplates.isPending
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            moveTemplate(list, template.id, 1);
                          }}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <IconArrowDown />
                        </Button>
                        <Button
                          aria-label={"删除模板"}
                          disabled={deleteTemplate.isPending}
                          onClick={(event) => {
                            event.stopPropagation();
                            void removeTemplate(template);
                          }}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <IconTrash />
                        </Button>
                      </ItemActions>
                    </Item>
                  </div>
                );
              })
            )}
          </PageRows>
        )}
      </PageSection>

      <PageSection
        description={
          "输入短语开头几个字，整句就会出现在候选里；点一下就填进输入框，不会直接发送。"
        }
        title={"快捷短语"}
      >
        {phrases.isPending ? (
          <PageRows>
            <PageSkeleton rows={2} />
          </PageRows>
        ) : phrases.error ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void phrases.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={
              phrases.error instanceof Error
                ? phrases.error.message
                : "无法加载快捷短语。"
            }
            title="快捷短语暂时无法读取"
          />
        ) : (
          <PageRows>
            {(phrases.data ?? []).length === 0 ? (
              <PageEmpty>{"还没有快捷短语。"}</PageEmpty>
            ) : (
              (phrases.data ?? []).map((phrase, index, list) => (
                <div key={phrase.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item
                    data-setting-item={`composer.phrase.${phrase.id}`}
                    size="sm"
                  >
                    <ItemContent>
                      <button
                        className="block w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => {
                          setEditing(phrase);
                          setEditText(phrase.text);
                        }}
                        type="button"
                      >
                        <ItemTitle className="line-clamp-1">
                          {phrase.text}
                        </ItemTitle>
                      </button>
                    </ItemContent>
                    <ItemActions>
                      <Button
                        aria-label={"上移"}
                        disabled={index === 0 || reorder.isPending}
                        onClick={(event) => {
                          event.stopPropagation();
                          move(list, phrase.id, -1);
                        }}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <IconArrowUp />
                      </Button>
                      <Button
                        aria-label={"下移"}
                        disabled={
                          index === list.length - 1 || reorder.isPending
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          move(list, phrase.id, 1);
                        }}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <IconArrowDown />
                      </Button>
                      <Button
                        aria-label={"删除"}
                        disabled={deletePhrase.isPending}
                        onClick={(event) => {
                          event.stopPropagation();
                          void removePhrase(phrase.id, phrase.text);
                        }}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <IconTrash />
                      </Button>
                    </ItemActions>
                  </Item>
                </div>
              ))
            )}
            {(phrases.data ?? []).length > 0 ? <Separator /> : null}
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconPlus />
              </ItemMedia>
              <ItemContent>
                <Input
                  aria-label={"新快捷短语"}
                  className="h-8 border-transparent bg-transparent px-1 shadow-none focus-visible:border-border"
                  onChange={(event) => setNewPhrase(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") submitNewPhrase();
                  }}
                  placeholder={"添加一句常用的话，回车保存"}
                  value={newPhrase}
                />
              </ItemContent>
              <ItemActions>
                <Button
                  disabled={!newPhrase.trim() || createPhrase.isPending}
                  onClick={submitNewPhrase}
                  size="sm"
                  variant="outline"
                >
                  {createPhrase.isPending ? "保存中…" : "添加"}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        )}
      </PageSection>

      <PageSection
        description={
          "习惯按机器人隔离，只来自你实际发送的消息；未发送的草稿从不记录。"
        }
        settingItem="composer.composer-learning"
        title={"学习习惯"}
      >
        <PageRows>
          <Item size="sm">
            <ItemMedia variant="icon">
              <IconTrash />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{"清空学习习惯"}</ItemTitle>
              <ItemDescription>
                {"删除所有机器人记住的常用输入，立即生效。"}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button
                disabled={clearHabits.isPending}
                onClick={() => clearHabits.mutate(undefined)}
                size="sm"
                variant="outline"
              >
                {clearHabits.isPending ? "清空中…" : "清空"}
              </Button>
            </ItemActions>
          </Item>
        </PageRows>
      </PageSection>

      <SettingsDialog
        description={
          "保存后在对话输入框开头输入 / 触发词即可调用。使用 {{变量}} 或 {{变量|默认值}} 定义可填写字段。"
        }
        dirty={templateDirty}
        footer={
          <>
            <Button
              onClick={closeTemplateDialog}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="prompt-template-save"
              disabled={templateSaving}
              size="sm"
              type="submit"
            >
              {templateSaving ? "保存中…" : "保存"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          if (!open) closeTemplateDialog();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          submitTemplate();
        }}
        open={templateDialogOpen}
        title={editingTemplate ? "编辑提示词模板" : "新建提示词模板"}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="composer-template-slug">{"触发词"}</FieldLabel>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-sm text-muted-foreground">/</span>
              <Input
                aria-invalid={
                  Boolean(templateErrors.slug) &&
                  (templateSubmitted || templateSlug.length > 0)
                }
                aria-label={"触发词"}
                data-testid="prompt-template-slug-input"
                id="composer-template-slug"
                onChange={(event) => {
                  setTemplateSlug(event.target.value);
                  setTemplateServerError(null);
                }}
                placeholder={"例如：review 或 meeting_notes"}
                value={templateSlug}
              />
            </div>
            {(templateSubmitted || templateSlug.length > 0) &&
            templateErrors.slug ? (
              <FieldError>{templateErrors.slug}</FieldError>
            ) : (
              <FieldDescription>
                {"仅支持小写字母、数字、连字符和下划线；/side 为系统保留指令。"}
              </FieldDescription>
            )}
          </Field>

          <Field>
            <FieldLabel htmlFor="composer-template-title">{"标题"}</FieldLabel>
            <Input
              aria-invalid={Boolean(templateErrors.title) && templateSubmitted}
              aria-label={"模板标题"}
              data-testid="prompt-template-title-input"
              id="composer-template-title"
              onChange={(event) => {
                setTemplateTitle(event.target.value);
                setTemplateServerError(null);
              }}
              placeholder={"例如：代码审查清单"}
              value={templateTitle}
            />
            {templateSubmitted && templateErrors.title ? (
              <FieldError>{templateErrors.title}</FieldError>
            ) : null}
          </Field>

          <Field>
            <FieldLabel htmlFor="composer-template-description">
              {"简介（可选）"}
            </FieldLabel>
            <Input
              aria-invalid={
                Boolean(templateErrors.description) && templateSubmitted
              }
              aria-label={"模板简介"}
              data-testid="prompt-template-description-input"
              id="composer-template-description"
              onChange={(event) => {
                setTemplateDescription(event.target.value);
                setTemplateServerError(null);
              }}
              placeholder={"在 / 菜单中展示并参与搜索"}
              value={templateDescription}
            />
            {templateSubmitted && templateErrors.description ? (
              <FieldError>{templateErrors.description}</FieldError>
            ) : null}
          </Field>

          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="composer-template-content">
                {"模板内容"}
              </FieldLabel>
              <span
                className={
                  templateCharCount > PROMPT_TEMPLATE_CONTENT_MAX
                    ? "text-xs font-medium text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {`${templateCharCount} / ${PROMPT_TEMPLATE_CONTENT_MAX}`}
              </span>
            </div>
            <Textarea
              aria-invalid={
                Boolean(templateErrors.content) &&
                (templateSubmitted ||
                  templateCharCount > PROMPT_TEMPLATE_CONTENT_MAX)
              }
              aria-label={"模板内容"}
              className="min-h-32 font-normal"
              data-testid="prompt-template-content-input"
              id="composer-template-content"
              onChange={(event) => {
                setTemplateContent(event.target.value);
                setTemplateServerError(null);
              }}
              placeholder={
                "请基于 {{language|TypeScript}} 代码审查清单评审以下改动，重点关注：{{focus|安全与性能}}。"
              }
              rows={6}
              value={templateContent}
            />
            {(templateSubmitted ||
              templateCharCount > PROMPT_TEMPLATE_CONTENT_MAX) &&
            templateErrors.content ? (
              <FieldError>{templateErrors.content}</FieldError>
            ) : null}
            {detectedVariables.length > 0 ? (
              <div
                className="flex flex-wrap items-center gap-1.5 pt-1"
                data-testid="prompt-template-detected-vars"
              >
                <span className="text-xs text-muted-foreground">
                  {"已识别变量："}
                </span>
                {detectedVariables.map((variable) => (
                  <StatusPill key={variable.name} tone="accent">
                    {variable.defaultValue
                      ? `{{${variable.name}|${variable.defaultValue}}}`
                      : `{{${variable.name}}}`}
                  </StatusPill>
                ))}
              </div>
            ) : null}
          </Field>

          {templateServerError ? (
            <FieldError>{templateServerError}</FieldError>
          ) : null}
        </FieldGroup>
      </SettingsDialog>

      <SettingsDialog
        description={"改完保存后立即对新的输入生效。"}
        dirty={editing !== null && editText !== editing.text}
        footer={
          <>
            <Button
              onClick={() => setEditing(null)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={!editText.trim() || updatePhrase.isPending}
              size="sm"
              type="submit"
            >
              {updatePhrase.isPending ? "保存中…" : "保存"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!editing || !editText.trim() || updatePhrase.isPending) return;
          updatePhrase.mutate(
            { id: editing.id, input: { text: editText.trim() } },
            { onSuccess: () => setEditing(null) },
          );
        }}
        open={editing !== null}
        title={"编辑快捷短语"}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="composer-phrase-edit">{"短语内容"}</FieldLabel>
            <Input
              aria-label={"短语内容"}
              id="composer-phrase-edit"
              onChange={(event) => setEditText(event.target.value)}
              value={editText}
            />
          </Field>
        </FieldGroup>
      </SettingsDialog>
    </PageShell>
  );
}
