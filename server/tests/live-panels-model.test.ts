import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createLivePanelService, toDto } from "../src/live-panels/service";
import type { LivePanelRow, LivePanelStore } from "../src/live-panels/store";

function makePanelRow(overrides: Partial<LivePanelRow> = {}): LivePanelRow {
  const now = new Date("2026-12-09T00:00:00.000Z");
  return {
    id: "panel-1",
    ownerUserId: "user-1",
    botId: "bot-1",
    title: "BTC Price",
    status: "ready",
    spec: null,
    sources: [],
    instruction: "Fetch BTC price",
    dataSources: [],
    sourceState: {},
    refreshMinutes: 60,
    refreshAt: null,
    model: "openai/gpt-4.1",
    modelNotice: null,
    error: null,
    previous: null,
    refreshedAt: now,
    nextRefreshAt: now,
    leaseUntil: null,
    failures: 0,
    position: 0,
    removed: false,
    removedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createTestHarness(initialRow: LivePanelRow) {
  let row = initialRow;
  const setModelCalls: { owner: string; id: string; model: string | null }[] =
    [];
  const setRefreshCalls: {
    owner: string;
    id: string;
    minutes: number | null;
    refreshAt?: string | null;
  }[] = [];

  const store = {
    get: async (_owner: string, _id: string) => row,
    setModel: async (owner: string, id: string, model: string | null) => {
      setModelCalls.push({ owner, id, model });
      row = { ...row, model, modelNotice: null };
      return row;
    },
    setRefresh: async (
      owner: string,
      id: string,
      minutes: number | null,
      refreshAt?: string | null,
    ) => {
      setRefreshCalls.push({ owner, id, minutes, refreshAt });
      row = {
        ...row,
        refreshMinutes: minutes,
        refreshAt: refreshAt ?? null,
      };
      return row;
    },
  } as unknown as LivePanelStore;

  const service = createLivePanelService({
    store,
    runHeadless: async () => {},
  });

  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    c,
    next,
  ) => {
    c.set("actor", { id: "user-1", role: "user", email: "user@example.com" });
    await next();
  };

  const app = service.routes(requireUser);
  return { app, setModelCalls, setRefreshCalls };
}

describe("live panels model contract", () => {
  test("toDto maps model and omits deprecated refreshModel", () => {
    const withModel = toDto(makePanelRow({ model: "anthropic/claude-sonnet" }));
    expect(withModel.model).toBe("anthropic/claude-sonnet");
    expect("refreshModel" in withModel).toBe(false);

    const defaultModel = toDto(makePanelRow({ model: null }));
    expect(defaultModel.model).toBeNull();
    expect("refreshModel" in defaultModel).toBe(false);
  });

  test("PATCH /:id persists model and omits refreshModel in response", async () => {
    const { app, setModelCalls } = createTestHarness(
      makePanelRow({ model: null }),
    );

    const res = await app.request("/panel-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4.1" }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { panel: Record<string, unknown> };
    expect(setModelCalls).toEqual([
      { owner: "user-1", id: "panel-1", model: "openai/gpt-4.1" },
    ]);
    expect(json.panel.model).toBe("openai/gpt-4.1");
    expect("refreshModel" in json.panel).toBe(false);
  });

  test("PATCH /:id clears model back to null when { model: null } is sent", async () => {
    const { app, setModelCalls } = createTestHarness(
      makePanelRow({ model: "openai/gpt-4.1" }),
    );

    const res = await app.request("/panel-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: null }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { panel: Record<string, unknown> };
    expect(setModelCalls).toEqual([
      { owner: "user-1", id: "panel-1", model: null },
    ]);
    expect(json.panel.model).toBeNull();
    expect("refreshModel" in json.panel).toBe(false);
  });

  test("PATCH /:id ignores unknown refreshModel key", async () => {
    const { app, setModelCalls, setRefreshCalls } = createTestHarness(
      makePanelRow({ model: "openai/gpt-4.1", refreshMinutes: 60 }),
    );

    const onlyRefreshModel = await app.request("/panel-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshModel: "anthropic/claude-sonnet" }),
    });

    expect(onlyRefreshModel.status).toBe(400);
    expect(setModelCalls).toHaveLength(0);

    const withCadence = await app.request("/panel-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshModel: "anthropic/claude-sonnet",
        refreshMinutes: 120,
      }),
    });

    expect(withCadence.status).toBe(200);
    const json = (await withCadence.json()) as {
      panel: Record<string, unknown>;
    };
    expect(setModelCalls).toHaveLength(0);
    expect(setRefreshCalls).toEqual([
      { owner: "user-1", id: "panel-1", minutes: 120, refreshAt: undefined },
    ]);
    expect(json.panel.model).toBe("openai/gpt-4.1");
    expect(json.panel.refreshMinutes).toBe(120);
    expect("refreshModel" in json.panel).toBe(false);
  });
});
