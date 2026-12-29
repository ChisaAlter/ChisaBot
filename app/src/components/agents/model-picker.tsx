import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { memo, useContext, useState } from "react";
import {
  healthOf,
  ModelPickerOpenRequestContext,
  ModelPillContent,
  ProviderMark,
  providerOf,
  shortName,
} from "@/components/agents/model-picker-parts";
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
  getThreadReasoningEffortOption,
  newTopicThreadKey,
  syncThreadReasoningAccount,
  type ThreadReasoningEffort,
  useThreadReasoningOverride,
} from "@/lib/chat/thread-reasoning-overrides";
import { t as translate, useT } from "@/lib/i18n";
import {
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
import { modelMissingFromCatalog } from "../../../../shared/model-selection";

export {
  AdminModelsLink,
  HealthDot,
  healthOf,
  IDLE_MODEL_PICKER_OPEN_REQUEST,
  ModelCatalogBanner,
  type ModelGroup,
  type ModelHealth,
  type ModelOption,
  type ModelPickerOpenRequest,
  ModelPickerOpenRequestContext,
  ModelPillContent,
  ProviderMark,
  ThinkingTicks,
  tailOf,
} from "@/components/agents/model-picker-parts";

function PillFallbackButton({
  className,
  title,
  disabled,
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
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
  reasoningEffort?: ThreadReasoningEffort;
  onOpen?: () => void;
}) {
  const t = useT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            aria-expanded={false}
            aria-haspopup="listbox"
            aria-label={t("modelPicker.aria")}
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
            type="button"
          />
        }
      >
        <ModelPillContent
          badHealth={badHealth}
          effectiveName={effectiveName}
          effectiveProvider={effectiveProvider}
          modelMissing={modelMissing}
          reasoningEffort={reasoningEffort}
          saving={saving}
        />
      </TooltipTrigger>
      <TooltipContent className="whitespace-pre-wrap break-words">
        {title}
      </TooltipContent>
    </Tooltip>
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
      modelMissing={props.modelMissing}
      onOpen={onOpen}
      reasoningEffort={props.reasoningEffort}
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
          ? translate("modelPicker.loadFailed")
          : translate("modelPicker.pageUpdated"),
        {
          label: translate("modelPicker.refreshPage"),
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
        retry ? undefined : translate("modelPicker.pageUpdatedClick"),
      ),
  },
);

/**
 * 发送键旁常驻 Bot 当前默认模型名。展开后选择模型即保存为该 Bot 的默认模型；
 * 思考深度仍是本次对话的独立设置。弹层列表与保存、刷新逻辑按首次点击懒加载。
 */
function ModelPickerImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  const t = useT();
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
    syncThreadReasoningAccount(accountId);
  });
  const reasoningOverride = useThreadReasoningOverride(threadId, accountId);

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
          (state.data !== undefined && !state.data.available)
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
      modelMode.providerModelLabel || t("modelPicker.providerDefault");
    const tooltipText = t("modelPicker.providerManagedTooltip", {
      name: modelMode.effectiveName,
      detail: modelMode.providerModelLabel
        ? t("modelPicker.providerManagedDetail", {
            label: modelMode.providerModelLabel,
          })
        : "",
    });
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              aria-label={tooltipText}
              className="model-pill model-pill-static"
              data-testid="model-picker-provider-managed"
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
        aria-label={t("modelPicker.loading")}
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
        title={state.error?.message ?? t("modelPicker.loadSettingsFailed")}
        type="button"
      >
        <span className="truncate">{t("modelPicker.loadFailedRetry")}</span>
      </button>
    );
  }
  if (!state.data.available) {
    return (
      <span
        className="model-pill model-pill-static"
        title={t("modelPicker.externalManaged")}
      >
        <ProviderMark provider="" />
        <span className="model-pill-name truncate">{t("modelPicker.externalModel")}</span>
      </span>
    );
  }

  const activeReasoningEffort: ThreadReasoningEffort = hasThreadScope
    ? (reasoningOverride.reasoningEffort ?? "default")
    : "default";

  const effective = state.data.model;
  const effectiveProvider = providerOf(effective, models);
  const setupRequired =
    catalog.data?.configured === false &&
    !models.length &&
    !state.data.overrideModel;
  const effectiveName = setupRequired
    ? "选择模型"
    : shortName(effective, models);
  const modelMissing = modelMissingFromCatalog(
    { model: effective },
    catalog.data,
  );
  const catalogFailed = catalog.isError && !catalog.data;
  // 目录暂未返回或失败时不锁定触发按钮，确保用户能点开弹层查看报错或刷新目录。
  // 无管理权限时仍可展开查看当前模型、调整本次对话思考深度，选择项只读并说明原因。
  const locked = disabled || saving;
  const hasCompactBadges = activeReasoningEffort !== "default";
  const pillClassName = cn(
    "model-pill",
    hasCompactBadges && "max-w-[320px]",
    (modelMissing || catalogFailed) && "model-pill-warn",
    saving && "model-pill-busy",
  );
  const pillTitle = setupRequired
    ? "配置模型后即可选择"
    : [
        `当前模型 · ${state.data.model}`,
        state.data.overrideModel
          ? `机器人默认模型 · ${state.data.model}`
          : `部署默认 · ${state.data.defaultModel}`,
        activeReasoningEffort !== "default"
          ? `本次对话思考深度 · ${getThreadReasoningEffortOption(activeReasoningEffort).label}`
          : "",
        !state.data.canManage ? "只有此机器人的拥有者或管理员可以更改模型" : "",
        modelMissing ? "当前模型已不可用，请重新选择" : "",
        catalogFailed
          ? catalog.error?.message || "模型列表加载失败，点击展开重试"
          : "",
      ]
        .filter(Boolean)
        .join("\n");

  if (!activated) {
    return (
      <PillFallbackButton
        badHealth={healthOf(effectiveProvider, catalog.data) === "bad"}
        className={pillClassName}
        disabled={locked}
        effectiveName={effectiveName}
        effectiveProvider={effectiveProvider}
        modelMissing={modelMissing}
        onOpen={() => {
          setActivated(true);
          handleOpenChange(true);
        }}
        reasoningEffort={activeReasoningEffort}
        saving={saving}
        title={pillTitle}
      />
    );
  }

  return (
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
      reasoningEffort={activeReasoningEffort}
      saving={saving}
      setupRequired={setupRequired}
      stateData={state.data}
      threadId={threadId}
    />
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
ModelPickerImpl.displayName = "ModelPicker";
export const ModelPicker = memo(ModelPickerImpl);
