import { describe, expect, test } from "bun:test";
import {
  QUEUE_WAIT_CAUSES,
  queueWaitCause,
} from "../../shared/interaction-protocol";

/**
 * D8（OpenBot #40209）：跨端统一 queueWaitCause。
 * 同一组 (status, holdReason, deliveryMode) 事实在任何端都必须得出同一个原因键——
 * 测试锁住每个枚举成员与优先级的判定表，防止各端再长出私有的组合判断。
 */

describe("queueWaitCause unified mapping (D8)", () => {
  test("every hold reason maps to its own held cause key", () => {
    expect(
      queueWaitCause({ status: "held", holdReason: "user_stop" }),
    ).toBe("held_user_stop");
    expect(
      queueWaitCause({ status: "held", holdReason: "run_error" }),
    ).toBe("held_run_error");
    expect(
      queueWaitCause({ status: "held", holdReason: "server_restart" }),
    ).toBe("held_server_restart");
    expect(
      queueWaitCause({ status: "held", holdReason: "demote_aborted" }),
    ).toBe("held_demote_aborted");
  });

  test("held without a known reason still produces a cause, never nothing", () => {
    expect(queueWaitCause({ status: "held", holdReason: null })).toBe(
      "held_unknown",
    );
    expect(queueWaitCause({ status: "held" })).toBe("held_unknown");
    expect(
      queueWaitCause({ status: "held", holdReason: "some_future_reason" }),
    ).toBe("held_unknown");
  });

  test("paused is its own cause regardless of holdReason", () => {
    expect(queueWaitCause({ status: "paused" })).toBe("paused");
    expect(
      queueWaitCause({ status: "paused", holdReason: "user_stop" }),
    ).toBe("paused");
  });

  test("queued splits explicit-queue waits from dispatch waits", () => {
    expect(
      queueWaitCause({ status: "queued", deliveryMode: "queue" }),
    ).toBe("queued_waiting_turn");
    expect(
      queueWaitCause({ status: "queued", deliveryMode: "steer" }),
    ).toBe("queued_waiting_dispatch");
    expect(
      queueWaitCause({ status: "queued", deliveryMode: "smart" }),
    ).toBe("queued_waiting_dispatch");
    expect(queueWaitCause({ status: "queued" })).toBe("queued_waiting_dispatch");
  });

  test("non-waiting statuses produce no cause", () => {
    for (const status of ["sent", "answered", "withdrawn", "failed", "stopped"])
      expect(queueWaitCause({ status })).toBeNull();
  });

  test("every returned cause is a member of the exported enum", () => {
    const samples = [
      { status: "held", holdReason: "user_stop" },
      { status: "held", holdReason: "run_error" },
      { status: "held", holdReason: "server_restart" },
      { status: "held", holdReason: "demote_aborted" },
      { status: "held" },
      { status: "paused" },
      { status: "queued", deliveryMode: "queue" },
      { status: "queued" },
    ];
    for (const sample of samples) {
      const cause = queueWaitCause(sample);
      expect(cause).not.toBeNull();
      if (cause !== null) expect(QUEUE_WAIT_CAUSES).toContain(cause);
    }
  });
});
