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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";
import { ConversationProvider } from "../src/lib/conversations/conversation";
import { JsonRenderSurface } from "../src/lib/conversations/json-render-surface";
import { executeUpdateSetting } from "../src/lib/generative-ui/setting-actions";
import {
  getDesktopNotificationsEnabled,
  getNotificationExcerptEnabled,
} from "../src/lib/notifications/preferences";
import { setPrivacyMask } from "../src/lib/privacy-mask";

type HttpRecord = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
};

type FakeBackendState = {
  prefs: Record<string, unknown>;
  primaryAgentId: string | null;
  agentModels: Record<string, string>;
  scenarioRouting: Record<string, unknown>;
  composerEnabled: boolean;
  role: "admin" | "user";
  permissions?: string[];
  failNextPreferenceWrite: boolean;
  readbackMismatchKey: string | null;
  rejectAllPrefWrites: boolean;
  chatWrites: number;
};

const canarySecret = ["sk", "live", "9876543210abcdefXYZ9876543210"].join("-");
const _realFetch = globalThis.fetch;
let httpServer: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let state: FakeBackendState;
let httpLog: HttpRecord[] = [];
const initialGlobalFetch = globalThis.fetch;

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

function initialState(): FakeBackendState {
  return {
    prefs: {
      busySendMode: "smart",
      notificationFrequency: "every-reply",
      notificationSound: "soft-blip",
      messageListEmphasis: "agent",
      continueUnfinishedWork: false,
      mainBotId: null,
    },
    primaryAgentId: "bot_alpha",
    agentModels: { bot_alpha: "model-a" },
    scenarioRouting: {
      version: 1,
      scenarios: {
        chat: {
          model: "chat-model-x",
          effort: "high",
          fallbacks: ["chat-fb"],
          timeoutMs: 12_345,
          maxTokens: 8192,
          useAdaptive: false,
        },
        review: { model: "review-model-y" },
        vision: {
          model: "model-a",
          effort: "low",
          fallbacks: ["model-a"],
          timeoutMs: null,
          maxTokens: null,
          useAdaptive: true,
        },
      },
    },
    composerEnabled: false,
    role: "admin",
    chatWrites: 0,
    failNextPreferenceWrite: false,
    readbackMismatchKey: null,
    rejectAllPrefWrites: false,
  };
}

async function handleHttp(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  let body: Record<string, unknown> | null = null;
  if (method !== "GET" && method !== "HEAD") {
    body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
  }
  httpLog.push({ method, path, body });

  if (path.startsWith("/api/conversations")) {
    state.chatWrites += 1;
    return jsonHttp({ ok: true });
  }
  if (path === "/api/me" && method === "GET") {
    return jsonHttp({
      user: {
        id: "u1",
        email: "u1@example.com",
        role: state.role,
        permissions: state.permissions,
        onboarding: null,
      },
    });
  }
  if (path === "/api/models" && method === "GET") {
    return jsonHttp({
      models: [
        {
          id: "model-a",
          label: "模型 A",
          provider: "openai",
          supportsTools: true,
        },
        {
          id: "model-b",
          label: "模型 B",
          provider: "openai",
          supportsTools: true,
        },
        {
          id: "model-vision",
          label: "视觉模型",
          provider: "openai",
          supportsImages: true,
        },
        {
          id: "model-gone",
          label: "已下线模型",
          provider: "openai",
          available: false,
        },
      ],
      fetchedAt: Date.now(),
    });
  }
  if (path === "/api/settings/preferences") {
    if (method === "GET") {
      const copy = { ...state.prefs };
      if (state.readbackMismatchKey) {
        copy[state.readbackMismatchKey] = "__tampered_value__";
      }
      return jsonHttp({ preferences: copy });
    }
    if (method === "PATCH" && body) {
      if (state.rejectAllPrefWrites) {
        return jsonHttp(
          { error: "Internal Server Error", code: "upstream_timeout" },
          503,
        );
      }
      Object.assign(state.prefs, body);
      if (state.failNextPreferenceWrite) {
        state.failNextPreferenceWrite = false;
        // 模拟超时/网关 503：写入其实已落库，但响应报错
        return jsonHttp(
          { error: "upstream timeout", code: "upstream_timeout" },
          503,
        );
      }
      return jsonHttp({ preferences: { ...state.prefs } });
    }
  }
  if (path === "/api/settings/primary-agent") {
    if (method === "PUT" && body) {
      state.primaryAgentId = (body.agentId as string) ?? null;
      return jsonHttp({
        configuredAgentId: state.primaryAgentId,
        isPaused: false,
        primaryAgent: null,
        resolution: { status: "configured", fallbackUsed: false },
      });
    }
    if (method === "GET") {
      return jsonHttp({
        configuredAgentId: state.primaryAgentId,
        isPaused: false,
        primaryAgent: null,
        resolution: { status: "configured", fallbackUsed: false },
      });
    }
  }
  if (path.startsWith("/api/agents/") && path.endsWith("/model")) {
    const agentId = decodeURIComponent(
      path.slice("/api/agents/".length, -"/model".length),
    );
    if (method === "PUT" && body) {
      const m = String(body.model);
      if (!["model-a", "model-b", "model-vision"].includes(m)) {
        return jsonHttp({ error: "模型不存在", code: "model_not_found" }, 400);
      }
      state.agentModels[agentId] = m;
      return jsonHttp({ model: m });
    }
    if (method === "GET") {
      return jsonHttp({ model: state.agentModels[agentId] ?? null });
    }
  }
  if (path === "/api/admin/scenario-routing") {
    if (method === "GET") return jsonHttp(state.scenarioRouting);
    if (method === "PUT" && body) {
      if (state.role !== "admin") {
        return jsonHttp(
          { error: "Administrator access required.", code: "forbidden" },
          403,
        );
      }
      state.scenarioRouting = body;
      return jsonHttp(body);
    }
  }
  if (path === "/api/composer/settings") {
    if (method === "GET")
      return jsonHttp({ settings: { enabled: state.composerEnabled } });
    if (method === "PUT" && body) {
      state.composerEnabled = Boolean(body.enabled);
      return jsonHttp({
        settings: { enabled: state.composerEnabled },
      });
    }
  }
  return jsonHttp({ error: "未处理的测试路径" }, 404);
}

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
}

function ctx(queryClient: QueryClient, extra: Record<string, unknown> = {}) {
  return {
    queryClient,
    currentAgentId: "bot_alpha",
    actorIsAdmin: true,
    ...extra,
  };
}

beforeAll(() => {
  httpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handleHttp,
  });
  baseUrl = `http://127.0.0.1:${httpServer.port}`;
});

afterAll(() => {
  httpServer.stop(true);
});

beforeEach(() => {
  state = initialState();
  httpLog = [];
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
    const target = rawUrl.startsWith("/") ? `${baseUrl}${rawUrl}` : rawUrl;
    const headers: Record<string, string> = { ...(init?.headers ?? {}) };
    const cleanInit: RequestInit = { method: init?.method ?? "GET", headers };
    if (typeof init?.body === "string") cleanInit.body = init.body;
    return Bun.fetch(target, cleanInit);
  }) as unknown as typeof fetch;
  setPrivacyMask(false);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = initialGlobalFetch;
  setPrivacyMask(false);
  window.localStorage.clear();
});

describe("update_setting 12 项白名单：真实 HTTP 保存 + GET 回读", () => {
  test("busySendMode / notificationFrequency / notificationSound / messageListEmphasis 全枚举值逐一保存生效且 0 聊天写入", async () => {
    const qc = makeClient();
    const cases: Array<[string, unknown[]]> = [
      ["busySendMode", ["smart", "queue"]],
      ["notificationFrequency", ["every-reply", "task-complete", "muted"]],
      [
        "notificationSound",
        ["none", "soft-blip", "chime", "bell", "drop", "pulse"],
      ],
      ["messageListEmphasis", ["thread", "agent"]],
    ];
    for (const [key, values] of cases) {
      for (const value of values) {
        const out = await executeUpdateSetting(
          { settingKey: key, value },
          ctx(qc),
        );
        expect(out.value).toBe(value);
        expect(state.prefs[key]).toBe(value);
      }
    }
    const writes = httpLog.filter((r) => r.method === "PATCH");
    expect(writes).toHaveLength(13);
    expect(state.chatWrites).toBe(0);
    expect(httpLog.some((r) => r.path.startsWith("/api/conversations"))).toBe(
      false,
    );
  });

  test("布尔与指针项：continueUnfinishedWork / composerEnabled / mainBotId(string|null) / primaryAgentId", async () => {
    const qc = makeClient();
    for (const v of [true, false]) {
      await executeUpdateSetting(
        { settingKey: "continueUnfinishedWork", value: v },
        ctx(qc),
      );
      expect(state.prefs.continueUnfinishedWork).toBe(v);
      await executeUpdateSetting(
        { settingKey: "composerEnabled", value: v },
        ctx(qc),
      );
      expect(state.composerEnabled).toBe(v);
    }
    for (const v of ["bot_beta", null]) {
      await executeUpdateSetting(
        { settingKey: "mainBotId", value: v },
        ctx(qc),
      );
      expect(state.prefs.mainBotId).toBe(v);
    }
    await executeUpdateSetting(
      { settingKey: "primaryAgentId", value: "bot_gamma" },
      ctx(qc),
    );
    expect(state.primaryAgentId).toBe("bot_gamma");
    expect(state.chatWrites).toBe(0);
  });

  test("agentModel：模型目录存在校验、PUT + GET 回读一致、缓存失效；非法/下线模型与缺 agentId 拒绝", async () => {
    const qc = makeClient();
    const ok = await executeUpdateSetting(
      { settingKey: "agentModel", value: "model-b" },
      ctx(qc),
    );
    expect(ok.value).toBe("model-b");
    expect(state.agentModels.bot_alpha).toBe("model-b");

    const beforeWrites = httpLog.filter((r) => r.method === "PUT").length;
    for (const bad of ["model-not-exist", "model-gone", "bad model id", ""]) {
      await expect(
        executeUpdateSetting({ settingKey: "agentModel", value: bad }, ctx(qc)),
      ).rejects.toThrow();
    }
    expect(httpLog.filter((r) => r.method === "PUT").length).toBe(beforeWrites);
    await expect(
      executeUpdateSetting(
        { settingKey: "agentModel", value: "model-b" },
        ctx(qc, { currentAgentId: undefined }),
      ),
    ).rejects.toThrow(/机器人/);
  });

  test("visionScenarioModel：admin 开放且先 GET 合并保留 chat/review/vision 其它字段再 PUT，回读一致", async () => {
    const qc = makeClient();
    httpLog = [];
    const out = await executeUpdateSetting(
      { settingKey: "visionScenarioModel", value: "model-vision" },
      ctx(qc),
    );
    expect(out.value).toBe("model-vision");
    const put = httpLog.find(
      (r) => r.path === "/api/admin/scenario-routing" && r.method === "PUT",
    );
    expect(put !== undefined).toBe(true);
    const putReq = must(put);
    const firstGetIdx = httpLog.findIndex(
      (r) => r.path === "/api/admin/scenario-routing" && r.method === "GET",
    );
    const putIdx = httpLog.indexOf(putReq);
    expect(firstGetIdx).toBeGreaterThanOrEqual(0);
    expect(firstGetIdx).toBeLessThan(putIdx);
    const scenarios = (putReq.body?.scenarios ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    expect((scenarios.chat as { model: string }).model).toBe("chat-model-x");
    expect((scenarios.chat as { model: string }).model).toBe("chat-model-x");
    expect((scenarios.chat as { timeoutMs: number }).timeoutMs).toBe(12_345);
    expect((scenarios.review as { model: string }).model).toBe(
      "review-model-y",
    );
    expect((scenarios.vision as { model: string }).model).toBe("model-vision");
    expect((scenarios.vision as { effort: string }).effort).toBe("low");
  });

  test("visionScenarioModel 权限与协议拒绝：非 admin（缓存与真实 /api/me 两路）、非 openai 协议、目录外模型", async () => {
    const qc = makeClient();
    await expect(
      executeUpdateSetting(
        { settingKey: "visionScenarioModel", value: "model-vision" },
        ctx(qc, { actorIsAdmin: false }),
      ),
    ).rejects.toThrow(/管理员|机器人模型/);

    // 不显式传 actorIsAdmin，走真实 GET /api/me 返回 role=user
    const qc2 = makeClient();
    state.role = "user";
    await expect(
      executeUpdateSetting(
        { settingKey: "visionScenarioModel", value: "model-vision" },
        { queryClient: qc2 },
      ),
    ).rejects.toThrow(/管理员/);
    expect(httpLog.filter((r) => r.method === "PUT")).toHaveLength(0);

    // orgRole=member + permissions=[] 时即便 role=admin 也应拒绝（与服务端 hasPermission 一致）
    const qc3 = makeClient();
    state.role = "admin";
    state.permissions = ["settings.read"];
    await expect(
      executeUpdateSetting(
        { settingKey: "visionScenarioModel", value: "model-vision" },
        { queryClient: qc3 },
      ),
    ).rejects.toThrow(/管理员/);

    state.role = "admin";
    await expect(
      executeUpdateSetting(
        { settingKey: "visionScenarioModel", value: "model-vision" },
        ctx(qc, { connectionProvider: "anthropic" }),
      ),
    ).rejects.toThrow(/切换当前机器人模型|机器人模型/);
    await expect(
      executeUpdateSetting(
        { settingKey: "visionScenarioModel", value: "not-in-catalog" },
        ctx(qc),
      ),
    ).rejects.toThrow(/可用模型/);
    expect(httpLog.filter((r) => r.method === "PUT")).toHaveLength(0);
  });

  test("本地设备态：desktopNotificationsEnabled / notificationExcerptEnabled 真实 localStorage 读写与回读", async () => {
    const qc = makeClient();
    for (const v of [true, false]) {
      await executeUpdateSetting(
        { settingKey: "desktopNotificationsEnabled", value: v },
        ctx(qc),
      );
      expect(getDesktopNotificationsEnabled()).toBe(v);
      expect(
        window.localStorage.getItem("chisabot.desktop-notifications"),
      ).toBe(v ? "1" : "0");

      await executeUpdateSetting(
        { settingKey: "notificationExcerptEnabled", value: v },
        ctx(qc),
      );
      expect(getNotificationExcerptEnabled()).toBe(v);
      expect(window.localStorage.getItem("chisabot.notification-excerpt")).toBe(
        v ? "1" : "0",
      );
    }
    // 隐私遮罩开启时打开摘要：偏好已记但如实报错提示被遮罩
    setPrivacyMask(true);
    await expect(
      executeUpdateSetting(
        { settingKey: "notificationExcerptEnabled", value: true },
        ctx(qc),
      ),
    ).rejects.toThrow(/隐私遮罩/);
    expect(getNotificationExcerptEnabled()).toBe(true);
    // 本地设备态 0 次后端设置写请求
    expect(
      httpLog.filter((r) => r.method !== "GET" && r.path !== "/api/me"),
    ).toHaveLength(0);
  });

  test("每个白名单 key 的精确值 schema：错类型/超界/非法枚举一律拒绝且不发写请求", async () => {
    const qc = makeClient();
    const badCases: Array<[string, unknown]> = [
      ["busySendMode", "immediate"],
      ["busySendMode", 123],
      ["notificationFrequency", "always"],
      ["notificationSound", "airhorn"],
      ["messageListEmphasis", "bold"],
      ["continueUnfinishedWork", "true"],
      ["mainBotId", ""],
      ["primaryAgentId", ""],
      ["agentModel", true],
      ["visionScenarioModel", 1],
      ["composerEnabled", "on"],
      ["desktopNotificationsEnabled", 0],
      ["notificationExcerptEnabled", "false"],
    ];
    for (const [settingKey, value] of badCases) {
      await expect(
        executeUpdateSetting({ settingKey, value }, ctx(qc)),
      ).rejects.toThrow(/格式/);
    }
    expect(httpLog.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  test("回读不一致保护：GET 返回被并发篡改的值时不报已保存，抛中文不一致错误", async () => {
    const qc = makeClient();
    state.readbackMismatchKey = "busySendMode";
    await expect(
      executeUpdateSetting(
        { settingKey: "busySendMode", value: "queue" },
        ctx(qc),
      ),
    ).rejects.toThrow("保存后回读不一致，请重试。");
  });

  test("写入响应超时/503 但服务端已提交：先 GET 回读兜底核对一致则收敛成功；未提交则报中文错不谎报", async () => {
    const qc = makeClient();
    state.failNextPreferenceWrite = true;
    const out = await executeUpdateSetting(
      { settingKey: "busySendMode", value: "queue" },
      ctx(qc),
    );
    expect(out.value).toBe("queue");
    expect(state.prefs.busySendMode).toBe("queue");

    // 不提交的 503：须报错且不出现英文机器码
    state.rejectAllPrefWrites = true;
    let caught: unknown = null;
    try {
      await executeUpdateSetting(
        { settingKey: "busySendMode", value: "smart" },
        ctx(qc),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message.length).toBeGreaterThan(0);
    expect(/[a-zA-Z]/.test(message)).toBe(false);
    expect(message).not.toContain("upstream_timeout");
  });
});

describe("JsonRenderSurface 运行时拦截与原地反馈", () => {
  function renderSurface(
    spec: Record<string, unknown>,
    allowSystemSecretTemplate?: boolean,
  ) {
    const qc = makeClient();
    const asks: string[] = [];
    const view = render(
      h(
        QueryClientProvider,
        { client: qc },
        h(ConversationProvider, {
          ask: (t: string) => {
            asks.push(t);
          },
          children: h(JsonRenderSurface, {
            spec: spec as never,
            streaming: false,
            allowSystemSecretTemplate,
          }),
        }),
      ),
    );
    return { view, asks, qc };
  }

  test("send_message 疑似密钥文本硬拒绝发送且不打印 text；纯文字正常发送且不拼 includeState", async () => {
    const warns: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args);
    };
    try {
      const { view, asks } = renderSurface({
        root: "s",
        state: { form: { secret: canarySecret, note: "草稿" } },
        elements: {
          s: { type: "Stack", props: {}, children: ["b1", "b2"] },
          b1: {
            type: "Button",
            props: { label: "疑似密钥按钮" },
            on: {
              press: {
                action: "send_message",
                params: { text: canarySecret, includeState: "/form" },
              },
            },
          },
          b2: {
            type: "Button",
            props: { label: "普通意图按钮" },
            on: {
              press: {
                action: "send_message",
                params: { text: "我选方案 A", includeState: "/form" },
              },
            },
          },
        },
      });
      const buttons = Array.from(view.container.querySelectorAll("button"));
      expect(buttons.length).toBe(2);
      await act(async () => {
        fireEvent.click(must(buttons[0]));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(asks).toEqual([]);
      expect(JSON.stringify(warns)).not.toContain(canarySecret);

      await act(async () => {
        fireEvent.click(must(buttons[1]));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(asks).toEqual(["我选方案 A"]);
      expect(view.container.textContent).not.toContain(canarySecret);
    } finally {
      console.warn = origWarn;
    }
  });

  test("Button 同时带 update_setting 与 ask 时前端点击短路不触发 ask，且 onSuccess set 原地显示「已保存并生效」", async () => {
    const { view, asks } = renderSurface({
      root: "c",
      state: { ui: { status: "" } },
      elements: {
        c: {
          type: "Card",
          props: { title: "设置卡" },
          children: ["btn", "txt"],
        },
        btn: {
          type: "Button",
          props: { label: "开启输入辅助", ask: "请帮我开启输入辅助" },
          on: {
            press: {
              action: "update_setting",
              params: { settingKey: "composerEnabled", value: true },
              onSuccess: [{ set: { "/ui/status": "已保存并生效" } }],
              onError: [{ set: { "/ui/status": "$error.message" } }],
            },
          },
        },
        txt: {
          type: "Text",
          props: { text: { $state: "/ui/status" }, tone: "success" },
        },
      },
    });
    const btn = view.getByRole("button", { name: /开启输入辅助/ });
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => {
      expect(view.container.textContent).toContain("已保存并生效");
    });
    expect(state.composerEnabled).toBe(true);
    expect(asks).toEqual([]);
    expect(state.chatWrites).toBe(0);
  });
});
