import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { ChatModelSection } from "@/components/settings/chat-model-section";
import { ModelProviderPresetPicker } from "@/components/settings/model-provider-presets";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { MODEL_PROVIDER_PRESETS } from "@/lib/model-settings/presets";
import { validateModelsSearch } from "@/routes/_authed/admin/models";

const activeClients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  activeClients.push(client);
  return client;
}

const CONFIGURED_MODEL: ModelSettingsCurrent = {
  provider: "openai",
  model: "gpt-4.1",
  baseUrl: "https://api.openai.com/v1",
  useApiKey: true,
  hasApiKey: true,
  source: "saved",
};

const UNCONFIGURED_MODEL: ModelSettingsCurrent = {
  provider: "openai",
  model: "",
  baseUrl: "",
  useApiKey: true,
  hasApiKey: false,
  source: "environment",
};

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("validateModelsSearch", () => {
  test("accepts open=1 and known preset IDs while safely ignoring unknown presets", () => {
    expect(validateModelsSearch({ open: "1", preset: "magpie" })).toEqual({
      open: "1",
      preset: "magpie",
    });
    expect(validateModelsSearch({ open: true, preset: "  openai  " })).toEqual({
      open: "1",
      preset: "openai",
    });
    expect(validateModelsSearch({ open: "0", preset: "not-a-preset" })).toEqual(
      {},
    );
  });
});

describe("Magpie featured preset visibility", () => {
  test("shows Magpie gateway in the initial preset row without expanding hidden providers", () => {
    const magpie = MODEL_PROVIDER_PRESETS.find((p) => p.id === "magpie");
    expect(magpie?.featured).toBe(true);

    const view = render(
      <ModelProviderPresetPicker
        onSelect={() => undefined}
        testIdPrefix="test-preset"
      />,
    );
    expect(view.getByTestId("test-preset-magpie")).toBeTruthy();
    expect(view.getByTestId("test-preset-magpie").textContent).toContain(
      "Magpie 网关",
    );
  });
});

describe("ChatModelSection auto-open and preset handoff", () => {
  test("opens dialog with Magpie preset prefilled, calls onSearchConsumed once, and stays closed after cancel", async () => {
    const client = createClient();
    let consumedCount = 0;

    const view = render(
      <QueryClientProvider client={client}>
        <ChatModelSection
          config={CONFIGURED_MODEL}
          initialOpen
          initialPresetId="magpie"
          onSearchConsumed={() => {
            consumedCount += 1;
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId("chat-model-dialog")).toBeTruthy();
      expect(consumedCount).toBe(1);
    });

    const baseUrlInput = document.getElementById(
      "model-base-url",
    ) as HTMLInputElement | null;
    expect(baseUrlInput?.value).toBe("http://magpie:3425/v1");
    expect(
      view.getByTestId("admin-model-preset-magpie").getAttribute("aria-pressed"),
    ).toBe("true");

    // Simulate parent clearing search params after onSearchConsumed
    view.rerender(
      <QueryClientProvider client={client}>
        <ChatModelSection
          config={CONFIGURED_MODEL}
          initialOpen={false}
          initialPresetId={undefined}
          onSearchConsumed={() => {
            consumedCount += 1;
          }}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByText("取消"));
    await waitFor(() => {
      expect(view.queryByTestId("chat-model-dialog")).toBeNull();
    });
    expect(consumedCount).toBe(1);
  });

  test("auto-opens on first mount when config.model is empty and does not reopen after close", async () => {
    const client = createClient();
    const view = render(
      <QueryClientProvider client={client}>
        <ChatModelSection config={UNCONFIGURED_MODEL} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId("chat-model-dialog")).toBeTruthy();
    });

    fireEvent.click(view.getByText("取消"));
    await waitFor(() => {
      expect(view.queryByTestId("chat-model-dialog")).toBeNull();
    });

    view.rerender(
      <QueryClientProvider client={client}>
        <ChatModelSection config={{ ...UNCONFIGURED_MODEL }} />
      </QueryClientProvider>,
    );
    expect(view.queryByTestId("chat-model-dialog")).toBeNull();
  });
});
