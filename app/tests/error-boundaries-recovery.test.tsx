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
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import type { ApprovalInboxData } from "@/lib/approvals";
import { ClientError } from "@/lib/client";

let ScopedErrorBoundary: typeof import("@/components/crash-recovery-card").ScopedErrorBoundary;
let classifyCrashError: typeof import("@/lib/diagnostics/crash-recovery").classifyCrashError;
let ErrorCard: typeof import("@/components/ui/skyglass").ErrorCard;
let StartupFailure: typeof import("@/components/startup-status").StartupFailure;
let ShellBoundary: typeof import("@/components/startup-status").ShellBoundary;
let ChannelBody: typeof import("@/components/channels/channel-page").ChannelBody;
let isChannelNotFoundError: typeof import("@/components/channels/channel-page").isChannelNotFoundError;
let InlineApproval: typeof import("@/components/approvals/inline-approval").InlineApproval;
let Toaster: typeof import("@/components/ui/toast").Toaster;
let resetToastsForTest: typeof import("@/components/ui/toast").resetToastsForTest;
let createAppQueryClient: typeof import("@/query-client").createAppQueryClient;
let formatGlobalErrorMessage: typeof import("@/query-client").formatGlobalErrorMessage;
let GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
let SidebarProvider: typeof import("@/components/ui/sidebar").SidebarProvider;
let TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
let registeredHere = false;

function renderWithRouter(node: ReactNode) {
  const rootRoute = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SidebarProvider>
          <Outlet />
          <Toaster />
        </SidebarProvider>
      </TooltipProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const qc = createAppQueryClient();
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

function Bomb({ message, shouldThrow = true }: { message: string; shouldThrow?: boolean }) {
  if (shouldThrow) throw new Error(message);
  return <div data-testid="healthy-content">{"healthy"}</div>;
}

describe("Scoped shell error boundaries & unified recovery kit", () => {
  const originalConsoleError = console.error;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    if (
      typeof window === "undefined" ||
      typeof globalThis.getComputedStyle !== "function"
    ) {
      GlobalRegistrator.register({ url: "http://localhost/" });
      registeredHere = true;
    }
    ({ ScopedErrorBoundary } = await import(
      "@/components/crash-recovery-card"
    ));
    ({ classifyCrashError } = await import(
      "@/lib/diagnostics/crash-recovery"
    ));
    ({ ErrorCard } = await import("@/components/ui/skyglass"));
    ({ StartupFailure, ShellBoundary } = await import(
      "@/components/startup-status"
    ));
    ({ ChannelBody, isChannelNotFoundError } = await import(
      "@/components/channels/channel-page"
    ));
    ({ InlineApproval } = await import(
      "@/components/approvals/inline-approval"
    ));
    ({ Toaster, resetToastsForTest } = await import("@/components/ui/toast"));
    ({ createAppQueryClient, formatGlobalErrorMessage } = await import(
      "@/query-client"
    ));
    ({ GlassShell } = await import("@/components/layout/glass-shell"));
    ({ SidebarProvider } = await import("@/components/ui/sidebar"));
    ({ TooltipProvider } = await import("@/components/ui/tooltip"));
  });

  beforeEach(() => {
    resetToastsForTest();
  });

  afterEach(() => {
    cleanup();
    resetToastsForTest();
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    await act(async () => {});
    if (registeredHere) {
      await GlobalRegistrator.unregister();
      registeredHere = false;
    }
  });

  test("ScopedErrorBoundary isolates crashes in sidebar, chat stage, and overlay without unmounting GlassShell", async () => {
    console.error = () => {};

    const { findByTestId } = renderWithRouter(
      <>
        <GlassShell
          scope="app"
          sidebar={
            <ScopedErrorBoundary
              region="sidebar-chat"
              resetKey="app"
              routePath="sidebar:chat"
              scope="sidebar"
              title="侧边栏暂时无法显示"
              variant="sidebar"
            >
              <Bomb message="sidebar exploded" />
            </ScopedErrorBoundary>
          }
        >
          <ScopedErrorBoundary
            region="chat-stage"
            resetKey="ch-1:0"
            routePath="/channel/ch-1"
            scope="channel"
            title="对话暂时无法显示"
            variant="stage"
          >
            <Bomb message="chat exploded" />
          </ScopedErrorBoundary>
        </GlassShell>
        <ScopedErrorBoundary
          region="overlay-spotlight"
          routePath="overlay:spotlight"
          scope="overlay"
          title="速记浮层暂时不可用"
          variant="overlay"
        >
          <Bomb message="spotlight exploded" />
        </ScopedErrorBoundary>
      </>,
    );

    const monolith = await findByTestId("workspace-monolith");
    expect(monolith).toBeTruthy();

    const sidebarFallback = await findByTestId("scoped-error-sidebar");
    const stageFallback = await findByTestId("scoped-error-stage");
    const overlayFallback = await findByTestId("scoped-error-overlay");
    expect(sidebarFallback.getAttribute("data-region")).toBe("sidebar-chat");
    expect(stageFallback.getAttribute("data-region")).toBe("chat-stage");
    expect(overlayFallback.getAttribute("data-region")).toBe(
      "overlay-spotlight",
    );
  });

  test("ScopedErrorBoundary resets automatically when resetKey changes and supports manual retry", async () => {
    console.error = () => {};
    let shouldThrow = true;
    function MutableBomb() {
      if (shouldThrow) throw new Error("transient render bug");
      return <div data-testid="healthy-content">{"healthy"}</div>;
    }

    const { rerender, findByTestId, getByRole, queryByTestId } =
      renderWithRouter(
        <ScopedErrorBoundary
          region="chat-stage"
          resetKey="ch-1"
          routePath="/channel/ch-1"
          scope="channel"
          title="对话暂时无法显示"
          variant="stage"
        >
          <MutableBomb />
        </ScopedErrorBoundary>,
      );

    expect(await findByTestId("scoped-error-stage")).toBeTruthy();

    // Switching resetKey clears the error automatically
    shouldThrow = false;
    rerender(
      <ScopedErrorBoundary
        region="chat-stage"
        resetKey="ch-2"
        routePath="/channel/ch-2"
        scope="channel"
        title="对话暂时无法显示"
        variant="stage"
      >
        <MutableBomb />
      </ScopedErrorBoundary>,
    );
    expect(queryByTestId("scoped-error-stage")).toBeNull();
    expect(await findByTestId("healthy-content")).toBeTruthy();

    // Crash again on same key and recover via manual 重试 button
    shouldThrow = true;
    rerender(
      <ScopedErrorBoundary
        region="chat-stage"
        resetKey="ch-2"
        routePath="/channel/ch-2"
        scope="channel"
        title="对话暂时无法显示"
        variant="stage"
      >
        <MutableBomb />
      </ScopedErrorBoundary>,
    );
    expect(await findByTestId("scoped-error-stage")).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(getByRole("button", { name: "重试" }));
    expect(await findByTestId("healthy-content")).toBeTruthy();
  });

  test("StartupFailure invokes reset on 重试 and classifyCrashError distinguishes network vs runtime errors", async () => {
    expect(classifyCrashError(new TypeError("Failed to fetch"))).toBe("network");
    expect(classifyCrashError(new ClientError("网关超时", 504))).toBe("network");
    expect(classifyCrashError(new ReferenceError("x is not defined"))).toBe(
      "runtime",
    );

    const onReset = mock(() => {});
    const { findByText, getByRole } = renderWithRouter(
      <ShellBoundary>
        <StartupFailure
          error={new ReferenceError("cannot read properties of undefined")}
          reset={onReset}
        />
      </ShellBoundary>,
    );

    expect(await findByText("当前页面暂时无法显示")).toBeTruthy();
    expect(getByRole("button", { name: "重新加载" })).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "重试" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  test("QueryCache and MutationCache emit global error toasts and honor opt-out meta and local onError", async () => {
    const qc = createAppQueryClient();
    const { findByText, queryByText } = render(<Toaster />);

    // Mutation without local onError triggers global error toast
    const m1 = qc.getMutationCache().build(qc, {
      mutationFn: async () => {
        throw new Error("保存配置失败");
      },
    });
    await m1.execute(undefined).catch(() => {});
    expect(await findByText("保存配置失败")).toBeTruthy();

    resetToastsForTest();

    // Mutation with meta.suppressGlobalErrorToast suppresses global toast
    const m2 = qc.getMutationCache().build(qc, {
      meta: { suppressGlobalErrorToast: true },
      mutationFn: async () => {
        throw new Error("静默错误");
      },
    });
    await m2.execute(undefined).catch(() => {});
    expect(queryByText("静默错误")).toBeNull();

    // Mutation with local onError suppresses global toast to avoid duplicates
    const localOnError = mock(() => {});
    const m3 = qc.getMutationCache().build(qc, {
      onError: localOnError,
      mutationFn: async () => {
        throw new Error("本地已处理错误");
      },
    });
    await m3.execute(undefined).catch(() => {});
    expect(localOnError).toHaveBeenCalledTimes(1);
    expect(queryByText("本地已处理错误")).toBeNull();

    // Background query refetch failure (when cached data already exists) emits toast
    qc.setQueryData(["bg-test"], { ok: true });
    await qc
      .fetchQuery({
        queryKey: ["bg-test"],
        staleTime: 0,
        retry: false,
        queryFn: async () => {
          throw new Error("后台同步失败");
        },
      })
      .catch(() => {});
    expect(await findByText("后台同步失败")).toBeTruthy();

    const redacted = formatGlobalErrorMessage(
      new Error("同步失败 Bearer secret-abc123?token=topsecret"),
      "同步异常",
    );
    expect(redacted).toContain("同步失败");
    expect(redacted).not.toContain("secret-abc123");
    expect(redacted).not.toContain("topsecret");
    expect(
      formatGlobalErrorMessage(
        new ClientError("SQLITE_BUSY: database locked", 500),
        "操作失败",
      ),
    ).toBe("服务暂时不可用，请稍后重试。");
  });

  test("ErrorCard renders standard 重试 button when onRetry is provided", () => {
    const onRetry = mock(() => {});
    const { getByRole } = render(
      <ErrorCard
        description="读取失败"
        detail="500 Internal Server Error"
        onRetry={onRetry}
        title="加载异常"
      />,
    );
    fireEvent.click(getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("ChannelBody reserves 找不到这段对话 for 404/410 and shows retryable load error for 500/network errors", async () => {
    expect(isChannelNotFoundError(new ClientError("Not Found", 404))).toBe(true);
    expect(isChannelNotFoundError(new ClientError("Gone", 410))).toBe(true);
    expect(isChannelNotFoundError(new ClientError("Server Error", 500))).toBe(
      false,
    );
    expect(isChannelNotFoundError(new TypeError("Failed to fetch"))).toBe(false);

    const onRetry = mock(() => {});
    const { findByText, getByRole, unmount } = renderWithRouter(
      <ChannelBody
        channel={undefined}
        error={new ClientError("上游超时", 500)}
        isPending={false}
        onRetry={onRetry}
      />,
    );

    expect(await findByText("对话加载失败")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();

    const { findByText: findNotFoundText, queryByRole } = renderWithRouter(
      <ChannelBody
        channel={undefined}
        error={new ClientError("Not Found", 404)}
        isPending={false}
        onRetry={onRetry}
      />,
    );
    expect(await findNotFoundText("找不到这段对话")).toBeTruthy();
    expect(queryByRole("button", { name: "重试" })).toBeNull();
  });

  test("InlineApproval rolls back decidedStatus and shows retryable error toast when decideApproval fails", async () => {
    const fetchMock = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/decision")) {
        return new Response(JSON.stringify({ error: "服务暂时不可用" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          enabled: true,
          requests: [
            {
              id: "req-42",
              status: "pending",
              createdAt: "2026-12-09T10:00:00.000Z",
              action: {
                botId: "bot-1",
                toolCallId: "tc-42",
                toolRef: "computer_click",
                effect: "write",
                scope: "https://example.com",
                threadId: "thread-1",
                args: {},
                target: "https://example.com",
              },
            },
          ],
          rules: [],
          teamRules: [],
          questions: [],
        } satisfies ApprovalInboxData),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const qc = createAppQueryClient();
    qc.setQueryData<ApprovalInboxData>(["approvals"], {
      enabled: true,
      requests: [
        {
          id: "req-42",
          status: "pending",
          createdAt: "2026-12-09T10:00:00.000Z",
          action: {
            botId: "bot-1",
            toolCallId: "tc-42",
            toolRef: "computer_click",
            effect: "write",
            scope: "https://example.com",
            threadId: "thread-1",
            args: {},
            target: "https://example.com",
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });

    const { findByTestId, findByText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <InlineApproval fallback={<div>{"fallback"}</div>} toolCallId="tc-42" />
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(await findByTestId("upstream-approval-card")).toBeTruthy();

    await act(async () => {
      fireEvent.click(getByRole("button", { name: "允许一次" }));
    });

    expect(await findByText("审批提交失败，已恢复待处理状态")).toBeTruthy();
    expect(getByRole("button", { name: "重试" })).toBeTruthy();
    // Card remains visible in pending state and approve button reflects error (not success)
    await waitFor(() => {
      const card = document.querySelector('[data-testid="upstream-approval-card"]');
      expect(card?.getAttribute("data-state")).toBe("pending");
      const approveBtn = document.querySelector('[data-testid="confirm-approve"]');
      expect(approveBtn?.getAttribute("data-btn-state")).not.toBe("success");
    });
  });

  test("overlay ScopedErrorBoundary isolates side-chat drawer crashes while keeping main channel operational and resets via onDismiss/resetKey", async () => {
    console.error = () => {};
    let shouldCrash = true;
    let dismissedCount = 0;

    function ThrowingSideDrawer() {
      if (shouldCrash) {
        throw new Error("side drawer render boom");
      }
      return <div data-testid="side-drawer-recovered">{"side drawer ok"}</div>;
    }

    function Harness({
      channelId,
      sideOpen,
    }: {
      channelId: string;
      sideOpen: boolean;
    }) {
      return (
        <div>
          <div data-testid="main-channel-stage">{"main channel alive"}</div>
          <ScopedErrorBoundary
            channelId={channelId}
            description="旁白侧边问答渲染出现异常，不影响主对话继续使用。"
            onDismiss={() => {
              dismissedCount += 1;
            }}
            region="overlay-side-chat"
            resetKey={`${channelId}:thread-1:${sideOpen ? "open" : "closed"}`}
            routePath="overlay:side-chat"
            scope="overlay"
            title="侧边问答暂时不可用"
            variant="overlay"
          >
            <ThrowingSideDrawer />
          </ScopedErrorBoundary>
        </div>
      );
    }

    const { findByTestId, queryByTestId, rerender } = render(
      <Harness channelId="ch-1" sideOpen />,
    );

    expect(await findByTestId("main-channel-stage")).toBeTruthy();
    const overlay = await findByTestId("scoped-error-overlay");
    expect(overlay.getAttribute("data-region")).toBe("overlay-side-chat");
    expect(overlay.textContent).toContain("侧边问答暂时不可用");

    // Clicking dismiss invokes onDismiss and hides the overlay card while main channel stays mounted.
    fireEvent.click(await findByTestId("crash-dismiss-btn"));
    expect(dismissedCount).toBe(1);
    expect(queryByTestId("scoped-error-overlay")).toBeNull();
    expect(queryByTestId("main-channel-stage")).not.toBeNull();

    // Changing resetKey (e.g. closing/reopening or switching channel) resets boundary so recovered drawer renders.
    shouldCrash = false;
    rerender(<Harness channelId="ch-2" sideOpen />);
    expect(await findByTestId("side-drawer-recovered")).toBeTruthy();
  });
});
