import {
  IconArrowDown,
  IconArrowUp,
  IconRoute,
  IconX,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { PageRows, PageSkeleton } from "@/components/layout/page-shell";
import { useMutationFeedback } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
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
import { toast } from "@/components/ui/toast";
import { modelCatalogQueryOptions } from "@/lib/model-selection/queries";
import { saveFallbackModelsMutationOptions } from "@/lib/model-settings/mutations";
import { fallbackModelsQueryOptions } from "@/lib/model-settings/queries";
import { SettingsDialog, SettingsRow, StatusPill } from "./settings-primitives";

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

export function FallbackModelsCard({ mainModel, catalogReady = true }: { mainModel: string; catalogReady?: boolean }) {
  const queryClient = useQueryClient();
  const saved = useQuery(fallbackModelsQueryOptions());
  const catalog = useQuery({ ...modelCatalogQueryOptions(), enabled: catalogReady });
  const catalogData = catalogReady ? catalog.data : undefined;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [pick, setPick] = useState<string>("");

  const list = draft ?? saved.data?.models ?? [];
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
  const emptyAddHint =
    list.length < MAX_FALLBACK_MODELS && addable.length === 0
      ? !catalogReady
        ? "请先在「编辑主模型」中配置模型接口，再选择备用模型。"
        : catalog.isPending
        ? "正在加载可用模型目录…"
        : catalog.isError
          ? "暂时无法加载模型目录，请稍后重试。"
          : eligible.length === 0
            ? "当前模型目录中没有其它支持工具调用的候选模型可添加。"
            : "目录中所有可用的候选模型都已加入备用列表。"
      : null;
  const dirty =
    JSON.stringify(list) !== JSON.stringify(saved.data?.models ?? []);
  const save = useMutation(saveFallbackModelsMutationOptions(queryClient));
  const saveState = useMutationFeedback(save);

  const submit = () => {
    const sent = list;
    save.mutate(sent, {
      // 保存期间仍可调整顺序；响应只清掉本次提交的草稿，保留后续修改。
      onSuccess: () =>
        setDraft((current) => (current === sent ? null : current)),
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

  const allUnavailable =
    checked && list.length > 0 && list.every((id) => !available.has(id));
  const summaryValue =
    list.length === 0
      ? "自动"
      : `${list.length} 个（${list.slice(0, 2).join(" → ")}${list.length > 2 ? " …" : ""}）`;

  return (
    <div className="fb-models" data-testid="fallback-models">
      <PageRows>
        <SettingsRow
          badge={
            allUnavailable ? (
              <StatusPill tone="warn">{"全部不可用"}</StatusPill>
            ) : undefined
          }
          description={
            allUnavailable
              ? "当前指定的备用模型都不可用，暂时只使用主模型，请移除后重选。"
              : "主模型额度耗尽或异常时依次切换；未指定时自动挑选同一平台的可用模型。"
          }
          icon={IconRoute}
          kind="action"
          onClick={() => setOpen(true)}
          title="备用模型"
          value={summaryValue}
        />
      </PageRows>

      <SettingsDialog
        description="主模型用不了时按从上到下的顺序换用；最多 8 个，留空则自动选择同一平台可用模型。"
        dirty={dirty}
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
              data-testid="fallback-save"
              disabled={!dirty && saveState === "idle"}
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
        title="备用模型顺序"
      >
        <div className="space-y-4">
          {allUnavailable ? (
            <p className="text-muted-foreground text-sm" role="status">
              {"当前指定的备用模型都不可用，暂时只使用主模型。请移除后重新选择。"}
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

          <Select
            disabled={list.length >= MAX_FALLBACK_MODELS || addable.length === 0}
            onValueChange={(value) => {
              if (typeof value === "string" && value && !list.includes(value))
                setDraft([...list, value]);
              setPick("");
            }}
            value={pick}
          >
            <SelectTrigger
              aria-label="添加备用模型"
              className="w-full"
              data-testid="fallback-add"
            >
              <SelectValue>
                {list.length >= MAX_FALLBACK_MODELS
                  ? `最多 ${MAX_FALLBACK_MODELS} 个`
                  : "＋ 添加备用模型"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {addable.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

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
