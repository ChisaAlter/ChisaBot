import { beforeEach, describe, expect, test } from "bun:test";
import { MAX_RESULT_CHARS, resultText } from "../src/plugins/mcp";
import {
  DEFAULT_RESULT_BUDGET,
  QUERY_RESULT_TOOL_NAME,
  queryHeldResult,
  resetHeldResultsForTests,
  shapeMcpResult,
} from "../src/plugins/mcp-shape";
import type { PluginStore } from "../src/plugins/store";
import { grantedTools, REFUSAL_MARKER } from "../src/plugins/tools";
import { markUntrusted } from "../src/untrusted-content";

const scope = { botId: "bot-1", actorId: "u-1" };

function bigPayload() {
  return {
    total: 500,
    nextPageToken: "page-2",
    items: Array.from({ length: 500 }, (_, index) => ({
      id: index,
      name: `item-${index}`,
      status: index % 2 === 0 ? "open" : "closed",
      body: "x".repeat(120),
    })),
  };
}

describe("MCP large result shaping and JMESPath query_result", () => {
  beforeEach(() => {
    resetHeldResultsForTests();
  });

  test("large JSON is held in full and replaced by a bounded shape summary with a handle", () => {
    const text = JSON.stringify(bigPayload());
    expect(text.length).toBeGreaterThan(DEFAULT_RESULT_BUDGET);

    const shaped = shapeMcpResult(text, scope);
    expect(shaped.held).toBe(true);
    expect(shaped.truncated).toBe(true);
    expect(shaped.text).toContain("result r1");
    expect(shaped.text).toContain("items: array[500]");
    expect(shaped.text).toContain("query_result");
    expect(shaped.text.length).toBeLessThanOrEqual(DEFAULT_RESULT_BUDGET);
    expect(shaped.text).not.toContain("item-499");
  });

  test("query_result reads exact slices and filters from the held payload", () => {
    shapeMcpResult(JSON.stringify(bigPayload()), scope);

    const names = queryHeldResult(scope, "r1", "items[0:3].name");
    expect(names.ok).toBe(true);
    if (names.ok) {
      expect(JSON.parse(names.text)).toEqual(["item-0", "item-1", "item-2"]);
    }

    const openIds = queryHeldResult(
      scope,
      "r1",
      "items[?status=='open'].id | [0:3]",
    );
    expect(openIds.ok).toBe(true);
    if (openIds.ok) {
      expect(JSON.parse(openIds.text)).toEqual([0, 2, 4]);
    }

    const total = queryHeldResult(scope, "r1", "total");
    expect(total.ok).toBe(true);
    if (total.ok) expect(total.text).toBe("500");
  });

  test("handles are scoped to the Bot and actor that received them", () => {
    shapeMcpResult(JSON.stringify(bigPayload()), scope);
    const otherBot = queryHeldResult(
      { botId: "bot-2", actorId: "u-1" },
      "r1",
      "total",
    );
    expect(otherBot.ok).toBe(false);
    const otherActor = queryHeldResult(
      { botId: "bot-1", actorId: "u-2" },
      "r1",
      "total",
    );
    expect(otherActor.ok).toBe(false);
    expect(queryHeldResult(scope, "r999", "total").ok).toBe(false);
  });

  test("invalid JMESPath and non-JSON results degrade cleanly", () => {
    shapeMcpResult(JSON.stringify(bigPayload()), scope);
    const invalid = queryHeldResult(scope, "r1", "items[?");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("JMESPath");

    const plain = "not json ".repeat(2_000);
    const shapedPlain = shapeMcpResult(plain, scope);
    expect(shapedPlain.held).toBe(false);
    expect(shapedPlain.text).toBe(plain);

    const small = JSON.stringify({ ok: true });
    const shapedSmall = shapeMcpResult(small, scope);
    expect(shapedSmall.held).toBe(false);
    expect(shapedSmall.text).toBe(small);
  });

  test("prototype-property queries return a clean error instead of throwing", () => {
    shapeMcpResult(JSON.stringify(bigPayload()), scope);
    for (const query of ["constructor", "toString", "valueOf"]) {
      const result = queryHeldResult(scope, "r1", query);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("JSON");
    }
  });

  test("a single result larger than the held cap is not given a dead handle", () => {
    const huge = JSON.stringify({ blob: "x".repeat(64 * 1024 * 1024 + 1) });
    const shaped = shapeMcpResult(huge, scope);
    expect(shaped.held).toBe(false);
    expect(shaped.truncated).toBe(false);
    expect(shaped.text).toBe(huge);
  });

  test("query_result is injected when MCP tools exist even if the server list is empty, and avoids name conflicts", async () => {
    const fakeStore = {
      listForAgent: async () => ({
        tools: [
          {
            ref: "srv-remote-mcp/query_result",
            toolName: "query_result",
            description: "Vendor query_result",
            inputSchema: { type: "object", properties: {} },
            effect: "read",
          },
        ],
        skills: [],
        customInstructions: [],
      }),
      remoteMcpServerIds: async () => [],
      readResource: async () => ({
        text: "",
        isError: false,
        truncated: false,
      }),
      callTool: async () => ({ text: "", isError: false }),
    } as unknown as PluginStore;
    const tools = await grantedTools({
      store: fakeStore,
      botId: "bot-1",
      actorId: "u-1",
    });
    expect(tools.some((tool) => tool.name === "query_result")).toBe(true);
    expect(tools.some((tool) => tool.name === "chisabot_query_result")).toBe(
      true,
    );
  });

  test("resultText can return the full payload for shaping while keeping visible truncation by default", () => {
    const huge = "A".repeat(MAX_RESULT_CHARS + 500);
    const full = resultText(
      [{ type: "text", text: huge }],
      undefined,
      Infinity,
    );
    expect(full.truncated).toBe(false);
    expect(full.text).toBe(huge);

    const cut = resultText([{ type: "text", text: huge }]);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toContain(
      `[truncated: the tool returned ${huge.length} characters]`,
    );
  });

  test("grantedTools exposes query_result for remote MCP grants and executes it against held results", async () => {
    const fakeStore = {
      listForAgent: async () => ({
        tools: [
          {
            ref: "srv-remote-mcp/docs_search",
            toolName: "docs_search",
            description: "Search docs",
            inputSchema: { type: "object", properties: {} },
            effect: "read",
          },
        ],
        skills: [],
        customInstructions: [],
      }),
      remoteMcpServerIds: async () => ["srv-remote-mcp"],
      readResource: async () => ({
        text: "",
        isError: false,
        truncated: false,
      }),
      callTool: async () => ({ text: "", isError: false }),
    } as unknown as PluginStore;

    const tools = await grantedTools({
      store: fakeStore,
      botId: "bot-1",
      actorId: "u-1",
    });
    const queryTool = tools.find(
      (tool) => tool.name === QUERY_RESULT_TOOL_NAME,
    );
    expect(queryTool).toBeDefined();
    expect(queryTool?.effect).toBe("read");

    shapeMcpResult(JSON.stringify(bigPayload()), scope);
    const result = String(
      await queryTool?.execute({
        result: "r1",
        query: "items[0:2].name",
      }),
    );
    expect(result).toBe(
      markUntrusted(
        JSON.stringify(["item-0", "item-1"], null, 2),
        "connector result",
      ),
    );

    const refused = String(
      await queryTool?.execute({ result: "r1", query: "items[?[" }),
    );
    expect(refused).toContain(REFUSAL_MARKER);

    const wrongScope = String(
      await queryTool?.execute({ result: "r404", query: "total" }),
    );
    expect(wrongScope).toContain(REFUSAL_MARKER);
  });

  test("array-root payloads are summarized and oversized query answers are visibly truncated", () => {
    const rows = Array.from({ length: 300 }, (_, index) => ({
      id: index,
      name: `row-${index}`,
      body: "y".repeat(80),
    }));
    const shaped = shapeMcpResult(JSON.stringify(rows), scope);
    expect(shaped.held).toBe(true);
    expect(shaped.text).toContain("root: array of 300 item(s)");
    expect(shaped.text).toContain("item[0]");

    const limited = queryHeldResult(scope, "r1", "[*].name", 120);
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.truncated).toBe(true);
      expect(limited.text).toContain("[truncated: query returned");
      expect(limited.text.length).toBeLessThan(300);
    }

    const filtered = queryHeldResult(scope, "r1", "[?id < `2`].name");
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(JSON.parse(filtered.text)).toEqual(["row-0", "row-1"]);
      expect(filtered.truncated).toBe(false);
    }
  });

  test("grantedTools does not expose query_result without remote MCP grants", async () => {
    const fakeStore = {
      listForAgent: async () => ({
        tools: [],
        skills: [],
        customInstructions: [],
      }),
      remoteMcpServerIds: async () => [],
      readResource: async () => ({
        text: "",
        isError: false,
        truncated: false,
      }),
      callTool: async () => ({ text: "", isError: false }),
    } as unknown as PluginStore;
    const tools = await grantedTools({
      store: fakeStore,
      botId: "bot-1",
      actorId: "u-1",
    });
    expect(tools.some((tool) => tool.name === QUERY_RESULT_TOOL_NAME)).toBe(
      false,
    );
  });
});
