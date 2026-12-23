import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { firstValueFrom, Observable, toArray } from "rxjs";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { PostgresAgentRunner } from "../src/local-conversations/agent-runner";

const OWNER_ID = "user-segment-cut-test";
const BOT_ID = "bot-segment-cut-test";

type SegmentAgentHandle = {
  agent: AbstractAgent;
  started: Promise<void>;
  invocation: () => number;
  waitForInvocation: (count: number) => Promise<void>;
  abortCount: () => number;
};

function makeSegmentAgent(): SegmentAgentHandle {
  let invocation = 0;
  let aborted = 0;
  let resolveStarted = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const waiters = new Map<number, () => void>();
  const notifyInvocation = () => {
    for (const [count, resolve] of [...waiters]) {
      if (invocation >= count) {
        waiters.delete(count);
        resolve();
      }
    }
  };
  let active:
    | {
        msgId: string;
        subscriber: {
          next: (event: BaseEvent) => void;
          complete: () => void;
        };
        closed: boolean;
        input: RunAgentInput;
      }
    | undefined;

  class SegmentAgent extends AbstractAgent {
    constructor() {
      super({ agentId: BOT_ID });
    }

    override abortRun() {
      aborted += 1;
      const current = active;
      if (!current || current.closed) return;
      current.closed = true;
      current.subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: current.msgId,
      } as BaseEvent);
      current.subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: current.input.threadId,
        runId: current.input.runId,
      } as BaseEvent);
      current.subscriber.complete();
    }

    override run(input: RunAgentInput): Observable<BaseEvent> {
      invocation += 1;
      const currentInvocation = invocation;
      return new Observable<BaseEvent>((subscriber) => {
        const msgId = `asst-segment-${currentInvocation}`;
        const state = {
          msgId,
          subscriber,
          closed: false,
          input,
        };
        active = state;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: msgId,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: msgId,
          delta: `partial-${currentInvocation}`,
        } as BaseEvent);
        if (currentInvocation === 1) resolveStarted();
        notifyInvocation();
        if (currentInvocation >= 3) {
          queueMicrotask(() => {
            if (state.closed) return;
            state.closed = true;
            subscriber.next({
              type: EventType.TEXT_MESSAGE_END,
              messageId: msgId,
            } as BaseEvent);
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.complete();
          });
        }
        return () => {
          state.closed = true;
        };
      });
    }

    override clone(): AbstractAgent {
      return new SegmentAgent();
    }
  }

  return {
    agent: new SegmentAgent(),
    started,
    invocation: () => invocation,
    waitForInvocation: (count) =>
      invocation >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.set(count, resolve);
          }),
    abortCount: () => aborted,
  };
}

describe("segment-cut assistant persistence", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
    backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  test("multiple segment-cuts in one run persist only the final assistant partial", async () => {
    const threadId = `th-segment-cut-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeSegmentAgent();
    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-segment-cut",
            messages: [{ id: "u-1", role: "user", content: "第一轮" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const runner = backend.runner as PostgresAgentRunner;
    const second: Message = { id: "u-2", role: "user", content: "第二条" };
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: second,
      deliveryMode: "steer",
      routeStrategy: "interrupt_steer",
    });
    const steeredSecond = await runner.steerActive(threadId, second, {
      forceCut: true,
    });
    expect(steeredSecond.action).toBe("segment-cut");
    await ctrl.waitForInvocation(2);

    const third: Message = { id: "u-3", role: "user", content: "第三条" };
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: third,
      deliveryMode: "steer",
      routeStrategy: "interrupt_steer",
    });
    const steeredThird = await runner.steerActive(threadId, third, {
      forceCut: true,
    });
    expect(steeredThird.action).toBe("segment-cut");

    await runPromise;
    const { messages } = await backend.client.getThreadMessages({
      threadId,
      userId: OWNER_ID,
    });
    const assistant = messages.filter((message) => message.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]?.content).toBe("partial-3");
    expect(
      messages.filter((message) => message.role === "user").map((m) => m.id),
    ).toEqual(["u-1", "u-2", "u-3"]);
  }, 20_000);
});
