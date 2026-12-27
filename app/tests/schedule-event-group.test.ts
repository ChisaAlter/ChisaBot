import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import {
  collapseScheduleRuns,
  firedGroupParts,
  resetScheduleFiredState,
  scheduleGroupOf,
} from "@/lib/schedule-fired";
import { SCHEDULE_MARKER } from "../../shared/schedules";

/**
 * 对照 DS-Bot #4486（EventGroup 批量摘要——长会话降噪）：
 * 相邻的定时任务触发行（同任务或不同任务）折成一个组摘要行，展开逐条列出；
 * 中间夹着别的消息时不折叠。
 */
const fired = (scheduleId: string, runId: string, title: string): Message => ({
  id: `m-${scheduleId}-${runId}`,
  role: "user",
  content: `${SCHEDULE_MARKER}${scheduleId}:${runId}⟧\n定时任务「${title}」到点了（今天 07:00）。\n说明：看看今天安排`,
});

const plain = (id: string, text: string): Message => ({
  id,
  role: "user",
  content: text,
});

afterEach(() => {
  resetScheduleFiredState();
});

describe("schedule-fired EventGroup batch summary", () => {
  test("same-task consecutive firings collapse into one lead row", () => {
    const out = collapseScheduleRuns([
      fired("s-1", "r-1", "晨间简报"),
      fired("s-1", "r-2", "晨间简报"),
      fired("s-1", "r-3", "晨间简报"),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe("m-s-1-r-1");
    expect(scheduleGroupOf("m-s-1-r-1")?.length).toBe(3);
  });

  test("different-task consecutive firings collapse into one group too", () => {
    const out = collapseScheduleRuns([
      fired("s-1", "r-1", "晨间简报"),
      fired("s-2", "r-2", "账单提醒"),
      fired("s-3", "r-3", "天气播报"),
    ]);
    expect(out).toHaveLength(1);
    const group = scheduleGroupOf("m-s-1-r-1");
    expect(group?.length).toBe(3);
    expect(group?.map((m) => m.id)).toEqual([
      "m-s-1-r-1",
      "m-s-2-r-2",
      "m-s-3-r-3",
    ]);
  });

  test("a plain message between firings splits the group", () => {
    const out = collapseScheduleRuns([
      fired("s-1", "r-1", "晨间简报"),
      plain("u-1", "先别说了"),
      fired("s-2", "r-2", "账单提醒"),
    ]);
    expect(out).toHaveLength(3);
    expect(scheduleGroupOf("m-s-1-r-1")).toBeUndefined();
    expect(scheduleGroupOf("m-s-2-r-2")).toBeUndefined();
  });

  test("single firing is returned untouched", () => {
    const input = [fired("s-1", "r-1", "晨间简报"), plain("u-1", "你好")];
    const out = collapseScheduleRuns(input);
    expect(out).toBe(input);
  });

  test("group summary names the task for same-task runs and counts tasks for mixed runs", () => {
    const same = firedGroupParts("晨间简报", 3, ["2026-12-27T00:00:00Z"], 1);
    expect(same.name).toBe("「晨间简报」");
    expect(same.tail).toContain("到点 3 次");

    const mixed = firedGroupParts("晨间简报", 3, ["2026-12-27T00:00:00Z"], 3);
    expect(mixed.name).toBe("");
    expect(mixed.tail).toContain("3 个定时任务到点");
  });
});
