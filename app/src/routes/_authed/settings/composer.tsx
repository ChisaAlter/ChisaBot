import {
  IconArrowDown,
  IconArrowUp,
  IconBulb,
  IconKeyboard,
  IconPlus,
  IconSparkles,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { SettingsDialog } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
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
import { toast } from "@/components/ui/toast";
import {
  clearComposerHabitsMutationOptions,
  createQuickPhraseMutationOptions,
  deleteQuickPhraseMutationOptions,
  reorderQuickPhrasesMutationOptions,
  updateComposerSettingsMutationOptions,
  updateQuickPhraseMutationOptions,
} from "@/lib/composer/mutations";
import {
  composerSettingsQueryOptions,
  type QuickPhrase,
  quickPhrasesQueryOptions,
} from "@/lib/composer/queries";

export const Route = createFileRoute("/_authed/settings/composer")({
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
  const clearHabits = useMutation(
    clearComposerHabitsMutationOptions(queryClient),
  );
  const [newPhrase, setNewPhrase] = useState("");
  const [editing, setEditing] = useState<QuickPhrase | null>(null);
  const [editText, setEditText] = useState("");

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
