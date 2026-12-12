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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";

type GroupChatViewModule = typeof import("../src/components/channels/group-chat-view");
type ActivityModule = typeof import("../src/lib/activity");
type UiMemoryModule = typeof import("../src/lib/chat/ui-memory");

let groupChatMod: GroupChatViewModule;
let activityMod: ActivityModule;
let uiMemoryMod: UiMemoryModule;
let registeredHere = false;

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

const DEFAULT_CHANNEL = {
  id: "ch-group-1",
  name: "产品评审群",
  agentIds: ["bot-planner", "bot-coder"],
  active: true,
};

const DEFAULT_BOTS = [
  { id: "bot-planner", name: "策划助手" },
  { id: "bot-coder", name: "代码助手" },
];

const DEFAULT_PEOPLE = [
  {
    userId: "user-1",
    email: "alice@example.com",
    name: "Alice",
    creator: true,
  },
];

function makeMessage(
  overrides: Partial<{
    id: string;
    channelId: string;
    ownerUserId: string;
    agentId: string | null;
    threadId: string | null;
    text: string;
    status: "queued" | "running" | "waiting" | "completed" | "failed";
    createdAt: string;
  }> = {},
) {
  return {
    id: "msg-1",
    channelId: DEFAULT_CHANNEL.id,
    ownerUserId: "user-1",
    agentId: null,
    threadId: null,
    text: "请两位帮我评估下这个方案",
    status: "completed" as const,
    createdAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function renderGroupChat(
  channel = DEFAULT_CHANNEL,
  queryClient = makeQueryClient(),
) {
  return render(
    h(
      QueryClientProvider,
      { client: queryClient },
      h(groupChatMod.GroupChatView, { channel }),
    ),
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [groupChatMod, activityMod, uiMemoryMod] = await Promise.all([
    import("../src/components/channels/group-chat-view"),
    import("../src/lib/activity"),
    import("../src/lib/chat/ui-memory"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  uiMemoryMod.resetUiMemory();
  window.localStorage.clear();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("GroupChatView auto-scroll", () => {
  test("scrolls to bottom on initial load and pauses when user scrolls up", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [
          makeMessage({ id: "u-1", agentId: null, text: "第一条问题" }),
          makeMessage({
            id: "b-1",
            agentId: "bot-planner",
            text: "第一条回复",
            status: "completed",
          }),
        ],
      })) as unknown as typeof fetch;

    const { container } = renderGroupChat();

    await waitFor(() => {
      expect(container.textContent).toContain("第一条回复");
    });

    const viewport = container.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    expect(viewport).not.toBeNull();
    if (!viewport) return;

    const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = [];
    let currentScrollTop = 0;
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      get: () => 1200,
    });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });
    viewport.scrollTo = ((
      options?: ScrollToOptions | number,
      y?: number,
    ): void => {
      if (typeof options === "number") {
        currentScrollTop = y ?? 0;
        scrollCalls.push({ top: currentScrollTop });
      } else if (options && typeof options.top === "number") {
        currentScrollTop = options.top;
        scrollCalls.push({ top: options.top, behavior: options.behavior });
      }
    }) as typeof viewport.scrollTo;

    // Simulate user scrolling up: wheel intent + scroll event away from bottom
    currentScrollTop = 200;
    fireEvent.wheel(viewport, { deltaY: -120 });
    fireEvent.scroll(viewport);

    await waitFor(() => {
      const pill = container.querySelector<HTMLButtonElement>(
        ".chat-bottom-pill",
      );
      expect(pill?.getAttribute("data-active")).toBe("true");
    });

    // Clicking the bottom pill scrolls back to the end
    const pill = container.querySelector<HTMLButtonElement>(
      ".chat-bottom-pill",
    );
    expect(pill).not.toBeNull();
    if (pill) {
      fireEvent.click(pill);
    }
    expect(scrollCalls.some((call) => call.top === 800)).toBe(true);
  });
});

describe("GroupChatView draft memory and data-unsent-watch", () => {
  test("persists draft across reload/remount by channel.id and exposes data-unsent-watch", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [],
      })) as unknown as typeof fetch;

    const first = renderGroupChat();
    const textarea = first.getByLabelText(
      "群聊消息输入框",
    ) as HTMLTextAreaElement;

    expect(textarea.hasAttribute(activityMod.UNSENT_ATTR)).toBe(true);
    expect(activityMod.hasUnsentText(first.container)).toBe(false);

    fireEvent.change(textarea, {
      target: { value: "@策划助手 明天发版前再过一遍清单" },
    });
    expect(activityMod.hasUnsentText(first.container)).toBe(true);

    // Flush to localStorage and reset in-memory cache to simulate full page reload
    uiMemoryMod.flushUiMemory();
    first.unmount();
    uiMemoryMod.resetUiMemory();

    // Switching to another channel does not leak the draft
    const other = renderGroupChat({
      ...DEFAULT_CHANNEL,
      id: "ch-group-2",
    });
    const otherTextarea = other.getByLabelText(
      "群聊消息输入框",
    ) as HTMLTextAreaElement;
    expect(otherTextarea.value).toBe("");
    other.unmount();

    // Returning to the original channel restores the exact draft
    const second = renderGroupChat();
    const restoredTextarea = second.getByLabelText(
      "群聊消息输入框",
    ) as HTMLTextAreaElement;
    expect(restoredTextarea.value).toBe("@策划助手 明天发版前再过一遍清单");
  });

  test("an edited message does not reuse the command id of an unconfirmed send", async () => {
    const ids: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        ids.push(JSON.parse(String(init.body)).id);
        return jsonResponse({error:"offline"}, 503);
      }
      return jsonResponse({bots: DEFAULT_BOTS, people: DEFAULT_PEOPLE, messages: []});
    }) as unknown as typeof fetch;
    const view = renderGroupChat();
    const input = view.getByLabelText("群聊消息输入框");
    for (const text of ["first", "first", "edited"]) {
      fireEvent.change(input, {target:{value:text}});
      fireEvent.click(view.getByRole("button", {name:"发送"}));
      await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
    }
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[1]);
  });

  test("clears stored draft on confirmed send and on late reconciliation", async () => {
    let sentMessageId = "";
    let mode: "succeed" | "fail-but-landed" = "succeed";

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: string;
          text?: string;
        };
        sentMessageId = body.id ?? "";
        if (mode === "succeed") {
          return jsonResponse({ id: sentMessageId, queued: true });
        }
        return jsonResponse({ error: "ECONNRESET socket hang up" }, 502);
      }
      return jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages:
          mode === "fail-but-landed" && sentMessageId
            ? [
                makeMessage({
                  id: sentMessageId,
                  agentId: null,
                  text: "迟到对账消息",
                }),
              ]
            : [],
      });
    }) as unknown as typeof fetch;

    // 1. Confirmed send clears stored draft
    const view = renderGroupChat();
    const textarea = view.getByLabelText(
      "群聊消息输入框",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "确认发送的草稿" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
    uiMemoryMod.flushUiMemory();
    expect(uiMemoryMod.threadUi(DEFAULT_CHANNEL.id)?.draft).toBeUndefined();

    // 2. Late reconciliation (POST error, refetch confirms landed) clears stored draft
    mode = "fail-but-landed";
    fireEvent.change(textarea, { target: { value: "迟到对账消息" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(textarea.value).toBe("");
      expect(view.container.textContent).toContain("刚才的发送已确认入库");
    });
    uiMemoryMod.flushUiMemory();
    expect(uiMemoryMod.threadUi(DEFAULT_CHANNEL.id)?.draft).toBeUndefined();
  });
});

describe("GroupChatView failed bot replies and client retry", () => {
  test("translates failed bot text via friendlyError, toggles raw detail, and dispatches targeted retry", async () => {
    const postPayloads: Array<{
      id?: string;
      text?: string;
      agentId?: string;
    }> = [];

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: string;
          text?: string;
          agentId?: string;
        };
        postPayloads.push(body);
        return jsonResponse({ id: body.id ?? "retry-1", queued: true });
      }
      return jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [
          makeMessage({
            id: "u-1",
            agentId: null,
            text: "请给出 Q3 里程碑建议",
          }),
          makeMessage({
            id: "b-1",
            agentId: "bot-planner",
            text: "503 Service Unavailable: upstream overloaded",
            status: "failed",
          }),
        ],
      });
    }) as unknown as typeof fetch;

    const view = renderGroupChat();

    await waitFor(() => {
      expect(view.getByTestId("group-failed-reply")).toBeTruthy();
    });

    const card = view.getByTestId("group-failed-reply");
    expect(card.textContent).toContain("模型服务暂时不可用");
    expect(card.textContent).toContain("服务商出现故障或过载");
    expect(card.textContent).not.toContain("upstream overloaded");

    const toggle = view.getByRole("button", { name: "查看详情" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(card.textContent).toContain(
      "503 Service Unavailable: upstream overloaded",
    );

    const retryBtn = view.getByRole("button", { name: "重试 策划助手" });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(postPayloads.length).toBe(1);
    });
    expect(postPayloads[0]?.agentId).toBe("bot-planner");
    expect(postPayloads[0]?.text).toBe("请给出 Q3 里程碑建议");
    expect(typeof postPayloads[0]?.id).toBe("string");
    expect(postPayloads[0]?.id).not.toBe("b-1");
  });

  test("disables retry when no preceding user prompt exists and hides retry for non-retryable or inactive channels", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [
          makeMessage({
            id: "b-orphan",
            agentId: "bot-planner",
            text: "503 Service Unavailable",
            status: "failed",
          }),
          makeMessage({
            id: "u-1",
            agentId: null,
            text: "你好",
          }),
          makeMessage({
            id: "b-deprecated",
            agentId: "bot-coder",
            text: "Model old-model has been deprecated",
            status: "failed",
          }),
        ],
      })) as unknown as typeof fetch;

    const view = renderGroupChat();

    await waitFor(() => {
      expect(view.getAllByTestId("group-failed-reply").length).toBe(2);
    });

    const orphanRetry = view.getByRole("button", {
      name: "重试 策划助手",
    }) as HTMLButtonElement;
    expect(orphanRetry.disabled).toBe(true);
    expect(view.queryByRole("button", { name: "重试 代码助手" })).toBeNull();

    view.unmount();

    // Inactive channel hides Retry button even when retryable
    const inactive = renderGroupChat({ ...DEFAULT_CHANNEL, active: false });
    await waitFor(() => {
      expect(inactive.getAllByTestId("group-failed-reply").length).toBe(2);
    });
    expect(
      inactive.queryByRole("button", { name: "重试 策划助手" }),
    ).toBeNull();
  });
});

describe("GroupChatView plain-language error banners", () => {
  test("formats groupQuery.error with formatUserError", async () => {
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: "PostgresError: connection pool exhausted" },
        503,
      )) as unknown as typeof fetch;

    const view = renderGroupChat();

    await waitFor(() => {
      expect(view.container.textContent).toContain("无法加载群聊内容");
    });
    expect(view.container.textContent).toContain("服务暂时不可用");
    expect(view.container.textContent).not.toContain("PostgresError");
  });

  test("formats unconfirmed reconcile error with formatUserError", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        return jsonResponse(
          { error: "PostgresError: deadlock detected" },
          503,
        );
      }
      return jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [],
      });
    }) as unknown as typeof fetch;

    const view = renderGroupChat();
    const textarea = view.getByLabelText("群聊消息输入框");
    fireEvent.change(textarea, { target: { value: "测试发送失败" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      const alert = view.getByRole("alert");
      expect(alert.textContent).toContain("服务暂时不可用");
      expect(alert.textContent).not.toContain("PostgresError");
    });
  });

  test("formats sendMutation.error on failed retry with formatUserError", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        return jsonResponse(
          { error: "PostgresError: connection refused" },
          503,
        );
      }
      return jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [
          makeMessage({ id: "u-1", agentId: null, text: "帮我检查" }),
          makeMessage({
            id: "b-1",
            agentId: "bot-planner",
            text: "503 Service Unavailable",
            status: "failed",
          }),
        ],
      });
    }) as unknown as typeof fetch;

    const view = renderGroupChat();
    await waitFor(() => {
      expect(view.getByRole("button", { name: "重试 策划助手" })).toBeTruthy();
    });
    fireEvent.click(view.getByRole("button", { name: "重试 策划助手" }));

    await waitFor(() => {
      const alerts = view.getAllByRole("alert");
      const bannerText = alerts.map((el) => el.textContent ?? "").join(" ");
      expect(bannerText).toContain("服务暂时不可用");
      expect(bannerText).not.toContain("PostgresError");
    });
  });
});

describe("GroupChatView mention autocomplete popover", () => {
  test("lists bots with avatar and @name only without bot.id badge and preserves keyboard navigation", async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        bots: DEFAULT_BOTS,
        people: DEFAULT_PEOPLE,
        messages: [],
      })) as unknown as typeof fetch;

    const view = renderGroupChat();

    await waitFor(() => {
      expect(view.container.textContent).toContain("策划助手");
    });

    const textarea = view.getByLabelText(
      "群聊消息输入框",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });

    const popover = view.getByRole("listbox", { name: "成员点名补全" });
    expect(popover.textContent).toContain("@策划助手");
    expect(popover.textContent).toContain("@代码助手");
    expect(popover.textContent).not.toContain("bot-planner");
    expect(popover.textContent).not.toContain("bot-coder");

    // Keyboard navigation: ArrowDown selects second bot, Enter completes mention
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@代码助手 ");
  });
});
