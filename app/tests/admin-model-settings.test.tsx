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
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { contextPolicyKeys } from "@/lib/context-policy";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { saveModelSettingsMutationOptions } from "@/lib/model-settings/mutations";
import { modelSettingsKeys } from "@/lib/model-settings/queries";
import { createAppQueryClient } from "@/query-client";
import type { ImageSettingsView } from "../../shared/chat-files";
import type { ModelCatalog } from "../../shared/model-selection";

type LoadedModules = {
  ChatModelSection: typeof import("@/components/settings/chat-model-section").ChatModelSection;
  FallbackModelsCard: typeof import("@/components/settings/fallback-models").FallbackModelsCard;
  HistorySummaryModelCard: typeof import("@/components/settings/history-summary-model").HistorySummaryModelCard;
  ContextPolicyPanel: typeof import("@/components/settings/context-policy-panel").ContextPolicyPanel;
  ImageDefaultCard: typeof import("@/components/settings/media-models").ImageDefaultCard;
};

let mods: LoadedModules;
let registeredHere = false;
const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  activeClients.push(client);
  return client;
}

const BASE_CONFIG: ModelSettingsCurrent = {
  provider: "openai",
  model: "gpt-4o",
  baseUrl: "https://api.openai.com/v1",
  useApiKey: true,
  hasApiKey: true,
  source: "saved",
  pooledKeys: [
    {
      id: "pool-1",
      label: "备用通道 1",
      hasApiKey: true,
      healthy: true,
      cooldownUntil: null,
    },
  ],
};

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [modelsMod, fallbackMod, summaryMod, contextMod, mediaMod] =
    await Promise.all([
      import("@/components/settings/chat-model-section"),
      import("@/components/settings/fallback-models"),
      import("@/components/settings/history-summary-model"),
      import("@/components/settings/context-policy-panel"),
      import("@/components/settings/media-models"),
    ]);
  mods = {
    ChatModelSection: modelsMod.ChatModelSection,
    FallbackModelsCard: fallbackMod.FallbackModelsCard,
    HistorySummaryModelCard: summaryMod.HistorySummaryModelCard,
    ContextPolicyPanel: contextMod.ContextPolicyPanel,
    ImageDefaultCard: mediaMod.ImageDefaultCard,
  };
});

afterEach(async () => {
  cleanup();
  resetToastsForTest();
  globalThis.fetch = realFetch;
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("ChatModelSection state sync and pooled key guards", () => {
  test("reflects config updates from query refetches and preserves active dialog draft", async () => {
    const queryClient = createClient();
    const { getByTestId, getByLabelText, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={BASE_CONFIG} />
      </QueryClientProvider>,
    );

    expect(getByTestId("chat-model-row").textContent).toContain("gpt-4o");

    // Open ChatModelDialog and type a local edit
    fireEvent.click(getByTestId("chat-model-edit"));
    const baseUrlInput = getByLabelText("接口地址（Base URL）") as HTMLInputElement;
    fireEvent.change(baseUrlInput, {
      target: { value: "https://custom.example.com/v1" },
    });

    // Simulate background refetch updating config prop
    const refetched: ModelSettingsCurrent = {
      ...BASE_CONFIG,
      model: "gpt-4.1",
      baseUrl: "https://api.deepseek.com/v1",
    };
    rerender(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={refetched} />
      </QueryClientProvider>,
    );

    // Summary row immediately reflects refetched config
    expect(getByTestId("chat-model-row").textContent).toContain("gpt-4.1");
    expect(getByTestId("chat-model-row").textContent).toContain(
      "https://api.deepseek.com/v1",
    );
    // Active dialog draft is preserved while dialog remains open
    expect(baseUrlInput.value).toBe("https://custom.example.com/v1");
  });

  test("disables pooled-keys-row with explanatory copy when useApiKey is false", () => {
    const queryClient = createClient();
    const noKeyConfig: ModelSettingsCurrent = {
      ...BASE_CONFIG,
      useApiKey: false,
      hasApiKey: false,
      pooledKeys: [],
    };
    const { getByTestId, queryByTestId } = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={noKeyConfig} />
      </QueryClientProvider>,
    );

    const row = getByTestId("pooled-keys-row") as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain("需先开启鉴权");
    expect(row.textContent).toContain("此接口需要 API Key");

    fireEvent.click(row);
    expect(queryByTestId("pooled-keys-dialog")).toBeNull();
  });

  test("disabling useApiKey inside ChatModelDialog clears draft pooled keys so save succeeds", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const savedConfig: ModelSettingsCurrent = {
      ...BASE_CONFIG,
      useApiKey: false,
      hasApiKey: false,
      pooledKeys: [],
    };
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        sentBodies.push(
          JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(JSON.stringify({ config: savedConfig }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ config: savedConfig }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createClient();
    const { getByTestId, getByRole } = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={BASE_CONFIG} />
      </QueryClientProvider>,
    );

    fireEvent.click(getByTestId("chat-model-edit"));
    const useKeySwitch = getByRole("switch", { name: "此接口需要 API Key" });
    fireEvent.click(useKeySwitch);
    fireEvent.click(getByTestId("chat-model-save"));

    await waitFor(() => {
      expect(sentBodies.length).toBeGreaterThan(0);
    });
    expect(sentBodies[0]?.useApiKey).toBe(false);
    expect(sentBodies[0]?.pooledKeys).toBeUndefined();
    expect(
      queryClient.getQueryData<ModelSettingsCurrent>(modelSettingsKeys.current),
    ).toEqual(savedConfig);
  });

  test("PooledApiKeysDialog surfaces actionable error naming missing primary fields in 聊天模型配置", async () => {
    const incompleteConfig: ModelSettingsCurrent = {
      provider: "openai",
      model: "",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      hasApiKey: false,
      source: "environment",
      pooledKeys: [],
    };
    const queryClient = createClient();
    const { getByTestId, getByRole, getByText } = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={incompleteConfig} />
      </QueryClientProvider>,
    );

    fireEvent.click(getByTestId("pooled-keys-row"));
    fireEvent.click(getByText("添加备选 Key"));
    const labelInput = document.querySelector<HTMLInputElement>(
      'input[id^="pooled-key-label-"]',
    );
    const secretInput = document.querySelector<HTMLInputElement>(
      'input[id^="pooled-key-secret-"]',
    );
    if (!labelInput || !secretInput) {
      throw new Error("Expected pooled key inputs to be rendered");
    }
    fireEvent.change(labelInput, { target: { value: "备用通道 1" } });
    fireEvent.change(secretInput, { target: { value: "sk-backup-1" } });

    fireEvent.click(getByTestId("pooled-keys-save"));

    await waitFor(() => {
      const alert = getByRole("alert");
      expect(alert.textContent).toContain("聊天模型配置");
      expect(alert.textContent).toContain("模型名称");
      expect(alert.textContent).toContain("主 API Key");
    });
  });

  test("saveModelSettingsMutationOptions updates current query cache immediately on success", async () => {
    const savedConfig: ModelSettingsCurrent = {
      ...BASE_CONFIG,
      model: "gpt-4.1-mini",
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ config: savedConfig }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const queryClient = createClient();
    const options = saveModelSettingsMutationOptions(queryClient);
    if (!options.mutationFn) {
      throw new Error("Expected saveModelSettingsMutationOptions.mutationFn");
    }
    const result = await options.mutationFn(
      {
        provider: "openai",
        model: "gpt-4.1-mini",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      },
      {} as never,
    );
    await options.onSuccess?.(result, {} as never, undefined as never, {} as never);

    expect(
      queryClient.getQueryData<ModelSettingsCurrent>(modelSettingsKeys.current),
    ).toEqual(savedConfig);
  });
});

describe("FallbackModelsCard empty-selector guidance", () => {
  function openFallbackDialog(
    queryClient: QueryClient,
    mainModel = "gpt-4o",
    catalogReady = true,
  ) {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.FallbackModelsCard mainModel={mainModel} catalogReady={catalogReady} />
      </QueryClientProvider>,
    );
    const rowButton = view.container.querySelector("button");
    if (!rowButton) {
      throw new Error("Expected fallback models row button");
    }
    fireEvent.click(rowButton);
    return view;
  }

  test("a missing model connection does not query the catalog or offer stale candidates", () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, {models: []});
    queryClient.setQueryData(modelSelectionKeys.catalog, {models: [{id: "previous"}]});
    const { getByTestId } = openFallbackDialog(queryClient, "main", false);
    expect(getByTestId("fallback-add-hint").textContent).toContain("编辑主模型");
    expect(queryClient.isFetching({queryKey: modelSelectionKeys.catalog})).toBe(0);
  });

  test("shows loading guidance when catalog is pending", () => {
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, { models: [] });

    const { getByTestId } = openFallbackDialog(queryClient);
    expect(getByTestId("fallback-add-hint").textContent).toContain("正在加载");
  });

  test("shows no-other-models guidance when catalog has no other tool-capable models", () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, { models: [] });
    const catalog: ModelCatalog = {
      models: [
        { id: "gpt-4o", label: "GPT-4o", provider: "openai", supportsTools: true },
        {
          id: "o1-no-tools",
          label: "No Tools",
          provider: "openai",
          supportsTools: false,
        },
      ],
      stale: false,
      fetchedAt: Date.now(),
    };
    queryClient.setQueryData(modelSelectionKeys.catalog, catalog);

    const { getByTestId } = openFallbackDialog(queryClient, "gpt-4o");
    expect(getByTestId("fallback-add-hint").textContent).toContain(
      "没有其它支持工具调用的候选模型",
    );
  });

  test("shows all-added guidance when every eligible model is already in the list", () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, {
      models: ["claude-sonnet-4"],
    });
    const catalog: ModelCatalog = {
      models: [
        { id: "gpt-4o", label: "GPT-4o", provider: "openai", supportsTools: true },
        {
          id: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          provider: "anthropic",
          supportsTools: true,
        },
      ],
      stale: false,
      fetchedAt: Date.now(),
    };
    queryClient.setQueryData(modelSelectionKeys.catalog, catalog);

    const { getByTestId } = openFallbackDialog(queryClient, "gpt-4o");
    expect(getByTestId("fallback-add-hint").textContent).toContain(
      "都已加入备用列表",
    );
  });

  test("hides empty-selector guidance when addable models remain", () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, { models: [] });
    const catalog: ModelCatalog = {
      models: [
        { id: "gpt-4o", label: "GPT-4o", provider: "openai", supportsTools: true },
        {
          id: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          provider: "anthropic",
          supportsTools: true,
        },
      ],
      stale: false,
      fetchedAt: Date.now(),
    };
    queryClient.setQueryData(modelSelectionKeys.catalog, catalog);

    const { queryByTestId } = openFallbackDialog(queryClient, "gpt-4o");
    expect(queryByTestId("fallback-add-hint")).toBeNull();
  });

  test("allows manual model ID entry without catalog and resets draft on close", async () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.fallbacks, { models: [] });

    const view = openFallbackDialog(queryClient, "gpt-4o", false);
    const input = view.getByTestId("fallback-add") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "grok-4.7" } });
    fireEvent.click(view.getByTestId("fallback-add-confirm"));

    expect(view.getAllByTestId("fallback-row")).toHaveLength(1);
    expect(view.getByTestId("fallback-row").textContent).toContain("grok-4.7");

    // Closing without saving discards the unsaved draft and never leaks to the summary row
    const closeFooterBtn = view
      .getAllByRole("button", { name: "关闭" })
      .find((btn) => btn.getAttribute("data-slot") === "button");
    if (!closeFooterBtn) throw new Error("Expected footer close button");
    fireEvent.click(closeFooterBtn);
    expect(view.getByTestId("fallback-models").textContent).toContain("自动");
    expect(view.getByTestId("fallback-models").textContent).not.toContain(
      "grok-4.7",
    );
  });
});

describe("Model settings regressions (bugs #1-#12)", () => {
  test("Bug #1: test connection HTTP 400 renders pinned outside DialogBody and emits no global toast", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: "接口地址不能使用该地址：不能访问内网地址" }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const queryClient = createAppQueryClient();
    activeClients.push(queryClient);

    const view = render(
      <QueryClientProvider client={queryClient}>
        <Toaster />
        <mods.ChatModelSection config={BASE_CONFIG} />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByTestId("chat-model-edit"));
    fireEvent.click(view.getByText("测试连接"));

    await waitFor(() => {
      const alert = view.getByRole("alert");
      expect(alert.textContent).toContain("不能访问内网地址");
      // Error alert must be pinned outside the scrollable dialog body
      expect(alert.closest('[data-slot="dialog-body"]')).toBeNull();
    });
    expect(document.querySelectorAll(".glass-toast")).toHaveLength(0);
  });

  test("Bug #2 & #6: switching Base URL with pooled keys updates API Key placeholder and omits pooledKeys on save", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const savedConfig: ModelSettingsCurrent = {
      provider: "openai",
      model: "grok-4.7",
      baseUrl: "https://api.openkodo.ai/v1",
      useApiKey: true,
      hasApiKey: true,
      source: "saved",
      pooledKeys: [],
    };
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        sentBodies.push(
          JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
        );
      }
      return new Response(JSON.stringify({ config: savedConfig }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={BASE_CONFIG} />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByTestId("chat-model-edit"));
    const apiKeyInput = view.getByLabelText("API Key") as HTMLInputElement;
    expect(apiKeyInput.placeholder).toBe("留空保留当前密钥");

    fireEvent.change(view.getByLabelText("接口地址（Base URL）"), {
      target: { value: "https://api.openkodo.ai/v1" },
    });
    expect(apiKeyInput.placeholder).toBe("填写此接口的 API Key");

    fireEvent.change(apiKeyInput, { target: { value: "sk-new-openkodo" } });
    fireEvent.change(view.getByTestId("admin-model-input"), {
      target: { value: "grok-4.7" },
    });
    fireEvent.click(view.getByTestId("chat-model-save"));

    await waitFor(() => {
      expect(sentBodies.length).toBe(1);
    });
    expect(sentBodies[0]?.baseUrl).toBe("https://api.openkodo.ai/v1");
    expect(sentBodies[0]?.apiKey).toBe("sk-new-openkodo");
    expect(sentBodies[0]?.pooledKeys).toBeUndefined();
  });

  test("Bug #4: ModelIdCombobox keeps trigger visible and shows full discovered list unfiltered when value is pre-filled", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          models: [
            { id: "alpha-model", label: "Alpha" },
            { id: "beta-model", label: "Beta" },
          ],
          latencyMs: 12,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const queryClient = createClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.ChatModelSection config={BASE_CONFIG} />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByTestId("chat-model-edit"));
    fireEvent.click(view.getByTestId("admin-model-fetch"));

    await waitFor(() => {
      expect(view.getByTestId("admin-model-status").textContent).toContain("2");
      expect(document.body.textContent).toContain("alpha-model");
      expect(document.body.textContent).toContain("beta-model");
    });

    const trigger = document.querySelector(
      '[data-slot="input-group-button"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.className).not.toContain("has([data-slot=combobox-clear])");
  });

  test("Bug #5 & #11: HistorySummaryModelCard allows manual ID entry and resets unsaved draft on close", () => {
    const queryClient = createClient();
    queryClient.setQueryData(modelSettingsKeys.historySummary, { model: null });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.HistorySummaryModelCard catalogReady={false} />
      </QueryClientProvider>,
    );

    const rowButton = view.container.querySelector("button");
    if (!rowButton) throw new Error("Expected summary row button");
    fireEvent.click(rowButton);

    const input = view.getByTestId(
      "history-summary-model-select",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "deepseek-chat" } });
    expect(
      (view.getByTestId("history-summary-model-save") as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    const closeFooterBtn = view
      .getAllByRole("button", { name: "关闭" })
      .find((btn) => btn.getAttribute("data-slot") === "button");
    if (!closeFooterBtn) throw new Error("Expected footer close button");
    fireEvent.click(closeFooterBtn);
    expect(view.getByTestId("history-summary-model").textContent).toContain(
      "跟随主模型",
    );
    expect(view.getByTestId("history-summary-model").textContent).not.toContain(
      "deepseek-chat",
    );
  });

  test("Bug #10a: ContextPolicyPanel leaves summaryThresholdRaw blank by default so changing window to 128K stays valid", () => {
    const queryClient = createClient();
    queryClient.setQueryData(contextPolicyKeys.all, []);

    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.ContextPolicyPanel catalogReady={false} />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByTestId("ctx-policy-add"));
    fireEvent.change(view.getByTestId("ctx-policy-model"), {
      target: { value: "grok-4.7" },
    });
    fireEvent.change(view.getByTestId("ctx-policy-window"), {
      target: { value: "128K" },
    });

    const summaryInput = view.getByTestId(
      "ctx-policy-summary",
    ) as HTMLInputElement;
    expect(summaryInput.value).toBe("");
    expect(view.queryByTestId("ctx-policy-error")).toBeNull();
    expect(
      (view.getByTestId("ctx-policy-save") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("Bug #3 & #12: ImageDefaultCard displays thrown probe HTTP error inline and validates baseUrl when disabled", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "生图接口地址被安全策略拦截" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const current: ImageSettingsView = {
      enabled: false,
      ready: false,
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-image-1",
      editModel: "",
      keySource: "saved",
      keyHint: "1234",
      updatedAt: null,
    };

    const queryClient = createClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <mods.ImageDefaultCard current={current} />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByText("生图接口与模型"));
    fireEvent.click(view.getByRole("button", { name: /检查/ }));

    await waitFor(() => {
      expect(view.getByTestId("image-probe").textContent).toContain(
        "生图接口地址被安全策略拦截",
      );
    });

    // Malformed baseUrl disables Save even when enabled === false
    fireEvent.change(view.getByTestId("img-base"), {
      target: { value: "not-a-valid-url" },
    });
    expect(
      (view.getByTestId("image-save") as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
