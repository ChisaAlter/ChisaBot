import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { ContextMeter } from "@/components/agents/context-meter";
import { threadContextKeys } from "@/lib/conversations/thread-context";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register({ url: "https://chisabot.test/" }));

const originalFetch = global.fetch;
let contextPayload: unknown = { context: null };
let modelPayload: {
  agentId: string;
  model: string;
  overrideModel: string | null;
  defaultModel: string;
  canManage: boolean;
  available: boolean;
} = {
  agentId: "bot-1",
  model: "vendor/small-32k",
  overrideModel: null,
  defaultModel: "vendor/small-32k",
  canManage: true,
  available: true,
};

function createClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });
}

beforeEach(() => {
  contextPayload = { context: null };
  modelPayload = {
    agentId: "bot-1",
    model: "vendor/small-32k",
    overrideModel: null,
    defaultModel: "vendor/small-32k",
    canManage: true,
    available: true,
  };
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/models")) {
      return new Response(
        JSON.stringify({
          fetchedAt: 1,
          models: [
            {
              id: "vendor/small-32k",
              label: "Small 32K",
              provider: "vendor",
              contextWindow: 32768,
            },
            {
              id: "vendor/large-1m",
              label: "Large 1M",
              provider: "vendor",
              contextWindow: 1048576,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/api/agents/bot-1/model")) {
      return new Response(JSON.stringify(modelPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/conversations/threads/")) {
      return new Response(JSON.stringify(contextPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

test("never shows 0% at turn 1 start, keeps retained tokens across refetches, and shows <1% instead of 0% on large-window switch", async () => {
  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ContextMeter agentId="bot-1" running={true} threadId="thread-1" />
    </QueryClientProvider>,
  );

  await act(async () => {
    await settleReactWork();
  });

  // 首轮尚无任何用量读数前，不闪出 0%。
  await waitFor(() =>
    expect(
      view.container.querySelector(".context-meter.is-loading"),
    ).toBeTruthy(),
  );
  expect(view.queryByTestId("context-meter-text")).toBeNull();

  // 第 1 轮完成获得实测用量（1024 / 32768 = 3%）。
  contextPayload = {
    context: {
      tokens: 1024,
      inputTokens: 900,
      outputTokens: 124,
      model: "vendor/small-32k",
      source: "measured",
    },
  };
  await act(async () => {
    await client.invalidateQueries({
      queryKey: threadContextKeys.thread("bot-1", "thread-1"),
    });
  });
  await waitFor(() =>
    expect(view.getByTestId("context-meter-text").textContent).toBe("3%"),
  );

  // 切换到 1M 大窗口模型（1024 / 1048576 ≈ 0.1%），显示 <1% 而非 0%。
  modelPayload = {
    ...modelPayload,
    model: "vendor/large-1m",
    overrideModel: "vendor/large-1m",
  };
  await act(async () => {
    await client.invalidateQueries({
      queryKey: modelSelectionKeys.agent("bot-1"),
    });
    await client.invalidateQueries({
      queryKey: modelSelectionKeys.catalog,
    });
  });
  await waitFor(() =>
    expect(view.getByTestId("context-meter-text").textContent).toBe("<1%"),
  );

  // 第 2 轮重取时即便后端短暂返回 null，仍保留同线程上一次有效读数不掉回 0%。
  contextPayload = { context: null };
  view.rerender(
    <QueryClientProvider client={client}>
      <ContextMeter agentId="bot-1" running={true} threadId="thread-1" />
    </QueryClientProvider>,
  );
  await act(async () => {
    await client.invalidateQueries({
      queryKey: threadContextKeys.thread("bot-1", "thread-1"),
    });
  });
  await waitFor(() =>
    expect(view.getByTestId("context-meter-text").textContent).toBe("<1%"),
  );

  // 切换到新线程且无读数时清空旧线程保留值，不串线程。
  view.rerender(
    <QueryClientProvider client={client}>
      <ContextMeter agentId="bot-1" running={false} threadId="thread-2" />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(view.queryByTestId("context-meter-text")).toBeNull(),
  );
});
