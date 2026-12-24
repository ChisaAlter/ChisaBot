import { ModelDiscoveryField } from "@/components/settings/model-discovery-field";
import { ModelProviderPresetPicker } from "@/components/settings/model-provider-presets";
import { SecretInput } from "@/components/settings/settings-primitives";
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
import { Switch } from "@/components/ui/switch";
import {
  canReuseSavedModelApiKey,
  type ModelSettingsDraft,
} from "@/lib/model-settings/form";
import type { ChatModelFormController } from "@/lib/model-settings/use-chat-model-form";

export function ChatModelFormFields({
  form,
  idPrefix = "model",
  testIdPrefix = "model",
  presetTestIdPrefix,
  showInlinePresets = false,
  showDescriptions = true,
  modelLabel = "模型名称",
  modelPlaceholderFallback = "例如 MiniMax-M3.1-Flash-Preview",
}: {
  form: ChatModelFormController;
  idPrefix?: string;
  testIdPrefix?: string;
  presetTestIdPrefix?: string;
  showInlinePresets?: boolean;
  showDescriptions?: boolean;
  modelLabel?: string;
  modelPlaceholderFallback?: string;
}) {
  const {
    current,
    draft,
    presetId,
    activePreset,
    errors,
    discoveredModels,
    discoveryStatus,
    comboboxOpen,
    setComboboxOpen,
    busy,
    discovering,
    applyPreset,
    updateField,
    handleDiscover,
  } = form;

  const canReuseSavedKey = canReuseSavedModelApiKey(draft, current);

  return (
    <FieldGroup>
      {showInlinePresets ? (
        <Field>
          <FieldLabel>{"常见服务商预设"}</FieldLabel>
          <ModelProviderPresetPicker
            activePresetId={presetId}
            align="start"
            collapsible
            disabled={busy || discovering}
            onSelect={applyPreset}
            testIdPrefix={presetTestIdPrefix ?? `${testIdPrefix}-preset`}
          />
        </Field>
      ) : null}

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-provider`}>{"接口协议"}</FieldLabel>
        <Select
          disabled={busy}
          onValueChange={(value) =>
            updateField("provider", value as ModelSettingsDraft["provider"])
          }
          value={draft.provider}
        >
          <SelectTrigger
            className="w-full"
            data-testid={`${testIdPrefix}-provider`}
            id={`${idPrefix}-provider`}
          >
            <SelectValue>
              {draft.provider === "openai" ? "OpenAI 兼容" : "Anthropic"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="openai">{"OpenAI 兼容"}</SelectItem>
            <SelectItem value="anthropic">{"Anthropic"}</SelectItem>
          </SelectContent>
        </Select>
        {showDescriptions ? (
          <FieldDescription>
            {"MiniMax、DeepSeek、Ollama 等兼容接口选择 OpenAI 兼容。"}
          </FieldDescription>
        ) : null}
      </Field>

      <Field data-invalid={Boolean(errors.baseUrl)}>
        <FieldLabel htmlFor={`${idPrefix}-base-url`}>
          {"接口地址（Base URL）"}
        </FieldLabel>
        <Input
          aria-invalid={Boolean(errors.baseUrl)}
          autoComplete="off"
          disabled={busy}
          id={`${idPrefix}-base-url`}
          inputMode="url"
          onChange={(event) => updateField("baseUrl", event.target.value)}
          placeholder={
            draft.provider === "openai"
              ? "https://api.minimax.cn/v1"
              : "https://api.anthropic.com/v1"
          }
          spellCheck={false}
          value={draft.baseUrl}
        />
        {showDescriptions ? (
          <FieldDescription id={`${idPrefix}-base-url-help`}>
            {
              "通常以 /v1 结尾，不包含 /chat/completions 或 /messages；仅填写域名时会自动补上 /v1。"
            }
          </FieldDescription>
        ) : null}
        {errors.baseUrl ? <FieldError>{errors.baseUrl}</FieldError> : null}
      </Field>

      <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2.5">
        <div className="min-w-0">
          <div className="font-medium text-sm">{"此接口需要 API Key"}</div>
          <div className="text-muted-foreground text-xs">
            {"无需鉴权的自建模型接口（如服务器本机的 Ollama）可以关闭此项。"}
          </div>
        </div>
        <Switch
          aria-label="此接口需要 API Key"
          checked={draft.useApiKey}
          disabled={busy}
          id={`${idPrefix}-use-api-key`}
          onCheckedChange={(checked) => updateField("useApiKey", checked)}
        />
      </div>

      {draft.useApiKey ? (
        <Field data-invalid={Boolean(errors.apiKey)}>
          <FieldLabel htmlFor={`${idPrefix}-api-key`}>{"API Key"}</FieldLabel>
          <SecretInput
            aria-invalid={Boolean(errors.apiKey)}
            className="font-mono"
            disabled={busy}
            id={`${idPrefix}-api-key`}
            onChange={(event) => updateField("apiKey", event.target.value)}
            placeholder={
              canReuseSavedKey ? "留空保留当前密钥" : "填写此接口的 API Key"
            }
            value={draft.apiKey}
          />
          {showDescriptions ? (
            <FieldDescription id={`${idPrefix}-api-key-help`}>
              {
                "密钥加密保存，保存后不再显示。更换协议或接口地址时请填写新密钥。"
              }
            </FieldDescription>
          ) : null}
          {errors.apiKey ? <FieldError>{errors.apiKey}</FieldError> : null}
        </Field>
      ) : null}

      <ModelDiscoveryField
        comboboxOpen={comboboxOpen}
        description={
          showDescriptions
            ? "点击「获取模型列表」自动发现接口可用模型，或直接手动输入完整模型 ID。"
            : undefined
        }
        disabled={busy}
        discoveredModels={discoveredModels}
        discovering={discovering}
        discoveryStatus={discoveryStatus}
        error={errors.model}
        id={`${idPrefix}-name`}
        label={modelLabel}
        onChange={(next) => updateField("model", next)}
        onComboboxOpenChange={setComboboxOpen}
        onDiscover={() => void handleDiscover()}
        placeholder={activePreset?.modelPlaceholder ?? modelPlaceholderFallback}
        testIdPrefix={testIdPrefix}
        value={draft.model}
      />
    </FieldGroup>
  );
}
