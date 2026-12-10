import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createCdpDriver,
  MAX_FULL_PAGE_HEIGHT,
} from "../src/background/cdp-driver";
import {
  CONTEXT_MENU_IDS,
  initializeBackgroundRuntime,
  registerContextMenus,
} from "../src/background/index";
import { defaultSettings } from "../src/background/storage";
import {
  buildSelectionActionPrompt,
  computeToolbarPosition,
  isHttpPageUrl,
  isPasswordInputElement,
  isSelectionToolbarAllowed,
  normalizeSelectionText,
} from "../src/content/selection-toolbar-logic";
import { ChatComposer } from "../src/sidepanel/components/ChatComposer";
import { SettingsPopover } from "../src/sidepanel/components/SettingsPopover";
import type {
  ChromeApi,
  ChromeContextMenuCreateProperties,
  ChromeContextMenuOnClickData,
  ChromePort,
  ChromeTab,
} from "../src/types/chrome";
import type {
  ComposerAttachment,
  PanelPushMessage,
} from "../src/types/protocol";

let registeredHere = false;
let cleanup: typeof import("@testing-library/react").cleanup;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;
let waitFor: typeof import("@testing-library/react").waitFor;

beforeAll(async () => {
  if (typeof window === "undefined") {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  const rtl = await import("@testing-library/react");
  cleanup = rtl.cleanup;
  fireEvent = rtl.fireEvent;
  render = rtl.render;
  waitFor = rtl.waitFor;
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

function createMockEvent<T extends (...args: never[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener(cb: T) {
      listeners.add(cb);
    },
    removeListener(cb: T) {
      listeners.delete(cb);
    },
    hasListener(cb: T) {
      return listeners.has(cb);
    },
    emit(...args: Parameters<T>) {
      for (const cb of [...listeners]) {
        (cb as (...a: unknown[]) => void)(...args);
      }
    },
    size() {
      return listeners.size;
    },
  };
}

function createMockChrome(activeTab: ChromeTab) {
  const storageMap = new Map<string, unknown>();
  const createdMenus: ChromeContextMenuCreateProperties[] = [];
  const sidePanelOpens: Array<{ tabId?: number; windowId?: number }> = [];
  const debuggerCalls: Array<{
    tabId: number;
    method: string;
    params?: Record<string, unknown>;
  }> = [];

  const onInstalled = createMockEvent<(details: { reason: string }) => void>();
  const onActionClicked = createMockEvent<(tab: ChromeTab) => void>();
  const onMenuClicked =
    createMockEvent<
      (info: ChromeContextMenuOnClickData, tab?: ChromeTab) => void
    >();
  const onCommand =
    createMockEvent<(command: string, tab?: ChromeTab) => void>();
  const onConnect = createMockEvent<(port: ChromePort) => void>();
  const onMessage =
    createMockEvent<
      (
        msg: unknown,
        sender: { tab?: ChromeTab },
        sendResponse: (res?: unknown) => void,
      ) => boolean | undefined
    >();
  const onDetach =
    createMockEvent<(source: { tabId?: number }, reason: string) => void>();

  const api: ChromeApi = {
    runtime: {
      id: "chisabot-test-ext",
      getManifest: () => ({ version: "0.1.219", name: "ChisaBot" }),
      getURL: (p) => `chrome-extension://chisabot-test-ext/${p}`,
      sendMessage: async () => ({ ok: true }) as never,
      connect: () => {
        throw new Error("not used in background mock");
      },
      onMessage,
      onConnect,
      onInstalled,
    },
    action: {
      onClicked: onActionClicked,
    },
    sidePanel: {
      open: async (opts) => {
        sidePanelOpens.push(opts);
      },
      setPanelBehavior: async () => {},
    },
    tabs: {
      query: async () => [activeTab],
      get: async () => activeTab,
      create: async (props) => ({ ...activeTab, url: props.url }),
      update: async () => activeTab,
      remove: async () => {},
      group: async () => 1,
      ungroup: async () => {},
      sendMessage: async () => ({ ok: true }) as never,
      onActivated: createMockEvent(),
      onUpdated: createMockEvent(),
      onCreated: createMockEvent(),
      onRemoved: createMockEvent(),
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method, params) => {
        debuggerCalls.push({
          tabId: target.tabId ?? -1,
          method,
          params,
        });
        if (method === "Page.getLayoutMetrics") {
          return {
            visualViewport: { clientWidth: 1280, clientHeight: 800 },
            cssContentSize: { width: 1280, height: 24_000 },
          } as never;
        }
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: { url: activeTab.url ?? "", title: activeTab.title ?? "" },
            },
          } as never;
        }
        if (method === "Page.captureScreenshot") {
          return {
            data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
          } as never;
        }
        return {} as never;
      },
      onDetach,
    },
    scripting: {
      executeScript: async () => [],
    },
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === "string") {
            return { [keys]: storageMap.get(keys) };
          }
          return Object.fromEntries(storageMap.entries());
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) {
            storageMap.set(k, v);
          }
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            storageMap.delete(k);
          }
        },
        clear: async () => {
          storageMap.clear();
        },
      },
    },
    contextMenus: {
      create: (props, cb) => {
        createdMenus.push(props);
        cb?.();
        return props.id;
      },
      removeAll: (cb) => {
        createdMenus.length = 0;
        cb?.();
      },
      onClicked: onMenuClicked,
    },
    commands: {
      onCommand,
    },
  };

  return {
    api,
    createdMenus,
    sidePanelOpens,
    debuggerCalls,
    events: {
      onInstalled,
      onMenuClicked,
      onCommand,
      onConnect,
      onMessage,
    },
  };
}

describe("Selection toolbar policy and positioning logic", () => {
  test("respects HTTP/HTTPS, blockedDomains, disabledDomains, global toggle, and HUD active state", () => {
    expect(isHttpPageUrl("https://docs.example.dev/guide")).toBe(true);
    expect(isHttpPageUrl("chrome://extensions")).toBe(false);
    expect(isHttpPageUrl("file:///tmp/test.html")).toBe(false);

    expect(
      isSelectionToolbarAllowed({
        url: "https://docs.example.dev/guide",
        selectionToolbarEnabled: true,
        blockedDomains: ["bank.example.com"],
        disabledDomains: [],
        hudActive: false,
      }),
    ).toBe(true);

    expect(
      isSelectionToolbarAllowed({
        url: "https://bank.example.com/login",
        selectionToolbarEnabled: true,
        blockedDomains: ["bank.example.com"],
        disabledDomains: [],
        hudActive: false,
      }),
    ).toBe(false);

    expect(
      isSelectionToolbarAllowed({
        url: "https://docs.example.dev/guide",
        selectionToolbarEnabled: true,
        blockedDomains: [],
        disabledDomains: ["docs.example.dev"],
        hudActive: false,
      }),
    ).toBe(false);

    expect(
      isSelectionToolbarAllowed({
        url: "https://docs.example.dev/guide",
        selectionToolbarEnabled: false,
        blockedDomains: [],
        disabledDomains: [],
        hudActive: false,
      }),
    ).toBe(false);

    expect(
      isSelectionToolbarAllowed({
        url: "https://docs.example.dev/guide",
        selectionToolbarEnabled: true,
        blockedDomains: [],
        disabledDomains: [],
        hudActive: true,
      }),
    ).toBe(false);
  });

  test("detects password inputs and normalizes selection text", () => {
    const pw = document.createElement("input");
    pw.type = "password";
    const textInput = document.createElement("input");
    textInput.type = "text";

    expect(isPasswordInputElement(pw)).toBe(true);
    expect(isPasswordInputElement(textInput)).toBe(false);
    expect(normalizeSelectionText("   a ")).toBeNull();
    expect(normalizeSelectionText("  Hello   world  ")).toBe("Hello world");
  });

  test("computes clamped floating toolbar coordinates and builds prompts", () => {
    const above = computeToolbarPosition({
      selectionRect: {
        top: 200,
        bottom: 224,
        left: 300,
        right: 500,
        width: 200,
        height: 24,
      },
      viewportWidth: 1280,
      viewportHeight: 800,
      toolbarWidth: 260,
      toolbarHeight: 36,
    });
    expect(above.placement).toBe("above");
    expect(above.top).toBe(154);

    const below = computeToolbarPosition({
      selectionRect: {
        top: 10,
        bottom: 34,
        left: 10,
        right: 110,
        width: 100,
        height: 24,
      },
      viewportWidth: 1280,
      viewportHeight: 800,
      toolbarWidth: 260,
      toolbarHeight: 36,
    });
    expect(below.placement).toBe("below");
    expect(below.left).toBe(10);

    expect(
      buildSelectionActionPrompt("summarize_selection", "hello").autoSend,
    ).toBe(true);
    expect(buildSelectionActionPrompt("ask_selection", "hello").autoSend).toBe(
      false,
    );
  });
});

describe("Background menus, commands, pending-action handoff, and full-page CDP capture", () => {
  test("registers parent menu with selection and page items and queues actions until sidepanel connects", async () => {
    const tab: ChromeTab = {
      id: 42,
      windowId: 7,
      index: 0,
      url: "https://docs.example.dev/streaming-engine",
      title: "Streaming Engine",
      active: true,
      groupId: -1,
    };
    const mock = createMockChrome(tab);
    const runtime = initializeBackgroundRuntime({ chromeApi: mock.api });
    await runtime.readyPromise;

    // Top-level synchronous listeners registered
    expect(mock.events.onMenuClicked.size()).toBe(1);
    expect(mock.events.onCommand.size()).toBe(1);
    expect(mock.events.onInstalled.size()).toBe(1);

    // Context menu structure
    registerContextMenus(mock.api);
    const menuIds = mock.createdMenus.map((m) => m.id);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.ROOT);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.SEL_SUMMARIZE);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.SEL_EXPLAIN);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.SEL_TRANSLATE);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.SEL_ASK);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.PAGE_SUMMARIZE);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.PAGE_SCREENSHOT);
    expect(menuIds).toContain(CONTEXT_MENU_IDS.PAGE_OPEN);

    // Trigger context menu while sidepanel is closed
    mock.events.onMenuClicked.emit(
      {
        menuItemId: CONTEXT_MENU_IDS.SEL_SUMMARIZE,
        selectionText:
          "Adaptive backpressure signal across WatermarkController",
        pageUrl: tab.url,
      },
      tab,
    );

    // Side panel opened synchronously with tab.windowId
    expect(mock.sidePanelOpens).toEqual([{ windowId: 7 }]);

    await waitFor(() => {
      expect(runtime.getPendingQuickActions().length).toBe(1);
    });

    // Connect sidepanel port -> pending action delivered immediately
    const received: PanelPushMessage[] = [];
    const port: ChromePort = {
      name: "sidepanel",
      postMessage: (m) => received.push(m as PanelPushMessage),
      disconnect: () => {},
      onMessage: createMockEvent(),
      onDisconnect: createMockEvent(),
    };
    mock.events.onConnect.emit(port);

    await waitFor(() => {
      expect(received.some((m) => m.type === "PENDING_ACTION")).toBe(true);
    });

    const pushed = received.find(
      (m): m is Extract<PanelPushMessage, { type: "PENDING_ACTION" }> =>
        m.type === "PENDING_ACTION",
    );
    expect(pushed?.action.kind).toBe("summarize_selection");
    expect(pushed?.action.autoSend).toBe(true);

    // Trigger keyboard command summarize-page
    mock.events.onCommand.emit("summarize-page", tab);
    await waitFor(() => {
      expect(
        received.some(
          (m) =>
            m.type === "PENDING_ACTION" && m.action.kind === "summarize_page",
        ),
      ).toBe(true);
    });

    runtime.dispose();
  });

  test("cdp-driver screenshot supports fullPage with captureBeyondViewport and height clamping", async () => {
    const tab: ChromeTab = {
      id: 99,
      windowId: 1,
      index: 0,
      url: "https://docs.example.dev/long-doc",
      title: "Long Doc",
      active: true,
      groupId: -1,
    };
    const mock = createMockChrome(tab);
    const driver = createCdpDriver({ chromeApi: mock.api });

    const shot = await driver.screenshot(99, { fullPage: true, quality: 75 });
    expect(shot.fullPage).toBe(true);
    expect(shot.truncated).toBe(true);
    expect(shot.height).toBe(MAX_FULL_PAGE_HEIGHT);

    const captureCall = mock.debuggerCalls.find(
      (c) => c.method === "Page.captureScreenshot",
    );
    expect(captureCall?.params?.captureBeyondViewport).toBe(true);
    expect((captureCall?.params?.clip as { height?: number })?.height).toBe(
      MAX_FULL_PAGE_HEIGHT,
    );

    driver.dispose();
  });
});

describe("ChatComposer uploads, clipboard paste, screenshot popover, and SettingsPopover toggle", () => {
  test("supports manual screenshot popover (viewport & full page), preview removal, and sending with attachments", async () => {
    const sent: Array<{ text: string; attachments?: ComposerAttachment[] }> =
      [];
    const captureModes: string[] = [];

    const { getByLabelText, getByRole, queryByText } = render(
      <ChatComposer
        attached={true}
        activeTab={{
          tabId: 1,
          windowId: 1,
          url: "https://docs.example.dev",
          title: "Streaming Engine",
          inBotGroup: false,
        }}
        running={false}
        liveStepLabel={null}
        disabled={false}
        onToggleAttached={() => {}}
        onCaptureScreenshot={async (mode) => {
          captureModes.push(mode);
          return {
            id: `shot-${mode}`,
            name: mode === "full_page" ? "整页截图.jpg" : "可见区域截图.jpg",
            mimeType: "image/jpeg",
            data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
            sizeBytes: 4,
            previewUrl: "data:image/jpeg;base64,/9j/2Q==",
            kind: "image",
          };
        }}
        onSend={(text, attachments) => {
          sent.push({ text, attachments });
          return true;
        }}
        onStop={() => {}}
      />,
    );

    // Open screenshot popover and pick Full Page
    fireEvent.click(getByLabelText("截取当前网页"));
    const fullPageBtn = getByRole("menuitem", { name: /截取整页/ });
    fireEvent.click(fullPageBtn);

    await waitFor(() => {
      expect(captureModes).toEqual(["full_page"]);
      expect(queryByText("整页截图.jpg")).not.toBeNull();
    });

    // Send with attachment and prompt
    const textarea = getByLabelText("输入消息");
    fireEvent.change(textarea, { target: { value: "帮我分析这张整页截图" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(sent.length).toBe(1);
    expect(sent[0]?.text).toBe("帮我分析这张整页截图");
    expect(sent[0]?.attachments?.length).toBe(1);
    expect(sent[0]?.attachments?.[0]?.name).toBe("整页截图.jpg");
  });

  test("rejects SVG image upload and allows toggling selection toolbar in SettingsPopover", async () => {
    const { getByLabelText, findByRole } = render(
      <ChatComposer
        attached={true}
        activeTab={null}
        running={false}
        liveStepLabel={null}
        disabled={false}
        onToggleAttached={() => {}}
        onSend={() => true}
        onStop={() => {}}
      />,
    );

    const fileInput = getByLabelText("选择本地图片或文件") as HTMLInputElement;
    const svgFile = new File(["<svg></svg>"], "icon.svg", {
      type: "image/svg+xml",
    });
    fireEvent.change(fileInput, { target: { files: [svgFile] } });

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("SVG");

    cleanup();

    const patches: Array<Record<string, unknown>> = [];
    const settings = {
      ...defaultSettings(),
      selectionToolbarEnabled: true,
      selectionToolbarDisabledDomains: ["example.com"],
    };

    const settingsView = render(
      <SettingsPopover
        open={true}
        auth={null}
        settings={settings}
        onClose={() => {}}
        onUpdateSettings={(patch) =>
          patches.push(patch as Record<string, unknown>)
        }
        onLogout={() => {}}
      />,
    );

    const toggle = settingsView.getByLabelText("启用划词快捷工具栏");
    fireEvent.click(toggle);
    expect(patches[0]).toEqual({ selectionToolbarEnabled: false });

    const removeDomainBtn = settingsView.getByLabelText(
      "重新启用划词工具栏 example.com",
    );
    fireEvent.click(removeDomainBtn);
    expect(patches[1]).toEqual({ selectionToolbarDisabledDomains: [] });
  });
});
