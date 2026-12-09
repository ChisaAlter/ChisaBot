import {
  IconBrain,
  IconFlask,
  IconRefresh,
  IconRoute,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  type AdaptiveRoutingPolicy,
  type DryRunRoutingResult,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORTS,
  type ResolvedReasoningEffort,
  type RoutingDecisionSource,
  type RoutingEffortSetting,
  routingLogsQueryOptions,
  routingPolicyQueryOptions,
  runRoutingDryRun,
  saveRoutingPolicy,
  TASK_DIFFICULTIES,
  TASK_DIFFICULTY_LABELS,
  type TaskDifficulty,
  workbenchKeys,
} from "@/lib/admin-workbench";

const DEFAULT_EFFORT_OPTIONS: readonly ResolvedReasoningEffort[] = [
  "default",
  ...REASONING_EFFORTS,
];

const TIER_EFFORT_OPTIONS: readonly RoutingEffortSetting[] = [
  "auto",
  "default",
  ...REASONING_EFFORTS,
];

const SOURCE_LABELS: Record<RoutingDecisionSource, string> = {
  rule: "确定性规则",
  classifier: "轻量模型分类",
  manual: "手动固定",
  fallback: "故障降级规则",
};

type RoutingDialogMode =
  | { kind: "policy" }
  | { kind: "tier"; tier: TaskDifficulty }
  | { kind: "dry-run" }
  | null;

type PolicyCoreDraft = {
  mode: AdaptiveRoutingPolicy["mode"];
  defaultEffort: ResolvedReasoningEffort;
  classifierMode: AdaptiveRoutingPolicy["classifierMode"];
  classifierModel: string;
};

type TierDraft = {
  model: string;
  effort: RoutingEffortSetting;
};

function formatDateTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false });
}

function RoutingPolicyForm({ current }: { current: AdaptiveRoutingPolicy }) {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<RoutingDialogMode>(null);

  const [coreDraft, setCoreDraft] = useState<PolicyCoreDraft>(() => ({
    mode: current.mode,
    defaultEffort: current.defaultEffort,
    classifierMode: current.classifierMode,
    classifierModel: current.classifierModel ?? "",
  }));

  const [tierDraft, setTierDraft] = useState<TierDraft>(() => ({
    model: current.routes.routine.model,
    effort: current.routes.routine.effort,
  }));

  const [dryRunText, setDryRunText] = useState("");
  const [dryRunResult, setDryRunResult] = useState<DryRunRoutingResult | null>(
    null,
  );

  const logsQuery = useQuery(routingLogsQueryOptions({ limit: 50 }));

  const saveCoreAction = useAsyncAction(
    async () => {
      const nextPolicy: AdaptiveRoutingPolicy = {
        ...structuredClone(current),
        mode: coreDraft.mode,
        defaultEffort: coreDraft.defaultEffort,
        classifierMode: coreDraft.classifierMode,
        classifierModel: coreDraft.classifierModel.trim() || null,
      };
      await saveRoutingPolicy(nextPolicy);
      toast.success("自适应路由主策略已保存，下一轮对话起生效。");
      await queryClient.invalidateQueries({
        queryKey: workbenchKeys.routingPolicy,
      });
      return true;
    },
    { errorToast: (error) => error.message },
  );

  const saveTierAction = useAsyncAction(
    async () => {
      if (dialog?.kind !== "tier") return false;
      const tier = dialog.tier;
      const nextPolicy = structuredClone(current);
      nextPolicy.routes[tier] = {
        model: tierDraft.model.trim(),
        effort: tierDraft.effort,
      };
      await saveRoutingPolicy(nextPolicy);
      toast.success(
        `${TASK_DIFFICULTY_LABELS[tier].label}档位映射已保存，下一轮对话起生效。`,
      );
      await queryClient.invalidateQueries({
        queryKey: workbenchKeys.routingPolicy,
      });
      return true;
    },
    { errorToast: (error) => error.message },
  );

  const dryRunAction = useAsyncAction(
    async () => {
      const trimmed = dryRunText.trim();
      if (!trimmed) {
        throw new Error("请先输入一段模拟用户提问再试跑。");
      }
      const result = await runRoutingDryRun({ text: trimmed, recordLog: true });
      setDryRunResult(result);
      await queryClient.invalidateQueries({
        queryKey: ["admin-workbench", "routing-logs"],
      });
    },
    { errorToast: (error) => error.message },
  );

  function openCoreDialog() {
    setCoreDraft({
      mode: current.mode,
      defaultEffort: current.defaultEffort,
      classifierMode: current.classifierMode,
      classifierModel: current.classifierModel ?? "",
    });
    setDialog({ kind: "policy" });
  }

  function openTierDialog(tier: TaskDifficulty) {
    const existing = current.routes[tier];
    setTierDraft({
      model: existing.model,
      effort: existing.effort,
    });
    setDialog({ kind: "tier", tier });
  }

  function openDryRunDialog() {
    setDryRunResult(null);
    setDialog({ kind: "dry-run" });
  }

  const coreDirty =
    coreDraft.mode !== current.mode ||
    coreDraft.defaultEffort !== current.defaultEffort ||
    coreDraft.classifierMode !== current.classifierMode ||
    (coreDraft.classifierModel.trim() || null) !==
      (current.classifierModel ?? null);

  const activeTier: TaskDifficulty =
    dialog?.kind === "tier" ? dialog.tier : "routine";
  const currentTierSaved = current.routes[activeTier];
  const tierDirty =
    dialog?.kind === "tier" &&
    (tierDraft.model.trim() !== currentTierSaved.model ||
      tierDraft.effort !== currentTierSaved.effort);

  return (
    <div className="space-y-6" data-testid="adaptive-routing-panel">
      <PageRows>
        <SettingsRow
          badge={
            <StatusPill
              dot={current.mode === "adaptive"}
              tone={current.mode === "adaptive" ? "accent" : "neutral"}
            >
              {current.mode === "adaptive" ? "自适应难度路由" : "手动固定模型"}
            </StatusPill>
          }
          description={`分类方式：${current.classifierMode === "model" ? `轻量模型${current.classifierModel ? `（${current.classifierModel}）` : ""}` : "零延迟确定性规则"} · 默认思考：${REASONING_EFFORT_LABELS[current.defaultEffort]}${current.updatedAt ? ` · 保存于 ${formatDateTime(current.updatedAt)}` : ""}`}
          icon={IconRoute}
          kind="action"
          onClick={openCoreDialog}
          testId="adaptive-policy-row"
          title="总控路由与分类策略"
          value="编辑"
        />

        {TASK_DIFFICULTIES.map((tier) => {
          const meta = TASK_DIFFICULTY_LABELS[tier];
          const route = current.routes[tier];
          return (
            <Fragment key={tier}>
              <Separator />
              <SettingsRow
                badge={
                  <StatusPill tone="neutral">
                    {REASONING_EFFORT_LABELS[route.effort]}
                  </StatusPill>
                }
                description={meta.description}
                icon={IconBrain}
                kind="action"
                onClick={() => openTierDialog(tier)}
                testId={`adaptive-tier-row-${tier}`}
                title={`${meta.label}档位映射`}
                value={route.model || "沿用主模型"}
              />
            </Fragment>
          );
        })}

        <Separator />

        <SettingsRow
          description="输入任意任务文本，即时验证难度判定、目标模型、思考预算与厂商参数映射（不保存对话）。"
          icon={IconFlask}
          kind="action"
          onClick={openDryRunDialog}
          testId="adaptive-dryrun-open"
          title="Dry-Run 路由试跑器"
          value="试跑"
        />
      </PageRows>

      <Card className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-sm">{"近 30 天路由决策日志"}</div>
            <p className="text-muted-foreground text-xs">
              {
                "仅记录脱敏摘要、难度、命中模型、思考强度、决策来源与耗时；超过 30 天自动清理。"
              }
            </p>
          </div>
          <Button
            disabled={logsQuery.isFetching}
            onClick={() => void logsQuery.refetch()}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconRefresh className="size-3.5" />
            {"刷新"}
          </Button>
        </div>

        {logsQuery.isPending ? (
          <PageSkeleton rows={3} />
        ) : logsQuery.error ? (
          <ErrorCard
            description={logsQuery.error.message}
            onRetry={() => void logsQuery.refetch()}
            title="无法读取路由决策日志"
          />
        ) : (logsQuery.data?.items.length ?? 0) === 0 ? (
          <PageEmpty>
            {"暂无路由决策记录，可先点击上方「Dry-Run 路由试跑器」测试。"}
          </PageEmpty>
        ) : (
          <div className="overflow-x-auto">
            <Table className="w-full border-collapse text-left text-xs">
              <TableCaption>{"自适应路由决策日志"}</TableCaption>
              <TableHeader>
                <TableRow className="border-b text-muted-foreground">
                  <TableHead className="py-2 pr-3 font-medium">{"时间"}</TableHead>
                  <TableHead className="py-2 pr-3 font-medium">{"难度"}</TableHead>
                  <TableHead className="py-2 pr-3 font-medium">
                    {"命中模型"}
                  </TableHead>
                  <TableHead className="py-2 pr-3 font-medium">
                    {"思考强度"}
                  </TableHead>
                  <TableHead className="py-2 pr-3 font-medium">
                    {"来源 / 耗时"}
                  </TableHead>
                  <TableHead className="py-2 font-medium">{"脱敏摘要"}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(logsQuery.data?.items ?? []).map((entry) => (
                  <TableRow className="border-b last:border-b-0" key={entry.id}>
                    <TableCell className="whitespace-nowrap py-2.5 pr-3 text-muted-foreground tabular-nums">
                      {formatDateTime(entry.createdAt)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap py-2.5 pr-3 font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <span>{entry.difficulty}</span>
                        {entry.dryRun ? (
                          <StatusPill tone="neutral">{"试跑"}</StatusPill>
                        ) : null}
                      </span>
                    </TableCell>
                    <TableCell className="py-2.5 pr-3 font-mono">
                      {entry.model}
                    </TableCell>
                    <TableCell className="whitespace-nowrap py-2.5 pr-3">
                      {REASONING_EFFORT_LABELS[entry.effort]}
                    </TableCell>
                    <TableCell className="whitespace-nowrap py-2.5 pr-3 text-muted-foreground">
                      {`${SOURCE_LABELS[entry.source]} · ${Math.round(entry.confidence * 100)}% · ${entry.elapsedMs}ms`}
                    </TableCell>
                    <TableCell className="max-w-xs truncate py-2.5">
                      <div>{entry.taskSummary || "—"}</div>
                      {entry.fallbackReason ? (
                        <div className="text-destructive">
                          {`降级：${entry.fallbackReason}`}
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      <SettingsDialog
        description="手动模式固定使用默认模型；自适应模式按任务难度自动匹配模型与思考预算（摘要会话自动跳过）。"
        dirty={coreDirty}
        footer={
          <>
            <Button
              onClick={() => setDialog(null)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={saveCoreAction.state === "pending"}
              feedback="save"
              state={saveCoreAction.state}
              type="submit"
            >
              {"保存策略"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void saveCoreAction.run().then((ok) => {
            if (ok) setDialog(null);
          });
        }}
        open={dialog?.kind === "policy"}
        testId="adaptive-policy-dialog"
        title="总控路由与分类策略"
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="routing-mode-select">{"路由模式"}</FieldLabel>
            <Select
              onValueChange={(value) => {
                if (value === "manual" || value === "adaptive") {
                  setCoreDraft((prev) => ({ ...prev, mode: value }));
                }
              }}
              value={coreDraft.mode}
            >
              <SelectTrigger className="w-full" id="routing-mode-select">
                <SelectValue>
                  {coreDraft.mode === "adaptive"
                    ? "自适应难度路由"
                    : "手动固定模型"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="manual">{"手动固定模型"}</SelectItem>
                <SelectItem value="adaptive">{"自适应难度路由"}</SelectItem>
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor="routing-default-effort">
              {"默认思考强度"}
            </FieldLabel>
            <Select
              onValueChange={(value) => {
                if (
                  DEFAULT_EFFORT_OPTIONS.includes(
                    value as ResolvedReasoningEffort,
                  )
                ) {
                  setCoreDraft((prev) => ({
                    ...prev,
                    defaultEffort: value as ResolvedReasoningEffort,
                  }));
                }
              }}
              value={coreDraft.defaultEffort}
            >
              <SelectTrigger className="w-full" id="routing-default-effort">
                <SelectValue>
                  {REASONING_EFFORT_LABELS[coreDraft.defaultEffort]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {DEFAULT_EFFORT_OPTIONS.map((effort) => (
                  <SelectItem key={effort} value={effort}>
                    {REASONING_EFFORT_LABELS[effort]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              {"手动模式或未指定思考预算时使用的默认 reasoning_effort 档位。"}
            </FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="routing-classifier-mode">
              {"难度分类方式"}
            </FieldLabel>
            <Select
              onValueChange={(value) => {
                if (value === "rule" || value === "model") {
                  setCoreDraft((prev) => ({ ...prev, classifierMode: value }));
                }
              }}
              value={coreDraft.classifierMode}
            >
              <SelectTrigger className="w-full" id="routing-classifier-mode">
                <SelectValue>
                  {coreDraft.classifierMode === "model"
                    ? "轻量模型分类（超时降级规则）"
                    : "零延迟确定性规则"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="rule">{"零延迟确定性规则"}</SelectItem>
                <SelectItem value="model">
                  {"轻量模型分类（超时降级规则）"}
                </SelectItem>
              </SelectContent>
            </Select>
            <FieldDescription>
              {
                "仅取最近 3 条用户纯文本，按 SHA-256 缓存；模型分类 10 秒超时失败自动降级规则且不缓存。"
              }
            </FieldDescription>
          </Field>

          {coreDraft.classifierMode === "model" ? (
            <Field>
              <FieldLabel htmlFor="routing-classifier-model">
                {"轻量分类模型 ID"}
              </FieldLabel>
              <Input
                className="font-mono"
                id="routing-classifier-model"
                onChange={(event) =>
                  setCoreDraft((prev) => ({
                    ...prev,
                    classifierModel: event.target.value,
                  }))
                }
                placeholder="例如 gpt-4.1-mini / deepseek-chat / qwen3-8b"
                spellCheck={false}
                value={coreDraft.classifierModel}
              />
              <FieldDescription>
                {"复用当前已配置模型通道，绝不直连外部专有服务。"}
              </FieldDescription>
            </Field>
          ) : null}
        </FieldGroup>
      </SettingsDialog>

      <SettingsDialog
        description={TASK_DIFFICULTY_LABELS[activeTier].description}
        dirty={tierDirty}
        footer={
          <>
            <Button
              onClick={() => setDialog(null)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button
              disabled={saveTierAction.state === "pending"}
              feedback="save"
              state={saveTierAction.state}
              type="submit"
            >
              {"保存档位"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void saveTierAction.run().then((ok) => {
            if (ok) setDialog(null);
          });
        }}
        open={dialog?.kind === "tier"}
        testId="adaptive-tier-dialog"
        title={`${TASK_DIFFICULTY_LABELS[activeTier].label}档位映射`}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="routing-tier-model">
              {"目标模型 ID（留空沿用主模型）"}
            </FieldLabel>
            <Input
              className="font-mono"
              id="routing-tier-model"
              onChange={(event) =>
                setTierDraft((prev) => ({ ...prev, model: event.target.value }))
              }
              placeholder="留空沿用默认主模型"
              spellCheck={false}
              value={tierDraft.model}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="routing-tier-effort">{"思考强度"}</FieldLabel>
            <Select
              onValueChange={(value) => {
                if (
                  TIER_EFFORT_OPTIONS.includes(value as RoutingEffortSetting)
                ) {
                  setTierDraft((prev) => ({
                    ...prev,
                    effort: value as RoutingEffortSetting,
                  }));
                }
              }}
              value={tierDraft.effort}
            >
              <SelectTrigger className="w-full" id="routing-tier-effort">
                <SelectValue>
                  {REASONING_EFFORT_LABELS[tierDraft.effort]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {TIER_EFFORT_OPTIONS.map((effort) => (
                  <SelectItem key={effort} value={effort}>
                    {REASONING_EFFORT_LABELS[effort]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </FieldGroup>
      </SettingsDialog>

      <SettingsDialog
        className="sm:max-w-xl"
        description="输入任意用户任务文本，即时验证难度判定、目标模型、思考预算与厂商参数映射（绝不发送系统提示词或图片）。"
        footer={
          <Button
            onClick={() => setDialog(null)}
            type="button"
            variant="outline"
          >
            {"关闭"}
          </Button>
        }
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        open={dialog?.kind === "dry-run"}
        testId="adaptive-dryrun-dialog"
        title="Dry-Run 路由试跑器"
      >
        <div className="space-y-4">
          <Field>
            <FieldLabel htmlFor="routing-dry-run-input">
              {"模拟用户提问"}
            </FieldLabel>
            <Textarea
              id="routing-dry-run-input"
              onChange={(event) => setDryRunText(event.target.value)}
              placeholder="例如：请对分布式事务与状态机死锁路径做 BFS 穷举验证并给出架构改进方案…"
              rows={3}
              value={dryRunText}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={!dryRunText.trim()}
              feedback="test"
              onClick={() => void dryRunAction.run()}
              state={dryRunAction.state}
              type="button"
            >
              {"立即试跑"}
            </Button>
            <Button
              onClick={() =>
                setDryRunText("你好，帮我把这句话翻译成英文：今天天气很好。")
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              {"填入日常示例"}
            </Button>
            <Button
              onClick={() =>
                setDryRunText(
                  "请做跨模块系统架构设计与分布式一致性状态机形式化验证，排查并发死锁根因。",
                )
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              {"填入专家示例"}
            </Button>
          </div>

          {dryRunResult ? (
            <div
              className="space-y-2 rounded-lg bg-muted/40 p-3.5 text-xs"
              data-testid="routing-dry-run-result"
            >
              <div className="flex flex-wrap items-center gap-2 font-medium text-sm">
                <span>{`难度：${TASK_DIFFICULTY_LABELS[dryRunResult.decision.difficulty].label}`}</span>
                <span>{"·"}</span>
                <span className="font-mono">
                  {dryRunResult.decision.model || "默认主模型"}
                </span>
                <StatusPill tone="accent">
                  {REASONING_EFFORT_LABELS[dryRunResult.decision.effort]}
                </StatusPill>
                <StatusPill tone="neutral">
                  {`${SOURCE_LABELS[dryRunResult.decision.source]} · ${Math.round(dryRunResult.decision.confidence * 100)}% · ${dryRunResult.decision.elapsedMs} ms`}
                </StatusPill>
              </div>
              <p className="text-muted-foreground">
                {dryRunResult.ruleSignals.reason}
              </p>
              <div className="font-mono text-muted-foreground">
                {`SHA-256: ${dryRunResult.inputHash.slice(0, 16)} · 厂商参数: ${JSON.stringify(dryRunResult.decision.providerParams)}`}
              </div>
              {dryRunResult.decision.fallbackReason ? (
                <p className="text-destructive">
                  {`降级原因：${dryRunResult.decision.fallbackReason}`}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsDialog>
    </div>
  );
}

export function AdaptiveRoutingPanel() {
  const policyQuery = useQuery(routingPolicyQueryOptions());

  return (
    <PageSection
      description="按日常 / 推理 / 专家三档任务自动匹配模型与 6 档思考预算，提供 Dry-Run 试跑器与 30 天可审计路由日志。"
      settingItem="workbench.adaptive-routing"
      title="自适应难度路由与思考预算"
    >
      {policyQuery.isPending ? (
        <PageSkeleton rows={4} />
      ) : policyQuery.error || !policyQuery.data ? (
        <ErrorCard
          action={
            <Button
              onClick={() => void policyQuery.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={policyQuery.error?.message ?? "无法加载自适应路由策略。"}
          title="自适应路由策略暂时不可用"
        />
      ) : (
        <RoutingPolicyForm current={policyQuery.data} />
      )}
    </PageSection>
  );
}
