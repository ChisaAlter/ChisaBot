import {
  IconActivity,
  IconArrowRight,
  IconBrain,
  IconClock,
  IconCloudUpload,
  IconExternalLink,
  IconNetwork,
  IconPlugConnected,
  IconServer,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ProviderMark } from "@/components/agents/model-picker";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { GatewayUpdateSection } from "@/components/magpie/gateway-update-section";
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { RefreshButton } from "@/components/ui/refresh-button";
import { ErrorCard, StatTile } from "@/components/ui/skyglass";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import {
  agoText,
  MAGPIE_CONSOLE_PATH,
  magpieOverviewQueryOptions,
  refreshMagpieOverviewMutationOptions,
} from "@/lib/magpie";
import {
  loadModelCatalog,
  modelSelectionKeys,
} from "@/lib/model-selection/queries";
import { notifyModelSelectionChanged } from "@/lib/model-selection/sync";
import { pageHead } from "@/lib/page-title";
import { systemUpdateQueryOptions } from "@/lib/system-update";
import type { MagpieOverview } from "../../../../../../shared/model-selection";

export const Route = createFileRoute("/_authed/admin/magpie/")({
  head: () => pageHead("模型平台 Magpie"),
  component: MagpiePage,
});

const SYNC_FEEDBACK = {
  pending: "同步中…",
  success: "已同步",
  error: "同步失败",
};

export function magpiePageDescription(
  overview?: MagpieOverview,
  desktopLocal?: boolean,
): string {
  if (!overview) {
    return "管理自托管的 Magpie 模型网关状态、模型同步与控制台入口。";
  }
  if (!overview.configured && desktopLocal) {
    return "本地模式下模型请求直接发往「模型设置」里配置的接口；Magpie 网关仅在云端 VPS 部署中可用。";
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
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const desktopLocal =
    capabilities.data?.deploymentMode === "desktop-local";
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
          {overview.data?.managementAvailable ? (
            <Button
              nativeButton={false}
              render={<Link to="/admin/magpie/console" />}
              size="sm"
            >
              <IconNetwork />
              {"打开 Magpie 管理"}
            </Button>
          ) : null}
        </div>
      }
      description={magpiePageDescription(overview.data, desktopLocal)}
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
          desktopLocal={desktopLocal}
          onRefresh={() => void overview.refetch()}
          onSync={syncModels}
        />
      )}
    </PageShell>
  );
}

function MagpieLocalNotice() {
  return (
    <PageSection title="Magpie 网关">
      <PageRows>
        <Item data-testid="magpie-local-notice" size="sm">
          <ItemMedia variant="icon">
            <IconServer className="size-4" />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              <span>{"Magpie 仅适用于云端 VPS 部署"}</span>
              <StatusPill dot tone="ok">
                {"本地模式"}
              </StatusPill>
            </ItemTitle>
            <ItemDescription className="line-clamp-none">
              {
                "Magpie 是运行在服务器 Docker 里的模型网关，由服务器上的更新程序安装。桌面本地模式不会安装它：请直接在「模型设置」里填写模型接口地址与密钥。需要 Magpie 时，可把 ChisaBot 部署到 VPS。"
              }
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              nativeButton={false}
              render={<Link to="/settings/connection" />}
              size="sm"
            >
              <IconCloudUpload />
              {"部署到 VPS"}
            </Button>
          </ItemActions>
        </Item>
      </PageRows>
    </PageSection>
  );
}

function Overview({
  data,
  desktopLocal,
  onRefresh,
  onSync,
}: {
  data: MagpieOverview;
  desktopLocal: boolean;
  onRefresh: () => void;
  onSync: () => Promise<void>;
}) {
  const update = useQuery({
    ...systemUpdateQueryOptions(),
    enabled: !desktopLocal,
  });
  const enabled = data.providers.filter((provider) => provider.enabled);
  const ready = enabled.filter((provider) => provider.ready).length;
  const disabled = data.providers.length - enabled.length;
  const catalog = data.catalog;

  if (!data.configured) {
    return (
      <>
        {desktopLocal ? <MagpieLocalNotice /> : <MagpieInstallSection />}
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
                : catalog.fetchedAt
                  ? `${agoText(catalog.fetchedAt)}同步`
                  : "尚未同步"}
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
