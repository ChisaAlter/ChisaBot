import { describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createTurnRunner } from "../src/turns/run-turn";

/**
 * N1.3（OpenBot #41133/#41122）：「被吵醒但没新事」允许沉默。
 * 例程 / 唤醒回合里模型查看后一字未说 = 正常降噪（silent），不再以
 * 「The turn finished without saying anything」记失败；手动触发的例程与有工具失败的回合除外。
 */

class ScriptedAgent extends AbstractAgent {
  private readonly events: (input: RunAgentInput) => BaseEvent[];

  constructor(agentId: string, events: (input: RunAgentInput) => BaseEvent[]) {
    super({ agentId, description: agentId });
    this.events = events;
  }

  override clone(): ScriptedAgent {
    return new ScriptedAgent(this.agentId ?? "bot", this.events);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      try {
        for (const event of this.events(input)) subscriber.next(event);
        subscriber.complete();
      } catch (error) {
        subscriber.error(error);
      }
    });
  }
}

function silentEvents(input: RunAgentInput): BaseEvent[] {
  // 模型什么都没说：RUN_STARTED 直接到 RUN_FINISHED，零文本事件。
  return [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    } as BaseEvent,
    {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    } as BaseEvent,
  ];
}

function buildRunner(events: (input: RunAgentInput) => BaseEvent[]) {
  return createTurnRunner({
    conversations: {
      getOrCreateThread: async () => ({}),
      getThreadMessages: async () => ({ messages: [] }),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需覆盖被调用的方法
    } as any,
    runner: {
      ownsThreadLease: true,
      stop: async () => true,
      run: ({ agent }: { agent: AbstractAgent }) =>
        new Observable<BaseEvent>((subscriber) => {
          void agent
            .runAgent(
              { runId: "r-silent" },
              {
                onEvent: ({ event }: { event: BaseEvent }) =>
                  subscriber.next(event),
              },
            )
            .then(
              () => subscriber.complete(),
              (err: unknown) => subscriber.error(err),
            );
        }),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身
    } as any,
    buildAgentFor: async () => new ScriptedAgent("bot-silent", events),
  });
}

function turnInput(trigger: "wake_up" | "schedule", manual = false) {
  return {
    ownerUserId: "user-1",
    routineId:
      trigger === "wake_up" ? "follow-up:key-1" : "schedule:sched-1",
    agentId: "bot-silent",
    threadId: "thread-1",
    instruction: "check the thing",
    initiator: {
      kind: "routine" as const,
      id: trigger === "wake_up" ? "follow-up:key-1" : "schedule:sched-1",
    },
    ...(trigger === "schedule"
      ? { forwardedProps: { chisabotSchedule: { manual } } }
      : { forwardedProps: { chisabotWakeUp: { key: "key-1" } } }),
  };
}

describe("wake/schedule empty reply may stay silent (N1.3)", () => {
  test("wake_up turn with zero text resolves silent instead of throwing", async () => {
    const run = buildRunner(silentEvents);
    const result = await run(turnInput("wake_up"));
    expect(result.silent).toBe(true);
    expect(result.silentReason).toBe("wakeup_no_update");
    expect(result.replyText).toBe("");
  });

  test("schedule turn with zero text resolves silent with schedule reason", async () => {
    const run = buildRunner(silentEvents);
    const result = await run(turnInput("schedule"));
    expect(result.silent).toBe(true);
    expect(result.silentReason).toBe("schedule_no_update");
  });

  test("manually fired schedule still fails on empty reply (a person is waiting)", async () => {
    const run = buildRunner(silentEvents);
    await expect(run(turnInput("schedule", true))).rejects.toThrow(
      /without saying anything/,
    );
  });

  test("tool failure during the turn keeps empty reply a failure", async () => {
    const failingToolEvents = (input: RunAgentInput): BaseEvent[] => [
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-1",
        toolCallName: "web_search",
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: "tc-1",
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "tc-1",
        messageId: "tc-result-1",
        content: "Error: search failed",
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent,
    ];
    const run = buildRunner(failingToolEvents);
    await expect(run(turnInput("wake_up"))).rejects.toThrow(
      /without saying anything/,
    );
  });
});
