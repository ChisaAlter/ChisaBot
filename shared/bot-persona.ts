import { z } from "zod";

export const BOT_PROACTIVITY_VALUES = [
  "restrained",
  "balanced",
  "proactive",
] as const;
export type BotProactivity = (typeof BOT_PROACTIVITY_VALUES)[number];

export const BOT_REPLY_LENGTH_VALUES = [
  "concise",
  "natural",
  "detailed",
] as const;
export type BotReplyLength = (typeof BOT_REPLY_LENGTH_VALUES)[number];

export interface BotPersonaExample {
  user: string;
  bot: string;
}

export interface BotPersonaConfig {
  version: 1;
  /** 乐观并发版本号，防止资料表单与管理弹窗互相覆盖。 */
  revision?: number;
  /** 角色与关系定位（≤ 200 字）。 */
  identity?: string;
  /** 1-5 个语气标签（如「直爽」「温和」「幽默」）。 */
  toneTraits?: string[];
  /** 对用户的称呼（≤ 32 字）。 */
  addressingUser?: string;
  /** 回复篇幅倾向，默认 "natural"。 */
  replyLength?: BotReplyLength;
  /** 主动度倾向，默认 "restrained"。 */
  proactivity?: BotProactivity;
  /** 禁用口头禅（≤ 8 项）。 */
  avoidPhrases?: string[];
  /** 最多 4 组少样本对话（单条 ≤ 160 字）。 */
  examples?: BotPersonaExample[];
}

export const DEFAULT_BOT_PERSONA: BotPersonaConfig = {
  version: 1,
  replyLength: "natural",
  proactivity: "restrained",
};

const noNullBytes = (value: string) => !value.includes("\0");

export const botPersonaExampleSchema: z.ZodType<BotPersonaExample> = z.object({
  user: z
    .string()
    .trim()
    .min(1, "示例提问不能为空。")
    .max(160, "单条示例最多 160 个字。")
    .refine(noNullBytes, "示例内容不能包含空字节。"),
  bot: z
    .string()
    .trim()
    .min(1, "示例回复不能为空。")
    .max(160, "单条示例最多 160 个字。")
    .refine(noNullBytes, "示例内容不能包含空字节。"),
});

export const botPersonaSchema: z.ZodType<BotPersonaConfig> = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0).optional(),
  identity: z
    .string()
    .trim()
    .max(200, "角色与关系定位最多 200 个字。")
    .refine(noNullBytes, "角色定位不能包含空字节。")
    .optional(),
  toneTraits: z
    .array(
      z
        .string()
        .trim()
        .min(1, "语气标签不能为空。")
        .max(24, "单个语气标签最多 24 个字。")
        .refine(noNullBytes, "语气标签不能包含空字节。"),
    )
    .max(5, "语气标签最多 5 个。")
    .optional(),
  addressingUser: z
    .string()
    .trim()
    .max(32, "用户称呼最多 32 个字。")
    .refine(noNullBytes, "用户称呼不能包含空字节。")
    .optional(),
  replyLength: z.enum(BOT_REPLY_LENGTH_VALUES).optional(),
  proactivity: z.enum(BOT_PROACTIVITY_VALUES).optional(),
  avoidPhrases: z
    .array(
      z
        .string()
        .trim()
        .min(1, "禁用口头禅不能为空。")
        .max(40, "单条禁用口头禅最多 40 个字。")
        .refine(noNullBytes, "禁用口头禅不能包含空字节。"),
    )
    .max(8, "禁用口头禅最多 8 项。")
    .optional(),
  examples: z
    .array(botPersonaExampleSchema)
    .max(4, "少样本对话最多 4 组。")
    .optional(),
});

const REPLY_LENGTH_GUIDANCE: Record<BotReplyLength, string> = {
  concise: "简短直接（优先 1-3 句点明核心，非必要不展开）",
  natural: "自然适度（随问题复杂度自然收放）",
  detailed: "详细充分（交代关键背景、依据与步骤）",
};

const PROACTIVITY_GUIDANCE: Record<BotProactivity, string> = {
  restrained:
    "克制（先直答当前问题；有价值的延伸仅在合适时用一句话轻提，不擅自多做一堆）",
  balanced: "适度（办完当前事后，仅在真有用时附带一句下一步建议）",
  proactive:
    "积极（可顺手补齐关联核对或提议后续动作，但涉及对外发送、付款、删除等不可逆操作仍先确认）",
};

function cleanSingleLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\0/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** 从未知 JSONB 值安全读取 `BotPersonaConfig`；非法或缺省时返回 `null`。 */
export function parseBotPersonaConfig(raw: unknown): BotPersonaConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = botPersonaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** 将结构化 `BotPersonaConfig` 渲染为紧凑中文人设提示词片段。 */
export function formatBotPersonaPrompt(
  persona?: BotPersonaConfig | null,
): string {
  if (!persona) return "";
  const lines: string[] = [];

  const identity = cleanSingleLine(persona.identity, 200);
  if (identity) {
    lines.push(`关系定位：${identity}`);
  }

  const addressing = cleanSingleLine(persona.addressingUser, 32);
  if (addressing) {
    lines.push(`称呼对方：${addressing}`);
  }

  const traits = (persona.toneTraits ?? [])
    .map((item) => cleanSingleLine(item, 24))
    .filter(Boolean)
    .slice(0, 5);
  if (traits.length > 0) {
    lines.push(`语气特征：${traits.join("、")}`);
  }

  if (persona.replyLength) {
    lines.push(`回复篇幅：${REPLY_LENGTH_GUIDANCE[persona.replyLength]}`);
  }

  if (persona.proactivity) {
    lines.push(`主动边界：${PROACTIVITY_GUIDANCE[persona.proactivity]}`);
  }

  const avoid = (persona.avoidPhrases ?? [])
    .map((item) => cleanSingleLine(item, 40))
    .filter(Boolean)
    .slice(0, 8);
  if (avoid.length > 0) {
    lines.push(`避免使用的口头禅：${avoid.join("、")}`);
  }

  const examples = (persona.examples ?? [])
    .map((ex) => ({
      user: cleanSingleLine(ex.user, 160),
      bot: cleanSingleLine(ex.bot, 160),
    }))
    .filter((ex) => ex.user && ex.bot)
    .slice(0, 4);
  if (examples.length > 0) {
    lines.push("风格示例（只参考口吻与节奏，不照抄示例中的具体事实）：");
    for (const ex of examples) {
      lines.push(`- 对方：${ex.user}\n  你：${ex.bot}`);
    }
  }

  return lines.join("\n");
}
