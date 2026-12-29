import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type Modules = {
  ContinueUnfinishedWorkPreference: typeof import("../src/components/settings/continue-unfinished-work-preference").ContinueUnfinishedWorkPreference;
  searchSettings: typeof import("../src/lib/settings/search").searchSettings;
};

let mod: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

type FetchCall = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
};

let fetchCalls: FetchCall[] = [];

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

function Providers({
  client,
  children,
}: {
  client?: QueryClient;
  children?: ReactNode;
}) {
  const queryClient = client ?? createTestClient();
  return h(QueryClientProvider, { client: queryClient }, children);
}

function seedPreferences(
  client: QueryClient,
  preferences: Record<string, unknown>,
) {
  client.setQueryData(["auth", "current-user"], {
    id: "user-1",
    email: "user@example.com",
    name: "User",
    role: "user",
    onboarding: null,
  });
  client.setQueryData(["settings", "preferences", "user-1"], preferences);
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [pref, search] = await Promise.all([
    import("../src/components/settings/continue-unfinished-work-preference"),
    import("../src/lib/settings/search"),
  ]);
  mod = {
    ContinueUnfinishedWorkPreference: pref.ContinueUnfinishedWorkPreference,
    searchSettings: search.searchSettings,
  };
});

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    fetchCalls.push({ url, method, body });
    return new Response(
      JSON.stringify({
        preferences: {
          continueUnfinishedWork: body?.continueUnfinishedWork ?? true,
        },
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

describe("ContinueUnfinishedWorkPreference", () => {
  test("defaults to on when the preference is missing", () => {
    const queryClient = createTestClient();
    seedPreferences(queryClient, {});
    const view = render(
      h(
        Providers,
        { client: queryClient },
        h(mod.ContinueUnfinishedWorkPreference),
      ),
    );
    const toggle = view.getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(
      view.getByTestId("continue-unfinished-work-row").textContent,
    ).toContain("继续未完成的工作");
  });

  test("toggles off and PATCHes the preference", async () => {
    const queryClient = createTestClient();
    seedPreferences(queryClient, { continueUnfinishedWork: true });
    const view = render(
      h(
        Providers,
        { client: queryClient },
        h(mod.ContinueUnfinishedWorkPreference),
      ),
    );
    const toggle = view.getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(view.getByRole("switch").getAttribute("aria-checked")).toBe(
        "false",
      );
    });

    const patchCall = fetchCalls.find((call) => call.method === "PATCH");
    expect(patchCall?.url).toContain("/api/settings/preferences");
    expect(patchCall?.body).toEqual({ continueUnfinishedWork: false });
  });

  test("is discoverable via settings search keywords", () => {
    const results = mod.searchSettings("继续未完成的工作", {
      admin: false,
      desktop: false,
      extras: [],
      accountsUi: true,
    });
    expect(
      results.some((result) => result.item?.id === "continue-unfinished-work"),
    ).toBe(true);
  });
});
