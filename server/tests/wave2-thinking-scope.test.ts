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
  buildAgents,
  parseThreadTurnOverride,
  type RegisteredAgent,
  type RuntimeModel,
  setModelFallbackCatalog,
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

describe("Wave 2 · 服务端单会话思考深度白名单及权限校验", () => {
  test("parseThreadTurnOverride 严格放行合法思考深度枚举，拦截非法档位、夹带字段与原模型覆盖字段", () => {
    expect(parseThreadTurnOverride(undefined)).toBeNull();
    expect(parseThreadTurnOverride({})).toBeNull();
    expect(
      parseThreadTurnOverride({ chisabotThreadOverride: null }),
    ).toBeNull();

    for (const effort of [
      "default",
      "none",
      "low",
      "medium",
      "high",
    ] as const) {
      expect(
        parseThreadTurnOverride({
          chisabotThreadOverride: {
            reasoningEffort: effort,
          },
        }),
      ).toEqual({
        reasoningEffort: effort,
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

    // 严禁夹带未授权 endpoint / baseUrl / apiKey / userId 等属性（红线 5），
    // 以及已移除的单会话模型覆盖字段 model。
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
        reasoningEffort: "high",
        model: "openai/gpt-5",
      },
      {
        model: "openai/gpt-5",
      },
      {
        reasoningEffort: "high",
        endpoint: "https://evil.example.com",
      },
      {
        reasoningEffort: "high",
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
  });

  test("createConversationRoutes 端到端透传合法 reasoningEffort，并在入口拦截非法参数与旧模型覆盖字段", async () => {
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

    const resolver = createActorAgentResolver({
      loadAgents: async () => [builtInBot],
      model: baseModel,
      resolveModelApiKey: async () => "sk-trusted-gateway-key",
      resolveConnectionForAgent: async () => ({
        model: baseModel,
        apiKey: "sk-trusted-gateway-key",
      }),
    });

    const quotaCheckedActors: string[] = [];
    const routes = createConversationRoutes({
      backend,
      resolver,
      identifyActor: async () => TEST_ACTOR,
      checkQuota: async (actor) => {
        quotaCheckedActors.push(actor.id);
      },
    });

    const upstreamRequests: Array<{
      url: string;
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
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

    // 2. 旧版单会话模型覆盖字段 model 在路由入口直接 400 拒绝，零上游请求
    const legacyModelRes = await routes.request(
      "http://localhost/api/conversations/thread-sec-1/commands",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "bot-chat",
          input: {
            threadId: "thread-sec-1",
            runId: "run-legacy-model",
            state: {},
            tools: [],
            context: [],
            forwardedProps: {
              chisabotThreadOverride: {
                reasoningEffort: "high",
                model: "openai/gpt-5",
              },
            },
            messages: [{ id: "m-bad-2", role: "user", content: "测试" }],
          },
        }),
      },
    );
    expect(legacyModelRes.status).toBe(400);
    expect(await legacyModelRes.json()).toMatchObject({
      code: "invalid_thread_override",
    });
    expect(upstreamRequests.length).toBe(0);

    // 3. 合法单会话思考深度：完整流式跑通并精确透传至已登记网关连接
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
    expect(upstreamRequests.length).toBe(1);
    // 严格走服务端已登记的可信网关地址与密钥，模型保持 Bot 默认，只透传 reasoning_effort
    expect(upstreamRequests[0]?.url).toBe(
      "https://gateway.chisabot.example/v1/chat/completions",
    );
    expect(upstreamRequests[0]?.auth).toBe("Bearer sk-trusted-gateway-key");
    expect(upstreamRequests[0]?.body.model).toBe("grok-4.7");
    expect(upstreamRequests[0]?.body.reasoning_effort).toBe("high");
  });

  test("model-connection-proxy 与 Anthropic / DeepSeek 思考深度参数映射透传验证", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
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
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      capturedBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return buildOpenAiSseResponse("极快回复", "deepseek/deepseek-reasoner");
    }) as unknown as typeof fetch;

    const builtMap = await withThreadTurnOverride(
      { reasoningEffort: "none" },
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
