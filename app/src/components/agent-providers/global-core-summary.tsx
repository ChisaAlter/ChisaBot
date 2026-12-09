import { IconCheck, IconLoader2, IconRefresh } from "@tabler/icons-react";
import { DriverIcon } from "@/components/agent-providers/driver-icon";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  coreReadinessTone,
  type GlobalAgentCoreSettingsView,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { cn } from "@/lib/utils";

function dotToneClass(status: UnifiedEngineCatalogItem["readiness"]["status"]) {
  const tone = coreReadinessTone(status);
  if (tone === "ok") return "bg-[var(--sem-success)]";
  if (tone === "warn") return "bg-[var(--sem-warn)]";
  if (tone === "danger") return "bg-[var(--sem-danger)]";
  return "bg-[var(--ink-4)]";
}

function hostLabelOf(engine: UnifiedEngineCatalogItem): string {
  if (engine.environmentName) return engine.environmentName;
  if (engine.driver === "dsh") return "本机运行时";
  if (engine.driver === "classic" || engine.driver === "builtin") {
    return "始终可用";
  }
  return "未绑定环境";
}

export function GlobalCoreSummary({
  data,
  isPending,
  isError,
  isSwitching,
  switchingTarget,
  onRetry,
  onSelectDefaultCore,
  onInspectEngine,
  onClearPersonalDefault,
}: {
  data: GlobalAgentCoreSettingsView | undefined;
  isPending: boolean;
  isError: boolean;
  isSwitching: boolean;
  switchingTarget: string | null;
  onRetry: () => void;
  onSelectDefaultCore: (engine: UnifiedEngineCatalogItem) => void;
  onInspectEngine: (engine: UnifiedEngineCatalogItem) => void;
  onClearPersonalDefault?: () => void;
}) {
  const activeEngine = data
    ? (data.engines.find((item) => item.target === data.defaultCore) ??
      data.engines.find((item) => item.isDefaultCore) ??
      data.engines[0])
    : undefined;
  const activeTone = activeEngine
    ? coreReadinessTone(activeEngine.readiness.status)
    : "neutral";

  return (
    <section
      className="lg-card lg-surface flex flex-col gap-3.5 rounded-2xl border border-[var(--glass-border)] bg-[var(--glass-bg)] px-[18px] py-4 shadow-[var(--glass-shadow-sm)]"
      data-setting-item="agent-providers.agent-core-default"
      data-surface="panel"
      data-testid="global-core-summary"
    >
      {isPending && !data ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="h-5 w-44 animate-pulse rounded-md bg-[var(--inset)]" />
            <div className="h-6 w-48 animate-pulse rounded-full bg-[var(--inset)]" />
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(172px,1fr))]">
            {["s1", "s2", "s3", "s4"].map((key) => (
              <div
                className="h-[104px] animate-pulse rounded-[13px] border border-[var(--line)] bg-[var(--stage-bg)]"
                key={key}
              />
            ))}
          </div>
        </>
      ) : isError && !data ? (
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-[var(--ink-1)]">
              {"全局默认 Bot 核心"}
            </div>
            <div className="mt-0.5 text-xs text-[var(--ink-3)]">
              {"暂未获取到核心引擎目录状态，仍可在下方管理提供方实例。"}
            </div>
          </div>
          <Button
            className="self-start sm:self-auto"
            onClick={onRetry}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconRefresh className="size-3.5" />
            {"重新加载"}
          </Button>
        </div>
      ) : data ? (
        <>
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[14.5px] font-semibold text-[var(--ink-1)]">
                <span>{"全局默认 Bot 核心"}</span>
                {activeEngine ? (
                  <StatusPill dot tone={activeTone}>
                    {activeEngine.name}
                  </StatusPill>
                ) : null}
                {isSwitching ? (
                  <StatusPill tone="accent">
                    <IconLoader2 className="size-3 animate-spin" />
                    {"切换中…"}
                  </StatusPill>
                ) : null}
                {data.personalDefaultCore &&
                !data.desktopLocal &&
                onClearPersonalDefault ? (
                  <Button
                    className="h-6 px-2 text-[11px] text-[var(--ink-3)]"
                    disabled={isSwitching}
                    onClick={onClearPersonalDefault}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {"恢复跟随部署默认"}
                  </Button>
                ) : null}
              </div>
              <p className="mt-0.5 text-[12.5px] text-[var(--ink-3)]">
                {
                  "新建机器人及选择「跟随全局默认」的机器人使用此核心执行；可在各机器人资料页或聊天输入框按 Bot 独立热切。"
                }
              </p>
            </div>

            <span
              className="inline-flex h-[26px] shrink-0 cursor-help items-center gap-1.5 self-start whitespace-nowrap rounded-full border border-[var(--line)] bg-[var(--inset-soft)] px-2.5 text-[11.5px] font-medium text-[var(--ink-2)]"
              data-testid="core-failure-policy-badge"
              title="遵循 fail-closed 原则：当目标引擎离线、未认证或缺少授权工作区时，系统会返回明确结构化错误并引导修复，绝不静默回退到其他引擎。"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-[var(--accent)]"
              />
              <span>
                {"异常策略："}
                <code className="font-mono text-[11px] text-[var(--accent-ink)]">
                  {"fail-closed"}
                </code>
                {" · 明确报错"}
              </span>
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(172px,1fr))]">
            {data.engines.map((engine) => {
              const isSelected = engine.target === data.defaultCore;
              const isCoreEligible =
                engine.kind === "native" ||
                (engine.enabled &&
                  engine.allowAsCore &&
                  engine.readiness.ready);
              const isThisSwitching =
                isSwitching && switchingTarget === engine.target;
              const canSwitchDirect =
                isCoreEligible && engine.readiness.ready && !isSelected;

              return (
                <button
                  aria-pressed={isSelected}
                  className={cn(
                    "group flex min-w-0 cursor-pointer flex-col gap-[7px] rounded-[13px] border px-3 py-[11px] text-left transition-[border-color,box-shadow,transform,background-color] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-60",
                    isSelected
                      ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent-soft)_55%,var(--stage-bg))] shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent)_26%,transparent),var(--glass-shadow-sm)]"
                      : isCoreEligible && engine.readiness.ready
                        ? "border-[var(--line)] bg-[var(--stage-bg)] hover:-translate-y-[1px] hover:border-[var(--glass-border-strong)] hover:shadow-[var(--glass-shadow-sm)] active:translate-y-0 active:scale-[0.992]"
                        : "border-dashed border-[var(--line)] bg-[var(--stage-bg)] opacity-[0.88] hover:-translate-y-[1px] hover:border-[var(--glass-border-strong)] hover:opacity-100",
                  )}
                  data-core-target={engine.target}
                  disabled={isSwitching}
                  key={engine.target}
                  onClick={() => {
                    if (canSwitchDirect) {
                      onSelectDefaultCore(engine);
                    } else {
                      onInspectEngine(engine);
                    }
                  }}
                  type="button"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <DriverIcon
                      driver={engine.driver}
                      framed
                      size="sm"
                      slug={engine.slug}
                    />
                    {isThisSwitching ? (
                      <span className="inline-flex h-[18px] items-center gap-1 rounded-full bg-[var(--accent-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--accent-ink)]">
                        <IconLoader2 className="size-2.5 animate-spin" />
                        {"切换中"}
                      </span>
                    ) : isSelected ? (
                      <span className="inline-flex h-[18px] items-center gap-0.5 rounded-full bg-[var(--accent-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--accent-ink)]">
                        <IconCheck className="size-2.5" />
                        {"默认核心"}
                      </span>
                    ) : !isCoreEligible || !engine.readiness.ready ? (
                      <span className="inline-flex h-[18px] items-center rounded-full bg-[var(--inset-soft)] px-1.5 text-[10.5px] font-medium text-[var(--ink-4)]">
                        {!engine.allowAsCore && engine.kind === "instance"
                          ? "未开核心"
                          : "需就绪"}
                      </span>
                    ) : (
                      <span className="inline-flex h-[18px] items-center rounded-full bg-[var(--inset)] px-1.5 text-[10.5px] font-medium text-[var(--ink-2)]">
                        {"设为默认"}
                      </span>
                    )}
                  </div>

                  <div
                    className="truncate text-[13px] font-semibold text-[var(--ink-1)]"
                    title={engine.name}
                  >
                    {engine.name}
                  </div>

                  <div
                    className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--ink-3)]"
                    title={engine.readiness.message}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        dotToneClass(engine.readiness.status),
                      )}
                    />
                    <span className="truncate">{engine.readiness.message}</span>
                  </div>

                  <div className="flex items-center justify-between gap-1 border-t border-[var(--line)] pt-1 text-[11px] text-[var(--ink-4)]">
                    <span className="truncate">{hostLabelOf(engine)}</span>
                    <span className="shrink-0">{`${engine.boundBotCount} 个 Bot`}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      ) : null}
    </section>
  );
}
