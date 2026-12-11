import {
  IconExternalLink,
  IconMessage,
  IconPencil,
  IconRefresh,
  IconStar,
  IconStarFilled,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useRef, useState } from "react";
import { AbstractAvatar } from "@/components/agents/abstract-avatar";
import {
  BotCoreReadinessAlert,
  BotCoreSelector,
} from "@/components/agents/bot-core-selector";
import { BotModelSelector } from "@/components/agents/bot-model-selector";
import { BotProfileForm } from "@/components/agents/bot-profile-form";
import { BotSubagentsSection } from "@/components/agents/bot-subagents-section";
import { DeleteBotDialog } from "@/components/agents/delete-bot-dialog";
import {
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { runWithPageLoader } from "@/components/ui/page-loader";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  botCoreQueryOptions,
  coreReadinessTone,
} from "@/lib/agent-core/queries";
import { resolveBotModelMode } from "@/lib/agent-core/selectors";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import {
  resetBotMutationOptions,
  setBotNotifyMutationOptions,
  setBotPausedMutationOptions,
} from "@/lib/bot-lifecycle/mutations";
import {
  type ActivityItem,
  type BotNotify,
  botActivityQueryOptions,
  botLifecycleQueryOptions,
  botResetPlanQueryOptions,
  type ResetPlan,
} from "@/lib/bot-lifecycle/queries";
import { useBotChat } from "@/lib/channels/bot-chat";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { smoothScrollIntoView } from "@/lib/motion";
import { useMainBot } from "@/lib/settings/message-list";
import { queryClient as sharedQueryClient } from "@/query-client";
import { ActivityRow } from "./activity";
import { BotFilesAndPagesSection } from "./files-section";
import { HandoffPanel } from "./handoff-panel";
import { BotLibrarySection } from "./library-section";

/*
 * 机器人资料页（/bots/:id，DESIGN.md §47，2026-10-14 用户：「机器人资料页做的太垃圾了。要简洁高效」）。
 *
 *   头部：头像 · 名字 · 一行状态（职责 · 模型 · 运行中/已暂停）· 右边 开始聊天 / 编辑 / 删除
 *   资料：名称 · 职责 · 它做什么，点「编辑」原地变成和新建同一张表（头像 · 名称 · 职责 · 它做什么，§81），一次保存
 *   运行：模型 · 暂停 · 通知
 *   任务：只在有任务时出现（进行中 / 已计划 / 最近完成合成一张卡）
 *   底部一行：重置…
 *
 * 去掉了：页头的空话说明、重复的头像和职责、「已暂停，轻点以恢复」大按钮（状态在头部、开关在「运行」）、
 * 三个常年空着的任务分区、对所有机器人生效的「更新发到哪里」（搬到通知页）、「消息 xx」行（头部有开始聊天）。
 */

const NOTIFY_LABEL: Record<BotNotify, string> = {
  all: "全部",
  needs_input: "仅在需要我时",
  none: "不通知（只显示角标）",
};

/** 重置会删的每一类，中文计数；没有的类不列。 */
function resetLines(plan: ResetPlan): string[] {
  const lines: [number, string][] = [
    [plan.conversations, "个对话"],
    [plan.schedules, "个定时任务"],
    [plan.responsibilities, "项职责"],
    [plan.followUps, "个定时跟进"],
    [plan.standingApprovals, "条长期授权"],
  ];
  return lines
    .filter(([count]) => count > 0)
    .map(([count, what]) => `${count} ${what}`);
}

function ResetDialog({
  agent,
  onOpenChange,
  open,
}: {
  agent: AgentProfile;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const plan = useQuery({
    ...botResetPlanQueryOptions(agent.id),
    enabled: open,
  });
  const reset = useMutation(resetBotMutationOptions(sharedQueryClient));
  const lines = plan.data ? resetLines(plan.data) : [];
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`重置「${agent.name}」？`}</DialogTitle>
          <DialogDescription>
            {"只删除你和它之间的内容，不影响别人。删除后无法恢复。"}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4 overflow-y-auto">
          {plan.isPending ? (
            <PageSkeleton rows={2} />
          ) : plan.error ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  disabled={plan.isFetching}
                  onClick={() => void plan.refetch()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {plan.isFetching ? "重试中…" : "重试"}
                </Button>
              }
              description={"刷新一下再试。"}
              detail={plan.error instanceof Error ? plan.error.message : undefined}
              title={"无法计算重置会删除的内容。"}
            />
          ) : (
            <div className="grid gap-2 text-sm">
              {lines.length === 0 ? (
                <p>{"没有可以删除的内容。"}</p>
              ) : (
                <>
                  <p>{"将删除："}</p>
                  <ul className="list-disc pl-5">
                    {lines.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </>
              )}
              {plan.data.sharedConversationsKept > 0 ? (
                <p className="text-muted-foreground">
                  {`${plan.data.sharedConversationsKept} 个和别人共享的对话会保留。`}
                </p>
              ) : null}
              <p className="text-muted-foreground">
                {"你直接告诉它要记住的内容会保留。"}
              </p>
            </div>
          )}
          {reset.error ? (
            <p className="mt-2 break-words text-destructive text-sm [overflow-wrap:anywhere]" role="alert">
              {reset.error.message}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button
            onClick={() => onOpenChange(false)}
            size="sm"
            variant="outline"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!plan.data || lines.length === 0 || reset.isPending}
            onClick={() => {
              // 重置要分几步删数据：DESIGN.md §1 ③，整页加载层。
              onOpenChange(false);
              void runWithPageLoader(
                {
                  title: "正在重置机器人…",
                  description: "正在删除它的数据并恢复到初始状态，请稍候。",
                  successText: "已重置",
                  errorTitle: "重置失败",
                },
                () => reset.mutateAsync(agent.id),
              ).catch(() => undefined);
            }}
            size="sm"
            variant="destructive"
          >
            {"删除并重置"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 头部那一行状态：核心引擎 · 模型 · 运行中 / 已暂停（职责就在下面「资料」卡里，不重复）。 */
function StatusLine({
  agent,
  isMain,
}: {
  agent: AgentProfile;
  isMain: boolean;
}) {
  const isLocalManagedBot = agent.builtIn || !agent.endpoint;
  const queryClient = useQueryClient();
  const lifecycle = useQuery(botLifecycleQueryOptions(agent.id));
  const core = useQuery({
    ...botCoreQueryOptions(agent.id),
    enabled: Boolean(agent.id) && isLocalManagedBot,
  });
  const model = useQuery(agentModelQueryOptions(agent.id));
  const catalog = useQuery(modelCatalogQueryOptions());
  const summaryUpdatedAt =
    queryClient.getQueryState(agentKeys.detail(agent.id))?.dataUpdatedAt ??
    queryClient.getQueryState(agentKeys.botRouteDetail(agent.id))
      ?.dataUpdatedAt;

  const coreBadge =
    !core.isError && core.data?.available
      ? {
          name: core.data.effectiveName,
          tone: coreReadinessTone(core.data.readiness.status),
          modelMode: core.data.modelMode,
          providerModelLabel: core.data.providerModelLabel,
        }
      : agent.coreEngine
        ? {
            name: agent.coreEngine.effectiveName,
            tone: core.isError
              ? ("warn" as const)
              : coreReadinessTone(agent.coreEngine.readinessStatus),
            modelMode: agent.coreEngine.modelMode,
            providerModelLabel: null,
          }
        : null;

  const modelMode = resolveBotModelMode(
    isLocalManagedBot,
    core,
    agent.coreEngine,
    summaryUpdatedAt,
  );
  const modelId = model.data?.available ? model.data.model : null;
  const modelLabel =
    modelMode.kind === "provider_managed"
      ? (modelMode.providerModelLabel ?? "由提供方管理")
      : modelMode.kind === "loading" || modelMode.kind === "error"
        ? null
        : modelId
          ? (catalog.data?.models.find((entry) => entry.id === modelId)
              ?.label ?? modelId)
          : model.data && !model.data.available
            ? "外部机器人"
            : null;
  const paused = lifecycle.data?.paused;
  return (
    <span className="bp-status">
      {coreBadge ? (
        <StatusPill
          className="h-[22px] shrink-0 text-[11.5px]"
          data-testid="profile-core-badge"
          dot
          tone={coreBadge.tone}
        >
          {`核心：${coreBadge.name}`}
        </StatusPill>
      ) : null}
      {modelLabel ? (
        <span className="bp-status-item" title={modelId ?? undefined}>
          {modelLabel}
        </span>
      ) : null}
      {paused === undefined ? null : (
        <span
          className={
            paused
              ? "bp-status-item bp-state is-paused"
              : "bp-status-item bp-state"
          }
        >
          <span aria-hidden className="bp-state-dot" />
          {paused ? "已暂停" : "运行中"}
        </span>
      )}
      {isMain ? (
        <StatusBadge
          data-testid="profile-primary-badge"
          icon={<IconStarFilled className="size-2.5" />}
          size="xs"
          tone="warn"
        >
          {"主机器人"}
        </StatusBadge>
      ) : null}
    </span>
  );
}

/** 资料：看的时候是三行，点「编辑」就地变成和新建一样的表单（BotProfileForm，DESIGN.md §81），一次保存。 */
export function IdentityCard({
  agent,
  editing,
  setEditing,
  firstFieldRef,
}: {
  agent: AgentProfile;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  firstFieldRef: React.RefObject<HTMLInputElement | null>;
}) {
  const [expanded, setExpanded] = useState(false);

  if (editing) {
    return (
      <Card className="bp-card">
        <ContentEnter key="edit">
          <BotProfileForm
            agent={agent}
            firstFieldRef={firstFieldRef}
            onCancel={() => setEditing(false)}
            onSaved={() => setEditing(false)}
            variant="card"
          />
        </ContentEnter>
      </Card>
    );
  }

  const long =
    agent.roleDescription.length > 160 ||
    agent.roleDescription.split("\n").length > 3;
  return (
    <Card className="bp-card">
      <ContentEnter key="read">
        <div className="bp-row">
          <span className="bp-label">{"名称"}</span>
          <span className="bp-value" data-private="">
            {agent.name}
          </span>
        </div>
        <div className="bp-row">
          <span className="bp-label">{"职责"}</span>
          <span className="bp-value">{agent.title}</span>
        </div>
        <div className="bp-row is-block">
          <span className="bp-label">{"它做什么"}</span>
          <p
            className={
              expanded || !long
                ? long
                  ? "bp-prompt ch-content-enter"
                  : "bp-prompt"
                : "bp-prompt is-clamped ch-content-enter"
            }
            key={expanded ? "expanded" : "clamped"}
          >
            {agent.roleDescription}
          </p>
          {long ? (
            <button
              aria-expanded={expanded}
              className="bp-more"
              onClick={() => setExpanded((v) => !v)}
              type="button"
            >
              {expanded ? "收起" : "展开全部"}
            </button>
          ) : null}
        </div>
      </ContentEnter>
    </Card>
  );
}

/** 运行：核心引擎 · 模型 · 暂停 · 通知（· 浏览器通知还没开时）。 */
function RunCard({ agent }: { agent: AgentProfile }) {
  const isLocalManagedBot = agent.builtIn || !agent.endpoint;
  const queryClient = useQueryClient();
  const lifecycle = useQuery(botLifecycleQueryOptions(agent.id));
  const core = useQuery({
    ...botCoreQueryOptions(agent.id),
    enabled: Boolean(agent.id) && isLocalManagedBot,
  });
  const pause = useMutation(setBotPausedMutationOptions(sharedQueryClient));
  const notify = useMutation(setBotNotifyMutationOptions(sharedQueryClient));
  const [permission, setPermission] = useState<string>(() => {
    try {
      return typeof Notification === "undefined"
        ? "unsupported"
        : Notification.permission;
    } catch {
      return "unsupported";
    }
  });
  const summaryUpdatedAt =
    queryClient.getQueryState(agentKeys.detail(agent.id))?.dataUpdatedAt ??
    queryClient.getQueryState(agentKeys.botRouteDetail(agent.id))
      ?.dataUpdatedAt;
  const modelMode = resolveBotModelMode(
    isLocalManagedBot,
    core,
    agent.coreEngine,
    summaryUpdatedAt,
  );
  return (
    <PageRows className="bp-card">
      {isLocalManagedBot ? (
        <>
          <SettingsRow
            actions={
              <div className="bp-model">
                <BotCoreSelector agentId={agent.id} bare showAlert={false} />
              </div>
            }
            className="bp-srow"
            description={
              "决定驱动此机器人对话的主执行引擎；切换后下一轮生效，历史对话与记忆自动衔接。"
            }
            kind="control"
            title={"核心引擎"}
          />
          <Separator />
        </>
      ) : null}
      {modelMode.kind === "provider_managed" ? (
        <SettingsRow
          actions={
            <div
              className="flex flex-wrap items-center justify-end gap-2"
              data-testid="bot-model-provider-managed"
            >
              <StatusPill className="font-mono text-[11.5px]" tone="neutral">
                {modelMode.providerModelLabel || "由提供方管理"}
              </StatusPill>
              <Button
                nativeButton={false}
                render={<Link to="/settings/agent-providers" />}
                size="sm"
                variant="ghost"
              >
                {"去提供方配置 →"}
              </Button>
            </div>
          }
          className="bp-srow"
          description={`由当前核心引擎「${modelMode.effectiveName}」的配置管理，可在智能体提供方页覆盖。`}
          kind="control"
          title={"模型"}
        />
      ) : modelMode.kind === "loading" ? (
        <SettingsRow
          actions={
            <div className="bp-model" data-testid="bot-model-mode-loading">
              <p className="py-1 text-xs text-muted-foreground" role="status">
                {"加载模型配置…"}
              </p>
            </div>
          }
          className="bp-srow"
          description={"正在确认当前核心引擎的模型管理方式…"}
          kind="control"
          title={"模型"}
        />
      ) : modelMode.kind === "error" ? (
        <SettingsRow
          actions={
            <div
              className="flex flex-wrap items-center justify-end gap-2"
              data-testid="bot-model-mode-error"
            >
              <p className="text-xs text-muted-foreground">
                {"暂无法确认模型配置。"}
              </p>
              <Button
                onClick={() => void core.refetch()}
                size="xs"
                type="button"
                variant="ghost"
              >
                {"重新加载"}
              </Button>
            </div>
          }
          className="bp-srow"
          description={"核心引擎状态加载失败，暂无法确认模型是否由提供方管理。"}
          kind="control"
          title={"模型"}
        />
      ) : (
        <SettingsRow
          actions={
            <div className="bp-model">
              <BotModelSelector agentId={agent.id} bare />
            </div>
          }
          className="bp-srow"
          description={"与聊天输入框同步，下一轮使用所选模型。"}
          kind="control"
          title={"模型"}
        />
      )}
      {lifecycle.isPending ? (
        <div className="bp-srow-skel">
          <PageSkeleton rows={2} />
        </div>
      ) : lifecycle.error ? (
        <div className="px-5 py-4">
          <ErrorCard
            action={
              <Button
                className="mt-2"
                disabled={lifecycle.isFetching}
                onClick={() => void lifecycle.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {lifecycle.isFetching ? "重试中…" : "重试"}
              </Button>
            }
            description={"刷新一下再试。"}
            detail={
              lifecycle.error instanceof Error
                ? lifecycle.error.message
                : undefined
            }
            title={"无法加载运行状态。"}
          />
        </div>
      ) : (
        <>
          <Separator />
          <SettingsRow
            checked={lifecycle.data.paused}
            className="bp-srow is-inline"
            description={"暂停后，定时任务、长期任务和后台工作都不再运行。"}
            disabled={pause.isPending}
            kind="toggle"
            onCheckedChange={(paused) =>
              pause.mutate({ agentId: agent.id, paused })
            }
            switchLabel={"暂停"}
            title={"暂停"}
          />
          <Separator />
          <SettingsRow
            actions={
              <Select
                disabled={notify.isPending}
                items={NOTIFY_LABEL}
                onValueChange={(next) =>
                  next &&
                  notify.mutate({
                    agentId: agent.id,
                    notify: next as BotNotify,
                  })
                }
                value={lifecycle.data.notify}
              >
                <SelectTrigger aria-label={"通知"} className="bp-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(NOTIFY_LABEL) as BotNotify[]).map((value) => (
                    <SelectItem key={value} value={value}>
                      {NOTIFY_LABEL[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
            className="bp-srow"
            description={"左栏的角标始终显示。"}
            kind="control"
            title={"通知"}
          />
          {permission === "default" && lifecycle.data.notify !== "none" ? (
            <>
              <Separator />
              <SettingsRow
                actions={
                  <Button
                    onClick={async () => {
                      try {
                        setPermission(await Notification.requestPermission());
                      } catch {
                        setPermission("unsupported");
                      }
                    }}
                    size="sm"
                    variant="outline"
                  >
                    {"允许"}
                  </Button>
                }
                className="bp-srow is-inline"
                description={"这个浏览器还没允许通知。"}
                kind="control"
                title={"浏览器通知"}
              />
            </>
          ) : null}
          {pause.error || notify.error ? (
            <p className="bp-error break-words px-5 pb-4 text-xs [overflow-wrap:anywhere]" role="alert">
              {(pause.error ?? notify.error) instanceof Error
                ? (pause.error ?? notify.error)?.message
                : "操作失败，请稍后重试。"}
            </p>
          ) : null}
        </>
      )}
    </PageRows>
  );
}

/** 任务：只在有任务或加载失败时出现；进行中、已计划、最近完成（最多 5 条）一张卡。 */
function TasksSection({ agentId }: { agentId: string }) {
  const activity = useQuery(botActivityQueryOptions(agentId));
  if (activity.isError && !activity.data) {
    return (
      <PageSection title={"任务"}>
        <ErrorCard
          action={
            <Button
              className="mt-2"
              disabled={activity.isFetching}
              onClick={() => void activity.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {activity.isFetching ? "重试中…" : "重试"}
            </Button>
          }
          description={"刷新一下再试；不会影响正在运行的任务。"}
          detail={
            activity.error instanceof Error ? activity.error.message : undefined
          }
          title={"任务列表暂时无法加载"}
        />
      </PageSection>
    );
  }
  if (!activity.data) return null;
  const groups: [string, ActivityItem[]][] = [
    ["进行中", activity.data.inProgress],
    ["已计划", activity.data.scheduled],
    ["最近完成", activity.data.completed.slice(0, 5)],
  ];
  if (groups.every(([, items]) => items.length === 0)) return null;
  return (
    <PageSection title={"任务"}>
      <Card className="bp-card">
        {groups.map(([label, items]) =>
          items.length === 0 ? null : (
            <Fragment key={label}>
              <div className="bp-group">{label}</div>
              <div className="bp-tasks">
                {items.map((item) => (
                  <ActivityRow agentId={agentId} item={item} key={item.id} />
                ))}
              </div>
            </Fragment>
          ),
        )}
      </Card>
    </PageSection>
  );
}

/** 机器人资料页。 */
export function BotProfilePage({ agent }: { agent: AgentProfile }) {
  const openChat = useBotChat();
  const { mainBotId, setMainBotAsync } = useMainBot();
  const lifecycle = useQuery({
    ...botLifecycleQueryOptions(agent.id),
    enabled: false,
  });
  const isMain = mainBotId === agent.id;
  const isPaused = Boolean(lifecycle.data?.paused);
  const [actionIntent, setActionIntent] = useState<"set" | "clear" | null>(
    null,
  );
  const toggleMain = useAsyncAction(
    async (intent: "set" | "clear") => {
      await setMainBotAsync(intent === "set" ? agent.id : null);
    },
    {
      errorToast: (err) =>
        err instanceof Error ? err.message : "设置主机器人失败",
    },
  );
  const effectiveIntent =
    toggleMain.state === "idle"
      ? isMain
        ? "clear"
        : "set"
      : (actionIntent ?? (isMain ? "clear" : "set"));
  const mainFeedback =
    effectiveIntent === "set"
      ? {
          pending: "设置中…",
          success: "已设为主机器人",
          error: "设置失败",
        }
      : {
          pending: "取消中…",
          success: "已取消主机器人",
          error: "取消失败",
        };
  const [editing, setEditing] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  const identityRef = useRef<HTMLDivElement | null>(null);
  const canEdit = agent.canManage;
  const canDelete = agent.canDelete ?? agent.canManage;
  const isLocalManagedBot = agent.builtIn || !agent.endpoint;

  const startEdit = () => {
    setEditing(true);
    requestAnimationFrame(() => {
      smoothScrollIntoView(identityRef.current, { block: "nearest" });
      firstFieldRef.current?.focus();
    });
  };

  return (
    <PageShell
      action={
        <div className="bp-actions">
          <Button onClick={() => void openChat(agent.id)} size="sm">
            <IconMessage />
            {"开始聊天"}
          </Button>
          {isMain || !agent.hidden ? (
            <Button
              className="min-w-[118px]"
              data-paused={isPaused ? "true" : "false"}
              data-testid="profile-primary-toggle"
              feedback={mainFeedback}
              onClick={() => {
                const intent = isMain ? "clear" : "set";
                setActionIntent(intent);
                void toggleMain.run(intent);
              }}
              size="sm"
              state={toggleMain.state}
              variant={isMain ? "secondary" : "outline"}
            >
              {isMain ? <IconStarFilled /> : <IconStar />}
              {isMain ? "取消主机器人" : "设为主机器人"}
            </Button>
          ) : null}
          {canEdit ? (
            <Button
              disabled={editing}
              onClick={startEdit}
              size="sm"
              variant="outline"
            >
              <IconPencil />
              {"编辑"}
            </Button>
          ) : null}
          {canDelete ? (
            <span title={isMain ? "先把别的机器人设为主机器人" : undefined}>
              <Button
                aria-label={"删除机器人"}
                className="bp-delete"
                disabled={isMain}
                onClick={() => setDeleteOpen(true)}
                size="sm"
                title={isMain ? "先把别的机器人设为主机器人" : "删除机器人"}
                variant="ghost"
              >
                <IconTrash />
                <span className="bp-delete-text">{"删除"}</span>
              </Button>
            </span>
          ) : null}
        </div>
      }
      backButton={{ label: "机器人", linkProps: { to: "/bots" } }}
      className="bot-profile"
      description={<StatusLine agent={agent} isMain={isMain} />}
      media={
        <div className="glass-bot-ava bp-avatar">
          <AbstractAvatar
            agentId={agent.id}
            name={agent.name}
            seed={agent.avatarSeed}
            size={56}
          />
          {isMain ? (
            <span
              aria-hidden
              className="glass-bot-star"
              data-testid="profile-primary-star"
            >
              <IconStarFilled className="size-2.5" />
            </span>
          ) : null}
        </div>
      }
      title={agent.name}
    >
      {isLocalManagedBot ? (
        <BotCoreReadinessAlert agentId={agent.id} className="mb-4" />
      ) : null}
      <div ref={identityRef}>
        <PageSection title={"资料"}>
          <IdentityCard
            agent={agent}
            editing={editing}
            firstFieldRef={firstFieldRef}
            // 审查 10-1：只按机器人 id 换实例。以前按名称/职责/它做什么拼 key，改名保存时 PATCH 一回来表单就被换掉，
            // 随后头像保存失败的错误落在已卸载的实例上，用户看到的是「保存成功」。
            key={agent.id}
            setEditing={setEditing}
          />
        </PageSection>
      </div>
      <PageSection title={"运行"}>
        <RunCard agent={agent} />
      </PageSection>
      {isLocalManagedBot ? (
        <PageSection
          action={
            <Button
              nativeButton={false}
              render={<Link to="/settings/agent-providers" />}
              size="sm"
              variant="outline"
            >
              <IconExternalLink className="size-3.5" />
              {"管理提供方 ↗"}
            </Button>
          }
          description={
            "授权此机器人把代码实现、深度推理或自动化任务委派给指定子代理（含 DSH、Codex、Claude Code、Antigravity），支持同步拿回结果或后台并行。"
          }
          title={"派任务子代理"}
        >
          <BotSubagentsSection
            agentId={agent.id}
            canManage={canEdit}
            showManageLink={false}
            variant="card"
          />
        </PageSection>
      ) : null}
      <HandoffPanel agentId={agent.id} />
      <TasksSection agentId={agent.id} />
      <BotLibrarySection agentId={agent.id} />
      <BotFilesAndPagesSection agentId={agent.id} />
      <div className="bp-footer">
        <Button onClick={() => setResetOpen(true)} size="sm" variant="ghost">
          <IconRefresh />
          {"重置对话和记忆…"}
        </Button>
      </div>
      <ResetDialog agent={agent} onOpenChange={setResetOpen} open={resetOpen} />
      {canDelete ? (
        <DeleteBotDialog
          bot={{ id: agent.id, name: agent.name }}
          onOpenChange={setDeleteOpen}
          open={deleteOpen}
        />
      ) : null}
    </PageShell>
  );
}
