import { IconFlask, IconRefresh, IconRoute } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsDialog,
  SettingsRow,
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  dryRunScenarioMutationOptions,
  saveScenarioRoutingMutationOptions,
} from "@/lib/scenario-routing/mutations";
import {
  scenarioRouteLogsQueryOptions,
  scenarioRoutingConfigQueryOptions,
} from "@/lib/scenario-routing/queries";
import {
  REASONING_EFFORT_LABELS,
  REASONING_EFFORTS,
  type RoutingEffortSetting,
} from "../../../../shared/model-routing";
import {
  defaultScenarioRoute,
  MODEL_SCENARIO_LABELS,
  MODEL_SCENARIOS,
  type ModelScenario,
  type ModelScenarioRoutingConfig,
  type ScenarioDryRunResult,
  type ScenarioRoute,
  type ScenarioRouteEvent,
  scenarioRouteOverrides,
  validateScenarioRoutingConfig,
} from "../../../../shared/model-scenario-routing";

const EFFORT_OPTIONS: readonly RoutingEffortSetting[] = [
  "default",
  "auto",
  ...REASONING_EFFORTS,
];

/** useAdaptive 只对链式语义的消费方有意义（契约文档）。 */
const ADAPTIVE_SCENARIOS = new Set<ModelScenario>([
  "chat",
  "summarization",
  "subagent",
]);

const OUTCOME_LABELS: Record<
  ScenarioRouteEvent["outcome"],
  { label: string; tone: StatusTone }
> = {
  inherited: { label: "继承", tone: "neutral" },
  resolved: { label: "命中", tone: "ok" },
  fallback: { label: "降级接管", tone: "warn" },
  failed: { label: "失败", tone: "danger" },
};

function formatDateTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false });
}

function cloneConfig(config: ModelScenarioRoutingConfig) {
  return structuredClone({
    version: 1 as const,
    scenarios: config.scenarios,
  });
}

function DryRunResultView({ result }: { result: ScenarioDryRunResult }) {
  return (
    <div
      className="space-y-3 rounded-lg bg-muted/40 p-4"
      data-testid="scenario-dry-run-result"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-sm">{"决议链"}</span>
        <span className="font-mono text-xs">
          {result.chain.join("  →  ") || "（空）"}
        </span>
      </div>
      <div className="grid gap-1 text-muted-foreground text-xs sm:grid-cols-2">
        <div>
          {"接线状态："}
          {result.wiringNote}
        </div>
        <div>
          {"思考强度："}
          {result.effort}
        </div>
        {result.timeoutMs !== null ? (
          <div>
            {"超时覆盖："}
            {result.timeoutMs}
            {"ms"}
          </div>
        ) : null}
        {result.maxTokens !== null ? (
          <div>
            {"输出上限覆盖："}
            {result.maxTokens}
          </div>
        ) : null}
      </div>
      <div className="space-y-1 border-t pt-2">
        {result.trace.map((line) => (
          <div className="text-muted-foreground text-xs" key={line}>
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}

function ScenarioRoutingForm({
  current,
}: {
  current: ModelScenarioRoutingConfig;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => cloneConfig(current));
  const [editing, setEditing] = useState<ModelScenario | null>(null);
  const [dryRunScenario, setDryRunScenario] = useState<ModelScenario>("chat");
  const [logScenario, setLogScenario] = useState<ModelScenario | "all">("all");

  const save = useMutation(saveScenarioRoutingMutationOptions(queryClient));
  const dryRun = useMutation(dryRunScenarioMutationOptions());
  const logs = useQuery(
    scenarioRouteLogsQueryOptions({
      scenario: logScenario === "all" ? null : logScenario,
      limit: 50,
    }),
  );

  const dirty =
    JSON.stringify(draft.scenarios) !== JSON.stringify(current.scenarios);

  function updateRoute(scenario: ModelScenario, route: ScenarioRoute | null) {
    setDraft((prev) => {
      const scenarios = { ...prev.scenarios };
      if (route === null || scenarioRouteOverrides(route).length === 0) {
        delete scenarios[scenario];
      } else {
        scenarios[scenario] = route;
      }
      return { ...prev, scenarios };
    });
  }

  const activeScenario: ModelScenario = editing ?? "chat";
  const activeMeta = MODEL_SCENARIO_LABELS[activeScenario];
  const activeRoute = draft.scenarios[activeScenario] ?? defaultScenarioRoute();
  const activeOverrides = scenarioRouteOverrides(activeRoute);

  function patchActiveRoute(partial: Partial<ScenarioRoute>) {
    if (!editing) return;
    updateRoute(editing, { ...activeRoute, ...partial });
  }

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-muted-foreground text-sm">
            {dirty ? (
              <StatusPill tone="warn">{"待保存草稿"}</StatusPill>
            ) : (
              <StatusPill tone="ok">{"与线上一致"}</StatusPill>
            )}
            <span>
              {dirty
                ? "保存前可用下方 Dry-run 先试跑当前草稿。"
                : "空配置代表全部场景继承默认解析链。"}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              disabled={!dirty || save.isPending}
              onClick={() => setDraft(cloneConfig(current))}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"放弃修改"}
            </Button>
            <Button
              disabled={!dirty || save.isPending}
              onClick={() =>
                save.mutate(draft, {
                  onSuccess: (saved) => {
                    setDraft(cloneConfig(saved));
                    toast.success("场景路由配置已保存，下一轮对话起生效。");
                  },
                  onError: (error) => toast.error(error.message),
                })
              }
              size="sm"
              type="button"
            >
              {save.isPending ? "保存中…" : "保存配置"}
            </Button>
          </div>
        </div>
        <PageRows>
          {MODEL_SCENARIOS.map((scenario, index) => {
            const meta = MODEL_SCENARIO_LABELS[scenario];
            const route = draft.scenarios[scenario];
            const overrides = route ? scenarioRouteOverrides(route) : [];
            return (
              <Fragment key={scenario}>
                {index > 0 ? <Separator /> : null}
                <SettingsRow
                  badge={
                    overrides.length > 0 ? (
                      <StatusPill tone="accent">
                        {`覆盖 ${overrides.length} 项`}
                      </StatusPill>
                    ) : undefined
                  }
                  description={
                    overrides.length
                      ? `${overrides.join(" / ")}${route?.model ? ` · 主模型 ${route.model}` : ""}`
                      : "全部继承默认行为"
                  }
                  icon={IconRoute}
                  kind="action"
                  onClick={() => setEditing(scenario)}
                  testId={`scenario-row-${scenario}`}
                  title={meta.label}
                  value={route?.model || (overrides.length ? "已覆写" : "继承")}
                />
              </Fragment>
            );
          })}
        </PageRows>
      </div>

      <div className="space-y-3">
        <div className="flex items-center gap-2 font-medium text-sm">
          <IconFlask className="size-4" />
          {"Dry-run 试跑（用当前草稿，不保存、不调用任何模型）"}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            onValueChange={(value) => setDryRunScenario(value as ModelScenario)}
            value={dryRunScenario}
          >
            <SelectTrigger aria-label="试跑场景" className="w-64">
              <SelectValue>
                {MODEL_SCENARIO_LABELS[dryRunScenario].label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {MODEL_SCENARIOS.map((scenario) => (
                <SelectItem key={scenario} value={scenario}>
                  {MODEL_SCENARIO_LABELS[scenario].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            disabled={dryRun.isPending}
            onClick={() => {
              let config: ModelScenarioRoutingConfig;
              try {
                config = validateScenarioRoutingConfig(draft);
              } catch (error) {
                toast.error(
                  error instanceof Error ? error.message : "草稿配置非法。",
                );
                return;
              }
              dryRun.mutate(
                { scenario: dryRunScenario, config },
                { onError: (error) => toast.error(error.message) },
              );
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {dryRun.isPending ? "试跑中…" : "试跑"}
          </Button>
        </div>
        {dryRun.data ? <DryRunResultView result={dryRun.data} /> : null}
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-medium text-sm">
            {"决策日志（30 天保留；只记有覆盖生效、降级或失败的事件）"}
          </div>
          <div className="flex items-center gap-2">
            <Select
              onValueChange={(value) =>
                setLogScenario(value as ModelScenario | "all")
              }
              value={logScenario}
            >
              <SelectTrigger
                aria-label="日志场景过滤"
                className="w-52"
                data-testid="scenario-log-filter"
              >
                <SelectValue>
                  {logScenario === "all"
                    ? "全部场景"
                    : MODEL_SCENARIO_LABELS[logScenario].label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{"全部场景"}</SelectItem>
                {MODEL_SCENARIOS.map((scenario) => (
                  <SelectItem key={scenario} value={scenario}>
                    {MODEL_SCENARIO_LABELS[scenario].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              disabled={logs.isFetching}
              onClick={() => void logs.refetch()}
              size="sm"
              type="button"
              variant="ghost"
            >
              <IconRefresh className="size-4" />
              {"刷新"}
            </Button>
          </div>
        </div>
        {logs.isPending ? (
          <PageSkeleton rows={3} />
        ) : logs.error ? (
          <ErrorCard
            description={logs.error.message}
            onRetry={() => void logs.refetch()}
            title="决策日志暂时不可用"
          />
        ) : !logs.data?.items.length ? (
          <PageEmpty>
            {
              "还没有决策事件。配置了场景覆盖或跑一次 Dry-run 后，这里会出现记录。"
            }
          </PageEmpty>
        ) : (
          <PageRows>
            {logs.data.items.map((event, index) => {
              const outcomeMeta = OUTCOME_LABELS[event.outcome];
              const scenarioLabel =
                MODEL_SCENARIO_LABELS[event.scenario]?.label ?? event.scenario;
              return (
                <Fragment key={event.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle>
                        <span>{scenarioLabel}</span>
                        <span className="font-normal text-muted-foreground text-xs tabular-nums">
                          {formatDateTime(event.createdAt)}
                        </span>
                      </ItemTitle>
                      <ItemDescription className="font-mono">
                        {`${event.chain.join(" → ") || "（空链）"}${event.chosenModel ? ` · 命中 ${event.chosenModel}` : ""}${event.detail ? ` · ${event.detail}` : ""}`}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      {event.dryRun ? (
                        <StatusPill tone="neutral">{"试跑"}</StatusPill>
                      ) : null}
                      <StatusPill tone={outcomeMeta.tone}>
                        {outcomeMeta.label}
                      </StatusPill>
                    </ItemActions>
                  </Item>
                </Fragment>
              );
            })}
          </PageRows>
        )}
      </div>

      <SettingsDialog
        description={`${activeMeta.description}；所有字段留空 / 继承时行为与未配置完全一致。`}
        footer={
          <>
            <Button
              className="mr-auto"
              disabled={!activeOverrides.length}
              onClick={() => {
                if (editing) updateRoute(editing, null);
                setEditing(null);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"清空全部覆盖"}
            </Button>
            <Button
              onClick={() => setEditing(null)}
              size="sm"
              type="button"
            >
              {"完成"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        open={editing !== null}
        testId="scenario-editor-dialog"
        title={activeMeta.label}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="scenario-model">
              {"主模型 ID（留空继承当前默认解析链）"}
            </FieldLabel>
            <Input
              className="font-mono"
              id="scenario-model"
              onChange={(event) =>
                patchActiveRoute({ model: event.target.value.trim() })
              }
              placeholder="例如 deepseek/deepseek-chat"
              spellCheck={false}
              value={activeRoute.model}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor="scenario-fallbacks">
              {
                "备用模型链（每行一个，最多 8 个；只要有一行就整体替代全局备用链）"
              }
            </FieldLabel>
            <Textarea
              className="font-mono text-xs"
              id="scenario-fallbacks"
              onChange={(event) =>
                patchActiveRoute({
                  fallbacks: event.target.value
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean)
                    .slice(0, 8),
                })
              }
              placeholder="留空继承全局备用链"
              rows={3}
              spellCheck={false}
              value={activeRoute.fallbacks.join("\n")}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor="scenario-effort">{"思考强度"}</FieldLabel>
            <Select
              onValueChange={(value) =>
                patchActiveRoute({ effort: value as RoutingEffortSetting })
              }
              value={activeRoute.effort}
            >
              <SelectTrigger className="w-full" id="scenario-effort">
                <SelectValue>
                  {REASONING_EFFORT_LABELS[activeRoute.effort] ??
                    activeRoute.effort}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {EFFORT_OPTIONS.map((effort) => (
                  <SelectItem key={effort} value={effort}>
                    {REASONING_EFFORT_LABELS[effort] ?? effort}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="scenario-timeout">
                {"超时 ms（空 = 不覆盖）"}
              </FieldLabel>
              <Input
                id="scenario-timeout"
                inputMode="numeric"
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  const value = Number(raw);
                  patchActiveRoute({
                    timeoutMs:
                      raw && Number.isFinite(value) ? Math.round(value) : null,
                  });
                }}
                placeholder="1000–600000"
                spellCheck={false}
                value={
                  activeRoute.timeoutMs === null
                    ? ""
                    : String(activeRoute.timeoutMs)
                }
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="scenario-maxtokens">
                {"输出上限（空 = 不覆盖）"}
              </FieldLabel>
              <Input
                id="scenario-maxtokens"
                inputMode="numeric"
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  const value = Number(raw);
                  patchActiveRoute({
                    maxTokens:
                      raw && Number.isFinite(value) ? Math.round(value) : null,
                  });
                }}
                placeholder="1–200000"
                spellCheck={false}
                value={
                  activeRoute.maxTokens === null
                    ? ""
                    : String(activeRoute.maxTokens)
                }
              />
            </Field>
          </div>

          {ADAPTIVE_SCENARIOS.has(activeScenario) ? (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2.5">
              <div className="space-y-0.5">
                <div className="font-medium text-sm">
                  {"场景内仍走自适应难度路由"}
                </div>
                <div className="text-muted-foreground text-xs">
                  {"关掉后链首直接是场景主模型，不再做难度分类。"}
                </div>
              </div>
              <Switch
                aria-label="场景内仍走自适应难度路由"
                checked={activeRoute.useAdaptive}
                onCheckedChange={(checked) =>
                  patchActiveRoute({ useAdaptive: checked })
                }
              />
            </div>
          ) : null}
        </FieldGroup>
      </SettingsDialog>
    </div>
  );
}

/**
 * 场景化模型路由面板（PR3）：十一个场景的覆盖编辑、用当前草稿做 Dry-run 试跑、
 * 30 天决策日志。挂载在白盒调优工作台，与自适应难度路由面板并列——那边管「难度怎么分」，
 * 这边管「场景怎么选」。
 */
export function ScenarioRoutingPanel() {
  const configQuery = useQuery(scenarioRoutingConfigQueryOptions());

  return (
    <PageSection
      description="聊天、审批审查、标题、摘要、图像理解等十一个场景各自独立指定主模型、备用链、思考强度与输出上限；空配置与升级前完全一致。"
      settingItem="workbench.scenario-routing"
      title="场景化模型路由"
    >
      {configQuery.isPending ? (
        <PageSkeleton rows={4} />
      ) : configQuery.error || !configQuery.data ? (
        <ErrorCard
          action={
            <Button
              onClick={() => void configQuery.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={configQuery.error?.message ?? "无法加载场景路由配置。"}
          title="场景路由配置暂时不可用"
        />
      ) : (
        <ScenarioRoutingForm current={configQuery.data} />
      )}
    </PageSection>
  );
}
