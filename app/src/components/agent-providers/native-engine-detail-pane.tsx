import {
  IconAlertCircle,
  IconCheck,
  IconChevronRight,
  IconRefresh,
} from "@tabler/icons-react";
import { useState } from "react";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  coreReadinessTone,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshPassiveHealthView,
  type DshSubagentConfig,
  type NativeCoreKind,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import {
  type GlobalCoreCatalogView,
  UNIFIED_NATIVE_CORE_LABEL,
} from "@/lib/agent-core/selectors";
import { cn } from "@/lib/utils";
import { DriverIcon } from "./driver-icon";
import { formatVersionTag } from "./instance-draft";
export function NativeEngineDetailPane({
  engine,
  coreCatalog,
  defaultCore,
  autoOpenAdvanced,
  dshHealth,
  dshSubagent,
  canManageDshSubagent,
  canProbeDsh = canManageDshSubagent,
  isProbingDsh,
  isSavingCore,
  onSelectNativeDefault,
  onProbeDsh,
  onSaveDshSubagent,
}: {
  engine: UnifiedEngineCatalogItem;
  coreCatalog: GlobalCoreCatalogView;
  defaultCore: string;
  autoOpenAdvanced: boolean;
  dshHealth: DshPassiveHealthView;
  dshSubagent: DshSubagentConfig;
  canManageDshSubagent: boolean;
  canProbeDsh?: boolean;
  isProbingDsh: boolean;
  isSavingCore: boolean;
  onSelectNativeDefault: (target: NativeCoreKind, name: string) => void;
  onProbeDsh: () => Promise<void>;
  onSaveDshSubagent: (patch: Partial<DshSubagentConfig>) => Promise<boolean>;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(autoOpenAdvanced);
  const [prevAutoOpen, setPrevAutoOpen] = useState(autoOpenAdvanced);
  if (autoOpenAdvanced !== prevAutoOpen) {
    setPrevAutoOpen(autoOpenAdvanced);
    if (autoOpenAdvanced) {
      setAdvancedOpen(true);
    }
  }
  const {
    nativeEngines,
    hasMultipleNativeLoops: hasMultipleNative,
    primaryNative,
    dshEngine,
    nativeBoundBotCount: totalNativeBoundBots,
    isNativeDefault,
  } = coreCatalog;
  const activeNativeEngine = primaryNative ?? engine;
  const isDsh = activeNativeEngine.driver === "dsh";
  const hasDshSupport = Boolean(dshEngine);
  const showAdvancedSection = hasMultipleNative || hasDshSupport;
  const tone = coreReadinessTone(activeNativeEngine.readiness.status);
  const version = formatVersionTag(
    isDsh
      ? (activeNativeEngine.version ?? dshHealth.version)
      : activeNativeEngine.version,
  );

  const serverDshDesc =
    dshSubagent.description || DEFAULT_DSH_SUBAGENT_DESCRIPTION;
  const serverDshMaxDepth = dshSubagent.maxDepth || 2;
  const [dshEditor, setDshEditor] = useState({
    desc: serverDshDesc,
    maxDepth: serverDshMaxDepth,
    dirtyDesc: false,
    dirtyMaxDepth: false,
  });
  const [prevSubagentKey, setPrevSubagentKey] = useState(
    `${serverDshDesc}\0${serverDshMaxDepth}`,
  );
  const nextSubagentKey = `${serverDshDesc}\0${serverDshMaxDepth}`;
  if (nextSubagentKey !== prevSubagentKey) {
    setPrevSubagentKey(nextSubagentKey);
    setDshEditor((prev) => ({
      desc: prev.dirtyDesc ? prev.desc : serverDshDesc,
      maxDepth: prev.dirtyMaxDepth ? prev.maxDepth : serverDshMaxDepth,
      dirtyDesc: prev.dirtyDesc,
      dirtyMaxDepth: prev.dirtyMaxDepth,
    }));
  }
  const dshDesc = dshEditor.desc;
  const dshMaxDepth = dshEditor.maxDepth;

  return (
    <div
      className="flex h-full flex-col justify-between"
      data-testid={`native-engine-detail-${activeNativeEngine.target}`}
    >
      <div className="flex flex-col gap-4 px-[14px] py-4 sm:px-[22px] sm:py-[18px]">
        {/* 段 1：头部与状态（<640px 垂直堆叠防挤压） */}
        <div className="flex min-w-0 flex-col gap-2.5 border-b border-[var(--line)] pb-3.5 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:basis-64">
            <DriverIcon driver={activeNativeEngine.driver} framed size="md" />
            <div className="min-w-0 flex-1">
              <h3 className="text-base font-semibold text-[var(--ink-1)] [overflow-wrap:anywhere]">
                {hasMultipleNative
                  ? UNIFIED_NATIVE_CORE_LABEL
                  : activeNativeEngine.name}
              </h3>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <StatusPill tone="neutral">
                  {isDsh ? "DSH 持久化内核" : "标准内置循环"}
                </StatusPill>
                {version ? (
                  <StatusPill className="font-mono" tone="neutral">
                    {version}
                  </StatusPill>
                ) : null}
                <StatusPill dot tone={tone}>
                  {activeNativeEngine.readiness.message}
                </StatusPill>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {hasDshSupport ? (
              <Button
                disabled={isProbingDsh || !canProbeDsh}
                onClick={() => void onProbeDsh()}
                size="xs"
                type="button"
                variant="ghost"
              >
                <IconRefresh
                  className={cn("size-3.5", isProbingDsh && "animate-spin")}
                />
                {isProbingDsh ? "探活中…" : "重新检测"}
              </Button>
            ) : null}
            {isNativeDefault ? (
              <StatusPill tone="accent">
                <IconCheck className="size-3" />
                {"全局默认核心"}
              </StatusPill>
            ) : (
              <Button
                disabled={isSavingCore || !activeNativeEngine.readiness.ready}
                onClick={() => {
                  const target: NativeCoreKind =
                    activeNativeEngine.target === "dsh" ? "dsh" : "builtin";
                  onSelectNativeDefault(target, activeNativeEngine.name);
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                {"设为默认核心"}
              </Button>
            )}
          </div>
        </div>

        {/* 段 2：角色与能力双卡 */}
        <div className="@container">
          <h4 className="mb-2 text-[13.5px] font-semibold text-[var(--ink-1)]">
            {"角色与能力"}
          </h4>
          <div className="grid grid-cols-1 gap-3 @min-[460px]:grid-cols-2">
            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为 Bot 核心引擎"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {
                      "直接使用你在「设置 → 模型」中配置的模型网关，无需安装外部 CLI，可在各机器人资料页选择驱动主对话。"
                    }
                  </div>
                </div>
                <Switch
                  aria-label="允许 ChisaBot 内置作为 Bot 核心"
                  checked
                  disabled
                />
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                <span>{`当前绑定 ${totalNativeBoundBots} 个机器人`}</span>
                <span className="font-medium text-[var(--accent-ink)]">
                  {isNativeDefault ? "已设为全局默认" : "可按 Bot 单独选用"}
                </span>
              </div>
            </div>

            <div className="flex flex-col justify-between gap-2.5 rounded-[14px] border border-[var(--line)] bg-[var(--stage-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
                    {"作为派任务子代理"}
                  </div>
                  <div className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                    {hasDshSupport
                      ? "允许其他核心引擎（如 Codex、Claude Code、Antigravity）通过独立子任务会话委派工作给内置深度助手。"
                      : "当前部署未启用 DSH 子代理能力，仅用作机器人核心引擎。"}
                  </div>
                </div>
                <Switch
                  aria-label={
                    hasDshSupport
                      ? "允许内置深度助手作为派任务子代理"
                      : "当前部署不支持内置派任务子代理"
                  }
                  checked={hasDshSupport ? dshSubagent.enabled : false}
                  disabled={
                    !hasDshSupport || !canManageDshSubagent || isSavingCore
                  }
                  onCheckedChange={(checked) =>
                    void onSaveDshSubagent({ enabled: Boolean(checked) })
                  }
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-xs text-[var(--ink-3)]">
                {hasDshSupport ? (
                  <>
                    <span>{"专用协作工具"}</span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <span>
                        {dshSubagent.exposeAsTool
                          ? "已开启专用工具"
                          : "仅通过通用子代理调用"}
                      </span>
                      <Switch
                        aria-label="开启内置深度助手专用协作工具"
                        checked={dshSubagent.exposeAsTool}
                        disabled={
                          !dshSubagent.enabled ||
                          !canManageDshSubagent ||
                          isSavingCore
                        }
                        onCheckedChange={(checked) =>
                          void onSaveDshSubagent({
                            exposeAsTool: Boolean(checked),
                          })
                        }
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <span>{"仅作 Bot 核心"}</span>
                    <StatusPill tone="neutral">{"无子代理工具"}</StatusPill>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 段 3：高级运行循环与 DSH 诊断（默认收起，避免向普通用户重复暴露内部循环） */}
        {showAdvancedSection ? (
          <div className="rounded-[14px] border border-[var(--glass-border)] bg-[var(--inset-soft)]">
            <button
              aria-expanded={advancedOpen}
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left outline-none"
              data-testid="native-engine-advanced-runtime-toggle"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              type="button"
            >
              <div className="flex min-w-0 items-center gap-2">
                <IconChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 text-[var(--ink-3)] transition-transform duration-150 ease-out motion-reduce:transition-none",
                    advancedOpen && "rotate-90",
                  )}
                />
                <span className="truncate text-[13px] font-semibold text-[var(--ink-1)]">
                  {`高级：底层运行循环与 DSH 诊断（${isNativeDefault ? `当前：${activeNativeEngine.name}` : `内置默认：${activeNativeEngine.name}`}）`}
                </span>
              </div>
              {hasDshSupport ? (
                <StatusPill
                  className="shrink-0"
                  dot
                  tone={
                    dshHealth.status === "unavailable"
                      ? "danger"
                      : dshHealth.running
                        ? "ok"
                        : "accent"
                  }
                >
                  {dshHealth.status === "unavailable"
                    ? "DSH 不可用"
                    : dshHealth.running
                      ? "DSH 已连接"
                      : "DSH 待命"}
                </StatusPill>
              ) : null}
            </button>

            <SmoothCollapse open={advancedOpen}>
              <div
                className="flex flex-col divide-y divide-[var(--line)] border-t border-[var(--line)]"
                data-testid="native-engine-advanced-runtime-panel"
              >
                {hasMultipleNative ? (
                  <div className="flex flex-col gap-2.5 p-4">
                    <div>
                      <div className="text-[13px] font-semibold text-[var(--ink-1)]">
                        {"原生底层运行循环"}
                      </div>
                      <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                        {
                          "两者共享同一套模型目录与工具，仅底层会话执行方式不同。普通使用保持默认即可。"
                        }
                      </p>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {nativeEngines.map((nativeOpt) => {
                        const selected = defaultCore === nativeOpt.target;
                        const nativeTarget: NativeCoreKind =
                          nativeOpt.target === "dsh" ? "dsh" : "builtin";
                        return (
                          <div
                            className={cn(
                              "flex items-start justify-between gap-2.5 rounded-xl border bg-[var(--stage-bg)] p-3",
                              selected
                                ? "border-[var(--accent)]"
                                : "border-[var(--line)]",
                            )}
                            data-native-loop-target={nativeOpt.target}
                            key={nativeOpt.target}
                          >
                            <div className="flex min-w-0 flex-1 items-start gap-2">
                              <DriverIcon
                                className="mt-0.5"
                                driver={nativeOpt.driver}
                                framed
                                size="xs"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-semibold text-[var(--ink-1)]">
                                  {nativeOpt.name}
                                </div>
                                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-3)]">
                                  {nativeOpt.description}
                                </p>
                              </div>
                            </div>
                            {selected ? (
                              <StatusPill tone="accent">{"当前"}</StatusPill>
                            ) : (
                              <Button
                                disabled={
                                  isSavingCore || !nativeOpt.readiness.ready
                                }
                                onClick={() =>
                                  onSelectNativeDefault(
                                    nativeTarget,
                                    nativeOpt.name,
                                  )
                                }
                                size="xs"
                                type="button"
                                variant="outline"
                              >
                                {"使用"}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {hasDshSupport ? (
                  <>
                    <div className="flex flex-col gap-3 p-4">
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--ink-1)]">
                          {"DSH 运行时健康状态"}
                        </div>
                        <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                          {
                            "采用按需懒启动策略：空闲时不常驻子进程，首次 DSH 对话、子代理调用或手动探活时自动拉起。"
                          }
                        </p>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="rounded-lg bg-[var(--stage-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-2)]">
                          {`Node 运行时：${dshHealth.nodeVersion ?? "未检测"}${dshHealth.nodeSupported ? "（满足 ≥ 24.9.0）" : "（需 ≥ 24.9.0）"}`}
                        </div>
                        <div className="rounded-lg bg-[var(--stage-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-2)]">
                          {dshHealth.running
                            ? `活动会话：${dshHealth.sessions ?? 0} · 运行中：${dshHealth.runningTurns ?? 0}`
                            : `入口就绪：${dshHealth.runtimeEntryFound ? "已定位 runtime/dsh" : "未找到入口"}`}
                        </div>
                      </div>

                      {dshHealth.error ? (
                        <div
                          className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--sem-danger)_32%,transparent)] bg-[var(--sem-danger-soft)] px-3 py-2 text-xs text-[var(--sem-danger)]"
                          role="alert"
                        >
                          <IconAlertCircle className="mt-0.5 size-3.5 shrink-0" />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {dshHealth.error}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-3 p-4">
                      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                        <div>
                          <div className="text-[13px] font-medium text-[var(--ink-1)]">
                            {"DSH 子代理职责说明"}
                          </div>
                          <div className="text-xs text-[var(--ink-3)]">
                            {
                              "当 Codex / Claude / Antigravity 需要委派任务给 DSH 时展示。"
                            }
                          </div>
                        </div>
                        <Input
                          disabled={!canManageDshSubagent || isSavingCore}
                          onChange={(e) => {
                            const value = e.target.value;
                            setDshEditor((prev) => ({
                              ...prev,
                              desc: value,
                              dirtyDesc: true,
                            }));
                          }}
                          placeholder={DEFAULT_DSH_SUBAGENT_DESCRIPTION}
                          value={dshDesc}
                        />
                      </div>

                      <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                        <div>
                          <div className="text-[13px] font-medium text-[var(--ink-1)]">
                            {"最大嵌套委派深度"}
                          </div>
                          <div className="text-xs text-[var(--ink-3)]">
                            {
                              "服务端强制校验祖先链，自动防止 dsh → codex → dsh 循环。"
                            }
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Select
                            disabled={!canManageDshSubagent || isSavingCore}
                            onValueChange={(v) => {
                              if (!v) return;
                              const nextDepth = Number(v);
                              setDshEditor((prev) => ({
                                ...prev,
                                maxDepth: nextDepth,
                                dirtyMaxDepth: true,
                              }));
                            }}
                            value={String(dshMaxDepth)}
                          >
                            <SelectTrigger className="w-full" size="sm">
                              <SelectValue>{`最多 ${dshMaxDepth} 层`}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {[1, 2, 3, 4].map((depth) => (
                                <SelectItem key={depth} value={String(depth)}>
                                  {`最多 ${depth} 层`}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {canManageDshSubagent ? (
                            <Button
                              disabled={isSavingCore}
                              onClick={() => {
                                const submittedDesc = dshDesc;
                                const submittedMaxDepth = dshMaxDepth;
                                const patch: Partial<DshSubagentConfig> = {};
                                if (dshEditor.dirtyDesc) {
                                  patch.description =
                                    submittedDesc.trim() ||
                                    DEFAULT_DSH_SUBAGENT_DESCRIPTION;
                                }
                                if (dshEditor.dirtyMaxDepth) {
                                  patch.maxDepth = submittedMaxDepth;
                                }
                                if (Object.keys(patch).length === 0) {
                                  toast.info("没有需要保存的修改");
                                  return;
                                }
                                void onSaveDshSubagent(patch).then((saved) => {
                                  if (!saved) return;
                                  setDshEditor((prev) => {
                                    const commitDesc =
                                      patch.description !== undefined &&
                                      prev.desc === submittedDesc;
                                    const commitDepth =
                                      patch.maxDepth !== undefined &&
                                      prev.maxDepth === submittedMaxDepth;
                                    return {
                                      desc: commitDesc
                                        ? (patch.description ?? prev.desc)
                                        : prev.desc,
                                      maxDepth: commitDepth
                                        ? (patch.maxDepth ?? prev.maxDepth)
                                        : prev.maxDepth,
                                      dirtyDesc: commitDesc
                                        ? false
                                        : prev.dirtyDesc,
                                      dirtyMaxDepth: commitDepth
                                        ? false
                                        : prev.dirtyMaxDepth,
                                    };
                                  });
                                });
                              }}
                              size="sm"
                              type="button"
                            >
                              {"保存"}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            </SmoothCollapse>
          </div>
        ) : (
          <div className="rounded-[14px] border border-[var(--glass-border)] bg-[var(--inset-soft)] p-4">
            <div className="text-[13.5px] font-semibold text-[var(--ink-1)]">
              {"ChisaBot 内置执行循环"}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
              {
                "无需安装任何外部 CLI，直接使用你在「设置 → 模型」中配置的模型网关运行经典工具循环。始终保持在线，可随时在全局默认或单个机器人资料页显式选用。"
              }
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
