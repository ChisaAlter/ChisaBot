import {
  IconAlertCircle,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconDeviceDesktop,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconFolderPlus,
  IconLoader2,
  IconLock,
  IconPlus,
  IconRefresh,
  IconRobot,
  IconRotateClockwise,
  IconSearch,
  IconServer,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useMemo, useRef, useState } from "react";
import {
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsTabs,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { ContentEnter, SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  authorizeDefaultWorkspaceMutationOptions,
  probeDshRuntimeMutationOptions,
  saveEnvironmentSettingsMutationOptions,
  saveGlobalAgentCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  broadcastAgentCoreChange,
  coreReadinessTone,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshPassiveHealthView,
  type DshSubagentConfig,
  globalAgentCoreQueryOptions,
  installAgentCoreSync,
  type NativeCoreKind,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import {
  type GlobalCoreCatalogView,
  resolveGlobalCoreCatalogView,
  UNIFIED_NATIVE_CORE_LABEL,
} from "@/lib/agent-core/selectors";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { objectConnectionKey } from "@/lib/connection-key";
import { agoText } from "@/lib/im";
import {
  type AcpRegistryEntry,
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentDriverConfig,
  type AgentDriverKind,
  type AgentEnvironmentSummary,
  type AgentEnvVarInput,
  type AgentInstanceView,
  type AgentProbeState,
  type AgentProviderPreset,
  acpRegistryQueryOptions,
  createAgentInstance,
  deleteAgentInstance,
  instanceAllowsCore,
  instanceAllowsSubagent,
  invalidateAgentProviderQueries,
  localAgentKeys,
  probeAgentInstance,
  probeAllEnvironmentInstances,
  SERVER_ENVIRONMENT_ID,
  type UpdateAgentInstancePatch,
  updateAgentInstance,
  useAgentEnvironments,
  useAgentInstances,
  useEnvironmentSettings,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";
import {
  agentToolName,
  normalizeInstanceSlug,
} from "../../../../shared/agent-providers";
import {
  AGENT_PROFILES,
  type AgentProfile,
  type DetectedAgent,
  ISOLATION_INFO,
  ISOLATIONS,
  type Isolation,
  LOCAL_AGENT_INFO,
  PROFILE_INFO,
} from "../../../../shared/local-agents";
import { AntigravityManagedCard } from "./antigravity-managed-card";
import { DriverIcon } from "./driver-icon";
import { GlobalCoreSummary } from "./global-core-summary";

type RailRoleFilter = "all" | "core" | "subagent";

type SelectedWorkbenchTarget =
  | { kind: "native"; target: NativeCoreKind; openAdvanced?: boolean }
  | { kind: "instance"; id: string };

type DraftEnvRow = {
  id: string;
  originName: string | null;
  name: string;
  value: string;
  sensitive: boolean;
  hasExistingSecret: boolean;
  dirtySecret: boolean;
  dirty: boolean;
};

type InstanceDraft = {
  name: string;
  slug: string;
  description: string;
  exposeAsTool: boolean;
  commandPath: string;
  homePath: string;
  shadowHomePath: string;
  extraArgsText: string;
  model: string;
  baseUrl: string;
  fixProxy: boolean;
  protocolMode: "auto" | "acp" | "cli";
  acpSource: "registry" | "local";
  acpAgentId: string;
  acpLauncher: "npx" | "uvx" | "binary" | "custom";
  acpPackage: string;
  stdinPrompt: boolean;
  outputFormat: "text" | "jsonl";
  defaultIsolation: "inherit" | Isolation;
  maxProfile: "inherit" | AgentProfile;
  requireStartApproval: boolean;
  envRows: DraftEnvRow[];
};

type InstanceDraftScalarKey = Exclude<keyof InstanceDraft, "envRows">;

export function isCreatableProviderDriver(driver: AgentDriverKind): boolean {
  return driver !== "builtin";
}

const CREATABLE_PROVIDER_PRESETS = AGENT_PROVIDER_PRESETS.filter(
  (preset) => isCreatableProviderDriver(preset.driver) && preset.key !== "builtin",
);

const INSTANCE_DRAFT_SCALAR_KEYS: ReadonlyArray<InstanceDraftScalarKey> = [
  "name",
  "slug",
  "description",
  "exposeAsTool",
  "commandPath",
  "homePath",
  "shadowHomePath",
  "extraArgsText",
  "model",
  "baseUrl",
  "fixProxy",
  "protocolMode",
  "acpSource",
  "acpAgentId",
  "acpLauncher",
  "acpPackage",
  "stdinPrompt",
  "outputFormat",
  "defaultIsolation",
  "maxProfile",
  "requireStartApproval",
];

function mergeEnvRows(
  currentRows: readonly DraftEnvRow[],
  nextServerRows: readonly DraftEnvRow[],
  deletedEnvNames: ReadonlySet<string>,
): DraftEnvRow[] {
  const localByOrigin = new Map<string, DraftEnvRow>();
  for (const row of currentRows) {
    if (row.originName !== null) {
      localByOrigin.set(row.originName, row);
    }
  }
  const merged: DraftEnvRow[] = [];
  const seenServerOrigins = new Set<string>();
  for (const srvRow of nextServerRows) {
    if (deletedEnvNames.has(srvRow.name)) {
      continue;
    }
    seenServerOrigins.add(srvRow.name);
    const localMatch = localByOrigin.get(srvRow.name);
    if (localMatch?.dirty) {
      merged.push(localMatch);
    } else {
      merged.push(srvRow);
    }
  }
  for (const row of currentRows) {
    if (
      row.originName !== null &&
      row.dirty &&
      !seenServerOrigins.has(row.originName) &&
      !deletedEnvNames.has(row.originName)
    ) {
      merged.push(row);
    }
  }
  for (const row of currentRows) {
    if (row.originName === null) {
      merged.push(row);
    }
  }
  return merged;
}

function mergeInstanceDraft(
  currentDraft: InstanceDraft,
  nextServerDraft: InstanceDraft,
  dirtyKeys: ReadonlySet<InstanceDraftScalarKey>,
  deletedEnvNames: ReadonlySet<string>,
): InstanceDraft {
  const merged: InstanceDraft = {
    ...nextServerDraft,
    envRows: mergeEnvRows(
      currentDraft.envRows,
      nextServerDraft.envRows,
      deletedEnvNames,
    ),
  };
  for (const key of INSTANCE_DRAFT_SCALAR_KEYS) {
    if (dirtyKeys.has(key)) {
      (merged as Record<string, unknown>)[key] = currentDraft[key];
    }
  }
  return merged;
}

function parseArgsText(raw: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const val = m[1] ?? m[2] ?? m[3] ?? "";
    if (val) tokens.push(val);
  }
  return tokens;
}

function formatArgsText(args: readonly string[] | undefined): string {
  if (!args?.length) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(" ");
}

function buildDraftFromInstance(inst: AgentInstanceView): InstanceDraft {
  const cfg = inst.config ?? {};
  return {
    name: inst.name,
    slug: inst.slug,
    description: inst.description ?? "",
    exposeAsTool: inst.exposeAsTool,
    commandPath: cfg.commandPath ?? "",
    homePath: cfg.homePath ?? "",
    shadowHomePath: cfg.shadowHomePath ?? "",
    extraArgsText: formatArgsText(cfg.extraArgs),
    model: cfg.model ?? "",
    baseUrl: cfg.baseUrl ?? "",
    fixProxy: cfg.fixProxy !== false,
    protocolMode: cfg.protocolMode ?? "auto",
    acpSource: cfg.acpSource ?? "local",
    acpAgentId: cfg.acpAgentId ?? "",
    acpLauncher: cfg.acpLauncher ?? "npx",
    acpPackage: cfg.acpPackage ?? "",
    stdinPrompt: cfg.stdinPrompt !== false,
    outputFormat: cfg.outputFormat ?? "text",
    defaultIsolation: cfg.defaultIsolation ?? "inherit",
    maxProfile: cfg.maxProfile ?? "inherit",
    requireStartApproval: cfg.requireStartApproval === true,
    envRows: (inst.envVars ?? []).map((ev, idx) => ({
      id: `${ev.name}-${idx}`,
      originName: ev.name,
      name: ev.name,
      value: ev.sensitive ? "" : ev.value,
      sensitive: ev.sensitive,
      hasExistingSecret: ev.sensitive && ev.hasValue,
      dirtySecret: false,
      dirty: false,
    })),
  };
}

const ANTIGRAVITY_PROTOCOL_LABELS: Record<
  InstanceDraft["protocolMode"],
  string
> = {
  auto: "自动（优先原生连接）",
  acp: "仅原生协议连接",
  cli: "仅命令行模式",
};

const RUNTIME_SOURCE_LABELS: Record<
  NonNullable<AgentProbeState["runtimeSource"]>,
  string
> = {
  managed: "托管版",
  system: "系统版",
  custom: "自定义",
};

const RAIL_FILTER_TABS = [
  { value: "all" as const, label: "全部" },
  { value: "core" as const, label: "Bot 核心" },
  { value: "subagent" as const, label: "子代理" },
];

function withRuntimeSource(
  text: string,
  runtimeSource: AgentProbeState["runtimeSource"],
): string {
  if (!runtimeSource) return text;
  const label = RUNTIME_SOURCE_LABELS[runtimeSource];
  if (!label || text.includes(label)) return text;
  return `${text} · ${label}`;
}

export function describeInstanceStatus(inst: AgentInstanceView): {
  text: string;
  tone: "muted" | "ok" | "warn";
} {
  if (!inst.enabled) {
    return { text: "已禁用", tone: "muted" };
  }
  if (!inst.environmentOnline) {
    return { text: "所在环境离线", tone: "warn" };
  }
  const probe = inst.probe;
  if (!probe) {
    return { text: "可用 · 待检测", tone: "muted" };
  }
  if (probe.status === "missing" || probe.status === "error") {
    const detail = probe.message ? ` · ${probe.message}` : "";
    return {
      text: `${probe.status === "missing" ? "未找到" : "异常"}${detail}`,
      tone: "warn",
    };
  }
  if (probe.status === "unauthenticated" || probe.authenticated === false) {
    const base = `未认证${probe.message ? ` · ${probe.message}` : ""}`;
    return {
      text: withRuntimeSource(base, probe.runtimeSource),
      tone: "warn",
    };
  }
  if (probe.authenticated === true) {
    const base =
      probe.authLabel && probe.authLabel !== "已认证"
        ? `已认证 · ${probe.authLabel}`
        : "已认证";
    return {
      text: withRuntimeSource(base, probe.runtimeSource),
      tone: "ok",
    };
  }
  if (probe.authLabel === "已检测") {
    return {
      text: withRuntimeSource("已检测到，未完成认证", probe.runtimeSource),
      tone: "warn",
    };
  }
  if (probe.authLabel) {
    return {
      text: withRuntimeSource(probe.authLabel, probe.runtimeSource),
      tone: "ok",
    };
  }
  return {
    text: withRuntimeSource(probe.message || "可用", probe.runtimeSource),
    tone: "ok",
  };
}

function formatVersionTag(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function roleChipTone(
  variant: "core-default" | "core" | "subagent" | "muted",
): string {
  if (variant === "core-default") {
    return "bg-[var(--accent-soft)] text-[var(--accent-ink)]";
  }
  if (variant === "subagent") {
    return "bg-[var(--sem-success-soft)] text-[var(--sem-success)]";
  }
  if (variant === "core") {
    return "bg-[var(--inset)] text-[var(--ink-2)]";
  }
  return "bg-[var(--inset-soft)] text-[var(--ink-4)]";
}

function statusDotClass(tone: "ok" | "warn" | "danger" | "neutral" | "muted") {
  if (tone === "ok") return "bg-[var(--sem-success)]";
  if (tone === "warn") return "bg-[var(--sem-warn)]";
  if (tone === "danger") return "bg-[var(--sem-danger)]";
  return "bg-[var(--ink-4)]";
}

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

  const handleToggleEnabled = async (
    inst: AgentInstanceView,
    enabled: boolean,
  ) => {
    if (readOnlyServer) {
      toast.error("只有管理员可以修改服务器本机的智能体提供方设置。");
      return;
    }
    try {
      await updateAgentInstance(inst.id, { enabled });
      await syncEnvironmentProviders(activeEnvId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "切换状态失败");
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
            <IconDeviceDesktop aria-hidden className="size-5 shrink-0 text-primary" />
            <div className="min-w-0 flex-[1_1_16rem]">
              <h2 className="text-sm font-medium">{"先连接一台运行智能体的电脑"}</h2>
              <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                {"内置引擎无需配对。要使用外部提供方，请先在「设备」中配对电脑，再回来添加。"}
              </p>
            </div>
            <Button className="max-sm:min-h-11" nativeButton={false} render={<Link to="/settings/devices" />} size="sm">
              {"去配对设备"}<IconArrowRight className="size-4" />
            </Button>
            <Button className="max-sm:min-h-11" disabled={envsQuery.isFetching} onClick={() => void envsQuery.refetch()} size="sm" variant="outline">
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
              </Button>) : null}
            </div>
            <span className="text-xs text-[var(--ink-3)]">
              {`已启用 ${enabledEngineCount} / ${totalEngineCount} 个引擎`}
            </span>
          </div>

          <Card
            className="mt-0 grid min-h-[580px] grid-cols-1 overflow-hidden md:grid-cols-[296px_minmax(0,1fr)]"
            data-setting-item="agent-providers.agent-provider-instances"
          >
            {/* 左栏：角色筛选 + 内置内核 + 当前环境外部实例 */}
            <div className="flex flex-col justify-between border-b border-[var(--line)] bg-[color-mix(in_srgb,var(--inset-soft)_62%,transparent)] md:border-r md:border-b-0">
              <div className="flex flex-col">
                <div className="flex items-center justify-center border-b border-[var(--line)] px-2.5 py-2">
                  <GlassTabs
                    ariaLabel="按角色筛选引擎"
                    items={RAIL_FILTER_TABS}
                    onValueChange={setRailFilter}
                    value={railFilter}
                  />
                </div>

                {filteredNativeEngines.length > 0 ? (
                  <>
                    <div className="px-3 pt-2 pb-1 text-[11px] font-semibold tracking-[0.03em] text-[var(--ink-4)]">
                      {"内置执行内核"}
                    </div>
                    <div className="flex flex-col divide-y divide-[color-mix(in_srgb,var(--line)_65%,transparent)]">
                      {filteredNativeEngines.map((eng) => {
                        const isUnifiedRow =
                          hasUnifiedNativeEntry && railFilter !== "subagent";
                        const active = isUnifiedRow
                          ? Boolean(resolvedSelection.nativeEngine)
                          : resolvedSelection.nativeEngine?.target ===
                            eng.target;
                        const isDefault = isUnifiedRow
                          ? coreCatalog.isNativeDefault
                          : globalCore?.defaultCore === eng.target;
                        const tone = coreReadinessTone(eng.readiness.status);
                        const version = isUnifiedRow
                          ? null
                          : formatVersionTag(eng.version);
                        const rowTitle = isUnifiedRow
                          ? UNIFIED_NATIVE_CORE_LABEL
                          : eng.name;
                        const showSubagentBadge = isUnifiedRow
                          ? Boolean(globalCore?.dshSubagent.enabled)
                          : eng.allowAsSubagent;
                        return (
                          <div
                            className={cn(
                              "flex items-center justify-between gap-2 px-3 py-2.5 transition-colors",
                              active
                                ? "bg-[var(--stage-bg)] shadow-[inset_3px_0_0_var(--accent)]"
                                : "hover:bg-[var(--hover-wash)]",
                            )}
                            key={eng.target}
                          >
                            <button
                              className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                              onClick={() => {
                                if (
                                  eng.target === "dsh" ||
                                  eng.target === "builtin"
                                ) {
                                  selectTargetByUser({
                                    kind: "native",
                                    target: eng.target,
                                    openAdvanced: !isUnifiedRow,
                                  });
                                }
                              }}
                              type="button"
                            >
                              <DriverIcon
                                className="mt-0.5"
                                driver={eng.driver}
                                framed
                                size="sm"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-baseline gap-1.5">
                                  <span className="truncate text-[13.5px] font-medium text-[var(--ink-1)]">
                                    {rowTitle}
                                  </span>
                                  {version ? (
                                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--ink-4)]">
                                      {version}
                                    </span>
                                  ) : null}
                                </div>
                                <div
                                  className={cn(
                                    "mt-0.5 flex items-center gap-1.5 text-[11.5px]",
                                    tone === "warn" || tone === "danger"
                                      ? "text-[var(--sem-warn)]"
                                      : "text-[var(--ink-3)]",
                                  )}
                                  title={eng.readiness.message}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      "size-1.5 shrink-0 rounded-full",
                                      statusDotClass(tone),
                                    )}
                                  />
                                  <span className="truncate">
                                    {eng.readiness.message}
                                  </span>
                                </div>
                                <div className="mt-1.5 flex flex-wrap gap-1">
                                  {isDefault ? (
                                    <span
                                      className={cn(
                                        "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-semibold",
                                        roleChipTone("core-default"),
                                      )}
                                    >
                                      {"默认核心"}
                                    </span>
                                  ) : (
                                    <span
                                      className={cn(
                                        "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                                        roleChipTone("core"),
                                      )}
                                    >
                                      {"核心"}
                                    </span>
                                  )}
                                  {showSubagentBadge ? (
                                    <span
                                      className={cn(
                                        "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                                        roleChipTone("subagent"),
                                      )}
                                    >
                                      {"子代理"}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </button>
                            <StatusPill tone="neutral">{"内置"}</StatusPill>
                          </div>
                        );
                      })}
                    </div>
                  </>
                ) : null}

                <div className="px-3 pt-2.5 pb-1 text-[11px] font-semibold tracking-[0.03em] text-[var(--ink-4)]">
                  {currentEnv
                    ? `已配置实例 · ${currentEnv.name}`
                    : "已配置实例"}
                </div>

                <div className="flex flex-col divide-y divide-[color-mix(in_srgb,var(--line)_65%,transparent)]">
                  {envsQuery.isError ? (
                    <div
                      className="flex flex-col gap-2 px-3.5 py-4 text-xs text-[var(--ink-3)]"
                      role="alert"
                    >
                      <span>{"运行环境列表加载失败，暂无法读取外部实例。"}</span>
                      <Button
                        className="self-start"
                        onClick={() => void envsQuery.refetch()}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {"重试加载环境"}
                      </Button>
                    </div>
                  ) : !currentEnv && !envsQuery.isPending ? (
                    <p className="px-3.5 py-4 text-[13px] leading-5 text-muted-foreground">
                      {"连接电脑后，外部提供方会列在这里。"}
                    </p>
                  ) : envsQuery.isPending || instancesQuery.isPending ? (
                    <div className="p-3">
                      <PageSkeleton rows={3} />
                    </div>
                  ) : instancesQuery.isError ? (
                    <div
                      className="flex flex-col gap-2 px-3.5 py-4 text-xs text-[var(--sem-danger)]"
                      role="alert"
                    >
                      <span>{"无法加载提供方实例列表"}</span>
                      <span className="min-w-0 break-words text-[11px] text-[var(--ink-3)] [overflow-wrap:anywhere]">
                        {instancesQuery.error.message}
                      </span>
                      <Button
                        className="self-start"
                        onClick={() => void instancesQuery.refetch()}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {"重试"}
                      </Button>
                    </div>
                  ) : instances.length === 0 ? (
                    <div className="px-3.5 py-4 text-xs text-[var(--ink-3)]">
                      {
                        readOnlyServer ? "该服务器暂无提供方。请联系管理员添加，或切换到自己的电脑。"
                          : !currentEnv?.online ? "这台电脑已离线。连接后可以检测已安装的提供方。"
                          : "当前环境还没有智能体实例，点击下方「添加提供方」开始配置。"
                      }
                    </div>
                  ) : filteredInstances.length === 0 ? (
                    <div className="px-3.5 py-4 text-xs text-[var(--ink-3)]">
                      {
                        "当前角色筛选下没有匹配的外部实例，可切换到「全部」开启对应能力。"
                      }
                    </div>
                  ) : (
                    filteredInstances.map((inst) => {
                      const active = resolvedSelection.instance?.id === inst.id;
                      const statusInfo = describeInstanceStatus(inst);
                      const catalogItem = catalogByInstanceId.get(inst.id);
                      const isDefault =
                        globalCore?.defaultCore === `instance:${inst.id}`;
                      const allowsCore = instanceAllowsCore(inst);
                      const allowsSubagent = instanceAllowsSubagent(inst);
                      const version = formatVersionTag(inst.probe?.version);
                      const workspaceMissing =
                        catalogItem?.readiness.code ===
                        "core_workspace_required";

                      return (
                        <div
                          className={cn(
                            "group flex items-center justify-between gap-2 px-3 py-2.5 transition-colors",
                            active
                              ? "bg-[var(--stage-bg)] shadow-[inset_3px_0_0_var(--accent)]"
                              : "hover:bg-[var(--hover-wash)]",
                          )}
                          key={inst.id}
                        >
                          <button
                            className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                            onClick={() =>
                              selectTargetByUser({
                                kind: "instance",
                                id: inst.id,
                              })
                            }
                            type="button"
                          >
                            <DriverIcon
                              className="mt-0.5"
                              driver={inst.driver}
                              framed
                              size="sm"
                              slug={inst.slug}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-baseline gap-1.5">
                                <span
                                  className={cn(
                                    "truncate text-[13.5px] font-medium",
                                    inst.enabled
                                      ? "text-[var(--ink-1)]"
                                      : "text-[var(--ink-3)] opacity-75",
                                  )}
                                >
                                  {inst.name}
                                </span>
                                {version ? (
                                  <span className="shrink-0 font-mono text-[10.5px] text-[var(--ink-4)]">
                                    {version}
                                  </span>
                                ) : null}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px]">
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    statusDotClass(
                                      workspaceMissing
                                        ? "warn"
                                        : statusInfo.tone,
                                    ),
                                  )}
                                />
                                <span
                                  className={cn(
                                    "truncate",
                                    workspaceMissing ||
                                      statusInfo.tone === "warn"
                                      ? "text-[var(--sem-warn)]"
                                      : "text-[var(--ink-3)]",
                                  )}
                                  title={
                                    workspaceMissing
                                      ? catalogItem?.readiness.message
                                      : statusInfo.text
                                  }
                                >
                                  {workspaceMissing
                                    ? "缺少授权工作区"
                                    : statusInfo.text}
                                </span>
                              </div>
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {inst.isDefaultSeed ? (
                                  <span
                                    className={cn(
                                      "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                                      roleChipTone("muted"),
                                    )}
                                  >
                                    {"来自本机检测"}
                                  </span>
                                ) : null}
                                {isDefault ? (
                                  <span
                                    className={cn(
                                      "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-semibold",
                                      roleChipTone("core-default"),
                                    )}
                                  >
                                    {"默认核心"}
                                  </span>
                                ) : allowsCore ? (
                                  <span
                                    className={cn(
                                      "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                                      roleChipTone("core"),
                                    )}
                                  >
                                    {"核心"}
                                  </span>
                                ) : null}
                                {allowsSubagent ? (
                                  <span
                                    className={cn(
                                      "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                                      roleChipTone("subagent"),
                                    )}
                                  >
                                    {"子代理"}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </button>

                          <Switch
                            aria-label={`启用 ${inst.name}`}
                            checked={inst.enabled}
                            disabled={readOnlyServer}
                            onCheckedChange={(checked) =>
                              void handleToggleEnabled(inst, Boolean(checked))
                            }
                          />
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {canAddProvider ? <div className="border-t border-[var(--line)] p-2.5">
                <Button
                  className="w-full justify-start gap-2 text-[var(--ink-3)] hover:text-[var(--ink-1)]"
                  onClick={() => setAddOpen(true)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <IconPlus className="size-4" />
                  {"添加提供方"}
                </Button>
              </div> : null}
            </div>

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
                  canManageDshSubagent={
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
                                ...prev.filter(
                                  (item) => item.id !== migrated.id,
                                ),
                                migrated,
                              ]
                            : [migrated],
                      );
                      await Promise.all([
                        invalidateAgentProviderQueries(
                          queryClient,
                          originEnvId || undefined,
                        ),
                        invalidateAgentProviderQueries(
                          queryClient,
                          targetEnvId,
                        ),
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
                    {
                      "选择一个引擎，查看它可以承担的任务和工作目录。"
                    }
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
            <PageSection
              className="mt-0"
              description={`以下条目只是 ChisaBot 在${environmentDisplayLabel}上发现的已安装命令行工具。它们不是已配置的智能体提供方实例，不会出现在子代理列表，也不会作为机器人工具调用。`}
              title="检测到的命令行工具（未配置）"
            >
              <PageRows>
                {detectedOnlyAgents.map((detected, index) => {
                  const driver = detected.kind as AgentDriverKind;
                  const label =
                    LOCAL_AGENT_INFO[detected.kind]?.label ?? detected.kind;
                  const version = formatVersionTag(detected.version);
                  return (
                    <Fragment key={detected.kind}>
                      <Item size="sm">
                        <ItemMedia variant="icon">
                          <DriverIcon driver={driver} />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>
                            <span>{label}</span>
                            <StatusPill tone="neutral">{"未配置"}</StatusPill>
                            {version ? (
                              <span className="font-mono text-[11px] font-normal text-[var(--ink-4)]">
                                {version}
                              </span>
                            ) : null}
                          </ItemTitle>
                          <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
                            {`${detected.kind === "builtin" ? "内置运行时在此环境可用" : `只在${environmentNoun}检测到安装`}${detected.path ? `（${detected.path}）` : ""}；还没有配置认证、工作区与启动参数。`}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Button
                            disabled={
                              readOnlyServer || Boolean(addingDetectedKind)
                            }
                            onClick={() => void handleAddDetected(detected)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            {addingDetectedKind === detected.kind
                              ? "添加中…"
                              : "添加为实例"}
                          </Button>
                        </ItemActions>
                      </Item>
                      {index < detectedOnlyAgents.length - 1 ? (
                        <Separator />
                      ) : null}
                    </Fragment>
                  );
                })}
              </PageRows>
            </PageSection>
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

function NativeEngineDetailPane({
  engine,
  coreCatalog,
  defaultCore,
  autoOpenAdvanced,
  dshHealth,
  dshSubagent,
  canManageDshSubagent,
  isProbingDsh,
  isSavingCore,
  onSelectNativeDefault,
  onProbeDsh,
  onSaveDshSubagent,
}: {
  engine: UnifiedEngineCatalogItem;
  coreCatalog: GlobalCoreCatalogView;
  defaultCore: string;
  autoOpenAdvanced: boolean;
  dshHealth: DshPassiveHealthView;
  dshSubagent: DshSubagentConfig;
  canManageDshSubagent: boolean;
  isProbingDsh: boolean;
  isSavingCore: boolean;
  onSelectNativeDefault: (target: NativeCoreKind, name: string) => void;
  onProbeDsh: () => Promise<void>;
  onSaveDshSubagent: (patch: Partial<DshSubagentConfig>) => Promise<boolean>;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(autoOpenAdvanced);
  const [prevAutoOpen, setPrevAutoOpen] = useState(autoOpenAdvanced);
  if (autoOpenAdvanced !== prevAutoOpen) {
    setPrevAutoOpen(autoOpenAdvanced);
    if (autoOpenAdvanced) {
      setAdvancedOpen(true);
    }
  }
  const {
    nativeEngines,
    hasMultipleNativeLoops: hasMultipleNative,
    primaryNative,
    dshEngine,
    nativeBoundBotCount: totalNativeBoundBots,
    isNativeDefault,
  } = coreCatalog;
  const activeNativeEngine = primaryNative ?? engine;
  const isDsh = activeNativeEngine.driver === "dsh";
  const hasDshSupport = Boolean(dshEngine);
  const showAdvancedSection = hasMultipleNative || hasDshSupport;
  const tone = coreReadinessTone(activeNativeEngine.readiness.status);
  const version = formatVersionTag(
    isDsh
      ? (activeNativeEngine.version ?? dshHealth.version)
      : activeNativeEngine.version,
  );

  const serverDshDesc =
    dshSubagent.description || DEFAULT_DSH_SUBAGENT_DESCRIPTION;
  const serverDshMaxDepth = dshSubagent.maxDepth || 2;
  const [dshEditor, setDshEditor] = useState({
    desc: serverDshDesc,
    maxDepth: serverDshMaxDepth,
    dirtyDesc: false,
    dirtyMaxDepth: false,
  });
  const [prevSubagentKey, setPrevSubagentKey] = useState(
    `${serverDshDesc}\0${serverDshMaxDepth}`,
  );
  const nextSubagentKey = `${serverDshDesc}\0${serverDshMaxDepth}`;
  if (nextSubagentKey !== prevSubagentKey) {
    setPrevSubagentKey(nextSubagentKey);
    setDshEditor((prev) => ({
      desc: prev.dirtyDesc ? prev.desc : serverDshDesc,
      maxDepth: prev.dirtyMaxDepth ? prev.maxDepth : serverDshMaxDepth,
      dirtyDesc: prev.dirtyDesc,
      dirtyMaxDepth: prev.dirtyMaxDepth,
    }));
  }
  const dshDesc = dshEditor.desc;
  const dshMaxDepth = dshEditor.maxDepth;

  return (
    <div
      className="flex h-full flex-col justify-between"
      data-testid={`native-engine-detail-${activeNativeEngine.target}`}
    >
      <div className="flex flex-col gap-4 px-[14px] py-4 sm:px-[22px] sm:py-[18px]">
        {/* 段 1：头部与状态（<640px 垂直堆叠防挤压） */}
        <div className="flex min-w-0 flex-col gap-2.5 border-b border-[var(--line)] pb-3.5 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:basis-64">
            <DriverIcon
              driver={activeNativeEngine.driver}
              framed
              size="md"
            />
            <div className="min-w-0 flex-1">
              <h3 className="text-base font-semibold text-[var(--ink-1)] [overflow-wrap:anywhere]">
                {hasMultipleNative
                  ? UNIFIED_NATIVE_CORE_LABEL
                  : activeNativeEngine.name}
              </h3>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <StatusPill tone="neutral">
                  {isDsh ? "DSH 持久化内核" : "标准内置循环"}
                </StatusPill>
                {version ? (
                  <StatusPill className="font-mono" tone="neutral">
                    {version}
                  </StatusPill>
                ) : null}
                <StatusPill dot tone={tone}>
                  {activeNativeEngine.readiness.message}
                </StatusPill>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {hasDshSupport ? (
              <Button
                disabled={isProbingDsh || !canManageDshSubagent}
                onClick={() => void onProbeDsh()}
                size="xs"
                type="button"
                variant="ghost"
              >
                <IconRefresh
                  className={cn("size-3.5", isProbingDsh && "animate-spin")}
                />
                {isProbingDsh ? "探活中…" : "重新检测"}
              </Button>
            ) : null}
            {isNativeDefault ? (
              <StatusPill tone="accent">
                <IconCheck className="size-3" />
                {"全局默认核心"}
              </StatusPill>
            ) : (
              <Button
                disabled={isSavingCore || !activeNativeEngine.readiness.ready}
                onClick={() => {
                  const target: NativeCoreKind =
                    activeNativeEngine.target === "dsh" ? "dsh" : "builtin";
                  onSelectNativeDefault(target, activeNativeEngine.name);
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                {"设为默认核心"}
              </Button>
            )}
          </div>
        </div>

        {/* 段 2：角色与能力双卡 */}
        <div>
          <h4 className="mb-2 text-[13.5px] font-semibold text-[var(--ink-1)]">
            {"角色与能力"}
          </h4>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为 Bot 核心引擎"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {
                      "直接使用你在「设置 → 模型」中配置的模型网关，无需安装外部 CLI，可在各机器人资料页选择驱动主对话。"
                    }
                  </div>
                </div>
                <Switch
                  aria-label="允许 ChisaBot 内置作为 Bot 核心"
                  checked
                  disabled
                />
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                <span>{`当前绑定 ${totalNativeBoundBots} 个机器人`}</span>
                <span className="font-medium text-[var(--accent-ink)]">
                  {isNativeDefault ? "已设为全局默认" : "可按 Bot 单独选用"}
                </span>
              </div>
            </div>

            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为派任务子代理"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {hasDshSupport
                      ? "允许其他核心引擎（如 Codex、Claude Code、Antigravity）通过独立子任务会话委派工作给内置深度助手。"
                      : "当前部署未启用 DSH 子代理能力，仅用作机器人核心引擎。"}
                  </div>
                </div>
                <Switch
                  aria-label={
                    hasDshSupport
                      ? "允许内置深度助手作为派任务子代理"
                      : "当前部署不支持内置派任务子代理"
                  }
                  checked={hasDshSupport ? dshSubagent.enabled : false}
                  disabled={!hasDshSupport || !canManageDshSubagent || isSavingCore}
                  onCheckedChange={(checked) =>
                    void onSaveDshSubagent({ enabled: Boolean(checked) })
                  }
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                {hasDshSupport ? (
                  <>
                    <span>{"专用协作工具"}</span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <span>
                        {dshSubagent.exposeAsTool
                          ? "已开启专用工具"
                          : "仅通过通用子代理调用"}
                      </span>
                      <Switch
                        aria-label="开启内置深度助手专用协作工具"
                        checked={dshSubagent.exposeAsTool}
                        disabled={
                          !dshSubagent.enabled ||
                          !canManageDshSubagent ||
                          isSavingCore
                        }
                        onCheckedChange={(checked) =>
                          void onSaveDshSubagent({
                            exposeAsTool: Boolean(checked),
                          })
                        }
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <span>{"仅作 Bot 核心"}</span>
                    <StatusPill tone="neutral">{"无子代理工具"}</StatusPill>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 段 3：高级运行循环与 DSH 诊断（默认收起，避免向普通用户重复暴露内部循环） */}
        {showAdvancedSection ? (
          <div className="rounded-[14px] border border-[var(--glass-border)] bg-[var(--inset-soft)]">
            <button
              aria-expanded={advancedOpen}
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
              data-testid="native-engine-advanced-runtime-toggle"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              type="button"
            >
              <div className="flex min-w-0 items-center gap-2">
                <IconChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 text-[var(--ink-3)] transition-transform duration-150 ease-out motion-reduce:transition-none",
                    advancedOpen && "rotate-90",
                  )}
                />
                <span className="truncate text-[13px] font-semibold text-[var(--ink-1)]">
                  {`高级：底层运行循环与 DSH 诊断（${isNativeDefault ? `当前：${activeNativeEngine.name}` : `内置默认：${activeNativeEngine.name}`}）`}
                </span>
              </div>
              {hasDshSupport ? (
                <StatusPill
                  className="shrink-0"
                  dot
                  tone={
                    dshHealth.status === "unavailable"
                      ? "danger"
                      : dshHealth.running
                        ? "ok"
                        : "accent"
                  }
                >
                  {dshHealth.status === "unavailable"
                    ? "DSH 不可用"
                    : dshHealth.running
                      ? "DSH 已连接"
                      : "DSH 待命"}
                </StatusPill>
              ) : null}
            </button>

            <SmoothCollapse open={advancedOpen}>
              <div
                className="flex flex-col divide-y divide-[var(--line)] border-t border-[var(--line)]"
                data-testid="native-engine-advanced-runtime-panel"
              >
                {hasMultipleNative ? (
                  <div className="flex flex-col gap-2.5 p-4">
                    <div>
                      <div className="text-[13px] font-semibold text-[var(--ink-1)]">
                        {"原生底层运行循环"}
                      </div>
                      <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                        {
                          "两者共享同一套模型目录与工具，仅底层会话执行方式不同。普通使用保持默认即可。"
                        }
                      </p>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {nativeEngines.map((nativeOpt) => {
                        const selected = defaultCore === nativeOpt.target;
                        const nativeTarget: NativeCoreKind =
                          nativeOpt.target === "dsh" ? "dsh" : "builtin";
                        return (
                          <div
                            className={cn(
                              "flex items-start justify-between gap-2.5 rounded-xl border bg-[var(--stage-bg)] p-3",
                              selected
                                ? "border-[var(--accent)]"
                                : "border-[var(--line)]",
                            )}
                            data-native-loop-target={nativeOpt.target}
                            key={nativeOpt.target}
                          >
                            <div className="flex min-w-0 flex-1 items-start gap-2">
                              <DriverIcon
                                className="mt-0.5"
                                driver={nativeOpt.driver}
                                framed
                                size="xs"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-semibold text-[var(--ink-1)]">
                                  {nativeOpt.name}
                                </div>
                                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-3)]">
                                  {nativeOpt.description}
                                </p>
                              </div>
                            </div>
                            {selected ? (
                              <StatusPill tone="accent">{"当前"}</StatusPill>
                            ) : (
                              <Button
                                disabled={
                                  isSavingCore || !nativeOpt.readiness.ready
                                }
                                onClick={() =>
                                  onSelectNativeDefault(
                                    nativeTarget,
                                    nativeOpt.name,
                                  )
                                }
                                size="xs"
                                type="button"
                                variant="outline"
                              >
                                {"使用"}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {hasDshSupport ? (
                  <>
                    <div className="flex flex-col gap-3 p-4">
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--ink-1)]">
                          {"DSH 运行时健康状态"}
                        </div>
                        <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                          {
                            "采用按需懒启动策略：空闲时不常驻子进程，首次 DSH 对话、子代理调用或手动探活时自动拉起。"
                          }
                        </p>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="rounded-lg bg-[var(--stage-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-2)]">
                          {`Node 运行时：${dshHealth.nodeVersion ?? "未检测"}${dshHealth.nodeSupported ? "（满足 ≥ 24.9.0）" : "（需 ≥ 24.9.0）"}`}
                        </div>
                        <div className="rounded-lg bg-[var(--stage-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-2)]">
                          {dshHealth.running
                            ? `活动会话：${dshHealth.sessions ?? 0} · 运行中：${dshHealth.runningTurns ?? 0}`
                            : `入口就绪：${dshHealth.runtimeEntryFound ? "已定位 runtime/dsh" : "未找到入口"}`}
                        </div>
                      </div>

                      {dshHealth.error ? (
                        <div
                          className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--sem-danger)_32%,transparent)] bg-[var(--sem-danger-soft)] px-3 py-2 text-xs text-[var(--sem-danger)]"
                          role="alert"
                        >
                          <IconAlertCircle className="mt-0.5 size-3.5 shrink-0" />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {dshHealth.error}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-3 p-4">
                      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                        <div>
                          <div className="text-[13px] font-medium text-[var(--ink-1)]">
                            {"DSH 子代理职责说明"}
                          </div>
                          <div className="text-xs text-[var(--ink-3)]">
                            {"当 Codex / Claude / Antigravity 需要委派任务给 DSH 时展示。"}
                          </div>
                        </div>
                        <Input
                          disabled={!canManageDshSubagent || isSavingCore}
                          onChange={(e) => {
                            const value = e.target.value;
                            setDshEditor((prev) => ({
                              ...prev,
                              desc: value,
                              dirtyDesc: true,
                            }));
                          }}
                          placeholder={DEFAULT_DSH_SUBAGENT_DESCRIPTION}
                          value={dshDesc}
                        />
                      </div>

                      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                        <div>
                          <div className="text-[13px] font-medium text-[var(--ink-1)]">
                            {"最大嵌套委派深度"}
                          </div>
                          <div className="text-xs text-[var(--ink-3)]">
                            {"服务端强制校验祖先链，自动防止 dsh → codex → dsh 循环。"}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Select
                            disabled={!canManageDshSubagent || isSavingCore}
                            onValueChange={(v) => {
                              if (!v) return;
                              const nextDepth = Number(v);
                              setDshEditor((prev) => ({
                                ...prev,
                                maxDepth: nextDepth,
                                dirtyMaxDepth: true,
                              }));
                            }}
                            value={String(dshMaxDepth)}
                          >
                            <SelectTrigger className="w-full" size="sm">
                              <SelectValue>{`最多 ${dshMaxDepth} 层`}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {[1, 2, 3, 4].map((depth) => (
                                <SelectItem key={depth} value={String(depth)}>
                                  {`最多 ${depth} 层`}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {canManageDshSubagent ? (
                            <Button
                              disabled={isSavingCore}
                              onClick={() => {
                                const patch: Partial<DshSubagentConfig> = {};
                                if (dshEditor.dirtyDesc) {
                                  patch.description =
                                    dshDesc.trim() ||
                                    DEFAULT_DSH_SUBAGENT_DESCRIPTION;
                                }
                                if (dshEditor.dirtyMaxDepth) {
                                  patch.maxDepth = dshMaxDepth;
                                }
                                if (Object.keys(patch).length === 0) {
                                  toast.info("没有需要保存的修改");
                                  return;
                                }
                                void onSaveDshSubagent(patch).then((saved) => {
                                  if (!saved) return;
                                  setDshEditor((prev) => ({
                                    ...prev,
                                    dirtyDesc:
                                      patch.description !== undefined
                                        ? false
                                        : prev.dirtyDesc,
                                    dirtyMaxDepth:
                                      patch.maxDepth !== undefined
                                        ? false
                                        : prev.dirtyMaxDepth,
                                  }));
                                });
                              }}
                              size="sm"
                              type="button"
                            >
                              {"保存"}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            </SmoothCollapse>
          </div>
        ) : (
          <div className="rounded-[14px] border border-[var(--glass-border)] bg-[var(--inset-soft)] p-4">
            <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
              {"ChisaBot 内置执行循环"}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
              {
                "无需安装任何外部 CLI，直接使用你在「设置 → 模型」中配置的模型网关运行经典工具循环。始终保持在线，可随时在全局默认或单个机器人资料页显式选用。"
              }
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function EnvironmentBoundaryPanel({
  env,
  envState,
  readOnly,
  authorizingDefaultWorkspace,
  onAuthorizeDefaultWorkspace,
}: {
  env: AgentEnvironmentSummary;
  envState: {
    settings: {
      profile: AgentProfile;
      isolation: Isolation;
      network: boolean;
      workspaceRoots: string[];
      memberAccess: boolean;
    };
    effectiveRoots: string[];
    envRoots: string[];
  };
  readOnly: boolean;
  authorizingDefaultWorkspace: boolean;
  onAuthorizeDefaultWorkspace: () => void;
}) {
  const queryClient = useQueryClient();
  const saveEnvironmentSettingsMutation = useMutation(
    saveEnvironmentSettingsMutationOptions(queryClient),
  );
  const [profile, setProfile] = useState<AgentProfile>(
    envState.settings.profile,
  );
  const [isolation, setIsolation] = useState<Isolation>(
    envState.settings.isolation,
  );
  const [network, setNetwork] = useState<boolean>(envState.settings.network);
  const [memberAccess, setMemberAccess] = useState<boolean>(
    envState.settings.memberAccess,
  );
  const [rootsText, setRootsText] = useState<string>(
    (envState.settings.workspaceRoots.length
      ? envState.settings.workspaceRoots
      : envState.effectiveRoots
    ).join("\n"),
  );
  const [prevRootsKey, setPrevRootsKey] = useState(
    envState.effectiveRoots.join("\n"),
  );
  const currentRootsKey = envState.effectiveRoots.join("\n");
  if (currentRootsKey !== prevRootsKey) {
    setPrevRootsKey(currentRootsKey);
    setRootsText(
      (envState.settings.workspaceRoots.length
        ? envState.settings.workspaceRoots
        : envState.effectiveRoots
      ).join("\n"),
    );
  }
  const saving = saveEnvironmentSettingsMutation.isPending;

  const handleSave = async () => {
    try {
      const workspaceRoots = rootsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await saveEnvironmentSettingsMutation.mutateAsync({
        envId: env.id,
        patch: {
          profile,
          isolation,
          network,
          workspaceRoots,
          ...(env.kind === "server" ? { memberAccess } : {}),
        },
      });
      toast.success("已保存当前运行环境的工作区与隔离设置");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存环境设置失败");
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-4 shadow-[var(--glass-shadow-sm)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-[1_1_14rem]">
          <div className="break-words text-sm font-semibold text-[var(--ink-1)] [overflow-wrap:anywhere]">
            {`「${env.name}」受控工作区与默认沙盒边界`}
          </div>
          <div className="text-xs text-[var(--ink-3)]">
            {env.kind === "server"
              ? "服务器本机运行外部核心与子代理时仅允许访问下列受控工作目录（也可通过环境变量 CHISABOT_SERVER_AGENT_ROOTS 预设）。"
              : "外部核心与子代理在该电脑上运行时遵循以下权限档位、隔离方式与允许访问的根目录。"}
          </div>
        </div>
        {!readOnly ? (
          <div className="flex flex-wrap items-center gap-2">
            {env.kind === "device" && envState.effectiveRoots.length === 0 ? (
              <Button
                disabled={authorizingDefaultWorkspace}
                onClick={onAuthorizeDefaultWorkspace}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconFolderPlus className="size-3.5" />
                {authorizingDefaultWorkspace
                  ? "授权中…"
                  : "一键授权默认工作区"}
              </Button>
            ) : null}
            <Button
              disabled={saving}
              onClick={() => void handleSave()}
              size="sm"
              type="button"
            >
              {saving ? "保存中…" : "保存环境边界"}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="flex flex-col gap-1">
          <div className="text-xs font-medium text-[var(--ink-3)]">
            {"权限档位"}
          </div>
          <Select
            disabled={readOnly}
            onValueChange={(v) => v && setProfile(v as AgentProfile)}
            value={profile}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {PROFILE_INFO[profile]?.label ?? profile}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {AGENT_PROFILES.map((p) => (
                <SelectItem key={p} value={p}>
                  {`${PROFILE_INFO[p].label} — ${PROFILE_INFO[p].description}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1">
          <div className="text-xs font-medium text-[var(--ink-3)]">
            {"默认隔离方式"}
          </div>
          <Select
            disabled={readOnly}
            onValueChange={(v) => v && setIsolation(v as Isolation)}
            value={isolation}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {ISOLATION_INFO[isolation]?.label ?? isolation}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {ISOLATIONS.map((iso) => (
                <SelectItem key={iso} value={iso}>
                  {`${ISOLATION_INFO[iso].label} — ${ISOLATION_INFO[iso].description}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2">
          <div>
            <div className="text-xs font-medium text-[var(--ink-1)]">
              {"允许子代理联网"}
            </div>
            <div className="text-[11px] text-[var(--ink-3)]">
              {"外部 CLI 调用云端模型通常需要联网"}
            </div>
          </div>
          <Switch
            checked={network}
            disabled={readOnly}
            onCheckedChange={(v) => setNetwork(Boolean(v))}
          />
        </div>
      </div>

      {env.kind === "server" ? (
        <div className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2">
          <div>
            <div className="text-xs font-medium text-[var(--ink-1)]">
              {"允许普通用户使用服务器本机智能体"}
            </div>
            <div className="text-[11px] text-[var(--ink-3)]">
              {
                "默认关闭：普通用户看不到此运行环境，授权与执行都会被拒；管理员始终可用"
              }
            </div>
          </div>
          <Switch
            checked={memberAccess}
            disabled={readOnly}
            onCheckedChange={(v) => setMemberAccess(Boolean(v))}
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <div className="text-xs font-medium text-[var(--ink-3)]">
          {"允许智能体访问的工作目录（每行一个绝对路径）"}
        </div>
        <Textarea
          className="min-h-[72px] font-mono text-xs"
          disabled={readOnly}
          onChange={(e) => setRootsText(e.target.value)}
          placeholder={
            env.platform === "win32"
              ? "例如：C:\\Projects\\MyApp"
              : "例如：/srv/workspaces/my-app"
          }
          value={rootsText}
        />
      </div>
    </div>
  );
}

export function InstanceDetailPane({
  instance,
  readOnly,
  onClone,
  onUpdated,
  onDeleted,
  coreCatalogItem,
  isDefaultCore = false,
  settingDefaultCore = false,
  onSetDefaultCore,
  authorizingWorkspace = false,
  onAuthorizeDefaultWorkspace,
  onOpenWorkspaceBoundary,
  onlineDeviceEnvironments = [],
  onRebindEnvironment,
}: {
  instance: AgentInstanceView;
  readOnly: boolean;
  onClone: () => void;
  onUpdated: () => void;
  onDeleted: () => void;
  coreCatalogItem?: UnifiedEngineCatalogItem;
  isDefaultCore?: boolean;
  settingDefaultCore?: boolean;
  onSetDefaultCore?: () => void;
  authorizingWorkspace?: boolean;
  onAuthorizeDefaultWorkspace?: () => void;
  onOpenWorkspaceBoundary?: () => void;
  onlineDeviceEnvironments?: readonly AgentEnvironmentSummary[];
  onRebindEnvironment?: (
    targetEnvId: string,
    targetEnvName: string,
  ) => Promise<void>;
}) {
  const spec = AGENT_DRIVER_SPECS[instance.driver];
  const fields = spec.fields;
  const statusInfo = describeInstanceStatus(instance);
  const version = formatVersionTag(instance.probe?.version);

  const [editor, setEditor] = useState<{
    draft: InstanceDraft;
    dirtyKeys: ReadonlySet<InstanceDraftScalarKey>;
    deletedEnvNames: ReadonlySet<string>;
  }>(() => ({
    draft: buildDraftFromInstance(instance),
    dirtyKeys: new Set(),
    deletedEnvNames: new Set(),
  }));
  const { draft } = editor;
  const setDraft = (updater: (prev: InstanceDraft) => InstanceDraft) => {
    setEditor((prevState) => {
      const nextDraft = updater(prevState.draft);
      let nextDirty: Set<InstanceDraftScalarKey> | null = null;
      for (const key of INSTANCE_DRAFT_SCALAR_KEYS) {
        if (
          !Object.is(prevState.draft[key], nextDraft[key]) &&
          !prevState.dirtyKeys.has(key)
        ) {
          if (!nextDirty) nextDirty = new Set(prevState.dirtyKeys);
          nextDirty.add(key);
        }
      }
      return {
        draft: nextDraft,
        dirtyKeys: nextDirty ?? prevState.dirtyKeys,
        deletedEnvNames: prevState.deletedEnvNames,
      };
    });
  };
  const removeEnvRow = (idx: number) => {
    setEditor((prevState) => {
      const removed = prevState.draft.envRows[idx];
      let nextDeleted = prevState.deletedEnvNames;
      if (removed?.originName && !prevState.deletedEnvNames.has(removed.originName)) {
        const copy = new Set(prevState.deletedEnvNames);
        copy.add(removed.originName);
        nextDeleted = copy;
      }
      return {
        draft: {
          ...prevState.draft,
          envRows: prevState.draft.envRows.filter((_, i) => i !== idx),
        },
        dirtyKeys: prevState.dirtyKeys,
        deletedEnvNames: nextDeleted,
      };
    });
  };
  const [roleFlags, setRoleFlags] = useState<{
    allowAsCore: boolean;
    allowAsSubagent: boolean;
  }>(() => ({
    allowAsCore: instanceAllowsCore(instance),
    allowAsSubagent: instanceAllowsSubagent(instance),
  }));
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [togglingRole, setTogglingRole] = useState<"core" | "subagent" | null>(
    null,
  );
  const [rebinding, setRebinding] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [prevInstance, setPrevInstance] = useState(instance);
  const [prevRoleSnapshot, setPrevRoleSnapshot] = useState({
    allowAsCore: instanceAllowsCore(instance),
    allowAsSubagent: instanceAllowsSubagent(instance),
  });
  if (instance !== prevInstance) {
    setPrevInstance(instance);
    const nextServerDraft = buildDraftFromInstance(instance);
    if (instance.id !== prevInstance.id) {
      setEditor({
        draft: nextServerDraft,
        dirtyKeys: new Set(),
        deletedEnvNames: new Set(),
      });
      setRevealedIds({});
      const nextRoles = {
        allowAsCore: instanceAllowsCore(instance),
        allowAsSubagent: instanceAllowsSubagent(instance),
      };
      setRoleFlags(nextRoles);
      setPrevRoleSnapshot(nextRoles);
    } else {
      // 同实例刷新：标量字段与环境变量均按条目保留脏编辑、合并服务端最新快照，防跨标签页覆盖。
      setEditor((prevState) => ({
        draft: mergeInstanceDraft(
          prevState.draft,
          nextServerDraft,
          prevState.dirtyKeys,
          prevState.deletedEnvNames,
        ),
        dirtyKeys: prevState.dirtyKeys,
        deletedEnvNames: prevState.deletedEnvNames,
      }));
      const serverAllowAsCore = instanceAllowsCore(instance);
      const serverAllowAsSubagent = instanceAllowsSubagent(instance);
      if (
        togglingRole === null &&
        (serverAllowAsCore !== prevRoleSnapshot.allowAsCore ||
          serverAllowAsSubagent !== prevRoleSnapshot.allowAsSubagent)
      ) {
        const nextRoles = {
          allowAsCore: serverAllowAsCore,
          allowAsSubagent: serverAllowAsSubagent,
        };
        setPrevRoleSnapshot(nextRoles);
        setRoleFlags(nextRoles);
      }
    }
  }

  const previewToolName = agentToolName(draft.slug || instance.slug);
  const workspaceRequired =
    coreCatalogItem?.readiness.code === "core_workspace_required" ||
    coreCatalogItem?.readiness.action === "configure_workspace";
  const showOfflineServerMigration =
    !readOnly &&
    instance.environmentId === SERVER_ENVIRONMENT_ID &&
    !instance.environmentOnline &&
    onlineDeviceEnvironments.length > 0 &&
    Boolean(onRebindEnvironment);
  const boundBotCount =
    coreCatalogItem?.boundBotCount ?? instance.boundBotCount ?? 0;
  const canSetAsDefaultCore =
    Boolean(onSetDefaultCore) &&
    !isDefaultCore &&
    roleFlags.allowAsCore &&
    instance.enabled &&
    (coreCatalogItem ? coreCatalogItem.readiness.ready : statusInfo.tone === "ok");

  const handleToggleRole = async (
    role: "core" | "subagent",
    nextValue: boolean,
  ) => {
    if (readOnly || togglingRole || saving) return;
    setTogglingRole(role);
    setRoleFlags((prev) => ({
      ...prev,
      ...(role === "core"
        ? { allowAsCore: nextValue }
        : { allowAsSubagent: nextValue }),
    }));
    try {
      const updated = await updateAgentInstance(
        instance.id,
        role === "core"
          ? { allowAsCore: nextValue }
          : { allowAsSubagent: nextValue },
      );
      const nextRoles = {
        allowAsCore: instanceAllowsCore(updated),
        allowAsSubagent: instanceAllowsSubagent(updated),
      };
      setRoleFlags(nextRoles);
      setPrevRoleSnapshot(nextRoles);
      toast.success(
        role === "core"
          ? nextValue
            ? `已允许「${instance.name}」作为 Bot 核心引擎`
            : `已关闭「${instance.name}」的 Bot 核心能力`
          : nextValue
            ? `已允许「${instance.name}」作为派任务子代理`
            : `已关闭「${instance.name}」的子代理派发能力`,
      );
      onUpdated();
    } catch (error) {
      setRoleFlags((prev) => ({
        ...prev,
        ...(role === "core"
          ? { allowAsCore: !nextValue }
          : { allowAsSubagent: !nextValue }),
      }));
      toast.error(error instanceof Error ? error.message : "更新角色能力失败");
    } finally {
      setTogglingRole(null);
    }
  };

  const handleReset = () => {
    if (saving || probing) return;
    setEditor({
      draft: buildDraftFromInstance(instance),
      dirtyKeys: new Set(),
      deletedEnvNames: new Set(),
    });
    setRevealedIds({});
    toast.info("已还原未保存的修改");
  };

  const handleProbe = async () => {
    if (probing || saving) return;
    setProbing(true);
    try {
      const updated = await probeAgentInstance(instance.id);
      const nextStatus = describeInstanceStatus(updated);
      if (nextStatus.tone === "warn") {
        toast.error(`${updated.name}：${nextStatus.text}`);
      } else {
        toast.success(`${updated.name}：${nextStatus.text}`);
      }
      onUpdated();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "探活失败");
    } finally {
      setProbing(false);
    }
  };

  const handleDelete = async () => {
    const ok = await confirmDialog({
      title: `删除「${instance.name}」？`,
      description:
        "删除后，机器人将无法再调用这个提供方实例；正在运行的任务不会立即中断。",
      confirmLabel: "删除实例",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteAgentInstance(instance.id);
      toast.success(`已删除「${instance.name}」`);
      onDeleted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  };

  const handleSave = async () => {
    if (saving || probing) return;
    if (!draft.name.trim()) {
      toast.error("请填写显示名称");
      return;
    }
    setSaving(true);
    try {
      const dirty = editor.dirtyKeys;
      const configPatch: AgentDriverConfig = {};
      if (dirty.has("commandPath")) {
        configPatch.commandPath = draft.commandPath.trim() || null;
      }
      if (dirty.has("homePath")) {
        configPatch.homePath = draft.homePath.trim() || null;
      }
      if (dirty.has("shadowHomePath")) {
        configPatch.shadowHomePath = draft.shadowHomePath.trim() || null;
      }
      if (dirty.has("extraArgsText")) {
        configPatch.extraArgs = parseArgsText(draft.extraArgsText);
      }
      if (dirty.has("model")) {
        configPatch.model = draft.model.trim() || null;
      }
      if (instance.driver === "codex" && dirty.has("baseUrl")) {
        configPatch.baseUrl = draft.baseUrl.trim() || null;
      }
      if (instance.driver === "antigravity") {
        if (dirty.has("fixProxy")) configPatch.fixProxy = draft.fixProxy;
        if (dirty.has("protocolMode")) {
          configPatch.protocolMode = draft.protocolMode;
        }
      }
      if (instance.driver === "acp") {
        if (dirty.has("acpSource")) configPatch.acpSource = draft.acpSource;
        if (dirty.has("acpAgentId")) {
          configPatch.acpAgentId = draft.acpAgentId.trim() || null;
        }
        if (dirty.has("acpLauncher")) {
          configPatch.acpLauncher = draft.acpLauncher;
        }
        if (dirty.has("acpPackage")) {
          configPatch.acpPackage = draft.acpPackage.trim() || null;
        }
      }
      if (instance.driver === "custom") {
        if (dirty.has("stdinPrompt")) {
          configPatch.stdinPrompt = draft.stdinPrompt;
        }
        if (dirty.has("outputFormat")) {
          configPatch.outputFormat = draft.outputFormat;
        }
      }
      if (dirty.has("defaultIsolation")) {
        configPatch.defaultIsolation =
          draft.defaultIsolation === "inherit" ? null : draft.defaultIsolation;
      }
      if (dirty.has("maxProfile")) {
        configPatch.maxProfile =
          draft.maxProfile === "inherit" ? null : draft.maxProfile;
      }
      if (dirty.has("requireStartApproval")) {
        configPatch.requireStartApproval = draft.requireStartApproval;
      }

      const hasEnvChanges =
        draft.envRows.some((row) => row.dirty) ||
        editor.deletedEnvNames.size > 0;
      const envVars: AgentEnvVarInput[] | undefined = hasEnvChanges
        ? draft.envRows
            .filter((row) => row.name.trim().length > 0)
            .map((row) => {
              const cleanName = row.name.trim();
              if (
                row.sensitive &&
                row.hasExistingSecret &&
                !row.dirtySecret &&
                row.originName === cleanName
              ) {
                return {
                  name: cleanName,
                  sensitive: true,
                  keepExisting: true,
                };
              }
              return {
                name: cleanName,
                value: row.value,
                sensitive: row.sensitive,
              };
            })
        : undefined;

      // 仅提交本次实际修改的表单字段；即时角色开关（allowAsCore/allowAsSubagent）由 handleToggleRole 独立持久化。
      const patch: UpdateAgentInstancePatch = {
        ...(dirty.has("name") ? { name: draft.name.trim() } : {}),
        ...(dirty.has("slug")
          ? { slug: normalizeInstanceSlug(draft.slug || draft.name) }
          : {}),
        ...(dirty.has("description")
          ? { description: draft.description.trim() }
          : {}),
        ...(dirty.has("exposeAsTool")
          ? { exposeAsTool: draft.exposeAsTool }
          : {}),
        ...(Object.keys(configPatch).length > 0 ? { config: configPatch } : {}),
        ...(envVars !== undefined ? { envVars } : {}),
      };

      const saved = await updateAgentInstance(instance.id, patch);

      // PUT 确认后立即按脱敏返回重建草稿并清除所有敏感明文与显示状态，不依赖后续重读。
      setEditor({
        draft: buildDraftFromInstance(saved),
        dirtyKeys: new Set(),
        deletedEnvNames: new Set(),
      });
      setRevealedIds({});
      const savedRoles = {
        allowAsCore: instanceAllowsCore(saved),
        allowAsSubagent: instanceAllowsSubagent(saved),
      };
      setRoleFlags(savedRoles);
      setPrevRoleSnapshot(savedRoles);

      if (instance.environmentOnline) {
        setProbing(true);
        try {
          const probed = await probeAgentInstance(instance.id);
          const nextStatus = describeInstanceStatus(probed);
          if (nextStatus.tone === "warn") {
            toast.error(`提供方配置已保存 · ${nextStatus.text}`);
          } else {
            toast.success(`提供方配置已保存 · ${nextStatus.text}`);
          }
        } catch {
          toast.info("提供方配置已保存（自动检测未完成，可稍后点击重新检测）");
        } finally {
          setProbing(false);
        }
      } else {
        toast.success("提供方配置已保存");
      }
      onUpdated();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full flex-col justify-between">
      <div className="flex flex-col divide-y divide-[var(--line)] px-[14px] py-4 sm:px-[22px] sm:py-[18px]">
        {/* 段 1：头部与状态（<640px 强制垂直堆叠，零竖条挤压） */}
        <div className="flex min-w-0 flex-col gap-2.5 pb-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-3">
          <div className="flex min-w-0 w-full flex-1 items-start gap-2.5 sm:w-auto sm:basis-64">
            <DriverIcon
              driver={instance.driver}
              framed
              size="md"
              slug={instance.slug}
            />
            <div className="min-w-0 flex-1">
              <h3 className="text-base font-semibold text-[var(--ink-1)] [overflow-wrap:anywhere]">
                {instance.name}
              </h3>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <StatusPill tone="neutral">{spec.badge}</StatusPill>
                {version ? (
                  <StatusPill className="font-mono" tone="neutral">
                    {version}
                  </StatusPill>
                ) : null}
                {instance.isDefaultSeed ? (
                  <StatusPill tone="neutral">{"来自本机检测"}</StatusPill>
                ) : null}
                <StatusPill
                  dot
                  tone={
                    statusInfo.tone === "warn"
                      ? "warn"
                      : statusInfo.tone === "ok"
                        ? "ok"
                        : "neutral"
                  }
                >
                  {statusInfo.text}
                </StatusPill>
              </div>
              {instance.probe?.resolvedPath || instance.probe?.models?.length ? (
                <div className="mt-2 flex flex-col gap-1">
                  {instance.probe?.resolvedPath ? (
                    <div className="w-full min-w-0 rounded-[7px] bg-[var(--inset-soft)] px-2 py-1 font-mono text-[11px] text-[var(--ink-3)] [overflow-wrap:anywhere]">
                      {instance.probe.resolvedPath}
                    </div>
                  ) : null}
                  {instance.probe?.models?.length ? (
                    <div className="w-full min-w-0 rounded-[7px] bg-[var(--inset-soft)] px-2 py-1 font-mono text-[11px] text-[var(--ink-3)] [overflow-wrap:anywhere]">
                      {`网关模型：${instance.probe.models.join("、")}`}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              disabled={!instance.environmentOnline || probing || saving}
              onClick={() => void handleProbe()}
              size="xs"
              title="立即检测该提供方版本与认证状态"
              type="button"
              variant="ghost"
            >
              <IconRefresh
                className={cn("size-3.5", probing && "animate-spin")}
              />
              {probing ? "检测中" : "重新检测"}
            </Button>
            {isDefaultCore ? (
              <StatusPill tone="accent">
                <IconCheck className="size-3" />
                {"全局默认核心"}
              </StatusPill>
            ) : onSetDefaultCore ? (
              <Button
                disabled={!canSetAsDefaultCore || settingDefaultCore}
                onClick={onSetDefaultCore}
                size="xs"
                title={
                  roleFlags.allowAsCore
                    ? "将此提供方设为默认 Bot 核心引擎"
                    : "请先开启下方「作为 Bot 核心引擎」开关"
                }
                type="button"
                variant="outline"
              >
                {settingDefaultCore ? (
                  <IconLoader2 className="size-3 animate-spin" />
                ) : null}
                {"设为默认核心"}
              </Button>
            ) : null}
            {!readOnly ? (
              <Button
                aria-label="重置未保存修改"
                disabled={saving || probing}
                onClick={handleReset}
                size="xs"
                title="还原未保存的修改"
                type="button"
                variant="ghost"
              >
                <IconRotateClockwise className="size-3.5" />
              </Button>
            ) : null}
            {!readOnly ? (
              <Button
                aria-label="删除此提供方实例"
                className="text-[var(--sem-danger)] hover:text-[var(--sem-danger)]"
                onClick={() => void handleDelete()}
                size="xs"
                title="删除此提供方实例"
                type="button"
                variant="ghost"
              >
                <IconTrash className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </div>

        {/* 段 1b：工作区未授权引导条（core_workspace_required） */}
        {workspaceRequired ? (
          <div className="py-3.5">
            <div
              className="flex flex-col gap-2.5 rounded-[13px] border border-[color-mix(in_srgb,var(--sem-warn)_34%,transparent)] bg-[var(--sem-warn-soft)] px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
              data-testid="workspace-required-callout"
              role="alert"
            >
              <div className="min-w-0 flex-1 sm:basis-60">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-[var(--sem-warn)]">
                  <IconAlertCircle className="size-4 shrink-0" />
                  <span>{"需要先授权工作区目录"}</span>
                  <StatusPill className="font-mono" tone="warn">
                    {"core_workspace_required"}
                  </StatusPill>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--ink-2)]">
                  {`环境「${instance.environmentName}」当前未配置允许访问的受控工作区。出于最小权限边界，外部引擎不会自动读写桌面/文档目录；可一键创建并授权默认沙箱目录，或手动选择文件夹。`}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {onAuthorizeDefaultWorkspace ? (
                  <Button
                    disabled={readOnly || authorizingWorkspace}
                    onClick={onAuthorizeDefaultWorkspace}
                    size="sm"
                    type="button"
                  >
                    {authorizingWorkspace ? (
                      <IconLoader2 className="size-3.5 animate-spin" />
                    ) : (
                      <IconFolderPlus className="size-3.5" />
                    )}
                    {authorizingWorkspace ? "授权中…" : "一键授权默认工作区"}
                  </Button>
                ) : null}
                {onOpenWorkspaceBoundary ? (
                  <Button
                    disabled={readOnly}
                    onClick={onOpenWorkspaceBoundary}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {"手动选目录"}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {/* 段 1c：离线「服务器本机」实例迁移到本机电脑引导 */}
        {showOfflineServerMigration ? (
          <div className="py-3.5">
            <div
              className="flex flex-col gap-2.5 rounded-[13px] border border-[color-mix(in_srgb,var(--accent)_30%,transparent)] bg-[var(--accent-soft)] px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
              data-testid="rebind-environment-callout"
              role="status"
            >
              <div className="min-w-0 flex-1 sm:basis-56">
                <div className="text-[13px] font-semibold text-[var(--ink-1)]">
                  {"该实例绑定在已离线的「服务器本机」环境"}
                </div>
                <p className="mt-0.5 text-xs text-[var(--ink-2)]">
                  {
                    "在桌面本地模式下，建议将其迁移到已在线的本机电脑节点继续使用（原有配置与环境变量保留，工作区边界按目标设备重新校验）。"
                  }
                </p>
              </div>
              <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
                {onlineDeviceEnvironments.slice(0, 2).map((targetEnv) => (
                  <Button
                    className="max-w-full"
                    disabled={rebinding}
                    key={targetEnv.id}
                    onClick={async () => {
                      if (!onRebindEnvironment || rebinding) return;
                      setRebinding(true);
                      try {
                        await onRebindEnvironment(targetEnv.id, targetEnv.name);
                      } finally {
                        setRebinding(false);
                      }
                    }}
                    size="sm"
                    type="button"
                  >
                    <IconArrowRight className="size-3.5 shrink-0" />
                    <span className="truncate">
                      {rebinding ? "迁移中…" : `迁移到「${targetEnv.name}」`}
                    </span>
                  </Button>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        {/* 段 2：角色与能力双开关卡（作为 Bot 核心 / 作为派任务子代理） */}
        <div className="flex flex-col gap-2.5 py-4">
          <h4 className="text-[13.5px] font-semibold text-[var(--ink-1)]">
            {"角色与能力"}
          </h4>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为 Bot 核心引擎"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {
                      "允许任意机器人在资料页中选择此提供方驱动主对话回合。"
                    }
                  </div>
                </div>
                <Switch
                  aria-label="允许作为 Bot 核心引擎"
                  checked={roleFlags.allowAsCore}
                  disabled={readOnly || togglingRole !== null}
                  onCheckedChange={(checked) =>
                    void handleToggleRole("core", Boolean(checked))
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                <span>{`当前绑定 ${boundBotCount} 个机器人`}</span>
                <span className="font-medium text-[var(--accent-ink)]">
                  {isDefaultCore
                    ? "已设为全局默认"
                    : roleFlags.allowAsCore
                      ? "可按 Bot 单独选用"
                      : "未开放为核心"}
                </span>
              </div>
            </div>

            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为派任务子代理"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {
                      "允许主机器人将该引擎作为工具调用，后台并行或同步返回结果。"
                    }
                  </div>
                </div>
                <Switch
                  aria-label="允许作为派任务子代理"
                  checked={roleFlags.allowAsSubagent}
                  disabled={readOnly || togglingRole !== null}
                  onCheckedChange={(checked) =>
                    void handleToggleRole("subagent", Boolean(checked))
                  }
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {"具名工具 "}
                  <code className="rounded bg-[var(--inset-soft)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-1)] [overflow-wrap:anywhere]">
                    {previewToolName}
                  </code>
                </span>
                <StatusPill tone={draft.exposeAsTool ? "ok" : "neutral"}>
                  {draft.exposeAsTool ? "已暴露具名工具" : "仅 subagent_run"}
                </StatusPill>
              </div>
            </div>
          </div>
        </div>

        {/* 段 3：Antigravity 托管运行时与独立账号登录 */}
        {instance.driver === "antigravity" ? (
          <div className="py-4">
            <AntigravityManagedCard
              instance={instance}
              onUpdated={onUpdated}
              readOnly={readOnly}
            />
          </div>
        ) : null}

        {/* 显示名称 + 快速新增同驱动账号实例 */}
        <div className="grid grid-cols-1 items-center gap-3 py-4 sm:grid-cols-[1fr_260px]">
          <div>
            <div className="text-sm font-medium text-[var(--ink-1)]">
              {"显示名称"}
            </div>
            <div className="text-xs text-[var(--ink-3)]">
              {
                "在核心选择器、聊天 @ 菜单和子代理卡片中展示的名称。点右侧 + 可新增同提供方的第二个账号实例。"
              }
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!readOnly && isCreatableProviderDriver(instance.driver) ? (
              <Button
                aria-label="新增同类型提供方实例"
                className="size-8 shrink-0 p-0"
                onClick={onClone}
                size="sm"
                title="新增一个同提供方的独立账号实例"
                type="button"
                variant="ghost"
              >
                <IconPlus className="size-4" />
              </Button>
            ) : null}
            <Input
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, name: e.target.value }))
              }
              placeholder={spec.label}
              value={draft.name}
            />
          </div>
        </div>

        {/* 子代理标识与擅长说明 */}
        <div className="flex flex-col gap-3 py-4">
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"实例标识与工具挂载"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {"机器人将其作为工具调用时的名称："}
                <code className="ml-1 rounded bg-[var(--inset-soft)] px-1 py-0.5 font-mono text-[11px] text-[var(--ink-1)]">
                  {previewToolName}
                </code>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, slug: e.target.value }))
                }
                placeholder="codex-personal"
                value={draft.slug}
              />
              <Switch
                aria-label="暴露为独立机器人工具"
                checked={draft.exposeAsTool}
                disabled={readOnly}
                onCheckedChange={(v) =>
                  setDraft((prev) => ({ ...prev, exposeAsTool: Boolean(v) }))
                }
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-medium text-[var(--ink-3)]">
              {"职责与擅长场景（供主机器人选型参考）"}
            </div>
            <Input
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, description: e.target.value }))
              }
              placeholder={spec.description}
              value={draft.description}
            />
          </div>
        </div>

        {/* 运行时区块 */}
        <div className="flex flex-col gap-4 py-5">
          <h4 className="text-[13.5px] font-semibold text-[var(--ink-1)]">
            {"运行时"}
          </h4>

          {fields.supportsCommandPath ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"可执行文件路径"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {fields.commandHint ??
                    `该实例使用的 ${spec.label} 可执行文件路径或命令名。`}
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, commandPath: e.target.value }))
                }
                placeholder={
                  fields.commandPlaceholder ?? fields.defaultCommand ?? ""
                }
                value={draft.commandPath}
              />
            </div>
          ) : null}

          {fields.supportsHomePath ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {`${fields.homeEnvName ?? "HOME"} 路径`}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {fields.homeHint ?? `自定义 ${spec.label} 主配置与状态目录。`}
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, homePath: e.target.value }))
                }
                placeholder={
                  fields.homePlaceholder ?? fields.defaultHomePath ?? ""
                }
                value={draft.homePath}
              />
            </div>
          ) : null}

          {fields.supportsShadowHome ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"影子 home 路径"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {`按账号隔离的 ${spec.label} home，独立保存认证凭据（如 auth.json），同时通过链接共享主目录的会话与技能状态。`}
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    shadowHomePath: e.target.value,
                  }))
                }
                placeholder={fields.defaultShadowHint ?? ""}
                value={draft.shadowHomePath}
              />
            </div>
          ) : null}

          {instance.driver === "acp" ? (
            <>
              <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                <div>
                  <div className="text-sm font-medium text-[var(--ink-1)]">
                    {"启动方式"}
                  </div>
                  <div className="text-xs text-[var(--ink-3)]">
                    {"通过包管理工具或本地已安装命令启动兼容扩展智能体服务。"}
                  </div>
                </div>
                <Select
                  disabled={readOnly}
                  onValueChange={(v) =>
                    v &&
                    setDraft((prev) => ({
                      ...prev,
                      acpLauncher: v as InstanceDraft["acpLauncher"],
                    }))
                  }
                  value={draft.acpLauncher}
                >
                  <SelectTrigger className="w-full" size="sm">
                    <SelectValue>{draft.acpLauncher}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="npx">
                      {"npx（Node 包自动拉取）"}
                    </SelectItem>
                    <SelectItem value="uvx">
                      {"uvx（Python 包自动拉取）"}
                    </SelectItem>
                    <SelectItem value="binary">
                      {"binary（本地已安装命令）"}
                    </SelectItem>
                    <SelectItem value="custom">
                      {"custom（自定义命令）"}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {draft.acpLauncher === "npx" || draft.acpLauncher === "uvx" ? (
                <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                  <div>
                    <div className="text-sm font-medium text-[var(--ink-1)]">
                      {"扩展包名称"}
                    </div>
                    <div className="text-xs text-[var(--ink-3)]">
                      {
                        "例如 @tencent-ai/codebuddy-code 或 @zed-industries/claude-code-acp。"
                      }
                    </div>
                  </div>
                  <Input
                    className="font-mono text-xs"
                    disabled={readOnly}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        acpPackage: e.target.value,
                      }))
                    }
                    placeholder="@tencent-ai/codebuddy-code"
                    value={draft.acpPackage}
                  />
                </div>
              ) : null}
            </>
          ) : null}

          {instance.driver === "antigravity" ? (
            <>
              <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                <div>
                  <div className="text-sm font-medium text-[var(--ink-1)]">
                    {"连接方式"}
                  </div>
                  <div className="text-xs text-[var(--ink-3)]">
                    {
                      "自动模式优先使用原生协议连接，不可用时自动切换为命令行模式；也可按需固定连接方式。"
                    }
                  </div>
                </div>
                <Select
                  disabled={readOnly}
                  onValueChange={(v) =>
                    v &&
                    setDraft((prev) => ({
                      ...prev,
                      protocolMode: v as InstanceDraft["protocolMode"],
                    }))
                  }
                  value={draft.protocolMode}
                >
                  <SelectTrigger
                    aria-label="Antigravity 连接方式"
                    className="w-full"
                    size="sm"
                  >
                    <SelectValue>
                      {ANTIGRAVITY_PROTOCOL_LABELS[draft.protocolMode]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">
                      {"自动（优先原生连接，失败切换命令行）"}
                    </SelectItem>
                    <SelectItem value="acp">
                      {"仅原生协议连接"}
                    </SelectItem>
                    <SelectItem value="cli">
                      {"仅命令行模式"}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                <div>
                  <div className="text-sm font-medium text-[var(--ink-1)]">
                    {"自动修正 Windows 代理前缀"}
                  </div>
                  <div className="text-xs text-[var(--ink-3)]">
                    {
                      "自动为缺少协议头的 HTTP_PROXY 补齐 http:// 并清理冲突变量。"
                    }
                  </div>
                </div>
                <div className="flex justify-end">
                  <Switch
                    checked={draft.fixProxy}
                    disabled={readOnly}
                    onCheckedChange={(v) =>
                      setDraft((prev) => ({ ...prev, fixProxy: Boolean(v) }))
                    }
                  />
                </div>
              </div>
            </>
          ) : null}

          {fields.supportsCustomIO ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"通过标准输入（stdin）传入任务"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {
                    "关闭时可在启动参数中使用 {{prompt}}、{{workdir}}、{{model}} 占位符。"
                  }
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Select
                  disabled={readOnly}
                  onValueChange={(v) =>
                    v &&
                    setDraft((prev) => ({
                      ...prev,
                      outputFormat: v as "text" | "jsonl",
                    }))
                  }
                  value={draft.outputFormat}
                >
                  <SelectTrigger size="sm">
                    <SelectValue>
                      {draft.outputFormat === "jsonl" ? "JSONL 流" : "纯文本"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="text">{"纯文本输出"}</SelectItem>
                    <SelectItem value="jsonl">{"JSONL 事件流"}</SelectItem>
                  </SelectContent>
                </Select>
                <Switch
                  checked={draft.stdinPrompt}
                  disabled={readOnly}
                  onCheckedChange={(v) =>
                    setDraft((prev) => ({ ...prev, stdinPrompt: Boolean(v) }))
                  }
                />
              </div>
            </div>
          ) : null}

          {fields.supportsExtraArgs ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"启动参数"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {`会话启动时传给 ${spec.label} 的额外命令行参数。`}
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    extraArgsText: e.target.value,
                  }))
                }
                placeholder="例如：--full-auto"
                value={draft.extraArgsText}
              />
            </div>
          ) : null}

          {fields.supportsModel ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"默认模型覆盖"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {"留空则使用该智能体自身的默认模型配置。"}
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, model: e.target.value }))
                }
                placeholder="留空跟随默认"
                value={draft.model}
              />
            </div>
          ) : null}

          {instance.driver === "codex" ? (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"接口地址"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {
                    "OpenAI 兼容 Responses API 的接口地址（通常以 /v1 结尾）。留空则使用 OpenAI 官方服务。"
                  }
                </div>
              </div>
              <Input
                className="font-mono text-xs"
                disabled={readOnly}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, baseUrl: e.target.value }))
                }
                placeholder="https://example.com/v1"
                value={draft.baseUrl}
              />
            </div>
          ) : null}

          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"工作区隔离覆盖"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {
                  "可单独指定该实例在 Git worktree 或临时副本中运行，改动完成后在聊天卡片一键应用。"
                }
              </div>
            </div>
            <Select
              disabled={readOnly}
              onValueChange={(v) =>
                v &&
                setDraft((prev) => ({
                  ...prev,
                  defaultIsolation: v as InstanceDraft["defaultIsolation"],
                }))
              }
              value={draft.defaultIsolation}
            >
              <SelectTrigger className="w-full" size="sm">
                <SelectValue>
                  {draft.defaultIsolation === "inherit"
                    ? "跟随环境默认"
                    : ISOLATION_INFO[draft.defaultIsolation]?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">{"跟随环境默认"}</SelectItem>
                {ISOLATIONS.map((iso) => (
                  <SelectItem key={iso} value={iso}>
                    {ISOLATION_INFO[iso].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"启动前人工确认"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {
                  "开启后每次派发任务前先弹出确认卡片；关闭时在受控工作区与隔离沙盒内直接启动（越界操作仍会拦截询问）。"
                }
              </div>
            </div>
            <div className="flex justify-end">
              <Switch
                checked={draft.requireStartApproval}
                disabled={readOnly}
                onCheckedChange={(v) =>
                  setDraft((prev) => ({
                    ...prev,
                    requireStartApproval: Boolean(v),
                  }))
                }
              />
            </div>
          </div>
        </div>

        {/* 段 4：加密环境变量（<640px 强制单列堆叠，密码框满宽零挤压） */}
        <div
          className="flex flex-col gap-3 py-5"
          data-setting-item="agent-providers.agent-provider-env"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-[1_1_14rem]">
              <h4 className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                {"环境"}
              </h4>
              <p className="text-xs text-[var(--ink-3)]">
                {
                  "注入到该提供方进程的专属环境变量（如 API 密钥、自定义网关地址）。勾选锁图标后使用服务端 AES-GCM 加密保存。"
                }
              </p>
            </div>
            {!readOnly ? (
              <Button
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    envRows: [
                      ...prev.envRows,
                      {
                        id: `new-${Date.now()}-${prev.envRows.length}`,
                        originName: null,
                        name: "",
                        value: "",
                        sensitive: true,
                        hasExistingSecret: false,
                        dirtySecret: true,
                        dirty: true,
                      },
                    ],
                  }))
                }
                size="xs"
                type="button"
                variant="outline"
              >
                <IconPlus className="size-3.5" />
                {"添加变量"}
              </Button>
            ) : null}
          </div>

          {draft.envRows.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--line)] px-3 py-3 text-xs text-[var(--ink-3)]">
              {"暂未配置额外环境变量，将直接使用宿主默认环境。"}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {draft.envRows.map((row, idx) => {
                const revealed = Boolean(revealedIds[row.id]);
                return (
                  <div
                    className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[170px_minmax(0,1fr)_auto]"
                    key={row.id}
                  >
                    <Input
                      aria-label="环境变量名"
                      autoComplete={row.sensitive ? "new-password" : undefined}
                      className="w-full font-mono text-xs"
                      data-private={row.sensitive ? "" : undefined}
                      disabled={readOnly}
                      onChange={(e) => {
                        const nextName = e.target.value;
                        setDraft((prev) => ({
                          ...prev,
                          envRows: prev.envRows.map((item, i) =>
                            i === idx
                              ? { ...item, name: nextName, dirty: true }
                              : item,
                          ),
                        }));
                      }}
                      placeholder="OPENAI_API_KEY"
                      value={row.name}
                    />
                    <Input
                      aria-label="环境变量值"
                      autoComplete={row.sensitive ? "new-password" : undefined}
                      className="w-full font-mono text-xs"
                      data-private={row.sensitive ? "" : undefined}
                      disabled={readOnly}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setDraft((prev) => ({
                          ...prev,
                          envRows: prev.envRows.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  value: nextVal,
                                  dirtySecret: true,
                                  dirty: true,
                                }
                              : item,
                          ),
                        }));
                      }}
                      placeholder={
                        row.sensitive &&
                        row.hasExistingSecret &&
                        !row.dirtySecret
                          ? "••••••••（已加密保存，留空保持不变）"
                          : "变量值"
                      }
                      type={row.sensitive && !revealed ? "password" : "text"}
                      value={row.value}
                    />
                    <div className="flex items-center justify-start gap-1 sm:justify-end">
                      {row.sensitive ? (
                        <Button
                          aria-label={revealed ? "隐藏值" : "显示输入值"}
                          className="size-7 p-0"
                          onClick={() =>
                            setRevealedIds((prev) => ({
                              ...prev,
                              [row.id]: !revealed,
                            }))
                          }
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {revealed ? (
                            <IconEyeOff className="size-3.5" />
                          ) : (
                            <IconEye className="size-3.5" />
                          )}
                        </Button>
                      ) : null}
                      <Button
                        aria-label="切换敏感加密存储"
                        className={cn(
                          "size-7 p-0",
                          row.sensitive
                            ? "text-[var(--accent)]"
                            : "text-[var(--ink-3)]",
                        )}
                        disabled={readOnly}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            envRows: prev.envRows.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    sensitive: !item.sensitive,
                                    dirtySecret: true,
                                    dirty: true,
                                  }
                                : item,
                            ),
                          }))
                        }
                        size="xs"
                        title={
                          row.sensitive
                            ? "当前：加密存储（不回传明文）"
                            : "当前：普通明文变量"
                        }
                        type="button"
                        variant="ghost"
                      >
                        <IconLock className="size-3.5" />
                      </Button>
                      {!readOnly ? (
                        <Button
                          aria-label="移除变量"
                          className="size-7 p-0 text-[var(--ink-3)] hover:text-[var(--sem-danger)]"
                          onClick={() => removeEnvRow(idx)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          <IconTrash className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 底部保存栏 */}
      {!readOnly ? (
        <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] bg-[color-mix(in_srgb,var(--inset-soft)_55%,transparent)] px-[14px] py-3 sm:px-[22px]">
          <Button
            disabled={saving || probing}
            onClick={handleReset}
            size="sm"
            type="button"
            variant="ghost"
          >
            {"还原"}
          </Button>
          <Button
            disabled={saving || probing}
            onClick={() => void handleSave()}
            size="sm"
            type="button"
          >
            <IconCheck className="size-4" />
            {saving ? (probing ? "检测中…" : "保存中…") : "保存配置"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function nextUniqueProviderSlug(
  baseSlug: string,
  existingSlugs: readonly string[],
): string {
  const taken = new Set(
    existingSlugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean),
  );
  const base = baseSlug.trim().toLowerCase();
  if (!taken.has(base)) return baseSlug;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseSlug}-${suffix}`;
}

function AddProviderDialog({
  open,
  onOpenChange,
  environmentId,
  existingSlugs,
  onClaimFocusEpoch,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: string;
  existingSlugs: readonly string[];
  onClaimFocusEpoch: () => number;
  onCreated: (instance: AgentInstanceView, focusEpoch: number) => void;
}) {
  const [tab, setTab] = useState<"presets" | "acp">("presets");
  const [search, setSearch] = useState("");
  const [creatingKey, setCreatingKey] = useState<string | null>(null);

  const acpQuery = useQuery({
    ...acpRegistryQueryOptions(search),
    enabled: open && tab === "acp",
  });

  const handleAddPreset = async (preset: AgentProviderPreset) => {
    if (!environmentId || creatingKey) return;
    const opEpoch = onClaimFocusEpoch();
    setCreatingKey(preset.key);
    try {
      const created = await createAgentInstance({
        environmentId,
        driver: preset.driver,
        name: preset.name,
        slug: nextUniqueProviderSlug(preset.slug, existingSlugs),
        description: preset.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: preset.config,
      });
      toast.success(`已添加「${created.name}」（默认禁用，确认路径与认证后再启用）`);
      onCreated(created, opEpoch);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "添加提供方失败");
    } finally {
      setCreatingKey(null);
    }
  };

  const handleAddAcpEntry = async (entry: AcpRegistryEntry) => {
    if (!environmentId || creatingKey) return;
    const opEpoch = onClaimFocusEpoch();
    setCreatingKey(entry.id);
    try {
      const created = await createAgentInstance({
        environmentId,
        driver: "acp",
        name: entry.name,
        slug: nextUniqueProviderSlug(entry.id, existingSlugs),
        description: entry.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: {
          acpSource: "registry",
          acpAgentId: entry.id,
          acpLauncher: entry.launcher,
          acpPackage: entry.packageSpec,
          commandPath: entry.launcher === "binary" ? entry.id : null,
          extraArgs: entry.args,
        },
        envVars: (entry.envHints ?? []).map((envName) => ({
          name: envName,
          value: "",
          sensitive: true,
        })),
      });
      toast.success(
        `已从 ACP Registry 添加「${created.name}」（默认禁用，确认参数与认证后再启用）`,
      );
      onCreated(created, opEpoch);
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "添加 ACP 智能体失败",
      );
    } finally {
      setCreatingKey(null);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[82svh] overflow-hidden sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{"添加智能体提供方"}</DialogTitle>
          <DialogDescription>
            {
              "选择常用编程智能体（支持同一提供方添加多个独立账号实例），或从扩展智能体目录搜索接入。"
            }
          </DialogDescription>
        </DialogHeader>

        <SettingsTabs
          ariaLabel="提供方来源"
          items={[
            { id: "presets" as const, label: "内置提供方预设" },
            { id: "acp" as const, label: "扩展智能体目录" },
          ]}
          onChange={setTab}
          value={tab}
        />

        {tab === "presets" ? (
          <div className="grid max-h-[52svh] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
            {CREATABLE_PROVIDER_PRESETS.map((preset) => (
              <button
                className="flex flex-col items-start gap-1.5 rounded-xl border border-border/70 bg-card/60 p-3.5 text-left transition-colors hover:border-primary/50 hover:bg-muted/40 disabled:opacity-50"
                disabled={Boolean(creatingKey)}
                key={preset.key}
                onClick={() => void handleAddPreset(preset)}
                type="button"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <DriverIcon
                      driver={preset.driver}
                      framed
                      size="sm"
                      slug={preset.slug}
                    />
                    <span className="text-sm font-medium">{preset.name}</span>
                  </div>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {preset.vendor}
                  </span>
                </div>
                <p className="line-clamp-2 text-xs text-muted-foreground">
                  {preset.description}
                </p>
              </button>
            ))}
          </div>
        ) : (
          <div className="flex max-h-[52svh] flex-col gap-3 overflow-hidden">
            <div className="relative">
              <IconSearch className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索扩展智能体（如 codebuddy、devin、goose、qwen…）"
                value={search}
              />
            </div>
            <div className="flex flex-1 flex-col gap-2 overflow-y-auto pr-1">
              {acpQuery.isPending ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {"正在检索扩展智能体目录…"}
                </div>
              ) : (acpQuery.data?.entries ?? []).length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {"没有找到匹配的扩展智能体。"}
                </div>
              ) : (
                (acpQuery.data?.entries ?? []).map((entry) => (
                  <div
                    className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/60 p-3"
                    key={entry.id}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {entry.name}
                        </span>
                        {entry.version ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {`v${entry.version}`}
                          </span>
                        ) : null}
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {entry.launcher}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                        {entry.description}
                      </p>
                    </div>
                    <Button
                      disabled={Boolean(creatingKey)}
                      onClick={() => void handleAddAcpEntry(entry)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {creatingKey === entry.id ? "添加中…" : "添加"}
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
