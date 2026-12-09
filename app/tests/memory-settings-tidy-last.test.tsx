import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";

type MemoryRouteModule = typeof import("../src/routes/_authed/settings/memory");

let memoryRouteModule: MemoryRouteModule;
let registeredHere = false;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  memoryRouteModule = await import("../src/routes/_authed/settings/memory");
}, 20_000);

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("MemoryPage lazy /api/memory-notes/dream/last fetching", () => {
  test("mounting MemoryPage issues zero /dream or /dream/last requests; opening More menu requests only /dream/last", async () => {
    const requestedUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);

      if (url.endsWith("/api/me")) {
        return new Response(
          JSON.stringify({
            user: {
              id: "u1",
              email: "u1@example.com",
              name: "Tester",
              role: "member",
              onboarding: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/memory-notes")) {
        return new Response(
          JSON.stringify({ notes: [], bots: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/agents")) {
        return new Response(
          JSON.stringify({ agents: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/memory-notes/dream/last")) {
        return new Response(
          JSON.stringify({
            last: {
              batchId: "tidy_1234567890",
              createdAt: new Date().toISOString(),
              mergedCount: 2,
              deduplicatedCount: 0,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const MemoryPage = memoryRouteModule.Route.options.component;
    expect(MemoryPage).toBeDefined();

    const rootRoute = createRootRoute();
    const authedRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: "_authed",
    });
    const memoryRoute = createRoute({
      getParentRoute: () => authedRoute,
      path: "/settings/memory",
      component: MemoryPage,
    });
    const routeTree = rootRoute.addChildren([
      authedRoute.addChildren([memoryRoute]),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/settings/memory"] }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const rendered = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(RouterProvider, { router }),
      ),
    );

    // Wait for initial mount queries to settle
    await waitFor(() => {
      expect(rendered.getByTestId("memory-more-btn")).toBeTruthy();
      expect(
        requestedUrls.some((url) => url.endsWith("/api/memory-notes")),
      ).toBe(true);
    });

    // Regression assertion: mount MUST NOT call /api/memory-notes/dream or /api/memory-notes/dream/last
    expect(
      requestedUrls.filter((url) => url.includes("/api/memory-notes/dream")),
    ).toHaveLength(0);

    // Open the "More" dropdown menu
    const moreBtn = rendered.getByTestId("memory-more-btn");
    fireEvent.click(moreBtn);

    // Opening the More menu MUST call ONLY /api/memory-notes/dream/last (never /api/memory-notes/dream)
    await waitFor(() => {
      expect(
        requestedUrls.some((url) =>
          url.endsWith("/api/memory-notes/dream/last"),
        ),
      ).toBe(true);
    });

    const dreamCalls = requestedUrls.filter((url) =>
      url.endsWith("/api/memory-notes/dream"),
    );
    const dreamLastCalls = requestedUrls.filter((url) =>
      url.endsWith("/api/memory-notes/dream/last"),
    );
    expect(dreamCalls).toHaveLength(0);
    expect(dreamLastCalls.length).toBeGreaterThanOrEqual(1);

    // Undo menu item renders once /dream/last resolves
    await waitFor(() => {
      expect(rendered.getByTestId("memory-dream-undo-btn")).toBeTruthy();
    });

    queryClient.clear();
  });
});
