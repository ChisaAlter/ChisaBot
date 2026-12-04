import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  test,
} from "bun:test";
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
} from "@testing-library/react";
import type { ComponentType } from "react";
import { ImageDefaultCard } from "@/components/settings/media-models";
import { SpeechSettingsSection } from "@/components/settings/speech-settings";
import { WebSearchSettingsSection } from "@/components/settings/web-search-settings";
import { IMAGE_PROVIDER_PRESETS } from "../../shared/chat-files";
import { Route as MagpieConsoleRoute } from "@/routes/_authed/admin/magpie/console";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];

beforeAll(() => GlobalRegistrator.register());
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
  await settleReactWork();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function createClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  return client;
}

test("关闭默认生图模型开关时即使未填字段也可回填预设正常保存", async () => {
  const writes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) === "/api/media-models/default/image" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json({
          image: {
            enabled: false,
            provider: "minimax",
            baseUrl: body.baseUrl,
            model: body.model,
            editModel: "",
            keySource: "none",
            keyHint: "",
            ready: false,
            updatedAt: "2026-12-04T09:00:00Z",
          },
        });
      }
      if (String(input) === "/api/media-models/default") {
        return Response.json({
          image: {
            enabled: false,
            provider: "minimax",
            baseUrl: IMAGE_PROVIDER_PRESETS.minimax.baseUrl,
            model: IMAGE_PROVIDER_PRESETS.minimax.model,
            editModel: "",
            keySource: "none",
            keyHint: "",
            ready: false,
            updatedAt: "2026-12-04T09:00:00Z",
          },
          vision: {
            mode: "follow",
            baseUrl: "",
            model: "",
            keySource: "none",
            keyHint: "",
            ready: false,
            updatedAt: null,
          },
        });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ImageDefaultCard
        current={{
          enabled: true,
          provider: "minimax",
          baseUrl: "",
          model: "",
          editModel: "",
          keySource: "none",
          keyHint: "",
          ready: false,
          updatedAt: null,
        }}
      />
    </QueryClientProvider>,
  );

  const sw = view.getByRole("switch", { name: "允许机器人生成图片" });
  expect(sw.getAttribute("aria-disabled")).not.toBe("true");
  expect(sw.hasAttribute("data-disabled")).toBe(false);
  fireEvent.click(sw);

  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toEqual({
    enabled: false,
    provider: "minimax",
    baseUrl: IMAGE_PROVIDER_PRESETS.minimax.baseUrl,
    model: IMAGE_PROVIDER_PRESETS.minimax.model,
    editModel: "",
  });
});

test("语音服务保存更新 updatedAt 后不会卸载重挂载（保留语音设置卡片节点）", async () => {
  let updatedAt = "2026-12-04T08:00:00Z";
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (path === "/api/speech/settings" && method === "GET") {
        return Response.json({
          asr: { enabled: false, baseUrl: "https://asr.example.test/v1", model: "whisper-1" },
          tts: {
            enabled: false,
            provider: "openai",
            baseUrl: "https://tts.example.test/v1",
            model: "tts-1",
            voice: "alloy",
            speed: 1,
          },
          asrKeySource: "none",
          asrKeyHint: "",
          ttsKeySource: "none",
          ttsKeyHint: "",
          updatedAt,
        });
      }
      if (path === "/api/speech/settings" && method === "PUT") {
        updatedAt = "2026-12-04T09:05:00Z";
        return Response.json({
          asr: { enabled: true, baseUrl: "https://asr.example.test/v1", model: "whisper-1" },
          tts: {
            enabled: false,
            provider: "openai",
            baseUrl: "https://tts.example.test/v1",
            model: "tts-1",
            voice: "alloy",
            speed: 1,
          },
          asrKeySource: "none",
          asrKeyHint: "",
          ttsKeySource: "none",
          ttsKeyHint: "",
          updatedAt,
        });
      }
      if (path === "/api/deployment/capabilities") {
        return Response.json({ capabilities: {} });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <SpeechSettingsSection />
    </QueryClientProvider>,
  );

  const cardBefore = await view.findByTestId("speech-settings-card");
  fireEvent.click(view.getByTestId("speech-asr-open"));
  await view.findByTestId("speech-asr-dialog");
  fireEvent.click(view.getByRole("switch", { name: "启用语音识别（ASR）" }));
  fireEvent.click(view.getByTestId("speech-asr-save"));

  await waitFor(() =>
    expect(view.queryByTestId("speech-asr-dialog") === null).toBe(true),
  );
  const cardAfter = view.getByTestId("speech-settings-card");
  expect(cardAfter).toBe(cardBefore);
});

test("联网搜索供应商弹窗测试直指当前供应商而非默认供应商", async () => {
  const testRequests: Record<string, unknown>[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (path === "/api/web-search/settings" && method === "GET") {
        return Response.json({
          defaultProvider: "tavily",
          fallbackToBuiltin: true,
          timeoutMs: 12_000,
          maxResults: 6,
          providers: {
            tavily: { baseUrl: "https://api.tavily.com/search", keySource: "saved", keyHint: "1111" },
            brave: { baseUrl: "https://api.search.brave.com/res/v1/web/search", keySource: "none", keyHint: "" },
            serper: { baseUrl: "https://google.serper.dev/search", keySource: "none", keyHint: "" },
            bocha: { baseUrl: "https://api.bochaai.com/v1/web-search", keySource: "none", keyHint: "" },
            exa: { baseUrl: "https://api.exa.ai/search", keySource: "none", keyHint: "" },
            custom: { baseUrl: "", keySource: "none", keyHint: "" },
          },
          modelOverrides: [],
          updatedAt: null,
        });
      }
      if (path === "/api/models") {
        return Response.json({ models: [], fetchedAt: 0 });
      }
      if (path === "/api/web-search/test" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        testRequests.push(body);
        return Response.json({
          ok: true,
          provider: body.provider,
          latencyMs: 42,
          hits: [],
          message: "博查连通测试正常",
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <WebSearchSettingsSection />
    </QueryClientProvider>,
  );

  fireEvent.click(await view.findByTestId("web-search-provider-row-bocha"));
  await view.findByTestId("web-search-provider-dialog-bocha");
  fireEvent.click(view.getByTestId("web-search-provider-test-bocha"));

  await waitFor(() => expect(testRequests).toHaveLength(1));
  expect(testRequests[0]).toMatchObject({
    provider: "bocha",
    baseUrl: "https://api.bochaai.com/v1/web-search",
  });
  await view.findByText(/博查连通测试正常/);
});

test("Magpie 控制台在概览加载期间不提前挂载 iframe", async () => {
  let resolveOverview!: (res: Response) => void;
  globalThis.fetch = Object.assign(
    async () =>
      new Promise<Response>((resolve) => {
        resolveOverview = resolve;
      }),
    { preconnect: originalFetch.preconnect },
  );

  const Console = MagpieConsoleRoute.options.component as ComponentType;
  const client = createClient();
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: () => <Console /> }),
  });

  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await waitFor(() =>
    expect(view.container.querySelector("iframe") === null).toBe(true),
  );
  await act(async () => {
    resolveOverview(
      Response.json({
        configured: true,
        reachable: true,
        managementAvailable: false,
        providers: [],
        catalog: { source: "none" },
      }),
    );
  });
  await view.findByText("Magpie 管理未配置");
  expect(view.container.querySelector("iframe")).toBeNull();
});
