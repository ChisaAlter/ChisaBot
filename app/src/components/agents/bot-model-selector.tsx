import { IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useMemo, useState } from "react";
import {
  AdminModelsLink,
  ModelCatalogBanner,
} from "@/components/agents/model-picker";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { useT } from "@/lib/i18n";
import {
  shouldRefetchCatalogOnOpen,
  useModelCatalogRefresh,
  useModelSelectionSaving,
  useModelSelectionSync,
} from "@/lib/model-selection/hooks";
import { saveAgentModelMutationOptions } from "@/lib/model-selection/mutations";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
  modelSelectionKeys,
} from "@/lib/model-selection/queries";
import {
  type ModelCatalogEntry,
  modelMissingFromCatalog,
} from "../../../../shared/model-selection";

type ModelOption = ModelCatalogEntry & { missing?: boolean };

const labelOf = (option: ModelOption) =>
  !option.id
    ? option.label
    : option.label === option.id
      ? option.id
      : `${option.label} · ${option.id}`;

/**
 * Settings row for editing this BOT's saved model; no connection credential reaches here.
 * The chat composer imports `ModelPicker` directly so settings combobox UI stays out of chat bundles.
 */
function BotModelSelectorImpl({
  agentId,
  disabled = false,
  bare = false,
}: {
  agentId: string;
  disabled?: boolean;
  /** 只要选择框（资料页的设置行自己有标题和说明，DESIGN.md §47）。 */
  bare?: boolean;
}) {
  return (
    <BotModelSettingsRow
      agentId={agentId}
      bare={bare}
      disabled={disabled}
      key={agentId}
    />
  );
}

function BotModelSettingsRow({
  agentId,
  disabled = false,
  bare = false,
}: {
  agentId: string;
  disabled?: boolean;
  bare?: boolean;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const state = useQuery(agentModelQueryOptions(agentId));
  const catalog = useQuery(modelCatalogQueryOptions());
  const save = useMutation(saveAgentModelMutationOptions(queryClient, agentId));
  const saving = useModelSelectionSaving(agentId);
  const {
    isAdmin,
    refresh,
    refreshing,
    activeRefreshError,
    catalogBanner,
    hasCatalogError,
  } = useModelCatalogRefresh({
    data: catalog.data,
    dataUpdatedAt: catalog.dataUpdatedAt,
    error: catalog.error,
    isFetching: catalog.isFetching,
  });
  useModelSelectionSync();

  const options = useMemo((): ModelOption[] => {
    const models: ModelOption[] = catalog.data?.models ?? [];
    if (!state.data) return models;
    // 部署默认那一项显示模型的名字（目录里的 label），不是原始 id（C8，DESIGN.md §71.4）。
    const defaultName =
      models.find((item) => item.id === state.data?.defaultModel)?.label ||
      state.data.defaultModel;
    const inherited: ModelOption = {
      id: "",
      label: `部署默认（${defaultName}）`,
      provider: "",
    };
    if (
      state.data.overrideModel &&
      !models.some((item) => item.id === state.data?.overrideModel)
    ) {
      return [
        inherited,
        {
          id: state.data.overrideModel,
          label: state.data.overrideModel,
          provider: "",
          ...(catalog.data && catalog.data.configured !== false
            ? { missing: true }
            : {}),
        },
        ...models,
      ];
    }
    return [inherited, ...models];
  }, [catalog.data, state.data]);

  const selected =
    options.find((item) => item.id === (state.data?.overrideModel ?? "")) ??
    null;
  const selectedLabel = selected ? labelOf(selected) : "";
  const modelMissing =
    Boolean(state.data?.available) &&
    modelMissingFromCatalog(state.data, catalog.data);
  const catalogApplicable = state.data?.available !== false;
  const inlineError =
    save.error?.message ??
    (catalogApplicable
      ? (activeRefreshError?.message ?? catalog.error?.message)
      : undefined) ??
    state.error?.message;
  const showAdminModelsLink =
    isAdmin && catalogApplicable && !save.error && hasCatalogError;

  if (state.isPending) {
    return (
      <p className="py-1 text-xs text-muted-foreground" role="status">
        加载模型设置…
      </p>
    );
  }
  if (!state.data) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p
          className="min-w-0 flex-[1_1_12rem] break-words text-xs text-destructive [overflow-wrap:anywhere]"
          role="alert"
        >
          {state.error?.message ?? "无法加载模型设置。"}
        </p>
        <Button
          className="shrink-0"
          onClick={() => void state.refetch()}
          size="xs"
          type="button"
          variant="ghost"
        >
          重试
        </Button>
      </div>
    );
  }

  const selectorDisabled =
    disabled || saving || !state.data.available || !state.data.canManage;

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

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        {bare ? null : (
          <span className="shrink-0 text-xs text-muted-foreground">模型</span>
        )}
        <Combobox
          disabled={selectorDisabled}
          isItemEqualToValue={(item: ModelOption, value: ModelOption) =>
            item.id === value.id
          }
          items={options}
          itemToStringLabel={labelOf}
          itemToStringValue={(item: ModelOption) => item.id}
          onOpenChange={handleOpenChange}
          onValueChange={(next) => {
            if (
              !next ||
              next.missing ||
              next.id === (state.data?.overrideModel ?? "")
            ) {
              return;
            }
            if (
              queryClient.isMutating({
                mutationKey: modelSelectionKeys.save(agentId),
              }) > 0
            ) {
              return;
            }
            save.mutate(next.id || null);
            setOpen(false);
          }}
          open={open}
          value={selected}
        >
          <Button
            aria-label={t("modelPicker.aria")}
            className="min-w-0 flex-1 justify-between"
            disabled={selectorDisabled}
            nativeButton
            render={<ComboboxTrigger />}
            size="sm"
            title={selectedLabel}
            type="button"
            variant="outline"
          >
            <span className="truncate">
              {state.data.available ? selectedLabel : t("modelPicker.externalBot")}
            </span>
          </Button>
          <ComboboxContent
            className="min-w-64 max-w-[min(34rem,calc(100vw-2rem))]"
            side="top"
          >
            <ComboboxInput
              aria-label={t("modelPicker.searchModels")}
              className="w-full"
              placeholder={t("modelPicker.searchPlaceholder")}
              showTrigger={false}
            />
            {!catalog.data && (catalog.isFetching || refreshing) ? (
              <p
                className="px-2.5 py-1.5 text-xs text-muted-foreground"
                role="status"
              >
                正在加载模型列表…
              </p>
            ) : null}
            {catalogBanner ? (
              <ModelCatalogBanner
                banner={catalogBanner}
                className="mx-1.5 mt-1.5 rounded-lg px-2.5 py-1.5"
                isAdmin={isAdmin}
                onNavigate={() => setOpen(false)}
              />
            ) : null}
            <ComboboxEmpty>没有匹配的模型</ComboboxEmpty>
            <ComboboxList>
              {(item: ModelOption) => (
                <ComboboxItem
                  disabled={item.missing}
                  key={item.id || "__inherit"}
                  value={item}
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate" title={labelOf(item)}>
                      {labelOf(item)}
                    </span>
                    {item.provider ? (
                      <span className="text-xs text-muted-foreground">
                        {item.providerName ?? item.provider}
                      </span>
                    ) : null}
                  </div>
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <Button
          aria-label="刷新模型列表"
          disabled={
            disabled ||
            saving ||
            !state.data.available ||
            (refreshing && refresh.status !== "pending")
          }
          mutation={refresh}
          onClick={() => refresh.mutate()}
          size="icon-xs"
          title="刷新模型列表"
          type="button"
          variant="ghost"
        >
          <IconRefresh />
        </Button>
        {state.data.available &&
        catalog.data &&
        catalog.data.configured !== false &&
        !bare ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {catalog.data.models.length} 个模型
          </span>
        ) : null}
      </div>
      {saving ? (
        <p className="pt-1 text-xs text-muted-foreground" role="status">
          正在保存模型…
        </p>
      ) : null}
      {modelMissing ? (
        <p
          className="pt-1 break-words text-xs text-destructive [overflow-wrap:anywhere]"
          role="alert"
        >
          当前模型 {state.data.model} 已不可用，请重新选择。
        </p>
      ) : null}
      {inlineError ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-1">
          <p
            className="min-w-0 flex-[1_1_12rem] break-words text-xs text-destructive [overflow-wrap:anywhere]"
            role="alert"
          >
            {inlineError}
          </p>
          {showAdminModelsLink ? (
            <AdminModelsLink className="text-xs" />
          ) : null}
        </div>
      ) : null}
      {!state.data.available ? (
        <p className="pt-1 text-xs text-muted-foreground">
          {t("modelPicker.externalManaged")}
        </p>
      ) : !saving && !bare ? (
        <p className="pt-1 text-xs text-muted-foreground">
          {state.data.canManage
            ? "与聊天输入框同步，下一轮使用所选模型。"
            : "只有此机器人的拥有者或管理员可以更改模型。"}
        </p>
      ) : null}
    </div>
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
BotModelSelectorImpl.displayName = "BotModelSelector";
export const BotModelSelector = memo(BotModelSelectorImpl);
