import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * 输入框智能的服务端形状。设置与快捷短语按登录用户隔离；候选按 (用户, Bot) 隔离，
 * 服务器已经算好来源与排序，浏览器只渲染，不重新推导规则。
 */

export type ComposerSettings = {
  /** 总开关：关掉后候选、学习与将来的 AI 功能全部停止。 */
  enabled: boolean;
  /** AI 建议开关（PR5 上线前只作为偏好保存）。 */
  aiEnabled: boolean;
  /** 行内补全开关（PR6 上线前只作为偏好保存）。 */
  completionEnabled: boolean;
  /** 学习习惯开关：关时不记录新习惯，也不出习惯候选。 */
  learningEnabled: boolean;
  /** 本地候选开关：关时快捷短语与习惯都不出。 */
  localCompletionEnabled: boolean;
};

export type QuickPhrase = {
  id: string;
  text: string;
  position: number;
};

export type PromptTemplate = {
  id: string;
  slug: string;
  title: string;
  description: string;
  content: string;
  position: number;
  createdAt: string;
  updatedAt: string | null;
};

export type ComposerCandidate = {
  source: "phrase" | "habit" | "ai";
  text: string;
  useCount: number;
};

export const composerKeys = {
  all: ["composer"] as const,
  settings: () => ["composer", "settings"] as const,
  phrases: () => ["composer", "quick-phrases"] as const,
  templates: () => ["composer", "prompt-templates"] as const,
  candidates: (botId: string | null, prefix: string) =>
    ["composer", "candidates", { botId, prefix }] as const,
  aiSuggestions: (botId: string | null, text: string) =>
    ["composer", "ai-suggestions", { botId, text }] as const,
};

export function composerSettingsQueryOptions() {
  return queryOptions({
    queryKey: composerKeys.settings(),
    queryFn: (): Promise<ComposerSettings> =>
      client("/api/composer/settings", "settings", {
        fallback: "无法加载输入框设置。",
      }),
  });
}

export function quickPhrasesQueryOptions() {
  return queryOptions({
    queryKey: composerKeys.phrases(),
    queryFn: (): Promise<QuickPhrase[]> =>
      client("/api/composer/quick-phrases", "phrases", {
        fallback: "无法加载快捷短语。",
      }),
  });
}

export function promptTemplatesQueryOptions() {
  return queryOptions({
    queryKey: composerKeys.templates(),
    queryFn: (): Promise<PromptTemplate[]> =>
      client("/api/composer/prompt-templates", "templates", {
        fallback: "无法加载个人提示词模板。",
      }),
    staleTime: 30_000,
  });
}

/**
 * 候选随输入逐键变化：prefix 进 key，每个前缀一条缓存。候选条只在有前缀时查询，
 * 空输入不发请求；调用方自行 debounce，避免一键一请求。
 */
export function composerCandidatesQueryOptions(
  botId: string | null,
  prefix: string,
) {
  const params = new URLSearchParams();
  if (botId) params.set("botId", botId);
  params.set("prefix", prefix);
  return queryOptions({
    queryKey: composerKeys.candidates(botId, prefix),
    queryFn: (): Promise<ComposerCandidate[]> =>
      client(`/api/composer/candidates?${params}`, "candidates", {
        fallback: "无法加载输入候选。",
      }),
    enabled: prefix.trim().length > 0,
    staleTime: 30_000,
  });
}

/**
 * AI 输入建议（PR5）：上下文尾部进 key，服务器端已限流 / 去重 / 缓存，
 * 浏览器只在 aiEnabled 开启、输入为空且有对话上下文时查询；返回空或失败都静默，
 * 候选条是被动的，从不为建议打扰输入。
 */
export function composerAiSuggestionsQueryOptions(
  botId: string | null,
  contextKey: string,
  context: readonly { role: "user" | "bot"; text: string }[],
) {
  return queryOptions({
    queryKey: composerKeys.aiSuggestions(botId, contextKey),
    queryFn: (): Promise<ComposerCandidate[]> =>
      client("/api/composer/ai-suggestions", "suggestions", {
        method: "POST",
        body: { botId, context },
        fallback: "无法加载 AI 输入建议。",
      }),
    enabled: Boolean(botId) && contextKey.length > 0,
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * 行内补全（PR6）：草稿文本进 key，服务端限流 / 缓存兜底；
 * 只在 completionEnabled 开启且文本稳定（调用方防抖）时查询。
 */
export function composerInlineCompletionQueryOptions(text: string) {
  return queryOptions({
    queryKey: ["composer", "inline-completion", { text }] as const,
    queryFn: (): Promise<string | null> =>
      client("/api/composer/inline-completion", "completion", {
        method: "POST",
        body: { text },
        fallback: "无法加载行内补全。",
      }),
    enabled: text.trim().length >= 2 && [...text].length <= 480,
    staleTime: 10_000,
    retry: false,
  });
}
