/**
 * 智能体核心引擎切换、多用户零越权、Execution Pinning、跨核心续接水位与环境变量加固集成测试。
 *
 * 全部用例直接运行在嵌入式 PGlite（真实 PostgreSQL 引擎 + 完整 Drizzle 迁移 + 真实事务与 FOR UPDATE 锁）
 * 之上，直测真实 `core-store.ts` / `core-session-ledger.ts` / `target-catalog.ts` / `core-engine-service.ts` /
 * `agent-core-routes.ts` / `agents/routes.ts` / `instances-store.ts`，零假 SQL Mock。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type {
  BotCoreEngineStateView,
  DshPassiveHealthView,
  GlobalAgentCoreSettingsView,
} from "../../shared/agent-core";
import {
  AGENT_PROVIDER_PRESETS,
  agentToolName,
} from "../../shared/agent-providers";
import {
  AgentCoreError,
  type AgentCoreLocalAgentsBridge,
  assertPinnedCoreSnapshotMatchesLive,
  createAgentCoreEngineService,
} from "../src/agents/core-engine-service";
import {
  CoreSessionConflictError,
  computeCanonicalWatermark,
  createCoreSessionLedger,
} from "../src/agents/core-session-ledger";
import { createAgentCoreStore } from "../src/agents/core-store";
import { validatePendingInputAnswer } from "../src/agents/core-switching-state";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createAgentRoutes } from "../src/agents/routes";
import type { TargetEnvironmentSnapshot } from "../src/agents/target-catalog";
import type { AppVariables } from "../src/auth/guards";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents, users } from "../src/db/schema";
import {
  AgentInstanceConfigCorruptError,
  AgentInstanceValidationError,
  createAgentInstancesStore,
} from "../src/local-agents/instances-store";
import {
  createAgentCoreRoutes,
  handleGetBotCore,
  handlePutBotCore,
  noStoreAgentCoreHeader,
} from "../src/settings/agent-core-routes";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

const ADMIN: AgentActor = {
  id: "u_admin_core",
  email: "admin@chisabot.test",
  name: "管理员",
  role: "admin",
};
const MEMBER: AgentActor = {
  id: "u_member_core",
  email: "member@chisabot.test",
  name: "成员甲",
  role: "user",
};
const ACTORS: Record<string, AgentActor> = {
  [ADMIN.id]: ADMIN,
  [MEMBER.id]: MEMBER,
};

function makeDshHealth(
  overrides: Partial<DshPassiveHealthView> = {},
): DshPassiveHealthView {
  return {
    status: "standby",
    nodeVersion: "24.22.3",
    nodeSupported: true,
    runtimeEntryFound: true,
    running: false,
    checkedAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  };
}

describe("agent core switching & multi-user security integration (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  const encKey = randomBytes(32).toString("base64");

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    const { db } = handle;
    await db.insert(users).values([
      {
        id: ADMIN.id,
        email: ADMIN.email,
        name: ADMIN.name,
        emailVerified: true,
      },
      {
        id: MEMBER.id,
        email: MEMBER.email,
        name: MEMBER.name,
        emailVerified: true,
      },
    ]);
    // 复用 Drizzle 生产迁移已创建的 chisabot_local_threads（含 run_id / lock_expires_at）与 chisabot_local_runs，
    // 仅补充运行时按需创建的 chisabot_thread_truncations 表（并断言 run_id 列真实存在）。
    await db.$client.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_thread_truncations (
        id serial PRIMARY KEY,
        thread_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    const threadCols = await db.$client.unsafe<{ column_name: string }[]>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chisabot_local_threads' AND column_name = 'run_id'",
    );
    expect(threadCols.length).toBe(1);
  });

  afterAll(async () => {
    await handle?.close();
  });

  function buildTestRig(opts?: {
    desktopLocal?: boolean;
    bootDefaultCore?: "dsh" | "builtin";
    initialDshHealth?: DshPassiveHealthView;
    environments?: Map<string, TargetEnvironmentSnapshot>;
  }) {
    const db = handle.db;
    const envs =
      opts?.environments ??
      new Map<string, TargetEnvironmentSnapshot>([
        [
          "dev_admin",
          {
            id: "dev_admin",
            name: "管理员电脑",
            online: true,
            paused: false,
            shellCapability: "allow",
            effectiveRoots: ["/workspace/admin"],
            profile: "workspace",
            platform: "linux",
          },
        ],
        [
          "dev_member",
          {
            id: "dev_member",
            name: "成员电脑",
            online: true,
            paused: false,
            shellCapability: "allow",
            effectiveRoots: ["/workspace/member"],
            profile: "workspace",
            platform: "linux",
          },
        ],
      ]);

    const instancesStore = createAgentInstancesStore({
      database: db,
      encryptionKey: encKey,
      resolveEnvMeta: async (_owner, envId) => {
        const env = envs.get(envId);
        return env
          ? { name: env.name, online: env.online }
          : { name: envId, online: false };
      },
    });
    const coreStore = createAgentCoreStore({
      database: db,
      bootDefaultCore: opts?.bootDefaultCore ?? "dsh",
    });
    const ledger = createCoreSessionLedger({
      database: db,
      store: coreStore,
    });
    const profiles = createAgentProfileStore(db, undefined);

    let passiveCalls = 0;
    let activeCalls = 0;
    let summarizeCalls = 0;
    let listVisibleCalls = 0;
    let batchSummaryCalls: string[][] = [];
    let batchInstanceCalls: string[][] = [];
    let verifyDecryptCalls = 0;
    let currentDsh = opts?.initialDshHealth ?? makeDshHealth();

    const localAgentsBridge: AgentCoreLocalAgentsBridge = {
      listVisibleInstances: async (actor) => {
        listVisibleCalls += 1;
        return instancesStore.listInstances(actor.id);
      },
      getVisibleInstanceSummariesByIds: async (actor, instanceIds) => {
        batchSummaryCalls.push([...instanceIds]);
        return instancesStore.getSummariesByIds(actor.id, instanceIds);
      },
      getVisibleInstancesByIds: async (actor, instanceIds) => {
        batchInstanceCalls.push([...instanceIds]);
        const rows = await instancesStore.getRowsByIds(actor.id, instanceIds);
        return Promise.all(rows.map((row) => instancesStore.toView(row)));
      },
      getVisibleInstance: async (actor, instanceId) => {
        const row = await instancesStore.getRow(actor.id, instanceId);
        if (!row) return null;
        const [view, envDecryptable] = await Promise.all([
          instancesStore.toView(row),
          instancesStore.verifyEnvDecryptable(row),
        ]);
        return {
          instance: view,
          environment: envs.get(row.environment_id) ?? null,
          envDecryptable,
        };
      },
      listEnvironments: async () => envs,
      verifyInstanceDecryptable: async (ownerUserId, instanceId) => {
        verifyDecryptCalls += 1;
        const row = await instancesStore.getRow(ownerUserId, instanceId);
        if (!row) return false;
        return instancesStore.verifyEnvDecryptable(row);
      },
    };

    const service = createAgentCoreEngineService({
      database: db,
      store: coreStore,
      ledger,
      profiles,
      bootDefaultCore: opts?.bootDefaultCore ?? "dsh",
      desktopLocal: opts?.desktopLocal ?? false,
      dshHealth: {
        inspectPassive: async () => {
          passiveCalls += 1;
          return currentDsh;
        },
        probeActive: async () => {
          activeCalls += 1;
          currentDsh = makeDshHealth({
            status: "ready",
            running: true,
            version: "1.9.0",
            protocol: 1,
            sessions: 2,
            runningTurns: 0,
          });
          return currentDsh;
        },
      },
      localAgents: localAgentsBridge,
    });

    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      const uid = c.req.header("x-user-id") ?? ADMIN.id;
      const actor = ACTORS[uid];
      if (!actor) return c.json({ error: "请先登录。" }, 401);
      c.set("actor", actor);
      await next();
    };

    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/settings/agent-core",
      createAgentCoreRoutes({ requireUser, agentCoreService: service }),
    );
    app.get(
      "/api/agents/:agentId/core",
      noStoreAgentCoreHeader,
      requireUser,
      (c) => handleGetBotCore(c, service),
    );
    app.put(
      "/api/agents/:agentId/core",
      noStoreAgentCoreHeader,
      requireUser,
      bodyLimit({
        maxSize: 4096,
        onError: (c) => c.json({ error: "BOT 核心引擎请求过大。" }, 413),
      }),
      (c) => handlePutBotCore(c, service),
    );
    app.route(
      "/api/agents",
      createAgentRoutes(
        profiles,
        requireUser,
        true,
        undefined,
        new Set(),
        undefined,
        true,
        undefined,
        undefined,
        (actor, bots) => {
          summarizeCalls += 1;
          return service.summarizeBotsForActor(actor, bots);
        },
      ),
    );

    return {
      db,
      envs,
      instancesStore,
      coreStore,
      ledger,
      profiles,
      service,
      app,
      getProbeCounts: () => ({
        passiveCalls,
        activeCalls,
        summarizeCalls,
        listVisibleCalls,
        batchSummaryCalls: [...batchSummaryCalls],
        batchInstanceCalls: [...batchInstanceCalls],
        verifyDecryptCalls,
      }),
      resetBridgeCounters: () => {
        passiveCalls = 0;
        activeCalls = 0;
        summarizeCalls = 0;
        listVisibleCalls = 0;
        batchSummaryCalls = [];
        batchInstanceCalls = [];
        verifyDecryptCalls = 0;
      },
      setDshHealth: (next: DshPassiveHealthView) => {
        currentDsh = next;
      },
    };
  }

  test("1. 5 级解析优先级、多用户零越权、保留override.model与部署默认安全边界", async () => {
    const rig = buildTestRig();
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    // 创建共享内置 Bot（预设 override.model 验证不会互相覆盖）与外部 AG-UI Bot
    const sharedBot = await rig.profiles.create(ADMIN, {
      name: "团队研发助手",
      title: "研发工程师",
      roleDescription: "负责团队日常研发协助与代码审查。",
      systemPrompt: "你是团队研发助手，帮助成员完成代码与架构任务。",
      visibility: "public",
      description: "共享内置机器人",
    });
    await rig.db
      .update(agents)
      .set({ override: { model: "gpt-5.4-codex" } })
      .where(eq(agents.id, sharedBot.id));

    const remoteBot = await rig.profiles.create(ADMIN, {
      name: "外部托管机器人",
      title: "外部服务",
      roleDescription: "由外部 AG-UI 服务托管的协作机器人。",
      endpoint: "https://external-agent.invalid/ag-ui",
      visibility: "public",
    });

    // 为管理员与成员分别创建各自的外部实例（allowAsCore: true）
    const adminCodex = await rig.instancesStore.createInstance({
      ownerUserId: ADMIN.id,
      environmentId: "dev_admin",
      driver: "codex",
      name: "管理员 Codex",
      slug: "admin-codex",
      enabled: true,
      allowAsCore: true,
      config: { model: "codex-5.4" },
    });
    const memberClaude = await rig.instancesStore.createInstance({
      ownerUserId: MEMBER.id,
      environmentId: "dev_member",
      driver: "claude",
      name: "成员 Claude",
      slug: "member-claude",
      enabled: true,
      allowAsCore: true,
      config: { model: "claude-sonnet-4" },
    });

    // 1a. 管理员试图将自己的个人实例设为部署级全局默认 -> 400 拒绝
    const rejectDeployInst = await rig.app.request("/api/settings/agent-core", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-user-id": ADMIN.id,
      },
      body: JSON.stringify({
        defaultCore: `instance:${adminCodex.id}`,
        scope: "deployment",
      }),
    });
    expect(rejectDeployInst.status).toBe(400);

    // 1b. 普通成员不能改部署默认或 dshSubagent 总开关 -> 403
    const rejectMemberDeploy = await rig.app.request(
      "/api/settings/agent-core",
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-user-id": MEMBER.id,
        },
        body: JSON.stringify({
          defaultCore: "builtin",
          scope: "deployment",
        }),
      },
    );
    expect(rejectMemberDeploy.status).toBe(403);

    const rejectMemberSubagent = await rig.app.request(
      "/api/settings/agent-core",
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-user-id": MEMBER.id,
        },
        body: JSON.stringify({
          dshSubagent: { enabled: true },
        }),
      },
    );
    expect(rejectMemberSubagent.status).toBe(403);

    // 1c. 管理员将部署默认切为 builtin 并开启 DSH 子代理 -> 200 & failurePolicy 固定 fail_closed
    const saveDeploy = await rig.app.request("/api/settings/agent-core", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-user-id": ADMIN.id,
      },
      body: JSON.stringify({
        defaultCore: "builtin",
        scope: "deployment",
        dshSubagent: { enabled: true, maxDepth: 3 },
      }),
    });
    expect(saveDeploy.status).toBe(200);
    const deployView = (await saveDeploy.json()) as GlobalAgentCoreSettingsView;
    expect(deployView.deploymentDefaultCore).toBe("builtin");
    expect(deployView.failurePolicy).toBe("fail_closed");
    expect(deployView.dshSubagent.enabled).toBe(true);
    expect(deployView.dshSubagent.maxDepth).toBe(3);

    // 1d. 管理员设个人默认 = adminCodex，成员不受污染，仍跟随部署默认 builtin
    const adminPersonal = await rig.app.request("/api/settings/agent-core", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-user-id": ADMIN.id,
      },
      body: JSON.stringify({ defaultCore: `instance:${adminCodex.id}` }),
    });
    expect(adminPersonal.status).toBe(200);
    const memberGlobal = (await (
      await rig.app.request("/api/settings/agent-core", {
        headers: { "x-user-id": MEMBER.id },
      })
    ).json()) as GlobalAgentCoreSettingsView;
    expect(memberGlobal.defaultCore).toBe("builtin");
    expect(memberGlobal.personalDefaultCore).toBeNull();

    // 1e. 5 级优先级全链路校验（对 sharedBot）
    // 当前对成员：命中 deployment_default (builtin)
    const stepDeployment = (await (
      await rig.app.request(`/api/agents/${sharedBot.id}/core`, {
        headers: { "x-user-id": MEMBER.id },
      })
    ).json()) as BotCoreEngineStateView;
    expect(stepDeployment.resolvedSource).toBe("deployment_default");
    expect(stepDeployment.effectiveTarget).toBe("builtin");

    // 成员设个人默认 = memberClaude -> 命中 user_default
    await rig.app.request("/api/settings/agent-core", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": MEMBER.id },
      body: JSON.stringify({ defaultCore: `instance:${memberClaude.id}` }),
    });
    const stepUserDefault = (await (
      await rig.app.request(`/api/agents/${sharedBot.id}/core`, {
        headers: { "x-user-id": MEMBER.id },
      })
    ).json()) as BotCoreEngineStateView;
    expect(stepUserDefault.resolvedSource).toBe("user_default");
    expect(stepUserDefault.effectiveTarget).toBe(`instance:${memberClaude.id}`);
    expect(stepUserDefault.modelMode).toBe("provider_managed");
    expect(stepUserDefault.providerModelLabel).toBe("claude-sonnet-4");

    // 管理员把 sharedBot 的可移植默认设为 dsh -> 压过成员的 user_default，且保留 override.model！
    const setBotPortable = await rig.app.request(
      `/api/agents/${sharedBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": ADMIN.id },
        body: JSON.stringify({ target: "dsh", scope: "bot" }),
      },
    );
    expect(setBotPortable.status).toBe(200);
    const [agentRowAfter] = await rig.db
      .select({ override: agents.override })
      .from(agents)
      .where(eq(agents.id, sharedBot.id));
    expect(agentRowAfter?.override).toEqual({
      model: "gpt-5.4-codex",
      coreEngine: { mode: "dsh" },
    });

    const stepBotDefault = (await (
      await rig.app.request(`/api/agents/${sharedBot.id}/core`, {
        headers: { "x-user-id": MEMBER.id },
      })
    ).json()) as BotCoreEngineStateView;
    expect(stepBotDefault.resolvedSource).toBe("bot_default");
    expect(stepBotDefault.effectiveTarget).toBe("dsh");

    // 成员在 sharedBot 上设个人 Bot 覆盖 = memberClaude -> 命中最高优先级 user_bot_override；
    // 成员试图绑定管理员实例 adminCodex -> 404 越权拦截；管理员视图仍为 dsh 不受成员覆盖污染。
    const rejectCrossUser = await rig.app.request(
      `/api/agents/${sharedBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": MEMBER.id },
        body: JSON.stringify({ target: `instance:${adminCodex.id}` }),
      },
    );
    expect(rejectCrossUser.status).toBe(404);

    const setMemberBotOv = await rig.app.request(
      `/api/agents/${sharedBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": MEMBER.id },
        body: JSON.stringify({
          target: `instance:${memberClaude.id}`,
          workspaceRoot: "/workspace/member/repo",
          profileOverride: "readonly",
        }),
      },
    );
    expect(setMemberBotOv.status).toBe(200);
    const memberBotView =
      (await setMemberBotOv.json()) as BotCoreEngineStateView;
    expect(memberBotView.resolvedSource).toBe("user_bot_override");
    expect(memberBotView.effectiveTarget).toBe(`instance:${memberClaude.id}`);
    expect(memberBotView.workspaceRoot).toBe("/workspace/member/repo");
    expect(memberBotView.profileOverride).toBe("readonly");

    const adminBotView = (await (
      await rig.app.request(`/api/agents/${sharedBot.id}/core`, {
        headers: { "x-user-id": ADMIN.id },
      })
    ).json()) as BotCoreEngineStateView;
    expect(adminBotView.effectiveTarget).toBe("dsh");

    // 1f. GET /api/agents & GET /api/agents/:agentId 批量轻量 coreEngine 摘要（零 N+1）与 remote_ag_ui 兼容
    const secondBuiltIn = await rig.profiles.create(ADMIN, {
      name: "团队测试助手",
      title: "测试工程师",
      roleDescription: "负责回归验证。",
      systemPrompt: "你是测试工程师机器人。",
      visibility: "public",
    });
    const summarizeBefore = rig.getProbeCounts().summarizeCalls;
    const listRes = await rig.app.request("/api/agents", {
      headers: { "x-user-id": MEMBER.id },
    });
    expect(listRes.status).toBe(200);
    // 列表含多个内置 Bot 时 summarizeBotsForActor 严格只被批量调用 1 次（零 N+1）
    expect(rig.getProbeCounts().summarizeCalls - summarizeBefore).toBe(1);
    const listBody = (await listRes.json()) as {
      agents: Array<{
        id: string;
        builtIn: boolean;
        coreEngine?: { effectiveTarget: string; modelMode: string };
      }>;
    };
    const sharedDto = listBody.agents.find((a) => a.id === sharedBot.id);
    const secondDto = listBody.agents.find((a) => a.id === secondBuiltIn.id);
    const remoteDto = listBody.agents.find((a) => a.id === remoteBot.id);
    expect(sharedDto?.coreEngine?.effectiveTarget).toBe(
      `instance:${memberClaude.id}`,
    );
    expect(sharedDto?.coreEngine?.modelMode).toBe("provider_managed");
    expect(secondDto?.coreEngine?.effectiveTarget).toBe(
      `instance:${memberClaude.id}`,
    );
    expect(remoteDto?.coreEngine).toBeUndefined();

    // 单 Bot 详情 GET /api/agents/:agentId 同步携带轻量 coreEngine
    const detailRes = await rig.app.request(`/api/agents/${sharedBot.id}`, {
      headers: { "x-user-id": MEMBER.id },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      agent: {
        id: string;
        coreEngine?: { effectiveTarget: string; modelMode: string };
      };
    };
    expect(detailBody.agent.coreEngine?.effectiveTarget).toBe(
      `instance:${memberClaude.id}`,
    );
    expect(detailBody.agent.coreEngine?.modelMode).toBe("provider_managed");

    const remoteCoreRes = await rig.app.request(
      `/api/agents/${remoteBot.id}/core`,
      { headers: { "x-user-id": ADMIN.id } },
    );
    expect(remoteCoreRes.status).toBe(200);
    const remoteCore = (await remoteCoreRes.json()) as BotCoreEngineStateView;
    expect(remoteCore.available).toBe(false);
    const remotePut = await rig.app.request(
      `/api/agents/${remoteBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": ADMIN.id },
        body: JSON.stringify({ target: "dsh" }),
      },
    );
    expect(remotePut.status).toBe(409);
  });

  test("2. Execution Pinning & Fail-Closed 精确错误码（绝不静默降级为 builtin）", async () => {
    const rig = buildTestRig();
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    const bot = await rig.profiles.create(ADMIN, {
      name: "固定核心验证Bot",
      title: "核心验证",
      roleDescription: "用于验证回合执行固定与失败拦截。",
      systemPrompt: "你是核心验证机器人。",
      visibility: "private",
    });

    // 先以 DSH admission 固定 run_pin_1
    await rig.service.setBotCore(ADMIN, bot.id, { target: "dsh" });
    const pinnedFirst = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_pin_1",
      runId: "run_pin_1",
    });
    expect(pinnedFirst.kind).toBe("dsh");
    expect(pinnedFirst.reusedPin).toBe(false);

    // 回合中途修改 Bot 核心为 builtin -> 同 runId 恢复/重试必须命中原固定 DSH！
    await rig.service.setBotCore(ADMIN, bot.id, { target: "builtin" });
    const pinnedReplay = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_pin_1",
      runId: "run_pin_1",
    });
    expect(pinnedReplay.kind).toBe("dsh");
    expect(pinnedReplay.reusedPin).toBe(true);
    expect(pinnedReplay.binding.canonicalTarget).toBe("native:dsh");

    // 下一轮新 runId 才生效新的 builtin 设置
    const nextRun = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_pin_1",
      runId: "run_pin_2",
    });
    expect(nextRun.kind).toBe("builtin");
    expect(nextRun.reusedPin).toBe(false);

    // Fail-Closed 错误码矩阵验证
    // (a) DSH 不可用 -> core_dsh_unavailable，绝不降级 builtin
    await rig.service.setBotCore(ADMIN, bot.id, { target: "dsh" });
    rig.setDshHealth(
      makeDshHealth({
        status: "unavailable",
        nodeSupported: false,
        nodeVersion: "22.14.0",
        error: "需要 Node >= 24.9.0",
      }),
    );
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_dsh",
      }),
    ).rejects.toMatchObject({
      name: "AgentCoreError",
      code: "core_dsh_unavailable",
      status: 409,
    });
    rig.setDshHealth(makeDshHealth());

    // (b) 外部实例离线 / 缺工作区 / 未认证 / 禁用 / 未开 allowAsCore / 缺 CLI
    const inst = await rig.instancesStore.createInstance({
      ownerUserId: ADMIN.id,
      environmentId: "dev_admin",
      driver: "antigravity",
      name: "AGY Core",
      slug: "agy-core-fc",
      enabled: true,
      allowAsCore: true,
    });
    await rig.service.setBotCore(ADMIN, bot.id, {
      target: `instance:${inst.id}`,
    });

    // 离线 -> core_offline
    rig.envs.set("dev_admin", {
      ...rig.envs.get("dev_admin")!,
      online: false,
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_offline",
      }),
    ).rejects.toMatchObject({ code: "core_offline" });

    // 在线但无工作区 -> core_workspace_required
    rig.envs.set("dev_admin", {
      ...rig.envs.get("dev_admin")!,
      online: true,
      effectiveRoots: [],
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_ws",
      }),
    ).rejects.toMatchObject({ code: "core_workspace_required" });

    // 恢复工作区但探活未登录 -> core_auth_required
    rig.envs.set("dev_admin", {
      ...rig.envs.get("dev_admin")!,
      effectiveRoots: ["/workspace/admin"],
    });
    await rig.instancesStore.saveProbe(ADMIN.id, inst.id, {
      status: "unauthenticated",
      version: "1.5.19",
      resolvedPath: "/bin/agy",
      authenticated: false,
      authLabel: null,
      message: "请先登录 Google 账号",
      checkedAt: new Date().toISOString(),
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_auth",
      }),
    ).rejects.toMatchObject({ code: "core_auth_required" });

    // 探活缺失 -> core_cli_missing
    await rig.instancesStore.saveProbe(ADMIN.id, inst.id, {
      status: "missing",
      version: null,
      resolvedPath: null,
      authenticated: false,
      authLabel: null,
      message: "未找到 agy",
      checkedAt: new Date().toISOString(),
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_missing",
      }),
    ).rejects.toMatchObject({ code: "core_cli_missing" });

    // 关闭 allowAsCore -> core_forbidden (403)
    await rig.instancesStore.saveProbe(ADMIN.id, inst.id, {
      status: "available",
      version: "1.5.19",
      resolvedPath: "/bin/agy",
      authenticated: true,
      authLabel: "ok",
      message: "ok",
      checkedAt: new Date().toISOString(),
    });
    await rig.instancesStore.updateInstance(ADMIN.id, inst.id, {
      allowAsCore: false,
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_forbid",
      }),
    ).rejects.toMatchObject({ code: "core_forbidden", status: 403 });

    // 删除实例 -> core_instance_missing
    await rig.instancesStore.deleteInstance(ADMIN.id, inst.id);
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_fc",
        runId: "run_fc_deleted",
      }),
    ).rejects.toMatchObject({ code: "core_instance_missing" });
  });

  test("3. 跨核心水位账本、两阶段提交见证、截断递增与 DSH->外部->DSH revision 自动推进", async () => {
    const rig = buildTestRig();
    await rig.coreStore.ensure();
    const threadId = "th_ledger_1";
    const botId = "bot_ledger_1";

    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, run_id) VALUES ($1, $2, $3, $4::text::jsonb, $5)",
      [threadId, ADMIN.id, botId, JSON.stringify([]), "run_1"],
    );

    const fpExt = "fp_codex_v1";
    const fpDsh = "fp_dsh_v1";

    // Turn 1: DSH 冷启动 -> revision 1
    const t1 = await rig.ledger.prepareSessionForTurn({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "native:dsh",
      runId: "run_1",
      attempt: 1,
      priorMessages: [],
      configFingerprint: fpDsh,
    });
    expect(t1.decision.action).toBe("fresh");
    expect(t1.dshRevision).toBe(1);

    // 阶段一：仅 stage，尚未落盘 chisabot_local_runs='finished' -> confirmRunCommitted 必须拒绝提升！
    expect(
      await rig.ledger.stageRunCompletion({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "native:dsh",
        runId: "run_1",
        attempt: 1,
        externalSessionId: null,
        dshRevision: 1,
      }),
    ).toBe(true);
    expect(
      await rig.ledger.confirmRunCommitted({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "native:dsh",
        runId: "run_1",
        attempt: 1,
        configFingerprint: fpDsh,
      }),
    ).toBe(false);

    // 过期 attempt=99 尝试 stage -> 必须被 CAS 拒绝
    expect(
      await rig.ledger.stageRunCompletion({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "native:dsh",
        runId: "run_1",
        attempt: 99,
        externalSessionId: "evil_stale",
        dshRevision: 99,
      }),
    ).toBe(false);

    // PG 落盘 Turn 1 canonical 消息与 finished run（释放线程租约）
    const msgsAfterT1 = [
      { id: "m1", role: "user", content: "你好" },
      { id: "m2", role: "assistant", content: "DSH 第一轮回答" },
    ];
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = NULL WHERE id = $1",
      [threadId, JSON.stringify(msgsAfterT1)],
    );
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status, finished_at) VALUES ($1, $2, 'finished', now())",
      [threadId, "run_1"],
    );
    expect(
      await rig.ledger.confirmRunCommitted({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "native:dsh",
        runId: "run_1",
        attempt: 1,
        configFingerprint: fpDsh,
      }),
    ).toBe(true);

    // Turn 2: 切到外部核心 instance:agi_codex -> 持有线程租约 run_2 并冷建
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, "run_2"],
    );
    const t2 = await rig.ledger.prepareSessionForTurn({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:agi_codex",
      runId: "run_2",
      attempt: 1,
      priorMessages: msgsAfterT1,
      configFingerprint: fpExt,
    });
    expect(t2.decision.action).toBe("fresh");
    expect(t2.resumeSessionId).toBeNull();

    await rig.ledger.stageRunCompletion({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:agi_codex",
      runId: "run_2",
      attempt: 1,
      externalSessionId: "codex_sess_abc",
      dshRevision: null,
    });
    const msgsAfterT2 = [
      ...msgsAfterT1,
      { id: "m3", role: "user", content: "用 Codex 改代码" },
      { id: "m4", role: "assistant", content: "Codex 已完成改动" },
    ];
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = NULL WHERE id = $1",
      [threadId, JSON.stringify(msgsAfterT2)],
    );
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status, finished_at) VALUES ($1, $2, 'finished', now())",
      [threadId, "run_2"],
    );
    // 终态落盘时写入持久化提交见证，模拟进程在 confirmRunCommitted 提升前重启 -> 由 Turn 3 延迟对账提升！
    await rig.ledger.recordCommitWitness({
      threadId,
      runId: "run_2",
      attempt: 1,
      canonicalTarget: "instance:agi_codex",
      configFingerprint: fpExt,
      externalSessionId: "codex_sess_abc",
      dshRevision: null,
      messages: msgsAfterT2,
    });

    // Turn 3: 连续使用同一外部核心 instance:agi_codex -> 持有租约 run_3，reconcilePendingPromotion 依据持久化见证提升并命中 resume！
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, "run_3"],
    );
    const t3 = await rig.ledger.prepareSessionForTurn({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:agi_codex",
      runId: "run_3",
      attempt: 1,
      priorMessages: msgsAfterT2,
      configFingerprint: fpExt,
    });
    expect(t3.decision.action).toBe("resume");
    expect(t3.resumeSessionId).toBe("codex_sess_abc");

    // 模拟 Turn 3 被停止（abortRunSession）-> 立即失效会话，绝不可被复用
    await rig.ledger.abortRunSession({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:agi_codex",
      runId: "run_3",
      attempt: 1,
    });

    // Turn 4: 切回 DSH！由于 Turn 2 推进了历史（且 invalidation 生效），DSH 必须 fresh 并递增到 revision 2
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, "run_4"],
    );
    const t4 = await rig.ledger.prepareSessionForTurn({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "native:dsh",
      runId: "run_4",
      attempt: 1,
      priorMessages: msgsAfterT2,
      configFingerprint: fpDsh,
    });
    expect(t4.decision.action).toBe("fresh");
    expect(t4.dshRevision).toBe(2);

    // 水位确定性与截断敏感度
    const wm0 = computeCanonicalWatermark(msgsAfterT2, 0);
    const wm1 = computeCanonicalWatermark(msgsAfterT2, 1);
    expect(wm0.prefixSha256).not.toBe(wm1.prefixSha256);
    expect(wm0.messageCount).toBe(4);
    expect(wm0.lastMessageId).toBe("m4");

    // 写入一条截断记录后，resolveDshRevisionForThread 保证单调不回退
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_thread_truncations (thread_id) VALUES ($1)",
      [threadId],
    );
    const resolvedRev = await rig.ledger.resolveDshRevisionForThread({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
    });
    expect(resolvedRev).toBeGreaterThanOrEqual(2);
  });

  test("4. 被动 vs 主动 DSH 探测严格分离（GET 零触发 probeActive）", async () => {
    const rig = buildTestRig({ desktopLocal: false });
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    const getRes = await rig.app.request("/api/settings/agent-core", {
      headers: { "x-user-id": ADMIN.id },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(rig.getProbeCounts().passiveCalls).toBe(1);
    expect(rig.getProbeCounts().activeCalls).toBe(0);

    // 非管理员在非 desktop-local 下禁止主动探测 -> 403 且 activeCalls 仍为 0
    const memberProbe = await rig.app.request(
      "/api/settings/agent-core/dsh/probe",
      {
        method: "POST",
        headers: { "x-user-id": MEMBER.id },
      },
    );
    expect(memberProbe.status).toBe(403);
    expect(rig.getProbeCounts().activeCalls).toBe(0);

    // 管理员显式 POST /dsh/probe -> 触发主动探测返回 ready + version
    const adminProbe = await rig.app.request(
      "/api/settings/agent-core/dsh/probe",
      {
        method: "POST",
        headers: { "x-user-id": ADMIN.id },
      },
    );
    expect(adminProbe.status).toBe(200);
    const body = (await adminProbe.json()) as {
      dshHealth: DshPassiveHealthView;
    };
    expect(body.dshHealth.status).toBe("ready");
    expect(body.dshHealth.version).toBe("1.9.0");
    expect(rig.getProbeCounts().activeCalls).toBe(1);
  });

  test("5. 环境变量全量加密、历史明文幂等迁移、密文损坏报 core_config_corrupt 与保留命名空间拒绝", async () => {
    const rig = buildTestRig();
    await rig.instancesStore.ensure();

    // 5a. 保留命名空间拒绝：slug="dsh" / "builtin:dsh" 必须抛 400
    await expect(
      rig.instancesStore.createInstance({
        ownerUserId: ADMIN.id,
        environmentId: "dev_admin",
        driver: "custom",
        name: "伪 DSH",
        slug: "dsh",
      }),
    ).rejects.toBeInstanceOf(AgentInstanceValidationError);

    await expect(
      rig.instancesStore.createInstance({
        ownerUserId: ADMIN.id,
        environmentId: "dev_admin",
        driver: "custom",
        name: "伪内置",
        slug: "builtin:dsh",
      }),
    ).rejects.toBeInstanceOf(AgentInstanceValidationError);

    // 5b. 新建实例：敏感与非敏感 env 落库均加密（无 plainValue），且读视图脱敏敏感项
    const inst = await rig.instancesStore.createInstance({
      ownerUserId: ADMIN.id,
      environmentId: "dev_admin",
      driver: "codex",
      name: "加密测试 Codex",
      slug: "enc-codex",
      enabled: true,
      allowAsCore: true,
      envVars: [
        {
          name: "OPENAI_API_KEY",
          value: "sk-live-secret-999",
          sensitive: true,
        },
        { name: "CUSTOM_MODE", value: "strict", sensitive: false },
      ],
    });
    expect(inst.envVars.find((v) => v.name === "OPENAI_API_KEY")).toEqual({
      name: "OPENAI_API_KEY",
      value: "",
      sensitive: true,
      hasValue: true,
    });
    expect(inst.envVars.find((v) => v.name === "CUSTOM_MODE")).toEqual({
      name: "CUSTOM_MODE",
      value: "strict",
      sensitive: false,
      hasValue: true,
    });

    const rawAfterCreate = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    expect(rawAfterCreate?.env_vars?.every((e) => !("plainValue" in e))).toBe(
      true,
    );
    expect(
      rawAfterCreate?.env_vars?.every((e) => Boolean(e.encryptedValue)),
    ).toBe(true);

    // 5c. 注入历史遗留明文行 -> 首次读取自动幂等迁移为 encryptedValue
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        inst.id,
        JSON.stringify([
          { name: "LEGACY_FLAG", sensitive: false, plainValue: "v1-plain" },
        ]),
      ],
    );
    const legacyRow = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    const spec = await rig.instancesStore.toRuntimeSpec(legacyRow!);
    expect(spec.env.LEGACY_FLAG).toBe("v1-plain");

    const migratedRow = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    expect(migratedRow?.env_vars?.[0]?.plainValue).toBeUndefined();
    expect(Boolean(migratedRow?.env_vars?.[0]?.encryptedValue)).toBe(true);

    // 5d. 密文损坏 -> toRuntimeSpec 显式抛 core_config_corrupt，且 resolveForTurn fail-closed 拦截！
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        inst.id,
        JSON.stringify([
          {
            name: "BROKEN_SECRET",
            sensitive: true,
            encryptedValue: JSON.stringify({
              version: 1,
              iv: "AAAA",
              ciphertext: "corrupted-ciphertext",
            }),
          },
        ]),
      ],
    );
    const corruptRow = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    await expect(
      rig.instancesStore.toRuntimeSpec(corruptRow!),
    ).rejects.toBeInstanceOf(AgentInstanceConfigCorruptError);
    expect(await rig.instancesStore.verifyEnvDecryptable(corruptRow!)).toBe(
      false,
    );

    const bot = await rig.profiles.create(ADMIN, {
      name: "损坏密文测试Bot",
      title: "密文验证",
      roleDescription: "用于验证环境变量密文损坏拦截。",
      systemPrompt: "你是密文验证机器人。",
      visibility: "private",
    });
    // setBotCore 也拒绝切到损坏实例
    await expect(
      rig.service.setBotCore(ADMIN, bot.id, { target: `instance:${inst.id}` }),
    ).rejects.toMatchObject({
      name: "AgentCoreError",
      code: "core_config_corrupt",
      status: 409,
    });
    // 即使此前已绑定，resolveForTurn 仍实时校验并抛出 core_config_corrupt
    await rig.coreStore.setUserBotOverride({
      ownerUserId: ADMIN.id,
      botId: bot.id,
      coreTarget: `instance:${inst.id}`,
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_corrupt",
        runId: "run_corrupt",
      }),
    ).rejects.toBeInstanceOf(AgentCoreError);
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_corrupt",
        runId: "run_corrupt_2",
      }),
    ).rejects.toMatchObject({ code: "core_config_corrupt" });
  });

  test("6. P4-A#1/#4/#5：入队事务钉死核心、重入配置快照漂移 fail-closed 与 Stop/追问绑定锁串行化", async () => {
    const rig = buildTestRig();
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    const bot = await rig.profiles.create(ADMIN, {
      name: "入队固定与重入校验Bot",
      title: "入队校验",
      roleDescription: "验证排队钉死与重入配置不可变。",
      systemPrompt: "你是测试助手。",
      visibility: "private",
    });
    const remoteBot = await rig.profiles.create(ADMIN, {
      name: "远程AGUI助手",
      title: "外部",
      roleDescription: "外部代理",
      endpoint: "https://remote-pin-test.invalid/ag-ui",
      visibility: "private",
    });

    // A#1: remote_ag_ui 调用 pinOnAdmission 返回 null
    expect(
      await rig.service.pinOnAdmission({
        actor: ADMIN,
        botId: remoteBot.id,
        threadId: "th_remote_pin",
        runId: "run_remote_pin",
      }),
    ).toBeNull();

    // A#1: 事务外 prepareAdmissionPin + 事务内 commitAdmissionPin（支持权威 runId）钉死 DSH -> 排队期切 builtin -> 执行仍命中 DSH
    await rig.service.setBotCore(ADMIN, bot.id, { target: "dsh" });
    const preparedDshPin = await rig.service.prepareAdmissionPin({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_admit_1",
      runId: "run_client_placeholder",
    });
    expect(preparedDshPin?.canonicalTarget).toBe("native:dsh");
    const admittedBinding = await rig.coreStore.runInTx(async (tx) =>
      rig.service.commitAdmissionPin(preparedDshPin!, tx, {
        runId: "run_admit_1",
      }),
    );
    expect(admittedBinding.binding.runId).toBe("run_admit_1");
    expect(admittedBinding.canonicalTarget).toBe("native:dsh");

    await rig.service.setBotCore(ADMIN, bot.id, { target: "builtin" });
    const executed = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_admit_1",
      runId: "run_admit_1",
    });
    expect(executed.kind).toBe("dsh");
    expect(executed.reusedPin).toBe(true);

    // A#4: 外部实例钉死 configSnapshot（workspaceRoot + profileOverride + effectiveProfile + model）；
    // 修改个人工作区/档位后重入同 runId 必须沿用原快照，不得漂移；
    // 环境权限收紧或底层实例 model 变更后重入必须 fail-closed！
    const codexInst = await rig.instancesStore.createInstance({
      ownerUserId: ADMIN.id,
      environmentId: "dev_admin",
      driver: "codex",
      name: "快照Codex",
      slug: "snapshot-codex",
      enabled: true,
      allowAsCore: true,
      config: { model: "codex-5.4" },
    });
    await rig.service.setBotCore(ADMIN, bot.id, {
      target: `instance:${codexInst.id}`,
      workspaceRoot: "/workspace/admin/v1",
      profileOverride: "workspace",
    });
    const firstTurn = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_snap_1",
      runId: "run_snap_1",
    });
    expect(firstTurn.kind).toBe("instance");
    if (firstTurn.kind !== "instance") throw new Error("unexpected");
    expect(firstTurn.workspaceRoot).toBe("/workspace/admin/v1");
    expect(firstTurn.profileOverride).toBe("workspace");
    expect(firstTurn.effectiveProfile).toBe("workspace");
    expect(firstTurn.binding.configSnapshot?.model).toBe("codex-5.4");

    // 同时验证事务外 prepareAdmissionPin + 事务内 commitAdmissionPin 对外部实例在 PGlite 下零死锁
    const preparedExtPin = await rig.service.prepareAdmissionPin({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_snap_ext_tx",
      runId: "run_snap_ext_tx",
    });
    expect(preparedExtPin?.kind).toBe("instance");
    const committedExtPin = await rig.coreStore.runInTx(async (tx) =>
      rig.service.commitAdmissionPin(preparedExtPin!, tx),
    );
    expect(committedExtPin.binding.canonicalTarget).toBe(
      `instance:${codexInst.id}`,
    );

    // 修改用户 Bot 覆盖的工作区与档位，同 runId 重入必须保持原快照值、原 effectiveProfile 与原指纹
    await rig.service.setBotCore(ADMIN, bot.id, {
      target: `instance:${codexInst.id}`,
      workspaceRoot: "/workspace/admin/v2",
      profileOverride: "readonly",
    });
    const reentryTurn = await rig.service.resolveForTurn({
      actor: ADMIN,
      botId: bot.id,
      threadId: "th_snap_1",
      runId: "run_snap_1",
    });
    expect(reentryTurn.kind).toBe("instance");
    if (reentryTurn.kind !== "instance") throw new Error("unexpected");
    expect(reentryTurn.reusedPin).toBe(true);
    expect(reentryTurn.workspaceRoot).toBe("/workspace/admin/v1");
    expect(reentryTurn.profileOverride).toBe("workspace");
    expect(reentryTurn.effectiveProfile).toBe("workspace");
    expect(reentryTurn.configFingerprint).toBe(firstTurn.configFingerprint);

    // 环境权限收紧到 readonly（低于已固定的 workspace 档位）-> 重入与派发边界核验必须 fail-closed 403 core_forbidden
    const origAdminEnv = rig.envs.get("dev_admin")!;
    rig.envs.set("dev_admin", { ...origAdminEnv, profile: "readonly" });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_snap_1",
        runId: "run_snap_1",
      }),
    ).rejects.toMatchObject({
      name: "AgentCoreError",
      code: "core_forbidden",
      status: 403,
    });
    expect(() =>
      assertPinnedCoreSnapshotMatchesLive({
        snapshot: firstTurn.binding.configSnapshot!,
        liveInstance: firstTurn.instance!,
        liveEnvironment: { ...origAdminEnv, profile: "readonly" },
        envDecryptable: true,
      }),
    ).toThrow(AgentCoreError);
    rig.envs.set("dev_admin", origAdminEnv);

    // 底层实例模型被修改（偏离 configSnapshot）-> 同 runId 重入必须 fail-closed 报 core_config_corrupt
    await rig.instancesStore.updateInstance(ADMIN.id, codexInst.id, {
      config: { model: "codex-6.0-mutated" },
    });
    await expect(
      rig.service.resolveForTurn({
        actor: ADMIN,
        botId: bot.id,
        threadId: "th_snap_1",
        runId: "run_snap_1",
      }),
    ).rejects.toMatchObject({
      name: "AgentCoreError",
      code: "core_config_corrupt",
      status: 409,
    });

    // A#5: withLockedRunBinding + validatePendingInputAnswer 在绑定转入 stopping 后立即拦截追问答复
    await rig.coreStore.transitionRunState({
      runId: "run_snap_1",
      attempt: 1,
      nextState: "awaiting_input",
    });
    await rig.coreStore.transitionRunState({
      runId: "run_snap_1",
      attempt: 1,
      nextState: "stopping",
    });
    const stopCheck = await rig.coreStore.withLockedRunBinding(
      "run_snap_1",
      async (binding) => {
        expect(binding?.state).toBe("stopping");
        return validatePendingInputAnswer({
          runPhase: binding!.state,
          pending: {
            runId: "run_snap_1",
            attempt: 1,
            requestId: "req_stop_1",
            ownerUserId: ADMIN.id,
            expiresAtMs: Date.now() + 60_000,
            consumed: false,
          },
          incomingRunId: "run_snap_1",
          incomingAttempt: 1,
          incomingRequestId: "req_stop_1",
          actorUserId: ADMIN.id,
          nowMs: Date.now(),
        });
      },
    );
    expect(stopCheck).toEqual({
      allowed: false,
      reason: "run_not_awaiting_input",
    });
  });

  test("7. P4-A#2/#3：截断窗口阻断旧候选提升 + 线程租约易主与 row_version 冲突原子拒绝占用", async () => {
    const rig = buildTestRig();
    await rig.coreStore.ensure();
    const threadId = "th_p4_ledger";
    const botId = "bot_p4_ledger";

    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, run_id) VALUES ($1, $2, $3, $4::text::jsonb, $5)",
      [threadId, ADMIN.id, botId, JSON.stringify([]), "run_trunc_a"],
    );

    // A#2: run_trunc_a 占用并暂存候选，落盘 finished；随后在提升前发生历史截断
    const prepared = await rig.ledger.prepareSessionForTurn({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_trunc",
      runId: "run_trunc_a",
      attempt: 1,
      priorMessages: [],
      configFingerprint: "fp_trunc_1",
    });
    expect(prepared.claimedSession.rowVersion).toBe(1);

    await rig.ledger.stageRunCompletion({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_trunc",
      runId: "run_trunc_a",
      attempt: 1,
      externalSessionId: "sess_before_trunc",
      dshRevision: null,
    });
    const afterA = [
      { id: "m1", role: "user", content: "q1" },
      { id: "m2", role: "assistant", content: "a1" },
    ];
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = NULL WHERE id = $1",
      [threadId, JSON.stringify(afterA)],
    );
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status, finished_at) VALUES ($1, $2, 'finished', now())",
      [threadId, "run_trunc_a"],
    );
    // 显式写入提交见证后，再模拟用户截断历史！
    await rig.ledger.recordCommitWitness({
      threadId,
      runId: "run_trunc_a",
      attempt: 1,
      canonicalTarget: "instance:codex_trunc",
      configFingerprint: "fp_trunc_1",
      externalSessionId: "sess_before_trunc",
      dshRevision: null,
      messages: afterA,
    });
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_thread_truncations (thread_id) VALUES ($1)",
      [threadId],
    );
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = '[]'::jsonb WHERE id = $1",
      [threadId],
    );

    // confirmRunCommitted 必须发现截断代次失配并拒绝提升，同时失效旧候选会话
    const promoted = await rig.ledger.confirmRunCommitted({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_trunc",
      runId: "run_trunc_a",
      attempt: 1,
      configFingerprint: "fp_trunc_1",
    });
    expect(promoted).toBe(false);
    const sessionAfterTrunc = await rig.coreStore.getThreadSession({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_trunc",
    });
    expect(sessionAfterTrunc?.status).toBe("invalidated");

    // A#3(a0): 线程租约为空（run_id IS NULL）时，严禁放行占用（必须抛 CoreSessionConflictError）
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = NULL WHERE id = $1",
      [threadId],
    );
    await expect(
      rig.coreStore.claimThreadSession({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "instance:codex_trunc",
        runId: "run_no_lease",
        attempt: 1,
        watermark: computeCanonicalWatermark([], 1),
        configFingerprint: "fp_trunc_1",
        dshRevision: null,
        externalSessionId: null,
        expectedRowVersion: sessionAfterTrunc!.rowVersion,
        verifyThreadLease: true,
      }),
    ).rejects.toBeInstanceOf(CoreSessionConflictError);

    // A#3(a): 线程租约已被新执行 run_new_owner 接管，迟到的 run_old_owner 必须抛 CoreSessionConflictError
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, "run_new_owner"],
    );
    await expect(
      rig.coreStore.claimThreadSession({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "instance:codex_trunc",
        runId: "run_old_owner",
        attempt: 1,
        watermark: computeCanonicalWatermark([], 1),
        configFingerprint: "fp_trunc_1",
        dshRevision: null,
        externalSessionId: null,
        expectedRowVersion: sessionAfterTrunc!.rowVersion,
        verifyThreadLease: true,
      }),
    ).rejects.toBeInstanceOf(CoreSessionConflictError);

    // A#3(b): 合法租约持有者推进 row_version 后，携带过期 expectedRowVersion 的占用必须抛 CoreSessionConflictError
    const freshClaim = await rig.coreStore.claimThreadSession({
      threadId,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_trunc",
      runId: "run_new_owner",
      attempt: 1,
      watermark: computeCanonicalWatermark([], 1),
      configFingerprint: "fp_trunc_1",
      dshRevision: null,
      externalSessionId: null,
      expectedRowVersion: sessionAfterTrunc!.rowVersion,
      verifyThreadLease: true,
    });
    expect(freshClaim.rowVersion).toBe(sessionAfterTrunc!.rowVersion + 1);

    await expect(
      rig.coreStore.claimThreadSession({
        threadId,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "instance:codex_trunc",
        runId: "run_new_owner",
        attempt: 1,
        watermark: computeCanonicalWatermark([], 1),
        configFingerprint: "fp_trunc_1",
        dshRevision: null,
        externalSessionId: null,
        expectedRowVersion: sessionAfterTrunc!.rowVersion, // 过期版本
        verifyThreadLease: true,
      }),
    ).rejects.toBeInstanceOf(CoreSessionConflictError);

    // A#2(b): Run A 标记 finished 但尚未落见证，Run B 已写入本轮 user 消息并占租约 ->
    // 轮询 confirmRunCommitted 与延迟 reconcilePendingPromotion 均严禁把 Run B 快照登为 Run A 见证！
    const threadRunB = "th_p4_runb_race";
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, run_id) VALUES ($1, $2, $3, '[]'::jsonb, 'run_race_a')",
      [threadRunB, ADMIN.id, botId],
    );
    await rig.ledger.prepareSessionForTurn({
      threadId: threadRunB,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_race",
      runId: "run_race_a",
      attempt: 1,
      priorMessages: [],
      configFingerprint: "fp_race",
    });
    await rig.ledger.stageRunCompletion({
      threadId: threadRunB,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_race",
      runId: "run_race_a",
      attempt: 1,
      externalSessionId: "sess_race_a",
      dshRevision: null,
    });
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status, finished_at) VALUES ($1, 'run_race_a', 'finished', now())",
      [threadRunB],
    );
    // Run B 在 Run A 见证落盘前抢先写入自己的 user 消息并启动 running
    const msgsWithRunB = [
      { id: "ma1", role: "user", content: "A问" },
      { id: "ma2", role: "assistant", content: "A答" },
      { id: "mb1", role: "user", content: "B的新问题" },
    ];
    await rig.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = 'run_race_b' WHERE id = $1",
      [threadRunB, JSON.stringify(msgsWithRunB)],
    );
    await rig.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, 'run_race_b', 'running')",
      [threadRunB],
    );
    expect(
      await rig.ledger.confirmRunCommitted({
        threadId: threadRunB,
        ownerUserId: ADMIN.id,
        botId,
        canonicalTarget: "instance:codex_race",
        runId: "run_race_a",
        attempt: 1,
        configFingerprint: "fp_race",
      }),
    ).toBe(false);
    // 未落持久化见证的 Run A 候选在 Run B 对账时必须失效并退回 fresh，绝不冒领 Run B 快照
    const prepB = await rig.ledger.prepareSessionForTurn({
      threadId: threadRunB,
      ownerUserId: ADMIN.id,
      botId,
      canonicalTarget: "instance:codex_race",
      runId: "run_race_b",
      attempt: 1,
      priorMessages: msgsWithRunB.slice(0, 2),
      configFingerprint: "fp_race",
    });
    expect(prepB.decision.action).toBe("fresh");
    expect(
      await rig.coreStore.getRunCommitWitness({
        threadId: threadRunB,
        runId: "run_race_a",
        attempt: 1,
      }),
    ).toBeNull();
  });

  test("8. P4-A#6：明文迁移 CAS 防覆盖并发 PATCH，且迁移失败显式抛错不静默吞掉", async () => {
    const rig = buildTestRig();
    await rig.instancesStore.ensure();

    const inst = await rig.instancesStore.createInstance({
      ownerUserId: ADMIN.id,
      environmentId: "dev_admin",
      driver: "codex",
      name: "CAS迁移测试",
      slug: "cas-migrate-codex",
      enabled: true,
      allowAsCore: true,
    });
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        inst.id,
        JSON.stringify([
          { name: "LEGACY_ONLY", sensitive: false, plainValue: "stale-old" },
        ]),
      ],
    );
    // 先读出含明文的旧快照，再在其迁移落地前执行一次并发 PATCH 保存新值
    const staleLegacyRow = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    expect(staleLegacyRow).not.toBeNull();

    await rig.instancesStore.updateInstance(ADMIN.id, inst.id, {
      envVars: [{ name: "FRESH_KEY", value: "fresh-new", sensitive: false }],
    });

    // 对旧快照触发读取迁移：CAS 发现数据库已被 PATCH 改写，绝不写回 stale-old，并返回最新值
    const spec = await rig.instancesStore.toRuntimeSpec(staleLegacyRow!);
    expect(spec.env.FRESH_KEY).toBe("fresh-new");
    expect(spec.env.LEGACY_ONLY).toBeUndefined();

    const persistedAfter = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    const persistedSpec = await rig.instancesStore.toRuntimeSpec(
      persistedAfter!,
    );
    expect(persistedSpec.env.FRESH_KEY).toBe("fresh-new");

    // 迁移写入数据库异常时必须显式抛 AgentInstanceConfigCorruptError，绝不吞错
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        inst.id,
        JSON.stringify([
          { name: "MUST_FAIL", sensitive: false, plainValue: "v1" },
        ]),
      ],
    );
    const legacyRow2 = await rig.instancesStore.getRow(ADMIN.id, inst.id);
    const failingDb = {
      ...rig.db,
      $client: {
        ...rig.db.$client,
        unsafe: async (query: string, params?: unknown[]) => {
          if (
            query.includes("UPDATE chisabot_agent_instances") &&
            query.includes("SET env_vars")
          ) {
            throw new Error("simulated db write error");
          }
          return rig.db.$client.unsafe(query, params as never);
        },
      },
    } as typeof rig.db;
    const failingStore = createAgentInstancesStore({
      database: failingDb,
      encryptionKey: encKey,
      resolveEnvMeta: async (_owner, envId) => ({ name: envId, online: true }),
    });
    await expect(
      failingStore.toRuntimeSpec(legacyRow2!),
    ).rejects.toBeInstanceOf(AgentInstanceConfigCorruptError);
  });

  test("9. P4-A#7/#8：越权 scope=bot 不误删个人覆盖 + 部署设置并发列更新不丢改且不固化 boot_default", async () => {
    const rig = buildTestRig({ bootDefaultCore: "dsh" });
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    // A#7: 成员在共享 Bot 上先设个人覆盖，再越权发 scope="bot", target="default" -> 403 且保留个人覆盖
    const sharedBot = await rig.profiles.create(ADMIN, {
      name: "防误删共享Bot",
      title: "协作助手",
      roleDescription: "验证非管理员越权提交不会破坏其个人覆盖。",
      systemPrompt: "你是协作助手。",
      visibility: "public",
    });
    const memberInst = await rig.instancesStore.createInstance({
      ownerUserId: MEMBER.id,
      environmentId: "dev_member",
      driver: "claude",
      name: "成员个人Claude",
      slug: "member-keep-claude",
      enabled: true,
      allowAsCore: true,
    });
    const setPersonal = await rig.app.request(
      `/api/agents/${sharedBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": MEMBER.id },
        body: JSON.stringify({ target: `instance:${memberInst.id}` }),
      },
    );
    expect(setPersonal.status).toBe(200);

    const unauthorizedBotReset = await rig.app.request(
      `/api/agents/${sharedBot.id}/core`,
      {
        method: "PUT",
        headers: { "content-type": "application/json", "x-user-id": MEMBER.id },
        body: JSON.stringify({ target: "default", scope: "bot" }),
      },
    );
    expect(unauthorizedBotReset.status).toBe(403);

    // 成员既有个人覆盖必须原封不动保留！
    const memberViewAfter = (await (
      await rig.app.request(`/api/agents/${sharedBot.id}/core`, {
        headers: { "x-user-id": MEMBER.id },
      })
    ).json()) as BotCoreEngineStateView;
    expect(memberViewAfter.resolvedSource).toBe("user_bot_override");
    expect(memberViewAfter.effectiveTarget).toBe(`instance:${memberInst.id}`);

    // A#8: 清空部署设置行 -> 仅更新 dshSubagent 不应固化 boot_default 为 deployment_default
    await rig.db.$client.unsafe("DELETE FROM chisabot_agent_core_settings");
    await rig.coreStore.saveDeploymentSettings({
      dshSubagent: { enabled: true },
      updatedBy: ADMIN.id,
    });
    const afterSubagentOnly = await rig.coreStore.getDeploymentSettings();
    expect(afterSubagentOnly.configuredDeploymentDefaultCore).toBeNull();
    expect(afterSubagentOnly.dshSubagent.enabled).toBe(true);

    // 在无个人默认与 Bot 默认时，必须精确落到第 5 级 boot_default 而非 deployment_default
    const freshBot = await rig.profiles.create(ADMIN, {
      name: "第5级默认验证Bot",
      title: "验证",
      roleDescription: "验证未配置部署默认时命中 boot_default。",
      systemPrompt: "你是验证助手。",
      visibility: "private",
    });
    await rig.coreStore.setUserDefaultCore(ADMIN.id, null);
    const bootView = await rig.service.getBotCore(ADMIN, freshBot.id);
    expect(bootView.resolvedSource).toBe("boot_default");
    expect(bootView.effectiveTarget).toBe("dsh");

    // 两个管理员并发分别修改 deploymentDefaultCore 与 dshSubagent.maxDepth -> 两项均保留，零丢改
    await Promise.all([
      rig.coreStore.saveDeploymentSettings({
        deploymentDefaultCore: "builtin",
        updatedBy: ADMIN.id,
      }),
      rig.coreStore.saveDeploymentSettings({
        dshSubagent: { maxDepth: 4, description: "并发保留描述" },
        updatedBy: ADMIN.id,
      }),
    ]);
    const merged = await rig.coreStore.getDeploymentSettings();
    expect(merged.configuredDeploymentDefaultCore).toBe("builtin");
    expect(merged.deploymentDefaultCore).toBe("builtin");
    expect(merged.dshSubagent.enabled).toBe(true);
    expect(merged.dshSubagent.maxDepth).toBe(4);
    expect(merged.dshSubagent.description).toBe("并发保留描述");
  });

  test("10. P4-A#9：/api/agents 与核心引擎路由在 200/401/413 全路径携带 Cache-Control: no-store", async () => {
    const rig = buildTestRig();
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);

    const bot = await rig.profiles.create(ADMIN, {
      name: "缓存头验证Bot",
      title: "缓存头",
      roleDescription: "验证 no-store",
      systemPrompt: "你是测试助手。",
      visibility: "private",
    });

    const oversized10k = JSON.stringify({
      defaultCore: "dsh",
      dshSubagent: { description: "x".repeat(9000) },
    });
    const oversized5k = JSON.stringify({
      target: "dsh",
      workspaceRoot: "/w/".repeat(2000),
    });
    const oversized3k = JSON.stringify({ pad: "p".repeat(3000) });

    const checks: Array<{ res: Response; expectedStatus: number }> = [
      {
        res: await rig.app.request("/api/agents", {
          headers: { "x-user-id": ADMIN.id },
        }),
        expectedStatus: 200,
      },
      {
        res: await rig.app.request("/api/agents", {
          headers: { "x-user-id": "unknown_user" },
        }),
        expectedStatus: 401,
      },
      {
        res: await rig.app.request(`/api/agents/${bot.id}`, {
          headers: { "x-user-id": ADMIN.id },
        }),
        expectedStatus: 200,
      },
      {
        res: await rig.app.request(`/api/agents/${bot.id}`, {
          headers: { "x-user-id": "unknown_user" },
        }),
        expectedStatus: 401,
      },
      {
        res: await rig.app.request("/api/settings/agent-core", {
          headers: { "x-user-id": "unknown_user" },
        }),
        expectedStatus: 401,
      },
      {
        res: await rig.app.request("/api/settings/agent-core", {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "x-user-id": ADMIN.id,
          },
          body: oversized10k,
        }),
        expectedStatus: 413,
      },
      {
        res: await rig.app.request("/api/settings/agent-core/dsh/probe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user-id": ADMIN.id,
          },
          body: oversized3k,
        }),
        expectedStatus: 413,
      },
      {
        res: await rig.app.request(`/api/agents/${bot.id}/core`, {
          headers: { "x-user-id": "unknown_user" },
        }),
        expectedStatus: 401,
      },
      {
        res: await rig.app.request(`/api/agents/${bot.id}/core`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "x-user-id": ADMIN.id,
          },
          body: oversized5k,
        }),
        expectedStatus: 413,
      },
    ];

    for (const { res, expectedStatus } of checks) {
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("11. P4-A#10/#11/#12 与 C#10：摘要按需批量查询零解密、builtin 保留命名保护、未认证拦截与宿主路径脱敏、工作区权限标识", async () => {
    const envs = new Map<string, TargetEnvironmentSnapshot>([
      [
        "server",
        {
          id: "server",
          name: "服务端本机",
          online: true,
          paused: false,
          shellCapability: "allow",
          effectiveRoots: ["/srv/workspaces"],
          profile: "workspace",
          platform: "linux",
        },
      ],
      [
        "dev_member",
        {
          id: "dev_member",
          name: "成员电脑",
          online: true,
          paused: false,
          shellCapability: "allow",
          effectiveRoots: ["/workspace/member"],
          profile: "workspace",
          platform: "linux",
        },
      ],
    ]);
    const rig = buildTestRig({
      bootDefaultCore: "builtin",
      environments: envs,
    });
    await Promise.all([rig.coreStore.ensure(), rig.instancesStore.ensure()]);
    await rig.coreStore.saveDeploymentSettings({
      deploymentDefaultCore: "builtin",
      updatedBy: ADMIN.id,
    });
    await rig.coreStore.setUserDefaultCore(ADMIN.id, null);
    await rig.coreStore.setUserDefaultCore(MEMBER.id, null);

    // A#11: 拒绝 slug="builtin" / "classic"；预设列表不含 builtin；agentToolName 对历史保留词安全前缀化
    expect(AGENT_PROVIDER_PRESETS.some((p) => p.key === "builtin")).toBe(false);
    expect(agentToolName("builtin")).toBe("agent_inst_builtin");
    expect(agentToolName("dsh")).toBe("agent_inst_dsh");
    expect(agentToolName("classic")).toBe("agent_inst_classic");
    await expect(
      rig.instancesStore.createInstance({
        ownerUserId: ADMIN.id,
        environmentId: "server",
        driver: "custom",
        name: "冒充Builtin",
        slug: "builtin",
      }),
    ).rejects.toBeInstanceOf(AgentInstanceValidationError);
    await expect(
      rig.instancesStore.createInstance({
        ownerUserId: ADMIN.id,
        environmentId: "server",
        driver: "custom",
        name: "冒充Classic",
        slug: "classic",
      }),
    ).rejects.toBeInstanceOf(AgentInstanceValidationError);

    // 创建 2 个实例，并仅把其中一个绑定到单个 Bot，用于验证 A#10 + A#12 + C#10
    const agyInst = await rig.instancesStore.createInstance({
      ownerUserId: MEMBER.id,
      environmentId: "dev_member",
      driver: "antigravity",
      name: "成员 AGY",
      slug: "member-agy-a12",
      enabled: true,
      allowAsCore: true,
    });
    const unusedServerInst = await rig.instancesStore.createInstance({
      ownerUserId: MEMBER.id,
      environmentId: "server",
      driver: "codex",
      name: "服务端 Codex",
      slug: "server-codex-c10",
      enabled: true,
      allowAsCore: true,
    });
    // 模拟历史数据库中遗留的 slug="builtin" 行，确认目录发布为 agent_inst_builtin 绝不冲突
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET slug = 'builtin' WHERE id = $1",
      [unusedServerInst.id],
    );

    const builtinBot = await rig.profiles.create(MEMBER, {
      name: "纯内置摘要Bot",
      title: "内置",
      roleDescription: "只用 builtin 核心",
      systemPrompt: "你是内置机器人。",
      visibility: "private",
    });
    const agyBot = await rig.profiles.create(MEMBER, {
      name: "AGY摘要Bot",
      title: "AGY",
      roleDescription: "使用 AGY 核心",
      systemPrompt: "你是 AGY 机器人。",
      visibility: "private",
    });
    await rig.service.setBotCore(MEMBER, agyBot.id, {
      target: `instance:${agyInst.id}`,
    });

    // A#10(a): 只汇总使用 builtin 的 Bot -> 0 次实例查询、0 次解密、0 次 DSH 被动探测
    rig.resetBridgeCounters();
    const builtinMap = await rig.service.summarizeBotsForActor(MEMBER, [
      { id: builtinBot.id, builtIn: true },
    ]);
    expect(builtinMap.get(builtinBot.id)?.effectiveTarget).toBe("builtin");
    expect(rig.getProbeCounts().listVisibleCalls).toBe(0);
    expect(rig.getProbeCounts().batchSummaryCalls).toEqual([]);
    expect(rig.getProbeCounts().batchInstanceCalls).toEqual([]);
    expect(rig.getProbeCounts().verifyDecryptCalls).toBe(0);
    expect(rig.getProbeCounts().passiveCalls).toBe(0);

    // A#10(b): 在 agyInst 注入历史明文 env_vars，验证 summarizeBotsForActor 仅投影摘要列（零 env_vars 查询、零解密、零明文迁移写库）！
    await rig.db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        agyInst.id,
        JSON.stringify([
          { name: "UNTOUCHED_PLAIN", sensitive: false, plainValue: "stay-raw" },
        ]),
      ],
    );
    rig.resetBridgeCounters();
    const agyMap = await rig.service.summarizeBotsForActor(MEMBER, [
      { id: builtinBot.id, builtIn: true },
      { id: agyBot.id, builtIn: true },
    ]);
    expect(agyMap.get(agyBot.id)?.effectiveTarget).toBe(
      `instance:${agyInst.id}`,
    );
    expect(rig.getProbeCounts().listVisibleCalls).toBe(0);
    expect(rig.getProbeCounts().batchSummaryCalls).toEqual([[agyInst.id]]);
    expect(rig.getProbeCounts().batchInstanceCalls).toEqual([]);
    expect(rig.getProbeCounts().verifyDecryptCalls).toBe(0);
    expect(rig.getProbeCounts().passiveCalls).toBe(0);
    // 观测底层存储副作用：raw env_vars 必须仍保持原始 plainValue 未被迁移改写！
    const [rawEnvAfterSummary] = await rig.db.$client.unsafe<
      { env_vars: Array<{ plainValue?: string; encryptedValue?: string }> }[]
    >("SELECT env_vars FROM chisabot_agent_instances WHERE id = $1", [
      agyInst.id,
    ]);
    expect(rawEnvAfterSummary?.env_vars?.[0]?.plainValue).toBe("stay-raw");
    expect(rawEnvAfterSummary?.env_vars?.[0]?.encryptedValue).toBeUndefined();

    // A#11 目录冲突保护 + C#10 canConfigureWorkspace（普通用户在 server 上为 false，在 dev_member 上为 true）
    const memberSettings = await rig.service.getGlobalSettings(MEMBER);
    const legacySlugItem = memberSettings.engines.find(
      (item) => item.instanceId === unusedServerInst.id,
    );
    expect(legacySlugItem?.toolName).toBe("agent_inst_builtin");
    expect(legacySlugItem?.canConfigureWorkspace).toBe(false);
    const devMemberItem = memberSettings.engines.find(
      (item) => item.instanceId === agyInst.id,
    );
    expect(devMemberItem?.canConfigureWorkspace).toBe(true);

    const agyBotState = await rig.service.getBotCore(MEMBER, agyBot.id);
    expect(agyBotState.workspaceEnvironmentId).toBe("dev_member");
    expect(agyBotState.canConfigureWorkspace).toBe(true);

    // A#12(a): Antigravity 返回 status="available", authenticated=false -> 必须拦截为 auth_required / core_auth_required
    await rig.instancesStore.saveProbe(MEMBER.id, agyInst.id, {
      status: "available",
      version: "1.6.0",
      resolvedPath: "/Users/alice/private/agy",
      authenticated: false,
      authLabel: null,
      message: "未登录 /Users/alice/private/agy",
      checkedAt: new Date().toISOString(),
    });
    const unauthCatalog = (
      await rig.service.getGlobalSettings(MEMBER)
    ).engines.find((item) => item.instanceId === agyInst.id);
    expect(unauthCatalog?.readiness.ready).toBe(false);
    expect(unauthCatalog?.readiness.status).toBe("auth_required");
    expect(unauthCatalog?.readiness.code).toBe("core_auth_required");
    expect(unauthCatalog?.readiness.message).not.toContain("/Users/alice");
    await expect(
      rig.service.resolveForTurn({
        actor: MEMBER,
        botId: agyBot.id,
        threadId: "th_a12",
        runId: "run_a12_auth",
      }),
    ).rejects.toMatchObject({ code: "core_auth_required" });

    // A#12(b): missing 探活消息含宿主 commandPath -> 公开文案、错误消息与子代理目录 targets[].probe 全部脱敏，不得泄露宿主路径
    await rig.instancesStore.saveProbe(MEMBER.id, agyInst.id, {
      status: "missing",
      version: null,
      resolvedPath: "C:\\Users\\secret\\bin\\my-cli.exe",
      homePath: "C:\\Users\\secret\\.agy-home",
      authenticated: false,
      authLabel: null,
      message: "未找到自定义命令 C:\\Users\\secret\\bin\\my-cli.exe",
      checkedAt: new Date().toISOString(),
    });
    let missingErrorMsg = "";
    try {
      await rig.service.resolveForTurn({
        actor: MEMBER,
        botId: agyBot.id,
        threadId: "th_a12",
        runId: "run_a12_missing",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(AgentCoreError);
      expect((error as AgentCoreError).code).toBe("core_cli_missing");
      missingErrorMsg = (error as AgentCoreError).message;
    }
    expect(missingErrorMsg).not.toContain("Users\\secret");
    expect(missingErrorMsg).not.toContain("my-cli.exe");

    const subagentTargets = await rig.service.listSubagentTargetsForBot(
      MEMBER,
      agyBot.id,
    );
    const agyTarget = subagentTargets.find((t) => t.id === agyInst.id);
    expect(agyTarget?.probe?.resolvedPath).toBeNull();
    expect(agyTarget?.probe?.homePath ?? null).toBeNull();
    const serializedTargets = JSON.stringify(subagentTargets);
    expect(serializedTargets).not.toContain("Users\\\\secret");
    expect(serializedTargets).not.toContain("my-cli.exe");
    expect(serializedTargets).not.toContain(".agy-home");

    // A#12(c): error 探活状态 -> 必须判定为不可用 core_offline 且不透传宿主路径
    await rig.instancesStore.saveProbe(MEMBER.id, agyInst.id, {
      status: "error",
      version: null,
      resolvedPath: null,
      authenticated: false,
      authLabel: null,
      message: "spawn EACCES /opt/internal/secret-agent",
      checkedAt: new Date().toISOString(),
    });
    const errorCatalog = (
      await rig.service.getGlobalSettings(MEMBER)
    ).engines.find((item) => item.instanceId === agyInst.id);
    expect(errorCatalog?.readiness.ready).toBe(false);
    expect(errorCatalog?.readiness.code).toBe("core_offline");
    expect(errorCatalog?.readiness.message).not.toContain("/opt/internal");
  });
});
