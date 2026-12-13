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
} from "@/components/agents/model-picker";
import {
  FEEDBACK_PRESETS,
  useMutationFeedback,
} from "@/components/ui/async-action";
import { AsyncContent } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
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
  modelMissing: boolean;
  effectiveProvider: string;
  effectiveName: string;
  pillClassName: string;
  pillTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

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
  modelMissing,
  effectiveProvider,
  effectiveName,
  pillClassName,
  pillTitle,
  open,
  onOpenChange,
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

  const groups = useMemo((): ModelGroup[] => {
    const result: ModelGroup[] = [];
    const head: ModelOption[] = [
      { id: "", label: "部署默认", provider: "", inherited: true },
    ];
    if (
      stateData.overrideModel &&
      !models.some((item) => item.id === stateData.overrideModel)
    ) {
      head.push({
        id: stateData.overrideModel,
        label: stateData.overrideModel,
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
  }, [models, stateData.overrideModel, catalogData]);

  const allOptions = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );
  const selected =
    allOptions.find((item) => item.id === (stateData.overrideModel ?? "")) ??
    null;

  const footerError =
    save.error?.message ??
    (catalogData
      ? (activeRefreshError?.message ?? catalogError?.message)
      : undefined);

  return (
    <ComboboxPrimitive.Root
      items={groups}
      value={selected}
      open={open}
      onOpenChange={onOpenChange}
      itemToStringLabel={(item: ModelOption) =>
        item.inherited
          ? `部署默认 ${stateData.defaultModel ?? ""}`
          : `${item.label} ${item.id} ${item.provider}`
      }
      itemToStringValue={(item: ModelOption) => item.id}
      isItemEqualToValue={(item: ModelOption, value: ModelOption) =>
        item.id === value.id
      }
      disabled={locked}
      onValueChange={(next: ModelOption | null) => {
        if (!next || next.missing || next.id === (stateData.overrideModel ?? ""))
          return;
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
          modelMissing={modelMissing}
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
            data-surface="elevated"
          >
            <div className="model-popover-search">
              <IconSearch className="size-4 shrink-0 opacity-50" />
              <ComboboxPrimitive.Input
                aria-label="搜索模型"
                autoFocus
                className="model-popover-input"
                placeholder="搜索模型或提供方…"
              />
            </div>
            {catalogBanner ? (
              <ModelCatalogBanner
                banner={catalogBanner}
                className="mx-2.5 mb-1.5 rounded-xl"
                isAdmin={isAdmin}
                onNavigate={() => onOpenChange(false)}
              />
            ) : null}
            <ComboboxPrimitive.Empty className="model-popover-empty">
              没有匹配的模型
            </ComboboxPrimitive.Empty>
            <ComboboxPrimitive.List className="model-popover-list">
              {(group: ModelGroup) => (
                <ComboboxPrimitive.Group
                  className="model-popover-group"
                  items={group.items}
                  key={group.value}
                >
                  <ComboboxPrimitive.GroupLabel className="model-popover-label">
                    {group.value === "__default" ? (
                      group.label
                    ) : (
                      <>
                        <ProviderMark
                          className="model-provider-mark-sm"
                          provider={group.value}
                        />
                        <span className="truncate">{group.label}</span>
                        {group.health ? (
                          <HealthDot health={group.health} />
                        ) : null}
                        {group.value !== "__default" &&
                        group.label.toLowerCase() !==
                          group.value.toLowerCase() ? (
                          <span className="model-popover-label-id">
                            {group.value}
                          </span>
                        ) : null}
                      </>
                    )}
                  </ComboboxPrimitive.GroupLabel>
                  <ComboboxPrimitive.Collection>
                    {(item: ModelOption) => (
                      <ComboboxPrimitive.Item
                        className="model-popover-item"
                        disabled={item.missing}
                        key={item.id || "__inherit"}
                        value={item}
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">
                              {item.inherited
                                ? "部署默认"
                                : item.missing
                                  ? tailOf(item.id)
                                  : item.label || tailOf(item.id)}
                            </span>
                            {/* 「默认」标签从输入框的按钮挪到这里：标出部署默认指向的那个模型。 */}
                            {!item.inherited &&
                            !item.missing &&
                            item.id &&
                            item.id === stateData.defaultModel ? (
                              <span className="model-pill-tag">默认</span>
                            ) : null}
                          </span>
                          <span className="model-popover-sub truncate">
                            {item.inherited
                              ? stateData.defaultModel
                              : item.missing
                                ? "已不在模型列表中"
                                : item.id}
                          </span>
                        </span>
                        <ComboboxPrimitive.ItemIndicator className="model-popover-check">
                          <IconCheck className="size-4" />
                        </ComboboxPrimitive.ItemIndicator>
                      </ComboboxPrimitive.Item>
                    )}
                  </ComboboxPrimitive.Collection>
                </ComboboxPrimitive.Group>
              )}
            </ComboboxPrimitive.List>
            <div className="model-popover-footer flex-wrap">
              {footerError ? (
                <span
                  className="min-w-0 flex-[1_1_11rem] break-words text-destructive [overflow-wrap:anywhere]"
                  role="alert"
                >
                  {footerError}
                </span>
              ) : (
                <span className="min-w-0 flex-1 truncate">
                  {catalogData
                    ? `${catalogData.source === "magpie" ? "Magpie · " : ""}共 ${models.length} 个模型${catalogData.stale ? " · 网关暂不可用，显示上次列表" : " · 下一轮生效"}`
                    : catalogFetching || refreshing
                      ? "正在加载模型列表…"
                      : "模型列表暂不可用 · 点刷新重试"}
                </span>
              )}
              <button
                aria-busy={refreshState === "pending" || undefined}
                className="model-popover-refresh async-raw"
                data-btn-state={refreshState}
                disabled={saving || refreshing}
                onClick={() => refresh.mutate()}
                title="刷新模型列表"
                type="button"
              >
                <AsyncContent
                  labels={FEEDBACK_PRESETS.refresh}
                  state={refreshState}
                >
                  <IconRefresh className="size-3.5" />
                  {"刷新"}
                </AsyncContent>
              </button>
            </div>
          </ComboboxPrimitive.Popup>
        </ComboboxPrimitive.Positioner>
      </ComboboxPrimitive.Portal>
    </ComboboxPrimitive.Root>
  );
}
