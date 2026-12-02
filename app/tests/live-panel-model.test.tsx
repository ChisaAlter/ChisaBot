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
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LivePanelList } from "@/components/panels/live-panels";
import type { LivePanel } from "@/components/panels/live-panels-query";
import type {
  AgentModelState,
  ModelCatalog,
} from "../../shared/model-selection";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register({ url: "https://chisabot.test/" }));
afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];

const VALID_SPEC = JSON.stringify({
  root: "root",
  elements: {
    root: { type: "Stack", props: {}, children: ["m1"] },
    m1: { type: "Metric", props: { label: "BTC", value: "$82,000" } },
  },
});

let panels: LivePanel[];
let catalog: ModelCatalog;
let agentModel: AgentModelState;
let patchCalls: { url: string; body: Record<string, unknown> }[];

function makePanel(extra: Partial<LivePanel> = {}): LivePanel {
  return {
    id: "lp_btc",
    botId: "bot-a",
    title: "比特币行情",
    status: "ready",
    spec: VALID_SPEC,
    sources: [{ name: "CoinGecko", url: "https://api.coingecko.com" }],
    instruction: "查比特币价格",
    refreshMinutes: 60,
    refreshAt: null,
    refreshTimeZone: null,
    model: null,
    refreshModel: null,
    modelNotice: null,
    dataSources: [],
    error: null,
    refreshedAt: "2026-12-01T00:00:00.000Z",
    nextRefreshAt: null,
    refreshing: false,
    canUndoEdit: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

function makeCatalog(): ModelCatalog {
  return {
    fetchedAt: Date.now(),
    source: "magpie",
    providers: [
      { id: "openai", name: "OpenAI", enabled: true, ready: true },
      { id: "anthropic", name: "Anthropic", enabled: true, ready: true },
      { id: "deepseek", name: "DeepSeek", enabled: true, ready: false },
    ],
    models: [
      {
        id: "openai/gpt-4o-mini",
        label: "GPT-4o mini",
        provider: "openai",
        providerName: "OpenAI",
      },
      {
        id: "openai/gpt-4.1-nano",
        label: "GPT-4.1 nano",
        provider: "openai",
        providerName: "OpenAI",
      },
      {
        id: "openai/gpt-4.1",
        label: "GPT-4.1",
        provider: "openai",
        providerName: "OpenAI",
      },
      {
        id: "openai/o4-mini",
        label: "o4-mini",
        provider: "openai",
        providerName: "OpenAI",
      },
      {
        id: "anthropic/claude-haiku-4",
        label: "Claude Haiku 4",
        provider: "anthropic",
        providerName: "Anthropic",
      },
      {
        id: "anthropic/claude-sonnet-4",
        label: "Claude Sonnet 4",
        provider: "anthropic",
        providerName: "Anthropic",
      },
      {
        id: "anthropic/claude-opus-4",
        label: "Claude Opus 4",
        provider: "anthropic",
        providerName: "Anthropic",
      },
      {
        id: "deepseek/deepseek-chat",
        label: "DeepSeek Chat",
        provider: "deepseek",
        providerName: "DeepSeek",
      },
      {
        id: "deepseek/deepseek-reasoner",
        label: "DeepSeek Reasoner",
        provider: "deepseek",
        providerName: "DeepSeek",
      },
      {
        id: "deepseek/deepseek-v3",
        label: "DeepSeek V3",
        provider: "deepseek",
        providerName: "DeepSeek",
      },
    ],
  };
}

beforeEach(() => {
  panels = [makePanel()];
  catalog = makeCatalog();
  agentModel = {
    agentId: "bot-a",
    model: "openai/gpt-4.1",
    overrideModel: null,
    defaultModel: "openai/gpt-4.1",
    available: true,
    canManage: true,
  };
  patchCalls = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith("/api/models")) {
        return Response.json(catalog);
      }
      if (path.startsWith("/api/agents/bot-a/model")) {
        return Response.json(agentModel);
      }
      if (path.startsWith("/api/live-panels?botId=")) {
        return Response.json({ items: panels });
      }
      const patchMatch = /^\/api\/live-panels\/([^/]+)$/.exec(path);
      if (patchMatch && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<
          string,
          unknown
        >;
        patchCalls.push({ url: path, body });
        const target = panels.find((p) => p.id === patchMatch[1]);
        if (!target)
          return Response.json({ error: "没有这个面板" }, { status: 404 });
        if ("model" in body) {
          const next = (body.model as string | null) ?? null;
          target.model = next;
          target.refreshModel = next;
          target.modelNotice = null;
        }
        return Response.json({ panel: target });
      }
      throw new Error(`Unexpected request: ${path}`);
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const queryClient of clients.splice(0)) queryClient.clear();
});

function renderList() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(queryClient);
  return render(
    <QueryClientProvider client={queryClient}>
      <LivePanelList active botId="bot-a" drawer width={320} />
    </QueryClientProvider>,
  );
}

test("⋯ 菜单渲染完整模型目录（移除 6 条截断）、按提供方分组含健康灯，并支持切换持久化", async () => {
  const view = renderList();
  await view.findByText("比特币行情");

  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(
    view.getByRole("button", { name: "「比特币行情」的更多操作" }),
  );

  const modelGroup = await view.findByTestId("panel-model-group");
  await waitFor(() => {
    expect(within(modelGroup).getByText("共 10 个")).toBeTruthy();
  });

  // 全部 10 个模型与「跟随默认模型」均呈现（无 6 条硬截断）
  expect(within(modelGroup).getByText("跟随默认模型")).toBeTruthy();
  for (const entry of catalog.models) {
    expect(within(modelGroup).getByText(entry.label)).toBeTruthy();
  }
  // 按提供方分组并渲染提供方健康状态灯
  expect(within(modelGroup).getByText("OpenAI")).toBeTruthy();
  expect(within(modelGroup).getByText("Anthropic")).toBeTruthy();
  expect(within(modelGroup).getByText("DeepSeek")).toBeTruthy();
  expect(
    within(modelGroup).getAllByLabelText("提供方就绪").length,
  ).toBeGreaterThanOrEqual(2);
  expect(within(modelGroup).getByLabelText("提供方未就绪")).toBeTruthy();

  // 使用搜索筛选出第 10 个模型并选中持久化
  const searchInput = within(modelGroup).getByLabelText("筛选刷新模型");
  await user.type(searchInput, "DeepSeek V3");
  expect(within(modelGroup).queryByText("GPT-4o mini")).toBeNull();
  const targetItem = within(modelGroup).getByRole("menuitemradio", {
    name: /DeepSeek V3/,
  });
  await user.click(targetItem);

  await waitFor(() => {
    expect(patchCalls).toEqual([
      {
        url: "/api/live-panels/lp_btc",
        body: { model: "deepseek/deepseek-v3" },
      },
    ]);
  });
  await waitFor(() => {
    expect(view.getByTestId("panel-model-badge").textContent).toContain(
      "DeepSeek V3",
    );
  });
});

test("已保存但不在目录中的模型在头部与菜单均标「已失效」，可切回跟随默认模型", async () => {
  panels = [
    makePanel({
      model: "legacy/sunset-model",
      refreshModel: "legacy/sunset-model",
    }),
  ];
  const view = renderList();
  const badge = await view.findByTestId("panel-model-badge");
  await waitFor(() => {
    expect(badge.getAttribute("data-missing")).toBe("true");
    expect(badge.textContent).toContain("已失效");
  });

  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(
    view.getByRole("button", { name: "「比特币行情」的更多操作" }),
  );
  const modelGroup = await view.findByTestId("panel-model-group");
  await waitFor(() => {
    expect(within(modelGroup).getByText("已不在模型列表中")).toBeTruthy();
  });

  await user.click(
    within(modelGroup).getByRole("menuitemradio", { name: "跟随默认模型" }),
  );
  await waitFor(() => {
    expect(patchCalls).toEqual([
      { url: "/api/live-panels/lp_btc", body: { model: null } },
    ]);
  });
  await waitFor(() => {
    expect(view.queryByTestId("panel-model-badge")).toBeNull();
  });
});

test("modelNotice 渲染温和 role=note 提示条且不触发卡片 stale（可能已过期）", async () => {
  panels = [
    makePanel({
      model: "legacy/sunset-model",
      refreshModel: "legacy/sunset-model",
      modelNotice:
        "指定模型「legacy/sunset-model」已不在模型列表中，本次已改用默认模型刷新。",
      error: null,
    }),
  ];
  const view = renderList();
  const notice = await view.findByTestId("panel-model-notice");
  expect(notice.getAttribute("role")).toBe("note");
  expect(notice.getAttribute("data-surface")).toBe("inset");
  expect(notice.textContent).toContain("legacy/sunset-model");
  expect(notice.textContent).toContain("默认模型");

  const card = notice.closest("article");
  expect(card?.getAttribute("data-stale")).toBeNull();
  expect(view.queryByText("可能已过期")).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
});

test("外部机器人的面板在 ⋯ 菜单中提示不支持单独指定模型", async () => {
  agentModel = {
    ...agentModel,
    available: false,
    canManage: false,
  };
  const view = renderList();
  await view.findByText("比特币行情");

  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(
    view.getByRole("button", { name: "「比特币行情」的更多操作" }),
  );
  const modelGroup = await view.findByTestId("panel-model-group");
  await waitFor(() => {
    expect(
      within(modelGroup).getByText("外部机器人不支持单独指定面板模型。"),
    ).toBeTruthy();
  });
});
