import {
  skipToken,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { useExternalConnection } from "@/hooks";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { objectConnectionKey } from "@/lib/connection-key";
import type { ModelCatalog } from "../../../../shared/model-selection";
import { refreshModelsMutationOptions } from "./mutations";
import { modelSelectionKeys } from "./queries";
import { listenForModelSelectionChanges } from "./sync";

export type ModelCatalogSnapshot = {
  data: ModelCatalog | undefined;
  dataUpdatedAt: number;
  error: Error | null;
  isFetching: boolean;
};

export type ModelCatalogBannerState = {
  tone: "error" | "empty";
  message: string;
};

export function useModelSelectionSaving(agentId: string) {
  return useIsMutating({ mutationKey: modelSelectionKeys.save(agentId) }) > 0;
}

export function useModelCatalogRefreshing() {
  return useIsMutating({ mutationKey: modelSelectionKeys.refresh }) > 0;
}

export function useModelSelectionSync() {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    listenForModelSelectionChanges(queryClient),
  );
}

/** 响应式读取当前已加载用户的管理员角色，不触发额外请求也不引入 auth/queries 分包环。 */
export function useIsModelAdmin(): boolean {
  const { data } = useQuery<AuthenticatedUser | null>({
    queryKey: authKeys.currentUser(),
    queryFn: skipToken,
  });
  return data?.role === "admin";
}

/** 仅在弹层从关闭转为打开、且目录处于失败且空闲状态时触发一次自动重试，防止重入循环。 */
export function shouldRefetchCatalogOnOpen(params: {
  wasOpen: boolean;
  nextOpen: boolean;
  isError: boolean;
  isFetching: boolean;
  isRefreshing: boolean;
}): boolean {
  return (
    params.nextOpen &&
    !params.wasOpen &&
    params.isError &&
    !params.isFetching &&
    !params.isRefreshing
  );
}

/**
 * 统一判定目录刷新错误是否仍有效（后续任一目录查询成功即自动清除，不受服务端时钟偏差影响），
 * 并产出弹层内的失败/空目录提示状态。
 */
export function resolveModelCatalogFeedback(params: {
  catalog: ModelCatalogSnapshot;
  catalogDataUpdateCount: number;
  refreshError: Error | null;
  refreshSubmittedAt: number;
  refreshBaselineUpdateCount: number | null;
  refreshing: boolean;
  isAdmin: boolean;
}): {
  activeRefreshError: Error | null;
  catalogBanner: ModelCatalogBannerState | null;
  hasCatalogError: boolean;
} {
  const {
    catalog,
    catalogDataUpdateCount,
    refreshError,
    refreshSubmittedAt,
    refreshBaselineUpdateCount,
    refreshing,
    isAdmin,
  } = params;
  const activeRefreshError = !refreshError
    ? null
    : !catalog.data
      ? refreshError
      : refreshBaselineUpdateCount !== null
        ? catalogDataUpdateCount > refreshBaselineUpdateCount
          ? null
          : refreshError
        : catalog.dataUpdatedAt < refreshSubmittedAt
          ? refreshError
          : null;
  const hasCatalogError = Boolean(activeRefreshError || catalog.error);

  let catalogBanner: ModelCatalogBannerState | null = null;
  if (!catalog.isFetching && !refreshing) {
    if (!catalog.data) {
      const errorMessage =
        activeRefreshError?.message ?? catalog.error?.message;
      if (errorMessage) {
        catalogBanner = { tone: "error", message: errorMessage };
      }
    } else if (catalog.data.configured === false) {
      catalogBanner = {
        tone: "empty",
        message: isAdmin
          ? "尚未配置模型密钥，请先在模型设置中保存接口配置。"
          : "管理员尚未配置模型密钥，请联系管理员配置。",
      };
    } else if (catalog.data.models.length === 0) {
      catalogBanner = {
        tone: "empty",
        message: isAdmin
          ? "当前模型列表为空，请刷新或在模型设置中检查接口配置。"
          : "当前模型列表为空，请刷新或联系管理员检查模型配置。",
      };
    }
  }

  return {
    activeRefreshError,
    catalogBanner,
    hasCatalogError,
  };
}

export function useModelCatalogRefresh(catalog: ModelCatalogSnapshot) {
  const queryClient = useQueryClient();
  const isAdmin = useIsModelAdmin();
  const [errorBaselineUpdateCount, setErrorBaselineUpdateCount] = useState<
    number | null
  >(null);
  const refresh = useMutation({
    ...refreshModelsMutationOptions(queryClient),
    onError: () => {
      setErrorBaselineUpdateCount(
        queryClient.getQueryState(modelSelectionKeys.catalog)
          ?.dataUpdateCount ?? 0,
      );
    },
  });
  const refreshing = useModelCatalogRefreshing();
  const catalogDataUpdateCount =
    queryClient.getQueryState(modelSelectionKeys.catalog)?.dataUpdateCount ?? 0;
  const feedback = resolveModelCatalogFeedback({
    catalog,
    catalogDataUpdateCount,
    refreshError: refresh.error,
    refreshSubmittedAt: refresh.submittedAt,
    refreshBaselineUpdateCount: errorBaselineUpdateCount,
    refreshing,
    isAdmin,
  });
  return {
    isAdmin,
    refresh,
    refreshing,
    ...feedback,
  };
}
