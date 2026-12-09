import {
  IconCreditCard,
  IconDeviceDesktop,
  IconDots,
  IconLock,
  IconPlugConnected,
  IconPlus,
  IconSend2,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ConfirmRow } from "@/components/approvals/confirm-row";
import { ConfirmationPages } from "@/components/approvals/confirmation-pages";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  BotPermissionsAbout,
  BotPermissionsSection,
} from "@/components/settings/bot-permissions";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  addConfirmRule,
  confirmKeys,
  confirmPrefsQueryOptions,
  deleteConfirmRule,
  setConfirmPref,
  useConfirmationPage,
} from "@/lib/confirmations";
import { agoText } from "@/lib/im";
import {
  CONFIRM_CATEGORIES,
  CONFIRM_CATEGORY_INFO,
  CONFIRM_MODE_LABEL,
  type ConfirmCategory,
  type ConfirmMode,
  type ConfirmPrefView,
} from "../../../../../shared/confirmations";

export const Route = createFileRoute("/_authed/settings/approvals")({
  component: ApprovalPrefsPage,
});

const ICON: Record<ConfirmCategory, typeof IconSend2> = {
  message: IconSend2,
  delete: IconTrash,
  purchase: IconCreditCard,
  device: IconDeviceDesktop,
  admin: IconPlugConnected,
};

const CATEGORY_ITEMS = Object.fromEntries(
  CONFIRM_CATEGORIES.map((c) => [c, CONFIRM_CATEGORY_INFO[c].label]),
) as Record<ConfirmCategory, string>;
const MODE_ITEMS = CONFIRM_MODE_LABEL;

/**
 * 设置 → 机器人 → 权限与审批（DESIGN.md §58 + §97）：每个机器人的权限（请求批准 / 完全访问）；哪些事先问我、哪些直接做；用自己的话写的规则；最近的确认记录。
 * 机器人每轮都读这里，用户在聊天里说「以后 X 不用问我」时机器人也会写进来。
 */
function ApprovalPrefsPage() {
  const queryClient = useQueryClient();
  const data = useQuery(confirmPrefsQueryOptions());
  const pages = useConfirmationPage("recent");
  const recent = pages.query;
  const refreshHistory = useAsyncAction(
    () => recent.refetch({ throwOnError: true }),
    { errorToast: (error) => error.message },
  );
  const bots = useQuery(agentListQueryOptions());
  const botName = useMemo(
    () => new Map((bots.data ?? []).map((bot) => [bot.id, bot.name])),
    [bots.data],
  );
  const [hiddenRule, setHiddenRule] = useState<string | null>(null);
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
  const [ruleText, setRuleText] = useState("");
  const [ruleCategory, setRuleCategory] = useState<ConfirmCategory>("message");
  const [ruleMode, setRuleMode] = useState<ConfirmMode>("auto");
  const [ruleKeywords, setRuleKeywords] = useState("");

  function openRuleDialog() {
    setRuleText("");
    setRuleCategory("message");
    setRuleMode("auto");
    setRuleKeywords("");
    setRuleDialogOpen(true);
  }
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: confirmKeys.all });

  async function removeRule(id: string, text: string) {
    const ok = await confirmDialog({
      title: "删除这条规则？",
      description: `「${text}」删除后，机器人按这一类的偏好处理。`,
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    setHiddenRule(id);
    try {
      await deleteConfirmRule(id);
      await refresh();
      toast.success("已删除规则");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
    } finally {
      setHiddenRule(null);
    }
  }

  const rules = (data.data?.rules ?? []).filter(
    (rule) => rule.id !== hiddenRule,
  );
  return (
    <PageShell
      description="机器人做有后果的事之前——对外发消息、删除东西、付款购买、操作你的电脑——按这里决定先问你还是直接做。问的时候聊天里会出一张确认卡片，点「确认」它才继续；若通过微信 / QQ / 飞书 / Telegram 对话，也可直接回复「允许」或「拒绝」远程审批。你在聊天里说「以后 X 不用问我」，机器人也会记到这里。"
      title="权限与审批"
    >
      <BotPermissionsSection />
      {data.isPending ? (
        <PageSkeleton rows={4} />
      ) : data.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void data.refetch()}
              size="sm"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={data.error.message}
          title="审批偏好暂时无法读取"
        />
      ) : (
        <>
          <PageSection
            description="所有机器人共用。单独设过权限的机器人，「操作你的电脑」按它自己的权限来。"
            settingItem="permissions.confirm-prefs"
            title="哪些事先问我"
          >
            <PageRows>
              {(data.data?.prefs ?? []).map((pref, index) => (
                <div key={pref.category}>
                  {index > 0 ? <Separator /> : null}
                  <PrefRow pref={pref} onSaved={refresh} />
                </div>
              ))}
            </PageRows>
          </PageSection>

          <PageSection
            action={
              <Button
                data-testid="rule-open-dialog-btn"
                onClick={openRuleDialog}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconPlus className="size-3.5" />
                {"添加规则"}
              </Button>
            }
            description="用你自己的话写一条规则，精准覆盖某一类动作或特定联系人/目录；聊天里让机器人「以后 X 不用问我」也会记到这里。"
            settingItem="permissions.confirm-rules"
            title={rules.length ? `你的规则 · ${rules.length}` : "你的规则"}
          >
            {rules.length ? (
              <PageRows>
                {rules.map((rule, index) => {
                  const Icon = ICON[rule.category];
                  return (
                    <div key={rule.id}>
                      {index > 0 ? <Separator /> : null}
                      <Item data-testid="confirm-rule" size="sm">
                        <ItemMedia variant="icon">
                          <Icon className="size-4" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle className="flex flex-wrap items-center gap-2">
                            <span>{`「${rule.text}」`}</span>
                            <StatusPill
                              tone={rule.mode === "ask" ? "warn" : "ok"}
                            >
                              {CONFIRM_MODE_LABEL[rule.mode]}
                            </StatusPill>
                            <StatusPill tone="neutral">
                              {CONFIRM_CATEGORY_INFO[rule.category].label}
                            </StatusPill>
                            {rule.keywords.length ? (
                              <StatusPill tone="neutral">
                                {`涉及 ${rule.keywords.join("、")}`}
                              </StatusPill>
                            ) : null}
                          </ItemTitle>
                          <ItemDescription>
                            {`${rule.source === "bot" ? `${botName.get(rule.agentId ?? "") ?? "机器人"}记下的` : "你写的"} · ${agoText(rule.createdAt)}`}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={
                                <Button
                                  aria-label="这条规则的更多操作"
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
                              className="glass-pop w-[160px] p-1.5"
                            >
                              <DropdownMenuItem
                                className="glass-mi is-danger"
                                onClick={() =>
                                  void removeRule(rule.id, rule.text)
                                }
                              >
                                <IconTrash className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {"删除…"}
                                </span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </ItemActions>
                      </Item>
                    </div>
                  );
                })}
              </PageRows>
            ) : (
              <PageEmpty>
                {
                  "还没有自定义规则。点右上角「添加规则」，或在聊天里跟机器人说「以后给张三发微信不用问我」。"
                }
              </PageEmpty>
            )}
          </PageSection>

          <PageSection
            settingItem="permissions.confirm-recent"
            title="最近的确认"
          >
            {recent.isPending ? (
              <PageSkeleton rows={2} />
            ) : recent.isError && !recent.data ? (
              <ErrorCard
                title="确认记录暂时读不到"
                detail={recent.error.message}
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    feedback="refresh"
                    state={refreshHistory.state}
                    onClick={() => void refreshHistory.run()}
                  >
                    重试
                  </Button>
                }
              />
            ) : (recent.data?.requests ?? []).length ? (
              <PageRows>
                {(recent.data?.requests ?? []).map((request, index) => (
                  <div key={request.id}>
                    {index > 0 ? <Separator /> : null}
                    <ConfirmRow
                      botName={botName.get(request.agentId) ?? "机器人"}
                      onDecided={refresh}
                      request={request}
                    />
                  </div>
                ))}
              </PageRows>
            ) : (
              <PageEmpty>
                {
                  "还没有确认过什么。机器人要做有后果的事时，卡片会出现在聊天里，也会记在这里。"
                }
              </PageEmpty>
            )}
            <ConfirmationPages {...pages} />
          </PageSection>
        </>
      )}
      <BotPermissionsAbout />
      <RuleDialog
        category={ruleCategory}
        keywords={ruleKeywords}
        mode={ruleMode}
        onAdded={refresh}
        onCategoryChange={setRuleCategory}
        onKeywordsChange={setRuleKeywords}
        onModeChange={setRuleMode}
        onOpenChange={setRuleDialogOpen}
        onTextChange={setRuleText}
        open={ruleDialogOpen}
        text={ruleText}
      />
    </PageShell>
  );
}

function PrefRow({
  pref,
  onSaved,
}: {
  pref: ConfirmPrefView;
  onSaved: () => Promise<unknown>;
}) {
  const [optimistic, setOptimistic] = useState<ConfirmMode | null>(null);
  const mode = optimistic ?? pref.mode;
  const Icon = ICON[pref.category];
  async function choose(next: ConfirmMode) {
    if (next === mode || pref.locked) return;
    setOptimistic(next);
    try {
      await setConfirmPref(pref.category, next, null);
      await onSaved();
      toast.success(`「${pref.label}」改成${CONFIRM_MODE_LABEL[next]}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败");
    } finally {
      setOptimistic(null);
    }
  }
  return (
    <Item data-category={pref.category} data-testid="confirm-pref" size="sm">
      <ItemMedia variant="icon">
        <Icon className="size-4" />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{pref.label}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          <span>{pref.description}</span>
          {pref.locked ? (
            <span className="mt-1 block text-xs text-muted-foreground">
              <IconLock className="mr-1 inline size-3 align-[-1px]" />
              {`${pref.label}一律先问你，这是安全底线，不能关。`}
            </span>
          ) : pref.note ? (
            <span className="mt-1 block text-xs text-muted-foreground">
              {`你说过：「${pref.note}」`}
            </span>
          ) : null}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="shrink-0">
        {/* biome-ignore lint/a11y/useSemanticElements: .sg-segmented 内联分段按钮组不使用 fieldset 默认边框与块级布局 */}
        <div
          aria-label={`${pref.label}：先问我还是直接做`}
          className="sg-segmented"
          role="group"
        >
          {(["ask", "auto"] as const).map((value) => (
            <button
              aria-pressed={mode === value}
              className={cn(
                "sg-segmented-item",
                mode === value && "is-selected",
              )}
              data-testid={`pref-${pref.category}-${value}`}
              disabled={pref.locked && value === "auto"}
              key={value}
              onClick={() => void choose(value)}
              title={
                pref.locked && value === "auto"
                  ? `${pref.label}一律先问你`
                  : undefined
              }
              type="button"
            >
              {CONFIRM_MODE_LABEL[value]}
            </button>
          ))}
        </div>
      </ItemActions>
    </Item>
  );
}

function RuleDialog({
  open,
  onOpenChange,
  text,
  onTextChange,
  category,
  onCategoryChange,
  mode,
  onModeChange,
  keywords,
  onKeywordsChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string;
  onTextChange: (next: string) => void;
  category: ConfirmCategory;
  onCategoryChange: (next: ConfirmCategory) => void;
  mode: ConfirmMode;
  onModeChange: (next: ConfirmMode) => void;
  keywords: string;
  onKeywordsChange: (next: string) => void;
  onAdded: () => Promise<unknown>;
}) {
  const words = keywords
    .split(/[\s,，、]+/)
    .map((k) => k.trim())
    .filter(Boolean);
  const blocked =
    CONFIRM_CATEGORY_INFO[category].locked === true && mode === "auto";
  const add = useAsyncAction(
    async () => {
      await addConfirmRule({
        text: text.trim(),
        category,
        mode,
        ...(words.length ? { keywords: words } : {}),
      });
      await onAdded();
      toast.success("已添加规则");
      onOpenChange(false);
    },
    { errorToast: (error) => error.message },
  );
  const valid = text.trim().length > 0 && !blocked;
  const dirty = Boolean(text.trim() || keywords.trim());

  return (
    <SettingsDialog
      className="max-w-lg"
      description={"用你自己的话描述什么时候要问你、什么时候可直接做。"}
      dirty={dirty}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            size="sm"
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="rule-add"
            disabled={!valid}
            feedback="add"
            state={add.state}
            type="submit"
          >
            {"添加"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && add.state !== "pending") void add.run();
      }}
      open={open}
      title={"添加审批规则"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="approval-rule-text">{"规则内容"}</FieldLabel>
          <Textarea
            aria-label="用你自己的话写一条规则"
            className="min-h-[76px]"
            data-testid="rule-text"
            id="approval-rule-text"
            maxLength={300}
            onChange={(event) => onTextChange(event.target.value)}
            placeholder={
              "用你自己的话写，比如「给张三发微信不用问我」「删除下载文件夹里的东西不用问」"
            }
            value={text}
          />
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="approval-rule-category">
              {"动作类型"}
            </FieldLabel>
            <Select
              items={CATEGORY_ITEMS}
              onValueChange={(next) =>
                next && onCategoryChange(next as ConfirmCategory)
              }
              value={category}
            >
              <SelectTrigger
                aria-label="属于哪一类"
                id="approval-rule-category"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CONFIRM_CATEGORIES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {CATEGORY_ITEMS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor="approval-rule-mode">{"处理方式"}</FieldLabel>
            <Select
              items={MODE_ITEMS}
              onValueChange={(next) =>
                next && onModeChange(next as ConfirmMode)
              }
              value={mode}
            >
              <SelectTrigger
                aria-label="先问我还是直接做"
                id="approval-rule-mode"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["ask", "auto"] as const).map((value) => (
                  <SelectItem key={value} value={value}>
                    {MODE_ITEMS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="approval-rule-keywords">
            {"涉及的对象（可选）"}
          </FieldLabel>
          <Input
            aria-label="涉及的人或东西（可选）"
            data-testid="rule-keywords"
            id="approval-rule-keywords"
            maxLength={120}
            onChange={(event) => onKeywordsChange(event.target.value)}
            placeholder={"多个用顿号或逗号分隔，例如：张三、下载文件夹"}
            value={keywords}
          />
          <FieldDescription>
            {blocked
              ? `${CONFIRM_CATEGORY_INFO[category].label}一律先问你，不能设成直接做。`
              : words.length
                ? `执行时内容里同时出现「${words.join("」「")}」才按这条来；「先问我」的规则优先。`
                : "不填「涉及」= 整一类都按这条来（等于改上面这一类的偏好）。"}
          </FieldDescription>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}
