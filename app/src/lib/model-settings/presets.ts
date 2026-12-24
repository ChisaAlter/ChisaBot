import { normalizeModelBaseUrl } from "../../../../shared/model-base-url";
import type { ModelSettingsDraft } from "./form";

export type ModelProviderPresetCategory =
  | "global"
  | "china"
  | "local"
  | "custom";

export type ModelProviderPreset = {
  id: string;
  label: string;
  /** Short note shown under the picker when this preset is active. */
  description?: string;
  provider: ModelSettingsDraft["provider"];
  baseUrl: string;
  defaultModel: string;
  modelPlaceholder: string;
  useApiKey: boolean;
  category: ModelProviderPresetCategory;
  featured?: boolean;
};

/**
 * Shared provider preset catalog used by both onboarding and admin chat model settings.
 * Includes global, Chinese, local, and custom OpenAI-compatible / Anthropic endpoints.
 */
export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    modelPlaceholder: "例如 deepseek-chat、deepseek-reasoner",
    useApiKey: true,
    category: "china",
    featured: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    modelPlaceholder: "例如 gpt-4o、gpt-4.1、o3-mini",
    useApiKey: true,
    category: "global",
    featured: true,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-20250514",
    modelPlaceholder: "例如 claude-sonnet-4-20250514",
    useApiKey: true,
    category: "global",
    featured: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4o",
    modelPlaceholder: "例如 openai/gpt-4o、anthropic/claude-sonnet-4",
    useApiKey: true,
    category: "global",
    featured: true,
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    provider: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "Qwen/Qwen2.5-72B-Instruct",
    modelPlaceholder: "例如 Qwen/Qwen2.5-72B-Instruct、deepseek-ai/DeepSeek-V3",
    useApiKey: true,
    category: "china",
    featured: true,
  },
  {
    id: "moonshot",
    label: "Moonshot",
    provider: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-8k",
    modelPlaceholder: "例如 moonshot-v1-8k、kimi-k2-0711-preview",
    useApiKey: true,
    category: "china",
    featured: true,
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    provider: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    modelPlaceholder: "例如 glm-4-plus、glm-4-air",
    useApiKey: true,
    category: "china",
    featured: true,
  },
  {
    id: "qwen",
    label: "通义千问",
    provider: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    modelPlaceholder: "例如 qwen-plus、qwen-max、qwen-turbo",
    useApiKey: true,
    category: "china",
    featured: true,
  },
  {
    id: "minimax",
    label: "MiniMax",
    provider: "openai",
    baseUrl: "https://api.minimax.cn/v1",
    defaultModel: "MiniMax-M1",
    modelPlaceholder: "例如 MiniMax-M1、MiniMax-Text-01",
    useApiKey: true,
    category: "china",
  },
  {
    id: "volcengine",
    label: "火山引擎",
    provider: "openai",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-1-5-pro-32k-250115",
    modelPlaceholder: "例如 doubao-1-5-pro-32k-250115 或接入点 ID",
    useApiKey: true,
    category: "china",
  },
  {
    id: "stepfun",
    label: "阶跃星辰",
    provider: "openai",
    baseUrl: "https://api.stepfun.com/v1",
    defaultModel: "step-2-16k",
    modelPlaceholder: "例如 step-2-16k、step-1-8k",
    useApiKey: true,
    category: "china",
  },
  {
    id: "groq",
    label: "Groq",
    provider: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    modelPlaceholder: "例如 llama-3.3-70b-versatile",
    useApiKey: true,
    category: "global",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    provider: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    modelPlaceholder: "例如 gemini-2.5-flash、gemini-2.5-pro",
    useApiKey: true,
    category: "global",
  },
  {
    id: "ollama",
    label: "服务器本机 Ollama（127.0.0.1）",
    description:
      "地址由服务器解析，不是你的浏览器电脑；仅当 Ollama 运行在 ChisaBot 服务器上时可用。",
    provider: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5:14b",
    modelPlaceholder: "例如 qwen2.5:14b、llama3.2:latest",
    useApiKey: false,
    category: "local",
    featured: true,
  },
  {
    id: "lmstudio",
    label: "服务器本机 LM Studio（127.0.0.1）",
    description:
      "地址由服务器解析，不是你的浏览器电脑；仅当 LM Studio 运行在 ChisaBot 服务器上时可用。",
    provider: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "",
    modelPlaceholder: "例如 qwen2.5-7b-instruct",
    useApiKey: false,
    category: "local",
  },
  {
    id: "magpie",
    label: "Magpie 网关（Docker Compose）",
    description:
      "仅 Docker Compose 部署可用；地址由服务器解析为 compose 服务名 magpie。",
    provider: "openai",
    baseUrl: "http://magpie:3425/v1",
    defaultModel: "",
    modelPlaceholder: "搜索或输入 Magpie 开放的模型 ID",
    useApiKey: true,
    category: "local",
    featured: true,
  },
  {
    id: "custom-openai",
    label: "自定义 OpenAI",
    provider: "openai",
    baseUrl: "",
    defaultModel: "",
    modelPlaceholder: "搜索或输入模型 ID",
    useApiKey: true,
    category: "custom",
    featured: true,
  },
  {
    id: "custom-anthropic",
    label: "自定义 Anthropic",
    provider: "anthropic",
    baseUrl: "",
    defaultModel: "",
    modelPlaceholder: "例如 claude-sonnet-4-20250514",
    useApiKey: true,
    category: "custom",
  },
];

function safeNormalizeBaseUrl(
  provider: ModelSettingsDraft["provider"],
  baseUrl: string,
): string | null {
  try {
    const trimmed = baseUrl.trim();
    if (!trimmed) return null;
    return normalizeModelBaseUrl(provider, trimmed);
  } catch {
    return null;
  }
}

export function findMatchingModelPreset(
  provider: ModelSettingsDraft["provider"],
  baseUrl: string,
): ModelProviderPreset | undefined {
  const normalized = safeNormalizeBaseUrl(provider, baseUrl);
  if (!normalized) {
    return MODEL_PROVIDER_PRESETS.find(
      (preset) => preset.category === "custom" && preset.provider === provider,
    );
  }
  const exact = MODEL_PROVIDER_PRESETS.find((preset) => {
    if (!preset.baseUrl || preset.provider !== provider) return false;
    return (
      safeNormalizeBaseUrl(preset.provider, preset.baseUrl) === normalized
    );
  });
  if (exact) return exact;
  // Also match localhost <-> 127.0.0.1 for local Ollama / LM Studio
  try {
    const target = new URL(normalized);
    if (target.hostname === "localhost" || target.hostname === "127.0.0.1") {
      const localMatch = MODEL_PROVIDER_PRESETS.find((preset) => {
        if (preset.category !== "local" || preset.provider !== provider)
          return false;
        const presetUrl = new URL(preset.baseUrl);
        return (
          presetUrl.port === target.port &&
          presetUrl.pathname === target.pathname
        );
      });
      if (localMatch) return localMatch;
    }
  } catch {
    // Ignore malformed URLs and fall back to custom preset.
  }
  return MODEL_PROVIDER_PRESETS.find(
    (preset) => preset.category === "custom" && preset.provider === provider,
  );
}

/**
 * Apply a provider preset to a model settings draft.
 * Preserves any existing API Key only when editing the same provider and endpoint.
 */
export function applyModelPresetToDraft(
  previous: ModelSettingsDraft,
  preset: ModelProviderPreset,
): ModelSettingsDraft {
  const prevNormalized = safeNormalizeBaseUrl(
    previous.provider,
    previous.baseUrl,
  );
  const nextNormalized = safeNormalizeBaseUrl(preset.provider, preset.baseUrl);
  const sameEndpoint =
    previous.provider === preset.provider &&
    prevNormalized !== null &&
    nextNormalized !== null &&
    prevNormalized === nextNormalized;

  return {
    ...previous,
    provider: preset.provider,
    baseUrl: preset.baseUrl,
    model: sameEndpoint ? previous.model : preset.defaultModel,
    useApiKey: preset.useApiKey,
    apiKey: preset.useApiKey && sameEndpoint ? previous.apiKey : "",
  };
}
