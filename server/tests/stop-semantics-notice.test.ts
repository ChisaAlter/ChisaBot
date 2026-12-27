import { describe, expect, test } from "bun:test";
import {
  buildStopSummary,
  summarizeRunProgress,
} from "../src/agents/stop-summary";
import {
  createRunEventFinalizer,
  STOPPED_TOOL_NOTE,
} from "../src/conversations/runner";

describe("stop semantics: started work keeps running and both sides know", () => {
  test("stop summary tells the user which started calls may keep running after Stop", () => {
    const message = buildStopSummary({
      baseMessage: "用户已停止这一轮。",
      operations: [
        { toolName: "web_search", args: { query: "x" }, status: "completed" },
        {
          toolName: "device_run_shell",
          args: { command: "long-paid-job" },
          status: "dispatching",
        },
        {
          toolName: "plugin_paid_call",
          args: { tool: "generate" },
          status: "outcome_unknown",
        },
        { toolName: "send_email", args: {}, status: "waiting_approval" },
      ],
    });
    expect(message).toContain("不会随停止自动取消");
    expect(message).toContain("可能仍在后台继续");
    expect(message).toContain("不是拒绝这些调用");
    expect(message).toContain("device_run_shell");
    expect(message).toContain("plugin_paid_call");
    // 等待审批的调用并未启动，不计入「已启动仍在继续」的名单。
    expect(message).toContain("其中 2 个已启动的调用（device_run_shell");
    expect(message).not.toContain("send_email、");
  });

  test("a stop with only waiting-approval operations does not claim work is still running", () => {
    const stats = summarizeRunProgress({
      operations: [
        { toolName: "send_email", args: {}, status: "waiting_approval" },
        {
          toolName: "device_read_file",
          args: { path: "a" },
          status: "failed",
          result: { error: "stopped" },
        },
      ],
    });
    expect(stats.continuing).toBe(0);
    const message = buildStopSummary({
      baseMessage: "用户已停止这一轮。",
      operations: [
        { toolName: "send_email", args: {}, status: "waiting_approval" },
        {
          toolName: "device_read_file",
          args: { path: "a" },
          status: "failed",
          result: { error: "stopped" },
        },
      ],
    });
    expect(message).not.toContain("可能仍在后台继续");
  });

  test("synthetic tool result for a stopped run carries the note for the model", () => {
    const finalizer = createRunEventFinalizer();
    finalizer.observe({
      type: "RUN_STARTED",
      threadId: "t-1",
      runId: "r-1",
    } as never);
    finalizer.observe({
      type: "TOOL_CALL_START",
      toolCallId: "c-1",
      toolCallName: "device_run_shell",
    } as never);
    const events = finalizer.finalize({
      stopRequested: true,
      interruptionMessage: "用户已停止这一轮。",
    });
    const result = events.find((e) => e.type === "TOOL_CALL_RESULT") as
      | { content?: string }
      | undefined;
    expect(result?.content).toBeTruthy();
    const parsed = JSON.parse(result?.content ?? "{}") as {
      status?: string;
      message?: string;
      note?: string;
    };
    expect(parsed.status).toBe("stopped");
    expect(parsed.message).toBe("用户已停止这一轮。");
    expect(parsed.note).toBe(STOPPED_TOOL_NOTE);
    expect(parsed.note).toContain("不是拒绝");
    expect(parsed.note).toContain("不会随停止自动取消");
  });

  test("a non-stop interruption does not carry the stop note", () => {
    const finalizer = createRunEventFinalizer();
    finalizer.observe({
      type: "RUN_STARTED",
      threadId: "t-1",
      runId: "r-2",
    } as never);
    finalizer.observe({
      type: "TOOL_CALL_START",
      toolCallId: "c-2",
      toolCallName: "web_search",
    } as never);
    const events = finalizer.finalize({ interruptionMessage: "连接中断" });
    const result = events.find((e) => e.type === "TOOL_CALL_RESULT") as
      | { content?: string }
      | undefined;
    const parsed = JSON.parse(result?.content ?? "{}") as {
      status?: string;
      note?: string;
    };
    expect(parsed.status).toBe("interrupted");
    expect(parsed.note).toBeUndefined();
  });
});
