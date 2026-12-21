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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type Modules = {
  BusySendModePreference: typeof import("../src/components/settings/busy-send-mode-preference").BusySendModePreference;
  BUSY_SEND_MODE_STORAGE_KEY: typeof import("../src/lib/chat/busy-send-mode").BUSY_SEND_MODE_STORAGE_KEY;
  DEFAULT_BUSY_SEND_MODE: typeof import("../src/lib/chat/busy-send-mode").DEFAULT_BUSY_SEND_MODE;
  getBusySendMode: typeof import("../src/lib/chat/busy-send-mode").getBusySendMode;
  setBusySendMode: typeof import("../src/lib/chat/busy-send-mode").setBusySendMode;
  hydrateBusySendModeFromServer: typeof import("../src/lib/chat/busy-send-mode").hydrateBusySendModeFromServer;
  resetBusySendModeForTest: typeof import("../src/lib/chat/busy-send-mode").resetBusySendModeForTest;
  resolveBusySubmitMode: typeof import("../src/components/channels/composer/submission-policy").resolveBusySubmitMode;
  busyComposerPlaceholder: typeof import("../src/components/channels/composer/submission-policy").busyComposerPlaceholder;
  busySendAriaLabel: typeof import("../src/components/channels/composer/submission-policy").busySendAriaLabel;
  busySendTitle: typeof import("../src/components/channels/composer/submission-policy").busySendTitle;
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

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [pref, store, policy, search] = await Promise.all([
    import("../src/components/settings/busy-send-mode-preference"),
    import("../src/lib/chat/busy-send-mode"),
    import("../src/components/channels/composer/submission-policy"),
    import("../src/lib/settings/search"),
  ]);

  mod = {
    BusySendModePreference: pref.BusySendModePreference,
    BUSY_SEND_MODE_STORAGE_KEY: store.BUSY_SEND_MODE_STORAGE_KEY,
    DEFAULT_BUSY_SEND_MODE: store.DEFAULT_BUSY_SEND_MODE,
    getBusySendMode: store.getBusySendMode,
    setBusySendMode: store.setBusySendMode,
    hydrateBusySendModeFromServer: store.hydrateBusySendModeFromServer,
    resetBusySendModeForTest: store.resetBusySendModeForTest,
    resolveBusySubmitMode: policy.resolveBusySubmitMode,
    busyComposerPlaceholder: policy.busyComposerPlaceholder,
    busySendAriaLabel: policy.busySendAriaLabel,
    busySendTitle: policy.busySendTitle,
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
          busySendMode: body?.busySendMode ?? "smart",
        },
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;
  mod.resetBusySendModeForTest();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  mod.resetBusySendModeForTest();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

describe("busySendMode store & BusySendModePreference", () => {
  test("defaults to smart, persists to localStorage, toggles via BusySendModePreference, and syncs via PATCH /api/settings/preferences", async () => {
    expect(mod.DEFAULT_BUSY_SEND_MODE).toBe("smart");
    expect(mod.getBusySendMode()).toBe("smart");

    const queryClient = createTestClient();
    queryClient.setQueryData(["settings", "preferences", "user-1"], {
      busySendMode: "smart",
    });

    const view = render(
      h(Providers, { client: queryClient }, h(mod.BusySendModePreference)),
    );

    const smartBtn = view.getByTestId("busy-send-mode-smart");
    const queueBtn = view.getByTestId("busy-send-mode-queue");
    expect(smartBtn.getAttribute("aria-checked")).toBe("true");
    expect(queueBtn.getAttribute("aria-checked")).toBe("false");
    expect(view.getByTestId("busy-send-mode-row").textContent).toContain(
      "不排队",
    );

    fireEvent.click(queueBtn);
    expect(mod.getBusySendMode()).toBe("queue");
    expect(window.localStorage.getItem(mod.BUSY_SEND_MODE_STORAGE_KEY)).toBe(
      "queue",
    );
    expect(queueBtn.getAttribute("aria-checked")).toBe("true");
    expect(smartBtn.getAttribute("aria-checked")).toBe("false");
    expect(view.getByTestId("busy-send-mode-row").textContent).toContain(
      "输入框上方队列",
    );

    await act(async () => {
      await Promise.resolve();
    });

    const patchCall = fetchCalls.find(
      (call) =>
        call.url === "/api/settings/preferences" && call.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    expect(patchCall?.body).toEqual({ busySendMode: "queue" });
    expect(
      queryClient.getQueryData<{ busySendMode?: string }>([
        "settings",
        "preferences",
        "user-1",
      ])?.busySendMode,
    ).toBe("queue");

    fireEvent.click(smartBtn);
    expect(mod.getBusySendMode()).toBe("smart");
    expect(window.localStorage.getItem(mod.BUSY_SEND_MODE_STORAGE_KEY)).toBe(
      "smart",
    );
    expect(smartBtn.getAttribute("aria-checked")).toBe("true");
  });

  test("syncs cross-tab changes via window storage event and hydrates from server preferences", () => {
    const view = render(h(Providers, null, h(mod.BusySendModePreference)));
    const queueBtn = view.getByTestId("busy-send-mode-queue");
    const smartBtn = view.getByTestId("busy-send-mode-smart");
    expect(smartBtn.getAttribute("aria-checked")).toBe("true");

    window.localStorage.setItem(mod.BUSY_SEND_MODE_STORAGE_KEY, "queue");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: mod.BUSY_SEND_MODE_STORAGE_KEY,
          newValue: "queue",
          storageArea: window.localStorage,
        }),
      );
    });
    expect(mod.getBusySendMode()).toBe("queue");
    expect(queueBtn.getAttribute("aria-checked")).toBe("true");

    act(() => {
      mod.hydrateBusySendModeFromServer({ busySendMode: "smart" });
    });
    expect(mod.getBusySendMode()).toBe("smart");
    expect(smartBtn.getAttribute("aria-checked")).toBe("true");
    // Server hydration must never loop back a PATCH request.
    expect(fetchCalls).toHaveLength(0);
  });

  test("hydrates automatically from existing TanStack Query preferences cache", () => {
    const queryClient = createTestClient();
    queryClient.setQueryData(["settings", "preferences", "user-2"], {
      busySendMode: "queue",
    });

    const view = render(
      h(Providers, { client: queryClient }, h(mod.BusySendModePreference)),
    );
    expect(mod.getBusySendMode()).toBe("queue");
    expect(
      view.getByTestId("busy-send-mode-queue").getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("is discoverable via settings search keywords", () => {
    for (const query of ["排队", "不排队", "插话", "后台子代理", "busySendMode"]) {
      const hits = mod.searchSettings(query, {
        admin: false,
        desktop: false,
        extras: [],
        accountsUi: true,
      });
      expect(hits.some((hit) => hit.item?.id === "busy-send-mode")).toBe(true);
    }
  });
});

describe("resolveBusySubmitMode & composer busy copy", () => {
  test("always resolves to send when idle regardless of preferred mode or gesture", () => {
    for (const preferred of ["smart", "queue"] as const) {
      for (const gesture of ["enter", "button", "mod-enter"] as const) {
        expect(
          mod.resolveBusySubmitMode({
            preferred,
            busy: false,
            gesture,
          }),
        ).toBe("send");
      }
    }
  });

  test("follows preferred mode on enter/button and inverts on mod-enter when busy", () => {
    expect(
      mod.resolveBusySubmitMode({
        preferred: "smart",
        busy: true,
        gesture: "enter",
      }),
    ).toBe("smart");
    expect(
      mod.resolveBusySubmitMode({
        preferred: "smart",
        busy: true,
        gesture: "button",
      }),
    ).toBe("smart");
    expect(
      mod.resolveBusySubmitMode({
        preferred: "smart",
        busy: true,
        gesture: "mod-enter",
      }),
    ).toBe("queue");

    expect(
      mod.resolveBusySubmitMode({
        preferred: "queue",
        busy: true,
        gesture: "enter",
      }),
    ).toBe("queue");
    expect(
      mod.resolveBusySubmitMode({
        preferred: "queue",
        busy: true,
        gesture: "button",
        coarsePointer: true,
      }),
    ).toBe("queue");
    expect(
      mod.resolveBusySubmitMode({
        preferred: "queue",
        busy: true,
        gesture: "mod-enter",
      }),
    ).toBe("smart");
  });

  test("returns clear Chinese placeholder, aria-label, and title for both modes", () => {
    expect(mod.busyComposerPlaceholder("smart")).toContain("直接发送");
    expect(mod.busyComposerPlaceholder("smart", "Chisa")).toContain(
      "Chisa正在回复",
    );
    expect(mod.busyComposerPlaceholder("queue")).toContain("加入队列");
    expect(
      mod.busyComposerPlaceholder("queue", "Chisa", { portrait: true }),
    ).toBe("输入后加入队列…");
    expect(
      mod.busyComposerPlaceholder("smart", undefined, { portrait: true }),
    ).toBe("可直接输入插话…");

    expect(mod.busySendAriaLabel("smart")).toContain("智能打断");
    expect(mod.busySendAriaLabel("queue")).toBe("加入待发队列");
    expect(mod.busySendTitle("smart", { isMac: true })).toContain("⌘↵");
    expect(mod.busySendTitle("queue", { isMac: false })).toContain("Ctrl+↵");
  });
});
