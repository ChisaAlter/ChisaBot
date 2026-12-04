import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import { Component, type ReactNode, useState } from "react";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { lazyPart } from "@/components/ui/lazy-part";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { reloadForStaleChunk } from "@/lib/stale-chunk";
import { settleReactWork } from "./settle-react-work";

function mockWindowReload() {
  const originalLocation = window.location;
  let reloadCalls = 0;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...originalLocation,
      reload: () => {
        reloadCalls += 1;
      },
    },
  });
  return {
    get calls() {
      return reloadCalls;
    },
    restore: () => {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    },
  };
}

beforeAll(() => {
  GlobalRegistrator.register();
});

beforeEach(() => {
  resetToastsForTest();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  resetToastsForTest();
  window.sessionStorage.clear();
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

test("lazyDialog 普通网络失败时弹出带「刷新页面」按钮的错误提示，下次打开可重试挂载", async () => {
  let calls = 0;
  let closeCalls = 0;
  const originalWarn = console.warn;
  console.warn = () => {};
  const reloadSpy = mockWindowReload();

  const DemoDialog = lazyDialog<{ open: boolean; onOpenChange: (open: boolean) => void }>(
    () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("Network offline"));
      }
      return Promise.resolve(function LoadedDialog({ open }) {
        return open ? <div role="dialog">弹窗已就绪</div> : null;
      });
    },
  );

  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Toaster />
        <button onClick={() => setOpen(true)} type="button">
          打开弹窗
        </button>
        <DemoDialog
          onOpenChange={(next) => {
            if (!next) closeCalls += 1;
            setOpen(next);
          }}
          open={open}
        />
      </>
    );
  }

  try {
    const view = render(<Harness />);

    await act(async () => {
      view.getByRole("button", { name: "打开弹窗" }).click();
    });
    await settleReactWork();

    expect(calls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(reloadSpy.calls).toBe(0);
    expect(view.queryByRole("dialog")).toBeNull();
    const alert = view.getByRole("alert");
    expect(alert.textContent).toContain("弹窗加载失败");
    const reloadButton = view.getByRole("button", { name: "刷新页面" });
    await act(async () => {
      reloadButton.click();
    });
    expect(reloadSpy.calls).toBe(1);

    await act(async () => {
      view.getByRole("button", { name: "打开弹窗" }).click();
    });
    await settleReactWork();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await settleReactWork();

    expect(calls).toBe(2);
    expect(view.getByRole("dialog").textContent).toBe("弹窗已就绪");
  } finally {
    console.warn = originalWarn;
    reloadSpy.restore();
  }
});

test("lazyDialog 命中过期分包错误时首次自动整页刷新，30 秒内再次打开改为提示整页刷新且不再重调 loader", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const reloadSpy = mockWindowReload();
  let calls = 0;

  const StaleDialog = lazyDialog<{ open: boolean; onOpenChange: (open: boolean) => void }>(
    () => {
      calls += 1;
      return Promise.reject(new Error("ChunkLoadError: 404"));
    },
  );

  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Toaster />
        <button onClick={() => setOpen(true)} type="button">
          打开过期弹窗
        </button>
        <StaleDialog onOpenChange={setOpen} open={open} />
      </>
    );
  }

  try {
    const view = render(<Harness />);
    await act(async () => {
      view.getByRole("button", { name: "打开过期弹窗" }).click();
    });
    await settleReactWork();
    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(1);
    expect(view.queryByRole("alert")).toBeNull();

    await act(async () => {
      view.getByRole("button", { name: "打开过期弹窗" }).click();
    });
    await settleReactWork();
    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(1);
    const alert = view.getByRole("alert");
    expect(alert.textContent).toContain("页面已更新，请刷新页面");
    expect(view.getByRole("button", { name: "刷新页面" })).toBeTruthy();

    await act(async () => {
      view.getByRole("button", { name: "打开过期弹窗" }).click();
    });
    await settleReactWork();
    expect(calls).toBe(1);
  } finally {
    console.warn = originalWarn;
    reloadSpy.restore();
  }
});

test("sessionStorage 被禁用抛错时，过期分包不会无意义重调 loader，只提示并触发手动整页刷新", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const reloadSpy = mockWindowReload();
  const originalStorage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new Error("Blocked storage");
      },
      setItem() {
        throw new Error("Blocked storage");
      },
      clear() {},
    },
  });

  let calls = 0;
  const BlockedStorageDialog = lazyDialog<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>(() => {
    calls += 1;
    return Promise.reject(new Error("ChunkLoadError: 404"));
  });

  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Toaster />
        <button onClick={() => setOpen(true)} type="button">
          打开禁存弹窗
        </button>
        <BlockedStorageDialog onOpenChange={setOpen} open={open} />
      </>
    );
  }

  try {
    expect(reloadForStaleChunk()).toBe(false);
    expect(reloadForStaleChunk()).toBe(false);
    expect(reloadSpy.calls).toBe(0);

    const view = render(<Harness />);
    await act(async () => {
      view.getByRole("button", { name: "打开禁存弹窗" }).click();
    });
    await settleReactWork();

    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(0);
    const alert = view.getByRole("alert");
    expect(alert.textContent).toContain("页面已更新，请刷新页面");
    const reloadButton = view.getByRole("button", { name: "刷新页面" });

    await act(async () => {
      view.getByRole("button", { name: "打开禁存弹窗" }).click();
    });
    await settleReactWork();
    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(0);

    await act(async () => {
      reloadButton.click();
    });
    expect(reloadSpy.calls).toBe(1);
  } finally {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: originalStorage,
    });
    console.warn = originalWarn;
    reloadSpy.restore();
  }
});

class RouteErrorBoundary extends Component<
  { onCatch: (error: unknown) => void; children: ReactNode },
  { caught: boolean }
> {
  state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onCatch(error);
  }
  render() {
    return this.state.caught ? <div data-testid="route-crashed" /> : this.props.children;
  }
}

test("lazyPart 普通失败时局部降级并传入可调用 retry 恢复，不向父路由抛错", async () => {
  let calls = 0;
  const receivedRetryTypes: string[] = [];
  let routeCaught: unknown = null;

  const BrokenThenRecovered = lazyPart<{ label: string }>(
    () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("Transient load error"));
      }
      return Promise.resolve(function ReadyPart({ label }) {
        return <div data-testid="ready-part">{label}-ready</div>;
      });
    },
    ({ label }) => <div>{label}-loading</div>,
    {
      onError: (_error, retry) => {
        receivedRetryTypes.push(typeof retry);
      },
      onLoadError: (_error, retry, props) => (
        <button onClick={() => retry?.()} type="button">
          重试-{props.label}
        </button>
      ),
    },
  );

  const view = render(
    <RouteErrorBoundary
      onCatch={(error) => {
        routeCaught = error;
      }}
    >
      <BrokenThenRecovered label="picker" />
    </RouteErrorBoundary>,
  );
  await settleReactWork();

  expect(routeCaught).toBeNull();
  expect(view.queryByTestId("route-crashed")).toBeNull();
  expect(calls).toBe(1);
  expect(receivedRetryTypes).toEqual(["function"]);
  const retryBtn = view.getByRole("button", { name: "重试-picker" });
  await act(async () => {
    retryBtn.click();
  });
  await settleReactWork();

  expect(routeCaught).toBeNull();
  expect(calls).toBe(2);
  expect(view.getByTestId("ready-part").textContent).toBe("picker-ready");
});

test("lazyPart 命中过期分包且无法自动刷新时将 retry 置为 null 并切换为整页刷新动作", async () => {
  let calls = 0;
  let routeCaught: unknown = null;
  const onErrorRetries: Array<(() => void) | null> = [];
  const onLoadErrorRetries: Array<(() => void) | null> = [];
  const reloadSpy = mockWindowReload();
  const originalStorage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new Error("Blocked storage");
      },
      setItem() {
        throw new Error("Blocked storage");
      },
      clear() {},
    },
  });

  const StalePart = lazyPart<{ label: string }>(
    () => {
      calls += 1;
      return Promise.reject(new Error("ChunkLoadError: 404"));
    },
    ({ label }) => <div>{label}-loading</div>,
    {
      onError: (_error, retry) => {
        onErrorRetries.push(retry);
      },
      onLoadError: (_error, retry, props) => {
        onLoadErrorRetries.push(retry);
        return (
          <button
            onClick={retry ?? (() => window.location.reload())}
            type="button"
          >
            {retry ? `重试-${props.label}` : `刷新-${props.label}`}
          </button>
        );
      },
    },
  );

  try {
    const view = render(
      <RouteErrorBoundary
        onCatch={(error) => {
          routeCaught = error;
        }}
      >
        <StalePart label="picker" />
      </RouteErrorBoundary>,
    );
    await settleReactWork();

    expect(routeCaught).toBeNull();
    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(0);
    expect(onErrorRetries).toEqual([null]);
    expect(onLoadErrorRetries.length).toBeGreaterThanOrEqual(1);
    expect(onLoadErrorRetries.every((item) => item === null)).toBe(true);

    const refreshBtn = view.getByRole("button", { name: "刷新-picker" });
    await act(async () => {
      refreshBtn.click();
    });
    expect(reloadSpy.calls).toBe(1);

    await StalePart.preload();
    expect(calls).toBe(1);
  } finally {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: originalStorage,
    });
    reloadSpy.restore();
  }
});

test("lazyDialog preload 阶段命中过期分包即锁定终态，后续 preload 与首次打开均不再重调 loader", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const reloadSpy = mockWindowReload();
  const originalStorage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new Error("Blocked storage");
      },
      setItem() {
        throw new Error("Blocked storage");
      },
      clear() {},
    },
  });

  let calls = 0;
  const PreloadStaleDialog = lazyDialog<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>(() => {
    calls += 1;
    return Promise.reject(new Error("ChunkLoadError: 404"));
  });

  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Toaster />
        <button onClick={() => setOpen(true)} type="button">
          打开预加载过期弹窗
        </button>
        <PreloadStaleDialog onOpenChange={setOpen} open={open} />
      </>
    );
  }

  try {
    PreloadStaleDialog.preload();
    await settleReactWork();
    expect(calls).toBe(1);

    PreloadStaleDialog.preload();
    await settleReactWork();
    expect(calls).toBe(1);

    const view = render(<Harness />);
    await act(async () => {
      view.getByRole("button", { name: "打开预加载过期弹窗" }).click();
    });
    await settleReactWork();

    expect(calls).toBe(1);
    expect(reloadSpy.calls).toBe(0);
    expect(view.getByRole("alert").textContent).toContain("页面已更新，请刷新页面");

    await act(async () => {
      view.getByRole("button", { name: "刷新页面" }).click();
    });
    expect(reloadSpy.calls).toBe(1);
  } finally {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: originalStorage,
    });
    console.warn = originalWarn;
    reloadSpy.restore();
  }
});

test("lazyPart preload 阶段命中过期分包即锁定终态，后续 preload 与首次挂载均不再重调 loader", async () => {
  let calls = 0;
  let routeCaught: unknown = null;
  const onErrorRetries: Array<(() => void) | null> = [];
  const onLoadErrorRetries: Array<(() => void) | null> = [];
  const reloadSpy = mockWindowReload();
  const originalStorage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new Error("Blocked storage");
      },
      setItem() {
        throw new Error("Blocked storage");
      },
      clear() {},
    },
  });

  const PreloadStalePart = lazyPart<{ label: string }>(
    () => {
      calls += 1;
      return Promise.reject(new Error("ChunkLoadError: 404"));
    },
    ({ label }) => <div>{label}-loading</div>,
    {
      onError: (_error, retry) => {
        onErrorRetries.push(retry);
      },
      onLoadError: (_error, retry, props) => {
        onLoadErrorRetries.push(retry);
        return (
          <button
            onClick={retry ?? (() => window.location.reload())}
            type="button"
          >
            {retry ? `重试-${props.label}` : `刷新-${props.label}`}
          </button>
        );
      },
    },
  );

  try {
    await PreloadStalePart.preload();
    expect(calls).toBe(1);

    await PreloadStalePart.preload();
    expect(calls).toBe(1);

    const view = render(
      <RouteErrorBoundary
        onCatch={(error) => {
          routeCaught = error;
        }}
      >
        <PreloadStalePart label="preload-picker" />
      </RouteErrorBoundary>,
    );
    await settleReactWork();

    expect(calls).toBe(1);
    expect(routeCaught).toBeNull();
    expect(reloadSpy.calls).toBe(0);
    expect(onErrorRetries).toEqual([null]);
    expect(onLoadErrorRetries.length).toBeGreaterThanOrEqual(1);
    expect(onLoadErrorRetries.every((item) => item === null)).toBe(true);

    await act(async () => {
      view.getByRole("button", { name: "刷新-preload-picker" }).click();
    });
    expect(reloadSpy.calls).toBe(1);
  } finally {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: originalStorage,
    });
    reloadSpy.restore();
  }
});
