import { describe, expect, test } from "bun:test";
import type { PluginStore } from "../src/plugins/store";
import { grantedTools } from "../src/plugins/tools";

function fakeStore(error: Error): PluginStore {
  return {
    listForAgent: async () => ({
      tools: [
        {
          ref: "google-drive/search",
          toolName: "search",
          effect: "read",
          description: "Search Drive",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      skills: [],
    }),
    callTool: async () => {
      throw error;
    },
  } as unknown as PluginStore;
}

describe("grantedTools failure names the connector", () => {
  test("an upstream failure says which MCP app failed", async () => {
    const tools = await grantedTools({
      store: fakeStore(new Error("upstream timeout")),
      botId: "bot-1",
      actorId: "user-1",
    });
    const answer = await tools[0]?.execute({ q: "hello" }, undefined);
    expect(typeof answer).toBe("string");
    expect(answer as string).toContain("connector `google-drive`");
    expect(answer as string).toContain("upstream timeout");
  });

  test("the refusal prefix stays stable so the transcript still renders it as a tool failure", async () => {
    const tools = await grantedTools({
      store: fakeStore(new Error("socket hang up")),
      botId: "bot-1",
      actorId: "user-1",
    });
    const answer = (await tools[0]?.execute({}, undefined)) as string;
    expect(answer.startsWith("That tool could not be called")).toBe(true);
  });
});
