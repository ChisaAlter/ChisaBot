import { IconRefresh, IconStethoscope } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { PageSection } from "@/components/layout/page-shell";
import {
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import { tryClient } from "@/lib/client";

type HealthCheck = {
  ok: boolean | null;
  configured?: boolean;
  error?: string;
  [key: string]: unknown;
};

type OpsHealthReport = {
  ok: boolean;
  checkedAt: string;
  version?: { version?: string; commit?: string; buildId?: string };
  checks: Record<string, HealthCheck>;
  budgets?: {
    totals?: Record<string, number>;
    last15m?: Record<string, number>;
    rates?: Record<string, number>;
  };
};

const CHECK_LABELS: Record<string, string> = {
  app: "应用",
  database: "数据库",
  magpie: "Magpie 模型网关",
  computer: "电脑执行节点",
  dsh: "DSH 运行时",
  assistant: "助手信号",
  localCaller: "本地调用认证",
};

const REPO = "https://github.com/ChisaAlter/ChisaBot";

function checkTone(check: HealthCheck | undefined): {
  tone: StatusTone;
  text: string;
} {
  if (!check) return { tone: "neutral", text: "未报告" };
  if (check.ok === true) return { tone: "ok", text: "正常" };
  if (check.ok === false) return { tone: "danger", text: "异常" };
  return { tone: "neutral", text: "未配置" };
}

async function loadHealth(): Promise<OpsHealthReport> {
  const response = await tryClient("/api/admin/health", {
    headers: { Accept: "application/json" },
  });
  const body = (await response.json().catch(() => null)) as
    | OpsHealthReport
    | { error?: string }
    | null;
  if (!body || !("checks" in body)) {
    throw new Error(
      (body as { error?: string } | null)?.error ??
        `健康检查失败（${response.status}）`,
    );
  }
  return body;
}

/** 管理后台只读健康面板：展示 `/api/admin/health` 的聚合结果与备份状态说明。 */
export function AdminHealthPanel() {
  const health = useQuery({
    queryKey: ["admin-health"],
    queryFn: loadHealth,
    refetchInterval: 60_000,
  });
  const report = health.data;

  return (
    <PageSection
      action={
        <Button
          disabled={health.isFetching}
          onClick={() => void health.refetch()}
          size="sm"
          type="button"
          variant="outline"
        >
          <IconRefresh className="size-3.5" />
          {"刷新"}
        </Button>
      }
      description="只读查看应用、数据库、模型网关、执行节点与预算状态；不包含任何密钥。"
      title="系统健康与备份"
    >
      {health.isPending ? (
        <Card className="p-4 text-sm text-muted-foreground">
          {"正在读取健康状态…"}
        </Card>
      ) : health.isError ? (
        <ErrorCard
          description={
            health.error instanceof Error
              ? health.error.message
              : "健康检查暂时不可用。"
          }
          onRetry={() => void health.refetch()}
          title="健康状态读取失败"
        />
      ) : report ? (
        <div className="space-y-3">
          <Card className="p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
              <IconStethoscope className="size-4" />
              <span className="font-medium">{"总体状态"}</span>
              <StatusPill dot tone={report.ok ? "ok" : "danger"}>
                {report.ok ? "正常" : "降级"}
              </StatusPill>
              <span className="text-muted-foreground">
                {`检查于 ${new Date(report.checkedAt).toLocaleString("zh-CN")}`}
              </span>
              {report.version?.version ? (
                <span className="text-muted-foreground">
                  {` · v${report.version.version}${report.version.commit ? ` (${report.version.commit.slice(0, 7)})` : ""}`}
                </span>
              ) : null}
            </div>
            <ul className="divide-y divide-border text-sm">
              {Object.entries(report.checks).map(([key, check]) => {
                const status = checkTone(check);
                return (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                    key={key}
                  >
                    <span>{CHECK_LABELS[key] ?? key}</span>
                    <span className="flex items-center gap-2">
                      {check.error ? (
                        <span className="max-w-[24rem] truncate text-xs text-muted-foreground">
                          {check.error}
                        </span>
                      ) : null}
                      <StatusPill tone={status.tone}>{status.text}</StatusPill>
                    </span>
                  </li>
                );
              })}
            </ul>
            {report.budgets?.last15m ? (
              <div className="mt-3 border-border border-t pt-3 text-xs text-muted-foreground">
                {"最近 15 分钟预算计数："}
                {Object.entries(report.budgets.last15m)
                  .slice(0, 8)
                  .map(([key, value]) => `${key}=${value}`)
                  .join(" · ")}
              </div>
            ) : null}
          </Card>
          <Card className="p-4 text-sm">
            <div className="mb-1 font-medium">{"备份状态"}</div>
            <p className="text-muted-foreground">
              {
                "全量备份由宿主机定时任务 chisabot-backup.timer 管理，备份目录与异地副本状态不在应用进程内，因此这里只读展示说明。在服务器上运行 `sudo bash /opt/chisabot-updater/complete-backup.sh --status` 可查看最近一次备份、完整性与异地副本回执。"
              }
            </p>
            <p className="mt-2 text-muted-foreground">
              <a
                className="underline underline-offset-2"
                href={`${REPO}/blob/main/docs/ops/restore-runbook.md`}
                rel="noreferrer"
                target="_blank"
              >
                {"查看备份与恢复手册"}
              </a>
            </p>
          </Card>
        </div>
      ) : null}
    </PageSection>
  );
}
