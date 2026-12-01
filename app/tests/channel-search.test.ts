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
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import {
  matchingBots,
  matchingChannels,
  resolveSearchHitAgentIds,
  resolveSearchHitBotName,
} from "../src/components/app-sidebar/app-sidebar";
import type { ChannelSummary } from "../src/lib/channels/queries";
import {
  searchChannelMessages,
  useChannelMessageSearch,
} from "../src/lib/channels/search";
import { settleReactWork } from "./settle-react-work";

/** A roster row as the search box sees it. */
function channel(overrides: Partial<ChannelSummary>): ChannelSummary {
  return {
    id: "channel-1",
    name: "Knowledge",
    agentIds: ["agent-1"],
    threadId: "thread-1",
    active: true,
    summary: null,
    lastMessage: "The three flights and the hotel do.",
    lastMessageAt: "2026-08-25T12:00:00.000Z",
    lastMessageAgentId: "agent-1",
    createdAt: "2026-08-25T11:00:00.000Z",
    pinned: false,
    lastReadAt: null,
    ...overrides,
  };
}

test("an untitled channel is still found by its Bot's name", () => {
  // The fallback the row draws is the name, so the name has to stay searchable or a conversation
  // that has not been named yet becomes unreachable from the search box.
  const rows = [channel({ id: "untitled" })];

  expect(matchingChannels(rows, "knowl").map((row) => row.id)).toEqual([
    "untitled",
  ]);
});

test("a titled channel is found by a word in its title", () => {
  const rows = [channel({ id: "titled", summary: "Travel receipt rules" })];

  expect(matchingChannels(rows, "receipt").map((row) => row.id)).toEqual([
    "titled",
  ]);
});

test("a word from the last message still matches", () => {
  // The second line falls back to the last message until a conversation is named, so that text is
  // still something the roster can show and therefore still something search must find.
  const rows = [channel({ id: "titled", summary: "Travel receipt rules" })];

  expect(matchingChannels(rows, "hotel").map((row) => row.id)).toEqual([
    "titled",
  ]);
});

test("an empty query returns the very same array, not a copy", () => {
  // Identity matters: a new array on every keystroke restages the whole animated list.
  const rows = [channel({})];

  expect(matchingChannels(rows, "   ")).toBe(rows);
});

test("matchingChannels also matches participating bot names via botNameById (CB-157)", () => {
  const rows = [
    channel({
      id: "group-1",
      name: "发布协同群",
      agentIds: ["bot-arch", "bot-qa"],
      summary: "上线前检查",
      lastMessage: "全部绿灯",
    }),
  ];
  const names = new Map([
    ["bot-arch", "架构助手"],
    ["bot-qa", "质量守门员"],
  ]);

  expect(matchingChannels(rows, "守门员", names).map((row) => row.id)).toEqual([
    "group-1",
  ]);
  expect(matchingChannels(rows, "不存在", names)).toEqual([]);
});

test("matchingBots matches bot name and title including bots without conversations (CB-157)", () => {
  const bots = [
    { id: "bot-1", name: "星灵", title: "私人助理" },
    { id: "bot-2", name: "CodeHelper", title: "代码审查专家" },
  ];

  expect(matchingBots(bots, "星灵").map((b) => b.id)).toEqual(["bot-1"]);
  expect(matchingBots(bots, "审查").map((b) => b.id)).toEqual(["bot-2"]);
  expect(matchingBots(bots, "code").map((b) => b.id)).toEqual(["bot-2"]);
  expect(matchingBots(bots, "   ")).toEqual([]);
});

test("resolveSearchHitAgentIds and resolveSearchHitBotName cover page-2+ and group hits (CB-157)", () => {
  const botNames = new Map([
    ["bot-1", "星灵"],
    ["bot-2", "测试助手"],
  ]);

  // 分页外 1:1 命中（本地无 channel，旧服务端仅返回 hit.agentId）
  expect(resolveSearchHitAgentIds({ agentId: "bot-2" }, undefined)).toEqual([
    "bot-2",
  ]);
  // 分页外群聊命中（服务端返回完整 agentIds）
  expect(
    resolveSearchHitAgentIds(
      { agentId: null, agentIds: ["bot-1", "bot-2"] },
      undefined,
    ),
  ).toEqual(["bot-1", "bot-2"]);
  // 群聊用户发言无单一发言机器人时显示「群聊」
  expect(
    resolveSearchHitBotName({ agentId: null }, ["bot-1", "bot-2"], botNames),
  ).toBe("群聊");
  // 群聊某机器人发言时显示该机器人名
  expect(
    resolveSearchHitBotName({ agentId: "bot-2" }, ["bot-1", "bot-2"], botNames),
  ).toBe("测试助手");
  // 兼容旧服务端：未返回 agentIds 时回退本地 channel.agentIds
  expect(
    resolveSearchHitAgentIds(
      { agentId: null },
      { agentIds: ["bot-1", "bot-2"] },
    ),
  ).toEqual(["bot-1", "bot-2"]);
});

describe("searchChannelMessages debounce and AbortSignal cancellation (CB-157)", () => {
  let originalFetch: typeof fetch;
  let registeredHere = false;

  beforeAll(() => {
    if (!GlobalRegistrator.isRegistered) {
      GlobalRegistrator.register({ url: "http://localhost:3010" });
      registeredHere = true;
    }
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    await settleReactWork();
    globalThis.fetch = originalFetch;
    if (registeredHere && GlobalRegistrator.isRegistered) {
      await GlobalRegistrator.unregister();
    }
  });

  test("forwards caller AbortSignal to underlying fetch", async () => {
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return Response.json({ hits: [] });
      },
      { preconnect: originalFetch.preconnect },
    );

    const controller = new AbortController();
    await searchChannelMessages("预算", { signal: controller.signal });
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);
    controller.abort();
    expect(seenSignal?.aborted).toBe(true);
  });

  test("debounces rapid typing into a single request and aborts stale in-flight query", async () => {
    const requested: { url: string; signal?: AbortSignal }[] = [];
    const pendingFirst = Promise.withResolvers<Response>();

    globalThis.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const signal = init?.signal ?? undefined;
        requested.push({ url, signal });
        if (url.includes("q=abc")) {
          return new Promise<Response>((resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
            void pendingFirst.promise.then(resolve, reject);
          });
        }
        return Promise.resolve(Response.json({ hits: [] }));
      },
      { preconnect: originalFetch.preconnect },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Probe({ query }: { query: string }) {
      const state = useChannelMessageSearch(query, 200);
      return createElement("div", {
        "data-debounced": state.debouncedQuery,
        "data-searching": String(state.isSearching),
      });
    }

    const renderQuery = (query: string) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { query }),
      );

    const view = render(renderQuery("a"));

    // 连续快速键入 a -> ab -> abc，防抖窗口内不应发出中间请求。
    view.rerender(renderQuery("ab"));
    view.rerender(renderQuery("abc"));
    expect(requested).toHaveLength(0);

    // 等待防抖落地：只应发出最后一次 abc 请求。
    await waitFor(() => expect(requested).toHaveLength(1));
    expect(requested[0]?.url).toBe("/api/channels/search?q=abc");
    const firstSignal = requested[0]?.signal;
    expect(firstSignal).toBeDefined();
    expect(firstSignal?.aborted).toBe(false);

    // 在 abc 请求仍在飞时继续键入 abcd：
    // 防抖尚未触发（仍只有 1 次请求）的窗口内，旧请求必须因切离 queryKey 而同步立即中止。
    view.rerender(renderQuery("abcd"));
    expect(requested).toHaveLength(1);
    expect(firstSignal?.aborted).toBe(true);

    // 防抖到期后才发出 abcd 请求。
    await waitFor(() => expect(requested).toHaveLength(2));
    expect(requested[1]?.url).toBe("/api/channels/search?q=abcd");

    queryClient.clear();
  });
});
