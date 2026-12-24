import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import {
  formatWhen,
  partsIn,
  type ScheduleKind,
  tzLabel,
} from "../../../shared/schedules";
import { ScheduleError } from "./errors";

const MAX_AHEAD_MS = 366 * 24 * 60 * 60_000;
const FLOOR_MS = 15 * 60_000;
const floorCache = new Map<string, boolean>();
/**
 * 五段 cron 在某时区、某时刻之后的下一次。最密每 15 分钟（扫 200 次看相邻间隔）。拒绝时抛 ScheduleError。
 * 自己实现而不用 routines/schedule.ts 的 nextOccurrence：上游 routines 可能被精简掉，这里只依赖 cron-parser。
 */
export function nextOccurrence(
  cron: string,
  timezone: string,
  after: Date,
): Date {
  const expr = cron.trim();
  if (expr.split(/\s+/).length !== 5)
    throw new ScheduleError(`看不懂这个时间安排（${cron}），cron 要五段。`);
  if (!knownZone(timezone)) throw new ScheduleError("时区不对。");
  const key = `${timezone}\u0000${expr}`;
  let ok = floorCache.get(key);
  if (ok === undefined) {
    ok = true;
    try {
      const it = CronExpressionParser.parse(expr, {
        tz: timezone,
        currentDate: new Date("2024-01-01T00:00:00Z"),
      });
      let prev = it.next().toDate().getTime();
      for (let i = 1; i < 200; i += 1) {
        const cur = it.next().toDate().getTime();
        if (cur - prev < FLOOR_MS) {
          ok = false;
          break;
        }
        prev = cur;
      }
    } catch {
      // 读不懂由下面的 parse 报；次数不够说明很稀疏。
    }
    if (floorCache.size > 1000) floorCache.clear();
    floorCache.set(key, ok);
  }
  if (!ok) throw new ScheduleError("定时任务最密每 15 分钟一次。");
  try {
    return CronExpressionParser.parse(expr, {
      tz: timezone,
      currentDate: after,
    })
      .next()
      .toDate();
  } catch {
    throw new ScheduleError(`看不懂这个时间安排（${cron}）。`);
  }
}

export function knownZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 某时区的「年月日 时:分」→ UTC 时刻（夏令时切换附近取第一个合法时刻）。 */
export function zonedToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz: string,
): Date {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 3; i += 1) {
    const p = partsIn(new Date(guess), tz);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += want - seen;
  }
  return new Date(guess);
}

/** 机器人 / 网页给的「什么时候」。 */
export const whenSchema = z.strictObject({
  repeat: z
    .enum([
      "once",
      "daily",
      "weekdays",
      "weekly",
      "monthly",
      "hourly",
      "every_minutes",
      "cron",
    ])
    .describe(
      "once=一次；daily=每天；weekdays=工作日（周一到周五）；weekly=每周几；monthly=每月几号；hourly=每小时；every_minutes=每隔 N 分钟；cron=五段 cron",
    ),
  at: z
    .string()
    .optional()
    .describe(
      "once：用户时区的本地时间「YYYY-MM-DD HH:MM」（如 2026-10-15 09:00）；daily/weekdays/weekly/monthly：「HH:MM」24 小时制；hourly：分钟数「MM」可省（默认整点）",
    ),
  in_minutes: z
    .number()
    .int()
    .min(1)
    .max(525_600)
    .optional()
    .describe(
      "once 的另一种写法：从现在起多少分钟后（「半小时后提醒我」= 30）。和 at 二选一",
    ),
  days: z
    .array(
      z
        .number()
        .int("星期几必须是整数。")
        .min(1, "星期几范围是 1（周一）到 7（周日）。")
        .max(7, "星期几范围是 1（周一）到 7（周日）。"),
    )
    .max(7, "最多选择 7 天。")
    .optional()
    .describe("weekly：星期几，1=周一 … 7=周日"),
  day: z
    .number()
    .int("每月日期必须是整数。")
    .min(1, "每月日期范围是 1 到 31。")
    .max(31, "每月日期范围是 1 到 31。")
    .optional()
    .describe("monthly：几号"),
  every: z
    .number()
    .int("间隔分钟数必须是整数。")
    .min(15, "定时任务最密每 15 分钟一次。")
    .max(720, "间隔最多 720 分钟（12 小时）。")
    .optional()
    .describe(
      "every_minutes：间隔分钟数，至少 15；能整除 60（15/20/30）或是整小时（60/120/180…）",
    ),
  cron: z
    .string()
    .max(100)
    .optional()
    .describe(
      "cron：五段 `分 时 日 月 星期`，按 timezone 解释，最密每 15 分钟",
    ),
});
export type WhenInput = z.infer<typeof whenSchema>;

const HHMM = /^([01]?\d|2[0-3])[:：]([0-5]\d)$/;

/** 把「什么时候」变成 { kind, cron, runAt }，并算出下一次。拒绝时抛 ScheduleError（中文）。 */
export function resolveWhen(
  when: WhenInput,
  timezone: string,
  now: Date = new Date(),
): { kind: ScheduleKind; cron: string | null; runAt: Date | null; next: Date } {
  if (!knownZone(timezone))
    throw new ScheduleError(
      `「${timezone}」不是认识的时区，写成 Asia/Shanghai 这种 IANA 名字。`,
    );
  const hm = (value: string | undefined) => {
    const m = HHMM.exec((value ?? "").trim());
    if (!m)
      throw new ScheduleError(
        "时间要写成 24 小时制「HH:MM」，例如 09:00、18:30。",
      );
    return { h: Number(m[1]), m: Number(m[2]) };
  };
  if (when.repeat === "once") {
    let runAt: Date;
    if (when.in_minutes !== undefined && when.at)
      throw new ScheduleError("一次性任务的 at 和 in_minutes 只给一个。");
    if (when.in_minutes !== undefined)
      runAt = new Date(now.getTime() + when.in_minutes * 60_000);
    else {
      const m =
        /^(\d{4})-(\d{1,2})-(\d{1,2})[ T]([01]?\d|2[0-3])[:：]([0-5]\d)$/.exec(
          (when.at ?? "").trim(),
        );
      if (!m)
        throw new ScheduleError(
          "一次性任务的 at 要写成用户时区的本地时间「YYYY-MM-DD HH:MM」，或者用 in_minutes。",
        );
      runAt = zonedToUtc(
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        timezone,
      );
      const check = partsIn(runAt, timezone);
      if (
        check.year !== Number(m[1]) ||
        check.month !== Number(m[2]) ||
        check.day !== Number(m[3]) ||
        check.hour !== Number(m[4]) ||
        check.minute !== Number(m[5])
      )
        throw new ScheduleError("这个日期或当地时间不存在。");
    }
    // 整到分钟：「2 分钟后」按四舍五入，不会只剩 1 分多。
    runAt = new Date(Math.round(runAt.getTime() / 60_000) * 60_000);
    if (runAt.getTime() <= now.getTime() - 30_000)
      throw new ScheduleError(
        `这个时间已经过去了（现在是 ${formatWhen(now, timezone, now)}，${tzLabel(timezone)}）。`,
      );
    if (runAt.getTime() - now.getTime() > MAX_AHEAD_MS)
      throw new ScheduleError("一次性任务最多排到一年以后。");
    return {
      kind: "once",
      cron: null,
      runAt,
      next: runAt.getTime() < now.getTime() ? now : runAt,
    };
  }
  let cron: string;
  switch (when.repeat) {
    case "daily": {
      const t = hm(when.at);
      cron = `${t.m} ${t.h} * * *`;
      break;
    }
    case "weekdays": {
      const t = hm(when.at);
      cron = `${t.m} ${t.h} * * 1-5`;
      break;
    }
    case "weekly": {
      const t = hm(when.at);
      const days = [...new Set(when.days ?? [])];
      if (!days.length)
        throw new ScheduleError("每周任务要给 days（1=周一 … 7=周日）。");
      cron = `${t.m} ${t.h} * * ${days
        .map((d) => d % 7)
        .sort((a, b) => a - b)
        .join(",")}`;
      break;
    }
    case "monthly": {
      const t = hm(when.at);
      if (!when.day) throw new ScheduleError("每月任务要给 day（几号）。");
      cron = `${t.m} ${t.h} ${when.day} * *`;
      break;
    }
    case "hourly": {
      const minute = when.at
        ? Number(
            /^(\d{1,2})$/.exec(when.at.trim())?.[1] ??
              HHMM.exec(when.at.trim())?.[2] ??
              NaN,
          )
        : 0;
      if (!Number.isInteger(minute) || minute < 0 || minute > 59)
        throw new ScheduleError(
          "每小时任务的 at 写分钟数（0–59），或者不写（整点）。",
        );
      cron = `${minute} * * * *`;
      break;
    }
    case "every_minutes": {
      const every = when.every ?? 0;
      if (every >= 15 && every < 60 && 60 % every === 0)
        cron = `*/${every} * * * *`;
      else if (every >= 60 && every % 60 === 0 && 24 % (every / 60) === 0)
        cron = every === 60 ? "0 * * * *" : `0 */${every / 60} * * *`;
      else
        throw new ScheduleError(
          "间隔要至少 15 分钟，并且是 15/20/30 分钟，或者 1/2/3/4/6/8/12 小时。",
        );
      break;
    }
    default: {
      cron = (when.cron ?? "").trim().replace(/\s+/g, " ");
      if (!cron) throw new ScheduleError("cron 任务要给五段 cron 表达式。");
    }
  }
  return {
    kind: "cron",
    cron,
    runAt: null,
    next: nextOccurrence(cron, timezone, now),
  };
}
