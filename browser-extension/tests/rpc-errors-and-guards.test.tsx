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
  CONTEXT_MENU_IDS,
  initializeBackgroundRuntime,
} from "../src/background/index";
import {
  AUTH_KEY,
  defaultSettings,
  SETTINGS_KEY,
} from "../src/background/storage";
import { App } from "../src/sidepanel/App";
import type {
  ChromeApi,
  ChromeContextMenuOnClickData,
  ChromePort,
  ChromeTab,
} from "../src/types/chrome";
import {
  type BotSummary,
  BROWSER_PERMISSION_TIERS,
  type CompanionAuthRecord,
  type CompanionRuntimeState,
  type PanelPushMessage,
  type PanelRequestMessage,
  type PendingApprovalItem,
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

const AUTH_RECORD: CompanionAuthRecord = {
  serverUrl: "https://chisabot.example.com",
  deviceToken: "cbd_test_token",
  deviceId: "dev-1",
  deviceName: "Chrome Dev",
  enrolledAt: "2026-01-01T00:00:00Z",
};

const BOT_A: BotSummary = { id: "bot-a", name: "小千", avatarUrl: null };

function makeRuntime(
  overrides: Partial<CompanionRuntimeState> = {},
): CompanionRuntimeState {
  return {
    auth: AUTH_RECORD,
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
  };
}

function createBackgroundChromeMock(
  activeTab: ChromeTab,
  initialStorage: Record<string, unknown> = {},
) {
  const storageMap = new Map<string, unknown>(Object.entries(initialStorage));
  const sidePanelOpens: Array<{ tabId?: number; windowId?: number }> = [];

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

  const api: ChromeApi = {
    runtime: {
      id: "chisabot-test-ext",
      getManifest: () => ({ version: "0.1.220", name: "ChisaBot" }),
      getURL: (p) => `chrome-extension://chisabot-test-ext/${p}`,
      sendMessage: async () => ({ ok: true }) as never,
      connect: () => {
        throw new Error("not used");
      },
      onMessage,
      onConnect,
      onInstalled,
    },
    action: { onClicked: onActionClicked },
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
      sendCommand: async () => ({}) as never,
      onDetach: createMockEvent(),
    },
    scripting: { executeScript: async () => [] },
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
        cb?.();
        return props.id;
      },
      removeAll: (cb) => {
        cb?.();
      },
      onClicked: onMenuClicked,
    },
    commands: { onCommand },
  };

  async function sendRuntimeMessage<T>(msg: PanelRequestMessage): Promise<T> {
    return await new Promise<T>((resolve) => {
      onMessage.emit(msg, {}, (res) => resolve(res as T));
    });
  }

  return {
    api,
    sidePanelOpens,
    sendRuntimeMessage,
    events: { onMenuClicked, onCommand, onConnect },
  };
}

function installPanelChromeMock(
  handler: (msg: PanelRequestMessage) => unknown | Promise<unknown>,
) {
  const sentMessages: PanelRequestMessage[] = [];
  const listeners = new Set<(msg: unknown) => void>();

  const port = {
    name: "sidepanel",
    onMessage: {
      addListener(fn: (msg: unknown) => void) {
        listeners.add(fn);
      },
      removeListener(fn: (msg: unknown) => void) {
        listeners.delete(fn);
      },
    },
    onDisconnect: {
      addListener() {},
      removeListener() {},
    },
    postMessage() {},
    disconnect() {
      listeners.clear();
    },
  };

  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      connect() {
        return port;
      },
      async sendMessage(msg: PanelRequestMessage) {
        sentMessages.push(msg);
        return await handler(msg);
      },
    },
    tabs: {
      async create() {
        return { id: 99 };
      },
    },
  };

  return {
    sentMessages,
    pushToPanel(msg: PanelPushMessage) {
      for (const listener of listeners) {
        listener(msg);
      }
    },
  };
}

describe("Background RPC error propagation and quick-action error buffering", () => {
  test("PANEL_DECIDE_APPROVAL keeps pending approval on HTTP 500 and removes it after retry succeeds", async () => {
    const tab: ChromeTab = {
      id: 10,
      windowId: 1,
      index: 0,
      url: "https://shop.example.com/checkout",
      title: "Checkout",
      active: true,
      groupId: -1,
    };
    const mock = createBackgroundChromeMock(tab, {
      [AUTH_KEY]: AUTH_RECORD,
    });

    let approvalAttempts = 0;
    const fetchImpl: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/devices/agent/companion/bootstrap")) {
        return new Response(
          JSON.stringify({
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
            pendingApprovals: [
              {
                id: "appr-500",
                operation: "browser_click",
                summary: "点击提交订单按钮（shop.example.com）",
                botName: "ChisaBot",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/devices/agent/companion/approvals/appr-500")) {
        approvalAttempts += 1;
        if (approvalAttempts === 1) {
          return new Response(JSON.stringify({ error: "服务器内部繁忙" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl,
      createWebSocket: () =>
        ({
          readyState: 3,
          send() {},
          close() {},
          addEventListener() {},
          removeEventListener() {},
        }) as never,
    });
    await runtime.readyPromise;

    try {
      const boot = await mock.sendRuntimeMessage<{ ok: boolean }>({
        type: "PANEL_BOOTSTRAP",
      });
      expect(boot.ok).toBe(true);
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(1);

      const first = await mock.sendRuntimeMessage<{
        ok: boolean;
        error?: string;
      }>({
        type: "PANEL_DECIDE_APPROVAL",
        id: "appr-500",
        decision: "approve",
      });
      expect(first.ok).toBe(false);
      expect(first.error).toContain("提交审批失败");
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(1);

      const retry = await mock.sendRuntimeMessage<{
        ok: boolean;
        error?: string;
      }>({
        type: "PANEL_DECIDE_APPROVAL",
        id: "appr-500",
        decision: "approve",
      });
      expect(retry.ok).toBe(true);
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(0);
    } finally {
      runtime.dispose();
    }
  });

  test("PANEL_DECIDE_APPROVAL checks WebSocket send success for source === 'ws' and keeps approval pending when disconnected", async () => {
    const tab: ChromeTab = {
      id: 12,
      windowId: 1,
      index: 0,
      url: "https://shop.example.com/checkout",
      title: "Checkout",
      active: true,
      groupId: -1,
    };
    const mock = createBackgroundChromeMock(tab, {
      [AUTH_KEY]: AUTH_RECORD,
    });

    type WsListener = (event?: { data?: string }) => void;
    const listeners = new Map<string, Set<WsListener>>();
    const sentPayloads: string[] = [];
    const fakeWs = {
      readyState: 1,
      send(data: string) {
        sentPayloads.push(data);
      },
      close() {
        this.readyState = 3;
      },
      addEventListener(type: string, cb: WsListener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: WsListener) {
        listeners.get(type)?.delete(cb);
      },
    };

    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl: fetchStub(async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })),
      createWebSocket: () => fakeWs as never,
    });
    await runtime.readyPromise;

    try {
      // Simulate WS open and incoming approval request from WS
      for (const cb of listeners.get("open") ?? []) cb();
      for (const cb of listeners.get("message") ?? []) {
        cb({
          data: JSON.stringify({
            type: "approval_request",
            id: "ws-appr-1",
            operation: "browser_click",
            summary: "点击确认支付按钮",
            botName: "ChisaBot",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        });
      }
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(1);
      expect(runtime.getRuntimeState().pendingApprovals[0]?.source).toBe("ws");

      // Drop WebSocket connection before deciding
      fakeWs.readyState = 3;
      const failed = await mock.sendRuntimeMessage<{
        ok: boolean;
        error?: string;
      }>({
        type: "PANEL_DECIDE_APPROVAL",
        id: "ws-appr-1",
        decision: "approve",
      });
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain("实时连接已断开");
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(1);

      // Re-open WebSocket and retry -> succeeds and clears approval
      fakeWs.readyState = 1;
      const retried = await mock.sendRuntimeMessage<{
        ok: boolean;
        error?: string;
      }>({
        type: "PANEL_DECIDE_APPROVAL",
        id: "ws-appr-1",
        decision: "approve",
      });
      expect(retried.ok).toBe(true);
      expect(runtime.getRuntimeState().pendingApprovals).toHaveLength(0);
      expect(sentPayloads.some((p) => p.includes('"id":"ws-appr-1"'))).toBe(
        true,
      );
    } finally {
      runtime.dispose();
    }
  });

  test("PANEL_UPDATE_SETTINGS saves locally first and returns syncError when server sync fails, then clears on retry", async () => {
    const tab: ChromeTab = {
      id: 11,
      windowId: 1,
      index: 0,
      url: "https://example.com",
      title: "Example",
      active: true,
      groupId: -1,
    };
    const mock = createBackgroundChromeMock(tab, {
      [AUTH_KEY]: AUTH_RECORD,
    });

    let syncAttempts = 0;
    const fetchImpl: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/devices/agent/companion/settings")) {
        syncAttempts += 1;
        if (syncAttempts === 1) {
          throw new TypeError("Failed to fetch");
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const runtime = initializeBackgroundRuntime({
      chromeApi: mock.api,
      fetchImpl,
      createWebSocket: () =>
        ({
          readyState: 3,
          send() {},
          close() {},
          addEventListener() {},
          removeEventListener() {},
        }) as never,
    });
    await runtime.readyPromise;

    try {
      const targetTier = BROWSER_PERMISSION_TIERS[0];
      const first = await mock.sendRuntimeMessage<{
        ok: boolean;
        settings?: CompanionRuntimeState["settings"];
        syncError?: string;
      }>({
        type: "PANEL_UPDATE_SETTINGS",
        patch: {
          tier: targetTier,
          blockedDomains: ["bank.example.com"],
        },
      });
      expect(first.ok).toBe(true);
      expect(first.settings?.tier).toBe(targetTier);
      expect(first.settings?.blockedDomains).toEqual(["bank.example.com"]);
      expect(runtime.getRuntimeState().settings.tier).toBe(targetTier);
      expect(first.syncError).toContain("同步到服务器失败");
      expect(first.syncError).not.toContain("Failed to fetch");

      const retry = await mock.sendRuntimeMessage<{
        ok: boolean;
        syncError?: string;
      }>({
        type: "PANEL_UPDATE_SETTINGS",
        patch: {
          tier: targetTier,
          blockedDomains: ["bank.example.com"],
        },
      });
      expect(retry.ok).toBe(true);
      expect(retry.syncError).toBeUndefined();
    } finally {
      runtime.dispose();
    }
  });

  test("quick-action screenshot on chrome:// or blocklisted domain buffers error notice and replays on sidepanel connect", async () => {
    const chromeTab: ChromeTab = {
      id: 21,
      windowId: 3,
      index: 0,
      url: "chrome://settings",
      title: "Settings",
      active: true,
      groupId: -1,
    };
    const mock = createBackgroundChromeMock(chromeTab, {
      [SETTINGS_KEY]: {
        ...defaultSettings(),
        blockedDomains: ["bank.example.com"],
      },
    });
    const runtime = initializeBackgroundRuntime({ chromeApi: mock.api });
    await runtime.readyPromise;

    try {
      mock.events.onMenuClicked.emit(
        {
          menuItemId: CONTEXT_MENU_IDS.PAGE_SCREENSHOT,
          pageUrl: chromeTab.url,
        },
        chromeTab,
      );

      await waitFor(() => {
        expect(runtime.getPendingQuickActions()).toHaveLength(1);
      });
      const firstNotice = runtime.getPendingQuickActions()[0];
      expect(firstNotice?.kind).toBe("capture_screenshot");
      expect(firstNotice?.error).toBeTruthy();

      // Also test keyboard command on a custom blocklisted domain
      const blockedTab: ChromeTab = {
        id: 22,
        windowId: 3,
        index: 1,
        url: "https://bank.example.com/transfer",
        title: "Bank",
        active: true,
        groupId: -1,
      };
      mock.events.onCommand.emit("capture-screenshot", blockedTab);

      await waitFor(() => {
        expect(runtime.getPendingQuickActions()).toHaveLength(2);
      });
      const secondNotice = runtime.getPendingQuickActions()[1];
      expect(secondNotice?.error).toContain("bank.example.com");

      // Replays buffered error notices when sidepanel connects
      const received: PanelPushMessage[] = [];
      const port: ChromePort = {
        name: "sidepanel",
        onMessage: createMockEvent(),
        onDisconnect: createMockEvent(),
        postMessage(msg) {
          received.push(msg as PanelPushMessage);
        },
        disconnect() {},
      };
      mock.events.onConnect.emit(port);

      await waitFor(() => {
        const pendingPushes = received.filter(
          (m): m is Extract<PanelPushMessage, { type: "PENDING_ACTION" }> =>
            m.type === "PENDING_ACTION",
        );
        expect(pendingPushes).toHaveLength(2);
        expect(pendingPushes[0]?.action.error).toBeTruthy();
        expect(pendingPushes[1]?.action.error).toContain("bank.example.com");
      });
    } finally {
      runtime.dispose();
    }
  });
});

describe("Sidepanel inline error UI and two-step logout guard", () => {
  test("ApprovalCard shows inline error on PANEL_DECIDE_APPROVAL failure and retries the same decision", async () => {
    const approval: PendingApprovalItem = {
      id: "appr-1",
      operation: "browser_click",
      summary: "点击提交订单按钮（shop.example.com）",
      botName: "ChisaBot",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      source: "companion",
    };

    let decideCalls = 0;
    const decisions: Array<"approve" | "deny"> = [];
    const mock = installPanelChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return {
          ok: true,
          state: makeRuntime({ pendingApprovals: [approval] }),
        };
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
      if (msg.type === "PANEL_DECIDE_APPROVAL") {
        decideCalls += 1;
        decisions.push(msg.decision);
        if (decideCalls === 1) {
          return {
            ok: false,
            error: "提交审批失败：无法连接到服务器，请重试。",
          };
        }
        mock.pushToPanel({
          type: "STATE_SNAPSHOT",
          state: makeRuntime({ pendingApprovals: [] }),
        });
        return { ok: true };
      }
      return { ok: true };
    });

    const { getByRole, getByText, queryByText } = render(<App />);

    await waitFor(() => {
      expect(getByText("点击提交订单按钮（shop.example.com）")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "批准执行" }));

    await waitFor(() => {
      expect(
        getByText("提交审批失败：无法连接到服务器，请重试。"),
      ).toBeTruthy();
    });
    expect(getByText("点击提交订单按钮（shop.example.com）")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(decideCalls).toBe(2);
      expect(decisions).toEqual(["approve", "approve"]);
      expect(queryByText("点击提交订单按钮（shop.example.com）")).toBeNull();
    });
  });

  test("SettingsPopover displays inline syncError warning and clears it on Retry sync", async () => {
    let updateCalls = 0;
    installPanelChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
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
      if (msg.type === "PANEL_UPDATE_SETTINGS") {
        updateCalls += 1;
        if (updateCalls === 1) {
          return {
            ok: true,
            settings: { ...defaultSettings(), ...msg.patch },
            syncError: "设置已在本地生效，但同步到服务器失败，请重试。",
          };
        }
        return {
          ok: true,
          settings: { ...defaultSettings(), ...msg.patch },
        };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <App />,
    );

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    fireEvent.click(getByLabelText("打开权限与外观设置"));
    const remoteToggle = getByLabelText(
      "允许从其他设备远程调用此浏览器",
    ) as HTMLInputElement;
    fireEvent.click(remoteToggle);

    await waitFor(() => {
      expect(
        getByText("设置已在本地生效，但同步到服务器失败，请重试。"),
      ).toBeTruthy();
    });
    expect(remoteToggle.checked).toBe(true);

    fireEvent.click(getByRole("button", { name: "重试同步" }));

    await waitFor(() => {
      expect(updateCalls).toBe(2);
      expect(
        queryByText("设置已在本地生效，但同步到服务器失败，请重试。"),
      ).toBeNull();
    });
  });

  test("Quick-action screenshot error notice renders dismissible banner above composer", async () => {
    const mock = installPanelChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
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
      return { ok: true };
    });

    const { getByLabelText, getByText, queryByText } = render(<App />);

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    act(() => {
      mock.pushToPanel({
        type: "PENDING_ACTION",
        action: {
          id: "qa-err-1",
          kind: "capture_screenshot",
          prompt: "",
          autoSend: false,
          error: "当前页面不支持截图，请切换到普通网页。",
          createdAt: Date.now(),
        },
      });
    });

    await waitFor(() => {
      expect(getByText("当前页面不支持截图，请切换到普通网页。")).toBeTruthy();
      expect(
        mock.sentMessages.some(
          (m) =>
            m.type === "PANEL_ACK_PENDING_ACTION" && m.actionId === "qa-err-1",
        ),
      ).toBe(true);
    });

    fireEvent.click(getByLabelText("关闭提示"));
    expect(queryByText("当前页面不支持截图，请切换到普通网页。")).toBeNull();
  });

  test("SettingsPopover logout requires two-step confirmation and resets on Escape or backdrop click", async () => {
    const mock = installPanelChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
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
      if (msg.type === "PANEL_LOGOUT") {
        return { ok: true };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, queryByRole } = render(<App />);

    await waitFor(() => {
      expect(getByLabelText("打开权限与外观设置")).toBeTruthy();
    });

    // Open settings and click logout once -> reveals inline confirm/cancel without firing PANEL_LOGOUT
    fireEvent.click(getByLabelText("打开权限与外观设置"));
    fireEvent.click(getByRole("button", { name: "退出登录并注销此设备令牌" }));
    expect(getByRole("button", { name: "确认退出" })).toBeTruthy();
    expect(getByRole("button", { name: "取消" })).toBeTruthy();
    expect(mock.sentMessages.some((m) => m.type === "PANEL_LOGOUT")).toBe(
      false,
    );

    // Cancel hides confirmation without logging out
    fireEvent.click(getByRole("button", { name: "取消" }));
    expect(queryByRole("button", { name: "确认退出" })).toBeNull();
    expect(mock.sentMessages.some((m) => m.type === "PANEL_LOGOUT")).toBe(
      false,
    );

    // Click logout again, then close with Escape -> confirmation resets on reopen
    fireEvent.click(getByRole("button", { name: "退出登录并注销此设备令牌" }));
    expect(getByRole("button", { name: "确认退出" })).toBeTruthy();
    fireEvent.keyDown(getByRole("dialog", { name: "浏览器伴侣设置" }), {
      key: "Escape",
    });
    fireEvent.click(getByLabelText("打开权限与外观设置"));
    expect(queryByRole("button", { name: "确认退出" })).toBeNull();
    expect(
      getByRole("button", { name: "退出登录并注销此设备令牌" }),
    ).toBeTruthy();

    // Click logout again, then close via backdrop click -> confirmation resets on reopen
    fireEvent.click(getByRole("button", { name: "退出登录并注销此设备令牌" }));
    expect(getByRole("button", { name: "确认退出" })).toBeTruthy();
    fireEvent.click(getByRole("dialog", { name: "浏览器伴侣设置" }));
    fireEvent.click(getByLabelText("打开权限与外观设置"));
    expect(queryByRole("button", { name: "确认退出" })).toBeNull();

    // Two explicit clicks finally trigger PANEL_LOGOUT
    fireEvent.click(getByRole("button", { name: "退出登录并注销此设备令牌" }));
    fireEvent.click(getByRole("button", { name: "确认退出" }));
    await waitFor(() => {
      expect(mock.sentMessages.some((m) => m.type === "PANEL_LOGOUT")).toBe(
        true,
      );
    });
  });
});
