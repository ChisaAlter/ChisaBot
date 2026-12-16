import {
  IconMovie,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Field,
  FieldDescription,
  FieldError,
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
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  createMediaPoolEntryMutationOptions,
  deleteMediaPoolEntryMutationOptions,
  mediaPoolQueryOptions,
  updateMediaPoolEntryMutationOptions,
} from "@/lib/media-pool";
import {
  EMPTY_MEDIA_PARAM_SCHEMA,
  MAX_MEDIA_REFERENCE_IMAGES,
  MEDIA_CAPABILITIES,
  MEDIA_CAPABILITY_LABELS,
  MEDIA_POOL_PROVIDERS,
  MEDIA_PROVIDER_LABELS,
  type MediaCapability,
  type MediaParamSchema,
  type MediaPoolModelEntry,
  type MediaPoolProvider,
  normalizeMediaParamSchema,
} from "../../../../shared/media-pool";
import {
  SecretInput,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

type DraftForm = {
  id: string | null;
  label: string;
  capability: MediaCapability;
  provider: MediaPoolProvider;
  baseUrl: string;
  model: string;
  costHint: string;
  styleTagsText: string;
  maxReferenceImagesRaw: string;
  paramSchemaText: string;
  enabled: boolean;
  apiKey: string;
  keySource: "saved" | "none";
  keyHint: string;
};

const DEFAULT_SCHEMA_JSON = JSON.stringify(EMPTY_MEDIA_PARAM_SCHEMA, null, 2);

function emptyDraft(): DraftForm {
  return {
    id: null,
    label: "",
    capability: "image-generate",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-image-1",
    costHint: "",
    styleTagsText: "",
    maxReferenceImagesRaw: "4",
    paramSchemaText: DEFAULT_SCHEMA_JSON,
    enabled: true,
    apiKey: "",
    keySource: "none",
    keyHint: "",
  };
}

function draftFromEntry(entry: MediaPoolModelEntry): DraftForm {
  return {
    id: entry.id,
    label: entry.label,
    capability: entry.capability,
    provider: entry.provider,
    baseUrl: entry.baseUrl,
    model: entry.model,
    costHint: entry.costHint,
    styleTagsText: entry.styleTags.join(", "),
    maxReferenceImagesRaw: String(entry.maxReferenceImages),
    paramSchemaText: JSON.stringify(entry.paramSchema, null, 2),
    enabled: entry.enabled,
    apiKey: "",
    keySource: entry.keySource ?? "none",
    keyHint: entry.keyHint ?? "",
  };
}

function parseSchemaDraft(
  text: string,
): { ok: true; schema: MediaParamSchema } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: true, schema: EMPTY_MEDIA_PARAM_SCHEMA };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, message: "paramSchema 必须是 JSON 对象。" };
    }
    return { ok: true, schema: normalizeMediaParamSchema(parsed) };
  } catch {
    return {
      ok: false,
      message: "paramSchema JSON 格式有误，请检查括号与引号。",
    };
  }
}

function parseReferenceCount(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  if (
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_MEDIA_REFERENCE_IMAGES
  ) {
    return null;
  }
  return parsed;
}

function MediaPoolEntryDialog({
  open,
  onOpenChange,
  form,
  setForm,
  baseline,
  formError,
  setFormError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  form: DraftForm;
  setForm: React.Dispatch<React.SetStateAction<DraftForm>>;
  baseline: DraftForm;
  formError: string | null;
  setFormError: (msg: string | null) => void;
}) {
  const queryClient = useQueryClient();

  const createMutation = useMutation(
    createMediaPoolEntryMutationOptions(queryClient),
  );
  const updateMutation = useMutation(
    updateMediaPoolEntryMutationOptions(queryClient),
  );
  const deleteMutation = useMutation(
    deleteMediaPoolEntryMutationOptions(queryClient),
  );
  const activeSave = form.id ? updateMutation : createMutation;
  const saveState = useMutationFeedback(activeSave);

  const dirty =
    form.label !== baseline.label ||
    form.capability !== baseline.capability ||
    form.provider !== baseline.provider ||
    form.baseUrl !== baseline.baseUrl ||
    form.model !== baseline.model ||
    form.costHint !== baseline.costHint ||
    form.styleTagsText !== baseline.styleTagsText ||
    form.maxReferenceImagesRaw !== baseline.maxReferenceImagesRaw ||
    form.paramSchemaText !== baseline.paramSchemaText ||
    form.enabled !== baseline.enabled ||
    form.apiKey !== "";

  const schemaCheck = parseSchemaDraft(form.paramSchemaText);
  const refCount = parseReferenceCount(form.maxReferenceImagesRaw);
  const canSubmit = Boolean(
    form.label.trim() &&
      /^https?:\/\/\S+/.test(form.baseUrl.trim()) &&
      form.model.trim() &&
      schemaCheck.ok &&
      refCount !== null,
  );

  async function submit() {
    setFormError(null);
    if (!schemaCheck.ok) {
      setFormError(schemaCheck.message);
      return;
    }
    if (refCount === null) {
      setFormError(`最大参考图数量须为 0 到 ${MAX_MEDIA_REFERENCE_IMAGES} 的整数。`);
      return;
    }
    const styleTags = form.styleTagsText
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    const payload = {
      label: form.label.trim(),
      capability: form.capability,
      provider: form.provider,
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      costHint: form.costHint.trim(),
      styleTags,
      maxReferenceImages: refCount,
      paramSchema: schemaCheck.schema,
      enabled: form.enabled,
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
    };

    try {
      if (form.id) {
        await updateMutation.mutateAsync({ id: form.id, input: payload });
      } else {
        await createMutation.mutateAsync(payload);
      }
      toast.success(form.id ? "已更新模型池条目" : "已添加模型池条目");
      onOpenChange(false);
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "保存模型池条目失败。";
      setFormError(msg);
    }
  }

  async function remove() {
    if (!form.id) return;
    const ok = await confirmDialog({
      title: `删除模型池条目「${form.label.trim() || form.model}」？`,
      description: "删除后 AI 将不再从多模态创作池选用此模型。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteMutation.mutateAsync(form.id);
      toast.success("已删除模型池条目");
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败，请重试");
    }
  }

  return (
    <SettingsDialog
      className="sm:max-w-xl"
      description="配置模型能力、协议、加密密钥与参数透传白名单；更改接口域名或协议将自动清除旧密钥。"
      dirty={dirty}
      error={formError}
      footer={
        <>
          {form.id ? (
            <Button
              className="text-destructive"
              disabled={deleteMutation.isPending || activeSave.isPending}
              onClick={() => void remove()}
              type="button"
              variant="ghost"
            >
              <IconTrash className="size-4" />
              {"删除条目"}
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
              data-testid="media-pool-save"
              disabled={!canSubmit || activeSave.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存条目"}
            </Button>
          </div>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit && !activeSave.isPending) {
          void submit();
        }
      }}
      open={open}
      testId="media-pool-form"
      title={form.id ? "编辑模型池条目" : "新增模型池条目"}
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
          <span className="font-medium text-sm">{"启用此条目"}</span>
          <Switch
            aria-label="启用此条目"
            checked={form.enabled}
            onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="mp-label">{"显示名称"}</FieldLabel>
            <Input
              id="mp-label"
              onChange={(event) =>
                setForm({ ...form, label: event.target.value })
              }
              placeholder="例如：写实高精生图 / Gemini 视频理解"
              value={form.label}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor="mp-capability">{"能力类型"}</FieldLabel>
            <Select
              onValueChange={(value) =>
                setForm({ ...form, capability: value as MediaCapability })
              }
              value={form.capability}
            >
              <SelectTrigger className="w-full" id="mp-capability">
                <SelectValue>
                  {MEDIA_CAPABILITY_LABELS[form.capability]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {MEDIA_CAPABILITIES.map((cap) => (
                  <SelectItem key={cap} value={cap}>
                    {MEDIA_CAPABILITY_LABELS[cap]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor="mp-provider">{"接口协议"}</FieldLabel>
            <Select
              onValueChange={(value) =>
                setForm({ ...form, provider: value as MediaPoolProvider })
              }
              value={form.provider}
            >
              <SelectTrigger className="w-full" id="mp-provider">
                <SelectValue>
                  {MEDIA_PROVIDER_LABELS[form.provider]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {MEDIA_POOL_PROVIDERS.map((prov) => (
                  <SelectItem key={prov} value={prov}>
                    {MEDIA_PROVIDER_LABELS[prov]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor="mp-model">{"模型 ID"}</FieldLabel>
            <Input
              className="font-mono"
              id="mp-model"
              onChange={(event) =>
                setForm({ ...form, model: event.target.value })
              }
              placeholder="例如：gpt-image-1 / gemini-2.5-flash"
              spellCheck={false}
              value={form.model}
            />
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="mp-base-url">{"接口地址（Base URL）"}</FieldLabel>
          <Input
            className="font-mono"
            id="mp-base-url"
            onChange={(event) =>
              setForm({ ...form, baseUrl: event.target.value })
            }
            placeholder="https://api.openai.com/v1"
            spellCheck={false}
            value={form.baseUrl}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-3">
          <Field>
            <FieldLabel htmlFor="mp-cost">{"成本提示"}</FieldLabel>
            <Input
              id="mp-cost"
              onChange={(event) =>
                setForm({ ...form, costHint: event.target.value })
              }
              placeholder="约 ¥0.15/张"
              value={form.costHint}
            />
          </Field>

          <Field data-invalid={refCount === null}>
            <FieldLabel htmlFor="mp-refs">
              {`最大参考图（0–${MAX_MEDIA_REFERENCE_IMAGES}）`}
            </FieldLabel>
            <Input
              aria-invalid={refCount === null}
              id="mp-refs"
              inputMode="numeric"
              onChange={(event) =>
                setForm({ ...form, maxReferenceImagesRaw: event.target.value })
              }
              value={form.maxReferenceImagesRaw}
            />
            {refCount === null ? (
              <FieldError>{`请输入 0–${MAX_MEDIA_REFERENCE_IMAGES} 的整数`}</FieldError>
            ) : null}
          </Field>

          <Field>
            <FieldLabel htmlFor="mp-tags">{"画风/场景标签"}</FieldLabel>
            <Input
              id="mp-tags"
              onChange={(event) =>
                setForm({ ...form, styleTagsText: event.target.value })
              }
              placeholder="写实, 动漫, 海报"
              value={form.styleTagsText}
            />
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="mp-api-key">{"API 密钥"}</FieldLabel>
          <SecretInput
            className="font-mono"
            id="mp-api-key"
            onChange={(event) =>
              setForm({ ...form, apiKey: event.target.value })
            }
            placeholder={
              form.keySource === "saved"
                ? `已保存（末四位 ${form.keyHint || "****"}），留空不改`
                : "粘贴此模型条目的密钥"
            }
            value={form.apiKey}
          />
          <FieldDescription>
            {"更换接口域名或协议时，系统将自动丢弃旧密钥以防跨源泄露。"}
          </FieldDescription>
        </Field>

        <details className="rounded-lg bg-muted/40 p-3">
          <summary className="cursor-pointer font-medium text-xs select-none">
            {"高级：参数透传白名单（paramSchema JSON）"}
          </summary>
          <div className="mt-3 space-y-2">
            <Field>
              <FieldLabel htmlFor="mp-schema">{"Schema 定义"}</FieldLabel>
              <Textarea
                className="min-h-28 font-mono text-xs"
                id="mp-schema"
                onChange={(event) =>
                  setForm({ ...form, paramSchemaText: event.target.value })
                }
                rows={5}
                value={form.paramSchemaText}
              />
              <FieldDescription>
                {schemaCheck.ok
                  ? "仅允许在 properties 中声明的字段（type/enum/minimum/maximum）透传至上游接口。"
                  : schemaCheck.message}
              </FieldDescription>
            </Field>
          </div>
        </details>
      </div>
    </SettingsDialog>
  );
}

/**
 * 多模态创作模型池管理（挂载于 `/admin/models`）。
 */
export function MediaPoolSettingsSection() {
  const queryClient = useQueryClient();
  const poolQuery = useQuery(mediaPoolQueryOptions());
  const toggleMutation = useMutation(
    updateMediaPoolEntryMutationOptions(queryClient),
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<DraftForm>(() => emptyDraft());
  const [baseline, setBaseline] = useState<DraftForm>(() => emptyDraft());
  const [formError, setFormError] = useState<string | null>(null);

  function openCreate() {
    const fresh = emptyDraft();
    setBaseline(fresh);
    setForm(fresh);
    setFormError(null);
    setDialogOpen(true);
  }

  function openEdit(entry: MediaPoolModelEntry) {
    const draft = draftFromEntry(entry);
    setBaseline(draft);
    setForm(draft);
    setFormError(null);
    setDialogOpen(true);
  }

  const entries = poolQuery.data ?? [];

  async function toggleEnabled(entry: MediaPoolModelEntry, nextEnabled: boolean) {
    try {
      await toggleMutation.mutateAsync({
        id: entry.id,
        input: {
          label: entry.label,
          capability: entry.capability,
          provider: entry.provider,
          baseUrl: entry.baseUrl,
          model: entry.model,
          costHint: entry.costHint,
          styleTags: entry.styleTags,
          maxReferenceImages: entry.maxReferenceImages,
          paramSchema: entry.paramSchema,
          enabled: nextEnabled,
        },
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "切换状态失败");
    }
  }

  return (
    <div className="media-anchor" id="media-pool">
      <PageSection
        action={
          <Button
            data-testid="media-pool-add"
            onClick={openCreate}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconPlus />
            {"添加模型"}
          </Button>
        }
        description="配置多个生图、多参考图编辑（最多 10 张）、视频生成与视频理解模型；AI 可按画风、成本与参数白名单自主选型。"
        settingItem="models.media-pool"
        title="多模态创作模型池"
      >
        {poolQuery.isPending ? (
          <PageSkeleton rows={2} />
        ) : poolQuery.error ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void poolQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            title={poolQuery.error.message || "无法加载多模态模型池"}
          />
        ) : entries.length === 0 ? (
          <div data-testid="media-pool-empty">
            <PageEmpty>
              {"还没有配置多模态模型池条目；点击右上角「添加模型」后，机器人可通过 media_pool_list 自主选型。"}
            </PageEmpty>
          </div>
        ) : (
          <PageRows data-testid="media-pool-list">
            {entries.map((entry) => {
              const paramCount = Object.keys(
                entry.paramSchema.properties ?? {},
              ).length;
              return (
                <SettingsRow
                  actions={
                    <>
                      <Switch
                        aria-label={`启用 ${entry.label}`}
                        checked={entry.enabled}
                        disabled={toggleMutation.isPending}
                        onCheckedChange={(checked) =>
                          void toggleEnabled(entry, checked)
                        }
                      />
                      <Button
                        aria-label={`编辑 ${entry.label}`}
                        onClick={() => openEdit(entry)}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {"编辑"}
                      </Button>
                    </>
                  }
                  badge={
                    <>
                      <StatusPill>
                        {MEDIA_CAPABILITY_LABELS[entry.capability]}
                      </StatusPill>
                      <StatusPill>
                        {MEDIA_PROVIDER_LABELS[entry.provider]}
                      </StatusPill>
                      {!entry.enabled ? (
                        <StatusPill tone="neutral">{"已停用"}</StatusPill>
                      ) : null}
                    </>
                  }
                  description={
                    <span className="font-mono text-xs">
                      {`${entry.model} · 参考图 ≤ ${entry.maxReferenceImages} · 参数 ${paramCount} 项${entry.costHint ? ` · ${entry.costHint}` : ""}`}
                    </span>
                  }
                  icon={IconMovie}
                  key={entry.id}
                  kind="control"
                  testId={`media-pool-item-${entry.id}`}
                  title={entry.label}
                />
              );
            })}
          </PageRows>
        )}
      </PageSection>

      <MediaPoolEntryDialog
        baseline={baseline}
        form={form}
        formError={formError}
        onOpenChange={setDialogOpen}
        open={dialogOpen}
        setForm={setForm}
        setFormError={setFormError}
      />
    </div>
  );
}
