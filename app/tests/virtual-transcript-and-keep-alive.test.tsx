import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h, Profiler, type ReactNode } from "react";

type TestMods = {
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  FIND_CURRENT_ATTR: typeof import("../src/components/channels/virtual-transcript").FIND_CURRENT_ATTR;
  ZERO_VIEWPORT_FALLBACK_ROWS: typeof import("../src/components/channels/virtual-transcript").ZERO_VIEWPORT_FALLBACK_ROWS;
  KeepAliveStage: typeof import("../src/components/layout/keep-alive").KeepAliveStage;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  resolveVirtualTranscript: typeof import("../src/lib/chat/virtual-transcript-flag").resolveVirtualTranscript;
  VIRTUAL_TAIL_ROWS: typeof import("../src/lib/chat/virtual-transcript").VIRTUAL_TAIL_ROWS;
};

let act: typeof import("@testing-library/react").act;
let cleanup: typeof import("@testing-library/react").cleanup;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;
let waitFor: typeof import("@testing-library/react").waitFor;

let mods: TestMods;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({ children }: { children?: ReactNode }) {
  const client = createTestClient();
  return h(
    QueryClientProvider,
    { client },
    h(mods.TooltipProvider, null, children),
  );
}

function buildMessages(count: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `长对话消息序号 #${i}${i === 0 ? " 独一无二的顶部锚点口令" : ""}`,
    } as Message);
  }
  return out;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [
    rtl,
    transcript,
    virtualMod,
    keepAlive,
    tooltip,
    flagMod,
    pureVirtual,
  ] = await Promise.all([
    import("@testing-library/react/pure"),
    import("../src/components/channels/chat-transcript"),
    import("../src/components/channels/virtual-transcript"),
    import("../src/components/layout/keep-alive"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/chat/virtual-transcript-flag"),
    import("../src/lib/chat/virtual-transcript"),
  ]);

  act = rtl.act;
  cleanup = rtl.cleanup;
  fireEvent = rtl.fireEvent;
  render = rtl.render;
  waitFor = rtl.waitFor;

  mods = {
    ChatTranscript: transcript.ChatTranscript,
    FIND_CURRENT_ATTR: virtualMod.FIND_CURRENT_ATTR,
    ZERO_VIEWPORT_FALLBACK_ROWS: virtualMod.ZERO_VIEWPORT_FALLBACK_ROWS,
    KeepAliveStage: keepAlive.KeepAliveStage,
    TooltipProvider: tooltip.TooltipProvider,
    resolveVirtualTranscript: flagMod.resolveVirtualTranscript,
    VIRTUAL_TAIL_ROWS: pureVirtual.VIRTUAL_TAIL_ROWS,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("virtualTranscript default-on & 200-message regression", () => {
  test("resolveVirtualTranscript defaults to true and honors URL/storage/build overrides", () => {
    expect(mods.resolveVirtualTranscript({})).toBe(true);
    expect(mods.resolveVirtualTranscript({ url: "0" })).toBe(false);
    expect(mods.resolveVirtualTranscript({ stored: "off" })).toBe(false);
    expect(mods.resolveVirtualTranscript({ buildDefault: "0" })).toBe(false);
    expect(mods.resolveVirtualTranscript({ url: "1", stored: "off" })).toBe(
      true,
    );
    expect(
      mods.resolveVirtualTranscript({ stored: "on", buildDefault: "0" }),
    ).toBe(true);
  });

  test("200-message transcript bounds DOM rows in zero-height viewport, keeps pinned-bottom guard, and reveals anchor #0 on Ctrl+F", async () => {
    const messages = buildMessages(200);
    const view = render(
      h(
        Providers,
        null,
        h(mods.ChatTranscript, {
          messages,
          scrollKey: "thread-200-virtual",
        }),
      ),
    );

    const host = view.getByTestId("virtual-transcript");
    const expectedVirtualRows = 200 - mods.VIRTUAL_TAIL_ROWS;
    expect(host.getAttribute("data-virtual-rows")).toBe(
      String(expectedVirtualRows),
    );

    // 无布局引擎（clientHeight === 0）下挂载有界尾窗，绝不渲染全部 197 行，也不出现 0 行白屏。
    const renderedVirtualCells = host.querySelectorAll("[data-virtual-cell]");
    expect(renderedVirtualCells.length).toBeGreaterThan(0);
    expect(renderedVirtualCells.length).toBeLessThanOrEqual(
      mods.ZERO_VIEWPORT_FALLBACK_ROWS,
    );
    expect(view.container.textContent).toContain("长对话消息序号 #199");
    expect(view.container.textContent).toContain("长对话消息序号 #196");
    expect(view.container.querySelector('[data-message-id="m-0"]')).toBeNull();

    // 锁底态 data-cb-pinned="true" 拦截反向 scrollTo({ top: 0 })。
    const viewport = view.container.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    expect(viewport).not.toBeNull();
    if (!viewport) throw new Error("expected viewport");
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      value: 4000,
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 600,
    });
    viewport.setAttribute("data-cb-pinned", "true");
    viewport.scrollTop = 3400;
    viewport.scrollTo({ top: 0 });
    expect(viewport.scrollTop).toBe(3400);

    // Ctrl+F 查找第 0 条（当前未挂载在尾窗内），触发 scrollToMessage 揭示该行并打上高亮标记。
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const findBar = await waitFor(() => view.getByTestId("transcript-find"));
    const input = findBar.querySelector("input");
    expect(input).not.toBeNull();
    if (!input) throw new Error("expected find input");
    fireEvent.change(input, { target: { value: "独一无二的顶部锚点口令" } });

    await waitFor(() => {
      expect(view.getByTestId("transcript-find-count").textContent).toBe("1/1");
      const revealed = viewport.querySelector<HTMLElement>(
        '[data-message-id="m-0"]',
      );
      expect(revealed).not.toBeNull();
      expect(revealed?.hasAttribute(mods.FIND_CURRENT_ATTR)).toBe(true);
    });
  });
});

describe("KeepAliveStage zero-sync-scan & same-key re-entry", () => {
  test("hiding a kept page performs 0 synchronous getElementsByTagName('*') calls and avoids redundant render-phase setEntries on leave/return", async () => {
    const origGetByTag = Element.prototype.getElementsByTagName;
    let wildcardScans = 0;
    Element.prototype.getElementsByTagName = function (
      this: Element,
      qualifiedName: string,
    ) {
      if (qualifiedName === "*") wildcardScans += 1;
      return origGetByTag.call(this, qualifiedName);
    };

    try {
      type Addr = { id: string; tab?: string };
      let stageCommits = 0;
      const renderTree = (address: Addr | null) =>
        h(
          Profiler,
          {
            id: "keep-alive-stage",
            onRender: () => {
              stageCommits += 1;
            },
          },
          h(mods.KeepAliveStage<Addr>, {
            address,
            evicted: () => false,
            keyOf: (a) => a.id,
            same: (a, b) => a.id === b.id && a.tab === b.tab,
            renderKept: (kept, { visible }) =>
              h(
                "div",
                {
                  "data-testid": `kept-${kept.id}`,
                  "data-shown": String(visible),
                },
                Array.from({ length: 10 }, (_, idx) =>
                  h(
                    "div",
                    { key: idx, "data-message-id": `${kept.id}-${idx}` },
                    `msg-${idx}`,
                  ),
                ),
              ),
            children: h("div", { "data-testid": "route-outlet" }, "settings"),
          }),
        );

      const view = render(renderTree({ id: "ch-1" }));
      expect(view.getByTestId("kept-ch-1").getAttribute("data-shown")).toBe(
        "true",
      );

      // 离开聊天进入设置页：零同步 getElementsByTagName("*") 扫描，且仅 1 次提交（无渲染期多余 setEntries）。
      const commitsBeforeLeave = stageCommits;
      wildcardScans = 0;
      view.rerender(renderTree(null));
      expect(wildcardScans).toBe(0);
      expect(stageCommits - commitsBeforeLeave).toBe(1);
      expect(view.getByTestId("kept-ch-1").getAttribute("data-shown")).toBe(
        "false",
      );

      // 返回同一 key 对话（新对象引用、同字段）：仅 1 次提交，零渲染期多余 setEntries。
      const commitsBeforeReturn = stageCommits;
      view.rerender(renderTree({ id: "ch-1" }));
      expect(stageCommits - commitsBeforeReturn).toBe(1);
      expect(view.getByTestId("kept-ch-1").getAttribute("data-shown")).toBe(
        "true",
      );
      expect(wildcardScans).toBe(0);
    } finally {
      Element.prototype.getElementsByTagName = origGetByTag;
    }
  });

  test("async idle node-weight sampling evicts over-budget hidden page after commit without blocking hide", async () => {
    type Addr = { id: string };
    const renderTree = (address: Addr | null) =>
      h(mods.KeepAliveStage<Addr>, {
        address,
        nodeBudget: 300,
        keyOf: (a) => a.id,
        same: (a, b) => a.id === b.id,
        renderKept: (kept) =>
          h(
            "div",
            { "data-testid": `kept-${kept.id}` },
            Array.from({ length: 12 }, (_, idx) =>
              h(
                "div",
                { key: idx, "data-message-id": `${kept.id}-${idx}` },
                `m-${idx}`,
              ),
            ),
          ),
        children: h("div", null, "route"),
      });

    const view = render(renderTree({ id: "heavy-1" }));
    expect(view.queryByTestId("kept-heavy-1")).not.toBeNull();

    // 离开页面时同步不阻塞驱逐；空闲异步采样回报权重（200 + 12*40 = 680 > 300）后驱逐。
    view.rerender(renderTree(null));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    await waitFor(() => {
      expect(view.queryByTestId("kept-heavy-1")).toBeNull();
    });
  });
});
