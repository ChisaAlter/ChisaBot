import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  fallbackLanguageModel,
  resetModelCooldowns,
} from "../src/agents/model-fallback";
import { meterRun } from "../src/context-usage";

/**
 * R4-4.1 端到端接缝：meterRun 必须把模型调用内部的限额等待转成本回合事件流里的
 * chisabot.quota-wait CUSTOM 事件——worker 步骤观察器、无头回合 deadline、前端都靠它。
 */

function quotaError(): Error {
  return Object.assign(new Error("429 rate limit exceeded"), {
    statusCode: 429,
  });
}

function makeStream(
  chunks: Array<{ type?: string; delta?: string }>,
): ReadableStream<{ type?: string; delta?: string }> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index];
        index += 1;
        if (chunk !== undefined) controller.enqueue(chunk);
        return;
      }
      controller.close();
    },
  });
}

describe("meterRun quota-wait event emission (R4-4.1)", () => {
  beforeEach(() => resetModelCooldowns());
  afterEach(() => resetModelCooldowns());

  test("quota fallback inside a metered run surfaces chisabot.quota-wait CUSTOM events in the stream", async () => {
    const primary = {
      modelId: "p",
      doGenerate: async () => ({}),
      doStream: async () => {
        throw quotaError();
      },
    };
    const backup = {
      modelId: "b",
      doGenerate: async () => ({}),
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "ok" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => ["backup/model"],
      build: () => backup,
    });

    const emitted: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      meterRun(
        () =>
          new Observable<BaseEvent>((subscriber) => {
            void (async () => {
              const res = (await (
                wrapped as unknown as {
                  doStream: () => Promise<{
                    stream: ReadableStream<unknown>;
                  }>;
                }
              ).doStream()) as { stream: ReadableStream<unknown> };
              const reader = res.stream.getReader();
              while (!(await reader.read()).done) {
                // drain
              }
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: "t-qw",
                runId: "r-qw",
              } as BaseEvent);
              subscriber.complete();
            })().catch((error) => subscriber.error(error));
          }),
      ).subscribe({
        next: (event) => emitted.push(event),
        error: reject,
        complete: resolve,
      });
    });

    const quotaEvents = emitted.filter(
      (event) =>
        event.type === EventType.CUSTOM &&
        (event as BaseEvent & { name?: string }).name ===
          "chisabot.quota-wait",
    );
    const phases = quotaEvents.map(
      (event) =>
        (event as BaseEvent & { value?: { phase?: string } }).value?.phase,
    );
    expect(phases).toContain("begin");
    expect(phases).toContain("end");
    // end 必须在 RUN_FINISHED 之前闭合，否则下游看到的等待永远不会收尾。
    const endIndex = emitted.findIndex(
      (event) =>
        event.type === EventType.CUSTOM &&
        (event as BaseEvent & { name?: string }).name ===
          "chisabot.quota-wait" &&
        (event as BaseEvent & { value?: { phase?: string } }).value?.phase ===
          "end",
    );
    const finishIndex = emitted.findIndex(
      (event) => event.type === EventType.RUN_FINISHED,
    );
    expect(endIndex).toBeGreaterThanOrEqual(0);
    expect(finishIndex).toBeGreaterThan(endIndex);
  });
});
