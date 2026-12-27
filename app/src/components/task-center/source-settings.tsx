import {
  IconCheck,
  IconFolderPlus,
  IconPencil,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, type SubmitEvent, useId, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { useRetainedValue } from "@/lib/motion";
import {
  taskCenterApi,
  taskCenterBudgetOptions,
  taskCenterCapabilityOptions,
  taskCenterKeys,
  taskCenterRootsOptions,
  taskCenterSuppressionsOptions,
} from "@/lib/task-center-api";
import {
  SOURCE_KINDS,
  type TaskCenterSource,
  type TaskSourceInput,
  type TaskSourceKind,
} from "../../../../shared/task-center";
import type {
  TaskProactiveBudgetPolicy,
  TaskSuppressionAction,
  TaskSuppressionScopeKind,
  TaskTriageLogDecision,
} from "../../../../shared/task-center-proactive";
import { WatchItemsSection } from "./watch-items-section";

export const SOURCE_LABELS: Record<TaskSourceKind, string> = {
  calendar: "日历",
  email: "邮件",
  github: "GitHub",
  repository: "本地仓库",
  documents: "文档",
  messages: "消息",
  tasks: "项目任务",
  webhook: "入站 Webhook",
};
const SOURCE_HELP: Record<TaskSourceKind, string> = {
  calendar: "读取已连接日历中的近期安排，发现需要准备的事项。",
  email: "读取已连接邮箱的邮件摘要，整理待处理事项。",
  github: "读取指定仓库的开放 Issue 和 Pull Request。",
  repository: "从仓库里的 Markdown / TXT 文件提取未完成事项。",
  documents: "读取 ChisaBot 页面，或已允许目录中的 Markdown / TXT 文档。",
  messages: "从你的近期 ChisaBot 对话中整理尚未闭环的事情。",
  tasks: "汇总定时任务异常和记忆中的待办线索。",
  webhook: "整理已经接收到的 Webhook 消息。连接地址在已连接账号中管理。",
};

const UNASSIGNED_AGENT_VALUE = "__unassigned__";
const formatTime = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "尚未巡检";
const stringValue = (value: unknown) =>
  typeof value === "string" ? value : "";
const numberValue = (value: unknown, fallback: number) =>
  typeof value === "number" ? value : fallback;
const linesValue = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item) => typeof item === "string").join("\n")
    : "";
const lines = (value: string) =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

type SourceDraft = {
  kind: TaskSourceKind;
  label: string;
  enabled: boolean;
  intervalMinutes: number;
  autoStart: boolean;
  agentId: string;
  executor: string;
  config: Record<string, unknown>;
};
function draftOf(source?: TaskCenterSource, isAdmin = false): SourceDraft {
  return source
    ? {
        kind: source.kind,
        label: source.label,
        enabled: source.enabled,
        intervalMinutes: source.intervalMinutes,
        autoStart: source.autoStart,
        agentId: source.agentId ?? "",
        executor: source.executor,
        config:
          source.kind === "documents"
            ? {
                ...source.config,
                mode: isAdmin
                  ? (source.config.mode ??
                    (source.config.path ? "files" : "pages"))
                  : "pages",
              }
            : { ...source.config },
      }
    : {
        kind: "messages",
        label: "",
        enabled: true,
        intervalMinutes: 60,
        autoStart: false,
        agentId: "",
        executor: "bot",
        config: {},
      };
}

export function SourceSettings({
  sources,
  onChanged,
}: {
  sources: TaskCenterSource[];
  onChanged: () => void;
}) {
  const { data: currentUser } = useQuery(currentUserQueryOptions());
  const isAdmin = currentUser?.role === "admin";
  const [editor, setEditor] = useState<TaskCenterSource | "new" | null>(null);
  const retainedEditor = useRetainedValue(editor);
  return (
    <>
      <section className="space-y-5" aria-label="信息来源">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-[1_1_16rem] max-w-2xl space-y-2">
            <h2 className="text-lg font-semibold">发现值得推进的事情</h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              按来源巡检，发现的事项统一进入 Inbox。邮件、日历与 GitHub
              使用你的已连接账号。
            </p>
            <Link
              className="inline-block text-sm text-primary underline underline-offset-4 hover:opacity-80"
              to="/settings/connected-accounts"
            >
              管理已连接账号
            </Link>
          </div>
          <Button
            disabled={editor !== null}
            onClick={() => setEditor("new")}
            variant="outline"
          >
            <IconPlus aria-hidden />
            添加来源
          </Button>
        </div>
        <SmoothCollapse open={Boolean(editor)} unmountOnExit>
          {retainedEditor ? (
            <SourceEditor
              isAdmin={isAdmin}
              key={retainedEditor === "new" ? "new" : retainedEditor.id}
              onCancel={() => setEditor(null)}
              onSaved={() => {
                setEditor(null);
                onChanged();
              }}
              source={retainedEditor === "new" ? undefined : retainedEditor}
            />
          ) : null}
        </SmoothCollapse>
        {!sources.length && !editor ? (
          <div className="rounded-2xl border border-border px-5 py-9">
            <p className="font-medium">还没有巡检来源</p>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">
              {isAdmin
                ? "先添加一个仓库、文档或已连接的账号。你可以先让事项进入 Inbox，再决定是否开启自动推进。"
                : "先添加一个文档、消息或已连接的账号。你可以先让事项进入 Inbox，再决定是否开启自动推进。"}
            </p>
          </div>
        ) : null}
        <div className="divide-y divide-border">
          {sources.map((source) => (
            <SourceRow
              key={source.id}
              source={source}
              onChanged={onChanged}
              onEdit={() => setEditor(source)}
              editing={editor !== null}
            />
          ))}
        </div>
      </section>
      {isAdmin ? <RootsSection onChanged={onChanged} /> : null}
      <ProactiveGovernanceSection onChanged={onChanged} />
    </>
  );
}

const SCOPE_LABELS: Record<TaskSuppressionScopeKind, string> = {
  source: "信息源",
  topic: "话题",
  repo: "仓库",
  fingerprint: "单条事项",
};
const SUPPRESSION_ACTION_LABELS: Record<TaskSuppressionAction, string> = {
  resolved: "已解决",
  snoozed: "延后中",
  muted: "已屏蔽",
};
const TRIAGE_DECISION_LABELS: Record<TaskTriageLogDecision, string> = {
  surface: "已入箱",
  watch: "观察中",
  silent_drop: "已静默",
  suppressed: "规则拦截",
  budget_blocked: "预算拦截",
};

type BudgetNumberFieldKey =
  | "maxTriageCallsPerDay"
  | "maxTokensPerDay"
  | "maxSurfacedPerDay";

type BudgetDraft = Partial<{
  triageEnabled: boolean;
  maxTriageCallsPerDay: string;
  maxTokensPerDay: string;
  maxSurfacedPerDay: string;
}>;

const BUDGET_NUMBER_FIELDS: ReadonlyArray<{
  key: BudgetNumberFieldKey;
  id: string;
  label: string;
  min: number;
  max: number;
  step?: number;
}> = [
  {
    key: "maxTriageCallsPerDay",
    id: "budget-max-calls",
    label: "每日研判调用上限",
    min: 0,
    max: 500,
  },
  {
    key: "maxTokensPerDay",
    id: "budget-max-tokens",
    label: "每日研判 Token 上限",
    min: 0,
    max: 2_000_000,
    step: 1000,
  },
  {
    key: "maxSurfacedPerDay",
    id: "budget-max-surfaced",
    label: "每日主动入箱上限",
    min: 0,
    max: 100,
  },
];

function clampInt(value: string, min: number, max: number, fallback: number) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function ProactiveGovernanceSection({ onChanged }: { onChanged: () => void }) {
  const queryClient = useQueryClient();
  const budgetQuery = useQuery(taskCenterBudgetOptions());
  const suppressionsQuery = useQuery(taskCenterSuppressionsOptions());
  const [draft, setDraft] = useState<BudgetDraft>({});
  const [logOpen, setLogOpen] = useState(false);

  const serverStatus = budgetQuery.data?.budget;
  const serverPolicy = serverStatus?.policy;
  const effectivePolicy: TaskProactiveBudgetPolicy | null = serverPolicy
    ? {
        triageEnabled: draft.triageEnabled ?? serverPolicy.triageEnabled,
        maxTriageCallsPerDay: clampInt(
          draft.maxTriageCallsPerDay ??
            String(serverPolicy.maxTriageCallsPerDay),
          0,
          500,
          serverPolicy.maxTriageCallsPerDay,
        ),
        maxTokensPerDay: clampInt(
          draft.maxTokensPerDay ?? String(serverPolicy.maxTokensPerDay),
          0,
          2_000_000,
          serverPolicy.maxTokensPerDay,
        ),
        maxSurfacedPerDay: clampInt(
          draft.maxSurfacedPerDay ?? String(serverPolicy.maxSurfacedPerDay),
          0,
          100,
          serverPolicy.maxSurfacedPerDay,
        ),
        maxWakeUpsPerDay: serverPolicy.maxWakeUpsPerDay,
        maxWakeUpsPending: serverPolicy.maxWakeUpsPending,
      }
    : null;

  const saveBudget = useMutation({
    mutationFn: (patch: Partial<TaskProactiveBudgetPolicy>) =>
      taskCenterApi.updateBudget(patch),
    onSuccess: () => {
      setDraft({});
      void queryClient.invalidateQueries({ queryKey: taskCenterKeys.budget });
      onChanged();
    },
  });

  const removeSuppression = useMutation({
    mutationFn: (id: string) => taskCenterApi.removeSuppression(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: taskCenterKeys.suppressions,
      });
      void queryClient.invalidateQueries({ queryKey: taskCenterKeys.budget });
      onChanged();
    },
  });

  const submitBudget = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!effectivePolicy) return;
    saveBudget.mutate(effectivePolicy);
  };

  const suppressions = suppressionsQuery.data?.suppressions ?? [];
  const triageLog = budgetQuery.data?.triageLog ?? [];

  return (
    <section className="mt-12 space-y-6" aria-label="主动预算与静音规则">
      <div className="max-w-2xl space-y-2">
        <h2 className="text-lg font-semibold">主动预算与机会研判</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          控制每日后台研判次数、Token
          上限与主动入箱数量；未通过研判的条目会静默归档，不打扰 Inbox。
        </p>
      </div>

      {budgetQuery.error ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {budgetQuery.error.message}
        </p>
      ) : null}

      {serverStatus && effectivePolicy ? (
        <form
          className="space-y-4 rounded-2xl border border-border p-5"
          onSubmit={submitBudget}
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border/70 px-4 py-3">
              <p className="text-xs text-muted-foreground">今日研判调用</p>
              <p className="mt-1 text-base font-medium">
                {serverStatus.usage.triageCalls} /{" "}
                {serverStatus.policy.maxTriageCallsPerDay}
              </p>
              <p className="text-xs text-muted-foreground">
                剩余 {serverStatus.remainingTriageCalls} 次
              </p>
            </div>
            <div className="rounded-xl border border-border/70 px-4 py-3">
              <p className="text-xs text-muted-foreground">今日研判 Token</p>
              <p className="mt-1 text-base font-medium">
                {serverStatus.usage.tokensUsed} /{" "}
                {serverStatus.policy.maxTokensPerDay}
              </p>
              <p className="text-xs text-muted-foreground">
                剩余 {serverStatus.remainingTokens}
              </p>
            </div>
            <div className="rounded-xl border border-border/70 px-4 py-3">
              <p className="text-xs text-muted-foreground">今日主动入箱</p>
              <p className="mt-1 text-base font-medium">
                {serverStatus.usage.surfacedCount} /{" "}
                {serverStatus.policy.maxSurfacedPerDay}
              </p>
              <p className="text-xs text-muted-foreground">
                剩余 {serverStatus.remainingSurfaced} 条
              </p>
            </div>
            <div className="rounded-xl border border-border/70 px-4 py-3">
              <p className="text-xs text-muted-foreground">今日已过滤</p>
              <p className="mt-1 text-base font-medium">
                静默 {serverStatus.usage.silentDrops} · 规则{" "}
                {serverStatus.usage.suppressedHits}
              </p>
              <p className="text-xs text-muted-foreground">
                日期 {serverStatus.usage.dayKey}
              </p>
            </div>
          </div>

          <Toggle
            id="proactive-triage-enabled"
            label="启用机会研判（允许自动静默）"
            hint="关闭后仍保留反馈屏蔽与每日入箱上限，但跳过大模型机会研判。"
            checked={effectivePolicy.triageEnabled}
            onChange={(checked) =>
              setDraft((prev) => ({ ...prev, triageEnabled: checked }))
            }
          />

          <div className="grid gap-4 sm:grid-cols-3">
            {BUDGET_NUMBER_FIELDS.map((field) => {
              const fallback = serverPolicy
                ? serverPolicy[field.key]
                : effectivePolicy[field.key];
              const rawValue = draft[field.key] ?? String(fallback);
              return (
                <Field id={field.id} key={field.key} label={field.label}>
                  <Input
                    id={field.id}
                    max={field.max}
                    min={field.min}
                    onBlur={() => {
                      if (draft[field.key] === undefined) return;
                      setDraft((prev) => ({
                        ...prev,
                        [field.key]: String(
                          clampInt(
                            prev[field.key] ?? "",
                            field.min,
                            field.max,
                            fallback,
                          ),
                        ),
                      }));
                    }}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        [field.key]: nextValue,
                      }));
                    }}
                    step={field.step}
                    type="number"
                    value={rawValue}
                  />
                </Field>
              );
            })}
          </div>

          {saveBudget.error ? (
            <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
              {saveBudget.error.message}
            </p>
          ) : null}

          <div className="flex justify-end">
            <Button
              feedback="save"
              mutation={saveBudget}
              type="submit"
              variant="outline"
            >
              保存预算
            </Button>
          </div>
        </form>
      ) : null}

      <WatchItemsSection onChanged={onChanged} />

      <div className="space-y-3">
        <h3 className="text-base font-medium">已静音与反馈规则</h3>
        {suppressionsQuery.error || removeSuppression.error ? (
          <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
            {suppressionsQuery.error?.message ??
              removeSuppression.error?.message}
          </p>
        ) : null}
        {suppressions.length ? (
          <div className="divide-y divide-border rounded-2xl border border-border">
            {suppressions.map((item) => (
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5"
                key={item.id}
              >
                <div className="min-w-0 flex-[1_1_13rem] space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{item.label}</span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {SCOPE_LABELS[item.scopeKind]}
                    </span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {SUPPRESSION_ACTION_LABELS[item.action]}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    已拦截 {item.hitCount} 次
                    {item.untilAt ? ` · 到期 ${formatTime(item.untilAt)}` : ""}
                    {item.reason ? ` · ${item.reason}` : ""}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={removeSuppression.isPending}
                  onClick={() => removeSuppression.mutate(item.id)}
                >
                  恢复关注
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            暂无活跃的屏蔽或延后规则；在任务详情点「不再关注」或拒绝建议后会自动出现在这里。
          </p>
        )}
      </div>

      <div className="space-y-3">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={logOpen}
          onClick={() => setLogOpen((prev) => !prev)}
        >
          {logOpen
            ? `收起近期研判与静默记录（${triageLog.length}）`
            : `查看近期研判与静默记录（${triageLog.length}）`}
        </Button>
        {logOpen ? (
          triageLog.length ? (
            <div className="divide-y divide-border rounded-2xl border border-border">
              {triageLog.map((entry) => (
                <div className="space-y-1 px-5 py-3 text-sm" key={entry.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{entry.title}</span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {TRIAGE_DECISION_LABELS[entry.decision]}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {entry.reason} · {formatTime(entry.createdAt)}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">暂无研判记录。</p>
          )
        ) : null}
      </div>
    </section>
  );
}

/** 「本地仓库 / 文档」巡检只读这里授权过的服务器目录；部署 env 预设的目录与之取并集。 */
function RootsSection({ onChanged }: { onChanged: () => void }) {
  const roots = useQuery(taskCenterRootsOptions());
  const [path, setPath] = useState("");
  const add = useMutation({
    mutationFn: (value: string) => taskCenterApi.addRoot(value),
    onSuccess: () => {
      setPath("");
      onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: (value: string) => taskCenterApi.removeRoot(value),
    onSuccess: onChanged,
  });
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (path.trim()) add.mutate(path.trim());
  };
  return (
    <section className="mt-12 space-y-5" aria-label="授权目录">
      <div className="max-w-2xl space-y-2">
        <h2 className="text-lg font-semibold">授权目录</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          「本地仓库」和「文档」来源只读取这里列出的服务器目录中的 Markdown /
          TXT 文件；不在列表里的路径一律不读。
        </p>
      </div>
      <form className="flex max-w-2xl gap-2" onSubmit={submit}>
        <Input
          aria-label="添加授权目录"
          autoComplete="off"
          maxLength={500}
          onChange={(event) => setPath(event.target.value)}
          placeholder="服务器上的绝对路径，如 /srv/docs 或 D:\notes"
          value={path}
        />
        <Button
          disabled={!path.trim()}
          feedback={{
            pending: "添加中…",
            success: "已添加",
            error: "添加失败",
          }}
          mutation={add}
          type="submit"
          variant="outline"
        >
          <IconFolderPlus aria-hidden />
          添加
        </Button>
      </form>
      {add.error || remove.error ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {add.error?.message ?? remove.error?.message}
        </p>
      ) : null}
      {roots.isPending ? null : roots.error ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {roots.error.message}
        </p>
      ) : roots.data?.roots.length ? (
        <div className="divide-y divide-border rounded-2xl border border-border">
          {roots.data.roots.map((root) => (
            <div className="flex items-center gap-3 px-5 py-3" key={root}>
              <code className="min-w-0 flex-1 break-all text-sm">{root}</code>
              <Button
                aria-label={`删除授权目录 ${root}`}
                feedback={{
                  pending: "删除中…",
                  success: "已删除",
                  error: "删除失败",
                }}
                mutation={remove}
                mutationWhen={remove.variables === root}
                onClick={() => remove.mutate(root)}
                size="sm"
                variant="ghost"
              >
                <IconTrash aria-hidden />
                删除
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-2xl border border-border px-5 py-9">
          <p className="font-medium">还没有授权目录</p>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">
            添加目录后，本地仓库与文档来源才能读取其中的文件；部署方也可以通过环境变量预设目录，两边取并集。
          </p>
        </div>
      )}
    </section>
  );
}

function SourceRow({
  source,
  onChanged,
  onEdit,
  editing,
}: {
  source: TaskCenterSource;
  onChanged: () => void;
  onEdit: () => void;
  editing: boolean;
}) {
  const scan = useMutation({
    mutationFn: () => taskCenterApi.scanSource(source.id),
    onSettled: onChanged,
  });
  const toggle = useMutation({
    mutationFn: () =>
      taskCenterApi.updateSource(source.id, { enabled: !source.enabled }),
    onSuccess: onChanged,
  });
  const failed = source.lastStatus === "failed";
  return (
    <article className="space-y-3 py-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="break-words text-base font-medium">
              {source.label}
            </h3>
            <span className="rounded-full bg-muted px-2 py-1 text-xs">
              {SOURCE_LABELS[source.kind]}
            </span>
            {!source.enabled ? (
              <span className="text-sm text-muted-foreground">已暂停</span>
            ) : source.lastStatus === "running" ? (
              <span className="text-sm text-primary" role="status">
                正在巡检
              </span>
            ) : failed ? (
              <span className="text-sm text-destructive">巡检失败</span>
            ) : source.lastStatus === "succeeded" ? (
              <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
                <IconCheck className="size-4" aria-hidden />
                最近巡检完成
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            每 {source.intervalMinutes} 分钟 ·{" "}
            {source.autoStart ? "自动推进可执行事项" : "新事项进入 Inbox"}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            上次：{formatTime(source.lastRunAt)}
            {source.enabled ? ` · 下次：${formatTime(source.nextRunAt)}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-10"
            disabled={source.lastStatus === "running"}
            feedback={{
              pending: "巡检中…",
              success: "巡检完成",
              error: "巡检失败",
            }}
            mutation={scan}
            onClick={() => scan.mutate()}
            variant="outline"
          >
            <IconRefresh aria-hidden />
            立即巡检
          </Button>
          <Button
            aria-label={`${source.enabled ? "暂停" : "启用"}${source.label}`}
            className="min-h-10"
            feedback={{
              pending: "更新中…",
              success: "已更新",
              error: "更新失败",
            }}
            mutation={toggle}
            onClick={() => toggle.mutate()}
            variant="ghost"
          >
            {source.enabled ? (
              <IconPlayerPause aria-hidden />
            ) : (
              <IconPlayerPlay aria-hidden />
            )}
            {source.enabled ? "暂停" : "启用"}
          </Button>
          <Button
            aria-label={`编辑${source.label}`}
            className="min-h-10"
            disabled={editing}
            onClick={onEdit}
            variant="ghost"
          >
            <IconPencil aria-hidden />
            编辑
          </Button>
        </div>
      </div>
      {source.lastError || scan.error || toggle.error ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {scan.error?.message ?? toggle.error?.message ?? source.lastError}
        </p>
      ) : null}
    </article>
  );
}

function SourceEditor({
  source,
  isAdmin,
  onSaved,
  onCancel,
}: {
  source?: TaskCenterSource;
  isAdmin: boolean;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(source, isAdmin));
  const [fileNames, setFileNames] = useState(() =>
    linesValue(source?.config.files),
  );
  const [threadIds, setThreadIds] = useState(() =>
    linesValue(source?.config.threadIds),
  );
  const agents = useQuery(agentListQueryOptions());
  const capabilities = useQuery(taskCenterCapabilityOptions());
  const executors =
    capabilities.data?.capabilities.filter(
      (item) => item.kind === "executor",
    ) ?? [];
  const save = useMutation({
    mutationFn: (input: TaskSourceInput) =>
      source
        ? taskCenterApi.updateSource(source.id, input)
        : taskCenterApi.createSource(input),
    onSuccess: onSaved,
  });
  const config = (key: string, value: unknown) =>
    setDraft((previous) => ({
      ...previous,
      config: { ...previous.config, [key]: value },
    }));
  const visibleSourceKinds = isAdmin
    ? SOURCE_KINDS
    : SOURCE_KINDS.filter((kind) => kind !== "repository");
  const effectiveDocMode =
    draft.kind === "documents"
      ? isAdmin
        ? draft.config.mode === "pages"
          ? "pages"
          : "files"
        : "pages"
      : undefined;
  const fileMode =
    isAdmin &&
    (draft.kind === "repository" ||
      (draft.kind === "documents" && effectiveDocMode !== "pages"));
  const sourceCapabilityId = fileMode
    ? "source:repository"
    : `source:${draft.kind}`;
  const sourceCapability = capabilities.data?.capabilities.find(
    (item) => item.id === sourceCapabilityId,
  );
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleaned = { ...draft.config };
    if (draft.kind === "documents" && !isAdmin) {
      cleaned.mode = "pages";
      delete cleaned.path;
      delete cleaned.files;
    }
    if (fileMode) {
      if (lines(fileNames).length) cleaned.files = lines(fileNames);
      else delete cleaned.files;
    }
    if (draft.kind === "messages") {
      if (lines(threadIds).length) cleaned.threadIds = lines(threadIds);
      else delete cleaned.threadIds;
    }
    save.mutate({ ...draft, agentId: draft.agentId || null, config: cleaned });
  };
  return (
    <form
      className="space-y-5 rounded-2xl border border-border bg-[var(--glass-1)] p-5"
      onSubmit={submit}
      aria-label={source ? "编辑巡检来源" : "添加巡检来源"}
    >
      <h3 className="text-base font-semibold">
        {source ? `编辑：${source.label}` : "添加巡检来源"}
      </h3>
      <fieldset className="space-y-5" disabled={save.isPending}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id={`${id}-kind`} label="来源类型">
            <Select
              onValueChange={(next) => {
                if (!next) return;
                const nextKind = next as TaskSourceKind;
                setDraft({
                  ...draft,
                  kind: nextKind,
                  config:
                    nextKind === "documents" && !isAdmin
                      ? { mode: "pages" }
                      : {},
                });
                setFileNames("");
                setThreadIds("");
              }}
              value={draft.kind}
            >
              <SelectTrigger className="w-full" id={`${id}-kind`}>
                <SelectValue>{SOURCE_LABELS[draft.kind]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {visibleSourceKinds.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {SOURCE_LABELS[kind]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field id={`${id}-label`} label="名称">
            <Input
              autoComplete="off"
              id={`${id}-label`}
              maxLength={120}
              onChange={(event) =>
                setDraft({ ...draft, label: event.target.value })
              }
              placeholder="便于识别的名称"
              required
              value={draft.label}
            />
          </Field>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {SOURCE_HELP[draft.kind]}
        </p>
        {sourceCapability && !sourceCapability.available ? (
          <p className="text-sm text-destructive" role="status">
            {sourceCapability.detail}
          </p>
        ) : null}
        {draft.kind === "github" ? (
          <Field id={`${id}-repo`} label="GitHub 仓库">
            <Input
              autoComplete="off"
              id={`${id}-repo`}
              onChange={(event) => config("repo", event.target.value.trim())}
              placeholder="owner/repository"
              required
              value={stringValue(draft.config.repo)}
            />
          </Field>
        ) : null}
        {draft.kind === "documents" ? (
          <Field id={`${id}-mode`} label="文档位置">
            <Select
              onValueChange={(next) => {
                if (next) setDraft({ ...draft, config: { mode: next } });
              }}
              value={effectiveDocMode}
            >
              <SelectTrigger className="w-full" id={`${id}-mode`}>
                <SelectValue>
                  {effectiveDocMode === "files"
                    ? "服务器本地文件"
                    : "ChisaBot 页面"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {isAdmin ? (
                  <SelectItem value="files">{"服务器本地文件"}</SelectItem>
                ) : null}
                <SelectItem value="pages">{"ChisaBot 页面"}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        {fileMode ? (
          <div className="space-y-4">
            <Field
              id={`${id}-path`}
              label={
                draft.kind === "repository"
                  ? "仓库完整路径"
                  : "文件或目录完整路径"
              }
              hint="填写服务器上已获准读取的目录，或其中的单个文档。"
            >
              <Input
                autoComplete="off"
                id={`${id}-path`}
                maxLength={1000}
                onChange={(event) => config("path", event.target.value)}
                required
                value={stringValue(draft.config.path)}
              />
            </Field>
            <Field
              id={`${id}-files`}
              label="限定文件（可选）"
              hint="每行一个相对目录的文件名，例如 docs/BACKLOG.md。留空时扫描目录中的 Markdown / TXT。"
            >
              <Textarea
                id={`${id}-files`}
                onChange={(event) => setFileNames(event.target.value)}
                rows={3}
                value={fileNames}
              />
            </Field>
          </div>
        ) : null}
        {draft.kind === "calendar" || draft.kind === "messages" ? (
          <Field
            id={`${id}-days`}
            label={draft.kind === "calendar" ? "未来多少天" : "回看多少天"}
          >
            <Input
              id={`${id}-days`}
              max={draft.kind === "calendar" ? 30 : 90}
              min={1}
              onChange={(event) => config("days", Number(event.target.value))}
              required
              type="number"
              value={numberValue(draft.config.days, 7)}
            />
          </Field>
        ) : null}
        {draft.kind === "messages" ? (
          <Field
            id={`${id}-threads`}
            label="限定对话（可选）"
            hint="每行一个对话 ID；留空时检查你的近期对话。"
          >
            <Textarea
              id={`${id}-threads`}
              onChange={(event) => setThreadIds(event.target.value)}
              rows={2}
              value={threadIds}
            />
          </Field>
        ) : null}
        {draft.kind === "email" ? (
          <Toggle
            id={`${id}-unread`}
            label="只查看未读邮件"
            checked={draft.config.unreadOnly !== false}
            onChange={(checked) => config("unreadOnly", checked)}
          />
        ) : null}
        {draft.kind === "tasks" ? (
          <Toggle
            id={`${id}-memory`}
            label="包含记忆中的待办线索"
            checked={draft.config.includeMemory !== false}
            onChange={(checked) => config("includeMemory", checked)}
          />
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id={`${id}-interval`} label="巡检间隔（分钟）">
            <Input
              id={`${id}-interval`}
              max={10080}
              min={15}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  intervalMinutes: Number(event.target.value),
                })
              }
              required
              type="number"
              value={draft.intervalMinutes}
            />
          </Field>
          {draft.kind !== "webhook" ? (
            <Field id={`${id}-limit`} label="每次最多处理条数">
              <Input
                id={`${id}-limit`}
                max={draft.kind === "email" ? 20 : 50}
                min={1}
                onChange={(event) =>
                  config("limit", Number(event.target.value))
                }
                required
                type="number"
                value={numberValue(draft.config.limit, 20)}
              />
            </Field>
          ) : null}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id={`${id}-executor`} label="执行方式">
            <Select
              onValueChange={(next) => {
                if (next) setDraft({ ...draft, executor: next });
              }}
              value={draft.executor}
            >
              <SelectTrigger className="w-full" id={`${id}-executor`}>
                <SelectValue>
                  {(() => {
                    if (draft.executor === "bot") return "ChisaBot 机器人";
                    const matched = executors.find(
                      (item) => item.id === draft.executor,
                    );
                    if (matched) {
                      return `${matched.name}${matched.available ? "" : "（未就绪）"}`;
                    }
                    return `${draft.executor}（当前未发现）`;
                  })()}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="bot">{"ChisaBot 机器人"}</SelectItem>
                {executors
                  .filter((item) => item.id !== "bot")
                  .map((item) => (
                    <SelectItem
                      disabled={!item.available}
                      key={item.id}
                      value={item.id}
                    >
                      {`${item.name}${item.available ? "" : "（未就绪）"}`}
                    </SelectItem>
                  ))}
                {draft.executor !== "bot" &&
                !executors.some((item) => item.id === draft.executor) ? (
                  <SelectItem value={draft.executor}>
                    {`${draft.executor}（当前未发现）`}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </Field>
          <Field id={`${id}-agent`} label="负责的机器人">
            <Select
              onValueChange={(next) => {
                if (next === null) return;
                setDraft({
                  ...draft,
                  agentId: next === UNASSIGNED_AGENT_VALUE ? "" : next,
                });
              }}
              value={draft.agentId || UNASSIGNED_AGENT_VALUE}
            >
              <SelectTrigger className="w-full" id={`${id}-agent`}>
                <SelectValue>
                  {draft.agentId
                    ? (agents.data?.find((a) => a.id === draft.agentId)?.name ??
                      draft.agentId)
                    : "尚未指定"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNASSIGNED_AGENT_VALUE}>
                  {"尚未指定"}
                </SelectItem>
                {(agents.data ?? []).map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.name}
                  </SelectItem>
                ))}
                {draft.agentId &&
                !agents.data?.some((agent) => agent.id === draft.agentId) ? (
                  <SelectItem value={draft.agentId}>{draft.agentId}</SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </Field>
        </div>
        {agents.error || capabilities.error ? (
          <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
            {agents.error?.message ?? capabilities.error?.message}
          </p>
        ) : null}
        <Toggle
          id={`${id}-auto`}
          label="自动推进可执行事项"
          hint="开启后，可执行的读取与内部工作会自动排队；对外沟通、发布和敏感操作进入 Outbox 等待确认。"
          checked={draft.autoStart}
          onChange={(checked) => setDraft({ ...draft, autoStart: checked })}
        />
        <Toggle
          id={`${id}-enabled`}
          label="启用定时巡检"
          checked={draft.enabled}
          onChange={(checked) => setDraft({ ...draft, enabled: checked })}
        />
      </fieldset>
      {save.error ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {save.error.message}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          disabled={save.isPending}
          onClick={onCancel}
          type="button"
          variant="ghost"
        >
          取消
        </Button>
        <Button feedback="save" mutation={save} type="submit">
          保存来源
        </Button>
      </div>
    </form>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <label className="block text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint ? (
        <p className="text-sm leading-relaxed text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}
function Toggle({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-6">
      <div className="min-w-0 space-y-1">
        <label className="block text-sm font-medium" htmlFor={id}>
          {label}
        </label>
        {hint ? (
          <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
            {hint}
          </p>
        ) : null}
      </div>
      <Switch checked={checked} id={id} onCheckedChange={onChange} />
    </div>
  );
}
