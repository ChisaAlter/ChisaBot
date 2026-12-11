import {
  IconArrowsExchange,
  IconCheck,
  IconCloud,
  IconCloudUpload,
  IconDeviceDesktop,
  IconDownload,
  IconFolder,
  IconLoader2,
  IconPlugConnected,
  IconShieldLock,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Fragment, useRef, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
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
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { resetEnvironmentClientState } from "@/lib/deployment/reset-environment-state";
import { useRuntimeMode } from "@/lib/deployment/runtime-mode";
import { pageHead } from "@/lib/page-title";
import {
  type LocalMigrationProgressEvent,
  type LocalMigrationResult,
  type LocalMigrationSelection,
  type PcBridge,
  type PcEnvironmentProfile,
  type PcLocalState,
  pcBridge,
  pcBridgeKeys,
  pcMigrationSummaryQueryOptions,
  pcProfilesQueryOptions,
  usePcLocal,
} from "@/lib/pc-bridge";

export const Route = createFileRoute("/_authed/settings/connection")({
  head: () => pageHead("运行模式与云端"),
  component: ConnectionSettingsPage,
});

type DeploymentKind = "local" | "cloud-https" | "cloud-ssh";

function deploymentBadge(kind: DeploymentKind | undefined): {
  label: string;
  tone: StatusTone;
} {
  if (kind === "local") return { label: "本地模式", tone: "ok" };
  if (kind === "cloud-ssh")
    return { label: "云端 VPS · SSH 隧道", tone: "accent" };
  return { label: "云端 VPS · HTTPS", tone: "accent" };
}

function localServerBadge(
  status: NonNullable<PcLocalState["localServer"]>["status"] | undefined,
): { label: string; tone: StatusTone } {
  switch (status) {
    case "ready":
      return { label: "运行中", tone: "ok" };
    case "starting":
      return { label: "启动中", tone: "accent" };
    case "migrating":
      return { label: "数据库迁移中", tone: "accent" };
    case "error":
      return { label: "启动异常", tone: "danger" };
    default:
      return { label: "已停止", tone: "neutral" };
  }
}

function sshTunnelBadge(
  state: NonNullable<PcLocalState["sshTunnel"]>["state"] | undefined,
): { label: string; tone: StatusTone } {
  switch (state) {
    case "connected":
      return { label: "已连接", tone: "ok" };
    case "connecting":
      return { label: "连接中…", tone: "accent" };
    case "reconnecting":
      return { label: "重连中…", tone: "warn" };
    case "error":
      return { label: "隧道异常", tone: "danger" };
    default:
      return { label: "未连接", tone: "neutral" };
  }
}

function formatDiskBytes(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function profileSubtitle(profile: PcEnvironmentProfile): string {
  if (profile.kind === "local") {
    return "本机嵌入式服务 · 数据保存在本机";
  }
  if (profile.kind === "cloud-ssh") {
    const sshUser = profile.sshUsername ? `${profile.sshUsername}@` : "";
    const sshHost = profile.sshHost || "未配置主机";
    const sshPort =
      profile.sshPort && profile.sshPort !== 22 ? `:${profile.sshPort}` : "";
    const account = profile.username ? ` · 账号 ${profile.username}` : "";
    return `SSH ${sshUser}${sshHost}${sshPort}${account}`;
  }
  const url = profile.serverUrl || "未配置地址";
  const account = profile.username ? ` · 账号 ${profile.username}` : "";
  return `${url}${account}`;
}

function ProfileKindIcon({ kind }: { kind: DeploymentKind }) {
  if (kind === "local") return <IconDeviceDesktop className="size-4" />;
  if (kind === "cloud-ssh") return <IconShieldLock className="size-4" />;
  return <IconCloud className="size-4" />;
}

function progressEventKey(ev: LocalMigrationProgressEvent): string {
  return `${ev.phase}:${ev.itemId ?? ev.label}`;
}

/**
 * 即使桌面端 `listProfiles()` 尚未包含 `local` 条目（例如旧云端配置），也在前端兜底提供
 * 「本地模式（本机运行）」入口，确保用户始终可一键切换至本地模式。
 */
export function mergeWithLocalFallbackProfile(
  profiles: readonly PcEnvironmentProfile[],
  deploymentKind: DeploymentKind | undefined,
  canSwitch: boolean,
): PcEnvironmentProfile[] {
  if (!canSwitch) return [...profiles];
  const hasLocal = profiles.some(
    (item) => item.id === "local" || item.kind === "local",
  );
  if (hasLocal) return [...profiles];
  return [
    {
      id: "local",
      kind: "local",
      name: "本地模式（本机运行）",
      isActive: deploymentKind === "local",
    },
    ...profiles,
  ];
}

/**
 * 仅在当前处于本地模式，或本机确有本地模式历史记录/数据占用时展示「本地数据迁移到云端」区块，
 * 避免纯云端用户误以为自己当前在运行本地模式或存在本地待迁移数据。
 */
export function shouldShowLocalMigrationSection(input: {
  hasBridge: boolean;
  cloudProfilesCount: number;
  deploymentKind: DeploymentKind | undefined;
  profiles: readonly PcEnvironmentProfile[];
  localDiskBytes?: number;
}): boolean {
  if (!input.hasBridge || input.cloudProfilesCount === 0) return false;
  if (input.deploymentKind === "local") return true;
  if (typeof input.localDiskBytes === "number" && input.localDiskBytes > 0) {
    return true;
  }
  return input.profiles.some(
    (profile) =>
      profile.kind === "local" &&
      (profile.isActive || Boolean(profile.lastUsedAt)),
  );
}

function ConnectionSettingsPage() {
  const bridge = pcBridge();
  const [pcLocal] = usePcLocal();
  const queryClient = useQueryClient();
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  const runtimeMode = useRuntimeMode();

  const lastActiveProfileIdRef = useRef<string | null>(null);
  const observedProfileId = pcLocal?.activeProfileId?.trim() || "";
  useExternalConnection(observedProfileId || false, (nextProfileId) => {
    const prev = lastActiveProfileIdRef.current;
    lastActiveProfileIdRef.current = nextProfileId;
    if (prev && prev !== nextProfileId) {
      resetEnvironmentClientState(queryClient);
    }
  });

  const profilesQuery = useQuery({
    ...pcProfilesQueryOptions(bridge, pcLocal?.activeProfileId ?? ""),
    enabled: Boolean(bridge?.listProfiles),
  });

  // 即使仍停留在本地模式（activeProfileId 未变），在 VPS 向导或启动器中新增/删除环境后也会广播 onChange，需同步刷新列表。
  useExternalConnection(
    bridge?.listProfiles ? objectConnectionKey(bridge) : false,
    () =>
      bridge?.onChange(() => {
        void queryClient.invalidateQueries({
          queryKey: pcBridgeKeys.profilesAll(),
        });
      }),
  );

  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] =
    useState<PcEnvironmentProfile | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [migrationOpen, setMigrationOpen] = useState(false);

  const deploymentKind: DeploymentKind | undefined =
    pcLocal?.deploymentKind ??
    (capabilities.data?.deploymentMode === "desktop-local"
      ? "local"
      : undefined);

  const rawProfiles = profilesQuery.data?.profiles ?? [];
  const activeProfileId =
    profilesQuery.data?.activeProfileId || pcLocal?.activeProfileId || "";
  const profiles = mergeWithLocalFallbackProfile(
    rawProfiles,
    deploymentKind,
    Boolean(bridge?.switchProfile),
  );
  const cloudProfiles = rawProfiles.filter((p) => p.kind !== "local");
  const showLocalMigration = shouldShowLocalMigrationSection({
    hasBridge: Boolean(bridge),
    cloudProfilesCount: cloudProfiles.length,
    deploymentKind,
    profiles: rawProfiles,
    localDiskBytes: pcLocal?.localServer?.diskBytes,
  });

  const handleOpenDataDir = async () => {
    if (!bridge?.openLocalDataDir) return;
    try {
      const ok = await bridge.openLocalDataDir();
      if (!ok) {
        toast.error("无法打开本地数据目录，请检查目录是否存在。");
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "无法打开本地数据目录。",
      );
    }
  };

  const handleOpenLauncher = async (mode: "choose" | "cloud" | "vps") => {
    if (!bridge?.openLauncher) return;
    try {
      await bridge.openLauncher(mode);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "无法打开连接向导。",
      );
    }
  };

  const handleOpenVpsWizard = async () => {
    if (!bridge?.openVpsWizard) return;
    try {
      await bridge.openVpsWizard({ fromLocal: deploymentKind === "local" });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "无法打开 VPS 部署向导。",
      );
    }
  };

  const handleSwitchProfile = async (profileId: string) => {
    if (!bridge?.switchProfile || switchingId || deletingId) return;
    setActionError(null);
    setSwitchingId(profileId);
    try {
      const result = await bridge.switchProfile(profileId);
      if (!result.ok) {
        setActionError(result.error || "切换运行环境失败，请重试。");
        return;
      }
      resetEnvironmentClientState(queryClient);
      toast.success("正在切换运行环境…");
      await queryClient.invalidateQueries({
        queryKey: pcBridgeKeys.profilesAll(),
      });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "切换运行环境失败，请重试。",
      );
    } finally {
      setSwitchingId(null);
    }
  };

  const handleDeleteProfile = async (profile: PcEnvironmentProfile) => {
    if (!bridge?.deleteProfile || switchingId || deletingId) return;
    setActionError(null);
    setDeletingId(profile.id);
    try {
      const result = await bridge.deleteProfile(profile.id);
      if (!result.ok) {
        setActionError(result.error || "删除环境配置失败，请重试。");
        return;
      }
      setConfirmDelete(null);
      toast.success(`已删除「${profile.name}」`);
      await queryClient.invalidateQueries({ queryKey: ["pc", "profiles"] });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "删除环境配置失败，请重试。",
      );
    } finally {
      setDeletingId(null);
    }
  };

  const currentBadge = deploymentBadge(deploymentKind);
  const localDiskText = formatDiskBytes(pcLocal?.localServer?.diskBytes);
  const localStatus = localServerBadge(pcLocal?.localServer?.status);
  const sshStatus = sshTunnelBadge(pcLocal?.sshTunnel?.state);

  const currentEndpointSummary = (() => {
    if (!pcLocal) return "";
    if (deploymentKind === "local") {
      const address = pcLocal.localServer?.port
        ? `http://127.0.0.1:${pcLocal.localServer.port}`
        : pcLocal.serverUrl || "http://127.0.0.1";
      return `本机地址 ${address}`;
    }
    if (deploymentKind === "cloud-ssh") {
      const host = pcLocal.sshTunnel?.host || "未报告主机";
      const localPort = pcLocal.sshTunnel?.localPort
        ? ` · 本机转发 127.0.0.1:${pcLocal.sshTunnel.localPort}`
        : "";
      return `SSH 主机 ${host}${localPort}`;
    }
    return pcLocal.serverUrl
      ? `服务器地址 ${pcLocal.serverUrl}`
      : "已连接云端服务器";
  })();

  return (
    <PageShell
      action={
        bridge?.openVpsWizard ? (
          <Button
            onClick={() => void handleOpenVpsWizard()}
            size="sm"
            type="button"
          >
            <IconCloudUpload />
            {"一键部署新 VPS"}
          </Button>
        ) : undefined
      }
      description="管理当前运行模式，在本地模式与云端 VPS 之间切换，一键部署新 VPS 或迁移本地配置与机器人。"
      title="运行模式与云端"
    >
      <PageSection settingItem="connection.current-env" title="当前运行环境">
        {bridge ? (
          !pcLocal ? (
            <PageSkeleton rows={2} />
          ) : (
            <>
              <PageRows>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <ProfileKindIcon kind={deploymentKind ?? "cloud-https"} />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      <span>
                        {pcLocal.profileName ||
                          (deploymentKind === "local"
                            ? "本地模式"
                            : "云端服务器")}
                      </span>
                      <StatusPill dot tone={currentBadge.tone}>
                        {currentBadge.label}
                      </StatusPill>
                    </ItemTitle>
                    <ItemDescription className="line-clamp-none">
                      {currentEndpointSummary}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    {deploymentKind === "local" && pcLocal.localServer ? (
                      <StatusPill dot tone={localStatus.tone}>
                        {localStatus.label}
                      </StatusPill>
                    ) : deploymentKind === "cloud-ssh" && pcLocal.sshTunnel ? (
                      <StatusPill dot tone={sshStatus.tone}>
                        {sshStatus.label}
                      </StatusPill>
                    ) : null}
                  </ItemActions>
                </Item>

                {deploymentKind === "local" ? (
                  <>
                    <Separator />
                    <Item size="sm">
                      <ItemMedia variant="icon">
                        <IconFolder className="size-4" />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>{"本地数据目录"}</ItemTitle>
                        <ItemDescription className="line-clamp-none font-mono text-xs">
                          {pcLocal.localServer?.dataDir ||
                            "默认桌面应用数据目录"}
                          {localDiskText ? ` · 已占用 ${localDiskText}` : ""}
                        </ItemDescription>
                      </ItemContent>
                      {bridge.openLocalDataDir ? (
                        <ItemActions>
                          <Button
                            onClick={() => void handleOpenDataDir()}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            {"打开数据目录"}
                          </Button>
                        </ItemActions>
                      ) : null}
                    </Item>
                  </>
                ) : null}

                {deploymentKind === "cloud-ssh" ? (
                  <>
                    <Separator />
                    <Item size="sm">
                      <ItemMedia variant="icon">
                        <IconShieldLock className="size-4" />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>
                          <span>{"SSH 安全隧道状态"}</span>
                          <StatusPill dot tone={sshStatus.tone}>
                            {sshStatus.label}
                          </StatusPill>
                        </ItemTitle>
                        <ItemDescription className="line-clamp-none">
                          {pcLocal.sshTunnel?.error
                            ? pcLocal.sshTunnel.error
                            : pcLocal.sshTunnel?.host
                              ? `已通过本机 SSH 加密隧道访问 ${pcLocal.sshTunnel.host}${pcLocal.sshTunnel.localPort ? `（本地端口 ${pcLocal.sshTunnel.localPort}）` : ""}`
                              : "通过本机加密 SSH 隧道安全连接无公网域名的云端 VPS。"}
                        </ItemDescription>
                      </ItemContent>
                    </Item>
                  </>
                ) : null}
              </PageRows>

              {runtimeMode.isMismatch && runtimeMode.mismatchDetail ? (
                <ErrorCard
                  className="mt-3"
                  data-testid="runtime-mode-mismatch-card"
                  description={runtimeMode.mismatchDetail}
                  onRetry={() => {
                    void capabilities.refetch();
                    void profilesQuery.refetch();
                  }}
                  title="运行模式状态不一致"
                />
              ) : null}

              {deploymentKind === "local" && pcLocal.localServer?.error ? (
                <ErrorCard
                  className="mt-3"
                  description={pcLocal.localServer.error}
                  onRetry={() => {
                    void capabilities.refetch();
                    void profilesQuery.refetch();
                  }}
                  title="本地服务异常"
                />
              ) : null}
            </>
          )
        ) : (
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                {capabilities.data?.deploymentMode === "desktop-local" ? (
                  <IconDeviceDesktop className="size-4" />
                ) : (
                  <IconCloud className="size-4" />
                )}
              </ItemMedia>
              <ItemContent>
                <ItemTitle>
                  <span>{"网页访问模式"}</span>
                  <StatusPill dot tone="accent">
                    {capabilities.data?.deploymentMode === "desktop-local"
                      ? "本地模式（浏览器访问）"
                      : "云端服务器（网页端）"}
                  </StatusPill>
                </ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {
                    "当前正通过普通浏览器访问 ChisaBot。多环境切换、本机嵌入式本地模式、免域名 SSH 安全隧道与 VPS 一键部署需在 ChisaBot 桌面客户端（PC）中使用。"
                  }
                </ItemDescription>
              </ItemContent>
            </Item>
            <Separator />
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconDownload className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{"下载 ChisaBot 桌面客户端"}</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {
                    "安装 PC 客户端即可零服务器开箱体验本地模式，并在需要时一键部署自己的云端 VPS 或使用 SSH 安全隧道连接。"
                  }
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  nativeButton={false}
                  render={<Link to="/settings/devices" />}
                  size="sm"
                  variant="outline"
                >
                  {"前往下载"}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        )}
      </PageSection>

      {bridge ? (
        <PageSection
          action={
            bridge.openLauncher ? (
              <Button
                data-testid="connection-open-launcher"
                onClick={() => void handleOpenLauncher("choose")}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconPlugConnected />
                {"选择 / 添加环境"}
              </Button>
            ) : undefined
          }
          description="本地模式与已保存的云端 VPS 环境，随时一键切换。"
          settingItem="connection.env-switch connection.deploy-vps"
          title="运行环境列表"
        >
          {actionError ? (
            <ErrorCard
              className="mb-3"
              description={actionError}
              onRetry={() => {
                setActionError(null);
                void profilesQuery.refetch();
              }}
              title="环境操作失败"
            />
          ) : null}

          {profilesQuery.isPending ? (
            <PageSkeleton rows={2} />
          ) : profilesQuery.error ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  onClick={() => void profilesQuery.refetch()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              description={profilesQuery.error.message}
              title="无法加载运行环境列表"
            />
          ) : profiles.length === 0 ? (
            <PageEmpty>
              {"暂无已保存的环境配置。可连接已有服务器或一键部署新 VPS。"}
            </PageEmpty>
          ) : (
            <PageRows>
              {profiles.map((profile, index) => {
                const isActive =
                  profile.isActive ||
                  (activeProfileId !== "" && profile.id === activeProfileId);
                const canDelete = profile.id !== "local" && !isActive;
                const badge = deploymentBadge(profile.kind);
                const busy = switchingId !== null || deletingId !== null;
                return (
                  <Fragment key={profile.id}>
                    <Item
                      data-active={isActive ? "true" : undefined}
                      data-testid={`env-profile-${profile.id}`}
                      size="sm"
                    >
                      <ItemMedia variant="icon">
                        <ProfileKindIcon kind={profile.kind} />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>
                          <span>{profile.name}</span>
                          <StatusPill tone={badge.tone}>
                            {badge.label}
                          </StatusPill>
                          {isActive ? (
                            <StatusPill dot tone="ok">
                              {"当前使用"}
                            </StatusPill>
                          ) : null}
                        </ItemTitle>
                        <ItemDescription className="line-clamp-none">
                          {profileSubtitle(profile)}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        {!isActive && bridge.switchProfile ? (
                          <Button
                            disabled={busy}
                            onClick={() => void handleSwitchProfile(profile.id)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            {switchingId === profile.id ? "切换中…" : "切换"}
                          </Button>
                        ) : null}
                        {canDelete && bridge.deleteProfile ? (
                          <Button
                            aria-label={`删除 ${profile.name}`}
                            disabled={busy}
                            onClick={() => setConfirmDelete(profile)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            <IconTrash className="size-3.5" />
                            {"删除"}
                          </Button>
                        ) : null}
                      </ItemActions>
                    </Item>
                    {index !== profiles.length - 1 ? <Separator /> : null}
                  </Fragment>
                );
              })}
            </PageRows>
          )}
        </PageSection>
      ) : null}

      {bridge && showLocalMigration ? (
        <PageSection
          description="将本地保存的模型配置、个人常驻指令与机器人（含设定、技能与定时任务；私有记忆默认不迁移）复制到云端 VPS，不会删除本地数据。"
          settingItem="connection.migrate-local"
          title="本地数据迁移到云端"
        >
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconArrowsExchange className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{"迁移本地配置与机器人"}</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {
                    "可自由勾选要同步的主模型配置、常驻指令与单个机器人；如包含 API 密钥，桌面端将先弹出本机确认窗。"
                  }
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  disabled={!bridge.migrationSummary || !bridge.runMigration}
                  onClick={() => setMigrationOpen(true)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"迁移本地配置与机器人到云端…"}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        </PageSection>
      ) : null}

      <Dialog
        onOpenChange={(open) => {
          if (!open && !deletingId) setConfirmDelete(null);
        }}
        open={confirmDelete !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {`删除运行环境「${confirmDelete?.name ?? ""}」？`}
            </DialogTitle>
            <DialogDescription>
              {
                "仅会从本机客户端移除该服务器连接记录和本机保存的会话，不会删除云端 VPS 上的数据。"
              }
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              disabled={deletingId !== null}
              onClick={() => setConfirmDelete(null)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="env-delete-confirm"
              disabled={deletingId !== null}
              onClick={() => {
                if (confirmDelete) void handleDeleteProfile(confirmDelete);
              }}
              size="sm"
              type="button"
              variant="destructive"
            >
              {deletingId ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {bridge ? (
        <LocalMigrationDialog
          bridge={bridge}
          cloudProfiles={cloudProfiles}
          onOpenChange={setMigrationOpen}
          open={migrationOpen}
        />
      ) : null}
    </PageShell>
  );
}

function LocalMigrationDialog({
  bridge,
  cloudProfiles,
  open,
  onOpenChange,
}: {
  bridge: PcBridge;
  cloudProfiles: readonly PcEnvironmentProfile[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [targetIdOverride, setTargetIdOverride] = useState<string>("");
  const [migrateModelOverride, setMigrateModelOverride] = useState<
    boolean | null
  >(null);
  const [migrateInstructionsOverride, setMigrateInstructionsOverride] =
    useState<boolean | null>(null);
  const [excludedBotIds, setExcludedBotIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [progressEvents, setProgressEvents] = useState<
    LocalMigrationProgressEvent[]
  >([]);
  const [result, setResult] = useState<LocalMigrationResult | null>(null);

  const summaryQuery = useQuery({
    ...pcMigrationSummaryQueryOptions(bridge),
    enabled: open && Boolean(bridge.migrationSummary),
  });

  useExternalConnection(
    open && bridge.onMigrationProgress ? objectConnectionKey(bridge) : false,
    () =>
      bridge.onMigrationProgress?.((ev) => {
        setProgressEvents((prev) => {
          const key = progressEventKey(ev);
          const idx = prev.findIndex((item) => progressEventKey(item) === key);
          if (idx === -1) return [...prev, ev];
          const next = [...prev];
          next[idx] = ev;
          return next;
        });
      }),
  );

  const selectedTargetId =
    cloudProfiles.find((p) => p.id === targetIdOverride)?.id ??
    cloudProfiles.find((p) => p.isActive)?.id ??
    cloudProfiles[0]?.id ??
    "";
  const selectedTarget = cloudProfiles.find((p) => p.id === selectedTargetId);

  const summary = summaryQuery.data;
  const migrateModel =
    summary?.modelConfigured === true ? (migrateModelOverride ?? true) : false;
  const migrateInstructions =
    summary?.hasUserInstructions === true
      ? (migrateInstructionsOverride ?? true)
      : false;
  const selectedBots =
    summary?.bots.filter((bot) => !excludedBotIds.has(bot.id)) ?? [];

  const hasAnythingSelected =
    migrateModel || migrateInstructions || selectedBots.length > 0;

  const resetDialogState = () => {
    setTargetIdOverride("");
    setMigrateModelOverride(null);
    setMigrateInstructionsOverride(null);
    setExcludedBotIds(new Set());
    setRunError(null);
    setProgressEvents([]);
    setResult(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (running) return;
    if (!nextOpen) resetDialogState();
    onOpenChange(nextOpen);
  };

  const toggleBot = (botId: string, checked: boolean) => {
    setExcludedBotIds((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(botId);
      else next.add(botId);
      return next;
    });
  };

  const handleRunMigration = async () => {
    if (!bridge.runMigration || !selectedTargetId || running) return;
    setRunning(true);
    setRunError(null);
    setResult(null);
    setProgressEvents([]);
    const selection: LocalMigrationSelection = {
      migrateModel,
      migrateInstructions,
      bots: selectedBots.map((bot) => ({ botId: bot.id, name: bot.name })),
    };
    try {
      const res = await bridge.runMigration({
        targetProfileId: selectedTargetId,
        selection,
      });
      setResult(res);
      if (res.ok) {
        toast.success("本地数据迁移完成");
      } else {
        toast.error(res.errors[0] || "迁移过程中出现部分错误，请查看详情。");
      }
    } catch (error) {
      setRunError(
        error instanceof Error ? error.message : "迁移失败，请稍后重试。",
      );
    } finally {
      setRunning(false);
    }
  };

  const botNameById = new Map(
    (summary?.bots ?? []).map((bot) => [bot.id, bot.name]),
  );
  const partialFailureText = result
    ? result.errors.length > 0
      ? result.errors.join("；")
      : result.bots
          .filter((b) => !b.ok)
          .map(
            (b) =>
              `机器人「${botNameById.get(b.botId) ?? b.botId}」：${b.error ?? "迁移失败"}`,
          )
          .join("；") || "迁移过程中出现错误，请稍后重试。"
    : "";

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogContent className="max-w-xl" data-testid="local-migration-dialog">
        <DialogHeader>
          <DialogTitle>{"迁移本地配置与机器人到云端"}</DialogTitle>
          <DialogDescription>
            {
              "选择目标云端 VPS 与需要复制的数据项。机器人默认迁移设定、技能与定时任务（私有记忆默认不迁移），且不会删除或修改你的本机数据。"
            }
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="mt-4">
          <Field>
            <FieldLabel htmlFor="migration-target-vps">
              {"目标云端 VPS"}
            </FieldLabel>
            <Select
              disabled={running || cloudProfiles.length === 0}
              onValueChange={(value) => {
                if (typeof value === "string") setTargetIdOverride(value);
              }}
              value={selectedTargetId}
            >
              <SelectTrigger
                className="w-full"
                data-testid="migration-target-select"
                id="migration-target-vps"
              >
                <SelectValue>
                  {selectedTarget
                    ? `${selectedTarget.name}（${deploymentBadge(selectedTarget.kind).label}）`
                    : "请选择目标 VPS"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {cloudProfiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {`${profile.name}（${deploymentBadge(profile.kind).label}）`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              {"将把勾选的本地数据增量写入所选云端 VPS 环境。"}
            </FieldDescription>
          </Field>

          {summaryQuery.isPending ? (
            <PageSkeleton rows={3} />
          ) : summaryQuery.error ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  onClick={() => void summaryQuery.refetch()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              description={summaryQuery.error.message}
              title="无法读取本地可迁移数据"
            />
          ) : summary ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-2">
                <Item size="sm" variant="muted">
                  <ItemMedia>
                    <Checkbox
                      aria-label="迁移主模型配置"
                      checked={migrateModel}
                      data-testid="migration-opt-model"
                      disabled={running || !summary.modelConfigured}
                      onCheckedChange={(checked) =>
                        setMigrateModelOverride(Boolean(checked))
                      }
                    />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{"主模型配置"}</ItemTitle>
                    <ItemDescription className="line-clamp-none">
                      {summary.modelConfigured
                        ? `${[summary.modelProvider, summary.modelName].filter(Boolean).join(" / ") || "已配置自定义主模型"}${summary.pooledKeyCount > 0 ? ` · 含 ${summary.pooledKeyCount} 个密钥池条目` : ""}。提示：传输 API 密钥前，桌面客户端将弹出本机确认窗口，需由你本人确认。`
                        : "本地尚未配置自定义模型，无需迁移。"}
                    </ItemDescription>
                  </ItemContent>
                </Item>

                <Item size="sm" variant="muted">
                  <ItemMedia>
                    <Checkbox
                      aria-label="迁移个人常驻指令"
                      checked={migrateInstructions}
                      data-testid="migration-opt-instructions"
                      disabled={running || !summary.hasUserInstructions}
                      onCheckedChange={(checked) =>
                        setMigrateInstructionsOverride(Boolean(checked))
                      }
                    />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{"个人常驻指令"}</ItemTitle>
                    <ItemDescription className="line-clamp-none">
                      {summary.hasUserInstructions
                        ? "同步你在本地保存的个人常驻指令至目标云端账号。"
                        : "本地未填写常驻指令，无需迁移。"}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              </div>

              <div className="flex flex-col gap-2">
                <p className="font-medium text-foreground text-xs">
                  {`机器人（已选 ${selectedBots.length} / ${summary.bots.length}）`}
                </p>
                {summary.bots.length === 0 ? (
                  <PageEmpty>{"本地暂无可迁移的机器人。"}</PageEmpty>
                ) : (
                  <div className="flex flex-col gap-2">
                    {summary.bots.map((bot) => {
                      const checked = !excludedBotIds.has(bot.id);
                      return (
                        <Item key={bot.id} size="sm" variant="muted">
                          <ItemMedia>
                            <Checkbox
                              aria-label={`迁移机器人 ${bot.name}`}
                              checked={checked}
                              data-testid={`migration-opt-bot-${bot.id}`}
                              disabled={running}
                              onCheckedChange={(val) =>
                                toggleBot(bot.id, Boolean(val))
                              }
                            />
                          </ItemMedia>
                          <ItemContent>
                            <ItemTitle>
                              <span>{bot.name}</span>
                              {bot.title ? (
                                <span className="font-normal text-muted-foreground text-xs">
                                  {bot.title}
                                </span>
                              ) : null}
                            </ItemTitle>
                            <ItemDescription className="line-clamp-none">
                              {`${bot.skillCount} 项技能 · ${bot.scheduleCount} 个定时任务${bot.memoryCount > 0 ? `（另有 ${bot.memoryCount} 条私有记忆，默认不迁移）` : ""}`}
                            </ItemDescription>
                          </ItemContent>
                        </Item>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {progressEvents.length > 0 ? (
            <div
              className="flex flex-col gap-1.5"
              data-testid="migration-progress-list"
            >
              <p className="font-medium text-foreground text-xs">
                {"迁移进度"}
              </p>
              {progressEvents.map((ev) => (
                <Item key={progressEventKey(ev)} size="sm" variant="muted">
                  <ItemMedia variant="icon">
                    {ev.status === "done" ? (
                      <IconCheck className="size-4 text-emerald-500" />
                    ) : ev.status === "error" ? (
                      <IconX className="size-4 text-destructive" />
                    ) : (
                      <IconLoader2 className="size-4 animate-spin text-primary" />
                    )}
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{ev.label}</ItemTitle>
                    {ev.error ? (
                      <ItemDescription className="line-clamp-none break-words [overflow-wrap:anywhere] text-destructive">
                        {ev.error}
                      </ItemDescription>
                    ) : null}
                  </ItemContent>
                  <ItemActions>
                    <span className="font-mono text-muted-foreground text-xs">
                      {`${ev.completed}/${ev.total}`}
                    </span>
                  </ItemActions>
                </Item>
              ))}
            </div>
          ) : null}

          {runError ? (
            <ErrorCard
              description={runError}
              onRetry={() => void handleRunMigration()}
              title="迁移未能完成"
            />
          ) : null}

          {result ? (
            result.ok ? (
              <div
                className="rounded-lg bg-emerald-500/10 px-3 py-2.5 text-sm"
                data-testid="migration-result-summary"
                role="status"
              >
                <p className="font-medium text-emerald-600 dark:text-emerald-400">
                  {"迁移已完成"}
                </p>
                <p className="mt-1 text-muted-foreground text-xs">
                  {[
                    result.migratedModel ? "已迁移主模型配置" : "",
                    result.migratedInstructions ? "已迁移个人常驻指令" : "",
                    result.bots.length > 0
                      ? `成功迁移 ${result.bots.filter((b) => b.ok).length} / ${result.bots.length} 个机器人`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "已完成所选项目的迁移。"}
                </p>
              </div>
            ) : (
              <ErrorCard
                description={partialFailureText}
                onRetry={() => void handleRunMigration()}
                title="迁移部分失败"
              />
            )
          ) : null}
        </DialogBody>

        <DialogFooter className="mt-4">
          <Button
            disabled={running}
            onClick={() => handleOpenChange(false)}
            size="sm"
            type="button"
            variant="ghost"
          >
            {result ? "关闭" : "取消"}
          </Button>
          <Button
            data-testid="migration-run-button"
            disabled={
              running ||
              !selectedTargetId ||
              !hasAnythingSelected ||
              summaryQuery.isPending ||
              summaryQuery.isError
            }
            onClick={() => void handleRunMigration()}
            size="sm"
            type="button"
          >
            {running ? "迁移中…" : result ? "重新迁移" : "开始迁移"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
