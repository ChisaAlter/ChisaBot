import { IconChartBar, IconDownload, IconRefresh, IconX } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  PageEmpty,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsDialog,
  type SettingsTabItem,
  SettingsTabs,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ContentEnter } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, ErrorCard, StatTile } from "@/components/ui/skyglass";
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
import {
  downloadUsageCsv,
  fetchUsageDetailPage,
  type UsageAnalyticsBucket,
  type UsageDetailEvent,
  usageExtendedQueryOptions,
} from "@/lib/admin-workbench";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { formatDateTime } from "@/lib/relative-time";

type DimensionKey =
  | "byProvider"
  | "byAgent"
  | "byScenario"
  | "byModel"
  | "byKind";

type RangePresetKey = "7" | "30" | "90" | "custom";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const DIMENSION_TABS: readonly SettingsTabItem<DimensionKey>[] = [
  { id: "byProvider", label: "按提供商" },
  { id: "byAgent", label: "按机器人" },
  { id: "byScenario", label: "按场景" },
  { id: "byModel", label: "按模型" },
  { id: "byKind", label: "按用途" },
];

const DIMENSION_HEADERS: Record<DimensionKey, string> = {
  byProvider: "提供商",
  byAgent: "机器人",
  byScenario: "场景",
  byModel: "模型",
  byKind: "用途",
};

const RANGE_TABS: readonly SettingsTabItem<RangePresetKey>[] = [
  { id: "7", label: "近 7 天" },
  { id: "30", label: "近 30 天" },
  { id: "90", label: "近 90 天" },
  { id: "custom", label: "自定义日期" },
];

function isValidIsoDate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!DATE_RE.test(trimmed)) return false;
  return Number.isFinite(Date.parse(trimmed));
}

function formatNumber(value: number): string {
  return value.toLocaleString("zh-CN");
}

function formatCost(costUsd: number | null): string {
  if (costUsd === null) return "未收录";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

function formatMs(ms: number): string {
  if (ms <= 0) return "—";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

/**
 * CB-146 用量分析深化卡片：provider/agent/scenario/model/kind 维度分组 +
 * 失败率与耗时分布 + 成本估算 + metadata-only 明细弹窗 + 管理员 CSV 导出（支持自定义区间）。
 */
export function UsageAnalyticsCard({
  settingItem,
}: {
  settingItem?: string;
} = {}) {
  const [rangeMode, setRangeMode] = useState<RangePresetKey>("30");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [dimension, setDimension] = useState<DimensionKey>("byProvider");
  const [agentFilter, setAgentFilter] = useState("");

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailEvents, setDetailEvents] = useState<UsageDetailEvent[]>([]);
  const [detailHasMore, setDetailHasMore] = useState(false);

  const isAdmin = useQuery(currentUserQueryOptions()).data?.role === "admin";
  const agentsQuery = useQuery(agentListQueryOptions());
  const agents = agentsQuery.data ?? [];

  const trimmedSince = since.trim();
  const trimmedUntil = until.trim();
  const sinceValid = trimmedSince === "" || isValidIsoDate(trimmedSince);
  const untilValid = trimmedUntil === "" || isValidIsoDate(trimmedUntil);
  const customActive =
    rangeMode === "custom" && trimmedSince !== "" && sinceValid && untilValid;

  const queryParams = customActive
    ? {
        since: trimmedSince,
        ...(trimmedUntil ? { until: trimmedUntil } : {}),
        ...(agentFilter ? { agentId: agentFilter } : {}),
      }
    : {
        days: rangeMode === "7" ? 7 : rangeMode === "90" ? 90 : 30,
        ...(agentFilter ? { agentId: agentFilter } : {}),
      };

  const extendedQuery = useQuery(usageExtendedQueryOptions(queryParams));

  const detailMutation = useMutation({
    mutationFn: (before?: string) =>
      fetchUsageDetailPage({
        limit: 50,
        ...(before ? { before } : {}),
        ...(agentFilter ? { agentId: agentFilter } : {}),
      }),
    onSuccess: (page, before) => {
      setDetailEvents((prev) =>
        before ? [...prev, ...page.events] : page.events,
      );
      setDetailHasMore(page.hasMore);
    },
    onError: (error) => toast.error(error.message),
  });

  function openDetailDialog() {
    setDetailEvents([]);
    setDetailHasMore(false);
    detailMutation.reset();
    setDetailOpen(true);
    detailMutation.mutate(undefined);
  }

  const exportAction = useAsyncAction(
    async () => {
      if (rangeMode === "custom" && (!trimmedSince || !sinceValid || !untilValid)) {
        throw new Error("请先填写合法的 YYYY-MM-DD 起始日期后再导出 CSV。");
      }
      await downloadUsageCsv(queryParams);
      toast.success("CSV 已开始下载");
    },
    { errorToast: (error) => error.message },
  );

  const report = extendedQuery.data?.analytics ?? null;
  const window_ = extendedQuery.data?.window ?? null;
  const buckets: UsageAnalyticsBucket[] = report ? report[dimension] : [];

  return (
    <PageSection
      action={
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin ? (
            <Button
              disabled={exportAction.state === "pending"}
              onClick={() => void exportAction.run()}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconDownload className="size-3.5" />
              {"导出 CSV"}
            </Button>
          ) : null}
          <Button
            data-testid="usage-detail-open"
            onClick={openDetailDialog}
            size="sm"
            type="button"
            variant="outline"
          >
            {"请求明细"}
          </Button>
          <Button
            disabled={extendedQuery.isFetching}
            onClick={() => void extendedQuery.refetch()}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconRefresh className="size-3.5" />
            {"刷新"}
          </Button>
        </div>
      }
      description="按提供商 / 机器人 / 场景 / 模型 / 用途维度分组，失败率与耗时分布，成本为内置单价表估算（未收录模型不计入并标注覆盖率）；明细与导出绝不包含任何 prompt / 输入 / 输出内容。"
      settingItem={settingItem}
      title="用量分析（维度 · 成本 · 失败率）"
    >
      <div className="space-y-4" data-testid="usage-analytics-card">
        <div className="flex flex-wrap items-center gap-3">
          <SettingsTabs
            ariaLabel="统计时间窗口"
            items={RANGE_TABS}
            onChange={(next) => {
              setRangeMode(next);
              if (next !== "custom") {
                setSince("");
                setUntil("");
              }
            }}
            value={rangeMode}
          />
          <Select
            onValueChange={(next) => {
              if (next) setAgentFilter(next === "__all__" ? "" : next);
            }}
            value={agentFilter || "__all__"}
          >
            <SelectTrigger
              aria-label="按机器人筛选"
              className="h-8 w-auto min-w-32"
              data-testid="usage-analytics-agent-filter"
            >
              <SelectValue>
                {agentFilter
                  ? (agents.find((agent) => agent.id === agentFilter)?.name ??
                    agentFilter)
                  : "全部机器人"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{"全部机器人"}</SelectItem>
              {agents.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {rangeMode === "custom" ? (
            <div className="flex flex-wrap items-end gap-2">
              <Field className="w-auto" data-invalid={!sinceValid}>
                <FieldLabel className="text-xs" htmlFor="usage-analytics-since">
                  {"起始日期"}
                </FieldLabel>
                <Input
                  aria-invalid={!sinceValid}
                  className="h-8 w-36 font-mono text-xs"
                  id="usage-analytics-since"
                  onChange={(event) => setSince(event.target.value)}
                  placeholder="YYYY-MM-DD"
                  spellCheck={false}
                  value={since}
                />
              </Field>
              <Field className="w-auto" data-invalid={!untilValid}>
                <FieldLabel className="text-xs" htmlFor="usage-analytics-until">
                  {"截止日期"}
                </FieldLabel>
                <Input
                  aria-invalid={!untilValid}
                  className="h-8 w-36 font-mono text-xs"
                  id="usage-analytics-until"
                  onChange={(event) => setUntil(event.target.value)}
                  placeholder="YYYY-MM-DD"
                  spellCheck={false}
                  value={until}
                />
              </Field>
              <Button
                aria-label="清空自定义日期"
                onClick={() => {
                  setSince("");
                  setUntil("");
                  setRangeMode("30");
                }}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <IconX className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
        {rangeMode === "custom" && (!sinceValid || !untilValid) ? (
          <p className="text-destructive text-xs" role="alert">
            {"请按 YYYY-MM-DD 格式填写合法日期（例如 2026-12-01）。"}
          </p>
        ) : null}

        {extendedQuery.isPending ? (
          <PageSkeleton rows={3} />
        ) : extendedQuery.error || !report ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void extendedQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={
              extendedQuery.error?.message ?? "暂时无法加载用量分析数据。"
            }
            title="用量分析不可用"
          />
        ) : (
          <ContentEnter
            className="space-y-4"
            key={`${rangeMode}:${trimmedSince}:${trimmedUntil}:${agentFilter}`}
          >
            {window_?.truncated ? (
              <p className="text-warning text-[13px]">
                {`当前窗口超过 10,000 条上限，已按最新 ${formatNumber(window_.eventCount)} 条聚合（成本覆盖率 ${formatPercent(report.summary.costCoverage)}）。`}
              </p>
            ) : (
              <p className="text-muted-foreground text-xs tabular-nums">
                {`统计事件 ${formatNumber(window_?.eventCount ?? 0)} 条 · 单价覆盖率 ${formatPercent(report.summary.costCoverage)}`}
              </p>
            )}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <StatTile
                delta={`${formatNumber(report.summary.inputTokens + report.summary.outputTokens)} Token`}
                icon={<IconChartBar className="size-4" />}
                label="总请求"
                value={formatNumber(report.summary.requests)}
              />
              <StatTile
                delta={`${formatNumber(report.summary.errors)} 次失败`}
                label="失败率"
                tone={report.summary.failureRate > 0.05 ? "warn" : undefined}
                value={formatPercent(report.summary.failureRate)}
              />
              <StatTile
                delta={
                  report.summary.costUsd === null
                    ? "未收录模型单价"
                    : "内置单价表估算"
                }
                label="成本估算"
                value={formatCost(report.summary.costUsd)}
              />
              <StatTile
                delta={`p95 ${formatMs(report.summary.latency.p95Ms)} · 峰值 ${formatMs(report.summary.latency.maxMs)}`}
                label="耗时 p50"
                value={formatMs(report.summary.latency.p50Ms)}
              />
            </div>

            <Card className="space-y-3 p-4">
              <div className="sm:hidden">
                <Select
                  onValueChange={(next) => {
                    if (next) setDimension(next as DimensionKey);
                  }}
                  value={dimension}
                >
                  <SelectTrigger aria-label="聚合维度" className="h-9 w-full">
                    <SelectValue>
                      {DIMENSION_TABS.find((t) => t.id === dimension)?.label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {DIMENSION_TABS.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="hidden sm:block">
                <SettingsTabs
                  ariaLabel="聚合维度"
                  items={DIMENSION_TABS}
                  onChange={setDimension}
                  value={dimension}
                />
              </div>
              {buckets.length === 0 ? (
                <PageEmpty>
                  {
                    "窗口内该维度没有用量事件——轻量单次调用（标题/审查/建议）目前不记账。"
                  }
                </PageEmpty>
              ) : (
                <Table className="w-full text-xs tabular-nums">
                  <TableCaption>{"按维度统计的模型用量明细"}</TableCaption>
                  <TableHeader>
                    <TableRow className="border-b text-muted-foreground">
                      <TableHead className="py-1.5 text-left font-medium">
                        {DIMENSION_HEADERS[dimension]}
                      </TableHead>
                      <TableHead className="py-1.5 text-right font-medium">
                        {"调用"}
                      </TableHead>
                      <TableHead className="py-1.5 text-right font-medium">
                        {"失败"}
                      </TableHead>
                      <TableHead className="py-1.5 text-right font-medium">
                        {"Token"}
                      </TableHead>
                      <TableHead className="py-1.5 text-right font-medium">
                        {"成本估算"}
                      </TableHead>
                      <TableHead className="py-1.5 text-right font-medium">
                        {"均耗时"}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {buckets.slice(0, 20).map((bucket) => (
                      <TableRow
                        className="border-b border-border/40"
                        key={bucket.key}
                      >
                        <TableCell className="max-w-48 truncate py-1.5 pr-2">
                          {bucket.key}
                        </TableCell>
                        <TableCell className="py-1.5 text-right">
                          {formatNumber(bucket.requests)}
                        </TableCell>
                        <TableCell className="py-1.5 text-right">
                          {bucket.errors > 0 ? (
                            <span className="text-destructive">
                              {formatNumber(bucket.errors)}
                            </span>
                          ) : (
                            "0"
                          )}
                        </TableCell>
                        <TableCell className="py-1.5 text-right">
                          {formatNumber(
                            bucket.inputTokens + bucket.outputTokens,
                          )}
                        </TableCell>
                        <TableCell className="py-1.5 text-right">
                          {formatCost(bucket.costUsd)}
                        </TableCell>
                        <TableCell className="py-1.5 text-right">
                          {formatMs(bucket.avgDurationMs)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Card>
          </ContentEnter>
        )}
      </div>

      <SettingsDialog
        className="sm:max-w-3xl"
        description="只含元数据——本账本从不记录任何 prompt / 输入 / 输出内容。"
        footer={
          <>
            {detailHasMore ? (
              <Button
                className="mr-auto"
                disabled={detailMutation.isPending}
                onClick={() => {
                  const last = detailEvents[detailEvents.length - 1];
                  if (last) detailMutation.mutate(last.createdAt);
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {detailMutation.isPending ? "加载中…" : "加载更多"}
              </Button>
            ) : null}
            <Button
              onClick={() => setDetailOpen(false)}
              type="button"
              variant="outline"
            >
              {"关闭"}
            </Button>
          </>
        }
        onOpenChange={setDetailOpen}
        open={detailOpen}
        testId="usage-detail-dialog"
        title="请求明细（metadata-only）"
      >
        <div className="max-h-[60vh] overflow-auto">
          {detailEvents.length === 0 && detailMutation.isPending ? (
            <PageSkeleton rows={3} />
          ) : detailMutation.isError && detailEvents.length === 0 ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => detailMutation.mutate(undefined)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              description={detailMutation.error.message}
              title="请求明细读取失败"
            />
          ) : detailEvents.length === 0 ? (
            <PageEmpty>{"窗口内没有用量事件。"}</PageEmpty>
          ) : (
            <div className="space-y-3">
              {detailMutation.isError ? (
                <ErrorCard
                  action={
                    <Button
                      onClick={() => {
                        const last = detailEvents[detailEvents.length - 1];
                        detailMutation.mutate(last?.createdAt);
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {"重试加载更多"}
                    </Button>
                  }
                  description={detailMutation.error.message}
                  title="加载更多明细失败"
                />
              ) : null}
              <Table className="w-full text-xs tabular-nums">
                <TableCaption>{"模型调用用量事件明细"}</TableCaption>
                <TableHeader>
                  <TableRow className="border-b text-muted-foreground">
                    <TableHead className="py-1.5 text-left font-medium">
                      {"时间"}
                    </TableHead>
                    <TableHead className="py-1.5 text-left font-medium">
                      {"场景/用途"}
                    </TableHead>
                    <TableHead className="py-1.5 text-left font-medium">
                      {"模型"}
                    </TableHead>
                    <TableHead className="py-1.5 text-right font-medium">
                      {"Token"}
                    </TableHead>
                    <TableHead className="py-1.5 text-right font-medium">
                      {"耗时"}
                    </TableHead>
                    <TableHead className="py-1.5 text-left font-medium">
                      {"状态"}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detailEvents.map((event) => (
                    <TableRow className="border-b border-border/40" key={event.id}>
                      <TableCell className="py-1.5 pr-2 whitespace-nowrap">
                        {formatDateTime(event.createdAt)}
                      </TableCell>
                      <TableCell className="py-1.5 pr-2">
                        {event.scenario || event.kind}
                        {event.agentId ? ` · ${event.agentId}` : ""}
                      </TableCell>
                      <TableCell className="py-1.5 pr-2">{event.modelId}</TableCell>
                      <TableCell className="py-1.5 pr-2 text-right">
                        {formatNumber(event.inputTokens + event.outputTokens)}
                      </TableCell>
                      <TableCell className="py-1.5 pr-2 text-right">
                        {formatMs(event.durationMs)}
                      </TableCell>
                      <TableCell className="py-1.5">
                        {event.status === "error" ? (
                          <StatusPill tone="danger">
                            {event.errorKind || "失败"}
                          </StatusPill>
                        ) : (
                          <StatusPill tone="ok">{"成功"}</StatusPill>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </SettingsDialog>
    </PageSection>
  );
}
