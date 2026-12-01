import { expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import { guaranteeFinalAnswer } from "../src/agents/final-answer-guard";
import {
  STOPPED_EMPTY_REPLY_TEXT,
  stoppedEmptyReplyMessageId,
} from "../../shared/stopped-reply";

async function collect(events: BaseEvent[]): Promise<BaseEvent[]> {
  const output: BaseEvent[] = [];
  await new Promise<void>((resolve, reject) =>
    guaranteeFinalAnswer(
      new Observable<BaseEvent>((subscriber) => {
        for (const event of events) subscriber.next(event);
        subscriber.complete();
      }),
    ).subscribe({
      next: (event) => output.push(event),
      error: reject,
      complete: resolve,
    }),
  );
  return output;
}

const started = {
  type: EventType.RUN_STARTED,
  threadId: "thread",
  runId: "run-stop",
} as BaseEvent;
const cancelled = {
  type: EventType.RUN_ERROR,
  threadId: "thread",
  runId: "run-stop",
  code: "DSH_RUN_CANCELLED",
  message: "用户已停止这一轮。",
} as BaseEvent;

function textEvents(events: BaseEvent[]) {
  return events.filter(
    (event) =>
      event.type === EventType.TEXT_MESSAGE_START ||
      event.type === EventType.TEXT_MESSAGE_CONTENT ||
      event.type === EventType.TEXT_MESSAGE_END,
  );
}

test("停止时还没有可见正文：在终止事件前补一条普通助手说明", async () => {
  const output = await collect([started, cancelled]);
  const stopAt = output.findIndex(
    (event) => event.type === EventType.RUN_ERROR,
  );
  const injected = textEvents(output);
  expect(injected).toHaveLength(3);
  expect(output.indexOf(injected[0]!)).toBeLessThan(stopAt);
  expect(injected[0]).toMatchObject({
    messageId: stoppedEmptyReplyMessageId("run-stop"),
    role: "assistant",
  });
  expect(injected[1]).toMatchObject({ delta: STOPPED_EMPTY_REPLY_TEXT });
});

test("RUN_FINISHED 的 cancelled outcome 同样补说明", async () => {
  const output = await collect([
    started,
    {
      type: EventType.RUN_FINISHED,
      threadId: "thread",
      runId: "run-stop",
      outcome: { type: "cancelled" },
    } as BaseEvent,
  ]);
  expect(textEvents(output)).toHaveLength(3);
});

test("停止前已经有一个字：不覆盖模型自己的半截回答", async () => {
  const output = await collect([
    started,
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "partial",
      delta: "光",
    } as BaseEvent,
    cancelled,
  ]);
  expect(textEvents(output)).toHaveLength(1);
});

test("只吐过分隔线仍算没有正文；普通运行错误不当成用户停止", async () => {
  const separator = await collect([
    started,
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "blank",
      delta: "---",
    } as BaseEvent,
    cancelled,
  ]);
  expect(textEvents(separator)).toHaveLength(4);
  const failure = await collect([
    started,
    {
      type: EventType.RUN_ERROR,
      threadId: "thread",
      runId: "run-stop",
      message: "provider unavailable",
    } as BaseEvent,
  ]);
  expect(textEvents(failure)).toHaveLength(0);
});
