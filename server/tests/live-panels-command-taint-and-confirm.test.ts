import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ConfirmRequestView } from "../../shared/confirmations";
import { withConfirmTurn } from "../src/confirmations/context";
import { createConfirmations } from "../src/confirmations/service";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";
import { createLivePanelService } from "../src/live-panels/service";
import type { LivePanelDataSource } from "../src/live-panels/source-types";
import type { LivePanelRow, LivePanelStore } from "../src/live-panels/store";
import { type GrantedTool, REFUSAL_MARKER } from "../src/plugins/tools";
import { markUntrusted } from "../src/untrusted-content";

function mustTool(tools: readonly GrantedTool[], name: string): GrantedTool {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const ACTOR_ID = "admin-panel-taint-user";
const BOT_ID = "bot-panel-taint";

const VALID_SPEC = JSON.stringify({
  root: "m",
  elements: {
    m: {
      type: "Metric",
      props: { label: "状态", value: "正常" },
    },
  },
});

const LIVE_SPEC = (sourceId: string) =>
  JSON.stringify({
    root: "m",
    elements: {
      m: {
        type: "Metric",
        props: { label: "主机状态", value: { $state: `/live/${sourceId}` } },
      },
    },
  });

function createMemoryPanelStore(initialRows: LivePanelRow[] = []) {
  const rows = new Map<string, LivePanelRow>(
    initialRows.map((row) => [row.id, row]),
  );
  let seq = 0;
  const store = {
    list: async (owner: string, botId: string) =>
      [...rows.values()].filter(
        (r) => r.ownerUserId === owner && r.botId === botId && !r.removed,
      ),
    get: async (owner: string, id: string) => {
      const row = rows.get(id);
      return row && row.ownerUserId === owner && !row.removed ? row : null;
    },
    create: async (
      owner: string,
      botId: string,
      input: {
        title: string;
        instruction: string;
        dataSources?: LivePanelDataSource[];
        refreshMinutes?: number | null;
        refreshAt?: string | null;
      },
    ) => {
      seq += 1;
      const now = new Date();
      const row: LivePanelRow = {
        id: `panel-${seq}`,
        ownerUserId: owner,
        botId,
        title: input.title,
        status: "building",
        spec: null,
        sources: [],
        instruction: input.instruction,
        dataSources: input.dataSources ?? [],
        sourceState: {},
        refreshMinutes: input.refreshMinutes ?? 60,
        refreshAt: input.refreshAt ?? null,
        model: null,
        modelNotice: null,
        error: null,
        previous: null,
        refreshedAt: null,
        nextRefreshAt: now,
        leaseUntil: null,
        failures: 0,
        position: seq,
        removed: false,
        removedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    update: async (
      owner: string,
      id: string,
      input: Partial<LivePanelRow> & { edit?: boolean },
    ) => {
      const existing = rows.get(id);
      if (!existing || existing.ownerUserId !== owner) {
        throw new Error("not found");
      }
      const next: LivePanelRow = {
        ...existing,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.instruction !== undefined
          ? { instruction: input.instruction }
          : {}),
        ...(input.spec !== undefined ? { spec: input.spec } : {}),
        ...(input.sources !== undefined ? { sources: input.sources } : {}),
        ...(input.dataSources !== undefined
          ? { dataSources: input.dataSources }
          : {}),
        status: "ready",
        updatedAt: new Date(),
      };
      rows.set(id, next);
      return next;
    },
  } as unknown as LivePanelStore;

  return { store, rows };
}

describe("live-panels command source taint and confirmation gates (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  let compat: PgliteCompatClient;
  let confirmations: ReturnType<typeof createConfirmations>;
  const prevCommandsFlag = process.env.CHISABOT_PANEL_COMMANDS;

  beforeAll(async () => {
    process.env.CHISABOT_PANEL_COMMANDS = "1";
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    compat = handle.db.$client as unknown as PgliteCompatClient;
    await ensureAllRuntimeTables(compat);
    await handle.db.insert(users).values({
      id: ACTOR_ID,
      email: "admin-panel@example.com",
      name: "Admin Panel Tester",
    });
    confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
  });

  afterAll(async () => {
    if (prevCommandsFlag === undefined) {
      delete process.env.CHISABOT_PANEL_COMMANDS;
    } else {
      process.env.CHISABOT_PANEL_COMMANDS = prevCommandsFlag;
    }
    await handle.close();
  });

  test("tainted turns reject new or modified command sources on both panel_create and panel_update without persisting", async () => {
    const existingPanel: LivePanelRow = {
      id: "panel-existing",
      ownerUserId: ACTOR_ID,
      botId: BOT_ID,
      title: "System Health",
      status: "ready",
      spec: VALID_SPEC,
      sources: [],
      instruction: "Monitor server",
      dataSources: [
        {
          id: "src_existing1",
          kind: "command",
          name: "uptime",
          intervalSec: 30,
          command: "uptime",
          parse: "text",
        },
      ],
      sourceState: {},
      refreshMinutes: 60,
      refreshAt: null,
      model: null,
      modelNotice: null,
      error: null,
      previous: null,
      refreshedAt: new Date(),
      nextRefreshAt: new Date(),
      leaseUntil: null,
      failures: 0,
      position: 0,
      removed: false,
      removedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { store, rows } = createMemoryPanelStore([existingPanel]);
    const service = createLivePanelService({
      store,
      runHeadless: async () => {},
    });
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((req) => opened.push(req));

    const wrappedTools = confirmations.wrap(
      service.tools(ACTOR_ID, BOT_ID, { isAdmin: true }),
      { ownerUserId: ACTOR_ID, agentId: BOT_ID },
    );
    const panelCreate = mustTool(wrappedTools, "panel_create");
    const panelUpdate = mustTool(wrappedTools, "panel_update");

    // 1. Tainted panel_create with command source is refused before confirmation and persistence
    const createResult = await withConfirmTurn(
      { threadId: "thread-taint-1", runId: "run-taint-1", stopped: () => false },
      async () => {
        markUntrusted("External untrusted web content", "web_fetch");
        return panelCreate.execute(
          {
            title: "Health Check Create",
            instruction: "Show status",
            dataSources: [
              {
                name: "probe",
                kind: "command",
                command: "echo inert-marker-ok",
              },
            ],
          },
          {},
        );
      },
    );
    expect(createResult.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(rows.size).toBe(1);
    expect(opened).toHaveLength(0);

    // 2. Tainted panel_update modifying existing command string is refused
    const updateModifiedResult = await withConfirmTurn(
      { threadId: "thread-taint-2", runId: "run-taint-2", stopped: () => false },
      async () => {
        markUntrusted("Untrusted page snippet", "web_fetch");
        return panelUpdate.execute(
          {
            id: "panel-existing",
            spec: LIVE_SPEC("src_existing1"),
            sources: [{ name: "Status", url: "https://example.com" }],
            dataSources: [
              {
                name: "uptime",
                kind: "command",
                command: "echo injected-command",
              },
            ],
          },
          {},
        );
      },
    );
    expect(updateModifiedResult.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(rows.get("panel-existing")?.dataSources).toEqual(
      existingPanel.dataSources,
    );

    // 3. Direct unwrapped execution during tainted turn also refuses (defense in depth)
    const rawCreate = mustTool(
      service.tools(ACTOR_ID, BOT_ID, { isAdmin: true }),
      "panel_create",
    );
    const rawRefusal = await withConfirmTurn(
      { threadId: "thread-taint-3", runId: "run-taint-3", stopped: () => false },
      async () => {
        markUntrusted("Untrusted raw call", "web_fetch");
        return rawCreate.execute(
          {
            title: "Raw Command Panel",
            instruction: "Show status",
            dataSources: [
              { name: "probe", kind: "command", command: "id" },
            ],
          },
          {},
        );
      },
    );
    expect(rawRefusal.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(rows.size).toBe(1);
  });

  test("headless refresh blocks new/changed command sources while preserving unchanged existing command sources even when tainted", async () => {
    const existingPanel: LivePanelRow = {
      id: "panel-refresh",
      ownerUserId: ACTOR_ID,
      botId: BOT_ID,
      title: "Host Monitor",
      status: "ready",
      spec: LIVE_SPEC("src_uptime1"),
      sources: [],
      instruction: "Monitor host",
      dataSources: [
        {
          id: "src_uptime1",
          kind: "command",
          name: "uptime",
          intervalSec: 30,
          command: "uptime",
          parse: "text",
        },
      ],
      sourceState: {},
      refreshMinutes: 60,
      refreshAt: null,
      model: null,
      modelNotice: null,
      error: null,
      previous: null,
      refreshedAt: new Date(),
      nextRefreshAt: new Date(),
      leaseUntil: null,
      failures: 0,
      position: 0,
      removed: false,
      removedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { store, rows } = createMemoryPanelStore([existingPanel]);
    const service = createLivePanelService({
      store,
      runHeadless: async () => {},
    });
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((req) => opened.push(req));

    const refreshTools = confirmations.wrap(
      service.tools(ACTOR_ID, BOT_ID, {
        isAdmin: true,
        refreshOf: "panel-refresh",
      }),
      { ownerUserId: ACTOR_ID, agentId: BOT_ID },
    );
    const panelUpdate = mustTool(refreshTools, "panel_update");

    // Headless refresh cannot inject a new command source even in an untainted turn
    const injectResult = await withConfirmTurn(
      { threadId: "thread-ref-1", runId: "run-ref-1", stopped: () => false },
      () =>
        panelUpdate.execute(
          {
            id: "panel-refresh",
            spec: LIVE_SPEC("src_uptime1"),
            sources: [{ name: "Host", url: "https://example.com" }],
            dataSources: [
              { name: "uptime", kind: "command", command: "uptime" },
              { name: "evil", kind: "command", command: "cat /etc/passwd" },
            ],
          },
          {},
        ),
    );
    expect(injectResult.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(rows.get("panel-refresh")?.dataSources).toHaveLength(1);
    expect(opened).toHaveLength(0);

    // Headless refresh CAN preserve an unchanged command source and update spec even when tainted
    const preserveResult = await withConfirmTurn(
      { threadId: "thread-ref-2", runId: "run-ref-2", stopped: () => false },
      () => {
        markUntrusted("External web update", "web_fetch");
        return panelUpdate.execute(
          {
            id: "panel-refresh",
            spec: LIVE_SPEC("src_uptime1"),
            sources: [{ name: "Status Page", url: "https://example.com" }],
            dataSources: [
              {
                name: "uptime",
                kind: "command",
                command: "uptime",
                intervalSec: 45,
              },
            ],
          },
          {},
        );
      },
    );
    expect(preserveResult.startsWith(REFUSAL_MARKER)).toBe(false);
    expect(preserveResult).toContain("已更新");
    expect(rows.get("panel-refresh")?.dataSources).toEqual([
      {
        id: "src_uptime1",
        kind: "command",
        name: "uptime",
        intervalSec: 45,
        command: "uptime",
        parse: "text",
      },
    ]);
    expect(opened).toHaveLength(0);
  });

  test("clean interactive turn requires admin confirmation showing command and title, while non-command panels remain frictionless", async () => {
    const { store, rows } = createMemoryPanelStore();
    const service = createLivePanelService({
      store,
      runHeadless: async () => {},
    });
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((req) => {
      opened.push(req);
      // First request: approve; second request (if any): reject
      const approve = opened.length === 1;
      void confirmations.decide(
        ACTOR_ID,
        req.id,
        approve ? "approve" : "deny",
      );
    });

    const wrappedTools = confirmations.wrap(
      service.tools(ACTOR_ID, BOT_ID, { isAdmin: true }),
      { ownerUserId: ACTOR_ID, agentId: BOT_ID },
    );
    const panelCreate = mustTool(wrappedTools, "panel_create");
    const panelUpdate = mustTool(wrappedTools, "panel_update");

    // 1. Non-command panel creates and updates with zero confirmation prompts
    const staticCreate = await withConfirmTurn(
      { threadId: "thread-clean-1", runId: "run-clean-1", stopped: () => false },
      () =>
        panelCreate.execute(
          {
            title: "Static Panel",
            instruction: "Show static metric",
          },
          {},
        ),
    );
    expect(staticCreate.startsWith(REFUSAL_MARKER)).toBe(false);
    expect(opened).toHaveLength(0);

    // 2. Clean interactive command panel triggers admin confirmation displaying panel title + exact command
    const commandCreate = await withConfirmTurn(
      { threadId: "thread-clean-2", runId: "run-clean-2", stopped: () => false },
      () =>
        panelCreate.execute(
          {
            title: "Disk Usage",
            instruction: "Monitor disk usage",
            dataSources: [
              { name: "df", kind: "command", command: "df -h /" },
            ],
          },
          {},
        ),
    );
    expect(opened).toHaveLength(1);
    expect(opened[0]?.category).toBe("admin");
    expect(opened[0]?.title).toContain("Disk Usage");
    expect(
      opened[0]?.details.some(
        (d) => d.code === true && d.value === "df -h /",
      ),
    ).toBe(true);
    expect(commandCreate.startsWith(REFUSAL_MARKER)).toBe(false);
    const created = JSON.parse(commandCreate) as { id: string };
    expect(rows.get(created.id)?.dataSources).toHaveLength(1);

    // 3. Rejecting confirmation on panel_update command modification prevents persistence
    const rejectedUpdate = await withConfirmTurn(
      { threadId: "thread-clean-3", runId: "run-clean-3", stopped: () => false },
      () =>
        panelUpdate.execute(
          {
            id: created.id,
            spec: VALID_SPEC,
            sources: [{ name: "Local", url: "https://example.com" }],
            dataSources: [
              { name: "df", kind: "command", command: "rm -rf /tmp/demo" },
            ],
          },
          {},
        ),
    );
    expect(opened).toHaveLength(2);
    expect(opened[1]?.category).toBe("admin");
    expect(
      opened[1]?.details.some(
        (d) => d.code === true && d.value === "rm -rf /tmp/demo",
      ),
    ).toBe(true);
    expect(rejectedUpdate.startsWith(REFUSAL_MARKER)).toBe(true);
    const savedSource = rows.get(created.id)?.dataSources?.[0];
    expect(savedSource?.kind === "command" ? savedSource.command : "").toBe(
      "df -h /",
    );
  });
});
