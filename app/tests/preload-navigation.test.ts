import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { RailParked } from "@/components/layout/rail-sidebar";
import {
  type SettingsSearch,
  SettingsSearchBox,
  SettingsSearchResults,
} from "@/components/settings/settings-search";
import { useIdleTask } from "@/hooks/use-timers";
import { preloadNavigationWhenIdle } from "@/lib/perf/preload-navigation";
import { searchSettings } from "@/lib/settings/search";
import {
  routePreloadGroup,
  routePreloadScript,
} from "../scripts/route-preload";

type RafCallback = (timestamp: number) => void;
type IdleCallback = () => void;
type TimerCallback = () => void;

type FakeSchedulers = {
  rafQueue: Map<number, RafCallback>;
  idleQueue: Map<number, { cb: IdleCallback; timeout: number | undefined }>;
  timeoutQueue: Map<number, { cb: TimerCallback; delay: number | undefined }>;
  cancelledRafs: number[];
  cancelledIdles: number[];
  cancelledTimeouts: number[];
  flushRaf: () => void;
  flushIdle: () => void;
  flushTimeouts: () => void;
};

function installFakeSchedulers(options: {
  withIdleCallback?: boolean;
  startAtZero?: boolean;
}): FakeSchedulers {
  const { withIdleCallback = true, startAtZero = false } = options;
  let nextRaf = startAtZero ? 0 : 1;
  let nextIdle = startAtZero ? 0 : 1;
  let nextTimeout = startAtZero ? 0 : 1;

  const rafQueue = new Map<number, RafCallback>();
  const idleQueue = new Map<
    number,
    { cb: IdleCallback; timeout: number | undefined }
  >();
  const timeoutQueue = new Map<
    number,
    { cb: TimerCallback; delay: number | undefined }
  >();
  const cancelledRafs: number[] = [];
  const cancelledIdles: number[] = [];
  const cancelledTimeouts: number[] = [];

  globalThis.requestAnimationFrame = ((cb: RafCallback) => {
    const id = nextRaf++;
    rafQueue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    cancelledRafs.push(id);
    rafQueue.delete(id);
  }) as typeof cancelAnimationFrame;

  if (withIdleCallback) {
    globalThis.requestIdleCallback = ((
      cb: IdleCallback,
      opts?: IdleRequestOptions,
    ) => {
      const id = nextIdle++;
      idleQueue.set(id, { cb, timeout: opts?.timeout });
      return id;
    }) as typeof requestIdleCallback;
    globalThis.cancelIdleCallback = ((id: number) => {
      cancelledIdles.push(id);
      idleQueue.delete(id);
    }) as typeof cancelIdleCallback;
  } else {
    (
      globalThis as unknown as {
        requestIdleCallback?: typeof requestIdleCallback;
        cancelIdleCallback?: typeof cancelIdleCallback;
      }
    ).requestIdleCallback = undefined;
    (
      globalThis as unknown as {
        cancelIdleCallback?: typeof cancelIdleCallback;
      }
    ).cancelIdleCallback = undefined;
  }

  globalThis.setTimeout = ((cb: TimerCallback, delay?: number) => {
    const id = nextTimeout++;
    timeoutQueue.set(id, { cb, delay });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    const numId = Number(id);
    cancelledTimeouts.push(numId);
    timeoutQueue.delete(numId);
  }) as typeof clearTimeout;

  return {
    rafQueue,
    idleQueue,
    timeoutQueue,
    cancelledRafs,
    cancelledIdles,
    cancelledTimeouts,
    flushRaf: () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(16);
    },
    flushIdle: () => {
      const pending = [...idleQueue.entries()];
      idleQueue.clear();
      for (const [, entry] of pending) entry.cb();
    },
    flushTimeouts: () => {
      const pending = [...timeoutQueue.entries()];
      timeoutQueue.clear();
      for (const [, entry] of pending) entry.cb();
    },
  };
}

function setConnection(connection: { saveData?: boolean } | undefined) {
  Object.defineProperty(globalThis.navigator, "connection", {
    configurable: true,
    value: connection,
  });
}

describe("preloadNavigationWhenIdle & useIdleTask", () => {
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  const savedRic = (
    globalThis as unknown as {
      requestIdleCallback?: typeof requestIdleCallback;
    }
  ).requestIdleCallback;
  const savedCic = (
    globalThis as unknown as {
      cancelIdleCallback?: typeof cancelIdleCallback;
    }
  ).cancelIdleCallback;
  const savedSetTimeout = globalThis.setTimeout;
  const savedClearTimeout = globalThis.clearTimeout;
  const savedConnectionDescriptor = Object.getOwnPropertyDescriptor(
    globalThis.navigator,
    "connection",
  );

  beforeEach(() => {
    setConnection(undefined);
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
    (
      globalThis as unknown as {
        requestIdleCallback?: typeof requestIdleCallback;
      }
    ).requestIdleCallback = savedRic;
    (
      globalThis as unknown as {
        cancelIdleCallback?: typeof cancelIdleCallback;
      }
    ).cancelIdleCallback = savedCic;
    globalThis.setTimeout = savedSetTimeout;
    globalThis.clearTimeout = savedClearTimeout;
    if (savedConnectionDescriptor) {
      Object.defineProperty(
        globalThis.navigator,
        "connection",
        savedConnectionDescriptor,
      );
    } else {
      Reflect.deleteProperty(globalThis.navigator, "connection");
    }
  });

  test("waits for double-rAF before scheduling requestIdleCallback({ timeout: 1000 })", () => {
    const fake = installFakeSchedulers({ withIdleCallback: true });
    const events: string[] = [];

    preloadNavigationWhenIdle(
      [
        () => {
          events.push("preload-a");
        },
        () => {
          events.push("preload-b");
        },
      ],
      {
        onPreloadStart: (count) => {
          events.push(`start:${count}`);
        },
      },
    );

    expect(fake.rafQueue.size).toBe(1);
    expect(fake.idleQueue.size).toBe(0);
    expect(events).toEqual([]);

    fake.flushRaf();
    expect(fake.rafQueue.size).toBe(1);
    expect(fake.idleQueue.size).toBe(0);
    expect(events).toEqual([]);

    fake.flushRaf();
    expect(fake.rafQueue.size).toBe(0);
    expect(fake.idleQueue.size).toBe(1);
    const [idleEntry] = [...fake.idleQueue.values()];
    expect(idleEntry?.timeout).toBe(1000);
    expect(events).toEqual([]);

    fake.flushIdle();
    expect(events).toEqual(["start:2", "preload-a", "preload-b"]);
  });

  test("falls back to setTimeout(fn, 0) after double-rAF when requestIdleCallback is absent", () => {
    const fake = installFakeSchedulers({ withIdleCallback: false });
    let ran = 0;

    preloadNavigationWhenIdle([
      () => {
        ran += 1;
      },
    ]);

    expect(fake.rafQueue.size).toBe(1);
    expect(fake.timeoutQueue.size).toBe(0);

    fake.flushRaf();
    expect(fake.rafQueue.size).toBe(1);
    expect(fake.timeoutQueue.size).toBe(0);

    fake.flushRaf();
    expect(fake.timeoutQueue.size).toBe(1);
    const [timerEntry] = [...fake.timeoutQueue.values()];
    expect(timerEntry?.delay).toBe(0);
    expect(ran).toBe(0);

    fake.flushTimeouts();
    expect(ran).toBe(1);
  });

  test("cancel clears pending rAF1, rAF2, idle callback, and timeout (including handle 0)", () => {
    // Stage 1: cancel before first rAF (handle 0)
    const fake1 = installFakeSchedulers({
      withIdleCallback: true,
      startAtZero: true,
    });
    let called1 = 0;
    const cancel1 = preloadNavigationWhenIdle([
      () => {
        called1 += 1;
      },
    ]);
    cancel1();
    expect(fake1.cancelledRafs).toEqual([0]);
    fake1.flushRaf();
    fake1.flushRaf();
    fake1.flushIdle();
    expect(called1).toBe(0);

    // Stage 2: cancel between rAF1 and rAF2
    const fake2 = installFakeSchedulers({ withIdleCallback: true });
    let called2 = 0;
    const cancel2 = preloadNavigationWhenIdle([
      () => {
        called2 += 1;
      },
    ]);
    fake2.flushRaf();
    cancel2();
    expect(fake2.cancelledRafs).toEqual([2]);
    fake2.flushRaf();
    fake2.flushIdle();
    expect(called2).toBe(0);

    // Stage 3: cancel while requestIdleCallback is pending (handle 0)
    const fake3 = installFakeSchedulers({
      withIdleCallback: true,
      startAtZero: true,
    });
    let called3 = 0;
    const cancel3 = preloadNavigationWhenIdle([
      () => {
        called3 += 1;
      },
    ]);
    fake3.flushRaf();
    fake3.flushRaf();
    cancel3();
    expect(fake3.cancelledIdles).toEqual([0]);
    fake3.flushIdle();
    expect(called3).toBe(0);

    // Stage 4: cancel while setTimeout fallback is pending (handle 0)
    const fake4 = installFakeSchedulers({
      withIdleCallback: false,
      startAtZero: true,
    });
    let called4 = 0;
    const cancel4 = preloadNavigationWhenIdle([
      () => {
        called4 += 1;
      },
    ]);
    fake4.flushRaf();
    fake4.flushRaf();
    cancel4();
    expect(fake4.cancelledTimeouts).toEqual([0]);
    fake4.flushTimeouts();
    expect(called4).toBe(0);
  });

  test("skips warmup when navigator.connection.saveData === true", () => {
    const fake = installFakeSchedulers({ withIdleCallback: true });
    setConnection({ saveData: true });
    let ran = 0;

    preloadNavigationWhenIdle([
      () => {
        ran += 1;
      },
    ]);

    expect(fake.rafQueue.size).toBe(0);
    expect(fake.idleQueue.size).toBe(0);
    expect(ran).toBe(0);

    // Also skips if saveData flips on after scheduling before idle fires.
    setConnection({ saveData: false });
    preloadNavigationWhenIdle([
      () => {
        ran += 1;
      },
    ]);
    fake.flushRaf();
    fake.flushRaf();
    setConnection({ saveData: true });
    fake.flushIdle();
    expect(ran).toBe(0);
  });

  test("swallows sync throws and async rejections so sibling preloaders still run", async () => {
    const fake = installFakeSchedulers({ withIdleCallback: true });
    const seen: string[] = [];

    preloadNavigationWhenIdle([
      () => {
        seen.push("sync-throw");
        throw new Error("boom sync");
      },
      () => {
        seen.push("async-reject");
        return Promise.reject(new Error("boom async"));
      },
      () => {
        seen.push("healthy");
        return Promise.resolve("ok");
      },
    ]);

    fake.flushRaf();
    fake.flushRaf();
    fake.flushIdle();
    await Promise.resolve();
    await Promise.resolve();

    expect(seen).toEqual(["sync-throw", "async-reject", "healthy"]);
  });

  test("useIdleTask waits for double-rAF before requestIdleCallback and cancels cleanly on unmount", () => {
    const fake = installFakeSchedulers({ withIdleCallback: true });
    let calls = 0;

    function Probe({ active }: { active: boolean }) {
      useIdleTask(() => {
        calls += 1;
      }, active, 120);
      return null;
    }

    const view = render(createElement(Probe, { active: true }));
    expect(fake.rafQueue.size).toBe(1);
    expect(fake.idleQueue.size).toBe(0);
    expect(calls).toBe(0);

    act(() => fake.flushRaf());
    expect(fake.rafQueue.size).toBe(1);
    expect(fake.idleQueue.size).toBe(0);
    expect(calls).toBe(0);

    act(() => fake.flushRaf());
    expect(fake.idleQueue.size).toBe(1);
    const [idleEntry] = [...fake.idleQueue.values()];
    expect(idleEntry?.timeout).toBe(120);
    expect(calls).toBe(0);

    // Unmount before idle runs cancels the pending idle handle.
    view.unmount();
    expect(fake.cancelledIdles).toEqual([1]);
    act(() => fake.flushIdle());
    expect(calls).toBe(0);
  });

  test("useIdleTask falls back to setTimeout after double-rAF when requestIdleCallback is unavailable", () => {
    const fake = installFakeSchedulers({ withIdleCallback: false });
    let calls = 0;

    function Probe() {
      useIdleTask(() => {
        calls += 1;
      }, true);
      return null;
    }

    const view = render(createElement(Probe));
    act(() => fake.flushRaf());
    expect(fake.timeoutQueue.size).toBe(0);
    act(() => fake.flushRaf());
    expect(fake.timeoutQueue.size).toBe(1);
    act(() => fake.flushTimeouts());
    expect(calls).toBe(1);
    view.unmount();
  });

  test("routePreloadGroup and routePreloadScript stay in sync for new workspace routes", () => {
    const map = {
      compose: ["assets/compose.js"],
      chat: ["assets/chat.js"],
      settings: ["assets/settings.js"],
      admin: ["assets/admin.js"],
      tasks: ["assets/tasks.js"],
      workflows: ["assets/workflows.js"],
      approvals: ["assets/approvals.js"],
      bots: ["assets/bots.js"],
    };
    const script = routePreloadScript(map);
    const paths = [
      "/",
      "/channel/new",
      "/channel/ch-1",
      "/settings",
      "/settings/models",
      "/admin",
      "/admin/audit",
      "/tasks",
      "/tasks/123",
      "/workflows",
      "/workflows/runs/1",
      "/approvals",
      "/bots",
      "/bots/",
      "/bots/bot-1",
      "/sign",
    ];
    for (const pathname of paths) {
      const appended: string[] = [];
      const fn = new Function("location", "document", script) as (
        loc: { pathname: string },
        doc: {
          createElement: () => { rel: string; href: string };
          head: { appendChild: (el: { rel: string; href: string }) => void };
        },
      ) => void;
      fn(
        { pathname },
        {
          createElement: () => ({ rel: "", href: "" }),
          head: {
            appendChild: (el) => {
              appended.push(el.href);
            },
          },
        },
      );
      const group = routePreloadGroup(pathname);
      const expected = group ? [`/${map[group as keyof typeof map][0]}`] : [];
      expect(appended, pathname).toEqual(expected);
    }
  });

  test("parked SettingsSearchBox and SettingsSearchResults omit duplicate DOM IDs and ARIA links while staying mounted", () => {
    const viewer = {
      admin: true,
      desktop: false,
      extras: [],
      accountsUi: true,
      desktopLocal: false,
    };
    const hits = searchSettings("模型", viewer);
    expect(hits.length).toBeGreaterThan(0);
    const makeSearch = (
      query: string,
      nextHits: SettingsSearch["hits"],
    ): SettingsSearch => ({
      query,
      setQuery: () => {},
      hits: nextHits,
      active: 0,
      setActive: () => {},
      inputRef: createRef<HTMLInputElement>(),
      go: () => {},
    });

    const view = render(
      createElement(
        "div",
        null,
        createElement(
          "div",
          { "data-testid": "parked-search" },
          createElement(
            RailParked,
            { value: true },
            createElement(SettingsSearchBox, {
              search: makeSearch("模型", hits),
            }),
            createElement(SettingsSearchResults, {
              search: makeSearch("模型", hits),
            }),
          ),
        ),
        createElement(
          "div",
          { "data-testid": "active-search" },
          createElement(
            RailParked,
            { value: false },
            createElement(SettingsSearchBox, {
              search: makeSearch("模型", hits),
            }),
            createElement(SettingsSearchResults, {
              search: makeSearch("模型", hits),
            }),
          ),
        ),
      ),
    );

    const idCounts = new Map<string, number>();
    for (const el of view.container.querySelectorAll("[id]")) {
      idCounts.set(el.id, (idCounts.get(el.id) ?? 0) + 1);
    }
    const duplicates = [...idCounts.entries()].filter(
      ([, count]) => count > 1,
    );
    expect(duplicates).toEqual([]);

    const parkedBox = view.container.querySelector(
      '[data-testid="parked-search"] [role="combobox"]',
    );
    expect(parkedBox?.getAttribute("aria-controls")).toBeNull();
    expect(parkedBox?.getAttribute("aria-activedescendant")).toBeNull();
    expect(
      view.container.querySelectorAll(
        '[data-testid="parked-search"] [role="option"]',
      ).length,
    ).toBe(hits.length);
    expect(
      view.container.querySelectorAll('[data-testid="parked-search"] [id]')
        .length,
    ).toBe(0);

    const activeBox = view.container.querySelector(
      '[data-testid="active-search"] [role="combobox"]',
    );
    expect(activeBox?.getAttribute("aria-controls")).toBe(
      "settings-search-results",
    );
    expect(activeBox?.getAttribute("aria-activedescendant")).toBe(
      `settings-hit-${hits[0]?.id}`,
    );

    // Also verify empty-results state omits id while parked and keeps it active.
    view.rerender(
      createElement(
        "div",
        null,
        createElement(
          "div",
          { "data-testid": "parked-search" },
          createElement(
            RailParked,
            { value: true },
            createElement(SettingsSearchResults, {
              search: makeSearch("不存在的词", []),
            }),
          ),
        ),
        createElement(
          "div",
          { "data-testid": "active-search" },
          createElement(
            RailParked,
            { value: false },
            createElement(SettingsSearchResults, {
              search: makeSearch("不存在的词", []),
            }),
          ),
        ),
      ),
    );
    expect(
      view.container
        .querySelector('[data-testid="parked-search"] [role="status"]')
        ?.getAttribute("id"),
    ).toBeNull();
    expect(
      view.container
        .querySelector('[data-testid="active-search"] [role="status"]')
        ?.getAttribute("id"),
    ).toBe("settings-search-results");
    view.unmount();
  });
});
