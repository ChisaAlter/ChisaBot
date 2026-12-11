import {
  type ConditionMode,
  isValidTimeZone,
  normalizeConditionMode,
  normalizeCooldownMs,
  partsIn,
  SCHEDULE_DEFAULT_TZ,
  type ScheduleView,
  tzLabel,
} from "../../../shared/schedules";

/** 设置 → 定时任务里的统一新建/编辑表单，支持后端 whenSchema 的全部 8 种重复模式。 */
export type EditRepeat =
  | "once"
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "hourly"
  | "every_minutes"
  | "cron";

export type ScheduleWhenInput =
  | { repeat: "once"; at: string }
  | { repeat: "daily" | "weekdays"; at: string }
  | { repeat: "weekly"; at: string; days: number[] }
  | { repeat: "monthly"; at: string; day: number }
  | { repeat: "hourly"; at: string }
  | { repeat: "every_minutes"; every: number }
  | { repeat: "cron"; cron: string };

export const WEEKDAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" },
] as const;

export const EVERY_MINUTES_OPTIONS = [
  { value: 15, label: "每 15 分钟" },
  { value: 20, label: "每 20 分钟" },
  { value: 30, label: "每 30 分钟" },
  { value: 60, label: "每 1 小时" },
  { value: 120, label: "每 2 小时" },
  { value: 180, label: "每 3 小时" },
  { value: 240, label: "每 4 小时" },
  { value: 360, label: "每 6 小时" },
  { value: 480, label: "每 8 小时" },
  { value: 720, label: "每 12 小时" },
] as const;

export type SchedulePresetInitial =
  | { repeat: "once"; offsetDays: number; time: string }
  | { repeat: "daily" | "weekdays"; time: string }
  | { repeat: "weekly"; days: number[]; time: string }
  | { repeat: "monthly"; day: number; time: string }
  | { repeat: "hourly"; minute: string }
  | { repeat: "every_minutes"; every: number };

export const CONDITION_MODE_OPTIONS = [
  { value: "becomes_met" as const, label: "仅首次满足时触发" },
  { value: "each_time_met" as const, label: "每次满足都触发" },
] as const;

export const COOLDOWN_OPTIONS = [
  { value: 0, label: "不冷却" },
  { value: 30 * 60_000, label: "30 分钟" },
  { value: 60 * 60_000, label: "1 小时" },
  { value: 6 * 60 * 60_000, label: "6 小时" },
  { value: 24 * 60 * 60_000, label: "24 小时" },
] as const;

export function detectLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {
    // 浏览器环境不支持时区探测时回退默认时区。
  }
  return SCHEDULE_DEFAULT_TZ;
}

export type ScheduleEditForm = {
  title: string;
  instruction: string;
  /** 新建模式下选中的机器人 ID；编辑模式为空串。 */
  agentId: string;
  repeat: EditRepeat;
  /**
   * once：「YYYY-MM-DDTHH:MM」（datetime-local 格式）
   * daily / weekdays / weekly / monthly：「HH:MM」
   * hourly：分钟数「00」–「59」
   */
  at: string;
  /** weekly：星期几，1=周一 … 7=周日（升序去重）。 */
  days: number[];
  /** monthly：每月几号（1–31）。 */
  day: number;
  /** every_minutes：间隔分钟数（15/20/30/60/120/180/240/360/480/720）。 */
  every: number;
  cron: string;
  /** IANA 时区（如 Asia/Shanghai、America/New_York）。 */
  timezone: string;
  /** 可选：触发条件描述；空串表示无条件触发。 */
  conditionPrompt: string;
  /** 条件触发模式。 */
  conditionMode: ConditionMode;
  /** 条件触发冷却时长（毫秒）。 */
  cooldownMs: number;
  /** 绑定的智能体实例 ID；空串代表交由原对话机器人执行。 */
  agentInstanceId: string;
};

export type ScheduleEditPatch = {
  title?: string;
  instruction?: string;
  timezone?: string;
  conditionPrompt?: string | null;
  conditionMode?: ConditionMode;
  cooldownMs?: number;
  agentInstanceId?: string | null;
  when?: ScheduleWhenInput;
};

export type ScheduleCreatePayload = {
  agentId: string;
  title: string;
  instruction: string;
  agentInstanceId?: string | null;
  when: ScheduleWhenInput;
  timezone: string;
  conditionPrompt?: string | null;
  conditionMode?: ConditionMode;
  cooldownMs?: number;
};

const pad = (n: number) => String(n).padStart(2, "0");

const VALID_EVERY_MINUTES = new Set<number>(
  EVERY_MINUTES_OPTIONS.map((o) => o.value),
);

function normalizeDays(days: readonly number[]): number[] {
  return [...new Set(days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort(
    (a, b) => a - b,
  );
}

function sameDays(a: readonly number[], b: readonly number[]): boolean {
  const na = normalizeDays(a);
  const nb = normalizeDays(b);
  return na.length === nb.length && na.every((v, i) => v === nb[i]);
}

function extractHm(form: ScheduleEditForm): string {
  if (form.repeat === "once" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(form.at)) {
    return form.at.slice(11, 16);
  }
  if (/^\d{2}:\d{2}$/.test(form.at)) return form.at;
  return "09:00";
}

function localDateTimeIn(
  base: Date,
  offsetDays: number,
  time: string,
  timeZone: string,
): string {
  const shifted = new Date(base.getTime() + offsetDays * 86_400_000);
  const p = partsIn(shifted, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${time}`;
}

/** 「00:40 北京时间」里的那个时区名。 */
export function scheduleZone(s: Pick<ScheduleView, "timezone">): string {
  return tzLabel(s.timezone);
}

/** 表单脏检查：对 days 数组按值比较，避免勾选再取消后误报未保存。 */
export function scheduleFormDirty(
  original: ScheduleEditForm,
  current: ScheduleEditForm,
): boolean {
  return (
    original.title !== current.title ||
    original.instruction !== current.instruction ||
    original.agentId !== current.agentId ||
    original.repeat !== current.repeat ||
    original.at !== current.at ||
    !sameDays(original.days, current.days) ||
    original.day !== current.day ||
    original.every !== current.every ||
    original.cron !== current.cron ||
    original.timezone !== current.timezone ||
    original.conditionPrompt !== current.conditionPrompt ||
    original.conditionMode !== current.conditionMode ||
    original.cooldownMs !== current.cooldownMs ||
    original.agentInstanceId !== current.agentInstanceId
  );
}

/** 新建模式的初始表单；支持从空状态预设直接带入重复方式与时间。 */
export function defaultCreateForm(options?: {
  agentId?: string;
  preset?: SchedulePresetInitial;
  now?: Date;
  timeZone?: string;
}): ScheduleEditForm {
  const rawTz = options?.timeZone?.trim();
  const tz =
    rawTz !== undefined
      ? isValidTimeZone(rawTz)
        ? rawTz
        : SCHEDULE_DEFAULT_TZ
      : detectLocalTimeZone();
  const now = options?.now ?? new Date();
  const base: ScheduleEditForm = {
    title: "",
    instruction: "",
    agentId: options?.agentId ?? "",
    repeat: "daily",
    at: "09:00",
    days: [1, 5],
    day: 1,
    every: 30,
    cron: "0 9 * * *",
    timezone: tz,
    conditionPrompt: "",
    conditionMode: "becomes_met",
    cooldownMs: 0,
    agentInstanceId: "",
  };
  const preset = options?.preset;
  if (!preset) return base;
  switch (preset.repeat) {
    case "once":
      return {
        ...base,
        repeat: "once",
        at: localDateTimeIn(now, preset.offsetDays, preset.time, tz),
      };
    case "daily":
    case "weekdays":
      return { ...base, repeat: preset.repeat, at: preset.time };
    case "weekly":
      return {
        ...base,
        repeat: "weekly",
        days: normalizeDays(preset.days),
        at: preset.time,
      };
    case "monthly":
      return {
        ...base,
        repeat: "monthly",
        day: preset.day,
        at: preset.time,
      };
    case "hourly":
      return { ...base, repeat: "hourly", at: preset.minute };
    case "every_minutes":
      return { ...base, repeat: "every_minutes", every: preset.every };
  }
}

/** 从已有任务填出表单：识别全部 8 种后端模式，仅无法结构化表达时回退到 cron。 */
export function editFormOf(
  s: Pick<
    ScheduleView,
    "title" | "instruction" | "kind" | "cron" | "runAt" | "timezone"
  > & {
    agentInstanceId?: string | null;
    conditionPrompt?: string | null;
    conditionMode?: ConditionMode;
    cooldownMs?: number;
  },
): ScheduleEditForm {
  const timezone =
    s.timezone && isValidTimeZone(s.timezone)
      ? s.timezone
      : SCHEDULE_DEFAULT_TZ;
  const base = {
    title: s.title,
    instruction: s.instruction,
    agentId: "",
    days: [1, 5],
    day: 1,
    every: 30,
    cron: s.cron ?? "",
    timezone,
    conditionPrompt: s.conditionPrompt ?? "",
    conditionMode: normalizeConditionMode(s.conditionMode),
    cooldownMs: normalizeCooldownMs(s.cooldownMs),
    agentInstanceId: s.agentInstanceId ?? "",
  };
  if (s.kind === "once" && s.runAt) {
    const p = partsIn(new Date(s.runAt), s.timezone);
    return {
      ...base,
      repeat: "once",
      at: `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`,
    };
  }
  const expr = (s.cron ?? "").trim().replace(/\s+/g, " ");

  const minStep = /^\*\/(\d{1,3}) \* \* \* \*$/.exec(expr);
  if (minStep) {
    const n = Number(minStep[1]);
    if (VALID_EVERY_MINUTES.has(n)) {
      return { ...base, repeat: "every_minutes", at: "09:00", every: n };
    }
  }

  const hourStep = /^0 \*\/(\d{1,2}) \* \* \*$/.exec(expr);
  if (hourStep) {
    const mins = Number(hourStep[1]) * 60;
    if (VALID_EVERY_MINUTES.has(mins)) {
      return { ...base, repeat: "every_minutes", at: "09:00", every: mins };
    }
  }

  const hourlyMatch = /^(\d{1,2}) \* \* \* \*$/.exec(expr);
  if (hourlyMatch) {
    const minute = Number(hourlyMatch[1]);
    if (minute >= 0 && minute <= 59) {
      return { ...base, repeat: "hourly", at: pad(minute) };
    }
  }

  const hmBase = /^(\d{1,2}) (\d{1,2}) (\S+) (\S+) (\S+)$/.exec(expr);
  if (hmBase) {
    const minute = Number(hmBase[1]);
    const hour = Number(hmBase[2]);
    const dom = hmBase[3] ?? "";
    const mon = hmBase[4] ?? "";
    const dow = hmBase[5] ?? "";
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const at = `${pad(hour)}:${pad(minute)}`;
      if (dom === "*" && mon === "*") {
        if (dow === "*") return { ...base, repeat: "daily", at };
        if (dow === "1-5") return { ...base, repeat: "weekdays", at };
        if (/^[0-7](?:,[0-7])*$/.test(dow)) {
          const days = normalizeDays(
            dow.split(",").map((d) => {
              const num = Number(d);
              return num === 0 ? 7 : num;
            }),
          );
          if (days.length > 0) {
            return { ...base, repeat: "weekly", at, days };
          }
        }
      }
      if (mon === "*" && dow === "*" && /^\d{1,2}$/.test(dom)) {
        const day = Number(dom);
        if (day >= 1 && day <= 31) {
          return { ...base, repeat: "monthly", at, day };
        }
      }
    }
  }

  return { ...base, repeat: "cron", at: "09:00" };
}

/** 把表单里的重复设置转为后端 whenSchema 载荷；未填完整时返回中文错误。 */
export function whenOf(
  form: ScheduleEditForm,
): { when: ScheduleWhenInput } | { error: string } {
  switch (form.repeat) {
    case "once": {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(form.at)) {
        return { error: "请选择日期和时间" };
      }
      return { when: { repeat: "once", at: form.at.replace("T", " ") } };
    }
    case "daily":
    case "weekdays": {
      if (!/^\d{2}:\d{2}$/.test(form.at)) return { error: "请选择时间" };
      return { when: { repeat: form.repeat, at: form.at } };
    }
    case "weekly": {
      const days = normalizeDays(form.days);
      if (!days.length) return { error: "请至少选择一天" };
      if (!/^\d{2}:\d{2}$/.test(form.at)) return { error: "请选择时间" };
      return { when: { repeat: "weekly", at: form.at, days } };
    }
    case "monthly": {
      if (!Number.isInteger(form.day) || form.day < 1 || form.day > 31) {
        return { error: "请选择 1 到 31 日" };
      }
      if (!/^\d{2}:\d{2}$/.test(form.at)) return { error: "请选择时间" };
      return { when: { repeat: "monthly", at: form.at, day: form.day } };
    }
    case "hourly": {
      const trimmed = form.at.trim();
      const minute = trimmed === "" ? 0 : Number(trimmed);
      if (!/^\d{1,2}$/.test(trimmed || "0") || minute < 0 || minute > 59) {
        return { error: "请填写 0 到 59 之间的分钟数" };
      }
      return { when: { repeat: "hourly", at: pad(minute) } };
    }
    case "every_minutes": {
      if (!Number.isInteger(form.every) || form.every < 15) {
        return { error: "间隔至少 15 分钟" };
      }
      return { when: { repeat: "every_minutes", every: form.every } };
    }
    case "cron": {
      const cron = form.cron.trim();
      if (!cron) return { error: "请填写 cron 表达式" };
      return { when: { repeat: "cron", cron } };
    }
  }
}

export function scheduleTimeChanged(
  original: ScheduleEditForm,
  form: ScheduleEditForm,
): boolean {
  if (form.timezone !== original.timezone) return true;
  if (form.repeat !== original.repeat) return true;
  switch (form.repeat) {
    case "cron":
      return form.cron.trim() !== original.cron.trim();
    case "weekly":
      return form.at !== original.at || !sameDays(form.days, original.days);
    case "monthly":
      return form.at !== original.at || form.day !== original.day;
    case "every_minutes":
      return form.every !== original.every;
    default:
      return form.at !== original.at;
  }
}

/** 新建表单 → POST /api/schedules 载荷。 */
export function createPayloadOf(
  form: ScheduleEditForm,
  timezone?: string,
): { payload: ScheduleCreatePayload } | { error: string } {
  const title = form.title.trim();
  const instruction = form.instruction.trim();
  const agentId = form.agentId.trim();
  if (!title) return { error: "名字不能为空" };
  if (!agentId) return { error: "请选择机器人" };
  if (!instruction) return { error: "到点时做什么不能为空" };
  const whenResult = whenOf(form);
  if ("error" in whenResult) return whenResult;
  const rawTz = (timezone ?? form.timezone).trim();
  const resolvedTz = isValidTimeZone(rawTz) ? rawTz : SCHEDULE_DEFAULT_TZ;
  const conditionPrompt = form.conditionPrompt.trim();
  return {
    payload: {
      agentId,
      title,
      instruction,
      when: whenResult.when,
      timezone: resolvedTz,
      ...(form.agentInstanceId
        ? { agentInstanceId: form.agentInstanceId }
        : {}),
      ...(conditionPrompt
        ? {
            conditionPrompt,
            conditionMode: normalizeConditionMode(form.conditionMode),
            cooldownMs: normalizeCooldownMs(form.cooldownMs),
          }
        : {}),
    },
  };
}

/** 表单 → PATCH 体：只带改了的字段；时间没动就不发 when（不重算下次运行）。空名字 / 空内容 / 空时间返回错误。 */
export function editPatchOf(
  original: ScheduleEditForm,
  form: ScheduleEditForm,
): { patch: ScheduleEditPatch } | { error: string } {
  const title = form.title.trim();
  const instruction = form.instruction.trim();
  if (!title) return { error: "名字不能为空" };
  if (!instruction) return { error: "到点时做什么不能为空" };
  const patch: ScheduleEditPatch = {};
  if (title !== original.title.trim()) patch.title = title;
  if (instruction !== original.instruction.trim())
    patch.instruction = instruction;
  if (form.agentInstanceId !== original.agentInstanceId) {
    patch.agentInstanceId = form.agentInstanceId || null;
  }
  if (form.timezone !== original.timezone) {
    patch.timezone = form.timezone;
  }
  const conditionPrompt = form.conditionPrompt.trim();
  const originalConditionPrompt = original.conditionPrompt.trim();
  if (conditionPrompt !== originalConditionPrompt) {
    patch.conditionPrompt = conditionPrompt || null;
  }
  if (form.conditionMode !== original.conditionMode) {
    patch.conditionMode = normalizeConditionMode(form.conditionMode);
  }
  if (form.cooldownMs !== original.cooldownMs) {
    patch.cooldownMs = normalizeCooldownMs(form.cooldownMs);
  }
  if (scheduleTimeChanged(original, form)) {
    const whenResult = whenOf(form);
    if ("error" in whenResult) return whenResult;
    patch.when = whenResult.when;
  }
  return { patch };
}

/** 换重复方式时把时间换成对应的格式，尽量保留用户的时分选择。 */
export function switchRepeat(
  form: ScheduleEditForm,
  repeat: EditRepeat,
  now: Date = new Date(),
  timeZone?: string,
): ScheduleEditForm {
  if (form.repeat === repeat) return form;
  const tz = timeZone ?? SCHEDULE_DEFAULT_TZ;
  const hm = extractHm(form);
  switch (repeat) {
    case "once": {
      const p = partsIn(now, tz);
      const time =
        form.repeat === "daily" ||
        form.repeat === "weekdays" ||
        form.repeat === "weekly" ||
        form.repeat === "monthly"
          ? hm
          : `${pad(p.hour)}:${pad(p.minute)}`;
      return {
        ...form,
        repeat,
        at: `${p.year}-${pad(p.month)}-${pad(p.day)}T${time}`,
      };
    }
    case "daily":
    case "weekdays":
      return { ...form, repeat, at: hm };
    case "weekly":
      return {
        ...form,
        repeat,
        at: hm,
        days: form.days.length > 0 ? normalizeDays(form.days) : [1, 5],
      };
    case "monthly":
      return {
        ...form,
        repeat,
        at: hm,
        day: form.day >= 1 && form.day <= 31 ? form.day : 1,
      };
    case "hourly": {
      const minute = /^\d{2}:(\d{2})$/.exec(hm)?.[1] ?? "00";
      return { ...form, repeat, at: minute };
    }
    case "every_minutes":
      return {
        ...form,
        repeat,
        every: VALID_EVERY_MINUTES.has(form.every) ? form.every : 30,
      };
    case "cron":
      return { ...form, repeat };
  }
}
