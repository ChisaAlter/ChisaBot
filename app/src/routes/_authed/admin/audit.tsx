import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  PageEmpty,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { SettingsTabs } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { RefreshButton } from "@/components/ui/refresh-button";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { useBotNames } from "@/lib/agents/bot-names";
import {
  auditFailureLabel,
  computerActionLabel,
} from "@/lib/audit/action-label";
import {
  type AuditFilters,
  applyAuditPreset,
  auditFiltersToSearch,
  EMPTY_AUDIT_FILTERS,
  presetMatches,
} from "@/lib/audit/filters";
import {
  DID_NOT_HAPPEN_EVENT_TYPES,
  eventTypeFilter,
  outcomeOf,
  REFUSED_EVENT_TYPES,
} from "@/lib/audit/outcome";
import {
  type AuditEvent,
  auditEventsInfiniteQueryOptions,
  auditRetentionKeys,
  auditRetentionQueryOptions,
  saveAuditRetention,
} from "@/lib/audit/queries";
import { silenceOf } from "@/lib/audit/silence";
import { client } from "@/lib/client";
import { pageHead } from "@/lib/page-title";
import { urlHost } from "../../../../../shared/net/url-host";

/**
 * Read surface for policy, computer, component, MCP, and credential audit events.
 */
export const Route = createFileRoute("/_authed/admin/audit")({
  head: () => pageHead("活动记录"),
  component: AuditPage,
});

/*
 * The saved views, built from the same lists the row label and colour are decided by.
 *
 * Written out by hand here and again below, they had already drifted: a refusal on one list and not
 * the other is a row drawn as "Allowed" or a row missing from the view somebody clicks to ask what
 * this deployment refused. See `@/lib/audit/outcome`, which is now the only place either question is
 * answered.
 */
const FILTERS = [
  { label: "全部", search: "" },
  { label: "电脑操作", search: "?eventType=computer.action_allowed" },
  { label: "已阻止", search: eventTypeFilter(REFUSED_EVENT_TYPES) },
  {
    label: "未发生",
    search: eventTypeFilter(DID_NOT_HAPPEN_EVENT_TYPES),
  },
  {
    label: "后台发起",
    search: "?initiatorKind=routine,handoff,responsibility,memory",
  },
] as const;

function AuditPage() {
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  const [draft, setDraft] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const search = auditFiltersToSearch(filters);
  const events = useInfiniteQuery(auditEventsInfiniteQueryOptions(search));
  const rows = events.data?.pages.flatMap((page) => page.events) ?? [];
  const nameFor = useBotNames();
  const activePreset =
    FILTERS.find((filter) => presetMatches(filters, filter.search))?.search ??
    "";

  const updateDraft = (key: keyof AuditFilters, value: string) =>
    setDraft((previous) => ({ ...previous, [key]: value }));
  const applyFilters = () => setFilters({ ...draft });
  const resetFilters = () => {
    setDraft(EMPTY_AUDIT_FILTERS);
    setFilters(EMPTY_AUDIT_FILTERS);
  };
  const selectPreset = (next: string) => {
    const nextFilters = applyAuditPreset(filters, next);
    setFilters(nextFilters);
    setDraft(nextFilters);
  };

  async function exportAudit(format: "csv" | "json") {
    if (exporting) return;
    setExporting(format);
    try {
      const params = new URLSearchParams(
        search.startsWith("?") ? search.slice(1) : search,
      );
      params.set("format", format);
      const response = await client(
        `/api/admin/audit-events/export?${params.toString()}`,
        { fallback: "导出审计日志失败。", timeoutMs: 120_000 },
      );
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `audit-events-${new Date().toISOString().slice(0, 10)}.${format === "json" ? "json" : "csv"}`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success(`已开始下载 ${format.toUpperCase()} 导出文件。`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "导出审计日志失败。",
      );
    } finally {
      setExporting(null);
    }
  }

  return (
    /*
     * THE ONE WIDE PAGE IN ADMIN, and the one that keeps a table. Five columns of short values is
     * what a log is; rows of prose would make every entry a paragraph and the scanning this page
     * exists for impossible. It takes the same header and the same type scale as everything else,
     * and differs only where the content forces it to.
     */
    <PageShell
      action={
        <RefreshButton
          onRefresh={() => events.refetch({ throwOnError: true })}
          size="sm"
          variant="ghost"
        />
      }
      description={"机器人做过的每个操作，以及被规则拦下的操作。"}
      title={"活动记录"}
      width="wide"
    >
      <PageSection>
        <SettingsTabs
          ariaLabel="活动记录筛选"
          items={FILTERS.map((filter) => ({
            id: filter.search,
            label: filter.label,
          }))}
          onChange={selectPreset}
          value={activePreset}
        />

        <Card className="mt-4 p-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="flex flex-col gap-1 text-sm">
              <span>{"开始时间"}</span>
              <Input
                aria-label="开始时间"
                onChange={(event) => updateDraft("from", event.target.value)}
                type="datetime-local"
                value={draft.from}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{"结束时间"}</span>
              <Input
                aria-label="结束时间"
                onChange={(event) => updateDraft("to", event.target.value)}
                type="datetime-local"
                value={draft.to}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{"操作者 ID"}</span>
              <Input
                aria-label="操作者 ID"
                onChange={(event) =>
                  updateDraft("actorUserId", event.target.value)
                }
                placeholder="用户 ID"
                value={draft.actorUserId}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{"目标类型"}</span>
              <Input
                aria-label="目标类型"
                onChange={(event) =>
                  updateDraft("targetType", event.target.value)
                }
                placeholder="user / computer / configuration"
                value={draft.targetType}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{"目标 ID"}</span>
              <Input
                aria-label="目标 ID"
                onChange={(event) =>
                  updateDraft("targetId", event.target.value)
                }
                placeholder="目标对象 ID"
                value={draft.targetId}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>{"事件类型"}</span>
              <Input
                aria-label="事件类型"
                onChange={(event) =>
                  updateDraft("eventType", event.target.value)
                }
                placeholder="quota.changed，多个用逗号"
                value={draft.eventType}
              />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={applyFilters} size="sm" type="button">
              {"应用筛选"}
            </Button>
            <Button
              onClick={resetFilters}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重置"}
            </Button>
            <Button
              disabled={exporting !== null}
              onClick={() => void exportAudit("csv")}
              size="sm"
              type="button"
              variant="outline"
            >
              {exporting === "csv" ? "正在导出…" : "导出 CSV"}
            </Button>
            <Button
              disabled={exporting !== null}
              onClick={() => void exportAudit("json")}
              size="sm"
              type="button"
              variant="outline"
            >
              {exporting === "json" ? "正在导出…" : "导出 JSON"}
            </Button>
          </div>
        </Card>

        {events.isPending ? (
          <PageSkeleton />
        ) : events.isError ? (
          <ErrorCard
            className="mt-4"
            description="活动记录暂时读不到，刷新一下再试。"
            onRetry={() => void events.refetch()}
            title="活动记录读取失败"
          />
        ) : rows.length === 0 ? (
          <ContentEnter key={search}>
            <PageEmpty>{"没有符合条件的记录。"}</PageEmpty>
          </ContentEnter>
        ) : (
          <ContentEnter key={search}>
            <Card className="mt-4 overflow-x-auto" variant="table">
              <Table className="audit-table w-full min-w-[700px] table-fixed text-left text-sm">
                <TableCaption>{"活动审计日志"}</TableCaption>
                <TableHeader className="text-muted-foreground text-xs uppercase">
                  <TableRow className="border-border border-b">
                    <TableHead className="w-[112px] whitespace-nowrap px-3 py-2 font-medium lg:w-[128px] lg:px-4">
                      {"时间"}
                    </TableHead>
                    <TableHead className="w-[132px] px-3 py-2 font-medium lg:w-[152px] lg:px-4">
                      {"操作"}
                    </TableHead>
                    <TableHead className="w-[26%] px-3 py-2 font-medium lg:px-4">
                      {"对象"}
                    </TableHead>
                    <TableHead className="w-[108px] px-3 py-2 font-medium lg:w-[120px] lg:px-4">
                      {"机器人"}
                    </TableHead>
                    <TableHead className="w-[76px] whitespace-nowrap px-3 py-2 font-medium lg:w-[88px] lg:px-4">
                      {"谁发起"}
                    </TableHead>
                    <TableHead className="px-3 py-2 font-medium lg:px-4">
                      {"结果"}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((event) => (
                    <Row event={event} key={event.id} nameFor={nameFor} />
                  ))}
                </TableBody>
              </Table>
            </Card>
            {events.hasNextPage ? (
              <div className="mt-3 flex justify-center">
                <Button
                  disabled={events.isFetchingNextPage}
                  onClick={() => void events.fetchNextPage()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {events.isFetchingNextPage ? "正在加载…" : "加载更多"}
                </Button>
              </div>
            ) : null}
          </ContentEnter>
        )}
      </PageSection>

      <AuditRetentionSection />
    </PageShell>
  );
}

function retentionSourceLabel(status: {
  source: "setting" | "env" | "default";
  envDays: number | null;
  defaultDays: number;
}): string {
  if (status.source === "setting") return "管理后台设置";
  if (status.source === "env")
    return `环境变量 AUDIT_RETENTION_DAYS=${status.envDays ?? ""}`;
  return `默认值 ${status.defaultDays} 天`;
}

function AuditRetentionSection() {
  const queryClient = useQueryClient();
  const retention = useQuery(auditRetentionQueryOptions());
  const [days, setDays] = useState("");
  const [forever, setForever] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!retention.data) return;
    setForever(retention.data.days === null);
    setDays(retention.data.days === null ? "" : String(retention.data.days));
  }, [retention.data]);

  async function save() {
    if (saving) return;
    let nextDays: number | null = null;
    if (!forever) {
      const parsed = Number(days);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
        toast.error("保留天数必须是 1–3650 的整数。");
        return;
      }
      nextDays = parsed;
    }
    setSaving(true);
    try {
      await saveAuditRetention(nextDays);
      await queryClient.invalidateQueries({
        queryKey: auditRetentionKeys.all,
      });
      toast.success(
        nextDays === null
          ? "已改为永久保留审计日志。"
          : `审计日志保留期已设为 ${nextDays} 天。`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "保存审计保留策略失败。",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <PageSection
      description="审计日志按保留期每小时清理一次；修改后立即生效。审计行只追加，不随账号删除。"
      title="审计保留策略"
    >
      {retention.isPending ? (
        <PageSkeleton rows={1} />
      ) : retention.isError ? (
        <ErrorCard
          description="审计保留策略暂时读不到，刷新一下再试。"
          onRetry={() => void retention.refetch()}
          title="审计保留策略读取失败"
        />
      ) : (
        <Card className="p-4">
          <div className="space-y-3">
            <div className="text-sm">
              <span>{"当前保留期："}</span>
              <span className="font-medium">
                {retention.data.days === null
                  ? "永久保留"
                  : `${retention.data.days} 天`}
              </span>
              <span className="text-muted-foreground">
                {`（${retentionSourceLabel(retention.data)}）`}
              </span>
              {retention.data.updatedAt ? (
                <span className="text-muted-foreground">
                  {` · 最近修改 ${new Date(retention.data.updatedAt).toLocaleString("zh-CN")}`}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-sm">
                <span>{"保留天数"}</span>
                <Input
                  aria-label="审计保留天数"
                  disabled={forever}
                  max={3650}
                  min={1}
                  onChange={(event) => setDays(event.target.value)}
                  type="number"
                  value={days}
                />
              </label>
              <label className="flex items-center gap-2 pb-2 text-sm">
                <Switch
                  aria-label="永久保留"
                  checked={forever}
                  onCheckedChange={(value) => setForever(Boolean(value))}
                />
                <span>{"永久保留"}</span>
              </label>
              <Button
                disabled={saving}
                onClick={() => void save()}
                size="sm"
                type="button"
              >
                {saving ? "正在保存…" : "保存保留策略"}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {
                "默认保留 365 天。环境变量 AUDIT_RETENTION_DAYS 可覆盖默认值；管理后台设置优先于环境变量。"
              }
            </p>
          </div>
        </Card>
      )}
    </PageSection>
  );
}

function StartedBy({
  event,
  nameFor,
}: {
  event: AuditEvent;
  nameFor: (botId: string) => string;
}) {
  if (event.initiatorKind === "routine") {
    return (
      <span
        className="font-medium text-warning"
        title={event.initiatorId ?? undefined}
      >
        {"定时任务"}
      </span>
    );
  }
  if (event.initiatorKind === "handoff") {
    return (
      <span
        className="font-medium text-warning"
        title={event.initiatorId ?? undefined}
      >
        {event.initiatorId ? `由 ${nameFor(event.initiatorId)} 传递` : "已移交"}
      </span>
    );
  }
  if (
    event.initiatorKind === "responsibility" ||
    event.initiatorKind === "memory"
  ) {
    return (
      <span
        className="font-medium text-warning"
        title={event.initiatorId ?? undefined}
      >
        {event.initiatorKind === "memory" ? "记忆源" : "长期任务"}
      </span>
    );
  }
  if (event.initiatorKind === "deployment") {
    return <span className="text-muted-foreground">{"此部署"}</span>;
  }
  return <span className="text-muted-foreground">{"个人"}</span>;
}

function Row({
  event,
  nameFor,
}: {
  event: AuditEvent;
  nameFor: (botId: string) => string;
}) {
  const payload = event.payload ?? {};
  const decision = (payload.decision ?? {}) as {
    allowed?: boolean;
    mode?: string;
    rule?: string | null;
    carriedOut?: boolean;
  };
  const element = payload.element as
    | { role?: string; name?: string }
    | string
    | undefined;
  const outcome = outcomeOf(event.eventType);
  const refused = outcome === "refused";
  const stalled = event.eventType === "agent.stream_stalled";
  /*
   * Three different things, and the difference is what somebody comes to this row to find out.
   *
   * A person naming a coworker, the router matching one, and the router giving up and using the
   * default are not the same event, and one label covering all three would make the row worth less
   * than the reason line under it. Nothing here is a refusal, so none of them take the refusal
   * colour.
   */
  const routed =
    event.eventType === "channel.routed"
      ? payload.viaMention === true
        ? "你点名了这个机器人"
        : payload.fallback === true
          ? "交给默认机器人"
          : "交给对应的机器人"
      : null;
  // Allowed by policy but not carried out. A stalled turn belongs in the same family: the Bot was
  // asked and the answer never arrived. Colour is how this table is read, and a row left in the
  // muted foreground reads as "Allowed", which a turn nobody ever got an answer to was not.
  const failed = outcome === "did-not-happen";
  const silence = stalled ? silenceOf(payload) : null;

  return (
    <TableRow className="border-border border-t align-top">
      <TableCell className="whitespace-nowrap px-3 py-2 text-muted-foreground tabular-nums lg:px-4">
        {new Date(event.createdAt).toLocaleString("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </TableCell>
      <TableCell className="break-words px-3 py-2 font-medium [overflow-wrap:anywhere] lg:px-4">
        {/* 电脑工具名中文化（DOG-02）；原始 computer_* 仍在 payload。 */}
        {typeof payload.action === "string" ? (
          computerActionLabel(payload.action)
        ) : (
          // 事件类型显示中文名，原始类型放悬停（CB-056，DESIGN.md §71.6）。
          <span title={event.eventType}>{eventLabel(event.eventType)}</span>
        )}
      </TableCell>
      <TableCell className="break-words px-3 py-2 [overflow-wrap:anywhere] lg:px-4">
        {/*
         * A routing row's subject is the coworker it went to, and it is the only thing on the row
         * worth reading. Its target type is `agent`, which is not a named target because everywhere
         * else an agent id appears it belongs in the Bot column; here nothing acted, so there is no
         * Bot and the target is all there is. Rendered through `nameFor` so it reads as the name on
         * the roster rather than the immutable id.
         */}
        {event.eventType === "channel.routed" && event.targetId ? (
          <span title={event.targetId}>{nameFor(event.targetId)}</span>
        ) : /*
         * A discovery row's subject is the narrowing itself, so the numbers are the subject. A
         * reader asking "why did it not call the tool" needs to see that eleven of thirty were
         * offered before anything else on the row means anything.
         */
        event.eventType === "mcp.tools_discovered" ? (
          <span className="font-mono text-xs">
            {typeof payload.offered === "number" &&
            typeof payload.granted === "number"
              ? `提供 ${payload.offered} / ${payload.granted} 个工具`
              : "-"}
          </span>
        ) : /* Named targets and file paths are the audit subject before page elements. */
        NAMED_TARGETS.has(event.targetType) && event.targetId ? (
          <span className="font-mono text-xs">
            {event.targetId}
            {typeof payload.function === "string" ? (
              <span className="text-muted-foreground">
                {" "}
                · {payload.function}
              </span>
            ) : null}
          </span>
        ) : typeof payload.file === "string" ? (
          <span className="font-mono text-xs">{payload.file}</span>
        ) : typeof payload.command === "string" ? (
          // The command is the subject of its own row, the way a path is for a file action.
          <span className="font-mono text-xs">{payload.command}</span>
        ) : typeof element === "object" && element?.name ? (
          <span>
            {element.name}
            {element.role ? (
              <span className="text-muted-foreground"> ({element.role})</span>
            ) : null}
          </span>
        ) : typeof element === "string" ? (
          <span className="text-muted-foreground">
            {auditFailureLabel(element)}
          </span>
        ) : (
          <span className="text-muted-foreground">-</span>
        )}
        {/* Page host is meaningful only for browser actions, not workspace file actions. */}
        {typeof payload.file !== "string" &&
        typeof payload.command !== "string" &&
        typeof payload.page === "string" &&
        payload.page ? (
          <div className="text-xs text-muted-foreground">
            {urlHost(payload.page)}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="break-words px-3 py-2 text-muted-foreground [overflow-wrap:anywhere] lg:px-4">
        {typeof payload.bot === "string" ? (
          // Keep the immutable bot id available even when names collide.
          <span title={payload.bot}>{nameFor(payload.bot)}</span>
        ) : (
          "-"
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap px-3 py-2 lg:px-4">
        <StartedBy event={event} nameFor={nameFor} />
      </TableCell>
      <TableCell className="break-words px-3 py-2 [overflow-wrap:anywhere] lg:px-4">
        <span
          className={
            refused
              ? "font-medium text-destructive"
              : failed
                ? "font-medium text-warning"
                : "text-muted-foreground"
          }
        >
          {routed ??
            DECISIONS[event.eventType] ??
            (refused ? "已阻止" : failed ? "未发生" : "允许")}
        </span>
        {/* Refusal reasons mirror the conversation-facing reason. */}
        {(event.eventType === "component.refused" ||
          event.eventType === "component.function_refused" ||
          event.eventType === "mcp.call_rejected") &&
        typeof payload.reason === "string" ? (
          <div className="mt-0.5 max-w-[22rem] break-words text-xs text-muted-foreground">
            {auditFailureLabel(payload.reason)}
          </div>
        ) : null}
        {/*
         * Why this run was offered what it was, which is the only part of a discovery row that
         * cannot be worked out from the numbers. "Nothing declared" and "selector unavailable" both
         * offer everything and mean entirely different things about the deployment.
         */}
        {event.eventType === "mcp.tools_discovered" &&
        typeof payload.reason === "string" ? (
          <div className="mt-0.5 text-xs text-muted-foreground">
            {DISCOVERY_REASONS[payload.reason] ?? payload.reason}
            {Array.isArray(payload.skills) && payload.skills.length > 0
              ? `：${payload.skills.join(", ")}`
              : ""}
          </div>
        ) : null}
        {event.eventType === "mcp.callback_refused" &&
        typeof payload.refusal === "string" ? (
          <div className="mt-0.5 text-xs text-muted-foreground">
            {payload.refusal}
          </div>
        ) : null}
        {/*
         * Why the conversation went where it went, which is the whole reason the row is written.
         * Without it a routing row says "Allowed" and names nobody, which is indistinguishable from
         * a row that failed to write.
         */}
        {event.eventType === "channel.routed" &&
        typeof payload.reason === "string" ? (
          /*
           * A width rather than a max-width, because the table lays itself out from its content and
           * a max-width on a block inside a cell does not constrain that. A router's reason is a
           * sentence a model wrote, not a rule name, and left unbounded in the last column it
           * pushes the table wider than the page and the end of the sentence goes off the edge,
           * where nobody scrolls to find it.
           */
          <div className="mt-0.5 w-[22rem] break-words text-xs text-muted-foreground">
            {payload.reason}
          </div>
        ) : null}
        {event.eventType === "bot.declined" &&
        typeof payload.reason === "string" ? (
          <div className="mt-0.5 text-xs text-muted-foreground">
            {payload.reason}
            <span className="italic">{", 由机器人本身报告"}</span>
          </div>
        ) : null}
        {failed && typeof payload.failure === "string" ? (
          <div className="mt-0.5 max-w-[22rem] break-words text-xs text-muted-foreground">
            {auditFailureLabel(payload.failure)}
          </div>
        ) : null}
        {/*
         * The two numbers the stall row is worth reading for. Without them every stalled turn looks
         * the same, and the difference between an endpoint that dies halfway through an answer and
         * one that never begins is the difference between a slow Bot and a dead one.
         */}
        {silence ? (
          <div className="mt-0.5 text-xs text-muted-foreground">{silence}</div>
        ) : null}
        {/* Show concrete policy rules, but suppress the uninformative default `true` allow rule. */}
        {decision.rule && decision.rule !== "true" ? (
          <div className="mt-0.5 font-mono text-xs text-muted-foreground">
            {decision.rule}
          </div>
        ) : null}
        {decision.mode === "dry-run" &&
        decision.allowed === false &&
        decision.carriedOut ? (
          <div className="text-xs text-muted-foreground">
            试运行：只记录，没有拦
          </div>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/**
 * Target types whose id is a name worth putting on screen.
 *
 * Anything else falls through to the element or file subject.
 */
/**
 * Why a run was offered the tools it was, in words rather than in the slug the server writes.
 *
 * Every one of these looks the same from outside: the Bot was handed some tools. The distinction is
 * the difference between a deployment that narrowed on purpose, one that has never declared a skill,
 * and one whose selector could not be reached, and only the last is a fault.
 */
const DISCOVERY_REASONS: Record<string, string> = {
  "under-floor": "工具不多，全部提供",
  "nothing-declared": "没有技能声明这些工具",
  unavailable: "没法挑选，全部提供",
  "nothing-chosen": "没有对得上的技能，全部提供",
  selected: "按技能挑选",
};

const NAMED_TARGETS = new Set([
  "component",
  "mcp_tool",
  "mcp_server",
  "skill",
  "credential",
]);

const DECISIONS: Record<string, string> = {
  "bot.declined": "机器人拒绝了",
  // Not a refusal, so not the refusal colour: nothing was blocked. The Bot was asked and never
  // answered, which is the same complaint as an action that was allowed and then did not happen.
  "agent.stream_stalled": "机器人没有回应",
  "computer.policy_loaded": "启动时载入权限规则",
  "computer.isolation_loaded": "启动时载入隔离设置",
  "computer.control_taken": "你接管了电脑",
  "computer.control_released": "交还给机器人",
  "computer.help_requested": "机器人请你帮忙",
  "computer.secret_requested": "机器人要一个密钥",
  "computer.secret_supplied": "你提供了密钥",
  "computer.reset": "电脑已重置",
  "computer.updated": "电脑已更新",
  "computer.stopped": "你按了停止",

  "component.granted": "已授予此机器人",
  "component.revoked": "已从此机器人收回",
  "component.published": "已发布，所有机器人均可使用",
  "component.unpublished": "未发布，任何机器人都不能使用",
  "component.draft_saved": "草稿已保存，尚未发布",
  "component.refused": "已拒绝",
  "component.function_granted": "可读取",
  "component.function_revoked": "不再可读取",
  "component.function_called": "读取了真实数据",
  "component.function_refused": "已拒绝",
  // A function failure is execution failure, not a policy refusal.
  "component.function_failed": "无法读取",

  // Not a call and not a decision: the tools this run was allowed to see. Worded so nobody reads it
  // as permission, which it is not — everything named was already granted.
  "mcp.tools_discovered": "这一轮可用的工具",
  "mcp.call_succeeded": "代机器人调用",
  "mcp.call_rejected": "已阻止",
  "mcp.call_failed": "服务器没有响应",
  // Not "已阻止": nothing about the Bot was judged, because nothing proved which Bot it was.
  "mcp.callback_refused": "无法确认是哪个机器人",

  "configuration.changed": "配置已更改",
  "credential.created": "凭据已保存",
  "turn.model_resolved": "已解析回合模型",
  "quota.changed": "已修改",
  "audit.exported": "已导出",
  "audit.retention_changed": "已修改",
  "gateway.account_created": "已创建",
  "gateway.account_updated": "已修改",
  "gateway.account_deleted": "已删除",
  "gateway.invite_created": "已创建",
  "gateway.invite_revoked": "已作废",
  "gateway.invite_used": "已使用",
  "gateway.invites_toggled": "已修改",
  "gateway.password_reset_requested": "已生成重置链接",
};

/** 「操作」列：事件类型的中文名。没收录的按「对象 + 动作」拼，再不行显示原始类型。 */
const EVENT_LABELS: Record<string, string> = {
  "computer.action_allowed": "电脑操作",
  "computer.action_failed": "电脑操作失败",
  "computer.action_refused": "电脑操作被拦",
  "computer.policy_loaded": "载入权限规则",
  "computer.isolation_loaded": "载入隔离设置",
  "computer.control_taken": "接管电脑",
  "computer.control_released": "交还电脑",
  "computer.help_requested": "请求帮忙",
  "computer.sign_in_requested": "请求代登录",
  "computer.secret_requested": "请求密钥",
  "computer.secret_supplied": "提供密钥",
  "computer.reset": "重置电脑",
  "approval.rule_changed": "修改审批规则",
  "approval.settings_changed": "修改审批设置",
  "approval.requested": "发起审批",
  "approval.approved": "批准审批",
  "approval.denied": "拒绝审批",
  "bot.created": "新建机器人",
  "bot.deleted": "删除机器人",
  "bot.updated": "修改机器人",
  "bot.reset": "重置机器人",
  "bot.declined": "机器人拒绝",
  "bot.follow_up_scheduled": "安排跟进",
  "configuration.changed": "修改设置",
  "api_token.created": "创建 API 令牌",
  "api_token.revoked": "撤销 API 令牌",
  "external_api.request": "外部 API 调用",
  "external_api.auth_failed": "外部 API 鉴权失败",
  "external_api.rate_limited": "外部 API 限流",
  "mcp.tools_discovered": "准备工具",
  "panel.action": "面板操作",
  "channel.routed": "分配对话",
  "channel.deleted": "删除对话",
  "component.published": "发布组件",
  "workflow.run_started": "工作流开始",
  "workflow.run_finished": "工作流结束",
  "workflow.approval_decided": "工作流审批",
  "agent.stream_stalled": "回答中断",
  "turn.model_resolved": "回合解析模型",
  "quota.changed": "修改配额",
  "audit.exported": "导出审计日志",
  "audit.retention_changed": "修改审计保留策略",
  "gateway.account_created": "新建账号",
  "gateway.account_updated": "修改账号",
  "gateway.account_deleted": "删除账号",
  "gateway.invite_created": "创建邀请",
  "gateway.invite_revoked": "作废邀请",
  "gateway.invite_used": "使用邀请",
  "gateway.invites_toggled": "开关邀请",
  "gateway.password_reset_requested": "请求重置密码",
  "account.data_exported": "导出账号数据",
  "account.deleted": "删除账号",
  "session.signed_in": "登录",
  "session.refused": "登录被拒",
  "person.admin_by_configuration": "配置授予管理员",
};
const EVENT_NOUNS: Record<string, string> = {
  bot: "机器人",
  agent: "机器人",
  computer: "电脑",
  configuration: "设置",
  channel: "对话",
  component: "组件",
  credential: "凭据",
  skill: "技能",
  mcp: "工具",
  panel: "面板",
  workflow: "工作流",
  routines: "定时任务",
  session: "登录",
  memory: "记忆",
  approval: "审批",
};
const EVENT_VERBS: Record<string, string> = {
  created: "新建",
  deleted: "删除",
  updated: "修改",
  changed: "修改",
  reset: "重置",
  published: "发布",
  unpublished: "取消发布",
  granted: "授予",
  revoked: "收回",
  refused: "被拒绝",
  failed: "失败",
  started: "开始",
  finished: "结束",
};
function eventLabel(type: string): string {
  if (EVENT_LABELS[type]) return EVENT_LABELS[type];
  const [noun, verb] = type.split(".");
  const n = EVENT_NOUNS[noun ?? ""];
  const v = EVENT_VERBS[(verb ?? "").split("_").pop() ?? ""];
  return n && v ? `${v}${n}` : type;
}
