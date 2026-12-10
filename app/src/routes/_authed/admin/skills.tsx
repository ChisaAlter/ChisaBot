import { IconFileText, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as React from "react";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell, PageSkeleton } from "@/components/layout/page-shell";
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
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { useBotNames } from "@/lib/agents/bot-names";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { pageHead } from "@/lib/page-title";
import {
  removeSkillMutationOptions,
  saveSkillMutationOptions,
  setPluginGrantMutationOptions,
} from "@/lib/plugins/mutations";
import { pluginsPageQueryOptions } from "@/lib/plugins/queries";

/**
 * The deployment's skills: named instructions a person invokes with `/` and a Bot follows.
 *
 * Its own screen rather than a tab on Plugins, because a skill is not a connector. It adds no
 * capability at all — it can only ask a Bot to use tools that Bot was already granted, and every one
 * of those calls is still decided, policy-checked and audited. That is why anybody may write one for
 * themselves on their own Skills page, while adding an MCP server stays an administrator's decision.
 * Sitting in a list of vendors made it look like a third kind of thing a Bot could reach.
 */
export const Route = createFileRoute("/_authed/admin/skills")({
  head: () => pageHead("共享技能管理"),
  component: RouteComponent,
});

const EMPTY_DRAFT = { slug: "", title: "", summary: "", instructions: "" };

function RouteComponent() {
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const { data: agents } = useQuery(agentListQueryOptions());
  const nameFor = useBotNames();

  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);

  const report = { onError: (thrown: Error) => setError(thrown.message) };
  const saveSkill = useMutation({
    ...saveSkillMutationOptions(queryClient),
    ...report,
    onSuccess: () => {
      setDraft(EMPTY_DRAFT);
      setWriting(false);
      setError(null);
    },
  });
  const removeSkill = useMutation({
    ...removeSkillMutationOptions(queryClient),
    ...report,
  });
  const setGrant = useMutation({
    ...setPluginGrantMutationOptions(queryClient),
    ...report,
  });

  const bots = (agents ?? []).map((agent: { id: string }) => ({
    id: agent.id,
    name: nameFor(agent.id),
  }));
  const skills = plugins.data?.skills ?? [];

  const dirty = Boolean(
    draft.slug || draft.title || draft.summary || draft.instructions,
  );

  async function confirmRemove(slug: string, title: string) {
    const ok = await confirmDialog({
      title: `移除共享技能「${title || slug}」？`,
      description: "移除后，所有人将无法再通过 / 调用这个共享技能。",
      confirmLabel: "移除",
      destructive: true,
    });
    if (!ok) return;
    removeSkill.mutate(slug);
  }

  return (
    <PageShell
      action={
        <Button
          onClick={() => {
            setDraft(EMPTY_DRAFT);
            setError(null);
            setWriting(true);
          }}
          type="button"
        >
          <IconPlus />
          {"编写技能"}
        </Button>
      }
      description={
        "给这个部署里所有人用的技能，任何人都能用 / 加名字调用。技能不会给机器人新能力，只是告诉它怎么用已有的。"
      }
      backButton={{ label: "技能", linkProps: { to: "/settings/skills" } }}
      title={"共享技能管理"}
    >
      {error ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => setError(null)}
              size="sm"
              variant="outline"
            >
              {"关闭"}
            </Button>
          }
          description={error}
          title="操作未能完成"
        />
      ) : null}

      <PageSection
        description={"给整个部署写的技能。每个人自己的技能在 设置 → 技能 里。"}
        title={"已安装"}
      >
        {/* A read that failed says so; `isPending` goes false on it too, and it is not "none". */}
        {plugins.isPending ? (
          <PageSkeleton />
        ) : !plugins.data ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void plugins.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={
              plugins.error instanceof Error
                ? plugins.error.message
                : "无法加载技能。"
            }
            title="共享技能暂时无法读取"
          />
        ) : skills.length === 0 ? (
          <PageEmpty>{"暂无技能。"}</PageEmpty>
        ) : (
          <PageRows>
            {skills.map((skill, index) => (
              <React.Fragment key={skill.slug}>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconFileText className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      <code className="font-mono text-foreground/80 text-xs">
                        /{skill.slug}
                      </code>{" "}
                      {skill.title}
                    </ItemTitle>
                    <ItemDescription>{skill.summary}</ItemDescription>
                    {/* A set, so it wraps onto its own line rather than crowding the title. */}
                    <ItemFooter>
                      <div className="flex flex-wrap gap-2">
                        {bots.map((bot) => {
                          const held = skill.grantedTo.includes(bot.id);
                          return (
                            <Button
                              key={bot.id}
                              onClick={() =>
                                setGrant.mutate({
                                  agentId: bot.id,
                                  granted: !held,
                                  kind: "skill",
                                  ref: skill.slug,
                                })
                              }
                              size="sm"
                              type="button"
                              variant={held ? "default" : "outline"}
                            >
                              {bot.name}
                            </Button>
                          );
                        })}
                      </div>
                    </ItemFooter>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      onClick={() =>
                        void confirmRemove(skill.slug, skill.title)
                      }
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {"移除"}
                    </Button>
                  </ItemActions>
                </Item>
                {index !== skills.length - 1 && <Separator />}
              </React.Fragment>
            ))}
          </PageRows>
        )}
      </PageSection>

      <SettingsDialog
        description={
          "标识名是用户输入 / 后紧跟的命令名，触发时会自动将下方指令加入本次对话。共享技能可供所有成员调用，由你决定授权给哪些机器人使用。"
        }
        dirty={dirty}
        error={error}
        footer={
          <>
            <Button
              onClick={() => {
                setWriting(false);
                setDraft(EMPTY_DRAFT);
                setError(null);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={
                !(draft.slug && draft.title && draft.instructions) ||
                saveSkill.isPending
              }
              size="sm"
              type="submit"
            >
              {saveSkill.isPending ? "安装中…" : "安装技能"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          setWriting(open);
          if (!open) {
            setDraft(EMPTY_DRAFT);
            setError(null);
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (
            !(draft.slug && draft.title && draft.instructions) ||
            saveSkill.isPending
          )
            return;
          // Admin-authored skills are the deployment's; a person's own are made elsewhere.
          // 只有保存成功才清空草稿、关窗（失败时整篇指令必须留下来）。
          saveSkill.mutate({ ...draft, global: true });
        }}
        open={writing}
        title={"为部署编写技能"}
      >
        <FieldGroup>
              <Field>
                <FieldLabel htmlFor="skill-slug">{"标识名"}</FieldLabel>
                <Input
                  id="skill-slug"
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      slug: event.target.value,
                    }))
                  }
                  placeholder="standup-notes"
                  value={draft.slug}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="skill-title">{"标题"}</FieldLabel>
                <Input
                  id="skill-title"
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      title: event.target.value,
                    }))
                  }
                  placeholder={"标题"}
                  value={draft.title}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="skill-summary">{"摘要"}</FieldLabel>
                <Input
                  id="skill-summary"
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      summary: event.target.value,
                    }))
                  }
                  placeholder={"一行"}
                  value={draft.summary}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="skill-instructions">{"指令"}</FieldLabel>
                <Textarea
                  className="h-28 font-mono text-sm"
                  id="skill-instructions"
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      instructions: event.target.value,
                    }))
                  }
                  placeholder={"当使用此技能时，机器人应该做什么。"}
                  value={draft.instructions}
                />
              </Field>
            </FieldGroup>
      </SettingsDialog>
    </PageShell>
  );
}
