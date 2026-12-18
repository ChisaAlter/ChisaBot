import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import {
  IconCheck,
  IconRefresh,
  IconSearch,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
  HealthDot,
  healthOf,
  ModelCatalogBanner,
  type ModelGroup,
  type ModelOption,
  ModelPillContent,
  ProviderMark,
  tailOf,
} from "@/components/agents/model-picker";
import {
  FEEDBACK_PRESETS,
  useMutationFeedback,
} from "@/components/ui/async-action";
import { AsyncContent } from "@/components/ui/button";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { toast } from "@/components/ui/toast";
import {
  clearThreadModelOverride,
  getThreadReasoningEffortOption,
  type ModelSwitchScope,
  setThreadModelOverride,
  syncThreadOverrideAccount,
  THREAD_REASONING_EFFORT_OPTIONS,
  type ThreadModelOverride,
  type ThreadReasoningEffort,
} from "@/lib/chat/thread-model-overrides";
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
  threadOverride: ThreadModelOverride;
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
      <span title={activeOption.description}>
        思考深度
        <span className="sr-only" data-testid="thinking-effort-active-label">
          {activeOption.label}
        </span>
      </span>
      <GlassTabs<ThreadReasoningEffort>
        ariaLabel="本次对话思考深度"
        className="min-w-0 flex-1"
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
  threadOverride,
}: ModelPickerPopoverProps) {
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

  const hasThreadScope = Boolean(threadId);
  const [scopeMode, setScopeMode] = useState<ModelSwitchScope>("thread");
  const effectiveScope: ModelSwitchScope = !hasThreadScope
    ? "bot_default"
    : !stateData.canManage
      ? "thread"
      : scopeMode;

  const isThreadScopeActive = hasThreadScope && effectiveScope === "thread";
  const activeReasoningEffort: ThreadReasoningEffort = hasThreadScope
    ? (threadOverride.reasoningEffort ?? "default")
    : "default";
  const hasThreadModel = Boolean(hasThreadScope && threadOverride.modelId);

  const scopeItems = useMemo(
    (): readonly GlassTabItem<ModelSwitchScope>[] => [
      {
        value: "thread",
        label: "仅本次对话",
        testId: "model-scope-thread",
      },
      {
        value: "bot_default",
        label: "设为机器人默认",
        disabled: !stateData.canManage,
        title: !stateData.canManage
          ? "只有此机器人的拥有者或管理员可以更改默认模型"
          : undefined,
        testId: "model-scope-bot-default",
      },
    ],
    [stateData.canManage],
  );

  const activeOverrideId = isThreadScopeActive
    ? (threadOverride.modelId ?? null)
    : stateData.overrideModel;

  const groups = useMemo((): ModelGroup[] => {
    const result: ModelGroup[] = [];
    const head: ModelOption[] = [
      {
        id: "",
        label: isThreadScopeActive ? "跟随机器人默认" : "部署默认",
        provider: "",
        inherited: true,
      },
    ];
    if (
      activeOverrideId &&
      !models.some((item) => item.id === activeOverrideId)
    ) {
      head.push({
        id: activeOverrideId,
        label: activeOverrideId,
        provider: "",
        ...(catalogData && catalogData.configured !== false
          ? { missing: true }
          : {}),
      });
    }
    result.push({ value: "__default", label: "默认", items: head });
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
  }, [models, activeOverrideId, catalogData, isThreadScopeActive]);

  const allOptions = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );
  const selected =
    allOptions.find((item) => item.id === (activeOverrideId ?? "")) ?? null;

  const footerError =
    save.error?.message ??
    (catalogData
      ? (activeRefreshError?.message ?? catalogError?.message)
      : undefined);

  const handleSelectEffort = (nextEffort: ThreadReasoningEffort) => {
    if (!threadId) return;
    syncThreadOverrideAccount(accountId);
    setThreadModelOverride(
      threadId,
      { reasoningEffort: nextEffort },
      accountId,
    );
  };

  const inheritedModel = isThreadScopeActive ? stateData.model : stateData.defaultModel;
  const inheritedName = models.find((model) => model.id === inheritedModel)?.label || inheritedModel;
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
      <AsyncContent iconOnly labels={FEEDBACK_PRESETS.refresh} state={refreshState}>
        <IconRefresh className="size-3.5" />
      </AsyncContent>
    </button>
  );

  return (
    <ComboboxPrimitive.Root
      items={groups}
      value={selected}
      open={open}
      onOpenChange={onOpenChange}
      itemToStringLabel={(item: ModelOption) =>
        item.inherited
          ? isThreadScopeActive
            ? `跟随机器人默认 ${stateData.model ?? ""}`
            : `部署默认 ${stateData.defaultModel ?? ""}`
          : `${item.label} ${item.id} ${item.provider}`
      }
      itemToStringValue={(item: ModelOption) => item.id}
      isItemEqualToValue={(item: ModelOption, value: ModelOption) =>
        item.id === value.id
      }
      disabled={locked}
      onValueChange={(next: ModelOption | null) => {
        if (!next || next.missing) return;
        if (isThreadScopeActive && threadId) {
          if (next.id === (threadOverride.modelId ?? "")) return;
          syncThreadOverrideAccount(accountId);
          if (next.inherited || !next.id) {
            clearThreadModelOverride(threadId, {
              keepReasoningEffort: true,
              accountId,
            });
          } else {
            setThreadModelOverride(
              threadId,
              { modelId: next.id },
              accountId,
            );
          }
          onOpenChange(false);
          return;
        }

        if (next.id === (stateData.overrideModel ?? "")) {
          if (hasThreadModel && threadId) {
            syncThreadOverrideAccount(accountId);
            clearThreadModelOverride(threadId, {
              keepReasoningEffort: true,
              accountId,
            });
            onOpenChange(false);
          }
          return;
        }
        if (
          queryClient.isMutating({
            mutationKey: modelSelectionKeys.save(agentId),
          }) > 0
        )
          return;
        if (hasThreadModel && threadId) {
          syncThreadOverrideAccount(accountId);
          clearThreadModelOverride(threadId, {
            keepReasoningEffort: true,
            accountId,
          });
        }
        /*
         * 选完就关弹层，而失败原因只画在弹层页脚里——在输入框旁边换模型失败时，屏幕上什么都不说
         * （2026-10-20 清基线时发现）。失败补一条 toast，弹层关着也看得见。
         */
        save.mutate(next.id || null, {
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "模型没保存上，请重试。",
            ),
        });
        onOpenChange(false);
      }}
    >
      <ComboboxPrimitive.Trigger
        aria-label="模型选择"
        className={pillClassName}
        title={pillTitle}
        type="button"
      >
        <ModelPillContent
          badHealth={healthOf(effectiveProvider, catalogData) === "bad"}
          effectiveName={effectiveName}
          effectiveProvider={effectiveProvider}
          isThreadModelOverride={hasThreadModel}
          modelMissing={modelMissing}
          reasoningEffort={activeReasoningEffort}
          saving={saving}
        />
      </ComboboxPrimitive.Trigger>
      <ComboboxPrimitive.Portal>
        <ComboboxPrimitive.Positioner
          align="end"
          className="isolate z-popover"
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
                <IconSearch className="size-4 shrink-0 opacity-50" />
                <ComboboxPrimitive.Input
                  aria-label="搜索模型"
                  autoFocus
                  className="model-popover-input"
                  placeholder="搜索模型或提供方"
                />
                {refreshButton}
              </div>
            ) : null}
            {hasThreadScope && !setupRequired ? (
              <div
                className="mx-2.5 mb-1.5"
                data-testid="model-popover-scope-section"
              >
                <GlassTabs<ModelSwitchScope>
                  ariaLabel="模型切换作用域"
                  className="w-full"
                  items={scopeItems}
                  onValueChange={setScopeMode}
                  role="radiogroup"
                  size="sm"
                  tabClassName="flex-1 justify-center outline-none"
                  testId="model-scope-tabs"
                  value={effectiveScope}
                />
              </div>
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
            <ComboboxPrimitive.List className="model-popover-list" hidden={setupRequired}>
              {(group: ModelGroup) => (
                <ComboboxPrimitive.Group
                  className="model-popover-group"
                  items={group.items}
                  key={group.value}
                >
                  <ComboboxPrimitive.GroupLabel
                    className={group.value === "__default" ? "sr-only" : "model-popover-label"}
                  >
                    {group.value !== "__default" ? (
                      <ProviderMark className="model-provider-mark-sm" provider={group.value} />
                    ) : null}
                    <span className="truncate">{group.label}</span>
                    {group.health ? <HealthDot health={group.health} /> : null}
                  </ComboboxPrimitive.GroupLabel>
                  <ComboboxPrimitive.Collection>
                    {(item: ModelOption) => (
                      <ComboboxPrimitive.Item
                        className="model-popover-item"
                        disabled={item.missing}
                        key={item.id || "__inherit"}
                        title={item.id || inheritedModel}
                        value={item}
                      >
                        <span className="truncate">
                          {item.missing ? tailOf(item.id) : item.label || tailOf(item.id)}
                        </span>
                        {item.inherited || item.missing ? (
                          <span className="model-popover-sub truncate">
                            {item.missing ? "已不在模型列表中" : inheritedName}
                          </span>
                        ) : item.id === inheritedModel ? (
                          <span className="model-popover-sub">默认</span>
                        ) : null}
                        <ComboboxPrimitive.ItemIndicator className="model-popover-check">
                          <IconCheck className="size-4" />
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
            {footerError || setupRequired || catalogData?.stale || (!catalogData && catalogFetching) ? (
              <div className="model-popover-footer">
                {footerError ? (
                  <span className="min-w-0 break-words text-destructive [overflow-wrap:anywhere]" role="alert">
                    {footerError}
                  </span>
                ) : (
                  <span>
                    {setupRequired
                      ? "配置后刷新列表"
                      : catalogData?.stale
                        ? "网关暂不可用，显示上次列表"
                        : "正在加载模型列表…"}
                  </span>
                )}
                {setupRequired ? refreshButton : null}
              </div>
            ) : null}
          </ComboboxPrimitive.Popup>
        </ComboboxPrimitive.Positioner>
      </ComboboxPrimitive.Portal>
    </ComboboxPrimitive.Root>
  );
}
