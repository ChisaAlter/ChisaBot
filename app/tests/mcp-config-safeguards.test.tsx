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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";
import {
  type UpdatePluginServerInput,
  updatePluginServerMutationOptions,
} from "../src/lib/plugins/mutations";
import { pluginKeys } from "../src/lib/plugins/queries";

type CustomMcpDialogModule = typeof import("../src/components/settings/custom-mcp-dialog");
type PluginsIndexModule = typeof import("../src/routes/_authed/admin/plugins/index");
type PluginDetailModule = typeof import("../src/routes/_authed/admin/plugins/$key");

let customDialogMod: CustomMcpDialogModule;
let pluginsIndexMod: PluginsIndexModule;
let pluginDetailMod: PluginDetailModule;
let registeredHere = false;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  customDialogMod = await import(
    "../src/components/settings/custom-mcp-dialog"
  );
  pluginsIndexMod = await import(
    "../src/routes/_authed/admin/plugins/index"
  );
  pluginDetailMod = await import("../src/routes/_authed/admin/plugins/$key");
}, 20_000);

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("MCP configuration safeguards", () => {
  test("validatePluginsSearch accepts valid pre-fill params and safely ignores malformed values", () => {
    expect(
      pluginsIndexMod.validatePluginsSearch({
        addCustom: "1",
        id: "  company-kb ",
        title: " Company KB ",
        url: "https://mcp.example.com/sse",
      }),
    ).toEqual({
      addCustom: "1",
      id: "company-kb",
      title: "Company KB",
      url: "https://mcp.example.com/sse",
    });

    expect(
      pluginsIndexMod.validatePluginsSearch({
        addCustom: "nope",
        id: 123,
        title: "   ",
        url: "javascript:alert(1)",
      }),
    ).toEqual({});

    expect(
      pluginsIndexMod.validatePluginsSearch({
        addCustom: "1",
        url: "not-a-url",
      }),
    ).toEqual({ addCustom: "1" });
  });

  test("instanceHostFromUrl extracts origin for per-instance host editing", () => {
    expect(
      pluginDetailMod.instanceHostFromUrl(
        "https://acme.service-now.com/api/mcp",
      ),
    ).toBe("https://acme.service-now.com");
    expect(pluginDetailMod.instanceHostFromUrl(undefined)).toBe("");
    expect(pluginDetailMod.instanceHostFromUrl("  ")).toBe("");
  });

  test("CustomMcpDialog pre-fills id, title, and url from initialValues when opened", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      h(
        QueryClientProvider,
        { client: queryClient },
        h(customDialogMod.CustomMcpDialog, {
          open: true,
          onOpenChange: () => {},
          queryClient,
          initialValues: {
            id: "Amap_Maps",
            title: "高德地图 MCP",
            url: "https://mcp.amap.com/mcp",
          },
        }),
      ),
    );

    await waitFor(() => {
      const titleInput =
        document.querySelector<HTMLInputElement>("#custom-mcp-title");
      const idInput =
        document.querySelector<HTMLInputElement>("#custom-mcp-id");
      const urlInput =
        document.querySelector<HTMLInputElement>("#custom-mcp-url");
      expect(titleInput?.value).toBe("高德地图 MCP");
      expect(idInput?.value).toBe("amap-maps");
      expect(urlInput?.value).toBe("https://mcp.amap.com/mcp");
    });
  });

  test("updatePluginServerMutationOptions calls PATCH /api/plugins/servers/:id and invalidates plugin queries on settled", async () => {
    const requests: Array<{ url: string; method: string; body: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      requests.push({
        url: typeof input === "string" ? input : input.toString(),
        method: (init?.method ?? "GET").toUpperCase(),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ server: { id: "my-server" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const queryClient = new QueryClient();
    let invalidated = false;
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters?: unknown) => {
      if (
        filters &&
        typeof filters === "object" &&
        "queryKey" in filters &&
        JSON.stringify((filters as { queryKey: unknown }).queryKey) ===
          JSON.stringify(pluginKeys.all)
      ) {
        invalidated = true;
      }
      return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
    }) as typeof queryClient.invalidateQueries;

    const opts = updatePluginServerMutationOptions(queryClient);
    const input: UpdatePluginServerInput = {
      serverId: "my-server",
      credentialId: "00000000-0000-0000-0000-000000000001",
    };
    expect(opts.mutationFn).toBeDefined();
    await opts.mutationFn?.(input, {} as never);
    await opts.onSettled?.(undefined, null, input, undefined, {} as never);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url).toContain("/api/plugins/servers/my-server");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toEqual({
      credentialId: "00000000-0000-0000-0000-000000000001",
    });
    expect(invalidated).toBe(true);
  });
});
