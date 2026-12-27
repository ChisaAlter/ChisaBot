import { describe, expect, test } from "bun:test";
import {
  createModelFallbackService,
  type ModelFallbackStore,
} from "../src/agents/model-fallback-settings";

/**
 * R4-2.7（OpenBot #41999）：保存备用模型时即时告知不可用——不等 failover 真发生才发现 backup 无效。
 * 保存照常成功（不阻塞管理员的记忆），但响应带按当前完整目录核对的不可用清单。
 */

function memoryStore(): ModelFallbackStore & { written: string[][] } {
  const written: string[][] = [];
  let value: string[] = [];
  return {
    written,
    async read() {
      return value;
    },
    async write(models) {
      written.push([...models]);
      value = [...models];
      return models;
    },
  };
}

const CATALOG = {
  models: [
    { id: "clinepass/free/good-1", supportsTools: true },
    { id: "clinepass/free/no-tools", supportsTools: false },
    { id: "clinepass/free/good-2" },
  ] as const,
  stale: false,
};

describe("model fallback save-time availability feedback (R4-2.7)", () => {
  test("save reports models missing from a fresh catalog as unavailable", async () => {
    const store = memoryStore();
    const service = createModelFallbackService({
      store,
      catalog: async () => ({ models: [...CATALOG.models], stale: false }),
    });
    const result = await service.save({
      models: ["clinepass/free/good-1", "clinepass/free/retired"],
    });
    expect(result.models).toEqual([
      "clinepass/free/good-1",
      "clinepass/free/retired",
    ]);
    expect(result.checked).toBe(true);
    expect(result.unavailable).toEqual(["clinepass/free/retired"]);
    // 保存本身不被拦截——管理员可能 knowingly 先存后配。
    expect(store.written).toHaveLength(1);
  });

  test("models without tool support are reported unavailable (fallback needs tools)", async () => {
    const store = memoryStore();
    const service = createModelFallbackService({
      store,
      catalog: async () => ({ models: [...CATALOG.models] }),
    });
    const result = await service.save({
      models: ["clinepass/free/no-tools", "clinepass/free/good-2"],
    });
    expect(result.checked).toBe(true);
    expect(result.unavailable).toEqual(["clinepass/free/no-tools"]);
  });

  test("stale or unreadable catalog does not block saving and reports checked=false", async () => {
    const store = memoryStore();
    const stale = createModelFallbackService({
      store,
      catalog: async () => ({ models: [...CATALOG.models], stale: true }),
    });
    const staleResult = await stale.save({ models: ["anything/x"] });
    expect(staleResult.checked).toBe(false);
    expect(staleResult.unavailable).toEqual([]);

    const failing = createModelFallbackService({
      store,
      catalog: async () => {
        throw new Error("catalog down");
      },
    });
    const failedResult = await failing.save({ models: ["anything/x"] });
    expect(failedResult.checked).toBe(false);
    expect(failedResult.unavailable).toEqual([]);
    expect(failedResult.models).toEqual(["anything/x"]);
  });

  test("empty save needs no catalog check", async () => {
    const store = memoryStore();
    let catalogCalls = 0;
    const service = createModelFallbackService({
      store,
      catalog: async () => {
        catalogCalls += 1;
        return { models: [...CATALOG.models] };
      },
    });
    const result = await service.save({ models: [] });
    expect(result.unavailable).toEqual([]);
    expect(catalogCalls).toBe(0);
  });

  test("no catalog dependency means unchecked but still saves", async () => {
    const store = memoryStore();
    const service = createModelFallbackService({ store });
    const result = await service.save({ models: ["a/b"] });
    expect(result.checked).toBe(false);
    expect(result.models).toEqual(["a/b"]);
  });
});
