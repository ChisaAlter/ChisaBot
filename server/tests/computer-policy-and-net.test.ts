import { describe, expect, test } from "bun:test";
import {
  assertExecutionNodeDnsSafe,
  ExecutionNodeError,
  validateExecutionNodeUrl,
} from "../src/computer/execution-node-net";
import {
  type ActionPolicy,
  evaluateActionPolicy,
  type PolicyContext,
} from "../src/computer/policy";

function makeContext(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    tool: { name: "computer_click" },
    bot: { id: "bot-1" },
    actor: { id: "user-1" },
    page: { url: "https://shop.example.com/checkout", host: "shop.example.com" },
    element: { ref: "e1", role: "button", name: "SUBMIT ORDER", type: "submit" },
    key: "",
    file: { path: "", name: "", extension: "" },
    command: "",
    initiator: { kind: "person", id: "user-1" },
    mcp: { server: "", tool: "", effect: "" },
    ...overrides,
  };
}

describe("computer/policy", () => {
  test("defaults to fail-closed deny when policy is absent or no rule matches", () => {
    const absent = evaluateActionPolicy(null, makeContext());
    expect(absent).toMatchObject({
      allowed: false,
      mode: "enforce",
      source: "default",
      forward: false,
      matched: null,
    });

    const unmatched = evaluateActionPolicy(
      { mode: "enforce", deny: [], allow: ['tool.name == "computer_read"'] },
      makeContext(),
    );
    expect(unmatched).toMatchObject({
      allowed: false,
      source: "default",
      forward: false,
    });
  });

  test("enforces deny-before-allow, dry-run vs enforce forwarding, and case-insensitive contains/matches helpers", () => {
    const policy: ActionPolicy = {
      mode: "enforce",
      deny: ['contains(element.name, "submit")'],
      allow: ["true"],
    };
    const denied = evaluateActionPolicy(policy, makeContext());
    expect(denied).toMatchObject({
      allowed: false,
      source: "deny",
      forward: false,
      matched: 'contains(element.name, "submit")',
    });

    // dry-run records refusal (allowed: false) but forwards (forward: true)
    const dryRun = evaluateActionPolicy(
      { ...policy, mode: "dry-run" },
      makeContext(),
    );
    expect(dryRun).toMatchObject({
      allowed: false,
      mode: "dry-run",
      source: "deny",
      forward: true,
    });

    // Case-insensitive regex matches() helper
    const regexPolicy: ActionPolicy = {
      mode: "enforce",
      deny: ['matches(page.host, "^shop\\.example\\.com$")'],
      allow: ["true"],
    };
    expect(evaluateActionPolicy(regexPolicy, makeContext())).toMatchObject({
      allowed: false,
      source: "deny",
      forward: false,
    });

    // Allow rule permits when no deny matches
    const allowed = evaluateActionPolicy(
      {
        mode: "enforce",
        deny: ['contains(command, "rm -rf")'],
        allow: ['tool.name == "computer_click"'],
      },
      makeContext(),
    );
    expect(allowed).toMatchObject({
      allowed: true,
      source: "allow",
      forward: true,
    });
  });

  test("fails closed on non-boolean expressions, invalid regexes, and throwing CEL expressions", () => {
    const origError = console.error;
    console.error = () => {};
    try {
      // Non-boolean string in deny -> fail-closed deny
      expect(
        evaluateActionPolicy(
          { mode: "enforce", deny: ['"Submit order"'], allow: ["true"] },
          makeContext(),
        ),
      ).toMatchObject({ allowed: false, source: "deny", forward: false });

      // Invalid regex in deny -> throws -> fail-closed deny
      expect(
        evaluateActionPolicy(
          {
            mode: "enforce",
            deny: ['matches(element.name, "[unclosed")'],
            allow: ["true"],
          },
          makeContext(),
        ),
      ).toMatchObject({ allowed: false, source: "deny", forward: false });

      // Throwing unbound identifier in allow -> does NOT permit (falls to default deny)
      expect(
        evaluateActionPolicy(
          {
            mode: "enforce",
            deny: [],
            allow: ["nonexistent_var == true", '"not a bool"'],
          },
          makeContext(),
        ),
      ).toMatchObject({ allowed: false, source: "default", forward: false });
    } finally {
      console.error = origError;
    }
  });
});

describe("computer/execution-node-net", () => {
  test("validateExecutionNodeUrl enforces HTTPS on public hosts, rejects credentials/query/traversal/metadata", () => {
    expect(
      validateExecutionNodeUrl("https://node.example.com/api/", false),
    ).toBe("https://node.example.com/api");

    // Private HTTP allowed only when allowPrivateNetwork=true
    expect(
      validateExecutionNodeUrl("http://10.20.30.40:8080/", true),
    ).toBe("http://10.20.30.40:8080");
    expect(() =>
      validateExecutionNodeUrl("http://node.example.com", false),
    ).toThrow(ExecutionNodeError);

    // Reject empty, invalid, non-http(s), credentials, query, hash, encoded traversal
    const badUrls = [
      "",
      "not-a-url",
      "ftp://node.example.com",
      "https://user:pass@node.example.com",
      "https://node.example.com?token=1",
      "https://node.example.com#frag",
      "https://node.example.com/foo%2ebar",
      "https://node.example.com/a%2fb",
      "https://node.example.com/a%5cb",
      // Cloud metadata rejected even with allowPrivateNetwork=true
      "http://169.254.169.254/latest",
      "http://[fd00:ec2::254]/latest",
    ];
    for (const raw of badUrls) {
      expect(() => validateExecutionNodeUrl(raw, true)).toThrow(
        ExecutionNodeError,
      );
    }
  });

  test("assertExecutionNodeDnsSafe pins resolved IP and blocks metadata or unauthorized private IPs", async () => {
    const publicRes = await assertExecutionNodeDnsSafe(
      "https://worker.example.com",
      false,
      async () => [{ address: "93.184.216.34", family: 4 }],
    );
    expect(publicRes).toEqual({
      url: "https://worker.example.com",
      address: "93.184.216.34",
      family: 4,
    });

    // Metadata IP blocked even when allowPrivateNetwork=true
    await expect(
      assertExecutionNodeDnsSafe("https://meta.example.com", true, async () => [
        { address: "169.254.169.254", family: 4 },
      ]),
    ).rejects.toBeInstanceOf(ExecutionNodeError);

    // Private IP blocked when allowPrivateNetwork=false, allowed when true
    await expect(
      assertExecutionNodeDnsSafe(
        "https://lan.example.com",
        false,
        async () => [{ address: "192.168.1.50", family: 4 }],
      ),
    ).rejects.toBeInstanceOf(ExecutionNodeError);

    const lanAllowed = await assertExecutionNodeDnsSafe(
      "http://lan.example.com:8080",
      true,
      async () => [{ address: "192.168.1.50", family: 4 }],
    );
    expect(lanAllowed.address).toBe("192.168.1.50");

    // DNS failure surfaces as ExecutionNodeError
    await expect(
      assertExecutionNodeDnsSafe(
        "https://fail.example.com",
        false,
        async () => {
          throw new Error("ENOTFOUND");
        },
      ),
    ).rejects.toBeInstanceOf(ExecutionNodeError);
  });
});
