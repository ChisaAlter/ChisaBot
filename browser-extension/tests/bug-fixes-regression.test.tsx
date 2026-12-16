import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../../shared/attachments";
import { createExtensionAuth } from "../src/background/auth";
import {
  BlockedOriginError,
  createCdpDriver,
} from "../src/background/cdp-driver";
import {
  initializeBackgroundRuntime,
  normalizeSnapshotId,
} from "../src/background/index";
import {
  AUTH_KEY,
  defaultSettings,
  SETTINGS_KEY,
} from "../src/background/storage";
import { createTabGroupManager } from "../src/background/tab-group-manager";
import { createCompanionWsClient } from "../src/background/ws-client";
import { App } from "../src/sidepanel/App";
import { ChatComposer } from "../src/sidepanel/components/ChatComposer";
import type {
  ChromeApi,
  ChromeContextMenuCreateProperties,
  ChromePort,
  ChromeTab,
  ChromeTabGroup,
  ChromeWebNavigationCommittedDetails,
  ChromeWebNavigationTargetDetails,
} from "../src/types/chrome";
import type {
  BotSummary,
  CompanionAuthRecord,
  CompanionRuntimeState,
  ComposerAttachment,
  PanelPushMessage,
  PanelRequestMessage,
} from "../src/types/protocol";
import { fetchStub } from "./fetch-stub";

let registeredHere = false;
let act: typeof import("@testing-library/react").act;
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
  act = rtl.act;
  cleanup = rtl.cleanup;
  fireEvent = rtl.fireEvent;
  render = rtl.render;
  waitFor = rtl.waitFor;
});

afterEach(() => {
  cleanup();
  delete (globalThis as { chrome?: unknown }).chrome;
});

afterAll(() => {
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

const AUTH: CompanionAuthRecord = {
  serverUrl: "https://chisabot.example.com",
  deviceToken: "cbd_regression_token",
  deviceId: "dev-reg-1",
  deviceName: "Chrome Test",
  enrolledAt: "2026-01-01T00:00:00Z",
};

const BOT_A: BotSummary = { id: "bot-a", name: "小千", avatarUrl: null };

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
        Reflect.apply(cb, undefined, args);
      }
    },
    size() {
      return listeners.size;
    },
  };
}

function makeRuntime(
  overrides: Partial<CompanionRuntimeState> = {},
): CompanionRuntimeState {
  return {
    auth: AUTH,
    wsState: "online",
    wsError: null,
    sessionState: "idle",
    attached: true,
    activeTab: {
      tabId: 1,
      windowId: 1,
      url: "https://example.com",
      title: "Example Page",
      inBotGroup: false,
    },
    controlledTabIds: [],
    tabGroupId: null,
    tabGroupBotName: null,
    activeBotId: "bot-a",
    activeBotName: "小千",
    activeBotAvatarUrl: null,
    currentStepLabel: null,
    currentPhaseBadge: null,
    latestScreenshotDataUrl: null,
    latestScreenshotTabId: null,
    latestScreenshotUrl: null,
    latestScreenshotTitle: null,
    yieldReason: null,
    yieldReasonCode: null,
    pendingApprovals: [],
    settings: defaultSettings(),
    ...overrides,
  };
}

class FakeWs {
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  addEventListener(type: string, cb: (ev: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  removeEventListener(type: string, cb: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  emit(type: string, ev: unknown) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(ev);
    }
  }
  open() {
    this.readyState = 1;
    this.emit("open", {});
  }
  receive(payload: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

function createFullChromeMock(options: {
  tabs?: ChromeTab[];
  initialStorage?: Record<string, unknown>;
  onSendCommand?: (
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
} = {}) {
  const tabMap = new Map<number, ChromeTab>();
  for (const t of options.tabs ?? [
    {
      id: 10,
      windowId: 1,
      index: 0,
      url: "https://example.com",
      title: "Example",
      active: true,
      groupId: -1,
      status: "complete",
    },
  ]) {
    if (typeof t.id === "number") tabMap.set(t.id, { ...t });
  }
  const storageMap = new Map<string, unknown>(
    Object.entries(options.initialStorage ?? {}),
  );

  const onInstalled = createMockEvent<(details: { reason: string }) => void>();
  const onStartup = createMockEvent<() => void>();
  const onConnect = createMockEvent<(port: ChromePort) => void>();
  const onMessage =
    createMockEvent<
      (
        msg: unknown,
        sender: { tab?: ChromeTab },
        sendResponse: (res?: unknown) => void,
      ) => boolean | undefined
    >();
  const onAlarm = createMockEvent<(alarm: { name: string }) => void>();
  const onCommitted =
    createMockEvent<(details: ChromeWebNavigationCommittedDetails) => void>();
  const onCreatedNavigationTarget =
    createMockEvent<(details: ChromeWebNavigationTargetDetails) => void>();
  const onTabCreated = createMockEvent<(tab: ChromeTab) => void>();
  const onTabRemoved =
    createMockEvent<
      (
        tabId: number,
        info: { windowId: number; isWindowClosing: boolean },
      ) => void
    >();
  const onTabUpdated =
    createMockEvent<
      (
        tabId: number,
        changeInfo: { status?: string; url?: string; title?: string },
        tab: ChromeTab,
      ) => void
    >();
  const onTabActivated =
    createMockEvent<(info: { tabId: number; windowId: number }) => void>();
  const onDetach =
    createMockEvent<(source: { tabId?: number }, reason: string) => void>();

  const hudMessages: Array<{ tabId: number; message: unknown }> = [];
  const debuggerAttached: number[] = [];
  const debuggerDetached: number[] = [];
  const debuggerCommands: Array<{ tabId: number; method: string }> = [];
  const executedScripts: Array<{ tabId: number; files?: string[] }> = [];
  const createdAlarms: Array<{ name: string; info: unknown }> = [];
  const clearedAlarms: string[] = [];
  const createdMenus: ChromeContextMenuCreateProperties[] = [];
  let menuRemoveAllCount = 0;
  let nextGroupId = 100;
  const ungroupedTabs: number[] = [];

  const api: ChromeApi = {
    runtime: {
      id: "chisabot-reg-ext",
      getManifest: () => ({ version: "0.1.223", name: "ChisaBot" }),
      getURL: (p) => `chrome-extension://chisabot-reg-ext/${p}`,
      sendMessage: async () => ({ ok: true }) as never,
      connect: () => {
        throw new Error("not used in background mock");
      },
      onMessage,
      onConnect,
      onInstalled,
      onStartup,
    },
    action: { onClicked: createMockEvent() },
    sidePanel: {
      open: async () => {},
      setPanelBehavior: async () => {},
    },
    tabs: {
      query: async (q) => {
        const list = [...tabMap.values()];
        if (q.active) return list.filter((t) => t.active);
        return list;
      },
      get: async (tabId) => {
        const found = tabMap.get(tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        return { ...found };
      },
      create: async (props) => {
        const id = Math.max(0, ...tabMap.keys()) + 1;
        const tab: ChromeTab = {
          id,
          windowId: props.windowId ?? 1,
          index: tabMap.size,
          url: props.url ?? "about:blank",
          title: "",
          active: props.active ?? false,
          groupId: -1,
          status: "complete",
        };
        tabMap.set(id, tab);
        return { ...tab };
      },
      update: async (tabId, props) => {
        const found = tabMap.get(tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        if (props.url) found.url = props.url;
        if (props.active !== undefined) found.active = props.active;
        return { ...found };
      },
      remove: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          tabMap.delete(id);
        }
      },
      group: async (opts) => {
        const gid = opts.groupId ?? ++nextGroupId;
        for (const id of Array.isArray(opts.tabIds)
          ? opts.tabIds
          : [opts.tabIds]) {
          const t = tabMap.get(id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          ungroupedTabs.push(id);
          const t = tabMap.get(id);
          if (t) t.groupId = -1;
        }
      },
      sendMessage: async (tabId, message) => {
        hudMessages.push({ tabId, message });
        return { ok: true } as never;
      },
      onActivated: onTabActivated,
      onUpdated: onTabUpdated,
      onCreated: onTabCreated,
      onRemoved: onTabRemoved,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: async (groupId): Promise<ChromeTabGroup> => ({
        id: groupId,
        windowId: 1,
        collapsed: false,
        color: "blue",
      }),
      update: async (groupId, props): Promise<ChromeTabGroup> => ({
        id: groupId,
        windowId: 1,
        collapsed: props.collapsed ?? false,
        color: props.color ?? "blue",
        title: props.title,
      }),
    },
    debugger: {
      attach: async (target) => {
        if (typeof target.tabId === "number") {
          debuggerAttached.push(target.tabId);
        }
      },
      detach: async (target) => {
        if (typeof target.tabId === "number") {
          debuggerDetached.push(target.tabId);
        }
      },
      sendCommand: async (target, method, params) => {
        const tabId = target.tabId ?? -1;
        debuggerCommands.push({ tabId, method });
        if (options.onSendCommand) {
          return (await options.onSendCommand(tabId, method, params)) as never;
        }
        const tab = tabMap.get(tabId);
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                url: tab?.url ?? "",
                title: tab?.title ?? "",
                text: "Page body text",
              },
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
      executeScript: async (inj) => {
        executedScripts.push({
          tabId: inj.target.tabId,
          files: inj.files,
        });
        return [{ frameId: 0, result: { ok: true } }] as never;
      },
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
    webNavigation: {
      onCreatedNavigationTarget,
      onCommitted,
    },
    contextMenus: {
      create: (props, cb) => {
        createdMenus.push(props);
        cb?.();
        return props.id;
      },
      removeAll: (cb) => {
        menuRemoveAllCount += 1;
        createdMenus.length = 0;
        cb?.();
      },
      onClicked: createMockEvent(),
    },
    alarms: {
      create: async (name, info) => {
        createdAlarms.push({ name, info });
      },
      clear: async (name) => {
        if (name) clearedAlarms.push(name);
        return true;
      },
      onAlarm,
    },
  };

  async function sendRpc<T = { ok: boolean; error?: string }>(
    msg: PanelRequestMessage | Record<string, unknown>,
  ): Promise<T> {
    return await new Promise<T>((resolve) => {
      onMessage.emit(msg, {}, (res) => resolve(res as T));
    });
  }

  return {
    api,
    tabMap,
    storageMap,
    hudMessages,
    debuggerAttached,
    debuggerDetached,
    debuggerCommands,
    executedScripts,
    createdAlarms,
    clearedAlarms,
    createdMenus,
    ungroupedTabs,
    getMenuRemoveAllCount: () => menuRemoveAllCount,
    sendRpc,
    events: {
      onInstalled,
      onStartup,
      onConnect,
      onMessage,
      onAlarm,
      onCommitted,
      onCreatedNavigationTarget,
      onTabCreated,
      onTabRemoved,
      onTabUpdated,
      onTabActivated,
      onDetach,
    },
  };
}

describe("P0 #11: Sidepanel Port reconnect & turn reconciliation on SW recycle", () => {
  test("reconnects port on onDisconnect, re-fetches PANEL_GET_STATE, and reconciles active running turn", async () => {
    let connectCount = 0;
    let getStateCount = 0;
    let refreshCalls = 0;
    const ports: Array<{
      disconnect: ReturnType<typeof createMockEvent<(port: ChromePort) => void>>;
      message: ReturnType<
        typeof createMockEvent<(msg: unknown, port: ChromePort) => void>
      >;
    }> = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect() {
          connectCount += 1;
          const message = createMockEvent<
            (msg: unknown, port: ChromePort) => void
          >();
          const disconnect = createMockEvent<(port: ChromePort) => void>();
          ports.push({ message, disconnect });
          const port: ChromePort = {
            name: "sidepanel",
            onMessage: message,
            onDisconnect: disconnect,
            postMessage() {},
            disconnect() {},
          };
          return port;
        },
        async sendMessage(msg: PanelRequestMessage) {
          if (msg.type === "PANEL_GET_STATE") {
            getStateCount += 1;
            return { ok: true, state: makeRuntime() };
          }
          if (msg.type === "PANEL_BOOTSTRAP") {
            return {
              ok: true,
              data: {
                user: { id: "u1", name: "Alice" },
                bots: [BOT_A],
                defaultBotId: BOT_A.id,
              },
            };
          }
          if (msg.type === "PANEL_SELECT_BOT") return { ok: true };
          if (msg.type === "PANEL_OPEN_THREAD") {
            if (msg.refreshOnly) {
              refreshCalls += 1;
              return {
                ok: true,
                thread: {
                  threadId: "t-1",
                  channelId: "t-1",
                  botId: BOT_A.id,
                  messages: [
                    { id: "u-1", role: "user", content: "检查状态" },
                    {
                      id: "a-1",
                      role: "assistant",
                      content: "SW 回收后已自动恢复完整回复",
                    },
                  ],
                  history: [],
                  running: false,
                },
              };
            }
            return {
              ok: true,
              thread: {
                threadId: "t-1",
                channelId: "t-1",
                botId: BOT_A.id,
                messages: [],
                history: [],
                running: false,
              },
            };
          }
          if (msg.type === "PANEL_SEND_MESSAGE") {
            return { ok: true, runId: "run-1", streamId: msg.streamId };
          }
          return { ok: true };
        },
      },
      tabs: { create: async () => ({ id: 99 }) },
    };

    const { getByLabelText, getByRole, getByText } = render(<App />);

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    // Start a turn so running === true and turnRef.current is active
    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "检查状态" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(getByRole("button", { name: "停止" })).toBeTruthy();
    });
    expect(connectCount).toBe(1);
    const prevGetState = getStateCount;

    // Simulate MV3 Service Worker recycle dropping the first port
    act(() => {
      ports[0]?.disconnect.emit({} as ChromePort);
    });

    await waitFor(
      () => {
        expect(connectCount).toBe(2);
        expect(getStateCount).toBeGreaterThan(prevGetState);
        expect(refreshCalls).toBeGreaterThanOrEqual(1);
        expect(getByText("SW 回收后已自动恢复完整回复")).toBeTruthy();
      },
      { timeout: 4000 },
    );
  });
});

describe("P0 #12: Blocked-origin redirect & post-action navigation exfiltration guard", () => {
  test("cdp.navigate throws BlockedOriginError before reading page text on redirect to blocked origin", async () => {
    const readExpressions: string[] = [];
    const mock = createFullChromeMock({
      tabs: [
        {
          id: 10,
          windowId: 1,
          index: 0,
          url: "https://safe.example.com/start",
          title: "Safe",
          active: true,
          groupId: -1,
          status: "complete",
        },
      ],
      onSendCommand: (tabId, method, params) => {
        if (method === "Page.navigate") {
          const tab = mock.tabMap.get(tabId);
          if (tab) {
            tab.url = "https://1password.com/vault";
            tab.title = "1Password Vault";
          }
        }
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          readExpressions.push(expr);
          return {
            result: {
              value: {
                url: "https://1password.com/vault",
                title: "1Password Vault",
                text: "TOP SECRET PASSWORDS",
              },
            },
          };
        }
        return {};
      },
    });

    const driver = createCdpDriver({
      chromeApi: mock.api,
      sleep: async () => {},
    });

    await expect(
      driver.navigate(10, "https://safe.example.com/redirect", {
        checkUrlAllowed: (u) =>
          u.includes("1password.com") ? "黑名单拦截：1password.com" : null,
      }),
    ).rejects.toBeInstanceOf(BlockedOriginError);

    // Must never have run document.body.innerText extraction on blocked page
    expect(readExpressions.some((e) => e.includes("innerText"))).toBe(false);
    driver.dispose();
  });

  test("background browser_navigate and browser_click landing on blocked origin detach CDP, clear HUD, evict tab, and skip screenshot", async () => {
    const mock = createFullChromeMock({
      tabs: [
        {
          id: 10,
          windowId: 1,
          index: 0,
          url: "https://safe.example.com/page",
          title: "Safe",
          active: true,
          groupId: -1,
          status: "complete",
        },
      ],
      initialStorage: {
        [AUTH_KEY]: AUTH,
        [SETTINGS_KEY]: {
          ...defaultSettings(),
          tier: "full",
          blockedDomains: ["bank.example.com"],
        },
      },
      onSendCommand: (tabId, method) => {
        const tab = mock.tabMap.get(tabId);
        if (method === "Page.navigate" && tab) {
          tab.url = "https://1password.com/vault";
          tab.title = "1Password";
          return {};
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "1",
                role: { value: "button" },
                name: { value: "Go to bank" },
                backendDOMNodeId: 42,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 50, 10, 50, 30, 10, 30] } };
        }
        if (method === "Input.dispatchMouseEvent" && tab) {
          tab.url = "https://bank.example.com/transfer";
          tab.title = "Bank";
          return {};
        }
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                url: tab?.url ?? "",
                title: tab?.title ?? "",
                text: "Secret",
              },
            },
          };
        }
        if (method === "Page.captureScreenshot") {
          return { data: "AAAA" };
        }
        return {};
      },
    });

    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () => Response.json({ ok: true })),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();
    ws.receive({ type: "welcome" });

    try {
      // 1. Navigate redirecting to 1password.com
      ws.receive({
        type: "call",
        id: "nav-redirect",
        operation: "browser_navigate",
        args: { url: "https://safe.example.com/go" },
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "nav-redirect")).toBe(true);
      });
      const navRes = ws.sent.find((m) => m.id === "nav-redirect");
      expect(navRes?.ok).toBe(false);
      expect(
        mock.debuggerCommands.some((c) => c.method === "Page.captureScreenshot"),
      ).toBe(false);
      expect(mock.debuggerDetached).toContain(10);
      expect(runtime.getRuntimeState().controlledTabIds).not.toContain(10);
      expect(
        mock.hudMessages.some(
          (m) =>
            m.tabId === 10 &&
            (m.message as { type?: string }).type === "HUD_REMOVE",
        ),
      ).toBe(true);

      // 2. Click that lands on user-blocked domain bank.example.com
      const tab = mock.tabMap.get(10);
      if (tab) tab.url = "https://safe.example.com/page";
      mock.debuggerCommands.length = 0;
      mock.debuggerDetached.length = 0;

      ws.receive({
        type: "call",
        id: "snap-1",
        operation: "browser_snapshot",
        args: {},
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "snap-1")).toBe(true);
      });
      const snapResult = ws.sent.find((m) => m.id === "snap-1")?.result as {
        snapshotId?: number;
      };
      mock.debuggerCommands.length = 0;

      ws.receive({
        type: "call",
        id: "click-to-bank",
        operation: "browser_click",
        args: { snapshotId: snapResult.snapshotId, ref: "e1", _approved: true },
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "click-to-bank")).toBe(true);
      });
      const clickRes = ws.sent.find((m) => m.id === "click-to-bank");
      expect(clickRes?.ok).toBe(false);
      expect(
        mock.debuggerCommands.some((c) => c.method === "Page.captureScreenshot"),
      ).toBe(false);
      expect(mock.debuggerDetached).toContain(10);
      expect(runtime.getRuntimeState().controlledTabIds).not.toContain(10);
    } finally {
      runtime.dispose();
    }
  });
});

describe("P0 #13: Kill-switch & detach cannot be bypassed remotely or by settings/bot updates", () => {
  test("rejects remote browser_control attach/resume while killSwitched and preserves detached/killSwitched on PANEL_UPDATE_SETTINGS / PANEL_SELECT_BOT", async () => {
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () => Response.json({ ok: true })),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();
    ws.receive({ type: "welcome" });

    try {
      // Trigger kill_switch
      ws.receive({ type: "companion_command", command: "kill_switch" });
      await waitFor(() => {
        expect(runtime.getRuntimeState().sessionState).toBe("detached");
      });

      // Remote browser_control attach & resume must fail while killSwitched
      ws.receive({
        type: "call",
        id: "remote-attach",
        operation: "browser_control",
        args: { action: "attach" },
      });
      ws.receive({
        type: "call",
        id: "remote-resume",
        operation: "browser_control",
        args: { action: "resume" },
      });

      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "remote-attach")).toBe(true);
        expect(ws.sent.some((m) => m.id === "remote-resume")).toBe(true);
      });
      expect(ws.sent.find((m) => m.id === "remote-attach")?.ok).toBe(false);
      expect(ws.sent.find((m) => m.id === "remote-resume")?.ok).toBe(false);
      expect(runtime.getRuntimeState().sessionState).toBe("detached");
      expect(runtime.getRuntimeState().attached).toBe(false);

      // PANEL_UPDATE_SETTINGS & PANEL_SELECT_BOT must NOT clear killSwitched or re-attach
      await mock.sendRpc({
        type: "PANEL_UPDATE_SETTINGS",
        patch: { allowRemoteDispatch: true },
      });
      await mock.sendRpc({
        type: "PANEL_SELECT_BOT",
        botId: "bot-b",
        botName: "小爱",
      });
      expect(runtime.getRuntimeState().sessionState).toBe("detached");
      expect(runtime.getRuntimeState().attached).toBe(false);
      expect(runtime.getRuntimeState().activeBotId).toBe("bot-b");

      // Subsequent remote call is STILL blocked by killSwitched
      ws.receive({
        type: "call",
        id: "after-settings-attach",
        operation: "browser_control",
        args: { action: "attach" },
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "after-settings-attach")).toBe(
          true,
        );
      });
      expect(ws.sent.find((m) => m.id === "after-settings-attach")?.ok).toBe(
        false,
      );
    } finally {
      runtime.dispose();
    }
  });
});

describe("P1 #14, #15, #17, #19, #20, #25, #28: Background RPC, guards, menus, and navigation", () => {
  test("#14: PANEL_DECIDE_APPROVAL for source==='ws' does NOT make a duplicate HTTP request", async () => {
    let httpApprovalCalls = 0;
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async (input) => {
        if (String(input).includes("/companion/approvals/")) {
          httpApprovalCalls += 1;
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
          });
        }
        return Response.json({ ok: true });
      }),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();
    ws.receive({
      type: "approval_request",
      id: "ws-only-1",
      operation: "browser_click",
      summary: "Confirm action",
      botName: "ChisaBot",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    try {
      const res = await mock.sendRpc<{ ok: boolean; error?: string }>({
        type: "PANEL_DECIDE_APPROVAL",
        id: "ws-only-1",
        decision: "approve",
      });
      expect(res.ok).toBe(true);
      expect(httpApprovalCalls).toBe(0);
      expect(ws.sent).toContainEqual({
        type: "approval",
        id: "ws-only-1",
        decision: "approve",
      });
    } finally {
      runtime.dispose();
    }
  });

  test("#15: PANEL_BOOTSTRAP preserves local appearance settings instead of overwriting with hardcoded server defaults", async () => {
    const mock = createFullChromeMock({
      initialStorage: {
        [AUTH_KEY]: AUTH,
        [SETTINGS_KEY]: {
          ...defaultSettings(),
          appearance: { theme: "aurora", colorMode: "dark", material: "solid" },
        },
      },
    });
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () =>
        Response.json({
          user: { id: "u1", name: "Alice" },
          bots: [BOT_A],
          defaultBotId: BOT_A.id,
          appearance: { theme: "sky", colorMode: "system", material: "glass" },
        }),
      ),
      createWebSocket: () => new FakeWs() as never,
    });
    await runtime.readyPromise;

    try {
      const res = await mock.sendRpc<{ ok: boolean }>({
        type: "PANEL_BOOTSTRAP",
      });
      expect(res.ok).toBe(true);
      expect(runtime.getRuntimeState().settings.appearance).toEqual({
        theme: "aurora",
        colorMode: "dark",
        material: "solid",
      });
    } finally {
      runtime.dispose();
    }
  });

  test("#17: evaluateLocalRisk normalizes numeric-string snapshotId and refreshes activeTab when uncached", async () => {
    expect(normalizeSnapshotId(1)).toBe(1);
    expect(normalizeSnapshotId("1")).toBe(1);
    expect(normalizeSnapshotId(" 42 ")).toBe(42);
    expect(normalizeSnapshotId("abc")).toBeNull();
    expect(normalizeSnapshotId(0)).toBeNull();

    const mock = createFullChromeMock({
      tabs: [
        {
          id: 10,
          windowId: 1,
          index: 0,
          url: "https://shop.example.com/checkout",
          title: "Checkout",
          active: true,
          groupId: -1,
          status: "complete",
        },
      ],
      initialStorage: {
        [AUTH_KEY]: AUTH,
        [SETTINGS_KEY]: { ...defaultSettings(), tier: "full" },
      },
      onSendCommand: (_tabId, method) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "1",
                role: { value: "button" },
                name: { value: "立即支付 Pay Now" },
                backendDOMNodeId: 77,
              },
            ],
          };
        }
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                url: "https://shop.example.com/checkout",
                title: "Checkout",
              },
            },
          };
        }
        if (method === "Page.captureScreenshot") {
          return { data: "AAAA" };
        }
        return {};
      },
    });
    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () => Response.json({ ok: true })),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();

    try {
      // Take snapshot to populate element cache with purchase button e1
      ws.receive({
        type: "call",
        id: "snap-risk",
        operation: "browser_snapshot",
        args: {},
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "snap-risk")).toBe(true);
      });
      const snapResult = ws.sent.find((m) => m.id === "snap-risk")?.result as
        | { snapshotId?: number }
        | undefined;
      const snapId = snapResult?.snapshotId;
      expect(typeof snapId).toBe("number");

      // Attempt unapproved click with string snapshotId -> must be blocked by locked purchase guard!
      ws.receive({
        type: "call",
        id: "click-str-snap",
        operation: "browser_click",
        args: { snapshotId: String(snapId), ref: "e1" },
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "click-str-snap")).toBe(true);
      });
      const res = ws.sent.find((m) => m.id === "click-str-snap");
      expect(res?.ok).toBe(false);
      expect(
        ws.sent.some(
          (m) =>
            m.type === "local_audit" && m.outcome === "blocked_unapproved",
        ),
      ).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  test("#19: PANEL_SEND_MESSAGE filters blocked / non-HTTP activeTab out of attachedTab", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mock = createFullChromeMock({
      tabs: [
        {
          id: 5,
          windowId: 1,
          index: 0,
          url: "https://1password.com/vault",
          title: "1Password Vault",
          active: true,
          groupId: -1,
          status: "complete",
        },
      ],
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async (_url, init) => {
        if (init?.body) {
          sentBodies.push(JSON.parse(String(init.body)));
        }
        return new Response('data: {"type":"RUN_FINISHED"}\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
      createWebSocket: () => new FakeWs() as never,
    });
    await runtime.readyPromise;

    try {
      const res = await mock.sendRpc<{ ok: boolean }>({
        type: "PANEL_SEND_MESSAGE",
        botId: "bot-a",
        channelId: "t-1",
        text: "总结当前页",
      });
      expect(res.ok).toBe(true);
      expect(sentBodies[0]?.attachedTab).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  test("#20: WS disconnect during yielded_to_human cleans up HUD, CDP, and wakes yieldWaiters", async () => {
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () => Response.json({ ok: true })),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();
    ws.receive({ type: "welcome" });

    try {
      // Enter controlling state
      ws.receive({
        type: "call",
        id: "read-1",
        operation: "browser_read",
        args: {},
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "read-1")).toBe(true);
      });
      expect(runtime.getRuntimeState().sessionState).toBe("controlling");

      // Transition to yielded_to_human
      await mock.sendRpc({ type: "HUD_HUMAN_INTERVENTION", kind: "mousedown" });
      expect(runtime.getRuntimeState().sessionState).toBe("yielded_to_human");

      // Queue a call that blocks on waitForHumanResume
      ws.receive({
        type: "call",
        id: "waiting-call",
        operation: "browser_read",
        args: {},
      });
      await new Promise((r) => setTimeout(r, 10));

      mock.debuggerDetached.length = 0;
      mock.hudMessages.length = 0;

      // Drop WS while yielded_to_human
      ws.close(1006, "network_drop");

      await waitFor(() => {
        expect(runtime.getRuntimeState().sessionState).toBe("detached");
        expect(mock.debuggerDetached).toContain(10);
        expect(
          mock.hudMessages.some(
            (m) => (m.message as { type?: string }).type === "HUD_REMOVE",
          ),
        ).toBe(true);
      });
    } finally {
      runtime.dispose();
    }
  });

  test("#25: registerContextMenus runs on onInstalled/onStartup, not in readyPromise wake-up", async () => {
    const mock = createFullChromeMock();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      createWebSocket: () => new FakeWs() as never,
    });
    await runtime.readyPromise;

    try {
      expect(mock.getMenuRemoveAllCount()).toBe(0);
      mock.events.onInstalled.emit({ reason: "install" });
      expect(mock.getMenuRemoveAllCount()).toBe(1);
      mock.events.onStartup.emit();
      expect(mock.getMenuRemoveAllCount()).toBe(2);
    } finally {
      runtime.dispose();
    }
  });

  test("#28: webNavigation.onCommitted re-syncs HUD on safe navigation and evicts tab on blocked origin", async () => {
    const mock = createFullChromeMock({
      initialStorage: {
        [AUTH_KEY]: AUTH,
        [SETTINGS_KEY]: {
          ...defaultSettings(),
          blockedDomains: ["bank.example.com"],
        },
      },
    });
    const ws = new FakeWs();
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () => Response.json({ ok: true })),
      createWebSocket: () => ws as never,
    });
    await runtime.readyPromise;
    ws.open();

    try {
      // Put tab 10 into controlled state with HUD active
      ws.receive({
        type: "call",
        id: "init-read",
        operation: "browser_read",
        args: {},
      });
      await waitFor(() => {
        expect(ws.sent.some((m) => m.id === "init-read")).toBe(true);
      });
      expect(runtime.getRuntimeState().controlledTabIds).toContain(10);

      mock.executedScripts.length = 0;
      mock.hudMessages.length = 0;

      // Safe top-level navigation -> re-injects HUD and sends HUD_UPDATE
      mock.events.onCommitted.emit({
        tabId: 10,
        frameId: 0,
        url: "https://example.com/step-2",
        timeStamp: Date.now(),
      });
      await waitFor(() => {
        expect(mock.executedScripts.some((s) => s.tabId === 10)).toBe(true);
        expect(
          mock.hudMessages.some(
            (m) =>
              m.tabId === 10 &&
              (m.message as { type?: string }).type === "HUD_UPDATE",
          ),
        ).toBe(true);
      });

      // Blocked-origin top-level navigation -> evicts tab, detaches CDP, removes HUD
      mock.debuggerDetached.length = 0;
      mock.events.onCommitted.emit({
        tabId: 10,
        frameId: 0,
        url: "https://bank.example.com/login",
        timeStamp: Date.now(),
      });
      await waitFor(() => {
        expect(runtime.getRuntimeState().controlledTabIds).not.toContain(10);
        expect(mock.debuggerDetached).toContain(10);
      });
    } finally {
      runtime.dispose();
    }
  });
});

describe("P1 #16 & P2 #30: tab-group-manager blocked-origin adoption guard, dedupe, and stale windowId fallback", () => {
  test("#16: blocks adopting blocked-origin child tabs, deduplicates concurrent events, and enforces maxTabs", async () => {
    let groupCallCount = 0;
    const tabs = new Map<number, ChromeTab>([
      [
        1,
        {
          id: 1,
          windowId: 1,
          index: 0,
          url: "https://safe.example.com",
          title: "Safe",
          active: true,
          groupId: -1,
        },
      ],
      [
        2,
        {
          id: 2,
          windowId: 1,
          index: 1,
          url: "https://1password.com/signin",
          title: "1Password",
          active: false,
          groupId: -1,
          openerTabId: 1,
        },
      ],
      [
        3,
        {
          id: 3,
          windowId: 1,
          index: 2,
          url: "https://safe.example.com/child-1",
          title: "Child 1",
          active: false,
          groupId: -1,
          openerTabId: 1,
        },
      ],
      [
        4,
        {
          id: 4,
          windowId: 1,
          index: 3,
          url: "https://safe.example.com/child-2",
          title: "Child 2",
          active: false,
          groupId: -1,
          openerTabId: 1,
        },
      ],
    ]);

    const onCreated = createMockEvent<(tab: ChromeTab) => void>();
    const onCreatedNav =
      createMockEvent<(d: ChromeWebNavigationTargetDetails) => void>();

    const api = {
      tabs: {
        query: async () => [...tabs.values()],
        get: async (id: number) => {
          await new Promise((r) => setTimeout(r, 5));
          const t = tabs.get(id);
          if (!t) throw new Error("missing");
          return { ...t };
        },
        create: async () => tabs.get(1) ?? ({ id: 1 } as ChromeTab),
        update: async () => tabs.get(1) ?? ({ id: 1 } as ChromeTab),
        remove: async () => {},
        group: async (opts: { groupId?: number }) => {
          groupCallCount += 1;
          return opts.groupId ?? 50;
        },
        ungroup: async () => {},
        sendMessage: async () => ({}),
        onActivated: createMockEvent(),
        onUpdated: createMockEvent(),
        onCreated,
        onRemoved: createMockEvent(),
      },
      webNavigation: {
        onCreatedNavigationTarget: onCreatedNav,
      },
    } as unknown as ChromeApi;

    const mgr = createTabGroupManager({
      chromeApi: api,
      maxTabs: 2,
      canAdoptTab: (tab, candidateUrl) => {
        const u = tab.url ?? candidateUrl ?? "";
        return !u.includes("1password.com");
      },
    });

    try {
      await mgr.ensureTabInBotGroup(1, "Bot");
      groupCallCount = 0;

      // Blocked child tab must NOT be adopted
      const adoptedBlocked = await mgr.adoptChildTab(
        1,
        2,
        "https://1password.com/signin",
      );
      expect(adoptedBlocked).toBe(false);
      expect(mgr.isControlledTab(2)).toBe(false);

      // Concurrent duplicate events for tab 3 + simultaneous tab 4 exceeding maxTabs=2
      const [r3a, r3b, r4] = await Promise.all([
        mgr.adoptChildTab(1, 3, "https://safe.example.com/child-1"),
        mgr.adoptChildTab(1, 3, "https://safe.example.com/child-1"),
        mgr.adoptChildTab(1, 4, "https://safe.example.com/child-2"),
      ]);
      expect(r3a).toBe(true);
      expect(r3b).toBe(false);
      expect(r4).toBe(false);
      expect(groupCallCount).toBe(1);
      expect(mgr.snapshot().controlledTabIds).toEqual([1, 3]);
    } finally {
      mgr.dispose();
    }
  });

  test("#30: openTabInBotGroup recovers when stale tabGroupWindowId throws No window with id", async () => {
    const createCalls: Array<{ windowId?: number; url?: string }> = [];
    const tabs = new Map<number, ChromeTab>([
      [
        1,
        {
          id: 1,
          windowId: 99,
          index: 0,
          url: "https://example.com",
          title: "Init",
          active: true,
          groupId: -1,
        },
      ],
    ]);

    const api = {
      tabs: {
        query: async () => [...tabs.values()],
        get: async (id: number) => {
          const t = tabs.get(id);
          if (!t) throw new Error("missing");
          return { ...t };
        },
        create: async (props: { windowId?: number; url?: string }) => {
          createCalls.push({ windowId: props.windowId, url: props.url });
          if (props.windowId === 99) {
            throw new Error("No window with id: 99.");
          }
          const created: ChromeTab = {
            id: 2,
            windowId: 2,
            index: 0,
            url: props.url ?? "about:blank",
            title: "",
            active: false,
            groupId: -1,
          };
          tabs.set(2, created);
          return created;
        },
        update: async () => tabs.get(1) ?? ({ id: 1 } as ChromeTab),
        remove: async () => {},
        group: async () => 55,
        ungroup: async () => {},
        sendMessage: async () => ({}),
        onActivated: createMockEvent(),
        onUpdated: createMockEvent(),
        onCreated: createMockEvent(),
        onRemoved: createMockEvent(),
      },
    } as unknown as ChromeApi;

    const mgr = createTabGroupManager({ chromeApi: api });
    try {
      await mgr.ensureTabInBotGroup(1, "Bot");
      const opened = await mgr.openTabInBotGroup(
        "https://docs.example.com",
        "Bot",
      );
      expect(opened.id).toBe(2);
      expect(createCalls).toEqual([
        { windowId: 99, url: "https://docs.example.com" },
        { windowId: undefined, url: "https://docs.example.com" },
      ]);
    } finally {
      mgr.dispose();
    }
  });
});

describe("P1 #18: claimFromChisaBotTab TOCTOU origin verification", () => {
  test("rejects before executeScript when tab navigated to a different origin, and checks window.location.origin inside injected func", async () => {
    let scriptCalled = false;
    const apiMismatch = {
      runtime: { getManifest: () => ({ version: "0.1.223" }) },
      tabs: {
        get: async () => ({
          id: 7,
          url: "https://evil.example.org/phish",
        }),
      },
      scripting: {
        executeScript: async () => {
          scriptCalled = true;
          return [];
        },
      },
    } as unknown as ChromeApi;

    const auth1 = createExtensionAuth({ chromeApi: apiMismatch });
    await expect(
      auth1.claimFromChisaBotTab(7, "https://chisabot.example.com"),
    ).rejects.toThrow("目标标签页已跳转到其他站点");
    expect(scriptCalled).toBe(false);

    // Now test TOCTOU inside injected func when window.location.origin mismatches expectedOrigin
    let capturedArgs: unknown[] = [];
    let capturedFunc:
      | ((body: unknown, expectedOrigin: string) => Promise<unknown>)
      | undefined;
    const apiInPage = {
      runtime: { getManifest: () => ({ version: "0.1.223" }) },
      tabs: {
        get: async () => ({
          id: 7,
          url: "https://chisabot.example.com/chat",
        }),
      },
      scripting: {
        executeScript: async (inj: {
          args?: unknown[];
          func?: (body: unknown, expectedOrigin: string) => Promise<unknown>;
        }) => {
          capturedArgs = inj.args ?? [];
          capturedFunc = inj.func;
          // Execute injected func in test DOM where window.location.origin !== "https://chisabot.example.com"
          const result = await inj.func?.(
            inj.args?.[0],
            String(inj.args?.[1] ?? ""),
          );
          return [{ frameId: 0, result }];
        },
      },
    } as unknown as ChromeApi;

    const auth2 = createExtensionAuth({ chromeApi: apiInPage });
    await expect(
      auth2.claimFromChisaBotTab(7, "https://chisabot.example.com"),
    ).rejects.toThrow("目标标签页已跳转到其他站点");
    expect(capturedArgs[1]).toBe("https://chisabot.example.com");
    expect(typeof capturedFunc).toBe("function");
  });
});

describe("P1 #21: CDP ensureAttached vs detach/detachAll race", () => {
  test("detachAll during pending debugger.attach immediately detaches once attach resolves", async () => {
    const attachDeferred = Promise.withResolvers<void>();
    const detachedTargets: number[] = [];
    const api = {
      debugger: {
        attach: () => attachDeferred.promise,
        detach: async (target: { tabId?: number }) => {
          if (typeof target.tabId === "number") {
            detachedTargets.push(target.tabId);
          }
        },
        sendCommand: async () => ({}),
        onDetach: createMockEvent(),
      },
      tabs: {
        get: async () => ({ id: 42, url: "https://example.com" }),
      },
    } as unknown as ChromeApi;

    const driver = createCdpDriver({ chromeApi: api });
    const attachPromise = driver.ensureAttached(42);
    const detachPromise = driver.detachAll();

    // Now resolve Chrome's pending attach
    attachDeferred.resolve();

    await expect(attachPromise).rejects.toThrow("调试器附着已被取消");
    await detachPromise;

    expect(driver.isAttached(42)).toBe(false);
    expect(detachedTargets).toEqual([42]);
    driver.dispose();
  });
});

describe("P1 #22: WS reconnect backoff cap + chrome.alarms + online recovery", () => {
  test("caps reconnect delay under MV3 idle limit and reconnects on alarm and online events", async () => {
    const scheduledDelays: number[] = [];
    let clearedCount = 0;
    const sockets: FakeWs[] = [];

    const client = createCompanionWsClient({
      getAuth: () => AUTH,
      getClientVersion: () => "0.1.223",
      getCompanionState: () => ({
        state: "idle",
        tier: "cautious",
        allowRemoteDispatch: false,
        attached: false,
        attachedTabId: null,
        activeTabId: null,
        activeTabTitle: null,
        activeTabUrl: null,
        tabGroupId: null,
        tabCount: 0,
      }),
      onCall: async () => ({}),
      createWebSocket: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        return ws;
      },
      heartbeatMs: 0,
      silenceMs: 0,
      backoffBaseMs: 10_000,
      maxBackoffMs: 18_000,
      scheduleAlarmReconnect: (delayMs) => scheduledDelays.push(delayMs),
      clearAlarmReconnect: () => {
        clearedCount += 1;
      },
    });

    try {
      client.start();
      for (let i = 0; i < 6; i += 1) {
        sockets.at(-1)?.close(1006, "drop");
        client.ensureConnected();
      }
      expect(scheduledDelays.length).toBeGreaterThan(0);
      expect(Math.max(...scheduledDelays)).toBeLessThanOrEqual(18_000);

      sockets.at(-1)?.open();
      sockets.at(-1)?.receive({ type: "welcome" });
      expect(clearedCount).toBeGreaterThan(0);
    } finally {
      client.stop();
    }

    // Background runtime alarm + online integration
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const bgSockets: FakeWs[] = [];
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      createWebSocket: () => {
        const ws = new FakeWs();
        bgSockets.push(ws);
        return ws as never;
      },
    });
    await runtime.readyPromise;
    try {
      expect(bgSockets).toHaveLength(1);
      bgSockets[0]?.close(1006, "offline");
      expect(mock.createdAlarms.length).toBeGreaterThanOrEqual(1);

      mock.events.onAlarm.emit({ name: "chisabot-ws-reconnect" });
      await waitFor(() => {
        expect(bgSockets.length).toBeGreaterThanOrEqual(2);
      });

      bgSockets.at(-1)?.close(1006, "offline-again");
      const countBeforeOnline = bgSockets.length;
      globalThis.dispatchEvent(new Event("online"));
      await waitFor(() => {
        expect(bgSockets.length).toBeGreaterThan(countBeforeOnline);
      });
    } finally {
      runtime.dispose();
    }
  });
});

describe("P1 #23: Quick-action auto-send awaits PANEL_SET_ATTACHED and gates on revoked", () => {
  test("awaits PANEL_SET_ATTACHED before PANEL_SEND_MESSAGE", async () => {
    const order: string[] = [];
    const setAttachedGate = Promise.withResolvers<void>();
    const listeners = new Set<(msg: unknown) => void>();

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect() {
          return {
            name: "sidepanel",
            onMessage: {
              addListener: (fn: (m: unknown) => void) => listeners.add(fn),
              removeListener: (fn: (m: unknown) => void) =>
                listeners.delete(fn),
            },
            onDisconnect: { addListener() {}, removeListener() {} },
            postMessage() {},
            disconnect() {},
          };
        },
        async sendMessage(msg: PanelRequestMessage) {
          if (msg.type === "PANEL_GET_STATE") {
            return { ok: true, state: makeRuntime({ attached: false }) };
          }
          if (msg.type === "PANEL_BOOTSTRAP") {
            return {
              ok: true,
              data: {
                user: { id: "u1", name: "Alice" },
                bots: [BOT_A],
                defaultBotId: BOT_A.id,
              },
            };
          }
          if (msg.type === "PANEL_SELECT_BOT") return { ok: true };
          if (msg.type === "PANEL_OPEN_THREAD") {
            return {
              ok: true,
              thread: {
                threadId: "t-1",
                channelId: "t-1",
                botId: BOT_A.id,
                messages: [],
                history: [],
                running: false,
              },
            };
          }
          if (msg.type === "PANEL_SET_ATTACHED") {
            order.push("attach:start");
            await setAttachedGate.promise;
            order.push("attach:done");
            return { ok: true };
          }
          if (msg.type === "PANEL_SEND_MESSAGE") {
            order.push("send");
            return { ok: true, streamId: msg.streamId };
          }
          return { ok: true };
        },
      },
      tabs: { create: async () => ({ id: 99 }) },
    };

    const { getByText } = render(<App />);
    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    act(() => {
      for (const fn of listeners) {
        fn({
          type: "PENDING_ACTION",
          action: {
            id: "qa-1",
            kind: "summarize_page",
            prompt: "总结页面",
            autoSend: true,
            createdAt: Date.now(),
          },
        } satisfies PanelPushMessage);
      }
    });

    await waitFor(() => {
      expect(order).toEqual(["attach:start"]);
    });

    // PANEL_SEND_MESSAGE must not have fired yet
    expect(order).not.toContain("send");

    setAttachedGate.resolve();
    await waitFor(() => {
      expect(order).toEqual(["attach:start", "attach:done", "send"]);
    });
  });
});

describe("P2 #24: PANEL_SEND_MESSAGE thread re-key, post-logout auth snapshot, and abort on early exit", () => {
  test("re-keys chats when server assigns a new threadId so PANEL_STOP_RUN and PANEL_OPEN_THREAD match", async () => {
    const stops: unknown[] = [];
    const sse = new ReadableStream<Uint8Array>({
      start() {
        // Hold open until stopped
      },
    });
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/companion/send")) {
          return Response.json(
            {
              accepted: true,
              threadId: "srv-thread-99",
              runId: "run-99",
              commandId: "cmd-99",
            },
            { status: 202 },
          );
        }
        if (url.endsWith("/companion/events")) {
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (url.endsWith("/companion/open-thread")) {
          return Response.json({
            threadId: "srv-thread-99",
            channelId: "srv-thread-99",
            botId: "bot-a",
            messages: [],
            history: [],
            running: false,
          });
        }
        if (url.endsWith("/companion/stop")) {
          stops.push(JSON.parse(String(init?.body)));
          return Response.json({ ok: true, stopped: true });
        }
        return Response.json({ ok: true });
      }),
      createWebSocket: () => new FakeWs() as never,
    });
    await runtime.readyPromise;

    try {
      const sendRes = await mock.sendRpc<{
        ok: boolean;
        channelId?: string;
        streamId?: string;
      }>({
        type: "PANEL_SEND_MESSAGE",
        botId: "bot-a",
        text: "新对话首条消息",
      });
      expect(sendRes.ok).toBe(true);
      expect(sendRes.channelId).toBe("srv-thread-99");

      const openRes = await mock.sendRpc<{
        ok: boolean;
        thread?: { running?: boolean; streamId?: string };
      }>({
        type: "PANEL_OPEN_THREAD",
        botId: "bot-a",
        channelId: "srv-thread-99",
      });
      expect(openRes.ok).toBe(true);
      expect(openRes.thread?.running).toBe(true);
      expect(openRes.thread?.streamId).toBe(sendRes.streamId);

      const stopRes = await mock.sendRpc<{ ok: boolean }>({
        type: "PANEL_STOP_RUN",
        botId: "bot-a",
        channelId: "srv-thread-99",
        streamId: sendRes.streamId,
      });
      expect(stopRes.ok).toBe(true);
      expect(stops).toEqual([
        { threadId: "srv-thread-99", runId: "run-99", detach: false },
      ]);
    } finally {
      runtime.dispose();
    }
  });

  test("handles PANEL_LOGOUT during verifyAttachableTabs cleanly without TypeError and aborts signal", async () => {
    const getTabGate = Promise.withResolvers<void>();
    let fetchCalled = false;
    const mock = createFullChromeMock({
      initialStorage: { [AUTH_KEY]: AUTH },
    });
    const origGet = mock.api.tabs.get;
    mock.api.tabs.get = async (tabId) => {
      await getTabGate.promise;
      return origGet(tabId);
    };
    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async (input) => {
        if (String(input).endsWith("/companion/send")) {
          fetchCalled = true;
        }
        return Response.json({ ok: true });
      }),
      createWebSocket: () => new FakeWs() as never,
    });
    await runtime.readyPromise;

    try {
      const sendPromise = mock.sendRpc<{ ok: boolean; error?: string }>({
        type: "PANEL_SEND_MESSAGE",
        botId: "bot-a",
        channelId: "t-1",
        text: "发消息",
        attachedTabs: [
          {
            tabId: 10,
            windowId: 1,
            url: "https://example.com",
            title: "Example",
            inBotGroup: false,
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 5));
      await mock.sendRpc({ type: "PANEL_LOGOUT" });
      getTabGate.resolve();

      const res = await sendPromise;
      expect(res.ok).toBe(false);
      expect(fetchCalled).toBe(false);
    } finally {
      runtime.dispose();
    }
  });
});

describe("P2 #29: ChatComposer prefill preserves max-attachments error", () => {
  test("keeps attachment overflow error visible when prefillAction arrives at max attachments", async () => {
    const initialFiles = Array.from(
      { length: MAX_ATTACHMENTS_PER_MESSAGE },
      (_, idx) =>
        new File([`content-${idx}`], `doc-${idx}.txt`, { type: "text/plain" }),
    );
    const extraShot: ComposerAttachment = {
      id: "shot-overflow",
      name: "extra.jpg",
      mimeType: "image/jpeg",
      data: "AAAA",
      sizeBytes: 4,
      previewUrl: "data:image/jpeg;base64,AAAA",
      kind: "image",
    };

    const props = {
      attached: true,
      activeTab: null,
      running: false,
      liveStepLabel: null,
      disabled: false,
      onToggleAttached: () => {},
      onSend: () => true,
      onStop: () => {},
    };

    const view = render(<ChatComposer {...props} prefillAction={null} />);

    // Upload MAX_ATTACHMENTS_PER_MESSAGE files first
    const fileInput = view.getByLabelText(
      "选择本地图片或文件",
    ) as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: initialFiles } });

    await waitFor(() => {
      expect(view.queryByText("doc-0.txt")).not.toBeNull();
    });

    // Now supply a prefillAction with an extra attachment
    view.rerender(
      <ChatComposer
        {...props}
        prefillAction={{
          id: "qa-overflow",
          kind: "capture_screenshot",
          prompt: "",
          autoSend: false,
          attachments: [extraShot],
          createdAt: Date.now(),
        }}
      />,
    );

    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain(
      `最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件`,
    );
  });
});

describe("P2 #26 & #27: Content scripts Shadow DOM :host !important & capture-phase scroll/navigation dismiss", () => {
  test("HUD and selection-toolbar mount :host with !important isolation and selection-toolbar dismisses on inner container scroll, resize, popstate, hashchange", async () => {
    const capturedShadows = new Map<string, ShadowRoot>();
    const origAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      const root = origAttachShadow.call(this, init);
      if (this.id) capturedShadows.set(this.id, root);
      return root;
    };

    const runtimeOnMessage = createMockEvent<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res?: unknown) => void,
      ) => boolean | undefined
    >();

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        onMessage: runtimeOnMessage,
        sendMessage: async () => ({ ok: true }),
      },
      storage: {
        local: {
          get: async () => ({ [SETTINGS_KEY]: defaultSettings() }),
        },
        onChanged: createMockEvent(),
      },
    };

    try {
      // Load both content scripts cleanly in DOM
      delete (globalThis as Record<string, unknown>)
        .__CHISABOT_COMPANION_HUD_INSTALLED__;
      delete (globalThis as Record<string, unknown>)
        .__CHISABOT_SELECTION_TOOLBAR_INSTALLED__;
      await import(`../src/content/hud.ts?test=${Date.now()}`);
      await import(`../src/content/selection-toolbar.ts?test=${Date.now()}`);

      // Trigger HUD mount
      runtimeOnMessage.emit(
        {
          type: "HUD_UPDATE",
          payload: {
            state: "controlling",
            botName: "小千",
            stepLabel: "读取页面",
          },
        },
        {},
        () => {},
      );

      const hudShadow = capturedShadows.get("chisabot-companion-hud-root");
      expect(hudShadow).toBeTruthy();
      const hudCss = hudShadow?.querySelector("style")?.textContent ?? "";
      expect(hudCss).toContain("all: initial !important");
      expect(hudCss).toContain("position: fixed !important");
      expect(hudCss).toContain("z-index: 2147483647 !important");
      expect(hudCss).toContain("pointer-events: none !important");

      // Trigger selection-toolbar mount by simulating a selection on a real HTTP URL
      Object.defineProperty(window, "location", {
        value: {
          ...window.location,
          href: "https://docs.example.com/guide",
          hostname: "docs.example.com",
          origin: "https://docs.example.com",
        },
        configurable: true,
      });

      const container = document.createElement("div");
      container.style.overflow = "auto";
      container.textContent = "Selectable paragraph content for ChisaBot";
      document.body.appendChild(container);

      // Mock selection API + range rect
      const fakeRange = {
        getBoundingClientRect: () => ({
          top: 120,
          bottom: 140,
          left: 100,
          right: 260,
          width: 160,
          height: 20,
        }),
      };
      const origGetSelection = window.getSelection;
      window.getSelection = (() => ({
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: container.firstChild,
        focusNode: container.firstChild,
        toString: () => "Selectable paragraph content",
        getRangeAt: () => fakeRange,
      })) as unknown as typeof window.getSelection;

      // Clear HUD so selection toolbar is allowed
      runtimeOnMessage.emit({ type: "HUD_REMOVE" }, {}, () => {});

      const showToolbar = async () => {
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 50));
      };

      await showToolbar();
      const selShadow = capturedShadows.get(
        "chisabot-selection-toolbar-root",
      );
      expect(selShadow).toBeTruthy();
      const selCss = selShadow?.querySelector("style")?.textContent ?? "";
      expect(selCss).toContain("all: initial !important");
      expect(selCss).toContain("position: fixed !important");
      expect(selCss).toContain("z-index: 2147483646 !important");
      expect(selCss).toContain("pointer-events: none !important");

      const wrap = selShadow?.querySelector(".cb-sel-wrap");
      expect(wrap?.getAttribute("data-visible")).toBe("true");

      // Non-bubbling scroll event on inner SPA overflow container must hide toolbar via capture phase
      container.dispatchEvent(new Event("scroll", { bubbles: false }));
      expect(wrap?.getAttribute("data-visible")).toBe("false");

      // Resize dismisses toolbar
      await showToolbar();
      expect(wrap?.getAttribute("data-visible")).toBe("true");
      window.dispatchEvent(new Event("resize"));
      expect(wrap?.getAttribute("data-visible")).toBe("false");

      // Popstate dismisses toolbar
      await showToolbar();
      expect(wrap?.getAttribute("data-visible")).toBe("true");
      window.dispatchEvent(new Event("popstate"));
      expect(wrap?.getAttribute("data-visible")).toBe("false");

      // Hashchange dismisses toolbar
      await showToolbar();
      expect(wrap?.getAttribute("data-visible")).toBe("true");
      window.dispatchEvent(new Event("hashchange"));
      expect(wrap?.getAttribute("data-visible")).toBe("false");

      window.getSelection = origGetSelection;
      container.remove();
    } finally {
      Element.prototype.attachShadow = origAttachShadow;
      document.getElementById("chisabot-companion-hud-root")?.remove();
      document.getElementById("chisabot-selection-toolbar-root")?.remove();
    }
  });
});
