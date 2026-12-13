import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { ScopedErrorBoundary } from "@/components/crash-recovery-card";
import { ServerConnectionBanner } from "@/components/layout/server-connection-banner";
import {
  isTransientSystemUpdateError,
  UpdatesScreen,
} from "@/components/system-update/updates-screen";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import {
  resetChannelConnectionStateForTest,
  useChannelEvents,
} from "@/lib/channels/use-channel-events";
import { ClientError } from "@/lib/client";
import { deploymentKeys } from "@/lib/deployment/queries";
import { clientDiagnostics } from "@/lib/diagnostics/ring-buffer";
import { systemUpdateKeys } from "@/lib/system-update";
import type { SystemUpdateOverview } from "../../shared/system-update";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new Event("close") as CloseEvent);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
const activeClients: QueryClient[] = [];

beforeEach(() => {
  FakeWebSocket.instances = [];
  resetChannelConnectionStateForTest();
  clientDiagnostics.clear();
  delete (window as unknown as { chisabotPC?: unknown }).chisabotPC;
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  delete (window as unknown as { chisabotPC?: unknown }).chisabotPC;
  resetChannelConnectionStateForTest();
  clientDiagnostics.clear();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("useChannelEvents + ServerConnectionBanner", () => {
  async function renderBannerHarness(graceMs = 30) {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    function Harness() {
      useChannelEvents();
      return <ServerConnectionBanner graceMs={graceMs} />;
    }

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: Harness,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    return render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  test("stays hidden during grace window, appears on sustained drop, reconnects immediately on click or online event", async () => {
    const view = await renderBannerHarness(35);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(view.queryByTestId("server-connection-banner")).toBeNull();

    // Open initial socket then drop it.
    act(() => {
      FakeWebSocket.instances[0]?.emitOpen();
      FakeWebSocket.instances[0]?.emitClose();
    });

    // Hidden immediately within grace window.
    expect(view.queryByTestId("server-connection-banner")).toBeNull();

    // Appears once grace period expires.
    await waitFor(() => {
      expect(view.getByTestId("server-connection-banner")).toBeTruthy();
    });

    const countBeforeClick = FakeWebSocket.instances.length;
    fireEvent.click(view.getByTestId("server-connection-reconnect"));
    expect(FakeWebSocket.instances.length).toBe(countBeforeClick + 1);

    // Offline event updates banner state; online event triggers immediate reconnect.
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(
      view.getByTestId("server-connection-banner").getAttribute("data-status"),
    ).toBe("offline");

    const countBeforeOnline = FakeWebSocket.instances.length;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(FakeWebSocket.instances.length).toBe(countBeforeOnline + 1);

    // Opening the new socket hides the banner immediately.
    act(() => {
      FakeWebSocket.instances.at(-1)?.emitOpen();
    });
    expect(view.queryByTestId("server-connection-banner")).toBeNull();
  });

  test("does not render in Electron desktop sessions where PcLinkHint handles local link status", async () => {
    (window as unknown as { chisabotPC?: object }).chisabotPC = {
      version: "0.1.230",
    };
    const view = await renderBannerHarness(10);

    act(() => {
      FakeWebSocket.instances[0]?.emitOpen();
      FakeWebSocket.instances[0]?.emitClose();
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(view.queryByTestId("server-connection-banner")).toBeNull();
  });
});

describe("UpdatesScreen transient reconnect and unmount abort", () => {
  test("classifies 502/503/504/network errors as transient and 403 as non-transient", () => {
    expect(isTransientSystemUpdateError(new ClientError("Bad Gateway", 502))).toBe(
      true,
    );
    expect(
      isTransientSystemUpdateError(new ClientError("Service Unavailable", 503)),
    ).toBe(true);
    expect(isTransientSystemUpdateError(new TypeError("Failed to fetch"))).toBe(
      true,
    );
    expect(isTransientSystemUpdateError(new ClientError("Forbidden", 403))).toBe(
      false,
    );
  });

  function makeOverview(
    overrides: Partial<SystemUpdateOverview> = {},
  ): SystemUpdateOverview {
    return {
      configured: true,
      updaterOnline: true,
      updaterOutdated: false,
      running: {
        version: "0.1.230",
        commit: "abcdef1234567890",
        buildId: "build-230",
        builtAt: "2026-12-13T00:00:00.000Z",
      },
      current: {
        image: "chisabot:0.1.230",
        commit: "abcdef1234567890",
        deployedAt: "2026-12-13T00:00:00.000Z",
      },
      latest: {
        sha: "abcdef1234567890",
        subject: "chore: release",
        date: "2026-12-13T00:00:00.000Z",
      },
      behind: 0,
      commits: [],
      depsChanged: false,
      estimates: {},
      pending: [],
      externalBusy: false,
      job: null,
      history: [],
      warnings: [],
      source: {
        kind: "github",
        repo: "ChisaAlter/ChisaBot",
        branch: "main",
        fetchedAt: "2026-12-13T00:00:00.000Z",
      },
      updatedAt: "2026-12-13T00:00:00.000Z",
      ...overrides,
    };
  }

  async function renderUpdatesScreen(client: QueryClient) {
    client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
      id: "u-admin",
      email: "admin@chisabot.local",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    client.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "cloud-vps",
      accountsUi: true,
      extras: [],
    });

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: UpdatesScreen,
    });
    const connectionRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/connection",
      component: () => <div>{"连接"}</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, connectionRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    return render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  test("renders reconnecting state on 502 and recovers automatically when endpoint responds", async () => {
    let failUpdateEndpoint = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/system-update")) {
        if (failUpdateEndpoint) {
          return new Response(JSON.stringify({ error: "Bad Gateway" }), {
            status: 502,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(makeOverview()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = await renderUpdatesScreen(client);

    await waitFor(() => {
      expect(view.getByTestId("system-update-reconnecting")).toBeTruthy();
    });

    // Endpoint comes back up and clicking retry recovers cleanly.
    failUpdateEndpoint = false;
    fireEvent.click(view.getByRole("button", { name: "立即重试" }));

    await waitFor(() => {
      expect(view.queryByTestId("system-update-reconnecting")).toBeNull();
    });
  });

  test("aborts active update check loop on unmount without polling further", async () => {
    let pollCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/admin/system-update/check")) {
        return new Response(
          JSON.stringify({ id: "req-1", overview: makeOverview({ pending: ["check"] }) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/admin/system-update")) {
        if (init?.method !== "POST") {
          pollCalls += 1;
        }
        return new Response(JSON.stringify(makeOverview()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    activeClients.push(client);
    client.setQueryData(systemUpdateKeys.overview, makeOverview());

    const view = await renderUpdatesScreen(client);
    const checkBtn = await waitFor(() =>
      view.getByRole("button", { name: "检查服务端更新" }),
    );
    const callsBeforeCheck = pollCalls;

    fireEvent.click(checkBtn);
    await Promise.resolve();
    view.unmount();

    // Wait briefly to confirm aborted loop never invokes loadSystemUpdate again.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pollCalls).toBe(callsBeforeCheck);
  });
});

describe("PanelRail ScopedErrorBoundary sidebar diagnostics and resetKey", () => {
  test("records crash diagnostics, renders sidebar error card, and resets when resetKey changes", () => {
    console.error = () => {};

    function ExplodingRail({ shouldThrow }: { shouldThrow: boolean }) {
      if (shouldThrow) {
        throw new Error("right rail boom");
      }
      return <div data-testid="rail-ok">{"右栏正常"}</div>;
    }

    const view = render(
      <ScopedErrorBoundary
        resetKey="bot-a"
        scope="sidebar"
        title="右栏暂时无法显示"
        variant="sidebar"
      >
        <ExplodingRail shouldThrow />
      </ScopedErrorBoundary>,
    );

    expect(view.getByText("右栏暂时无法显示")).toBeTruthy();
    const entries = clientDiagnostics.snapshot();
    expect(entries.length).toBeGreaterThan(0);
    expect(
      entries.some((entry) => (entry.message ?? "").includes("right rail boom")),
    ).toBe(true);

    view.rerender(
      <ScopedErrorBoundary
        resetKey="bot-b"
        scope="sidebar"
        title="右栏暂时无法显示"
        variant="sidebar"
      >
        <ExplodingRail shouldThrow={false} />
      </ScopedErrorBoundary>,
    );

    expect(view.getByTestId("rail-ok").textContent).toBe("右栏正常");
  });
});
