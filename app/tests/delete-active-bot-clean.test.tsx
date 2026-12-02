import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { DeleteBotDialog } from "@/components/agents/delete-bot-dialog";
import * as ChannelChatModule from "@/components/channels/channel-chat";
import { ChannelPage } from "@/components/channels/channel-page";
import { KeepAliveStage } from "@/components/layout/keep-alive";
import { useLivePanels } from "@/components/panels/live-panels-query";
import {
  isChannelDeleted,
  resetDeletedGuardForTests,
} from "@/lib/agents/deleted-guard";
import { useLanding } from "@/lib/agents/landing";
import { forgetDeletedBot, quiesceDeletedBot } from "@/lib/agents/mutations";
import {
  type AgentProfile,
  agentKeys,
  agentQueryOptions,
} from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/keys";
import { botPermissionQueryOptions } from "@/lib/bot-permission";
import {
  type AgentChannel,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import {
  conversationClient,
  useConversationSession,
} from "@/lib/chat/session-client";
import { controlStores, useComputerControl } from "@/lib/computers/use-control";
import { useActiveBot, useDeclaredBotId } from "@/lib/conversations/active-bot";
import { ConversationToolsProvider } from "@/lib/conversations/provider";
import { useThreadActivity } from "@/lib/conversations/thread-activity";
import { readThreadMessages } from "@/lib/conversations/thread-messages";
import { useConversationSync } from "@/lib/conversations/use-conversation-sync";
import { agentModelQueryOptions } from "@/lib/model-selection/queries";
import { usePanelBot } from "@/lib/panels/active-bot";
import { settingsKeys } from "@/lib/settings/queries";
import { DEFAULT_USER_PREFERENCES } from "../../shared/user-preferences";
import { settleReactWork } from "./settle-react-work";

const NativeResponse = globalThis.Response;

beforeAll(() =>
  GlobalRegistrator.register({
    url: "http://localhost/",
    width: 1440,
    height: 900,
  }),
);

afterEach(async () => {
  cleanup();
  await settleReactWork();
  resetDeletedGuardForTests();
  for (const store of controlStores.values()) store.dispose();
  controlStores.clear();
  window.localStorage.clear();
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function makeAgent(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    title: "助手",
    roleDescription: "测试机器人",
    avatarSeed: id,
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    pinnedAt: null,
    systemOwned: false,
    canManage: true,
    canDelete: true,
    mine: true,
  };
}

function makeChannel(
  id: string,
  botId: string,
  threadId: string,
): ChannelSummary {
  return {
    id,
    name: `对话-${botId}`,
    agentIds: [botId],
    threadId,
    active: true,
    lastMessageAt: null,
    summary: null,
    lastMessage: null,
    lastMessageAgentId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    pinned: false,
    lastReadAt: null,
  };
}

function isDeletedBotRequest(
  url: string,
  botId: string,
  channelId: string,
): boolean {
  return (
    url.includes(`/api/confirmations/bots/${botId}/permission`) ||
    url.includes(`/api/agents/${botId}/model`) ||
    url.includes(`/api/computers/${botId}/control`) ||
    url.includes(`/api/channels/${channelId}`) ||
    url.includes(`/api/components/for-agent/${botId}`) ||
    url.includes(`/api/plugins/for/${botId}`) ||
    url.includes(`/api/bots/${botId}/lifecycle`) ||
    url.includes(`/api/conversations/agent/${botId}/connect`) ||
    url.includes("/messages") ||
    url.includes(`botId=${botId}`) ||
    url.includes(`/api/bot-threads/${botId}/sync`) ||
    (url.includes(`/api/agents/${botId}`) && !url.endsWith("/reset"))
  );
}

test("deleting active Bot on /channel/:id aborts active observers, evicts kept-page, and produces zero post-delete 404s", async () => {
  const BOT_ACTIVE = "bot-active";
  const BOT_KEEP = "bot-keep";
  const CH_ACTIVE = "ch-active";
  const TH_ACTIVE = "th-active";

  const botActive = makeAgent(BOT_ACTIVE, "测试活跃Bot");
  const botKeep = makeAgent(BOT_KEEP, "保留Bot");
  const chActive = makeChannel(CH_ACTIVE, BOT_ACTIVE, TH_ACTIVE);
  const chKeep = makeChannel("ch-keep", BOT_KEEP, "th-keep");

  window.localStorage.setItem("chisabot-panel-bot", BOT_ACTIVE);

  const realFetch = globalThis.fetch;
  let serverDeleted = false;
  let deleteCalls = 0;
  const postDeleteUrls: string[] = [];
  const postDeleteDeletedBotUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = raw.replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();

    if (url === `/api/agents/${BOT_ACTIVE}` && method === "DELETE") {
      deleteCalls++;
      serverDeleted = true;
      return NativeResponse.json({ ok: true });
    }

    if (serverDeleted) {
      postDeleteUrls.push(`${method} ${url}`);
      if (isDeletedBotRequest(url, BOT_ACTIVE, CH_ACTIVE)) {
        postDeleteDeletedBotUrls.push(`${method} ${url}`);
        return NativeResponse.json(
          { error: "That Bot is not available." },
          { status: 404 },
        );
      }
    }

    if (url.startsWith(`/api/bots/${BOT_ACTIVE}/reset`)) {
      return NativeResponse.json({
        plan: {
          conversations: 1,
          schedules: 0,
          responsibilities: 0,
          memories: 0,
          scheduled: [],
        },
      });
    }
    if (url.startsWith("/api/agents")) {
      return NativeResponse.json(
        serverDeleted ? [botKeep] : [botActive, botKeep],
      );
    }
    if (url === `/api/channels/${CH_ACTIVE}`) {
      return NativeResponse.json({ channel: chActive });
    }
    if (url.startsWith("/api/channels")) {
      return NativeResponse.json({
        channels: serverDeleted ? [chKeep] : [chActive, chKeep],
        nextCursor: null,
      });
    }
    if (url.startsWith("/api/confirmations/bots/")) {
      return NativeResponse.json({ permission: { mode: "ask" } });
    }
    if (url.endsWith("/model")) {
      return NativeResponse.json({
        available: true,
        model: "gpt-4o",
        overrideModel: null,
      });
    }
    if (url.includes("/control")) {
      return NativeResponse.json({ kind: "none", holder: null });
    }
    if (url.startsWith("/api/components/for-agent/")) {
      return NativeResponse.json({ components: [] });
    }
    if (url.startsWith("/api/plugins/for/")) {
      return NativeResponse.json({ skills: [], mcpServers: [] });
    }
    if (url.endsWith("/lifecycle")) {
      return NativeResponse.json({ lifecycle: { paused: false } });
    }
    if (url.startsWith("/api/live-panels")) {
      return NativeResponse.json({ items: [] });
    }
    if (url.startsWith("/api/bots/attention")) {
      return NativeResponse.json([]);
    }
    if (url.startsWith("/api/settings/preferences")) {
      return NativeResponse.json({
        preferences: { ...DEFAULT_USER_PREFERENCES, mainBotId: null },
      });
    }
    if (url.startsWith("/api/me")) {
      return NativeResponse.json({
        user: { id: "u1", email: "u1@chisabot.test", name: "测试" },
      });
    }
    if (url.includes("/sync") || url.includes("/messages")) {
      return NativeResponse.json({
        messages: [],
        sync: { seq: "1", running: false },
      });
    }
    return NativeResponse.json({});
  }) as unknown as typeof fetch;

  let capturedAgent: ReturnType<typeof useConversationSession>["agent"] | null =
    null;
  const chatSpy = spyOn(ChannelChatModule, "ChannelChat");
  chatSpy.mockImplementation(((props: { channel: AgentChannel }) => {
    const botId = props.channel.agentIds[0] ?? "";
    useActiveBot(botId);
    useQuery(botPermissionQueryOptions(botId));
    useQuery(agentModelQueryOptions(botId));
    useComputerControl(botId);
    const activity = useThreadActivity(botId, props.channel.threadId);
    const { agent } = useConversationSession({
      agentId: botId,
      runtimeAgentId: botId,
      threadId: props.channel.threadId,
    });
    capturedAgent = agent;
    useConversationSync(
      props.channel.threadId,
      agent,
      conversationClient.connectAgent as never,
      activity.onActivity,
    );
    return <div data-testid="active-chat-body">{props.channel.id}</div>;
  }) as unknown as typeof ChannelChatModule.ChannelChat);

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "u1@chisabot.test",
    name: "测试",
  });
  queryClient.setQueryData(settingsKeys.preferences("u1"), {
    ...DEFAULT_USER_PREFERENCES,
    mainBotId: null,
  });
  queryClient.setQueryData(agentKeys.list(false), [botActive, botKeep]);
  queryClient.setQueryData(channelKeys.detail(CH_ACTIVE), chActive);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [{ channels: [chActive, chKeep], nextCursor: null }],
    pageParams: [""],
  });

  let latestPanelBot: string | undefined;
  let latestDeclaredBot: string | undefined;

  function Shell() {
    const [open, setOpen] = useState(true);
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    const match = /^\/channel\/([^/]+)$/.exec(pathname);
    const address =
      match?.[1] && match[1] !== "new"
        ? { channelId: match[1] as string }
        : null;
    const panel = usePanelBot();
    latestPanelBot = panel.botId;
    latestDeclaredBot = useDeclaredBotId();
    useLivePanels(panel.botId);

    return (
      <div data-pathname={pathname}>
        <KeepAliveStage
          address={address}
          evicted={(kept) =>
            isChannelDeleted(kept.channelId) &&
            address?.channelId !== kept.channelId
          }
          keyOf={(a) => a.channelId}
          renderKept={(kept, { visible, epoch }) => (
            <ChannelPage
              channelId={kept.channelId}
              epoch={epoch}
              key={kept.channelId}
              visible={visible}
            />
          )}
          same={(a, b) => a.channelId === b.channelId}
        >
          <Outlet />
        </KeepAliveStage>
        <DeleteBotDialog
          bot={{ id: BOT_ACTIVE, name: botActive.name }}
          onOpenChange={setOpen}
          open={open}
        />
      </div>
    );
  }

  const rootRoute = createRootRoute({ component: Shell });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="landing-home">home</div>,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/new",
      component: () => <div data-testid="new-channel">new</div>,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/channel/${CH_ACTIVE}`] }),
  });

  function Harness() {
    return (
      <QueryClientProvider client={queryClient}>
        <ConversationToolsProvider>
          <RouterProvider router={router} />
        </ConversationToolsProvider>
      </QueryClientProvider>
    );
  }

  try {
    const view = render(<Harness />);

    await waitFor(() => {
      expect(view.getByTestId("active-chat-body").textContent).toBe(CH_ACTIVE);
      expect(view.getByTestId("kept-page")).toBeTruthy();
      expect(latestDeclaredBot).toBe(BOT_ACTIVE);
      expect(latestPanelBot).toBe(BOT_ACTIVE);
    });

    const confirmBtn = await waitFor(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("删除机器人"),
      );
      expect(btn).toBeTruthy();
      return btn as HTMLButtonElement;
    });

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    // 等待 450ms 动画收尾、路由切离与 forgetDeletedBot 彻底完成
    await waitFor(
      () => {
        expect(deleteCalls).toBe(1);
        expect(router.state.location.pathname).toBe("/");
        expect(view.queryByTestId("kept-page")).toBeNull();
        expect(view.queryByTestId("active-chat-body")).toBeNull();
      },
      { timeout: 3000 },
    );

    // 模拟用户回到窗口触发 window.focus、残留 connectAgent / readThreadMessages 以及后续 tick 检查
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await capturedAgent?.connectAgent();
      await readThreadMessages(TH_ACTIVE, BOT_ACTIVE);
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(latestDeclaredBot).not.toBe(BOT_ACTIVE);
    expect(latestPanelBot).not.toBe(BOT_ACTIVE);
    expect(window.localStorage.getItem("chisabot-panel-bot")).toBeNull();
    expect(controlStores.has(BOT_ACTIVE)).toBe(false);
    expect(postDeleteDeletedBotUrls).toEqual([]);
  } finally {
    chatSpy.mockRestore();
    globalThis.fetch = realFetch;
    queryClient.clear();
  }
});

test("forgetDeletedBot evicts backgrounded kept-page from KeepAliveStage while preserving live chat", async () => {
  const BOT_A = "bot-keep-a";
  const BOT_B = "bot-gone-b";
  const CH_A = "ch-keep-a";
  const CH_B = "ch-gone-b";

  const chatSpy = spyOn(ChannelChatModule, "ChannelChat");
  chatSpy.mockImplementation(((props: { channel: AgentChannel }) => (
    <div data-testid={`chat-${props.channel.id}`}>{props.channel.id}</div>
  )) as unknown as typeof ChannelChatModule.ChannelChat);

  const realFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = raw.replace(/^https?:\/\/[^/]+/, "");
    fetchedUrls.push(url);
    return NativeResponse.json({ paused: false });
  }) as unknown as typeof fetch;

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        gcTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(
    channelKeys.detail(CH_A),
    makeChannel(CH_A, BOT_A, "th-a"),
  );
  queryClient.setQueryData(
    channelKeys.detail(CH_B),
    makeChannel(CH_B, BOT_B, "th-b"),
  );
  queryClient.setQueryData(channelKeys.list(), {
    pages: [
      {
        channels: [
          makeChannel(CH_A, BOT_A, "th-a"),
          makeChannel(CH_B, BOT_B, "th-b"),
        ],
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });

  function Shell() {
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    const match = /^\/channel\/([^/]+)$/.exec(pathname);
    const address = match?.[1] ? { channelId: match[1] as string } : null;
    return (
      <KeepAliveStage
        address={address}
        evicted={(kept) =>
          isChannelDeleted(kept.channelId) &&
          address?.channelId !== kept.channelId
        }
        keyOf={(a) => a.channelId}
        renderKept={(kept, { visible, epoch }) => (
          <ChannelPage
            channelId={kept.channelId}
            epoch={epoch}
            key={kept.channelId}
            visible={visible}
          />
        )}
        same={(a, b) => a.channelId === b.channelId}
      >
        <Outlet />
      </KeepAliveStage>
    );
  }

  const rootRoute = createRootRoute({ component: Shell });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => null,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/channel/${CH_B}`] }),
  });

  try {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId(`chat-${CH_B}`)).toBeTruthy();
    });

    await act(async () => {
      await router.navigate({
        to: "/channel/$channelId",
        params: { channelId: CH_A },
      });
    });

    await waitFor(() => {
      expect(view.getAllByTestId("kept-page")).toHaveLength(2);
    });

    fetchedUrls.length = 0;

    await act(async () => {
      await forgetDeletedBot(queryClient, BOT_B);
    });

    await waitFor(() => {
      const keptPages = view.getAllByTestId("kept-page");
      expect(keptPages).toHaveLength(1);
      expect(view.queryByTestId(`chat-${CH_B}`)).toBeNull();
      expect(view.getByTestId(`chat-${CH_A}`)).toBeTruthy();
    });

    expect(
      fetchedUrls.some((url) => url.includes(BOT_B) || url.includes(CH_B)),
    ).toBe(false);
  } finally {
    chatSpy.mockRestore();
    globalThis.fetch = realFetch;
    queryClient.clear();
  }
});

test("quiesceDeletedBot blocks useLanding and agentQueryOptions from targeting deleted Bot", async () => {
  const BOT_GONE = "bot-gone-landing";
  const BOT_LIVE = "bot-live-landing";

  const agentGone = makeAgent(BOT_GONE, "已删Bot");
  const agentLive = makeAgent(BOT_LIVE, "存活Bot");
  window.localStorage.setItem("chisabot-panel-bot", BOT_GONE);

  const realFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = raw.replace(/^https?:\/\/[^/]+/, "");
    requestedUrls.push(url);
    if (url.startsWith("/api/agents")) return NativeResponse.json([agentLive]);
    if (url.startsWith("/api/channels")) {
      return NativeResponse.json({ channels: [], nextCursor: null });
    }
    if (url.startsWith("/api/bots/attention")) return NativeResponse.json([]);
    if (url.startsWith("/api/settings/preferences")) {
      return NativeResponse.json({
        preferences: { ...DEFAULT_USER_PREFERENCES, mainBotId: null },
      });
    }
    if (url.startsWith("/api/me")) {
      return NativeResponse.json({
        user: { id: "u1", email: "u1@chisabot.test", name: "测试" },
      });
    }
    return NativeResponse.json(agentLive);
  }) as unknown as typeof fetch;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "u1@chisabot.test",
    name: "测试",
  });
  queryClient.setQueryData(settingsKeys.preferences("u1"), {
    ...DEFAULT_USER_PREFERENCES,
    mainBotId: BOT_GONE,
  });
  queryClient.setQueryData(agentKeys.list(false), [agentGone, agentLive]);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [{ channels: [], nextCursor: null }],
    pageParams: [""],
  });
  queryClient.setQueryData(["bot-lifecycle", "attention"], []);

  let landingBotId: string | undefined;
  function Probe() {
    const landing = useLanding();
    landingBotId = landing.state === "ready" ? landing.botId : undefined;
    useQuery(agentQueryOptions(BOT_GONE));
    return <div data-testid="landing-bot">{landingBotId ?? "none"}</div>;
  }

  try {
    await quiesceDeletedBot(queryClient, BOT_GONE);
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId("landing-bot").textContent).toBe(BOT_LIVE);
    });
    expect(
      requestedUrls.some((url) => url.includes(`/api/agents/${BOT_GONE}`)),
    ).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
    queryClient.clear();
  }
});

test("deleting active Bot while settings DetailPanel is open switches to mainBotId, evicts kept-page, and makes 0 post-delete requests", async () => {
  const BOT_ACTIVE = "bot-settings-active";
  const BOT_MAIN = "bot-settings-main";
  const CH_ACTIVE = "ch-settings-active";
  const CH_MAIN = "ch-settings-main";

  const botActive = makeAgent(BOT_ACTIVE, "设置中待删Bot");
  const botMain = makeAgent(BOT_MAIN, "主Bot");
  const chActive = makeChannel(CH_ACTIVE, BOT_ACTIVE, "th-s-active");
  const chMain = makeChannel(CH_MAIN, BOT_MAIN, "th-s-main");

  const realFetch = globalThis.fetch;
  let serverDeleted = false;
  const postDeleteDeletedCalls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = raw.replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();

    if (url === `/api/agents/${BOT_ACTIVE}` && method === "DELETE") {
      serverDeleted = true;
      return NativeResponse.json({ ok: true });
    }
    if (serverDeleted && isDeletedBotRequest(url, BOT_ACTIVE, CH_ACTIVE)) {
      postDeleteDeletedCalls.push(`${method} ${url}`);
      return NativeResponse.json(
        { error: "That Bot is not available." },
        { status: 404 },
      );
    }
    if (url.startsWith(`/api/bots/${BOT_ACTIVE}/reset`)) {
      return NativeResponse.json({
        plan: {
          conversations: 1,
          schedules: 0,
          responsibilities: 0,
          memories: 0,
          scheduled: [],
        },
      });
    }
    if (url.startsWith("/api/agents")) {
      return NativeResponse.json(
        serverDeleted ? [botMain] : [botActive, botMain],
      );
    }
    if (url === `/api/channels/${CH_MAIN}`) {
      return NativeResponse.json({ channel: chMain });
    }
    if (url === `/api/channels/${CH_ACTIVE}`) {
      return NativeResponse.json({ channel: chActive });
    }
    if (url.startsWith("/api/channels")) {
      return NativeResponse.json({
        channels: serverDeleted ? [chMain] : [chActive, chMain],
        nextCursor: null,
      });
    }
    if (url.startsWith("/api/settings/preferences")) {
      return NativeResponse.json({
        preferences: { ...DEFAULT_USER_PREFERENCES, mainBotId: BOT_MAIN },
      });
    }
    if (url.endsWith("/lifecycle")) {
      return NativeResponse.json({ lifecycle: { paused: false } });
    }
    return NativeResponse.json({});
  }) as unknown as typeof fetch;

  const chatSpy = spyOn(ChannelChatModule, "ChannelChat");
  chatSpy.mockImplementation(((props: { channel: AgentChannel }) => (
    <div data-testid={`chat-${props.channel.id}`}>{props.channel.id}</div>
  )) as unknown as typeof ChannelChatModule.ChannelChat);

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "u1@chisabot.test",
    name: "测试",
  });
  queryClient.setQueryData(settingsKeys.preferences("u1"), {
    ...DEFAULT_USER_PREFERENCES,
    mainBotId: BOT_MAIN,
  });
  queryClient.setQueryData(agentKeys.list(false), [botActive, botMain]);
  queryClient.setQueryData(channelKeys.detail(CH_ACTIVE), chActive);
  queryClient.setQueryData(channelKeys.detail(CH_MAIN), chMain);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [{ channels: [chActive, chMain], nextCursor: null }],
    pageParams: [""],
  });

  function Shell() {
    const [open, setOpen] = useState(true);
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    const match = /^\/channel\/([^/]+)$/.exec(pathname);
    const address =
      match?.[1] && match[1] !== "new"
        ? { channelId: match[1] as string }
        : null;

    return (
      <div>
        <KeepAliveStage
          address={address}
          evicted={(kept) =>
            isChannelDeleted(kept.channelId) &&
            address?.channelId !== kept.channelId
          }
          keyOf={(a) => a.channelId}
          renderKept={(kept, { visible, epoch }) => (
            <ChannelPage
              channelId={kept.channelId}
              epoch={epoch}
              key={kept.channelId}
              settings={kept.channelId === CH_ACTIVE}
              visible={visible}
            />
          )}
          same={(a, b) => a.channelId === b.channelId}
        >
          <Outlet />
        </KeepAliveStage>
        <DeleteBotDialog
          bot={{ id: BOT_ACTIVE, name: botActive.name }}
          onOpenChange={setOpen}
          open={open}
        />
      </div>
    );
  }

  const rootRoute = createRootRoute({ component: Shell });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/new",
      component: () => null,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/channel/${CH_ACTIVE}?settings=true`],
    }),
  });

  try {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId(`chat-${CH_ACTIVE}`)).toBeTruthy();
    });

    const confirmBtn = await waitFor(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("删除机器人"),
      );
      expect(btn).toBeTruthy();
      return btn as HTMLButtonElement;
    });

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    await waitFor(
      () => {
        expect(router.state.location.pathname).toBe(`/channel/${CH_MAIN}`);
        expect(view.queryByTestId(`chat-${CH_ACTIVE}`)).toBeNull();
        expect(view.getByTestId(`chat-${CH_MAIN}`)).toBeTruthy();
      },
      { timeout: 3000 },
    );

    const keptNodes = view.getAllByTestId("kept-page");
    expect(keptNodes).toHaveLength(1);
    expect(postDeleteDeletedCalls).toEqual([]);
  } finally {
    chatSpy.mockRestore();
    globalThis.fetch = realFetch;
    queryClient.clear();
  }
});
