import { describe, expect, test } from "bun:test";
import { classifyScheduleReply } from "../../shared/schedules";
import { toolFailureMessages } from "../src/schedules/service";

describe("routine tool-failure aggregation", () => {
  test("reads the runner's structured toolStats errors, not only the legacy alias", () => {
    const failures = toolFailureMessages({
      replyText: "已完成",
      toolStats: {
        attempted: 2,
        succeeded: 1,
        failed: 1,
        incomplete: 0,
        errors: ["工具执行失败：permission denied"],
      },
    });
    expect(failures).toHaveLength(1);
    expect(
      classifyScheduleReply("已完成", { toolErrors: failures }),
    ).toBe("failed");
  });

  test("still accepts the explicit toolErrors field", () => {
    expect(toolFailureMessages({ toolErrors: ["boom"] })).toEqual(["boom"]);
  });

  test("an unfinished plan (calls with no result) counts as not done", () => {
    const failures = toolFailureMessages({
      replyText: "好的，已完成",
      toolStats: { attempted: 3, succeeded: 1, failed: 1, incomplete: 1, errors: [] },
    });
    expect(failures.some((message) => message.includes("计划没有执行完"))).toBe(
      true,
    );
    expect(classifyScheduleReply("好的，已完成", { toolErrors: failures })).toBe(
      "failed",
    );
  });

  test("a clean run produces no failure messages", () => {
    expect(
      toolFailureMessages({
        replyText: "做了",
        toolStats: { attempted: 2, succeeded: 2, failed: 0, incomplete: 0, errors: [] },
      }),
    ).toEqual([]);
  });
});
