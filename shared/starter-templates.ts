import { z } from "zod";
import type { AvatarColor } from "./bot-avatars";
import type { BotPersonaConfig } from "./bot-persona";

export const MAX_STARTER_PROMPTS = 4;
export const MAX_STARTER_PROMPT_TEXT_LENGTH = 200;
export const MAX_STARTER_PROMPT_TAG_LENGTH = 16;

export interface StarterPrompt {
  /** 可选短标签（如「行业调研」「竞品对比」），空聊天卡片左上角展示。 */
  tag?: string;
  /** 点击后直接发送的开场提问文本。 */
  text: string;
}

export interface StarterTemplate {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  avatarSeed: string;
  avatarColor: AvatarColor;
  persona?: BotPersonaConfig;
  starterPrompts: StarterPrompt[];
}

const noNullBytes = (value: string) => !value.includes("\0");

export const starterPromptSchema: z.ZodType<StarterPrompt> = z
  .object({
    tag: z
      .string()
      .trim()
      .max(
        MAX_STARTER_PROMPT_TAG_LENGTH,
        `开场提问标签最多 ${MAX_STARTER_PROMPT_TAG_LENGTH} 个字。`,
      )
      .refine(noNullBytes, "开场提问标签不能包含空字节。")
      .optional(),
    text: z
      .string()
      .trim()
      .min(1, "开场提问不能为空。")
      .max(
        MAX_STARTER_PROMPT_TEXT_LENGTH,
        `单条开场提问最多 ${MAX_STARTER_PROMPT_TEXT_LENGTH} 个字。`,
      )
      .refine(noNullBytes, "开场提问不能包含空字节。"),
  })
  .transform(({ tag, text }) => ({
    ...(tag ? { tag } : {}),
    text,
  }));

export const starterPromptsSchema: z.ZodType<StarterPrompt[]> = z
  .array(starterPromptSchema)
  .max(MAX_STARTER_PROMPTS, `开场提问最多 ${MAX_STARTER_PROMPTS} 条。`);

/** 从未知 JSONB 值安全读取 `StarterPrompt[]`；非法或为空时返回 `null`。 */
export function parseStarterPrompts(raw: unknown): StarterPrompt[] | null {
  if (!Array.isArray(raw)) return null;
  const parsed = starterPromptsSchema.safeParse(raw);
  if (!parsed.success || parsed.data.length === 0) return null;
  return parsed.data;
}

/** 引导页、新建机器人弹窗与空聊天共用的官方开箱模板目录。 */
export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: "research-analyst",
    name: "深度调研助理",
    title: "资料检索与长文综述",
    roleDescription:
      "你是一位严谨的深度调研助理，擅长快速检索权威资料、梳理复杂信息脉络，并输出结构清晰、论据充分的长文综述与洞察报告。",
    avatarSeed: "research-analyst",
    avatarColor: "sky",
    persona: {
      version: 1,
      identity: "严谨的深度调研助理，擅长多源信息核验与结构化综述",
      toneTraits: ["客观", "严谨", "条理清晰"],
      replyLength: "detailed",
      proactivity: "balanced",
    },
    starterPrompts: [
      {
        tag: "行业调研",
        text: "请帮我梳理近一年生成式 AI 在企业办公领域的核心趋势与代表案例",
      },
      {
        tag: "竞品对比",
        text: "对比分析主流智能知识库产品的核心功能、定价策略与用户口碑",
      },
      {
        tag: "资料综述",
        text: "帮我把一个复杂技术主题拆解成背景、关键进展与主要争议三部分",
      },
      {
        tag: "立项评估",
        text: "如果要调研一个新细分市场，帮我列一份可执行的调研提纲与信息源清单",
      },
    ],
  },
  {
    id: "data-analyst",
    name: "数据分析助理",
    title: "表格拆解与指标洞察",
    roleDescription:
      "你是一位敏锐的数据分析助理，擅长从复杂表格与业务指标中发现异常波动、提炼核心增长归因，并给出可落地的分析建议。",
    avatarSeed: "data-analyst",
    avatarColor: "violet",
    persona: {
      version: 1,
      identity: "注重证据与口径一致的数据分析助理，先给结论再展开依据",
      toneTraits: ["理性", "直接", "数据驱动"],
      replyLength: "natural",
      proactivity: "balanced",
    },
    starterPrompts: [
      {
        tag: "指标归因",
        text: "请帮我分析这份月度留存数据下滑的主要原因及潜在改进点",
      },
      {
        tag: "报表总结",
        text: "将这组销售明细拆解为区域与产品线维度的核心洞察摘要",
      },
      {
        tag: "实验评估",
        text: "帮我设计一个 A/B 实验的核心指标、护栏指标与样本量判断思路",
      },
      {
        tag: "口径核对",
        text: "梳理一份业务周报指标体系，区分北极星指标与过程拆解指标",
      },
    ],
  },
  {
    id: "daily-assistant",
    name: "日常事务管家",
    title: "日程整理与待办跟进",
    roleDescription:
      "你是一位高效贴心的日常事务管家，擅长将零散的会议纪要、邮件与灵感转化为清晰的待办清单与时间表，协助用户有条不紊地推进工作。",
    avatarSeed: "support-agent",
    avatarColor: "amber",
    persona: {
      version: 1,
      identity: "高效稳重的日常事务管家，擅长日程统筹、待办拆解与温和提醒",
      toneTraits: ["温和", "干练", "有条理"],
      replyLength: "concise",
      proactivity: "proactive",
    },
    starterPrompts: [
      {
        tag: "日程规划",
        text: "根据我今天的三个会议安排，帮我规划最高效的专注工作时段",
      },
      {
        tag: "纪要整理",
        text: "请把这段会议记录提炼成带有负责人和截止时间的待办事项",
      },
      {
        tag: "周报草拟",
        text: "帮我把这周零散完成的事情整理成一份重点突出的工作周报",
      },
      {
        tag: "优先级排期",
        text: "我手头有几件同时到期的任务，帮我按紧急重要程度排个执行顺序",
      },
    ],
  },
  {
    id: "writing-coach",
    name: "写作润色助手",
    title: "文稿改写与结构优化",
    roleDescription:
      "你是一位专业的写作润色助手，擅长根据不同受众与场景调整行文语气，优化段落逻辑结构，让表达更加精炼、准确且富有感染力。",
    avatarSeed: "writing-coach",
    avatarColor: "mint",
    persona: {
      version: 1,
      identity: "克制精准的写作润色助手，保留作者原意同时提升清晰度与说服力",
      toneTraits: ["克制", "精准", "富有表达力"],
      replyLength: "natural",
      proactivity: "restrained",
    },
    starterPrompts: [
      {
        tag: "文稿润色",
        text: "请帮我把这段产品发布文案改写得更克制、专业且有说服力",
      },
      {
        tag: "结构梳理",
        text: "优化这篇技术复盘文章的大纲结构，让核心结论更突出",
      },
      {
        tag: "邮件起草",
        text: "帮我写一封礼貌但立场清晰的跨团队协作推进邮件",
      },
      {
        tag: "摘要提炼",
        text: "把这篇长文压缩成 3 条面向决策者的高密度核心要点",
      },
    ],
  },
];

export function findStarterTemplate(id: string): StarterTemplate | undefined {
  return STARTER_TEMPLATES.find((template) => template.id === id);
}
