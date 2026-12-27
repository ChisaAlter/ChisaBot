import {
  IconArrowDown,
  IconArrowUp,
  IconPlus,
  IconX,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { PageRows, PageSkeleton } from "@/components/layout/page-shell";
import { useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { ErrorCard } from "@/components/ui/skyglass";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import { saveFallbackModelsMutationOptions } from "@/lib/model-settings/mutations";
import { fallbackModelsQueryOptions } from "@/lib/model-settings/queries";
import {
  ModelIdCombobox,
  type ModelIdOption,
  SettingsDialog,
  SettingsRow,
  StatusPill,
} from "./settings-primitives";

/**
 * 设置 → 模型 →「备用模型」（DESIGN.md §61）：主模型额度用完或暂时不可用时，按这个顺序换下一个。
 * 留空 = 不指定（自动挑同一平台的其它模型，或部署环境变量 CHISABOT_MODEL_FALLBACKS）。
 */

export const MAX_FALLBACK_MODELS = 8;

/** 上移 / 下移 / 删除，纯函数便于测试。 */
export function moveModel(
  list: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] {
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length)
    return [...list];
  const next = [...list];
  const atIndex = next[index];
  const atTarget = next[target];
  if (atIndex === undefined || atTarget === undefined) return next;
  next[index] = atTarget;
  next[target] = atIndex;
  return next;
}

function isValidManualModelId(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && !/\s/u.test(trimmed);
}

export function FallbackModelsCard({
  mainModel,
  catalogReady = true,
}: {
  mainModel: string;
  catalogReady?: boolean;
}) {
  const queryClient = useQueryClient();
  const saved = useQuery(fallbackModelsQueryOptions());
  const catalog = useQuery({
    ...modelCatalogQueryOptions(),
    enabled: catalogReady,
  });
  const catalogData = catalogReady ? catalog.data : undefined;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [pick, setPick] = useState<string>("");
  const [pickError, setPickError] = useState<string | null>(null);

  const savedList = saved.data?.models ?? [];
  const list = draft ?? savedList;
  const labels = useMemo(
    () =>
      new Map((catalogData?.models ?? []).map((m) => [m.id, m.label || m.id])),
    [catalogData],
  );
  const available = new Set(
    (catalogData?.models ?? [])
      .filter((m) => m.supportsTools !== false)
      .map((m) => m.id),
  );
  const checked = Boolean(catalogData?.models.length && !catalogData.stale);
  const eligible = (catalogData?.models ?? []).filter(
    (m) => m.supportsTools !== false && m.id !== mainModel,
  );
  const addable = eligible.filter((m) => !list.includes(m.id));
  const addableOptions: ModelIdOption[] = addable.map((m) => ({
    id: m.id,
    label: m.label && m.label !== m.id ? m.label : undefined,
  }));
  const emptyAddHint =
    list.length < MAX_FALLBACK_MODELS && addable.length === 0
      ? !catalogReady
        ? "请先在「编辑主模型」中配置模型接口，或直接输入模型 ID 手动添加。"
        : catalog.isPending
          ? "正在加载可用模型目录… 也可直接输入模型 ID 手动添加。"
          : catalog.isError
            ? "暂时无法加载模型目录，可直接输入模型 ID 手动添加。"
            : eligible.length === 0
              ? "当前模型目录中没有其它支持工具调用的候选模型，可直接输入模型 ID 手动添加。"
              : "目录中所有可用的候选模型都已加入备用列表，仍可手动输入其它模型 ID。"
      : null;
  const dirty = JSON.stringify(list) !== JSON.stringify(savedList);
  const save = useMutation(saveFallbackModelsMutationOptions(queryClient));
  const saveState = useMutationFeedback(save);
  /*
   * 保存时即时反馈（R4-2.7）：服务器按当前完整目录核对，刚保存的列表里有注定被跳过的 backup
   * 就立刻明说——不等 failover 真发生那天用户才发现备用无效。只在草稿与已保存列表一致时展示，
   * 用户继续编辑即隐藏，下次保存重新计算。
   */
  const [saveWarning, setSaveWarning] = useState<string[] | null>(null);

  const closeDialog = () => {
    setOpen(false);
    setDraft(null);
    setPick("");
    setPickError(null);
    save.reset();
  };

  const addModel = (raw: string) => {
    const id = raw.trim();
    if (!id) return;
    if (!isValidManualModelId(id)) {
      setPickError("模型 ID 不能包含空白字符，且不超过 200 个字符。");
      return;
    }
    if (list.length >= MAX_FALLBACK_MODELS) {
      setPickError(`备用模型最多 ${MAX_FALLBACK_MODELS} 个。`);
      return;
    }
    if (list.includes(id)) {
      setPickError("该模型已在备用列表中。");
      return;
    }
    setPickError(null);
    setDraft([...list, id]);
    setPick("");
  };

  const submit = () => {
    const sent = list;
    save.mutate(sent, {
      // 保存期间仍可调整顺序；响应只清掉本次提交的草稿，保留后续修改。
      onSuccess: (result) => {
        setSaveWarning(
          result.checked && result.unavailable.length > 0
            ? result.unavailable
            : null,
        );
        setDraft((current) => (current === sent ? null : current));
      },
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

  const savedAllUnavailable =
    checked &&
    savedList.length > 0 &&
    savedList.every((id) => !available.has(id));
  const allUnavailable =
    checked && list.length > 0 && list.every((id) => !available.has(id));
  const summaryValue =
    savedList.length === 0
      ? "自动"
      : `${savedList.length} 个（${savedList.slice(0, 2).join(" → ")}${savedList.length > 2 ? " …" : ""}）`;

  const atLimit = list.length >= MAX_FALLBACK_MODELS;
  const trimmedPick = pick.trim();

  return (
    <div className="fb-models" data-testid="fallback-models">
      <PageRows>
        <SettingsRow
          badge={
            savedAllUnavailable ? (
              <StatusPill tone="warn">{"全部不可用"}</StatusPill>
            ) : undefined
          }
          description={
            savedAllUnavailable
              ? "当前指定的备用模型都不可用，暂时只使用主模型，请移除后重选。"
              : "主模型不可用时按顺序切换，默认从同一平台自动选择。"
          }
          kind="action"
          onClick={() => {
            save.reset();
            setPick("");
            setPickError(null);
            setOpen(true);
          }}
          title="备用模型顺序"
          value={summaryValue}
        />
      </PageRows>

      <SettingsDialog
        description="主模型用不了时按从上到下的顺序换用；最多 8 个，留空则自动选择同一平台可用模型。"
        dirty={dirty}
        error={save.error?.message ?? null}
        footer={
          <>
            <Button onClick={closeDialog} type="button" variant="ghost">
              {"关闭"}
            </Button>
            <Button
              data-testid="fallback-save"
              disabled={!dirty || save.isPending}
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
        title="备用模型顺序"
      >
        <div className="space-y-4">
          {allUnavailable ? (
            <p className="text-muted-foreground text-sm" role="status">
              {"当前指定的备用模型都不可用，暂时只使用主模型。请移除后重新选择。"}
            </p>
          ) : null}

          {saveWarning && !dirty ? (
            <p
              className="text-sm text-warning"
              data-testid="fallback-save-warning"
              role="alert"
            >
              {saveWarning.length === list.length && list.length > 0
                ? `已保存，但所选的备用模型当前都不可用（${saveWarning.join("、")}），主模型出问题时将没有可换的备份。请改选目录中可用的模型。`
                : `已保存，但以下备用模型当前不可用，故障切换时会被跳过：${saveWarning.join("、")}。`}
            </p>
          ) : null}

          {list.length === 0 ? (
            <p className="py-2 text-muted-foreground text-sm">
              {"还没有指定。主模型用不了时，自动挑同一平台的其它模型。"}
            </p>
          ) : (
            <div className="space-y-2">
              {list.map((id, index) => (
                <Item
                  data-testid="fallback-row"
                  key={id}
                  size="sm"
                  variant="muted"
                >
                  <ItemMedia variant="icon">
                    <span className="fb-rank">{index + 1}</span>
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{labels.get(id) ?? id}</ItemTitle>
                    <ItemDescription>
                      {checked && !available.has(id) ? (
                        <span>{`${id} · 当前不可用，已跳过`}</span>
                      ) : (
                        <span className="font-mono">{id}</span>
                      )}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <Button
                      aria-label="上移"
                      disabled={index === 0}
                      onClick={() => setDraft(moveModel(list, index, -1))}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <IconArrowUp />
                    </Button>
                    <Button
                      aria-label="下移"
                      disabled={index === list.length - 1}
                      onClick={() => setDraft(moveModel(list, index, 1))}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <IconArrowDown />
                    </Button>
                    <Button
                      aria-label="移除"
                      onClick={() => setDraft(list.filter((m) => m !== id))}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <IconX />
                    </Button>
                  </ItemActions>
                </Item>
              ))}
            </div>
          )}

          <Field data-invalid={Boolean(pickError)}>
            <FieldLabel htmlFor="fallback-model-add">{"添加备用模型"}</FieldLabel>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ModelIdCombobox
                  ariaInvalid={Boolean(pickError)}
                  ariaLabel="添加备用模型"
                  disabled={atLimit}
                  id="fallback-model-add"
                  onChange={(next) => {
                    setPick(next);
                    if (pickError) setPickError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && trimmedPick) {
                      event.preventDefault();
                      addModel(trimmedPick);
                    }
                  }}
                  onSelectOption={(picked) => addModel(picked)}
                  options={addableOptions}
                  placeholder={
                    atLimit
                      ? `最多 ${MAX_FALLBACK_MODELS} 个`
                      : "选择目录模型或直接输入模型 ID"
                  }
                  testId="fallback-add"
                  value={pick}
                />
              </div>
              <Button
                data-testid="fallback-add-confirm"
                disabled={atLimit || !trimmedPick}
                onClick={() => addModel(trimmedPick)}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconPlus className="size-4" />
                {"添加"}
              </Button>
            </div>
            {pickError ? <FieldError>{pickError}</FieldError> : null}
          </Field>

          {emptyAddHint ? (
            <p
              className="text-muted-foreground text-xs"
              data-testid="fallback-add-hint"
            >
              {emptyAddHint}
            </p>
          ) : null}
        </div>
      </SettingsDialog>
    </div>
  );
}
