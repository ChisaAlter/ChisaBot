import { describe, expect, test } from "bun:test";
import { createModelCompleter } from "../src/routing/model";

/**
 * response_format 回归：路由类消费方要 JSON 约束；composer 的自由文本生成
 * （AI 建议/行内补全）绝不能带——强制 JSON 化让推理模型报错或产出 JSON 壳，
 * 补全解析恒空，功能静默死亡（实机验收发现，gpt-6.2-sol 直接回空体）。
 */
function endpoint(seen: { responseFormat?: unknown }[]) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { response_format?: unknown };
      seen.push({ responseFormat: body.response_format });
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    },
  });
  return server;
}

function completerFor(
  server: ReturnType<typeof endpoint>,
  responseFormat?: "json" | "text",
) {
  return createModelCompleter({
    model: { provider: "openai", defaultModel: "m" },
    resolveApiKey: async () => null,
    resolveConnection: async () => ({
      model: {
        provider: "openai",
        defaultModel: "m",
        baseUrl: server.url.origin,
        useApiKey: false,
      },
      apiKey: null,
    }),
    ...(responseFormat ? { responseFormat } : {}),
  });
}

describe("createModelCompleter response_format 分模式", () => {
  test("默认（路由类）带 response_format json_object", async () => {
    const seen: { responseFormat?: unknown }[] = [];
    const server = endpoint(seen);
    try {
      const text = await completerFor(server)("hi");
      expect(text).toBe("ok");
      expect(seen[0]?.responseFormat).toEqual({ type: "json_object" });
    } finally {
      server.stop(true);
    }
  });

  test('responseFormat "text"（composer 自由文本）不带 response_format', async () => {
    const seen: { responseFormat?: unknown }[] = [];
    const server = endpoint(seen);
    try {
      const text = await completerFor(server, "text")("hi");
      expect(text).toBe("ok");
      expect(seen[0]?.responseFormat).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});
