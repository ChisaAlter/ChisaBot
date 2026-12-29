import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { IconCheck, IconRefresh, IconSearch } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  HealthDot,
  healthOf,
  ModelCatalogBanner,
  type ModelGroup,
  type ModelOption,
  ModelPillContent,
  ProviderMark,
  tailOf,
} from "@/components/agents/model-picker-parts";
import {
  FEEDBACK_PRESETS,
  useMutationFeedback,
} from "@/components/ui/async-action";
import { AsyncContent, Button } from "@/components/ui/button";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { toast } from "@/components/ui/toast";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  getThreadReasoningEffortOption,
  setThreadReasoningOverride,
  syncThreadReasoningAccount,
  THREAD_REASONING_EFFORT_OPTIONS,
  type ThreadReasoningEffort,
} from "@/lib/chat/thread-reasoning-overrides";
import { useT } from "@/lib/i18n";
import { useModelCatalogRefresh } from "@/lib/model-selection/hooks";
import { saveAgentModelMutationOptions } from "@/lib/model-selection/mutations";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import type {
  AgentModelState,
  ModelCatalog,
  ModelCatalogEntry,
} from "../../../../shared/model-selection";

export type ModelPickerPopoverProps = {
  agentId: string;
  stateData: AgentModelState;
  catalogData: ModelCatalog | undefined;
  catalogDataUpdatedAt: number;
  catalogError: Error | null;
  catalogFetching: boolean;
  models: readonly ModelCatalogEntry[];
  locked: boolean;
  saving: boolean;
  setupRequired: boolean;
  modelMissing: boolean;
  effectiveProvider: string;
  effectiveName: string;
  pillClassName: string;
  pillTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threadId?: string;
  accountId?: string | null;
  reasoningEffort: ThreadReasoningEffort;
};

const THINKING_EFFORT_TAB_ITEMS: readonly GlassTabItem<ThreadReasoningEffort>[] =
  THREAD_REASONING_EFFORT_OPTIONS.map((option) => ({
    value: option.value,
    ariaLabel:
      option.shortLabel === option.label
        ? option.label
        : `${option.shortLabel}（${option.label}）`,
    title: `${option.label} · ${option.description}`,
    testId: `thinking-effort-${option.value}`,
    label: option.shortLabel,
  }));

function ThreadThinkingDepthSection({
  effort,
  onSelect,
}: {
  effort: ThreadReasoningEffort;
  onSelect: (next: ThreadReasoningEffort) => void;
}) {
  const activeOption = getThreadReasoningEffortOption(effort);

  return (
    <div
      className="model-popover-effort"
      data-testid="model-popover-thinking-section"
    >
      <div className="model-popover-effort-head">
        <span title={activeOption.description}>
          思考深度
          <span className="sr-only" data-testid="thinking-effort-active-label">
            {activeOption.label}
          </span>
        </span>
        <span className="model-popover-effort-note">仅本次对话</span>
      </div>
      <GlassTabs<ThreadReasoningEffort>
        ariaLabel="本次对话思考深度"
        className="w-full min-w-0"
        items={THINKING_EFFORT_TAB_ITEMS}
        onValueChange={onSelect}
        role="radiogroup"
        size="sm"
        tabClassName="flex-1 justify-center px-1 outline-none"
        testId="thinking-effort-tabs"
        value={effort}
      />
    </div>
  );
}

export function ModelPickerPopover({
  agentId,
  stateData,
  catalogData,
  catalogDataUpdatedAt,
  catalogError,
  catalogFetching,
  models,
  locked,
  saving,
  setupRequired,
  modelMissing,
  effectiveProvider,
  effectiveName,
  pillClassName,
  pillTitle,
  open,
  onOpenChange,
  threadId,
  accountId,
  reasoningEffort,
}: ModelPickerPopoverProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const save = useMutation(saveAgentModelMutationOptions(queryClient, agentId));
  const { isAdmin, refresh, refreshing, activeRefreshError, catalogBanner } =
    useModelCatalogRefresh({
      data: catalogData,
      dataUpdatedAt: catalogDataUpdatedAt,
      error: catalogError,
      isFetching: catalogFetching,
    });
  const refreshState = useMutationFeedback(refresh);

  const canManage = stateData.canManage;
  const hasThreadScope = Boolean(threadId);
  const activeReasoningEffort: ThreadReasoningEffort = hasThreadScope
    ? reasoningEffort
    : "default";

  const groups = useMemo((): ModelGroup[] => {
    const result: ModelGroup[] = [];
    if (modelMissing && stateData.model) {
      result.push({
        value: "__current",
        label: "当前模型",
        items: [
          {
            id: stateData.model,
            label: tailOf(stateData.model),
            provider: "",
            missing: true,
          },
        ],
      });
    }
    const byProvider = new Map<string, ModelOption[]>();
    const names = new Map<string, string>();
    for (const model of models) {
      const key = model.provider || "其他";
      let bucket = byProvider.get(key);
      if (!bucket) {
        bucket = [];
        byProvider.set(key, bucket);
      }
      bucket.push(model);
      if (model.providerName && !names.has(key))
        names.set(key, model.providerName);
    }
    for (const [provider, items] of byProvider) {
      result.push({
        value: provider,
        label: names.get(provider) ?? provider,
        items,
        health: healthOf(provider, catalogData),
      });
    }
    return result;
  }, [models, catalogData, modelMissing, stateData.model]);

  const allOptions = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );
  const selected =
    allOptions.find((item) => item.id === stateData.model) ?? null;

  const footerError =
    save.error?.message ??
    (catalogData
      ? (activeRefreshError?.message ?? catalogError?.message)
      : undefined);
  const footerMessage = footerError
    ? undefined
    : setupRequired
      ? "配置后刷新列表"
      : catalogData?.stale
        ? "网关暂不可用，显示上次列表"
        : !catalogData && catalogFetching
          ? "正在加载模型列表…"
          : undefined;
  const showFooter = Boolean(footerError || footerMessage || setupRequired);
  const defaultName =
    models.find((model) => model.id === stateData.defaultModel)?.label ||
    tailOf(stateData.defaultModel);
  const canResetDefault = Boolean(
    canManage && stateData.overrideModel && !saving,
  );

  const handleSelectEffort = (nextEffort: ThreadReasoningEffort) => {
    if (!threadId) return;
    syncThreadReasoningAccount(accountId);
    setThreadReasoningOverride(threadId, nextEffort, accountId);
  };

  const refreshButton = (
    <button
      aria-busy={refreshState === "pending" || undefined}
      aria-label="刷新模型列表"
      className="model-popover-refresh async-raw"
      data-btn-state={refreshState}
      disabled={saving || refreshing}
      onClick={() => refresh.mutate()}
      title="刷新模型列表"
      type="button"
    >
      <AsyncContent
        iconOnly
        labels={FEEDBACK_PRESETS.refresh}
        state={refreshState}
      >
        <IconRefresh className="size-[var(--icon-sm)]" />
      </AsyncContent>
    </button>
  );

  return (
    <ComboboxPrimitive.Root
      disabled={locked}
      isItemEqualToValue={(item: ModelOption, value: ModelOption) =>
        item.id === value.id
      }
      itemToStringLabel={(item: ModelOption) =>
        `${item.label} ${item.id} ${item.provider}`
      }
      itemToStringValue={(item: ModelOption) => item.id}
      items={groups}
      onOpenChange={onOpenChange}
      onValueChange={(next: ModelOption | null) => {
        if (!next || next.missing || !canManage) return;
        if (next.id === stateData.model) return;
        if (
          queryClient.isMutating({
            mutationKey: modelSelectionKeys.save(agentId),
          }) > 0
        )
          return;
        /*
         * 选完就关弹层，而失败原因只画在弹层页脚里——在输入框旁边换模型失败时，屏幕上什么都不说
         * （2026-10-20 清基线时发现）。失败补一条 toast，弹层关着也看得见。
         */
        save.mutate(next.id, {
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : t("modelPicker.saveFailed"),
            ),
        });
        onOpenChange(false);
      }}
      open={open}
      value={selected}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxPrimitive.Trigger
              aria-label={t("modelPicker.aria")}
              className={pillClassName}
              type="button"
            />
          }
        >
          <ModelPillContent
            badHealth={healthOf(effectiveProvider, catalogData) === "bad"}
            effectiveName={effectiveName}
            effectiveProvider={effectiveProvider}
            modelMissing={modelMissing}
            reasoningEffort={activeReasoningEffort}
            saving={saving}
          />
        </TooltipTrigger>
        <TooltipContent className="whitespace-pre-wrap break-words">
          {pillTitle}
        </TooltipContent>
      </Tooltip>
      <ComboboxPrimitive.Portal>
        <ComboboxPrimitive.Positioner
          align="end"
          className="isolate z-popover"
          collisionPadding={12}
          side="top"
          sideOffset={8}
        >
          <ComboboxPrimitive.Popup
            className="model-popover"
            data-setup-required={setupRequired || undefined}
            data-surface="elevated"
          >
            {!setupRequired ? (
              <div className="model-popover-search">
                <IconSearch className="size-[var(--icon-sm)] shrink-0 opacity-50" />
                <ComboboxPrimitive.Input
                  aria-label={t("modelPicker.searchModels")}
                  autoFocus
                  className="model-popover-input"
                  placeholder={t("modelPicker.searchPlaceholder")}
                />
                {refreshButton}
              </div>
            ) : null}
            {!setupRequired || !canManage ? (
              <p
                className="model-popover-context"
                data-readonly={!canManage || undefined}
                data-testid="model-popover-context"
              >
                {canManage
                  ? "选择后保存为此机器人的默认模型"
                  : "只读 · 只有此机器人的拥有者或管理员可以更改模型"}
              </p>
            ) : null}
            {catalogBanner ? (
              <ModelCatalogBanner
                banner={catalogBanner}
                className="mx-2.5 mb-1.5 rounded-xl border-transparent bg-transparent"
                isAdmin={isAdmin}
                onNavigate={() => onOpenChange(false)}
              />
            ) : null}
            <ComboboxPrimitive.Empty className="model-popover-empty">
              没有匹配的模型
            </ComboboxPrimitive.Empty>
            <ComboboxPrimitive.List
              className="model-popover-list"
              hidden={setupRequired}
            >
              {(group: ModelGroup) => (
                <ComboboxPrimitive.Group
                  className="model-popover-group"
                  items={group.items}
                  key={group.value}
                >
                  <ComboboxPrimitive.GroupLabel
                    className={
                      group.value === "__current"
                        ? "sr-only"
                        : "model-popover-label"
                    }
                  >
                    {group.value !== "__current" ? (
                      <ProviderMark
                        className="model-provider-mark-sm"
                        provider={group.value}
                      />
                    ) : null}
                    <span className="truncate">{group.label}</span>
                    {group.health ? <HealthDot health={group.health} /> : null}
                  </ComboboxPrimitive.GroupLabel>
                  <ComboboxPrimitive.Collection>
                    {(item: ModelOption) => (
                      <ComboboxPrimitive.Item
                        className="model-popover-item"
                        disabled={item.missing || !canManage}
                        key={item.id}
                        title={item.id}
                        value={item}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {item.label || tailOf(item.id)}
                        </span>
                        {item.missing ? (
                          <span className="model-popover-sub shrink-0">
                            已失效
                          </span>
                        ) : null}
                        <ComboboxPrimitive.ItemIndicator className="model-popover-check">
                          <IconCheck className="size-[var(--icon-md)]" />
                        </ComboboxPrimitive.ItemIndicator>
                      </ComboboxPrimitive.Item>
                    )}
                  </ComboboxPrimitive.Collection>
                </ComboboxPrimitive.Group>
              )}
            </ComboboxPrimitive.List>
            {hasThreadScope && !setupRequired ? (
              <ThreadThinkingDepthSection
                effort={activeReasoningEffort}
                onSelect={handleSelectEffort}
              />
            ) : null}
            {showFooter || canResetDefault ? (
              <div className="model-popover-footer">
                {footerError ? (
                  <span
                    className="min-w-0 break-words text-destructive [overflow-wrap:anywhere]"
                    role="alert"
                  >
                    {footerError}
                  </span>
                ) : footerMessage ? (
                  <span className="min-w-0">{footerMessage}</span>
                ) : null}
                {setupRequired ? refreshButton : null}
                {canResetDefault ? (
                  <Button
                    className="ml-auto shrink-0"
                    disabled={saving}
                    onClick={() => {
                      if (saving) return;
                      if (
                        queryClient.isMutating({
                          mutationKey: modelSelectionKeys.save(agentId),
                        }) > 0
                      )
                        return;
                      save.mutate(null, {
                        onError: (err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : t("modelPicker.saveFailed"),
                          ),
                      });
                      onOpenChange(false);
                    }}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {`恢复部署默认（${defaultName}）`}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </ComboboxPrimitive.Popup>
        </ComboboxPrimitive.Positioner>
      </ComboboxPrimitive.Portal>
    </ComboboxPrimitive.Root>
  );
}
