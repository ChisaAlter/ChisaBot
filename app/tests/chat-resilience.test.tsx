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
import { createElement as h, type ReactNode } from "react";
import type { LocalAgentTaskView } from "../../shared/local-agents";
import type { BoundedLookupResult } from "../src/hooks/use-bounded-lookup";

type HooksModule = typeof import("../src/hooks/use-bounded-lookup");
type KeptVisibleModule = typeof import("../src/lib/kept-visible");
type ScopeModule = typeof import("../src/lib/chat/conversation-scope");
type LocalAgentCardModule = typeof import("../src/components/chat/local-agent-card");
type WorkerCardModule = typeof import("../src/components/chat/worker-card");
type SideChatDrawerModule = typeof import("../src/components/channels/side-chat-drawer");

let boundedLookupMod: HooksModule;
let keptVisibleMod: KeptVisibleModule;
let scopeMod: ScopeModule;
let localAgentCardMod: LocalAgentCardModule;
let workerCardMod: WorkerCardModule;
let sideChatDrawerMod: SideChatDrawerModule;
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

function makeLocalTask(
  overrides: Partial<LocalAgentTaskView> = {},
): LocalAgentTaskView {
  return {
    id: "task-1",
    agent: "claude",
    instanceId: "inst-1",
    instanceName: "Claude Code",
    deviceId: "dev-1",
    deviceName: "Workstation",
    profile: "workspace",
    isolation: "worktree",
    network: false,
    title: "构建测试",
    status: "done",
    step: "完成",
    summary: "全部测试通过",
    error: null,
    lines: [
      {
        at: "2026-12-09T06:00:01.000Z",
        kind: "text",
        text: "14:22:08.114 [build] Compiling...",
      },
      {
        at: "2026-12-09T06:00:02.000Z",
        kind: "text",
        text: "14:22:10.531 [done] Process exited 0",
      },
    ],
    lineCount: 128,
    diff: null,
    cwd: null,
    approvalId: null,
    approvalSummary: null,
    pendingInput: null,
    resultMessageId: null,
    createdAt: "2026-12-09T06:00:00.000Z",
    startedAt: "2026-12-09T06:00:01.000Z",
    finishedAt: "2026-12-09T06:00:04.000Z",
    ...overrides,
  };
}

let originalAbortTimeout: typeof AbortSignal.timeout | undefined;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  originalAbortTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (() =>
    new AbortController().signal) as typeof AbortSignal.timeout;
  [
    boundedLookupMod,
    keptVisibleMod,
    scopeMod,
    localAgentCardMod,
    workerCardMod,
    sideChatDrawerMod,
  ] = await Promise.all([
    import("../src/hooks/use-bounded-lookup"),
    import("../src/lib/kept-visible"),
    import("../src/lib/chat/conversation-scope"),
    import("../src/components/chat/local-agent-card"),
    import("../src/components/chat/worker-card"),
    import("../src/components/channels/side-chat-drawer"),
  ]);
}, 20_000);

afterEach(async () => {
  globalThis.fetch = originalFetch;
  cleanup();
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (originalAbortTimeout) {
    AbortSignal.timeout = originalAbortTimeout;
  }
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("useBoundedLookup", () => {
  test("caps missing-item retries at 6, pauses while hidden via KeptVisibleContext, and resets on retry()", async () => {
    let refetchCount = 0;
    let latestResult: BoundedLookupResult<{ id: string }> | undefined;

    function Probe({
      id,
      items,
      isError = false,
    }: {
      id: string | undefined;
      items: Array<{ id: string }> | undefined;
      isError?: boolean;
    }) {
      const result = boundedLookupMod.useBoundedLookup({
        id,
        items,
        query: {
          isError,
          error: isError ? new Error("network down") : null,
          fetchStatus: "idle",
          refetch: () => {
            refetchCount += 1;
            return Promise.resolve();
          },
        },
        retryDelayMs: 5,
      });
      latestResult = result;
      return h(
        "div",
        { "data-testid": "probe" },
        `${result.status}:${result.attempts}`,
      );
    }

    // 1. Hidden via KeptVisibleContext(false): polling stays paused at 0 retries.
    const view = render(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: false },
        h(Probe, { id: "missing-1", items: [] }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(refetchCount).toBe(0);
    expect(latestResult?.status).toBe("loading");

    // 2. Visible: polls up to 6 times then stops in "not-found".
    view.rerender(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: true },
        h(Probe, { id: "missing-1", items: [] }),
      ),
    );
    await waitFor(() => {
      expect(latestResult?.status).toBe("not-found");
    });
    expect(refetchCount).toBe(6);
    expect(latestResult?.attempts).toBe(6);

    // Ensure no further polling happens after reaching the cap.
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(refetchCount).toBe(6);

    // 3. Clicking retry resets attempts to 0 and triggers a fresh refetch.
    const countBeforeRetry = refetchCount;
    act(() => {
      latestResult?.retry();
    });
    expect(refetchCount).toBe(countBeforeRetry + 1);
    await waitFor(() => {
      expect(latestResult?.status).toBe("not-found");
      expect(refetchCount).toBe(countBeforeRetry + 1 + 6);
    });

    // 4. Query error immediately enters "error" without polling.
    const countBeforeError = refetchCount;
    view.rerender(
      h(
        keptVisibleMod.KeptVisibleContext.Provider,
        { value: true },
        h(Probe, { id: "missing-2", items: undefined, isError: true }),
      ),
    );
    expect(latestResult?.status).toBe("error");
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(refetchCount).toBe(countBeforeError);
  });
});

describe("LocalAgentCard & WorkerCard bounded polling and recovery", () => {
  test("WorkerCard stops polling on query error, keeps recovery banner mounted with retrying feedback during retry, and recovers cleanly", async () => {
    const queryClient = makeQueryClient();
    let fetchCalls = 0;
    let resolveRetry: ((res: Response) => void) | undefined;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return Promise.reject(new Error("后台连接超时"));
      }
      return new Promise<Response>((resolve) => {
        resolveRetry = resolve;
      });
    }) as unknown as typeof fetch;

    const { getByTestId, getByLabelText } = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(scopeMod.ConversationScopeProvider, {
          threadId: "thread-1",
          agentId: "agent-1",
          children: h(workerCardMod.WorkerCard, {
            workerId: "w-1",
            pendingTitle: "代码静态检查",
          }),
        }),
      ),
    );

    await waitFor(() => {
      const card = getByTestId("worker-card");
      expect(card.getAttribute("data-status")).toBe("error");
      expect(card.getAttribute("data-surface")).toBe("inset");
      expect(card.getAttribute("role")).toBe("alert");
    });

    const retryBtn = getByLabelText("重试加载后台任务");
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(fetchCalls).toBe(2);
      const activeBtn = getByLabelText("重试加载后台任务");
      expect(getByTestId("worker-card").getAttribute("data-status")).toBe(
        "error",
      );
      expect(activeBtn.getAttribute("aria-busy")).toBe("true");
      expect(activeBtn.getAttribute("data-loading")).toBe("true");
      expect((activeBtn as HTMLButtonElement).disabled).toBe(true);
    });

    await act(async () => {
      resolveRetry?.(
        jsonResponse({
          workers: [
            {
              id: "w-1",
              title: "代码静态检查",
              parentThreadId: "thread-1",
              agentId: "agent-1",
              status: "done",
              step: "已完成",
              plan: [],
              summary: "全部通过",
              error: null,
              resultMessageId: null,
              createdAt: "2026-12-09T06:00:00.000Z",
              startedAt: "2026-12-09T06:00:01.000Z",
              finishedAt: "2026-12-09T06:00:03.000Z",
            },
          ],
        }),
      );
    });

    await waitFor(() => {
      const card = getByTestId("worker-card");
      expect(card.getAttribute("data-status")).toBe("done");
    });
    expect(fetchCalls).toBe(2);
  });

  test("LocalAgentCard stops polling after 6 missing retries, keeps not-found banner mounted with retrying feedback during retry, and recovers cleanly", async () => {
    const queryClient = makeQueryClient();
    let fetchCalls = 0;
    let deferEighthCall = false;
    let resolveManualRetry: ((res: Response) => void) | undefined;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      if (deferEighthCall) {
        return new Promise<Response>((resolve) => {
          resolveManualRetry = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ tasks: [] }));
    }) as unknown as typeof fetch;

    const { getByTestId, getByLabelText } = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(scopeMod.ConversationScopeProvider, {
          threadId: "thread-la",
          agentId: "agent-1",
          children: h(localAgentCardMod.LocalAgentCard, {
            taskId: "la-missing",
            pendingTitle: "代码检查",
          }),
        }),
      ),
    );

    await waitFor(
      () => {
        const card = getByTestId("local-agent-card");
        expect(card.getAttribute("data-status")).toBe("not-found");
        expect(card.getAttribute("data-surface")).toBe("inset");
        expect(card.getAttribute("role")).toBe("status");
      },
      { timeout: 6000 },
    );
    // Initial fetch + 6 bounded retries = 7 calls total.
    expect(fetchCalls).toBe(7);

    deferEighthCall = true;
    fireEvent.click(getByLabelText("重试加载子代理任务"));

    await waitFor(() => {
      expect(fetchCalls).toBe(8);
      const retryBtn = getByLabelText("重试加载子代理任务");
      expect(getByTestId("local-agent-card").getAttribute("data-status")).toBe(
        "not-found",
      );
      expect(retryBtn.getAttribute("aria-busy")).toBe("true");
      expect(retryBtn.getAttribute("data-loading")).toBe("true");
      expect((retryBtn as HTMLButtonElement).disabled).toBe(true);
    });

    await act(async () => {
      resolveManualRetry?.(
        jsonResponse({
          tasks: [makeLocalTask({ id: "la-missing" })],
        }),
      );
    });

    await waitFor(() => {
      const card = getByTestId("local-agent-card");
      expect(card.getAttribute("data-status")).toBe("done");
    });
  }, 10_000);

  test("LocalAgentCardBody shows loading state during full.isPending and retryable error banner above preserved task.lines on full.isError", async () => {
    const queryClient = makeQueryClient();
    const task = makeLocalTask({ id: "task-full-1", status: "done" });

    let fullLogCalls = 0;
    let resolveFirstFull: ((res: Response) => void) | undefined;

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/local-agents/threads/")) {
        return Promise.resolve(jsonResponse({ tasks: [task] }));
      }
      if (url.includes("/api/local-agents/tasks/task-full-1")) {
        fullLogCalls += 1;
        if (fullLogCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstFull = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            task: {
              ...task,
              task: "run tests",
              transcript: [
                ...task.lines,
                {
                  at: "2026-12-09T06:00:03.000Z",
                  kind: "text",
                  text: "FULL LOG LINE 128",
                },
              ],
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByTestId, getByLabelText, queryByTestId } = render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(scopeMod.ConversationScopeProvider, {
          threadId: "thread-full",
          agentId: "agent-1",
          children: h(localAgentCardMod.LocalAgentCard, {
            taskId: "task-full-1",
          }),
        }),
      ),
    );

    // Expand completed timeline card to reveal output controls.
    const timeline = await waitFor(() => getByTestId("local-agent-timeline"));
    const headerTrigger = timeline.querySelector("button");
    expect(headerTrigger).not.toBeNull();
    if (headerTrigger) fireEvent.click(headerTrigger);

    const toggle = await waitFor(() =>
      getByTestId("local-agent-full-log-toggle"),
    );
    expect(toggle.textContent).toContain("查看全部");

    // 1. Click to fetch full log -> loading feedback on toggle button.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.getAttribute("aria-busy")).toBe("true");
      expect(toggle.textContent).toContain("正在加载全部");
      expect(resolveFirstFull).toBeDefined();
    });

    // 2. Fail the full-log request -> inline error banner appears above preserved truncated lines.
    await act(async () => {
      resolveFirstFull?.(jsonResponse({ error: "日志服务超时" }, 500));
    });

    await waitFor(() => {
      const errBanner = getByTestId("local-agent-full-log-error");
      expect(errBanner.getAttribute("role")).toBe("alert");
      expect(errBanner.textContent).toContain(
        "完整日志加载失败，当前仍显示最近输出",
      );
    });
    const output = getByTestId("local-agent-output");
    expect(output.textContent).toContain("14:22:08.114 [build] Compiling...");

    // 3. Click retry -> succeeds, error banner disappears, full transcript renders.
    fireEvent.click(getByLabelText("重试加载完整日志"));
    await waitFor(() => {
      expect(queryByTestId("local-agent-full-log-error") === null).toBe(true);
      expect(getByTestId("local-agent-output").textContent).toContain(
        "FULL LOG LINE 128",
      );
    });
  });
});

describe("SideChatDrawer resilience & initial /side question handoff", () => {
  function renderDrawer(
    queryClient: QueryClient,
    props: Partial<
      Parameters<SideChatDrawerModule["SideChatDrawer"]>[0]
    > = {},
  ): ReturnType<typeof render> {
    const Wrapper = ({ children }: { children: ReactNode }) =>
      h(QueryClientProvider, { client: queryClient }, children);
    return render(
      h(
        Wrapper,
        null,
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-1",
          open: true,
          ...props,
        }),
      ),
    );
  }

  test("failed askMutation keeps activeThread.messages visible, preserves draft, allows retry/dismiss, and resets on thread switch or new question", async () => {
    const queryClient = makeQueryClient();
    const threadA = {
      id: "side-a",
      parentThreadId: "parent-1",
      anchorMessageId: null,
      agentId: "agent-1",
      title: "调度器锁机制",
      messageCount: 2,
      contextDigest: "digest-a",
      createdAt: "2026-12-09T06:00:00.000Z",
      updatedAt: "2026-12-09T06:00:00.000Z",
      messages: [
        { id: "m-1", role: "user" as const, content: "并发上限 4 会超时吗？" },
        {
          id: "m-2",
          role: "assistant" as const,
          content: "不会直接超时，建议保留并发 4。",
        },
      ],
    };
    const threadB = {
      ...threadA,
      id: "side-b",
      title: "错误重试退避",
      messages: [
        { id: "m-3", role: "user" as const, content: "退避怎么配置？" },
      ],
    };

    let askAttempts = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads?parentThreadId=")) {
        return Promise.resolve(jsonResponse({ threads: [threadA, threadB] }));
      }
      if (url.endsWith("/api/side-threads/side-a") && method === "GET") {
        return Promise.resolve(jsonResponse({ thread: threadA }));
      }
      if (url.endsWith("/api/side-threads/side-b") && method === "GET") {
        return Promise.resolve(jsonResponse({ thread: threadB }));
      }
      if (
        url.endsWith("/api/side-threads/side-a/messages") &&
        method === "POST"
      ) {
        askAttempts += 1;
        return Promise.resolve(
          jsonResponse({ error: "网络请求超时" }, 500),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByLabelText, getByTestId, getByText, queryByTestId, rerender } =
      renderDrawer(queryClient);

    // Wait for existing transcript to load.
    await waitFor(() => {
      expect(getByText("并发上限 4 会超时吗？")).not.toBeNull();
      expect(getByText("不会直接超时，建议保留并发 4。")).not.toBeNull();
    });

    // Type a follow-up question and submit -> mutation fails.
    // Focus + change + keyUp ensures React's ChangeEventPlugin fires even if an
    // earlier test file in the same process imported react-dom before HappyDOM
    // registration (when React's module-level isInputEventSupported is false).
    const textarea = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    fireEvent.change(textarea, {
      target: { value: "心跳间隔改成 5s 需要调整重试吗？" },
    });
    fireEvent.keyUp(textarea, { key: "？" });
    expect(textarea.value).toBe("心跳间隔改成 5s 需要调整重试吗？");
    const submitForm = () => {
      const form = textarea.closest("form");
      if (form) fireEvent.submit(form);
    };
    submitForm();

    await waitFor(() => {
      const banner = getByTestId("side-chat-mutation-error");
      expect(banner.getAttribute("role")).toBe("alert");
      expect(banner.textContent).toContain("服务暂时不可用，请稍后重试。");
    });

    // Existing transcript remains visible and draft is preserved!
    expect(getByText("并发上限 4 会超时吗？")).not.toBeNull();
    expect(textarea.value).toBe("心跳间隔改成 5s 需要调整重试吗？");

    // Clicking retry inside the banner retries the mutation with preserved draft.
    fireEvent.click(getByLabelText("重试发送侧边提问"));
    await waitFor(() => {
      expect(askAttempts).toBe(2);
    });

    // Switching thread chip resets the mutation error banner.
    fireEvent.click(getByText("错误重试退避"));
    await waitFor(() => {
      expect(queryByTestId("side-chat-mutation-error") === null).toBe(true);
      expect(getByText("退避怎么配置？")).not.toBeNull();
    });

    // Trigger failure again on thread A, then dismiss via close button.
    fireEvent.click(getByText("调度器锁机制"));
    await waitFor(() => {
      expect(getByText("并发上限 4 会超时吗？")).not.toBeNull();
    });
    submitForm();
    await waitFor(() => {
      expect(getByTestId("side-chat-mutation-error")).not.toBeNull();
    });
    fireEvent.click(getByLabelText("关闭错误提示"));
    await waitFor(() => {
      expect(queryByTestId("side-chat-mutation-error") === null).toBe(true);
    });

    // Trigger failure again, then click 新提问 -> resets mutation error.
    submitForm();
    await waitFor(() => {
      expect(getByTestId("side-chat-mutation-error")).not.toBeNull();
    });
    fireEvent.click(getByText("新提问"));
    await waitFor(() => {
      expect(queryByTestId("side-chat-mutation-error") === null).toBe(true);
    });

    // Trigger failure again, then close and reopen drawer -> resets mutation error.
    fireEvent.click(getByText("调度器锁机制"));
    await waitFor(() => {
      expect(getByText("并发上限 4 会超时吗？")).not.toBeNull();
    });
    submitForm();
    await waitFor(() => {
      expect(getByTestId("side-chat-mutation-error")).not.toBeNull();
    });
    rerender(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-1",
          open: false,
        }),
      ),
    );
    rerender(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-1",
          open: true,
        }),
      ),
    );
    await waitFor(() => {
      expect(queryByTestId("side-chat-mutation-error") === null).toBe(true);
    });
  });

  test("pendingInitialQuestion creates side thread inside drawer, preserves draft on failure, and retries in one click", async () => {
    const queryClient = makeQueryClient();
    let createCalls = 0;
    let consumedCount = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads?parentThreadId=")) {
        return Promise.resolve(jsonResponse({ threads: [] }));
      }
      if (url.endsWith("/api/side-threads") && method === "POST") {
        createCalls += 1;
        if (createCalls === 1) {
          return Promise.resolve(
            jsonResponse({ error: "创建侧边提问失败，网络请求超时" }, 500),
          );
        }
        return Promise.resolve(
          jsonResponse({
            thread: {
              id: "side-created-1",
              parentThreadId: "parent-1",
              anchorMessageId: null,
              agentId: "agent-1",
              title: "心跳间隔",
              messageCount: 2,
              contextDigest: "",
              createdAt: "2026-12-09T06:00:00.000Z",
              updatedAt: "2026-12-09T06:00:00.000Z",
              messages: [
                {
                  id: "m-new-1",
                  role: "user",
                  content: "心跳间隔 5s 合适吗？",
                },
                {
                  id: "m-new-2",
                  role: "assistant",
                  content: "5s 是合理的默认值。",
                },
              ],
            },
          }),
        );
      }
      if (url.endsWith("/api/side-threads/side-created-1") && method === "GET") {
        return Promise.resolve(
          jsonResponse({
            thread: {
              id: "side-created-1",
              parentThreadId: "parent-1",
              anchorMessageId: null,
              agentId: "agent-1",
              title: "心跳间隔",
              messageCount: 2,
              contextDigest: "",
              createdAt: "2026-12-09T06:00:00.000Z",
              updatedAt: "2026-12-09T06:00:00.000Z",
              messages: [
                {
                  id: "m-new-1",
                  role: "user",
                  content: "心跳间隔 5s 合适吗？",
                },
                {
                  id: "m-new-2",
                  role: "assistant",
                  content: "5s 是合理的默认值。",
                },
              ],
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByLabelText, getByTestId, getByText, queryByTestId } =
      renderDrawer(queryClient, {
        pendingInitialQuestion: { id: 1, text: "心跳间隔 5s 合适吗？" },
        onInitialQuestionConsumed: () => {
          consumedCount += 1;
        },
      });

    // 1. Initial creation fails -> error surfaced inside drawer, question preserved in composer.
    await waitFor(() => {
      const banner = getByTestId("side-chat-mutation-error");
      expect(banner.textContent).toContain("服务暂时不可用，请稍后重试。");
    });
    expect(consumedCount).toBe(1);
    const textarea = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("心跳间隔 5s 合适吗？");

    // 2. One-click retry succeeds -> clears draft, dismisses error, shows created thread messages.
    fireEvent.click(getByLabelText("重试发送侧边提问"));
    await waitFor(() => {
      expect(createCalls).toBe(2);
      expect(queryByTestId("side-chat-mutation-error") === null).toBe(true);
      expect(textarea.value).toBe("");
      expect(getByText("5s 是合理的默认值。")).not.toBeNull();
    });
  });

  test("createSideThread and askSideThread forward caller AbortSignal without serializing it in JSON body", async () => {
    const { createSideThread, askSideThread } = await import(
      "../src/lib/conversations/side-threads"
    );
    const seen: Array<{
      url: string;
      body: string | undefined;
      signal: AbortSignal | undefined;
    }> = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        body: typeof init?.body === "string" ? init.body : undefined,
        signal: init?.signal ?? undefined,
      });
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => reject(sig.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;

    const createController = new AbortController();
    const createPromise = createSideThread({
      parentThreadId: "parent-1",
      question: "测试取消创建",
      signal: createController.signal,
    });
    expect(seen.length).toBe(1);
    expect(seen[0]?.body).not.toContain("signal");
    expect(seen[0]?.signal?.aborted).toBe(false);
    createController.abort();
    expect(seen[0]?.signal?.aborted).toBe(true);
    await expect(createPromise).rejects.toThrow();

    const askController = new AbortController();
    const askPromise = askSideThread(
      {
        sideThreadId: "side-1",
        parentThreadId: "parent-1",
        text: "测试取消追问",
      },
      askController.signal,
    );
    expect(seen.length).toBe(2);
    expect(seen[1]?.body).toBe(JSON.stringify({ text: "测试取消追问" }));
    expect(seen[1]?.signal?.aborted).toBe(false);
    askController.abort();
    expect(seen[1]?.signal?.aborted).toBe(true);
    await expect(askPromise).rejects.toThrow();
  });

  test("shows optimistic prompt and waiting row, auto-scrolls transcript, and cancels cleanly without error banner", async () => {
    const queryClient = makeQueryClient();
    let capturedSignal: AbortSignal | undefined;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads?parentThreadId=")) {
        return Promise.resolve(jsonResponse({ threads: [] }));
      }
      if (url.endsWith("/api/side-threads") && method === "POST") {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          sig?.addEventListener(
            "abort",
            () => reject(sig.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByLabelText, getByTestId, queryByTestId, queryByText } =
      renderDrawer(queryClient);

    await waitFor(() => {
      expect(queryByText("在这里旁白提问")).not.toBeNull();
    });

    const transcript = getByTestId("side-chat-transcript");
    Object.defineProperty(transcript, "scrollHeight", {
      configurable: true,
      value: 480,
    });

    const textarea = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    fireEvent.change(textarea, {
      target: { value: "帮我解释下这个锁机制？" },
    });
    fireEvent.keyUp(textarea, { key: "？" });
    const form = textarea.closest("form");
    if (form) fireEvent.submit(form);

    // Immediately hides empty state, shows optimistic user bubble + waiting assistant row, scrolls down, and shows cancel button.
    await waitFor(() => {
      expect(queryByText("在这里旁白提问")).toBeNull();
      expect(getByTestId("side-chat-pending-user").textContent).toContain(
        "帮我解释下这个锁机制？",
      );
      expect(getByTestId("side-chat-pending-assistant").textContent).toContain(
        "正在思考中…",
      );
      expect(getByTestId("side-chat-cancel-btn")).not.toBeNull();
    });
    expect(transcript.scrollTop).toBe(480);
    expect(textarea.disabled).toBe(true);
    expect(capturedSignal?.aborted).toBe(false);

    // Clicking cancel aborts fetch, restores draft text, clears pending row, and shows no error banner.
    fireEvent.click(getByTestId("side-chat-cancel-btn"));

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
      expect(queryByTestId("side-chat-pending-user")).toBeNull();
      expect(queryByTestId("side-chat-pending-assistant")).toBeNull();
      expect(queryByTestId("side-chat-cancel-btn")).toBeNull();
      expect(queryByTestId("side-chat-mutation-error")).toBeNull();
      expect(textarea.disabled).toBe(false);
      expect(textarea.value).toBe("帮我解释下这个锁机制？");
    });
  });

  test("aborts in-flight request cleanly when drawer closes or parentThreadId changes", async () => {
    const queryClient = makeQueryClient();
    const signals: Array<AbortSignal | undefined> = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads?parentThreadId=")) {
        return Promise.resolve(jsonResponse({ threads: [] }));
      }
      if (url.endsWith("/api/side-threads") && method === "POST") {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          sig?.addEventListener(
            "abort",
            () => reject(sig.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByLabelText, getByTestId, queryByTestId, rerender } =
      renderDrawer(queryClient);

    const textarea = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "关闭前的问题" } });
    fireEvent.keyUp(textarea, { key: "题" });
    const form = textarea.closest("form");
    if (form) fireEvent.submit(form);

    await waitFor(() => {
      expect(getByTestId("side-chat-pending-user")).not.toBeNull();
      expect(signals.length).toBe(1);
    });
    expect(signals[0]?.aborted).toBe(false);

    // 1. Closing the drawer aborts the in-flight request.
    rerender(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-1",
          open: false,
        }),
      ),
    );
    await waitFor(() => {
      expect(signals[0]?.aborted).toBe(true);
    });

    // 2. Reopen, start a new request, then switch parentThreadId -> aborts cleanly with no error banner.
    rerender(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-1",
          open: true,
        }),
      ),
    );
    const textareaAfterReopen = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    fireEvent.focus(textareaAfterReopen);
    fireEvent.change(textareaAfterReopen, { target: { value: "切换频道前的问题" } });
    fireEvent.keyUp(textareaAfterReopen, { key: "题" });
    const formAfterReopen = textareaAfterReopen.closest("form");
    if (formAfterReopen) fireEvent.submit(formAfterReopen);

    await waitFor(() => {
      expect(signals.length).toBe(2);
      expect(signals[1]?.aborted).toBe(false);
    });

    rerender(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(sideChatDrawerMod.SideChatDrawer, {
          parentThreadId: "parent-2",
          open: true,
        }),
      ),
    );
    await waitFor(() => {
      expect(signals[1]?.aborted).toBe(true);
      expect(queryByTestId("side-chat-pending-user")).toBeNull();
      expect(queryByTestId("side-chat-mutation-error")).toBeNull();
    });
  });

  test("formats network failures, HTTP 5xx, and TimeoutError via formatUserError inside InlineRecoveryBanner", async () => {
    const queryClient = makeQueryClient();
    let mode: "network" | "timeout" | "http500" = "network";

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads?parentThreadId=")) {
        return Promise.resolve(jsonResponse({ threads: [] }));
      }
      if (url.endsWith("/api/side-threads") && method === "POST") {
        if (mode === "network") {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (mode === "timeout") {
          return Promise.reject(
            new DOMException("The operation timed out.", "TimeoutError"),
          );
        }
        return Promise.resolve(
          jsonResponse(
            { error: 'PostgresError: relation "side_threads" does not exist' },
            500,
          ),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const { getByLabelText, getByTestId } = renderDrawer(queryClient);

    const textarea = getByLabelText(
      "旁白侧边问（仅保存在 /side，回车发送）",
    ) as HTMLTextAreaElement;
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "测试错误提示" } });
    fireEvent.keyUp(textarea, { key: "示" });
    const form = textarea.closest("form");
    if (form) fireEvent.submit(form);

    await waitFor(() => {
      const banner = getByTestId("side-chat-mutation-error");
      expect(banner.textContent).toContain("无法连接到服务，请检查网络后重试。");
      expect(banner.textContent).not.toContain("Failed to fetch");
    });

    // Retry with TimeoutError
    mode = "timeout";
    fireEvent.click(getByLabelText("重试发送侧边提问"));
    await waitFor(() => {
      const banner = getByTestId("side-chat-mutation-error");
      expect(banner.textContent).toContain("请求超时，请检查网络后重试。");
      expect(banner.textContent).not.toContain("TimeoutError");
    });

    // Retry with HTTP 500 technical error
    mode = "http500";
    fireEvent.click(getByLabelText("重试发送侧边提问"));
    await waitFor(() => {
      const banner = getByTestId("side-chat-mutation-error");
      expect(banner.textContent).toContain("服务暂时不可用，请稍后重试。");
      expect(banner.textContent).not.toContain("PostgresError");
    });
  });
});
