import { describe, expect, test } from "bun:test";
import { resolveTabFromHash, resolveTabTarget } from "@/lib/settings/tab-hash";

type ModelTab = "chat" | "multimodal" | "speech" | "search";

const MODEL_TAB_ANCHORS: Record<string, ModelTab> = {
  "models.chat-model": "chat",
  "models.fallback-models": "chat",
  "models.history-summary": "chat",
  "models.context-policy": "chat",
  "fallback-models": "chat",
  "context-policy": "chat",
  "models.image-model": "multimodal",
  "models.vision-model": "multimodal",
  "models.media-pool": "multimodal",
  "image-model": "multimodal",
  "vision-model": "multimodal",
  "media-pool": "multimodal",
  "models.speech-service": "speech",
  "speech-service": "speech",
  "models.web-search": "search",
  "web-search": "search",
};

describe("settings tab-hash resolution", () => {
  test("resolves #find=page.item hashes to the owning tab", () => {
    expect(resolveTabFromHash("#find=models.image-model", MODEL_TAB_ANCHORS, "chat")).toBe("multimodal");
    expect(resolveTabFromHash("find=models.speech-service", MODEL_TAB_ANCHORS, "chat")).toBe("speech");
    expect(resolveTabFromHash("#find=models.web-search", MODEL_TAB_ANCHORS, "chat")).toBe("search");
  });

  test("resolves legacy fragment hashes like #image-model and #fallback-models", () => {
    expect(resolveTabFromHash("#image-model", MODEL_TAB_ANCHORS, "chat")).toBe("multimodal");
    expect(resolveTabFromHash("vision-model", MODEL_TAB_ANCHORS, "chat")).toBe("multimodal");
    expect(resolveTabFromHash("#media-pool", MODEL_TAB_ANCHORS, "chat")).toBe("multimodal");
  });

  test("handles encoded hashes and unknown targets safely", () => {
    expect(resolveTabFromHash("find%3Dmodels.web-search", MODEL_TAB_ANCHORS, "chat")).toBe("search");
    expect(resolveTabTarget("", MODEL_TAB_ANCHORS)).toBeNull();
    expect(resolveTabTarget("#unknown", MODEL_TAB_ANCHORS)).toBeNull();
    expect(resolveTabFromHash("#unknown", MODEL_TAB_ANCHORS, "chat")).toBe("chat");
  });
});
