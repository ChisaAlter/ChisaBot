import { IconSparkles } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PageRows, PageSkeleton } from "@/components/layout/page-shell";
import { useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import { saveHistorySummaryModelMutationOptions } from "@/lib/model-settings/mutations";
import { historySummaryModelQueryOptions } from "@/lib/model-settings/queries";
import { SettingsDialog, SettingsRow, StatusPill } from "./settings-primitives";

/**
 * 设置 → 模型 →「摘要模型」：长对话压缩前文时，用哪个模型把较早轮次写成摘要。
 * 不选 = 跟随这一轮的主模型。摘要失败时只裁剪，不会挡住回答。
 */

/** Select 里「跟随主模型」那一项的值（不是模型 id）。 */
export const FOLLOW_MAIN_MODEL = "__follow-main__";

export function HistorySummaryModelCard({ catalogReady = true }: { catalogReady?: boolean } = {}) {
  const queryClient = useQueryClient();
  const saved = useQuery(historySummaryModelQueryOptions());
  const catalog = useQuery({ ...modelCatalogQueryOptions(), enabled: catalogReady });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);

  const models = catalogReady ? catalog.data?.models ?? [] : [];
  const current = saved.data?.model ?? FOLLOW_MAIN_MODEL;
  const value = draft ?? current;
  const known =
    !catalogReady || !catalog.data || value === FOLLOW_MAIN_MODEL || models.some((m) => m.id === value);
  const save = useMutation(saveHistorySummaryModelMutationOptions(queryClient));
  const saveState = useMutationFeedback(save);

  const submit = () => {
    const sent = value;
    save.mutate(sent === FOLLOW_MAIN_MODEL ? null : sent, {
      // 旧保存响应不能覆盖用户在请求期间新选的模型。
      onSuccess: () =>
        setDraft((currentDraft) =>
          currentDraft === sent ? null : currentDraft,
        ),
      onError: (error: Error) => toast.error(error.message),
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
    value === FOLLOW_MAIN_MODEL
      ? "跟随主模型"
      : known
        ? (models.find((m) => m.id === value)?.label ?? value)
        : `${value} · 目录里暂时没有`;

  return (
    <div className="fb-models" data-testid="history-summary-model">
      <PageRows>
        <SettingsRow
          badge={
            !known ? <StatusPill tone="warn">{"不在目录"}</StatusPill> : undefined
          }
          description={catalogReady ? "长对话触发上下文压缩时使用此模型生成前情摘要，默认跟随当前主模型。" : "配置聊天模型后，可以单独选择摘要模型。"}
          icon={IconSparkles}
          kind="action"
          onClick={() => setOpen(true)}
          settingItem="models.history-summary"
          title="历史摘要模型"
          value={displayLabel}
        />
      </PageRows>

      <SettingsDialog
        description="选择轻量或长窗口模型写前情摘要可降低长对话成本；未单独指定时跟随主模型。"
        dirty={value !== current}
        error={save.error?.message ?? null}
        footer={
          <>
            <Button
              onClick={() => setOpen(false)}
              type="button"
              variant="ghost"
            >
              {"关闭"}
            </Button>
            <Button
              data-testid="history-summary-model-save"
              disabled={value === current && saveState === "idle"}
              feedback="save"
              onClick={submit}
              state={saveState}
              type="button"
            >
              {"保存"}
            </Button>
          </>
        }
        onOpenChange={setOpen}
        open={open}
        title="历史摘要模型"
      >
        <Field>
          <FieldLabel htmlFor="history-summary-model-trigger">
            {"摘要模型"}
          </FieldLabel>
          <Select
            onValueChange={(next) =>
              typeof next === "string" && next && setDraft(next)
            }
            value={value}
          >
            <SelectTrigger
              aria-label="摘要模型"
              className="w-full"
              data-testid="history-summary-model-select"
              id="history-summary-model-trigger"
            >
              <SelectValue>
                {value === FOLLOW_MAIN_MODEL
                  ? "跟随主模型"
                  : known
                    ? (models.find((m) => m.id === value)?.label ?? value)
                    : `${value} · 目录里暂时没有这个模型`}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FOLLOW_MAIN_MODEL}>{"跟随主模型"}</SelectItem>
              {models.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </SettingsDialog>
    </div>
  );
}
