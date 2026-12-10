import { pageHead } from "@/lib/page-title";
import {
  IconAlarm,
  IconBell,
  IconBrandWechat,
  IconDots,
  IconExternalLink,
  IconMessageReply,
  IconPencil,
  IconPlayerPlay,
  IconPlayerSkipForward,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  redirect,
  useNavigate,
} from "@tanstack/react-router";
import { useId, useState } from "react";
import { PageEmpty, PageRows, PageSection, PageShell, PageSkeleton } from "@/components/layout/page-shell";
import { ScheduleEditDialog } from "@/components/schedules/edit-dialog";
import {
  SCHEDULE_PRESETS,
  SCHEDULE_STARTER,
  ScheduleRuns,
  statusTone,
} from "@/components/schedules/schedule-runs";
import {
  SettingsDialog,
  SettingsRow,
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
import { agentKeys, agentListQueryOptions } from "@/lib/agents/queries";
import { useOpenThread } from "@/lib/channels/open-thread";
import { sendPromptToChat } from "@/lib/chat/quote-event";
import { agoText } from "@/lib/im";
import { agentInstancesQueryOptions } from "@/lib/local-agents";
import {
  type SchedulePresetInitial,
  scheduleZone,
} from "@/lib/schedule-edit";
import { useRetainedValue } from "@/lib/motion";
import {
  deleteSchedule,
  patchSchedule,
  purgeOrphanSchedules,
  runScheduleNow,
  scheduleKeys,
  schedulesQueryOptions,
  shownNextRun,
  skipScheduleNext,
} from "@/lib/schedules";
import { cn } from "@/lib/utils";
import {
  formatWhen,
  partitionScheduleList,
  type ScheduleView,
  scheduleLastLineZh,
  scheduleLastTone,
} from "../../../../../shared/schedules";

export const Route = createFileRoute("/_authed/settings/schedules")({
  head: () => pageHead("定时任务"),
  beforeLoad: ({ location }) => {
    if (decodeURIComponent(location.hash.replace(/^#/, "")) === "find=schedules.webhooks") {
      throw redirect({
        to: "/settings/notifications",
        search: { tab: "webhooks" },
        hash: "find=notifications.webhooks",
        replace: true,
      });
    }
  },
  component: SchedulesPage,
});

/** 设置 → 定时任务（DESIGN.md §55）：机器人替你设的提醒和定时任务。 */
function SchedulesPage() {
  const navigate = useNavigate();
  const list = useQuery(schedulesQueryOptions());
  const bots = useQuery(agentListQueryOptions());
  const hiddenBots = useQuery(agentListQueryOptions(true));
  const queryClient = useQueryClient();
  const botName = new Map(
    [...(bots.data ?? []), ...(hiddenBots.data ?? [])].map((bot) => [
      bot.id,
      bot.name,
    ]),
  );
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [detail, setDetail] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState<{
    preset?: SchedulePresetInitial;
  } | null>(null);
  const [purging, setPurging] = useState(false);
  const items = (list.data ?? []).filter((s) => !hidden.has(s.id));
  const agentInstances = useQuery({
    ...agentInstancesQueryOptions(),
    enabled:
      Boolean(creating) ||
      Boolean(editing) ||
      items.some((s) => Boolean(s.agentInstanceId)),
  });
  const instanceName = new Map(
    (agentInstances.data ?? []).map((inst) => [
      inst.id,
      `${inst.name}（${inst.environmentName}）`,
    ]),
  );
  const instanceLabelOf = (s: ScheduleView | null) =>
    s?.agentInstanceId
      ? (instanceName.get(s.agentInstanceId) ?? `子代理 · ${s.agentInstanceId}`)
      : null;
  // 可见 + 隐藏机器人都算「还在」：只把真删除的标成孤儿（0.1.40），避免隐藏机器人任务被误清。
  const botsReady = bots.isSuccess && hiddenBots.isSuccess;
  const knownBotIds = botsReady
    ? [...(bots.data ?? []), ...(hiddenBots.data ?? [])].map((b) => b.id)
    : items.map((s) => s.agentId);
  // v0.1.34：分区规则抽到 shared（可测）；电车等 paused 任务从不自动回 active。
  const {
    needsAttention,
    activeRest,
    paused,
    ended,
    orphanLive,
    orphanEnded,
    orphanAll,
  } = partitionScheduleList(items, knownBotIds);
  const shown = items.find((s) => s.id === detail) ?? null;
  const editingSchedule = items.find((s) => s.id === editing) ?? null;
  // 模块 13 S2：进设置页不再自动 DELETE /api/schedules/orphans；只在用户点「清理」并确认后删。
  const clearOrphans = async () => {
    if (!orphanAll.length || purging) return;
    const ok = await confirmDialog({
      title: `清理 ${orphanAll.length} 条已删除机器人下的定时任务？`,
      description:
        orphanLive.length > 0
          ? `包含 ${orphanLive.length} 条进行中/已暂停（会直接删除，不会自动恢复电车一类噪音任务）和 ${orphanEnded.length} 条已结束。`
          : "只删机器人已不在的条目。",
      confirmLabel: "全部删除",
      destructive: true,
    });
    if (!ok) return;
    setPurging(true);
    try {
      const { deleted: n } = await purgeOrphanSchedules();
      // 前端机器人列表可能过期；是否孤儿只由服务端判断，不能再逐条删除绕过检查。
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: scheduleKeys.all }),
        queryClient.invalidateQueries({ queryKey: agentKeys.all }),
      ]);
      if (n) toast.success(`已清理 ${n} 条`);
      else toast.success("没有可清理的条目");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "清理失败");
    } finally {
      setPurging(false);
    }
  };
  const rows = (group: ScheduleView[]) => (
    <PageRows>
      {group.map((s, index) => (
        <div key={s.id}>
          {index > 0 ? <Separator /> : null}
          <ScheduleRow
            botName={botName.get(s.agentId) ?? "已删除的机器人"}
            instanceLabel={instanceLabelOf(s)}
            onHide={(id) => setHidden((h) => new Set([...h, id]))}
            onUnhide={(id) =>
              setHidden((h) => {
                if (!h.has(id)) return h;
                const next = new Set(h);
                next.delete(id);
                return next;
              })
            }
            onEdit={() => setEditing(s.id)}
            onOpen={() => setDetail(s.id)}
            schedule={s}
          />
        </div>
      ))}
    </PageRows>
  );
  return (
    <>
      <ScheduleDialog
        botName={shown ? (botName.get(shown.agentId) ?? "已删除的机器人") : ""}
        instanceLabel={instanceLabelOf(shown)}
        onEdit={(id) => {
          setDetail(null);
          setEditing(id);
        }}
        onOpenChange={(open) => !open && setDetail(null)}
        schedule={shown}
      />
      <ScheduleEditDialog
        bots={(bots.data ?? []).map((bot) => ({ id: bot.id, name: bot.name }))}
        initialPreset={creating?.preset}
        instances={agentInstances.data ?? []}
        mode={editingSchedule ? "edit" : "create"}
        onOpenChange={(open) => {
          if (!open) {
            setEditing(null);
            setCreating(null);
          }
        }}
        open={Boolean(creating)}
        schedule={editingSchedule}
      />
      <PageShell
        action={
          <div className="flex items-center gap-2">
            <Button
              data-testid="schedules-go-chat-btn"
              // 审查模块 13 S4：只把中性的起手句填进对话输入框，不发送，也不预设推送 / 整理记忆这类动作。
              onClick={() => sendPromptToChat(navigate, SCHEDULE_STARTER)}
              size="sm"
              title="打开对话，把「帮我设一个定时任务：」填进输入框，补完再发送"
              variant="outline"
            >
              <IconMessageReply className="size-3.5" />
              {"去对话创建"}
            </Button>
            <Button
              data-testid="schedules-create-btn"
              onClick={() => setCreating({})}
              size="sm"
            >
              <IconPlus className="size-3.5" />
              {"新建定时任务"}
            </Button>
          </div>
        }
        description="机器人替你设的提醒和定时任务。在任何对话里说「明早 9 点提醒我…」「每个工作日 18:00 帮我…」就会建一个；到点时结果发回原来的对话，并通知你。时间按北京时间，除非你说了别的地方。"
        title="定时任务"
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
            title="定时任务暂时无法读取"
          />
        ) : items.length ? (
          <>
            {orphanAll.length ? (
              <div className="mb-3">
                <Button
                  disabled={purging}
                  onClick={() => void clearOrphans()}
                  size="sm"
                  variant="outline"
                >
                  {purging
                    ? "清理中…"
                    : `清理已删除机器人的任务（${orphanAll.length}）`}
                </Button>
              </div>
            ) : null}
            {needsAttention.length ? (
              <PageSection title={`需要关注 · ${needsAttention.length}`}>
                {rows(needsAttention)}
              </PageSection>
            ) : null}
            {activeRest.length ? (
              <PageSection title={`进行中 · ${activeRest.length}`}>
                {rows(activeRest)}
              </PageSection>
            ) : null}
            {paused.length ? (
              <PageSection title={`已暂停 · ${paused.length}`}>
                {rows(paused)}
              </PageSection>
            ) : null}
            {ended.length ? (
              <PageSection title={`最近结束 · ${ended.length}`}>
                {rows(ended)}
              </PageSection>
            ) : null}
          </>
        ) : (
          <PageEmpty>
            <span className="flex flex-col items-center gap-3">
              <span>
                {
                  "还没有定时任务。你可以直接点右上角「新建定时任务」，或选一个常用模板快速开始："
                }
              </span>
              <span className="flex flex-wrap items-center justify-center gap-2">
                {SCHEDULE_PRESETS.map((preset) => (
                  <Button
                    data-testid={`schedule-preset-${preset.id}`}
                    key={preset.id}
                    onClick={() => setCreating({ preset: preset.initial })}
                    size="sm"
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
        <PageSection
          description="签名入站 Webhook 规则与执行流水已统一迁至「通知与 Webhook」。"
          settingItem="schedules.webhooks"
          title="入站 Webhook"
        >
          <PageRows>
            <SettingsRow
              actions={
                <Button
                  data-testid="schedules-webhooks-link"
                  nativeButton={false}
                  render={
                    <Link
                      search={{ tab: "webhooks" }}
                      to="/settings/notifications"
                    />
                  }
                  size="sm"
                  variant="outline"
                >
                  {"前往通知与 Webhook"}
                </Button>
              }
              description="管理 Standard Webhooks / GitHub / Linear / Sentry / PagerDuty 签名入站规则与运行记录。"
              icon={IconBell}
              kind="control"
              title="管理入站 Webhook 规则"
            />
          </PageRows>
        </PageSection>
      </PageShell>
    </>
  );
}

const RUN_BUSY_HINT = "这次还没跑完，跑完才能再运行。";

function ScheduleRow({
  schedule: s,
  botName,
  instanceLabel,
  onOpen,
  onEdit,
  onHide,
  onUnhide,
}: {
  schedule: ScheduleView;
  botName: string;
  instanceLabel: string | null;
  onOpen: () => void;
  onEdit: () => void;
  onHide: (id: string) => void;
  onUnhide: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const openThread = useOpenThread();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: scheduleKeys.all });
  const ended = s.status === "done" || s.status === "cancelled";
  const [on, setOn] = useState(s.status === "active");
  const [prevStatus, setPrevStatus] = useState(s.status);
  const [toggling, setToggling] = useState(false);
  if (prevStatus !== s.status) {
    setPrevStatus(s.status);
    setOn(s.status === "active");
  }
  const run = useAsyncAction(
    async () => {
      await runScheduleNow(s.id);
      await refresh();
    },
    { errorToast: (error) => error.message },
  );
  async function toggle(next: boolean) {
    setOn(next);
    setToggling(true);
    try {
      await patchSchedule(s.id, { paused: !next });
      await refresh();
      toast.success(next ? `已恢复「${s.title}」` : `已暂停「${s.title}」`);
    } catch (error) {
      setOn(!next);
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setToggling(false);
    }
  }
  async function skip() {
    try {
      const updated = await skipScheduleNext(s.id);
      await refresh();
      toast.success(
        updated.kind === "once"
          ? `已跳过「${s.title}」`
          : `已跳过下一次${updated.nextRunAt ? `，下次 ${formatWhen(updated.nextRunAt, updated.timezone)}` : ""}`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "跳过失败");
    }
  }
  async function remove() {
    const ok = await confirmDialog({
      title: `删除「${s.title}」？`,
      description:
        "删除后不会再运行，运行记录也一起删掉，不能撤销。只是暂时不要的话，把开关关掉就行。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    onHide(s.id);
    try {
      await deleteSchedule(s.id);
      await refresh();
      toast.success(`已删除「${s.title}」`);
    } catch (error) {
      onUnhide(s.id);
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  }
  const running = s.running || s.lastStatus === "running";
  const runHintId = useId();
  const last = scheduleLastLineZh(s, s.lastRunAt ? agoText(s.lastRunAt) : null);
  const lastTone = scheduleLastTone(s);
  return (
    <Item className={cn(ended && "opacity-70")} data-testid="schedule-row" size="sm">
      <ItemMedia variant="icon">
        <IconAlarm className="size-4" />
      </ItemMedia>
      <ItemContent>
        <button
          aria-label={`查看「${s.title}」的详情`}
          className="block w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          type="button"
        >
          <ItemTitle className="flex flex-wrap items-center gap-2">
            <span>{s.title}</span>
            <StatusPill tone="neutral">{s.schedule}</StatusPill>
            <StatusPill data-testid="schedule-tz" tone="neutral">
              {scheduleZone(s)}
            </StatusPill>
            {s.status === "paused" ? (
              // 审查模块 13 O8：行内直接写「已暂停」，不用只靠开关和分组标题看。
              <StatusPill data-testid="schedule-paused" tone="warn">
                {"已暂停"}
              </StatusPill>
            ) : null}
            <StatusPill tone="neutral">{botName}</StatusPill>
            {instanceLabel ? (
              <StatusPill
                data-testid="schedule-agent-instance"
                title="到点直接派发给该子代理执行"
                tone="accent"
              >
                {instanceLabel}
              </StatusPill>
            ) : null}
            {s.source === "im" ? (
              <StatusPill tone="accent">
                <IconBrandWechat className="mr-1 inline size-3" />
                {"IM"}
              </StatusPill>
            ) : null}
            {s.threadDeleted ? (
              <StatusPill
                data-testid="schedule-thread-deleted"
                title="原来那段对话已删除，这个任务已自动取消，不会发到别的对话"
                tone="danger"
              >
                {"原对话已删除"}
              </StatusPill>
            ) : null}
          </ItemTitle>
          <ItemDescription className="line-clamp-none space-y-0.5">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {shownNextRun(s) ? (
                <span>{`下次 ${formatWhen(shownNextRun(s) ?? "", s.timezone)} ${scheduleZone(s)}`}</span>
              ) : null}
              <span className={statusTone(lastTone)}>{last}</span>
            </span>
            {s.lastResult && !running ? (
              <span className="block truncate text-xs text-muted-foreground">
                {s.lastResult.replace(/\s+/g, " ")}
              </span>
            ) : null}
          </ItemDescription>
        </button>
      </ItemContent>
      <ItemActions className="shrink-0">
        {!ended && !(s.status === "paused" && s.lastStatus === "waiting") ? (
          <>
            <Button
              aria-describedby={running ? runHintId : undefined}
              aria-label={
                running ? `「${s.title}」正在运行` : `立即运行「${s.title}」`
              }
              data-testid="schedule-run-now"
              // 审查模块 13 O8：这次还没跑完时置灰（服务端也会挡），原因写在下面的说明里。
              disabled={running}
              feedback={{
                pending: "启动中…",
                success: "已开始",
                error: "失败",
              }}
              onClick={() => void run.run()}
              size="sm"
              state={run.state}
              title={running ? RUN_BUSY_HINT : undefined}
              variant="outline"
            >
              <IconPlayerPlay />
              {running ? "运行中" : "立即运行"}
            </Button>
            {running ? (
              <span className="sr-only" id={runHintId}>
                {RUN_BUSY_HINT}
              </span>
            ) : null}
          </>
        ) : null}
        {!ended ? (
          <Switch
            aria-label={on ? `暂停「${s.title}」` : `恢复「${s.title}」`}
            checked={on}
            disabled={toggling}
            onCheckedChange={(next) => void toggle(next)}
          />
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={`「${s.title}」的更多操作`}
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
            {!ended ? (
              <DropdownMenuItem
                className="glass-mi"
                disabled={running}
                onClick={() => void run.run()}
              >
                <IconPlayerPlay className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">
                  {running ? "运行中，跑完才能再运行" : "立即运行"}
                </span>
              </DropdownMenuItem>
            ) : null}
            {!ended ? (
              <DropdownMenuItem className="glass-mi" onClick={onEdit}>
                <IconPencil className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">{"编辑"}</span>
              </DropdownMenuItem>
            ) : null}
            {s.status === "active" ? (
              <DropdownMenuItem
                className="glass-mi"
                onClick={() => void skip()}
              >
                <IconPlayerSkipForward className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">
                  {s.kind === "once" ? "跳过这次提醒" : "跳过下一次"}
                </span>
              </DropdownMenuItem>
            ) : null}
            {s.source === "web" ? (
              <DropdownMenuItem
                className="glass-mi"
                onClick={() => void openThread(s.agentId, s.threadId)}
              >
                <IconExternalLink className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">{"打开对话"}</span>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuItem
              className="glass-mi is-danger"
              onClick={() => void remove()}
            >
              <IconTrash className="size-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1">{"删除…"}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ItemActions>
    </Item>
  );
}

function ScheduleDialog({
  schedule: s,
  botName,
  instanceLabel,
  onEdit,
  onOpenChange,
}: {
  schedule: ScheduleView | null;
  botName: string;
  instanceLabel: string | null;
  onEdit: (id: string) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const retained = useRetainedValue(s);
  const ended = retained?.status === "done" || retained?.status === "cancelled";
  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        retained
          ? `${retained.schedule} · ${scheduleZone(retained)} · ${botName}${instanceLabel ? ` · ${instanceLabel}` : ""}${retained.source === "im" ? " · 来自 IM" : ""}`
          : undefined
      }
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} type="button" variant="ghost">
            {"关闭"}
          </Button>
          {retained && !ended ? (
            <Button
              data-testid="schedule-detail-edit"
              onClick={() => onEdit(retained.id)}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconPencil />
              {"编辑"}
            </Button>
          ) : null}
        </>
      }
      onOpenChange={onOpenChange}
      open={Boolean(s)}
      title={retained?.title ?? "定时任务详情"}
    >
      {retained ? (
        <div className="space-y-4">
          <PageRows>
            <Item size="sm">
              <ItemContent>
                <ItemTitle>{"到点时做什么"}</ItemTitle>
                <ItemDescription className="line-clamp-none whitespace-pre-wrap text-foreground/90">
                  {retained.instruction}
                </ItemDescription>
              </ItemContent>
            </Item>
            {shownNextRun(retained) ? (
              <>
                <Separator />
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle>{"下次运行"}</ItemTitle>
                    <ItemDescription>
                      {`${formatWhen(shownNextRun(retained) ?? "", retained.timezone)} ${scheduleZone(retained)}`}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              </>
            ) : null}
          </PageRows>
          <ScheduleRuns schedule={retained} />
        </div>
      ) : null}
    </SettingsDialog>
  );
}
