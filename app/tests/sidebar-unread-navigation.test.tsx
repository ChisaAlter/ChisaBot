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
import { AppSidebar } from "@/components/app-sidebar/app-sidebar";
import { BotAttentionList } from "@/components/bot-profile/attention";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { avatarKeys } from "@/lib/agents/avatars";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/keys";
import {
  type BotAttention,
  botLifecycleKeys,
} from "@/lib/bot-lifecycle/queries";
import { type ChannelSummary, channelKeys } from "@/lib/channels/queries";
import { recentConfirmationsQueryOptions } from "@/lib/confirmations";
import { userPreferencesQueryOptions } from "@/lib/settings/message-list";
import { settleReactWork } from "./settle-react-work";

/**
 * CB-151：带未读的机器人入口必须打开未读所在的已有会话。
 *
 * 这里断言的是人看得见的导航结果（锚点 href），不是内部 helper：旧行为把入口解析成「最新已加载单聊」，
 * 没有单聊时就落到 `/channel/new?agent=…`；即使未读其实在一个群聊、或在一个不是最新单聊的旧会话里。
 */

class OfflineWebSocket extends EventTarget implements WebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  extensions = "";
  protocol = "";
  readyState = 0;
  onclose: WebSocket["onclose"] = null;
  onerror: WebSocket["onerror"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onopen: WebSocket["onopen"] = null;
  readonly url: string;
  constructor(url: string | URL) {
    super();
    this.url = String(url);
  }
  close() {}
  send() {}
}

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const clients: QueryClient[] = [];

function agent(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    title: "测试机器人",
    roleDescription: "测试",
    avatarSeed: id,
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    mine: true,
  };
}

function channel(
  id: string,
  agentIds: string[],
  lastMessageAt: string,
  lastReadAt: string | null,
): ChannelSummary {
  return {
    id,
    name: id,
    agentIds,
    threadId: `${id}-thread`,
    active: true,
    lastMessageAt,
    summary: null,
    lastMessage: "未读回复",
    lastMessageAgentId: agentIds[0] ?? null,
    createdAt: "2026-11-29T00:00:00.000Z",
    pinned: false,
    lastReadAt,
  };
}

function attention(
  agentId: string,
  name: string,
  unreadChannelId: string,
): BotAttention {
  return {
    agentId,
    name,
    questions: 0,
    approvals: 0,
    handoffs: 0,
    unread: 1,
    unreadChannelId,
    paused: false,
    notify: "all",
  } as BotAttention;
}

const GROUP_UNREAD = channel(
  "group-unread",
  ["bot-group", "bot-reviewer"],
  "2026-11-30T10:00:00.000Z",
  "2026-11-30T09:00:00.000Z",
);
const OLD_DIRECT_UNREAD = channel(
  "old-direct-unread",
  ["bot-direct"],
  "2026-11-30T08:00:00.000Z",
  "2026-11-30T07:00:00.000Z",
);
const NEWER_READ_DIRECT = channel(
  "newer-read-direct",
  ["bot-direct"],
  "2026-11-30T11:00:00.000Z",
  "2026-11-30T12:00:00.000Z",
);

function seededClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  clients.push(queryClient);
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user-1",
    email: "user@example.test",
    name: "测试用户",
    role: "user",
    onboarding: null,
  });
  queryClient.setQueryData(userPreferencesQueryOptions("user-1").queryKey, {
    messageListEmphasis: "thread",
    mainBotId: null,
    brandAccent: "Chisa",
    brandRest: "Bot",
    notificationFrequency: "every-reply",
    notificationSound: "soft-blip",
  });
  queryClient.setQueryData(agentKeys.list(false), [
    agent("bot-group", "工程师"),
    agent("bot-direct", "规划师"),
    agent("bot-reviewer", "验收员"),
  ]);
  queryClient.setQueryData(botLifecycleKeys.attention, [
    attention("bot-group", "工程师", GROUP_UNREAD.id),
    attention("bot-direct", "规划师", OLD_DIRECT_UNREAD.id),
  ]);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [
      {
        channels: [GROUP_UNREAD, OLD_DIRECT_UNREAD, NEWER_READ_DIRECT],
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });
  queryClient.setQueryData(avatarKeys.all, {});
  queryClient.setQueryData(approvalInboxOptions().queryKey, {
    enabled: true,
    requests: [],
    rules: [],
    teamRules: [],
    questions: [],
  });
  queryClient.setQueryData(recentConfirmationsQueryOptions().queryKey, []);
  return queryClient;
}

function renderSidebar(open: boolean) {
  const queryClient = seededClient();
  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SidebarProvider open={open}>
          <TaskCenterProvider>
            <AppSidebar />
          </TaskCenterProvider>
        </SidebarProvider>
      </ThemeProvider>
    ),
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => null,
  });
  const newChannelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/new",
    component: () => null,
  });
  const botRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/bots/$agentId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([channelRoute, newChannelRoute, botRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function renderAttentionList() {
  const queryClient = seededClient();
  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SidebarProvider open>
          <TaskCenterProvider>
            <BotAttentionList />
          </TaskCenterProvider>
        </SidebarProvider>
      </ThemeProvider>
    ),
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => null,
  });
  const botRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/bots/$agentId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([channelRoute, botRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket;
});

beforeEach(() => {
  window.localStorage.clear();
  globalThis.fetch = Object.assign(async () => Response.json({}), {
    preconnect() {},
  }) as typeof fetch;
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = realWebSocket;
  GlobalRegistrator.unregister();
});

describe("CB-151 侧栏未读导航", () => {
  test("展开的机器人行打开未读所在会话：群聊未读不进 /channel/new，旧单聊未读优先于较新的已读单聊", async () => {
    const view = renderSidebar(true);

    const group = await waitFor(() => view.getByTitle("工程师"));
    const direct = await waitFor(() => view.getByTitle("规划师"));

    expect(group.getAttribute("href")).toBe(`/channel/${GROUP_UNREAD.id}`);
    expect(direct.getAttribute("href")).toBe(
      `/channel/${OLD_DIRECT_UNREAD.id}`,
    );
    expect(group.getAttribute("href")).not.toBe("/channel/new");
    expect(direct.getAttribute("href")).not.toBe(
      `/channel/${NEWER_READ_DIRECT.id}`,
    );
  });

  test("收起的迷你侧栏里，同一个未读机器人也打开已有未读会话", async () => {
    const view = renderSidebar(false);

    const trigger = await waitFor(() =>
      view.getByTestId("sidebar-island-peek-trigger"),
    );
    await act(async () => {
      fireEvent.click(trigger);
    });
    const mini = await waitFor(() => view.getByTitle("工程师"));
    expect(mini.getAttribute("href")).toBe(`/channel/${GROUP_UNREAD.id}`);
    expect(mini.getAttribute("href")).not.toBe("/channel/new");
  });

  test("注意力列表里的未读入口打开未读会话，而不是只进机器人资料", async () => {
    const view = renderAttentionList();

    const row = await waitFor(() =>
      view.getByRole("link", { name: /工程师：1 条未读消息/ }),
    );
    expect(row.getAttribute("href")).toBe(`/channel/${GROUP_UNREAD.id}`);
  });
});
