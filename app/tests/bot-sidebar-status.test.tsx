import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BotStatusMarker } from "@/components/agents/bot-status-marker";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import {
  type BotSidebarStatus,
  botSidebarStatus,
} from "@/lib/bot-lifecycle/status-marker";
import { markChannelReadMutationOptions } from "@/lib/channels/mutations";

const attention = (
  overrides: Partial<{
    questions: number;
    approvals: number;
    handoffs: number;
    unread: number;
    errorAt: string | null;
  }> = {},
) => ({
  questions: 0,
  approvals: 0,
  handoffs: 0,
  unread: 0,
  errorAt: null,
  ...overrides,
});

let registeredHere = false;

beforeAll(() => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("sidebar Bot status derivation", () => {
  test("error beats input, unread and running", () => {
    expect(
      botSidebarStatus({
        attention: attention({
          errorAt: "2026-12-27T08:00:00.000Z",
          approvals: 2,
          unread: 3,
        }),
        busy: true,
        selected: false,
      }),
    ).toBe("error");
  });

  test("an approval, question or stuck handoff is the yellow input state", () => {
    for (const [field, value] of [
      ["approvals", 1],
      ["questions", 1],
      ["handoffs", 1],
    ] as const) {
      expect(
        botSidebarStatus({
          attention: attention({ [field]: value, unread: 2 }),
          busy: true,
          selected: false,
        }),
      ).toBe("input");
    }
  });

  test("completed-unread beats running, and opening the row clears it", () => {
    const unread = attention({ unread: 1 });
    expect(
      botSidebarStatus({ attention: unread, busy: true, selected: false }),
    ).toBe("unread");
    expect(
      botSidebarStatus({ attention: unread, busy: false, selected: true }),
    ).toBe("none");
    expect(
      botSidebarStatus({ attention: unread, busy: true, selected: true }),
    ).toBe("running");
  });

  test("running needs the live busy signal and is otherwise the default", () => {
    expect(
      botSidebarStatus({
        attention: attention(),
        busy: true,
        selected: false,
      }),
    ).toBe("running");
    expect(
      botSidebarStatus({
        attention: attention(),
        busy: false,
        selected: false,
      }),
    ).toBe("none");
    expect(
      botSidebarStatus({ attention: undefined, busy: false, selected: false }),
    ).toBe("none");
    expect(
      botSidebarStatus({ attention: undefined, busy: true, selected: false }),
    ).toBe("running");
  });
});

describe("BotStatusMarker", () => {
  test("renders nothing for the default state", () => {
    const { container } = render(
      <BotStatusMarker label="默认" status="none" />,
    );
    expect(container.firstChild).toBeNull();
  });

  test("every non-default state is one accessible, labelled marker", () => {
    const states: Exclude<BotSidebarStatus, "none">[] = [
      "error",
      "input",
      "unread",
      "running",
    ];
    for (const status of states) {
      const { getByRole, container } = render(
        <BotStatusMarker label={`状态 ${status}`} status={status} />,
      );
      const marker = getByRole("img", { name: `状态 ${status}` });
      expect(marker.getAttribute("data-status")).toBe(status);
      expect(marker.className).toContain("bot-status-marker");
      expect(container.firstChild).toBe(marker);
      cleanup();
    }
  });
});

describe("opening a Bot conversation clears its completed-unread marker", () => {
  test("a successful read receipt refreshes the Bot attention query", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidate = spyOn(queryClient, "invalidateQueries");
    function MarkRead() {
      const mutation = useMutation(markChannelReadMutationOptions(queryClient));
      return (
        <button onClick={() => mutation.mutate("ch-unread")} type="button">
          read
        </button>
      );
    }
    try {
      const { getByRole } = render(
        <QueryClientProvider client={queryClient}>
          <MarkRead />
        </QueryClientProvider>,
      );
      fireEvent.click(getByRole("button", { name: "read" }));
      await waitFor(() => {
        expect(invalidate).toHaveBeenCalledWith({
          queryKey: botLifecycleKeys.attention,
        });
      });
    } finally {
      globalThis.fetch = originalFetch;
      queryClient.clear();
    }
  });
});
