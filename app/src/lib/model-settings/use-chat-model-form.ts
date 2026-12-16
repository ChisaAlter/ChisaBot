import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelDiscoveryStatus } from "@/components/settings/model-discovery-field";
import {
  type ModelSettingsCurrent,
  type ModelSettingsDraft,
  type ModelSettingsErrors,
  modelDiscoveryInput,
  modelDiscoveryValidation,
  modelSettingsInput,
  modelSettingsValidation,
  type PooledKeyDraft,
  pooledKeyDraftsFromCurrent,
} from "./form";
import {
  type DiscoveredModelItem,
  discoverModelsMutationOptions,
  type ModelConnectionResult,
  saveModelSettingsMutationOptions,
  testModelConnectionMutationOptions,
} from "./mutations";
import {
  applyModelPresetToDraft,
  findMatchingModelPreset,
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "./presets";

export const EMPTY_CURRENT_MODEL: ModelSettingsCurrent = {
  provider: "openai",
  model: "",
  baseUrl: "",
  useApiKey: false,
  hasApiKey: false,
  source: "environment",
};

export type ChatModelFeedback = {
  ok: boolean;
  message: string;
};

function markPooledKeysRemoved(
  pooledKeys?: readonly PooledKeyDraft[],
): PooledKeyDraft[] {
  return (pooledKeys ?? [])
    .filter(
      (entry): entry is Extract<PooledKeyDraft, { kind: "existing" }> =>
        entry.kind === "existing",
    )
    .map((entry) => ({ ...entry, newApiKey: "", removed: true }));
}

export function draftFromModelConfig(
  config: ModelSettingsCurrent,
): ModelSettingsDraft {
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    useApiKey: config.useApiKey,
    apiKey: "",
    pooledKeys: pooledKeyDraftsFromCurrent(config.pooledKeys),
  };
}

function hasConfiguredModel(config: ModelSettingsCurrent | undefined): boolean {
  if (!config) return false;
  return Boolean(config.baseUrl.trim() || config.model.trim());
}

function initialDraftState(
  config: ModelSettingsCurrent | undefined,
  fallbackToFirstPreset: boolean,
): { draft: ModelSettingsDraft; presetId: string | undefined } {
  if (config && (hasConfiguredModel(config) || !fallbackToFirstPreset)) {
    return {
      draft: draftFromModelConfig(config),
      presetId: findMatchingModelPreset(config.provider, config.baseUrl)?.id,
    };
  }
  if (fallbackToFirstPreset) {
    const firstPreset = MODEL_PROVIDER_PRESETS[0];
    return {
      draft: {
        provider: firstPreset.provider,
        baseUrl: firstPreset.baseUrl,
        model: firstPreset.defaultModel,
        useApiKey: firstPreset.useApiKey,
        apiKey: "",
        pooledKeys: pooledKeyDraftsFromCurrent(config?.pooledKeys),
      },
      presetId: firstPreset.id,
    };
  }
  return {
    draft: draftFromModelConfig(EMPTY_CURRENT_MODEL),
    presetId: findMatchingModelPreset(
      EMPTY_CURRENT_MODEL.provider,
      EMPTY_CURRENT_MODEL.baseUrl,
    )?.id,
  };
}

export type UseChatModelFormOptions = {
  /** Live saved configuration from `modelSettingsQueryOptions()`. */
  savedConfig?: ModelSettingsCurrent;
  /**
   * When true and `savedConfig` has empty `baseUrl` and `model`, seed the draft
   * with the first provider preset so first-run setup starts with sensible defaults.
   */
  fallbackToFirstPreset?: boolean;
  /** Optional callback fired whenever the user edits any field or picks a preset. */
  onUserChange?: () => void;
};

export function useChatModelForm(options: UseChatModelFormOptions = {}) {
  const { savedConfig, fallbackToFirstPreset = false, onUserChange } = options;
  const queryClient = useQueryClient();
  const saveModel = useMutation(saveModelSettingsMutationOptions(queryClient));
  const testModel = useMutation(testModelConnectionMutationOptions());
  const discoverModel = useMutation(discoverModelsMutationOptions());

  const [current, setCurrent] = useState<ModelSettingsCurrent>(
    () => savedConfig ?? EMPTY_CURRENT_MODEL,
  );
  const [draft, setDraft] = useState<ModelSettingsDraft>(
    () => initialDraftState(savedConfig, fallbackToFirstPreset).draft,
  );
  const [presetId, setPresetId] = useState<string | undefined>(
    () => initialDraftState(savedConfig, fallbackToFirstPreset).presetId,
  );
  const [errors, setErrors] = useState<ModelSettingsErrors>({});
  const [feedback, setFeedback] = useState<ChatModelFeedback | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<
    DiscoveredModelItem[]
  >([]);
  const [discoveryStatus, setDiscoveryStatus] = useState<ModelDiscoveryStatus>({
    kind: "idle",
  });
  const [comboboxOpen, setComboboxOpen] = useState(false);

  const discoverSeqRef = useRef(0);
  const userEditedRef = useRef(false);
  const onUserChangeRef = useRef(onUserChange);
  onUserChangeRef.current = onUserChange;

  const resetDiscovery = useCallback(() => {
    discoverSeqRef.current += 1;
    setDiscoveredModels([]);
    setDiscoveryStatus({ kind: "idle" });
    setComboboxOpen(false);
  }, []);

  const syncToConfig = useCallback(
    (config: ModelSettingsCurrent) => {
      const next = initialDraftState(config, fallbackToFirstPreset);
      userEditedRef.current = false;
      setCurrent(config);
      setDraft(next.draft);
      setPresetId(next.presetId);
      setErrors({});
      setFeedback(null);
      resetDiscovery();
    },
    [fallbackToFirstPreset, resetDiscovery],
  );

  // Hydrate asynchronously when savedConfig arrives before the user has started editing.
  useEffect(() => {
    if (!savedConfig) return;
    setCurrent(savedConfig);
    if (!userEditedRef.current) {
      const next = initialDraftState(savedConfig, fallbackToFirstPreset);
      setDraft(next.draft);
      setPresetId(next.presetId);
    }
  }, [savedConfig, fallbackToFirstPreset]);

  const activePreset =
    MODEL_PROVIDER_PRESETS.find((preset) => preset.id === presetId) ??
    findMatchingModelPreset(draft.provider, draft.baseUrl);
  const busy = saveModel.isPending || testModel.isPending;

  const applyPreset = useCallback(
    (preset: ModelProviderPreset) => {
      const isDifferentPreset = preset.id !== presetId;
      userEditedRef.current = true;
      setPresetId(preset.id);
      setDraft((previous) => {
        const next = applyModelPresetToDraft(previous, preset);
        return {
          ...next,
          pooledKeys: next.useApiKey
            ? pooledKeyDraftsFromCurrent(current.pooledKeys)
            : markPooledKeysRemoved(previous.pooledKeys),
        };
      });
      setErrors({});
      setFeedback(null);
      onUserChangeRef.current?.();
      if (isDifferentPreset) resetDiscovery();
    },
    [current.pooledKeys, presetId, resetDiscovery],
  );

  const updateField = useCallback(
    <Key extends keyof ModelSettingsDraft>(
      key: Key,
      value: ModelSettingsDraft[Key],
    ) => {
      const nextProvider =
        key === "provider"
          ? (value as ModelSettingsDraft["provider"])
          : draft.provider;
      const nextBaseUrl =
        key === "baseUrl" ? (value as string) : draft.baseUrl;
      userEditedRef.current = true;
      setDraft((previous) => ({
        ...previous,
        [key]: value,
        ...(key === "useApiKey"
          ? value
            ? { pooledKeys: pooledKeyDraftsFromCurrent(current.pooledKeys) }
            : {
                apiKey: "",
                pooledKeys: markPooledKeysRemoved(previous.pooledKeys),
              }
          : {}),
      }));
      if (key === "baseUrl" || key === "provider") {
        setPresetId(findMatchingModelPreset(nextProvider, nextBaseUrl)?.id);
      }
      setErrors({});
      setFeedback(null);
      onUserChangeRef.current?.();
      if (key === "baseUrl" || key === "provider" || key === "useApiKey") {
        resetDiscovery();
      }
    },
    [current.pooledKeys, draft.baseUrl, draft.provider, resetDiscovery],
  );

  const validate = useCallback((): ModelSettingsErrors => {
    const nextErrors = modelSettingsValidation(draft, current);
    setErrors(nextErrors);
    return nextErrors;
  }, [draft, current]);

  const handleDiscover = useCallback(async () => {
    if (busy || discoverModel.isPending) return;
    const validation = modelDiscoveryValidation(draft, current);
    setErrors(validation);
    if (Object.keys(validation).length > 0) return;

    const seq = ++discoverSeqRef.current;
    setDiscoveryStatus({ kind: "loading" });
    try {
      const result = await discoverModel.mutateAsync(
        modelDiscoveryInput(draft),
      );
      if (discoverSeqRef.current !== seq) return;
      if (!result.ok) {
        setDiscoveryStatus({
          kind: "error",
          message:
            result.message || "无法获取模型列表，请直接手动输入模型 ID。",
        });
        return;
      }
      setDiscoveredModels(result.models);
      if (result.models.length === 0) {
        setDiscoveryStatus({
          kind: "empty",
          message: "接口未返回可用模型，请直接手动输入模型 ID。",
        });
        setComboboxOpen(false);
      } else {
        setDiscoveryStatus({ kind: "loaded", count: result.models.length });
        setComboboxOpen(true);
      }
    } catch (error) {
      if (discoverSeqRef.current !== seq) return;
      setDiscoveryStatus({
        kind: "error",
        message:
          error instanceof Error
            ? error.message
            : "无法获取模型列表，请直接手动输入模型 ID。",
      });
    }
  }, [busy, current, discoverModel, draft]);

  const runTest =
    useCallback(async (): Promise<ModelConnectionResult | null> => {
      if (busy) return null;
      const validation = modelSettingsValidation(draft, current);
      setErrors(validation);
      setFeedback(null);
      if (Object.keys(validation).length > 0) return null;

      try {
        const result = await testModel.mutateAsync(
          modelSettingsInput(draft, { includePooledKeys: false }),
        );
        setFeedback({
          ok: result.ok,
          message: `${result.message}${result.ok ? `（${Math.round(result.latencyMs)} 毫秒）` : ""}`,
        });
        return result;
      } catch (error) {
        setFeedback({
          ok: false,
          message:
            error instanceof Error ? error.message : "无法测试模型连接。",
        });
        return null;
      }
    }, [busy, current, draft, testModel]);

  const runSave =
    useCallback(async (): Promise<ModelSettingsCurrent | null> => {
      if (busy) return null;
      const validation = modelSettingsValidation(draft, current);
      setErrors(validation);
      setFeedback(null);
      if (Object.keys(validation).length > 0) return null;

      try {
        const saved = await saveModel.mutateAsync(
          modelSettingsInput(draft, { includePooledKeys: false }),
        );
        userEditedRef.current = false;
        setCurrent(saved);
        setDraft(draftFromModelConfig(saved));
        setPresetId(findMatchingModelPreset(saved.provider, saved.baseUrl)?.id);
        setFeedback(null);
        return saved;
      } catch (error) {
        setFeedback({
          ok: false,
          message:
            error instanceof Error ? error.message : "无法保存模型设置。",
        });
        return null;
      }
    }, [busy, current, draft, saveModel]);

  return {
    current,
    setCurrent,
    draft,
    setDraft,
    presetId,
    setPresetId,
    activePreset,
    errors,
    setErrors,
    feedback,
    setFeedback,
    discoveredModels,
    discoveryStatus,
    comboboxOpen,
    setComboboxOpen,
    busy,
    saving: saveModel.isPending,
    testing: testModel.isPending,
    discovering: discoverModel.isPending,
    saveModel,
    testModel,
    discoverModel,
    resetDiscovery,
    syncToConfig,
    applyPreset,
    updateField,
    validate,
    handleDiscover,
    runTest,
    runSave,
  };
}

export type ChatModelFormController = ReturnType<typeof useChatModelForm>;
