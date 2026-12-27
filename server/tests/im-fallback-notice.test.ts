import { describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  fallbackLanguageModel,
  resetModelCooldowns,
} from "../src/agents/model-fallback";
import { createTurnRunner } from "../src/turns/run-turn";

type FakeEvents = (input: RunAgentInput) => BaseEvent[];

class ScriptedAgent extends AbstractAgent {
  private readonly events: FakeEvents;
  private readonly sideEffect?: () => Promise<void>;

  constructor(
    agentId: string,
    events: FakeEvents,
    sideEffect?: () => Promise<void>,
  ) {
    super({ agentId, description: agentId });
    this.events = events;
    this.sideEffect = sideEffect;
  }

  override clone(): ScriptedAgent {
    return new ScriptedAgent(
      this.agentId ?? "bot",
      this.events,
      this.sideEffect,
    );
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      void (this.sideEffect?.() ?? Promise.resolve())
        .then(() => {
          for (const event of this.events(input)) subscriber.next(event);
          subscriber.complete();
        })
        .catch((error) => subscriber.error(error));
    });
  }
}

function buildRunner(sideEffect?: () => Promise<void>) {
  return createTurnRunner({
    conversations: {
      getOrCreateThread: async () => ({}),
      getThreadMessages: async () => ({ messages: [] }),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需覆盖被调用的两个方法
    } as any,
    runner: {
      ownsThreadLease: true,
      stop: async () => true,
      run: ({ agent }: { agent: AbstractAgent }) =>
        new Observable<BaseEvent>((subscriber) => {
          void agent
            .runAgent(
              { runId: "r-fb" },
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
    buildAgentFor: async () =>
      new ScriptedAgent(
        "bot-fb",
        (input) => [
          {
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: "m-fb",
            role: "assistant",
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "m-fb",
            delta: "回答正文",
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: "m-fb",
          } as BaseEvent,
          {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent,
        ],
        sideEffect,
      ),
  });
}

function makeFallbackTrigger() {
  const primary = {
    modelId: "prov/primary-fb",
    doGenerate: async (_options: unknown) => {
      const error = new Error("429 quota exceeded") as Error & {
        status?: number;
      };
      error.status = 429;
      throw error;
    },
    doStream: async (_options: unknown) => {
      throw new Error("unused");
    },
  };
  const backup = {
    modelId: "prov/backup-fb",
    doGenerate: async (_options: unknown) => ({ text: "ok" }),
    doStream: async (_options: unknown) => {
      throw new Error("unused");
    },
  };
  const wrapped = fallbackLanguageModel(primary, primary.modelId, {
    candidates: async () => ["prov/backup-fb"],
    build: (id) => (id === "prov/backup-fb" ? backup : null),
    firstOutputMs: 0,
    log: () => {},
  });
  return async () => {
    await wrapped.doGenerate({ prompt: [] });
  };
}

describe("R3-2.1 failover visibility on headless surfaces", () => {
  test("im surface reply ends with a fallback notice line when the model fell over", async () => {
    resetModelCooldowns();
    const runTurn = buildRunner(makeFallbackTrigger());
    const res = await runTurn({
      ownerUserId: "u-owner",
      routineId: "im:feishu",
      agentId: "bot-fb",
      threadId: "th-im-fb",
      instruction: "在吗",
      initiator: { kind: "routine", id: "im:feishu" },
      forwardedProps: {
        chisabotIm: { connectionId: "im_x", platform: "feishu" },
      },
    });
    expect(res.replyText).toContain("回答正文");
    expect(res.replyText).toContain("已改用");
    expect(res.replyText.indexOf("回答正文")).toBeLessThan(
      res.replyText.indexOf("已改用"),
    );
  });

  test("web surface reply is unchanged (transcript metadata covers it)", async () => {
    resetModelCooldowns();
    const runTurn = buildRunner(makeFallbackTrigger());
    const res = await runTurn({
      ownerUserId: "u-owner",
      routineId: "web:chat",
      agentId: "bot-fb",
      threadId: "th-web-fb",
      instruction: "在吗",
      initiator: { kind: "routine", id: "web:chat" },
    });
    expect(res.replyText).toBe("回答正文");
  });

  test("auto-triggered schedule turn gets the same failover chain and notice on IM", async () => {
    resetModelCooldowns();
    const runTurn = buildRunner(makeFallbackTrigger());
    const res = await runTurn({
      ownerUserId: "u-owner",
      routineId: "schedule:sr-auto",
      agentId: "bot-fb",
      threadId: "th-schedule-fb",
      instruction: "定时巡检",
      initiator: { kind: "routine", id: "schedule:sr-auto" },
      forwardedProps: {
        chisabotSchedule: { id: "sch-auto", runId: "sr-auto" },
        chisabotIm: { connectionId: "im_x", platform: "feishu" },
      },
    });
    expect(res.replyText).toContain("回答正文");
    expect(res.replyText).toContain("已改用");
  });

  test("no fallback, no notice on im surface", async () => {
    resetModelCooldowns();
    const runTurn = buildRunner();
    const res = await runTurn({
      ownerUserId: "u-owner",
      routineId: "im:feishu",
      agentId: "bot-fb",
      threadId: "th-im-noop",
      instruction: "在吗",
      initiator: { kind: "routine", id: "im:feishu-noop" },
      forwardedProps: {
        chisabotIm: { connectionId: "im_x", platform: "feishu" },
      },
    });
    expect(res.replyText).toBe("回答正文");
  });
});
