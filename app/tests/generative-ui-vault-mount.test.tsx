import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";
import {
  ToolRendererProvider,
  useRegisteredToolRenderers,
} from "../src/lib/chat/renderers";
import {
  VaultRequestMount,
  VaultRequestSecretTool,
} from "../src/lib/generative-ui/vault-request-tool";

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null)
    throw new Error("expected non-null value");
  return value;
}

const NativeResponse = (await Bun.fetch("data:text/plain,ok"))
  .constructor as typeof Response;

function jsonHttp(data: unknown, status = 200): Response {
  return new NativeResponse(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "ima",
    label: "ima 凭据",
    purpose: null,
    domains: ["ima.qq.com"],
    status: "pending",
    agentId: "a1",
    createdAt: new Date().toISOString(),
    service: "ima",
    fields: [
      { name: "ima_client_id", label: "ima Client ID" },
      { name: "ima_api_key", label: "ima API Key" },
    ],
    outcome: null,
    summary: null,
    continuationState: null,
    ...overrides,
  };
}

let server: ReturnType<typeof Bun.serve>;
let origin = "";
let store = new Map<string, Record<string, unknown>>();
let lookupFailsLeft = new Map<string, number>();
let hits: string[] = [];
const initialFetch = globalThis.fetch;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      hits.push(u.pathname + u.search);
      if (u.pathname === "/api/vault/requests/lookup") {
        const key = u.searchParams.get("callKey") ?? "";
        const left = lookupFailsLeft.get(key) ?? 0;
        if (left > 0) {
          lookupFailsLeft.set(key, left - 1);
          return jsonHttp(
            { error: "请求尚未创建或不存在", code: "request_not_found" },
            404,
          );
        }
        const found = store.get(key);
        return found
          ? jsonHttp({ request: found })
          : jsonHttp(
              { error: "请求尚未创建或不存在", code: "request_not_found" },
              404,
            );
      }
      if (u.pathname.startsWith("/api/vault/requests/")) {
        const id = decodeURIComponent(
          u.pathname.slice("/api/vault/requests/".length),
        );
        for (const item of store.values()) {
          if (item.id === id) return jsonHttp({ request: item });
        }
        return jsonHttp(
          { error: "找不到这个请求。", code: "request_not_found" },
          404,
        );
      }
      return jsonHttp({ error: "not found" }, 404);
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  store = new Map();
  lookupFailsLeft = new Map();
  hits = [];
  globalThis.fetch = ((
    input: unknown,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
    },
  ) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: string })?.url ?? input);
    const target = rawUrl.startsWith("/") ? `${origin}${rawUrl}` : rawUrl;
    const headers: Record<string, string> = { ...(init?.headers ?? {}) };
    const cleanInit: RequestInit = { method: init?.method ?? "GET", headers };
    if (typeof init?.body === "string") cleanInit.body = init.body;
    return Bun.fetch(target, cleanInit);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = initialFetch;
});

function renderWithClient(node: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const view = render(h(QueryClientProvider, { client: qc }, node));
  return view;
}

describe("vault_request_secret 统一挂载组件（callKey → :id → JsonRenderSurface）", () => {
  test("useRenderTool 注册 vault_request_secret 且按不透明 callKey（含 tc_ 与 DSH 冒号编码）查 lookup", async () => {
    const builtinCallKey = `tc_${"a".repeat(40)}`;
    expect(builtinCallKey.length).toBe(43);
    const dshCallKey = "sess_dsh_01:turn_2:step_1:chatcmpl-tool-raw";
    function Host({ callKey }: { callKey: string }) {
      const renderers = useRegisteredToolRenderers();
      const r = renderers.find((x) => x.name === "vault_request_secret");
      return h(
        "div",
        null,
        r
          ? r.render({
              parameters: {},
              args: {},
              toolCallId: "model_raw_call_id",
              callKey,
              status: "executing",
            })
          : null,
      );
    }
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(
          ToolRendererProvider,
          null,
          h(VaultRequestSecretTool),
          h(Host, { callKey: builtinCallKey }),
        ),
      ),
    );
    expect(view.container.textContent).toContain("正在准备安全凭据输入");
    await waitFor(() => {
      expect(
        hits.some((u) =>
          u.includes(`callKey=${encodeURIComponent(builtinCallKey)}`),
        ),
      ).toBe(true);
    });
    expect(hits.some((u) => u.includes("model_raw_call_id"))).toBe(false);

    view.rerender(
      h(
        QueryClientProvider,
        { client },
        h(
          ToolRendererProvider,
          null,
          h(VaultRequestSecretTool),
          h(Host, { callKey: dshCallKey }),
        ),
      ),
    );
    await waitFor(() => {
      expect(
        hits.some(
          (u) =>
            u.includes(`callKey=${encodeURIComponent(dshCallKey)}`) &&
            u.includes("%3A"),
        ),
      ).toBe(true);
    });
    const dshHit = must(hits.find((u) => u.includes("%3A")));
    expect(
      new URL(`http://localhost${dshHit}`).searchParams.get("callKey"),
    ).toBe(dshCallKey);
  }, 10_000);

  test("lookup 首次 404 后按 1s 重试拿到行，随后只查 :id 并在 filled 终态收起输入只显示后端 summary", async () => {
    const key = `tc_${"f".repeat(40)}`;
    store.set(key, row("vr_live_1"));
    lookupFailsLeft.set(key, 1);
    const view = renderWithClient(
      h(VaultRequestMount, { callKey: key, toolComplete: false }),
    );
    expect(view.container.textContent).toContain("正在准备安全凭据输入");

    await waitFor(
      () => {
        expect(
          view.container.querySelectorAll('input[type="password"]').length,
        ).toBe(2);
      },
      { timeout: 5000 },
    );
    expect(view.container.textContent).toContain("ima Client ID");
    expect(view.container.textContent).toContain("ima API Key");

    const lookupsAtFound = hits.filter((u) =>
      u.startsWith("/api/vault/requests/lookup"),
    ).length;
    expect(lookupsAtFound).toBe(2);
    expect(hits.some((u) => u.includes("name="))).toBe(false);

    // 后端把状态改为 filled + summary；后续轮询只打 /api/vault/requests/:id
    store.set(
      key,
      row("vr_live_1", {
        status: "filled",
        outcome: "filled",
        summary: "后端终态：ima 两把钥匙已加密保存。",
      }),
    );
    await waitFor(
      () => {
        expect(view.container.textContent).toContain(
          "后端终态：ima 两把钥匙已加密保存。",
        );
        expect(view.container.querySelectorAll("input")).toHaveLength(0);
      },
      { timeout: 5000 },
    );
    expect(
      hits.filter((u) => u.startsWith("/api/vault/requests/lookup")).length,
    ).toBe(lookupsAtFound);
    expect(hits.some((u) => u === "/api/vault/requests/vr_live_1")).toBe(true);
  }, 15_000);

  test("历史行查不到（lookup 404 且工具 complete）：只读显示中性历史摘要，零输入框零按钮", async () => {
    const view = renderWithClient(
      h(VaultRequestMount, {
        callKey: `tc_${"9".repeat(40)}`,
        toolComplete: true,
      }),
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain("历史密钥请求（已结束）");
    });
    expect(view.container.querySelectorAll("input")).toHaveLength(0);
    expect(view.container.querySelectorAll("button")).toHaveLength(0);
    // 不对已完成工具的 404 持续重试
    const count = hits.filter((u) => u.includes("/lookup")).length;
    await new Promise((r) => setTimeout(r, 1200));
    expect(hits.filter((u) => u.includes("/lookup")).length).toBe(count);
  }, 10_000);
});
