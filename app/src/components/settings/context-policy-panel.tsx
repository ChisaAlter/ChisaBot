import { IconAdjustments, IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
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
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import {
  contextPoliciesQueryOptions,
  defaultSummaryThresholdFor,
  deleteContextPolicyMutationOptions,
  formatTokenShorthand,
  type ModelContextPolicyOverride,
  parseTokenShorthand,
  saveContextPolicyMutationOptions,
  validateContextPolicy,
} from "@/lib/context-policy";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import {
  ModelIdCombobox,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

/**
 * 按模型覆写上下文容量与摘要阈值管理面板（挂载于 `/admin/models`）。
 * 支持填写 `1M`、`400K`、`128000` 等简写并实时校验 `summaryThresholdTokens < contextWindowTokens`。
 */

export function evaluateContextPolicyDraft(draft: {
  modelId: string;
  contextWindowRaw: string;
  summaryThresholdRaw: string;
}): {
  valid: boolean;
  error: string | null;
  contextWindowTokens: number | null;
  summaryThresholdTokens: number | null;
} {
  const modelId = draft.modelId.trim();
  const contextWindowTokens = parseTokenShorthand(draft.contextWindowRaw);
  const summaryRaw = draft.summaryThresholdRaw.trim();
  const parsedSummary = summaryRaw ? parseTokenShorthand(summaryRaw) : null;

  if (!modelId) {
    return {
      valid: false,
      error: "请填写或选择需要覆写的模型 ID。",
      contextWindowTokens,
      summaryThresholdTokens: parsedSummary,
    };
  }
  if (/\s/u.test(modelId)) {
    return {
      valid: false,
      error: "模型 ID 不能包含空白字符。",
      contextWindowTokens,
      summaryThresholdTokens: parsedSummary,
    };
  }
  if (contextWindowTokens === null) {
    return {
      valid: false,
      error: "上下文容量格式无效（示例：1M、400K、128000）。",
      contextWindowTokens: null,
      summaryThresholdTokens: parsedSummary,
    };
  }
  if (summaryRaw && parsedSummary === null) {
    return {
      valid: false,
      error:
        "摘要阈值格式无效（示例：700K、280K、90000，留空按 70% 自动计算）。",
      contextWindowTokens,
      summaryThresholdTokens: null,
    };
  }

  const verdict = validateContextPolicy({
    contextWindowTokens,
    summaryThresholdTokens: parsedSummary ?? undefined,
  });
  if (!verdict.ok) {
    return {
      valid: false,
      error: verdict.error,
      contextWindowTokens,
      summaryThresholdTokens: parsedSummary,
    };
  }
  return {
    valid: true,
    error: null,
    contextWindowTokens: verdict.value.contextWindowTokens,
    summaryThresholdTokens: verdict.value.summaryThresholdTokens,
  };
}

function ContextPolicyDialog({
  open,
  onOpenChange,
  editing,
  catalogModels,
  modelId,
  setModelId,
  contextWindowRaw,
  setContextWindowRaw,
  summaryThresholdRaw,
  setSummaryThresholdRaw,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: ModelContextPolicyOverride | null;
  catalogModels: readonly { id: string; label?: string }[];
  modelId: string;
  setModelId: (next: string) => void;
  contextWindowRaw: string;
  setContextWindowRaw: (next: string) => void;
  summaryThresholdRaw: string;
  setSummaryThresholdRaw: (next: string) => void;
}) {
  const queryClient = useQueryClient();

  const initialWindow = editing
    ? formatTokenShorthand(editing.contextWindowTokens)
    : "200K";
  const initialSummary = editing
    ? formatTokenShorthand(editing.summaryThresholdTokens)
    : "";
  const dirty =
    modelId !== (editing?.modelId ?? "") ||
    contextWindowRaw !== initialWindow ||
    summaryThresholdRaw !== initialSummary;

  const check = evaluateContextPolicyDraft({
    modelId,
    contextWindowRaw,
    summaryThresholdRaw,
  });

  const saveMutation = useMutation(saveContextPolicyMutationOptions(queryClient));
  const deleteMutation = useMutation(
    deleteContextPolicyMutationOptions(queryClient),
  );
  const saveState = useMutationFeedback(saveMutation);

  const resetSave = saveMutation.reset;
  const resetDelete = deleteMutation.reset;
  useEffect(() => {
    if (!open) {
      resetSave();
      resetDelete();
    }
  }, [open, resetDelete, resetSave]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetSave();
      resetDelete();
    }
    onOpenChange(nextOpen);
  };

  async function submit() {
    if (
      !check.valid ||
      check.contextWindowTokens === null ||
      check.summaryThresholdTokens === null
    ) {
      return;
    }
    const target = modelId.trim();
    try {
      await saveMutation.mutateAsync({
        modelId: target,
        contextWindowTokens: check.contextWindowTokens,
        summaryThresholdTokens: check.summaryThresholdTokens,
      });
      toast.success(`已保存模型「${target}」的上下文策略。`);
      handleOpenChange(false);
    } catch {
      // SettingsDialog displays saveMutation.error inline above the footer.
    }
  }

  async function remove() {
    if (!editing) return;
    const ok = await confirmDialog({
      title: `移除模型「${editing.modelId}」的上下文覆写？`,
      description: "移除后该模型将恢复使用网关目录声明值或系统默认窗口。",
      confirmLabel: "移除",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteMutation.mutateAsync(editing.modelId);
      toast.success(`已移除「${editing.modelId}」的上下文覆写。`);
      handleOpenChange(false);
    } catch {
      // SettingsDialog displays deleteMutation.error inline above the footer.
    }
  }

  return (
    <SettingsDialog
      description="支持 1M / 400K / 128000 等 Token 简写，保存后将优先生效。"
      dirty={dirty}
      error={
        saveMutation.error?.message ?? deleteMutation.error?.message ?? null
      }
      footer={
        <>
          {editing ? (
            <Button
              className="text-destructive"
              disabled={deleteMutation.isPending || saveMutation.isPending}
              onClick={() => void remove()}
              type="button"
              variant="ghost"
            >
              <IconTrash className="size-4" />
              {"移除覆写"}
            </Button>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              onClick={() => handleOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              data-testid="ctx-policy-save"
              disabled={!check.valid || saveMutation.isPending}
              feedback="save"
              state={saveState}
              type="submit"
            >
              {"保存覆写"}
            </Button>
          </div>
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (check.valid && !saveMutation.isPending) {
          void submit();
        }
      }}
      open={open}
      title={editing ? "编辑上下文容量覆写" : "添加模型上下文覆写"}
    >
      <div className="space-y-4">
        <Field>
          <FieldLabel htmlFor="ctx-policy-model">{"模型 ID"}</FieldLabel>
          <ModelIdCombobox
            disabled={Boolean(editing)}
            id="ctx-policy-model"
            onChange={setModelId}
            options={catalogModels}
            testId="ctx-policy-model"
            value={modelId}
          />
          <FieldDescription>
            {"可从网关目录挑选，或直接填写上游接口模型 ID。"}
          </FieldDescription>
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="ctx-policy-window">
              {"上下文容量（支持 1M / 400K）"}
            </FieldLabel>
            <Input
              className="font-mono"
              data-testid="ctx-policy-window"
              id="ctx-policy-window"
              onChange={(event) => setContextWindowRaw(event.target.value)}
              placeholder="例如 1M、400K、128000"
              spellCheck={false}
              value={contextWindowRaw}
            />
            {check.contextWindowTokens !== null ? (
              <FieldDescription className="font-mono">
                {`= ${check.contextWindowTokens.toLocaleString("en-US")} tokens`}
              </FieldDescription>
            ) : null}
          </Field>

          <Field>
            <FieldLabel htmlFor="ctx-policy-summary">
              {"摘要触发阈值（留空默认 70%）"}
            </FieldLabel>
            <Input
              className="font-mono"
              data-testid="ctx-policy-summary"
              id="ctx-policy-summary"
              onChange={(event) => setSummaryThresholdRaw(event.target.value)}
              placeholder={
                check.contextWindowTokens !== null
                  ? `默认 ${formatTokenShorthand(defaultSummaryThresholdFor(check.contextWindowTokens))}`
                  : "例如 700K、280K"
              }
              spellCheck={false}
              value={summaryThresholdRaw}
            />
            {check.summaryThresholdTokens !== null ? (
              <FieldDescription className="font-mono">
                {`= ${check.summaryThresholdTokens.toLocaleString("en-US")} tokens`}
              </FieldDescription>
            ) : null}
          </Field>
        </div>

        {check.error && dirty ? (
          <FieldError data-testid="ctx-policy-error">{check.error}</FieldError>
        ) : null}
      </div>
    </SettingsDialog>
  );
}

/** 挂载于 `/admin/models` 的「上下文容量与摘要阈值」管理区。 */
export function ContextPolicyPanel({ catalogReady = true }: { catalogReady?: boolean } = {}) {
  const query = useQuery(contextPoliciesQueryOptions());
  const catalog = useQuery({ ...modelCatalogQueryOptions(), enabled: catalogReady });
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ModelContextPolicyOverride | null>(null);
  const [modelId, setModelId] = useState("");
  const [contextWindowRaw, setContextWindowRaw] = useState("200K");
  const [summaryThresholdRaw, setSummaryThresholdRaw] = useState("");

  const catalogModels = catalogReady ? catalog.data?.models ?? [] : [];

  function openCreate() {
    setEditing(null);
    setModelId("");
    setContextWindowRaw("200K");
    setSummaryThresholdRaw("");
    setDialogOpen(true);
  }

  function openEdit(entry: ModelContextPolicyOverride) {
    setEditing(entry);
    setModelId(entry.modelId);
    setContextWindowRaw(formatTokenShorthand(entry.contextWindowTokens));
    setSummaryThresholdRaw(formatTokenShorthand(entry.summaryThresholdTokens));
    setDialogOpen(true);
  }

  return (
    <div className="media-anchor" id="context-policy">
      <PageSection
        action={
          <Button
            data-testid="ctx-policy-add"
            onClick={openCreate}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconPlus />
            {"添加覆写"}
          </Button>
        }
        description="当上游网关未上报或错报模型上下文窗口时，可按模型 ID 手动覆写容量与长对话摘要触发阈值（保存后优先生效）。"
        settingItem="models.context-policy"
        title="上下文容量与摘要阈值"
      >
        <div data-testid="context-policy-panel">
          {query.isPending ? (
            <PageSkeleton rows={2} />
          ) : query.error || !query.data ? (
            <ErrorCard
              action={
                <Button
                  onClick={() => void query.refetch()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              title={query.error?.message ?? "无法加载上下文容量策略"}
            />
          ) : query.data.length === 0 ? (
            <PageEmpty>
              {"暂未配置按模型上下文覆写，当前全部模型使用网关目录声明值或内置默认窗口。"}
            </PageEmpty>
          ) : (
            <PageRows data-testid="ctx-policy-list">
              {query.data.map((entry) => (
                <SettingsRow
                  badge={
                    <StatusPill>
                      {`${formatTokenShorthand(entry.contextWindowTokens)} / ${formatTokenShorthand(entry.summaryThresholdTokens)}`}
                    </StatusPill>
                  }
                  description={
                    <span className="font-mono text-xs">
                      {`窗口 ${entry.contextWindowTokens.toLocaleString("en-US")} · 摘要阈值 ${entry.summaryThresholdTokens.toLocaleString("en-US")} tokens`}
                    </span>
                  }
                  icon={IconAdjustments}
                  key={entry.modelId}
                  kind="action"
                  onClick={() => openEdit(entry)}
                  title={<span className="font-mono">{entry.modelId}</span>}
                  value="编辑"
                />
              ))}
            </PageRows>
          )}
        </div>
      </PageSection>

      <ContextPolicyDialog
        catalogModels={catalogModels}
        contextWindowRaw={contextWindowRaw}
        editing={editing}
        modelId={modelId}
        onOpenChange={setDialogOpen}
        open={dialogOpen}
        setContextWindowRaw={setContextWindowRaw}
        setModelId={setModelId}
        setSummaryThresholdRaw={setSummaryThresholdRaw}
        summaryThresholdRaw={summaryThresholdRaw}
      />
    </div>
  );
}
