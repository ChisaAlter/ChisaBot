import { describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { createWorkerStepObserver } from "../src/workers/lifecycle-helpers";
import type { LiveState } from "../src/workers/types";

/**
 * R4-4.1：后台任务在限额退避里时，worker 视图必须如实显示等待原因，
 * 不再冻结在上一句步骤让状态聚合看着像卡住。
 */

function quotaWaitEvent(value: Record<string, unknown>): BaseEvent {
  return {
    type: EventType.CUSTOM,
    name: "chisabot.quota-wait",
    value,
  } as BaseEvent;
}

function makeState(): LiveState {
  return { claimed: true, step: "调用工具 web_search", initialStep: "开工" } as LiveState;
}

describe("worker step observer quota-wait (R4-4.1)", () => {
  test("begin with quota reason writes cooldown-aware waiting step and persists", () => {
    const state = makeState();
    const persisted: string[] = [];
    const observe = createWorkerStepObserver("w-1", state, (id) =>
      persisted.push(id),
    );
    observe(
      quotaWaitEvent({
        phase: "begin",
        model: "clinepass/free/x",
        reason: "quota",
        cooldownSeconds: 600,
      }),
    );
    expect(state.step).toBe("等待模型限额恢复（约 10 分钟）");
    expect(persisted).toEqual(["w-1"]);
  });

  test("begin with short cooldown uses seconds; unavailable reason reads as service recovery", () => {
    const state = makeState();
    const observe = createWorkerStepObserver("w-1", state, () => {});
    observe(
      quotaWaitEvent({
        phase: "begin",
        model: "m",
        reason: "quota",
        cooldownSeconds: 45,
      }),
    );
    expect(state.step).toBe("等待模型限额恢复（约 45 秒）");
    observe(
      quotaWaitEvent({
        phase: "begin",
        model: "m",
        reason: "unavailable",
        cooldownSeconds: null,
      }),
    );
    expect(state.step).toBe("等待模型服务恢复");
  });

  test("candidate-skip also marks the wait; end closes back to a neutral step", () => {
    const state = makeState();
    const observe = createWorkerStepObserver("w-1", state, () => {});
    observe(
      quotaWaitEvent({
        phase: "candidate-skip",
        model: "m",
        candidate: "c",
        reason: "quota",
      }),
    );
    expect(state.step).toBe("等待模型限额恢复");
    observe(quotaWaitEvent({ phase: "end", model: "m", outcome: "switched" }));
    expect(state.step).toBe("正在想怎么做");
  });
});
