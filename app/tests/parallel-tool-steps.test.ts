import { describe, expect, test } from "bun:test";
import {
  summarizeWork,
  type WorkCall,
  workStepLines,
  workTimeline,
} from "@/lib/chat/work-steps";

/**
 * 对照 OpenBot #36462（并行工具调用按 callId 各占一行）：
 * 同时发出的多个相同调用（都在跑）各自留一行，不再按文本去重成一行；
 * 串行重复的相同步骤（上一个已经结束）仍按原有降噪规则连续去重。
 */
const call = (overrides: Partial<WorkCall> & { id: string }): WorkCall => ({
  name: "web_search",
  arguments: JSON.stringify({ query: "长会话 虚拟化" }),
  done: false,
  ...overrides,
});

describe("parallel tool calls keep one line per callId", () => {
  test("two running identical calls each keep a line (workStepLines)", () => {
    const calls = [
      call({ id: "call-a", done: false }),
      call({ id: "call-b", done: false }),
    ];
    const lines = workStepLines(calls, true);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(lines[1]);
    // 摘要行同时报出并行路数（「正在搜索 2 项」）。
    expect(summarizeWork(calls)?.current).toContain("2");
  });

  test("three running identical calls keep three lines (workTimeline)", () => {
    const calls = [
      call({ id: "call-a", done: false }),
      call({ id: "call-b", done: false }),
      call({ id: "call-c", done: false }),
    ];
    const lines = workTimeline(calls, [], true);
    const steps = lines.filter((line) => line.kind === "step");
    expect(steps).toHaveLength(3);
    expect(steps.map((line) => line.call?.id)).toEqual([
      "call-a",
      "call-b",
      "call-c",
    ]);
  });

  test("serial repeated identical calls still collapse to one line", () => {
    const calls = [
      call({
        id: "call-a",
        done: true,
        arguments: JSON.stringify({ query: "同一查询" }),
      }),
      call({
        id: "call-b",
        done: true,
        arguments: JSON.stringify({ query: "同一查询" }),
      }),
    ];
    expect(workStepLines(calls, false)).toHaveLength(1);
    const steps = workTimeline(calls, [], false).filter(
      (line) => line.kind === "step",
    );
    expect(steps).toHaveLength(1);
  });

});
