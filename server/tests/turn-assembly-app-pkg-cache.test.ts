import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHISABOT_APP_FORMAT,
  type ChisaAppPackage,
} from "../../shared/app-packages";
import type { TurnAssemblyAppScope } from "../src/agents/agent-resolver";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  buildActiveAppSkillsPrompt,
  createApprovedAppTools,
} from "../src/plugins/app-builder";
import {
  type AppPackageDatabase,
  type AppPackageStorage,
  type AppPackageStore,
  createAppPackageStore,
  createMemoryAppPackageStorage,
  createPgAppPackageStorage,
} from "../src/plugins/app-package";
import {
  type AppSandboxRunner,
  createAppSandboxRunner,
} from "../src/plugins/app-sandbox-runner";

const ENCRYPTION_KEY = "test-encryption-key-32-bytes-0000";

const STDIO_BENCH_SOURCE = `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "bench-app", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "ping",
            description: "Ping tool",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "pong" }] },
    });
  }
});
`;

function makeAppPackage(input: {
  id: string;
  version: string;
  kind: "node-stdio" | "skills-only";
  withSkill?: boolean;
  extraPayload?: string;
}): Omit<ChisaAppPackage, "packageDigest"> {
  const files: ChisaAppPackage["files"] = [];
  if (input.kind === "node-stdio") {
    files.push({
      path: "index.mjs",
      encoding: "utf8",
      content: `${STDIO_BENCH_SOURCE}\n// ${input.version} ${input.extraPayload ?? ""}\n`,
    });
  }
  if (input.withSkill) {
    files.push({
      path: "skills/guide/SKILL.md",
      encoding: "utf8",
      content: `# ${input.id} 使用说明\n版本 ${input.version} 技能正文。`,
    });
  }
  return {
    format: CHISABOT_APP_FORMAT,
    id: input.id,
    version: input.version,
    name: { "zh-CN": `应用 ${input.id}`, en: `App ${input.id}` },
    description: { "zh-CN": "测试微应用", en: "Test app" },
    publisher: "ChisaBot Tests",
    license: "MIT",
    runtime:
      input.kind === "node-stdio"
        ? { kind: "node-stdio", entry: "index.mjs", timeoutMs: 10_000 }
        : { kind: "skills-only" },
    permissions: { network: [], workspace: "none" },
    configSchema: [
      {
        key: "API_TOKEN",
        name: { "zh-CN": "密钥", en: "API Token" },
        secret: true,
        required: false,
      },
    ],
    skills: input.withSkill
      ? [
          {
            id: "guide",
            name: { "zh-CN": `${input.id} 指南`, en: `${input.id} Guide` },
            description: { "zh-CN": "操作说明", en: "Guide" },
            path: "skills/guide/SKILL.md",
            requiresTools: input.kind === "node-stdio" ? ["ping"] : [],
          },
        ]
      : [],
    files,
  };
}

describe("Turn assembly active app SQL projection & digest-keyed tool cache", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let workRoot: string;

  beforeAll(async () => {
    workRoot = mkdtempSync(join(tmpdir(), "chisabot-w4b2-"));
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
    rmSync(workRoot, { recursive: true, force: true });
  });

  test("listActiveApprovedForTurn executes 1 SQL join, filters strictly to active approved apps, and performs zero secret decryptions", async () => {
    const executedSql: string[] = [];
    const trackedDb: AppPackageDatabase = {
      $client: {
        unsafe: ((query: string, params?: unknown[]) => {
          executedSql.push(query);
          return db.$client.unsafe(query, params as never);
        }) as AppPackageDatabase["$client"]["unsafe"],
        begin: db.$client.begin?.bind(db.$client),
      },
    };
    const storage = createPgAppPackageStorage(trackedDb);
    const store = createAppPackageStore({
      storage,
      encryptionKey: ENCRYPTION_KEY,
    });
    await store.ensure();

    // 1. Installed + enabled + approved app
    const pkgActive = makeAppPackage({
      id: "app-active-1",
      version: "1.0.0",
      kind: "node-stdio",
      withSkill: true,
    });
    const activeSubmitted = await store.submitDraft(pkgActive, "admin-1", {
      isAdmin: true,
    });
    await store.installAndApprove(
      "app-active-1",
      activeSubmitted.summary.currentDigest,
      "admin-1",
    );
    await store.configure(
      "app-active-1",
      { API_TOKEN: "secret-should-not-decrypt" },
      "admin-1",
    );
    // Corrupt encrypted_config directly to prove listActiveApprovedForTurn never touches or decrypts it
    await db.$client.unsafe(
      `UPDATE chisabot_app_packages SET encrypted_config = 'not-valid-cipher', encrypted_oauth = 'not-valid-cipher' WHERE id = $1`,
      ["app-active-1"],
    );

    // 2. Draft-only app (not installed)
    await store.submitDraft(
      makeAppPackage({ id: "app-draft-1", version: "1.0.0", kind: "node-stdio" }),
      "admin-1",
      { isAdmin: true },
    );

    // 3. Disabled app
    const pkgDisabled = makeAppPackage({
      id: "app-disabled-1",
      version: "1.0.0",
      kind: "node-stdio",
    });
    const disSub = await store.submitDraft(pkgDisabled, "admin-1", {
      isAdmin: true,
    });
    await store.installAndApprove(
      "app-disabled-1",
      disSub.summary.currentDigest,
      "admin-1",
    );
    await store.disable("app-disabled-1", "admin-1");

    // 4. Updated app with unapproved currentDigest (approvedDigest !== currentDigest)
    const pkgReviewV1 = makeAppPackage({
      id: "app-review-1",
      version: "1.0.0",
      kind: "node-stdio",
    });
    const revSub1 = await store.submitDraft(pkgReviewV1, "admin-1", {
      isAdmin: true,
    });
    await store.installAndApprove(
      "app-review-1",
      revSub1.summary.currentDigest,
      "admin-1",
    );
    await store.submitDraft(
      makeAppPackage({
        id: "app-review-1",
        version: "1.1.0",
        kind: "node-stdio",
        extraPayload: "v2",
      }),
      "admin-1",
      { isAdmin: true },
    );

    executedSql.length = 0;
    const active = await store.listActiveApprovedForTurn();

    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).toContain("INNER JOIN chisabot_app_package_revisions");
    expect(executedSql[0]).not.toContain("encrypted_config");
    expect(executedSql[0]).not.toContain("encrypted_oauth");
    expect(active.map((a) => a.id)).toEqual(["app-active-1"]);
    expect(active[0]?.files.some((f) => f.path === "skills/guide/SKILL.md")).toBe(
      true,
    );
  });

  test("getRuntimeSnapshot calls storage.getApp and storage.getRevision once each, and list() batches revision summaries", async () => {
    const base = createMemoryAppPackageStorage();
    const counts = {
      getApp: 0,
      getRevision: 0,
      listRevisions: 0,
      listCurrentRevisions: 0,
      listAllRevisionSummaries: 0,
    };
    const countedStorage: AppPackageStorage = {
      ...base,
      async getApp(id) {
        counts.getApp += 1;
        return base.getApp(id);
      },
      async getRevision(appId, digest) {
        counts.getRevision += 1;
        return base.getRevision(appId, digest);
      },
      async listRevisions(appId) {
        counts.listRevisions += 1;
        return base.listRevisions(appId);
      },
      async listCurrentRevisions() {
        counts.listCurrentRevisions += 1;
        return base.listCurrentRevisions
          ? base.listCurrentRevisions()
          : new Map();
      },
      async listAllRevisionSummaries() {
        counts.listAllRevisionSummaries += 1;
        return base.listAllRevisionSummaries
          ? base.listAllRevisionSummaries()
          : new Map();
      },
    };
    const store = createAppPackageStore({
      storage: countedStorage,
      encryptionKey: ENCRYPTION_KEY,
    });

    const sub = await store.submitDraft(
      makeAppPackage({
        id: "snap-app",
        version: "1.0.0",
        kind: "node-stdio",
        withSkill: true,
      }),
      "admin-1",
      { isAdmin: true },
    );
    await store.installAndApprove(
      "snap-app",
      sub.summary.currentDigest,
      "admin-1",
    );
    await store.configure("snap-app", { API_TOKEN: "tok-123" }, "admin-1");

    counts.getApp = 0;
    counts.getRevision = 0;
    const snap = await store.getRuntimeSnapshot("snap-app");
    expect(snap.appId).toBe("snap-app");
    expect(counts.getApp).toBe(1);
    expect(counts.getRevision).toBe(1);

    counts.listRevisions = 0;
    counts.listCurrentRevisions = 0;
    counts.listAllRevisionSummaries = 0;
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(counts.listRevisions).toBe(0);
    expect(counts.listCurrentRevisions).toBe(1);
    expect(counts.listAllRevisionSummaries).toBe(1);
  });

  test("turn-scoped active app sharing resolves actorFor and active apps once and never calls store.get for skills", async () => {
    const store = createAppPackageStore({
      storage: createMemoryAppPackageStorage(),
      encryptionKey: ENCRYPTION_KEY,
    });
    const sub = await store.submitDraft(
      makeAppPackage({
        id: "shared-turn-app",
        version: "1.0.0",
        kind: "node-stdio",
        withSkill: true,
      }),
      "user-1",
      { isAdmin: false },
    );
    await store.installAndApprove(
      "shared-turn-app",
      sub.summary.currentDigest,
      "admin-1",
    );

    let listActiveCalls = 0;
    let storeGetCalls = 0;
    const spiedStore: AppPackageStore = {
      ...store,
      async listActiveApprovedForTurn() {
        listActiveCalls += 1;
        return store.listActiveApprovedForTurn();
      },
      async get(appId) {
        storeGetCalls += 1;
        return store.get(appId);
      },
    };

    const runnerStub = {
      async listTools() {
        return [
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object", properties: {} },
          },
        ];
      },
      async callTool() {
        return { text: "ok", isError: false, truncated: false };
      },
      async closeSession() {},
      async shutdown() {},
      getDiagnostics: () => null,
    } as unknown as AppSandboxRunner;

    let actorForCalls = 0;
    const actorFor = async (id: string) => {
      actorForCalls += 1;
      return { id, role: "member" };
    };

    // Simulate turn-scoped sharing used by agent-resolver -> loadToolsForActor + loadPersonalMemoryForActor
    const turnAppScope: TurnAssemblyAppScope = {};
    const resolveActor = () => {
      turnAppScope.actorPromise ??= actorFor("user-1");
      return turnAppScope.actorPromise;
    };
    const resolveApps = () => {
      turnAppScope.activeAppsPromise ??= spiedStore.listActiveApprovedForTurn();
      return turnAppScope.activeAppsPromise;
    };

    const [actor1, apps1] = await Promise.all([resolveActor(), resolveApps()]);
    const tools = await createApprovedAppTools({
      store: spiedStore,
      runner: runnerStub,
      preloadedApps: apps1,
      botId: "bot-1",
      actorId: "user-1",
      canExposeApp: (app) =>
        actor1.role === "admin" || app.createdBy === actor1.id,
    });
    const availableToolNames = new Set(tools.flatMap((t) => [t.name, t.ref]));

    const [actor2, apps2] = await Promise.all([resolveActor(), resolveApps()]);
    const skillsPrompt = await buildActiveAppSkillsPrompt({
      store: spiedStore,
      preloadedApps: apps2,
      availableToolNames,
      canExposeApp: (app) =>
        actor2.role === "admin" || app.createdBy === actor2.id,
    });

    expect(actorForCalls).toBe(1);
    expect(listActiveCalls).toBe(1);
    expect(storeGetCalls).toBe(0);
    expect(tools).toHaveLength(1);
    expect(skillsPrompt).toContain("shared-turn-app 使用说明");
    expect(skillsPrompt).toContain("版本 1.0.0 技能正文");
  });

  test("createAppSandboxRunner caches listTools by (appId, digest) and invalidates on digest change or closeSession", async () => {
    const store = createAppPackageStore({
      storage: createMemoryAppPackageStorage(),
      encryptionKey: ENCRYPTION_KEY,
    });
    const sub1 = await store.submitDraft(
      makeAppPackage({ id: "cache-app", version: "1.0.0", kind: "node-stdio" }),
      "admin-1",
      { isAdmin: true },
    );
    await store.installAndApprove(
      "cache-app",
      sub1.summary.currentDigest,
      "admin-1",
    );

    let snapshotCalls = 0;
    const spiedStore: AppPackageStore = {
      ...store,
      async getRuntimeSnapshot(appId) {
        snapshotCalls += 1;
        return store.getRuntimeSnapshot(appId);
      },
    };

    const runner = createAppSandboxRunner({
      store: spiedStore,
      tempRootDir: join(workRoot, "runner-cache"),
    });

    try {
      const digest1 = sub1.summary.currentDigest;
      // 1. Cold call spawns sandbox and populates cache
      const tools1 = await runner.listTools("cache-app", {
        expectedDigest: digest1,
      });
      expect(tools1.map((t) => t.name)).toEqual(["ping"]);
      expect(snapshotCalls).toBe(1);
      const pid1 = runner.getDiagnostics("cache-app")?.pid;
      expect(pid1).toBeTruthy();

      // Mutate returned array to confirm cache returns clones
      tools1.push({ name: "tampered", description: "", inputSchema: {} });

      // 2. Warm call hits digest cache: zero getRuntimeSnapshot calls, zero new spawns
      const tools2 = await runner.listTools("cache-app", {
        expectedDigest: digest1,
      });
      expect(tools2.map((t) => t.name)).toEqual(["ping"]);
      expect(snapshotCalls).toBe(1);

      // 3. Digest change misses cache and refreshes from store
      const sub2 = await store.submitDraft(
        makeAppPackage({
          id: "cache-app",
          version: "1.1.0",
          kind: "node-stdio",
          extraPayload: "v2",
        }),
        "admin-1",
        { isAdmin: true },
      );
      await store.installAndApprove(
        "cache-app",
        sub2.summary.currentDigest,
        "admin-1",
      );
      const tools3 = await runner.listTools("cache-app", {
        expectedDigest: sub2.summary.currentDigest,
      });
      expect(tools3.map((t) => t.name)).toEqual(["ping"]);
      expect(snapshotCalls).toBe(2);

      // 4. closeSession invalidates cache entry
      await runner.closeSession("cache-app");
      const tools4 = await runner.listTools("cache-app", {
        expectedDigest: sub2.summary.currentDigest,
      });
      expect(tools4.map((t) => t.name)).toEqual(["ping"]);
      expect(snapshotCalls).toBe(3);
    } finally {
      await runner.shutdown();
    }
  }, 30_000);

  test("regression benchmark: 20 apps x 10 revisions with 5 approved node-stdio apps achieves 1 DB query, 0 decryptions, and 0 warm stdio RPCs", async () => {
    const benchHandle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    const benchWorkRoot = join(workRoot, "bench-runner");
    let runner: AppSandboxRunner | null = null;
    try {
      await ensureAllRuntimeTables(benchHandle.db.$client);
      let sqlCount = 0;
      const countedDb: AppPackageDatabase = {
        $client: {
          unsafe: ((query: string, params?: unknown[]) => {
            sqlCount += 1;
            return benchHandle.db.$client.unsafe(query, params as never);
          }) as AppPackageDatabase["$client"]["unsafe"],
          begin: benchHandle.db.$client.begin?.bind(benchHandle.db.$client),
        },
      };
      const store = createAppPackageStore({
        storage: createPgAppPackageStorage(countedDb),
        encryptionKey: ENCRYPTION_KEY,
      });
      await store.ensure();

      // Seed 20 apps x 10 revisions = 200 revision rows; 5 approved node-stdio apps + 15 other apps
      for (let appIdx = 0; appIdx < 20; appIdx += 1) {
        const isStdioApproved = appIdx < 5;
        const appId = `bench-app-${appIdx}`;
        let lastDigest = "";
        for (let revIdx = 1; revIdx <= 10; revIdx += 1) {
          const submitted = await store.submitDraft(
            makeAppPackage({
              id: appId,
              version: `1.0.${revIdx}`,
              kind: isStdioApproved ? "node-stdio" : "skills-only",
              withSkill: true,
              extraPayload: `rev-${revIdx}`,
            }),
            "admin-1",
            { isAdmin: true },
          );
          lastDigest = submitted.summary.currentDigest;
        }
        await store.configure(
          appId,
          { API_TOKEN: `secret-token-${appIdx}` },
          "admin-1",
        );
        if (isStdioApproved) {
          await store.installAndApprove(appId, lastDigest, "admin-1");
        }
      }

      let coldRuntimeSnapshotCalls = 0;
      const spiedStore: AppPackageStore = {
        ...store,
        async getRuntimeSnapshot(appId) {
          coldRuntimeSnapshotCalls += 1;
          return store.getRuntimeSnapshot(appId);
        },
      };

      runner = createAppSandboxRunner({
        store: spiedStore,
        tempRootDir: benchWorkRoot,
      });

      // Cold turn warms the digest-keyed tool cache in bounded parallel
      const coldApps = await spiedStore.listActiveApprovedForTurn();
      expect(coldApps).toHaveLength(5);
      const coldTools = await createApprovedAppTools({
        store: spiedStore,
        runner,
        preloadedApps: coldApps,
        botId: "bot-bench",
        actorId: "admin-1",
      });
      expect(coldTools).toHaveLength(5);
      expect(coldRuntimeSnapshotCalls).toBe(5);

      // Measure baseline legacy pattern (2x list() + store.get per skill app)
      sqlCount = 0;
      const legacyStart = performance.now();
      const legacyList1 = await spiedStore.list();
      const legacyList2 = await spiedStore.list();
      for (const app of legacyList2.filter((a) => a.installed && a.enabled)) {
        await spiedStore.get(app.id);
      }
      const legacyMs = performance.now() - legacyStart;
      const legacyQueries = sqlCount;
      expect(legacyList1).toHaveLength(20);
      expect(legacyQueries).toBeGreaterThan(5);

      // Measure steady-state optimized warm turn assembly
      sqlCount = 0;
      coldRuntimeSnapshotCalls = 0;
      const warmStart = performance.now();
      const turnApps = await spiedStore.listActiveApprovedForTurn();
      const warmTools = await createApprovedAppTools({
        store: spiedStore,
        runner,
        preloadedApps: turnApps,
        botId: "bot-bench",
        actorId: "admin-1",
      });
      const availableToolNames = new Set(
        warmTools.flatMap((t) => [t.name, t.ref]),
      );
      const warmPrompt = await buildActiveAppSkillsPrompt({
        store: spiedStore,
        preloadedApps: turnApps,
        availableToolNames,
      });
      const warmMs = performance.now() - warmStart;

      // Hard assertions from acceptance criteria
      expect(sqlCount).toBe(1);
      expect(coldRuntimeSnapshotCalls).toBe(0);
      expect(warmTools).toHaveLength(5);
      expect(warmPrompt).toContain("bench-app-0 使用说明");
      expect(warmMs).toBeLessThan(legacyMs);
    } finally {
      await runner?.shutdown();
      await benchHandle.close();
    }
  }, 60_000);
});
