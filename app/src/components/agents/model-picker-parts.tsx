import {
  IconChevronDown,
  IconRefresh,
  IconSparkles,
} from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { type CSSProperties, createContext } from "react";
import {
  getThreadReasoningEffortOption,
  type ThreadReasoningEffort,
} from "@/lib/chat/thread-reasoning-overrides";
import type { ModelCatalogBannerState } from "@/lib/model-selection/hooks";
import { cn } from "@/lib/utils";
import type {
  ModelCatalog,
  ModelCatalogEntry,
} from "../../../../shared/model-selection";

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
export function shortName(id: string, models: readonly ModelCatalogEntry[]) {
  const entry = models.find((model) => model.id === id);
  if (entry?.label && entry.label !== entry.id) return entry.label;
  return tailOf(id);
}

export function providerOf(id: string, models: readonly ModelCatalogEntry[]) {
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
        style={{ "--mark-hue": 212 } as CSSProperties}
      >
        <IconSparkles className="size-3" />
      </span>
    );
  }
  return (
    <span
      className={cn("model-provider-mark", className)}
      style={{ "--mark-hue": hueOf(provider) } as CSSProperties}
    >
      {provider.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 管理员前往「模型设置」的快捷链接；非管理员不应渲染。 */
export function AdminModelsLink({
  className,
  onNavigate,
}: {
  className?: string;
  onNavigate?: () => void;
}) {
  return (
    <Link
      className={cn(
        "shrink-0 font-medium text-[var(--accent)] underline-offset-2 hover:underline",
        className,
      )}
      onClick={onNavigate}
      to="/admin/models"
    >
      {"模型设置 ↗"}
    </Link>
  );
}

/** 目录加载失败或空目录时的弹层内提示条，供聊天弹层与设置行下拉共用。 */
export function ModelCatalogBanner({
  banner,
  isAdmin,
  onNavigate,
  className,
}: {
  banner: ModelCatalogBannerState;
  isAdmin: boolean;
  onNavigate?: () => void;
  className?: string;
}) {
  const isError = banner.tone === "error";
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 border px-3 py-2 text-xs",
        isError
          ? "border-[var(--sem-warn-border)] bg-[var(--sem-warn-soft)] text-destructive"
          : "border-[var(--control-border)] bg-[var(--glass-2)] text-muted-foreground",
        className,
      )}
      role={isError ? "alert" : "status"}
    >
      <span className="min-w-0 flex-[1_1_10rem] break-words [overflow-wrap:anywhere]">
        {banner.message}
      </span>
      {isAdmin ? <AdminModelsLink onNavigate={onNavigate} /> : null}
    </div>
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

const THINKING_TICK_HEIGHTS = ["h-1", "h-[7px]", "h-2.5"] as const;

/** 微型三阶思考深度刻度指示器（仅使用 opacity 渲染，零几何布局过渡）。 */
export function ThinkingTicks({
  effort,
  className,
}: {
  effort: ThreadReasoningEffort;
  className?: string;
}) {
  const option = getThreadReasoningEffortOption(effort);
  const isDefault = effort === "default";
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex items-end gap-[2px]", className)}
      data-effort={effort}
    >
      {THINKING_TICK_HEIGHTS.map((heightClass, index) => {
        const active = !isDefault && index < option.ticks;
        return (
          <i
            className={cn(
              "block w-[2px] rounded-full transition-opacity duration-150",
              heightClass,
              active
                ? "bg-[var(--accent)] opacity-100"
                : isDefault
                  ? "bg-current opacity-45"
                  : "bg-current opacity-25",
            )}
            key={heightClass}
          />
        );
      })}
    </span>
  );
}

export function ModelPillContent({
  effectiveProvider,
  effectiveName,
  modelMissing,
  badHealth,
  saving,
  reasoningEffort = "default",
}: {
  effectiveProvider: string;
  effectiveName: string;
  modelMissing: boolean;
  badHealth: boolean;
  saving: boolean;
  reasoningEffort?: ThreadReasoningEffort;
}) {
  const effortOption = getThreadReasoningEffortOption(reasoningEffort);
  const showThinkingBadge = reasoningEffort !== "default";
  return (
    <>
      <ProviderMark provider={effectiveProvider} />
      <span className="model-pill-name truncate">{effectiveName}</span>
      {showThinkingBadge ? (
        <span
          className="model-pill-tag inline-flex items-center gap-1"
          data-effort={reasoningEffort}
          data-testid="model-pill-thinking-badge"
        >
          <ThinkingTicks effort={reasoningEffort} />
          <span>{effortOption.shortLabel}</span>
        </span>
      ) : null}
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

