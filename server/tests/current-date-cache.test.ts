import { describe, expect, test } from "bun:test";
import type { RunAgentInput } from "@ag-ui/client";
import { modelMessages } from "../src/agents/classic-runtime";
import {
  currentDateContext,
  currentTimeContext,
  USER_TIME_ZONE,
} from "../src/agents/current-date";

const at = (iso: string) => new Date(iso);

describe("PERF-01 prompt cache stable date prefix", () => {
  test("currentDateContext is day-granular and stable across minutes", () => {
    const morning = currentDateContext(
      at("2026-12-24T07:30:00+08:00"),
      USER_TIME_ZONE,
    );
    const night = currentDateContext(
      at("2026-12-24T23:59:00+08:00"),
      USER_TIME_ZONE,
    );
    expect(morning).toBe(night);
    expect(morning).toContain("2026年12月24日");
    expect(morning).toContain("星期四");
    expect(morning).toContain("Asia/Shanghai");
    expect(morning).toContain("UTC+08:00");
    expect(morning).not.toContain("07:30");
    expect(morning).not.toContain("23:59");
    expect(morning).not.toContain("T07:30");
  });

  test("currentDateContext changes across days", () => {
    const day1 = currentDateContext(
      at("2026-12-24T23:59:00+08:00"),
      USER_TIME_ZONE,
    );
    const day2 = currentDateContext(
      at("2026-12-25T00:01:00+08:00"),
      USER_TIME_ZONE,
    );
    expect(day1).not.toBe(day2);
    expect(day2).toContain("2026年12月25日");
  });

  test("currentTimeContext carries minute-level time and changes across minutes", () => {
    const t1 = currentTimeContext(
      at("2026-12-24T07:30:00+08:00"),
      USER_TIME_ZONE,
    );
    const t2 = currentTimeContext(
      at("2026-12-24T07:31:00+08:00"),
      USER_TIME_ZONE,
    );
    expect(t1).toContain("07:30");
    expect(t1).toContain("2026-12-24T07:30+08:00");
    expect(t1).not.toBe(t2);
    expect(t2).toContain("07:31");
  });

  test("modelMessages keeps the system prefix stable and puts clock time in the trailing user message", () => {
    const input: RunAgentInput = {
      threadId: "t-1",
      runId: "r-1",
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages: [
        { id: "u1", role: "user", content: "今天几号？" },
        { id: "a1", role: "assistant", content: "12 月 24 日。" },
        { id: "u2", role: "user", content: "现在几点？" },
      ],
    };
    const first = modelMessages(input, "BASE_PROMPT", undefined, {
      now: at("2026-12-24T07:30:00+08:00"),
    });
    const second = modelMessages(input, "BASE_PROMPT", undefined, {
      now: at("2026-12-24T07:31:00+08:00"),
    });
    const systemFirst = first.find((message) => message.role === "system");
    const systemSecond = second.find((message) => message.role === "system");
    expect(systemFirst?.content).toBe(systemSecond?.content);
    expect(String(systemFirst?.content)).not.toContain("07:30");
    expect(String(systemFirst?.content)).not.toContain("07:31");

    const tailFirst = first.at(-1);
    const tailSecond = second.at(-1);
    expect(tailFirst?.role).toBe("user");
    expect(tailSecond?.role).toBe("user");
    expect(String(tailFirst?.content)).toContain("07:30");
    expect(String(tailSecond?.content)).toContain("07:31");
    expect(String(tailFirst?.content)).not.toBe(String(tailSecond?.content));
  });
});
