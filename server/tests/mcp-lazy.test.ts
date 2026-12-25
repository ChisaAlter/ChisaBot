import { describe, expect, test } from "bun:test";
import { NoSuchToolError } from "ai";
import { z } from "zod";
import { resolveTurnContext } from "../../shared/turn-context";
import { compileTurnPrompt } from "../src/agents/prompt-compiler";
import { builtInAgentConfiguration } from "../src/conversation-runtime";
import { createModelConnectionProxy } from "../src/conversations/model-connection-proxy";
import {
  buildMcpCatalog,
  createMcpDirectCallRepair,
  createMcpLazyRequestTransform,
  foldMcpToolsForModel,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOL_NAME,
} from "../src/plugins/mcp-lazy";
import { normalizeToolResultText } from "../src/plugins/tool-result-normalize";
import { compactToolSchema } from "../src/plugins/tool-schema-compact";
import {
  type GrantedTool,
  grantedToolGuidance,
  parametersFor,
  REFUSAL_MARKER,
} from "../src/plugins/tools";

function mcpTool(
  server: string,
  name: string,
  options: {
    description?: string;
    schema?: Record<string, unknown>;
    execute?: GrantedTool["execute"];
  } = {},
): GrantedTool {
  return {
    name: `mcp__${server}__${name}`,
    ref: `${server}/${name}`,
    description: options.description ?? `${server} ${name}`,
    parameters: parametersFor(
      options.schema ?? {
        type: "object",
        properties: { q: { type: "string", title: "Q" } },
        required: ["q"],
      },
    ),
    effect: "read",
    execute:
      options.execute ??
      (async (args) => `called ${server}/${name} ${JSON.stringify(args)}`),
  };
}

function plainTool(name: string, ref: string): GrantedTool {
  return {
    name,
    ref,
    description: name,
    parameters: z.object({}),
    execute: async () => "ok",
  };
}

describe("MCP schema lazy loading", () => {
  test("folds external MCP tools, keeps builtins and non-MCP tools, and adds mcp_search/mcp_call", () => {
    const tools = [
      plainTool("web_search", "web/web_search"),
      plainTool("mcp__chisabot__internal", "chisabot/internal"),
      mcpTool("github", "list_issues"),
      mcpTool("github", "create_issue"),
      mcpTool("notion", "search"),
    ];
    const folded = foldMcpToolsForModel(tools);
    expect(folded.active).toBe(true);
    expect(folded.offered.map((tool) => tool.name)).toEqual([
      "web_search",
      "mcp__chisabot__internal",
      MCP_SEARCH_TOOL_NAME,
      MCP_CALL_TOOL_NAME,
    ]);
    expect(folded.folded.map((tool) => tool.name)).toEqual([
      "mcp__github__list_issues",
      "mcp__github__create_issue",
      "mcp__notion__search",
    ]);
    expect(folded.catalog).toContain("- github: create_issue, list_issues");
    expect(folded.catalog).toContain("- notion: search");
    expect(folded.catalog).toContain("mcp_search");
    expect(folded.catalog).toContain("mcp_call");
    expect(folded.resolve("mcp__github__list_issues")?.ref).toBe(
      "github/list_issues",
    );
    expect(folded.resolve("github/list_issues")?.name).toBe(
      "mcp__github__list_issues",
    );
    expect(folded.resolve("list_issues")?.name).toBe(
      "mcp__github__list_issues",
    );
    expect(folded.resolve("github__list_issues")?.name).toBe(
      "mcp__github__list_issues",
    );
    expect(folded.resolve("missing")).toBeUndefined();
  });

  test("is idempotent, deterministic across input order, and inactive without MCP tools", () => {
    const a = mcpTool("zeta", "b");
    const b = mcpTool("alpha", "y");
    const c = mcpTool("alpha", "x");
    const base = [plainTool("web_search", "web/web_search")];
    const first = foldMcpToolsForModel([...base, a, b, c]);
    const lazyTools = first.offered.filter(
      (tool) =>
        tool.name === MCP_SEARCH_TOOL_NAME || tool.name === MCP_CALL_TOOL_NAME,
    );
    const second = foldMcpToolsForModel([...base, a, b, c, ...lazyTools]);
    expect(second.active).toBe(true);
    expect(second.offered.map((tool) => tool.name)).toEqual(
      first.offered.map((tool) => tool.name),
    );
    expect(second.catalog).toBe(first.catalog);

    const alreadyFolded = foldMcpToolsForModel(first.offered);
    expect(alreadyFolded.active).toBe(true);
    expect(alreadyFolded.offered.map((tool) => tool.name)).toEqual(
      first.offered.map((tool) => tool.name),
    );

    const reordered = foldMcpToolsForModel([...base, c, a, b]);
    expect(reordered.catalog).toBe(first.catalog);
    expect(reordered.offered.map((tool) => tool.name)).toEqual(
      first.offered.map((tool) => tool.name),
    );

    const none = foldMcpToolsForModel(base);
    expect(none.active).toBe(false);
    expect(none.offered.map((tool) => tool.name)).toEqual(["web_search"]);
    expect(none.catalog).toBe("");

    const conflict = foldMcpToolsForModel([
      ...base,
      plainTool(MCP_SEARCH_TOOL_NAME, "custom/mcp_search"),
      a,
    ]);
    expect(conflict.active).toBe(false);
    expect(conflict.offered.map((tool) => tool.name)).toContain("mcp__zeta__b");
  });

  test("catalog caps each server at 12 tools and lists the remainder", () => {
    const tools = Array.from({ length: 15 }, (_, index) =>
      mcpTool("big", `tool_${String(index).padStart(2, "0")}`),
    );
    const catalog = buildMcpCatalog(tools);
    expect(catalog).toContain("tool_00");
    expect(catalog).toContain("tool_11");
    expect(catalog).not.toContain("tool_12");
    expect(catalog).toContain("(+3 more)");
  });

  test("mcp_search finds by server, query, or exact names and returns compact schemas", async () => {
    const tools = [
      mcpTool("github", "list_issues", {
        description: "List repository issues",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            repo: { type: "string", title: "Repo" },
            state: { type: "string", enum: ["open", "closed"] },
          },
          required: ["repo"],
        },
      }),
      mcpTool("github", "create_issue", {
        description: "Create a repository issue",
      }),
      mcpTool("notion", "search", { description: "Search notion pages" }),
    ];
    const folded = foldMcpToolsForModel(tools);
    const search = folded.searchTool;
    expect(search).toBeDefined();

    const byServer = String(await search?.execute({ server: "github" }));
    expect(byServer).toContain("mcp__github__list_issues");
    expect(byServer).toContain("mcp__github__create_issue");
    expect(byServer).not.toContain("mcp__notion__search");

    const byQuery = String(await search?.execute({ query: "issue" }));
    expect(byQuery).toContain("mcp__github__list_issues");
    expect(byQuery).toContain("mcp__github__create_issue");
    expect(byQuery).not.toContain("mcp__notion__search");

    const byNames = String(
      await search?.execute({ names: ["list_issues", "notion/search"] }),
    );
    expect(byNames).toContain("mcp__github__list_issues");
    expect(byNames).toContain("mcp__notion__search");
    expect(byNames).toContain('"enum":["open","closed"]');
    expect(byNames).not.toContain("$schema");
    expect(byNames).not.toContain('"title":"Repo"');

    const missing = String(await search?.execute({ names: ["nope"] }));
    expect(missing).toContain("未找到匹配的 MCP 工具");
    expect(missing).toContain("github, notion");

    const catalog = String(await search?.execute({}));
    expect(catalog).toContain("已授权 MCP 工具目录");

    const aborted = new AbortController();
    aborted.abort();
    expect(
      String(
        await search?.execute({ server: "github" }, { signal: aborted.signal }),
      ),
    ).toContain(REFUSAL_MARKER);
  });

  test("mcp_call invokes the original executor with validated args and returns schema hints", async () => {
    const calls: unknown[] = [];
    const tools = [
      mcpTool("github", "list_issues", {
        execute: async (args) => {
          calls.push(args);
          return `issues:${JSON.stringify(args)}`;
        },
      }),
      mcpTool("github", "refuse_me", {
        execute: async () => `${REFUSAL_MARKER} policy denied`,
      }),
    ];
    const folded = foldMcpToolsForModel(tools);
    const call = folded.callTool;
    expect(call).toBeDefined();

    expect(
      String(
        await call?.execute({
          name: "mcp__github__list_issues",
          arguments: { q: "bug" },
        }),
      ),
    ).toBe('issues:{"q":"bug"}');
    expect(calls).toEqual([{ q: "bug" }]);

    expect(
      String(
        await call?.execute({
          name: "github/list_issues",
          arguments: '{"q":"json"}',
        }),
      ),
    ).toBe('issues:{"q":"json"}');

    expect(
      String(
        await call?.execute({ name: "list_issues", arguments: { q: "short" } }),
      ),
    ).toBe('issues:{"q":"short"}');

    const invalid = String(
      await call?.execute({ name: "mcp__github__list_issues", arguments: {} }),
    );
    expect(invalid).toContain("参数不符合");
    expect(invalid).toContain("期望 schema");
    expect(invalid).toContain('"required":["q"]');

    const unknown = String(
      await call?.execute({ name: "mcp__github__missing", arguments: {} }),
    );
    expect(unknown).toContain("未找到 MCP 工具");
    expect(unknown).toContain("github");

    expect(
      String(
        await call?.execute({
          name: "mcp__github__refuse_me",
          arguments: { q: "x" },
        }),
      ),
    ).toBe(`${REFUSAL_MARKER} policy denied`);

    const aborted = new AbortController();
    aborted.abort();
    expect(
      String(
        await call?.execute(
          { name: "mcp__github__list_issues", arguments: { q: "x" } },
          { signal: aborted.signal },
        ),
      ),
    ).toContain(REFUSAL_MARKER);
  });

  test("direct-call repair routes remembered mcp__* calls through mcp_call", async () => {
    const folded = foldMcpToolsForModel([mcpTool("github", "list_issues")]);
    const repair = createMcpDirectCallRepair(folded);
    const repaired = await repair({
      toolCall: {
        toolCallId: "call_1",
        toolName: "mcp__github__list_issues",
        input: '{"q":"bug"}',
      },
      error: new NoSuchToolError({ toolName: "mcp__github__list_issues" }),
    });
    expect(repaired).toEqual({
      type: "tool-call",
      toolCallId: "call_1",
      toolName: MCP_CALL_TOOL_NAME,
      input: JSON.stringify({
        name: "mcp__github__list_issues",
        arguments: { q: "bug" },
      }),
    });

    expect(
      await repair({
        toolCall: {
          toolCallId: "call_2",
          toolName: "mcp__github__missing",
          input: "{}",
        },
        error: new NoSuchToolError({ toolName: "mcp__github__missing" }),
      }),
    ).toBeNull();

    expect(
      await repair({
        toolCall: {
          toolCallId: "call_3",
          toolName: "mcp__github__list_issues",
          input: "not-json",
        },
        error: new NoSuchToolError({ toolName: "mcp__github__list_issues" }),
      }),
    ).toBeNull();

    expect(
      await repair({
        toolCall: {
          toolCallId: "call_4",
          toolName: "mcp__github__list_issues",
          input: "{}",
        },
        error: new Error("other"),
      }),
    ).toBeNull();
  });

  test("request transform folds OpenAI and Anthropic tool lists and keeps one canonical lazy pair", () => {
    const folded = foldMcpToolsForModel([
      plainTool("web_search", "web/web_search"),
      mcpTool("github", "list_issues"),
    ]);
    const transform = createMcpLazyRequestTransform(folded);

    const openAi = transform({
      model: "gpt-test",
      tools: [
        {
          type: "function",
          function: { name: "web_search", parameters: { type: "object" } },
        },
        {
          type: "function",
          function: {
            name: "mcp__github__list_issues",
            parameters: { type: "object" },
          },
        },
        {
          type: "function",
          function: {
            name: MCP_SEARCH_TOOL_NAME,
            parameters: { type: "object" },
          },
        },
        {
          type: "function",
          function: {
            name: MCP_CALL_TOOL_NAME,
            parameters: { type: "object" },
          },
        },
      ],
    });
    const openAiNames = (openAi.tools as { function: { name: string } }[]).map(
      (tool) => tool.function.name,
    );
    expect(openAiNames).toEqual([
      "web_search",
      MCP_SEARCH_TOOL_NAME,
      MCP_CALL_TOOL_NAME,
    ]);
    const openAiSearch = (
      openAi.tools as { function: { name: string; parameters: unknown } }[]
    ).find((tool) => tool.function.name === MCP_SEARCH_TOOL_NAME);
    expect(JSON.stringify(openAiSearch?.function.parameters)).toContain(
      '"server"',
    );

    const anthropic = transform({
      model: "claude-test",
      tools: [
        { name: "web_search", input_schema: { type: "object" } },
        { name: "mcp__github__list_issues", input_schema: { type: "object" } },
        { name: MCP_SEARCH_TOOL_NAME, input_schema: { type: "object" } },
        { name: MCP_CALL_TOOL_NAME, input_schema: { type: "object" } },
      ],
    });
    const anthropicNames = (anthropic.tools as { name: string }[]).map(
      (tool) => tool.name,
    );
    expect(anthropicNames).toEqual([
      "web_search",
      MCP_SEARCH_TOOL_NAME,
      MCP_CALL_TOOL_NAME,
    ]);

    const untouched = { model: "gpt-test", messages: [] };
    expect(transform(untouched)).toBe(untouched);
  });

  test("grantedToolGuidance lazy mode sorts, caps, and hints without changing default output", () => {
    const tools = [
      ...Array.from({ length: 15 }, (_, index) =>
        mcpTool("big", `tool_${String(index).padStart(2, "0")}`),
      ),
      mcpTool("github", "list_issues"),
    ];
    const lazy = grantedToolGuidance(tools, [], { mcpLazy: true });
    expect(lazy).toContain("- big: tool_00");
    expect(lazy).toContain("(+3 more)");
    expect(lazy).not.toContain("tool_12");
    expect(lazy).toContain("mcp_search");
    expect(lazy).toContain("mcp_call");
    expect(lazy.indexOf("- big:")).toBeLessThan(lazy.indexOf("- github:"));

    const eager = grantedToolGuidance(tools, []);
    expect(eager).toContain("tool_14");
    expect(eager).not.toContain("(+3 more)");
    expect(eager).not.toContain("mcp_search");
  });

  test("builtInAgentConfiguration folds MCP schemas into the prompt and tool list", () => {
    const tools = [
      plainTool("web_search", "web/web_search"),
      mcpTool("github", "list_issues"),
      mcpTool("github", "create_issue"),
    ];
    const configured = builtInAgentConfiguration(
      {
        id: "bot-1",
        name: "Bot",
        systemPrompt: "",
        persona: null,
      } as never,
      { provider: "openai", defaultModel: "gpt-test", useApiKey: false },
      null,
      tools,
    );
    expect("prompt" in configured && configured.prompt).toContain(
      "以下外部系统已通过用户授权连接",
    );
    expect("prompt" in configured && configured.prompt).toContain(
      "- github: create_issue, list_issues",
    );
    expect("prompt" in configured && configured.prompt).toContain(
      "已按需折叠 MCP 工具 schema",
    );
    expect("tools" in configured && configured.tools).toBeDefined();
    if (!("tools" in configured) || !configured.tools) {
      throw new Error("expected tools");
    }
    const names = configured.tools.map((tool) => tool.name);
    expect(names).toContain("web_search");
    expect(names).toContain(MCP_SEARCH_TOOL_NAME);
    expect(names).toContain(MCP_CALL_TOOL_NAME);
    expect(names).not.toContain("mcp__github__list_issues");
    expect(configured.repairToolCall).toBeDefined();
  });

  test("compileTurnPrompt keeps the prefix byte-identical across MCP order and shrinks toolDefsChars", () => {
    const bigSchema = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [
          `field_${index}`,
          {
            type: "string",
            title: `Field ${index}`,
            description: `Long description for field ${index} `.repeat(4),
          },
        ]),
      ),
      required: ["field_0"],
    };
    const githubA = mcpTool("github", "list_issues", { schema: bigSchema });
    const githubB = mcpTool("github", "create_issue", { schema: bigSchema });
    const notion = mcpTool("notion", "search", { schema: bigSchema });
    const base = [plainTool("web_search", "web/web_search")];
    const turnContext = resolveTurnContext({ conversationId: "web-direct" });
    const compile = (tools: GrantedTool[], mcpLazy: boolean) => {
      const modelTools = mcpLazy ? foldMcpToolsForModel(tools).offered : tools;
      return compileTurnPrompt({
        turnContext,
        bot: { name: "Bot", modelId: "gpt-test" },
        tools: modelTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          ref: tool.ref,
        })),
        capabilities: {
          grantedToolGuidance: grantedToolGuidance(tools, [], { mcpLazy }),
        },
      });
    };
    const eager = compile([...base, githubA, githubB, notion], false);
    const lazyA = compile([...base, githubA, githubB, notion], true);
    const lazyB = compile([...base, notion, githubB, githubA], true);
    expect(lazyA.toolDefsChars).toBeLessThan(eager.toolDefsChars);
    expect(lazyA.sha256).toBe(lazyB.sha256);
    expect(lazyA.systemPrompt).toContain("已按需折叠 MCP 工具 schema");
    expect(lazyA.systemPrompt).toContain("- github: create_issue, list_issues");
    expect(lazyA.systemPrompt).toContain("- notion: search");
  });

  test("model connection proxy applies transformRequest before forwarding", async () => {
    const seen: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        seen.push((await req.json()) as Record<string, unknown>);
        return Response.json({
          id: "chatcmpl_1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      },
    });
    try {
      const folded = foldMcpToolsForModel([
        plainTool("web_search", "web/web_search"),
        mcpTool("github", "list_issues"),
      ]);
      const abort = new AbortController();
      const proxy = createModelConnectionProxy(
        {
          provider: "openai",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          apiKey: "sk-test",
        },
        ["gpt-test"],
        [
          "web_search",
          "mcp__github__list_issues",
          MCP_SEARCH_TOOL_NAME,
          MCP_CALL_TOOL_NAME,
        ],
        abort.signal,
        { transformRequest: createMcpLazyRequestTransform(folded) },
      );
      const response = await proxy(
        {
          model: "gpt-test",
          messages: [{ role: "user", content: "hi" }],
          tools: [
            {
              type: "function",
              function: { name: "web_search", parameters: { type: "object" } },
            },
            {
              type: "function",
              function: {
                name: "mcp__github__list_issues",
                parameters: { type: "object" },
              },
            },
            {
              type: "function",
              function: {
                name: MCP_SEARCH_TOOL_NAME,
                parameters: { type: "object" },
              },
            },
            {
              type: "function",
              function: {
                name: MCP_CALL_TOOL_NAME,
                parameters: { type: "object" },
              },
            },
          ],
        },
        abort.signal,
      );
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      const firstSeen = seen[0];
      if (!firstSeen) throw new Error("expected forwarded request");
      const names = (firstSeen.tools as { function: { name: string } }[]).map(
        (tool) => tool.function.name,
      );
      expect(names).toEqual([
        "web_search",
        MCP_SEARCH_TOOL_NAME,
        MCP_CALL_TOOL_NAME,
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("lossless schema and tool-result compaction", () => {
  test("compactToolSchema strips non-semantic metadata and preserves constraints/defaults", () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "urn:test",
      $comment: "noise",
      type: "object",
      properties: {
        repo: { type: "string", title: "Repo", minLength: 1 },
        state: {
          type: "string",
          title: "State",
          enum: ["open", "closed"],
          default: { $schema: "keep-me" },
        },
      },
      required: [],
      additionalProperties: false,
    };
    const compacted = compactToolSchema(schema) as Record<string, unknown>;
    expect(compacted.$schema).toBeUndefined();
    expect(compacted.$id).toBeUndefined();
    expect(compacted.$comment).toBeUndefined();
    expect(compacted.required).toBeUndefined();
    expect(compacted.additionalProperties).toBe(false);
    const properties = compacted.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.repo?.title).toBeUndefined();
    expect(properties.repo?.minLength).toBe(1);
    expect(properties.state?.title).toBeUndefined();
    expect(properties.state?.enum).toEqual(["open", "closed"]);
    expect(properties.state?.default).toEqual({ $schema: "keep-me" });
  });

  test("normalizeToolResultText strips ANSI, resolves progress overwrites, and compacts JSON safely", () => {
    expect(normalizeToolResultText("\u001B[31mred\u001B[0m")).toBe("red");
    expect(normalizeToolResultText("10%\r50%\r100%\nnext")).toBe("100%\nnext");
    expect(normalizeToolResultText("a\r\nb")).toBe("a\nb");

    const pretty = JSON.stringify(
      {
        items: Array.from({ length: 20 }, (_, index) => ({
          id: index,
          name: `n${index}`,
        })),
      },
      null,
      2,
    );
    expect(normalizeToolResultText(pretty)).toBe(
      JSON.stringify(JSON.parse(pretty)),
    );

    const snowflake = '{\n  "id": 1234567890123456789\n}';
    expect(normalizeToolResultText(snowflake)).toBe(snowflake);

    const small = '{"a":1}';
    expect(normalizeToolResultText(small)).toBe(small);
    expect(normalizeToolResultText("plain text")).toBe("plain text");
  });
});
