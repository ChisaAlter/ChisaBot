import {
  IconAlertCircle,
  IconArrowRight,
  IconChevronDown,
  IconChevronUp,
  IconDeviceDesktop,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconRobot,
  IconServer,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { PageShell, PageSkeleton } from "@/components/layout/page-shell";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";

import { ContentEnter } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { Card, ErrorCard } from "@/components/ui/skyglass";

import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  authorizeDefaultWorkspaceMutationOptions,
  probeDshRuntimeMutationOptions,
  saveGlobalAgentCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  broadcastAgentCoreChange,
  globalAgentCoreQueryOptions,
  installAgentCoreSync,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { resolveGlobalCoreCatalogView } from "@/lib/agent-core/selectors";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { objectConnectionKey } from "@/lib/connection-key";
import { agoText } from "@/lib/im";
import {
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentDriverKind,
  type AgentEnvironmentSummary,
  type AgentInstanceView,
  createAgentInstance,
  instanceAllowsCore,
  instanceAllowsSubagent,
  invalidateAgentProviderQueries,
  localAgentKeys,
  probeAllEnvironmentInstances,
  SERVER_ENVIRONMENT_ID,
  updateAgentInstance,
  useAgentEnvironments,
  useAgentInstances,
  useEnvironmentSettings,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";
import type { DetectedAgent } from "../../../../shared/local-agents";
import {
  AddProviderDialog,
  nextUniqueProviderSlug,
} from "./add-provider-dialog";
import {
  AgentProvidersRail,
  DetectedAgentsSection,
} from "./agent-providers-sections";
import { EnvironmentBoundaryPanel } from "./environment-boundary-panel";
import { GlobalCoreSummary } from "./global-core-summary";
import { InstanceDetailPane } from "./instance-detail-pane";
import {
  isCreatableProviderDriver,
  type RailRoleFilter,
  type SelectedWorkbenchTarget,
} from "./instance-draft";
import { NativeEngineDetailPane } from "./native-engine-detail-pane";

export { nextUniqueProviderSlug } from "./add-provider-dialog";
export { InstanceDetailPane } from "./instance-detail-pane";
export {
  describeInstanceStatus,
  isCreatableProviderDriver,
} from "./instance-draft";
export function AgentProvidersPage() {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );
  const me = useQuery(currentUserQueryOptions());
  const isAdmin = me.data?.role === "admin";

  const globalCoreQuery = useQuery(globalAgentCoreQueryOptions());
  const globalCore = globalCoreQuery.data;
  const saveGlobalCoreMutation = useMutation(
    saveGlobalAgentCoreMutationOptions(queryClient),
  );
  const probeDshMutation = useMutation(
    probeDshRuntimeMutationOptions(queryClient),
  );
  const authorizeWorkspaceMutation = useMutation(
    authorizeDefaultWorkspaceMutationOptions(queryClient),
  );

  const envsQuery = useAgentEnvironments();
  const environments = envsQuery.data ?? [];

  const [selectedEnvId, setSelectedEnvId] = useState<string>("");

  const currentEnv: AgentEnvironmentSummary | undefined = useMemo(
    () =>
      environments.find((e) => e.id === selectedEnvId) ??
      environments.find((e) => e.online && e.id !== SERVER_ENVIRONMENT_ID) ??
      environments.find((e) => e.online) ??
      environments[0],
    [environments, selectedEnvId],
  );
  const activeEnvId = currentEnv?.id ?? "";
  const readOnlyServer = activeEnvId === SERVER_ENVIRONMENT_ID && !isAdmin;
  const canAddProvider = Boolean(currentEnv) && !readOnlyServer;

  const onlineDeviceEnvironments = useMemo(
    () =>
      environments.filter(
        (env) => env.kind === "device" && env.online && env.id !== activeEnvId,
      ),
    [activeEnvId, environments],
  );

  const instancesQuery = useAgentInstances(activeEnvId || undefined);
  const envSettingsQuery = useEnvironmentSettings(activeEnvId || undefined);
  const instances = instancesQuery.data ?? [];

  const catalogByInstanceId = useMemo(() => {
    const map = new Map<string, UnifiedEngineCatalogItem>();
    for (const item of globalCore?.engines ?? []) {
      if (item.kind === "instance" && item.instanceId) {
        map.set(item.instanceId, item);
      }
    }
    return map;
  }, [globalCore?.engines]);

  const coreCatalog = useMemo(
    () => resolveGlobalCoreCatalogView(globalCore),
    [globalCore],
  );
  const {
    nativeEngines,
    primaryNative: primaryNativeEngine,
    hasMultipleNativeLoops: hasUnifiedNativeEntry,
  } = coreCatalog;

  const [railFilter, setRailFilter] = useState<RailRoleFilter>("all");
  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);

  const filteredNativeEngines = useMemo(() => {
    if (railFilter === "subagent") {
      return nativeEngines.filter((item) => item.driver === "dsh");
    }
    if (hasUnifiedNativeEntry && primaryNativeEngine) {
      return [primaryNativeEngine];
    }
    return nativeEngines;
  }, [hasUnifiedNativeEntry, nativeEngines, primaryNativeEngine, railFilter]);

  const filteredInstances = useMemo(() => {
    if (railFilter === "all") return instances;
    if (railFilter === "core") {
      return instances.filter((inst) => instanceAllowsCore(inst));
    }
    return instances.filter((inst) => instanceAllowsSubagent(inst));
  }, [instances, railFilter]);

  const configuredDrivers = new Set(instances.map((inst) => inst.driver));
  const detectedOnlyAgents: DetectedAgent[] = [];
  const seenDetectedKinds = new Set<string>();
  for (const detected of envSettingsQuery.data?.settings?.detected?.agents ??
    []) {
    if (
      !isCreatableProviderDriver(detected.kind as AgentDriverKind) ||
      configuredDrivers.has(detected.kind as AgentDriverKind) ||
      seenDetectedKinds.has(detected.kind)
    ) {
      continue;
    }
    seenDetectedKinds.add(detected.kind);
    detectedOnlyAgents.push(detected);
  }
  const environmentKindLabel =
    currentEnv?.kind === "server" ? "服务器" : "已配对电脑";
  const environmentNoun =
    currentEnv?.kind === "server" ? "这台服务器" : "这台电脑";
  const environmentDisplayLabel =
    currentEnv?.kind === "server"
      ? "服务器本机"
      : `已配对电脑「${currentEnv?.name ?? ""}」`;

  const [selectedTarget, setSelectedTarget] =
    useState<SelectedWorkbenchTarget | null>(null);

  const resolvedSelection = useMemo<{
    nativeEngine: UnifiedEngineCatalogItem | null;
    instance: AgentInstanceView | null;
  }>(() => {
    if (selectedTarget?.kind === "native") {
      const hit = nativeEngines.find(
        (item) => item.target === selectedTarget.target,
      );
      if (hit) return { nativeEngine: hit, instance: null };
    }
    if (selectedTarget?.kind === "instance") {
      const hit = instances.find((item) => item.id === selectedTarget.id);
      if (hit) return { nativeEngine: null, instance: hit };
    }
    if (instances.length > 0) {
      return { nativeEngine: null, instance: instances[0] ?? null };
    }
    if (primaryNativeEngine) {
      return { nativeEngine: primaryNativeEngine, instance: null };
    }
    return { nativeEngine: null, instance: null };
  }, [instances, nativeEngines, primaryNativeEngine, selectedTarget]);

  const selectedNativeEngine = resolvedSelection.nativeEngine;
  const selectedInstance = resolvedSelection.instance;

  const focusEpochRef = useRef(0);
  const claimFocusEpoch = () => {
    focusEpochRef.current += 1;
    return focusEpochRef.current;
  };
  const selectEnvByUser = (envId: string) => {
    claimFocusEpoch();
    setSelectedEnvId(envId);
  };
  const selectTargetByUser = (target: SelectedWorkbenchTarget | null) => {
    claimFocusEpoch();
    setSelectedTarget(target);
  };
  const syncEnvironmentProviders = async (envId = activeEnvId) => {
    await invalidateAgentProviderQueries(queryClient, envId || undefined);
    broadcastAgentCoreChange("provider", undefined, {
      environmentId: envId || undefined,
    });
  };

  const [probingAll, setProbingAll] = useState(false);
  const [addingDetectedKind, setAddingDetectedKind] = useState<string | null>(
    null,
  );
  const [addOpen, setAddOpen] = useState(false);
  const [envConfigOpen, setEnvConfigOpen] = useState(false);

  const latestCheckedAt = useMemo(() => {
    let latest: string | null = currentEnv?.detectedAt ?? null;
    for (const inst of instances) {
      const t = inst.probe?.checkedAt;
      if (t && (!latest || t > latest)) latest = t;
    }
    return latest;
  }, [currentEnv?.detectedAt, instances]);

  const handleSelectDefaultCore = async (
    target: UnifiedEngineCatalogItem["target"],
    name: string,
  ) => {
    if (saveGlobalCoreMutation.isPending) return;
    setSwitchingTarget(target);
    try {
      await saveGlobalCoreMutation.mutateAsync({
        defaultCore: target,
        scope: "auto",
      });
      toast.success(`全局默认 Bot 核心已切换为「${name}」`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "切换全局默认核心失败",
      );
    } finally {
      setSwitchingTarget(null);
    }
  };

  const handleClearPersonalDefault = async () => {
    if (saveGlobalCoreMutation.isPending) return;
    setSwitchingTarget("default");
    try {
      await saveGlobalCoreMutation.mutateAsync({
        defaultCore: "default",
        scope: "personal",
      });
      toast.success("已恢复跟随部署默认 Bot 核心");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复默认核心失败");
    } finally {
      setSwitchingTarget(null);
    }
  };

  const handleInspectCatalogEngine = (engine: UnifiedEngineCatalogItem) => {
    if (engine.kind === "native") {
      if (engine.target === "dsh" || engine.target === "builtin") {
        selectTargetByUser({
          kind: "native",
          target: engine.target,
          openAdvanced: engine.target === "dsh" || !engine.readiness.ready,
        });
      }
    } else if (engine.instanceId) {
      if (engine.environmentId && engine.environmentId !== activeEnvId) {
        selectEnvByUser(engine.environmentId);
      }
      selectTargetByUser({ kind: "instance", id: engine.instanceId });
    }
    if (!engine.readiness.ready || !engine.enabled || !engine.allowAsCore) {
      const hint =
        engine.kind === "instance" && !engine.allowAsCore
          ? `「${engine.name}」尚未开启「作为 Bot 核心引擎」，请先在右侧开启。`
          : `「${engine.name}」尚未就绪：${engine.readiness.message}`;
      toast.info(hint);
    }
  };

  const handleAuthorizeDefaultWorkspace = async (envId: string) => {
    if (authorizeWorkspaceMutation.isPending) return;
    try {
      const result = await authorizeWorkspaceMutation.mutateAsync(envId);
      toast.success(`已授权默认沙箱工作区：${result.workspaceRoot}`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "授权默认工作区失败",
      );
    }
  };

  const handleProbeAll = async () => {
    if (!activeEnvId || probingAll) return;
    setProbingAll(true);
    try {
      await probeAllEnvironmentInstances(activeEnvId);
      await syncEnvironmentProviders(activeEnvId);
      toast.success("已完成全部提供方状态检测");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "检测失败");
    } finally {
      setProbingAll(false);
    }
  };

  const [togglingEnabledIds, setTogglingEnabledIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const togglingEnabledIdsRef = useRef<Set<string>>(new Set());

  const handleToggleEnabled = async (
    inst: AgentInstanceView,
    enabled: boolean,
  ) => {
    if (readOnlyServer) {
      toast.error("只有管理员可以修改服务器本机的智能体提供方设置。");
      return;
    }
    if (togglingEnabledIdsRef.current.has(inst.id)) return;
    togglingEnabledIdsRef.current.add(inst.id);
    setTogglingEnabledIds(new Set(togglingEnabledIdsRef.current));
    try {
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      const updated = await updateAgentInstance(inst.id, { enabled });
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      const patchList = (prev: AgentInstanceView[] | undefined) =>
        prev?.map((item) => (item.id === updated.id ? updated : item));
      queryClient.setQueryData<AgentInstanceView[]>(
        localAgentKeys.instances(inst.environmentId),
        patchList,
      );
      queryClient.setQueryData<AgentInstanceView[]>(
        localAgentKeys.instances(),
        patchList,
      );
      await syncEnvironmentProviders(inst.environmentId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "切换状态失败");
    } finally {
      togglingEnabledIdsRef.current.delete(inst.id);
      setTogglingEnabledIds(new Set(togglingEnabledIdsRef.current));
    }
  };

  const handleCloneInstance = async (base: AgentInstanceView) => {
    if (
      !activeEnvId ||
      readOnlyServer ||
      !isCreatableProviderDriver(base.driver)
    ) {
      return;
    }
    const opEpoch = claimFocusEpoch();
    const targetEnvId = activeEnvId;
    const sameDriverCount =
      instances.filter((i) => i.driver === base.driver).length + 1;
    try {
      const created = await createAgentInstance({
        environmentId: targetEnvId,
        driver: base.driver,
        name: `${AGENT_DRIVER_SPECS[base.driver].label} #${sameDriverCount}`,
        slug: nextUniqueProviderSlug(
          `${base.driver}-${sameDriverCount}`,
          instances.map((item) => item.slug),
        ),
        description: base.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: {
          ...base.config,
          ...(AGENT_DRIVER_SPECS[base.driver].fields.supportsShadowHome
            ? {
                shadowHomePath: `~/.${base.driver}-chisabot/account-${sameDriverCount}`,
              }
            : {}),
        },
      });
      await syncEnvironmentProviders(targetEnvId);
      if (focusEpochRef.current === opEpoch) {
        setSelectedTarget({ kind: "instance", id: created.id });
      }
      toast.success(
        `已创建新实例「${created.name}」（默认禁用，确认独立账号与认证后再启用）`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "创建实例失败");
    }
  };

  const handleAddDetected = async (detected: DetectedAgent) => {
    if (!activeEnvId || readOnlyServer || addingDetectedKind) return;
    const driver = detected.kind as AgentDriverKind;
    if (!isCreatableProviderDriver(driver)) return;
    const opEpoch = claimFocusEpoch();
    const targetEnvId = activeEnvId;
    const spec = AGENT_DRIVER_SPECS[driver];
    const preset = AGENT_PROVIDER_PRESETS.find(
      (item) => item.driver === driver && item.key === driver,
    );
    setAddingDetectedKind(detected.kind);
    try {
      const created = await createAgentInstance({
        environmentId: targetEnvId,
        driver,
        name: preset?.name ?? spec.label,
        slug: nextUniqueProviderSlug(
          preset?.slug ?? driver,
          instances.map((item) => item.slug),
        ),
        description: preset?.description ?? spec.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: {
          ...(preset?.config ?? {}),
          ...(detected.path && spec.fields.supportsCommandPath
            ? { commandPath: detected.path }
            : {}),
        },
      });
      await syncEnvironmentProviders(targetEnvId);
      if (focusEpochRef.current === opEpoch) {
        setSelectedTarget({ kind: "instance", id: created.id });
      }
      toast.success(
        `已添加「${created.name}」为配置实例；确认路径与认证后再启用。`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "添加检测到的提供方失败",
      );
    } finally {
      setAddingDetectedKind(null);
    }
  };

  const nativeCount = nativeEngines.length > 0 ? 1 : 0;
  const enabledEngineCount =
    nativeCount + instances.filter((i) => i.enabled).length;
  const totalEngineCount = nativeCount + instances.length;

  return (
    <PageShell
      description="统一管理内置与外部智能体引擎（如 Codex、Claude Code、Antigravity 等）。每个就绪引擎既可设为机器人核心驱动对话，也可授权给机器人作为协作子代理执行任务。"
      title="智能体提供方"
      width="wide"
    >
      <div className="flex flex-col gap-4">
        {/* A. 顶层「全局默认 Bot 核心」液态玻璃摘要卡（独立于环境列表，始终可用） */}
        <GlobalCoreSummary
          data={globalCore}
          isError={globalCoreQuery.isError}
          isPending={globalCoreQuery.isPending}
          isSwitching={saveGlobalCoreMutation.isPending}
          onClearPersonalDefault={() => void handleClearPersonalDefault()}
          onInspectEngine={handleInspectCatalogEngine}
          onRetry={() => void globalCoreQuery.refetch()}
          onSelectDefaultCore={(engine) =>
            void handleSelectDefaultCore(engine.target, engine.name)
          }
          switchingTarget={switchingTarget}
        />

        {/* B. 顶部环境与沙盒边界栏（失败仅作用于环境区块，不遮挡全局核心与原生内核） */}
        {envsQuery.isPending ? (
          <PageSkeleton rows={1} />
        ) : envsQuery.isError ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void envsQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={envsQuery.error.message}
            title="无法加载智能体运行环境"
          />
        ) : !currentEnv ? (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-4 py-3">
            <IconDeviceDesktop
              aria-hidden
              className="size-5 shrink-0 text-primary"
            />
            <div className="min-w-0 flex-[1_1_16rem]">
              <h2 className="text-sm font-medium">
                {"先连接一台运行智能体的电脑"}
              </h2>
              <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                {
                  "内置引擎无需配对。要使用外部提供方，请先在「设备」中配对电脑，再回来添加。"
                }
              </p>
            </div>
            <Button
              className="max-sm:min-h-11"
              nativeButton={false}
              render={<Link to="/settings/devices" />}
              size="sm"
            >
              {"去配对设备"}
              <IconArrowRight className="size-4" />
            </Button>
            <Button
              className="max-sm:min-h-11"
              disabled={envsQuery.isFetching}
              onClick={() => void envsQuery.refetch()}
              size="sm"
              variant="outline"
            >
              {"刷新环境"}
            </Button>
          </div>
        ) : (
          <>
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--glass-border)] bg-[var(--glass-bg)] px-3.5 py-2.5 shadow-[var(--glass-shadow-sm)]"
              data-surface="control"
            >
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-[13px]">
                <span className="text-[var(--ink-3)]">{"正在应用设置到"}</span>
                <Select
                  onValueChange={(val) => {
                    if (val) selectEnvByUser(val);
                  }}
                  value={activeEnvId}
                >
                  <SelectTrigger
                    aria-label="选择运行环境"
                    className="w-full min-w-0 sm:w-auto sm:min-w-[190px]"
                    size="sm"
                  >
                    <SelectValue placeholder="选择运行环境">
                      {currentEnv ? (
                        <span className="flex min-w-0 items-center gap-1.5">
                          {currentEnv.kind === "server" ? (
                            <IconServer className="size-3.5 text-[var(--accent)]" />
                          ) : (
                            <IconDeviceDesktop className="size-3.5 text-[var(--ink-3)]" />
                          )}
                          <span
                            className="truncate font-medium"
                            title={currentEnv.name}
                          >
                            {currentEnv.name}
                          </span>
                          <StatusPill tone="neutral">
                            {environmentKindLabel}
                          </StatusPill>
                          <span
                            className={cn(
                              "ml-0.5 inline-block size-2 shrink-0 rounded-full",
                              currentEnv.online
                                ? "bg-[var(--sem-success)]"
                                : "bg-[var(--ink-4)]/40",
                            )}
                          />
                        </span>
                      ) : null}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {environments.map((env) => (
                      <SelectItem key={env.id} value={env.id}>
                        <span className="flex items-center gap-2">
                          {env.kind === "server" ? (
                            <IconServer className="size-3.5" />
                          ) : (
                            <IconDeviceDesktop className="size-3.5" />
                          )}
                          <span>{env.name}</span>
                          <StatusPill tone="neutral">
                            {env.kind === "server" ? "服务器" : "已配对电脑"}
                          </StatusPill>
                          <span className="text-xs text-[var(--ink-3)]">
                            {env.online ? "在线" : "离线"}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Button
                  className="text-xs text-[var(--ink-3)]"
                  onClick={() => setEnvConfigOpen((prev) => !prev)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <IconFolder className="size-3.5" />
                  {"工作区与沙盒边界"}
                  {envConfigOpen ? (
                    <IconChevronUp className="size-3.5" />
                  ) : (
                    <IconChevronDown className="size-3.5" />
                  )}
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 text-xs text-[var(--ink-3)]">
                {latestCheckedAt ? (
                  <span>{`已检查 ${agoText(latestCheckedAt)}`}</span>
                ) : null}
                <Button
                  disabled={!currentEnv?.online || probingAll}
                  onClick={() => void handleProbeAll()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <IconRefresh
                    className={cn("size-3.5", probingAll && "animate-spin")}
                  />
                  {probingAll ? "检测中…" : "全部检测"}
                </Button>
              </div>
            </div>

            {readOnlyServer ? (
              <div
                className="flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--sem-warn)_32%,transparent)] bg-[var(--sem-warn-soft)] px-3.5 py-2 text-xs text-[var(--sem-warn)]"
                role="alert"
              >
                <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                  {
                    "当前查看的是「服务器本机」环境，仅管理员可修改本机提供方配置与受控工作目录；你可以在自己的已配对电脑上自由添加和管理提供方。"
                  }
                </span>
              </div>
            ) : null}

            {/* 可折叠的宿主环境工作目录与权限档位面板 */}
            {envConfigOpen &&
            activeEnvId &&
            currentEnv &&
            envSettingsQuery.data ? (
              <EnvironmentBoundaryPanel
                authorizingDefaultWorkspace={
                  authorizeWorkspaceMutation.isPending
                }
                env={currentEnv}
                envState={envSettingsQuery.data}
                key={activeEnvId}
                onAuthorizeDefaultWorkspace={() =>
                  void handleAuthorizeDefaultWorkspace(activeEnvId)
                }
                readOnly={readOnlyServer}
              />
            ) : null}
          </>
        )}

        {/* C. 双栏智能体提供方工作台标题栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 pt-0.5">
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-semibold tracking-tight text-[var(--ink-1)]">
              {"提供方与执行引擎"}
            </h2>
            {canAddProvider ? (
              <Button
                aria-label="添加提供方"
                className="size-6 rounded-md p-0 text-[var(--ink-3)] hover:text-[var(--ink-1)]"
                onClick={() => setAddOpen(true)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <IconPlus className="size-4" />
              </Button>
            ) : null}
          </div>
          <span className="text-xs text-[var(--ink-3)]">
            {`已启用 ${enabledEngineCount} / ${totalEngineCount} 个引擎`}
          </span>
        </div>

        <Card
          className="mt-0 grid min-h-[580px] grid-cols-1 overflow-hidden md:grid-cols-[296px_minmax(0,1fr)]"
          data-setting-item="agent-providers.agent-provider-instances"
        >
          <AgentProvidersRail
            canAddProvider={canAddProvider}
            catalogByInstanceId={catalogByInstanceId}
            coreCatalog={coreCatalog}
            currentEnv={currentEnv}
            envsQuery={envsQuery}
            filteredInstances={filteredInstances}
            filteredNativeEngines={filteredNativeEngines}
            globalCore={globalCore}
            handleToggleEnabled={handleToggleEnabled}
            hasUnifiedNativeEntry={hasUnifiedNativeEntry}
            instanceCount={instances.length}
            instancesQuery={instancesQuery}
            railFilter={railFilter}
            readOnlyServer={readOnlyServer}
            resolvedSelection={resolvedSelection}
            selectTargetByUser={selectTargetByUser}
            setAddOpen={setAddOpen}
            setRailFilter={setRailFilter}
            togglingEnabledIds={togglingEnabledIds}
          />

          {/* 右栏：内置内核详情 或 选中外部实例详情 */}
          <ContentEnter
            className="flex min-w-0 flex-col bg-[var(--stage-bg)]"
            key={
              selectedNativeEngine
                ? hasUnifiedNativeEntry
                  ? "native-unified"
                  : `native-${selectedNativeEngine.target}`
                : (selectedInstance?.id ?? "empty")
            }
          >
            {selectedNativeEngine && globalCore ? (
              <NativeEngineDetailPane
                autoOpenAdvanced={
                  railFilter === "subagent" ||
                  Boolean(
                    selectedTarget?.kind === "native" &&
                      selectedTarget.openAdvanced,
                  ) ||
                  globalCore.dshHealth.status === "unavailable"
                }
                canManageDshSubagent={globalCore.canManageDeployment}
                canProbeDsh={
                  globalCore.canManageDeployment || globalCore.desktopLocal
                }
                coreCatalog={coreCatalog}
                defaultCore={globalCore.defaultCore}
                dshHealth={globalCore.dshHealth}
                dshSubagent={globalCore.dshSubagent}
                engine={selectedNativeEngine}
                isProbingDsh={probeDshMutation.isPending}
                isSavingCore={saveGlobalCoreMutation.isPending}
                onProbeDsh={async () => {
                  try {
                    const next = await probeDshMutation.mutateAsync();
                    if (next.status === "unavailable") {
                      toast.error(next.error || "DSH 运行时不可用");
                    } else {
                      toast.success(
                        `DSH 探活成功${next.version ? `（${next.version}）` : ""}`,
                      );
                    }
                  } catch (error) {
                    toast.error(
                      error instanceof Error ? error.message : "DSH 探活失败",
                    );
                  }
                }}
                onSaveDshSubagent={async (patch) => {
                  try {
                    await saveGlobalCoreMutation.mutateAsync({
                      dshSubagent: patch,
                    });
                    toast.success("已更新 DSH 子代理配置");
                    return true;
                  } catch (error) {
                    toast.error(
                      error instanceof Error
                        ? error.message
                        : "保存 DSH 子代理配置失败",
                    );
                    return false;
                  }
                }}
                onSelectNativeDefault={(target, name) =>
                  void handleSelectDefaultCore(target, name)
                }
              />
            ) : selectedInstance ? (
              <InstanceDetailPane
                authorizingWorkspace={authorizeWorkspaceMutation.isPending}
                coreCatalogItem={catalogByInstanceId.get(selectedInstance.id)}
                instance={selectedInstance}
                isDefaultCore={
                  globalCore?.defaultCore === `instance:${selectedInstance.id}`
                }
                key={selectedInstance.id}
                onAuthorizeDefaultWorkspace={() =>
                  void handleAuthorizeDefaultWorkspace(
                    selectedInstance.environmentId,
                  )
                }
                onClone={() => void handleCloneInstance(selectedInstance)}
                onDeleted={() => {
                  selectTargetByUser(null);
                  void syncEnvironmentProviders(activeEnvId);
                }}
                onOpenWorkspaceBoundary={() => setEnvConfigOpen(true)}
                onRebindEnvironment={async (targetEnvId, targetEnvName) => {
                  const originEnvId = activeEnvId;
                  const originInstanceId = selectedInstance.id;
                  const originInstanceName = selectedInstance.name;
                  const opEpoch = claimFocusEpoch();
                  try {
                    await Promise.all([
                      originEnvId
                        ? queryClient.cancelQueries({
                            queryKey: localAgentKeys.instances(originEnvId),
                          })
                        : Promise.resolve(),
                      queryClient.cancelQueries({
                        queryKey: localAgentKeys.instances(targetEnvId),
                      }),
                    ]);
                    const migrated = await updateAgentInstance(
                      originInstanceId,
                      {
                        environmentId: targetEnvId,
                      },
                    );
                    await Promise.all([
                      originEnvId
                        ? queryClient.cancelQueries({
                            queryKey: localAgentKeys.instances(originEnvId),
                          })
                        : Promise.resolve(),
                      queryClient.cancelQueries({
                        queryKey: localAgentKeys.instances(targetEnvId),
                      }),
                    ]);
                    if (originEnvId) {
                      queryClient.setQueryData<AgentInstanceView[]>(
                        localAgentKeys.instances(originEnvId),
                        (prev) =>
                          prev
                            ? prev.filter(
                                (item) => item.id !== originInstanceId,
                              )
                            : prev,
                      );
                    }
                    queryClient.setQueryData<AgentInstanceView[]>(
                      localAgentKeys.instances(targetEnvId),
                      (prev) =>
                        prev
                          ? [
                              ...prev.filter((item) => item.id !== migrated.id),
                              migrated,
                            ]
                          : [migrated],
                    );
                    await Promise.all([
                      invalidateAgentProviderQueries(
                        queryClient,
                        originEnvId || undefined,
                      ),
                      invalidateAgentProviderQueries(queryClient, targetEnvId),
                    ]);
                    broadcastAgentCoreChange("provider", undefined, {
                      environmentId: targetEnvId,
                    });
                    if (focusEpochRef.current === opEpoch) {
                      setSelectedEnvId(targetEnvId);
                      setSelectedTarget({
                        kind: "instance",
                        id: migrated.id,
                      });
                    }
                    toast.success(
                      `已将「${originInstanceName}」迁移到「${targetEnvName}」`,
                    );
                  } catch (error) {
                    toast.error(
                      error instanceof Error ? error.message : "迁移环境失败",
                    );
                  }
                }}
                onSetDefaultCore={() =>
                  void handleSelectDefaultCore(
                    `instance:${selectedInstance.id}`,
                    selectedInstance.name,
                  )
                }
                onUpdated={() => {
                  void syncEnvironmentProviders(activeEnvId);
                }}
                onlineDeviceEnvironments={onlineDeviceEnvironments}
                readOnly={readOnlyServer}
                settingDefaultCore={
                  saveGlobalCoreMutation.isPending &&
                  switchingTarget === `instance:${selectedInstance.id}`
                }
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                <IconRobot className="size-10 text-[var(--ink-4)]/60" />
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"尚未选择智能体提供方"}
                </div>
                <p className="max-w-sm text-xs text-[var(--ink-3)]">
                  {"选择一个引擎，查看它可以承担的任务和工作目录。"}
                </p>
                {canAddProvider ? (
                  <Button
                    onClick={() => setAddOpen(true)}
                    size="sm"
                    type="button"
                  >
                    <IconPlus className="size-4" />
                    {"添加提供方"}
                  </Button>
                ) : null}
              </div>
            )}
          </ContentEnter>
        </Card>

        {/* D. 底部未配置检测区块（完整保留 CB-153 契约） */}
        {!envsQuery.isError && currentEnv && detectedOnlyAgents.length > 0 ? (
          <DetectedAgentsSection
            addingDetectedKind={addingDetectedKind}
            detectedOnlyAgents={detectedOnlyAgents}
            environmentDisplayLabel={environmentDisplayLabel}
            environmentNoun={environmentNoun}
            handleAddDetected={handleAddDetected}
            readOnlyServer={readOnlyServer}
          />
        ) : null}
      </div>

      <AddProviderDialog
        environmentId={activeEnvId}
        existingSlugs={instances.map((item) => item.slug)}
        onClaimFocusEpoch={claimFocusEpoch}
        onCreated={(created, opEpoch) => {
          void syncEnvironmentProviders(activeEnvId);
          if (focusEpochRef.current === opEpoch) {
            setSelectedTarget({ kind: "instance", id: created.id });
          }
        }}
        onOpenChange={setAddOpen}
        open={addOpen}
      />
    </PageShell>
  );
}
