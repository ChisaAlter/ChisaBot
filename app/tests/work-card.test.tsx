import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";

type WorkCardModule = typeof import("../src/components/chat/work-card");
type UiMemoryModule = typeof import("../src/lib/chat/ui-memory");

let workCard: WorkCardModule;
let uiMemory: UiMemoryModule;
let registeredHere = false;
const realDateNow = Date.now;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [workCard, uiMemory] = await Promise.all([
    import("../src/components/chat/work-card"),
    import("../src/lib/chat/ui-memory"),
  ]);
}, 20_000);

afterEach(() => {
  Date.now = realDateNow;
  cleanup();
});

afterAll(async () => {
  Date.now = realDateNow;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("work-card thinking duration freeze & restart", () => {
  test("markTurnRunEnded freezes finishedAt immediately instead of lazily stamping Date.now() later", () => {
    const key = `turn-freeze-${Math.random()}`;
    workCard.turnStartedAt(key, 10_000);
    workCard.markTurnRunEnded(key, 15_000);

    // 即使 60 秒后才首次查询 workSeconds（例如延后挂载或 POST /connect 后），也不应把等待时间算进去。
    expect(workCard.workSeconds(key, 75_000)).toBe(5);
    // 重复调用 markTurnRunEnded 保持幂等，不覆盖已冻结的结束时间。
    workCard.markTurnRunEnded(key, 90_000);
    expect(workCard.workSeconds(key, 120_000)).toBe(5);
  });

  test("WorkRow mounted as live=false much later displays the frozen duration recorded at markTurnRunEnded", () => {
    const key = `turn-late-mount-${Math.random()}`;
    let fakeNow = 100_000;
    Date.now = () => fakeNow;

    workCard.turnStartedAt(key);
    fakeNow = 104_000;
    workCard.markTurnRunEnded(key);

    // 模拟 52 秒空窗后才挂载 done 态 WorkRow。
    fakeNow = 156_000;
    const { getByTestId } = render(
      h(workCard.WorkRow, {
        calls: [],
        live: false,
        reasoning: "先分析问题，再给出简洁回答。",
        turnKey: key,
      }),
    );

    const trigger = getByTestId("chat-work-done");
    expect(trigger.textContent).toContain("4 秒");
    expect(trigger.textContent).not.toContain("56 秒");
    expect(uiMemory.workUi(key)?.seconds).toBe(4);
  });

  test("retry/regenerate on the same turnKey clears stale finishedAt and restarts the clock cleanly", () => {
    const key = `turn-retry-${Math.random()}`;
    workCard.turnStartedAt(key, 1_000);
    workCard.markTurnRunEnded(key, 11_000);
    expect(workCard.workSeconds(key, 20_000)).toBe(10);

    // 同一轮重试/重新生成：应清除旧 finishedAt 与旧 startedAt，重新开始计时。
    workCard.turnStartedAt(key, 50_000);
    workCard.markTurnRunEnded(key, 53_000);
    expect(workCard.workSeconds(key, 120_000)).toBe(3);
  });

  test("WorkRow transitioning false -> true -> false on the same turnKey resets prior frozen duration", () => {
    const key = `turn-component-retry-${Math.random()}`;
    let fakeNow = 200_000;
    Date.now = () => fakeNow;

    const { getByTestId, rerender } = render(
      h(workCard.WorkRow, {
        calls: [],
        live: true,
        reasoning: "第一轮思考",
        turnKey: key,
      }),
    );

    fakeNow = 209_000;
    act(() => {
      rerender(
        h(workCard.WorkRow, {
          calls: [],
          live: false,
          reasoning: "第一轮思考",
          turnKey: key,
        }),
      );
    });
    expect(getByTestId("chat-work-done").textContent).toContain("9 秒");

    // 同一 turnKey 直接通过 WorkRow(live=true) 再次开始跑（模拟重试）。
    fakeNow = 300_000;
    act(() => {
      rerender(
        h(workCard.WorkRow, {
          calls: [],
          live: true,
          reasoning: "第二轮思考",
          turnKey: key,
        }),
      );
    });

    fakeNow = 302_000;
    act(() => {
      rerender(
        h(workCard.WorkRow, {
          calls: [],
          live: false,
          reasoning: "第二轮思考",
          turnKey: key,
        }),
      );
    });
    expect(getByTestId("chat-work-done").textContent).toContain("2 秒");
    expect(getByTestId("chat-work-done").textContent).not.toContain("9 秒");
  });

  test("unknown turnKey and sub-second turns return null safely", () => {
    const unknownKey = `turn-unknown-${Math.random()}`;
    workCard.markTurnRunEnded(unknownKey, 50_000);
    expect(workCard.workSeconds(unknownKey, 60_000)).toBeNull();

    const shortKey = `turn-short-${Math.random()}`;
    workCard.turnStartedAt(shortKey, 10_000);
    workCard.markTurnRunEnded(shortKey, 10_300);
    expect(workCard.workSeconds(shortKey, 50_000)).toBeNull();
  });
});
