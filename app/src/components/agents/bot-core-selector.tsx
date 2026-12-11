import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconExternalLink,
  IconFolderCheck,
  IconLoader2,
  IconRefresh,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo, useMemo, useState } from "react";
import { DriverIcon } from "@/components/agent-providers/driver-icon";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { trackBotCoreSave } from "@/lib/agent-core/core-admission";
import {
  authorizeDefaultWorkspaceMutationOptions,
  probeDshRuntimeMutationOptions,
  saveBotCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  botCoreQueryOptions,
  type CoreEngineTarget,
  coreReadinessTone,
  coreResolutionSourceLabel,
  installAgentCoreSync,
} from "@/lib/agent-core/queries";
import {
  hostLabelOf,
  readinessShortLabel,
  resolveActiveOption,
  resolveBotCoreSelectorView,
  resolveCoreRecoveryAction,
  UNIFIED_NATIVE_CORE_LABEL,
} from "@/lib/agent-core/selectors";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { SERVER_ENVIRONMENT_ID } from "@/lib/local-agents/keys";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";

/**
 * Fail-closed 核心引擎不可用拦截提示横幅（支持一键授权默认工作区、主动探测 DSH 或跳转提供方设置修复）。
 * 在 `/bots/$agentId` 顶栏下方与 `BotCoreSelector` 内复用。
 */
export function BotCoreReadinessAlert({
  agentId,
  onNavigateAway,
  className,
}: {
  agentId: string;
  onNavigateAway?: () => void;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const [detailOpen, setDetailOpen] = useState(false);
  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const authorizeWorkspace = useMutation(
    authorizeDefaultWorkspaceMutationOptions(queryClient),
  );
  const probeDshMutation = useMutation(
    probeDshRuntimeMutationOptions(queryClient),
  );

  const data = coreQuery.data;
  if (!data?.available || data.readiness.ready) {
    return null;
  }

  const activeOption = resolveActiveOption(data);
  const currentUser = queryClient.getQueryData<AuthenticatedUser | null>(
    authKeys.currentUser(),
  );
  const recoveryAction = resolveCoreRecoveryAction(
    data,
    activeOption,
    currentUser,
  );
  const canOneClickWorkspace =
    recoveryAction.kind === "configure_workspace" &&
    recoveryAction.canAuthorize &&
    Boolean(recoveryAction.environmentId);
  const workspaceReadOnly =
    recoveryAction.kind === "configure_workspace" && recoveryAction.readOnly;
  const canProbeDsh =
    recoveryAction.kind === "probe_dsh" && recoveryAction.canProbe;
  const dshReadOnly =
    recoveryAction.kind === "probe_dsh" && recoveryAction.readOnly;
  const hasPrimaryAction = canOneClickWorkspace || canProbeDsh;

  const handleAuthorizeWorkspace = async () => {
    if (
      recoveryAction.kind !== "configure_workspace" ||
      !recoveryAction.canAuthorize ||
      !recoveryAction.environmentId ||
      authorizeWorkspace.isPending
    ) {
      return;
    }
    try {
      const result = await authorizeWorkspace.mutateAsync(
        recoveryAction.environmentId,
      );
      toast.success(
        `已创建并授权默认沙箱工作区${result.workspaceRoot ? `：${result.workspaceRoot}` : ""}`,
      );
    } catch (error) {
      toast.fromError(error, {
        fallback: "无法授权默认沙箱工作区，请前往智能体提供方页手动配置。",
      });
    }
  };

  const handleProbeDsh = async () => {
    if (
      recoveryAction.kind !== "probe_dsh" ||
      !recoveryAction.canProbe ||
      probeDshMutation.isPending
    ) {
      return;
    }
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
      toast.fromError(error, { fallback: "DSH 探活失败，请重试。" });
    }
  };

  const hasTechnicalDetail = Boolean(
    data.readiness.message || data.readiness.code,
  );

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-[13px] border border-[color-mix(in_srgb,var(--sem-danger)_32%,transparent)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--ink-1)]",
        className,
      )}
      data-testid="bot-core-readiness-alert"
      role="alert"
    >
      <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-2">
        <IconAlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-[var(--sem-danger)]"
        />
        <div className="min-w-0 flex-1">
          <p className="break-words font-medium text-[var(--sem-danger)] [overflow-wrap:anywhere]">
            {`当前核心引擎「${data.effectiveName}」暂时不可用，消息发送已暂停以保护对话一致性。`}
          </p>
          {hasTechnicalDetail ? (
            <div className="mt-1 text-xs text-[var(--ink-3)]">
              <button
                aria-expanded={detailOpen}
                className="inline-flex cursor-pointer items-center gap-1 transition-colors duration-150 hover:text-[var(--ink-1)]"
                data-testid="bot-core-readiness-detail-toggle"
                onClick={() => setDetailOpen((prev) => !prev)}
                type="button"
              >
                <IconChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none",
                    detailOpen && "rotate-90",
                  )}
                />
                {"查看技术详情"}
              </button>
              <SmoothCollapse open={detailOpen}>
                <div
                  className="mt-1.5 break-words rounded-lg border border-[var(--line)] bg-[var(--stage-bg)] px-2.5 py-2 text-[11.5px] text-[var(--ink-2)] [overflow-wrap:anywhere]"
                  data-testid="bot-core-readiness-detail"
                >
                  {data.readiness.message ? (
                    <p>{data.readiness.message}</p>
                  ) : null}
                  {data.readiness.code ? (
                    <p className="mt-1 font-mono text-[11px] text-[var(--ink-3)]">
                      {`错误代码：${data.readiness.code}`}
                    </p>
                  ) : null}
                </div>
              </SmoothCollapse>
            </div>
          ) : null}
          {workspaceReadOnly ? (
            <p
              className="mt-1 text-[11.5px] text-[var(--ink-3)]"
              data-testid="bot-core-workspace-readonly"
            >
              {recoveryAction.environmentId === SERVER_ENVIRONMENT_ID
                ? "该核心运行在服务器本机环境，仅管理员可授权工作区目录，请联系管理员或在提供方设置中查看。"
                : "当前账号无权直接授权该环境的工作区目录，请联系环境所有者或在提供方设置中查看。"}
            </p>
          ) : null}
          {dshReadOnly ? (
            <p
              className="mt-1 text-[11.5px] text-[var(--ink-3)]"
              data-testid="bot-core-dsh-readonly"
            >
              {
                "仅管理员或桌面本地模式可主动探测并启动 DSH 运行时，请联系管理员或在提供方设置中查看。"
              }
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
        {canOneClickWorkspace ? (
          <Button
            data-testid="bot-core-authorize-workspace"
            disabled={authorizeWorkspace.isPending}
            onClick={() => void handleAuthorizeWorkspace()}
            size="sm"
            type="button"
          >
            {authorizeWorkspace.isPending ? (
              <IconLoader2 className="size-3.5 animate-spin" />
            ) : (
              <IconFolderCheck className="size-3.5" />
            )}
            {authorizeWorkspace.isPending
              ? "正在授权…"
              : "一键授权默认工作区"}
          </Button>
        ) : null}
        {canProbeDsh ? (
          <Button
            data-testid="bot-core-probe-dsh"
            disabled={probeDshMutation.isPending}
            onClick={() => void handleProbeDsh()}
            size="sm"
            type="button"
          >
            {probeDshMutation.isPending ? (
              <IconLoader2 className="size-3.5 animate-spin" />
            ) : (
              <IconRefresh className="size-3.5" />
            )}
            {probeDshMutation.isPending
              ? "正在探测 DSH…"
              : "重新探测并启动 DSH"}
          </Button>
        ) : null}
        <Button
          nativeButton={false}
          onClick={() => onNavigateAway?.()}
          render={<Link to="/settings/agent-providers" />}
          size="sm"
          variant={hasPrimaryAction ? "outline" : "secondary"}
        >
          <IconExternalLink className="size-3.5" />
          {hasPrimaryAction ? "提供方设置" : "前往提供方修复 →"}
        </Button>
      </div>
    </div>
  );
}

/**
 * 按机器人配置核心执行引擎的选择器，供 `/bots/$agentId` 的 `RunCard` 与 `AgentDialog` 共用。
 *
 * 为避免将底层的 `builtin` / `dsh` 两种原生运行循环并列暴露成重复选项：
 * - 未启用任何外部智能体提供方（Codex / Claude / Antigravity 等）时，直接展示单一「ChisaBot 内置」状态与提供方设置入口；
 * - 已启用外部提供方时，主下拉只呈现「跟随全局默认」、外部提供方与单一原生内置项（若已显式覆盖则保留以便切回）；
 * - `builtin` ↔ `dsh` 底层运行循环切换统一收敛在默认折叠的高级面板内。
 */
function BotCoreSelectorImpl({
  agentId,
  disabled = false,
  bare = false,
  showAlert = true,
  onNavigateAway,
}: {
  agentId: string;
  disabled?: boolean;
  /** 资料页 `SettingsRow` 已有标题和说明时只展示控件与精简状态。 */
  bare?: boolean;
  /** 当绑定的核心不可用时，是否在本组件内部渲染 `role="alert"` fail-closed 拦截条。 */
  showAlert?: boolean;
  onNavigateAway?: () => void;
}) {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const capabilitiesQuery = useQuery(deploymentCapabilitiesQueryOptions());
  const isDesktopLocal =
    capabilitiesQuery.data?.deploymentMode === "desktop-local";
  const saveMutation = useMutation(
    saveBotCoreMutationOptions(queryClient, agentId),
  );

  const data = coreQuery.data;
  const view = useMemo(() => resolveBotCoreSelectorView(data), [data]);

  if (coreQuery.isPending) {
    return (
      <p className="py-1 text-xs text-muted-foreground" role="status">
        {"加载核心引擎配置…"}
      </p>
    );
  }

  if (coreQuery.isError || !data) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground">
          {"暂无法加载核心引擎配置。"}
        </p>
        <Button
          onClick={() => void coreQuery.refetch()}
          size="xs"
          type="button"
          variant="ghost"
        >
          {"重新加载"}
        </Button>
      </div>
    );
  }

  if (!data.available) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <StatusPill tone="neutral">{"外部对话服务"}</StatusPill>
        </div>
        {!bare ? (
          <p className="text-xs text-muted-foreground">
            {data.readiness.message}
          </p>
        ) : null}
      </div>
    );
  }

  const canEdit =
    !disabled && (data.canManageBot || data.canSetPersonalOverride);
  const tone = coreReadinessTone(data.readiness.status);
  const {
    defaultOption,
    activeOption,
    nativeOptions,
    selectOptions,
    hasExternalOptions,
    hasMultipleNativeLoops,
    isEffectiveNative,
    selectValue,
    triggerLabel,
    summaryLabel,
    canResetSummaryToDefault,
    labelMap,
  } = view;
  const showAdvancedRuntime =
    canEdit && hasMultipleNativeLoops && isEffectiveNative;

  const handleSelectChange = async (next: string | null) => {
    if (!next || next === data.configuredTarget || saveMutation.isPending) {
      return;
    }
    try {
      const saved = await trackBotCoreSave(
        queryClient,
        agentId,
        saveMutation.mutateAsync({
          target: next as CoreEngineTarget,
        }),
      );
      toast.success(
        `核心引擎已切换为「${saved.effectiveName}」，下一轮对话生效`,
      );
    } catch (error) {
      toast.fromError(error, { fallback: "切换核心引擎失败，请重试。" });
    }
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="bot-core-selector"
    >
      {hasExternalOptions ? (
        <div className="flex min-w-0 items-center gap-2">
          <Select
            disabled={!canEdit || saveMutation.isPending}
            items={labelMap}
            onValueChange={(next) => void handleSelectChange(next)}
            value={selectValue}
          >
            <SelectTrigger
              aria-label={"核心引擎"}
              className="h-[34px] w-full text-[12.5px]"
              data-testid="bot-core-select-trigger"
            >
              <SelectValue>
                <span className="flex min-w-0 items-center gap-2">
                  <DriverIcon
                    driver={data.effectiveDriver}
                    framed
                    size="xs"
                    slug={activeOption?.slug}
                  />
                  <span className="truncate">{triggerLabel}</span>
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent
              align="end"
              className="min-w-[270px] max-w-[calc(100vw-24px)]"
            >
              <SelectItem value="default">
                <span className="flex min-w-0 items-center gap-2">
                  <DriverIcon
                    driver={defaultOption?.driver ?? "classic"}
                    framed
                    size="xs"
                    slug={defaultOption?.slug}
                  />
                  <span className="truncate">
                    {labelMap.default ?? "跟随全局默认"}
                  </span>
                </span>
              </SelectItem>
              {selectOptions.map((opt) => {
                const optTone = coreReadinessTone(opt.readiness.status);
                const optDisplayName =
                  opt.kind === "native" ? UNIFIED_NATIVE_CORE_LABEL : opt.name;
                return (
                  <SelectItem key={opt.target} value={opt.target}>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <DriverIcon
                        driver={opt.driver}
                        framed
                        size="xs"
                        slug={opt.slug}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {optDisplayName}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-[11px]",
                          optTone === "ok"
                            ? "text-[var(--sem-success)]"
                            : optTone === "warn"
                              ? "text-[var(--sem-warn)]"
                              : optTone === "danger"
                                ? "text-[var(--sem-danger)]"
                                : "text-muted-foreground",
                        )}
                      >
                        {readinessShortLabel(opt.readiness)}
                      </span>
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2"
          data-testid="bot-core-native-summary"
        >
          <div className="flex min-w-0 items-center gap-2">
            <DriverIcon
              driver={data.effectiveDriver}
              framed
              size="xs"
              slug={activeOption?.slug}
            />
            <span className="truncate text-[12.5px] font-medium text-[var(--ink-1)]">
              {summaryLabel}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {canEdit && canResetSummaryToDefault ? (
              <Button
                data-testid="bot-core-reset-default"
                disabled={saveMutation.isPending}
                onClick={() => void handleSelectChange("default")}
                size="xs"
                type="button"
                variant="outline"
              >
                {"恢复默认"}
              </Button>
            ) : null}
            <Button
              data-testid="bot-core-add-external"
              nativeButton={false}
              onClick={() => onNavigateAway?.()}
              render={<Link to="/settings/agent-providers" />}
              size="xs"
              variant="ghost"
            >
              <IconExternalLink className="size-3" />
              {"添加外部智能体"}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
        {saveMutation.isPending ? (
          <StatusPill data-testid="bot-core-saving" tone="accent">
            <IconLoader2 className="size-3 animate-spin" />
            {"保存中…"}
          </StatusPill>
        ) : (
          <StatusPill
            className="h-[20px] text-[11px]"
            data-testid="bot-core-readiness-pill"
            dot
            tone={tone}
          >
            {data.readiness.message}
          </StatusPill>
        )}
        <span className="text-[11px] text-[var(--ink-4)]">
          {coreResolutionSourceLabel(data.resolvedSource)}
          {activeOption
            ? ` · ${hostLabelOf(activeOption, { desktopLocal: isDesktopLocal })}`
            : ""}
        </span>
      </div>

      {!hasExternalOptions && !bare && isEffectiveNative ? (
        <p className="text-[11.5px] text-[var(--ink-4)]">
          {
            "当前使用 ChisaBot 内置执行引擎；如需改用 Codex、Claude Code、Antigravity 等外部智能体，请前往「设置 → 智能体提供方」添加。"
          }
        </p>
      ) : null}

      {showAdvancedRuntime ? (
        <div className="pt-0.5">
          <button
            aria-expanded={advancedOpen}
            className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] text-[var(--ink-3)] transition-colors duration-150 hover:text-[var(--ink-1)]"
            data-testid="bot-core-advanced-runtime-toggle"
            onClick={() => setAdvancedOpen((prev) => !prev)}
            type="button"
          >
            <IconChevronRight
              aria-hidden
              className={cn(
                "size-3 transition-transform duration-150 ease-out motion-reduce:transition-none",
                advancedOpen && "rotate-90",
              )}
            />
            {`高级：底层运行循环（当前：${data.effectiveName}）`}
          </button>
          <SmoothCollapse open={advancedOpen}>
            <div
              className="mt-1.5 flex flex-col gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--inset-soft)] p-2"
              data-testid="bot-core-advanced-runtime-panel"
            >
              <p className="px-1 text-[11px] text-[var(--ink-3)]">
                {
                  "两者共享同一模型目录与工具，仅底层会话循环不同。一般保持跟随全局默认即可。"
                }
              </p>
              <div className="flex flex-col gap-1">
                {nativeOptions.map((opt) => {
                  const isActive = data.effectiveTarget === opt.target;
                  const isExplicit = data.configuredTarget === opt.target;
                  const optDisabled =
                    saveMutation.isPending || !opt.readiness.ready;
                  return (
                    <button
                      aria-pressed={isActive}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                        isActive
                          ? "border-[var(--accent)] bg-[var(--stage-bg)] text-[var(--ink-1)]"
                          : "border-transparent bg-transparent text-[var(--ink-2)] hover:border-[var(--line)] hover:bg-[var(--stage-bg)]",
                      )}
                      data-core-target={opt.target}
                      disabled={optDisabled}
                      key={opt.target}
                      onClick={() => void handleSelectChange(opt.target)}
                      type="button"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <DriverIcon driver={opt.driver} framed size="xs" />
                        <span className="min-w-0 truncate font-medium">
                          {opt.name}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--ink-3)]">
                        <span>{readinessShortLabel(opt.readiness)}</span>
                        {isActive ? (
                          <IconCheck
                            aria-hidden="true"
                            className="size-3.5 text-[var(--accent)]"
                          />
                        ) : null}
                        {isExplicit ? (
                          <span className="text-[10.5px] text-[var(--accent-ink)]">
                            {"已固定"}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
              {data.configuredTarget !== "default" ? (
                <Button
                  className="self-start text-[11px]"
                  disabled={saveMutation.isPending}
                  onClick={() => void handleSelectChange("default")}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {"恢复跟随全局默认"}
                </Button>
              ) : null}
            </div>
          </SmoothCollapse>
        </div>
      ) : null}

      {saveMutation.error ? (
        <p className="break-words text-xs text-destructive [overflow-wrap:anywhere]" role="alert">
          {formatUserError(saveMutation.error, "切换核心引擎失败，请重试。")}
        </p>
      ) : null}

      {showAlert ? (
        <BotCoreReadinessAlert
          agentId={agentId}
          onNavigateAway={onNavigateAway}
        />
      ) : null}
    </div>
  );
}

BotCoreSelectorImpl.displayName = "BotCoreSelector";
export const BotCoreSelector = memo(BotCoreSelectorImpl);
