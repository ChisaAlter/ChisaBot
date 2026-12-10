import { describe, expect, test } from "bun:test";
import {
  type ModelSettingsCurrent,
  type ModelSettingsDraft,
  modelDiscoveryInput,
  modelDiscoveryValidation,
} from "../src/lib/model-settings/form";
import {
  applyModelPresetToDraft,
  findMatchingModelPreset,
  MODEL_PROVIDER_PRESETS,
} from "../src/lib/model-settings/presets";

const EMPTY_CURRENT: ModelSettingsCurrent = {
  provider: "openai",
  model: "",
  baseUrl: "",
  useApiKey: false,
  hasApiKey: false,
  source: "environment",
};

describe("shared model provider presets", () => {
  test("provides at least 15 global, Chinese, local, and custom presets", () => {
    expect(MODEL_PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(15);
    const ids = new Set(MODEL_PROVIDER_PRESETS.map((p) => p.id));
    for (const requiredId of [
      "openai",
      "anthropic",
      "deepseek",
      "openrouter",
      "siliconflow",
      "moonshot",
      "zhipu",
      "qwen",
      "minimax",
      "volcengine",
      "stepfun",
      "groq",
      "ollama",
      "lmstudio",
      "magpie",
      "custom-openai",
      "custom-anthropic",
    ]) {
      expect(ids.has(requiredId)).toBe(true);
    }
    const magpie = MODEL_PROVIDER_PRESETS.find((p) => p.id === "magpie");
    expect(magpie).toBeDefined();
    expect(magpie?.featured).toBe(false);
    expect(magpie?.provider).toBe("openai");
    expect(magpie?.baseUrl).toBe("http://magpie:3425/v1");
    expect(magpie?.useApiKey).toBe(true);
    expect(magpie?.category).toBe("local");
    const categories = new Set(MODEL_PROVIDER_PRESETS.map((p) => p.category));
    expect(categories.has("global")).toBe(true);
    expect(categories.has("china")).toBe(true);
    expect(categories.has("local")).toBe(true);
    expect(categories.has("custom")).toBe(true);
  });

  test("preserves existing API key only when staying on the same provider and endpoint", () => {
    const deepseek = MODEL_PROVIDER_PRESETS.find((p) => p.id === "deepseek");
    const openai = MODEL_PROVIDER_PRESETS.find((p) => p.id === "openai");
    const ollama = MODEL_PROVIDER_PRESETS.find((p) => p.id === "ollama");
    expect(deepseek && openai && ollama).toBeTruthy();
    if (!deepseek || !openai || !ollama) return;

    const draft: ModelSettingsDraft = {
      provider: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-reasoner",
      useApiKey: true,
      apiKey: "sk-deepseek-keep",
    };

    const reappliedSame = applyModelPresetToDraft(draft, deepseek);
    expect(reappliedSame.apiKey).toBe("sk-deepseek-keep");
    expect(reappliedSame.model).toBe("deepseek-reasoner");

    const switchedProvider = applyModelPresetToDraft(draft, openai);
    expect(switchedProvider.apiKey).toBe("");
    expect(switchedProvider.baseUrl).toBe("https://api.openai.com/v1");
    expect(switchedProvider.model).toBe("gpt-4o");

    const switchedLocal = applyModelPresetToDraft(draft, ollama);
    expect(switchedLocal.useApiKey).toBe(false);
    expect(switchedLocal.apiKey).toBe("");
    expect(switchedLocal.baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  test("matches canonical provider URLs and localhost/127.0.0.1 Ollama endpoints", () => {
    expect(
      findMatchingModelPreset("openai", "https://api.deepseek.com")?.id,
    ).toBe("deepseek");
    expect(
      findMatchingModelPreset("anthropic", "https://api.anthropic.com")?.id,
    ).toBe("anthropic");
    expect(
      findMatchingModelPreset("openai", "http://localhost:11434/v1")?.id,
    ).toBe("ollama");
    expect(
      findMatchingModelPreset("openai", "http://magpie:3425/v1")?.id,
    ).toBe("magpie");
    expect(
      findMatchingModelPreset("openai", "http://magpie:3425")?.id,
    ).toBe("magpie");
    expect(
      findMatchingModelPreset("openai", "https://custom.gateway.internal/v1")
        ?.id,
    ).toBe("custom-openai");
    expect(
      findMatchingModelPreset("anthropic", "https://custom.claude.internal/v1")
        ?.id,
    ).toBe("custom-anthropic");
  });

  test("discovery validation allows empty model ID and enforces stored-key reuse rules", () => {
    const savedDeepSeek: ModelSettingsCurrent = {
      provider: "openai",
      model: "deepseek-chat",
      baseUrl: "https://api.deepseek.com/v1",
      useApiKey: true,
      hasApiKey: true,
      source: "saved",
    };

    // Editing saved endpoint without re-typing API key and with empty model ID -> valid
    const sameEndpointDraft: ModelSettingsDraft = {
      provider: "openai",
      model: "",
      baseUrl: "https://api.deepseek.com/v1",
      useApiKey: true,
      apiKey: "",
    };
    expect(
      modelDiscoveryValidation(sameEndpointDraft, savedDeepSeek),
    ).toEqual({});
    expect(modelDiscoveryInput(sameEndpointDraft)).toEqual({
      provider: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      useApiKey: true,
    });

    // Switching endpoint without entering a new key -> apiKey error
    const changedEndpointDraft: ModelSettingsDraft = {
      provider: "openai",
      model: "",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: "",
    };
    const changedErrors = modelDiscoveryValidation(
      changedEndpointDraft,
      savedDeepSeek,
    );
    expect(changedErrors.apiKey).toBeTruthy();

    // Local Ollama with useApiKey: false -> valid without key or model
    const ollamaDraft: ModelSettingsDraft = {
      provider: "openai",
      model: "",
      baseUrl: "http://127.0.0.1:11434/v1",
      useApiKey: false,
      apiKey: "",
    };
    expect(modelDiscoveryValidation(ollamaDraft, EMPTY_CURRENT)).toEqual({});
  });
});
