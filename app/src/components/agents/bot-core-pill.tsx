import { Popover } from "@base-ui/react/popover";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconExternalLink,
  IconFolderCheck,
  IconLoader2,
  IconRefresh,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo, useMemo, useRef, useState } from "react";
import { DriverIcon } from "@/components/agent-providers/driver-icon";
import {
  resolveSubagentTargets,
  subagentHealthBadge,
} from "@/components/agents/bot-subagents-section";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  trackBotCoreSave,
  useBotCoreSaving,
} from "@/lib/agent-core/core-admission";
import {
  authorizeDefaultWorkspaceMutationOptions,
  probeDshRuntimeMutationOptions,
  saveBotCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  botCoreQueryOptions,
  type CoreEngineTarget,
  coreReadinessTone,
  installAgentCoreSync,
  shortCoreEngineName,
} from "@/lib/agent-core/queries";
import {
  hostLabelOf,
  resolveCoreRecoveryAction,
} from "@/lib/agent-core/selectors";
import { agentQueryOptions } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import {
  botAgentGrantQueryOptions,
  SERVER_ENVIRONMENT_ID,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";

/**
 * 聊天输入框工具栏内的 Bot 核心引擎快切胶囊与磨砂弹层（对齐 visual-spec.md §2.3）。
 * - 闭合态：30px 高、999px 圆角，与 `.model-pill` / `.perm-chip` 视觉重量完全一致；
 * - 展开态：Base UI `Popover.Popup` + `data-surface="elevated"`（零手写 backdrop-filter），
 *   支持按 Bot 热切换核心引擎（下一轮生效）并预览/快跳已授权派任务子代理。
 */
function BotCorePillImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );

  const [open, setOpen] = useState(false);
  const [switchingTarget, setSwitchingTarget] =
    useState<CoreEngineTarget | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const agentQuery = useQuery(agentQueryOptions(agentId));
  const capabilitiesQuery = useQuery(deploymentCapabilitiesQueryOptions());
  const isDesktopLocal =
    capabilitiesQuery.data?.deploymentMode === "desktop-local";
  const grantQuery = useQuery({
    ...botAgentGrantQueryOptions(agentId),
    enabled: Boolean(agentId) && open,
  });

  const saveMutation = useMutation(
    saveBotCoreMutationOptions(queryClient, agentId),
  );
  const authorizeWorkspace = useMutation(
    authorizeDefaultWorkspaceMutationOptions(queryClient),
  );
  const probeDshMutation = useMutation(
    probeDshRuntimeMutationOptions(queryClient),
  );
  const coreSaving = useBotCoreSaving(agentId);

  const authorizedSubagents = useMemo(() => {
    const grantState = grantQuery.data;
    if (!grantState?.grant || grantState.grant.mode === "none") return [];
    const targets = resolveSubagentTargets(grantState);
    if (grantState.grant.mode === "all") {
      return targets.filter((item) => item.enabled);
    }
    const allowed = new Set(grantState.grant.instanceIds);
    return targets.filter((item) => allowed.has(item.id));
  }, [grantQuery.data]);

  if (!agentId) return null;

  const coreData = coreQuery.data;
  const fallbackSummary = agentQuery.data?.coreEngine;
  const knownRemoteAgUiBot = Boolean(
    agentQuery.data && !agentQuery.data.builtIn && agentQuery.data.endpoint,
  );

  // 外部 AG-UI 托管机器人不适用本地核心引擎，静默不渲染胶囊。
  if (coreData && !coreData.available) return null;
  if (!coreData && knownRemoteAgUiBot) return null;

  // 冷加载且无摘要时显式呈现加载占位，不把加载态静默隐藏。
  if (!coreData && !fallbackSummary && coreQuery.isPending) {
    return (
      <span
        aria-label="正在加载核心引擎"
        className="core-pill core-pill-loading"
        data-testid="bot-core-pill-loading"
        role="status"
      >
        <IconLoader2
          aria-hidden="true"
          className="core-pill-spinner animate-spin"
        />
        <span className="core-pill-name">{"核心…"}</span>
      </span>
    );
  }

  // 无摘要且核心读取失败时显式呈现可重试胶囊，避免把故障伪装成控件缺失。
  if (!coreData && !fallbackSummary) {
    return (
      <button
        aria-label="核心引擎加载失败，点击重试"
        className="core-pill is-warn"
        data-testid="bot-core-pill-error"
        disabled={disabled || coreQuery.isFetching}
        onClick={() => void coreQuery.refetch()}
        title={
          coreQuery.error instanceof Error
            ? coreQuery.error.message
            : "无法加载核心引擎配置，点击重试"
        }
        type="button"
      >
        <IconAlertTriangle
          aria-hidden="true"
          className="size-3.5 shrink-0 text-[var(--sem-warn)]"
        />
        <span className="core-pill-name">
          {coreQuery.isFetching ? "重试中…" : "核心加载失败 · 重试"}
        </span>
      </button>
    );
  }

  const coreDetailFailed = coreQuery.isError;
  const freshCoreData = coreDetailFailed ? undefined : coreData;
  const effectiveDriver =
    freshCoreData?.effectiveDriver ??
    fallbackSummary?.effectiveDriver ??
    coreData?.effectiveDriver ??
    "dsh";
  const effectiveName =
    freshCoreData?.effectiveName ??
    fallbackSummary?.effectiveName ??
    coreData?.effectiveName ??
    "DSH 执行内核";
  const effectiveTarget =
    freshCoreData?.effectiveTarget ??
    fallbackSummary?.effectiveTarget ??
    coreData?.effectiveTarget ??
    "dsh";
  const configuredTarget =
    freshCoreData?.configuredTarget ??
    fallbackSummary?.configuredTarget ??
    coreData?.configuredTarget ??
    "default";
  const readinessStatus =
    freshCoreData?.readiness.status ??
    fallbackSummary?.readinessStatus ??
    coreData?.readiness.status ??
    "ready";
  const readinessReady = freshCoreData
    ? freshCoreData.readiness.ready
    : readinessStatus === "ready" || readinessStatus === "standby";
  const readinessMessage = freshCoreData?.readiness.message ?? "已就绪";
  const tone = coreReadinessTone(readinessStatus);

  const options = freshCoreData?.options ?? [];
  const defaultOption =
    options.find((item) => item.isDefaultCore) ?? options[0];
  const activeOption = options.find((item) => item.target === effectiveTarget);
  const botName = agentQuery.data?.name;
  const canEdit = Boolean(
    !coreDetailFailed &&
      freshCoreData?.available &&
      (freshCoreData.canManageBot || freshCoreData.canSetPersonalOverride),
  );
  const switching = saveMutation.isPending || coreSaving;
  const shortLabel = shortCoreEngineName(effectiveName, effectiveDriver);

  const currentUser = queryClient.getQueryData<AuthenticatedUser | null>(
    authKeys.currentUser(),
  );
  const recoveryAction = resolveCoreRecoveryAction(
    freshCoreData,
    activeOption,
    currentUser,
  );
  const canOneClickWorkspace =
    !coreDetailFailed &&
    recoveryAction.kind === "configure_workspace" &&
    recoveryAction.canAuthorize &&
    Boolean(recoveryAction.environmentId);

  async function pickCore(target: CoreEngineTarget) {
    if (!canEdit || switching) return;
    if (target === configuredTarget) {
      setOpen(false);
      return;
    }
    setSwitchingTarget(target);
    try {
      const saved = await trackBotCoreSave(
        queryClient,
        agentId,
        saveMutation.mutateAsync({ target }),
      );
      setOpen(false);
      toast.success(`已将核心引擎切换为「${saved.effectiveName}」，下一轮生效`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "切换核心引擎失败，请重试",
      );
    } finally {
      setSwitchingTarget(null);
    }
  }

  async function handleQuickWorkspace() {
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
        `已授权默认沙箱工作区${result.workspaceRoot ? `：${result.workspaceRoot}` : ""}`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "无法授权默认沙箱工作区，请前往提供方设置配置",
      );
    }
  }

  async function handleProbeDsh() {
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
      toast.error(error instanceof Error ? error.message : "DSH 探活失败");
    }
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled)',
      ) ?? []),
    ];
    if (items.length === 0) return;
    const currentIndex = items.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    let nextIndex = 0;
    if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    } else if (event.key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    } else {
      nextIndex =
        currentIndex < 0
          ? items.length - 1
          : (currentIndex - 1 + items.length) % items.length;
    }
    items[nextIndex]?.focus();
    event.preventDefault();
  }

  const grantLoadFailed =
    !grantQuery.isPending && (grantQuery.isError || !grantQuery.data?.grant);

  const triggerTitle = [
    `当前 Bot 核心引擎：${effectiveName}`,
    coreDetailFailed ? "核心详情加载失败，点击展开重试" : readinessMessage,
    freshCoreData && !canEdit ? "仅管理员或拥有者可切换此机器人核心引擎" : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Popover.Root
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          requestAnimationFrame(() => {
            const selected = listRef.current?.querySelector<HTMLButtonElement>(
              '[role="menuitemradio"][aria-checked="true"]:not(:disabled)',
            );
            const firstEnabled =
              listRef.current?.querySelector<HTMLButtonElement>(
                '[role="menuitemradio"]:not(:disabled)',
              );
            (selected ?? firstEnabled)?.focus();
          });
        }
      }}
      open={open}
    >
      <Popover.Trigger
        aria-label={`核心引擎：${effectiveName}`}
        className={cn(
          "core-pill",
          !readinessReady && tone === "danger"
            ? "is-danger"
            : !readinessReady || coreDetailFailed
              ? "is-warn"
              : null,
          switching && "is-busy",
        )}
        data-testid="bot-core-pill"
        disabled={disabled}
        title={triggerTitle}
        type="button"
      >
        <DriverIcon
          driver={effectiveDriver}
          framed
          size="xs"
          slug={activeOption?.slug}
        />
        <span className="core-pill-name">{shortLabel}</span>
        {switching ? (
          <IconLoader2
            aria-hidden="true"
            className="core-pill-spinner animate-spin"
          />
        ) : (
          <span
            aria-hidden="true"
            className={cn("core-pill-dot", `is-${tone}`)}
          />
        )}
        <IconChevronDown aria-hidden="true" className="core-pill-chev" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          align="end"
          className="isolate z-popover"
          side="top"
          sideOffset={8}
        >
          <Popover.Popup
            aria-label="切换 Bot 核心引擎与查看子代理"
            className="core-popover"
            data-surface="elevated"
            data-testid="bot-core-popover"
          >
            <div className="core-pop-head">
              <span className="core-pop-title">
                {`${botName ? `${botName} · ` : ""}核心引擎与子代理`}
              </span>
              <Link
                className="core-pop-link"
                onClick={() => setOpen(false)}
                to="/settings/agent-providers"
              >
                {"提供方设置 ↗"}
              </Link>
            </div>

            {freshCoreData && !freshCoreData.readiness.ready ? (
              <div className="core-pop-alert" role="alert">
                <div className="core-pop-alert-row">
                  <IconAlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 text-[var(--sem-warn)]"
                  />
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    {freshCoreData.readiness.message}
                  </span>
                </div>
                {canOneClickWorkspace ? (
                  <Button
                    className="mt-1.5 h-7 w-full text-xs"
                    disabled={authorizeWorkspace.isPending}
                    onClick={() => void handleQuickWorkspace()}
                    size="xs"
                    type="button"
                  >
                    {authorizeWorkspace.isPending ? (
                      <IconLoader2 className="size-3 animate-spin" />
                    ) : (
                      <IconFolderCheck className="size-3" />
                    )}
                    {authorizeWorkspace.isPending
                      ? "正在授权…"
                      : "一键授权默认工作区"}
                  </Button>
                ) : recoveryAction.kind === "configure_workspace" &&
                  recoveryAction.readOnly ? (
                  <p
                    className="mt-1.5 text-[11px] text-[var(--ink-3)]"
                    data-testid="bot-core-pill-workspace-readonly"
                  >
                    {recoveryAction.environmentId === SERVER_ENVIRONMENT_ID
                      ? "服务器本机工作区仅管理员可授权，请联系管理员或前往提供方设置查看。"
                      : "当前账号无权授权该环境工作区，请前往提供方设置查看。"}
                  </p>
                ) : recoveryAction.kind === "probe_dsh" &&
                  recoveryAction.canProbe ? (
                  <Button
                    className="mt-1.5 h-7 w-full text-xs"
                    data-testid="bot-core-pill-probe-dsh"
                    disabled={probeDshMutation.isPending}
                    onClick={() => void handleProbeDsh()}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {probeDshMutation.isPending ? (
                      <IconLoader2 className="size-3 animate-spin" />
                    ) : (
                      <IconRefresh className="size-3" />
                    )}
                    {probeDshMutation.isPending
                      ? "正在探测 DSH…"
                      : "重新探测并启动 DSH"}
                  </Button>
                ) : recoveryAction.kind === "probe_dsh" &&
                  recoveryAction.readOnly ? (
                  <p
                    className="mt-1.5 text-[11px] text-[var(--ink-3)]"
                    data-testid="bot-core-pill-dsh-readonly"
                  >
                    {
                      "仅管理员或桌面本地模式可主动探测并启动 DSH 运行时，请联系管理员或前往提供方设置查看。"
                    }
                  </p>
                ) : recoveryAction.kind === "open_settings" ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Button
                      className="h-7 min-w-[7.5rem] flex-1 text-xs"
                      data-testid="bot-core-pill-recheck-status"
                      disabled={coreQuery.isFetching}
                      onClick={() => void coreQuery.refetch()}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {coreQuery.isFetching ? (
                        <IconLoader2 className="size-3 animate-spin" />
                      ) : (
                        <IconRefresh className="size-3" />
                      )}
                      {coreQuery.isFetching ? "检测中…" : "重新检测状态"}
                    </Button>
                    <Button
                      className="h-7 min-w-[7.5rem] flex-1 text-xs"
                      data-testid="bot-core-pill-open-settings"
                      render={
                        <Link
                          onClick={() => setOpen(false)}
                          to="/settings/agent-providers"
                        />
                      }
                      size="xs"
                      variant="outline"
                    >
                      <IconExternalLink className="size-3" />
                      {"前往提供方设置"}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="core-pop-sec">{"Bot 核心引擎（下一轮生效）"}</div>
            {!coreData && coreQuery.isPending ? (
              <div
                className="px-2.5 py-2 text-xs text-[var(--ink-3)]"
                data-testid="core-pop-core-loading"
                role="status"
              >
                {"正在加载可选核心引擎…"}
              </div>
            ) : coreDetailFailed || !freshCoreData ? (
              <div
                className="core-pop-alert"
                data-testid="core-pop-core-error"
                role="alert"
              >
                <div className="core-pop-alert-row">
                  <IconAlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 text-[var(--sem-warn)]"
                  />
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    {coreData
                      ? "核心引擎状态刷新失败，当前缓存可能已过期，请重试后再切换。"
                      : coreQuery.error instanceof Error
                        ? coreQuery.error.message
                        : "无法加载核心引擎详情与可选列表"}
                  </span>
                </div>
                <Button
                  className="mt-1.5 h-7 w-full text-xs"
                  disabled={coreQuery.isFetching}
                  onClick={() => void coreQuery.refetch()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {coreQuery.isFetching ? "重试中…" : "重试"}
                </Button>
              </div>
            ) : (
              <div
                aria-label="选择 Bot 核心引擎"
                className="core-pop-list"
                onKeyDown={onMenuKeyDown}
                ref={listRef}
                role="menu"
              >
                <button
                  aria-checked={configuredTarget === "default"}
                  className={cn(
                    "core-pop-item",
                    configuredTarget === "default" && "is-selected",
                  )}
                  data-core-target="default"
                  disabled={!canEdit || switching}
                  onClick={() => void pickCore("default")}
                  role="menuitemradio"
                  tabIndex={configuredTarget === "default" ? 0 : -1}
                  type="button"
                >
                  <DriverIcon
                    driver={defaultOption?.driver ?? "dsh"}
                    framed
                    size="sm"
                    slug={defaultOption?.slug}
                  />
                  <span className="core-pop-item-body">
                    <span className="core-pop-item-title">
                      {defaultOption
                        ? `跟随全局默认（${defaultOption.name}）`
                        : "跟随全局默认"}
                    </span>
                    <span className="core-pop-item-sub">
                      {"随设置中的全局默认核心自动同步"}
                    </span>
                  </span>
                  {switchingTarget === "default" ? (
                    <IconLoader2
                      aria-hidden="true"
                      className="core-pop-check animate-spin"
                    />
                  ) : (
                    <IconCheck
                      aria-hidden="true"
                      className={cn(
                        "core-pop-check",
                        configuredTarget !== "default" && "invisible",
                      )}
                    />
                  )}
                </button>

                {options.map((opt) => {
                  const selected = configuredTarget === opt.target;
                  const optTone = coreReadinessTone(opt.readiness.status);
                  const optDisabled =
                    !canEdit || switching || !opt.readiness.ready;
                  return (
                    <button
                      aria-checked={selected}
                      className={cn(
                        "core-pop-item",
                        selected && "is-selected",
                      )}
                      data-core-target={opt.target}
                      disabled={optDisabled}
                      key={opt.target}
                      onClick={() => void pickCore(opt.target)}
                      role="menuitemradio"
                      tabIndex={selected && !optDisabled ? 0 : -1}
                      type="button"
                    >
                      <DriverIcon
                        driver={opt.driver}
                        framed
                        size="sm"
                        slug={opt.slug}
                      />
                      <span className="core-pop-item-body">
                        <span className="core-pop-item-title-row">
                          <span className="core-pop-item-title">
                            {opt.name}
                          </span>
                          <span
                            aria-hidden="true"
                            className={cn("core-pill-dot", `is-${optTone}`)}
                          />
                        </span>
                        <span className="core-pop-item-sub">
                          {`${hostLabelOf(opt, { desktopLocal: isDesktopLocal })} · ${opt.readiness.message}`}
                        </span>
                      </span>
                      {switchingTarget === opt.target ? (
                        <IconLoader2
                          aria-hidden="true"
                          className="core-pop-check animate-spin"
                        />
                      ) : (
                        <IconCheck
                          aria-hidden="true"
                          className={cn(
                            "core-pop-check",
                            !selected && "invisible",
                          )}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="core-pop-sec core-pop-sec-row">
              <span>
                {grantQuery.isPending || grantLoadFailed
                  ? "已授权派任务子代理"
                  : `已授权派任务子代理（${authorizedSubagents.length}）`}
              </span>
              <Link
                className="core-pop-link"
                onClick={() => setOpen(false)}
                params={{ agentId }}
                to="/bots/$agentId"
              >
                {"调整授权"}
              </Link>
            </div>
            <div className="core-pop-substrip" data-testid="core-pop-substrip">
              {grantQuery.isPending ? (
                <span className="core-pop-empty" role="status">
                  {"读取子代理授权…"}
                </span>
              ) : grantLoadFailed ? (
                <div
                  className="core-pop-inline-error flex-wrap"
                  data-testid="core-pop-subagents-error"
                  role="alert"
                >
                  <span className="min-w-0 flex-[1_1_10rem] break-words [overflow-wrap:anywhere]">
                    {"子代理授权加载失败"}
                  </span>
                  <Button
                    className="h-6 shrink-0 px-2 text-[11px]"
                    disabled={grantQuery.isFetching}
                    onClick={() => void grantQuery.refetch()}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {grantQuery.isFetching ? "重试中…" : "重试"}
                  </Button>
                </div>
              ) : authorizedSubagents.length === 0 ? (
                <span className="core-pop-empty">{"暂未授权子代理"}</span>
              ) : (
                authorizedSubagents.map((sub) => {
                  const health = subagentHealthBadge(sub);
                  return (
                    <StatusPill
                      className="h-[21px] text-[11px]"
                      dot
                      key={sub.id}
                      tone={health.tone}
                    >
                      {shortCoreEngineName(sub.name, sub.driver)}
                    </StatusPill>
                  );
                })
              )}
            </div>

            <p className="core-pop-foot">
              {
                "切换核心引擎会保留当前对话历史与记忆，并在下一轮自动衔接上下文。"
              }
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
BotCorePillImpl.displayName = "BotCorePill";
export const BotCorePill = memo(BotCorePillImpl);
