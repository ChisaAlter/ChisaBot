import {
  IconAlertTriangle,
  IconChevronRight,
  IconExternalLink,
  IconFolderCheck,
  IconLoader2,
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
  resolveCoreWorkspaceAuthorization,
  resolveDefaultOption,
} from "@/lib/agent-core/selectors";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { SERVER_ENVIRONMENT_ID } from "@/lib/local-agents/keys";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";

/**
 * Fail-closed 核心引擎不可用拦截提示横幅（支持一键授权默认工作区或跳转提供方设置修复）。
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

  const data = coreQuery.data;
  if (!data?.available || data.readiness.ready) {
    return null;
  }

  const activeOption = resolveActiveOption(data);
  const currentUser = queryClient.getQueryData<AuthenticatedUser | null>(
    authKeys.currentUser(),
  );
  const workspaceAuth = resolveCoreWorkspaceAuthorization(
    data,
    activeOption,
    currentUser,
  );
  const canOneClickWorkspace =
    workspaceAuth.canAuthorize && Boolean(workspaceAuth.environmentId);

  const handleAuthorizeWorkspace = async () => {
    if (
      !workspaceAuth.canAuthorize ||
      !workspaceAuth.environmentId ||
      authorizeWorkspace.isPending
    ) {
      return;
    }
    try {
      const result = await authorizeWorkspace.mutateAsync(
        workspaceAuth.environmentId,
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
          {workspaceAuth.readOnly ? (
            <p
              className="mt-1 text-[11.5px] text-[var(--ink-3)]"
              data-testid="bot-core-workspace-readonly"
            >
              {workspaceAuth.environmentId === SERVER_ENVIRONMENT_ID
                ? "该核心运行在服务器本机环境，仅管理员可授权工作区目录，请联系管理员或在提供方设置中查看。"
                : "当前账号无权直接授权该环境的工作区目录，请联系环境所有者或在提供方设置中查看。"}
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
        <Button
          nativeButton={false}
          onClick={() => onNavigateAway?.()}
          render={<Link to="/settings/agent-providers" />}
          size="sm"
          variant={canOneClickWorkspace ? "outline" : "secondary"}
        >
          <IconExternalLink className="size-3.5" />
          {canOneClickWorkspace ? "提供方设置" : "前往提供方修复 →"}
        </Button>
      </div>
    </div>
  );
}

/**
 * 按机器人配置核心执行引擎的选择器，供 `/bots/$agentId` 的 `RunCard` 与 `AgentDialog` 共用。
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
  /** 资料页 `SettingRow` 已有标题和说明时只展示控件与精简状态。 */
  bare?: boolean;
  /** 当绑定的核心不可用时，是否在本组件内部渲染 `role="alert"` fail-closed 拦截条。 */
  showAlert?: boolean;
  onNavigateAway?: () => void;
}) {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );

  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const capabilitiesQuery = useQuery(deploymentCapabilitiesQueryOptions());
  const isDesktopLocal =
    capabilitiesQuery.data?.deploymentMode === "desktop-local";
  const saveMutation = useMutation(
    saveBotCoreMutationOptions(queryClient, agentId),
  );

  const data = coreQuery.data;

  const { defaultOption, activeOption, labelMap } = useMemo(() => {
    if (!data) {
      return {
        defaultOption: undefined,
        activeOption: undefined,
        labelMap: {} as Record<string, string>,
      };
    }
    const defOpt = resolveDefaultOption(data);
    const actOpt = resolveActiveOption(data);
    const map: Record<string, string> = {
      default: defOpt
        ? `跟随全局默认（${defOpt.name}）`
        : "跟随全局默认",
    };
    for (const opt of data.options) {
      map[opt.target] = `${opt.name} · ${readinessShortLabel(opt.readiness)}`;
    }
    return {
      defaultOption: defOpt,
      activeOption: actOpt,
      labelMap: map,
    };
  }, [data]);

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
  const triggerLabel =
    data.configuredTarget === "default"
      ? (labelMap.default ?? "跟随全局默认")
      : data.effectiveName;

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
      <div className="flex min-w-0 items-center gap-2">
        <Select
          disabled={!canEdit || saveMutation.isPending}
          items={labelMap}
          onValueChange={(next) => void handleSelectChange(next)}
          value={data.configuredTarget}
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
          <SelectContent align="end" className="min-w-[270px] max-w-[calc(100vw-24px)]">
            <SelectItem value="default">
              <span className="flex min-w-0 items-center gap-2">
                <DriverIcon
                  driver={defaultOption?.driver ?? "dsh"}
                  framed
                  size="xs"
                  slug={defaultOption?.slug}
                />
                <span className="truncate">
                  {labelMap.default ?? "跟随全局默认"}
                </span>
              </span>
            </SelectItem>
            {data.options.map((opt) => {
              const optTone = coreReadinessTone(opt.readiness.status);
              return (
                <SelectItem key={opt.target} value={opt.target}>
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <DriverIcon
                      driver={opt.driver}
                      framed
                      size="xs"
                      slug={opt.slug}
                    />
                    <span className="min-w-0 flex-1 truncate">{opt.name}</span>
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
