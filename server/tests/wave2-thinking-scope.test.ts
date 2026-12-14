import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { resolve } from "node:path";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { firstValueFrom, toArray } from "rxjs";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import type { AgentActor } from "../src/agents/profile-types";
import {
  authorizeThreadModelOverride,
  buildAgents,
  parseThreadTurnOverride,
  type RegisteredAgent,
  type RuntimeModel,
  setModelFallbackCatalog,
  standingRoleMessage,
  ThreadTurnOverrideError,
  withThreadTurnOverride,
} from "../src/conversation-runtime";
import { createModelConnectionProxy } from "../src/conversations/model-connection-proxy";
import { createConversationRoutes } from "../src/conversations/routes";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createLocalConversations } from "../src/local-conversations";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const realFetch = globalThis.fetch;

const TEST_ACTOR: AgentActor = {
  id: "u-chat-1",
  role: "user",
};

let handle: PgliteDatabaseHandle | null = null;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
  await handle.db.insert(users).values([
    {
      id: TEST_ACTOR.id,
      email: "u-chat-1@chisabot.local",
      name: "Chat Member",
    },
  ]);
}, 30_000);

afterEach(() => {
  globalThis.fetch = realFetch;
  setModelFallbackCatalog(async () => []);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await handle?.close();
  handle = null;
});

function buildOpenAiSseResponse(replyText: string, modelId = "openai/gpt-5") {
  const chunks = [
    `data: ${JSON.stringify({
      id: "chatcmpl-test-1",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: modelId,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: replyText },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-test-1",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(chunks, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Wave 2 · 服务端单会话思考深度与模型覆盖白名单及权限校验", () => {
  test("parseThreadTurnOverride 严格放行合法枚举与模型标识，拦截非法档位、外部 URL 与夹带字段", () => {
    expect(parseThreadTurnOverride(undefined)).toBeNull();
    expect(parseThreadTurnOverride({})).toBeNull();
    expect(
      parseThreadTurnOverride({ chisabotThreadOverride: null }),
    ).toBeNull();

    for (const effort of ["default", "none", "low", "medium", "high"] as const) {
      expect(
        parseThreadTurnOverride({
          chisabotThreadOverride: {
            reasoningEffort: effort,
            model: "openai/gpt-5",
          },
        }),
      ).toEqual({
        reasoningEffort: effort,
        model: "openai/gpt-5",
      });
    }

    // 非法思考深度枚举必须拒绝
    for (const invalidEffort of ["extreme", "auto", "ultra", "", 123, true]) {
      expect(() =>
        parseThreadTurnOverride({
          chisabotThreadOverride: { reasoningEffort: invalidEffort },
        }),
      ).toThrow(ThreadTurnOverrideError);
    }

    // 严禁夹带未授权 endpoint / baseUrl / apiKey / userId 等属性（红线 5）
    for (const extraPayload of [
      {
        reasoningEffort: "high",
        baseUrl: "https://evil.example.com/v1",
      },
      {
        reasoningEffort: "low",
        apiKey: "sk-attacker-key",
      },
      {
        model: "openai/gpt-5",
        endpoint: "https://evil.example.com",
      },
      {
        model: "openai/gpt-5",
        userId: "u-admin",
      },
    ]) {
      try {
        parseThreadTurnOverride({ chisabotThreadOverride: extraPayload });
        throw new Error("Expected ThreadTurnOverrideError");
      } catch (error) {
        expect(error).toBeInstanceOf(ThreadTurnOverrideError);
        expect((error as ThreadTurnOverrideError).status).toBe(400);
        expect((error as ThreadTurnOverrideError).code).toBe(
          "invalid_thread_override",
        );
      }
    }

    // 严禁外部 URL、协议头、路径穿越、凭据或控制字符伪装成 model ID
    for (const badModel of [
      "https://evil.example.com/v1/models",
      "http://127.0.0.1:11434/api",
      "openai/../secret",
      "user:pass@openai/gpt-5",
      "openai/gpt-5?api_key=1",
      "/openai/gpt-5",
      "openai/gpt-5/",
      "openai//gpt-5",
      "openai/gpt-5\nAuthorization: Bearer x",
      "",
      " openai/gpt-5 ",
    ]) {
      try {
        parseThreadTurnOverride({
          chisabotThreadOverride: { model: badModel },
        });
        throw new Error(`Expected bad model to fail: ${badModel}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ThreadTurnOverrideError);
        expect((error as ThreadTurnOverrideError).status).toBe(400);
        expect((error as ThreadTurnOverrideError).code).toBe(
          "invalid_thread_model",
        );
      }
    }
  });

  test("authorizeThreadModelOverride 严格按认证用户可用模型目录与配额准入拦截未授权模型", async () => {
    // 默认空目录必须 Fail-Closed 拒绝
    await expect(
      authorizeThreadModelOverride({
        actor: TEST_ACTOR,
        agentId: "bot-1",
        model: "openai/gpt-5",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "unauthorized_thread_model",
    });

    // 模型密钥未配置（configured: false）时拒绝
    await expect(
      authorizeThreadModelOverride({
        actor: TEST_ACTOR,
        agentId: "bot-1",
        model: "openai/gpt-5",
        listAvailableModels: async () => ({
          configured: false,
          models: [],
        }),
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "model_catalog_unconfigured",
    });

    // 不在当前可用目录内的模型 ID 立即 403 拒绝
    await expect(
      authorizeThreadModelOverride({
        actor: TEST_ACTOR,
        agentId: "bot-1",
        model: "private/unlisted-opus",
        listAvailableModels: async () => ({
          models: [{ id: "grok-4.7" }, { id: "openai/gpt-5" }],
        }),
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "unauthorized_thread_model",
    });

    // 在目录内但配额准入拒绝时，按配额错误拦截
    await expect(
      authorizeThreadModelOverride({
        actor: TEST_ACTOR,
        agentId: "bot-1",
        model: "openai/gpt-5",
        listAvailableModels: async () => ({
          models: [{ id: "openai/gpt-5" }],
        }),
        admitModelForActor: async ({ actor, model }) => {
          throw new ThreadTurnOverrideError(
            `用户 ${actor.id} 对模型 ${model} 的配额已达上限。`,
            429,
            "model_quota_exceeded",
          );
        },
      }),
    ).rejects.toMatchObject({
      status: 429,
      code: "model_quota_exceeded",
    });

    // 目录与配额均合法时顺利放行
    let admittedModel = "";
    await authorizeThreadModelOverride({
      actor: TEST_ACTOR,
      agentId: "bot-1",
      model: "openai/gpt-5",
      listAvailableModels: async () => ({
        models: [{ id: "grok-4.7" }, { id: "openai/gpt-5" }],
      }),
      admitModelForActor: async ({ model }) => {
        admittedModel = model;
      },
    });
    expect(admittedModel).toBe("openai/gpt-5");
  });

  test("createConversationRoutes 端到端透传合法 reasoningEffort 与单会话模型覆盖，并在入口拦截非法/未授权请求", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const backend = await createLocalConversations(handle.db);

    const baseModel: RuntimeModel = {
      provider: "openai",
      baseUrl: "https://gateway.chisabot.example/v1",
      defaultModel: "grok-4.7",
      useApiKey: true,
    };

    const builtInBot: RegisteredAgent = {
      id: "bot-chat",
      name: "对话助手",
      type: "built_in",
      systemPrompt: "你是一个严谨的助手。",
      model: "grok-4.7",
    };

    const remoteBot: RegisteredAgent = {
      id: "bot-remote",
      name: "外部远端助手",
      type: "remote_ag_ui",
      endpoint: "https://remote-agent.chisabot.example/ag-ui",
      standingMessage: standingRoleMessage({
        id: "bot-remote",
        name: "外部远端助手",
        title: "外部服务",
        roleDescription: "处理外部请求",
      }),
    };

    const resolvedOverrides: Array<string | null | undefined> = [];
    const resolver = createActorAgentResolver({
      loadAgents: async () => [builtInBot, remoteBot],
      model: baseModel,
      resolveModelApiKey: async () => "sk-trusted-gateway-key",
      resolveConnectionForAgent: async (_agentId, modelOverride) => {
        resolvedOverrides.push(modelOverride);
        return {
          model: {
            ...baseModel,
            defaultModel: modelOverride ?? "grok-4.7",
          },
          apiKey: "sk-trusted-gateway-key",
        };
      },
    });

    const quotaCheckedActors: string[] = [];
    const routes = createConversationRoutes({
      backend,
      resolver,
      identifyActor: async () => TEST_ACTOR,
      checkQuota: async (actor) => {
        quotaCheckedActors.push(actor.id);
      },
      listAvailableModels: async () => ({
        models: [
          { id: "grok-4.7", supportsTools: true },
          { id: "openai/gpt-5", supportsTools: true },
          { id: "deepseek/deepseek-reasoner", supportsTools: true },
        ],
      }),
    });

    const upstreamRequests: Array<{
      url: string;
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const rawBody =
        typeof init?.body === "string"
          ? init.body
          : input instanceof Request
            ? await input.text()
            : "{}";
      const parsedBody = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      upstreamRequests.push({
        url,
        auth: headers.get("authorization"),
        body: parsedBody,
      });
      return buildOpenAiSseResponse(
        "已按深度思考回复",
        String(parsedBody.model ?? "grok-4.7"),
      );
    }) as unknown as typeof fetch;

    // 1. 非法 reasoningEffort 在路由入口直接返回 400，零上游请求
    const badEffortRes = await routes.request(
      "http://localhost/api/conversations/thread-sec-1/commands",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "bot-chat",
          input: {
            threadId: "thread-sec-1",
            runId: "run-bad-effort",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "super-max-illegal",
              },
            },
            messages: [{ id: "m-bad-1", role: "user", content: "测试" }],
          },
        }),
      },
    );
    expect(badEffortRes.status).toBe(400);
    expect(await badEffortRes.json()).toMatchObject({
      code: "invalid_reasoning_effort",
    });
    expect(upstreamRequests.length).toBe(0);

    // 2. 未在可用模型目录授权的 model ID 在路由入口直接返回 403，零上游请求
    const unauthModelRes = await routes.request(
      "http://localhost/api/conversations/thread-sec-1/commands",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "bot-chat",
          input: {
            threadId: "thread-sec-1",
            runId: "run-unauth-model",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "high",
                model: "internal/unlisted-admin-model",
              },
            },
            messages: [{ id: "m-bad-2", role: "user", content: "测试" }],
          },
        }),
      },
    );
    expect(unauthModelRes.status).toBe(403);
    expect(await unauthModelRes.json()).toMatchObject({
      code: "unauthorized_thread_model",
    });
    expect(upstreamRequests.length).toBe(0);

    // 3. 外部 remote_ag_ui 机器人拒绝单会话模型覆盖（409）
    const remoteOverrideRes = await routes.request(
      "http://localhost/api/conversations/thread-remote-1/commands",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "bot-remote",
          input: {
            threadId: "thread-remote-1",
            runId: "run-remote-override",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "low",
                model: "openai/gpt-5",
              },
            },
            messages: [{ id: "m-rem-1", role: "user", content: "测试" }],
          },
        }),
      },
    );
    expect(remoteOverrideRes.status).toBe(409);
    expect(await remoteOverrideRes.json()).toMatchObject({
      code: "remote_agent_model_override_unsupported",
    });
    expect(upstreamRequests.length).toBe(0);

    // 4. 合法单会话思考深度 + 已授权单会话模型覆盖：完整流式跑通并精确透传至已登记网关连接
    const validRes = await routes.request(
      "http://localhost/api/conversations/thread-valid-1/commands",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({
          agentId: "bot-chat",
          input: {
            threadId: "thread-valid-1",
            runId: "run-valid-1",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "high",
                model: "openai/gpt-5",
              },
            },
            messages: [
              { id: "m-ok-1", role: "user", content: "请用深度思考解答" },
            ],
          },
        }),
      },
    );
    expect(validRes.status).toBe(200);
    const sseText = await validRes.text();
    expect(sseText).toContain("RUN_FINISHED");
    expect(sseText).toContain("已按深度思考回复");

    expect(quotaCheckedActors).toContain(TEST_ACTOR.id);
    expect(resolvedOverrides).toContain("openai/gpt-5");
    expect(upstreamRequests.length).toBe(1);
    // 严格走服务端已登记的可信网关地址与密钥，且携带覆盖后的 model 与 reasoning_effort
    expect(upstreamRequests[0]?.url).toBe(
      "https://gateway.chisabot.example/v1/chat/completions",
    );
    expect(upstreamRequests[0]?.auth).toBe("Bearer sk-trusted-gateway-key");
    expect(upstreamRequests[0]?.body.model).toBe("openai/gpt-5");
    expect(upstreamRequests[0]?.body.reasoning_effort).toBe("high");
  });

  test("model-connection-proxy 与 Anthropic / DeepSeek 思考深度参数映射透传验证", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return new Response(
        JSON.stringify({
          id: "msg-1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    const abort = new AbortController();
    const proxy = createModelConnectionProxy(
      {
        provider: "anthropic",
        baseUrl: "https://anthropic.chisabot.example",
        apiKey: "sk-ant-trusted",
      },
      ["claude-sonnet-4-5"],
      [],
      abort.signal,
      {
        reasoningEffort: "medium",
      },
    );

    const response = await proxy(
      {
        model: "claude-sonnet-4-5",
        max_tokens: 16_384,
        messages: [{ role: "user", content: "分析这个问题" }],
      },
      abort.signal,
    );
    expect(response.status).toBe(200);
    expect(capturedBodies.length).toBe(1);
    expect(capturedBodies[0]?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 6144,
    });
    expect(capturedBodies[0]?.reasoning_effort).toBeUndefined();

    // 同时验证 BuiltInAgent 直接通过 withThreadTurnOverride 跑 DeepSeek 模型时同时注入 reasoning_effort 与 thinking
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return buildOpenAiSseResponse("极快回复", "deepseek/deepseek-reasoner");
    }) as unknown as typeof fetch;

    const builtMap = await withThreadTurnOverride(
      { reasoningEffort: "none", model: "deepseek/deepseek-reasoner" },
      () =>
        buildAgents(
          [
            {
              id: "bot-ds",
              name: "DeepSeek 助手",
              type: "built_in",
              systemPrompt: "简洁回答。",
            },
          ],
          {
            provider: "openai",
            baseUrl: "https://gateway.chisabot.example/v1",
            defaultModel: "deepseek/deepseek-reasoner",
          },
          "sk-ds",
        ),
    );
    const dsAgent = builtMap["bot-ds"];
    expect(dsAgent).toBeDefined();
    if (dsAgent) {
      const cloned: AbstractAgent = dsAgent.clone() as AbstractAgent;
      const events: BaseEvent[] = await firstValueFrom(
        cloned
          .run({
            threadId: "thread-ds-1",
            runId: "run-ds-1",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "none",
                model: "deepseek/deepseek-reasoner",
              },
            },
            messages: [{ id: "u-ds-1", role: "user", content: "快速回答" }],
          })
          .pipe(toArray()),
      );
      expect(events.some((e: BaseEvent) => e.type === "RUN_FINISHED")).toBe(
        true,
      );
    }
    expect(capturedBodies[1]?.reasoning_effort).toBe("none");
    expect(capturedBodies[1]?.thinking).toEqual({ type: "disabled" });
  });
});
