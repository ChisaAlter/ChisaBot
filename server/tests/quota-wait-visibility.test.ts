import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  fallbackLanguageModel,
  type QuotaWaitEvent,
  resetModelCooldowns,
  withQuotaWaitListener,
} from "../src/agents/model-fallback";

/**
 * R4-4.1（OpenBot #42005）：限额 / 冷却等待必须对外可见。
 * 这些测试盯住行为契约：主模型撞额度进冷却时，观察者收到 begin（带原因与冷却秒数）、
 * 候选被跳过时收到 candidate-skip、链式兜底落定时收到恰好一次 end。
 */

type MockModel = {
  modelId: string;
  doGenerate: (options: unknown) => Promise<unknown>;
  doStream: (
    options: unknown,
  ) => Promise<{ stream: ReadableStream<{ type?: string; delta?: string }> }>;
};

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

function quotaError(): Error {
  return Object.assign(new Error("429 rate limit exceeded, try again in 60s"), {
    statusCode: 429,
  });
}

function okStreamResult() {
  return { stream: makeStream([{ type: "text-delta", delta: "ok" }]) };
}

function collect<T>(run: () => Promise<T>): {
  events: QuotaWaitEvent[];
  result: Promise<T>;
} {
  const events: QuotaWaitEvent[] = [];
  const result = withQuotaWaitListener((event) => {
    events.push(event);
  }, run);
  return { events, result };
}

describe("quota-wait visibility (R4-4.1)", () => {
  beforeEach(() => {
    resetModelCooldowns();
  });
  afterEach(() => {
    resetModelCooldowns();
  });

  test("primary quota failure then successful switch emits begin, end(switched), exactly once each", async () => {
    let primaryCalls = 0;
    const primary: MockModel = {
      modelId: "p",
      doGenerate: async () => ({}),
      doStream: async () => {
        primaryCalls += 1;
        throw quotaError();
      },
    };
    const backup: MockModel = {
      modelId: "b",
      doGenerate: async () => ({}),
      doStream: async () => okStreamResult(),
    };
    const wrapped = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => ["backup/model"],
      build: () => backup,
    });
    const { events, result } = collect(async () => {
      const out = (await (
        wrapped as unknown as MockModel
      ).doStream({})) as Awaited<ReturnType<MockModel["doStream"]>>;
      const reader = out.stream.getReader();
      while (!(await reader.read()).done) {
        // drain
      }
    });
    await result;
    expect(primaryCalls).toBe(1);
    const begins = events.filter((event) => event.phase === "begin");
    const ends = events.filter((event) => event.phase === "end");
    expect(begins).toHaveLength(1);
    expect(begins[0]).toMatchObject({
      phase: "begin",
      model: "primary/model",
      reason: "quota",
    });
    const begin = begins[0] as Extract<QuotaWaitEvent, { phase: "begin" }>;
    expect(begin.cooldownSeconds).toBeGreaterThan(0);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ phase: "end", outcome: "switched" });
  });

  test("successful primary call emits no quota-wait events", async () => {
    const primary: MockModel = {
      modelId: "p",
      doGenerate: async () => ({}),
      doStream: async () => okStreamResult(),
    };
    const wrapped = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => [],
      build: () => null,
    });
    const { events, result } = collect(async () => {
      const out = (await (
        wrapped as unknown as MockModel
      ).doStream({})) as Awaited<ReturnType<MockModel["doStream"]>>;
      const reader = out.stream.getReader();
      while (!(await reader.read()).done) {
        // drain
      }
    });
    await result;
    expect(events).toHaveLength(0);
  });

  test("cooling candidates produce candidate-skip events and exhausted end", async () => {
    const primary: MockModel = {
      modelId: "p",
      doGenerate: async () => ({}),
      doStream: async () => {
        throw quotaError();
      },
    };
    // 第一轮：primary 撞额度、唯一候选也撞额度 → 两个模型都进冷却。
    const backupFail: MockModel = {
      modelId: "b",
      doGenerate: async () => ({}),
      doStream: async () => {
        throw quotaError();
      },
    };
    const wrapped1 = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => ["backup/model"],
      build: () => backupFail,
    });
    await (wrapped1 as unknown as MockModel).doStream({}).then(
      () => {
        throw new Error("should have thrown");
      },
      () => undefined,
    );

    // 第二轮：主模型与候选都在冷却中——begin 后候选逐个 candidate-skip，最终 exhausted。
    const wrapped2 = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => ["backup/model"],
      build: () => backupFail,
    });
    const { events, result } = collect(async () => {
      await (wrapped2 as unknown as MockModel).doStream({}).then(
        () => {
          throw new Error("should have thrown");
        },
        () => undefined,
      );
    });
    await result;
    const skips = events.filter((event) => event.phase === "candidate-skip");
    expect(skips.length).toBeGreaterThanOrEqual(1);
    expect(skips[0]).toMatchObject({
      candidate: "backup/model",
      reason: "quota",
    });
    const ends = events.filter((event) => event.phase === "end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ outcome: "exhausted" });
  });

  test("listener exceptions never break the answer", async () => {
    const primary: MockModel = {
      modelId: "p",
      doGenerate: async () => ({}),
      doStream: async () => {
        throw quotaError();
      },
    };
    const backup: MockModel = {
      modelId: "b",
      doGenerate: async () => ({}),
      doStream: async () => okStreamResult(),
    };
    const wrapped = fallbackLanguageModel(primary, "primary/model", {
      candidates: async () => ["backup/model"],
      build: () => backup,
    });
    const result = await withQuotaWaitListener(
      () => {
        throw new Error("observer exploded");
      },
      async () => {
        const out = (await (
          wrapped as unknown as MockModel
        ).doStream({})) as Awaited<ReturnType<MockModel["doStream"]>>;
        const reader = out.stream.getReader();
        const chunks: unknown[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        return chunks;
      },
    );
    expect(result.length).toBeGreaterThan(0);
  });
});
