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
import { useT } from "@/lib/i18n";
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

function notifyLabels(t: ReturnType<typeof useT>): Record<BotNotify, string> {
  return {
    all: t("profile.notify.all"),
    needs_input: t("profile.notify.needsInput"),
    none: t("profile.notify.none"),
  };
}

/** 重置会删的每一类，中文计数；没有的类不列。 */
function resetLines(plan: ResetPlan, t: ReturnType<typeof useT>): string[] {
  const lines: [number, string][] = [
    [
      plan.conversations,
      t("profile.reset.conversations", { count: plan.conversations }),
    ],
    [plan.schedules, t("profile.reset.schedules", { count: plan.schedules })],
    [
      plan.responsibilities,
      t("profile.reset.responsibilities", { count: plan.responsibilities }),
    ],
    [plan.followUps, t("profile.reset.followUps", { count: plan.followUps })],
    [
      plan.standingApprovals,
      t("profile.reset.standingApprovals", { count: plan.standingApprovals }),
    ],
  ];
  return lines.filter(([count]) => count > 0).map(([, label]) => label);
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
  const t = useT();
  const plan = useQuery({
    ...botResetPlanQueryOptions(agent.id),
    enabled: open,
  });
  const reset = useMutation(resetBotMutationOptions(sharedQueryClient));
  const lines = plan.data ? resetLines(plan.data, t) : [];
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("profile.reset.title", { name: agent.name })}
          </DialogTitle>
          <DialogDescription>
            {t("profile.reset.description")}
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
                  {plan.isFetching
                    ? t("profile.reset.retrying")
                    : t("profile.reset.retry")}
                </Button>
              }
              description={t("profile.reset.refreshHint")}
              detail={
                plan.error instanceof Error ? plan.error.message : undefined
              }
              title={t("profile.reset.planError")}
            />
          ) : (
            <div className="grid gap-2 text-sm">
              {lines.length === 0 ? (
                <p>{t("profile.reset.nothing")}</p>
              ) : (
                <>
                  <p>{t("profile.reset.willDelete")}</p>
                  <ul className="list-disc pl-5">
                    {lines.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </>
              )}
              {plan.data.sharedConversationsKept > 0 ? (
                <p className="text-muted-foreground">
                  {t("profile.reset.sharedKept", {
                    count: plan.data.sharedConversationsKept,
                  })}
                </p>
              ) : null}
              <p className="text-muted-foreground">
                {t("profile.reset.memoryKept")}
              </p>
            </div>
          )}
          {reset.error ? (
            <p
              className="mt-2 break-words text-destructive text-sm [overflow-wrap:anywhere]"
              role="alert"
            >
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
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!plan.data || lines.length === 0 || reset.isPending}
            onClick={() => {
              // 重置要分几步删数据：DESIGN.md §1 ③，整页加载层。
              onOpenChange(false);
              void runWithPageLoader(
                {
                  title: t("profile.reset.loadingTitle"),
                  description: t("profile.reset.loadingDesc"),
                  successText: t("profile.reset.success"),
                  errorTitle: t("profile.reset.errorTitle"),
                },
                () => reset.mutateAsync(agent.id),
              ).catch(() => undefined);
            }}
            size="sm"
            variant="destructive"
          >
            {t("profile.reset.confirm")}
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
  const t = useT();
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
      ? (modelMode.providerModelLabel ?? t("profile.providerManaged"))
      : modelMode.kind === "loading" || modelMode.kind === "error"
        ? null
        : modelId
          ? (catalog.data?.models.find((entry) => entry.id === modelId)
              ?.label ?? modelId)
          : model.data && !model.data.available
            ? t("profile.externalBot")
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
          {t("profile.coreBadge", { name: coreBadge.name })}
        </StatusPill>
      ) : null}
      {modelLabel ? (
        <span className="bp-status-item" title={modelLabel}>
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
          {paused ? t("profile.paused") : t("profile.running")}
        </span>
      )}
      {isMain ? (
        <StatusBadge
          data-testid="profile-primary-badge"
          icon={<IconStarFilled className="size-2.5" />}
          size="xs"
          tone="warn"
        >
          {t("profile.mainBot")}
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
  const t = useT();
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
          <span className="bp-label">{t("profile.name")}</span>
          <span className="bp-value" data-private="">
            {agent.name}
          </span>
        </div>
        <div className="bp-row">
          <span className="bp-label">{t("profile.role")}</span>
          <span className="bp-value">{agent.title}</span>
        </div>
        <div className="bp-row is-block">
          <span className="bp-label">{t("profile.whatItDoes")}</span>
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
              {expanded ? t("profile.collapse") : t("profile.expandAll")}
            </button>
          ) : null}
        </div>
      </ContentEnter>
    </Card>
  );
}

/** 运行：核心引擎 · 模型 · 暂停 · 通知（· 浏览器通知还没开时）。 */
function RunCard({ agent }: { agent: AgentProfile }) {
  const t = useT();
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
            description={t("profile.coreEngineDesc")}
            kind="control"
            title={t("profile.coreEngine")}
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
                {modelMode.providerModelLabel || t("profile.providerManaged")}
              </StatusPill>
              <Button
                nativeButton={false}
                render={<Link to="/settings/agent-providers" />}
                size="sm"
                variant="ghost"
              >
                {t("profile.goProviderConfig")}
              </Button>
            </div>
          }
          className="bp-srow"
          description={t("profile.modelManagedByCore", {
            name: modelMode.effectiveName,
          })}
          kind="control"
          title={t("profile.model")}
        />
      ) : modelMode.kind === "loading" ? (
        <SettingsRow
          actions={
            <div className="bp-model" data-testid="bot-model-mode-loading">
              <p className="py-1 text-xs text-muted-foreground" role="status">
                {t("profile.loadingModelConfig")}
              </p>
            </div>
          }
          className="bp-srow"
          description={t("profile.checkingModelMode")}
          kind="control"
          title={t("profile.model")}
        />
      ) : modelMode.kind === "error" ? (
        <SettingsRow
          actions={
            <div
              className="flex flex-wrap items-center justify-end gap-2"
              data-testid="bot-model-mode-error"
            >
              <p className="text-xs text-muted-foreground">
                {t("profile.modelConfigUnknown")}
              </p>
              <Button
                onClick={() => void core.refetch()}
                size="xs"
                type="button"
                variant="ghost"
              >
                {t("profile.reload")}
              </Button>
            </div>
          }
          className="bp-srow"
          description={t("profile.coreLoadFailed")}
          kind="control"
          title={t("profile.model")}
        />
      ) : (
        <SettingsRow
          actions={
            <div className="bp-model">
              <BotModelSelector agentId={agent.id} bare />
            </div>
          }
          className="bp-srow"
          description={t("profile.modelSynced")}
          kind="control"
          title={t("profile.model")}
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
                {lifecycle.isFetching
                  ? t("profile.reset.retrying")
                  : t("profile.reset.retry")}
              </Button>
            }
            description={t("profile.reset.refreshHint")}
            detail={
              lifecycle.error instanceof Error
                ? lifecycle.error.message
                : undefined
            }
            title={t("profile.lifecycleLoadFailed")}
          />
        </div>
      ) : (
        <>
          <Separator />
          <SettingsRow
            checked={lifecycle.data.paused}
            className="bp-srow is-inline"
            description={t("profile.pauseDesc")}
            disabled={pause.isPending}
            kind="toggle"
            onCheckedChange={(paused) =>
              pause.mutate({ agentId: agent.id, paused })
            }
            switchLabel={t("profile.pause")}
            title={t("profile.pause")}
          />
          <Separator />
          <SettingsRow
            actions={
              <Select
                disabled={notify.isPending}
                items={notifyLabels(t)}
                onValueChange={(next) =>
                  next &&
                  notify.mutate({
                    agentId: agent.id,
                    notify: next as BotNotify,
                  })
                }
                value={lifecycle.data.notify}
              >
                <SelectTrigger
                  aria-label={t("profile.notifications")}
                  className="bp-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(notifyLabels(t)) as BotNotify[]).map(
                    (value) => (
                      <SelectItem key={value} value={value}>
                        {notifyLabels(t)[value]}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            }
            className="bp-srow"
            description={t("profile.notifyDesc")}
            kind="control"
            title={t("profile.notifications")}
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
                    {t("profile.allow")}
                  </Button>
                }
                className="bp-srow is-inline"
                description={t("profile.browserNotifyNotAllowed")}
                kind="control"
                title={t("profile.browserNotifications")}
              />
            </>
          ) : null}
          {pause.error || notify.error ? (
            <p
              className="bp-error break-words px-5 pb-4 text-xs [overflow-wrap:anywhere]"
              role="alert"
            >
              {(pause.error ?? notify.error) instanceof Error
                ? (pause.error ?? notify.error)?.message
                : t("profile.actionFailed")}
            </p>
          ) : null}
        </>
      )}
    </PageRows>
  );
}

/** 任务：只在有任务或加载失败时出现；进行中、已计划、最近完成（最多 5 条）一张卡。 */
function TasksSection({ agentId }: { agentId: string }) {
  const t = useT();
  const activity = useQuery(botActivityQueryOptions(agentId));
  if (activity.isError && !activity.data) {
    return (
      <PageSection title={t("profile.tasks")}>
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
              {activity.isFetching
                ? t("profile.reset.retrying")
                : t("profile.reset.retry")}
            </Button>
          }
          description={t("profile.tasksRefreshHint")}
          detail={
            activity.error instanceof Error ? activity.error.message : undefined
          }
          title={t("profile.tasksLoadFailed")}
        />
      </PageSection>
    );
  }
  if (!activity.data) return null;
  const groups: [string, ActivityItem[]][] = [
    [t("profile.tasks.inProgress"), activity.data.inProgress],
    [t("profile.tasks.scheduled"), activity.data.scheduled],
    [t("profile.tasks.completed"), activity.data.completed.slice(0, 5)],
  ];
  if (groups.every(([, items]) => items.length === 0)) return null;
  return (
    <PageSection title={t("profile.tasks")}>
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
  const t = useT();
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
        err instanceof Error ? err.message : t("profile.setMainFailed"),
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
          pending: t("profile.settingMain"),
          success: t("profile.mainSet"),
          error: t("profile.setFailed"),
        }
      : {
          pending: t("profile.clearingMain"),
          success: t("profile.mainCleared"),
          error: t("profile.clearFailed"),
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
            {t("profile.startChat")}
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
              {isMain ? t("profile.unsetMain") : t("profile.setMain")}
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
              {t("profile.edit")}
            </Button>
          ) : null}
          {canDelete ? (
            <span title={isMain ? t("profile.setOtherMainFirst") : undefined}>
              <Button
                aria-label={t("profile.deleteBot")}
                className="bp-delete"
                disabled={isMain}
                onClick={() => setDeleteOpen(true)}
                size="sm"
                title={
                  isMain
                    ? t("profile.setOtherMainFirst")
                    : t("profile.deleteBot")
                }
                variant="ghost"
              >
                <IconTrash />
                <span className="bp-delete-text">{t("profile.delete")}</span>
              </Button>
            </span>
          ) : null}
        </div>
      }
      backButton={{ label: t("profile.bots"), linkProps: { to: "/bots" } }}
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
        <PageSection title={t("profile.info")}>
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
      <PageSection title={t("profile.run")}>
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
              {t("profile.manageProviders")}
            </Button>
          }
          description={t("profile.subagentsDesc")}
          title={t("profile.subagents")}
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
          {t("profile.resetFooter")}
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
