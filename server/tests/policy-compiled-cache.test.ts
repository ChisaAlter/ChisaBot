import { describe, expect, test } from "bun:test";
import {
  type ActionPolicy,
  evaluateActionPolicy,
  type PolicyContext,
} from "../src/computer/policy";
import { CATALOGUE, classifyTool } from "../src/plugins/catalogue";

function context(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    tool: { name: "mcp__github__listIssues" },
    bot: { id: "bot-1" },
    actor: { id: "user-1" },
    page: { url: "", host: "" },
    element: { ref: "", role: "", name: "", type: "" },
    key: "",
    file: { path: "", name: "", extension: "" },
    command: "",
    intent: "read_tool",
    mcp: { server: "github", tool: "listIssues", effect: "read" },
    initiator: { kind: "person", id: "" },
    ...overrides,
  };
}

const POLICY: ActionPolicy = {
  mode: "enforce",
  deny: [
    `mcp.server == "github" && mcp.tool == "deleteRepo"`,
    `contains(tool.name, "secrets")`,
    `matches(file.name, "^.*\\.env$")`,
  ],
  allow: [`mcp.effect == "read"`, `intent == "write_tool" && matches(tool.name, "create")`],
};

describe("compiled CEL policy expressions keep the same decisions across calls", () => {
  test("deny beats allow; allow permits; default denies — stable over repeated evaluations", () => {
    for (let round = 0; round < 5; round += 1) {
      expect(
        evaluateActionPolicy(POLICY, context({ mcp: { server: "github", tool: "listIssues", effect: "read" } })).allowed,
      ).toBe(true);
      const denied = evaluateActionPolicy(
        POLICY,
        context({
          tool: { name: "mcp__github__deleteRepo" },
          mcp: { server: "github", tool: "deleteRepo", effect: "write" },
          intent: "write_tool",
        }),
      );
      expect(denied.allowed).toBe(false);
      expect(denied.source).toBe("deny");
      expect(denied.matched).toBe(POLICY.deny[0] as string);

      // contains 函数规则走同一缓存路径
      expect(
        evaluateActionPolicy(POLICY, context({ tool: { name: "mcp__vault__secrets_list" } })).allowed,
      ).toBe(false);
      // matches（正则）规则
      expect(
        evaluateActionPolicy(
          POLICY,
          context({ file: { path: ".env", name: ".env", extension: "env" } }),
        ).allowed,
      ).toBe(false);
      // 无任何规则命中 → 默认拒绝
      const fallback = evaluateActionPolicy(
        POLICY,
        context({
          intent: "activate",
          mcp: { server: "", tool: "", effect: "" },
        }),
      );
      expect(fallback.allowed).toBe(false);
      expect(fallback.source).toBe("default");
    }
  });

  test("broken parse and non-boolean rules stay fail-closed on every cached call", () => {
    const brokenDeny: ActionPolicy = {
      mode: "enforce",
      deny: ["mcp.server =="],
      allow: [`true`],
    };
    for (let round = 0; round < 3; round += 1) {
      const decision = evaluateActionPolicy(brokenDeny, context());
      expect(decision.allowed).toBe(false);
      expect(decision.source).toBe("deny");
    }
    const brokenAllow: ActionPolicy = {
      mode: "enforce",
      deny: [],
      allow: ["mcp.server =="],
    };
    for (let round = 0; round < 3; round += 1) {
      const decision = evaluateActionPolicy(brokenAllow, context());
      expect(decision.allowed).toBe(false);
      expect(decision.source).toBe("default");
    }
    const nonBoolean: ActionPolicy = {
      mode: "enforce",
      deny: [`"not a boolean"`],
      allow: [`true`],
    };
    expect(evaluateActionPolicy(nonBoolean, context()).allowed).toBe(false);
  });

  test("a changed rule list is not served from a stale compile", () => {
    const policy: ActionPolicy = {
      mode: "enforce",
      deny: [`mcp.tool == "danger"`],
      allow: [`true`],
    };
    expect(evaluateActionPolicy(policy, context({ mcp: { server: "s", tool: "danger", effect: "write" } })).allowed).toBe(false);
    expect(evaluateActionPolicy(policy, context({ mcp: { server: "s", tool: "safe", effect: "read" } })).allowed).toBe(true);
    policy.deny = [`mcp.tool == "safe"`];
    expect(evaluateActionPolicy(policy, context({ mcp: { server: "s", tool: "safe", effect: "read" } })).allowed).toBe(false);
  });
});

describe("classifyTool indexed write-tool lookup", () => {
  test("reviewed write list check is stable and set-backed across repeated calls", () => {
    const entry = CATALOGUE.find((candidate) => candidate.writeTools.length > 0);
    expect(entry).toBeDefined();
    if (!entry) return;
    const writeTool = entry.writeTools[0] as string;
    for (let round = 0; round < 3; round += 1) {
      expect(classifyTool(entry, writeTool, true, null)).toBe("write");
      expect(classifyTool(entry, "definitely-not-a-reviewed-write-tool", true, null)).toBe("read");
      expect(classifyTool(entry, writeTool, false, null)).toBe("write");
      expect(classifyTool(entry, "x", true, "read")).toBe("read");
      expect(classifyTool(entry, "x", true, "")).toBe("write");
    }
  });
});
