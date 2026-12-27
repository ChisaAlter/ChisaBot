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
import { act, cleanup, render } from "@testing-library/react";
import {
  type AgentChannel,
  type ChannelPage,
  channelKeys,
} from "@/lib/channels/queries";
import {
  type ChannelActivityEvent,
  resetChannelConnectionStateForTest,
  useChannelEvents,
} from "@/lib/channels/use-channel-events";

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

  emitMessage(payload: unknown) {
    this.onmessage?.({
      data: JSON.stringify(payload),
    } as MessageEvent);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

beforeEach(() => {
  FakeWebSocket.instances = [];
  resetChannelConnectionStateForTest();
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  resetChannelConnectionStateForTest();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

function rosterPage(channel: {
  id: string;
  lastMessageAt: string | null;
}): ChannelPage {
  return {
    channels: [
      {
        id: channel.id,
        name: "研究助理",
        agentIds: ["agent-1"],
        threadId: "thread-1",
        active: true,
        lastMessageAt: channel.lastMessageAt,
        summary: null,
        lastMessage: null,
        lastMessageAgentId: null,
        createdAt: "2026-12-27T08:00:00.000Z",
        pinned: false,
        lastReadAt: null,
      },
    ],
    nextCursor: null,
  };
}

function detail(channel: {
  id: string;
  lastMessageAt: string | null;
}): AgentChannel {
  return {
    id: channel.id,
    name: "研究助理",
    agentIds: ["agent-1"],
    threadId: "thread-1",
    active: true,
    lastMessageAt: channel.lastMessageAt,
  };
}

async function renderSocketHarness(client: QueryClient) {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  globalThis.fetch = (() =>
    Promise.reject(new Error("offline in test"))) as unknown as typeof fetch;

  function Harness() {
    useChannelEvents();
    return null;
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

  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("channel activity socket keeps the detail cache fresh (F1)", () => {
  test("first message activity advances detail lastMessageAt from null without a refetch", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    client.setQueryData(channelKeys.list(), {
      pages: [rosterPage({ id: "channel-1", lastMessageAt: null })],
      pageParams: [""],
    });
    client.setQueryData(
      channelKeys.detail("channel-1"),
      detail({ id: "channel-1", lastMessageAt: null }),
    );

    await renderSocketHarness(client);
    const socket = FakeWebSocket.instances[0];
    expect(socket).toBeTruthy();

    const activity: ChannelActivityEvent = {
      channelId: "channel-1",
      lastMessage: "你好",
      lastMessageAt: "2026-12-27T09:00:00.000Z",
      lastMessageAgentId: "agent-1",
    };
    act(() => {
      socket?.emitOpen();
      socket?.emitMessage(activity);
    });

    const patchedDetail = client.getQueryData<AgentChannel>(
      channelKeys.detail("channel-1"),
    );
    expect(patchedDetail?.lastMessageAt).toBe("2026-12-27T09:00:00.000Z");
  });

  test("detail cache is not regressed by an older or duplicate timestamp", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    client.setQueryData(channelKeys.list(), {
      pages: [
        rosterPage({
          id: "channel-1",
          lastMessageAt: "2026-12-27T09:00:00.000Z",
        }),
      ],
      pageParams: [""],
    });
    client.setQueryData(
      channelKeys.detail("channel-1"),
      detail({ id: "channel-1", lastMessageAt: "2026-12-27T09:30:00.000Z" }),
    );

    await renderSocketHarness(client);
    const socket = FakeWebSocket.instances[0];

    act(() => {
      socket?.emitOpen();
      socket?.emitMessage({
        channelId: "channel-1",
        lastMessage: "旧的一条",
        lastMessageAt: "2026-12-27T09:00:00.000Z",
        lastMessageAgentId: "agent-1",
      } satisfies ChannelActivityEvent);
    });

    const patchedDetail = client.getQueryData<AgentChannel>(
      channelKeys.detail("channel-1"),
    );
    expect(patchedDetail?.lastMessageAt).toBe("2026-12-27T09:30:00.000Z");
  });

  test("missing detail cache stays untouched and no fetch is forced", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    client.setQueryData(channelKeys.list(), {
      pages: [rosterPage({ id: "channel-1", lastMessageAt: null })],
      pageParams: [""],
    });

    await renderSocketHarness(client);
    const socket = FakeWebSocket.instances[0];

    act(() => {
      socket?.emitOpen();
      socket?.emitMessage({
        channelId: "channel-1",
        lastMessage: "你好",
        lastMessageAt: "2026-12-27T09:00:00.000Z",
        lastMessageAgentId: "agent-1",
      } satisfies ChannelActivityEvent);
    });

    expect(
      client.getQueryData(channelKeys.detail("channel-1")),
    ).toBeUndefined();
  });

  test("delete events never write lastMessageAt into the detail cache", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    client.setQueryData(channelKeys.list(), {
      pages: [
        rosterPage({
          id: "channel-1",
          lastMessageAt: "2026-12-27T09:00:00.000Z",
        }),
      ],
      pageParams: [""],
    });
    client.setQueryData(
      channelKeys.detail("channel-1"),
      detail({ id: "channel-1", lastMessageAt: "2026-12-27T09:00:00.000Z" }),
    );

    await renderSocketHarness(client);
    const socket = FakeWebSocket.instances[0];

    act(() => {
      socket?.emitOpen();
      socket?.emitMessage({
        channelId: "channel-1",
        lastMessage: null,
        lastMessageAt: "2026-12-27T10:00:00.000Z",
        lastMessageAgentId: null,
        deleted: true,
      } satisfies ChannelActivityEvent);
    });

    const patchedDetail = client.getQueryData<AgentChannel>(
      channelKeys.detail("channel-1"),
    );
    expect(patchedDetail?.lastMessageAt).toBe("2026-12-27T09:00:00.000Z");
  });
});
