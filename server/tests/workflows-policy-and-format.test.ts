import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  WORKFLOW_FORMAT,
  type WorkflowDefinition,
  type WorkflowGateResult,
} from "../../shared/workflows";
import { type GrantedTool, REFUSAL_MARKER } from "../src/plugins/tools";
import {
  buildWorkflowFromTranscript,
  extractScheduleHintsFromWorkflow,
  parseWorkflowMarkdown,
  redactSecretText,
  redactWorkflowDefinition,
  serializeRedactedWorkflowMarkdown,
  serializeWorkflowMarkdown,
  WorkflowFormatError,
} from "../src/workflows/format";
import {
  clearStepPolicy,
  filterHeadlessForWorkflow,
  guardWorkflowCallback,
  policyFor,
  registerStepPolicy,
  restrictNamedToolsForWorkflow,
  restrictToolsForWorkflow,
  SUBMIT_GATE_RESULT_TOOL,
  workflowToolAllowed,
} from "../src/workflows/policy";
import { loadPresets, PRESET_PREFIX, presetById } from "../src/workflows/presets";

const registeredIds: string[] = [];

function registerTracked(
  initiatorId: string,
  policy: Parameters<typeof registerStepPolicy>[1],
) {
  registeredIds.push(initiatorId);
  registerStepPolicy(initiatorId, policy);
}

afterEach(() => {
  while (registeredIds.length > 0) {
    const id = registeredIds.pop();
    if (id) clearStepPolicy(id);
  }
});

function sampleDefinition(
  overrides?: Partial<WorkflowDefinition>,
): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    slug: "sample-flow",
    name: "示例工作流",
    description: "测试工作流描述",
    icon: "⚙️",
    bots: [
      {
        key: "worker",
        name: "执行者",
        botId: "bot_private_123",
        description: "携带密钥 sk-1234567890abcdefghij",
      },
    ],
    inputs: [
      {
        key: "topic",
        label: "主题",
        type: "text",
        required: true,
        default: "https://alice:supersecret@api.example.com/v1",
        placeholder: "Bearer abcdefghijklmnop",
      },
    ],
    steps: [
      {
        id: "step_1",
        name: "收集资料",
        bot: "worker",
        prompt: "研究 {{inputs.topic}}，TOKEN=my_secret_token_999",
      },
    ],
    constraints: {
      maxSteps: 5,
      output: { format: "markdown" },
    },
    ...overrides,
  };
}

describe("workflows/policy fail-closed guards & gate tool", () => {
  test("policyFor returns null for non-workflow initiators and deny-all for unregistered workflow initiators", () => {
    expect(policyFor(undefined)).toBeNull();
    expect(policyFor({ kind: "person" })).toBeNull();
    expect(policyFor({ kind: "workflow", id: "run_missing/step_1" })).toBe(
      "deny-all",
    );
    expect(
      workflowToolAllowed({ kind: "workflow", id: "run_missing/step_1" }, "web_search"),
    ).toBe(false);
    expect(workflowToolAllowed({ kind: "person" }, "web_search")).toBe(
      true,
    );
  });

  test("guardWorkflowCallback, restrictToolsForWorkflow, restrictNamedToolsForWorkflow, and filterHeadlessForWorkflow enforce rules and trigger onBlocked", async () => {
    const initiator = { kind: "workflow" as const, id: "run_1/step_a" };
    const blocked: string[] = [];
    registerTracked(initiator.id, {
      rules: [{ allow: ["web_search", "web_fetch"] }],
      onBlocked: (name) => blocked.push(name),
    });

    // Callback guard
    expect(guardWorkflowCallback(initiator, "web_search")).toBeNull();
    const denied = guardWorkflowCallback(initiator, "shell_exec");
    expect(denied?.isError).toBe(true);
    expect(denied?.text).toContain(REFUSAL_MARKER);
    expect(blocked).toEqual(["shell_exec"]);

    // Non-workflow initiator bypasses callback guard
    expect(guardWorkflowCallback({ kind: "person" }, "shell_exec")).toBeNull();

    // restrictToolsForWorkflow filters loaded tools and re-checks policy at execute time
    let executedCount = 0;
    const rawTools: GrantedTool[] = [
      {
        name: "web_fetch",
        ref: "builtin/web_fetch",
        description: "fetch",
        parameters: z.object({}),
        async execute() {
          executedCount += 1;
          return "ok";
        },
      },
      {
        name: "shell_exec",
        ref: "builtin/shell_exec",
        description: "exec",
        parameters: z.object({}),
        async execute() {
          executedCount += 10;
          return "bad";
        },
      },
    ];

    const wrappedLoad = restrictToolsForWorkflow(initiator, async () => rawTools);
    const loaded = await wrappedLoad();
    expect(loaded.map((t) => t.name)).toEqual(["web_fetch"]);
    expect(await loaded[0]?.execute({}, {} as never)).toBe("ok");
    expect(executedCount).toBe(1);

    // Clear policy mid-flight -> execute re-check refuses fail-closed
    clearStepPolicy(initiator.id);
    const refusedResult = await loaded[0]?.execute({}, {} as never);
    expect(String(refusedResult)).toContain(REFUSAL_MARKER);
    expect(executedCount).toBe(1);

    // Re-register for named & headless filters
    registerTracked(initiator.id, {
      rules: [{ allow: ["computer_read"] }],
    });
    const namedLoaded = await restrictNamedToolsForWorkflow(
      initiator,
      async () => [
        { name: "computer_read", ref: "computer/read" },
        { name: "message_bot", ref: "system/message_bot" },
      ],
    )();
    expect(namedLoaded.map((t) => t.name)).toEqual(["computer_read"]);

    const headless = filterHeadlessForWorkflow(initiator, [
      { definition: { name: "computer_read" } },
      { definition: { name: "computer_click" } },
    ]);
    expect(headless.map((h) => h.definition.name)).toEqual(["computer_read"]);
  });

  test("SUBMIT_GATE_RESULT_TOOL validates payload with Zod and invokes onGateSubmit", async () => {
    const initiator = { kind: "workflow" as const, id: "run_gate/step_review" };
    const submitted: WorkflowGateResult[] = [];
    registerTracked(initiator.id, {
      rules: [{ deny: ["*"] }],
      onGateSubmit: (res) => submitted.push(res),
    });

    const loaded = await restrictToolsForWorkflow(initiator, async () => [])();
    const gateTool = loaded.find((t) => t.name === SUBMIT_GATE_RESULT_TOOL);
    expect(gateTool).toBeDefined();

    // Invalid payload (bad decision enum)
    const badRes = await gateTool?.execute(
      { decision: "maybe", reason: "unsure" },
      {} as never,
    );
    expect(String(badRes)).toContain(REFUSAL_MARKER);
    expect(submitted).toHaveLength(0);

    // Valid rework payload with findings
    const okRes = await gateTool?.execute(
      {
        decision: "rework",
        reason: "缺少边界单测",
        actionRequired: "补全并发测试",
        findings: [
          { severity: "high", title: "缺少并发锁测试", detail: "store.ts" },
        ],
      },
      {} as never,
    );
    expect(JSON.parse(String(okRes))).toMatchObject({
      ok: true,
      decision: "rework",
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.decision).toBe("rework");
    expect(submitted[0]?.findings?.[0]).toEqual({
      severity: "high",
      title: "缺少并发锁测试",
      evidence: "store.ts",
    });
  });
});

describe("workflows/format codec, security limits, redaction, and transcript builder", () => {
  test("parseWorkflowMarkdown enforces 256 KB cap and maxAliasCount: 0 YAML alias limit", () => {
    const oversized = `---\n${"a".repeat(256 * 1024 + 10)}\n---\n`;
    expect(() => parseWorkflowMarkdown(oversized)).toThrow(WorkflowFormatError);
    expect(() => parseWorkflowMarkdown(oversized)).toThrow("256 KB");

    const yamlWithAlias = [
      "---",
      "anchor: &a",
      "  - item",
      "alias: *a",
      "---",
    ].join("\n");
    expect(() => parseWorkflowMarkdown(yamlWithAlias)).toThrow(
      WorkflowFormatError,
    );
  });

  test("serializeWorkflowMarkdown round-trips definition and extractScheduleHintsFromWorkflow reads schedule/notes", () => {
    const def = sampleDefinition({
      schedule: { cron: "0 8 * * 1-5", timezone: "Asia/Shanghai", title: "工作日早报" },
      notes: "详细说明正文",
    });
    const md = serializeWorkflowMarkdown(def);
    const parsed = parseWorkflowMarkdown(md);
    expect(parsed.slug).toBe(def.slug);
    expect(parsed.name).toBe(def.name);
    expect(parsed.steps[0]?.prompt).toBe(def.steps[0]?.prompt);
    expect(parsed.notes).toBe("详细说明正文");

    const hint = extractScheduleHintsFromWorkflow(parsed);
    expect(hint).toEqual({
      cron: "0 8 * * 1-5",
      timezone: "Asia/Shanghai",
      title: "工作日早报",
      paused: true,
      source: "schedule",
    });

    const notesHint = extractScheduleHintsFromWorkflow(
      sampleDefinition({ schedule: undefined, notes: "建议定时: `30 9 * * *`" }),
    );
    expect(notesHint?.source).toBe("notes");
    expect(notesHint?.cron).toBe("30 9 * * *");
  });

  test("redactSecretText and redactWorkflowDefinition strip secrets idempotently and drop botId", () => {
    const secretLine =
      "sk-abcdefghijklmnop123 cbp_1234567890abcdef cbd_abcdef1234567890 Bearer eyJhbGciOiJIUzI1NiJ9 https://bob:pa55word@host.io/p OPENAI_API_KEY=secret_value_123";
    const once = redactSecretText(secretLine);
    expect(once).not.toContain("sk-abcdefghijklmnop123");
    expect(once).not.toContain("cbp_1234567890abcdef");
    expect(once).not.toContain("cbd_abcdef1234567890");
    expect(once).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(once).not.toContain("bob:pa55word");
    expect(once).not.toContain("secret_value_123");
    // Idempotent
    expect(redactSecretText(once)).toBe(once);

    const def = sampleDefinition();
    const redacted = redactWorkflowDefinition(def);
    expect(redacted.bots[0]?.botId).toBeUndefined();
    expect(def.bots[0]?.botId).toBe("bot_private_123");
    expect(redacted.bots[0]?.description).toContain("<REDACTED>");
    expect(redacted.inputs[0]?.default).toContain("https://<REDACTED>@api.example.com/v1");
    expect(redacted.inputs[0]?.placeholder).toBe("Bearer <REDACTED>");
    expect(redacted.steps[0]?.prompt).toContain("TOKEN=<REDACTED>");

    const exportedMd = serializeRedactedWorkflowMarkdown(def);
    expect(exportedMd).not.toContain("bot_private_123");
    expect(exportedMd).not.toContain("supersecret");
  });

  test("buildWorkflowFromTranscript constructs validated, redacted definition and neutralizes unknown template refs", () => {
    const built = buildWorkflowFromTranscript({
      name: "日常巡检 sk-1234567890abcdef",
      messages: [
        {
          role: "user",
          text: "检查 {{inputs.context}} 与 {{steps.fake_step}}，API_KEY=secret123456",
        },
        { role: "assistant", text: "巡检完毕，输出 Markdown 摘要。" },
      ],
    });
    expect(built.steps).toHaveLength(1);
    expect(built.steps[0]?.prompt).toContain("{{inputs.context}}");
    expect(built.steps[0]?.prompt).not.toContain("{{steps.fake_step}}");
    expect(built.steps[0]?.prompt).not.toContain("secret123456");
    expect(built.name).not.toContain("sk-1234567890abcdef");

    expect(() =>
      buildWorkflowFromTranscript({ name: "空会话", messages: [] }),
    ).toThrow(WorkflowFormatError);
  });
});

describe("workflows/presets", () => {
  test("loadPresets and presetById parse all 5 bundled markdown presets in expected order", () => {
    const presets = loadPresets();
    expect(presets.length).toBeGreaterThanOrEqual(5);
    expect(presets.slice(0, 4).map((p) => p.definition.slug)).toEqual([
      "research-report",
      "code-review",
      "daily-brief",
      "web-to-panel",
    ]);
    expect(presets.some((p) => p.definition.slug === "pstack-adversarial-review")).toBe(
      true,
    );
    for (const p of presets) {
      expect(p.id).toBe(`${PRESET_PREFIX}${p.definition.slug}`);
      expect(presetById(p.id)?.id).toBe(p.id);
    }
    expect(presetById("preset:does-not-exist")).toBeUndefined();
  });
});
