import { describe, expect, test } from "bun:test";
import {
  formatAbsoluteTime,
  formatDateTime,
  formatMessageTime,
  relativeTime,
} from "../src/lib/relative-time";

function localIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): string {
  return new Date(year, month - 1, day, hour, minute, second).toISOString();
}

describe("formatMessageTime", () => {
  const now = new Date(2026, 11, 11, 11, 4, 30).getTime(); // 2026-12-11 11:04:30 local

  test("shows 刚刚 within 60 seconds including minor forward clock skew", () => {
    expect(formatMessageTime(localIso(2026, 12, 11, 11, 4, 30), now)).toBe(
      "刚刚",
    );
    expect(formatMessageTime(localIso(2026, 12, 11, 11, 4, 0), now)).toBe(
      "刚刚",
    );
    expect(formatMessageTime(localIso(2026, 12, 11, 11, 4, 45), now)).toBe(
      "刚刚",
    );
  });

  test("shows zero-padded HH:mm for earlier messages on the same day", () => {
    expect(formatMessageTime(localIso(2026, 12, 11, 11, 3, 29), now)).toBe(
      "11:03",
    );
    expect(formatMessageTime(localIso(2026, 12, 11, 9, 5, 0), now)).toBe(
      "09:05",
    );
  });

  test("uses local calendar day boundaries for yesterday and day before yesterday with HH:mm", () => {
    // 11.5 hours ago across midnight is still 昨天, not 今天
    expect(formatMessageTime(localIso(2026, 12, 10, 23, 30, 0), now)).toBe(
      "昨天 23:30",
    );
    // 37 hours ago (Dec 9 22:00) is 前天, while Dec 10 00:05 (~35h ago) is still 昨天
    expect(formatMessageTime(localIso(2026, 12, 10, 0, 5, 0), now)).toBe(
      "昨天 00:05",
    );
    expect(formatMessageTime(localIso(2026, 12, 9, 14, 23, 0), now)).toBe(
      "前天 14:23",
    );
  });

  test("shows M月D日 HH:mm within the same year and YYYY年M月D日 HH:mm across years", () => {
    expect(formatMessageTime(localIso(2026, 12, 8, 16, 8, 0), now)).toBe(
      "12月8日 16:08",
    );
    expect(formatMessageTime(localIso(2025, 12, 9, 8, 2, 0), now)).toBe(
      "2025年12月9日 08:02",
    );
  });

  test("returns raw input for invalid timestamps", () => {
    expect(formatMessageTime("not-a-date", now)).toBe("not-a-date");
    expect(formatAbsoluteTime("not-a-date")).toBe("");
  });
});

describe("relativeTime", () => {
  const now = new Date(2026, 11, 11, 11, 4, 30).getTime();

  test("formats past timestamps with natural Chinese units and calendar days", () => {
    expect(relativeTime(localIso(2026, 12, 11, 11, 4, 10), now)).toBe("刚刚");
    expect(relativeTime(localIso(2026, 12, 11, 10, 59, 0), now)).toBe(
      "5 分钟前",
    );
    expect(relativeTime(localIso(2026, 12, 11, 8, 0, 0), now)).toBe("3 小时前");
    expect(relativeTime(localIso(2026, 12, 10, 23, 50, 0), now)).toBe("昨天");
    expect(relativeTime(localIso(2026, 12, 9, 14, 23, 0), now)).toBe("前天");
    expect(relativeTime(localIso(2026, 12, 8, 16, 0, 0), now)).toBe("3 天前");
    expect(relativeTime(localIso(2026, 12, 1, 10, 0, 0), now)).toBe("12月1日");
    expect(relativeTime(localIso(2025, 12, 1, 10, 0, 0), now)).toBe(
      "2025/12/1",
    );
  });

  test("clamps future timestamps to 刚刚 by default and formats future when allowFuture is true", () => {
    const fiveMinLater = localIso(2026, 12, 11, 11, 9, 30);
    expect(relativeTime(fiveMinLater, now)).toBe("刚刚");
    expect(relativeTime(fiveMinLater, now, { allowFuture: true })).toBe(
      "5分钟后",
    );
  });
});

describe("formatDateTime", () => {
  test("formats valid ISO timestamps with zh-CN 24-hour clock", () => {
    const iso = localIso(2026, 12, 13, 19, 30, 45);
    const expected = new Date(Date.parse(iso)).toLocaleString("zh-CN", {
      hour12: false,
    });
    expect(formatDateTime(iso)).toBe(expected);
  });

  test("returns raw input unchanged for invalid timestamps and empty string", () => {
    expect(formatDateTime("not-a-timestamp")).toBe("not-a-timestamp");
    expect(formatDateTime("")).toBe("");
  });
});
