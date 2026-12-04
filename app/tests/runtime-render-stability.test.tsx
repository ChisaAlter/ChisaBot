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
import type { Message } from "@ag-ui/core";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { memo, type ReactNode, useState } from "react";
import {
  ModelPicker,
  ModelPickerOpenRequestContext,
} from "@/components/agents/model-picker";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { ComposerDock } from "@/components/channels/composer/dock";
import { resetDockPrefsCache } from "@/components/channels/composer/dock-prefs";
import { ThemeProvider, useTheme } from "@/components/theme-provider";
import {
  ConversationScopeProvider,
  useConversationScope,
} from "@/lib/chat/conversation-scope";
import { ToolRendererProvider, useRenderTool } from "@/lib/chat/renderers";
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
import { ChatFileTools } from "@/lib/conversations/chat-file-tools";
import {
  RichUiProvider,
  useRichActions,
} from "@/lib/conversations/json-render/rich-context";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { useThreadActivity } from "@/lib/conversations/thread-activity";
import { CHAT_FILES_MARKER } from "../../shared/chat-files";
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
  resetDockPrefsCache();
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

  act(() => {
    fireEvent.pointerDown(wideHandle, { button: 0, pointerId: 1, clientX: 900, clientY: 730 });
    fireEvent.pointerMove(wideHandle, { pointerId: 1, clientX: 980, clientY: 730 });
    fireEvent.pointerUp(wideHandle, { pointerId: 1, clientX: 980, clientY: 730 });
  });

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

  act(() => {
    fireEvent.doubleClick(narrowHandle);
  });
  const savedAfterReset = JSON.parse(
    window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
  ) as { v?: number; wide?: { w?: number }; narrow?: { w?: number } };
  expect(savedAfterReset.wide?.w).toBe(680);
  expect(savedAfterReset.narrow).toBeUndefined();
});

test("ComposerDock：localStorage 写入失败时不撤销内存中刚拖拽的新尺寸且多标签共享，恢复可写后正常持久化", async () => {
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
      <div>
        <div className="pane-fail" style={{ position: "relative" }}>
          <ComposerDock>
            <div>fail-persist child</div>
          </ComposerDock>
        </div>
        <div className="pane-peer" style={{ position: "relative" }}>
          <ComposerDock>
            <div>peer child</div>
          </ComposerDock>
        </div>
      </div>,
    );
    const pane = view.container.querySelector(".pane-fail") as HTMLDivElement;
    const panePeer = view.container.querySelector(".pane-peer") as HTMLDivElement;
    const boxes = view.container.querySelectorAll<HTMLDivElement>(".chat-composer-box");
    const box = boxes[0];
    const peerBox = boxes[1];
    if (!box || !peerBox) throw new Error("missing dock boxes");
    const handle = box.querySelector(".chat-dock-e") as HTMLSpanElement;

    const mockRect = (w: number, left = 300) =>
      ({
        left,
        top: 680,
        right: left + w,
        bottom: 780,
        width: w,
        height: 100,
        x: left,
        y: 680,
        toJSON: () => ({}),
      }) as DOMRect;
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
    panePeer.getBoundingClientRect = pane.getBoundingClientRect;
    box.getBoundingClientRect = () => mockRect(600, 300);
    peerBox.getBoundingClientRect = () => mockRect(600, 300);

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

    act(() => {
      fireEvent.click(box);
      fireEvent.click(peerBox);
      fireEvent(window, new Event("resize"));
    });
    await waitFor(() => {
      expect(box.style.width).toBe("680px");
      expect(peerBox.style.width).toBe("680px");
    });

    failPersist = false;
    box.getBoundingClientRect = () => mockRect(680, 260);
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

function renderSingleDockHarness() {
  let paneWidth = 1200;
  let boxRect = { left: 300, right: 900, width: 600 };
  const view = render(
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

  return {
    view,
    box,
    handle,
    setGeometry(pw: number, rect: { left: number; right: number; width: number }) {
      paneWidth = pw;
      boxRect = rect;
    },
  };
}

test("ComposerDock：写失败后切模式恢复可写合并双模式，且外部新值不被过时内存覆盖", async () => {
  const storageProto = Object.getPrototypeOf(window.localStorage) as Storage;
  const origSetItem = storageProto.setItem;
  let failSet = true;
  storageProto.setItem = function setItemMock(key: string, value: string) {
    if (failSet) throw new DOMException("QuotaExceededError");
    return origSetItem.call(this, key, value);
  };

  let view: ReturnType<typeof render> | null = null;
  try {
    const h = renderSingleDockHarness();
    view = h.view;

    act(() => {
      fireEvent.pointerDown(h.handle, { button: 0, pointerId: 1, clientX: 900, clientY: 730 });
      fireEvent.pointerMove(h.handle, { pointerId: 1, clientX: 880, clientY: 730 });
      fireEvent.pointerUp(h.handle, { pointerId: 1, clientX: 880, clientY: 730 });
    });
    expect(h.box.style.width).toBe("580px");

    failSet = false;
    h.setGeometry(640, { left: 80, right: 520, width: 440 });
    fireEvent.click(h.box);
    await waitFor(() => {
      expect(h.box.style.width).toBe("");
    });
    act(() => {
      fireEvent.pointerDown(h.handle, { button: 0, pointerId: 2, clientX: 520, clientY: 730 });
      fireEvent.pointerMove(h.handle, { pointerId: 2, clientX: 580, clientY: 730 });
      fireEvent.pointerUp(h.handle, { pointerId: 2, clientX: 580, clientY: 730 });
    });
    const afterRecover = JSON.parse(
      window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
    ) as { wide?: { w?: number }; narrow?: { w?: number } };
    expect(afterRecover.wide?.w).toBe(580);
    expect(afterRecover.narrow?.w).toBe(500);

    origSetItem.call(
      window.localStorage,
      "chisabot.composer-dock",
      JSON.stringify({
        v: 2,
        wide: { dx: 0, b: 20, w: 650, h: null },
        narrow: { dx: 0, b: 20, w: 500, h: null },
      }),
    );
    h.setGeometry(640, { left: 70, right: 570, width: 500 });
    act(() => {
      fireEvent.pointerDown(h.handle, { button: 0, pointerId: 3, clientX: 570, clientY: 730 });
      fireEvent.pointerMove(h.handle, { pointerId: 3, clientX: 590, clientY: 730 });
      fireEvent.pointerUp(h.handle, { pointerId: 3, clientX: 590, clientY: 730 });
    });
    const afterExternalUpdate = JSON.parse(
      window.localStorage.getItem("chisabot.composer-dock") ?? "{}",
    ) as { wide?: { w?: number }; narrow?: { w?: number } };
    expect(afterExternalUpdate.wide?.w).toBe(650);
    expect(afterExternalUpdate.narrow?.w).toBe(520);
  } finally {
    storageProto.setItem = origSetItem;
    view?.unmount();
  }
});

test("ComposerDock：removeItem 失败时重置立即生效且不复活旧尺寸，恢复后清除存储", async () => {
  const storageProto = Object.getPrototypeOf(window.localStorage) as Storage;
  const origSetItem = storageProto.setItem;
  const origRemoveItem = storageProto.removeItem;
  let failRemove = true;
  storageProto.removeItem = function removeItemMock(key: string) {
    if (failRemove) throw new DOMException("SecurityError");
    return origRemoveItem.call(this, key);
  };

  let view: ReturnType<typeof render> | null = null;
  try {
    origSetItem.call(
      window.localStorage,
      "chisabot.composer-dock",
      JSON.stringify({ v: 2, narrow: { dx: 0, b: 20, w: 520, h: null } }),
    );
    const h = renderSingleDockHarness();
    view = h.view;
    h.setGeometry(640, { left: 60, right: 580, width: 520 });
    fireEvent.click(h.box);
    await waitFor(() => {
      expect(h.box.style.width).toBe("520px");
    });

    act(() => {
      fireEvent.doubleClick(h.handle);
    });
    expect(h.box.style.width).toBe("");
    fireEvent.click(h.box);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(h.box.style.width).toBe("");
    expect(window.localStorage.getItem("chisabot.composer-dock")).toBeTruthy();

    failRemove = false;
    act(() => {
      fireEvent.doubleClick(h.handle);
    });
    expect(window.localStorage.getItem("chisabot.composer-dock")).toBeNull();
  } finally {
    storageProto.removeItem = origRemoveItem;
    view?.unmount();
  }
});

test("ModelPicker 由受控打开请求状态直接打开弹层并消费请求，异常加载态不自动重连", async () => {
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
  let fetchCount = 0;
  globalThis.fetch = Object.assign(
    (_input: RequestInfo | URL) => {
      fetchCount += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ error: "load failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
    },
    { preconnect: originalFetch.preconnect },
  );

  let consumedInError = 0;
  let consumedInOk = 0;
  let errView: ReturnType<typeof render> | null = null;
  let okView: ReturnType<typeof render> | null = null;
  try {
    errView = render(
      <QueryClientProvider client={errClient}>
        <ModelPickerOpenRequestContext.Provider
          value={{ requestId: 1, consume: () => { consumedInError += 1; } }}
        >
          <ModelPicker agentId="a1" />
        </ModelPickerOpenRequestContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(consumedInError).toBe(1);
    });
    expect(errView?.container.querySelector("button.model-pill")).not.toBeNull();
    expect(fetchCount).toBe(1);
    expect(document.body.querySelector('input[aria-label="搜索模型"]')).toBeNull();
    errView.unmount();
    errView = null;

    okClient.setQueryData(modelKey, {
      agentId: "a1",
      available: true,
      model: "gpt-5",
      defaultModel: "gpt-5",
      overrideModel: null,
      canManage: false,
    });
    okClient.setQueryData(catalogKey, {
      source: "magpie",
      stale: false,
      fetchedAt: 1700000000000,
      models: [{ id: "gpt-5", label: "GPT 5", provider: "openai" }],
      providers: [],
    });

    let discardedReadOnly = 0;
    const roView = render(
      <QueryClientProvider client={okClient}>
        <ModelPickerOpenRequestContext.Provider
          value={{
            requestId: 1,
            consume: () => {
              discardedReadOnly += 1;
            },
          }}
        >
          <ModelPicker agentId="a1" />
        </ModelPickerOpenRequestContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(discardedReadOnly).toBe(1);
    });
    expect(document.body.querySelector('input[aria-label="搜索模型"]')).toBeNull();
    roView.unmount();

    okClient.setQueryData(modelKey, {
      agentId: "a1",
      available: true,
      model: "gpt-5",
      defaultModel: "gpt-5",
      overrideModel: null,
      canManage: true,
    });

    function Harness() {
      const [requestId, setRequestId] = useState(0);
      return (
        <QueryClientProvider client={okClient}>
          <button
            data-testid="trigger-request"
            onClick={() => setRequestId((n) => n + 1)}
            type="button"
          >
            open
          </button>
          <ModelPickerOpenRequestContext.Provider
            value={{
              requestId,
              consume: () => {
                consumedInOk += 1;
                setRequestId(0);
              },
            }}
          >
            <ModelPicker agentId="a1" />
          </ModelPickerOpenRequestContext.Provider>
        </QueryClientProvider>
      );
    }

    okView = render(<Harness />);
    expect(document.body.querySelector('input[aria-label="搜索模型"]')).toBeNull();

    fireEvent.click(okView.getByTestId("trigger-request"));
    await waitFor(() => {
      expect(
        document.body.querySelector('input[aria-label="搜索模型"]'),
      ).not.toBeNull();
    });
    expect(consumedInOk).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    errView?.unmount();
    okView?.unmount();
    errClient.clear();
    okClient.clear();
  }
});

test("ChatTranscript 破图恢复后父级连续重渲不再生成新 Set 击穿工具行 memo", async () => {
  let toolRenderCount = 0;
  const renderSpy = () => {
    toolRenderCount += 1;
    return <span data-testid="spy-tool">done</span>;
  };
  function SpyToolRegistrar() {
    useRenderTool({ name: "file_share_perf_spy", render: renderSpy });
    return null;
  }

  const toolResult = `${CHAT_FILES_MARKER}${JSON.stringify([
    {
      id: "cf_stable",
      name: "stable.png",
      mimeType: "image/png",
      size: 2048,
      kind: "shared",
      url: "/api/chat-files/cf_stable",
      workspacePath: "stable.png",
      createdAt: "2026-12-03T12:00:00Z",
    },
    {
      id: "cf_broken",
      name: "broken.png",
      mimeType: "image/png",
      size: 2048,
      kind: "shared",
      url: "/api/chat-files/cf_broken",
      workspacePath: "broken.png",
      createdAt: "2026-12-03T12:00:00Z",
    },
  ])}`;
  const messages: Message[] = [
    { id: "u1", role: "user", content: "看图" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tc_spy",
          type: "function",
          function: { name: "file_share", arguments: "{}" },
        },
        {
          id: "tc_other",
          type: "function",
          function: { name: "file_share_perf_spy", arguments: "{}" },
        },
      ],
    } as unknown as Message,
    { id: "t1", role: "tool", toolCallId: "tc_spy", content: toolResult },
    { id: "t2", role: "tool", toolCallId: "tc_other", content: "ok" },
    {
      id: "a2",
      role: "assistant",
      content: "![破图](/api/chat-files/cf_broken)\n![好图](/api/chat-files/cf_stable)",
    },
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    () => Promise.resolve(new Response(null, { status: 200 })),
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  function Wrapper({ tick }: { tick: number }) {
    return (
      <QueryClientProvider client={queryClient}>
        <ActiveBotProvider>
          <ToolRendererProvider>
            <ChatFileTools />
            <SpyToolRegistrar />
            <div data-tick={tick}>
              <ChatTranscript
                commandNames={tick > 0 ? `tick-${tick}` : undefined}
                messages={messages}
              />
            </div>
          </ToolRendererProvider>
        </ActiveBotProvider>
      </QueryClientProvider>
    );
  }

  let view: ReturnType<typeof render> | null = null;
  try {
    view = render(<Wrapper tick={0} />);
    const brokenImg = view.container.querySelector(
      'img[src^="/api/chat-files/cf_broken"]',
    );
    if (!brokenImg) throw new Error("expected broken img element");
    fireEvent.error(brokenImg);
    await waitFor(() => {
      expect(view?.queryByLabelText("下载 broken.png")).toBeTruthy();
    });

    const settledRenders = toolRenderCount;
    for (let tick = 1; tick <= 4; tick++) {
      view.rerender(<Wrapper tick={tick} />);
    }
    expect(toolRenderCount).toBe(settledRenders);
  } finally {
    globalThis.fetch = originalFetch;
    view?.unmount();
    queryClient.clear();
  }
});
