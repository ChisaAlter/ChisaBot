import { expect, open, test } from "nsh/test";
import { ApiError, type AuthHostBridge, createApiClient } from "./src/api";
import {
  type ApprovalRequest,
  approvalCanAllowAlways,
  approvalIsHandOff,
  pendingApprovalFor,
  questionForThread,
} from "./src/approvals";
import {
  applyStreamEvent,
  canRetryStoppedNotice,
  extractAttachments,
  extractMarkdownImages,
  historyNewestFirst,
  isStoppedEmptyReplyId,
  mergeOlderHistory,
  messageInputShape,
  readableMessage,
  readMessageCreatedAt,
  retryPromptForStoppedNotice,
  STOPPED_EMPTY_REPLY_TEXT,
} from "./src/messages";
import {
  botUnreadCount,
  type Channel,
  formatMessageTime,
  isGroupChannel,
  parseBotAttention,
  parseHistoryPagination,
  resolveBotTarget,
  shouldPollInbox,
} from "./src/routing";
import { createSseParser, parseSseBlock } from "./src/sse";

const ORIGIN = "https://chisa.example.test";

function makeChannel(overrides: Partial<Channel> & { id: string }): Channel {
  return {
    threadId: `th-${overrides.id}`,
    agentIds: ["bot-1"],
    active: true,
    name: `会话 ${overrides.id}`,
    summary: null,
    lastMessage: null,
    lastMessageAt: null,
    lastMessageAgentId: null,
    lastReadAt: null,
    ...overrides,
  };
}

function sseBody(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

test("parses complete and fragmented SSE data blocks", () => {
  expect(parseSseBlock('data: {"type":"RUN_STARTED"}')?.type).toBe(
    "RUN_STARTED",
  );
  const parser = createSseParser();
  expect(
    parser.push('data: {"type":"TEXT_MESSAGE_START","messageId":"a"}\n'),
  ).toEqual([]);
  const first = parser.push(
    '\ndata: {"type":"TEXT_MESSAGE_CONTENT","messageId":"a","delta":"he"}\n\n',
  );
  expect(first.map((event) => event.type)).toEqual([
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
  ]);
  expect(parser.end()).toEqual([]);
});

test("reads stored user and assistant text newest first", () => {
  const rows = [
    { id: "old", role: "user", content: "hello" },
    {
      id: "new",
      role: "assistant",
      content: [{ type: "text", text: "world" }],
    },
    { id: "bad", role: "system", content: "ignored" },
  ];
  expect(historyNewestFirst(rows).map((message) => message.id)).toEqual([
    "new",
    "old",
  ]);
  expect(
    readableMessage({ id: "x", role: "assistant", content: null }),
  ).toEqual([]);
});

test("applies streaming text events immutably", () => {
  const started = applyStreamEvent([], {
    type: "TEXT_MESSAGE_START",
    messageId: "a",
  });
  const first = started[0];
  expect(first?.kind).toBe("assistant");
  if (first?.kind !== "assistant") return;
  expect(first.streaming).toBe(true);
  const content = applyStreamEvent(started, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "a",
    delta: "hello",
  });
  const updated = content[0];
  if (updated?.kind !== "assistant") throw new Error("assistant row missing");
  expect(updated.text).toBe("hello");
  expect(first.text).toBe("");
  const ended = applyStreamEvent(content, {
    type: "TEXT_MESSAGE_END",
    messageId: "a",
  });
  const finished = ended[0];
  if (finished?.kind !== "assistant") throw new Error("assistant row missing");
  expect(finished.streaming).toBe(false);
});

test("tracks tool calls as compact transcript rows", () => {
  const started = applyStreamEvent([], {
    type: "TOOL_CALL_START",
    toolCallId: "t1",
    toolCallName: "web_search",
  });
  const row = started[0];
  if (row?.kind !== "tool") throw new Error("tool row missing");
  expect(row.toolState).toBe("running");
  const done = applyStreamEvent(started, {
    type: "TOOL_CALL_END",
    toolCallId: "t1",
  });
  const finished = done[0];
  if (finished?.kind !== "tool") throw new Error("tool row missing");
  expect(finished.toolState).toBe("done");
});

test("matches pending approvals and questions to the conversation rows that own them", () => {
  const request: ApprovalRequest = {
    id: "approval-1",
    status: "pending",
    action: {
      botId: "bot",
      toolRef: "computer_click",
      effect: "write",
      scope: "https://example.test",
      threadId: "thread",
      toolCallId: "tool-1",
      policy: { behaviour: "ask", source: "default", reason: "需要确认" },
    },
  };
  expect(pendingApprovalFor([request], "tool-1")?.id).toBe("approval-1");
  expect(
    pendingApprovalFor([{ ...request, status: "approved" }], "tool-1"),
  ).toBe(undefined);
  expect(approvalIsHandOff(request)).toBe(false);
  expect(approvalCanAllowAlways(request)).toBe(true);
  expect(
    questionForThread(
      [{ id: "q1", botId: "bot", threadId: "thread", question: "继续吗？" }],
      "thread",
    )?.id,
  ).toBe("q1");
  expect(
    questionForThread(
      [{ id: "q1", botId: "bot", threadId: "other", question: "继续吗？" }],
      "thread",
    ),
  ).toBe(undefined);
});

test("applies connect snapshots as authoritative transcript tails", () => {
  const next = applyStreamEvent([], {
    type: "MESSAGES_SNAPSHOT",
    messages: [
      { id: "older", role: "user", content: "hi" },
      { id: "newer", role: "assistant", content: "**hello**" },
    ],
  });
  expect(next.map((row) => row.id)).toEqual(["newer", "older"]);
  expect(next[0]?.kind).toBe("assistant");
});

test("merges history assistant.toolCalls and role=tool into one tool:<callId> row matching streaming", () => {
  const historyRows = [
    { id: "u1", role: "user", content: "搜一下天气" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call-42",
          type: "function",
          function: { name: "web_search", arguments: '{"q":"天气"}' },
        },
      ],
    },
    {
      id: "tr-1",
      role: "tool",
      toolCallId: "call-42",
      content: "晴，22°C",
    },
    { id: "a2", role: "assistant", content: "今天晴，22°C。" },
  ];
  const fromHistory = historyNewestFirst(historyRows);
  expect(fromHistory.map((row) => row.id)).toEqual([
    "a2",
    "tool:call-42",
    "u1",
  ]);
  const historyTool = fromHistory[1];
  expect(historyTool?.kind).toBe("tool");
  if (historyTool?.kind !== "tool") return;
  expect(historyTool.callId).toBe("call-42");
  expect(historyTool.toolName).toBe("web_search");
  expect(historyTool.text).toBe("晴，22°C");
  expect(historyTool.toolState).toBe("done");

  let streamed = applyStreamEvent([], {
    type: "TOOL_CALL_START",
    toolCallId: "call-42",
    toolCallName: "web_search",
  });
  streamed = applyStreamEvent(streamed, {
    type: "TOOL_CALL_RESULT",
    toolCallId: "call-42",
    content: "晴，22°C",
  });
  expect(streamed.length).toBe(1);
  expect(streamed[0]).toEqual(historyTool);

  // Pagination split across pages: orphan tool result on page 1 merges cleanly with older assistant.toolCalls.
  const page1 = historyNewestFirst([
    { id: "tr-99", role: "tool", toolCallId: "call-99", content: "完成" },
  ]);
  const page2 = historyNewestFirst([
    {
      id: "a-old",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-99", function: { name: "fetch_doc" } }],
    },
  ]);
  const combined = mergeOlderHistory(page1, page2);
  expect(combined.length).toBe(1);
  const merged = combined[0];
  if (merged?.kind !== "tool") throw new Error("merged tool missing");
  expect(merged.id).toBe("tool:call-99");
  expect(merged.toolName).toBe("fetch_doc");
  expect(merged.text).toBe("完成");
});

test("CB-150: recognizes stopped-empty-reply prefix in history and streaming with retry lookup", () => {
  expect(isStoppedEmptyReplyId("stopped-empty-reply:run-1")).toBe(true);
  expect(isStoppedEmptyReplyId("assistant-1")).toBe(false);

  const iso = "2026-12-02T01:20:00.000Z";
  const rows = historyNewestFirst([
    { id: "u1", role: "user", content: "老问题" },
    {
      id: "stopped-empty-reply:run-old",
      role: "assistant",
      content: STOPPED_EMPTY_REPLY_TEXT,
    },
    { id: "u2", role: "user", content: "最新问题" },
    {
      id: "stopped-empty-reply:run-new",
      role: "assistant",
      content: "",
      metadata: { createdAt: iso },
    },
  ]);

  const newest = rows[0];
  expect(newest?.kind).toBe("assistant");
  if (newest?.kind !== "assistant") return;
  expect(newest.stoppedNotice).toBe(true);
  expect(newest.text).toBe(STOPPED_EMPTY_REPLY_TEXT);
  expect(newest.createdAt).toBe(iso);
  expect(canRetryStoppedNotice(rows, "stopped-empty-reply:run-new")).toBe(true);
  expect(retryPromptForStoppedNotice(rows, "stopped-empty-reply:run-new")).toBe(
    "最新问题",
  );
  // Older stopped notices keep the calm explanation without showing a stale retry button.
  expect(canRetryStoppedNotice(rows, "stopped-empty-reply:run-old")).toBe(
    false,
  );

  let live = applyStreamEvent([], {
    type: "TEXT_MESSAGE_START",
    messageId: "stopped-empty-reply:run-live",
    metadata: { createdAt: iso },
  });
  live = applyStreamEvent(live, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "stopped-empty-reply:run-live",
    delta: STOPPED_EMPTY_REPLY_TEXT,
  });
  live = applyStreamEvent(live, {
    type: "TEXT_MESSAGE_END",
    messageId: "stopped-empty-reply:run-live",
  });
  const liveNotice = live[0];
  if (liveNotice?.kind !== "assistant") throw new Error("live notice missing");
  expect(liveNotice.stoppedNotice).toBe(true);
  expect(liveNotice.createdAt).toBe(iso);
  expect(liveNotice.streaming).toBe(false);
});

test("CB-160: preserves valid metadata.createdAt across history, stream, input.messages and formatting", () => {
  const iso = "2026-12-02T01:30:00.000Z";
  expect(readMessageCreatedAt({ metadata: { createdAt: iso } })).toBe(iso);
  expect(
    readMessageCreatedAt({
      metadata: { createdAt: "2026-12-02T09:30:00+08:00" },
    }),
  ).toBe("2026-12-02T09:30:00+08:00");
  expect(readMessageCreatedAt({ metadata: { createdAt: "not-a-date" } })).toBe(
    undefined,
  );
  expect(readMessageCreatedAt({ createdAt: iso })).toBe(undefined);

  const history = historyNewestFirst([
    {
      id: "u1",
      role: "user",
      content: "早安",
      metadata: { createdAt: iso },
    },
    {
      id: "a1",
      role: "assistant",
      content: "早上好",
      metadata: { createdAt: "invalid" },
    },
  ]);
  expect(history[1]?.createdAt).toBe(iso);
  expect(history[0]?.createdAt).toBe(undefined);

  const wire = messageInputShape(history[1]!);
  expect(wire).toEqual({
    id: "u1",
    role: "user",
    content: "早安",
    metadata: { createdAt: iso },
  });
  const wireWithoutTimestamp = messageInputShape(history[0]!);
  expect(wireWithoutTimestamp).toEqual({
    id: "a1",
    role: "assistant",
    content: "早上好",
  });

  const baseNow = new Date(2026, 11, 2, 15, 0, 0).getTime();
  const sameDay = new Date(2026, 11, 2, 9, 5, 0).toISOString();
  const yesterday = new Date(2026, 11, 1, 21, 18, 0).toISOString();
  const earlierYear = new Date(2025, 4, 3, 8, 7, 0).toISOString();
  expect(formatMessageTime(sameDay, baseNow)).toBe("09:05");
  expect(formatMessageTime(yesterday, baseNow)).toBe("昨天 21:18");
  expect(formatMessageTime(earlierYear, baseNow)).toBe("2025-05-03 08:07");
  expect(formatMessageTime(undefined, baseNow)).toBe("");
  expect(formatMessageTime("broken", baseNow)).toBe("");
});

test("CB-151: resolves bot targets by unreadChannelId -> local unread -> latest 1:1 -> new and classifies groups", () => {
  const chDmOld = makeChannel({
    id: "dm-old",
    agentIds: ["bot-1"],
    lastMessageAt: "2026-12-01T10:00:00.000Z",
    lastMessageAgentId: "bot-1",
    lastReadAt: "2026-12-01T10:05:00.000Z",
  });
  const chDmNewRead = makeChannel({
    id: "dm-read",
    agentIds: ["bot-1"],
    lastMessageAt: "2026-12-02T01:00:00.000Z",
    lastMessageAgentId: "bot-1",
    lastReadAt: "2026-12-02T01:05:00.000Z",
  });
  const chGroupUnread = makeChannel({
    id: "grp-unread",
    agentIds: ["bot-1", "bot-2"],
    name: "研发群",
    lastMessageAt: "2026-12-02T01:10:00.000Z",
    lastMessageAgentId: "bot-2",
    lastReadAt: null,
  });
  const chGroupRead = makeChannel({
    id: "grp-read",
    agentIds: ["bot-3", "bot-4"],
    name: "只读群",
    lastMessageAt: "2026-12-02T01:20:00.000Z",
    lastMessageAgentId: "bot-3",
    lastReadAt: "2026-12-02T01:25:00.000Z",
  });

  expect(isGroupChannel(chDmOld)).toBe(false);
  expect(isGroupChannel(chGroupUnread)).toBe(true);

  const attention = parseBotAttention({
    bots: [
      {
        agentId: "bot-1",
        unread: 2,
        unreadChannelId: "ch-offpage",
        questions: 0,
        approvals: 0,
        handoffs: 0,
      },
      {
        agentId: "bot-2",
        unread: 1,
        unreadChannelId: null,
      },
    ],
  });

  // 1) Server authoritative unreadChannelId (even when off-page).
  expect(
    resolveBotTarget("bot-1", [chDmOld, chDmNewRead, chGroupUnread], attention),
  ).toEqual({ kind: "channel", channelId: "ch-offpage" });
  expect(botUnreadCount("bot-1", [chDmOld], attention)).toBe(2);

  // 2) Local unread channel fallback when attention lacks unreadChannelId.
  expect(
    resolveBotTarget("bot-2", [chDmOld, chGroupUnread], attention),
  ).toEqual({
    kind: "channel",
    channelId: "grp-unread",
    channel: chGroupUnread,
  });

  // 3) Latest 1:1 channel when no unread exists.
  expect(resolveBotTarget("bot-1", [chDmOld, chDmNewRead])).toEqual({
    kind: "channel",
    channelId: "dm-read",
    channel: chDmNewRead,
  });

  // 4) Group channel with no unread is never picked as a bot's 1:1 chat -> opens new chat.
  expect(resolveBotTarget("bot-3", [chGroupRead])).toEqual({
    kind: "new",
    agentId: "bot-3",
  });
});

test("CB-158: extracts non-text attachments and markdown images without dropping attachment-only turns", () => {
  const parts = [
    {
      type: "image",
      source: {
        type: "url",
        value: "/api/attachments/att-1",
        mimeType: "image/png",
      },
      metadata: { filename: "diagram.png" },
    },
    {
      type: "document",
      source: {
        type: "url",
        value: "/api/attachments/att-2",
        mimeType: "application/pdf",
      },
      metadata: { filename: "spec.pdf" },
    },
  ];
  expect(extractAttachments(parts).map((a) => a.label)).toEqual([
    "图片：diagram.png",
    "文件：spec.pdf",
  ]);
  expect(
    extractMarkdownImages("看图：![架构图](/api/chat-files/cf-1)").map(
      (a) => a.label,
    ),
  ).toEqual(["图片：架构图"]);

  const history = historyNewestFirst([
    { id: "u-img", role: "user", content: [parts[0]] },
    {
      id: "a-img",
      role: "assistant",
      content: "这里有预览 ![截图](/api/chat-files/cf-2)",
    },
  ]);
  expect(history.length).toBe(2);
  expect(history[1]?.kind).toBe("user");
  if (history[1]?.kind === "user") {
    expect(history[1].text).toBe("");
    expect(history[1].attachments?.[0]?.label).toBe("图片：diagram.png");
    // Attachment-only history rows are omitted from wire text input so server stored content stays intact.
    expect(messageInputShape(history[1])).toBe(null);
  }
  expect(history[0]?.kind).toBe("assistant");
  if (history[0]?.kind === "assistant") {
    expect(history[0].attachments?.[0]?.label).toBe("图片：截图");
  }
});

test("pagination boundary rejects empty/whitespace olderCursor and polling gate requires active foreground chat", () => {
  expect(parseHistoryPagination({ olderCursor: "", hasMore: false })).toEqual({
    olderCursor: "",
    hasMore: false,
  });
  expect(parseHistoryPagination({ olderCursor: "", hasMore: true })).toEqual({
    olderCursor: "",
    hasMore: false,
  });
  expect(parseHistoryPagination({ olderCursor: "   " })).toEqual({
    olderCursor: "",
    hasMore: false,
  });
  expect(
    parseHistoryPagination({ olderCursor: "cursor-1", hasMore: false }),
  ).toEqual({
    olderCursor: "",
    hasMore: false,
  });
  expect(parseHistoryPagination({ olderCursor: "cursor-1" })).toEqual({
    olderCursor: "cursor-1",
    hasMore: true,
  });

  expect(shouldPollInbox({ isTopRoute: true, lifecycleState: "active" })).toBe(
    true,
  );
  expect(
    shouldPollInbox({ isTopRoute: true, lifecycleState: "inactive" }),
  ).toBe(false);
  expect(
    shouldPollInbox({ isTopRoute: true, lifecycleState: "background" }),
  ).toBe(false);
  expect(shouldPollInbox({ isTopRoute: false, lifecycleState: "active" })).toBe(
    false,
  );
});

test("401 auth contract: refreshes once, retries once, emits expired on failure, and safely degrades on legacy hosts", async () => {
  // Case 1: 401 -> chisabot.auth.refresh succeeds -> retries once -> 200 OK, no expired post.
  {
    const posts: Array<{ name: string; data: unknown }> = [];
    let refreshCalls = 0;
    const cookiesSeen: string[] = [];
    const bridge: AuthHostBridge = {
      async call(name) {
        if (name === "chisabot.auth.session") {
          return { origin: ORIGIN, cookie: "sid=old" };
        }
        if (name === "chisabot.auth.refresh") {
          refreshCalls += 1;
          return { origin: ORIGIN, cookie: "sid=fresh" };
        }
        throw new Error(`unexpected call ${name}`);
      },
      post(name, data) {
        posts.push({ name, data });
      },
    };
    const client = createApiClient({
      hostBridge: bridge,
      async fetchImpl(_input, init) {
        const cookie = new Headers(init?.headers).get("Cookie") ?? "";
        cookiesSeen.push(cookie);
        if (cookie === "sid=old") {
          return new Response(JSON.stringify({ error: "expired" }), {
            status: 401,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const body = await client.apiJson("/api/agents");
    expect(body).toEqual({ ok: true });
    expect(refreshCalls).toBe(1);
    expect(cookiesSeen).toEqual(["sid=old", "sid=fresh"]);
    expect(posts.some((p) => p.name === "chisabot.auth.expired")).toBe(false);
  }

  // Case 2: 401 -> refresh succeeds -> retry STILL 401 -> triggers chisabot.auth.expired once (no loop).
  {
    const posts: Array<{ name: string; data: unknown }> = [];
    let fetchCount = 0;
    const bridge: AuthHostBridge = {
      async call(name) {
        if (name === "chisabot.auth.session") {
          return { origin: ORIGIN, cookie: "sid=old" };
        }
        if (name === "chisabot.auth.refresh") {
          return { origin: ORIGIN, cookie: "sid=still-bad" };
        }
        throw new Error(`unexpected call ${name}`);
      },
      post(name, data) {
        posts.push({ name, data });
      },
    };
    const client = createApiClient({
      hostBridge: bridge,
      async fetchImpl() {
        fetchCount += 1;
        return new Response("{}", { status: 401 });
      },
    });
    const response = await client.apiFetch("/api/channels");
    expect(response.status).toBe(401);
    expect(fetchCount).toBe(2);
    expect(posts.map((p) => p.name)).toEqual(["chisabot.auth.expired"]);
    expect((posts[0]?.data as { reason?: string })?.reason).toBe(
      "retry_unauthorized",
    );
  }

  // Case 3: Legacy host does not mount chisabot.auth.refresh and throws on post -> safe downgrade, no crash.
  {
    let fetchCount = 0;
    const bridge: AuthHostBridge = {
      async call(name) {
        if (name === "chisabot.auth.session") {
          return { origin: ORIGIN, cookie: "sid=old" };
        }
        const err = new Error("unhandled host method");
        throw err;
      },
      post() {
        throw new Error("host post unavailable");
      },
    };
    const client = createApiClient({
      hostBridge: bridge,
      async fetchImpl() {
        fetchCount += 1;
        return new Response("{}", { status: 401 });
      },
    });
    let caught: unknown;
    try {
      await client.apiJson("/api/agents");
    } catch (err) {
      caught = err;
    }
    expect(fetchCount).toBe(1);
    expect(caught instanceof ApiError).toBe(true);
    expect((caught as ApiError).status).toBe(401);
  }

  // Case 4: Concurrent 401s deduplicate into a single chisabot.auth.refresh call.
  {
    let refreshCalls = 0;
    const bridge: AuthHostBridge = {
      async call(name) {
        if (name === "chisabot.auth.session") {
          return { origin: ORIGIN, cookie: "sid=old" };
        }
        if (name === "chisabot.auth.refresh") {
          refreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { origin: ORIGIN, cookie: "sid=renewed" };
        }
        throw new Error(`unexpected call ${name}`);
      },
      post() {},
    };
    const client = createApiClient({
      hostBridge: bridge,
      async fetchImpl(_input, init) {
        const cookie = new Headers(init?.headers).get("Cookie") ?? "";
        return cookie === "sid=renewed"
          ? new Response(JSON.stringify({ ok: true }), { status: 200 })
          : new Response("{}", { status: 401 });
      },
    });
    const results = await Promise.all([
      client.apiJson("/api/agents"),
      client.apiJson("/api/channels"),
    ]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(refreshCalls).toBe(1);
  }
});

test("headless app: CB-151 unreadChannelId direct routing, PUT read sync, return refresh, and group WebView fallback", async () => {
  let homeLoadCount = 0;
  let readCalls = 0;
  const app = await open("./App.tsx", {
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
        "chisabot.nav.settings": {},
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: () => ({
        body: {
          agents: [
            { id: "bot-1", name: "小智", title: "研发助手" },
            { id: "bot-2", name: "小美", title: "设计助手" },
          ],
        },
      }),
      [`GET ${ORIGIN}/api/channels`]: () => {
        homeLoadCount += 1;
        return {
          body: {
            channels: [
              makeChannel({
                id: "ch-group",
                name: "项目群",
                agentIds: ["bot-1", "bot-2"],
                lastMessage: "大家好",
                lastMessageAt: "2026-12-02T01:00:00.000Z",
              }),
            ],
          },
        };
      },
      [`GET ${ORIGIN}/api/bots/attention`]: () => ({
        body: {
          bots: [
            {
              agentId: "bot-1",
              unread: 3,
              unreadChannelId: "ch-offpage-dm",
              questions: 0,
              approvals: 0,
              handoffs: 0,
            },
            {
              agentId: "bot-2",
              unread: 1,
              unreadChannelId: "ch-offpage-group",
              questions: 0,
              approvals: 0,
              handoffs: 0,
            },
          ],
        },
      }),
      [`GET ${ORIGIN}/api/channels/ch-offpage-dm`]: () => ({
        body: {
          channel: makeChannel({
            id: "ch-offpage-dm",
            threadId: "th-offpage-dm",
            agentIds: ["bot-1"],
            name: "小智未读会话",
          }),
        },
      }),
      [`GET ${ORIGIN}/api/channels/ch-offpage-group`]: () => ({
        body: {
          channel: makeChannel({
            id: "ch-offpage-group",
            threadId: "th-offpage-group",
            agentIds: ["bot-1", "bot-2"],
            name: "分页外未读群",
          }),
        },
      }),
      [`PUT ${ORIGIN}/api/channels/ch-offpage-dm/read`]: () => {
        readCalls += 1;
        return { status: 204, body: "" };
      },
      [`GET ${ORIGIN}/api/conversations/threads/th-offpage-dm/messages*`]:
        () => ({
          body: {
            messages: [
              {
                id: "m-unread",
                role: "assistant",
                content: "这是分页外未读消息",
                metadata: { createdAt: "2026-12-02T01:15:00.000Z" },
              },
            ],
            olderCursor: "",
            hasMore: false,
          },
        }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/connect`]: () => ({
        headers: { "content-type": "text/event-stream" },
        body: sseBody([
          {
            type: "RUN_STARTED",
            threadId: "th-offpage-dm",
            runId: "connect:th-offpage-dm:1",
          },
          { type: "RUN_FINISHED" },
        ]),
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
    },
  });

  await app.waitFor("id:channel:ch-group");
  expect(app.texts()).toContain("群聊");
  expect(app.texts()).toContain("3");
  expect(homeLoadCount).toBe(1);

  // Clicking a group channel falls back cleanly to WebView without opening 1:1 chat for agentIds[0].
  await app.press("id:channel:ch-group");
  const webPosts = app.host
    .posts()
    .filter((post) => post.name === "chisabot.nav.webchat");
  expect(webPosts.length).toBe(1);
  expect(webPosts[0]?.data).toEqual({
    path: "/channel/ch-group",
    title: "项目群",
    channelId: "ch-group",
    threadId: "th-ch-group",
    isGroup: true,
  });

  // Clicking Bot with off-page unreadChannelId resolves it and marks it read via PUT /read.
  await app.press("id:agent:bot-1");
  await app.waitFor("text:这是分页外未读消息");
  expect(app.texts()).toContain(formatMessageTime("2026-12-02T01:15:00.000Z"));
  expect(readCalls).toBeGreaterThanOrEqual(1);

  // Returning to HomePage automatically triggers a refresh.
  await app.back();
  await app.waitUntil(() => homeLoadCount >= 2);
  expect(homeLoadCount).toBeGreaterThanOrEqual(2);

  // Clicking Bot whose off-page unreadChannelId resolves to a group channel falls back to WebView.
  await app.press("id:agent:bot-2");
  await app.waitUntil(
    () =>
      app.host.posts().filter((post) => post.name === "chisabot.nav.webchat")
        .length >= 2,
  );
  const allWebPosts = app.host
    .posts()
    .filter((post) => post.name === "chisabot.nav.webchat");
  expect(allWebPosts[1]?.data).toEqual({
    path: "/channel/ch-offpage-group",
    title: "分页外未读群",
    channelId: "ch-offpage-group",
    threadId: "th-offpage-group",
    isGroup: true,
  });
});

test("headless app: CB-150 stop keeps SSE open for stopped-empty-reply notice and retry resends prompt", async () => {
  let stopCalled = 0;
  let commandCount = 0;
  const sentPayloads: Record<string, unknown>[] = [];

  const app = await open("./App.tsx", {
    clock: {},
    host: {
      params: {
        chat: {
          agentId: "bot-1",
          agentName: "小智",
          channelId: "ch-1",
          threadId: "th-1",
        },
      },
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`PUT ${ORIGIN}/api/channels/ch-1/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-1/messages*`]: () => ({
        body: { messages: [], olderCursor: "", hasMore: false },
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/connect`]: () => ({
        headers: { "content-type": "text/event-stream" },
        body: sseBody([{ type: "RUN_FINISHED" }]),
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
      [`POST ${ORIGIN}/api/conversations/th-1/commands`]: (req) => {
        commandCount += 1;
        const parsed = req.body
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
        sentPayloads.push(parsed);
        const input = parsed.input as
          | { messages?: Array<{ id?: string; content?: string }> }
          | undefined;
        const lastUser = input?.messages?.at(-1);
        if (commandCount === 1) {
          return {
            status: 202,
            body: { commandId: lastUser?.id ?? "", runId: "run-stop-1" },
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: sseBody([
            {
              type: "TEXT_MESSAGE_START",
              messageId: "a-retry-ok",
              metadata: { createdAt: "2026-12-02T02:00:00.000Z" },
            },
            {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "a-retry-ok",
              delta: "重试成功回答",
            },
            { type: "TEXT_MESSAGE_END", messageId: "a-retry-ok" },
            { type: "RUN_FINISHED" },
          ]),
        };
      },
      [`POST ${ORIGIN}/api/conversations/th-1/events`]: () => ({
        delay: 1000,
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseBody([
          {
            type: "TEXT_MESSAGE_START",
            messageId: "stopped-empty-reply:run-stop-1",
            metadata: { createdAt: "2026-12-02T01:59:00.000Z" },
          },
          {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "stopped-empty-reply:run-stop-1",
            delta: STOPPED_EMPTY_REPLY_TEXT,
          },
          {
            type: "TEXT_MESSAGE_END",
            messageId: "stopped-empty-reply:run-stop-1",
          },
          { type: "RUN_ERROR", message: "用户已停止这一轮。" },
        ]),
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/stop/th-1`]: () => {
        stopCalled += 1;
        return { body: { ok: true } };
      },
    },
  });

  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "请总结今天进展");
  await app.press("id:composer-action");

  await app.waitFor("text:停止");
  await app.press("id:composer-action");
  expect(stopCalled).toBe(1);
  // After /stop returns, stream stays open in stopping state instead of immediately aborting.
  expect(app.shows("text:停止中…")).toBe(true);

  await app.clock?.runFor(1200);
  await app.waitFor("id:retry:stopped-empty-reply:run-stop-1");
  expect(app.texts()).toContain("已停止");
  expect(app.texts()).toContain(STOPPED_EMPTY_REPLY_TEXT);
  // Stop must not turn into a red error banner.
  expect(app.texts().includes("用户已停止这一轮。")).toBe(false);

  // Clicking 重试 resends the original prompt and receives the answer.
  await app.press("id:retry:stopped-empty-reply:run-stop-1");
  await app.waitFor("text:重试成功回答");
  expect(commandCount).toBe(2);
  const lastPayload = sentPayloads.at(-1);
  const retriedMessages = (
    lastPayload?.input as {
      messages?: Array<{
        role?: string;
        content?: string;
        metadata?: { createdAt?: string };
      }>;
    }
  )?.messages;
  const lastSent = retriedMessages?.at(-1);
  expect(lastSent?.role).toBe("user");
  expect(lastSent?.content).toBe("请总结今天进展");
  expect(typeof lastSent?.metadata?.createdAt).toBe("string");
});

test("headless app: CB-150 stop safety timeout releases wedged SSE stream cleanly", async () => {
  const app = await open("./App.tsx", {
    clock: {},
    host: {
      params: {
        chat: {
          agentId: "bot-1",
          agentName: "小智",
          channelId: "ch-wedge",
          threadId: "th-wedge",
        },
      },
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`PUT ${ORIGIN}/api/channels/ch-wedge/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-wedge/messages*`]: () => ({
        body: { messages: [], olderCursor: "", hasMore: false },
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/connect`]: () => ({
        headers: { "content-type": "text/event-stream" },
        body: sseBody([{ type: "RUN_FINISHED" }]),
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
      [`POST ${ORIGIN}/api/conversations/th-wedge/commands`]: (req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
        const input = parsed.input as
          | { messages?: Array<{ id?: string }> }
          | undefined;
        return {
          status: 202,
          body: {
            commandId: input?.messages?.at(-1)?.id ?? "",
            runId: "run-wedge-1",
          },
        };
      },
      [`POST ${ORIGIN}/api/conversations/th-wedge/events`]: () => ({
        delay: 60_000,
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseBody([{ type: "RUN_FINISHED" }]),
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/stop/th-wedge`]: () => ({
        body: { ok: true },
      }),
    },
  });

  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "卡死测试");
  await app.press("id:composer-action");
  await app.waitFor("text:停止");
  await app.press("id:composer-action");
  expect(app.shows("text:停止中…")).toBe(true);

  await app.clock?.runFor(4000);
  expect(app.shows("text:停止中…")).toBe(true);

  await app.clock?.runFor(4500);
  await app.waitFor("text:发送");
  expect(app.shows("text:停止中…")).toBe(false);
});

test("headless app: inbox polling pauses in background and on navigation away, and new channel triggers connectLive", async () => {
  let approvalCalls = 0;
  let connectCalls = 0;
  let createChannelCalls = 0;
  let readCalls = 0;

  const app = await open("./App.tsx", {
    clock: {},
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: () => ({
        body: { agents: [{ id: "bot-new", name: "新机器人" }] },
      }),
      [`GET ${ORIGIN}/api/channels`]: () => ({ body: { channels: [] } }),
      [`GET ${ORIGIN}/api/bots/attention`]: () => ({ body: { bots: [] } }),
      [`GET ${ORIGIN}/api/approvals`]: () => {
        approvalCalls += 1;
        return { body: { requests: [], questions: [] } };
      },
      [`POST ${ORIGIN}/api/channels`]: () => {
        createChannelCalls += 1;
        return {
          body: {
            channel: makeChannel({
              id: "ch-created",
              threadId: "th-created",
              agentIds: ["bot-new"],
              name: "新对话",
            }),
          },
        };
      },
      [`PUT ${ORIGIN}/api/channels/ch-created/read`]: () => {
        readCalls += 1;
        return { status: 204, body: "" };
      },
      [`POST ${ORIGIN}/api/conversations/agent/bot-new/connect`]: () => {
        connectCalls += 1;
        return {
          headers: { "content-type": "text/event-stream" },
          body: sseBody([
            {
              type: "MESSAGES_SNAPSHOT",
              messages: [],
            },
            { type: "RUN_FINISHED" },
          ]),
        };
      },
      [`POST ${ORIGIN}/api/conversations/th-created/commands`]: () => ({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseBody([
          { type: "TEXT_MESSAGE_START", messageId: "a-first" },
          { type: "TEXT_MESSAGE_CONTENT", messageId: "a-first", delta: "你好" },
          { type: "TEXT_MESSAGE_END", messageId: "a-first" },
          { type: "RUN_FINISHED" },
        ]),
      }),
    },
  });

  await app.waitFor("id:agent:bot-new");
  // Home page does NOT poll /api/approvals.
  await app.clock?.runFor(9500);
  expect(approvalCalls).toBe(0);

  // Enter blank chat -> polling starts.
  await app.press("id:agent:bot-new");
  await app.waitFor("id:composer-input");
  const initialPolls = approvalCalls;
  expect(initialPolls).toBeGreaterThanOrEqual(1);

  await app.clock?.runFor(6500);
  const afterActivePolls = approvalCalls;
  expect(afterActivePolls).toBeGreaterThan(initialPolls);

  // Background -> polling stops immediately.
  await app.setLifecycle("background");
  const pollsAtBackground = approvalCalls;
  await app.clock?.runFor(9500);
  expect(approvalCalls).toBe(pollsAtBackground);

  // Return to active -> polling resumes.
  await app.setLifecycle("active");
  await app.waitUntil(() => approvalCalls > pollsAtBackground);

  // Sending in a brand-new chat creates channel, launches connectLive(), and preserves user prompt.
  await app.type("id:composer-input", "第一条消息");
  await app.press("id:composer-action");
  await app.waitFor("text:你好");
  expect(createChannelCalls).toBe(1);
  expect(connectCalls).toBeGreaterThanOrEqual(1);
  expect(readCalls).toBeGreaterThanOrEqual(1);
  expect(app.texts()).toContain("第一条消息");

  // Leaving chat stops polling immediately.
  await app.back();
  await app.waitFor("id:agent:bot-new");
  const pollsAfterLeave = approvalCalls;
  await app.clock?.runFor(9500);
  expect(approvalCalls).toBe(pollsAfterLeave);
});

test("headless app: CB-158 renders non-text attachment placeholder with chisabot.nav.webchat jump", async () => {
  const app = await open("./App.tsx", {
    host: {
      params: {
        chat: {
          agentId: "bot-1",
          agentName: "小智",
          channelId: "ch-att",
          threadId: "th-att",
        },
      },
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`PUT ${ORIGIN}/api/channels/ch-att/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-att/messages*`]: () => ({
        body: {
          messages: [
            {
              id: "u-att",
              role: "user",
              content: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    value: "/api/attachments/a1",
                    mimeType: "image/png",
                  },
                  metadata: { filename: "screen.png" },
                },
              ],
              metadata: { createdAt: "2026-12-02T01:10:00.000Z" },
            },
          ],
          olderCursor: "",
          hasMore: false,
        },
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/connect`]: () => ({
        headers: { "content-type": "text/event-stream" },
        body: sseBody([{ type: "RUN_FINISHED" }]),
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
    },
  });

  await app.waitFor("text:图片：screen.png");
  expect(app.texts()).toContain("原生聊天暂不支持直接预览图片或附件");
  await app.press("id:attachment-open-webchat");
  const posts = app.host
    .posts()
    .filter((post) => post.name === "chisabot.nav.webchat");
  expect(posts.length).toBe(1);
  expect(posts[0]?.data).toEqual({
    path: "/channel/ch-att",
    title: "小智",
    agentId: "bot-1",
    agentName: "小智",
    channelId: "ch-att",
    threadId: "th-att",
  });
});

test("headless app: 401 triggers chisabot.auth.refresh retry and safely degrades when refresh handler is absent", async () => {
  // With refresh handler mounted (PR 2B host): transparent recovery.
  let refreshCalls = 0;
  const recovered = await open("./App.tsx", {
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=stale" },
        "chisabot.auth.refresh": () => {
          refreshCalls += 1;
          return { origin: ORIGIN, cookie: "sid=fresh" };
        },
        "chisabot.auth.expired": {},
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: (req) =>
        req.headers.cookie === "sid=fresh"
          ? { body: { agents: [{ id: "bot-ok", name: "续期成功助手" }] } }
          : { status: 401, body: { error: "unauthorized" } },
      [`GET ${ORIGIN}/api/channels`]: (req) =>
        req.headers.cookie === "sid=fresh"
          ? { body: { channels: [] } }
          : { status: 401, body: { error: "unauthorized" } },
      [`GET ${ORIGIN}/api/bots/attention`]: (req) =>
        req.headers.cookie === "sid=fresh"
          ? { body: { bots: [] } }
          : { status: 401, body: { error: "unauthorized" } },
    },
  });

  await recovered.waitFor("text:续期成功助手");
  expect(refreshCalls).toBe(1);
  expect(
    recovered.host
      .posts()
      .filter((post) => post.name === "chisabot.auth.expired").length,
  ).toBe(0);

  // With refresh failing on PR 2B host: posts chisabot.auth.expired and surfaces login-expired message.
  const failedRefresh = await open("./App.tsx", {
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=stale" },
        "chisabot.auth.refresh": () => ({ ok: false }),
        "chisabot.auth.expired": {},
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: () => ({ status: 401, body: {} }),
      [`GET ${ORIGIN}/api/channels`]: () => ({ status: 401, body: {} }),
      [`GET ${ORIGIN}/api/bots/attention`]: () => ({ status: 401, body: {} }),
    },
  });
  await failedRefresh.waitFor("text:登录已过期，请重新登录。");
  expect(
    failedRefresh.host
      .posts()
      .some((post) => post.name === "chisabot.auth.expired"),
  ).toBe(true);

  // Without refresh/expired handlers mounted (older PR 1 host): degrades cleanly without crash.
  const legacy = await open("./App.tsx", {
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=stale" },
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: () => ({ status: 401, body: {} }),
      [`GET ${ORIGIN}/api/channels`]: () => ({ status: 401, body: {} }),
      [`GET ${ORIGIN}/api/bots/attention`]: () => ({ status: 401, body: {} }),
    },
  });
  await legacy.waitFor("text:登录已过期，请重新登录。");
  expect(legacy.texts()).toContain("登录已过期，请重新登录。");
});

test("headless app: unmounting ChatPage during delayed history load or 401 never leaks connectLive SSE", async () => {
  // Case A: User presses back before GET /messages resolves -> POST /connect must stay strictly 0.
  let connectOnBack = 0;
  const appBack = await open("./App.tsx", {
    clock: {},
    host: {
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`GET ${ORIGIN}/api/agents`]: () => ({
        body: { agents: [{ id: "bot-slow", name: "慢加载助手" }] },
      }),
      [`GET ${ORIGIN}/api/channels`]: () => ({
        body: {
          channels: [
            makeChannel({
              id: "ch-slow",
              threadId: "th-slow",
              agentIds: ["bot-slow"],
              name: "慢加载会话",
            }),
          ],
        },
      }),
      [`GET ${ORIGIN}/api/bots/attention`]: () => ({ body: { bots: [] } }),
      [`PUT ${ORIGIN}/api/channels/ch-slow/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-slow/messages*`]: () => ({
        delay: 1500,
        body: { messages: [], olderCursor: "", hasMore: false },
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-slow/connect`]: () => {
        connectOnBack += 1;
        return {
          headers: { "content-type": "text/event-stream" },
          body: sseBody([{ type: "RUN_FINISHED" }]),
        };
      },
    },
  });

  await appBack.waitFor("id:channel:ch-slow");
  await appBack.press("id:channel:ch-slow");
  await appBack.waitFor("text:正在恢复对话…");
  await appBack.back();
  await appBack.waitFor("id:channel:ch-slow");
  await appBack.clock?.runFor(3000);
  expect(connectOnBack).toBe(0);

  // Case B: loadInitial fails with 401 -> must NOT follow up with POST /connect.
  let connectOn401 = 0;
  let refreshOn401 = 0;
  const app401 = await open("./App.tsx", {
    host: {
      params: {
        chat: {
          agentId: "bot-401",
          agentName: "过期助手",
          channelId: "ch-401",
          threadId: "th-401",
        },
      },
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=expired" },
        "chisabot.auth.refresh": () => {
          refreshOn401 += 1;
          return { ok: false };
        },
        "chisabot.auth.expired": {},
      },
    },
    network: {
      [`PUT ${ORIGIN}/api/channels/ch-401/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-401/messages*`]: () => ({
        status: 401,
        body: {},
      }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-401/connect`]: () => {
        connectOn401 += 1;
        return {
          status: 401,
          body: {},
        };
      },
    },
  });

  await app401.waitFor("text:登录已过期，请重新登录。");
  expect(connectOn401).toBe(0);
  expect(refreshOn401).toBe(1);
});

test("headless app: stale failed /stop response never clobbers a subsequent active turn", async () => {
  let commandCalls = 0;
  let eventsCalls = 0;

  const app = await open("./App.tsx", {
    clock: {},
    host: {
      params: {
        chat: {
          agentId: "bot-1",
          agentName: "小智",
          channelId: "ch-stale-stop",
          threadId: "th-stale-stop",
        },
      },
      handlers: {
        "chisabot.auth.session": { origin: ORIGIN, cookie: "sid=ok" },
        "chisabot.nav.webchat": {},
      },
    },
    network: {
      [`PUT ${ORIGIN}/api/channels/ch-stale-stop/read`]: () => ({
        status: 204,
        body: "",
      }),
      [`GET ${ORIGIN}/api/conversations/threads/th-stale-stop/messages*`]:
        () => ({
          body: { messages: [], olderCursor: "", hasMore: false },
        }),
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/connect`]: () => ({
        headers: { "content-type": "text/event-stream" },
        body: sseBody([{ type: "RUN_FINISHED" }]),
      }),
      [`GET ${ORIGIN}/api/approvals`]: () => ({
        body: { requests: [], questions: [] },
      }),
      [`POST ${ORIGIN}/api/conversations/th-stale-stop/commands`]: (req) => {
        commandCalls += 1;
        const parsed = req.body
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : {};
        const input = parsed.input as
          | { messages?: Array<{ id?: string }> }
          | undefined;
        return {
          status: 202,
          body: {
            commandId: input?.messages?.at(-1)?.id ?? "",
            runId: `run-${commandCalls}`,
          },
        };
      },
      [`POST ${ORIGIN}/api/conversations/th-stale-stop/events`]: () => {
        eventsCalls += 1;
        if (eventsCalls === 1) {
          return {
            delay: 500,
            status: 200,
            headers: { "content-type": "text/event-stream" },
            body: sseBody([
              { type: "TEXT_MESSAGE_START", messageId: "a-turn-1" },
              {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: "a-turn-1",
                delta: "第一轮完成",
              },
              { type: "TEXT_MESSAGE_END", messageId: "a-turn-1" },
              { type: "RUN_FINISHED" },
            ]),
          };
        }
        return {
          delay: 10_000,
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: sseBody([{ type: "RUN_FINISHED" }]),
        };
      },
      [`POST ${ORIGIN}/api/conversations/agent/bot-1/stop/th-stale-stop`]:
        () => ({
          delay: 2000,
          status: 500,
          body: { error: "stale stop failed" },
        }),
    },
  });

  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "第一轮");
  await app.press("id:composer-action");
  await app.waitFor("text:停止");

  // Trigger /stop (will fail at t=2000ms), while Turn 1 naturally finishes at t=500ms.
  await app.press("id:composer-action");
  expect(app.shows("text:停止中…")).toBe(true);

  await app.clock?.runFor(600);
  await app.waitFor("text:第一轮完成");
  await app.waitFor("text:发送");

  // Immediately start Turn 2 before stale /stop fails.
  await app.type("id:composer-input", "第二轮");
  await app.press("id:composer-action");
  await app.waitFor("text:停止");

  // Advance past stale /stop failure at t=2000ms: Turn 2 must stay running ("停止") with no stale error.
  await app.clock?.runFor(2000);
  expect(app.shows("text:停止")).toBe(true);
  expect(app.shows("text:stale stop failed")).toBe(false);
});
