import { describe, expect, test } from "bun:test";
import { chip, segmentsToPlainText, text } from "prompt-area/helpers";
import {
  AGENT_TRIGGER,
  applyCommandChips,
  COMMAND_TRIGGER,
  insertTextAtSegmentOffset,
  type PromptTemplatePayload,
} from "../src/components/channels/composer/draft";
import { slashCommandTrigger } from "../src/components/channels/composer/triggers";
import { mapPromptTemplatesToCommands } from "../src/lib/composer/prompt-template-commands";
import {
  formatTemplateCommandDescription,
  PROMPT_TEMPLATE_CONTENT_MAX,
  parseTemplateVariables,
  renderPromptTemplate,
  validatePromptTemplateInput,
} from "../src/lib/composer/prompt-templates";
import type { PromptTemplate } from "../src/lib/composer/queries";

describe("prompt template variable parsing and substitution", () => {
  test("parses {{name}} and {{name|default}} in order and deduplicates", () => {
    const content =
      "请用 {{language|TypeScript}} 审查代码，重点关注 {{focus}}，并结合 {{language}} 最佳实践给出 {{focus|安全与性能}} 建议。";
    expect(parseTemplateVariables(content)).toEqual([
      { name: "language", defaultValue: "TypeScript" },
      { name: "focus", defaultValue: "安全与性能" },
    ]);
  });

  test("returns empty array for static multiline templates", () => {
    expect(parseTemplateVariables("第一行\n第二行\n- 要点")).toEqual([]);
  });

  test("renders multiline template with provided values and default fallbacks", () => {
    const content =
      "语言：{{language|TypeScript}}\n关注点：{{focus|安全与性能}}\n备注：{{note}}";
    expect(
      renderPromptTemplate(content, {
        language: "Rust",
        note: "检查并发锁",
      }),
    ).toBe("语言：Rust\n关注点：安全与性能\n备注：检查并发锁");
  });

  test("validates duplicate slug, reserved /side, invalid format, and 4000-char limit", () => {
    const existing = new Set(["review"]);

    expect(
      validatePromptTemplateInput(
        { slug: "review", title: "重复", content: "正文" },
        existing,
      ).slug,
    ).toContain("/review");

    expect(
      validatePromptTemplateInput(
        { slug: "/side", title: "系统保留", content: "正文" },
        existing,
      ).slug,
    ).toContain("/side");

    expect(
      validatePromptTemplateInput(
        { slug: "Invalid Slug", title: "非法", content: "正文" },
        existing,
      ).slug,
    ).toBeDefined();

    expect(
      validatePromptTemplateInput(
        {
          slug: "valid_slug-1",
          title: "超长",
          content: "x".repeat(PROMPT_TEMPLATE_CONTENT_MAX + 1),
        },
        existing,
      ).content,
    ).toContain(String(PROMPT_TEMPLATE_CONTENT_MAX));

    expect(
      validatePromptTemplateInput(
        {
          slug: "meeting-notes",
          title: "会议纪要",
          description: "每周同步",
          content: "1. 进展\n2. 风险",
        },
        existing,
      ),
    ).toEqual({});
  });
});

describe("prompt template slash command mapping and draft expansion", () => {
  const staticTemplate: PromptTemplate = {
    id: "tpl-static",
    slug: "summary",
    title: "会议纪要",
    description: "整理会议结论与待办",
    content: "请整理会议纪要：\n1. 核心结论\n2. 行动项",
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: null,
  };

  const variableTemplate: PromptTemplate = {
    id: "tpl-var",
    slug: "review",
    title: "代码审查清单",
    description: "PR 评审",
    content: "请用 {{language|TypeScript}} 审查，关注 {{focus|安全与性能}}。",
    position: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: null,
  };

  test("maps static templates to kind: prompt and variable templates to kind: action", () => {
    const commands = mapPromptTemplatesToCommands([
      staticTemplate,
      variableTemplate,
    ]);
    expect(commands).toHaveLength(2);
    expect(commands[0]?.kind).toBe("prompt");
    expect(commands[0]?.prompt).toBe(staticTemplate.content);
    expect(commands[0]?.description).toBe(
      formatTemplateCommandDescription(staticTemplate),
    );
    expect(commands[1]?.kind).toBe("action");
    expect(typeof commands[1]?.run).toBe("function");
  });

  test("expands static template into multiline editable text and tracks action offset for variable template", () => {
    const commands = [
      {
        id: "side",
        name: "side",
        description: "开启侧边临时提问",
        kind: "action" as const,
        run: () => undefined,
      },
      ...mapPromptTemplatesToCommands([staticTemplate, variableTemplate]),
      {
        id: "skill-lint",
        name: "skill-lint",
        description: "Lint skill",
        kind: "chip" as const,
        prompt: "skill instructions",
      },
    ];

    // Static template expands inline
    const expanded = applyCommandChips(
      [
        text("背景说明：\n"),
        chip({
          trigger: COMMAND_TRIGGER,
          value: "template:tpl-static",
          displayText: "summary",
        }),
      ],
      commands,
    );
    expect(segmentsToPlainText(expanded.segments)).toBe(
      "背景说明：\n请整理会议纪要：\n1. 核心结论\n2. 行动项",
    );
    expect(expanded.actionEntries).toHaveLength(0);

    // Variable template removes chip and invokes openPromptTemplate with exact draft offset
    let opened: PromptTemplatePayload | null = null;
    const varApplied = applyCommandChips(
      [
        text("前文\n"),
        chip({
          trigger: COMMAND_TRIGGER,
          value: "template:tpl-var",
          displayText: "review",
        }),
        text("\n后文"),
      ],
      commands,
    );
    expect(varApplied.actionEntries).toHaveLength(1);
    const entry = varApplied.actionEntries[0];
    expect(entry?.offset).toBe(3);
    entry?.run({
      openPromptTemplate: (tpl) => {
        opened = tpl;
      },
    });
    expect(opened).not.toBeNull();
    expect((opened as unknown as PromptTemplatePayload).slug).toBe("review");

    // Inserting resolved text at the recorded offset preserves surrounding text
    const inserted = insertTextAtSegmentOffset(
      varApplied.segments,
      entry?.offset ?? 0,
      "请用 Rust 审查，关注 内存安全。",
    );
    expect(segmentsToPlainText(inserted)).toBe(
      "前文\n请用 Rust 审查，关注 内存安全。\n后文",
    );

    // Skill chips stay untouched
    const skillApplied = applyCommandChips(
      [
        chip({ trigger: AGENT_TRIGGER, value: "bot-1", displayText: "Chisa" }),
        text(" "),
        chip({
          trigger: COMMAND_TRIGGER,
          value: "skill-lint",
          displayText: "skill-lint",
        }),
      ],
      commands,
    );
    expect(skillApplied.segments).toHaveLength(3);
  });

  test("slashCommandTrigger searches templates by slug, title, and description", async () => {
    const commands = mapPromptTemplatesToCommands([
      staticTemplate,
      variableTemplate,
    ]);
    const trigger = slashCommandTrigger(commands);
    const signal = new AbortController().signal;
    const search = async (q: string) =>
      (await trigger.onSearch?.(q, { signal })) ?? [];

    expect((await search("rev")).map((s) => s.label)).toEqual(["review"]);
    expect((await search("会议纪要")).map((s) => s.label)).toEqual(["summary"]);
    expect((await search("PR 评审")).map((s) => s.label)).toEqual(["review"]);
  });
});
