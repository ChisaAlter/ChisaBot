import { IconEye, IconPhoto } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { PageRows } from "@/components/layout/page-shell";
import { useAsyncAction, useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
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
import { toast } from "@/components/ui/toast";
import {
  saveImageDefaultMutationOptions,
  savePersonalImageMutationOptions,
  savePersonalVisionMutationOptions,
  saveVisionDefaultMutationOptions,
  testImageModel,
  testVisionModel,
} from "@/lib/media-models";
import {
  IMAGE_PROVIDER_PRESETS,
  type ImageProviderKind,
  type ImageSettingsView,
} from "../../../../shared/chat-files";
import {
  type MediaDefaultsSummary,
  type PersonalImageView,
  type PersonalVisionView,
  VISION_PRESET,
  type VisionSettingsView,
} from "../../../../shared/media-models";
import {
  SecretInput,
  SettingsDialog,
  SettingsRow,
  SettingsTabs,
  StatusPill,
} from "./settings-primitives";

/**
 * 生图模型 / 识图模型的设置行与按需编辑弹窗（DESIGN.md §59）：
 * - scope = default：管理员默认（`/admin/models`）；
 * - scope = personal：个人覆盖（`/settings/media`），未设则用默认。
 */

type Probe = { ok: boolean; message: string } | null;
type ImageForm = {
  provider: ImageProviderKind;
  baseUrl: string;
  model: string;
  editModel: string;
  apiKey: string;
};
type VisionForm = { baseUrl: string; model: string; apiKey: string };

const validUrl = (v: string) => /^https?:\/\/\S+$/.test(v.trim());

function keyNote(
  typed: string,
  keySource: "saved" | "environment" | "none",
  keyHint: string,
  missing: string,
) {
  if (typed.trim()) return "保存后替换已存的密钥。";
  if (keySource === "saved") {
    return `已保存${keyHint ? `（末四位 ${keyHint}）` : ""}，留空不改。`;
  }
  if (keySource === "environment") {
    return `沿用部署环境变量里的密钥${keyHint ? `（末四位 ${keyHint}）` : ""}。`;
  }
  return missing;
}

function ProbeNotice({ probe, testId }: { probe: Probe; testId: string }) {
  if (!probe) return null;
  return (
    <p
      className={probe.ok ? "img-probe is-ok" : "img-probe is-bad"}
      data-testid={testId}
      role="status"
    >
      {probe.message}
    </p>
  );
}

function ImageFields({
  form,
  setForm,
  idPrefix,
  keyText,
  keyEmpty,
}: {
  form: ImageForm;
  setForm: (next: ImageForm) => void;
  idPrefix: string;
  keyText: string;
  keyEmpty: boolean;
}) {
  const preset = IMAGE_PROVIDER_PRESETS[form.provider];

  function pickProvider(provider: ImageProviderKind) {
    const next = IMAGE_PROVIDER_PRESETS[provider];
    setForm(
      form.provider === provider
        ? form
        : {
            ...form,
            provider,
            baseUrl: next.baseUrl,
            model: next.model,
            editModel: "",
            apiKey: "",
          },
    );
  }

  return (
    <div className="space-y-4">
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-provider`}>{"接口类型"}</FieldLabel>
        <Select
          onValueChange={(value) => pickProvider(value as ImageProviderKind)}
          value={form.provider}
        >
          <SelectTrigger className="w-full" id={`${idPrefix}-provider`}>
            <SelectValue>{preset.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(IMAGE_PROVIDER_PRESETS) as ImageProviderKind[]).map(
              (kind) => (
                <SelectItem key={kind} value={kind}>
                  {IMAGE_PROVIDER_PRESETS[kind].label}
                </SelectItem>
              ),
            )}
          </SelectContent>
        </Select>
        <FieldDescription>{preset.editNote}</FieldDescription>
      </Field>

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-base`}>{"接口地址"}</FieldLabel>
        <Input
          className="font-mono"
          data-testid={`${idPrefix}-base`}
          id={`${idPrefix}-base`}
          onChange={(event) =>
            setForm({ ...form, baseUrl: event.target.value })
          }
          placeholder={preset.baseUrl}
          spellCheck={false}
          value={form.baseUrl}
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-model`}>{"生成模型"}</FieldLabel>
          <Input
            className="font-mono"
            data-testid={`${idPrefix}-model`}
            id={`${idPrefix}-model`}
            onChange={(event) =>
              setForm({ ...form, model: event.target.value })
            }
            placeholder={preset.model}
            spellCheck={false}
            value={form.model}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-edit`}>
            {"修改模型（留空同生成模型）"}
          </FieldLabel>
          <Input
            className="font-mono"
            id={`${idPrefix}-edit`}
            onChange={(event) =>
              setForm({ ...form, editModel: event.target.value })
            }
            placeholder={form.model || preset.model}
            spellCheck={false}
            value={form.editModel}
          />
        </Field>
      </div>

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-key`}>{"API 密钥"}</FieldLabel>
        <SecretInput
          className="font-mono"
          data-testid={`${idPrefix}-key`}
          id={`${idPrefix}-key`}
          onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
          placeholder={keyEmpty ? "粘贴密钥" : "留空不改"}
          value={form.apiKey}
        />
        <FieldDescription>{keyText}</FieldDescription>
      </Field>
    </div>
  );
}

function imageFormFromDefault(current: ImageSettingsView): ImageForm {
  return {
    provider: current.provider,
    baseUrl:
      current.baseUrl || IMAGE_PROVIDER_PRESETS[current.provider].baseUrl,
    model: current.model || IMAGE_PROVIDER_PRESETS[current.provider].model,
    editModel: current.editModel,
    apiKey: "",
  };
}

function imageFormFromPersonal(current: PersonalImageView): ImageForm {
  const preset = IMAGE_PROVIDER_PRESETS[current.provider];
  return {
    provider: current.provider,
    baseUrl: current.baseUrl || preset.baseUrl,
    model: current.model || preset.model,
    editModel: current.editModel,
    apiKey: "",
  };
}

/** 管理员：所有人的生图默认（渐进披露行 + 弹窗配置）。 */
export function ImageDefaultCard({ current }: { current: ImageSettingsView }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ImageForm>(() => imageFormFromDefault(current));
  const [probe, setProbe] = useState<Probe>(null);
  const saveMutation = useMutation(saveImageDefaultMutationOptions(queryClient));
  const saveState = useMutationFeedback(saveMutation);

  const preset = IMAGE_PROVIDER_PRESETS[current.provider];
  const formPreset = IMAGE_PROVIDER_PRESETS[form.provider];
  const initialForm = imageFormFromDefault(current);
  const dirty =
    form.provider !== initialForm.provider ||
    form.baseUrl !== initialForm.baseUrl ||
    form.model !== initialForm.model ||
    form.editModel !== initialForm.editModel ||
    form.apiKey !== "";
  const fieldsValid = validUrl(form.baseUrl) && form.model.trim() !== "";
  const urlOk = !form.baseUrl.trim() || validUrl(form.baseUrl);
  const canSave = current.enabled ? fieldsValid : urlOk;
  const effectiveKeySource =
    form.provider === current.provider ? current.keySource : "none";

  const updateForm = (next: ImageForm) => {
    if (
      next.provider !== form.provider ||
      next.baseUrl !== form.baseUrl ||
      next.model !== form.model ||
      next.apiKey !== form.apiKey
    ) {
      setProbe(null);
    }
    setForm(next);
  };

  const testAction = useAsyncAction(
    async () => {
      try {
        const result = await testImageModel({
          scope: "default",
          provider: form.provider,
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        });
        setProbe(result);
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "检查失败，请重试";
        setProbe({ ok: false, message });
        throw error;
      }
    },
    { errorToast: false },
  );

  function openDialog() {
    setForm(imageFormFromDefault(current));
    setProbe(null);
    saveMutation.reset();
    testAction.reset();
    setOpen(true);
  }

  function closeDialog() {
    setOpen(false);
    setProbe(null);
    saveMutation.reset();
    testAction.reset();
  }

  async function submitDialog() {
    if (!canSave || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync({
        enabled: current.enabled,
        provider: form.provider,
        baseUrl: form.baseUrl.trim() || formPreset.baseUrl,
        model: form.model.trim() || formPreset.model,
        editModel: form.editModel.trim(),
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      });
      setForm((prev) => ({ ...prev, apiKey: "" }));
      setProbe(null);
      toast.success("已保存生图模型配置");
      closeDialog();
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    const resolvedUrl = current.baseUrl.trim() || preset.baseUrl;
    const resolvedModel = current.model.trim() || preset.model;
    if (nextEnabled && (!validUrl(resolvedUrl) || !resolvedModel)) {
      openDialog();
      return;
    }
    try {
      await saveMutation.mutateAsync({
        enabled: nextEnabled,
        provider: current.provider,
        baseUrl: resolvedUrl,
        model: resolvedModel,
        editModel: current.editModel.trim(),
      });
      toast.success(nextEnabled ? "已开启部署默认生图能力" : "已关闭部署默认生图能力");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "更新生图开关失败");
    }
  }

  const note = keyNote(
    form.apiKey,
    effectiveKeySource,
    effectiveKeySource === "none" ? "" : current.keyHint,
    form.provider === "minimax"
      ? "没有密钥：填一个，或在部署环境变量里配置 MINIMAX_API_KEY。"
      : "没有密钥：填一个，或在部署环境变量里配置 IMAGE_API_KEY。",
  );

  return (
    <div data-testid="image-default">
      <PageRows>
        <SettingsRow
          badge={
            current.ready ? (
              <StatusPill dot tone="ok">
                {"就绪"}
              </StatusPill>
            ) : current.enabled ? (
              <StatusPill tone="warn">{"待补全密钥"}</StatusPill>
            ) : undefined
          }
          checked={current.enabled}
          description={
            current.ready
              ? "已打开：机器人可以画图、改图（设了个人模型的人用他自己的）。"
              : current.enabled
                ? "开关已打开，请点击下方配置补全有效接口或密钥。"
                : "关闭时，没设自己生图模型的人用不了画图。"
          }
          disabled={saveMutation.isPending}
          icon={IconPhoto}
          kind="toggle"
          onCheckedChange={(next) => void toggleEnabled(next)}
          switchLabel="允许机器人生成图片"
          testId="image-enabled"
          title="允许机器人生成图片"
        />
        <SettingsRow
          description={`${preset.label.replace(/（.*）/, "")} · ${current.model || preset.model}`}
          icon={IconPhoto}
          kind="action"
          onClick={openDialog}
          title="生图接口与模型"
          value={current.keySource === "none" ? "未设密钥" : "配置"}
        />
      </PageRows>

      <SettingsDialog
        description="配置全站默认的画图、改图接口；个人设置了自己模型的成员优先用自己的。"
        dirty={dirty}
        error={saveMutation.error?.message ?? null}
        footer={
          <>
            <Button
              disabled={!fieldsValid}
              feedback="test"
              onClick={() => void testAction.run()}
              state={testAction.state}
              type="button"
              variant="outline"
            >
              {"检查（不生成图片）"}
            </Button>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <Button
                onClick={closeDialog}
                type="button"
                variant="ghost"
              >
                {"取消"}
              </Button>
              <Button
                data-testid="image-save"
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
          if (nextOpen) setOpen(true);
          else closeDialog();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void submitDialog();
        }}
        open={open}
        title="生图模型配置（部署默认）"
      >
        <div className="space-y-4">
          <ImageFields
            form={form}
            idPrefix="img"
            keyEmpty={effectiveKeySource === "none"}
            keyText={note}
            setForm={updateForm}
          />
          <ProbeNotice probe={probe} testId="image-probe" />
        </div>
      </SettingsDialog>
    </div>
  );
}

/** 个人：用默认，或者自己的生图接口。 */
export function ImagePersonalCard({
  current,
  defaults,
}: {
  current: PersonalImageView;
  defaults: MediaDefaultsSummary;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(current.mode);
  const [form, setForm] = useState<ImageForm>(() =>
    imageFormFromPersonal(current),
  );
  const [probe, setProbe] = useState<Probe>(null);
  const saveMutation = useMutation(savePersonalImageMutationOptions(queryClient));
  const saveState = useMutationFeedback(saveMutation);

  const initialForm = imageFormFromPersonal(current);
  const dirty =
    mode !== current.mode ||
    (mode === "custom" &&
      (form.provider !== initialForm.provider ||
        form.baseUrl !== initialForm.baseUrl ||
        form.model !== initialForm.model ||
        form.editModel !== initialForm.editModel ||
        form.apiKey !== ""));

  const updateForm = (next: ImageForm) => {
    if (
      next.provider !== form.provider ||
      next.baseUrl !== form.baseUrl ||
      next.model !== form.model ||
      next.apiKey !== form.apiKey
    ) {
      setProbe(null);
    }
    setForm(next);
  };

  const effectiveKeySource =
    form.provider === current.provider ? current.keySource : "none";
  const hasKey =
    form.apiKey.trim() !== "" || effectiveKeySource === "saved";
  const valid =
    mode === "default" ||
    (validUrl(form.baseUrl) && form.model.trim() !== "" && hasKey);

  const testAction = useAsyncAction(
    async () => {
      try {
        const result = await testImageModel({
          scope: "personal",
          provider: form.provider,
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        });
        setProbe(result);
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "检查失败，请重试";
        setProbe({ ok: false, message });
        throw error;
      }
    },
    { errorToast: false },
  );

  function openDialog() {
    setMode(current.mode);
    setForm(imageFormFromPersonal(current));
    setProbe(null);
    saveMutation.reset();
    testAction.reset();
    setOpen(true);
  }

  function closeDialog() {
    setOpen(false);
    setProbe(null);
    saveMutation.reset();
    testAction.reset();
  }

  async function submitDialog() {
    if (!valid || saveMutation.isPending) return;
    try {
      await saveMutation.mutateAsync(
        mode === "default"
          ? { mode }
          : {
              mode,
              provider: form.provider,
              baseUrl: form.baseUrl.trim(),
              model: form.model.trim(),
              editModel: form.editModel.trim(),
              ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
            },
      );
      setForm((prev) => ({ ...prev, apiKey: "" }));
      setProbe(null);
      toast.success("已保存我的生图设置");
      closeDialog();
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  const defaultText = defaults.image.ready
    ? `默认：${IMAGE_PROVIDER_PRESETS[defaults.image.provider].label.replace(/（.*）/, "")} · ${defaults.image.model}`
    : "管理员还没打开默认的生图模型：用默认时机器人不能画图。";

  const summaryDescription =
    current.mode === "default"
      ? defaults.image.ready
        ? defaultText
        : "使用部署默认；当前管理员尚未启用默认生图模型。"
      : `${IMAGE_PROVIDER_PRESETS[current.provider].label.replace(/（.*）/, "")} · ${current.model || "未命名模型"}`;

  return (
    <div data-testid="image-personal">
      <PageRows>
        <SettingsRow
          description={summaryDescription}
          icon={IconPhoto}
          kind="action"
          onClick={openDialog}
          title="生图模型来源"
          value={current.mode === "default" ? "用默认" : "我自己的"}
        />
      </PageRows>

      <SettingsDialog
        description="选择沿用管理员默认配置，或使用自己的生图模型和密钥。"
        dirty={dirty}
        error={saveMutation.error?.message ?? null}
        footer={
          <>
            {mode === "custom" ? (
              <Button
                disabled={
                  !validUrl(form.baseUrl) || !form.model.trim() || !hasKey
                }
                feedback="test"
                onClick={() => void testAction.run()}
                state={testAction.state}
                type="button"
                variant="outline"
              >
                {"检查（不生成图片）"}
              </Button>
            ) : null}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <Button
                onClick={closeDialog}
                type="button"
                variant="ghost"
              >
                {"取消"}
              </Button>
              <Button
                data-testid="my-image-save"
                disabled={!valid || saveMutation.isPending}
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
          if (nextOpen) setOpen(true);
          else closeDialog();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void submitDialog();
        }}
        open={open}
        title="我的生图模型"
      >
        <div className="space-y-4">
          <SettingsTabs
            ariaLabel="生图模型来源"
            items={[
              { id: "default", label: "用默认" },
              { id: "custom", label: "我自己的" },
            ]}
            onChange={setMode}
            value={mode}
          />
          <p className="text-muted-foreground text-xs leading-relaxed">
            {mode === "default"
              ? defaultText
              : "只有你的机器人用它，费用记在你的密钥上。"}
          </p>
          {mode === "custom" ? (
            <ImageFields
              form={form}
              idPrefix="my-img"
              keyEmpty={effectiveKeySource === "none"}
              keyText={keyNote(
                form.apiKey,
                effectiveKeySource,
                effectiveKeySource === "none" ? "" : current.keyHint,
                "填你自己的密钥。",
              )}
              setForm={updateForm}
            />
          ) : null}
          <ProbeNotice probe={probe} testId="my-image-probe" />
        </div>
      </SettingsDialog>
    </div>
  );
}

// ------------------------------------------------------------------ 识图

const VISION_EXPLAIN =
  "识图模型只在聊天模型看不了图时用：先把图片写成详细描述（含图里的文字）再交给聊天模型，同一张图只描述一次。机器人用 image_inspect 追问图片细节时也用它。";

function VisionFields({
  form,
  setForm,
  idPrefix,
  keyText,
  keyEmpty,
}: {
  form: VisionForm;
  setForm: (next: VisionForm) => void;
  idPrefix: string;
  keyText: string;
  keyEmpty: boolean;
}) {
  return (
    <div className="space-y-4">
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-base`}>
          {"接口地址（OpenAI 兼容）"}
        </FieldLabel>
        <Input
          className="font-mono"
          data-testid={`${idPrefix}-base`}
          id={`${idPrefix}-base`}
          onChange={(event) =>
            setForm({ ...form, baseUrl: event.target.value })
          }
          placeholder={VISION_PRESET.baseUrl}
          spellCheck={false}
          value={form.baseUrl}
        />
        <FieldDescription>
          {"走 /chat/completions，消息里带图片。GPT-4o、Qwen-VL、GLM-4V 等均可。"}
        </FieldDescription>
      </Field>

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-model`}>{"模型"}</FieldLabel>
        <Input
          className="font-mono"
          data-testid={`${idPrefix}-model`}
          id={`${idPrefix}-model`}
          onChange={(event) => setForm({ ...form, model: event.target.value })}
          placeholder={VISION_PRESET.model}
          spellCheck={false}
          value={form.model}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-key`}>{"API 密钥"}</FieldLabel>
        <SecretInput
          className="font-mono"
          data-testid={`${idPrefix}-key`}
          id={`${idPrefix}-key`}
          onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
          placeholder={keyEmpty ? "粘贴密钥" : "留空不改"}
          value={form.apiKey}
        />
        <FieldDescription>{keyText}</FieldDescription>
      </Field>
    </div>
  );
}

function VisionConfigDialog<Mode extends string>({
  open,
  onOpenChange,
  scope,
  title,
  initialMode,
  initialForm,
  dirty,
  current,
  options,
  note,
  idPrefix,
  testId,
  mode,
  setMode,
  form,
  setForm,
  onSave,
  saving,
  error,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: "default" | "personal";
  title: string;
  initialMode: Mode;
  initialForm: VisionForm;
  dirty: boolean;
  current: { keySource: "saved" | "none"; keyHint: string };
  options: readonly { id: Mode; label: string }[];
  note: string;
  idPrefix: string;
  testId: string;
  mode: Mode;
  setMode: (next: Mode) => void;
  form: VisionForm;
  setForm: (next: VisionForm) => void;
  onSave: () => Promise<void>;
  saving: boolean;
  error?: string | null;
}) {
  const [probe, setProbe] = useState<Probe>(null);
  const hasKey = form.apiKey.trim() !== "" || current.keySource === "saved";
  const fieldsOk = validUrl(form.baseUrl) && form.model.trim() !== "" && hasKey;
  const valid = mode !== "custom" || fieldsOk;
  const isDirty =
    dirty ||
    mode !== initialMode ||
    (mode === "custom" &&
      (form.baseUrl !== initialForm.baseUrl ||
        form.model !== initialForm.model ||
        form.apiKey !== ""));

  const testAction = useAsyncAction(
    async () => {
      try {
        const result = await testVisionModel({
          scope,
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        });
        setProbe(result);
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "检查失败，请重试";
        setProbe({ ok: false, message });
        throw error;
      }
    },
    { errorToast: false },
  );

  const resetTest = testAction.reset;
  useEffect(() => {
    if (!open) {
      setProbe(null);
      resetTest();
    }
  }, [open, resetTest]);

  return (
    <SettingsDialog
      description={VISION_EXPLAIN}
      dirty={isDirty}
      error={error}
      footer={
        <>
          {mode === "custom" ? (
            <Button
              disabled={!fieldsOk}
              feedback="test"
              onClick={() => void testAction.run()}
              state={testAction.state}
              type="button"
              variant="outline"
            >
              {"检查（发一张小图）"}
            </Button>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid={`${idPrefix}-save`}
              disabled={!valid || saving}
              type="submit"
            >
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !saving) void onSave();
      }}
      open={open}
      testId={testId}
      title={title}
    >
      <div className="space-y-4">
        <SettingsTabs
          ariaLabel="识图方式"
          items={options}
          onChange={setMode}
          value={mode}
        />
        <p className="text-muted-foreground text-xs leading-relaxed">{note}</p>
        {mode === "custom" ? (
          <VisionFields
            form={form}
            idPrefix={idPrefix}
            keyEmpty={current.keySource === "none"}
            keyText={keyNote(
              form.apiKey,
              current.keySource,
              current.keyHint,
              "填识图接口的密钥。",
            )}
            setForm={(next) => {
              if (
                next.baseUrl !== form.baseUrl ||
                next.model !== form.model ||
                next.apiKey !== form.apiKey
              ) {
                setProbe(null);
              }
              setForm(next);
            }}
          />
        ) : null}
        <ProbeNotice probe={probe} testId={`${idPrefix}-probe`} />
      </div>
    </SettingsDialog>
  );
}

/** 管理员：所有人的识图默认。 */
export function VisionDefaultCard({ current }: { current: VisionSettingsView }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(current.mode);
  const initialForm: VisionForm = {
    baseUrl: current.baseUrl,
    model: current.model,
    apiKey: "",
  };
  const [form, setForm] = useState<VisionForm>(initialForm);
  const saveMutation = useMutation(saveVisionDefaultMutationOptions(queryClient));

  function openDialog() {
    setMode(current.mode);
    setForm({ baseUrl: current.baseUrl, model: current.model, apiKey: "" });
    saveMutation.reset();
    setOpen(true);
  }

  function closeDialog() {
    setOpen(false);
    saveMutation.reset();
  }

  async function save() {
    try {
      await saveMutation.mutateAsync(
        mode === "follow"
          ? { mode }
          : {
              mode,
              baseUrl: form.baseUrl.trim(),
              model: form.model.trim(),
              ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
            },
      );
      setForm((prev) => ({ ...prev, apiKey: "" }));
      toast.success("已保存识图模型配置");
      closeDialog();
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  return (
    <div data-testid="vision-default">
      <PageRows>
        <SettingsRow
          description={
            current.mode === "follow"
              ? "图片直接发给聊天模型；聊天模型不支持看图时提示管理员补充识图模型。"
              : `独立识图模型 · ${current.model || "未命名模型"}`
          }
          icon={IconEye}
          kind="action"
          onClick={openDialog}
          title="识图模型方式"
          value={current.mode === "follow" ? "跟随主模型" : "单独模型"}
        />
      </PageRows>

      <VisionConfigDialog
        current={current}
        dirty={false}
        error={saveMutation.error?.message ?? null}
        form={form}
        idPrefix="vis"
        initialForm={initialForm}
        initialMode={current.mode}
        mode={mode}
        note={
          mode === "follow"
            ? "图片直接发给聊天模型。聊天模型看不了图时，机器人会提示配置识图模型。"
            : VISION_EXPLAIN
        }
        onOpenChange={(nextOpen) => {
          if (nextOpen) setOpen(true);
          else closeDialog();
        }}
        onSave={save}
        open={open}
        options={[
          { id: "follow", label: "跟随主模型" },
          { id: "custom", label: "单独的识图模型" },
        ]}
        saving={saveMutation.isPending}
        scope="default"
        setForm={setForm}
        setMode={setMode}
        testId="vision-default-dialog"
        title="识图模型配置（部署默认）"
      />
    </div>
  );
}

/** 个人：用默认 / 跟随主模型 / 自己的识图模型。 */
export function VisionPersonalCard({
  current,
  defaults,
}: {
  current: PersonalVisionView;
  defaults: MediaDefaultsSummary;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(current.mode);
  const initialForm: VisionForm = {
    baseUrl: current.baseUrl,
    model: current.model,
    apiKey: "",
  };
  const [form, setForm] = useState<VisionForm>(initialForm);
  const saveMutation = useMutation(savePersonalVisionMutationOptions(queryClient));

  function openDialog() {
    setMode(current.mode);
    setForm({ baseUrl: current.baseUrl, model: current.model, apiKey: "" });
    saveMutation.reset();
    setOpen(true);
  }

  function closeDialog() {
    setOpen(false);
    saveMutation.reset();
  }

  async function save() {
    try {
      await saveMutation.mutateAsync(
        mode !== "custom"
          ? { mode }
          : {
              mode,
              baseUrl: form.baseUrl.trim(),
              model: form.model.trim(),
              ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
            },
      );
      setForm((prev) => ({ ...prev, apiKey: "" }));
      toast.success("已保存我的识图设置");
      closeDialog();
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  const defaultText = defaults.vision.ready
    ? `默认：识图模型 ${defaults.vision.model}（聊天模型看不了图时使用）`
    : "默认：跟随主模型（图片直接发给聊天模型）。";

  const summaryDescription =
    current.mode === "default"
      ? defaultText
      : current.mode === "follow"
        ? "图片直接发给你的聊天模型。"
        : `个人识图模型 · ${current.model || "未命名模型"}`;

  return (
    <div data-testid="vision-personal">
      <PageRows>
        <SettingsRow
          description={summaryDescription}
          icon={IconEye}
          kind="action"
          onClick={openDialog}
          title="识图模型方式"
          value={
            current.mode === "default"
              ? "用默认"
              : current.mode === "follow"
                ? "跟随主模型"
                : "我自己的"
          }
        />
      </PageRows>

      <VisionConfigDialog
        current={current}
        dirty={false}
        error={saveMutation.error?.message ?? null}
        form={form}
        idPrefix="my-vis"
        initialForm={initialForm}
        initialMode={current.mode}
        mode={mode}
        note={
          mode === "default"
            ? defaultText
            : mode === "follow"
              ? "图片直接发给你的聊天模型，不用识图模型。"
              : `${VISION_EXPLAIN}这个设置只对你的机器人生效。`
        }
        onOpenChange={(nextOpen) => {
          if (nextOpen) setOpen(true);
          else closeDialog();
        }}
        onSave={save}
        open={open}
        options={[
          { id: "default", label: "用默认" },
          { id: "follow", label: "跟随主模型" },
          { id: "custom", label: "我自己的" },
        ]}
        saving={saveMutation.isPending}
        scope="personal"
        setForm={setForm}
        setMode={setMode}
        testId="vision-personal-dialog"
        title="我的识图模型"
      />
    </div>
  );
}
