import {
  IconChevronDown,
  IconRefresh,
  IconSparkles,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createContext, memo, useContext, useState } from "react";
import type { ModelPickerPopoverProps } from "@/components/agents/model-picker-popover";
import { lazyPart } from "@/components/ui/lazy-part";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  useModelSelectionSaving,
  useModelSelectionSync,
} from "@/lib/model-selection/hooks";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { cn } from "@/lib/utils";
import type {
  ModelCatalog,
  ModelCatalogEntry,
} from "../../../../shared/model-selection";
import { modelMissingFromCatalog } from "../../../../shared/model-selection";

export type ModelOption = ModelCatalogEntry & {
  missing?: boolean;
  inherited?: boolean;
};
export type ModelHealth = "ok" | "bad" | "off" | "unknown";
export type ModelGroup = {
  value: string;
  label: string;
  items: ModelOption[];
  health?: ModelHealth;
};

/** Gateway readiness of a provider: Magpie's own "ready" flag, when the catalog carries it. */
export function healthOf(
  provider: string,
  catalog: ModelCatalog | undefined,
): ModelHealth {
  const row = catalog?.providers?.find((item) => item.id === provider);
  if (!row) return "unknown";
  if (!row.enabled) return "off";
  return row.ready ? "ok" : "bad";
}

const HEALTH_TEXT: Record<ModelHealth, string> = {
  ok: "提供方就绪",
  bad: "提供方未就绪",
  off: "提供方已停用",
  unknown: "提供方状态未知",
};

/** A small status light; shared by the picker and 管理后台 → 模型平台 Magpie. */
export function HealthDot({ health }: { health: ModelHealth }) {
  if (health === "unknown") return null;
  return (
    <span
      aria-label={HEALTH_TEXT[health]}
      className={`model-health-dot is-${health}`}
      role="img"
      title={HEALTH_TEXT[health]}
    />
  );
}

/** A model id's last path segment, which is what a person recognises ("mimo-v2.6-flash-free"). */
export function tailOf(id: string) {
  return id.slice(id.lastIndexOf("/") + 1) || id;
}

/** The name a pill can afford: the catalog label when it has one, otherwise the id's tail. */
function shortName(id: string, models: readonly ModelCatalogEntry[]) {
  const entry = models.find((model) => model.id === id);
  if (entry?.label && entry.label !== entry.id) return entry.label;
  return tailOf(id);
}

function providerOf(id: string, models: readonly ModelCatalogEntry[]) {
  return (
    models.find((model) => model.id === id)?.provider ||
    (id.includes("/") ? id.slice(0, id.indexOf("/")) : "")
  );
}

const PROVIDER_HUES = [212, 262, 168, 28, 330, 190, 140, 0];
function hueOf(provider: string) {
  let hash = 0;
  for (const char of provider) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return PROVIDER_HUES[hash % PROVIDER_HUES.length];
}

/** A provider's initial on a soft tinted disc — the "icon" without shipping a logo per vendor. */
export function ProviderMark({
  provider,
  className,
}: {
  provider: string;
  className?: string;
}) {
  if (!provider) {
    return (
      <span
        className={cn("model-provider-mark", className)}
        style={{ "--mark-hue": 212 } as React.CSSProperties}
      >
        <IconSparkles className="size-3" />
      </span>
    );
  }
  return (
    <span
      className={cn("model-provider-mark", className)}
      style={{ "--mark-hue": hueOf(provider) } as React.CSSProperties}
    >
      {provider.slice(0, 1).toUpperCase()}
    </span>
  );
}

export type ModelPickerOpenRequest = {
  readonly requestId: number;
  readonly consume: () => void;
};

export const IDLE_MODEL_PICKER_OPEN_REQUEST: ModelPickerOpenRequest = {
  requestId: 0,
  consume: () => {},
};

export const ModelPickerOpenRequestContext =
  createContext<ModelPickerOpenRequest>(IDLE_MODEL_PICKER_OPEN_REQUEST);

export function ModelPillContent({
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
}: {
  effectiveProvider: string;
  effectiveName: string;
  modelMissing: boolean;
  badHealth: boolean;
  saving: boolean;
}) {
  return (
    <>
      <ProviderMark provider={effectiveProvider} />
      <span className="model-pill-name truncate">{effectiveName}</span>
      {/*
        被下线的模型要一眼看得出来（2026-10-20）：以前只有颜色和 tooltip，发送照样失败。
        现在药丸上直接写「已失效」，配合发送前的拦截。
      */}
      {modelMissing ? <span className="model-pill-tag">已失效</span> : null}
      {badHealth ? <HealthDot health="bad" /> : null}
      {saving ? (
        <IconRefresh className="size-3 shrink-0 animate-spin opacity-60" />
      ) : (
        <IconChevronDown className="model-pill-chevron" />
      )}
    </>
  );
}

function PillFallbackButton({
  className,
  title,
  disabled,
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
  onOpen,
}: {
  className: string;
  title: string;
  disabled: boolean;
  effectiveProvider: string;
  effectiveName: string;
  modelMissing: boolean;
  badHealth: boolean;
  saving: boolean;
  onOpen?: () => void;
}) {
  return (
    <button
      aria-expanded={false}
      aria-haspopup="listbox"
      aria-label="模型选择"
      className={className}
      disabled={disabled}
      onClick={onOpen}
      onFocus={() => LazyModelPickerPopover.preload()}
      onKeyDown={(event) => {
        if (
          disabled ||
          !onOpen ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        ) {
          return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          onOpen();
        }
      }}
      onPointerEnter={() => LazyModelPickerPopover.preload()}
      role="combobox"
      title={title}
      type="button"
    >
      <ModelPillContent
        badHealth={badHealth}
        effectiveName={effectiveName}
        effectiveProvider={effectiveProvider}
        modelMissing={modelMissing}
        saving={saving}
      />
    </button>
  );
}

function renderModelPickerFallback(
  props: ModelPickerPopoverProps,
  onOpen?: () => void,
  titleOverride?: string,
) {
  return (
    <PillFallbackButton
      badHealth={healthOf(props.effectiveProvider, props.catalogData) === "bad"}
      className={props.pillClassName}
      disabled={props.locked}
      effectiveName={props.effectiveName}
      effectiveProvider={props.effectiveProvider}
      modelMissing={props.modelMissing}
      onOpen={onOpen}
      saving={props.saving}
      title={titleOverride ?? props.pillTitle}
    />
  );
}

const LazyModelPickerPopover = lazyPart<ModelPickerPopoverProps>(
  () =>
    import("@/components/agents/model-picker-popover").then(
      (m) => m.ModelPickerPopover,
    ),
  (props) => renderModelPickerFallback(props),
  {
    onError: (_error, retry, props) => {
      toast.error(
        retry
          ? "模型选择器加载失败，请点击重试或刷新页面"
          : "页面已更新，请刷新页面以加载模型选择器",
        {
          label: "刷新页面",
          onClick: () => window.location.reload(),
        },
      );
      props.onOpenChange(false);
    },
    onLoadError: (_error, retry, props) =>
      renderModelPickerFallback(
        props,
        retry
          ? () => {
              props.onOpenChange(true);
              retry();
            }
          : () => window.location.reload(),
        retry ? undefined : "页面已更新，点击刷新页面",
      ),
  },
);

/**
 * The composer's model control (right side of the toolbar, next to the context ring; DESIGN.md §25):
 * one short pill — provider mark, truncated name, chevron; no 「默认」 badge on the trigger — that opens a frosted popover listing the BOT's
 * models grouped by provider, with search, the deployment default, and the catalog refresh. It
 * edits the same per-BOT saved model as the full `BotModelSelector` used in settings.
 * 弹层列表、Base UI Combobox 与保存/刷新逻辑按首次点击懒加载，闭合态仅保留轻量药丸按钮。
 */
function ModelPickerImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  const state = useQuery(agentModelQueryOptions(agentId));
  const catalog = useQuery(modelCatalogQueryOptions());
  const saving = useModelSelectionSaving(agentId);
  const [activated, setActivated] = useState(false);
  const [open, setOpen] = useState(false);
  const openRequest = useContext(ModelPickerOpenRequestContext);
  useModelSelectionSync();

  const requestAction: "open" | "discard" | null =
    openRequest.requestId <= 0
      ? null
      : disabled ||
          saving ||
          state.isError ||
          catalog.isError ||
          (state.data !== undefined &&
            (!state.data.available || !state.data.canManage))
        ? "discard"
        : state.data && catalog.data
          ? "open"
          : null;
  useExternalConnection(
    requestAction
      ? `${agentId}:${openRequest.requestId}:${requestAction}`
      : null,
    () => {
      if (requestAction === "open") {
        setActivated(true);
        setOpen(true);
      }
      openRequest.consume();
    },
  );

  const models = catalog.data?.models ?? [];

  if (state.isPending) {
    return (
      <span
        aria-label="正在加载模型"
        className="model-pill model-pill-loading"
        role="status"
      >
        <span className="model-pill-shimmer" />
      </span>
    );
  }
  if (!state.data) {
    return (
      <button
        className="model-pill model-pill-warn"
        onClick={() => void state.refetch()}
        title={state.error?.message ?? "无法加载模型设置"}
        type="button"
      >
        <span className="truncate">模型加载失败 · 重试</span>
      </button>
    );
  }
  if (!state.data.available) {
    return (
      <span
        className="model-pill model-pill-static"
        title="此外部机器人的模型由其服务管理。"
      >
        <ProviderMark provider="" />
        <span className="model-pill-name truncate">外部机器人</span>
      </span>
    );
  }

  const effective = state.data.model;
  const effectiveProvider = providerOf(effective, models);
  const effectiveName = shortName(effective, models);
  const modelMissing = modelMissingFromCatalog(
    { model: effective },
    catalog.data,
  );
  const locked = disabled || saving || !state.data.canManage || !catalog.data;
  const pillClassName = cn(
    "model-pill",
    modelMissing && "model-pill-warn",
    saving && "model-pill-busy",
  );
  const pillTitle = [
    state.data.overrideModel
      ? effective
      : `部署默认 · ${state.data.defaultModel}`,
    !state.data.canManage ? "只有此机器人的拥有者或管理员可以更改模型" : "",
    modelMissing ? "当前模型已不可用，请重新选择" : "",
  ]
    .filter(Boolean)
    .join("\n");

  if (!activated) {
    return (
      <PillFallbackButton
        badHealth={healthOf(effectiveProvider, catalog.data) === "bad"}
        className={pillClassName}
        disabled={locked}
        effectiveName={effectiveName}
        effectiveProvider={effectiveProvider}
        modelMissing={modelMissing}
        onOpen={() => {
          setActivated(true);
          setOpen(true);
        }}
        saving={saving}
        title={pillTitle}
      />
    );
  }

  return (
    <LazyModelPickerPopover
      agentId={agentId}
      catalogData={catalog.data}
      catalogError={catalog.error}
      effectiveName={effectiveName}
      effectiveProvider={effectiveProvider}
      locked={locked}
      modelMissing={modelMissing}
      models={models}
      onOpenChange={setOpen}
      open={open}
      pillClassName={pillClassName}
      pillTitle={pillTitle}
      saving={saving}
      stateData={state.data}
    />
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
ModelPickerImpl.displayName = "ModelPicker";
export const ModelPicker = memo(ModelPickerImpl);
