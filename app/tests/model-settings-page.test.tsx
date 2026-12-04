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
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { resetClockForTests } from "@/lib/use-now";
import { Route as ModelsRoute } from "@/routes/_authed/admin/models";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register());
afterEach(async () => {
  await act(async () => cleanup());
  resetClockForTests();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
let stored: ModelSettingsCurrent;
let writes: { path: string; body: Record<string, unknown> }[];
let connectionOK: boolean;
let loadError: boolean;
let saveError: boolean;

beforeEach(() => {
  stored = {
    provider: "openai",
    model: "original-model",
    baseUrl: "https://models.example.test/v1",
    useApiKey: true,
    hasApiKey: true,
    source: "environment",
  };
  writes = [];
  connectionOK = true;
  loadError = false;
  saveError = false;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (path === "/api/admin/model-settings" && method === "GET") {
        return loadError
          ? Response.json({ error: "当前无法读取模型设置。" }, { status: 500 })
          : Response.json({ config: stored });
      }
      if (path === "/api/admin/model-fallbacks" && method === "GET") {
        return Response.json({ models: [] });
      }
      if (path === "/api/admin/history-summary-model" && method === "GET") {
        return Response.json({ model: null });
      }
      if (path === "/api/models") {
        return Response.json({ models: [], fetchedAt: 0 });
      }
      if (path === "/api/media-models/default" && method === "GET") {
        return Response.json({
          image: {
            enabled: false,
            provider: "minimax",
            baseUrl: "",
            model: "",
            editModel: "",
            keySource: "none",
            keyHint: "",
            ready: false,
            updatedAt: null,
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
      if (path === "/api/speech/settings" && method === "GET") {
        return Response.json({
          asr: { enabled: false, baseUrl: "", model: "" },
          tts: {
            enabled: false,
            provider: "openai",
            baseUrl: "",
            model: "",
            voice: "alloy",
            speed: 1,
          },
          asrKeySource: "none",
          asrKeyHint: "",
          ttsKeySource: "none",
          ttsKeyHint: "",
          updatedAt: null,
        });
      }
      if (path.startsWith("/api/speech/voices") && method === "GET") {
        return Response.json({ voices: [] });
      }
      if (path === "/api/admin/context-policies" && method === "GET") {
        return Response.json({ policies: [] });
      }
      if (path === "/api/web-search/settings" && method === "GET") {
        return Response.json({
          defaultProvider: "builtin",
          fallbackToBuiltin: true,
          timeoutMs: 12_000,
          maxResults: 6,
          providers: {
            tavily: {
              baseUrl: "https://api.tavily.com/search",
              keySource: "none",
              keyHint: "",
            },
            brave: {
              baseUrl: "https://api.search.brave.com/res/v1/web/search",
              keySource: "none",
              keyHint: "",
            },
            serper: {
              baseUrl: "https://google.serper.dev/search",
              keySource: "none",
              keyHint: "",
            },
            bocha: {
              baseUrl: "https://api.bochaai.com/v1/web-search",
              keySource: "none",
              keyHint: "",
            },
            exa: {
              baseUrl: "https://api.exa.ai/search",
              keySource: "none",
              keyHint: "",
            },
            custom: { baseUrl: "", keySource: "none", keyHint: "" },
          },
          modelOverrides: [],
          updatedAt: null,
        });
      }
      if (path.startsWith("/api/media-pool") && method === "GET") {
        return Response.json({ entries: [] });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      writes.push({ path, body });
      if (path === "/api/admin/model-settings/test") {
        return Response.json({
          ok: connectionOK,
          message: connectionOK ? "模型连接成功。" : "模型接口拒绝了请求。",
          latencyMs: 125,
        });
      }
      if (path === "/api/admin/model-settings" && init?.method === "PUT") {
        if (saveError)
          return Response.json(
            { error: "模型设置保存失败，请重试。" },
            { status: 500 },
          );
        const incomingPool = Array.isArray(body.pooledKeys)
          ? (body.pooledKeys as Array<{
              id?: string;
              label: string;
              apiKey?: string;
              remove?: boolean;
            }>)
          : undefined;
        const nextPool = incomingPool
          ? incomingPool
              .filter((item) => !item.remove)
              .map((item, idx) => {
                const prev = stored.pooledKeys?.find((p) => p.id === item.id);
                return {
                  id: item.id ?? `pk-new-${idx + 1}`,
                  label: item.label,
                  hasApiKey: prev?.hasApiKey ?? Boolean(item.apiKey),
                  healthy: prev?.healthy ?? true,
                  cooldownUntil: prev?.cooldownUntil ?? null,
                  lastStatus: prev?.lastStatus,
                };
              })
          : undefined;
        stored = {
          provider: body.provider as ModelSettingsCurrent["provider"],
          model: String(body.model),
          baseUrl: String(body.baseUrl),
          useApiKey: Boolean(body.useApiKey),
          hasApiKey: Boolean(body.useApiKey),
          source: "saved",
          ...(nextPool?.length ? { pooledKeys: nextPool } : {}),
        };
        return Response.json({ config: stored });
      }
      throw new Error(`Unexpected model settings request: ${path}`);
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function draw() {
  const Models = ModelsRoute.options.component as ComponentType;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: () => <Models /> }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function openChatDialog(view: ReturnType<typeof draw>) {
  fireEvent.click(await view.findByTestId("chat-model-edit"));
  await view.findByLabelText("模型名称");
}

async function openPoolDialog(view: ReturnType<typeof draw>) {
  fireEvent.click(await view.findByTestId("pooled-keys-row"));
  await view.findByTestId("pooled-keys-dialog");
}

async function fill(
  view: ReturnType<typeof draw>,
  label: string,
  value: string,
) {
  const field = await view.findByLabelText(label);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.clear(field);
  await user.type(field, value);
}

const SAVE_BUTTON_NAME = /^(保存设置|保存中…|已保存|保存失败)$/;

async function clickSave(view: ReturnType<typeof draw>) {
  const button = view.getByRole("button", { name: SAVE_BUTTON_NAME });
  await waitFor(() =>
    expect((button as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(button);
}

test("saving a new model preserves the key by omitting a blank password field", async () => {
  const view = draw();
  await openChatDialog(view);
  expect((view.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  expect((view.getByLabelText("API Key") as HTMLInputElement).type).toBe(
    "password",
  );
  await fill(view, "模型名称", "next-model");
  await clickSave(view);
  await view.findByText(/已保存，下一轮对话将使用/);
  await waitFor(() =>
    expect(view.queryByTestId("chat-model-dialog") === null).toBe(true),
  );
  expect(view.getByTestId("chat-model-row").textContent).toContain(
    "next-model",
  );
  expect(writes).toEqual([
    {
      path: "/api/admin/model-settings",
      body: {
        provider: "openai",
        model: "next-model",
        baseUrl: "https://models.example.test/v1",
        useApiKey: true,
      },
    },
  ]);
});

test("testing uses the unsaved form and editing clears its stale result", async () => {
  const view = draw();
  await openChatDialog(view);
  await fill(view, "模型名称", "draft-model");
  fireEvent.click(view.getByRole("button", { name: "测试连接" }));
  await view.findByText(/模型连接成功/);
  expect(writes[0]).toMatchObject({
    path: "/api/admin/model-settings/test",
    body: { model: "draft-model" },
  });
  expect(stored.model).toBe("original-model");
  await fill(view, "模型名称", "different-model");
  expect(view.queryByText(/模型连接成功/)).toBeNull();
});

test("switching interfaces requires a fresh key and clears it after a successful save", async () => {
  const view = draw();
  await openChatDialog(view);
  await fill(view, "接口地址（Base URL）", "https://other.example.test/v1");
  await clickSave(view);
  await view.findByText(/请为此接口填写 API Key/);
  expect(writes).toHaveLength(0);
  await fill(view, "API Key", "new-key");
  await clickSave(view);
  await view.findByText(/已保存，下一轮对话将使用/);
  expect(writes[0]?.body.apiKey).toBe("new-key");
  await openChatDialog(view);
  expect((view.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  expect(view.container.textContent).not.toContain("new-key");
});

test("an administrator can explicitly use a local model with no API key", async () => {
  const view = draw();
  await openChatDialog(view);
  await fill(view, "接口地址（Base URL）", "http://localhost:11434/v1");
  fireEvent.click(view.getByRole("switch", { name: "此接口需要 API Key" }));
  await clickSave(view);
  await view.findByText(/已保存，下一轮对话将使用/);
  expect(writes[0]?.body).toMatchObject({ useApiKey: false });
  expect(writes[0]?.body.apiKey).toBeUndefined();
});

test("connection failure remains a visible result instead of looking successful", async () => {
  connectionOK = false;
  const view = draw();
  await openChatDialog(view);
  fireEvent.click(view.getByRole("button", { name: "测试连接" }));
  await view.findByRole("alert");
  expect(view.getByRole("alert").textContent).toContain(
    "模型接口拒绝了请求。",
  );
  expect(writes).toHaveLength(1);
});

test("failed settings reads show the reason and provide retry", async () => {
  loadError = true;
  const view = draw();
  expect((await view.findByRole("alert")).textContent).toContain(
    "当前无法读取模型设置",
  );
  loadError = false;
  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(view.queryByTestId("chat-model-row")).not.toBeNull());
});

test("failed saves keep the draft available and allow a retry", async () => {
  saveError = true;
  const view = draw();
  await openChatDialog(view);
  await fill(view, "模型名称", "retry-model");
  await clickSave(view);
  expect((await view.findByRole("alert")).textContent).toContain(
    "模型设置保存失败",
  );
  expect((view.getByLabelText("模型名称") as HTMLInputElement).value).toBe(
    "retry-model",
  );
  saveError = false;
  await clickSave(view);
  await view.findByText(/已保存，下一轮对话将使用/);
  expect(stored.model).toBe("retry-model");
});

test("pooled API keys show health/cooldown status, mask secrets, and support adding, rotating, and removing keys", async () => {
  stored = {
    ...stored,
    pooledKeys: [
      {
        id: "pk-1",
        label: "主备通道",
        hasApiKey: true,
        healthy: true,
        cooldownUntil: null,
      },
      {
        id: "pk-2",
        label: "备用通道 2",
        hasApiKey: true,
        healthy: false,
        cooldownUntil: Date.now() + 25_000,
        lastStatus: 429,
      },
    ],
  };

  const view = draw();
  await openPoolDialog(view);
  const dialog = view.getByTestId("pooled-keys-dialog");
  expect(dialog.textContent).toContain("pk-1");
  expect(dialog.textContent).toContain("健康");
  expect(dialog.textContent).toContain("pk-2");
  expect(dialog.textContent).toMatch(/冷却中，剩余 \d+ 秒/);

  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const rotateInputs = view.getAllByLabelText("更换密钥");
  expect((rotateInputs[0] as HTMLInputElement).type).toBe("password");
  expect((rotateInputs[0] as HTMLInputElement).hasAttribute("data-private")).toBe(
    true,
  );
  await user.type(rotateInputs[0] as HTMLInputElement, "sk-rotated-1");

  fireEvent.click(
    view.getByRole("button", { name: "移除备选 Key「备用通道 2」" }),
  );
  await view.findByText("保存后移除");
  fireEvent.click(view.getByRole("button", { name: "撤销移除" }));
  expect(view.queryByText("保存后移除")).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: "移除备选 Key「备用通道 2」" }),
  );
  await view.findByText("保存后移除");

  fireEvent.click(view.getByRole("button", { name: "添加备选 Key" }));
  const aliasInputs = view.getAllByLabelText("别名");
  await user.type(
    aliasInputs[aliasInputs.length - 1] as HTMLInputElement,
    "备用通道 3",
  );
  const newSecretInput = (await view.findByLabelText("API Key")) as HTMLInputElement;
  expect(newSecretInput.type).toBe("password");
  expect(newSecretInput.hasAttribute("data-private")).toBe(true);
  await user.type(newSecretInput, "sk-plain-3");

  fireEvent.click(view.getByTestId("pooled-keys-save"));
  await view.findByText(/已保存，下一轮对话将使用/);

  expect(writes[0]?.body.pooledKeys).toEqual([
    { id: "pk-1", label: "主备通道", apiKey: "sk-rotated-1" },
    { id: "pk-2", label: "备用通道 2", remove: true },
    { label: "备用通道 3", apiKey: "sk-plain-3" },
  ]);
  await openPoolDialog(view);
  await waitFor(() => {
    const refreshed = view.getByTestId("pooled-keys-dialog").textContent ?? "";
    expect(refreshed).not.toContain("pk-2");
    expect(refreshed).toContain("备用通道 3");
  });
});

test("pooled API keys reject missing alias or key before saving", async () => {
  const view = draw();
  await openPoolDialog(view);
  fireEvent.click(view.getByRole("button", { name: "添加备选 Key" }));
  fireEvent.click(view.getByTestId("pooled-keys-save"));
  await view.findByText("请填写备选 Key 的别名。");
  await view.findByText("请填写新增备选 Key 的 API Key。");
  expect(writes).toHaveLength(0);
});
