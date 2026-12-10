import { pageHead } from "@/lib/page-title";
import {
  IconAdjustmentsHorizontal,
  IconBrain,
  IconCheck,
  IconKey,
  IconNetwork,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { ContextPolicyPanel } from "@/components/settings/context-policy-panel";
import { FallbackModelsCard } from "@/components/settings/fallback-models";
import { HistorySummaryModelCard } from "@/components/settings/history-summary-model";
import {
  ImageDefaultCard,
  VisionDefaultCard,
} from "@/components/settings/media-models";
import { MediaPoolSettingsSection } from "@/components/settings/media-pool-settings";
import {
  ModelDiscoveryField,
  type ModelDiscoveryStatus,
} from "@/components/settings/model-discovery-field";
import { ModelProviderPresetPicker } from "@/components/settings/model-provider-presets";
import { PooledApiKeysDialog } from "@/components/settings/pooled-api-keys";
import {
  SecretInput,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { SpeechSettingsSection } from "@/components/settings/speech-settings";
import { WebSearchSettingsSection } from "@/components/settings/web-search-settings";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { GlassTabs } from "@/components/ui/liquid-glass";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { mediaAdminQueryOptions } from "@/lib/media-models";
import {
  type ModelSettingsCurrent,
  type ModelSettingsDraft,
  type ModelSettingsErrors,
  modelDiscoveryInput,
  modelDiscoveryValidation,
  modelSettingsInput,
  modelSettingsValidation,
  type PooledKeyDraft,
  pooledKeyDraftKey,
  pooledKeyDraftsFromCurrent,
  pooledKeysSaveValidation,
} from "@/lib/model-settings/form";
import {
  type DiscoveredModelItem,
  discoverModelsMutationOptions,
  saveModelSettingsMutationOptions,
  testModelConnectionMutationOptions,
} from "@/lib/model-settings/mutations";
import {
  applyModelPresetToDraft,
  findMatchingModelPreset,
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "@/lib/model-settings/presets";
import { modelSettingsQueryOptions } from "@/lib/model-settings/queries";
import { useRouteTab } from "@/lib/settings/tab-hash";

export const Route = createFileRoute("/_authed/admin/models")({
  head: () => pageHead("模型管理"),
  component: ModelSettingsPage,
});

type ModelTab = "chat" | "multimodal" | "speech" | "search";

const MODEL_TAB_ANCHORS: Record<string, ModelTab> = {
  "models.chat-model": "chat",
  "models.fallback-models": "chat",
  "fallback-models": "chat",
  "models.history-summary": "chat",
  "models.context-policy": "chat",
  "context-policy": "chat",
  "models.image-model": "multimodal",
  "image-model": "multimodal",
  "models.vision-model": "multimodal",
  "vision-model": "multimodal",
  "models.media-pool": "multimodal",
  "media-pool": "multimodal",
  "models.speech-service": "speech",
  "speech-service": "speech",
  "models.web-search": "search",
  "web-search": "search",
};

function draftFromConfig(config: ModelSettingsCurrent): ModelSettingsDraft {
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    useApiKey: config.useApiKey,
    apiKey: "",
    pooledKeys: pooledKeyDraftsFromCurrent(config.pooledKeys),
  };
}

function ModelSettingsPage() {
  const settings = useQuery(modelSettingsQueryOptions());
  const [activeTab, setActiveTab] = useRouteTab(MODEL_TAB_ANCHORS, "chat");

  return (
    <PageShell
      action={
        <div className="flex flex-wrap gap-2">
          <Button
            nativeButton={false}
            render={<Link to="/admin/credentials" />}
            size="sm"
            variant="outline"
          >
            <IconKey />
            {"模型密钥"}
          </Button>
          <Button
            nativeButton={false}
            render={<Link to="/admin/magpie" />}
            size="sm"
            variant="outline"
          >
            <IconNetwork />
            {"Magpie 网关"}
          </Button>
          <Button
            nativeButton={false}
            render={<Link to="/admin/enterprise" />}
            size="sm"
            variant="outline"
          >
            <IconAdjustmentsHorizontal />
            {"白盒工作台"}
          </Button>
        </div>
      }
      description="配置聊天、多模态、语音与联网搜索模型；保存后从下一轮对话生效，无需重启。"
      title="模型"
    >
      <div className="mt-4">
        <GlassTabs<ModelTab>
          ariaLabel="模型设置分类"
          items={[
            { value: "chat", label: "对话与上下文", testId: "models-tab-chat" },
            {
              value: "multimodal",
              label: "生图与多模态",
              testId: "models-tab-multimodal",
            },
            { value: "speech", label: "语音服务", testId: "models-tab-speech" },
            { value: "search", label: "联网搜索", testId: "models-tab-search" },
          ]}
          onValueChange={setActiveTab}
          value={activeTab}
        />
      </div>

      {activeTab === "chat" ? (
        <>
          {settings.isPending ? (
            <PageSection title="聊天模型">
              <PageSkeleton rows={3} />
            </PageSection>
          ) : settings.error || !settings.data ? (
            <PageSection title="聊天模型">
              <ErrorCard
                action={
                  <Button
                    onClick={() => void settings.refetch()}
                    size="sm"
                    variant="outline"
                  >
                    {"重试"}
                  </Button>
                }
                title={settings.error?.message ?? "无法加载模型设置。"}
              />
            </PageSection>
          ) : (
            <ChatModelSection config={settings.data} />
          )}

          <PageSection
            description="主模型额度用完或连接异常时按顺位依次切换。"
            id="fallback-models"
            settingItem="models.fallback-models"
            title="备用模型"
          >
            <FallbackModelsCard mainModel={settings.data?.model ?? ""} />
          </PageSection>

          <PageSection
            description="长对话压缩前文时使用的摘要模型，未指定时跟随主模型。"
            title="历史摘要"
          >
            <HistorySummaryModelCard />
          </PageSection>

          <ContextPolicyPanel />
        </>
      ) : null}

      {activeTab === "multimodal" ? (
        <>
          <MediaDefaults />
          <MediaPoolSettingsSection />
        </>
      ) : null}

      {activeTab === "speech" ? <SpeechSettingsSection /> : null}

      {activeTab === "search" ? <WebSearchSettingsSection /> : null}
    </PageShell>
  );
}

/**
 * 生图模型 / 识图模型（DESIGN.md §59）：所有人的默认。
 */
function MediaDefaults() {
  const media = useQuery(mediaAdminQueryOptions());
  const personal = (
    <Link className="media-personal-link" to="/settings/media">
      {"只给自己换？去 生图与识图"}
    </Link>
  );

  return (
    <>
      <div className="media-anchor" id="image-model">
        <PageSection
          action={personal}
          description="机器人画图、改图（image_generate / image_edit）用的模型，所有人的默认。"
          settingItem="models.image-model"
          title="生图模型"
        >
          {media.isPending ? (
            <PageSkeleton rows={2} />
          ) : media.error || !media.data ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => void media.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              title={media.error?.message ?? "无法加载生图设置"}
            />
          ) : (
            <ImageDefaultCard current={media.data.image} />
          )}
        </PageSection>
      </div>

      <div className="media-anchor" id="vision-model">
        <PageSection
          description="聊天里上传的图片如何让机器人理解，所有人的默认。"
          settingItem="models.vision-model"
          title="识图模型"
        >
          {media.isPending ? (
            <PageSkeleton rows={1} />
          ) : media.error || !media.data ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => void media.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              title={media.error?.message ?? "无法加载识图设置"}
            />
          ) : (
            <VisionDefaultCard current={media.data.vision} />
          )}
        </PageSection>
      </div>
    </>
  );
}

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

export function ChatModelSection({ config }: { config: ModelSettingsCurrent }) {
  const queryClient = useQueryClient();
  const save = useMutation(saveModelSettingsMutationOptions(queryClient));
  const testConnection = useMutation(testModelConnectionMutationOptions());
  const discoverModel = useMutation(discoverModelsMutationOptions());

  const [draft, setDraft] = useState<ModelSettingsDraft>(() =>
    draftFromConfig(config),
  );
  const [presetId, setPresetId] = useState<string | undefined>(
    () => findMatchingModelPreset(config.provider, config.baseUrl)?.id,
  );
  const [errors, setErrors] = useState<ModelSettingsErrors>({});
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<
    DiscoveredModelItem[]
  >([]);
  const [discoveryStatus, setDiscoveryStatus] = useState<ModelDiscoveryStatus>({
    kind: "idle",
  });
  const [comboboxOpen, setComboboxOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [chatDialogOpen, setChatDialogOpen] = useState(false);
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const nextPooledKeyRef = useRef(0);
  const discoverSeqRef = useRef(0);

  const activePreset =
    MODEL_PROVIDER_PRESETS.find((preset) => preset.id === presetId) ??
    findMatchingModelPreset(draft.provider, draft.baseUrl);
  const busy = save.isPending || testConnection.isPending;

  function resetDiscovery() {
    discoverSeqRef.current += 1;
    setDiscoveredModels([]);
    setDiscoveryStatus({ kind: "idle" });
    setComboboxOpen(false);
  }

  function syncDraftToCurrent() {
    setDraft(draftFromConfig(config));
    setPresetId(findMatchingModelPreset(config.provider, config.baseUrl)?.id);
    setErrors({});
    setFeedback(null);
    resetDiscovery();
  }

  function applyPreset(preset: ModelProviderPreset) {
    const isDifferentPreset = preset.id !== presetId;
    setPresetId(preset.id);
    setDraft((previous) => {
      const next = applyModelPresetToDraft(previous, preset);
      return {
        ...next,
        pooledKeys: next.useApiKey
          ? pooledKeyDraftsFromCurrent(config.pooledKeys)
          : markPooledKeysRemoved(previous.pooledKeys),
      };
    });
    setErrors({});
    setFeedback(null);
    setSavedNotice(null);
    if (isDifferentPreset) resetDiscovery();
  }

  function change<Key extends keyof ModelSettingsDraft>(
    key: Key,
    value: ModelSettingsDraft[Key],
  ) {
    const nextProvider =
      key === "provider"
        ? (value as ModelSettingsDraft["provider"])
        : draft.provider;
    const nextBaseUrl =
      key === "baseUrl" ? (value as string) : draft.baseUrl;
    setDraft((previous) => ({
      ...previous,
      [key]: value,
      ...(key === "useApiKey"
        ? value
          ? { pooledKeys: pooledKeyDraftsFromCurrent(config.pooledKeys) }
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
    setSavedNotice(null);
    if (key === "baseUrl" || key === "provider" || key === "useApiKey") {
      resetDiscovery();
    }
  }

  async function handleDiscover() {
    if (busy || discoverModel.isPending) return;
    const validation = modelDiscoveryValidation(draft, config);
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
    const input = modelSettingsInput(draft);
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
      setDraft(draftFromConfig(saved));
      setPresetId(findMatchingModelPreset(saved.provider, saved.baseUrl)?.id);
      setFeedback(null);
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
  const healthyPoolCount = projections.filter((k) => k.healthy).length;
  const pooledCount = projections.length;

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
          onClick={() => {
            syncDraftToCurrent();
            setChatDialogOpen(true);
          }}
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
          onClick={() => {
            syncDraftToCurrent();
            setChatDialogOpen(true);
          }}
          testId="chat-model-row"
          title={config.model || "未设置默认模型"}
          value="编辑"
        />

        <SettingsRow
          badge={
            <StatusPill
              dot={config.useApiKey && config.hasApiKey}
              tone={
                !config.useApiKey
                  ? "neutral"
                  : config.hasApiKey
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
        error={
          feedback && !feedback.ok ? feedback.message : null
        }
        footer={
          <>
            <Button
              className="mr-auto"
              disabled={busy || saveAction.state === "pending"}
              feedback="test"
              onClick={() => void testAction.run()}
              state={testAction.state}
              type="button"
              variant="outline"
            >
              {"测试连接"}
            </Button>
            <Button
              disabled={busy}
              onClick={() => setChatDialogOpen(false)}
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
          </>
        }
        onOpenChange={(open) => {
          setChatDialogOpen(open);
          if (!open) syncDraftToCurrent();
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
          <FieldGroup>
            <Field>
              <FieldLabel>{"常见服务商预设"}</FieldLabel>
              <ModelProviderPresetPicker
                activePresetId={presetId}
                align="start"
                collapsible
                disabled={busy || discoverModel.isPending}
                onSelect={applyPreset}
                testIdPrefix="admin-model-preset"
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="model-provider">{"接口协议"}</FieldLabel>
              <Select
                disabled={busy}
                onValueChange={(value) =>
                  change("provider", value as ModelSettingsDraft["provider"])
                }
                value={draft.provider}
              >
                <SelectTrigger className="w-full" id="model-provider">
                  <SelectValue>
                    {draft.provider === "openai" ? "OpenAI 兼容" : "Anthropic"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai">{"OpenAI 兼容"}</SelectItem>
                  <SelectItem value="anthropic">{"Anthropic"}</SelectItem>
                </SelectContent>
              </Select>
              <FieldDescription>
                {"MiniMax、DeepSeek、Ollama 等兼容接口选择 OpenAI 兼容。"}
              </FieldDescription>
            </Field>

            <Field data-invalid={Boolean(errors.baseUrl)}>
              <FieldLabel htmlFor="model-base-url">
                {"接口地址（Base URL）"}
              </FieldLabel>
              <Input
                aria-invalid={Boolean(errors.baseUrl)}
                autoComplete="off"
                disabled={busy}
                id="model-base-url"
                inputMode="url"
                onChange={(event) => change("baseUrl", event.target.value)}
                placeholder={
                  draft.provider === "openai"
                    ? "https://api.minimax.cn/v1"
                    : "https://api.anthropic.com/v1"
                }
                spellCheck={false}
                value={draft.baseUrl}
              />
              <FieldDescription id="model-base-url-help">
                {
                  "通常以 /v1 结尾，不包含 /chat/completions 或 /messages；仅填写域名时会自动补上 /v1。"
                }
              </FieldDescription>
              <FieldError>{errors.baseUrl}</FieldError>
            </Field>

            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2.5">
              <div className="min-w-0">
                <div className="font-medium text-sm">{"此接口需要 API Key"}</div>
                <div className="text-muted-foreground text-xs">
                  {"无需鉴权的自建模型接口可以关闭此项。"}
                </div>
              </div>
              <Switch
                aria-label="此接口需要 API Key"
                checked={draft.useApiKey}
                disabled={busy}
                id="model-use-api-key"
                onCheckedChange={(checked) => change("useApiKey", checked)}
              />
            </div>

            {draft.useApiKey ? (
              <Field data-invalid={Boolean(errors.apiKey)}>
                <FieldLabel htmlFor="model-api-key">{"API Key"}</FieldLabel>
                <SecretInput
                  aria-invalid={Boolean(errors.apiKey)}
                  className="font-mono"
                  disabled={busy}
                  id="model-api-key"
                  onChange={(event) => change("apiKey", event.target.value)}
                  placeholder={
                    config.hasApiKey
                      ? "留空保留当前密钥"
                      : "填写此接口的 API Key"
                  }
                  value={draft.apiKey}
                />
                <FieldDescription id="model-api-key-help">
                  {
                    "密钥加密保存，保存后不再显示。更换协议或接口地址时请填写新密钥。"
                  }
                </FieldDescription>
                <FieldError>{errors.apiKey}</FieldError>
              </Field>
            ) : null}

            <ModelDiscoveryField
              comboboxOpen={comboboxOpen}
              description="点击「获取模型列表」自动发现接口可用模型，或直接手动输入完整模型 ID。"
              disabled={busy}
              discoveredModels={discoveredModels}
              discovering={discoverModel.isPending}
              discoveryStatus={discoveryStatus}
              error={errors.model}
              id="model-name"
              label="模型名称"
              onChange={(next) => change("model", next)}
              onComboboxOpenChange={setComboboxOpen}
              onDiscover={() => void handleDiscover()}
              placeholder={
                activePreset?.modelPlaceholder ??
                "例如 MiniMax-M3.1-Flash-Preview"
              }
              testIdPrefix="admin-model"
              value={draft.model}
            />
          </FieldGroup>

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
        error={
          feedback && !feedback.ok ? feedback.message : null
        }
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
          setPoolDialogOpen(open);
          if (!open) syncDraftToCurrent();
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
