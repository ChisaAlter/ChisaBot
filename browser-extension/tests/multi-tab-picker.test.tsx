import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useState } from "react";
import {
  checkExplicitTabScope,
  planSafeNavigationTarget,
} from "../src/background/call-guard";
import { createCompanionApi } from "../src/background/companion-api";
import { createTabGroupManager } from "../src/background/tab-group-manager";
import { ChatComposer } from "../src/sidepanel/components/ChatComposer";
import type { ChromeApi, ChromeTab } from "../src/types/chrome";
import type {
  OpenTabOption,
  TabContextSummary,
} from "../src/types/protocol";

let registeredHere = false;
let cleanup: typeof import("@testing-library/react").cleanup;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;
let waitFor: typeof import("@testing-library/react").waitFor;

beforeAll(async () => {
  if (typeof document === "undefined") {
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
  cleanup?.();
});

afterAll(() => {
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

function createFakeChromeForTabManager(initialTabs: ChromeTab[]) {
  const tabs = new Map<number, ChromeTab>();
  for (const tab of initialTabs) {
    if (typeof tab.id === "number") tabs.set(tab.id, { ...tab });
  }
  let groupCalls = 0;
  const removedListeners = new Set<(tabId: number) => void>();
  const updatedListeners = new Set<
    (
      tabId: number,
      changeInfo: { status?: string; url?: string; title?: string },
      tab: ChromeTab,
    ) => void
  >();

  const api = {
    tabs: {
      query: async () => [...tabs.values()],
      get: async (tabId: number) => {
        const found = tabs.get(tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        return { ...found };
      },
      group: async () => {
        groupCalls += 1;
        return 77;
      },
      update: async (tabId: number, props: { active?: boolean }) => {
        const found = tabs.get(tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        const next = { ...found, ...(props.active ? { active: true } : {}) };
        tabs.set(tabId, next);
        return next;
      },
      create: async (props: { url?: string; active?: boolean }) => {
        const id = Math.max(0, ...tabs.keys()) + 1;
        const created: ChromeTab = {
          id,
          windowId: 1,
          index: tabs.size,
          groupId: -1,
          url: props.url ?? "about:blank",
          title: "",
          active: Boolean(props.active),
        };
        tabs.set(id, created);
        return created;
      },
      remove: async (tabId: number) => {
        tabs.delete(tabId);
      },
      onActivated: {
        addListener: () => {},
        removeListener: () => {},
      },
      onUpdated: {
        addListener: (
          fn: (
            tabId: number,
            changeInfo: { status?: string; url?: string; title?: string },
            tab: ChromeTab,
          ) => void,
        ) => {
          updatedListeners.add(fn);
        },
        removeListener: (
          fn: (
            tabId: number,
            changeInfo: { status?: string; url?: string; title?: string },
            tab: ChromeTab,
          ) => void,
        ) => {
          updatedListeners.delete(fn);
        },
      },
      onCreated: {
        addListener: () => {},
        removeListener: () => {},
      },
      onRemoved: {
        addListener: (fn: (tabId: number) => void) => {
          removedListeners.add(fn);
        },
        removeListener: (fn: (tabId: number) => void) => {
          removedListeners.delete(fn);
        },
      },
    },
  } as unknown as ChromeApi;

  return {
    api,
    getGroupCalls: () => groupCalls,
    fireRemoved: (tabId: number) => {
      tabs.delete(tabId);
      for (const fn of removedListeners) fn(tabId);
    },
    fireUpdated: (tabId: number, patch: { title?: string; url?: string }) => {
      const prev = tabs.get(tabId);
      if (!prev) return;
      const next = { ...prev, ...patch };
      tabs.set(tabId, next);
      for (const fn of updatedListeners) fn(tabId, patch, next);
    },
  };
}

describe("TabGroupManager attachedTabIds isolation and pruning", () => {
  test("tracks up to 5 explicitly attached tabs without moving them into bot tab group and prunes on remove", () => {
    const fake = createFakeChromeForTabManager([
      { id: 1, windowId: 1, index: 0, groupId: -1, url: "https://a.example", title: "A", active: true },
      { id: 2, windowId: 1, index: 1, groupId: -1, url: "https://b.example", title: "B", active: false },
      { id: 3, windowId: 1, index: 2, groupId: -1, url: "https://c.example", title: "C", active: false },
    ]);
    const changes: number[][] = [];
    const manager = createTabGroupManager({
      chromeApi: fake.api,
      onChange: (snap) => changes.push(snap.attachedTabIds),
    });

    const sixTabs: TabContextSummary[] = [1, 2, 3, 4, 5, 6].map((id) => ({
      tabId: id,
      windowId: 1,
      url: `https://tab${id}.example`,
      title: `Tab ${id}`,
      inBotGroup: false,
    }));
    manager.setAttachedTabs(sixTabs);

    expect(manager.snapshot().attachedTabIds).toEqual([1, 2, 3, 4, 5]);
    expect(manager.snapshot().controlledTabIds).toEqual([]);
    expect(manager.isControlledTab(2)).toBe(false);
    expect(manager.isAttachedTab(2)).toBe(true);
    expect(fake.getGroupCalls()).toBe(0);

    fake.fireUpdated(2, { title: "B Updated" });
    expect(
      manager.snapshot().attachedTabs.find((item) => item.tabId === 2)?.title,
    ).toBe("B Updated");

    fake.fireRemoved(2);
    expect(manager.snapshot().attachedTabIds).toEqual([1, 3, 4, 5]);
    expect(manager.isAttachedTab(2)).toBe(false);
    expect(changes.at(-1)).toEqual([1, 3, 4, 5]);

    manager.dispose();
  });
});

describe("checkExplicitTabScope multi-tab enforcement", () => {
  test("allows explicitly attached tabs and rejects unselected user tabs even if active", () => {
    const snap = {
      attached: true,
      activeTab: {
        tabId: 10,
        windowId: 1,
        url: "https://active.example",
        title: "Active",
        inBotGroup: false,
      },
      attachedTabIds: [21, 22, 23],
      controlledTabIds: [50],
    };

    expect(checkExplicitTabScope(21, snap)).toEqual({ allowed: true });
    expect(checkExplicitTabScope(23, snap)).toEqual({ allowed: true });
    expect(checkExplicitTabScope(50, snap)).toEqual({ allowed: true });

    const unselectedActive = checkExplicitTabScope(10, snap);
    expect(unselectedActive.allowed).toBe(false);
    expect(unselectedActive.reason).toContain("#10");

    const unselectedOther = checkExplicitTabScope(99, snap);
    expect(unselectedOther.allowed).toBe(false);
  });

  test("still denies blocked domains and chrome:// even when tabId is in attachedTabIds", () => {
    const blockedPlan = planSafeNavigationTarget({
      targetUrl: "https://example.com",
      newTab: false,
      explicitTabId: 21,
      candidateTabId: 21,
      candidateCurrentUrl: "chrome://settings",
      tabGroupSnapshot: {
        attached: true,
        activeTab: null,
        attachedTabIds: [21],
        controlledTabIds: [],
      },
      blockedDomains: ["bank.example.com"],
    });
    expect(blockedPlan.ok).toBe(false);
    expect(blockedPlan.mode).toBe("deny");
  });
});

describe("companionApi.openMessageStream attachedTabs payload", () => {
  test("posts attachedTabs while keeping backward-compatible attachedTab", async () => {
    let postedBody: Record<string, unknown> | null = null;
    const api = createCompanionApi({
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith("/companion/send")) {
          postedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
        }
        return new Response(
          JSON.stringify({ commandId: "cmd-1", threadId: "th-1" }),
          {
            status: 202,
            headers: { "content-type": "application/json" },
          },
        );
      }) as typeof fetch,
    });

    const tabs: TabContextSummary[] = [
      {
        tabId: 101,
        windowId: 1,
        url: "https://one.example",
        title: "One",
        inBotGroup: false,
      },
      {
        tabId: 102,
        windowId: 1,
        url: "https://two.example",
        title: "Two",
        inBotGroup: false,
      },
    ];

    await api.openMessageStream(
      {
        serverUrl: "https://chisa.example",
        deviceToken: "tok",
        deviceId: "dev-1",
        deviceName: "Chrome",
        enrolledAt: "2026-01-01T00:00:00Z",
      },
      {
        botId: "bot-1",
        text: "对比这两个页面",
        attached: true,
        attachedTab: tabs[0] ?? null,
        attachedTabs: tabs,
      },
    );

    expect(postedBody).not.toBeNull();
    expect(
      (postedBody as unknown as { attachedTab: { tabId: number } }).attachedTab
        .tabId,
    ).toBe(101);
    expect(
      (
        postedBody as unknown as { attachedTabs: Array<{ tabId: number }> }
      ).attachedTabs.map((t) => t.tabId),
    ).toEqual([101, 102]);
  });
});

describe("ChatComposer multi-tab picker UI", () => {
  const sampleTabs: OpenTabOption[] = [
    {
      tabId: 1,
      windowId: 1,
      url: "https://docs.example.com/a",
      title: "产品 A 参数",
      favIconUrl: "https://docs.example.com/favicon.ico",
      inBotGroup: false,
      active: true,
      selectable: true,
    },
    {
      tabId: 2,
      windowId: 1,
      url: "https://docs.example.com/b",
      title: "产品 B 参数",
      inBotGroup: false,
      active: false,
      selectable: true,
    },
    {
      tabId: 3,
      windowId: 1,
      url: "https://docs.example.com/c",
      title: "产品 C 参数",
      inBotGroup: false,
      active: false,
      selectable: true,
    },
    {
      tabId: 4,
      windowId: 1,
      url: "https://docs.example.com/d",
      title: "产品 D 参数",
      inBotGroup: false,
      active: false,
      selectable: true,
    },
    {
      tabId: 5,
      windowId: 1,
      url: "https://docs.example.com/e",
      title: "产品 E 参数",
      inBotGroup: false,
      active: false,
      selectable: true,
    },
    {
      tabId: 6,
      windowId: 1,
      url: "https://docs.example.com/f",
      title: "产品 F 参数",
      inBotGroup: false,
      active: false,
      selectable: true,
    },
    {
      tabId: 7,
      windowId: 1,
      url: "chrome://settings",
      title: "设置",
      inBotGroup: false,
      active: false,
      selectable: false,
      disabledReason: "浏览器内部系统页禁止接管",
    },
  ];

  test("lists open tabs, enforces 5-tab cap, disables blocked tabs, removes chips, and sends attachedTabs", async () => {
    const sentPayloads: Array<{
      text: string;
      tabs?: TabContextSummary[];
    }> = [];

    function Harness() {
      const [attached, setAttached] = useState(true);
      const [attachedTabs, setAttachedTabs] = useState<TabContextSummary[]>([]);
      return (
        <ChatComposer
          attached={attached}
          activeTab={sampleTabs[0] ?? null}
          attachedTabs={attachedTabs}
          running={false}
          liveStepLabel={null}
          disabled={false}
          onToggleAttached={() => setAttached((prev) => !prev)}
          onListOpenTabs={async () => sampleTabs}
          onChangeAttachedTabs={(next) => {
            setAttachedTabs(next);
            setAttached(next.length > 0);
          }}
          onSend={(text, _attachments, tabs) => {
            sentPayloads.push({ text, tabs });
            return true;
          }}
          onStop={() => {}}
        />
      );
    }

    const { getByRole, getByLabelText, getByText, queryByText } = render(
      <Harness />,
    );

    const trigger = getByRole("button", { name: /选择附着标签页/ });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(getByText("产品 B 参数")).toBeTruthy();
    });

    // 当前页徽章与被禁用系统页原因可见
    expect(getByText("当前页")).toBeTruthy();
    const blockedRow = getByRole("checkbox", { name: /设置/ });
    expect((blockedRow as HTMLInputElement).disabled).toBe(true);
    expect(getByText("浏览器内部系统页禁止接管")).toBeTruthy();

    // 默认已附着当前页（1 个），再依次勾选 B、C、D、E 达到 5 个上限
    fireEvent.click(getByRole("checkbox", { name: /产品 B 参数/ }));
    fireEvent.click(getByRole("checkbox", { name: /产品 C 参数/ }));
    fireEvent.click(getByRole("checkbox", { name: /产品 D 参数/ }));
    fireEvent.click(getByRole("checkbox", { name: /产品 E 参数/ }));

    expect(getByText("5 / 5")).toBeTruthy();
    const sixthRow = getByRole("checkbox", { name: /产品 F 参数/ });
    expect((sixthRow as HTMLInputElement).disabled).toBe(true);

    // 移除芯片 B 后变为 4 个，且第 6 个标签解除禁用
    fireEvent.click(getByRole("button", { name: "移除标签页 产品 B 参数" }));
    expect(getByText("4 / 5")).toBeTruthy();
    expect(
      (getByRole("checkbox", { name: /产品 F 参数/ }) as HTMLInputElement)
        .disabled,
    ).toBe(false);

    // 关闭弹层并发送消息，核验 attachedTabs 携带 4 个所选标签
    fireEvent.keyDown(document, { key: "Escape" });
    expect(queryByText("4 / 5")).toBeNull();

    const textarea = getByLabelText("输入消息");
    fireEvent.change(textarea, { target: { value: "帮我对比这四个产品" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.tabs?.map((t) => t.tabId)).toEqual([1, 3, 4, 5]);
  });
});
