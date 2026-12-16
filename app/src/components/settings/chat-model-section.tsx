import { IconBrain, IconCheck, IconKey } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { ChatModelFormFields } from "@/components/settings/chat-model-form";
import { PooledApiKeysDialog } from "@/components/settings/pooled-api-keys";
import {
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  type ModelSettingsCurrent,
  modelSettingsInput,
  modelSettingsValidation,
  type PooledKeyDraft,
  pooledKeyDraftKey,
  pooledKeyDraftsFromCurrent,
  pooledKeysSaveValidation,
} from "@/lib/model-settings/form";
import { MODEL_PROVIDER_PRESETS } from "@/lib/model-settings/presets";
import { useChatModelForm } from "@/lib/model-settings/use-chat-model-form";

export function ChatModelSection({
  config,
  initialOpen = false,
  initialPresetId,
  onSearchConsumed,
}: {
  config: ModelSettingsCurrent;
  initialOpen?: boolean;
  initialPresetId?: string;
  onSearchConsumed?: () => void;
}) {
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [chatDialogOpen, setChatDialogOpen] = useState(
    () => initialOpen || Boolean(initialPresetId) || !config.model.trim(),
  );
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const nextPooledKeyRef = useRef(0);
  const autoOpenedRef = useRef(false);
  const consumedSearchKeyRef = useRef<string | null>(null);
  const onSearchConsumedRef = useRef(onSearchConsumed);
  onSearchConsumedRef.current = onSearchConsumed;

  const form = useChatModelForm({
    savedConfig: config,
    onUserChange: () => setSavedNotice(null),
  });
  const {
    draft,
    errors,
    setErrors,
    feedback,
    setFeedback,
    busy,
    saveModel: save,
    testModel: testConnection,
    syncToConfig,
    applyPreset,
    updateField: change,
  } = form;
  const applyPresetRef = useRef(applyPreset);
  applyPresetRef.current = applyPreset;

  useEffect(() => {
    const hasSearchHandoff = initialOpen || Boolean(initialPresetId);
    if (hasSearchHandoff) {
      const handoffKey = `${initialOpen ? "1" : "0"}:${initialPresetId ?? ""}`;
      if (consumedSearchKeyRef.current === handoffKey) return;
      consumedSearchKeyRef.current = handoffKey;
      autoOpenedRef.current = true;
      setChatDialogOpen(true);
      if (initialPresetId) {
        const matched = MODEL_PROVIDER_PRESETS.find(
          (preset) => preset.id === initialPresetId,
        );
        if (matched) {
          applyPresetRef.current(matched);
        }
      }
      onSearchConsumedRef.current?.();
      return;
    }
    consumedSearchKeyRef.current = null;
    if (!autoOpenedRef.current && !config.model.trim()) {
      autoOpenedRef.current = true;
      setChatDialogOpen(true);
    }
  }, [config.model, initialOpen, initialPresetId]);

  function syncDraftToCurrent() {
    syncToConfig(config);
  }

  function openChatDialog() {
    syncDraftToCurrent();
    saveAction.reset();
    testAction.reset();
    setChatDialogOpen(true);
  }

  function closeChatDialog() {
    setChatDialogOpen(false);
    syncDraftToCurrent();
    saveAction.reset();
    testAction.reset();
  }

  function closePoolDialog() {
    setPoolDialogOpen(false);
    syncDraftToCurrent();
    savePoolAction.reset();
  }

  function addPooledKey() {
    nextPooledKeyRef.current += 1;
    const clientKey = `new-${nextPooledKeyRef.current}`;
    change("pooledKeys", [
      ...(draft.pooledKeys ?? []),
      { kind: "new", clientKey, label: "", apiKey: "" },
    ]);
  }

  function updatePooledKey(
    entryKey: string,
    updater: (entry: PooledKeyDraft) => PooledKeyDraft,
  ) {
    change(
      "pooledKeys",
      (draft.pooledKeys ?? []).map((entry) =>
        pooledKeyDraftKey(entry) === entryKey ? updater(entry) : entry,
      ),
    );
  }

  function removeNewPooledKey(clientKey: string) {
    change(
      "pooledKeys",
      (draft.pooledKeys ?? []).filter(
        (entry) => !(entry.kind === "new" && entry.clientKey === clientKey),
      ),
    );
  }

  const saveAction = useAsyncAction(() => submit("save", "chat"), {
    errorToast: false,
  });
  const savePoolAction = useAsyncAction(() => submit("save", "pool"), {
    errorToast: false,
  });
  const testAction = useAsyncAction(() => submit("test", "chat"), {
    errorToast: false,
  });

  async function submit(
    action: "save" | "test",
    scope: "chat" | "pool",
  ): Promise<boolean> {
    if (busy) return false;
    if (scope === "pool") {
      const { errors: poolErrors, summaryError } = pooledKeysSaveValidation(
        draft,
        config,
      );
      setErrors(poolErrors);
      if (summaryError) {
        setFeedback({ ok: false, message: summaryError });
        throw new Error(summaryError);
      }
      setFeedback(null);
    } else {
      const validation = modelSettingsValidation(draft, config);
      setErrors(validation);
      setFeedback(null);
      if (Object.keys(validation).length) {
        throw new Error("请先修正标出的字段");
      }
    }
    const input = modelSettingsInput(draft, {
      includePooledKeys: scope === "pool",
    });
    try {
      if (action === "test") {
        const result = await testConnection.mutateAsync(input);
        setFeedback({
          ok: result.ok,
          message: `${result.message}${result.ok ? `（${Math.round(result.latencyMs)} 毫秒）` : ""}`,
        });
        if (!result.ok) throw new Error(result.message);
        return true;
      }
      const saved = await save.mutateAsync(input);
      syncToConfig(saved);
      setSavedNotice("已保存，下一轮对话将使用新的模型设置。");
      return true;
    } catch (error) {
      setFeedback({
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : action === "save"
              ? "无法保存模型设置。"
              : "无法测试模型连接。",
      });
      throw error;
    } finally {
      save.reset();
      testConnection.reset();
    }
  }

  const projections = config.pooledKeys ?? [];
  const healthyPoolCount = projections.filter((k) => k.hasApiKey && k.healthy).length;
  const pooledCount = projections.filter((k) => k.hasApiKey).length;

  const chatDirty =
    draft.provider !== config.provider ||
    draft.model !== config.model ||
    draft.baseUrl !== config.baseUrl ||
    draft.useApiKey !== config.useApiKey ||
    draft.apiKey !== "";

  const poolDirty =
    JSON.stringify(draft.pooledKeys ?? []) !==
    JSON.stringify(pooledKeyDraftsFromCurrent(config.pooledKeys));

  return (
    <PageSection
      action={
        <Button
          data-testid="chat-model-edit"
          onClick={openChatDialog}
          size="sm"
          type="button"
          variant="outline"
        >
          {"编辑主模型"}
        </Button>
      }
      settingItem="models.chat-model"
      title="聊天模型"
    >
      <div className="space-y-4">
        <PageRows>
          <SettingsRow
            badge={
              <StatusPill
                tone={config.source === "saved" ? "accent" : "neutral"}
              >
                {config.source === "saved" ? "网页配置" : "部署配置"}
              </StatusPill>
            }
            description={`${config.provider === "openai" ? "OpenAI 兼容" : "Anthropic"} · ${config.baseUrl || "未填写接口地址"}`}
            icon={IconBrain}
            kind="action"
            onClick={openChatDialog}
            testId="chat-model-row"
            title={config.model || "未设置默认模型"}
            value="编辑"
          />

          <SettingsRow
            badge={
              <StatusPill
                dot={config.useApiKey && (config.hasApiKey || pooledCount > 0)}
                tone={
                  !config.useApiKey
                    ? "neutral"
                    : config.hasApiKey || pooledCount > 0
                      ? "ok"
                      : "warn"
                }
              >
                {!config.useApiKey ? (
                  "无需密钥"
                ) : config.hasApiKey ? (
                  <>
                    <IconCheck className="size-3" />
                    {"API Key 已配置"}
                  </>
                ) : pooledCount > 0 ? (
                  "使用密钥池"
                ) : (
                  "API Key 未配置"
                )}
              </StatusPill>
            }
            description={
              !config.useApiKey
                ? "当前已关闭 API Key 鉴权，请先在「聊天模型配置」中开启「此接口需要 API Key」后再管理备选密钥池。"
                : pooledCount > 0
                  ? `已配 ${pooledCount} 个备选 Key，其中 ${healthyPoolCount} 个当前健康（限流或异常时自动轮换）`
                  : "配置多个备选 API Key 实现粘性故障转移，触发限流或异常时自动切换。"
            }
            disabled={!config.useApiKey}
            icon={IconKey}
            kind="action"
            onClick={() => {
              if (!config.useApiKey) return;
              syncDraftToCurrent();
              setPoolDialogOpen(true);
            }}
            testId="pooled-keys-row"
            title="主鉴权与备选 API Key 池"
            value={
              !config.useApiKey
                ? "需先开启鉴权"
                : pooledCount > 0
                  ? `${pooledCount} 个备选`
                  : "管理密钥池"
            }
          />
        </PageRows>

        {savedNotice ? (
          <p className="mt-3 text-muted-foreground text-sm" role="status">
            {savedNotice}
          </p>
        ) : null}

        <SettingsDialog
          className="sm:max-w-xl"
          description="测试当前填写的配置不会自动保存；测试会向模型发送一条简短验证请求。"
          dirty={chatDirty}
          error={feedback && !feedback.ok ? feedback.message : null}
          footer={
            <>
              <Button
                disabled={busy || saveAction.state === "pending"}
                feedback="test"
                onClick={() => void testAction.run()}
                state={testAction.state}
                type="button"
                variant="outline"
              >
                {"测试连接"}
              </Button>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <Button
                  disabled={busy}
                  onClick={closeChatDialog}
                  type="button"
                  variant="ghost"
                >
                  {"取消"}
                </Button>
                <Button
                  data-testid="chat-model-save"
                  disabled={busy || testAction.state === "pending"}
                  feedback="save"
                  state={saveAction.state}
                  type="submit"
                >
                  {"保存设置"}
                </Button>
              </div>
            </>
          }
          onOpenChange={(open) => {
            if (open) setChatDialogOpen(true);
            else closeChatDialog();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void saveAction.run().then((ok) => {
              if (ok) setChatDialogOpen(false);
            });
          }}
          open={chatDialogOpen}
          testId="chat-model-dialog"
          title="聊天模型配置"
        >
          <div className="space-y-4">
            <ChatModelFormFields
              form={form}
              idPrefix="model"
              modelLabel="模型名称"
              modelPlaceholderFallback="例如 MiniMax-M3.1-Flash-Preview"
              presetTestIdPrefix="admin-model-preset"
              showDescriptions
              showInlinePresets
              testIdPrefix="admin-model"
            />

            {feedback?.ok ? (
              <p className="img-probe is-ok" role="status">
                {feedback.message}
              </p>
            ) : null}
          </div>
        </SettingsDialog>

        <PooledApiKeysDialog
          dirty={poolDirty}
          disabled={busy}
          entries={draft.pooledKeys ?? []}
          error={feedback && !feedback.ok ? feedback.message : null}
          errors={errors.pooledKeys}
          onAdd={addPooledKey}
          onChangeLabel={(key, label) =>
            updatePooledKey(key, (entry) => ({ ...entry, label }))
          }
          onChangeSecret={(key, value) =>
            updatePooledKey(key, (entry) =>
              entry.kind === "existing"
                ? { ...entry, newApiKey: value }
                : { ...entry, apiKey: value },
            )
          }
          onOpenChange={(open) => {
            if (open) setPoolDialogOpen(true);
            else closePoolDialog();
          }}
          onRemoveNew={removeNewPooledKey}
          onSave={async () => {
            const ok = await savePoolAction.run();
            if (ok) setPoolDialogOpen(false);
          }}
          onToggleRemove={(id, removed) =>
            updatePooledKey(id, (entry) =>
              entry.kind === "existing" ? { ...entry, removed } : entry,
            )
          }
          open={poolDialogOpen}
          projections={projections}
          saving={save.isPending}
        />
      </div>
    </PageSection>
  );
}
