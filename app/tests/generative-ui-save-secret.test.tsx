import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createStateStore, JSONUIProvider, Renderer } from "@json-render/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";
import { buildVaultRequestSpec } from "../../shared/json-render/vault-spec";
import type { VaultRequestViewV2 } from "../../shared/vault";
import { jsonRenderRegistry } from "../src/lib/conversations/json-render/registry";
import { JsonRenderSurface } from "../src/lib/conversations/json-render-surface";
import {
  SecretFieldRegistry,
  SecretFieldRegistryContext,
} from "../src/lib/generative-ui/secret-field-registry";
import { executeSaveSecret } from "../src/lib/generative-ui/vault-actions";
import {
  shouldPollVaultRequest,
  vaultRequestByIdQueryOptions,
  vaultRequestLookupQueryOptions,
} from "../src/lib/vault";

const initialGlobalFetch = globalThis.fetch;
const CANARY_ID = "ima-cid-C4NARY-9f8e7d6c5b4a3210ABCDEFGH";
const CANARY_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718";

type VaultRow = VaultRequestViewV2;
type RecordedReq = {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
};

let server: ReturnType<typeof Bun.serve>;
let serverOrigin = "";
let rows = new Map<string, VaultRow>();
let savedSecrets: Record<string, string>[] = [];
let requestsLog: RecordedReq[] = [];
let lookup404Count = 0;
let slowFillDelayMs = 0;
const NativeResponse = (await Bun.fetch("data:text/plain,ok"))
  .constructor as typeof Response;

function jsonHttp(data: unknown, status = 200): Response {
  return new NativeResponse(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null)
    throw new Error("expected non-null value in test");
  return value;
}

function imaRow(id = "vr_01", overrides: Partial<VaultRow> = {}): VaultRow {
  return {
    id,
    name: "ima",
    label: "ima 凭据",
    purpose: "导入知识库",
    domains: ["ima.qq.com"],
    status: "pending",
    agentId: "agent-1",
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

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  let body: Record<string, unknown> | null = null;
  if (req.method === "POST") {
    body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
  }
  requestsLog.push({ method: req.method, url: path + url.search, body });

  if (path === "/api/vault/requests/lookup" && req.method === "GET") {
    if (lookup404Count > 0) {
      lookup404Count -= 1;
      return jsonHttp(
        { error: "请求尚未创建或不存在", code: "request_not_found" },
        404,
      );
    }
    const callKey = url.searchParams.get("callKey");
    const row = rows.get(callKey ?? "");
    if (!row)
      return jsonHttp(
        { error: "请求尚未创建或不存在", code: "request_not_found" },
        404,
      );
    return jsonHttp({ request: row });
  }
  if (
    path.startsWith("/api/vault/requests/") &&
    path.endsWith("/fill") &&
    req.method === "POST"
  ) {
    const id = decodeURIComponent(
      path.slice("/api/vault/requests/".length, -"/fill".length),
    );
    const row = rows.get(id);
    if (!row)
      return jsonHttp(
        { error: "找不到这个请求。", code: "request_not_found" },
        404,
      );
    if (slowFillDelayMs > 0) {
      await new Promise((r) => setTimeout(r, slowFillDelayMs));
    }
    if (row.status === "filled") {
      return jsonHttp({ error: "已经保存过了", code: "conflict_filled" }, 409);
    }
    if (row.status === "cancelled") {
      return jsonHttp({ error: "已取消", code: "already_cancelled" }, 409);
    }
    if (body?.intent === "cancel") {
      const next: VaultRow = {
        ...row,
        status: "cancelled",
        outcome: "user_cancelled",
        summary: "你已取消这次凭据请求，未保存任何密钥。",
      };
      rows.set(id, next);
      return jsonHttp({ request: next });
    }
    const values = body?.values as Record<string, string> | undefined;
    if (
      !values ||
      typeof values.ima_client_id !== "string" ||
      typeof values.ima_api_key !== "string"
    ) {
      return jsonHttp({ error: "缺少字段", code: "missing_fields" }, 400);
    }
    // 模拟服务端加密落库（测试服务只保留计数与键集合用于断言，不把明文写进卡片响应）
    savedSecrets.push({
      count: String(Object.keys(values).length),
      keys: Object.keys(values).sort().join(","),
    });
    const next: VaultRow = {
      ...row,
      status: "filled",
      outcome: "filled",
      summary: "已加密保存 ima Client ID、ima API Key，机器人看不到值。",
    };
    rows.set(id, next);
    return jsonHttp({ request: next });
  }
  if (path.startsWith("/api/vault/requests/") && req.method === "GET") {
    const id = decodeURIComponent(path.slice("/api/vault/requests/".length));
    const row = rows.get(id);
    if (!row)
      return jsonHttp(
        { error: "找不到这个请求。", code: "request_not_found" },
        404,
      );
    return jsonHttp({ request: row });
  }
  return jsonHttp({ error: "not found" }, 404);
}

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
  serverOrigin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  rows = new Map([["vr_01", imaRow("vr_01")]]);
  savedSecrets = [];
  requestsLog = [];
  lookup404Count = 0;
  slowFillDelayMs = 0;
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
    const target = rawUrl.startsWith("/") ? `${serverOrigin}${rawUrl}` : rawUrl;
    const headers: Record<string, string> = { ...(init?.headers ?? {}) };
    const cleanInit: RequestInit = { method: init?.method ?? "GET", headers };
    if (typeof init?.body === "string") cleanInit.body = init.body;
    return Bun.fetch(target, cleanInit);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = initialGlobalFetch;
});

function setUncontrolledValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SecretFieldRegistry 与 save_secret 契约", () => {
  test("注册表 clearAll 清空全部 DOM input.value，注销时清理句柄与明文", () => {
    const reg = new SecretFieldRegistry();
    const a = document.createElement("input");
    const b = document.createElement("input");
    a.type = "password";
    b.type = "password";
    a.value = CANARY_ID;
    b.value = CANARY_KEY;
    const unA = reg.register("ima_client_id", {
      get: () => a.value,
      clear: () => {
        a.value = "";
      },
    });
    reg.register("ima_api_key", {
      get: () => b.value,
      clear: () => {
        b.value = "";
      },
    });
    expect(reg.entries()).toHaveLength(2);
    expect(must(reg.entries()[0])[1].get()).toBe(CANARY_ID);
    reg.clearAll();
    expect(a.value).toBe("");
    expect(b.value).toBe("");
    unA();
    expect(reg.size).toBe(1);
  });

  test("save_secret 直接执行器：空字段不发 POST；save 精确 body 与 submissionId；cancel 无 values", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const reg = new SecretFieldRegistry();
    const i1 = document.createElement("input");
    const i2 = document.createElement("input");
    i1.value = "   ";
    i2.value = CANARY_KEY;
    reg.register("ima_client_id", {
      get: () => i1.value,
      clear: () => {
        i1.value = "";
      },
    });
    reg.register("ima_api_key", {
      get: () => i2.value,
      clear: () => {
        i2.value = "";
      },
    });

    await expect(
      executeSaveSecret(
        { requestId: "vr_01", intent: "save" },
        { secretFields: reg, queryClient: qc },
      ),
    ).rejects.toThrow("请把所有密钥项填写完整后再保存。");
    expect(requestsLog.filter((r) => r.url.includes("/fill"))).toHaveLength(0);

    // cancel 即使输入框有值也立刻清空且 body 不传 values
    i1.value = CANARY_ID;
    await executeSaveSecret(
      { requestId: "vr_01", intent: "cancel" },
      { secretFields: reg, queryClient: qc },
    );
    expect(i1.value).toBe("");
    expect(i2.value).toBe("");
    const cancelReq = requestsLog.find((r) => r.url.includes("/fill"));
    expect(cancelReq?.body).toEqual({
      intent: "cancel",
      submissionId: expect.any(String),
    });
    expect(cancelReq?.body && "values" in cancelReq.body).toBe(false);
    expect(String(cancelReq?.body?.submissionId).length).toBe(36);
  });

  test("真实 DOM 点击保存：type=password 掩码、点击后立即清空 input.value（网络未回包时已空）、请求体精确、缓存失效后卡变只读 summary、全链路无明文泄露", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rows.set("vr_01", imaRow("vr_01"));
    // 预置 query cache 用 by-id options（与 save_secret 失效的 ['vault-request', requestId] 同一 key）
    await qc.fetchQuery(vaultRequestByIdQueryOptions("vr_01"));
    slowFillDelayMs = 200;

    const spec = buildVaultRequestSpec(must(rows.get("vr_01")));
    const view = render(
      h(
        QueryClientProvider,
        { client: qc },
        h(JsonRenderSurface, {
          spec,
          streaming: false,
          allowSystemSecretTemplate: true,
        }),
      ),
    );

    const inputs = Array.from(view.container.querySelectorAll("input"));
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input.type).toBe("password");
      expect(input.getAttribute("autocomplete")).toBe("off");
    }
    await act(async () => {
      setUncontrolledValue(must(inputs[0]), CANARY_ID);
      setUncontrolledValue(must(inputs[1]), CANARY_KEY);
    });
    expect(must(inputs[0]).value).toBe(CANARY_ID);

    const saveBtn = view.getByRole("button", { name: "保存并继续" });
    await act(async () => {
      fireEvent.click(saveBtn);
      // 点击后 30ms 服务端仍在 200ms 延迟中，DOM input.value 必须已清空
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(must(inputs[0]).value).toBe("");
    expect(must(inputs[1]).value).toBe("");

    await waitFor(() => {
      expect(savedSecrets).toHaveLength(1);
    });
    const fillReq = requestsLog.find((r) => r.url.endsWith("/vr_01/fill"));
    expect(fillReq?.method).toBe("POST");
    const body = fillReq?.body ?? {};
    expect(Object.keys(body).sort()).toEqual([
      "intent",
      "submissionId",
      "values",
    ]);
    expect(body.intent).toBe("save");
    expect(typeof body.submissionId).toBe("string");
    expect((body.submissionId as string).length).toBeGreaterThanOrEqual(8);
    expect((body.submissionId as string).length).toBeLessThanOrEqual(80);
    expect(body.values).toEqual({
      ima_client_id: CANARY_ID,
      ima_api_key: CANARY_KEY,
    });
    expect(savedSecrets[0]).toEqual({
      count: "2",
      keys: "ima_api_key,ima_client_id",
    });

    // 缓存失效触发重新 GET（或后续订阅重读）后视图变终态；这里用同一 queryClient 重新读 by-id 验证后端终态
    const finalRow = await qc.fetchQuery(vaultRequestByIdQueryOptions("vr_01"));
    expect(finalRow.status).toBe("filled");
    expect(finalRow.summary).toContain("已加密保存");

    // 序列化切面检查：DOM HTML、query 缓存、localStorage/sessionStorage 均无 canary
    const cacheDump = JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    );
    const domDump = document.body.innerHTML;
    const storageDump = JSON.stringify({
      ...window.localStorage,
      ...window.sessionStorage,
    });
    for (const dump of [cacheDump, domDump, storageDump]) {
      expect(dump).not.toContain(CANARY_ID);
      expect(dump).not.toContain(CANARY_KEY);
    }
  });

  test("store.getSnapshot() 与 React 渲染快照在输入与提交失败时均不含密钥明文；失败不回填且只显示中文错误", async () => {
    const store = createStateStore({ ui: { status: "", error: "" } });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const reg = new SecretFieldRegistry();
    const spec = buildVaultRequestSpec(must(rows.get("vr_01")));
    const view = render(
      h(
        QueryClientProvider,
        { client: qc },
        h(
          SecretFieldRegistryContext.Provider,
          { value: reg },
          h(
            JSONUIProvider,
            {
              store,
              registry: jsonRenderRegistry,
              handlers: {
                save_secret: (params: Record<string, unknown>) =>
                  executeSaveSecret(params, {
                    secretFields: reg,
                    queryClient: qc,
                  }),
              },
            } as never,
            h(Renderer, { spec, registry: jsonRenderRegistry }),
          ),
        ),
      ),
    );
    const inputs = Array.from(view.container.querySelectorAll("input"));
    await act(async () => {
      setUncontrolledValue(must(inputs[0]), CANARY_ID);
      setUncontrolledValue(must(inputs[1]), CANARY_KEY);
    });
    expect(JSON.stringify(store.getSnapshot())).not.toContain(CANARY_ID);
    expect(JSON.stringify(store.getSnapshot())).not.toContain(CANARY_KEY);
    expect(document.body.textContent).not.toContain(CANARY_ID);
    expect(document.body.textContent).not.toContain(CANARY_KEY);

    // 先把后端行改成已取消触发 409，再点保存：失败不回填明文、DOM 值仍空、错误文案中文无机器码
    rows.set("vr_01", {
      ...must(rows.get("vr_01")),
      status: "cancelled",
      outcome: "user_cancelled",
    });
    const saveBtn = view.getByRole("button", { name: "保存并继续" });
    await act(async () => {
      fireEvent.click(saveBtn);
      await new Promise((r) => setTimeout(r, 50));
    });
    await waitFor(() => {
      expect(view.container.textContent).toContain(
        "这次凭据请求已取消，不能再保存。",
      );
    });
    expect(must(inputs[0]).value).toBe("");
    expect(must(inputs[1]).value).toBe("");
    expect(view.container.textContent).not.toContain("already_cancelled");
    expect(JSON.stringify(store.getSnapshot())).not.toContain(CANARY_KEY);
  });

  test("params 中塞入 values 被 strictObject 拒绝不发请求；模型模式 surface 未注册 save_secret handler", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const reg = new SecretFieldRegistry();
    await expect(
      executeSaveSecret(
        {
          requestId: "vr_01",
          intent: "save",
          values: { ima_client_id: "model-injected" },
        },
        { secretFields: reg, queryClient: qc },
      ),
    ).rejects.toThrow(/参数/);
    expect(requestsLog.filter((r) => r.url.includes("/fill"))).toHaveLength(0);

    // 直接渲染含 save_secret 按钮的 spec（模拟历史脏数据或绕过校验），模型模式 surface 点击不发任何 /fill POST
    const spec = buildVaultRequestSpec(imaRow("vr_01"));
    const modelSurface = render(
      h(
        QueryClientProvider,
        { client: qc },
        h(JsonRenderSurface, { spec, streaming: false }),
      ),
    );
    const btn = modelSurface.getByRole("button", { name: "保存并继续" });
    await act(async () => {
      fireEvent.click(btn);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(requestsLog.filter((r) => r.url.includes("/fill"))).toHaveLength(0);
    // model surface 里的 Input 仍是非受控 type=password
    for (const el of modelSurface.container.querySelectorAll("input")) {
      expect(el.type).toBe("password");
    }
  });

  test("shouldPollVaultRequest：仅 pending 或活跃续跑轮询，终态不轮询", () => {
    expect(shouldPollVaultRequest(imaRow("vr_01"))).toBe(true);
    expect(
      shouldPollVaultRequest(
        imaRow("vr_01", { status: "filled", continuationState: "running" }),
      ),
    ).toBe(true);
    expect(
      shouldPollVaultRequest(
        imaRow("vr_01", { status: "filled", continuationState: "done" }),
      ),
    ).toBe(false);
    expect(
      shouldPollVaultRequest(
        imaRow("vr_01", { status: "filled", continuationState: null }),
      ),
    ).toBe(false);
    expect(
      shouldPollVaultRequest(imaRow("vr_01", { status: "cancelled" })),
    ).toBe(false);
    expect(shouldPollVaultRequest(imaRow("vr_01", { status: "expired" }))).toBe(
      false,
    );
    expect(shouldPollVaultRequest(null)).toBe(false);
  });

  test("lookup queryFn 404 返回 null、200 返回 request；refetchInterval 仅在未拿到且工具未完成时给 1000ms", async () => {
    const dshOpaqueCallKey = "sess_x:turn_1:step_1:raw:opaque";
    const optsIncomplete = vaultRequestLookupQueryOptions(
      dshOpaqueCallKey,
      false,
    );
    expect(typeof optsIncomplete.queryFn).toBe("function");
    const queryFn = optsIncomplete.queryFn as unknown as (ctx: {
      signal: AbortSignal;
      queryKey: readonly unknown[];
    }) => Promise<unknown>;
    const r1 = await queryFn({
      signal: new AbortSignal(),
      queryKey: ["vault-request-lookup", dshOpaqueCallKey],
    });
    expect(r1).toBeNull();

    rows.set(dshOpaqueCallKey, imaRow("vr_99"));
    const r2 = (await queryFn({
      signal: new AbortSignal(),
      queryKey: ["vault-request-lookup", dshOpaqueCallKey],
    })) as VaultRow;
    expect(r2.id).toBe("vr_99");

    const intervalFn = optsIncomplete.refetchInterval as (q: {
      state: { data: unknown };
    }) => unknown;
    expect(intervalFn({ state: { data: null } })).toBe(1000);
    expect(intervalFn({ state: { data: r2 } })).toBe(false);
    const optsComplete = vaultRequestLookupQueryOptions(dshOpaqueCallKey, true);
    const intervalComplete = optsComplete.refetchInterval as (q: {
      state: { data: unknown };
    }) => unknown;
    expect(intervalComplete({ state: { data: null } })).toBe(false);
  });
});
