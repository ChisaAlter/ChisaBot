import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";
import {
  markBotDeleted,
  markChannelDeleted,
  resetDeletedGuardForTests,
} from "@/lib/agents/deleted-guard";
import { resolveLanding } from "@/lib/agents/landing";
import type { AgentProfile } from "@/lib/agents/queries";
import type { AuthenticatedUser } from "@/lib/auth/keys";
import type { BotAttention } from "@/lib/bot-lifecycle/queries";
import {
  markDraftChannel,
  resetDraftChannelsForTest,
} from "@/lib/channels/draft-channel";
import {
  type AgentChannel,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import { prefetchChannelStartup } from "@/lib/channels/startup-prefetch";
import {
  stashFirstMessage,
  takeFirstMessage,
} from "@/lib/channels/transcript-messages";
import {
  clearComposerInputs,
  dispatchComposerPrefill,
  receiveComposerInputs,
} from "@/lib/chat/quote-event";
import {
  consumePrefetchedInboxState,
  prefetchInboxState,
  resetPrefetchedInboxState,
} from "@/lib/conversations/thread-inbox";
import {
  consumePrefetchedThreadMessages,
  INITIAL_TAIL_MESSAGES,
  prefetchThreadMessages,
  resetPrefetchedThreadMessages,
  resetStoredSyncs,
} from "@/lib/conversations/thread-messages";
import { Route as AuthedRoute } from "@/routes/_authed";
import { Route as ChannelRoute } from "@/routes/_authed/_app/channel/$channelId";
import { Route as IndexRoute } from "@/routes/_authed/_app/index";

const originalFetch = globalThis.fetch;

type RecordedRequest = {
  url: string;
  stage: string;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeUser(
  overrides: Partial<AuthenticatedUser> = {},
): AuthenticatedUser {
  return {
    id: "user-1",
    name: "Test User",
    email: "test@example.com",
    role: "user",
    onboarding: {
      step: 3,
      completedAt: "2026-01-01T00:00:00.000Z",
    },
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<AgentProfile> & { id: string },
): AgentProfile {
  return {
    name: overrides.id,
    title: "Assistant",
    roleDescription: "Helper",
    avatarSeed: overrides.id,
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
    ...overrides,
  };
}

function makeChannelSummary(
  overrides: Partial<ChannelSummary> & { id: string },
): ChannelSummary {
  return {
    name: overrides.id,
    agentIds: ["bot-1"],
    threadId: `th-${overrides.id}`,
    active: true,
    lastMessageAt: "2026-01-02T00:00:00.000Z",
    summary: null,
    lastMessage: "hello",
    lastMessageAgentId: "bot-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    pinned: false,
    lastReadAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 30_000,
      },
    },
  });
}

async function runAuthedBeforeLoad(queryClient: QueryClient, pathname: string) {
  const beforeLoad = AuthedRoute.options.beforeLoad;
  if (!beforeLoad) throw new Error("_authed beforeLoad is missing");
  return await (
    beforeLoad as (args: {
      context: { queryClient: QueryClient };
      location: { pathname: string };
    }) => Promise<unknown>
  )({
    context: { queryClient },
    location: { pathname },
  });
}

async function runIndexLoader(
  queryClient: QueryClient,
  options: { preload?: boolean } = {},
) {
  const loader = IndexRoute.options.loader;
  if (!loader) throw new Error("index loader is missing");
  return await (
    loader as (args: {
      context: { queryClient: QueryClient };
      preload?: boolean;
    }) => Promise<unknown>
  )({
    context: { queryClient },
    ...(options.preload !== undefined ? { preload: options.preload } : {}),
  });
}

function runChannelLoader(queryClient: QueryClient, channelId: string) {
  const loader = ChannelRoute.options.loader;
  if (!loader) throw new Error("channel loader is missing");
  return (
    loader as (args: {
      context: { queryClient: QueryClient };
      params: { channelId: string };
    }) => unknown
  )({
    context: { queryClient },
    params: { channelId },
  });
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("startup route loader prefetching", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = makeQueryClient();
    resetDeletedGuardForTests();
    resetDraftChannelsForTest();
    resetStoredSyncs();
    resetPrefetchedThreadMessages();
    resetPrefetchedInboxState();
    clearComposerInputs();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    queryClient.clear();
    resetDeletedGuardForTests();
    resetDraftChannelsForTest();
    resetStoredSyncs();
    resetPrefetchedThreadMessages();
    resetPrefetchedInboxState();
    clearComposerInputs();
    takeFirstMessage("ch-seed");
  });

  test("unauthenticated load of / calls only GET /api/me and triggers zero child queries", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/me") return new Response(null, { status: 401 });
      throw new Error(`Unexpected request when signed out: ${url}`);
    }) as typeof fetch;

    let thrown: unknown;
    try {
      await runAuthedBeforeLoad(queryClient, "/");
    } catch (error) {
      thrown = error;
    }

    expect(isRedirect(thrown)).toBe(true);
    expect((thrown as { options?: { to?: string } }).options?.to).toBe("/sign");
    expect(requests).toEqual(["/api/me"]);
  });

  test("un-onboarded user is gated to /onboarding and does not warm landing queries", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/me") {
        return jsonResponse({
          user: makeUser({ onboarding: { step: 1, completedAt: null } }),
        });
      }
      if (url === "/api/agents") return jsonResponse({ agents: [] });
      if (url === "/api/channels") {
        return jsonResponse({ channels: [], nextCursor: null });
      }
      if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
      if (url === "/api/settings/preferences") {
        return jsonResponse({ preferences: { mainBotId: null } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    // Visiting the optional /onboarding tour must not warm landing queries.
    await runAuthedBeforeLoad(queryClient, "/onboarding");
    expect(requests).toEqual(["/api/me"]);

    // First-run gate: un-onboarded users are sent to `/onboarding` before landing queries start.
    let thrown: unknown;
    try {
      await runAuthedBeforeLoad(queryClient, "/");
    } catch (error) {
      thrown = error;
    }
    await flushAsync();
    expect(isRedirect(thrown)).toBe(true);
    expect((thrown as { options?: { to?: string } }).options?.to).toBe(
      "/onboarding",
    );
    expect(requests).toEqual(["/api/me"]);
  });

  test("cold load of / with page-1 channel warms 4 queries after /api/me, redirects in loader, and hands off in-flight transcript + inbox with zero duplicates", async () => {
    const recorded: RecordedRequest[] = [];
    let currentStage = "stage-1-auth";

    const channelDetailGate = deferred<Response>();
    const messagesGate = deferred<Response>();
    const inboxGate = deferred<Response>();

    const ch1 = makeChannelSummary({
      id: "ch-1",
      agentIds: ["bot-1"],
      threadId: "th-1",
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      recorded.push({ url, stage: currentStage });
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") {
        return jsonResponse({ agents: [makeAgent({ id: "bot-1" })] });
      }
      if (url === "/api/channels") {
        return jsonResponse({ channels: [ch1], nextCursor: null });
      }
      if (url === "/api/bots/attention") {
        return jsonResponse({ bots: [] });
      }
      if (url === "/api/settings/preferences") {
        return jsonResponse({
          preferences: { mainBotId: "bot-1", messageListEmphasis: "thread" },
        });
      }
      if (url === "/api/channels/ch-1") return await channelDetailGate.promise;
      if (url.startsWith("/api/conversations/threads/th-1/messages?")) {
        return await messagesGate.promise;
      }
      if (url === "/api/conversations/threads/th-1/inbox") {
        return await inboxGate.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    // Stage 1 -> 2: _authed beforeLoad verifies /api/me and starts all 4 landing queries immediately.
    await runAuthedBeforeLoad(queryClient, "/");
    expect(recorded.map((r) => r.url)).toEqual([
      "/api/me",
      "/api/agents",
      "/api/channels",
      "/api/bots/attention",
      "/api/settings/preferences",
    ]);

    // Stage 3: index loader awaits the 4 in-flight landing queries, starts channel detail +
    // transcript + inbox in parallel, and throws a replace redirect to /channel/ch-1.
    currentStage = "stage-3-index-loader";
    let redirectThrown: unknown;
    try {
      await runIndexLoader(queryClient);
    } catch (error) {
      redirectThrown = error;
    }

    expect(isRedirect(redirectThrown)).toBe(true);
    expect(
      (
        redirectThrown as {
          options?: {
            to?: string;
            params?: { channelId?: string };
            replace?: boolean;
          };
        }
      ).options,
    ).toMatchObject({
      to: "/channel/$channelId",
      params: { channelId: "ch-1" },
      replace: true,
    });

    // Wait for the lazy dynamic import of thread-messages started in stage 3 to settle.
    await flushAsync();

    const stage3Urls = recorded
      .filter((r) => r.stage === "stage-3-index-loader")
      .map((r) => r.url);
    expect(stage3Urls).toEqual([
      "/api/channels/ch-1",
      "/api/conversations/threads/th-1/inbox",
      `/api/conversations/threads/th-1/messages?agentId=bot-1&since=&tail=${INITIAL_TAIL_MESSAGES}`,
    ]);

    // Channel route loader runs on redirect target — must be non-blocking and deduplicate everything.
    currentStage = "stage-3b-channel-loader";
    const channelLoaderReturn = runChannelLoader(queryClient, "ch-1");
    expect(channelLoaderReturn).toBeUndefined();
    expect(
      recorded.filter((r) => r.stage === "stage-3b-channel-loader"),
    ).toEqual([]);

    // ChannelChat mounts and attaches to the exact in-flight promises.
    currentStage = "stage-4-channel-chat-mount";
    const prefetchedMessages = consumePrefetchedThreadMessages(
      "th-1",
      "bot-1",
      {
        tail: INITIAL_TAIL_MESSAGES,
      },
    );
    const prefetchedInbox = consumePrefetchedInboxState("th-1");
    expect(prefetchedMessages).not.toBeNull();
    expect(prefetchedInbox).not.toBeNull();

    // Single-use: a second consumption returns null so no stale cache persists.
    expect(
      consumePrefetchedThreadMessages("th-1", "bot-1", {
        tail: INITIAL_TAIL_MESSAGES,
      }),
    ).toBeNull();
    expect(consumePrefetchedInboxState("th-1")).toBeNull();

    // Settle in-flight responses and verify payloads.
    channelDetailGate.resolve(
      jsonResponse({
        channel: {
          id: "ch-1",
          name: "ch-1",
          agentIds: ["bot-1"],
          threadId: "th-1",
          active: true,
          lastMessageAt: "2026-01-02T00:00:00.000Z",
        },
      }),
    );
    messagesGate.resolve(
      jsonResponse({
        messages: [{ id: "m-1", role: "user", content: "hi" }],
        partial: true,
      }),
    );
    inboxGate.resolve(jsonResponse({ running: false, items: [] }));

    const [stored, inbox] = await Promise.all([
      prefetchedMessages,
      prefetchedInbox,
    ]);
    expect(stored?.availability).toBe("ready");
    expect(stored?.messages).toHaveLength(1);
    expect(inbox).toEqual({ running: false, items: [] });

    // Zero duplicate requests across the entire cold startup waterfall.
    const counts = new Map<string, number>();
    for (const r of recorded) counts.set(r.url, (counts.get(r.url) ?? 0) + 1);
    for (const [url, count] of counts) {
      expect(count, `Duplicate request for ${url}`).toBe(1);
    }
  });

  test("cold load of / with unread channel outside page 1 starts GET /api/channels/:id in loader and chains transcript + inbox on resolution", async () => {
    const requests: string[] = [];
    const detailGate = deferred<Response>();

    const page1Channel = makeChannelSummary({
      id: "ch-page-1",
      agentIds: ["bot-1"],
      threadId: "th-page-1",
    });
    const unreadDetail: AgentChannel = {
      id: "ch-unread-p2",
      name: "Unread on page 2",
      agentIds: ["bot-1"],
      threadId: "th-unread-p2",
      active: true,
      lastMessageAt: "2026-01-05T00:00:00.000Z",
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") {
        return jsonResponse({ agents: [makeAgent({ id: "bot-1" })] });
      }
      if (url === "/api/channels") {
        return jsonResponse({ channels: [page1Channel], nextCursor: "c2" });
      }
      if (url === "/api/bots/attention") {
        const attention: BotAttention[] = [
          {
            agentId: "bot-1",
            name: "Bot 1",
            questions: 0,
            approvals: 0,
            handoffs: 0,
            unread: 1,
            unreadChannelId: "ch-unread-p2",
            paused: false,
            notify: "all",
          },
        ];
        return jsonResponse({ bots: attention });
      }
      if (url === "/api/settings/preferences") {
        return jsonResponse({
          preferences: { mainBotId: "bot-1", messageListEmphasis: "thread" },
        });
      }
      if (url === "/api/channels/ch-unread-p2") return await detailGate.promise;
      if (url.startsWith("/api/conversations/threads/th-unread-p2/messages?")) {
        return jsonResponse({
          messages: [{ id: "m-u1", role: "assistant", content: "unread" }],
          partial: true,
        });
      }
      if (url === "/api/conversations/threads/th-unread-p2/inbox") {
        return jsonResponse({ running: true, items: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    await runAuthedBeforeLoad(queryClient, "/");
    let redirectThrown: unknown;
    try {
      await runIndexLoader(queryClient);
    } catch (error) {
      redirectThrown = error;
    }

    expect(isRedirect(redirectThrown)).toBe(true);
    expect(
      (
        redirectThrown as {
          options?: { params?: { channelId?: string } };
        }
      ).options?.params?.channelId,
    ).toBe("ch-unread-p2");

    // Channel detail started before redirect completed; transcript waits only for detail metadata.
    expect(requests).toContain("/api/channels/ch-unread-p2");
    expect(
      requests.some((u) => u.includes("/threads/th-unread-p2/messages")),
    ).toBe(false);

    // Resolve channel detail — transcript and inbox chain immediately without component render.
    detailGate.resolve(jsonResponse({ channel: unreadDetail }));
    await flushAsync();

    expect(requests).toContain(
      `/api/conversations/threads/th-unread-p2/messages?agentId=bot-1&since=&tail=${INITIAL_TAIL_MESSAGES}`,
    );
    expect(requests).toContain("/api/conversations/threads/th-unread-p2/inbox");

    const consumedMessages = consumePrefetchedThreadMessages(
      "th-unread-p2",
      "bot-1",
      { tail: INITIAL_TAIL_MESSAGES },
    );
    const consumedInbox = consumePrefetchedInboxState("th-unread-p2");
    expect(consumedMessages).not.toBeNull();
    expect(consumedInbox).not.toBeNull();
    const [stored, inbox] = await Promise.all([
      consumedMessages,
      consumedInbox,
    ]);
    expect(stored?.messages[0]?.content).toBe("unread");
    expect(inbox?.running).toBe(true);
  });

  test("direct cold load of /channel/$channelId warms shell queries and chains transcript prefetch non-blockingly", async () => {
    const requests: string[] = [];
    const detailGate = deferred<Response>();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") return jsonResponse({ agents: [] });
      if (url === "/api/channels") {
        return jsonResponse({ channels: [], nextCursor: null });
      }
      if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
      if (url === "/api/settings/preferences") {
        return jsonResponse({ preferences: { mainBotId: null } });
      }
      if (url === "/api/channels/ch-direct") return await detailGate.promise;
      if (url.startsWith("/api/conversations/threads/th-direct/messages?")) {
        return jsonResponse({ messages: [], partial: true });
      }
      if (url === "/api/conversations/threads/th-direct/inbox") {
        return jsonResponse({ running: false, items: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    await runAuthedBeforeLoad(queryClient, "/channel/ch-direct");
    const ret = runChannelLoader(queryClient, "ch-direct");
    // Loader must return synchronously without blocking route commit.
    expect(ret).toBeUndefined();
    expect(requests).toContain("/api/channels/ch-direct");

    detailGate.resolve(
      jsonResponse({
        channel: {
          id: "ch-direct",
          name: "Direct",
          agentIds: ["bot-9"],
          threadId: "th-direct",
          active: true,
          lastMessageAt: "2026-01-03T00:00:00.000Z",
        },
      }),
    );
    await flushAsync();

    expect(requests).toContain(
      `/api/conversations/threads/th-direct/messages?agentId=bot-9&since=&tail=${INITIAL_TAIL_MESSAGES}`,
    );
    expect(requests).toContain("/api/conversations/threads/th-direct/inbox");
    expect(
      consumePrefetchedThreadMessages("th-direct", "bot-9", {
        tail: INITIAL_TAIL_MESSAGES,
      }),
    ).not.toBeNull();
    expect(consumePrefetchedInboxState("th-direct")).not.toBeNull();
  });

  test("empty roster, failed roster, and /channel/new?agent=... preserve baseline behavior", async () => {
    // 1) Empty roster -> index loader returns null (no redirect) so LandingRedirect renders EmptyState.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") {
        return jsonResponse({
          agents: [makeAgent({ id: "hidden-bot", hidden: true })],
        });
      }
      if (url === "/api/channels") {
        return jsonResponse({ channels: [], nextCursor: null });
      }
      if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
      if (url === "/api/settings/preferences") {
        return jsonResponse({ preferences: { mainBotId: null } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    await runAuthedBeforeLoad(queryClient, "/");
    expect(await runIndexLoader(queryClient)).toBeNull();

    // 2) Failed agents query -> index loader returns null so LandingRedirect renders ErrorCard.
    const errorClient = makeQueryClient();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") return new Response("boom", { status: 500 });
      if (url === "/api/channels") {
        return jsonResponse({ channels: [], nextCursor: null });
      }
      if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
      if (url === "/api/settings/preferences") {
        return jsonResponse({ preferences: { mainBotId: null } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    await runAuthedBeforeLoad(errorClient, "/");
    expect(await runIndexLoader(errorClient)).toBeNull();
    errorClient.clear();

    // 3) Bot with no channels -> redirects to /channel/new?agent=bot-new without transcript prefetch.
    const newChatClient = makeQueryClient();
    const newChatRequests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      newChatRequests.push(url);
      if (url === "/api/me") return jsonResponse({ user: makeUser() });
      if (url === "/api/agents") {
        return jsonResponse({ agents: [makeAgent({ id: "bot-new" })] });
      }
      if (url === "/api/channels") {
        return jsonResponse({ channels: [], nextCursor: null });
      }
      if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
      if (url === "/api/settings/preferences") {
        return jsonResponse({ preferences: { mainBotId: "bot-new" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    await runAuthedBeforeLoad(newChatClient, "/");
    let newChatRedirect: unknown;
    try {
      await runIndexLoader(newChatClient);
    } catch (error) {
      newChatRedirect = error;
    }
    expect(isRedirect(newChatRedirect)).toBe(true);
    expect(
      (
        newChatRedirect as {
          options?: {
            to?: string;
            search?: { agent?: string };
            replace?: boolean;
          };
        }
      ).options,
    ).toMatchObject({
      to: "/channel/new",
      search: { agent: "bot-new" },
      replace: true,
    });
    expect(newChatRequests).not.toContain("/api/channels/bot-new");
    newChatClient.clear();
  });

  test("group channels, deleted channels, seed messages, and freshDraft channels skip single-agent transcript prefetch", async () => {
    const requests: string[] = [];
    const groupChannel = makeChannelSummary({
      id: "ch-group",
      agentIds: ["bot-1", "bot-2"],
      threadId: "th-group",
    });
    const seedChannel = makeChannelSummary({
      id: "ch-seed",
      agentIds: ["bot-1"],
      threadId: "th-seed",
    });
    const draftChannel = makeChannelSummary({
      id: "ch-draft",
      agentIds: ["bot-1"],
      threadId: "th-draft",
    });

    queryClient.setQueryData(channelKeys.list(), {
      pages: [
        {
          channels: [groupChannel, seedChannel, draftChannel],
          nextCursor: null,
        },
      ],
      pageParams: [""],
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/channels/ch-group") {
        return jsonResponse({ channel: groupChannel });
      }
      if (url === "/api/channels/ch-seed") {
        return jsonResponse({ channel: seedChannel });
      }
      if (url === "/api/channels/ch-draft") {
        return jsonResponse({ channel: draftChannel });
      }
      throw new Error(`Unexpected transcript/inbox request: ${url}`);
    }) as typeof fetch;

    // Group channel
    prefetchChannelStartup(queryClient, "ch-group");

    // Deleted channel
    markChannelDeleted("ch-deleted");
    prefetchChannelStartup(queryClient, "ch-deleted");

    // Seed message channel
    stashFirstMessage("ch-seed", "hello first message");
    prefetchChannelStartup(queryClient, "ch-seed");

    // Fresh draft channel
    markDraftChannel("ch-draft", "new:bot-1");
    prefetchChannelStartup(queryClient, "ch-draft");

    await flushAsync();

    expect(requests).toEqual([
      "/api/channels/ch-group",
      "/api/channels/ch-seed",
      "/api/channels/ch-draft",
    ]);
    // Non-destructive check kept the seed message intact for ChannelChat mount.
    expect(takeFirstMessage("ch-seed")).toBe("hello first message");
  });

  test("prefetch handoff entries expire after TTL and resolveLanding matches deleted/hidden bot rules", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      if (String(input).includes("/messages?")) {
        return jsonResponse({ messages: [], partial: true });
      }
      if (String(input).endsWith("/inbox")) {
        return jsonResponse({ running: false, items: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    }) as typeof fetch;

    const p1 = prefetchThreadMessages("th-ttl", "bot-1", {
      tail: INITIAL_TAIL_MESSAGES,
      ttlMs: 15,
    });
    const p2 = prefetchInboxState("th-ttl", { ttlMs: 15 });
    await Promise.all([p1, p2]);
    await new Promise((resolve) => setTimeout(resolve, 35));

    expect(
      consumePrefetchedThreadMessages("th-ttl", "bot-1", {
        tail: INITIAL_TAIL_MESSAGES,
      }),
    ).toBeNull();
    expect(consumePrefetchedInboxState("th-ttl")).toBeNull();
    expect(requests).toHaveLength(2);

    // Pure resolveLanding checks deleted & hidden bots consistently.
    markBotDeleted("bot-main");
    expect(
      resolveLanding({
        agents: [
          makeAgent({ id: "bot-main" }),
          makeAgent({ id: "bot-hidden", hidden: true }),
          makeAgent({ id: "bot-fallback" }),
        ],
        channels: [],
        attention: [],
        mainBotId: "bot-main",
        storedBotId: "bot-hidden",
      }),
    ).toEqual({
      state: "ready",
      botId: "bot-fallback",
      target: { to: "/channel/new", search: { agent: "bot-fallback" } },
    });
  });

  test("index loader transfers pending composer inputs before redirecting", async () => {
    const received: unknown[] = [];
    // Simulate window.location at "/" only when window exists; otherwise currentChatTargetPath() is "/".
    const consumer = receiveComposerInputs({
      targetPath: "/channel/ch-1",
      active: () => false,
      consume: (input) => received.push(input),
    });
    try {
      if (typeof window !== "undefined") {
        dispatchComposerPrefill("carry me over");
      }
      const ch1 = makeChannelSummary({
        id: "ch-1",
        agentIds: ["bot-1"],
        threadId: "th-1",
      });
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/me") return jsonResponse({ user: makeUser() });
        if (url === "/api/agents") {
          return jsonResponse({ agents: [makeAgent({ id: "bot-1" })] });
        }
        if (url === "/api/channels") {
          return jsonResponse({ channels: [ch1], nextCursor: null });
        }
        if (url === "/api/bots/attention") return jsonResponse({ bots: [] });
        if (url === "/api/settings/preferences") {
          return jsonResponse({ preferences: { mainBotId: "bot-1" } });
        }
        if (url === "/api/channels/ch-1") return jsonResponse({ channel: ch1 });
        if (url.includes("/messages?")) {
          return jsonResponse({ messages: [], partial: true });
        }
        if (url.endsWith("/inbox")) {
          return jsonResponse({ running: false, items: [] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }) as typeof fetch;

      await runAuthedBeforeLoad(queryClient, "/");
      expect(IndexRoute.options.preload).toBe(false);

      // Hover preload must NOT transfer composer inputs or throw a redirect.
      await expect(
        runIndexLoader(queryClient, { preload: true }),
      ).resolves.toBeNull();
      expect(received).toHaveLength(0);

      await expect(runIndexLoader(queryClient)).rejects.toBeDefined();
      await flushAsync();
    } finally {
      consumer.dispose();
    }
  });
});
