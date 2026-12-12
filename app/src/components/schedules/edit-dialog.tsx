import {
  IconChevronDown,
  IconChevronUp,
  IconWorld,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useGuardedOpenChange } from "@/components/ui/unsaved-guard";
import { useAbortScope, useExternalConnection } from "@/hooks";
import type { AgentInstanceView } from "@/lib/local-agents";
import {
  CONDITION_MODE_OPTIONS,
  COOLDOWN_OPTIONS,
  createPayloadOf,
  defaultCreateForm,
  detectLocalTimeZone,
  EVERY_MINUTES_OPTIONS,
  type EditRepeat,
  editFormOf,
  editPatchOf,
  type ScheduleCreatePayload,
  type ScheduleEditForm,
  type ScheduleEditPatch,
  type SchedulePresetInitial,
  scheduleFormDirty,
  scheduleTimeChanged,
  switchRepeat,
  WEEKDAY_OPTIONS,
  whenOf,
} from "@/lib/schedule-edit";
import {
  createSchedule,
  patchSchedule,
  previewSchedule,
  scheduleKeys,
} from "@/lib/schedules";
import { cn } from "@/lib/utils";
import {
  type ConditionMode,
  formatWhen,
  type SchedulePreview,
  type ScheduleView,
  TZ_ZH,
  tzLabel,
} from "../../../../shared/schedules";

export type ScheduleBotOption = {
  id: string;
  name: string;
};

const REPEAT_ZH: Record<EditRepeat, string> = {
  once: "仅一次",
  daily: "每天",
  weekdays: "工作日",
  weekly: "每周",
  monthly: "每月",
  hourly: "每小时",
  every_minutes: "每隔几分钟",
  cron: "自定义 Cron",
};

const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);
const BOT_EXECUTOR_VALUE = "__bot__";

function formatTimezoneOptionLabel(tz: string): string {
  const label = tzLabel(tz);
  return label === tz ? tz : `${label} (${tz})`;
}

function buildTimezoneOptions(
  currentTimezone: string,
  localTimezone: string,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  const add = (tz: string) => {
    const trimmed = tz.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    options.push({ value: trimmed, label: formatTimezoneOptionLabel(trimmed) });
  };
  for (const tz of Object.keys(TZ_ZH)) {
    add(tz);
  }
  add(localTimezone);
  add(currentTimezone);
  return options;
}

function formatCooldownLabel(cooldownMs: number): string {
  const matched = COOLDOWN_OPTIONS.find((opt) => opt.value === cooldownMs);
  if (matched) return matched.label;
  if (cooldownMs <= 0) return "不冷却";
  const mins = Math.round(cooldownMs / 60_000);
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60} 小时`;
  return `${Math.max(1, mins)} 分钟`;
}

type PreviewState =
  | { status: "idle"; data: SchedulePreview | null }
  | { status: "loading"; data: SchedulePreview | null }
  | { status: "ok"; data: SchedulePreview }
  | { status: "error"; message: string };

/** 统一定时任务弹窗：支持新建（POST /api/schedules）与编辑（PATCH /api/schedules/:id），带服务端实时预览。 */
export function ScheduleEditDialog({
  mode,
  open,
  schedule: s = null,
  bots = [],
  initialPreset,
  instances = [],
  onOpenChange,
  save: send = patchSchedule,
  create: sendCreate = createSchedule,
  preview: sendPreview = previewSchedule,
  previewDebounceMs = 300,
}: {
  mode?: "create" | "edit";
  /** 新建模式由 open 控制显隐；编辑模式省略时以 schedule 非空为准。 */
  open?: boolean;
  schedule?: ScheduleView | null;
  /** 新建模式可选机器人列表。 */
  bots?: ReadonlyArray<ScheduleBotOption>;
  /** 新建模式可选预设（如空状态快速模板）。 */
  initialPreset?: SchedulePresetInitial;
  /** 可选绑定的子代理实例列表；未传时仅在当前已绑定实例时展示解绑项。 */
  instances?: AgentInstanceView[];
  onOpenChange: (open: boolean) => void;
  /** 测试里换掉；默认走 PATCH /api/schedules/:id。 */
  save?: typeof patchSchedule;
  /** 测试里换掉；默认走 POST /api/schedules。 */
  create?: typeof createSchedule;
  /** 测试里换掉；默认走 POST /api/schedules/preview。 */
  preview?: typeof previewSchedule;
  /** 测试里可覆盖防抖延迟，默认 300ms。 */
  previewDebounceMs?: number;
}) {
  const resolvedMode = mode ?? (s ? "edit" : "create");
  const visible = resolvedMode === "edit" ? Boolean(s) : Boolean(open);
  if (!visible) return null;
  const editorKey =
    resolvedMode === "edit"
      ? `edit:${s?.id ?? ""}`
      : `create:${initialPreset ? JSON.stringify(initialPreset) : "default"}`;
  return (
    <ScheduleEditor
      bots={bots}
      create={sendCreate}
      initialPreset={initialPreset}
      instances={instances}
      key={editorKey}
      mode={resolvedMode}
      onOpenChange={onOpenChange}
      preview={sendPreview}
      previewDebounceMs={previewDebounceMs}
      save={send}
      schedule={s}
    />
  );
}

function ScheduleEditor({
  mode,
  schedule: s,
  bots,
  initialPreset,
  instances,
  onOpenChange,
  save: send,
  create: sendCreate,
  preview: sendPreview,
  previewDebounceMs,
}: {
  mode: "create" | "edit";
  schedule: ScheduleView | null;
  bots: ReadonlyArray<ScheduleBotOption>;
  initialPreset?: SchedulePresetInitial;
  instances: AgentInstanceView[];
  onOpenChange: (open: boolean) => void;
  save: typeof patchSchedule;
  create: typeof createSchedule;
  preview: typeof previewSchedule;
  previewDebounceMs: number;
}) {
  const queryClient = useQueryClient();
  const [localTimezone] = useState<string>(() => detectLocalTimeZone());
  const [original] = useState<ScheduleEditForm>(() =>
    mode === "edit" && s
      ? editFormOf(s)
      : defaultCreateForm({
          agentId: bots[0]?.id ?? "",
          preset: initialPreset,
        }),
  );
  const [form, setForm] = useState<ScheduleEditForm>(original);
  const [conditionOpen, setConditionOpen] = useState<boolean>(() =>
    Boolean(original.conditionPrompt.trim()),
  );
  const [error, setError] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<PreviewState>({
    status: "idle",
    data: null,
  });
  const hasPreviewedRef = useRef(false);
  const scope = useAbortScope();

  const timezone = form.timezone;
  const zoneText = tzLabel(timezone);
  const timezoneOptions = buildTimezoneOptions(timezone, localTimezone);

  const effectiveAgentId =
    mode === "create" ? form.agentId || bots[0]?.id || "" : form.agentId;

  const whenResult = whenOf(form);
  const previewKey =
    "when" in whenResult
      ? JSON.stringify({ when: whenResult.when, timezone })
      : false;

  useExternalConnection(previewKey, (_key, signal) => {
    if (!("when" in whenResult)) return undefined;
    const whenPayload = whenResult.when;
    setPreviewState((prev) => ({
      status: "loading",
      data: prev.status === "ok" || prev.status === "loading" ? prev.data : null,
    }));
    const delay = hasPreviewedRef.current ? previewDebounceMs : 0;
    const timer = setTimeout(() => {
      hasPreviewedRef.current = true;
      void sendPreview({ when: whenPayload, timezone }, signal)
        .then((data) => {
          if (signal.aborted || !scope.alive()) return;
          setPreviewState({ status: "ok", data });
        })
        .catch((err) => {
          if (signal.aborted || !scope.alive()) return;
          setPreviewState({
            status: "error",
            message: err instanceof Error ? err.message : "无法预览执行时间",
          });
        });
    }, delay);
    return () => clearTimeout(timer);
  });

  const saveEdit = useAsyncAction(
    async (patch: ScheduleEditPatch) => {
      if (!s) return;
      setError(null);
      try {
        await send(s.id, patch);
        await queryClient.invalidateQueries({ queryKey: scheduleKeys.all });
        if (scope.alive()) {
          toast.success(`已保存「${patch.title ?? s.title}」`);
          onOpenChange(false);
        }
      } catch (e) {
        if (scope.alive())
          setError(e instanceof Error ? e.message : "保存失败，请重试");
        throw e;
      }
    },
    { errorToast: false },
  );

  const saveCreate = useAsyncAction(
    async (payload: ScheduleCreatePayload) => {
      setError(null);
      try {
        await sendCreate(payload);
        await queryClient.invalidateQueries({ queryKey: scheduleKeys.all });
        if (scope.alive()) {
          toast.success(`已创建「${payload.title}」`);
          onOpenChange(false);
        }
      } catch (e) {
        if (scope.alive())
          setError(e instanceof Error ? e.message : "创建失败，请重试");
        throw e;
      }
    },
    { errorToast: false },
  );

  const activeAction = mode === "create" ? saveCreate : saveEdit;
  const saving = activeAction.state === "pending";

  const dirty = scheduleFormDirty(original, {
    ...form,
    agentId:
      mode === "create" && !original.agentId && effectiveAgentId === bots[0]?.id
        ? ""
        : form.agentId,
  });

  const guardedOpenChange = useGuardedOpenChange(dirty, (nextOpen) => {
    if (scope.alive()) onOpenChange(nextOpen);
  });

  const inlinePreviewError =
    "error" in whenResult
      ? whenResult.error
      : previewState.status === "error"
        ? previewState.message
        : null;

  function submit() {
    if (saving) return;
    if (mode === "create") {
      const result = createPayloadOf({ ...form, agentId: effectiveAgentId });
      if ("error" in result) {
        setError(result.error);
        return;
      }
      if (inlinePreviewError) {
        setError(inlinePreviewError);
        return;
      }
      void saveCreate.run(result.payload);
      return;
    }
    const result = editPatchOf(original, form);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    if (scheduleTimeChanged(original, form) && inlinePreviewError) {
      setError(inlinePreviewError);
      return;
    }
    if (!Object.keys(result.patch).length) {
      onOpenChange(false);
      return;
    }
    void saveEdit.run(result.patch);
  }

  const set = (patch: Partial<ScheduleEditForm>) => {
    setError(null);
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const toggleWeekday = (dayValue: number) => {
    setError(null);
    setForm((prev) => {
      const exists = prev.days.includes(dayValue);
      const nextDays = exists
        ? prev.days.filter((d) => d !== dayValue)
        : [...prev.days, dayValue].sort((a, b) => a - b);
      return { ...prev, days: nextDays };
    });
  };

  const selectedBot = bots.find((b) => b.id === effectiveAgentId);
  const selectableInstances = instances.filter(
    (inst) => inst.enabled || inst.id === form.agentInstanceId,
  );
  const selectedInstance = selectableInstances.find(
    (inst) => inst.id === form.agentInstanceId,
  );
  const showExecutorSelect =
    selectableInstances.length > 0 || Boolean(form.agentInstanceId);
  const currentExecutorLabel = !form.agentInstanceId
    ? "由对话机器人处理（默认）"
    : selectedInstance
      ? `${selectedInstance.name}（${selectedInstance.environmentName}）`
      : `子代理（${form.agentInstanceId}）`;

  const activeEveryLabel =
    EVERY_MINUTES_OPTIONS.find((o) => o.value === form.every)?.label ??
    `每 ${form.every} 分钟`;

  const previewData =
    "when" in whenResult &&
    (previewState.status === "ok" || previewState.status === "loading")
      ? previewState.data
      : null;

  return (
    <Dialog
      onOpenChange={(nextOpen, details) => {
        if (!saving) guardedOpenChange(nextOpen, details);
      }}
      open
    >
      <DialogContent className="max-w-[520px]" showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "新建定时任务" : `编辑「${s?.title ?? ""}」`}
          </DialogTitle>
          <DialogDescription>{`时间按${zoneText}`}</DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-2">
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor="sch-edit-title">{"名字"}</FieldLabel>
              <Input
                data-testid="sch-edit-title"
                disabled={saving}
                id="sch-edit-title"
                maxLength={60}
                onChange={(e) => set({ title: e.target.value })}
                placeholder="例如：每周项目进度汇总"
                value={form.title}
              />
            </Field>

            {mode === "create" ? (
              <Field>
                <FieldLabel htmlFor="sch-edit-bot">{"机器人"}</FieldLabel>
                <Select
                  disabled={saving || bots.length === 0}
                  onValueChange={(value) => set({ agentId: value ?? "" })}
                  value={effectiveAgentId}
                >
                  <SelectTrigger
                    aria-label={"机器人"}
                    className="w-full"
                    data-testid="sch-edit-bot"
                    id="sch-edit-bot"
                  >
                    <SelectValue>
                      {selectedBot?.name ??
                        (bots.length === 0 ? "暂无可用机器人" : "选择机器人")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {bots.map((bot) => (
                      <SelectItem key={bot.id} value={bot.id}>
                        {bot.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : null}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="sch-edit-repeat">{"重复"}</FieldLabel>
                <Select
                  disabled={saving}
                  onValueChange={(value) => {
                    setError(null);
                    setForm((prev) =>
                      switchRepeat(
                        prev,
                        value as EditRepeat,
                        new Date(),
                        prev.timezone,
                      ),
                    );
                  }}
                  value={form.repeat}
                >
                  <SelectTrigger
                    aria-label={"重复方式"}
                    className="w-full"
                    data-testid="sch-edit-repeat"
                    id="sch-edit-repeat"
                  >
                    <SelectValue>{REPEAT_ZH[form.repeat]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(REPEAT_ZH) as EditRepeat[]).map((key) => (
                      <SelectItem key={key} value={key}>
                        {REPEAT_ZH[key]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field>
                <FieldLabel htmlFor="sch-edit-timezone">{"时区"}</FieldLabel>
                <Select
                  disabled={saving}
                  onValueChange={(value) => {
                    if (value) set({ timezone: value });
                  }}
                  value={form.timezone}
                >
                  <SelectTrigger
                    aria-label={"时区"}
                    className="w-full"
                    data-testid="sch-edit-timezone"
                    id="sch-edit-timezone"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                      <IconWorld className="size-4 shrink-0 text-muted-foreground" />
                      <SelectValue className="min-w-0 flex-1 overflow-hidden">
                        <span className="block truncate">
                          {formatTimezoneOptionLabel(form.timezone)}
                        </span>
                      </SelectValue>
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    {timezoneOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            {form.repeat === "weekly" ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <fieldset
                  aria-label="选择星期"
                  className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
                >
                  {WEEKDAY_OPTIONS.map((option) => {
                    const active = form.days.includes(option.value);
                    return (
                      <button
                        aria-pressed={active}
                        className={cn(
                          "rounded-lg px-2.5 py-1.5 font-medium text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                          active
                            ? "bg-primary text-primary-foreground shadow-xs"
                            : "border border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                        data-testid={`sch-weekday-${option.value}`}
                        disabled={saving}
                        key={option.value}
                        onClick={() => toggleWeekday(option.value)}
                        type="button"
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </fieldset>
                <Input
                  aria-label={`时间（${zoneText}）`}
                  className="w-32 shrink-0 tabular-nums"
                  data-testid="sch-edit-at"
                  disabled={saving}
                  id="sch-edit-at"
                  onChange={(e) => set({ at: e.target.value })}
                  type="time"
                  value={form.at}
                />
              </div>
            ) : form.repeat === "monthly" ? (
              <div className="grid grid-cols-2 gap-3">
                <Field>
                  <FieldLabel htmlFor="sch-edit-day">{"每月日期"}</FieldLabel>
                  <Select
                    disabled={saving}
                    onValueChange={(value) => set({ day: Number(value) })}
                    value={String(form.day)}
                  >
                    <SelectTrigger
                      aria-label={"每月日期"}
                      className="w-full"
                      data-testid="sch-edit-day"
                      id="sch-edit-day"
                    >
                      <SelectValue>{`每月 ${form.day} 日`}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {MONTH_DAYS.map((d) => (
                        <SelectItem key={d} value={String(d)}>
                          {`每月 ${d} 日`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel htmlFor="sch-edit-at">{`时间（${zoneText}）`}</FieldLabel>
                  <Input
                    className="tabular-nums"
                    data-testid="sch-edit-at"
                    disabled={saving}
                    id="sch-edit-at"
                    onChange={(e) => set({ at: e.target.value })}
                    type="time"
                    value={form.at}
                  />
                </Field>
              </div>
            ) : form.repeat === "hourly" ? (
              <Field>
                <FieldLabel htmlFor="sch-edit-at">{"每小时第几分钟"}</FieldLabel>
                <Input
                  className="tabular-nums"
                  data-testid="sch-edit-at"
                  disabled={saving}
                  id="sch-edit-at"
                  inputMode="numeric"
                  max={59}
                  min={0}
                  onChange={(e) => set({ at: e.target.value })}
                  placeholder="00"
                  type="number"
                  value={form.at}
                />
                <FieldDescription>
                  {`填写 0–59，例如 0 表示整点执行（按${zoneText}）`}
                </FieldDescription>
              </Field>
            ) : form.repeat === "every_minutes" ? (
              <Field>
                <FieldLabel htmlFor="sch-edit-every">{"执行间隔"}</FieldLabel>
                <Select
                  disabled={saving}
                  onValueChange={(value) => set({ every: Number(value) })}
                  value={String(form.every)}
                >
                  <SelectTrigger
                    aria-label={"执行间隔"}
                    className="w-full"
                    data-testid="sch-edit-every"
                    id="sch-edit-every"
                  >
                    <SelectValue>{activeEveryLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {EVERY_MINUTES_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.value}
                        value={String(option.value)}
                      >
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {"定时任务最密每 15 分钟执行一次。"}
                </FieldDescription>
              </Field>
            ) : form.repeat === "cron" ? (
              <Field>
                <FieldLabel htmlFor="sch-edit-cron">{"cron 表达式"}</FieldLabel>
                <Input
                  className="font-mono"
                  data-testid="sch-edit-cron"
                  disabled={saving}
                  id="sch-edit-cron"
                  onChange={(e) => set({ cron: e.target.value })}
                  placeholder="0 */3 * * *"
                  value={form.cron}
                />
                <FieldDescription>{`五段 cron（分 时 日 月 周），按${zoneText}，最密每 15 分钟`}</FieldDescription>
              </Field>
            ) : (
              <Field>
                <FieldLabel htmlFor="sch-edit-at">{`时间（${zoneText}）`}</FieldLabel>
                <Input
                  className="tabular-nums"
                  data-testid="sch-edit-at"
                  disabled={saving}
                  id="sch-edit-at"
                  onChange={(e) => set({ at: e.target.value })}
                  type={form.repeat === "once" ? "datetime-local" : "time"}
                  value={form.at}
                />
              </Field>
            )}

            <div
              className={cn(
                "flex flex-col gap-2 rounded-xl border p-3.5 transition-colors",
                inlinePreviewError
                  ? "border-destructive/40 bg-destructive/5"
                  : "border-border/60 bg-muted/35",
              )}
              data-testid="sch-preview-card"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-muted-foreground">
                  {"下次运行预览"}
                </span>
                {inlinePreviewError ? (
                  <span className="font-medium text-destructive">
                    {"时间设置无效"}
                  </span>
                ) : previewState.status === "loading" && !previewData ? (
                  <span className="text-muted-foreground">{"计算中…"}</span>
                ) : previewData ? (
                  <span
                    className="truncate font-medium text-primary tabular-nums"
                    data-testid="sch-preview-summary"
                  >
                    {`${previewData.summary} · ${tzLabel(previewData.timezone)}`}
                  </span>
                ) : (
                  <span className="text-muted-foreground">{"—"}</span>
                )}
              </div>

              <div className="flex flex-col gap-1 border-border/40 border-t pt-2">
                {inlinePreviewError ? (
                  <p
                    className="text-destructive text-xs"
                    data-testid="sch-preview-error"
                    role="alert"
                  >
                    {inlinePreviewError}
                  </p>
                ) : previewData && previewData.nextRuns.length > 0 ? (
                  previewData.nextRuns.map((isoTime, idx) => (
                    <div
                      className={cn(
                        "flex items-center gap-2 text-xs tabular-nums",
                        idx === 0
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                      data-testid="sch-preview-run"
                      key={isoTime}
                    >
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          idx === 0 ? "bg-primary" : "bg-muted-foreground/40",
                        )}
                      />
                      <span>{formatWhen(isoTime, previewData.timezone)}</span>
                    </div>
                  ))
                ) : (
                  <span className="text-muted-foreground text-xs">
                    {previewState.status === "loading"
                      ? "正在向服务端校验执行时间…"
                      : "完善时间设置后自动预览"}
                  </span>
                )}
              </div>
            </div>

            <Field>
              <FieldLabel htmlFor="sch-edit-instruction">
                {"到点时做什么"}
              </FieldLabel>
              <Textarea
                data-testid="sch-edit-instruction"
                disabled={saving}
                id="sch-edit-instruction"
                maxLength={4000}
                onChange={(e) => set({ instruction: e.target.value })}
                placeholder="例如：整理本周未完成任务并发送简报"
                rows={3}
                value={form.instruction}
              />
            </Field>

            <div className="overflow-hidden rounded-xl border border-border/70">
              <button
                aria-expanded={conditionOpen}
                className="flex w-full items-center justify-between bg-muted/35 px-4 py-3 text-left font-medium text-foreground text-sm transition-colors hover:bg-muted/55 disabled:opacity-50"
                data-testid="sch-condition-toggle"
                disabled={saving}
                onClick={() => setConditionOpen((prev) => !prev)}
                type="button"
              >
                <span>{"条件触发（可选）"}</span>
                {conditionOpen ? (
                  <IconChevronUp className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <IconChevronDown className="size-4 shrink-0 text-muted-foreground" />
                )}
              </button>
              {conditionOpen ? (
                <div
                  className="flex flex-col gap-3.5 border-border/60 border-t bg-background p-4 pt-3"
                  data-testid="sch-condition-body"
                >
                  <Field>
                    <FieldLabel htmlFor="sch-edit-condition-prompt">
                      {"触发条件"}
                    </FieldLabel>
                    <Textarea
                      data-testid="sch-edit-condition-prompt"
                      disabled={saving}
                      id="sch-edit-condition-prompt"
                      maxLength={2000}
                      onChange={(e) => set({ conditionPrompt: e.target.value })}
                      placeholder="例如：存在超期未完成任务时才发送"
                      rows={2}
                      value={form.conditionPrompt}
                    />
                  </Field>

                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="sch-edit-condition-mode">
                        {"触发模式"}
                      </FieldLabel>
                      <Select
                        disabled={saving}
                        onValueChange={(value) => {
                          if (value) {
                            set({ conditionMode: value as ConditionMode });
                          }
                        }}
                        value={form.conditionMode}
                      >
                        <SelectTrigger
                          aria-label={"触发模式"}
                          className="w-full"
                          data-testid="sch-edit-condition-mode"
                          id="sch-edit-condition-mode"
                        >
                          <SelectValue>
                            {CONDITION_MODE_OPTIONS.find(
                              (opt) => opt.value === form.conditionMode,
                            )?.label ?? "仅首次满足时触发"}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {CONDITION_MODE_OPTIONS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>

                    <Field>
                      <FieldLabel htmlFor="sch-edit-cooldown">
                        {"冷却时间"}
                      </FieldLabel>
                      <Select
                        disabled={saving}
                        onValueChange={(value) => {
                          if (value !== null) {
                            set({ cooldownMs: Number(value) });
                          }
                        }}
                        value={String(form.cooldownMs)}
                      >
                        <SelectTrigger
                          aria-label={"冷却时间"}
                          className="w-full"
                          data-testid="sch-edit-cooldown"
                          id="sch-edit-cooldown"
                        >
                          <SelectValue>
                            {formatCooldownLabel(form.cooldownMs)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {COOLDOWN_OPTIONS.map((opt) => (
                            <SelectItem
                              key={opt.value}
                              value={String(opt.value)}
                            >
                              {opt.label}
                            </SelectItem>
                          ))}
                          {!COOLDOWN_OPTIONS.some(
                            (opt) => opt.value === form.cooldownMs,
                          ) ? (
                            <SelectItem value={String(form.cooldownMs)}>
                              {formatCooldownLabel(form.cooldownMs)}
                            </SelectItem>
                          ) : null}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                </div>
              ) : null}
            </div>

            {showExecutorSelect ? (
              <Field>
                <FieldLabel htmlFor="sch-edit-agent-instance">
                  {"执行智能体"}
                </FieldLabel>
                <Select
                  disabled={saving}
                  onValueChange={(value) =>
                    set({
                      agentInstanceId:
                        !value || value === BOT_EXECUTOR_VALUE ? "" : value,
                    })
                  }
                  value={form.agentInstanceId || BOT_EXECUTOR_VALUE}
                >
                  <SelectTrigger
                    aria-label={"执行智能体"}
                    className="w-full"
                    data-testid="sch-edit-agent-instance"
                    id="sch-edit-agent-instance"
                  >
                    <SelectValue>{currentExecutorLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={BOT_EXECUTOR_VALUE}>
                      {"由对话机器人处理（默认）"}
                    </SelectItem>
                    {selectableInstances.map((inst) => (
                      <SelectItem key={inst.id} value={inst.id}>
                        {`${inst.name}（${inst.environmentName}）`}
                      </SelectItem>
                    ))}
                    {form.agentInstanceId && !selectedInstance ? (
                      <SelectItem value={form.agentInstanceId}>
                        {`子代理（${form.agentInstanceId}）`}
                      </SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {"指定子代理实例后，到点将直接把指令派发给该智能体执行。"}
                </FieldDescription>
              </Field>
            ) : null}

            {error ? (
              <p
                className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive text-sm"
                data-testid="sch-edit-error"
                role="alert"
              >
                {error}
              </p>
            ) : null}
          </FieldGroup>
        </DialogBody>
        <DialogFooter className="mt-2">
          <Button
            disabled={saving}
            onClick={() => onOpenChange(false)}
            variant="outline"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="sch-edit-save"
            feedback="save"
            onClick={submit}
            state={activeAction.state}
          >
            {"保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
