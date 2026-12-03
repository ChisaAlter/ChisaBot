import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { memo, type ReactNode, useState } from "react";
import { ModelPicker } from "@/components/agents/model-picker";
import { ComposerDock } from "@/components/channels/composer/dock";
import { ThemeProvider, useTheme } from "@/components/theme-provider";
import {
  ConversationScopeProvider,
  useConversationScope,
} from "@/lib/chat/conversation-scope";
import {
  flushUiMemory,
  resetUiMemory,
  setThreadUi,
  UI_MEMORY_KEY,
} from "@/lib/chat/ui-memory";
import {
  ActiveBotProvider,
  useActiveBot,
  useActiveBotId,
  useDeclaredBotId,
} from "@/lib/conversations/active-bot";
import {
  RichUiProvider,
  useRichActions,
} from "@/lib/conversations/json-render/rich-context";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { useThreadActivity } from "@/lib/conversations/thread-activity";
import { settleReactWork } from "./settle-react-work";

/**
 * 渲染稳定性与零抖动护栏：
 * - ActiveBotProvider / ConversationScopeProvider / ThemeProvider / RichUiProvider 稳定 Context 引用，不击穿 memo；
 * - useThreadActivity 返回稳定句柄引用，不击穿 useExternalConnection 守卫；
 * - ComposerDock 拖拽过程直写 DOM，仅 pointerup 提交一次 React state；
 * - ui-memory 合并写盘并在 pagehide 时兜底落盘。
 */

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

beforeEach(() => {
  resetUiMemory();
  window.localStorage.clear();
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

test("ActiveBotProvider 父级重渲不穿透 memo 消费者，且不引发 useActiveBot 重建", () => {
  let idConsumerRenders = 0;
  let declaredConsumerRenders = 0;
  const seenBotIds: string[] = [];

  const IdConsumer = memo(function IdConsumer() {
    idConsumerRenders++;
    const botId = useActiveBotId();
    seenBotIds.push(botId);
    return <span data-testid="active-id">{botId}</span>;
  });

  const DeclaredConsumer = memo(function DeclaredConsumer() {
    declaredConsumerRenders++;
    const declared = useDeclaredBotId();
    return <span data-testid="declared-id">{declared ?? "none"}</span>;
  });

  const Surface = memo(function Surface({ botId }: { botId: string }) {
    useActiveBot(botId);
    return null;
  });

  function Host({ tick, botId }: { tick: number; botId: string }) {
    return (
      <div data-tick={tick}>
        <ActiveBotProvider>
          <Surface botId={botId} />
          <IdConsumer />
          <DeclaredConsumer />
        </ActiveBotProvider>
      </div>
    );
  }

  const view = render(<Host botId="bot-alpha" tick={0} />);
  expect(view.getByTestId("active-id").textContent).toBe("bot-alpha");
  expect(view.getByTestId("declared-id").textContent).toBe("bot-alpha");
  const baseIdRenders = idConsumerRenders;
  const baseDeclaredRenders = declaredConsumerRenders;

  // 父组件因路由或壳层状态重渲多次，botId 不变：memo 消费者必须 0 次额外重渲。
  view.rerender(<Host botId="bot-alpha" tick={1} />);
  view.rerender(<Host botId="bot-alpha" tick={2} />);
  expect(idConsumerRenders).toBe(baseIdRenders);
  expect(declaredConsumerRenders).toBe(baseDeclaredRenders);
  expect(seenBotIds.at(-1)).toBe("bot-alpha");

  // botId 真正变化时，消费者正确更新。
  view.rerender(<Host botId="bot-beta" tick={3} />);
  expect(view.getByTestId("active-id").textContent).toBe("bot-beta");
  expect(view.getByTestId("declared-id").textContent).toBe("bot-beta");
});

test("ConversationScopeProvider 标量字段未变时稳定 Context 引用，不穿透 memo 子树", () => {
  let renders = 0;
  const scopes: Array<ReturnType<typeof useConversationScope>> = [];

  const Consumer = memo(function Consumer() {
    renders++;
    const scope = useConversationScope();
    scopes.push(scope);
    return <span data-testid="scope">{scope?.threadId}</span>;
  });

  function Host({
    tick,
    threadId,
    agentId,
    botId,
  }: {
    tick: number;
    threadId: string;
    agentId: string;
    botId?: string;
  }) {
    return (
      <div data-tick={tick}>
        <ConversationScopeProvider
          agentId={agentId}
          botId={botId}
          threadId={threadId}
        >
          <Consumer />
        </ConversationScopeProvider>
      </div>
    );
  }

  const view = render(
    <Host agentId="agent-1" botId="bot-1" threadId="thread-1" tick={0} />,
  );
  expect(renders).toBe(1);

  view.rerender(
    <Host agentId="agent-1" botId="bot-1" threadId="thread-1" tick={1} />,
  );
  view.rerender(
    <Host agentId="agent-1" botId="bot-1" threadId="thread-1" tick={2} />,
  );
  expect(renders).toBe(1);

  view.rerender(
    <Host agentId="agent-1" botId="bot-1" threadId="thread-2" tick={3} />,
  );
  expect(renders).toBe(2);
  expect(scopes[0]).not.toBe(scopes[1]);
  expect(view.getByTestId("scope").textContent).toBe("thread-2");
});

test("useThreadActivity 宿主多次重渲染时返回对象引用恒定", () => {
  const handles: Array<ReturnType<typeof useThreadActivity>> = [];

  function Probe({ tick }: { tick: number }) {
    const handle = useThreadActivity("bot-1", "thread-1");
    handles.push(handle);
    return <div data-tick={tick} />;
  }

  const view = render(<Probe tick={0} />);
  view.rerender(<Probe tick={1} />);
  view.rerender(<Probe tick={2} />);

  expect(handles.length).toBe(3);
  expect(Object.is(handles[0], handles[1])).toBe(true);
  expect(Object.is(handles[1], handles[2])).toBe(true);
});

test("ThemeProvider 与 RichUiProvider 稳定 Context 引用，不击穿 memo 消费者", () => {
  let themeRenders = 0;
  let richRenders = 0;
  const ask = () => {};

  const ThemeConsumer = memo(function ThemeConsumer() {
    themeRenders++;
    const { dark } = useTheme();
    return <span>{dark ? "dark" : "light"}</span>;
  });

  const RichConsumer = memo(function RichConsumer() {
    richRenders++;
    const actions = useRichActions();
    return <span>{actions.surface}</span>;
  });

  function Host({ tick, children }: { tick: number; children?: ReactNode }) {
    return (
      <div data-tick={tick}>
        <ThemeProvider>
          <ThemeConsumer />
          <RichUiProvider value={{ surface: "panel", ask }}>
            <RichConsumer />
          </RichUiProvider>
          {children}
        </ThemeProvider>
      </div>
    );
  }

  const view = render(<Host tick={0} />);
  expect(themeRenders).toBe(1);
  expect(richRenders).toBe(1);

  view.rerender(<Host tick={1} />);
  view.rerender(<Host tick={2} />);
  expect(themeRenders).toBe(1);
  expect(richRenders).toBe(1);
});

test("ComposerDock 拖拽过程直写 DOM 不重渲子树，仅 pointerup 提交一次状态并持久化", () => {
  let childRenders = 0;
  const Child = memo(function Child() {
    childRenders++;
    return <div className="composer-frame">{"editor"}</div>;
  });

  function Host() {
    const [n, setN] = useState(0);
    return (
      <div style={{ position: "relative", width: 1000, height: 800 }}>
        <button onClick={() => setN((v) => v + 1)} type="button">
          {n}
        </button>
        <ComposerDock>
          <Child />
        </ComposerDock>
      </div>
    );
  }

  const view = render(<Host />);
  const box = view.container.querySelector(".chat-composer-box");
  const handle = view.container.querySelector(".chat-dock-e");
  expect(box).not.toBeNull();
  expect(handle).not.toBeNull();

  if (
    !(box instanceof HTMLDivElement) ||
    !(handle instanceof HTMLSpanElement)
  ) {
    throw new Error("ComposerDock DOM missing");
  }

  const pane = box.parentElement;
  if (!pane) throw new Error("pane missing");
  pane.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  box.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 680,
      right: 700,
      bottom: 780,
      width: 600,
      height: 100,
      x: 100,
      y: 680,
      toJSON: () => ({}),
    }) as DOMRect;

  const beforeDragRenders = childRenders;

  act(() => {
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 1,
      clientX: 700,
      clientY: 730,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 1,
      clientX: 740,
      clientY: 730,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 1,
      clientX: 780,
      clientY: 730,
    });
  });

  // 拖拽中直写 DOM 样式，不触发 React 重渲染，且尚未写入 localStorage。
  expect(box.style.width).toBe("680px");
  expect(childRenders).toBe(beforeDragRenders);
  expect(window.localStorage.getItem("chisabot.composer-dock")).toBeNull();

  act(() => {
    fireEvent.pointerUp(handle, {
      pointerId: 1,
      clientX: 780,
      clientY: 730,
    });
  });

  const saved = window.localStorage.getItem("chisabot.composer-dock");
  expect(saved).not.toBeNull();
  const parsed = JSON.parse(saved ?? "{}") as {
    v?: number;
    wide?: { w?: number };
  };
  expect(parsed.v).toBe(2);
  expect(parsed.wide?.w).toBe(680);
});

test("ui-memory 合并写盘延迟生效，pagehide 兜底落盘", () => {
  setThreadUi("ch_defer", { draft: [{ type: "text", text: "草稿内容" }] });
  // 节流窗口内尚未同步写盘。
  expect(window.localStorage.getItem(UI_MEMORY_KEY)).toBeNull();

  // 页面隐藏前兜底落盘，确保刷新不丢草稿。
  window.dispatchEvent(new Event("pagehide"));
  const raw = window.localStorage.getItem(UI_MEMORY_KEY);
  expect(raw).not.toBeNull();
  expect(raw).toContain("草稿内容");

  // 显式 flushUiMemory 依然有效。
  setThreadUi("ch_defer", { draft: [{ type: "text", text: "第二版" }] });
  flushUiMemory();
  expect(window.localStorage.getItem(UI_MEMORY_KEY)).toContain("第二版");
});

test("ComposerDock：双保活会话并发挂载时，分别保存 wide 与 narrow 或双击重置均不互相覆盖", () => {
  const view = render(
    <div>
      <div className="pane-wide" style={{ position: "relative" }}>
        <ComposerDock>
          <div>wide child</div>
        </ComposerDock>
      </div>
      <div className="pane-narrow" style={{ position: "relative" }}>
        <ComposerDock>
          <div>narrow child</div>
        </ComposerDock>
      </div>
    </div>,
  );

  const paneWide = view.container.querySelector(".pane-wide") as HTMLDivElement;
  const paneNarrow = view.container.querySelector(".pane-narrow") as HTMLDivElement;
  const boxes = view.container.querySelectorAll<HTMLDivElement>(".chat-composer-box");
  const wideBox = boxes[0];
  const narrowBox = boxes[1];
  const wideHandle = wideBox?.querySelector(".chat-dock-e") as HTMLSpanElement;
  const narrowHandle = narrowBox?.querySelector(".chat-dock-e") as HTMLSpanElement;

  paneWide.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  wideBox.getBoundingClientRect = () =>
    ({ left: 300, top: 680, right: 900, bottom: 780, width: 600, height: 100, x: 300, y: 680, toJSON: () => ({}) }) as DOMRect;
  paneNarrow.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 640, bottom: 800, width: 640, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  narrowBox.getBoundingClientRect = () =>
    ({ left: 80, top: 680, right: 520, bottom: 780, width: 440, height: 100, x: 80, y: 680, toJSON: () => ({}) }) as DOMRect;

  // 先在会话 A 保存 wide (dx: 0, w: 680)
  act(() => {
    fireEvent.pointerDown(wideHandle, { button: 0, pointerId: 1, clientX: 900, clientY: 730 });
    fireEvent.pointerMove(wideHandle, { pointerId: 1, clientX: 980, clientY: 730 });
    fireEvent.pointerUp(wideHandle, { pointerId: 1, clientX: 980, clientY: 730 });
  });

  // 再在已保持挂载（持有旧 prefs 快照）的会话 B 保存 narrow (w: 500)
  act(() => {
    fireEvent.pointerDown(narrowHandle, { button: 0, pointerId: 2, clientX: 520, clientY: 730 });
    fireEvent.pointerMove(narrowHandle, { pointerId: 2, clientX: 580, clientY: 730 });
    fireEvent.pointerUp(narrowHandle, { pointerId: 2, clientX: 580, clientY: 730 });
  });

  const savedAfterBoth = JSON.parse(
    window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
  ) as { v?: number; wide?: { w?: number }; narrow?: { w?: number } };
  expect(savedAfterBoth.v).toBe(2);
  expect(savedAfterBoth.wide?.w).toBe(680);
  expect(savedAfterBoth.narrow?.w).toBe(500);

  // 在会话 B 双击重置 narrow：只清 narrow，保留会话 A 刚写进来的 wide
  act(() => {
    fireEvent.doubleClick(narrowHandle);
  });
  const savedAfterReset = JSON.parse(
    window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
  ) as { v?: number; wide?: { w?: number }; narrow?: { w?: number } };
  expect(savedAfterReset.wide?.w).toBe(680);
  expect(savedAfterReset.narrow).toBeUndefined();
});

test("ComposerDock：localStorage 写入失败时不撤销内存中刚拖拽的新尺寸，恢复可写后正常持久化", () => {
  const storageProto = Object.getPrototypeOf(window.localStorage) as Storage;
  const origSetItem = storageProto.setItem;
  let failPersist = true;
  storageProto.setItem = function setItemWithToggle(key: string, value: string) {
    if (failPersist) {
      throw new DOMException("QuotaExceededError");
    }
    return origSetItem.call(this, key, value);
  };

  let view: ReturnType<typeof render> | null = null;
  try {
    view = render(
      <div className="pane-fail" style={{ position: "relative" }}>
        <ComposerDock>
          <div>fail-persist child</div>
        </ComposerDock>
      </div>,
    );
    const pane = view.container.querySelector(".pane-fail") as HTMLDivElement;
    const box = view.container.querySelector(".chat-composer-box") as HTMLDivElement;
    const handle = box.querySelector(".chat-dock-e") as HTMLSpanElement;

    pane.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 1200,
        bottom: 800,
        width: 1200,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    box.getBoundingClientRect = () =>
      ({
        left: 300,
        top: 680,
        right: 900,
        bottom: 780,
        width: 600,
        height: 100,
        x: 300,
        y: 680,
        toJSON: () => ({}),
      }) as DOMRect;

    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 1,
        clientX: 900,
        clientY: 730,
      });
      fireEvent.pointerMove(handle, {
        pointerId: 1,
        clientX: 980,
        clientY: 730,
      });
      fireEvent.pointerUp(handle, {
        pointerId: 1,
        clientX: 980,
        clientY: 730,
      });
    });
    expect(box.style.width).toBe("680px");

    // 触发同步回调，不能因 localStorage 仍为旧值/空值把内存态拽回去
    act(() => {
      fireEvent.click(box);
      fireEvent(window, new Event("resize"));
    });
    expect(box.style.width).toBe("680px");

    // 恢复可写并更新 mock box rect 后再拖拽，应正常持久化最新宽度
    failPersist = false;
    box.getBoundingClientRect = () =>
      ({
        left: 260,
        top: 680,
        right: 940,
        bottom: 780,
        width: 680,
        height: 100,
        x: 260,
        y: 680,
        toJSON: () => ({}),
      }) as DOMRect;
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 2,
        clientX: 940,
        clientY: 730,
      });
      fireEvent.pointerMove(handle, {
        pointerId: 2,
        clientX: 980,
        clientY: 730,
      });
      fireEvent.pointerUp(handle, {
        pointerId: 2,
        clientX: 980,
        clientY: 730,
      });
    });
    expect(box.style.width).toBe("720px");
    const saved = JSON.parse(
      window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
    ) as { wide?: { w?: number } };
    expect(saved.wide?.w).toBe(720);
  } finally {
    storageProto.setItem = origSetItem;
    view?.unmount();
  }
});

test("ComposerDock：跨模式写失败恢复后清除全部已落盘覆盖不覆盖外部新值，removeItem 失败重置不回弹", async () => {
  const storageProto = Object.getPrototypeOf(window.localStorage) as Storage;
  const origSetItem = storageProto.setItem;
  const origRemoveItem = storageProto.removeItem;
  let failSet = true;
  let failRemove = false;
  storageProto.setItem = function setItemMock(key: string, value: string) {
    if (failSet) throw new DOMException("QuotaExceededError");
    return origSetItem.call(this, key, value);
  };
  storageProto.removeItem = function removeItemMock(key: string) {
    if (failRemove) throw new DOMException("SecurityError");
    return origRemoveItem.call(this, key);
  };

  let view: ReturnType<typeof render> | null = null;
  try {
    let paneWidth = 1200;
    let boxRect = { left: 300, right: 900, width: 600 };
    view = render(
      <div className="pane-cross" style={{ position: "relative" }}>
        <ComposerDock>
          <div>cross-mode child</div>
        </ComposerDock>
      </div>,
    );
    const pane = view.container.querySelector(".pane-cross") as HTMLDivElement;
    const box = view.container.querySelector(".chat-composer-box") as HTMLDivElement;
    const handle = box.querySelector(".chat-dock-e") as HTMLSpanElement;

    pane.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: paneWidth,
        bottom: 800,
        width: paneWidth,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    box.getBoundingClientRect = () =>
      ({
        left: boxRect.left,
        top: 680,
        right: boxRect.right,
        bottom: 780,
        width: boxRect.width,
        height: 100,
        x: boxRect.left,
        y: 680,
        toJSON: () => ({}),
      }) as DOMRect;

    // 1) wide=580 写盘失败：保留内存态
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 1,
        clientX: 900,
        clientY: 730,
      });
      fireEvent.pointerMove(handle, {
        pointerId: 1,
        clientX: 880,
        clientY: 730,
      });
      fireEvent.pointerUp(handle, {
        pointerId: 1,
        clientX: 880,
        clientY: 730,
      });
    });
    expect(box.style.width).toBe("580px");

    // 2) 切到 narrow（窗口变窄触发同步重算，wide 不再留在 rectRef）并恢复可写后拖 narrow (440 -> 500)，双模式一并落盘
    failSet = false;
    paneWidth = 640;
    boxRect = { left: 80, right: 520, width: 440 };
    fireEvent.click(box);
    await waitFor(() => {
      expect(box.style.width).toBe("");
    });
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 2,
        clientX: 520,
        clientY: 730,
      });
      fireEvent.pointerMove(handle, {
        pointerId: 2,
        clientX: 580,
        clientY: 730,
      });
      fireEvent.pointerUp(handle, {
        pointerId: 2,
        clientX: 580,
        clientY: 730,
      });
    });
    const afterRecover = JSON.parse(
      window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
    ) as { wide?: { w?: number }; narrow?: { w?: number } };
    expect(afterRecover.wide?.w).toBe(580);
    expect(afterRecover.narrow?.w).toBe(500);

    // 3) 模拟另一会话把 wide 更新为 650；本组件再操作 narrow 时绝不能把过时 wide=580 写回去
    origSetItem.call(
      window.localStorage,
      "chisabot.composer-dock",
      JSON.stringify({
        v: 2,
        wide: { dx: 0, b: 20, w: 650, h: null },
        narrow: { dx: 0, b: 20, w: 500, h: null },
      }),
    );
    boxRect = { left: 70, right: 570, width: 500 };
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 3,
        clientX: 570,
        clientY: 730,
      });
      fireEvent.pointerMove(handle, {
        pointerId: 3,
        clientX: 590,
        clientY: 730,
      });
      fireEvent.pointerUp(handle, {
        pointerId: 3,
        clientX: 590,
        clientY: 730,
      });
    });
    const afterExternalUpdate = JSON.parse(
      window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
    ) as { wide?: { w?: number }; narrow?: { w?: number } };
    expect(afterExternalUpdate.wide?.w).toBe(650);
    expect(afterExternalUpdate.narrow?.w).toBe(520);

    // 4) 双击重置时 removeItem 失败：只留 single mode 后清空，内存立刻回落自然定位且同步不复活旧宽框
    origSetItem.call(
      window.localStorage,
      "chisabot.composer-dock",
      JSON.stringify({ v: 2, narrow: { dx: 0, b: 20, w: 520, h: null } }),
    );
    failRemove = true;
    act(() => {
      fireEvent.doubleClick(handle);
    });
    expect(box.style.width).toBe("");
    fireEvent.click(box);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(box.style.width).toBe("");
    expect(window.localStorage.getItem("chisabot.composer-dock")).toBeTruthy();

    failRemove = false;
    act(() => {
      fireEvent.doubleClick(handle);
    });
    expect(window.localStorage.getItem("chisabot.composer-dock")).toBeNull();
  } finally {
    storageProto.setItem = origSetItem;
    storageProto.removeItem = origRemoveItem;
    view?.unmount();
  }
});

test("ModelPicker 专属标记仅挂在主触发器，失败重试按钮不匹配 data-model-picker-trigger", async () => {
  const errClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const okClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  const modelKey = agentModelQueryOptions("a1").queryKey;
  const catalogKey = modelCatalogQueryOptions().queryKey;
  errClient.setQueryData(catalogKey, {
    source: "magpie",
    stale: false,
    fetchedAt: 1700000000000,
    models: [{ id: "gpt-5", label: "GPT 5", provider: "openai" }],
    providers: [],
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (_input: RequestInfo | URL) =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "load failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ),
    { preconnect: originalFetch.preconnect },
  );

  let errView: ReturnType<typeof render> | null = null;
  let okView: ReturnType<typeof render> | null = null;
  try {
    errView = render(
      <QueryClientProvider client={errClient}>
        <ModelPicker agentId="a1" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(errView?.container.querySelector("button.model-pill")).not.toBeNull();
    });
    expect(
      errView.container.querySelector('button[data-model-picker-trigger="true"]'),
    ).toBeNull();
    errView.unmount();
    errView = null;

    okClient.setQueryData(modelKey, {
      agentId: "a1",
      available: true,
      model: "gpt-5",
      defaultModel: "gpt-5",
      overrideModel: null,
      canManage: true,
    });
    okClient.setQueryData(catalogKey, {
      source: "magpie",
      stale: false,
      fetchedAt: 1700000000000,
      models: [{ id: "gpt-5", label: "GPT 5", provider: "openai" }],
      providers: [],
    });
    okView = render(
      <QueryClientProvider client={okClient}>
        <ModelPicker agentId="a1" />
      </QueryClientProvider>,
    );
    const trigger = okView.container.querySelector<HTMLButtonElement>(
      'button[data-model-picker-trigger="true"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
    errView?.unmount();
    okView?.unmount();
    errClient.clear();
    okClient.clear();
  }
});
