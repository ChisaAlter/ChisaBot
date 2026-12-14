import {
  IconArrowBackUp,
  IconChevronDown,
  IconRefresh,
  IconSparkles,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { createContext, memo, useContext, useState } from "react";
import type { ModelPickerPopoverProps } from "@/components/agents/model-picker-popover";
import { lazyPart } from "@/components/ui/lazy-part";
import { toast } from "@/components/ui/toast";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useExternalConnection } from "@/hooks";
import { botCoreQueryOptions } from "@/lib/agent-core/queries";
import { resolveBotModelMode } from "@/lib/agent-core/selectors";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  clearThreadModelOverride,
  getThreadReasoningEffortOption,
  newTopicThreadKey,
  syncThreadOverrideAccount,
  type ThreadReasoningEffort,
  useThreadModelOverride,
} from "@/lib/chat/thread-model-overrides";
import {
  type ModelCatalogBannerState,
  shouldRefetchCatalogOnOpen,
  useModelCatalogRefreshing,
  useModelSelectionSaving,
  useModelSelectionSync,
} from "@/lib/model-selection/hooks";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { cn } from "@/lib/utils";
import type {
  ModelCatalog,
  ModelCatalogEntry,
} from "../../../../shared/model-selection";
import { modelMissingFromCatalog } from "../../../../shared/model-selection";

export type ModelOption = ModelCatalogEntry & {
  missing?: boolean;
  inherited?: boolean;
};
export type ModelHealth = "ok" | "bad" | "off" | "unknown";
export type ModelGroup = {
  value: string;
  label: string;
  items: ModelOption[];
  health?: ModelHealth;
};

/** Gateway readiness of a provider: Magpie's own "ready" flag, when the catalog carries it. */
export function healthOf(
  provider: string,
  catalog: ModelCatalog | undefined,
): ModelHealth {
  const row = catalog?.providers?.find((item) => item.id === provider);
  if (!row) return "unknown";
  if (!row.enabled) return "off";
  return row.ready ? "ok" : "bad";
}

const HEALTH_TEXT: Record<ModelHealth, string> = {
  ok: "提供方就绪",
  bad: "提供方未就绪",
  off: "提供方已停用",
  unknown: "提供方状态未知",
};

/** A small status light; shared by the picker and 管理后台 → 模型平台 Magpie. */
export function HealthDot({ health }: { health: ModelHealth }) {
  if (health === "unknown") return null;
  return (
    <span
      aria-label={HEALTH_TEXT[health]}
      className={`model-health-dot is-${health}`}
      role="img"
      title={HEALTH_TEXT[health]}
    />
  );
}

/** A model id's last path segment, which is what a person recognises ("mimo-v2.6-flash-free"). */
export function tailOf(id: string) {
  return id.slice(id.lastIndexOf("/") + 1) || id;
}

/** The name a pill can afford: the catalog label when it has one, otherwise the id's tail. */
function shortName(id: string, models: readonly ModelCatalogEntry[]) {
  const entry = models.find((model) => model.id === id);
  if (entry?.label && entry.label !== entry.id) return entry.label;
  return tailOf(id);
}

function providerOf(id: string, models: readonly ModelCatalogEntry[]) {
  return (
    models.find((model) => model.id === id)?.provider ||
    (id.includes("/") ? id.slice(0, id.indexOf("/")) : "")
  );
}

const PROVIDER_HUES = [212, 262, 168, 28, 330, 190, 140, 0];
function hueOf(provider: string) {
  let hash = 0;
  for (const char of provider) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return PROVIDER_HUES[hash % PROVIDER_HUES.length];
}

/** A provider's initial on a soft tinted disc — the "icon" without shipping a logo per vendor. */
export function ProviderMark({
  provider,
  className,
}: {
  provider: string;
  className?: string;
}) {
  if (!provider) {
    return (
      <span
        className={cn("model-provider-mark", className)}
        style={{ "--mark-hue": 212 } as React.CSSProperties}
      >
        <IconSparkles className="size-3" />
      </span>
    );
  }
  return (
    <span
      className={cn("model-provider-mark", className)}
      style={{ "--mark-hue": hueOf(provider) } as React.CSSProperties}
    >
      {provider.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 管理员前往「模型设置」的快捷链接；非管理员不应渲染。 */
export function AdminModelsLink({
  className,
  onNavigate,
}: {
  className?: string;
  onNavigate?: () => void;
}) {
  return (
    <Link
      className={cn(
        "shrink-0 font-medium text-[var(--accent)] underline-offset-2 hover:underline",
        className,
      )}
      onClick={onNavigate}
      to="/admin/models"
    >
      {"模型设置 ↗"}
    </Link>
  );
}

/** 目录加载失败或空目录时的弹层内提示条，供聊天弹层与设置行下拉共用。 */
export function ModelCatalogBanner({
  banner,
  isAdmin,
  onNavigate,
  className,
}: {
  banner: ModelCatalogBannerState;
  isAdmin: boolean;
  onNavigate?: () => void;
  className?: string;
}) {
  const isError = banner.tone === "error";
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 border px-3 py-2 text-xs",
        isError
          ? "border-[var(--sem-warn-border,rgba(220,80,60,0.28))] bg-[var(--sem-warn-soft,rgba(220,80,60,0.08))] text-destructive"
          : "border-[var(--control-border)] bg-[var(--glass-2)] text-muted-foreground",
        className,
      )}
      role={isError ? "alert" : "status"}
    >
      <span className="min-w-0 flex-[1_1_10rem] break-words [overflow-wrap:anywhere]">
        {banner.message}
      </span>
      {isAdmin ? <AdminModelsLink onNavigate={onNavigate} /> : null}
    </div>
  );
}

export type ModelPickerOpenRequest = {
  readonly requestId: number;
  readonly consume: () => void;
};

export const IDLE_MODEL_PICKER_OPEN_REQUEST: ModelPickerOpenRequest = {
  requestId: 0,
  consume: () => {},
};

export const ModelPickerOpenRequestContext =
  createContext<ModelPickerOpenRequest>(IDLE_MODEL_PICKER_OPEN_REQUEST);

const THINKING_TICK_HEIGHTS = ["h-1", "h-[7px]", "h-2.5"] as const;

/** 微型三阶思考深度刻度指示器（仅使用 opacity 渲染，零几何布局过渡）。 */
export function ThinkingTicks({
  effort,
  className,
}: {
  effort: ThreadReasoningEffort;
  className?: string;
}) {
  const option = getThreadReasoningEffortOption(effort);
  const isDefault = effort === "default";
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex items-end gap-[2px]", className)}
      data-effort={effort}
    >
      {THINKING_TICK_HEIGHTS.map((heightClass, index) => {
        const active = !isDefault && index < option.ticks;
        return (
          <i
            className={cn(
              "block w-[2px] rounded-full transition-opacity duration-150",
              heightClass,
              active
                ? "bg-[var(--accent)] opacity-100"
                : isDefault
                  ? "bg-current opacity-45"
                  : "bg-current opacity-25",
            )}
            key={heightClass}
          />
        );
      })}
    </span>
  );
}

export function ModelPillContent({
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
  isThreadModelOverride = false,
  reasoningEffort = "default",
}: {
  effectiveProvider: string;
  effectiveName: string;
  modelMissing: boolean;
  badHealth: boolean;
  saving: boolean;
  isThreadModelOverride?: boolean;
  reasoningEffort?: ThreadReasoningEffort;
}) {
  const effortOption = getThreadReasoningEffortOption(reasoningEffort);
  const showThinkingBadge = reasoningEffort !== "default";
  return (
    <>
      <ProviderMark provider={effectiveProvider} />
      <span className="model-pill-name truncate">{effectiveName}</span>
      {isThreadModelOverride ? (
        <span
          className="model-pill-tag"
          data-testid="model-pill-thread-scope-badge"
        >
          {"本对话"}
        </span>
      ) : null}
      {showThinkingBadge ? (
        <span
          className="model-pill-tag inline-flex items-center gap-1"
          data-effort={reasoningEffort}
          data-testid="model-pill-thinking-badge"
        >
          <ThinkingTicks effort={reasoningEffort} />
          <span>{effortOption.shortLabel}</span>
        </span>
      ) : null}
      {/*
        被下线的模型要一眼看得出来（2026-10-20）：以前只有颜色和 tooltip，发送照样失败。
        现在药丸上直接写「已失效」，配合发送前的拦截。
      */}
      {modelMissing ? <span className="model-pill-tag">已失效</span> : null}
      {badHealth ? <HealthDot health="bad" /> : null}
      {saving ? (
        <IconRefresh className="size-3 shrink-0 animate-spin opacity-60" />
      ) : (
        <IconChevronDown className="model-pill-chevron" />
      )}
    </>
  );
}

function PillFallbackButton({
  className,
  title,
  disabled,
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
  isThreadModelOverride = false,
  reasoningEffort = "default",
  onOpen,
}: {
  className: string;
  title: string;
  disabled: boolean;
  effectiveProvider: string;
  effectiveName: string;
  modelMissing: boolean;
  badHealth: boolean;
  saving: boolean;
  isThreadModelOverride?: boolean;
  reasoningEffort?: ThreadReasoningEffort;
  onOpen?: () => void;
}) {
  return (
    <button
      aria-expanded={false}
      aria-haspopup="listbox"
      aria-label="模型选择"
      className={className}
      disabled={disabled}
      onClick={onOpen}
      onFocus={() => LazyModelPickerPopover.preload()}
      onKeyDown={(event) => {
        if (
          disabled ||
          !onOpen ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        ) {
          return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          onOpen();
        }
      }}
      onPointerEnter={() => LazyModelPickerPopover.preload()}
      role="combobox"
      title={title}
      type="button"
    >
      <ModelPillContent
        badHealth={badHealth}
        effectiveName={effectiveName}
        effectiveProvider={effectiveProvider}
        isThreadModelOverride={isThreadModelOverride}
        modelMissing={modelMissing}
        reasoningEffort={reasoningEffort}
        saving={saving}
      />
    </button>
  );
}

function renderModelPickerFallback(
  props: ModelPickerPopoverProps,
  onOpen?: () => void,
  titleOverride?: string,
) {
  return (
    <PillFallbackButton
      badHealth={healthOf(props.effectiveProvider, props.catalogData) === "bad"}
      className={props.pillClassName}
      disabled={props.locked}
      effectiveName={props.effectiveName}
      effectiveProvider={props.effectiveProvider}
      isThreadModelOverride={Boolean(props.threadOverride.modelId)}
      modelMissing={props.modelMissing}
      onOpen={onOpen}
      reasoningEffort={props.threadOverride.reasoningEffort ?? "default"}
      saving={props.saving}
      title={titleOverride ?? props.pillTitle}
    />
  );
}

const LazyModelPickerPopover = lazyPart<ModelPickerPopoverProps>(
  () =>
    import("@/components/agents/model-picker-popover").then(
      (m) => m.ModelPickerPopover,
    ),
  (props) => renderModelPickerFallback(props),
  {
    onError: (_error, retry, props) => {
      toast.error(
        retry
          ? "模型选择器加载失败，请点击重试或刷新页面"
          : "页面已更新，请刷新页面以加载模型选择器",
        {
          label: "刷新页面",
          onClick: () => window.location.reload(),
        },
      );
      props.onOpenChange(false);
    },
    onLoadError: (_error, retry, props) =>
      renderModelPickerFallback(
        props,
        retry
          ? () => {
              props.onOpenChange(true);
              retry();
            }
          : () => window.location.reload(),
        retry ? undefined : "页面已更新，点击刷新页面",
      ),
  },
);

/**
 * The composer's model control (right side of the toolbar, next to the context ring; DESIGN.md §25):
 * one short pill — provider mark, truncated name, chevron; no 「默认」 badge on the trigger — that opens a frosted popover listing the BOT's
 * models grouped by provider, with search, the deployment default, and the catalog refresh. It
 * edits the same per-BOT saved model as the full `BotModelSelector` used in settings.
 * 弹层列表、Base UI Combobox 与保存/刷新逻辑按首次点击懒加载，闭合态仅保留轻量药丸按钮。
 */
function ModelPickerImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const currentUser = queryClient.getQueryData<AuthenticatedUser>(
    authKeys.currentUser(),
  );
  const accountId = currentUser?.id ?? null;
  const conversationScope = useConversationScope();
  const pathname = useRouterState({
    select: (routerState) => routerState.location.pathname,
  });
  const threadId =
    conversationScope?.threadId ||
    (pathname === "/channel/new" && agentId
      ? newTopicThreadKey(agentId)
      : undefined);
  const hasThreadScope = Boolean(threadId);

  useExternalConnection(accountId, () => {
    syncThreadOverrideAccount(accountId);
  });
  const threadOverride = useThreadModelOverride(threadId, accountId);

  const state = useQuery(agentModelQueryOptions(agentId));
  const catalog = useQuery(modelCatalogQueryOptions());
  const agentList = useQuery(agentListQueryOptions());
  const profile = agentList.data?.find((item) => item.id === agentId);
  const isLocalManagedBot =
    state.data !== undefined
      ? state.data.available
      : profile
        ? profile.builtIn || !profile.endpoint
        : true;
  const coreQuery = useQuery({
    ...botCoreQueryOptions(agentId),
    enabled: Boolean(agentId) && isLocalManagedBot,
  });
  const modelMode = resolveBotModelMode(
    isLocalManagedBot,
    coreQuery,
    profile?.coreEngine,
    agentList.dataUpdatedAt,
  );
  const isProviderManaged = modelMode.kind === "provider_managed";
  const saving = useModelSelectionSaving(agentId);
  const refreshing = useModelCatalogRefreshing();
  const [activated, setActivated] = useState(false);
  const [open, setOpen] = useState(false);
  const [prevAgentId, setPrevAgentId] = useState(agentId);
  if (prevAgentId !== agentId) {
    setPrevAgentId(agentId);
    if (open) setOpen(false);
  }
  const openRequest = useContext(ModelPickerOpenRequestContext);
  useModelSelectionSync();

  const handleOpenChange = (nextOpen: boolean) => {
    const shouldRefetch = shouldRefetchCatalogOnOpen({
      wasOpen: open,
      nextOpen,
      isError: catalog.isError,
      isFetching: catalog.isFetching,
      isRefreshing: refreshing,
    });
    setOpen(nextOpen);
    if (shouldRefetch) {
      void catalog.refetch();
    }
  };

  const requestAction: "open" | "discard" | null =
    openRequest.requestId <= 0
      ? null
      : disabled ||
          saving ||
          isProviderManaged ||
          state.isError ||
          (state.data !== undefined &&
            (!state.data.available ||
              (!state.data.canManage && !hasThreadScope)))
        ? "discard"
        : state.data
          ? "open"
          : null;
  useExternalConnection(
    requestAction
      ? `${agentId}:${openRequest.requestId}:${requestAction}`
      : null,
    () => {
      if (requestAction === "open") {
        setActivated(true);
        handleOpenChange(true);
      }
      openRequest.consume();
    },
  );

  if (modelMode.kind === "provider_managed") {
    const displayLabel =
      modelMode.providerModelLabel || modelMode.effectiveName || "由提供方管理";
    const tooltipText = `模型由「${modelMode.effectiveName}」提供方管理${modelMode.providerModelLabel ? `（${modelMode.providerModelLabel}）` : ""}，点击前往提供方设置`;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              aria-label={tooltipText}
              className="model-pill model-pill-static"
              data-testid="model-picker-provider-managed"
              title={tooltipText}
              to="/settings/agent-providers"
            />
          }
        >
          <ProviderMark provider={modelMode.effectiveName} />
          <span className="model-pill-name truncate">{displayLabel}</span>
        </TooltipTrigger>
        <TooltipContent>{tooltipText}</TooltipContent>
      </Tooltip>
    );
  }

  const models = catalog.data?.models ?? [];

  if (state.isPending) {
    return (
      <span
        aria-label="正在加载模型"
        className="model-pill model-pill-loading"
        role="status"
      >
        <span className="model-pill-shimmer" />
      </span>
    );
  }
  if (!state.data) {
    return (
      <button
        className="model-pill model-pill-warn"
        onClick={() => void state.refetch()}
        title={state.error?.message ?? "无法加载模型设置"}
        type="button"
      >
        <span className="truncate">模型加载失败 · 重试</span>
      </button>
    );
  }
  if (!state.data.available) {
    return (
      <span
        className="model-pill model-pill-static"
        title="此外部机器人的模型由其服务管理。"
      >
        <ProviderMark provider="" />
        <span className="model-pill-name truncate">外部机器人</span>
      </span>
    );
  }

  const threadModelId = hasThreadScope ? threadOverride.modelId : undefined;
  const isThreadModelOverride = Boolean(threadModelId);
  const activeReasoningEffort: ThreadReasoningEffort = hasThreadScope
    ? (threadOverride.reasoningEffort ?? "default")
    : "default";

  const effective = threadModelId || state.data.model;
  const effectiveProvider = providerOf(effective, models);
  const effectiveName = shortName(effective, models);
  const botDefaultName = shortName(state.data.model, models);
  const modelMissing = modelMissingFromCatalog(
    { model: effective },
    catalog.data,
  );
  const catalogFailed = catalog.isError && !catalog.data;
  // 目录暂未返回或失败时不锁定触发按钮，确保用户能点开弹层查看报错、刷新目录或切回部署默认。
  // 在聊天会话（hasThreadScope）内，非管理员/非拥有者仍可调整本次对话思考深度与仅本次对话的临时模型。
  const locked =
    disabled || saving || (!state.data.canManage && !hasThreadScope);
  const hasCompactBadges =
    isThreadModelOverride || activeReasoningEffort !== "default";
  const pillClassName = cn(
    "model-pill",
    hasCompactBadges && "max-w-[248px]",
    (modelMissing || catalogFailed) && "model-pill-warn",
    saving && "model-pill-busy",
  );
  const pillTitle = [
    isThreadModelOverride
      ? `仅本次对话 · ${effective}（机器人默认：${state.data.model}）`
      : state.data.overrideModel
        ? effective
        : `部署默认 · ${state.data.defaultModel}`,
    activeReasoningEffort !== "default"
      ? `本次对话思考深度 · ${getThreadReasoningEffortOption(activeReasoningEffort).label}`
      : "",
    !state.data.canManage
      ? hasThreadScope
        ? "当前可调整本次对话配置；机器人全局默认模型仅拥有者或管理员可改"
        : "只有此机器人的拥有者或管理员可以更改模型"
      : "",
    modelMissing ? "当前模型已不可用，请重新选择" : "",
    catalogFailed
      ? catalog.error?.message || "模型列表加载失败，点击展开重试"
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const resetThreadModelButton =
    isThreadModelOverride && !disabled ? (
      <button
        aria-label="恢复机器人默认模型"
        className="inline-flex h-[28px] shrink-0 items-center gap-1 rounded-full border border-input bg-[var(--control-bg,rgba(255,255,255,0.55))] px-2 text-xs font-medium text-muted-foreground transition-[transform,opacity] duration-150 hover:text-foreground active:scale-95 focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-2"
        data-testid="model-pill-reset-thread-model"
        onClick={() => {
          syncThreadOverrideAccount(accountId);
          clearThreadModelOverride(threadId, {
            keepReasoningEffort: true,
            accountId,
          });
        }}
        title={`恢复机器人默认模型（${botDefaultName}）`}
        type="button"
      >
        <IconArrowBackUp className="size-3.5 shrink-0" />
        <span>{"恢复默认"}</span>
      </button>
    ) : null;

  if (!activated) {
    return (
      <>
        <PillFallbackButton
          badHealth={healthOf(effectiveProvider, catalog.data) === "bad"}
          className={pillClassName}
          disabled={locked}
          effectiveName={effectiveName}
          effectiveProvider={effectiveProvider}
          isThreadModelOverride={isThreadModelOverride}
          modelMissing={modelMissing}
          onOpen={() => {
            setActivated(true);
            handleOpenChange(true);
          }}
          reasoningEffort={activeReasoningEffort}
          saving={saving}
          title={pillTitle}
        />
        {resetThreadModelButton}
      </>
    );
  }

  return (
    <>
      <LazyModelPickerPopover
        accountId={accountId}
        agentId={agentId}
        catalogData={catalog.data}
        catalogDataUpdatedAt={catalog.dataUpdatedAt}
        catalogError={catalog.error}
        catalogFetching={catalog.isFetching}
        effectiveName={effectiveName}
        effectiveProvider={effectiveProvider}
        key={agentId}
        locked={locked}
        modelMissing={modelMissing}
        models={models}
        onOpenChange={handleOpenChange}
        open={open}
        pillClassName={pillClassName}
        pillTitle={pillTitle}
        saving={saving}
        stateData={state.data}
        threadId={threadId}
        threadOverride={threadOverride}
      />
      {resetThreadModelButton}
    </>
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
ModelPickerImpl.displayName = "ModelPicker";
export const ModelPicker = memo(ModelPickerImpl);
