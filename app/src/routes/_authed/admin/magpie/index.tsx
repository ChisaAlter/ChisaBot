import { pageHead } from "@/lib/page-title";
import {
  IconActivity,
  IconArrowRight,
  IconBrain,
  IconClock,
  IconDownload,
  IconExternalLink,
  IconNetwork,
  IconPlugConnected,
  IconServer,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import type { MagpieOverview } from "../../../../../../shared/model-selection";
import type { SystemUpdateOverview } from "../../../../../../shared/system-update";
import { ProviderMark } from "@/components/agents/model-picker";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  MagpieInstallSection,
  MagpieIsolationWarning,
  MagpieNextSteps,
} from "@/components/magpie/magpie-install";
import {
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { RefreshButton } from "@/components/ui/refresh-button";
import { ErrorCard, StatTile } from "@/components/ui/skyglass";
import {
  MAGPIE_CONSOLE_PATH,
  agoText,
  magpieOverviewQueryOptions,
  refreshMagpieOverviewMutationOptions,
} from "@/lib/magpie";
import {
  loadModelCatalog,
  modelSelectionKeys,
} from "@/lib/model-selection/queries";
import { notifyModelSelectionChanged } from "@/lib/model-selection/sync";
import {
  durationText,
  requestSystemUpdate,
  systemUpdateKeys,
  systemUpdateQueryOptions,
  useElapsed,
} from "@/lib/system-update";

export const Route = createFileRoute("/_authed/admin/magpie/")({
  head: () => pageHead("模型平台 Magpie"),
  component: MagpiePage,
});

const SYNC_FEEDBACK = {
  pending: "同步中…",
  success: "已同步",
  error: "同步失败",
};

export function magpiePageDescription(overview?: MagpieOverview): string {
  if (!overview) {
    return "管理自托管的 Magpie 模型网关状态、模型同步与控制台入口。";
  }
  if (!overview.configured) {
    return "自托管的 Magpie 模型网关可统一管理模型服务、账户与调用密钥。安装并配置后，可在这里查看网关状态与模型同步。";
  }
  if (overview.connection?.viaMagpie) {
    return "当前机器人的模型请求正经由自托管的 Magpie 网关调用。这里查看网关状态与模型同步，并可直接打开管理控制台。";
  }
  return "Magpie 网关已接入，但当前模型设置仍在使用其他接口。这里可查看网关状态、打开管理控制台，或前往模型设置切换接入。";
}

/**
 * 管理后台 → 模型平台 Magpie。展示网关运行状态、模型同步状态与内嵌控制台入口。
 */
function MagpiePage() {
  const queryClient = useQueryClient();
  const overview = useQuery(magpieOverviewQueryOptions());
  const refreshOverview = useMutation(
    refreshMagpieOverviewMutationOptions(queryClient),
  );

  async function refreshStatus() {
    const next = await refreshOverview.mutateAsync();
    if (!next.reachable) throw new Error(next.error ?? "Magpie 不可访问");
  }

  async function syncModels() {
    await loadModelCatalog(true);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: modelSelectionKeys.catalog }),
      queryClient.invalidateQueries({ queryKey: modelSelectionKeys.agents }),
    ]);
    notifyModelSelectionChanged();
    await queryClient.invalidateQueries({
      queryKey: magpieOverviewQueryOptions().queryKey,
    });
  }

  return (
    <PageShell
      action={
        <div className="flex items-center gap-2">
          <RefreshButton onRefresh={refreshStatus} size="sm" variant="outline">
            {"刷新状态"}
          </RefreshButton>
          <Button
            disabled={!overview.data?.managementAvailable}
            nativeButton={false}
            render={<Link to="/admin/magpie/console" />}
            size="sm"
          >
            <IconNetwork />
            {"打开 Magpie 管理"}
          </Button>
        </div>
      }
      description={magpiePageDescription(overview.data)}
      title="模型平台 Magpie"
    >
      {overview.isPending ? (
        <PageSkeleton rows={4} tall />
      ) : !overview.data ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void overview.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={overview.error?.message ?? "无法读取 Magpie 状态。"}
          title="Magpie 状态暂时无法读取"
        />
      ) : (
        <Overview
          data={overview.data}
          onRefresh={() => void overview.refetch()}
          onSync={syncModels}
        />
      )}
    </PageShell>
  );
}

function Overview({
  data,
  onRefresh,
  onSync,
}: {
  data: MagpieOverview;
  onRefresh: () => void;
  onSync: () => Promise<void>;
}) {
  const update = useQuery(systemUpdateQueryOptions());
  const enabled = data.providers.filter((provider) => provider.enabled);
  const ready = enabled.filter((provider) => provider.ready).length;
  const disabled = data.providers.length - enabled.length;
  const catalog = data.catalog;

  if (!data.configured) {
    return (
      <>
        <MagpieInstallSection />
        <ConnectionSection data={data} onSync={onSync} />
      </>
    );
  }

  return (
    <>
      {update.data?.magpie?.managed &&
      data.reachable &&
      !data.connection?.viaMagpie ? (
        <MagpieNextSteps providers={data.providers.length} />
      ) : null}
      {update.data?.magpie?.managed ? (
        <MagpieIsolationWarning isolation={update.data.magpie.isolation} />
      ) : null}
      {!data.reachable ? (
        <ErrorCard
          className="mt-2"
          description={data.error ?? "无法连接 Magpie 管理接口。"}
          onRetry={onRefresh}
          title="Magpie 当前不可访问"
        />
      ) : null}

      <div className="magpie-stats">
        <StatTile
          delta={
            data.gatewayOn === false
              ? "网关已关闭"
              : data.reachable
                ? `检查于 ${agoText(data.checkedAt)}`
                : undefined
          }
          icon={<IconActivity className="size-4" />}
          label="网关状态"
          tone={data.reachable ? "ok" : "danger"}
          value={data.reachable ? "运行中" : "不可访问"}
        />
        <StatTile
          delta={
            [
              data.version ? `Magpie ${data.version}` : "",
              disabled ? `另有 ${disabled} 个已停用` : "",
            ]
              .filter(Boolean)
              .join(" · ") || undefined
          }
          icon={<IconServer className="size-4" />}
          label="就绪的提供方"
          tone={enabled.length && ready < enabled.length ? "warn" : undefined}
          value={data.reachable ? `${ready} / ${enabled.length}` : "—"}
        />
        <StatTile
          delta={
            catalog.source === "magpie"
              ? "来自 Magpie /v1/models"
              : catalog.count !== undefined
                ? "来自当前模型接口"
                : undefined
          }
          icon={<IconBrain className="size-4" />}
          label="可用模型"
          value={catalog.count ?? "—"}
        />
        <StatTile
          delta={
            catalog.autoRefreshMinutes
              ? `每 ${catalog.autoRefreshMinutes} 分钟自动同步`
              : "自动同步已关闭"
          }
          icon={<IconClock className="size-4" />}
          label="上次同步"
          tone={catalog.lastError ? "warn" : undefined}
          value={agoText(catalog.fetchedAt)}
        />
      </div>

      <GatewayUpdateSection magpieVersion={data.version} />

      <ConnectionSection data={data} onSync={onSync} />

      <PageSection
        description="在 Magpie 里添加的提供方与勾选的模型，会同步到机器人的模型选择器。"
        title="提供方"
      >
        {data.providers.length ? (
          <PageRows>
            {data.providers.map((provider) => (
              <SettingsRow
                badge={
                  <StatusPill
                    dot
                    tone={
                      !provider.enabled
                        ? "neutral"
                        : provider.ready
                          ? "ok"
                          : "danger"
                    }
                  >
                    {!provider.enabled
                      ? "已停用"
                      : provider.ready
                        ? "就绪"
                        : "未就绪"}
                  </StatusPill>
                }
                description={`${provider.id} · ${provider.models} 个模型开放给网关`}
                key={provider.id}
                kind="info"
                media={<ProviderMark provider={provider.id} />}
                title={provider.name}
              />
            ))}
          </PageRows>
        ) : (
          <PageEmpty>
            {data.reachable
              ? "Magpie 里还没有提供方，打开 Magpie 管理控制台添加一个。"
              : "Magpie 当前不可访问，暂时无法列出提供方。"}
          </PageEmpty>
        )}
      </PageSection>

      <PageSection title="Magpie 管理">
        <PageRows>
          <SettingsRow
            actions={
              data.managementAvailable ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    nativeButton={false}
                    render={
                      <a
                        href={MAGPIE_CONSOLE_PATH}
                        rel="noopener noreferrer"
                        target="_blank"
                      />
                    }
                    size="sm"
                    variant="ghost"
                  >
                    <IconExternalLink />
                    {"新窗口"}
                  </Button>
                  <Button
                    nativeButton={false}
                    render={<Link to="/admin/magpie/console" />}
                    size="sm"
                  >
                    {"打开"}
                    <IconArrowRight />
                  </Button>
                </div>
              ) : undefined
            }
            description={
              data.managementAvailable
                ? "在设置内嵌打开 Magpie 控制台管理提供方、模型、密钥、用量与路由（沿用 ChisaBot 登录）。"
                : "当前部署尚未配置 Magpie 管理连接与管理密钥，暂时无法内嵌控制台。请联系服务器运维人员完成配置。"
            }
            icon={IconPlugConnected}
            kind="control"
            title="Magpie 控制台"
          />
        </PageRows>
      </PageSection>
    </>
  );
}

/** 「ChisaBot 接入」：当前模型接口、默认模型和模型同步。 */
function ConnectionSection({
  data,
  onSync,
}: {
  data: MagpieOverview;
  onSync: () => Promise<void>;
}) {
  const catalog = data.catalog;
  return (
    <PageSection
      action={
        <RefreshButton
          feedback={SYNC_FEEDBACK}
          onRefresh={onSync}
          size="sm"
          variant="outline"
        >
          {"立即同步模型"}
        </RefreshButton>
      }
      description="ChisaBot 通过这个接口调用模型，并从它同步机器人可选的模型列表。"
      settingItem="magpie.gateway"
      title="ChisaBot 接入"
    >
      <PageRows>
        <SettingsRow
          badge={
            <StatusPill
              dot
              tone={data.connection?.viaMagpie ? "ok" : "warn"}
            >
              {data.connection?.viaMagpie ? "经由 Magpie" : "其他接口"}
            </StatusPill>
          }
          description={
            data.connection?.viaMagpie
              ? "聊天、长期任务和面板的模型请求都经由 Magpie 转发。"
              : "当前模型接口不是 Magpie，可在模型设置中调整。"
          }
          kind="info"
          title="模型网关"
        />
        <SettingsRow
          description={
            data.connection
              ? `${data.connection.protocol === "anthropic" ? "Anthropic 协议" : "OpenAI 兼容协议"} · ${data.connection.source === "saved" ? "设置中保存" : "环境变量"}`
              : undefined
          }
          kind="info"
          title="接口地址"
          value={
            <code className="magpie-code">
              {data.connection?.baseUrl ?? "—"}
            </code>
          }
        />
        <SettingsRow
          description="没有单独选择模型的机器人使用它；每个机器人也可以在聊天输入框里切换。"
          kind="info"
          title="部署默认模型"
          value={
            <code className="magpie-code">
              {data.connection?.defaultModel ?? "—"}
            </code>
          }
        />
        <SettingsRow
          badge={
            <StatusPill tone={catalog.lastError ? "warn" : "ok"}>
              {catalog.lastError
                ? "同步异常"
                : `${agoText(catalog.fetchedAt)}同步`}
            </StatusPill>
          }
          description={
            catalog.lastError
              ? `上次同步失败：${catalog.lastError}`
              : "启动时、刷新时与定时任务都会更新模型目录。"
          }
          kind="info"
          title="模型同步"
        />
        <SettingsRow
          description="更换协议、接口地址、默认模型或调用密钥。"
          kind="action"
          linkProps={{ to: "/admin/models" }}
          title="模型设置"
          value="前往"
        />
      </PageRows>
    </PageSection>
  );
}

const MAGPIE_UPDATE_STEPS: Record<string, string> = {
  prepare: "准备",
  pull: "拉取镜像",
  swap: "重建容器",
  health: "健康检查",
  done: "完成",
};

function stepLabel(step?: string) {
  return (step && MAGPIE_UPDATE_STEPS[step]) || "进行中";
}

function shortDigest(digest: string) {
  return digest.replace(/^sha256:/u, "").slice(0, 12);
}

export function GatewayUpdateSection({
  magpieVersion,
}: {
  magpieVersion?: string;
}) {
  const queryClient = useQueryClient();
  const update = useQuery(systemUpdateQueryOptions());
  const [busy, setBusy] = useState<"check" | "magpie" | null>(null);
  const [error, setError] = useState<{
    action: "check" | "magpie";
    message: string;
  } | null>(null);

  const data: SystemUpdateOverview | undefined = update.data;
  const gateway = data?.magpie;
  const job = data?.job?.action === "magpie" ? data.job : null;
  const queued = !job && (data?.pending.includes("magpie") ?? false);
  const running =
    queued || job?.status === "running" || job?.status === "queued";
  const blocked = data ? !data.configured || data.updaterOutdated : false;
  const lastLog = job?.log?.length ? job.log[job.log.length - 1] : undefined;
  const elapsed = useElapsed(job?.startedAt, running);
  const lastAttempt = data?.history.find((entry) => entry.action === "magpie");
  const rejected =
    lastAttempt?.status === "rejected" &&
    (!job ||
      Date.parse(lastAttempt.at) >
        Date.parse(job.finishedAt ?? job.startedAt ?? ""));

  async function run(action: "check" | "magpie") {
    setBusy(action);
    setError(null);
    try {
      await requestSystemUpdate(action);
      await queryClient.invalidateQueries({
        queryKey: systemUpdateKeys.overview,
      });
    } catch (failure) {
      setError({
        action,
        message: failure instanceof Error ? failure.message : "请求失败。",
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageSection
      action={
        <div className="flex items-center gap-2">
          <Button
            disabled={busy !== null || running}
            onClick={() => void run("check")}
            size="sm"
            type="button"
            variant="outline"
          >
            {"检查更新"}
          </Button>
          <Button
            disabled={busy !== null || running || blocked}
            onClick={() => void run("magpie")}
            size="sm"
            type="button"
          >
            <IconDownload />
            {gateway?.installed === false ? "安装最新版" : "更新到最新版"}
          </Button>
        </div>
      }
      description="Magpie 是自托管的模型网关，可就地升级到镜像标签最新版本，正在回答的对话不受影响。"
      title="网关版本与更新"
    >
      {error ? (
        <ErrorCard
          description={error.message}
          onRetry={() => void run(error.action)}
          title="操作没有完成"
        />
      ) : null}
      {blocked ? (
        <PageEmpty>
          {data?.configured
            ? "宿主机上的更新程序还是旧版本，请先在「系统更新」里更新一次。"
            : "这个部署尚未安装宿主机更新程序，暂不支持页面在线更新 Magpie。"}
        </PageEmpty>
      ) : null}

      <PageRows>
        <SettingsRow
          description="Magpie 接口返回的版本号。"
          kind="info"
          title="当前版本"
          value={<code className="magpie-code">{magpieVersion ?? "—"}</code>}
        />
        <SettingsRow
          badge={
            <StatusPill tone={gateway?.updateAvailable ? "warn" : "ok"}>
              {gateway?.updateAvailable
                ? "有新版本"
                : gateway
                  ? "已是最新"
                  : "未知"}
            </StatusPill>
          }
          description={
            gateway?.error
              ? `上次检查失败：${gateway.error}`
              : gateway?.checkedAt
                ? `宿主机 ${agoText(Date.parse(gateway.checkedAt))}查过镜像仓库。`
                : "宿主机尚未写入检查结果，可点击「检查更新」。"
          }
          kind="info"
          title="镜像版本"
        />
        {gateway?.currentDigest ? (
          <SettingsRow
            description={
              gateway.latestDigest && gateway.updateAvailable
                ? `镜像仓库最新为 ${shortDigest(gateway.latestDigest)}。`
                : "与镜像仓库摘要一致。"
            }
            kind="info"
            title="当前镜像摘要"
            value={
              <code className="magpie-code">
                {shortDigest(gateway.currentDigest)}
              </code>
            }
          />
        ) : null}
        {queued ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{"排队中"}</StatusPill>}
            description="已提交，等待宿主机更新程序接手。"
            kind="info"
            title="正在更新"
          />
        ) : null}
        {job && (job.status === "running" || job.status === "queued") ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{stepLabel(job.step)}</StatusPill>}
            description={
              [
                lastLog ?? "正在准备。",
                elapsed !== undefined ? `已用 ${durationText(elapsed)}` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            }
            kind="info"
            title="正在更新"
          />
        ) : null}
        {job && job.status === "succeeded" ? (
          <SettingsRow
            badge={<StatusPill tone="ok">{"成功"}</StatusPill>}
            description={
              [
                job.durationSec ? `用时 ${durationText(job.durationSec)}` : "",
                "摘要已与镜像仓库同步。",
              ]
                .filter(Boolean)
                .join(" · ")
            }
            kind="info"
            title="上次更新"
          />
        ) : null}
        {job && !running && job.status === "failed" ? (
          <SettingsRow
            badge={<StatusPill tone="danger">{"失败"}</StatusPill>}
            description={job.error ?? "详细日志见「系统更新」历史。"}
            kind="info"
            title="上次更新失败"
          />
        ) : null}
        {rejected ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{"未执行"}</StatusPill>}
            description={lastAttempt?.error ?? "宿主机没有执行这个请求。"}
            kind="info"
            title="上次更新没有执行"
          />
        ) : null}
      </PageRows>
    </PageSection>
  );
}
