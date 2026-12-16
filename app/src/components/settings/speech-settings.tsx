import {
  IconCheck,
  IconLoader2,
  IconMicrophone,
  IconPlayerPlay,
  IconPlayerStop,
  IconSearch,
  IconVolume,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { useAsyncAction, useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useSpeechPlayback } from "@/hooks/use-speech-playback";
import {
  DEFAULT_SPEECH_TTS_SPEED,
  fetchSpeechVoices,
  SPEECH_TTS_PROVIDER_PRESETS,
  type SpeechKeySource,
  type SpeechSettingsView,
  type SpeechTtsProvider,
  type SpeechVoiceItem,
  saveSpeechSettingsMutationOptions,
  speechKeys,
  speechSettingsQueryOptions,
  testSpeechAsr,
  testSpeechTts,
} from "@/lib/audio/speech";
import {
  SecretInput,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

type ProbeFeedback = { ok: boolean; message: string } | null;

type AsrDraft = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
};

type TtsDraft = {
  enabled: boolean;
  provider: SpeechTtsProvider;
  baseUrl: string;
  model: string;
  voice: string;
  speedRaw: string;
  apiKey: string;
  clearApiKey: boolean;
};

function asrDraftFromView(current: SpeechSettingsView): AsrDraft {
  return {
    enabled: current.asr.enabled,
    baseUrl: current.asr.baseUrl,
    model: current.asr.model,
    apiKey: "",
    clearApiKey: false,
  };
}

function ttsDraftFromView(current: SpeechSettingsView): TtsDraft {
  return {
    enabled: current.tts.enabled,
    provider: current.tts.provider,
    baseUrl: current.tts.baseUrl,
    model: current.tts.model,
    voice: current.tts.voice,
    speedRaw: String(current.tts.speed || DEFAULT_SPEECH_TTS_SPEED),
    apiKey: "",
    clearApiKey: false,
  };
}

function keyHintText(
  typed: string,
  source: SpeechKeySource,
  hint: string,
  clearRequested: boolean,
  fallbackText: string,
): string {
  if (clearRequested) return "保存后将清除已存密钥。";
  if (typed.trim()) return "保存后将替换为新填写的加密密钥。";
  if (source === "saved") {
    return `已加密保存${hint ? `（末四位 ${hint}）` : ""}，留空保留原密钥。`;
  }
  if (source === "environment") {
    return `当前沿用部署环境变量中的密钥${hint ? `（末四位 ${hint}）` : ""}，留空不改。`;
  }
  return fallbackText;
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      !trimmed.includes("?") &&
      !trimmed.includes("#")
    );
  } catch {
    return false;
  }
}

function parseSpeedValue(raw: string): number | null {
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0.25 || value > 4) return null;
  return value;
}

function preserveTtsPayload(current: SpeechSettingsView) {
  return {
    enabled: current.tts.enabled,
    provider: current.tts.provider,
    baseUrl: current.tts.baseUrl,
    model: current.tts.model,
    voice: current.tts.voice,
    speed: current.tts.speed || DEFAULT_SPEECH_TTS_SPEED,
  };
}

function preserveAsrPayload(current: SpeechSettingsView) {
  return {
    enabled: current.asr.enabled,
    baseUrl: current.asr.baseUrl,
    model: current.asr.model,
  };
}

function AsrConfigDialog({
  open,
  onOpenChange,
  current,
  draft,
  setDraft,
  asrProbe,
  setAsrProbe,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: SpeechSettingsView;
  draft: AsrDraft;
  setDraft: React.Dispatch<React.SetStateAction<AsrDraft>>;
  asrProbe: ProbeFeedback;
  setAsrProbe: (probe: ProbeFeedback) => void;
}) {
  const queryClient = useQueryClient();

  const dirty =
    draft.enabled !== current.asr.enabled ||
    draft.baseUrl !== current.asr.baseUrl ||
    draft.model !== current.asr.model ||
    draft.apiKey !== "" ||
    draft.clearApiKey;

  const urlValid = !draft.baseUrl.trim() || isValidHttpUrl(draft.baseUrl);
  const canSave =
    urlValid &&
    (!draft.enabled ||
      (isValidHttpUrl(draft.baseUrl) && Boolean(draft.model.trim())));
  const canTest = isValidHttpUrl(draft.baseUrl) && Boolean(draft.model.trim());

  const saveMutation = useMutation(saveSpeechSettingsMutationOptions(queryClient));
  const saveState = useMutationFeedback(saveMutation);

  const testAction = useAsyncAction(
    async () => {
      try {
        const result = await testSpeechAsr({
          baseUrl: draft.baseUrl.trim(),
          model: draft.model.trim(),
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        });
        const suffix =
          result.ok && result.latencyMs !== undefined
            ? `（${Math.round(result.latencyMs)} ms）`
            : "";
        setAsrProbe({ ok: result.ok, message: `${result.message}${suffix}` });
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "语音识别连通性测试失败，请检查配置。";
        setAsrProbe({ ok: false, message });
        throw error;
      }
    },
    { errorToast: false },
  );

  const resetSave = saveMutation.reset;
  const resetTest = testAction.reset;
  useEffect(() => {
    if (!open) {
      resetSave();
      resetTest();
    }
  }, [open, resetSave, resetTest]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetSave();
      resetTest();
    }
    onOpenChange(nextOpen);
  };

  async function submit() {
    if (!canSave || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync({
        asr: {
          enabled: draft.enabled,
          baseUrl: draft.baseUrl.trim(),
          model: draft.model.trim(),
          ...(draft.clearApiKey
            ? { clearApiKey: true }
            : draft.apiKey.trim()
              ? { apiKey: draft.apiKey.trim() }
              : {}),
        },
        tts: preserveTtsPayload(current),
      });
      setDraft((prev) => ({ ...prev, apiKey: "", clearApiKey: false }));
      toast.success("语音识别（ASR）设置已保存。");
      handleOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  return (
    <SettingsDialog
      description="用于语音输入转文字与 IM 语音消息转写，兼容 OpenAI /audio/transcriptions 接口。"
      dirty={dirty}
      error={saveMutation.error?.message ?? null}
      footer={
        <>
          <Button
            data-testid="speech-asr-test"
            disabled={!canTest}
            feedback="test"
            onClick={() => void testAction.run()}
            state={testAction.state}
            type="button"
            variant="outline"
          >
            {"测试连通性"}
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => handleOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="speech-asr-save"
              disabled={!canSave || saveMutation.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      open={open}
      testId="speech-asr-dialog"
      title="语音识别（ASR）配置"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
          <span className="font-medium text-sm">{"启用语音识别（ASR）"}</span>
          <Switch
            aria-label="启用语音识别（ASR）"
            checked={draft.enabled}
            data-testid="speech-asr-enabled"
            onCheckedChange={(checked) =>
              setDraft((prev) => ({ ...prev, enabled: checked }))
            }
          />
        </div>

        <Field data-invalid={!urlValid}>
          <FieldLabel htmlFor="speech-asr-base">
            {"ASR 接口地址（Base URL）"}
          </FieldLabel>
          <Input
            aria-invalid={!urlValid}
            className="font-mono"
            data-testid="speech-asr-base"
            id="speech-asr-base"
            onChange={(event) => {
              setDraft((prev) => ({ ...prev, baseUrl: event.target.value }));
              setAsrProbe(null);
            }}
            placeholder="https://api.openai.com/v1"
            spellCheck={false}
            value={draft.baseUrl}
          />
          {!urlValid ? (
            <FieldError>
              {"须为 http:// 或 https:// 地址，且不含查询参数、片段或凭据。"}
            </FieldError>
          ) : null}
        </Field>

        <Field>
          <FieldLabel htmlFor="speech-asr-model">{"ASR 模型名称"}</FieldLabel>
          <Input
            className="font-mono"
            data-testid="speech-asr-model"
            id="speech-asr-model"
            onChange={(event) => {
              setDraft((prev) => ({ ...prev, model: event.target.value }));
              setAsrProbe(null);
            }}
            placeholder="whisper-1"
            spellCheck={false}
            value={draft.model}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="speech-asr-key">{"ASR API 密钥"}</FieldLabel>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SecretInput
                className="font-mono"
                data-testid="speech-asr-key"
                disabled={draft.clearApiKey}
                id="speech-asr-key"
                onChange={(event) => {
                  setDraft((prev) => ({
                    ...prev,
                    apiKey: event.target.value,
                    clearApiKey: false,
                  }));
                  setAsrProbe(null);
                }}
                placeholder={
                  current.asrKeySource === "none" ? "粘贴 API 密钥" : "留空不改"
                }
                value={draft.apiKey}
              />
            </div>
            {current.asrKeySource === "saved" ? (
              <Button
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    apiKey: "",
                    clearApiKey: !prev.clearApiKey,
                  }))
                }
                size="sm"
                type="button"
                variant={draft.clearApiKey ? "destructive" : "outline"}
              >
                {draft.clearApiKey ? "撤销清空" : "清空密钥"}
              </Button>
            ) : null}
          </div>
          <FieldDescription data-private="">
            {keyHintText(
              draft.apiKey,
              current.asrKeySource,
              current.asrKeyHint,
              draft.clearApiKey,
              "无鉴权自建 Whisper 可留空；否则填写密钥或在环境变量中配置 SPEECH_ASR_API_KEY。",
            )}
          </FieldDescription>
        </Field>

        {asrProbe ? (
          <p
            className={asrProbe.ok ? "img-probe is-ok" : "img-probe is-bad"}
            data-testid="speech-asr-probe"
            role="status"
          >
            {asrProbe.message}
          </p>
        ) : null}
      </div>
    </SettingsDialog>
  );
}

function TtsConfigDialog({
  open,
  onOpenChange,
  current,
  draft,
  setDraft,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: SpeechSettingsView;
  draft: TtsDraft;
  setDraft: React.Dispatch<React.SetStateAction<TtsDraft>>;
}) {
  const queryClient = useQueryClient();
  const preset = SPEECH_TTS_PROVIDER_PRESETS[draft.provider];
  const parsedSpeed = parseSpeedValue(draft.speedRaw);

  const playback = useSpeechPlayback({
    synthesize: (input) =>
      testSpeechTts({
        text: input.text,
        provider: draft.provider,
        baseUrl: draft.baseUrl.trim() || preset.baseUrl,
        model: draft.model.trim(),
        voice: input.voice ?? draft.voice.trim(),
        ...(parsedSpeed !== null ? { speed: parsedSpeed } : {}),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    onError: (message) => toast.error(message),
  });

  function handleProviderChange(nextProvider: SpeechTtsProvider) {
    if (nextProvider === draft.provider) return;
    const prevPreset = SPEECH_TTS_PROVIDER_PRESETS[draft.provider];
    const nextPreset = SPEECH_TTS_PROVIDER_PRESETS[nextProvider];
    setDraft((prev) => ({
      ...prev,
      provider: nextProvider,
      baseUrl:
        !prev.baseUrl.trim() || prev.baseUrl.trim() === prevPreset.baseUrl
          ? nextPreset.baseUrl
          : prev.baseUrl,
      model:
        !prev.model.trim() || prev.model.trim() === prevPreset.model
          ? nextPreset.model
          : prev.model,
      voice:
        !prev.voice.trim() || prev.voice.trim() === prevPreset.voice
          ? nextPreset.voice
          : prev.voice,
    }));
  }

  const dirty =
    draft.enabled !== current.tts.enabled ||
    draft.provider !== current.tts.provider ||
    draft.baseUrl !== current.tts.baseUrl ||
    draft.model !== current.tts.model ||
    draft.voice !== current.tts.voice ||
    draft.speedRaw !== String(current.tts.speed || DEFAULT_SPEECH_TTS_SPEED) ||
    draft.apiKey !== "" ||
    draft.clearApiKey;

  const urlValid = !draft.baseUrl.trim() || isValidHttpUrl(draft.baseUrl);
  const canSave =
    urlValid &&
    parsedSpeed !== null &&
    (!draft.enabled ||
      (isValidHttpUrl(draft.baseUrl) &&
        (draft.provider === "fish" || Boolean(draft.model.trim()))));
  const canPreview =
    isValidHttpUrl(draft.baseUrl) &&
    (draft.provider === "fish" || Boolean(draft.model.trim())) &&
    parsedSpeed !== null;

  const saveMutation = useMutation(saveSpeechSettingsMutationOptions(queryClient));
  const saveState = useMutationFeedback(saveMutation);

  const resetTtsSave = saveMutation.reset;
  useEffect(() => {
    if (!open) {
      resetTtsSave();
    }
  }, [open, resetTtsSave]);

  async function submit() {
    if (!canSave || parsedSpeed === null || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync({
        asr: preserveAsrPayload(current),
        tts: {
          enabled: draft.enabled,
          provider: draft.provider,
          baseUrl: draft.baseUrl.trim(),
          model: draft.model.trim(),
          voice: draft.voice.trim(),
          speed: parsedSpeed,
          ...(draft.clearApiKey
            ? { clearApiKey: true }
            : draft.apiKey.trim()
              ? { apiKey: draft.apiKey.trim() }
              : {}),
        },
      });
      setDraft((prev) => ({ ...prev, apiKey: "", clearApiKey: false }));
      toast.success("语音合成（TTS）设置已保存。");
      resetTtsSave();
      onOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  const previewId = "__speech-preview-current__";
  const isPreviewActive =
    playback.activeId === previewId &&
    (playback.status === "loading" || playback.status === "playing");

  return (
    <SettingsDialog
      className="sm:max-w-xl"
      description="开启后聊天助手消息支持「朗读」，机器人也可调用 speech_synthesize 输出音频卡片。"
      dirty={dirty}
      error={saveMutation.error?.message ?? null}
      footer={
        <>
          <Button
            data-testid="speech-tts-preview"
            disabled={!canPreview}
            onClick={() => {
              if (isPreviewActive) {
                playback.stop();
              } else {
                void playback.speak({
                  id: previewId,
                  text: "你好，这是 ChisaBot 语音合成配置试听。",
                  ...(draft.voice.trim() ? { voice: draft.voice.trim() } : {}),
                });
              }
            }}
            type="button"
            variant="outline"
          >
            {isPreviewActive && playback.status === "loading" ? (
              <IconLoader2 className="size-4 animate-spin" />
            ) : isPreviewActive ? (
              <IconPlayerStop className="size-4" />
            ) : (
              <IconPlayerPlay className="size-4" />
            )}
            {isPreviewActive && playback.status === "loading"
              ? "合成中…"
              : isPreviewActive
                ? "停止试听"
                : "试听当前配置"}
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="speech-settings-save"
              disabled={!canSave || saveMutation.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          playback.stop();
          resetTtsSave();
        }
        onOpenChange(nextOpen);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      open={open}
      testId="speech-tts-dialog"
      title="语音合成（TTS）配置"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
          <span className="font-medium text-sm">{"启用语音合成（TTS）"}</span>
          <Switch
            aria-label="启用语音合成（TTS）"
            checked={draft.enabled}
            data-testid="speech-tts-enabled"
            onCheckedChange={(checked) =>
              setDraft((prev) => ({ ...prev, enabled: checked }))
            }
          />
        </div>

        <Field>
          <FieldLabel htmlFor="speech-tts-provider">
            {"TTS 服务厂商"}
          </FieldLabel>
          <Select
            onValueChange={(value) => {
              if (value === "openai" || value === "fish") {
                handleProviderChange(value);
              }
            }}
            value={draft.provider}
          >
            <SelectTrigger
              className="w-full"
              data-testid="speech-tts-provider"
              id="speech-tts-provider"
            >
              <SelectValue>{preset.label}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(
                Object.keys(SPEECH_TTS_PROVIDER_PRESETS) as SpeechTtsProvider[]
              ).map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {SPEECH_TTS_PROVIDER_PRESETS[kind].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription>{preset.note}</FieldDescription>
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={!urlValid}>
            <FieldLabel htmlFor="speech-tts-base">
              {"TTS 接口地址（Base URL）"}
            </FieldLabel>
            <Input
              aria-invalid={!urlValid}
              className="font-mono"
              data-testid="speech-tts-base"
              id="speech-tts-base"
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, baseUrl: event.target.value }))
              }
              placeholder={preset.baseUrl}
              spellCheck={false}
              value={draft.baseUrl}
            />
            {!urlValid ? (
              <FieldError>
                {"须为 http:// 或 https:// 地址，且不含查询参数或凭据。"}
              </FieldError>
            ) : null}
          </Field>

          <Field>
            <FieldLabel htmlFor="speech-tts-model">{"TTS 模型名称"}</FieldLabel>
            <Input
              className="font-mono"
              data-testid="speech-tts-model"
              id="speech-tts-model"
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, model: event.target.value }))
              }
              placeholder={preset.model}
              spellCheck={false}
              value={draft.model}
            />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="speech-tts-voice">
              {"默认发音人 / 音色 ID"}
            </FieldLabel>
            <Input
              className="font-mono"
              data-testid="speech-tts-voice"
              id="speech-tts-voice"
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, voice: event.target.value }))
              }
              placeholder={
                draft.provider === "fish"
                  ? "填写 Fish Audio 模型 ID（留空用默认）"
                  : "alloy"
              }
              spellCheck={false}
              value={draft.voice}
            />
          </Field>

          <Field data-invalid={parsedSpeed === null}>
            <FieldLabel htmlFor="speech-tts-speed">
              {"默认语速（0.25 – 4.0）"}
            </FieldLabel>
            <Input
              aria-invalid={parsedSpeed === null}
              className="font-mono"
              data-testid="speech-tts-speed"
              id="speech-tts-speed"
              inputMode="decimal"
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, speedRaw: event.target.value }))
              }
              value={draft.speedRaw}
            />
            {parsedSpeed === null ? (
              <FieldError>{"请输入 0.25 到 4.0 之间的数字。"}</FieldError>
            ) : null}
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="speech-tts-key">{"TTS API 密钥"}</FieldLabel>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SecretInput
                className="font-mono"
                data-testid="speech-tts-key"
                disabled={draft.clearApiKey}
                id="speech-tts-key"
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    apiKey: event.target.value,
                    clearApiKey: false,
                  }))
                }
                placeholder={
                  current.ttsKeySource === "none" ? "粘贴 API 密钥" : "留空不改"
                }
                value={draft.apiKey}
              />
            </div>
            {current.ttsKeySource === "saved" ? (
              <Button
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    apiKey: "",
                    clearApiKey: !prev.clearApiKey,
                  }))
                }
                size="sm"
                type="button"
                variant={draft.clearApiKey ? "destructive" : "outline"}
              >
                {draft.clearApiKey ? "撤销清空" : "清空密钥"}
              </Button>
            ) : null}
          </div>
          <FieldDescription data-private="">
            {keyHintText(
              draft.apiKey,
              current.ttsKeySource,
              current.ttsKeyHint,
              draft.clearApiKey,
              "填写密钥或在环境变量中配置 SPEECH_TTS_API_KEY；无鉴权本地服务可留空。",
            )}
          </FieldDescription>
        </Field>
      </div>
    </SettingsDialog>
  );
}

function VoiceBrowserDialog({
  open,
  onOpenChange,
  current,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: SpeechSettingsView;
}) {
  const queryClient = useQueryClient();
  const [voiceInput, setVoiceInput] = useState("");
  const [voiceQuery, setVoiceQuery] = useState("");
  const saveMutation = useMutation(saveSpeechSettingsMutationOptions(queryClient));

  const voicesQuery = useQuery({
    queryKey: speechKeys.voices(voiceQuery),
    queryFn: ({ signal }) => fetchSpeechVoices(voiceQuery, signal),
    staleTime: 30_000,
    enabled: open,
  });

  const preset = SPEECH_TTS_PROVIDER_PRESETS[current.tts.provider];
  const canPreview =
    isValidHttpUrl(current.tts.baseUrl || preset.baseUrl) &&
    (current.tts.provider === "fish" || Boolean(current.tts.model.trim()));

  const playback = useSpeechPlayback({
    synthesize: (input) =>
      testSpeechTts({
        text: input.text,
        provider: current.tts.provider,
        baseUrl: current.tts.baseUrl.trim() || preset.baseUrl,
        model: current.tts.model.trim(),
        voice: input.voice ?? current.tts.voice.trim(),
        speed: current.tts.speed || DEFAULT_SPEECH_TTS_SPEED,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    onError: (message) => toast.error(message),
  });

  function toggleVoicePreview(voice: SpeechVoiceItem) {
    const itemId = `voice:${voice.provider}:${voice.id}`;
    const isActive =
      playback.activeId === itemId &&
      (playback.status === "loading" || playback.status === "playing");
    if (isActive) {
      playback.stop();
      return;
    }
    void playback.speak({
      id: itemId,
      text:
        voice.previewText?.trim() ||
        `你好，这是音色 ${voice.name} 的语音合成试听。`,
      voice: voice.id,
    });
  }

  async function selectDefaultVoice(voice: SpeechVoiceItem) {
    const nextProvider = voice.provider;
    const prevPreset = SPEECH_TTS_PROVIDER_PRESETS[current.tts.provider];
    const nextPreset = SPEECH_TTS_PROVIDER_PRESETS[nextProvider];
    const swapProvider = nextProvider !== current.tts.provider;
    const nextBaseUrl =
      swapProvider &&
      (!current.tts.baseUrl.trim() ||
        current.tts.baseUrl.trim() === prevPreset.baseUrl)
        ? nextPreset.baseUrl
        : current.tts.baseUrl;
    const nextModel =
      swapProvider &&
      (!current.tts.model.trim() || current.tts.model.trim() === prevPreset.model)
        ? nextPreset.model
        : current.tts.model;

    try {
      await saveMutation.mutateAsync({
        asr: preserveAsrPayload(current),
        tts: {
          enabled: current.tts.enabled,
          provider: nextProvider,
          baseUrl: nextBaseUrl,
          model: nextModel,
          voice: voice.id,
          speed: current.tts.speed || DEFAULT_SPEECH_TTS_SPEED,
        },
      });
      toast.success(`已将「${voice.name}」设为默认音色`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "设置默认音色失败");
    }
  }

  return (
    <SettingsDialog
      className="sm:max-w-xl"
      description="内置 OpenAI 常用音色；保存并启用 Fish Audio 后自动融合搜索其公共音色库。"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          playback.stop();
          saveMutation.reset();
        }
        onOpenChange(nextOpen);
      }}
      open={open}
      title="音色搜索与试听"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="搜索音色"
            className="min-w-0 flex-[1_1_11rem]"
            data-testid="speech-voice-search"
            onChange={(event) => setVoiceInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                setVoiceQuery(voiceInput.trim());
              }
            }}
            placeholder="输入音色名、ID、语种或风格关键字…"
            value={voiceInput}
          />
          <Button
            data-testid="speech-voice-search-btn"
            onClick={() => setVoiceQuery(voiceInput.trim())}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconSearch className="size-4" />
            {"搜索"}
          </Button>
        </div>

        {voicesQuery.isPending ? (
          <PageSkeleton rows={3} />
        ) : voicesQuery.error ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void voicesQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            title={voicesQuery.error.message}
          />
        ) : (voicesQuery.data?.length ?? 0) === 0 ? (
          <PageEmpty>
            {"没有找到匹配的音色，换个关键字试试，或确认已配置 Fish Audio 服务。"}
          </PageEmpty>
        ) : (
          <div className="space-y-2" data-testid="speech-voice-list">
            {(voicesQuery.data ?? []).map((voice) => {
              const itemId = `voice:${voice.provider}:${voice.id}`;
              const isSelected = current.tts.voice.trim() === voice.id;
              const isLoading =
                playback.activeId === itemId && playback.status === "loading";
              const isPlaying =
                playback.activeId === itemId && playback.status === "playing";
              const metaParts = [
                voice.provider === "fish" ? "Fish Audio" : "OpenAI",
                voice.language,
                voice.gender,
              ].filter(Boolean);

              return (
                <Item key={`${voice.provider}:${voice.id}`} size="sm" variant="muted">
                  <ItemContent>
                    <ItemTitle>{voice.name}</ItemTitle>
                    <ItemDescription className="font-mono text-xs">
                      {`${voice.id} · ${metaParts.join(" / ")}`}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <Button
                      disabled={!canPreview}
                      onClick={() => toggleVoicePreview(voice)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {isLoading ? (
                        <IconLoader2 className="size-3.5 animate-spin" />
                      ) : isPlaying ? (
                        <IconPlayerStop className="size-3.5" />
                      ) : (
                        <IconPlayerPlay className="size-3.5" />
                      )}
                      {isLoading ? "合成中" : isPlaying ? "停止" : "试听"}
                    </Button>
                    <Button
                      disabled={isSelected || saveMutation.isPending}
                      onClick={() => void selectDefaultVoice(voice)}
                      size="sm"
                      type="button"
                      variant={isSelected ? "secondary" : "outline"}
                    >
                      {isSelected ? <IconCheck className="size-3.5" /> : null}
                      {isSelected ? "已选" : "设为默认"}
                    </Button>
                  </ItemActions>
                </Item>
              );
            })}
          </div>
        )}
      </div>
    </SettingsDialog>
  );
}

function SpeechSettingsBody({ current }: { current: SpeechSettingsView }) {
  const [dialog, setDialog] = useState<"asr" | "tts" | "voices" | null>(null);
  const [asrProbe, setAsrProbe] = useState<ProbeFeedback>(null);
  const [asrDraft, setAsrDraft] = useState<AsrDraft>(() =>
    asrDraftFromView(current),
  );
  const [ttsDraft, setTtsDraft] = useState<TtsDraft>(() =>
    ttsDraftFromView(current),
  );

  function openAsr() {
    setAsrDraft(asrDraftFromView(current));
    setDialog("asr");
  }

  function openTts() {
    setTtsDraft(ttsDraftFromView(current));
    setDialog("tts");
  }

  return (
    <div data-testid="speech-settings-card">
      <PageRows>
        <SettingsRow
          badge={
            <StatusPill
              dot={current.asr.enabled}
              tone={current.asr.enabled ? "ok" : "neutral"}
            >
              {current.asr.enabled ? "已启用" : "未启用"}
            </StatusPill>
          }
          description={`${current.asr.model || "未填写模型"} · ${current.asr.baseUrl || "默认端点"}`}
          icon={IconMicrophone}
          kind="action"
          onClick={openAsr}
          testId="speech-asr-open"
          title="语音识别（ASR）"
          value={current.asrKeySource === "none" ? "无自设密钥" : "编辑"}
        />
        <SettingsRow
          badge={
            <StatusPill
              dot={current.tts.enabled}
              tone={current.tts.enabled ? "ok" : "neutral"}
            >
              {current.tts.enabled ? "已启用" : "未启用"}
            </StatusPill>
          }
          description={`${SPEECH_TTS_PROVIDER_PRESETS[current.tts.provider].label.replace(/（.*）/, "")} · ${current.tts.model || SPEECH_TTS_PROVIDER_PRESETS[current.tts.provider].model} · 语速 ${current.tts.speed || DEFAULT_SPEECH_TTS_SPEED}x`}
          icon={IconVolume}
          kind="action"
          onClick={openTts}
          testId="speech-tts-open"
          title="语音合成（TTS）"
          value={current.tts.voice || "默认音色"}
        />
        <SettingsRow
          description="检索内置 OpenAI 与 Fish Audio 公共音色，一键试听并设为默认发音人。"
          icon={IconSearch}
          kind="action"
          onClick={() => setDialog("voices")}
          testId="speech-voices-open"
          title="音色库与试听"
          value={current.tts.voice || "浏览"}
        />
      </PageRows>

      <AsrConfigDialog
        asrProbe={asrProbe}
        current={current}
        draft={asrDraft}
        onOpenChange={(open) => setDialog(open ? "asr" : null)}
        open={dialog === "asr"}
        setAsrProbe={setAsrProbe}
        setDraft={setAsrDraft}
      />

      <TtsConfigDialog
        current={current}
        draft={ttsDraft}
        onOpenChange={(open) => setDialog(open ? "tts" : null)}
        open={dialog === "tts"}
        setDraft={setTtsDraft}
      />

      <VoiceBrowserDialog
        current={current}
        onOpenChange={(open) => setDialog(open ? "voices" : null)}
        open={dialog === "voices"}
      />
    </div>
  );
}

/** 挂载在 `/admin/models` 语音 Tab 的「语音服务（ASR / TTS）」管理区。 */
export function SpeechSettingsSection() {
  const settings = useQuery(speechSettingsQueryOptions());

  return (
    <div className="media-anchor" id="speech-service">
      <PageSection
        description="统一配置语音识别（ASR）与语音合成（TTS）。支持 OpenAI 兼容与 Fish Audio，保存后实时生效。"
        settingItem="models.speech-service"
        title="语音服务（ASR / TTS）"
      >
        {settings.isPending ? (
          <PageSkeleton rows={3} />
        ) : settings.error || !settings.data ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void settings.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            title={settings.error?.message ?? "无法加载语音服务设置"}
          />
        ) : (
          <SpeechSettingsBody current={settings.data} />
        )}
      </PageSection>
    </div>
  );
}
