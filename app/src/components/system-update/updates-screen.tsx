import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconBellRinging,
  IconBrandGithub,
  IconCheck,
  IconCloudDownload,
  IconCloudUpload,
  IconDeviceDesktop,
  IconGitCommit,
  IconHammer,
  IconHistory,
  IconLoader2,
  IconPackage,
  IconRefresh,
  IconServer,
  IconStethoscope,
  IconTool,
  IconX,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { AdminHealthPanel } from "@/components/settings/admin-health-panel";
import { ClientUpdateSection } from "@/components/settings/client-update-section";
import { DiagnosticsExportSection } from "@/components/settings/diagnostics-export";
import {
  SettingsRow,
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  Card,
  EmptyState,
  ErrorCard,
  StatTile,
} from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { useElementSync, useExternalConnection } from "@/hooks";
import { type AdminSmokeResult, runAdminSmoke } from "@/lib/admin-smoke";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  setToolActivityVisible,
  useToolActivityVisible,
} from "@/lib/chat/tool-activity";
import { ClientError } from "@/lib/client";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { pollingInterval } from "@/lib/polling";
import { runtimeKernelQueryOptions } from "@/lib/runtime-kernel";
import {
  durationText,
  loadSystemUpdate,
  pushDesktopUpdateCheck,
  requestSystemUpdate,
  shortSha,
  systemUpdateKeys,
  systemUpdateQueryOptions,
  timeText,
  useElapsed,
} from "@/lib/system-update";
import { cn } from "@/lib/utils";
import {
  DEFAULT_UPDATE_ESTIMATE_SEC,
  estimateText,
  FULL_UPDATE_STEPS,
  installUpdaterCommand,
  ROLLBACK_STEPS,
  SYSTEM_UPDATE_UPDATER_VERSION,
  type SystemUpdateHistoryEntry,
  type SystemUpdateJob,
  type SystemUpdateOverview,
  type SystemUpdateWarning,
  UPDATE_STEPS,
} from "../../../../shared/system-update";

const STATUS_TEXT: Record<
  SystemUpdateHistoryEntry["status"],
  { text: string; tone: StatusTone }
> = {
  queued: { text: "排队中", tone: "neutral" },
  running: { text: "进行中", tone: "accent" },
  succeeded: { text: "成功", tone: "ok" },
  failed: { text: "失败", tone: "danger" },
  rolled_back: { text: "已自动回滚", tone: "warn" },
  rejected: { text: "未执行", tone: "neutral" },
};

const ACTION_TEXT = {
  check: "检查更新",
  update: "更新",
  rollback: "回滚",
  magpie: "更新 Magpie",
} as const;

function isActive(data?: SystemUpdateOverview) {
  return (
    !!data &&
    (data.externalBusy ||
      data.pending.some((a) => a !== "check") ||
      data.job?.status === "running" ||
      data.job?.status === "queued")
  );
}

/** 这次更新预计多久：最近一次同类更新的实际用时，没有就用默认估计。 */
function estimateFor(data: SystemUpdateOverview, full: boolean) {
  const mode = full ? "full" : "code";
  return data.estimates[mode] ?? DEFAULT_UPDATE_ESTIMATE_SEC[mode];
}

function sourceText(data: SystemUpdateOverview) {
  if (!data.source) return "还没有从 GitHub 拉取过";
  return data.source.kind === "github"
    ? `GitHub ${data.source.repo || ""} · ${data.source.branch}`.replace(
        "  ",
        " ",
      )
    : "本机镜像（不联网）";
}

/**
 * 设置 → 版本与更新（兼承接旧路由 /admin/system-update，docs/online-update.md）。
 *
 * - 全员可见：客户端与服务端版本号、桌面端自动更新与一键检查/安装、端侧诊断日志；
 * - 管理员额外可见：服务端系统更新（一键更新/完整构建/回滚）、推送桌面端更新、Magpie 网关、执行内核与自检调试；
 * - 桌面本地模式：保留桌面端更新与端侧诊断日志，云端服务端系统更新区收敛为本地模式提示卡。
 */
/** 判断 `/api/admin/system-update` 错误是否属于容器切换/短暂网络中断，适合进入自动重连态。 */
export function isTransientSystemUpdateError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ClientError) {
    return (
      error.status === 0 ||
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504
    );
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return false;
  }
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("networkerror") ||
      msg.includes("load failed") ||
      msg.includes("network request failed") ||
      msg.includes("econnrefused") ||
      msg.includes("fetch failed")
    );
  }
  return false;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export function UpdatesScreen() {
  const { data: user } = useQuery(currentUserQueryOptions());
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const isAdmin = user?.role === "admin";
  const isDesktopLocal = capabilities.data?.deploymentMode === "desktop-local";
  const showCloudServerUpdate =
    isAdmin && !capabilities.isPending && !isDesktopLocal;
  const queryClient = useQueryClient();
  const baseSystemUpdateOptions = systemUpdateQueryOptions();
  const overview = useQuery({
    ...baseSystemUpdateOptions,
    enabled: showCloudServerUpdate,
    refetchInterval: pollingInterval<SystemUpdateOverview>({
      intervalMs: (query) => {
        if (
          !query.state.data &&
          isTransientSystemUpdateError(
            (query.state as { error?: unknown }).error,
          )
        ) {
          return 2_000;
        }
        return isActive(query.state.data) ? 2_000 : 30_000;
      },
    }),
    refetchIntervalInBackground: false,
  });
  const data = overview.data;

  const unmountAbortRef = useRef<AbortController | null>(null);
  useExternalConnection("updates-screen-mount", () => {
    const controller = new AbortController();
    unmountAbortRef.current = controller;
    return () => {
      controller.abort();
      if (unmountAbortRef.current === controller) {
        unmountAbortRef.current = null;
      }
    };
  });

  const check = useAsyncAction(
    async () => {
      const signal =
        unmountAbortRef.current?.signal ?? new AbortController().signal;
      if (signal.aborted) return;
      const before = data?.source?.fetchedAt ?? data?.updatedAt;
      await requestSystemUpdate("check");
      // 等宿主机取走请求并写回新的状态（通常 2–10 秒）。
      const started = Date.now();
      while (Date.now() - started < 45_000) {
        if (signal.aborted) return;
        try {
          await sleepWithSignal(1500, signal);
        } catch (error) {
          if (isAbortError(error)) return;
          throw error;
        }
        if (signal.aborted) return;
        let next: SystemUpdateOverview;
        try {
          next = await loadSystemUpdate(signal);
        } catch (error) {
          if (signal.aborted || isAbortError(error)) return;
          throw error;
        }
        if (signal.aborted) return;
        queryClient.setQueryData(systemUpdateKeys.overview, next);
        if (
          !next.pending.includes("check") &&
          (next.source?.fetchedAt ?? next.updatedAt) !== before
        ) {
          if (next.source?.error) throw new Error(next.source.error);
          return;
        }
      }
      if (!signal.aborted) {
        throw new Error("宿主机更新程序没有回应。");
      }
    },
    { errorToast: (error) => error.message },
  );

  const pushDesktop = useAsyncAction(
    async () => {
      const result = await pushDesktopUpdateCheck();
      const ver = result.version ? ` v${result.version}` : "";
      if (result.totalOnline === 0) {
        toast.info(
          `当前没有在线的桌面端${ver ? `（已记录最新${ver}）` : ""}。`,
        );
        return;
      }
      if (result.notified > 0) {
        toast.success(
          `已向 ${result.notified} 台在线桌面端推送${ver}更新检查${result.skipped > 0 ? `（另有 ${result.skipped} 台已是最新）` : ""}。`,
        );
      } else {
        toast.info(
          `在线的 ${result.totalOnline} 台桌面端均已是最新${ver}，无需重复推送。`,
        );
      }
    },
    { errorToast: (error) => error.message },
  );

  return (
    <PageShell
      action={
        showCloudServerUpdate ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              feedback={{
                pending: "推送中…",
                success: "已推送",
                error: "推送失败",
              }}
              onClick={() => void pushDesktop.run()}
              size="sm"
              state={pushDesktop.state}
              variant="outline"
            >
              <IconBellRinging />
              {"推送桌面端更新"}
            </Button>
            <Button
              disabled={!data?.configured}
              feedback={{
                pending: "检查中…",
                success: "已检查",
                error: "检查失败",
              }}
              onClick={() => void check.run()}
              size="sm"
              state={check.state}
              variant="outline"
            >
              <IconCloudDownload />
              {"检查服务端更新"}
            </Button>
          </div>
        ) : undefined
      }
      description={
        isDesktopLocal
          ? "桌面应用和内置服务一起更新。"
          : isAdmin
            ? "管理桌面端更新、服务端升级与回滚。"
            : "查看版本、管理自动更新或导出诊断日志。"
      }
      title="版本与更新"
    >
      <ClientUpdateSection />
      {isDesktopLocal ? (
        <PageSection title="服务端系统更新">
          <PageRows>
            <Item data-testid="system-update-local-notice" size="sm">
              <ItemMedia variant="icon">
                <IconDeviceDesktop className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>
                  <span>{"此功能仅适用于云端 VPS 部署"}</span>
                  <StatusPill dot tone="ok">
                    {"本地模式"}
                  </StatusPill>
                </ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {
                    "服务端在线升级、完整构建与回滚仅面向云端 VPS 部署。在桌面本地模式下，请通过上方 PC 桌面端更新程序同步获取最新客户端与内置服务。如需独立云端服务端，可一键部署 VPS。"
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
      ) : isAdmin ? (
        capabilities.isPending || overview.isPending ? (
          <PageSkeleton rows={4} tall />
        ) : !data ? (
          isTransientSystemUpdateError(overview.error) ? (
            <PageSection title="服务端系统更新">
              <PageRows>
                <Item
                  aria-live="polite"
                  data-testid="system-update-reconnecting"
                  role="status"
                  size="sm"
                >
                  <ItemMedia variant="icon">
                    <IconLoader2
                      aria-hidden="true"
                      className="size-4 animate-spin text-[var(--sem-warn)]"
                    />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      <span>{"正在重新连接服务端…"}</span>
                      <StatusPill dot tone="warn">
                        {"自动重试中"}
                      </StatusPill>
                    </ItemTitle>
                    <ItemDescription className="line-clamp-none">
                      {
                        "服务端可能正在重启或进行版本切换（通常约 10 秒），恢复连接后将自动刷新更新状态。"
                      }
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      onClick={() => void overview.refetch()}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <IconRefresh aria-hidden="true" className="size-3.5" />
                      {"立即重试"}
                    </Button>
                  </ItemActions>
                </Item>
              </PageRows>
            </PageSection>
          ) : (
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
              description={overview.error?.message ?? "无法读取系统更新状态。"}
              title="服务端系统更新状态暂时无法读取"
            />
          )
        ) : (
          <Overview data={data} />
        )
      ) : null}
      {isAdmin && !capabilities.isPending ? <AdminHealthPanel /> : null}
      {isAdmin && !capabilities.isPending ? <DebugSection /> : null}
      <DiagnosticsExportSection />
    </PageShell>
  );
}

function Overview({ data }: { data: SystemUpdateOverview }) {
  const queryClient = useQueryClient();
  const active = isActive(data);
  const full = data.depsChanged;
  // 当前镜像没有记录提交（behind 未知）时只能完整构建一次。
  const pendingUpdate =
    (data.behind ?? 0) > 0 || (data.behind === null && full && !!data.latest);
  const canUpdate =
    data.configured && data.updaterOnline && !active && pendingUpdate;
  const estimate = estimateText(estimateFor(data, full));

  const update = useAsyncAction(
    async () => {
      const result = await requestSystemUpdate("update", data.latest?.sha, {
        full,
      });
      queryClient.setQueryData(systemUpdateKeys.overview, result.overview);
    },
    { errorToast: (error) => error.message },
  );
  const rollback = useAsyncAction(
    async () => {
      const result = await requestSystemUpdate("rollback");
      queryClient.setQueryData(systemUpdateKeys.overview, result.overview);
    },
    { errorToast: (error) => error.message },
  );
  async function startUpdate() {
    const back = data.current?.image?.replace(/^.*:/u, "") ?? "当前版本";
    const ok = await confirmDialog(
      full
        ? {
            title: `完整更新到 ${shortSha(data.latest?.sha)}？`,
            description: `会先备份数据库，再从 GitHub 下载最新代码，重新安装依赖、构建前端和镜像（限内存），然后切换，${estimate || "需要几分钟"}；构建期间照常可用，切换时有十几秒连不上。健康检查不通过会自动回到 ${back}。`,
            confirmLabel: "开始完整更新",
          }
        : {
            title: `更新到 ${shortSha(data.latest?.sha)}？`,
            description: `会先备份数据库，然后构建新版本并切换，${estimate || "需要几分钟"}；切换时有十几秒连不上。健康检查不通过会自动回到 ${back}。`,
            confirmLabel: "开始更新",
          },
    );
    if (ok) await update.run();
  }
  async function startRollback() {
    const ok = await confirmDialog({
      title: "回滚到上一版？",
      description: `会切换回 ${data.previous?.image ?? "上一版"}（${shortSha(data.previous?.commit)}），切换时有十几秒连不上。数据库不回退；新版本加的数据会保留。`,
      confirmLabel: "回滚",
      destructive: true,
    });
    if (ok) await rollback.run();
  }

  if (!data.configured) {
    return (
      <UpdaterSetupCard
        command={installUpdaterCommand(data.sourceDir)}
        description="这个部署还没装宿主机更新服务（较早部署的、或部署时跳过了这一步），所以这里收不到新版本。在服务器上运行一次下面的命令：拉取最新代码、安装更新服务、给容器挂上更新目录（用现在的镜像重建一次容器，断开十几秒，不重新构建）。之后回到这一页就能检查和一键更新。"
        title="还没装宿主机更新服务"
      />
    );
  }

  return (
    <>
      {!data.updatedAt ? (
        <UpdaterSetupCard
          command={installUpdaterCommand(data.sourceDir)}
          description="容器已经挂好了更新目录，但宿主机上的更新服务 chisabot-updater 从来没有运行过（没装，或装失败了）。在服务器上运行一次下面的命令安装它，大约一分钟后这一页会自动变成可用。"
          title="宿主机更新服务没有安装"
        />
      ) : !data.updaterOnline ? (
        <UpdaterSetupCard
          command="sudo systemctl restart chisabot-updater && systemctl --no-pager status chisabot-updater"
          description={`宿主机上的 chisabot-updater 服务从 ${timeText(data.updatedAt)} 起没有回应，暂时不能更新或回滚。先在服务器上重启它；还是不行，就用「${installUpdaterCommand(data.sourceDir)}」重新安装。`}
          title="更新程序离线"
          tone="danger"
        />
      ) : data.updaterOutdated ? (
        <UpdaterSetupCard
          command={installUpdaterCommand(data.sourceDir)}
          description={`服务器上的更新程序是 v${data.updaterVersion ?? 1}，这一版页面需要 v${SYSTEM_UPDATE_UPDATER_VERSION}。旧版还能更新，但不会自己升级，也看不到配置问题。在服务器上运行一次下面的命令升级（不重建容器、不中断服务）；以后每次更新成功后它会自动跟着升级。`}
          title="更新程序是旧版本"
        />
      ) : null}
      {data.warnings.map((code) => (
        <WarningNote code={code} key={code} />
      ))}
      <div className="magpie-stats">
        <StatTile
          delta={
            data.running.builtAt
              ? `构建于 ${timeText(data.running.builtAt)}`
              : undefined
          }
          icon={<IconPackage className="size-4" />}
          label="当前版本"
          value={
            <span className="sysupd-mono">
              {shortSha(data.running.commit ?? data.current?.commit)}
            </span>
          }
        />
        <StatTile
          delta={
            data.current?.deployedAt
              ? `上线于 ${timeText(data.current.deployedAt)}`
              : undefined
          }
          icon={<IconServer className="size-4" />}
          label="运行镜像"
          value={
            <span
              className="sysupd-image"
              title={data.current?.image ?? data.running.buildId}
            >
              {data.current?.image ?? data.running.buildId}
            </span>
          }
        />
        <StatTile
          delta={data.source?.error ? "上次拉取失败" : sourceText(data)}
          icon={<IconBrandGithub className="size-4" />}
          label="上次检查"
          tone={data.source?.error ? "warn" : undefined}
          value={
            data.source?.fetchedAt
              ? timeText(data.source.fetchedAt)
              : "从未检查"
          }
        />
        <StatTile
          delta={
            data.behind === null
              ? "当前镜像没有记录提交"
              : data.behind
                ? `最新 ${shortSha(data.latest?.sha)}`
                : "已是最新"
          }
          icon={<IconGitCommit className="size-4" />}
          label="待更新提交"
          tone={data.behind ? "warn" : data.behind === 0 ? "ok" : undefined}
          value={data.behind ?? "—"}
        />
      </div>

      <KernelSection />

      {data.source?.error ? (
        <ErrorCard
          className="mt-4"
          description={data.source.error}
          onRetry={() =>
            void queryClient.invalidateQueries({
              queryKey: systemUpdateKeys.overview,
            })
          }
          title="检查更新失败"
        />
      ) : null}

      {data.externalBusy ? (
        <Card className="sysupd-note is-busy mt-4" role="status">
          <span className="sysupd-note-ic" aria-hidden>
            <i className="sysupd-spin" />
          </span>
          <div className="min-w-0 flex-1">
            <h4>{"宿主机上正在手动更新"}</h4>
            <p>
              {
                "有人在服务器上直接运行了更新或回滚脚本。等它结束后这里会自动刷新，再点更新。"
              }
            </p>
          </div>
        </Card>
      ) : null}

      <PageSection
        action={
          full ? null : (
            <Button
              disabled={!canUpdate}
              feedback={{
                pending: "提交中…",
                success: "已开始",
                error: "未开始",
              }}
              onClick={() => void startUpdate()}
              size="sm"
              state={update.state}
            >
              <IconCloudDownload />
              {"更新"}
            </Button>
          )
        }
        description={
          data.source?.kind === "mirror"
            ? "宿主机设置为不联网（GITHUB_FETCH=off），读取发布时推送到服务器的本机镜像。"
            : `来自 GitHub ${data.source?.repo || "ChisaAlter/ChisaBot"} 的 ${data.source?.branch ?? "main"}，点「检查更新」立即拉取。`
        }
        title="可用更新"
      >
        {full && pendingUpdate ? (
          <Card className="sysupd-note is-full mb-3">
            <span className="sysupd-note-ic" aria-hidden>
              <IconHammer className="size-[18px]" />
            </span>
            <div className="min-w-0 flex-1">
              <h4>{"这次需要完整构建"}</h4>
              <p>
                {`${data.fullReason ?? "这些提交改动了依赖或镜像底座"}，只替换代码的快速更新做不了。一键完整更新会从 GitHub 下载最新代码，重新安装依赖、构建前端和镜像，然后切换；先备份数据库，健康检查不通过自动回滚。`}
              </p>
              <p className="sysupd-note-meta">
                {[
                  estimate ? `预计${estimate}` : "",
                  "构建期间照常可用",
                  "切换时断开十几秒",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <Button
              className="sysupd-note-btn"
              disabled={!canUpdate}
              feedback={{
                pending: "提交中…",
                success: "已开始",
                error: "未开始",
              }}
              onClick={() => void startUpdate()}
              state={update.state}
            >
              <IconHammer />
              {"一键完整更新"}
            </Button>
          </Card>
        ) : null}
        {data.commits.length ? (
          <Card>
            <ul className="sysupd-commits">
              {data.commits.map((item) => (
                <li className="sysupd-commit list-enter" key={item.sha}>
                  <span className="sysupd-sha">{shortSha(item.sha)}</span>
                  <span className="sysupd-subject" title={item.subject}>
                    {item.subject}
                  </span>
                  <span className="sysupd-meta">
                    {[item.author, timeText(item.date)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <Card>
            <div className="sysupd-uptodate">
              <span className="sysupd-ok-ic">
                <IconCheck className="size-4" />
              </span>
              {data.behind === null
                ? "当前镜像没有记录来源提交，更新一次后这里会显示新提交。"
                : "已经是最新版本。"}
            </div>
          </Card>
        )}
      </PageSection>

      {data.job || data.pending.some((a) => a !== "check") ? (
        <JobCard
          estimates={data.estimates}
          job={data.job}
          pending={data.pending}
        />
      ) : null}

      <PageSection settingItem="system-update.rollback" title="回滚">
        <PageRows>
          <SettingsRow
            actions={
              <Button
                disabled={!data.previous || !data.updaterOnline || active}
                feedback={{
                  pending: "提交中…",
                  success: "已开始",
                  error: "未开始",
                }}
                onClick={() => void startRollback()}
                size="sm"
                state={rollback.state}
                variant="destructive"
              >
                <IconArrowBackUp />
                {"回滚"}
              </Button>
            }
            description={
              data.previous
                ? `切换回上一版 ${data.previous.image}${data.previous.commit ? `（${shortSha(data.previous.commit)}）` : ""}。只换镜像，数据库不回退。`
                : "还没有上一版可以回滚（第一次一键更新之后才有）。"
            }
            icon={IconArrowBackUp}
            kind="control"
            title="回滚到上一版"
          />
        </PageRows>
      </PageSection>

      <SmokeSection />

      <PageSection title="历史">
        {data.history.length ? (
          <PageRows>
            {data.history.map((entry, index) => {
              const status = STATUS_TEXT[entry.status];
              const meta = [
                timeText(entry.at),
                entry.actor,
                entry.durationSec
                  ? `用时 ${durationText(entry.durationSec)}`
                  : "",
                entry.error,
              ]
                .filter(Boolean)
                .join(" · ");
              const imageDiff =
                entry.fromImage || entry.toImage
                  ? [entry.fromImage, entry.toImage]
                      .filter(Boolean)
                      .map((i) => i?.replace(/^.*:/u, ""))
                      .join(" → ")
                  : "";
              return (
                <div key={entry.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle>
                        <span>
                          {entry.action === "update" && entry.mode === "full"
                            ? "完整更新"
                            : ACTION_TEXT[entry.action]}
                        </span>
                        {imageDiff ? (
                          <span className="font-mono font-normal text-muted-foreground text-xs">
                            {imageDiff}
                          </span>
                        ) : null}
                      </ItemTitle>
                      {meta ? <ItemDescription>{meta}</ItemDescription> : null}
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <StatusPill
                        dot={entry.status === "running"}
                        tone={status.tone}
                      >
                        {status.text}
                      </StatusPill>
                    </ItemActions>
                  </Item>
                </div>
              );
            })}
          </PageRows>
        ) : (
          <EmptyState
            description="一键更新和回滚都会记在这里，也写进 管理后台 → 审计。"
            icon={<IconHistory className="size-6" />}
            title="还没有更新记录"
          />
        )}
      </PageSection>
    </>
  );
}

/**
 * 执行内核：这一版由什么循环跑机器人的回合。部署级配置，所有内置机器人一样，不按机器人切换。
 */
function KernelSection() {
  const kernel = useQuery(runtimeKernelQueryOptions());
  const data = kernel.data;
  const dshMode = data?.kernel === "dsh";
  const connected = dshMode && data?.dsh?.ok === true;
  const label = kernel.isError
    ? "状态不可用"
    : !data
      ? "读取中…"
      : dshMode
        ? connected
          ? "DSH 已连接"
          : "DSH 未连接"
        : "内置循环";
  const tone: StatusTone =
    kernel.isError || !data || !dshMode ? "neutral" : connected ? "ok" : "warn";
  const details = kernel.isError
    ? "无法读取执行内核状态：需要管理员权限，或服务器暂时没有回应。"
    : !data
      ? "正在读取执行内核…"
      : dshMode
        ? connected
          ? `DSH ${data?.dsh?.version ?? ""} · ${data?.dsh?.sessions ?? 0} 个会话 · ${data?.dsh?.running ?? 0} 个正在运行`
          : (data?.dsh?.error ?? "正在读取 DSH 状态。")
        : "当前部署使用应用内置的执行循环。";
  return (
    <PageSection
      description="部署级设置：所有内置机器人共用同一个执行循环，不在每个机器人上单独切换。"
      settingItem="system-update.runtime-kernel"
      title="执行内核"
    >
      <PageRows>
        <SettingsRow
          actions={
            <Button
              aria-label="重新检查执行内核"
              disabled={kernel.isFetching}
              onClick={() => void kernel.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconRefresh />
              {"检查"}
            </Button>
          }
          badge={
            <StatusPill dot={connected} tone={tone}>
              {label}
            </StatusPill>
          }
          description={details}
          icon={IconServer}
          kind="control"
          title="运行循环"
        />
      </PageRows>
    </PageSection>
  );
}

/**
 * 更新后自检：用聊天同一套模型配置做一次真实往返，不建对话、不写消息。
 * 结果只留在这一页的内存里。
 */
function SmokeSection() {
  const [result, setResult] = useState<AdminSmokeResult | null>(null);
  const smoke = useAsyncAction(
    async () => {
      const next = await runAdminSmoke();
      setResult(next);
      if (!next.ok) throw new Error(next.message);
    },
    { errorToast: (error) => error.message },
  );
  return (
    <PageSection settingItem="system-update.selftest" title="自检">
      <PageRows>
        <SettingsRow
          actions={
            <Button
              feedback={{
                pending: "自检中…",
                success: "通过",
                error: "未通过",
              }}
              onClick={() => void smoke.run()}
              size="sm"
              state={smoke.state}
              type="button"
              variant="outline"
            >
              <IconStethoscope />
              {"自检"}
            </Button>
          }
          badge={
            result ? (
              <StatusPill dot={result.ok} tone={result.ok ? "ok" : "danger"}>
                {result.ok ? "通过" : "未通过"}
              </StatusPill>
            ) : undefined
          }
          description={
            result ? (
              <span
                className={cn("sysupd-smoke", result.ok ? "is-ok" : "is-bad")}
                data-smoke-result=""
              >
                {`${result.message} · ${result.model} · ${result.latencyMs} ms · 未保存任何对话`}
              </span>
            ) : (
              "用聊天同一套模型配置跟模型说一句话，确认这台服务器能正常回复。不会建对话，也不写任何消息。"
            )
          }
          icon={IconStethoscope}
          kind="control"
          title="模型往返自检"
        />
      </PageRows>
    </PageSection>
  );
}

/** 没装 / 离线 / 旧版本：一句话说明 + 在服务器上要运行的那一行命令（可复制）。 */
function UpdaterSetupCard({
  title,
  description,
  command,
  tone = "warn",
}: {
  title: string;
  description: string;
  command: string;
  tone?: "warn" | "danger";
}) {
  return (
    <Card
      className={cn(
        "sysupd-note sysupd-setup mt-2",
        tone === "danger" ? "is-danger" : "is-full",
      )}
      role="status"
    >
      <span className="sysupd-note-ic" aria-hidden>
        <IconTool className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        <h4>{title}</h4>
        <p>{description}</p>
        <div className="sysupd-cmd" data-surface="inset">
          <code className="sysupd-mono">{command}</code>
          <CopyButton size="sm" value={command} variant="outline" />
        </div>
        <p className="sysupd-note-meta">
          需要 root（sudo）、systemd、Docker 和 Python 3。
          <a className="underline" href="https://github.com/ChisaAlter/ChisaBot/blob/main/docs/deploy.md#为已有部署安装更新器" target="_blank" rel="noreferrer">查看更新器安装说明</a>
        </p>
      </div>
    </Card>
  );
}

const WARNING_TEXT: Record<
  SystemUpdateWarning,
  { title: string; body: string }
> = {
  health_url_example: {
    title: "健康检查地址还是示例域名",
    body: "/opt/chisabot-updater/config.env 的 PUBLIC_HEALTH_URL 还是 chisabot.example.com，公网登录页检查被跳过。改成自己的 https://<域名>:<端口>/login（或在 deploy/.env 填好 CHISABOT_DOMAIN 后运行 sudo sh deploy/install-updater.sh 自动改）。",
  },
  health_url_missing: {
    title: "没有配置健康检查地址",
    body: "PUBLIC_HEALTH_URL 为空，更新后只检查本机，不检查公网登录页。配好 HTTPS 网关后在 deploy/.env 填 CHISABOT_DOMAIN / CHISABOT_HTTPS_PORT，再运行 sudo sh deploy/install-updater.sh。",
  },
  compose_missing: {
    title: "找不到 compose 文件",
    body: "config.env 的 COMPOSE_DIR / COMPOSE_FILE 指向的文件不存在，更新会在切换这一步失败。改成实际部署的目录（deploy/start.sh 部署的就是仓库的 deploy/ 目录）。",
  },
  buildx_missing: {
    title: "宿主机没有 docker buildx",
    body: "完整构建要用 Docker 的 buildx 插件（Debian/Ubuntu：apt install docker-buildx-plugin）。没有它只能做快速更新。",
  },
};

function WarningNote({ code }: { code: SystemUpdateWarning }) {
  const text = WARNING_TEXT[code];
  return (
    <Card className="sysupd-note is-full mt-2" role="note">
      <span className="sysupd-note-ic" aria-hidden>
        <IconAlertTriangle className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        <h4>{text.title}</h4>
        <p>{text.body}</p>
      </div>
    </Card>
  );
}

function JobCard({
  job,
  pending,
  estimates,
}: {
  job: SystemUpdateJob | null;
  pending: SystemUpdateOverview["pending"];
  estimates: SystemUpdateOverview["estimates"];
}) {
  const queued =
    !job || (job.status !== "running" && pending.some((a) => a !== "check"));
  const action = queued
    ? (pending.find((a) => a !== "check") ?? "update")
    : job.action;
  const full = !queued && job.action === "update" && job.mode === "full";
  const steps =
    action === "rollback"
      ? ROLLBACK_STEPS
      : full
        ? FULL_UPDATE_STEPS
        : UPDATE_STEPS;
  const status = queued ? "queued" : job.status;
  const currentIndex = queued ? -1 : steps.findIndex((s) => s.key === job.step);
  const badge = STATUS_TEXT[status];
  const elapsed = useElapsed(job?.startedAt, !queued && status === "running");
  const expected = full
    ? (estimates.full ?? DEFAULT_UPDATE_ESTIMATE_SEC.full)
    : (estimates.code ?? DEFAULT_UPDATE_ESTIMATE_SEC.code);
  const timing = queued
    ? ""
    : status === "running" && elapsed !== undefined
      ? `已用 ${durationText(elapsed)}${action === "update" ? ` · 预计${estimateText(expected)}` : ""}`
      : job.durationSec
        ? `用时 ${durationText(job.durationSec)}`
        : "";
  return (
    <PageSection
      action={
        <StatusPill dot={status === "running"} tone={badge.tone}>
          {badge.text}
        </StatusPill>
      }
      description={
        queued
          ? "已提交，等待宿主机更新程序开始（几秒内）。"
          : [
              job.actor ? `由 ${job.actor} 发起` : "",
              job.startedAt ? `开始于 ${timeText(job.startedAt)}` : "",
              job.finishedAt ? `结束于 ${timeText(job.finishedAt)}` : "",
              timing,
            ]
              .filter(Boolean)
              .join(" · ")
      }
      title={
        action === "rollback" ? "回滚进度" : full ? "完整更新进度" : "更新进度"
      }
    >
      <Card className="sysupd-job">
        <ol className="sysupd-steps">
          {steps.map((step, index) => {
            const failed =
              !queued &&
              (status === "failed" || status === "rolled_back") &&
              index === currentIndex;
            const state = queued
              ? "todo"
              : failed
                ? "failed"
                : status === "succeeded" || index < currentIndex
                  ? "done"
                  : index === currentIndex && status === "running"
                    ? "active"
                    : "todo";
            return (
              <li data-step={state} key={step.key}>
                <span className="sysupd-step-ic" aria-hidden>
                  {state === "done" ? (
                    <IconCheck className="size-3.5" />
                  ) : state === "failed" ? (
                    <IconX className="size-3.5" />
                  ) : state === "active" ? (
                    <i className="sysupd-spin" />
                  ) : null}
                </span>
                {step.label}
              </li>
            );
          })}
        </ol>
        {!queued && job.error ? (
          <p className="sysupd-error">{job.error}</p>
        ) : null}
        {!queued &&
        status === "succeeded" &&
        action === "update" &&
        job.toImage ? (
          <p className="sysupd-done">
            <IconCheck className="size-4" />
            {`已上线 ${job.toImage.replace(/^.*:/u, "")}${job.durationSec ? `，用时 ${durationText(job.durationSec)}` : ""}。打开的页面会提示「有新版本，点此刷新」。`}
          </p>
        ) : null}
        {!queued && job.log.length ? <JobLog lines={job.log} /> : null}
      </Card>
    </PageSection>
  );
}

/** 日志块：新行进来时自动滚到底（用户往上翻看时不打扰）。 */
function JobLog({ lines }: { lines: string[] }) {
  const [node, setNode] = useState<HTMLPreElement | null>(null);
  const last = lines[lines.length - 1];
  useElementSync(node, `${lines.length}\0${last ?? ""}`, (element) => {
    const nearBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    if (nearBottom || element.dataset.stuck !== "0")
      element.scrollTop = element.scrollHeight;
    return undefined;
  });
  return (
    <pre
      aria-label={"更新日志"}
      role="log"
      aria-live="polite"
      className="sysupd-log"
      data-surface="inset"
      onScroll={(event) => {
        const el = event.currentTarget;
        el.dataset.stuck =
          el.scrollHeight - el.scrollTop - el.clientHeight < 48 ? "1" : "0";
      }}
      ref={setNode}
    >
      {lines.join("\n")}
    </pre>
  );
}

/** 只影响这台浏览器：聊天里默认隐藏工具调用 / 浏览步骤，排查问题时在这里临时打开。 */
function DebugSection() {
  const visible = useToolActivityVisible();
  return (
    <PageSection settingItem="system-update.debug-tools" title="调试">
      <PageRows>
        <SettingsRow
          checked={visible}
          description="默认关闭：聊天里只显示结果，不显示机器人调用了哪些工具、浏览了哪些页面。打开后仅对当前浏览器生效，审批与授权卡片始终显示。"
          icon={IconTool}
          kind="toggle"
          onCheckedChange={(next) => setToolActivityVisible(next === true)}
          title="调试：显示工具调用"
        />
      </PageRows>
    </PageSection>
  );
}
