import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { AbstractAgent } from "@ag-ui/client";
import type { MiddlewareHandler } from "hono";
import { EMPTY } from "rxjs";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import type { AuditEventInput, AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { registeredAgentFromRow } from "../src/conversation-runtime";
import {
  classifyModelUnavailableError,
  createLivePanelService,
  toDto,
} from "../src/live-panels/service";
import {
  createLivePanelStore,
  LivePanelError,
  type LivePanelRow,
  type LivePanelStore,
} from "../src/live-panels/store";
import { resolveScopedAgentModelConnection } from "../src/model-connection-context";
import { createTurnRunner, type RunnerLike } from "../src/turns/run-turn";

const VALID_SPEC = JSON.stringify({
  root: "root",
  elements: {
    root: { type: "Stack", props: {}, children: ["m1"] },
    m1: { type: "Metric", props: { label: "价格", value: "$82,000" } },
  },
});

function makeRow(id: string, extra: Partial<LivePanelRow> = {}): LivePanelRow {
  const now = new Date("2026-12-01T00:00:00.000Z");
  return {
    id,
    ownerUserId: "user-1",
    botId: "bot-builtin",
    title: "比特币行情",
    status: "ready",
    spec: VALID_SPEC,
    sources: [{ name: "CoinGecko", url: "https://api.coingecko.com" }],
    instruction: "查比特币最新价格",
    dataSources: [],
    sourceState: {},
    refreshMinutes: 60,
    refreshAt: null,
    model: null,
    modelNotice: null,
    error: null,
    previous: null,
    refreshedAt: now,
    nextRefreshAt: null,
    leaseUntil: null,
    failures: 0,
    position: 0,
    removed: false,
    removedAt: null,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function makeMemoryStore(initial: Record<string, LivePanelRow>) {
  const rows: Record<string, LivePanelRow> = { ...initial };
  const store = {
    async get(owner: string, id: string): Promise<LivePanelRow> {
      const row = rows[id];
      if (!row || row.ownerUserId !== owner) {
        throw new LivePanelError("没有这个面板", 404);
      }
      return row;
    },
    async list(owner: string, botId: string): Promise<LivePanelRow[]> {
      return Object.values(rows).filter(
        (r) => r.ownerUserId === owner && r.botId === botId && !r.removed,
      );
    },
    async claim(owner: string, id: string): Promise<boolean> {
      const row = await store.get(owner, id);
      if (row.removed) return false;
      if (row.leaseUntil && row.leaseUntil.getTime() > Date.now()) return false;
      row.leaseUntil = new Date(Date.now() + 60_000);
      return true;
    },
    async release(owner: string, id: string): Promise<void> {
      const row = rows[id];
      if (row && row.ownerUserId === owner) row.leaseUntil = null;
    },
    async update(
      owner: string,
      id: string,
      input: { spec: string; title?: string },
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      if (row.removed) throw new LivePanelError("这个面板已经删除了", 404);
      const now = new Date();
      row.spec = input.spec;
      if (input.title) row.title = input.title;
      row.status = "ready";
      row.error = null;
      row.failures = 0;
      row.refreshedAt = now;
      row.updatedAt = now;
      return row;
    },
    async fail(
      owner: string,
      id: string,
      reason: string,
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      row.status = row.spec ? "ready" : "failed";
      row.error = reason;
      row.failures += 1;
      row.updatedAt = new Date();
      return row;
    },
    async defer(
      owner: string,
      id: string,
      reason: string,
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      row.error = reason;
      row.updatedAt = new Date();
      return row;
    },
    async setModel(
      owner: string,
      id: string,
      model: string | null,
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      if (row.removed) throw new LivePanelError("这个面板已经删除了", 404);
      row.model = model?.trim() || null;
      row.modelNotice = null;
      row.updatedAt = new Date();
      return row;
    },
    async setModelNotice(
      owner: string,
      id: string,
      notice: string | null,
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      if (row.removed) throw new LivePanelError("这个面板已经删除了", 404);
      row.modelNotice = notice?.trim() ? notice.trim().slice(0, 300) : null;
      row.updatedAt = new Date();
      return row;
    },
    async setRefresh(
      owner: string,
      id: string,
      minutes: number | null,
      refreshAt?: string | null,
    ): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      row.refreshMinutes = refreshAt ? 1440 : minutes;
      row.refreshAt = refreshAt ?? null;
      row.updatedAt = new Date();
      return row;
    },
    async undoEdit(owner: string, id: string): Promise<LivePanelRow> {
      const row = await store.get(owner, id);
      const prev = row.previous as {
        title?: string;
        spec?: string;
        sourceState?: Record<string, unknown>;
      } | null;
      if (!prev?.spec) throw new LivePanelError("没有可以撤销的修改", 409);
      row.title = prev.title ?? row.title;
      row.spec = prev.spec;
      if (prev.sourceState) {
        const { __meta_model: _legacy, ...rest } = prev.sourceState;
        row.sourceState = rest as LivePanelRow["sourceState"];
      }
      row.previous = null;
      row.error = null;
      row.status = "ready";
      row.updatedAt = new Date();
      return row;
    },
  };
  return { rows, store: store as unknown as LivePanelStore };
}

function authMiddleware(
  getActor: () => { id: string; role: "admin" | "user" },
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    const actor = getActor();
    c.set("actor", {
      id: actor.id,
      email: `${actor.id}@chisabot.test`,
      role: actor.role,
    });
    await next();
  };
}

describe("CB-088 架构去寄生化与无 ALS 守卫", () => {
  test("live-panels store 与 index.ts 彻底移除 PANEL_MODEL_KEY 与 panelModelOverrideStorage", () => {
    const storeSrc = readFileSync(
      path.join(import.meta.dir, "../src/live-panels/store.ts"),
      "utf8",
    );
    const indexSrc = readFileSync(
      path.join(import.meta.dir, "../src/index.ts"),
      "utf8",
    );
    expect(storeSrc).not.toContain("PANEL_MODEL_KEY");
    expect(storeSrc).not.toContain("readPanelModel");
    expect(indexSrc).not.toContain("panelModelOverrideStorage");
  });

  test("迁移 SQL 新增可空列并幂等回填剥离 source_state.__meta_model", () => {
    const schemaSql = readFileSync(
      path.join(import.meta.dir, "../drizzle/0074_live_panels_model.sql"),
      "utf8",
    );
    const backfillSql = readFileSync(
      path.join(
        import.meta.dir,
        "../drizzle/0075_backfill_live_panels_model.sql",
      ),
      "utf8",
    );
    expect(schemaSql).toContain('ADD COLUMN "model" text');
    expect(schemaSql).toContain('ADD COLUMN "model_notice" text');
    expect(backfillSql).toContain("__meta_model");
    expect(backfillSql).toContain("\"source_state\" - '__meta_model'");
    expect(backfillSql).toContain('WHEN "model" IS NULL');
  });

  test("undoEdit 保留用户已选 model 且剥离历史 previous.sourceState.__meta_model", async () => {
    const { rows, store } = makeMemoryStore({
      lp_undo: makeRow("lp_undo", {
        title: "新标题",
        model: "openai/gpt-4o-mini",
        previous: {
          title: "旧标题",
          spec: VALID_SPEC,
          sourceState: {
            __meta_model: { ok: false, value: "legacy/m", at: "", ms: 0 },
            src_1: { ok: true, value: 42, at: "", ms: 10 },
          },
        },
      }),
    });
    const service = createLivePanelService({
      store,
      runHeadless: async () => {},
      log: () => {},
    });
    const routes = service.routes(
      authMiddleware(() => ({ id: "user-1", role: "user" })),
    );
    const res = await routes.request("http://t/lp_undo/undo-edit", {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      panel: { title: string; model: string | null };
    };
    expect(body.panel.title).toBe("旧标题");
    expect(body.panel.model).toBe("openai/gpt-4o-mini");
    expect(rows.lp_undo?.sourceState).not.toHaveProperty("__meta_model");
  });

  test("真实 createLivePanelStore 的 setModel / setModelNotice / undoEdit 精确写入正式列并剥离历史寄生键", async () => {
    let current = makeRow("lp_real", {
      title: "新标题",
      model: "openai/gpt-4o-mini",
      modelNotice: "旧回退说明",
      previous: {
        title: "旧标题",
        spec: VALID_SPEC,
        dataSources: [],
        sourceState: {
          __meta_model: { ok: false, value: "legacy/m", at: "", ms: 0 },
          src_1: { ok: true, value: 99, at: "", ms: 12 },
        },
      },
    });
    const updates: Record<string, unknown>[] = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [current],
          }),
        }),
      }),
      update: () => ({
        set: (payload: Record<string, unknown>) => ({
          where: async () => {
            updates.push(payload);
            current = { ...current, ...(payload as Partial<LivePanelRow>) };
          },
        }),
      }),
    };
    const realStore = createLivePanelStore(fakeDb as never);

    await realStore.setModel("user-1", "lp_real", "anthropic/claude-haiku");
    expect(updates[0]).toMatchObject({
      model: "anthropic/claude-haiku",
      modelNotice: null,
    });
    expect(updates[0]).not.toHaveProperty("sourceState");

    await realStore.setModelNotice("user-1", "lp_real", "已自动回退默认模型");
    expect(updates[1]).toMatchObject({ modelNotice: "已自动回退默认模型" });
    expect(updates[1]).not.toHaveProperty("error");

    const undone = await realStore.undoEdit("user-1", "lp_real");
    expect(updates[2]).not.toHaveProperty("model");
    expect(updates[2]?.sourceState).toEqual({
      src_1: { ok: true, value: 99, at: "", ms: 12 },
    });
    expect(undone.model).toBe("anthropic/claude-haiku");
  });
});

describe("CB-088 PATCH /api/live-panels/:id 权限、类型与目录校验", () => {
  const catalogModels = [
    { id: "openai/gpt-4o-mini", label: "GPT-4o mini", provider: "openai" },
    {
      id: "anthropic/claude-haiku",
      label: "Claude Haiku",
      provider: "anthropic",
    },
  ];

  function setupRoutes(options?: {
    catalogFails?: boolean;
    bots?: Record<string, { type: string } | null>;
  }) {
    const { rows, store } = makeMemoryStore({
      lp_builtin: makeRow("lp_builtin", {
        ownerUserId: "user-1",
        botId: "bot-builtin",
        modelNotice: "旧回退提示",
      }),
      lp_remote: makeRow("lp_remote", {
        ownerUserId: "user-1",
        botId: "bot-remote",
      }),
      lp_removed: makeRow("lp_removed", {
        ownerUserId: "user-1",
        botId: "bot-builtin",
        removed: true,
      }),
      lp_other: makeRow("lp_other", {
        ownerUserId: "user-2",
        botId: "bot-builtin",
      }),
    });
    const bots = options?.bots ?? {
      "bot-builtin": { type: "built_in" },
      "bot-remote": { type: "remote_ag_ui" },
    };
    const service = createLivePanelService({
      store,
      runHeadless: async () => {},
      log: () => {},
      modelCatalog: {
        list: async () => {
          if (options?.catalogFails) throw new Error("upstream 502");
          return { fetchedAt: Date.now(), models: catalogModels };
        },
      },
      resolveBotForActor: async (_actor, botId) => bots[botId] ?? null,
    });
    const routes = service.routes(
      authMiddleware(() => ({ id: "user-1", role: "user" })),
    );
    return { rows, routes };
  }

  test("合法模型支持 model 与 refreshModel 字段，保存后清空 modelNotice 并返回完整 DTO", async () => {
    const { rows, routes } = setupRoutes();
    const res = await routes.request("http://t/lp_builtin", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      panel: {
        model: string | null;
        refreshModel: string | null;
        modelNotice: string | null;
      };
    };
    expect(body.panel.model).toBe("openai/gpt-4o-mini");
    expect(body.panel.refreshModel).toBe("openai/gpt-4o-mini");
    expect(body.panel.modelNotice).toBeNull();
    expect(rows.lp_builtin?.model).toBe("openai/gpt-4o-mini");
    expect(rows.lp_builtin?.modelNotice).toBeNull();

    // 兼容旧 refreshModel 字段切回 null（跟随默认模型）
    const resetRes = await routes.request("http://t/lp_builtin", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshModel: null }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      panel: { model: string | null; refreshModel: string | null };
    };
    expect(resetBody.panel.model).toBeNull();
    expect(resetBody.panel.refreshModel).toBeNull();
  });

  test("拒绝外部 Bot（409）、他人面板（404）、已删面板（404）与不可见 Bot（404）", async () => {
    const { routes } = setupRoutes();
    const remoteRes = await routes.request("http://t/lp_remote", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(remoteRes.status).toBe(409);

    const otherRes = await routes.request("http://t/lp_other", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(otherRes.status).toBe(404);

    const removedRes = await routes.request("http://t/lp_removed", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(removedRes.status).toBe(404);

    const hiddenBot = setupRoutes({ bots: {} });
    const hiddenRes = await hiddenBot.routes.request("http://t/lp_builtin", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(hiddenRes.status).toBe(404);
  });

  test("拒绝非法模型 ID（400）、不在目录中的模型（400）及目录不可用（409）", async () => {
    const { routes } = setupRoutes();
    for (const bad of [
      "",
      "bad model with space",
      "bad\nid",
      "x".repeat(201),
    ]) {
      const res = await routes.request("http://t/lp_builtin", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: bad }),
      });
      expect(res.status).toBe(400);
    }

    const unknownRes = await routes.request("http://t/lp_builtin", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "vendor/removed-model" }),
    });
    expect(unknownRes.status).toBe(400);

    const failedCatalog = setupRoutes({ catalogFails: true });
    const errRes = await failedCatalog.routes.request("http://t/lp_builtin", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o-mini" }),
    });
    expect(errRes.status).toBe(409);
  });
});

describe("CB-088 无头刷新预检、运行期回退与 modelNotice 独立于 error/stale", () => {
  test("指定模型可用时以该模型刷新，并清空历史 modelNotice", async () => {
    const { rows, store } = makeMemoryStore({
      lp_ok: makeRow("lp_ok", {
        model: "openai/gpt-4o-mini",
        modelNotice: "上次已回退",
      }),
    });
    const seen: { model?: string | null; fallback?: unknown }[] = [];
    const service = createLivePanelService({
      store,
      log: () => {},
      modelCatalog: {
        list: async () => ({
          fetchedAt: Date.now(),
          models: [
            {
              id: "openai/gpt-4o-mini",
              label: "GPT-4o mini",
              provider: "openai",
            },
          ],
          providers: [
            { id: "openai", name: "OpenAI", enabled: true, ready: true },
          ],
        }),
      },
      resolveModelConnection: async () => ({
        model: {
          provider: "openai",
          defaultModel: "openai/gpt-4o",
          useApiKey: true,
        },
        apiKey: "sk-valid",
      }),
      runHeadless: async ({ ownerUserId, panelId, model, modelFallback }) => {
        seen.push({ model, fallback: modelFallback });
        await store.update(ownerUserId, panelId, { spec: VALID_SPEC });
      },
    });

    const result = await service.refreshAndWait("user-1", "lp_ok");
    expect(result.ok).toBe(true);
    expect(seen).toEqual([
      { model: "openai/gpt-4o-mini", fallback: undefined },
    ]);
    expect(rows.lp_ok?.error).toBeNull();
    expect(rows.lp_ok?.modelNotice).toBeNull();
    expect(rows.lp_ok?.model).toBe("openai/gpt-4o-mini");
  });

  test("预检：模型已不在目录中时直接走默认模型刷新，成功后写 modelNotice 且不写 error", async () => {
    const { rows, store } = makeMemoryStore({
      lp_missing: makeRow("lp_missing", { model: "vendor/deleted-model" }),
    });
    const seen: { model?: string | null; fallback?: unknown }[] = [];
    const service = createLivePanelService({
      store,
      log: () => {},
      modelCatalog: {
        list: async () => ({
          fetchedAt: Date.now(),
          stale: false,
          models: [
            { id: "openai/gpt-4o", label: "GPT-4o", provider: "openai" },
          ],
        }),
      },
      runHeadless: async ({ ownerUserId, panelId, model, modelFallback }) => {
        seen.push({ model, fallback: modelFallback });
        await store.update(ownerUserId, panelId, { spec: VALID_SPEC });
      },
    });

    const result = await service.refreshAndWait("user-1", "lp_missing");
    expect(result.ok).toBe(true);
    expect(seen).toEqual([
      {
        model: null,
        fallback: {
          requestedModel: "vendor/deleted-model",
          reason: "model_not_in_catalog",
        },
      },
    ]);
    expect(rows.lp_missing?.error).toBeNull();
    expect(rows.lp_missing?.status).toBe("ready");
    expect(rows.lp_missing?.modelNotice).toContain("vendor/deleted-model");
    expect(rows.lp_missing?.modelNotice).toContain("默认模型");
    const dto = toDto(rows.lp_missing as LivePanelRow);
    expect(dto.error).toBeNull();
    expect(dto.modelNotice).toBe(rows.lp_missing?.modelNotice ?? null);
  });

  test("预检：提供方停用或缺少凭据（ready=false）时自动回退默认模型并写原因", async () => {
    const { rows, store } = makeMemoryStore({
      lp_off: makeRow("lp_off", { model: "anthropic/claude-haiku" }),
      lp_nokey: makeRow("lp_nokey", { model: "deepseek/chat" }),
    });
    const service = createLivePanelService({
      store,
      log: () => {},
      modelCatalog: {
        list: async () => ({
          fetchedAt: Date.now(),
          models: [
            {
              id: "anthropic/claude-haiku",
              label: "Haiku",
              provider: "anthropic",
            },
            { id: "deepseek/chat", label: "DeepSeek", provider: "deepseek" },
          ],
        }),
      },
      magpieStatus: async () => ({
        configured: true,
        reachable: true,
        providers: [
          {
            id: "anthropic",
            name: "Anthropic",
            enabled: false,
            ready: true,
            models: 1,
          },
          {
            id: "deepseek",
            name: "DeepSeek",
            enabled: true,
            ready: false,
            models: 1,
          },
        ],
      }),
      runHeadless: async ({ ownerUserId, panelId, model }) => {
        expect(model).toBeNull();
        await store.update(ownerUserId, panelId, { spec: VALID_SPEC });
      },
    });

    expect((await service.refreshAndWait("user-1", "lp_off")).ok).toBe(true);
    expect(rows.lp_off?.error).toBeNull();
    expect(rows.lp_off?.modelNotice).toContain("停用");

    expect((await service.refreshAndWait("user-1", "lp_nokey")).ok).toBe(true);
    expect(rows.lp_nokey?.error).toBeNull();
    expect(rows.lp_nokey?.modelNotice).toContain("凭据");
  });

  test("运行期兜底：目录 stale 跳过预检，首次刷新抛 UNKNOWN_MODEL/401 时用默认模型重跑 1 次并写 modelNotice", async () => {
    const { rows, store } = makeMemoryStore({
      lp_runtime: makeRow("lp_runtime", { model: "vendor/stale-model" }),
    });
    const calls: { model?: string | null; fallback?: unknown }[] = [];
    const service = createLivePanelService({
      store,
      log: () => {},
      modelCatalog: {
        list: async () => ({
          fetchedAt: Date.now() - 60_000,
          stale: true,
          models: [
            { id: "openai/gpt-4o", label: "GPT-4o", provider: "openai" },
          ],
        }),
      },
      runHeadless: async ({ ownerUserId, panelId, model, modelFallback }) => {
        calls.push({ model, fallback: modelFallback });
        if (model === "vendor/stale-model") {
          const err = new Error("UNKNOWN_MODEL: vendor/stale-model not found");
          (err as Error & { statusCode?: number }).statusCode = 404;
          throw err;
        }
        await store.update(ownerUserId, panelId, { spec: VALID_SPEC });
      },
    });

    const result = await service.refreshAndWait("user-1", "lp_runtime");
    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      { model: "vendor/stale-model", fallback: undefined },
      {
        model: null,
        fallback: {
          requestedModel: "vendor/stale-model",
          reason: "model_unavailable",
        },
      },
    ]);
    expect(rows.lp_runtime?.error).toBeNull();
    expect(rows.lp_runtime?.modelNotice).toContain("vendor/stale-model");
    expect(rows.lp_runtime?.modelNotice).toContain("默认模型");
  });

  test("普通网络错误不误判为模型不可用，不静默回退", async () => {
    expect(
      classifyModelUnavailableError(new Error("ECONNREFUSED")).matched,
    ).toBe(false);
    expect(
      classifyModelUnavailableError(new Error("request timeout after 30s"))
        .matched,
    ).toBe(false);

    const { rows, store } = makeMemoryStore({
      lp_net: makeRow("lp_net", { model: "openai/gpt-4o-mini" }),
    });
    let attempts = 0;
    const service = createLivePanelService({
      store,
      log: () => {},
      runHeadless: async () => {
        attempts += 1;
        throw new Error("ECONNREFUSED upstream");
      },
    });
    const result = await service.refreshAndWait("user-1", "lp_net");
    expect(result.ok).toBe(false);
    expect(attempts).toBe(1);
    expect(rows.lp_net?.error).toContain("刷新失败");
    expect(rows.lp_net?.modelNotice).toBeNull();
  });
});

class StubAgent extends AbstractAgent {
  constructor(
    agentId: string,
    readonly resolvedModelId: string,
  ) {
    super({ agentId });
  }
  run() {
    return EMPTY;
  }
}

describe("CB-088 全链路串联：面板刷新 → governedTurnRunner → agentResolver → 审计落库与并发隔离", () => {
  test("显式透传模型覆盖、写入 turn.model_resolved 审计（无密钥）且并发同 Bot 互不串味", async () => {
    const auditWrites: AuditEventInput[] = [];
    const auditStore: AuditStore = {
      insert: async (event) => {
        auditWrites.push(event);
      },
    };
    const seenModelsByAgentCall: string[] = [];

    const resolveConnectionForAgent = (
      agentId: string,
      modelOverride?: string | null,
    ) =>
      resolveScopedAgentModelConnection(
        agentId,
        async () => ({
          model: {
            provider: "openai" as const,
            defaultModel: modelOverride || "openai/default-model",
            baseUrl: "https://gateway.test/v1",
          },
          apiKey: "super-secret-api-key",
        }),
        modelOverride,
      );

    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        registeredAgentFromRow({
          id: "bot-1",
          name: "Bot 1",
          type: "built_in",
          title: "Bot",
          roleDescription: "Helper",
          configuration: { systemPrompt: "Help" },
        }),
      ],
      model: { provider: "openai", defaultModel: "openai/default-model" },
      resolveModelApiKey: async () => "super-secret-api-key",
      resolveConnectionForAgent,
    });

    const { store } = makeMemoryStore({
      lp_fast: makeRow("lp_fast", {
        botId: "bot-1",
        model: "openai/fast-mini",
      }),
      lp_fallback: makeRow("lp_fallback", {
        botId: "bot-1",
        model: "vendor/gone-model",
      }),
    });

    const runner: RunnerLike = {
      ownsThreadLease: true,
      run: ({ agent, input }) => ({
        subscribe(observer) {
          void (async () => {
            const panelId = input.threadId.replace("thread:", "");
            await store.update("user-1", panelId, { spec: VALID_SPEC });
            agent.addMessage({
              id: `reply-${panelId}`,
              role: "assistant",
              content: "已更新面板",
            });
            observer.complete();
          })();
          return { unsubscribe: () => undefined };
        },
      }),
      stop: async () => true,
    };

    const governedTurnRunner = createTurnRunner({
      conversations: {
        getOrCreateThread: async () => ({}),
        getThreadMessages: async () => ({ messages: [] }),
      },
      runner,
      auditStore,
      resolveModelForAudit: async ({ agentId, model }) =>
        (await resolveConnectionForAgent(agentId, model)).model.defaultModel,
      buildAgentFor: async ({ ownerUserId, agentId, initiator, model }) => {
        const built = await resolver.resolveAgentForActor(
          { id: ownerUserId, role: "user" },
          agentId,
          { initiator, modelOverride: model },
        );
        const conn = await resolveConnectionForAgent(agentId, model);
        seenModelsByAgentCall.push(conn.model.defaultModel);
        expect(built).toBeDefined();
        return new StubAgent(agentId, conn.model.defaultModel);
      },
    });

    const service = createLivePanelService({
      store,
      log: () => {},
      modelCatalog: {
        list: async () => ({
          fetchedAt: Date.now(),
          models: [
            {
              id: "openai/default-model",
              label: "Default",
              provider: "openai",
            },
            { id: "openai/fast-mini", label: "Fast Mini", provider: "openai" },
          ],
        }),
      },
      runHeadless: async ({
        ownerUserId,
        botId,
        instruction,
        panelId,
        model,
        modelFallback,
        signal,
      }) => {
        await governedTurnRunner({
          ownerUserId,
          routineId: panelId,
          agentId: botId,
          threadId: `thread:${panelId}`,
          instruction,
          initiator: { kind: "routine", id: panelId },
          model: model ?? null,
          ...(modelFallback ? { modelFallback } : {}),
          signal,
        });
      },
    });

    const [fastRes, fallbackRes] = await Promise.all([
      service.refreshAndWait("user-1", "lp_fast"),
      service.refreshAndWait("user-1", "lp_fallback"),
    ]);

    expect(fastRes.ok).toBe(true);
    expect(fallbackRes.ok).toBe(true);
    expect(seenModelsByAgentCall.sort()).toEqual([
      "openai/default-model",
      "openai/fast-mini",
    ]);

    const resolvedEvents = auditWrites.filter(
      (event) => event.eventType === "turn.model_resolved",
    );
    expect(resolvedEvents).toHaveLength(2);
    const serialized = JSON.stringify(resolvedEvents);
    expect(serialized).not.toContain("super-secret-api-key");

    const fastAudit = resolvedEvents.find(
      (e) => e.payload?.routineId === "lp_fast",
    );
    expect(fastAudit?.payload).toMatchObject({
      routineId: "lp_fast",
      agentId: "bot-1",
      threadId: "thread:lp_fast",
      requestedModel: "openai/fast-mini",
      effectiveModel: "openai/fast-mini",
      fallback: false,
    });

    const fallbackAudit = resolvedEvents.find(
      (e) => e.payload?.routineId === "lp_fallback",
    );
    expect(fallbackAudit?.payload).toMatchObject({
      routineId: "lp_fallback",
      agentId: "bot-1",
      threadId: "thread:lp_fallback",
      requestedModel: "vendor/gone-model",
      effectiveModel: "openai/default-model",
      fallback: true,
      fallbackReason: "model_not_in_catalog",
    });
  });
});
