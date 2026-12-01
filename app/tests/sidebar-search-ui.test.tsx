import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppSidebar } from "@/components/app-sidebar/app-sidebar";
import { GroupChatView } from "@/components/channels/group-chat-view";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/queries";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import {
  findMessageRow,
  focusMessageInChat,
  MESSAGE_FLASH_CLASS,
} from "@/lib/channels/focus-message";
import { groupKeys } from "@/lib/channels/group-api";
import { type ChannelSummary, channelKeys } from "@/lib/channels/queries";
import type { ChannelSearchHit } from "@/lib/channels/search";
import { userPreferencesQueryOptions } from "@/lib/settings/message-list";
import { setSidebarSearch } from "@/lib/sidebar-search";
import { settleReactWork } from "./settle-react-work";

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

let originalFetch: typeof fetch;
let originalWebSocket: typeof WebSocket;
let registeredHere = false;
let searchHitsResponse: ChannelSearchHit[] = [];
const searchRequests: string[] = [];
const clients: QueryClient[] = [];

function channel(overrides: Partial<ChannelSummary>): ChannelSummary {
  return {
    id: "ch-1",
    name: "星灵",
    agentIds: ["bot-star"],
    threadId: "th-1",
    active: true,
    lastMessageAt: "2026-12-01T10:00:00.000Z",
    summary: "日常任务",
    lastMessage: "今天一切正常",
    lastMessageAgentId: "bot-star",
    createdAt: "2026-12-01T09:00:00.000Z",
    pinned: false,
    lastReadAt: null,
    ...overrides,
  };
}

function renderSidebar() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(queryClient);
  queryClient.setQueryData(userPreferencesQueryOptions("user").queryKey, {
    messageListEmphasis: "thread" as const,
    mainBotId: "bot-star",
    brandAccent: "Chisa",
    brandRest: "Bot",
    notificationFrequency: "every-reply" as const,
    notificationSound: "soft-blip" as const,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user",
    email: "user@example.com",
    role: "user",
    onboarding: null,
  });
  queryClient.setQueryData(agentKeys.list(false), [
    {
      id: "bot-star",
      name: "星灵",
      title: "私人总管",
      hidden: false,
      pinned: false,
    },
    {
      id: "bot-qa",
      name: "质量顾问",
      title: "回归测试专家",
      hidden: false,
      pinned: false,
    },
    {
      id: "bot-fresh",
      name: "新来助手",
      title: "尚无会话的新机器人",
      hidden: false,
      pinned: false,
    },
  ]);
  queryClient.setQueryDefaults(botLifecycleKeys.attention, {
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false,
  });
  queryClient.setQueryData(botLifecycleKeys.attention, []);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [{ channels: [channel({})], nextCursor: "page-2" }],
    pageParams: [""],
  });

  const routeTree = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SidebarProvider>
          <TaskCenterProvider>
            <AppSidebar />
          </TaskCenterProvider>
        </SidebarProvider>
      </ThemeProvider>
    ),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3010" });
    registeredHere = true;
  }
  originalFetch = globalThis.fetch;
  originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = OfflineWebSocket;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/channels/search")) {
        searchRequests.push(url);
        return Response.json({ hits: searchHitsResponse });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
});

beforeEach(() => {
  searchHitsResponse = [];
  searchRequests.length = 0;
});

afterEach(() => {
  cleanup();
  setSidebarSearch("");
  for (const client of clients) client.clear();
  clients.length = 0;
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  if (registeredHere && GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

describe("CB-157 sidebar search DOM regression", () => {
  test("shows matching bot group including bots without conversations and avoids false empty state", async () => {
    const view = renderSidebar();
    const user = userEvent.setup({ document: view.container.ownerDocument });
    const search = await view.findByRole("combobox", { name: "搜索会话" });
    await user.type(search, "新来助手");

    const botRow = await view.findByTestId("search-bot-row");
    expect(botRow.getAttribute("href")).toBe("/channel/new?agent=bot-fresh");
    expect(view.getByText("机器人")).toBeTruthy();

    // 快速键入防抖后仅发一次服务端搜索请求，且不误报空状态
    await waitFor(() => expect(searchRequests).toHaveLength(1));
    expect(view.queryByText("没有会话匹配您的搜索")).toBeNull();

    // 键盘 ↑/↓ 选中机器人选项并命中 styles.css 的真实高亮选择器
    const css = readFileSync(
      join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    const activeSelector =
      '#sidebar-search-results [role="option"][data-search-active]';
    expect(css).toContain(activeSelector);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    const listbox = view.getByRole("listbox", { name: "搜索结果" });
    const options = within(listbox).getAllByRole("option");
    await waitFor(() =>
      expect(search.getAttribute("aria-activedescendant")).toBe(
        options[0]?.id ?? "",
      ),
    );
    expect(options[0]?.matches(activeSelector)).toBe(true);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
  });

  test("matching bot with existing channel opens that channel and page-2+ metadata hit renders cleanly", async () => {
    searchHitsResponse = [
      {
        channelId: "ch-page2-meta",
        threadId: "th-page2-meta",
        name: "星灵",
        summary: "星灵年度回顾",
        snippet: "星灵年度回顾",
        highlight: { start: 0, end: 2 },
        messageId: null,
        role: null,
        agentId: "bot-star",
        agentIds: ["bot-star"],
        matchKind: "metadata",
        updatedAt: "2026-11-20T08:00:00.000Z",
      },
    ];

    const view = renderSidebar();
    act(() => setSidebarSearch("星灵"));

    const botRow = await view.findByTestId("search-bot-row");
    expect(botRow.getAttribute("href")).toBe("/channel/ch-1");

    const metaLink = (await view.findByText("星灵年度回顾")).closest(
      "a",
    ) as HTMLAnchorElement;
    expect(metaLink.getAttribute("href")).toBe("/channel/ch-page2-meta");
    expect(metaLink.querySelector("svg, img, [data-bot-avatar]")).toBeTruthy();
  });

  test("renders non-blank avatars for page-2+ 1:1 hits and group chat hits via hit.agentId / hit.agentIds", async () => {
    searchHitsResponse = [
      {
        channelId: "ch-page2-direct",
        threadId: "th-page2-direct",
        name: "质量顾问",
        summary: "分页外 1:1 复盘",
        snippet: "关于 压测方案 的详细记录",
        highlight: { start: 3, end: 7 },
        messageId: "m-page2-1",
        role: "assistant",
        agentId: "bot-qa",
        updatedAt: "2026-12-01T08:00:00.000Z",
      },
      {
        channelId: "ch-page2-group",
        threadId: "",
        name: "发布评审群",
        summary: "多 Bot 群聊",
        snippet: "请大家复核 压测方案 指标",
        highlight: { start: 6, end: 10 },
        messageId: "gm-page2-1",
        role: "user",
        agentId: null,
        agentIds: ["bot-star", "bot-qa"],
        matchKind: "message",
        updatedAt: "2026-12-01T09:00:00.000Z",
      },
    ];

    const view = renderSidebar();
    act(() => setSidebarSearch("压测方案"));

    const directLink = (await view.findByText("分页外 1:1 复盘")).closest(
      "a",
    ) as HTMLAnchorElement;
    expect(directLink.getAttribute("href")).toBe(
      "/channel/ch-page2-direct?message=m-page2-1",
    );
    // 分页外 1:1 行渲染了真实头像（非空壳）与机器人名
    expect(
      directLink.querySelector("svg, img, [data-bot-avatar]"),
    ).toBeTruthy();
    expect(
      within(directLink).getByTestId("search-hit-meta").textContent,
    ).toContain("质量顾问");

    const groupLink = (await view.findByText("多 Bot 群聊")).closest(
      "a",
    ) as HTMLAnchorElement;
    expect(groupLink.getAttribute("href")).toBe(
      "/channel/ch-page2-group?message=gm-page2-1",
    );
    // 分页外群聊行渲染多 Bot 头像且来源标「群聊」
    expect(
      groupLink.querySelectorAll("svg, img").length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      within(groupLink).getByTestId("search-hit-meta").textContent,
    ).toContain("群聊");
  });

  test("GroupChatView mounts data-message-id on user and bot rows so MessageFind deep-links work", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    clients.push(queryClient);
    queryClient.setQueryData(groupKeys.detail("ch-group-1"), {
      bots: [
        { id: "bot-star", name: "星灵" },
        { id: "bot-qa", name: "质量顾问" },
      ],
      people: [
        {
          userId: "user",
          email: "user@example.com",
          name: "测试用户",
          creator: true,
        },
      ],
      messages: [
        {
          id: "gm-u1",
          channelId: "ch-group-1",
          ownerUserId: "user",
          agentId: null,
          threadId: null,
          text: "检查群聊深链定位",
          status: "completed" as const,
          createdAt: "2026-12-01T09:00:00.000Z",
        },
        {
          id: "gm-b1",
          channelId: "ch-group-1",
          ownerUserId: "user",
          agentId: "bot-qa",
          threadId: "gt-1",
          text: "已确认锚点对齐",
          status: "completed" as const,
          createdAt: "2026-12-01T09:01:00.000Z",
        },
      ],
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <GroupChatView
          channel={{
            id: "ch-group-1",
            name: "群聊测试",
            agentIds: ["bot-star", "bot-qa"],
            active: true,
          }}
        />
      </QueryClientProvider>,
    );

    const userRow = findMessageRow("gm-u1", view.container);
    const botRow = findMessageRow("gm-b1", view.container);
    expect(userRow).not.toBeNull();
    expect(botRow).not.toBeNull();
    expect(userRow?.getAttribute("data-group-message-id")).toBe("gm-u1");
    expect(botRow?.getAttribute("data-group-message-id")).toBe("gm-b1");
    expect(
      focusMessageInChat("gm-b1", {
        root: view.container,
        behavior: "auto",
        flashMs: 50,
      }),
    ).toBe(true);
    expect(botRow?.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true);
  });
});
