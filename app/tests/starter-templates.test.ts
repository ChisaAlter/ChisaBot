import { describe, expect, test } from "bun:test";
import {
  agentInputFrom,
  profileFormSchema,
  withProfileDefaults,
} from "../src/lib/agents/form";
import {
  INTRO_TRIES,
  resolveIntroPrompts,
} from "../src/routes/_authed/_app/channel/new";
import {
  MAX_STARTER_PROMPTS,
  STARTER_TEMPLATES,
} from "../../shared/starter-templates";

describe("App starter templates, form validation, and empty chat prompts", () => {
  test("profileFormSchema validates starterPrompts count and non-empty text", () => {
    const valid = profileFormSchema.safeParse({
      name: "深度调研助理",
      title: "资料检索与长文综述",
      roleDescription: "严谨的深度调研助理",
      starterPrompts: [
        { tag: "行业调研", text: "梳理近一年 AI 趋势" },
        { tag: "", text: "对比竞品定价策略" },
      ],
    });
    expect(valid.success).toBe(true);

    const tooMany = profileFormSchema.safeParse({
      name: "深度调研助理",
      title: "资料检索与长文综述",
      roleDescription: "严谨的深度调研助理",
      starterPrompts: Array.from(
        { length: MAX_STARTER_PROMPTS + 1 },
        (_, i) => ({
          tag: "标签",
          text: `问题 ${i + 1}`,
        }),
      ),
    });
    expect(tooMany.success).toBe(false);

    const emptyText = profileFormSchema.safeParse({
      name: "深度调研助理",
      title: "资料检索与长文综述",
      roleDescription: "严谨的深度调研助理",
      starterPrompts: [{ tag: "行业调研", text: "   " }],
    });
    expect(emptyText.success).toBe(false);
  });

  test("withProfileDefaults and agentInputFrom normalize starterPrompts", () => {
    const values = withProfileDefaults({
      name: "  数据分析助理 ",
      title: "",
      roleDescription: "你是数据分析助理，帮我拆解业务指标。",
      visibility: "private",
      endpoint: "",
      authValue: "",
      starterPrompts: [
        { tag: "  指标归因  ", text: "  分析留存下滑原因  " },
        { tag: "   ", text: "拆解区域销售数据" },
      ],
    });
    const input = agentInputFrom(values);
    expect(input.starterPrompts).toEqual([
      { tag: "指标归因", text: "分析留存下滑原因" },
      { text: "拆解区域销售数据" },
    ]);
  });

  test("resolveIntroPrompts uses bot starterPrompts and falls back to INTRO_TRIES", () => {
    const template = STARTER_TEMPLATES[0];
    if (!template) throw new Error("Expected starter template");

    const fromBot = resolveIntroPrompts(template.starterPrompts);
    expect(fromBot.length).toBe(template.starterPrompts.length);
    expect(fromBot[0]).toEqual({
      tag: template.starterPrompts[0]?.tag ?? "快速开始",
      text: template.starterPrompts[0]?.text ?? "",
    });

    const untagged = resolveIntroPrompts([{ text: "帮我总结今天的工作" }]);
    expect(untagged).toEqual([
      { tag: "快速开始", text: "帮我总结今天的工作" },
    ]);

    const fallbackUndefined = resolveIntroPrompts(undefined);
    expect(fallbackUndefined.map((item) => item.text)).toEqual([
      ...INTRO_TRIES,
    ]);

    const fallbackEmpty = resolveIntroPrompts([]);
    expect(fallbackEmpty.map((item) => item.text)).toEqual([...INTRO_TRIES]);
  });
});
