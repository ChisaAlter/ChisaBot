import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import { pruneSkillLoadResults } from "../src/agents/skill-content-prune";

const LONG_SKILL_BODY = `# 技能「研究助手」（research-helper）\n用途：上网研究\n\n## 步骤\n${"1. 查资料并摘录要点。\n".repeat(80)}`;
const SLUG = "research-helper";

function skillTurn(index: number): Message[] {
  const callId = `call_skill_${index}`;
  return [
    { id: `u${index}`, role: "user", content: `帮我研究这个主题 ${index}` },
    {
      id: `a${index}`,
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: callId,
          type: "function",
          function: {
            name: "skill_load",
            arguments: JSON.stringify({ slug: SLUG }),
          },
        },
      ],
    },
    {
      id: `t${index}`,
      role: "tool",
      toolCallId: callId,
      content: LONG_SKILL_BODY,
    },
    { id: `f${index}`, role: "assistant", content: `第 ${index} 轮回答` },
  ] as unknown as Message[];
}

describe("pruneSkillLoadResults (cold-cache skill content compression)", () => {
  test("folds skill_load results outside the protection window into a one-line reload anchor", () => {
    const history = [
      ...skillTurn(0),
      ...skillTurn(1),
      ...skillTurn(2),
      { id: "u_current", role: "user", content: "继续" } as unknown as Message,
    ];
    const { messages, stats } = pruneSkillLoadResults(history);
    // 4 条用户消息 → 保护最近 2 轮（u2 与 u_current 及其之后），折叠第 0、1 轮的 skill_load 结果。
    expect(stats.prunedResults).toBe(2);
    const pruned = messages.find((m) => m.id === "t0") as unknown as {
      content: string;
      toolCallId: string;
    };
    expect(pruned.toolCallId).toBe("call_skill_0");
    expect(pruned.content).toContain(SLUG);
    expect(pruned.content).toContain("skill_load");
    expect(pruned.content.length).toBeLessThan(200);
    // 保护窗内的结果保持原样。
    const kept = messages.find((m) => m.id === "t2") as unknown as {
      content: string;
    };
    expect(kept.content).toBe(LONG_SKILL_BODY);
    expect(stats.charsBefore).toBeGreaterThan(stats.charsAfter);
  });

  test("keeps every skill_load result within the default 2-turn protection window", () => {
    const history = [...skillTurn(0), ...skillTurn(1)] as Message[];
    const { messages, stats } = pruneSkillLoadResults(history);
    expect(stats.prunedResults).toBe(0);
    expect(messages.find((m) => m.id === "t0")).toBe(history[2]);
  });

  test("leaves results from non-skill tools untouched", () => {
    const history = [
      {
        id: "u1",
        role: "user",
        content: "查一下",
      } as unknown as Message,
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_web",
            type: "function",
            function: { name: "web_search", arguments: "{}" },
          },
        ],
      } as unknown as Message,
      {
        id: "t1",
        role: "tool",
        toolCallId: "call_web",
        content: "# 技能「伪装」（other）\n正文",
      } as unknown as Message,
      ...skillTurn(0),
      ...skillTurn(1),
      { id: "u2", role: "user", content: "再来" } as unknown as Message,
    ];
    const { messages } = pruneSkillLoadResults(history, { protectTurns: 2 });
    expect(messages.find((m) => m.id === "t1")).toBe(history[2]);
  });

  test("handles array content on skill_load results", () => {
    const history = [
      ...skillTurn(0),
      ...skillTurn(1),
      ...skillTurn(2),
      { id: "u_current", role: "user", content: "继续" } as unknown as Message,
    ];
    const target = history.find(
      (m) => m.id === "t0",
    ) as unknown as Record<string, unknown>;
    target.content = [{ type: "text", text: LONG_SKILL_BODY }];
    const { messages } = pruneSkillLoadResults(history);
    const pruned = messages.find((m) => m.id === "t0") as unknown as {
      content: Array<{ type: string; text: string }>;
    };
    expect(Array.isArray(pruned.content)).toBe(true);
    expect(pruned.content[0]?.text).toContain(SLUG);
    expect(pruned.content[0]?.text.length).toBeLessThan(200);
  });
});
