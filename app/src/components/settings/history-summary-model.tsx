import { IconSparkles } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PageRows, PageSkeleton } from "@/components/layout/page-shell";
import { useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { ErrorCard } from "@/components/ui/skyglass";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import { saveHistorySummaryModelMutationOptions } from "@/lib/model-settings/mutations";
import { historySummaryModelQueryOptions } from "@/lib/model-settings/queries";
import {
  ModelIdCombobox,
  type ModelIdOption,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

/**
 * 设置 → 模型 →「摘要模型」：长对话压缩前文时，用哪个模型把较早轮次写成摘要。
 * 不选 = 跟随这一轮的主模型。摘要失败时只裁剪，不会挡住回答。
 */

/** 兼容常量：表示「跟随主模型」（不是模型 id）。 */
export const FOLLOW_MAIN_MODEL = "__follow-main__";

export function HistorySummaryModelCard({
  catalogReady = true,
}: {
  catalogReady?: boolean;
} = {}) {
  const queryClient = useQueryClient();
  const saved = useQuery(historySummaryModelQueryOptions());
  const catalog = useQuery({
    ...modelCatalogQueryOptions(),
    enabled: catalogReady,
  });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);

  const models = catalogReady ? (catalog.data?.models ?? []) : [];
  const options: ModelIdOption[] = models.map((m) => ({
    id: m.id,
    label: m.label && m.label !== m.id ? m.label : undefined,
  }));
  const current = saved.data?.model ?? "";
  const value = draft ?? current;
  const trimmedValue = value.trim();
  const valueError =
    trimmedValue && (trimmedValue.length > 200 || /\s/u.test(trimmedValue))
      ? "模型 ID 不能包含空白字符，且不超过 200 个字符。"
      : null;
  const dirty = trimmedValue !== current;
  const savedKnown =
    !catalogReady ||
    !catalog.data ||
    current === "" ||
    models.some((m) => m.id === current);
  const save = useMutation(saveHistorySummaryModelMutationOptions(queryClient));
  const saveState = useMutationFeedback(save);

  const closeDialog = () => {
    setOpen(false);
    setDraft(null);
    save.reset();
  };

  const submit = () => {
    if (valueError) return;
    const sent = trimmedValue;
    save.mutate(sent === "" ? null : sent, {
      // 旧保存响应不能覆盖用户在请求期间新选的模型。
      onSuccess: () =>
        setDraft((currentDraft) =>
          (currentDraft?.trim() ?? current) === sent ? null : currentDraft,
        ),
    });
  };

  if (saved.isPending) return <PageSkeleton rows={1} />;
  if (saved.error) {
    return (
      <ErrorCard
        action={
          <Button
            onClick={() => void saved.refetch()}
            size="sm"
            type="button"
            variant="outline"
          >
            {"重试"}
          </Button>
        }
        title={saved.error.message}
      />
    );
  }

  const displayLabel =
    current === ""
      ? "跟随主模型"
      : savedKnown
        ? (models.find((m) => m.id === current)?.label ?? current)
        : `${current} · 目录里暂时没有`;

  return (
    <div className="fb-models" data-testid="history-summary-model">
      <PageRows>
        <SettingsRow
          badge={
            !savedKnown ? <StatusPill tone="warn">{"不在目录"}</StatusPill> : undefined
          }
          description={
            catalogReady
              ? "长对话触发上下文压缩时使用此模型生成前情摘要，默认跟随当前主模型。"
              : "配置聊天模型后，可以单独选择或手动输入摘要模型。"
          }
          icon={IconSparkles}
          kind="action"
          onClick={() => {
            save.reset();
            setOpen(true);
          }}
          settingItem="models.history-summary"
          title="历史摘要模型"
          value={displayLabel}
        />
      </PageRows>

      <SettingsDialog
        description="选择轻量或长窗口模型写前情摘要可降低长对话成本；留空则跟随当前主模型。"
        dirty={dirty}
        error={save.error?.message ?? null}
        footer={
          <>
            {value ? (
              <Button
                className="mr-auto"
                onClick={() => setDraft("")}
                type="button"
                variant="outline"
              >
                {"跟随主模型"}
              </Button>
            ) : null}
            <Button onClick={closeDialog} type="button" variant="ghost">
              {"关闭"}
            </Button>
            <Button
              data-testid="history-summary-model-save"
              disabled={!dirty || Boolean(valueError) || save.isPending}
              feedback="save"
              onClick={submit}
              state={saveState}
              type="button"
            >
              {"保存"}
            </Button>
          </>
        }
        onOpenChange={(nextOpen) => {
          if (nextOpen) setOpen(true);
          else closeDialog();
        }}
        open={open}
        title="历史摘要模型"
      >
        <Field data-invalid={Boolean(valueError)}>
          <FieldLabel htmlFor="history-summary-model-trigger">
            {"摘要模型"}
          </FieldLabel>
          <ModelIdCombobox
            ariaInvalid={Boolean(valueError)}
            ariaLabel="摘要模型"
            id="history-summary-model-trigger"
            onChange={(next) => setDraft(next)}
            options={options}
            placeholder="留空则跟随当前主模型，或输入 / 选择模型 ID"
            testId="history-summary-model-select"
            value={value}
          />
          <FieldDescription>
            {"留空即跟随当前主模型；支持从网关目录选择，或直接手动输入模型 ID。"}
          </FieldDescription>
          {valueError ? <FieldError>{valueError}</FieldError> : null}
        </Field>
      </SettingsDialog>
    </div>
  );
}
