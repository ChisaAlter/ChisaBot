import { IconPlus } from "@tabler/icons-react";
import { type Dispatch, Fragment, type SetStateAction } from "react";
import {
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  coreReadinessTone,
  type GlobalAgentCoreSettingsView,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import {
  type GlobalCoreCatalogView,
  UNIFIED_NATIVE_CORE_LABEL,
} from "@/lib/agent-core/selectors";
import {
  type AgentDriverKind,
  type AgentEnvironmentSummary,
  type AgentInstanceView,
  instanceAllowsCore,
  instanceAllowsSubagent,
  type useAgentEnvironments,
  type useAgentInstances,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";
import {
  type DetectedAgent,
  LOCAL_AGENT_INFO,
} from "../../../../shared/local-agents";
import { DriverIcon } from "./driver-icon";
import {
  describeInstanceStatus,
  formatVersionTag,
  RAIL_FILTER_TABS,
  type RailRoleFilter,
  roleChipTone,
  type SelectedWorkbenchTarget,
  statusDotClass,
} from "./instance-draft";

type EnvsQuery = ReturnType<typeof useAgentEnvironments>;
type InstancesQuery = ReturnType<typeof useAgentInstances>;
export function AgentProvidersRail({
  railFilter,
  setRailFilter,
  filteredNativeEngines,
  hasUnifiedNativeEntry,
  resolvedSelection,
  coreCatalog,
  globalCore,
  selectTargetByUser,
  currentEnv,
  envsQuery,
  instancesQuery,
  instanceCount,
  filteredInstances,
  readOnlyServer,
  catalogByInstanceId,
  handleToggleEnabled,
  togglingEnabledIds,
  canAddProvider,
  setAddOpen,
}: {
  railFilter: RailRoleFilter;
  setRailFilter: Dispatch<SetStateAction<RailRoleFilter>>;
  filteredNativeEngines: readonly UnifiedEngineCatalogItem[];
  hasUnifiedNativeEntry: boolean;
  resolvedSelection: {
    nativeEngine: UnifiedEngineCatalogItem | null;
    instance: AgentInstanceView | null;
  };
  coreCatalog: GlobalCoreCatalogView;
  globalCore: GlobalAgentCoreSettingsView | undefined;
  selectTargetByUser: (target: SelectedWorkbenchTarget | null) => void;
  currentEnv: AgentEnvironmentSummary | undefined;
  envsQuery: EnvsQuery;
  instancesQuery: InstancesQuery;
  instanceCount: number;
  filteredInstances: readonly AgentInstanceView[];
  readOnlyServer: boolean;
  catalogByInstanceId: ReadonlyMap<string, UnifiedEngineCatalogItem>;
  handleToggleEnabled: (
    inst: AgentInstanceView,
    enabled: boolean,
  ) => Promise<void>;
  togglingEnabledIds: ReadonlySet<string>;
  canAddProvider: boolean;
  setAddOpen: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <>
      {/* 左栏：角色筛选 + 内置内核 + 当前环境外部实例 */}
      <div className="provider-list flex min-w-0 flex-col justify-between border-b border-[var(--line)] bg-[color-mix(in_srgb,var(--inset-soft)_62%,transparent)]">
        <div className="flex flex-col">
          <div className="flex items-center justify-center border-b border-[var(--line)] px-2.5 py-2">
            <GlassTabs
              ariaLabel="按角色筛选引擎"
              items={RAIL_FILTER_TABS}
              onValueChange={setRailFilter}
              size="default"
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
                    : resolvedSelection.nativeEngine?.target === eng.target;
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
                        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left outline-none"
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
            {currentEnv ? `已配置实例 · ${currentEnv.name}` : "已配置实例"}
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
            ) : instanceCount === 0 ? (
              <div className="px-3.5 py-4 text-xs text-[var(--ink-3)]">
                {readOnlyServer
                  ? "该服务器暂无提供方。请联系管理员添加，或切换到自己的电脑。"
                  : !currentEnv?.online
                    ? "这台电脑已离线。连接后可以检测已安装的提供方。"
                    : "当前环境还没有智能体实例，点击下方「添加提供方」开始配置。"}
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
                  catalogItem?.readiness.code === "core_workspace_required";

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
                      className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left outline-none"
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
                                workspaceMissing ? "warn" : statusInfo.tone,
                              ),
                            )}
                          />
                          <span
                            className={cn(
                              "truncate",
                              workspaceMissing || statusInfo.tone === "warn"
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
                      disabled={
                        readOnlyServer || togglingEnabledIds.has(inst.id)
                      }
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

        {canAddProvider ? (
          <div className="border-t border-[var(--line)] p-2.5">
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
          </div>
        ) : null}
      </div>
    </>
  );
}

export function DetectedAgentsSection({
  detectedOnlyAgents,
  environmentDisplayLabel,
  environmentNoun,
  readOnlyServer,
  addingDetectedKind,
  handleAddDetected,
}: {
  detectedOnlyAgents: readonly DetectedAgent[];
  environmentDisplayLabel: string;
  environmentNoun: string;
  readOnlyServer: boolean;
  addingDetectedKind: string | null;
  handleAddDetected: (detected: DetectedAgent) => Promise<void>;
}) {
  return (
    <PageSection
      className="mt-0"
      description={`以下条目只是 ChisaBot 在${environmentDisplayLabel}上发现的已安装命令行工具。它们不是已配置的智能体提供方实例，不会出现在子代理列表，也不会作为机器人工具调用。`}
      title="检测到的命令行工具（未配置）"
    >
      <PageRows>
        {detectedOnlyAgents.map((detected, index) => {
          const driver = detected.kind as AgentDriverKind;
          const label = LOCAL_AGENT_INFO[detected.kind]?.label ?? detected.kind;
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
                    disabled={readOnlyServer || Boolean(addingDetectedKind)}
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
              {index < detectedOnlyAgents.length - 1 ? <Separator /> : null}
            </Fragment>
          );
        })}
      </PageRows>
    </PageSection>
  );
}
