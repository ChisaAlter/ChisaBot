import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { credentialKeys } from "@/lib/credentials/queries";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import { notifyModelSelectionChanged } from "@/lib/model-selection/sync";
import type {
  ModelDiscoverySubmission,
  ModelSettingsCurrent,
  ModelSettingsInput,
} from "./form";
import { modelSettingsKeys } from "./queries";

export type ModelConnectionResult = {
  ok: boolean;
  message: string;
  latencyMs: number;
};

export type DiscoveredModelItem = {
  id: string;
  label?: string;
  provider?: string;
  providerName?: string;
  contextWindow?: number;
};

export type ModelDiscoveryResult = {
  ok: boolean;
  models: DiscoveredModelItem[];
  message?: string;
  latencyMs: number;
};

export function saveModelSettingsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    gcTime: 0,
    meta: { suppressGlobalErrorToast: true },
    mutationFn: (input: ModelSettingsInput) =>
      client<ModelSettingsCurrent>("/api/admin/model-settings", "config", {
        method: "PUT",
        body: input,
        fallback: "无法保存模型设置。",
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(modelSettingsKeys.current, saved);
      notifyModelSelectionChanged();
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: modelSettingsKeys.current }),
        queryClient.invalidateQueries({ queryKey: credentialKeys.all }),
        queryClient.invalidateQueries({ queryKey: modelSelectionKeys.catalog }),
        queryClient.invalidateQueries({ queryKey: modelSelectionKeys.agents }),
      ]);
    },
  });
}

export async function testModelConnection(
  input: ModelSettingsInput,
): Promise<ModelConnectionResult> {
  const response = await client("/api/admin/model-settings/test", {
    method: "POST",
    body: input,
    fallback: "无法测试模型连接。",
  });
  return response.json();
}

export function testModelConnectionMutationOptions() {
  return mutationOptions({
    gcTime: 0,
    meta: { suppressGlobalErrorToast: true },
    mutationFn: (input: ModelSettingsInput) => testModelConnection(input),
  });
}

export async function discoverModels(
  input: ModelDiscoverySubmission,
): Promise<ModelDiscoveryResult> {
  const response = await client("/api/admin/model-settings/discover", {
    method: "POST",
    body: input,
    fallback: "无法获取模型列表，请直接手动输入模型 ID。",
  });
  return response.json();
}

export function discoverModelsMutationOptions() {
  return mutationOptions({
    gcTime: 0,
    meta: { suppressGlobalErrorToast: true },
    mutationFn: (input: ModelDiscoverySubmission) => discoverModels(input),
  });
}

/** 保存「备用模型」的响应：models 之外带保存时按目录核对的不可用清单（R4-2.7）。 */
export type FallbackModelsSaveResult = {
  models: string[];
  unavailable: string[];
  checked: boolean;
};

/** 保存「备用模型」顺序并通过 setQueryData + invalidateQueries 刷新服务器视图。 */
export function saveFallbackModelsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationFn: async (
      models: string[],
    ): Promise<FallbackModelsSaveResult> => {
      const response = await client("/api/admin/model-fallbacks", {
        method: "PUT",
        body: { models },
        fallback: "保存失败，请重试",
      });
      const parsed = (await response.json().catch(() => null)) as {
        models?: string[];
        unavailable?: string[];
        checked?: boolean;
      } | null;
      if (!parsed || !Array.isArray(parsed.models))
        throw new Error("保存失败，请重试");
      return {
        models: parsed.models,
        unavailable: Array.isArray(parsed.unavailable)
          ? parsed.unavailable
          : [],
        checked: parsed.checked === true,
      };
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(modelSettingsKeys.fallbacks, {
        models: saved.models,
      });
      return queryClient.invalidateQueries({
        queryKey: modelSettingsKeys.fallbacks,
      });
    },
  });
}

/** 保存「摘要模型」（null = 跟随主模型）并通过 setQueryData + invalidateQueries 刷新服务器视图。 */
export function saveHistorySummaryModelMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationFn: async (
      model: string | null,
    ): Promise<{ model: string | null }> => {
      const response = await client("/api/admin/history-summary-model", {
        method: "PUT",
        body: { model },
        fallback: "保存失败，请重试",
      });
      const parsed = (await response.json().catch(() => null)) as {
        model?: string | null;
      } | null;
      if (
        !parsed ||
        (parsed.model !== null && typeof parsed.model !== "string")
      )
        throw new Error("保存失败，请重试");
      return { model: parsed.model ?? null };
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(modelSettingsKeys.historySummary, saved);
      return queryClient.invalidateQueries({
        queryKey: modelSettingsKeys.historySummary,
      });
    },
  });
}
