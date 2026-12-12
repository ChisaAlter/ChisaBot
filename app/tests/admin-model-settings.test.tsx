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
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { saveModelSettingsMutationOptions } from "@/lib/model-settings/mutations";
import { modelSettingsKeys } from "@/lib/model-settings/queries";
import type { ModelCatalog } from "../../shared/model-selection";

type LoadedModules = {
  ChatModelSection: typeof import("@/components/settings/chat-model-section").ChatModelSection;
  FallbackModelsCard: typeof import("@/components/settings/fallback-models").FallbackModelsCard;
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
  const [modelsMod, fallbackMod] = await Promise.all([
    import("@/components/settings/chat-model-section"),
    import("@/components/settings/fallback-models"),
  ]);
  mods = {
    ChatModelSection: modelsMod.ChatModelSection,
    FallbackModelsCard: fallbackMod.FallbackModelsCard,
  };
});

afterEach(async () => {
  cleanup();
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
});
