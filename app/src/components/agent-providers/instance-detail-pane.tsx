import {
  IconAlertCircle,
  IconArrowRight,
  IconCheck,
  IconFolderPlus,
  IconLoader2,
  IconPlus,
  IconRefresh,
  IconRotateClockwise,
  IconTrash,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";

import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { UnifiedEngineCatalogItem } from "@/lib/agent-core/queries";
import {
  AGENT_DRIVER_SPECS,
  type AgentDriverConfig,
  type AgentEnvironmentSummary,
  type AgentEnvVarInput,
  type AgentInstanceView,
  deleteAgentInstance,
  instanceAllowsCore,
  instanceAllowsSubagent,
  localAgentKeys,
  probeAgentInstance,
  SERVER_ENVIRONMENT_ID,
  type UpdateAgentInstancePatch,
  updateAgentInstance,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";
import {
  agentToolName,
  normalizeInstanceSlug,
} from "../../../../shared/agent-providers";

import { AntigravityManagedCard } from "./antigravity-managed-card";
import { DriverIcon } from "./driver-icon";
import {
  InstanceEnvironmentSection,
  InstanceRuntimeSection,
} from "./instance-detail-sections";
import {
  buildDraftFromInstance,
  describeInstanceStatus,
  formatVersionTag,
  INSTANCE_DRAFT_SCALAR_KEYS,
  type InstanceDraft,
  type InstanceDraftScalarKey,
  isCreatableProviderDriver,
  mergeInstanceDraft,
  parseArgsText,
  validateEnvRows,
} from "./instance-draft";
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
  const queryClient = useQueryClient();
  const currentInstanceIdRef = useRef(instance.id);
  currentInstanceIdRef.current = instance.id;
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
      if (
        removed?.originName &&
        !prevState.deletedEnvNames.has(removed.originName)
      ) {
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
    (coreCatalogItem
      ? coreCatalogItem.readiness.ready
      : statusInfo.tone === "ok");

  const syncInstanceCache = (updated: AgentInstanceView) => {
    const patchList = (prev: AgentInstanceView[] | undefined) =>
      prev?.map((item) => (item.id === updated.id ? updated : item));
    queryClient.setQueryData<AgentInstanceView[]>(
      localAgentKeys.instances(updated.environmentId),
      patchList,
    );
    queryClient.setQueryData<AgentInstanceView[]>(
      localAgentKeys.instances(),
      patchList,
    );
  };

  const handleToggleRole = async (
    role: "core" | "subagent",
    nextValue: boolean,
  ) => {
    if (readOnly || togglingRole || saving) return;
    const targetId = instance.id;
    const targetEnvId = instance.environmentId;
    setTogglingRole(role);
    setRoleFlags((prev) => ({
      ...prev,
      ...(role === "core"
        ? { allowAsCore: nextValue }
        : { allowAsSubagent: nextValue }),
    }));
    try {
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      const updated = await updateAgentInstance(
        targetId,
        role === "core"
          ? { allowAsCore: nextValue }
          : { allowAsSubagent: nextValue },
      );
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      syncInstanceCache(updated);
      if (currentInstanceIdRef.current === targetId) {
        const nextRoles = {
          allowAsCore: instanceAllowsCore(updated),
          allowAsSubagent: instanceAllowsSubagent(updated),
        };
        setRoleFlags(nextRoles);
        setPrevRoleSnapshot(nextRoles);
        setPrevInstance(updated);
      }
      toast.success(
        role === "core"
          ? nextValue
            ? `已允许「${updated.name}」作为 Bot 核心引擎`
            : `已关闭「${updated.name}」的 Bot 核心能力`
          : nextValue
            ? `已允许「${updated.name}」作为派任务子代理`
            : `已关闭「${updated.name}」的子代理派发能力`,
      );
      if (targetEnvId === updated.environmentId) {
        onUpdated();
      }
    } catch (error) {
      if (currentInstanceIdRef.current === targetId) {
        setRoleFlags((prev) => ({
          ...prev,
          ...(role === "core"
            ? { allowAsCore: !nextValue }
            : { allowAsSubagent: !nextValue }),
        }));
      }
      toast.error(error instanceof Error ? error.message : "更新角色能力失败");
    } finally {
      if (currentInstanceIdRef.current === targetId) {
        setTogglingRole(null);
      }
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
    const targetId = instance.id;
    setProbing(true);
    try {
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      const updated = await probeAgentInstance(targetId);
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      syncInstanceCache(updated);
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
      if (currentInstanceIdRef.current === targetId) {
        setProbing(false);
      }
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
    const hasEnvChanges =
      draft.envRows.some((row) => row.dirty) || editor.deletedEnvNames.size > 0;
    if (hasEnvChanges) {
      const envValidation = validateEnvRows(draft.envRows);
      if (!envValidation.ok) {
        toast.error(envValidation.message);
        return;
      }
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

      const envVars: AgentEnvVarInput[] | undefined = hasEnvChanges
        ? draft.envRows
            .filter((row) => row.name.trim().length > 0)
            .map((row) => {
              const cleanName = row.name.trim();
              if (
                row.hasExistingSecret &&
                !row.dirtySecret &&
                row.originName === cleanName
              ) {
                return {
                  name: cleanName,
                  sensitive: row.sensitive,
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

      const targetId = instance.id;
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      const saved = await updateAgentInstance(targetId, patch);
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      syncInstanceCache(saved);

      // PUT 确认后立即按脱敏返回重建草稿并清除所有敏感明文与显示状态，不依赖后续重读。
      if (currentInstanceIdRef.current === targetId) {
        setPrevInstance(saved);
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
      }

      if (saved.environmentOnline) {
        if (currentInstanceIdRef.current === targetId) {
          setProbing(true);
        }
        try {
          await queryClient.cancelQueries({
            queryKey: localAgentKeys.instancesAll(),
          });
          const probed = await probeAgentInstance(targetId);
          await queryClient.cancelQueries({
            queryKey: localAgentKeys.instancesAll(),
          });
          syncInstanceCache(probed);
          if (currentInstanceIdRef.current === targetId) {
            setPrevInstance(probed);
          }
          const nextStatus = describeInstanceStatus(probed);
          if (nextStatus.tone === "warn") {
            toast.error(`提供方配置已保存 · ${nextStatus.text}`);
          } else {
            toast.success(`提供方配置已保存 · ${nextStatus.text}`);
          }
        } catch {
          toast.info("提供方配置已保存（自动检测未完成，可稍后点击重新检测）");
        } finally {
          if (currentInstanceIdRef.current === targetId) {
            setProbing(false);
          }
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

  const formDisabled = readOnly || saving;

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
              {instance.probe?.resolvedPath ||
              instance.probe?.models?.length ? (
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
              size="sm"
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
                size="sm"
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
                size="sm"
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
                size="sm"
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
                    {"允许任意机器人在资料页中选择此提供方驱动主对话回合。"}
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
                disabled={saving}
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
              disabled={formDisabled}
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
                disabled={formDisabled}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, slug: e.target.value }))
                }
                placeholder="codex-personal"
                value={draft.slug}
              />
              <Switch
                aria-label="暴露为独立机器人工具"
                checked={draft.exposeAsTool}
                disabled={formDisabled}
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
              disabled={formDisabled}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, description: e.target.value }))
              }
              placeholder={spec.description}
              value={draft.description}
            />
          </div>
        </div>

        <InstanceRuntimeSection
          driver={instance.driver}
          draft={draft}
          fields={fields}
          readOnly={formDisabled}
          setDraft={setDraft}
          specLabel={spec.label}
        />

        <InstanceEnvironmentSection
          envRows={draft.envRows}
          readOnly={formDisabled}
          removeEnvRow={removeEnvRow}
          revealedIds={revealedIds}
          setDraft={setDraft}
          setRevealedIds={setRevealedIds}
        />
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
