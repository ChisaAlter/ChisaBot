import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { PcBridge, PcLocalState, PcQuickAskPrompt } from "@/lib/pc-bridge";

let registeredHere = false;

beforeAll(() => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/channel/new" });
    registeredHere = true;
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  delete window.chisabotPC;
});

afterEach(() => {
  cleanup();
  delete window.chisabotPC;
});

function makeLocalState(overrides: Partial<PcLocalState> = {}): PcLocalState {
  return {
    version: "0.1.219",
    platform: "win32",
    hostname: "DEV-PC",
    serverUrl: "http://127.0.0.1:18431",
    deviceId: "dev-1",
    agentState: "online",
    statusText: "在线",
    tokenProtected: true,
    localPaused: false,
    forceLocalApproval: true,
    autoStart: false,
    startHidden: false,
    quickAskEnabled: true,
    quickAskShortcut: "CommandOrControl+Shift+Space",
    quickAskShortcutLabel: "Ctrl+Shift+Space",
    quickAskShortcutStatus: {
      enabled: true,
      shortcut: "CommandOrControl+Shift+Space",
      shortcutLabel: "Ctrl+Shift+Space",
      registeredShortcut: "CommandOrControl+Shift+Space",
      status: "registered",
      conflict: false,
      error: "",
    },
    ...overrides,
  };
}

describe("quick-ask shortcut helpers", () => {
  test("formats and records Electron accelerators", async () => {
    const mod = await import("@/lib/quick-ask-shortcut");
    expect(
      mod.formatQuickAskAccelerator("CommandOrControl+Shift+Space", "win32"),
    ).toBe("Ctrl+Shift+Space");
    expect(
      mod.formatQuickAskAccelerator("CommandOrControl+Shift+Space", "darwin"),
    ).toBe("Cmd+Shift+Space");

    const ev = new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      altKey: true,
    });
    expect(mod.keyboardEventToAccelerator(ev, "win32")).toEqual({
      ok: true,
      accelerator: "CommandOrControl+Alt+K",
    });

    const bareKey = new KeyboardEvent("keydown", { key: "k", code: "KeyK" });
    const bareRes = mod.keyboardEventToAccelerator(bareKey, "win32");
    expect(bareRes && !bareRes.ok).toBe(true);
  });
});

describe("ThisPcPanel quick-ask shortcut settings", () => {
  test("supports recording a new shortcut, displaying conflict feedback, and resetting to default", async () => {
    const { ThisPcPanel } = await import("@/components/devices/devices");
    const calls: unknown[] = [];
    let current = makeLocalState();

    const bridge: PcBridge = {
      state: async () => current,
      setLocal: async (patch) => {
        calls.push(patch);
        if (patch.quickAskShortcut === "Alt+Space") {
          current = makeLocalState({
            quickAskShortcutStatus: {
              enabled: true,
              shortcut: "CommandOrControl+Shift+Space",
              shortcutLabel: "Ctrl+Shift+Space",
              registeredShortcut: "CommandOrControl+Shift+Space",
              status: "conflict",
              conflict: true,
              attemptedShortcut: "Alt+Space",
              error:
                "快捷键 Alt+Space 已被系统或其他应用占用，已保留原快捷键 Ctrl+Shift+Space。",
            },
          });
          return current;
        }
        const nextShortcut =
          patch.quickAskShortcut ?? current.quickAskShortcut ?? "CommandOrControl+Shift+Space";
        const nextLabel =
          nextShortcut === "CommandOrControl+Alt+K"
            ? "Ctrl+Alt+K"
            : "Ctrl+Shift+Space";
        current = makeLocalState({
          quickAskEnabled: patch.quickAskEnabled ?? current.quickAskEnabled,
          quickAskShortcut: nextShortcut,
          quickAskShortcutLabel: nextLabel,
        });
        return current;
      },
      pickFolders: async () => [],
      logout: async () => false,
      onChange: () => () => {},
    };
    window.chisabotPC = bridge;

    const onLocal = mock((next: PcLocalState) => {
      current = next;
    });

    const view = render(<ThisPcPanel local={current} onLocal={onLocal} />);
    expect(view.getByTestId("quick-ask-shortcut-badge").textContent).toBe(
      "Ctrl+Shift+Space",
    );

    // Record a new shortcut
    fireEvent.click(view.getByTestId("quick-ask-shortcut-record-btn"));
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "k",
          code: "KeyK",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(calls[0]).toEqual({
      quickAskEnabled: true,
      quickAskShortcut: "CommandOrControl+Alt+K",
    });

    view.rerender(<ThisPcPanel local={current} onLocal={onLocal} />);
    expect(view.getByTestId("quick-ask-shortcut-badge").textContent).toBe(
      "Ctrl+Alt+K",
    );

    // Reset back to default
    fireEvent.click(view.getByTestId("quick-ask-shortcut-reset-btn"));
    await act(async () => {});
    expect(calls[1]).toEqual({
      quickAskEnabled: true,
      quickAskShortcut: "CommandOrControl+Shift+Space",
    });

    // Conflict warning is displayed when OS claims shortcut
    fireEvent.click(view.getByTestId("quick-ask-shortcut-record-btn"));
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: " ",
          code: "Space",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    view.rerender(<ThisPcPanel local={current} onLocal={onLocal} />);
    expect(
      view.getByTestId("quick-ask-shortcut-conflict").textContent,
    ).toContain("已被系统或其他应用占用");
  });
});

describe("QuickSpotlight dynamic shortcut & IPC prompt handoff", () => {
  test("displays configured shortcut label and delivers IPC prompt to chat composer", async () => {
    const {
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
      RouterProvider,
    } = await import("@tanstack/react-router");

    let promptListener: ((payload: PcQuickAskPrompt) => void) | null = null;
    const local = makeLocalState({
      quickAskShortcut: "CommandOrControl+Alt+K",
      quickAskShortcutLabel: "Ctrl+Alt+K",
    });

    window.chisabotPC = {
      state: async () => local,
      setLocal: async () => local,
      pickFolders: async () => [],
      logout: async () => false,
      onChange: () => () => {},
      consumeQuickAskPrompt: async () => null,
      onQuickAskPrompt: (cb) => {
        promptListener = cb;
        return () => {
          promptListener = null;
        };
      },
    };

    const quoteMod = await import("@/lib/chat/quote-event");
    const { QuickSpotlight } = await import(
      "@/components/chat/quick-spotlight"
    );

    const rootRoute = createRootRoute({
      component: () => <QuickSpotlight />,
    });
    const chatChannelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/quick-ask-test-chan",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([chatChannelRoute]),
      history: createMemoryHistory({
        initialEntries: ["/channel/quick-ask-test-chan"],
      }),
    });
    await router.load();

    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      value: new URL("http://localhost/channel/quick-ask-test-chan"),
      configurable: true,
      writable: true,
    });
    const consumed: unknown[] = [];
    const receiver = quoteMod.receiveComposerInputs({
      targetPath: "/channel/quick-ask-test-chan",
      active: () => true,
      consume: (input) => consumed.push(input),
    });

    try {
      const view = render(<RouterProvider router={router} />);
      await act(async () => {});

      act(() => {
        quoteMod.openQuickSpotlight();
      });

      expect(view.getByTestId("quick-spotlight-kbd").textContent).toBe(
        "Ctrl+Alt+K",
      );
      expect(
        view
          .getByTestId("quick-spotlight-input")
          .getAttribute("placeholder"),
      ).toBe("随手问 ChisaBot，或输入引用内容…");

      act(() => {
        promptListener?.({
          text: "分析剪贴板中的 TypeError",
          mode: "quote",
          sourceLabel: "剪贴板上下文",
        });
      });

      expect(consumed).toEqual([
        {
          kind: "quote",
          quote: {
            text: "分析剪贴板中的 TypeError",
            source: "剪贴板上下文",
          },
        },
      ]);
    } finally {
      receiver.dispose();
      Object.defineProperty(window, "location", {
        value: originalLocation,
        configurable: true,
        writable: true,
      });
    }
  });

  test("suppresses in-window keyboard shortcut when Electron global shortcut is registered, and renders all 9 shared actions without Emoji", async () => {
    const {
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
      RouterProvider,
    } = await import("@tanstack/react-router");
    const { QUICK_ASK_ACTIONS } = await import(
      "../../shared/quick-ask-actions"
    );
    const quoteMod = await import("@/lib/chat/quote-event");
    const { QuickSpotlight } = await import(
      "@/components/chat/quick-spotlight"
    );

    const registeredState = makeLocalState({
      quickAskShortcut: "CommandOrControl+Alt+K",
      quickAskShortcutLabel: "Ctrl+Alt+K",
      quickAskShortcutStatus: {
        enabled: true,
        shortcut: "CommandOrControl+Alt+K",
        shortcutLabel: "Ctrl+Alt+K",
        registeredShortcut: "CommandOrControl+Alt+K",
        status: "registered",
        conflict: false,
        error: "",
      },
    });

    window.chisabotPC = {
      state: async () => registeredState,
      setLocal: async () => registeredState,
      pickFolders: async () => [],
      logout: async () => false,
      onChange: () => () => {},
      consumeQuickAskPrompt: async () => null,
      onQuickAskPrompt: () => () => {},
    };

    const rootRoute = createRootRoute({
      component: () => <QuickSpotlight />,
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(<RouterProvider router={router} />);
    await act(async () => {});

    // Electron 全局热键已注册时，主窗内按快捷键不双触发 Web QuickSpotlight
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "k",
          code: "KeyK",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(view.queryByTestId("quick-spotlight")).toBeNull();

    // 显式事件仍可唤起，且完整渲染共享单信源的 9 项无 Emoji 动作
    act(() => {
      quoteMod.openQuickSpotlight();
    });
    expect(view.getByTestId("quick-spotlight")).toBeTruthy();
    expect(QUICK_ASK_ACTIONS.length).toBe(9);
    for (const action of QUICK_ASK_ACTIONS) {
      const btn = view.getByTestId(`spotlight-action-${action.id}`);
      expect(btn.textContent).toContain(action.title);
      expect(btn.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });
});
