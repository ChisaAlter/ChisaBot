import { useCallback, useSyncExternalStore } from "react";
import { getLocale, type Locale, t } from "@/lib/i18n";
import {
  createVisibilityClock,
  type VisibilityClock,
} from "@/lib/visibility-clock";

const DAY_MS = 86_400_000;

const relativeFormats = new Map<Locale, Intl.RelativeTimeFormat>();
const absoluteFormats = new Map<Locale, Intl.DateTimeFormat>();

function relativeFormatFor(locale: Locale): Intl.RelativeTimeFormat {
  let format = relativeFormats.get(locale);
  if (!format) {
    format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormats.set(locale, format);
  }
  return format;
}

function absoluteFormatFor(locale: Locale): Intl.DateTimeFormat {
  let format = absoluteFormats.get(locale);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    absoluteFormats.set(locale, format);
  }
  return format;
}

function monthDayParts(
  date: Date,
  locale: Locale,
): { month: string; day: string } {
  if (locale === "zh-CN") {
    return { month: String(date.getMonth() + 1), day: String(date.getDate()) };
  }
  return {
    month: new Intl.DateTimeFormat(locale, { month: "short" }).format(date),
    day: String(date.getDate()),
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function formatClockTime(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function calendarDayDiff(from: Date, to: Date): number {
  const fromStart = Date.UTC(
    from.getFullYear(),
    from.getMonth(),
    from.getDate(),
  );
  const toStart = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((toStart - fromStart) / DAY_MS);
}

/** 完整本地绝对时间（hover title / aria-label）；非法时间返回空串。 */
export function formatAbsoluteTime(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  return absoluteFormatFor(getLocale()).format(new Date(time));
}

/** 面向设置与管理面板的 24 小时制时间戳；非法或空串保留原值。 */
export function formatDateTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const locale = getLocale();
  return new Date(parsed).toLocaleString(locale, { hour12: false });
}

/**
 * 聊天消息时间展示（按本地自然日分段，始终带具体时刻，避免「现在 / 前天」缺少可读时间）：
 * - 1 分钟内（含轻微时钟偏差）：`刚刚`
 * - 今天：`HH:mm`（如 `11:04`）
 * - 昨天：`昨天 HH:mm`
 * - 前天：`前天 HH:mm`
 * - 同年更早：`M月D日 HH:mm`
 * - 跨年：`YYYY年M月D日 HH:mm`
 */
export function formatMessageTime(
  iso: string,
  now: number = Date.now(),
): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const rawElapsed = safeNow - time;
  const date = new Date(time);
  const nowDate = new Date(safeNow);
  const dayDiff = calendarDayDiff(date, nowDate);
  const clock = formatClockTime(date);
  const locale = getLocale();
  const { month, day } = monthDayParts(date, locale);

  if (dayDiff === 0 && rawElapsed >= -60_000 && rawElapsed < 60_000) {
    return t("time.justNow", undefined, locale);
  }
  if (dayDiff === 0) return clock;
  if (dayDiff === 1) return t("time.yesterdayClock", { clock }, locale);
  if (dayDiff === 2) return t("time.dayBeforeYesterdayClock", { clock }, locale);
  if (date.getFullYear() === nowDate.getFullYear()) {
    return t("time.monthDayClock", { month, day, clock }, locale);
  }
  return t(
    "time.yearMonthDayClock",
    { year: date.getFullYear(), month, day, clock },
    locale,
  );
}

export type RelativeTimeOptions = {
  /** 是否允许输出未来相对时间（如「5秒钟后」）；默认 false，消息等过去时间下限夹取到「刚刚」。 */
  allowFuture?: boolean;
};

/** 面向会话列表与活动流的紧凑中文相对时间（按自然日分段，避免「现在」与跨天错算）。Pass `now` so UI can tick. */
export function relativeTime(
  iso: string,
  now: number = Date.now(),
  options?: RelativeTimeOptions,
): string {
  const time = Date.parse(iso);
  // An invalid date used to flow into `Math.abs(NaN)` comparisons and `format(-NaN)`, which
  // answers "NaN weeks ago" or throws depending on ICU. Return the input unchanged instead.
  if (!Number.isFinite(time)) return iso;
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const rawElapsed = safeNow - time;
  const locale = getLocale();
  if (options?.allowFuture && rawElapsed < 0) {
    const ahead = -rawElapsed;
    const format = relativeFormatFor(locale);
    if (ahead < 60_000) {
      const secs = Math.round(ahead / 1_000);
      return secs <= 0
        ? t("time.justNow", undefined, locale)
        : format.format(secs, "second");
    }
    if (ahead < 3_600_000) {
      return format.format(Math.round(ahead / 60_000), "minute");
    }
    if (ahead < DAY_MS) {
      return format.format(Math.round(ahead / 3_600_000), "hour");
    }
    if (ahead < 7 * DAY_MS) {
      return format.format(Math.round(ahead / DAY_MS), "day");
    }
    return format.format(Math.round(ahead / (7 * DAY_MS)), "week");
  }

  const elapsed = Math.max(0, rawElapsed);
  if (elapsed < 60_000) return t("time.justNow", undefined, locale);
  if (elapsed < 3_600_000) {
    return t(
      "time.minutesAgo",
      { count: Math.floor(elapsed / 60_000) },
      locale,
    );
  }

  const date = new Date(time);
  const nowDate = new Date(safeNow);
  const dayDiff = calendarDayDiff(date, nowDate);
  if (dayDiff === 0) {
    return t(
      "time.hoursAgo",
      { count: Math.floor(elapsed / 3_600_000) },
      locale,
    );
  }
  if (dayDiff === 1) return t("time.yesterday", undefined, locale);
  if (dayDiff === 2) return t("time.dayBeforeYesterday", undefined, locale);
  if (dayDiff > 2 && dayDiff < 7) {
    return t("time.daysAgo", { count: dayDiff }, locale);
  }
  const { month, day } = monthDayParts(date, locale);
  if (date.getFullYear() === nowDate.getFullYear()) {
    return t("time.monthDay", { month, day }, locale);
  }
  return t(
    "time.yearMonthDay",
    { year: date.getFullYear(), month, day },
    locale,
  );
}

/*
 * 单模块共享相对时间时钟：默认 60s 周期在整页所有频道行 / 搜索结果行之间共享唯一一个 setInterval，
 * 并在标签页隐藏（document.hidden）时暂停、恢复可见时立即 tick，不再每行各自开定时器。
 */
const DEFAULT_RELATIVE_INTERVAL_MS = 60_000;

const clocks = new Map<number, VisibilityClock>();

function normalizeInterval(intervalMs: number): number {
  return Number.isFinite(intervalMs) && intervalMs > 0
    ? Math.round(intervalMs)
    : DEFAULT_RELATIVE_INTERVAL_MS;
}

function getOrCreateClock(normalized: number): VisibilityClock {
  let clock = clocks.get(normalized);
  if (!clock) {
    // 新消息在 60s 周期中途挂载时同步推进过旧时钟，避免长期滞留或回落到「未来时间」。
    clock = createVisibilityClock({
      intervalMs: normalized,
      catchUpAfterMs: 1_000,
    });
    clocks.set(normalized, clock);
  }
  return clock;
}

function subscribeRelativeClock(
  intervalMs: number,
  listener: () => void,
): () => void {
  const normalized = normalizeInterval(intervalMs);
  const clock = getOrCreateClock(normalized);
  const unsubscribe = clock.subscribe(listener);
  return () => {
    unsubscribe();
    if (clock.status().subscribers === 0 && clocks.get(normalized) === clock) {
      clocks.delete(normalized);
    }
  };
}

function readRelativeClockNow(intervalMs: number): number {
  const normalized = normalizeInterval(intervalMs);
  return clocks.get(normalized)?.getSnapshot() ?? Date.now();
}

/** 测试用：读取共享相对时间时钟状态。 */
export function relativeClockStatus(
  intervalMs = DEFAULT_RELATIVE_INTERVAL_MS,
): { subscribers: number; running: boolean } {
  return clocks.get(intervalMs)?.status() ?? { subscribers: 0, running: false };
}

/** 测试用：清空全部共享相对时间时钟。 */
export function resetRelativeClocksForTests(): void {
  for (const clock of clocks.values()) clock.reset();
  clocks.clear();
}

/** FIX-09：共享 60s 时钟刷新相对时间（侧栏「1 小时前」不会卡死，且多行共用单定时器并在后台暂停）。 */
export function useRelativeNow(
  intervalMs = DEFAULT_RELATIVE_INTERVAL_MS,
): number {
  const subscribe = useCallback(
    (listener: () => void) => subscribeRelativeClock(intervalMs, listener),
    [intervalMs],
  );
  const getSnapshot = useCallback(
    () => readRelativeClockNow(intervalMs),
    [intervalMs],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
