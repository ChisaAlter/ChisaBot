import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";

type VisibilityClockModule = typeof import("../src/lib/visibility-clock");
type UseNowModule = typeof import("../src/lib/use-now");
type RelativeTimeModule = typeof import("../src/lib/relative-time");
type RichContextModule =
  typeof import("../src/lib/conversations/json-render/rich-context");
type KeptVisibleModule = typeof import("../src/lib/kept-visible");

let visibilityClockMod: VisibilityClockModule;
let useNowMod: UseNowModule;
let relativeTimeMod: RelativeTimeModule;
let richContextMod: RichContextModule;
let keptVisibleMod: KeptVisibleModule;
let registeredHere = false;

const realDateNow = Date.now;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

type FakeIntervalEntry = {
  id: number;
  fn: () => void;
  ms: number;
};

let nextIntervalId = 1;
const activeIntervals = new Map<number, FakeIntervalEntry>();

function installFakeIntervals() {
  activeIntervals.clear();
  nextIntervalId = 1;
  globalThis.setInterval = ((
    fn: TimerHandler,
    ms?: number,
  ): ReturnType<typeof setInterval> => {
    const id = nextIntervalId++;
    if (typeof fn === "function") {
      activeIntervals.set(id, { id, fn: fn as () => void, ms: ms ?? 0 });
    }
    return id as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id !== undefined) {
      activeIntervals.delete(id as unknown as number);
    }
  }) as typeof clearInterval;
}

function restoreFakeIntervals() {
  activeIntervals.clear();
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
}

function fireAllIntervals() {
  for (const entry of [...activeIntervals.values()]) {
    if (activeIntervals.has(entry.id)) {
      entry.fn();
    }
  }
}

function setDocumentVisibility(
  state: "visible" | "hidden",
  hiddenOverride?: boolean,
) {
  const hidden = hiddenOverride ?? state === "hidden";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [
    visibilityClockMod,
    useNowMod,
    relativeTimeMod,
    richContextMod,
    keptVisibleMod,
  ] = await Promise.all([
    import("../src/lib/visibility-clock"),
    import("../src/lib/use-now"),
    import("../src/lib/relative-time"),
    import("../src/lib/conversations/json-render/rich-context"),
    import("../src/lib/kept-visible"),
  ]);
}, 20_000);

beforeEach(() => {
  setDocumentVisibility("visible", false);
  installFakeIntervals();
});

afterEach(() => {
  cleanup();
  useNowMod?.resetClockForTests();
  relativeTimeMod?.resetRelativeClocksForTests();
  Date.now = realDateNow;
  restoreFakeIntervals();
  setDocumentVisibility("visible", false);
});

afterAll(async () => {
  Date.now = realDateNow;
  restoreFakeIntervals();
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("createVisibilityClock", () => {
  test("pauses on hidden, ticks immediately and resumes on foreground return, and tears down at zero subscribers", () => {
    let fakeNow = 10_000;
    Date.now = () => fakeNow;

    let addedVisibilityListeners = 0;
    let removedVisibilityListeners = 0;
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);
    document.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "visibilitychange") addedVisibilityListeners++;
      return origAdd(type, listener, options);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      if (type === "visibilitychange") removedVisibilityListeners++;
      return origRemove(type, listener, options);
    }) as typeof document.removeEventListener;

    try {
      const clock = visibilityClockMod.createVisibilityClock({
        intervalMs: 1000,
      });

      let notificationsA = 0;
      let notificationsB = 0;
      const unsubA = clock.subscribe(() => {
        notificationsA++;
      });
      const unsubB = clock.subscribe(() => {
        notificationsB++;
      });

      expect(clock.status()).toEqual({ subscribers: 2, running: true });
      expect(activeIntervals.size).toBe(1);
      expect(addedVisibilityListeners).toBe(1);

      fakeNow = 11_000;
      fireAllIntervals();
      expect(clock.getSnapshot()).toBe(11_000);
      expect(notificationsA).toBe(1);
      expect(notificationsB).toBe(1);

      // Hide tab: interval stops immediately.
      setDocumentVisibility("hidden");
      expect(clock.status()).toEqual({ subscribers: 2, running: false });
      expect(activeIntervals.size).toBe(0);

      // Advance time while hidden: no intervals to fire.
      fakeNow = 25_000;
      fireAllIntervals();
      expect(clock.getSnapshot()).toBe(11_000);
      expect(notificationsA).toBe(1);

      // Show tab: immediate tick + interval resumed.
      setDocumentVisibility("visible");
      expect(clock.getSnapshot()).toBe(25_000);
      expect(notificationsA).toBe(2);
      expect(notificationsB).toBe(2);
      expect(clock.status()).toEqual({ subscribers: 2, running: true });
      expect(activeIntervals.size).toBe(1);

      // Unsubscribe first subscriber: clock keeps running.
      unsubA();
      expect(clock.status()).toEqual({ subscribers: 1, running: true });
      expect(activeIntervals.size).toBe(1);
      expect(removedVisibilityListeners).toBe(0);

      // Unsubscribe last subscriber: timer and visibility listener torn down.
      unsubB();
      expect(clock.status()).toEqual({ subscribers: 0, running: false });
      expect(activeIntervals.size).toBe(0);
      expect(removedVisibilityListeners).toBe(1);
    } finally {
      document.addEventListener = origAdd;
      document.removeEventListener = origRemove;
    }
  });

  test("notifyOnlyOnChange filters same-second ticks and notifies only on second-boundary crossings", () => {
    let fakeNow = 10_100;
    Date.now = () => fakeNow;

    const clock = visibilityClockMod.createVisibilityClock({
      intervalMs: 250,
      readValue: () => Math.floor(Date.now() / 1000),
      notifyOnlyOnChange: true,
    });

    let notifications = 0;
    const unsub = clock.subscribe(() => {
      notifications++;
    });

    expect(clock.getSnapshot()).toBe(10);

    // Same second (10.35s, 10.85s): should not notify.
    fakeNow = 10_350;
    fireAllIntervals();
    fakeNow = 10_850;
    fireAllIntervals();
    expect(notifications).toBe(0);
    expect(clock.getSnapshot()).toBe(10);

    // Crosses to second 11: notifies once.
    fakeNow = 11_000;
    fireAllIntervals();
    expect(notifications).toBe(1);
    expect(clock.getSnapshot()).toBe(11);

    // Same second 11.25s: does not notify again.
    fakeNow = 11_250;
    fireAllIntervals();
    expect(notifications).toBe(1);

    // syncSnapshot refreshes without notifying.
    fakeNow = 12_000;
    expect(clock.syncSnapshot()).toBe(12);
    expect(clock.getSnapshot()).toBe(12);
    expect(notifications).toBe(1);

    unsub();
  });

  test("catchUpAfterMs ticks existing subscribers when a new subscriber joins a stale visible clock", () => {
    let fakeNow = 50_000;
    Date.now = () => fakeNow;

    const clock = visibilityClockMod.createVisibilityClock({
      intervalMs: 60_000,
      catchUpAfterMs: 1_000,
    });

    let firstNotifications = 0;
    let secondNotifications = 0;
    const unsub1 = clock.subscribe(() => {
      firstNotifications++;
    });
    expect(clock.getSnapshot()).toBe(50_000);

    // Only 500ms elapsed (< 1000ms threshold): no catch-up tick.
    fakeNow = 50_500;
    const unsub2 = clock.subscribe(() => {
      secondNotifications++;
    });
    expect(firstNotifications).toBe(0);
    expect(secondNotifications).toBe(0);
    expect(clock.getSnapshot()).toBe(50_000);

    // 1500ms elapsed (>= 1000ms threshold): triggers catch-up tick to existing subscribers.
    fakeNow = 51_500;
    let thirdNotifications = 0;
    const unsub3 = clock.subscribe(() => {
      thirdNotifications++;
    });
    expect(firstNotifications).toBe(1);
    expect(secondNotifications).toBe(1);
    expect(thirdNotifications).toBe(0);
    expect(clock.getSnapshot()).toBe(51_500);

    // While hidden, new subscriber does not trigger catch-up tick or start timer.
    setDocumentVisibility("hidden");
    fakeNow = 60_000;
    const unsub4 = clock.subscribe(() => {});
    expect(firstNotifications).toBe(1);
    expect(clock.getSnapshot()).toBe(51_500);
    expect(clock.status()).toEqual({ subscribers: 4, running: false });

    unsub1();
    unsub2();
    unsub3();
    unsub4();
    expect(clock.status()).toEqual({ subscribers: 0, running: false });
  });

  test("reset stops timer, clears subscribers, and refreshes snapshot", () => {
    let fakeNow = 1_000;
    Date.now = () => fakeNow;

    const clock = visibilityClockMod.createVisibilityClock({
      intervalMs: 1000,
    });
    clock.subscribe(() => {});
    expect(clock.status()).toEqual({ subscribers: 1, running: true });
    expect(activeIntervals.size).toBe(1);

    fakeNow = 9_000;
    clock.reset();
    expect(clock.status()).toEqual({ subscribers: 0, running: false });
    expect(activeIntervals.size).toBe(0);
    expect(clock.getSnapshot()).toBe(9_000);
  });
});

describe("clock module integrations", () => {
  test("use-now clockStatus and resetClockForTests track mount, hide, show, and unmount", () => {
    let fakeNow = 100_000;
    Date.now = () => fakeNow;
    useNowMod.resetClockForTests();

    expect(useNowMod.clockStatus()).toEqual({ subscribers: 0, running: false });

    let ticks = 0;
    const unsub = useNowMod.subscribeClock(() => {
      ticks++;
    });
    expect(useNowMod.clockStatus()).toEqual({ subscribers: 1, running: true });
    expect(useNowMod.clockNow()).toBe(100_000);

    setDocumentVisibility("hidden");
    expect(useNowMod.clockStatus()).toEqual({ subscribers: 1, running: false });

    fakeNow = 105_000;
    setDocumentVisibility("visible");
    expect(useNowMod.clockStatus()).toEqual({ subscribers: 1, running: true });
    expect(useNowMod.clockNow()).toBe(105_000);
    expect(ticks).toBe(1);

    unsub();
    expect(useNowMod.clockStatus()).toEqual({ subscribers: 0, running: false });
  });

  test("relative-time relativeClockStatus and resetRelativeClocksForTests track mount, hide, show, and unmount", () => {
    let fakeNow = 200_000;
    Date.now = () => fakeNow;
    relativeTimeMod.resetRelativeClocksForTests();

    function RelativeProbe({
      intervalMs = 60_000,
      testId = "rel-now-1",
    }: {
      intervalMs?: number;
      testId?: string;
    }) {
      const now = relativeTimeMod.useRelativeNow(intervalMs);
      return h("span", { "data-testid": testId }, String(now));
    }

    const first = render(h(RelativeProbe, { testId: "rel-now-1" }));
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 1,
      running: true,
    });
    expect(first.getByTestId("rel-now-1").textContent).toBe("200000");

    act(() => {
      setDocumentVisibility("hidden");
    });
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 1,
      running: false,
    });

    fakeNow = 230_000;
    act(() => {
      setDocumentVisibility("visible");
    });
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 1,
      running: true,
    });
    expect(first.getByTestId("rel-now-1").textContent).toBe("230000");

    // Mounting a second subscriber after >= 1000ms triggers catch-up tick.
    fakeNow = 235_000;
    const second = render(h(RelativeProbe, { testId: "rel-now-2" }));
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 2,
      running: true,
    });
    expect(first.getByTestId("rel-now-1").textContent).toBe("235000");
    expect(second.getByTestId("rel-now-2").textContent).toBe("235000");

    first.unmount();
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 1,
      running: true,
    });

    second.unmount();
    expect(relativeTimeMod.relativeClockStatus()).toEqual({
      subscribers: 0,
      running: false,
    });
  });

  test("rich-context useNow respects isPageVisible (visibilityState) and KeepAlive freezing", () => {
    let fakeNow = 300_000;
    Date.now = () => fakeNow;

    function RichProbe() {
      const now = richContextMod.useNow(1);
      return h("span", { "data-testid": "rich-now" }, String(now));
    }

    const view = render(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: true },
        h(RichProbe),
      ),
    );
    expect(view.getByTestId("rich-now").textContent).toBe("300000");

    // Even if document.hidden is false, visibilityState="hidden" must pause via isPageVisible().
    act(() => {
      setDocumentVisibility("hidden", false);
    });
    expect(activeIntervals.size).toBe(0);

    fakeNow = 305_000;
    act(() => {
      setDocumentVisibility("visible", false);
    });
    expect(view.getByTestId("rich-now").textContent).toBe("305000");
    expect(activeIntervals.size).toBe(1);

    // Freeze via KeepAlive (KeptVisibleContext = false).
    view.rerender(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: false },
        h(RichProbe),
      ),
    );
    expect(activeIntervals.size).toBe(0);
    fakeNow = 320_000;
    expect(view.getByTestId("rich-now").textContent).toBe("305000");

    // Resume via KeepAlive (KeptVisibleContext = true): immediately syncs to fresh second.
    view.rerender(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: true },
        h(RichProbe),
      ),
    );
    expect(view.getByTestId("rich-now").textContent).toBe("320000");
    expect(activeIntervals.size).toBe(1);

    view.unmount();
    expect(activeIntervals.size).toBe(0);
  });
});
