import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  coolingDown,
  FallbackExhaustedError,
  fallbackLanguageModel,
  invalidateModelCooldownsForConfigChange,
  isModelPlanUnavailable,
  isModelRefusalHeld,
  markModelPlanUnavailable,
  modelCooldownConfigVersion,
  resetModelCooldowns,
} from "../src/agents/model-fallback";
import { createModelKeyPool } from "../src/conversations/key-pool";
import {
  createModelSettingsService,
  type ModelSettingsSnapshot,
  type ModelSettingsStore,
  modelPoolId,
} from "../src/model-settings";

const joinSecret = (...parts: string[]) => parts.join("");
const makeFakeSk = (suffix: string) => joinSecret("sk", "-", suffix);
const makeFakeGhp = (suffix: string) => joinSecret("ghp", "_", suffix);

type ModelMock = {
  modelId: string;
  doGenerate: (options: unknown) => Promise<unknown>;
  doStream: (options: unknown) => Promise<unknown>;
};

function wrapModel(model: ModelMock, now?: () => number): ModelMock {
  return fallbackLanguageModel(model as never, model.modelId, {
    candidates: async () => [],
    build: () => null,
    log: () => {},
    ...(now ? { now } : {}),
  }) as unknown as ModelMock;
}

function quotaError(
  message = "Daily quota reached. Try again in 19h 51m",
): Error {
  return Object.assign(new Error(message), { statusCode: 429 });
}

function refusalError(): Error {
  return Object.assign(new Error("model not found"), { statusCode: 404 });
}

function memoryStore(): {
  store: ModelSettingsStore;
  get: () => ModelSettingsSnapshot | null;
} {
  let snapshot: ModelSettingsSnapshot | null = null;
  return {
    store: {
      read: async () => snapshot,
      update: async (change) => {
        snapshot = await change(snapshot);
        return snapshot;
      },
    },
    get: () => snapshot,
  };
}

describe("provider configuration version binds hold and cooldown state", () => {
  beforeEach(() => {
    resetModelCooldowns();
  });
  afterEach(() => {
    resetModelCooldowns();
  });

  test("configuration change invalidates quota cooldown, refusal hold and plan unavailability", async () => {
    const versionBefore = modelCooldownConfigVersion();
    const quotaPrimary: ModelMock = {
      modelId: "prov/quota",
      doGenerate: async () => {
        throw quotaError();
      },
      doStream: async () => {
        throw quotaError();
      },
    };
    await expect(wrapModel(quotaPrimary).doGenerate({})).rejects.toBeInstanceOf(
      FallbackExhaustedError,
    );
    expect(coolingDown("prov/quota")).toBe(true);

    const refusalPrimary: ModelMock = {
      modelId: "prov/refused",
      doGenerate: async () => {
        throw refusalError();
      },
      doStream: async () => {
        throw refusalError();
      },
    };
    await expect(
      wrapModel(refusalPrimary).doGenerate({}),
    ).rejects.toBeInstanceOf(FallbackExhaustedError);
    expect(isModelRefusalHeld("prov/refused")).toBe(true);
    expect(coolingDown("prov/refused")).toBe(true);

    markModelPlanUnavailable("prov/plan");
    expect(isModelPlanUnavailable("prov/plan")).toBe(true);

    const versionAfter = invalidateModelCooldownsForConfigChange();
    expect(versionAfter).toBe(versionBefore + 1);
    expect(coolingDown("prov/quota")).toBe(false);
    expect(isModelRefusalHeld("prov/refused")).toBe(false);
    expect(coolingDown("prov/refused")).toBe(false);
    expect(isModelPlanUnavailable("prov/plan")).toBe(false);

    let primaryCalls = 0;
    const recovered: ModelMock = {
      modelId: "prov/quota",
      doGenerate: async () => {
        primaryCalls += 1;
        return { ok: true };
      },
      doStream: async () => {
        primaryCalls += 1;
        return { ok: true };
      },
    };
    expect(await wrapModel(recovered).doGenerate({})).toEqual({ ok: true });
    expect(primaryCalls).toBe(1);
  });

  test("saving provider settings invalidates old model cooldowns and key-pool cooldowns even on the same endpoint", async () => {
    const keyPool = createModelKeyPool();
    const { store } = memoryStore();
    const encryptionKey = Buffer.alloc(32, 5).toString("base64");
    const service = createModelSettingsService({
      store,
      encryptionKey,
      fallback: {
        provider: "openai",
        model: "gpt-4o",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      },
      fallbackApiKey: async () => makeFakeSk("env-key-1234567890abcdef"),
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
      keyPool,
    });
    const poolId = modelPoolId({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
    });
    const descriptor = [{ id: "__primary__", label: "主密钥" }];
    const initialKey = makeFakeSk("initial-key-1234567890");
    await service.save({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      useApiKey: true,
      apiKey: initialKey,
    });
    expect(keyPool.selectKey(poolId, "t1").key?.apiKey).toBe(initialKey);
    keyPool.reportResult(poolId, "__primary__", 429, { "retry-after": "120" });
    expect(keyPool.getPoolStatus(poolId, descriptor)[0]?.healthy).toBe(false);

    const quotaPrimary: ModelMock = {
      modelId: "prov/model",
      doGenerate: async () => {
        throw quotaError();
      },
      doStream: async () => {
        throw quotaError();
      },
    };
    await expect(wrapModel(quotaPrimary).doGenerate({})).rejects.toBeInstanceOf(
      FallbackExhaustedError,
    );
    markModelPlanUnavailable("prov/model");
    expect(coolingDown("prov/model")).toBe(true);
    expect(isModelPlanUnavailable("prov/model")).toBe(true);

    // Saving unchanged settings keeps the old holds (no actual configuration change).
    await service.save({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      useApiKey: true,
    });
    expect(coolingDown("prov/model")).toBe(true);
    expect(isModelPlanUnavailable("prov/model")).toBe(true);
    expect(keyPool.getPoolStatus(poolId, descriptor)[0]?.healthy).toBe(false);

    // Same provider/baseUrl, changed model + saved credentials: old config's cooldown state must be gone.
    await service.save({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      useApiKey: true,
    });
    expect(coolingDown("prov/model")).toBe(false);
    expect(isModelPlanUnavailable("prov/model")).toBe(false);
    const afterModelChange = keyPool.getPoolStatus(poolId, descriptor);
    expect(afterModelChange[0]?.healthy).toBe(true);
    expect(afterModelChange[0]?.cooldownUntil).toBeNull();

    keyPool.reportResult(poolId, "__primary__", 401);
    expect(keyPool.getPoolStatus(poolId, descriptor)[0]?.healthy).toBe(false);
    const rotatedKey = makeFakeSk("rotated-key-1234567890");
    await service.save({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      useApiKey: true,
      apiKey: rotatedKey,
    });
    expect(keyPool.selectKey(poolId, "t1").key?.apiKey).toBe(rotatedKey);
    const afterTokenChange = keyPool.getPoolStatus(poolId, descriptor);
    expect(afterTokenChange[0]?.healthy).toBe(true);
    expect(afterTokenChange[0]?.cooldownUntil).toBeNull();
  });

  test("a stale in-flight failure from the old configuration cannot poison the new configuration", async () => {
    let rejectPrimary: (error: Error) => void = () => {};
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const stalePrimary: ModelMock = {
      modelId: "prov/stale",
      doGenerate: () => {
        markStarted();
        return new Promise((_, reject) => {
          rejectPrimary = reject;
        });
      },
      doStream: async () => {
        throw quotaError();
      },
    };
    const call = wrapModel(stalePrimary).doGenerate({});
    await started;
    invalidateModelCooldownsForConfigChange();
    rejectPrimary(quotaError());
    await expect(call).rejects.toThrow(/Daily quota/);
    expect(coolingDown("prov/stale")).toBe(false);

    // If the new configuration is refused again, it enters the wait again.
    const stillRefused: ModelMock = {
      modelId: "prov/stale",
      doGenerate: async () => {
        throw quotaError();
      },
      doStream: async () => {
        throw quotaError();
      },
    };
    await expect(wrapModel(stillRefused).doGenerate({})).rejects.toBeInstanceOf(
      FallbackExhaustedError,
    );
    expect(coolingDown("prov/stale")).toBe(true);
  });

  test("provider error bodies and headers containing fake API keys never enter the agent-context error string", async () => {
    const fakeSk = makeFakeSk("live-FAKEKEY1234567890abcdef");
    const fakeHeaderSecret = makeFakeSk("header-FAKEKEY1234567890abcdef");
    const fakeBodySecret = makeFakeSk("body-FAKEKEY1234567890abcdef");
    const fakeGhp = makeFakeGhp("fakekeyabcdefghijklmnopqrstuvwxyz0123456789");
    const providerError = Object.assign(
      new Error(
        `Unauthorized: Authorization: Bearer ${fakeSk}; api_key=${fakeSk}`,
      ),
      {
        statusCode: 401,
        responseBody: JSON.stringify({
          error: `bad key ${fakeBodySecret}`,
          token: fakeGhp,
        }),
        responseHeaders: {
          authorization: `Bearer ${fakeHeaderSecret}`,
          "x-api-key": fakeHeaderSecret,
        },
      },
    );
    const failing: ModelMock = {
      modelId: "prov/auth",
      doGenerate: async () => {
        throw providerError;
      },
      doStream: async () => {
        throw providerError;
      },
    };
    let caught: unknown;
    try {
      await wrapModel(failing).doGenerate({});
    } catch (error) {
      caught = error;
    }
    const err = caught as Error & {
      statusCode?: number;
      responseBody?: string;
      responseHeaders?: Record<string, unknown>;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(401);
    expect(err.message).not.toContain(fakeSk);
    expect(err.message).not.toContain(fakeHeaderSecret);
    expect(err.responseBody ?? "").not.toContain(fakeBodySecret);
    expect(err.responseBody ?? "").not.toContain(fakeGhp);
    expect(JSON.stringify(err.responseHeaders ?? {})).not.toContain(
      fakeHeaderSecret,
    );

    const quotaWithSecret = Object.assign(
      new Error(`quota exceeded: Authorization: Bearer ${fakeSk}`),
      {
        statusCode: 429,
        responseBody: `{"api_key":"${fakeBodySecret}","token":"${fakeGhp}"}`,
      },
    );
    const exhaustedPrimary: ModelMock = {
      modelId: "prov/leak",
      doGenerate: async () => {
        throw quotaWithSecret;
      },
      doStream: async () => {
        throw quotaWithSecret;
      },
    };
    let exhausted: unknown;
    try {
      await wrapModel(exhaustedPrimary).doGenerate({});
    } catch (error) {
      exhausted = error;
    }
    expect(exhausted).toBeInstanceOf(FallbackExhaustedError);
    const message = (exhausted as Error).message;
    expect(message).not.toContain(fakeSk);
    expect(message).not.toContain(fakeBodySecret);
    expect(message).not.toContain(fakeGhp);
    const cause = (exhausted as Error).cause as {
      message?: string;
      responseBody?: string;
    };
    expect(cause.message ?? "").not.toContain(fakeSk);
    expect(cause.responseBody ?? "").not.toContain(fakeBodySecret);
    expect(cause.responseBody ?? "").not.toContain(fakeGhp);
  });

  test("probe reports oversized response as a deterministic size limit instead of a protocol mismatch", async () => {
    const { store } = memoryStore();
    const service = createModelSettingsService({
      store,
      encryptionKey: Buffer.alloc(32, 11).toString("base64"),
      fallback: {
        provider: "openai",
        model: "gpt-4o",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      },
      fallbackApiKey: async () => null,
      fetch: (async () =>
        new Response("x".repeat(1024 * 1024 + 64), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    const result = await service.test({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      useApiKey: true,
      apiKey: makeFakeSk("probe-test-1234567890"),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("大小限制");
    expect(result.message).not.toContain("格式不符合");
  });
});
