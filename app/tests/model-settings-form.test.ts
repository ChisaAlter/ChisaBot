import { describe, expect, test } from "bun:test";
import {
  canReuseSavedModelApiKey,
  type ModelSettingsCurrent,
  type ModelSettingsDraft,
  modelSettingsInput,
  modelSettingsValidation,
  pooledKeysInputFromDraft,
  pooledKeysSaveValidation,
} from "@/lib/model-settings/form";

const SAVED_WITH_KEY: ModelSettingsCurrent = {
  provider: "openai",
  model: "gpt-4o",
  baseUrl: "https://api.openai.com/v1",
  useApiKey: true,
  hasApiKey: true,
  source: "saved",
  pooledKeys: [
    {
      id: "pool-1",
      label: "备用通道 1",
      hasApiKey: true,
      healthy: true,
      cooldownUntil: null,
    },
  ],
};

function makeDraft(
  overrides: Partial<ModelSettingsDraft> = {},
): ModelSettingsDraft {
  return {
    provider: "openai",
    model: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    useApiKey: true,
    apiKey: "",
    pooledKeys: [],
    ...overrides,
  };
}

describe("modelSettingsValidation pooled key guards", () => {
  test("rejects active new or existing pooled keys when useApiKey is false", () => {
    const errors = modelSettingsValidation(
      makeDraft({
        useApiKey: false,
        pooledKeys: [
          {
            kind: "existing",
            id: "pool-1",
            label: "备用通道 1",
            hasApiKey: true,
            newApiKey: "",
            removed: false,
          },
          {
            kind: "new",
            clientKey: "new-1",
            label: "备用通道 2",
            apiKey: "sk-backup-2",
          },
        ],
      }),
      SAVED_WITH_KEY,
    );

    expect(errors.pooledKeys?.["pool-1"]?.apiKey).toContain("不使用 API Key");
    expect(errors.pooledKeys?.["new-1"]?.apiKey).toContain("不使用 API Key");
  });

  test("allows saving with useApiKey false when existing pooled keys are marked removed", () => {
    const errors = modelSettingsValidation(
      makeDraft({
        useApiKey: false,
        pooledKeys: [
          {
            kind: "existing",
            id: "pool-1",
            label: "备用通道 1",
            hasApiKey: true,
            newApiKey: "",
            removed: true,
          },
        ],
      }),
      SAVED_WITH_KEY,
    );

    expect(errors).toEqual({});
  });
});

describe("pooledKeysSaveValidation scoped validation", () => {
  test("validates pooled key fields before checking hidden primary model fields", () => {
    const result = pooledKeysSaveValidation(
      makeDraft({
        model: "",
        baseUrl: "not-a-url",
        useApiKey: true,
        pooledKeys: [
          {
            kind: "new",
            clientKey: "new-1",
            label: "",
            apiKey: "",
          },
        ],
      }),
      {
        ...SAVED_WITH_KEY,
        hasApiKey: false,
      },
    );

    expect(result.errors.model).toBeUndefined();
    expect(result.errors.baseUrl).toBeUndefined();
    expect(result.errors.apiKey).toBeUndefined();
    expect(result.errors.pooledKeys?.["new-1"]?.label).toBeTruthy();
    expect(result.errors.pooledKeys?.["new-1"]?.apiKey).toBeTruthy();
    expect(result.summaryError).toContain("备选 Key");
  });

  test("reports actionable guidance naming missing primary fields in 聊天模型配置", () => {
    const result = pooledKeysSaveValidation(
      makeDraft({
        model: "",
        baseUrl: "invalid",
        useApiKey: true,
        apiKey: "",
        pooledKeys: [
          {
            kind: "new",
            clientKey: "new-1",
            label: "备用通道 1",
            apiKey: "sk-backup-1",
          },
        ],
      }),
      {
        ...SAVED_WITH_KEY,
        hasApiKey: false,
      },
    );

    expect(result.errors).toEqual({});
    expect(result.summaryError).toContain("聊天模型配置");
    expect(result.summaryError).toContain("模型名称");
    expect(result.summaryError).toContain("接口地址（Base URL）");
    expect(result.summaryError).toContain("主 API Key");
  });

  test("blocks saving active pooled keys when useApiKey is false with actionable guidance", () => {
    const result = pooledKeysSaveValidation(
      makeDraft({
        useApiKey: false,
        pooledKeys: [
          {
            kind: "new",
            clientKey: "new-1",
            label: "备用通道 1",
            apiKey: "sk-backup-1",
          },
        ],
      }),
      { ...SAVED_WITH_KEY, useApiKey: false, hasApiKey: false },
    );

    expect(result.errors.pooledKeys?.["new-1"]?.apiKey).toBeTruthy();
    expect(result.summaryError).toContain("聊天模型配置");
    expect(result.summaryError).toContain("此接口需要 API Key");
  });

  test("passes when both pooled keys and primary fields are valid", () => {
    const result = pooledKeysSaveValidation(
      makeDraft({
        pooledKeys: [
          {
            kind: "new",
            clientKey: "new-1",
            label: "备用通道 1",
            apiKey: "sk-backup-1",
          },
        ],
      }),
      SAVED_WITH_KEY,
    );

    expect(result).toEqual({ errors: {}, summaryError: null });
  });
});

describe("pooledKeysInputFromDraft", () => {
  test("returns undefined when useApiKey is false or pooledKeys is empty", () => {
    expect(
      pooledKeysInputFromDraft(
        makeDraft({
          useApiKey: false,
          pooledKeys: [
            {
              kind: "new",
              clientKey: "new-1",
              label: "备用通道 1",
              apiKey: "sk-backup-1",
            },
          ],
        }),
      ),
    ).toBeUndefined();

    expect(
      pooledKeysInputFromDraft(makeDraft({ useApiKey: true, pooledKeys: [] })),
    ).toBeUndefined();
  });

  test("serializes existing, updated, removed, and new pooled keys when useApiKey is true", () => {
    const submissions = pooledKeysInputFromDraft(
      makeDraft({
        useApiKey: true,
        pooledKeys: [
          {
            kind: "existing",
            id: "pool-1",
            label: "  主备 1  ",
            hasApiKey: true,
            newApiKey: "",
            removed: false,
          },
          {
            kind: "existing",
            id: "pool-2",
            label: "主备 2",
            hasApiKey: true,
            newApiKey: "  sk-rotated  ",
            removed: false,
          },
          {
            kind: "existing",
            id: "pool-3",
            label: "旧备用",
            hasApiKey: true,
            newApiKey: "",
            removed: true,
          },
          {
            kind: "new",
            clientKey: "new-1",
            label: "  新增备用 ",
            apiKey: "  sk-new-1 ",
          },
        ],
      }),
    );

    expect(submissions).toEqual([
      { id: "pool-1", label: "主备 1" },
      { id: "pool-2", label: "主备 2", apiKey: "sk-rotated" },
      { id: "pool-3", label: "旧备用", remove: true },
      { label: "新增备用", apiKey: "sk-new-1" },
    ]);
  });
});

describe("canReuseSavedModelApiKey and modelSettingsInput scope", () => {
  test("only permits reusing saved API key when provider and normalized baseUrl match", () => {
    expect(
      canReuseSavedModelApiKey(
        { provider: "openai", baseUrl: "https://api.openai.com/v1/" },
        SAVED_WITH_KEY,
      ),
    ).toBe(true);
    expect(
      canReuseSavedModelApiKey(
        { provider: "anthropic", baseUrl: "https://api.openai.com/v1" },
        SAVED_WITH_KEY,
      ),
    ).toBe(false);
    expect(
      canReuseSavedModelApiKey(
        { provider: "openai", baseUrl: "https://api.openkodo.ai/v1" },
        SAVED_WITH_KEY,
      ),
    ).toBe(false);
    expect(
      canReuseSavedModelApiKey(
        { provider: "openai", baseUrl: "https://api.openai.com/v1" },
        { ...SAVED_WITH_KEY, hasApiKey: false },
      ),
    ).toBe(false);
  });

  test("omits pooledKeys when includePooledKeys is false for chat model saves", () => {
    const draft = makeDraft({
      baseUrl: "https://api.openkodo.ai/v1",
      model: "grok-4.7",
      apiKey: "sk-new-key",
      pooledKeys: [
        {
          kind: "existing",
          id: "pool-1",
          label: "备用通道 1",
          hasApiKey: true,
          newApiKey: "",
          removed: false,
        },
      ],
    });

    const chatPayload = modelSettingsInput(draft, { includePooledKeys: false });
    expect(chatPayload.pooledKeys).toBeUndefined();
    expect(chatPayload.apiKey).toBe("sk-new-key");

    const poolPayload = modelSettingsInput(draft, { includePooledKeys: true });
    expect(poolPayload.pooledKeys).toEqual([{ id: "pool-1", label: "备用通道 1" }]);
  });
});
