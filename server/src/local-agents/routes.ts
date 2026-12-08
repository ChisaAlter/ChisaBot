import { randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  BUILTIN_DSH_TARGET_ID,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshPassiveHealthView,
  type DshSubagentConfig,
} from "../../../shared/agent-core";
import {
  AGENT_DRIVER_KINDS,
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentDriverConfig,
  type AgentInstanceView,
  type AntigravityInstallJobView,
  type AntigravityLoginSessionView,
  BOT_AGENT_GRANT_MODES,
  type BotAgentGrant,
  type BotSubagentCatalogItem,
  canUseServerHost,
  type RuntimeInstanceSpec,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import {
  AGENT_PROFILES,
  effectiveRoots,
  ISOLATIONS,
} from "../../../shared/local-agents";
import {
  buildSubagentTargetsCatalog,
  sanitizePublicAgentProbe,
} from "../agents/target-catalog";
import type { AppVariables } from "../auth/guards";
import type { ChisaBotRole } from "../auth/roles";
import { reasonWithoutStatement } from "../db/query-failure";
import { listAcpRegistryEntries } from "./acp-registry";
import type { LocalAgentCoreDispatch } from "./core-dispatch";
import {
  AgentInstanceConfigCorruptError,
  AgentInstanceValidationError,
} from "./instances-store";
import {
  INSTALL_JOB_TIMEOUT_MS,
  LOGIN_SESSION_TIMEOUT_MS,
  type LocalAgentCoreContext,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  type RuntimeLogoutResult,
  type RuntimeStatusResult,
  type StoredInstallJob,
  type StoredLoginSession,
} from "./runtime-registry";
import { parseEnvServerRoots } from "./server-host";
import type { LocalAgentTaskStore } from "./task-store";
import {
  type LocalAgentWorkspaceAuth,
  settingsPatchSchema,
} from "./workspace-auth";

export const driverConfigSchema: z.ZodType<AgentDriverConfig> = z
  .object({
    commandPath: z.string().max(600).nullable().optional(),
    homePath: z.string().max(600).nullable().optional(),
    shadowHomePath: z.string().max(600).nullable().optional(),
    extraArgs: z.array(z.string().max(500)).max(40).optional(),
    model: z.string().max(200).nullable().optional(),
    baseUrl: z.string().max(600).nullable().optional(),
    fixProxy: z.boolean().optional(),
    protocolMode: z.enum(["auto", "acp", "cli"]).optional(),
    acpSource: z.enum(["registry", "local"]).optional(),
    acpAgentId: z.string().max(120).nullable().optional(),
    acpLauncher: z.enum(["npx", "uvx", "binary", "custom"]).optional(),
    acpPackage: z.string().max(300).nullable().optional(),
    authMethodId: z.string().max(120).nullable().optional(),
    stdinPrompt: z.boolean().optional(),
    outputFormat: z.enum(["text", "jsonl"]).optional(),
    defaultIsolation: z.enum(ISOLATIONS).nullable().optional(),
    maxProfile: z.enum(AGENT_PROFILES).nullable().optional(),
    requireStartApproval: z.boolean().optional(),
  })
  .strict();

export const envVarInputSchema = z
  .object({
    name: z.string().min(1).max(120),
    value: z.string().max(8000).optional(),
    sensitive: z.boolean().optional(),
    keepExisting: z.boolean().optional(),
  })
  .strict();

export const instanceCreateSchema = z
  .object({
    environmentId: z.string().min(1).max(120),
    driver: z.enum(AGENT_DRIVER_KINDS),
    name: z.string().min(1).max(80),
    slug: z.string().max(60).optional(),
    description: z.string().max(1000).optional(),
    enabled: z.boolean().optional(),
    allowAsCore: z.boolean().optional(),
    allowAsSubagent: z.boolean().optional(),
    exposeAsTool: z.boolean().optional(),
    config: driverConfigSchema.optional(),
    envVars: z.array(envVarInputSchema).max(50).optional(),
  })
  .strict();

export const instancePatchSchema = z
  .object({
    environmentId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(80).optional(),
    slug: z.string().max(60).optional(),
    description: z.string().max(1000).optional(),
    enabled: z.boolean().optional(),
    allowAsCore: z.boolean().optional(),
    allowAsSubagent: z.boolean().optional(),
    exposeAsTool: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    config: driverConfigSchema.optional(),
    envVars: z.array(envVarInputSchema).max(50).optional(),
  })
  .strict();

export const botGrantPatchSchema = z
  .object({
    mode: z.enum(BOT_AGENT_GRANT_MODES).optional(),
    instanceIds: z.array(z.string().min(1).max(120)).max(200).optional(),
    exposeNamedTools: z.boolean().optional(),
    allowNestedSubagents: z.boolean().optional(),
    maxDepth: z.number().int().min(1).max(5).optional(),
  })
  .strict();

export const antigravityInstallSchema = z
  .object({
    force: z.boolean().optional(),
    version: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const antigravityLoginStartSchema = z
  .object({
    authMethodId: z.string().trim().min(1).max(120).optional(),
    restart: z.boolean().optional(),
  })
  .strict();

export const antigravityLoginSubmitSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1, "请粘贴授权码或回调页面完整链接。")
      .max(4096),
    sessionId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

async function readOptionalJsonBody(req: {
  text: () => Promise<string>;
}): Promise<unknown> {
  const raw = (await req.text()).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new LocalAgentError("请求体不是合法 JSON。", 400);
  }
}

export type LocalAgentRoutesDeps = {
  registry: LocalAgentRuntimeRegistry;
  workspaceAuth: LocalAgentWorkspaceAuth;
  taskStore: LocalAgentTaskStore;
  coreDispatch: LocalAgentCoreDispatch;
  getCoreContext: () => LocalAgentCoreContext;
  /** 校验 botId 是不是这个用户可访问的机器人（PUT grants 用；未提供时不校验）。 */
  botAccessible?: (actorId: string, botId: string) => Promise<boolean>;
};

/**
 * 本地智能体 Hono HTTP 路由模块（环境/设置/工作区/实例/授权/任务控制与 Antigravity 运行时管理）。
 */
export function createLocalAgentRoutes(deps: LocalAgentRoutesDeps) {
  const { registry, workspaceAuth, taskStore, coreDispatch, getCoreContext } =
    deps;
  const {
    sql,
    deviceStore,
    instancesStore,
    runtimeStatusPending,
    runtimeLogoutPending,
    installJobsByEnv,
    installJobEnvById,
    loginSessionsByInstance,
    loginSessionInstanceById,
    runtimeStatusTimeoutMs,
    runtimeLogoutTimeoutMs,
    pruneInstallJobs,
    pruneLoginSessions,
    clearLoginSessionForInstance,
    settingsFor,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    visibleInstances,
    resolveTargetDevice,
    listInstances,
  } = registry;
  const {
    saveSettings,
    authorizeDefaultWorkspace,
    listEnvironments,
    probeInstance,
    probeEnvironment,
  } = workspaceAuth;
  const {
    owned,
    view,
    waitForStatusChange,
    applyChanges,
    forThread,
    forDevice,
  } = taskStore;
  const { answerPendingInput, continueTask, stop } = coreDispatch;

  function queryAntigravityRuntimeStatus(
    environmentId: string,
    checkLatest: boolean,
  ): Promise<RuntimeStatusResult> {
    const reqId = `ag_status_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    return new Promise<RuntimeStatusResult>((resolve) => {
      let settled = false;
      const finishStatus = (res: RuntimeStatusResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runtimeStatusPending.delete(reqId);
        resolve(res);
      };
      const timer = setTimeout(() => {
        finishStatus({
          ok: false,
          error: `查询 Antigravity 运行时状态超时（${Math.round(runtimeStatusTimeoutMs / 1000)} 秒未响应）。`,
        });
      }, runtimeStatusTimeoutMs);
      runtimeStatusPending.set(reqId, {
        environmentId,
        resolve: finishStatus,
      });
      const sent = sendToEnvironment(environmentId, {
        type: "agent_runtime_status",
        reqId,
        driver: "antigravity",
        ...(checkLatest ? { checkLatest: true } : {}),
      });
      if (!sent) {
        finishStatus({ ok: false, error: "宿主离线。" });
      }
    });
  }

  function requestAntigravityLogout(
    environmentId: string,
    spec: RuntimeInstanceSpec,
  ): Promise<{ sent: boolean; result: RuntimeLogoutResult }> {
    const reqId = `ag_logout_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    return new Promise<{ sent: boolean; result: RuntimeLogoutResult }>(
      (resolve) => {
        let settled = false;
        const finishLogout = (sent: boolean, result: RuntimeLogoutResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          runtimeLogoutPending.delete(reqId);
          resolve({ sent, result });
        };
        const timer = setTimeout(() => {
          finishLogout(true, {
            ok: false,
            homePath: null,
            error: `退出登录超时（${Math.round(runtimeLogoutTimeoutMs / 1000)} 秒未响应）。`,
          });
        }, runtimeLogoutTimeoutMs);
        runtimeLogoutPending.set(reqId, {
          environmentId,
          resolve: (res) => finishLogout(true, res),
        });
        const sent = sendToEnvironment(environmentId, {
          type: "agent_runtime_logout",
          reqId,
          driver: "antigravity",
          instance: spec,
        });
        if (!sent) {
          finishLogout(false, {
            ok: false,
            homePath: null,
            error: "宿主离线。",
          });
        }
      },
    );
  }

  function routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>) {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", requireUser, bodyLimit({ maxSize: 65_536 }));
    app.onError((error, c) => {
      if (error instanceof LocalAgentError)
        return c.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        );
      if (error instanceof AgentInstanceValidationError)
        return c.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        );
      if (error instanceof AgentInstanceConfigCorruptError)
        return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof z.ZodError)
        return c.json({ error: error.issues[0]?.message ?? "参数不对。" }, 400);
      console.error(
        JSON.stringify({
          type: "local-agents-error",
          error: error.name,
          message: reasonWithoutStatement(error).slice(0, 200),
          route: c.req.path,
        }),
      );
      return c.json({ error: "本地 agent 暂时不可用，请重试。" }, 503);
    });

    const assertServerAdminIfNeeded = (
      actor: AppVariables["actor"],
      environmentId: string,
    ) => {
      if (environmentId === SERVER_ENVIRONMENT_ID && actor.role !== "admin") {
        throw new LocalAgentError(
          "只有管理员可以修改服务器本机的智能体提供方与受控目录设置。",
          403,
        );
      }
    };

    /** 读 memberAccess 的唯一入口（部署级设置，存在服务器环境自己的设置行里）。 */
    const serverMemberAccess = async () =>
      (await settingsFor(SERVER_ENVIRONMENT_ID)).memberAccess;

    /**
     * 使用层判定（授权写）：canUseServerHost 语义——管理员恒可，普通用户要部署
     * 放开 memberAccess。环境/提供方配置写仍走 assertServerAdminIfNeeded（只管理员）。
     */
    const assertServerAccessIfNeeded = async (
      actor: AppVariables["actor"],
      environmentId: string,
    ) => {
      if (
        environmentId === SERVER_ENVIRONMENT_ID &&
        !canUseServerHost(actor, await serverMemberAccess())
      )
        throw new LocalAgentError("服务器本机智能体当前只对管理员开放。", 403);
    };

    const ownEnvironment = async (actorId: string, envId: string) => {
      const target = await resolveTargetDevice(actorId, envId);
      if (!target) throw new LocalAgentError("没有这个运行环境。", 404);
      return target;
    };

    const ownDevice = async (actorId: string, deviceId: string) => {
      if (deviceId === SERVER_ENVIRONMENT_ID) {
        return ownEnvironment(actorId, deviceId);
      }
      const device = await deviceStore.get(deviceId);
      if (!device || device.ownerUserId !== actorId)
        throw new LocalAgentError("没有这台设备。", 404);
      return device;
    };

    app.get("/presets", (c) =>
      c.json({
        presets: AGENT_PROVIDER_PRESETS,
        specs: AGENT_DRIVER_SPECS,
      }),
    );

    app.get("/acp-registry", async (c) => {
      const query = c.req.query("q") ?? "";
      const refresh = c.req.query("refresh") === "1";
      const result = await listAcpRegistryEntries({ query, refresh });
      return c.json(result);
    });

    app.get("/environments", async (c) =>
      c.json({ environments: await listEnvironments(c.var.actor.id) }),
    );

    app.get("/environments/:id/settings", async (c) => {
      const envId = c.req.param("id");
      const target = await ownEnvironment(c.var.actor.id, envId);
      const settings = await settingsFor(target.id);
      return c.json({
        settings,
        effectiveRoots: effectiveRoots(settings, target.allowedRoots),
        envRoots: envId === SERVER_ENVIRONMENT_ID ? parseEnvServerRoots() : [],
        online: isEnvironmentOnline(target.id),
        tasks: await forDevice(c.var.actor.id, target.id),
      });
    });

    app.put("/environments/:id/settings", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const patch = settingsPatchSchema.parse(await c.req.json());
      const settings = await saveSettings(c.var.actor.id, envId, patch);
      return c.json({ settings });
    });

    app.post("/environments/:id/probe-all", async (c) => {
      const envId = c.req.param("id");
      const instances = await probeEnvironment(c.var.actor.id, envId);
      return c.json({ instances });
    });

    app.post("/environments/:envId/default-workspace", async (c) => {
      const envId = c.req.param("envId");
      const result = await authorizeDefaultWorkspace(c.var.actor, envId);
      return c.json(result);
    });

    app.get("/environments/:id/antigravity/runtime", async (c) => {
      const envId = c.req.param("id");
      const target = await ownEnvironment(c.var.actor.id, envId);
      const checkLatestRaw = c.req.query("checkLatest");
      const checkLatest = checkLatestRaw === "1" || checkLatestRaw === "true";
      const existingJob = installJobsByEnv.get(target.id);
      const installJob = existingJob ? { ...existingJob.view } : null;
      if (!isEnvironmentOnline(target.id)) {
        return c.json({ online: false, runtime: null, installJob });
      }
      const res = await queryAntigravityRuntimeStatus(target.id, checkLatest);
      const latestJob = installJobsByEnv.get(target.id);
      const nextInstallJob = latestJob ? { ...latestJob.view } : null;
      if (!res.ok) {
        if (!isEnvironmentOnline(target.id)) {
          return c.json({
            online: false,
            runtime: null,
            installJob: nextInstallJob,
          });
        }
        return c.json({
          online: true,
          runtime: res.status ?? null,
          installJob: nextInstallJob,
          ...(res.error ? { error: res.error } : {}),
        });
      }
      return c.json({
        online: true,
        runtime: res.status ?? null,
        installJob: nextInstallJob,
      });
    });

    app.post("/environments/:id/antigravity/install", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const target = await ownEnvironment(c.var.actor.id, envId);
      const body = antigravityInstallSchema.parse(
        await readOptionalJsonBody(c.req),
      );
      if (!isEnvironmentOnline(target.id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法安装 Antigravity。",
          409,
        );
      }
      const existing = installJobsByEnv.get(target.id);
      if (existing && existing.view.status === "running") {
        return c.json({ installJob: { ...existing.view } });
      }
      if (existing) {
        if (existing.timer) clearTimeout(existing.timer);
        installJobEnvById.delete(existing.view.jobId);
      }
      const jobId = `ag_inst_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const nowIso = new Date().toISOString();
      const jobView: AntigravityInstallJobView = {
        jobId,
        environmentId: target.id,
        status: "running",
        stage: "checking",
        percent: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: "正在向宿主发起安装…",
        version: body.version ?? null,
        binaryPath: null,
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
      };
      const stored: StoredInstallJob = {
        view: jobView,
        ownerUserId: c.var.actor.id,
      };
      stored.timer = setTimeout(() => {
        if (stored.view.status !== "running") return;
        const doneAt = new Date().toISOString();
        stored.view.status = "failed";
        stored.view.error = "安装超时，宿主长时间未返回结果。";
        stored.view.updatedAt = doneAt;
        stored.view.finishedAt = doneAt;
        stored.timer = undefined;
      }, INSTALL_JOB_TIMEOUT_MS);
      stored.timer.unref?.();
      installJobsByEnv.set(target.id, stored);
      installJobEnvById.set(jobId, target.id);
      pruneInstallJobs();
      const sent = sendToEnvironment(target.id, {
        type: "agent_runtime_install",
        jobId,
        driver: "antigravity",
        ...(body.force !== undefined ? { force: body.force } : {}),
        ...(body.version ? { version: body.version } : {}),
      });
      if (!sent) {
        if (stored.timer) clearTimeout(stored.timer);
        installJobEnvById.delete(jobId);
        if (installJobsByEnv.get(target.id)?.view.jobId === jobId) {
          installJobsByEnv.delete(target.id);
        }
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送安装指令。",
          409,
        );
      }
      const current = installJobsByEnv.get(target.id);
      return c.json({
        installJob: current ? { ...current.view } : { ...jobView },
      });
    });

    app.post("/environments/:id/antigravity/install/cancel", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const target = await ownEnvironment(c.var.actor.id, envId);
      const existing = installJobsByEnv.get(target.id);
      if (!existing) {
        return c.json({ installJob: null });
      }
      if (existing.view.status === "running") {
        sendToEnvironment(target.id, {
          type: "agent_runtime_install_cancel",
          jobId: existing.view.jobId,
        });
        if (existing.timer) {
          clearTimeout(existing.timer);
          existing.timer = undefined;
        }
        const nowIso = new Date().toISOString();
        existing.view.status = "cancelled";
        existing.view.message = "已取消安装";
        existing.view.error = null;
        existing.view.updatedAt = nowIso;
        existing.view.finishedAt = nowIso;
      }
      return c.json({ installJob: { ...existing.view } });
    });

    app.get("/instances", async (c) => {
      const envId = c.req.query("environmentId") || undefined;
      const instances = await listInstances(c.var.actor.id, envId);
      return c.json({ instances });
    });

    app.post("/instances", async (c) => {
      const body = instanceCreateSchema.parse(await c.req.json());
      assertServerAdminIfNeeded(c.var.actor, body.environmentId);
      await ownEnvironment(c.var.actor.id, body.environmentId);
      const created = await instancesStore.createInstance({
        ownerUserId: c.var.actor.id,
        ...body,
      });
      // 若宿主在线，创建后顺手异步探活一次更新版本与认证状态
      if (isEnvironmentOnline(body.environmentId)) {
        const probed = await probeInstance(c.var.actor.id, created.id).catch(
          () => created,
        );
        return c.json({ instance: probed }, 201);
      }
      return c.json({ instance: created }, 201);
    });

    app.get("/instances/:id", async (c) => {
      const inst = await instancesStore.getInstance(
        c.var.actor.id,
        c.req.param("id"),
      );
      if (
        !inst ||
        (inst.environmentId === SERVER_ENVIRONMENT_ID &&
          !(await serverHostAllowedFor(c.var.actor.id)))
      )
        throw new LocalAgentError("没有这个智能体实例。", 404);
      return c.json({ instance: inst });
    });

    const updateHandler = async (c: {
      var: { actor: AppVariables["actor"] };
      req: { param: (k: string) => string; json: () => Promise<unknown> };
      json: (body: unknown, status?: number) => Response;
    }) => {
      const id = c.req.param("id");
      const existing = await instancesStore.getRow(c.var.actor.id, id);
      if (!existing) throw new LocalAgentError("没有这个智能体实例。", 404);
      assertServerAdminIfNeeded(c.var.actor, existing.environment_id);
      const patch = instancePatchSchema.parse(await c.req.json());
      const rebindingEnvironment =
        patch.environmentId !== undefined &&
        patch.environmentId.trim() !== existing.environment_id;
      if (rebindingEnvironment && patch.environmentId) {
        const nextEnvId = patch.environmentId.trim();
        assertServerAdminIfNeeded(c.var.actor, nextEnvId);
        await ownEnvironment(c.var.actor.id, nextEnvId);
      }
      const updated = await instancesStore.updateInstance(
        c.var.actor.id,
        id,
        patch,
      );
      if (!updated) throw new LocalAgentError("没有这个智能体实例。", 404);
      if (rebindingEnvironment) {
        // 重绑运行环境后清空该实例旧工作区覆盖，强制按新宿主允许工作区边界重新校验。
        await sql
          .unsafe(
            "UPDATE chisabot_user_bot_core_overrides SET workspace_root = NULL, updated_at = now() WHERE owner_user_id = $1 AND core_target = $2",
            [c.var.actor.id, `instance:${id}`],
          )
          .catch(() => {});
        if (isEnvironmentOnline(updated.environmentId)) {
          const probed = await probeInstance(c.var.actor.id, updated.id).catch(
            () => updated,
          );
          return c.json({ instance: probed });
        }
      }
      return c.json({ instance: updated });
    };

    app.put("/instances/:id", (c) => updateHandler(c as never));
    app.patch("/instances/:id", (c) => updateHandler(c as never));

    app.delete("/instances/:id", async (c) => {
      const id = c.req.param("id");
      const existing = await instancesStore.getRow(c.var.actor.id, id);
      if (!existing) throw new LocalAgentError("没有这个智能体实例。", 404);
      assertServerAdminIfNeeded(c.var.actor, existing.environment_id);
      clearLoginSessionForInstance(id, true);
      await instancesStore.deleteInstance(c.var.actor.id, id);
      return c.json({ deleted: true });
    });

    app.post("/instances/:id/probe", async (c) => {
      const instance = await probeInstance(c.var.actor.id, c.req.param("id"));
      return c.json({ instance });
    });

    const requireAntigravityInstance = async (
      actor: AppVariables["actor"],
      id: string,
      requireWrite: boolean,
    ) => {
      const row = await instancesStore.getRow(actor.id, id);
      if (!row) throw new LocalAgentError("没有这个智能体实例。", 404);
      if (requireWrite) {
        assertServerAdminIfNeeded(actor, row.environment_id);
      }
      if (row.environment_id === SERVER_ENVIRONMENT_ID) {
        if (!(await serverHostAllowedFor(actor.id))) {
          throw new LocalAgentError("没有这个智能体实例。", 404);
        }
      } else if (requireWrite) {
        await ownEnvironment(actor.id, row.environment_id);
      }
      if (row.driver !== "antigravity") {
        throw new LocalAgentError("仅 Antigravity 实例支持该操作。", 400);
      }
      return row;
    };

    app.get("/instances/:id/antigravity/login", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        false,
      );
      const stored = loginSessionsByInstance.get(row.id);
      return c.json({
        session:
          stored && stored.ownerUserId === c.var.actor.id
            ? { ...stored.view }
            : null,
      });
    });

    app.post("/instances/:id/antigravity/login", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      const body = antigravityLoginStartSchema.parse(
        await readOptionalJsonBody(c.req),
      );
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发起 Antigravity 登录。",
          409,
        );
      }
      const existing = loginSessionsByInstance.get(row.id);
      const existingActive =
        existing &&
        existing.ownerUserId === c.var.actor.id &&
        (existing.view.status === "running" ||
          existing.view.status === "awaiting_auth");
      if (existingActive && !body.restart) {
        return c.json({ session: { ...existing.view } });
      }
      if (existing) {
        clearLoginSessionForInstance(row.id, true);
      }
      const spec = await instancesStore.toRuntimeSpec(row);
      const sessionId = `ag_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const nowIso = new Date().toISOString();
      const sessionView: AntigravityLoginSessionView = {
        sessionId,
        instanceId: row.id,
        environmentId: row.environment_id,
        status: "running",
        stage: "starting",
        authUrl: null,
        userCode: null,
        message: "正在启动 Antigravity 登录流程…",
        authenticated: false,
        authLabel: null,
        email: null,
        homePath: row.probe?.homePath ?? row.config?.homePath ?? null,
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
      };
      const stored: StoredLoginSession = {
        view: sessionView,
        ownerUserId: c.var.actor.id,
      };
      stored.timer = setTimeout(() => {
        if (
          stored.view.status !== "running" &&
          stored.view.status !== "awaiting_auth"
        )
          return;
        sendToEnvironment(row.environment_id, {
          type: "agent_runtime_login_cancel",
          sessionId,
        });
        const doneAt = new Date().toISOString();
        stored.view.status = "failed";
        stored.view.authUrl = null;
        stored.view.error = "登录会话已超时，请重新发起登录。";
        stored.view.updatedAt = doneAt;
        stored.view.finishedAt = doneAt;
        stored.timer = undefined;
      }, LOGIN_SESSION_TIMEOUT_MS);
      stored.timer.unref?.();
      loginSessionsByInstance.set(row.id, stored);
      loginSessionInstanceById.set(sessionId, row.id);
      pruneLoginSessions();
      const sent = sendToEnvironment(row.environment_id, {
        type: "agent_runtime_login_start",
        sessionId,
        driver: "antigravity",
        instance: spec,
        ...(body.authMethodId ? { authMethodId: body.authMethodId } : {}),
      });
      if (!sent) {
        clearLoginSessionForInstance(row.id, false);
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送登录指令。",
          409,
        );
      }
      const current = loginSessionsByInstance.get(row.id);
      return c.json({
        session: current ? { ...current.view } : { ...sessionView },
      });
    });

    app.post("/instances/:id/antigravity/login/submit", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      // 严禁将 body.code 写入任何服务端日志
      const body = antigravityLoginSubmitSchema.parse(await c.req.json());
      const stored = loginSessionsByInstance.get(row.id);
      if (
        !stored ||
        stored.ownerUserId !== c.var.actor.id ||
        (stored.view.status !== "running" &&
          stored.view.status !== "awaiting_auth")
      ) {
        throw new LocalAgentError(
          "当前没有进行中的登录会话，请重新发起登录。",
          409,
        );
      }
      if (stored.finalizing) {
        throw new LocalAgentError("登录结果正在确认中，请稍候。", 409);
      }
      if (body.sessionId && body.sessionId !== stored.view.sessionId) {
        throw new LocalAgentError(
          "登录会话已过期或不匹配，请重新发起登录。",
          409,
        );
      }
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法提交授权码。",
          409,
        );
      }
      const prevStage = stored.view.stage;
      const prevStatus = stored.view.status;
      const prevMessage = stored.view.message;
      stored.view.stage = "submitting";
      stored.view.status = "running";
      stored.view.message = "正在提交授权码并验证登录…";
      stored.view.updatedAt = new Date().toISOString();
      const sent = sendToEnvironment(row.environment_id, {
        type: "agent_runtime_login_submit",
        sessionId: stored.view.sessionId,
        code: body.code,
      });
      if (!sent) {
        stored.view.stage = prevStage;
        stored.view.status = prevStatus;
        stored.view.message = prevMessage;
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送授权码。",
          409,
        );
      }
      const current = loginSessionsByInstance.get(row.id);
      return c.json({
        session: current ? { ...current.view } : { ...stored.view },
      });
    });

    app.post("/instances/:id/antigravity/login/cancel", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      const stored = loginSessionsByInstance.get(row.id);
      if (!stored || stored.ownerUserId !== c.var.actor.id) {
        return c.json({ session: null });
      }
      if (
        stored.view.status === "running" ||
        stored.view.status === "awaiting_auth"
      ) {
        sendToEnvironment(row.environment_id, {
          type: "agent_runtime_login_cancel",
          sessionId: stored.view.sessionId,
        });
        if (stored.timer) {
          clearTimeout(stored.timer);
          stored.timer = undefined;
        }
        const nowIso = new Date().toISOString();
        stored.view.status = "cancelled";
        stored.view.authUrl = null;
        stored.view.error = null;
        stored.view.message = "已取消登录";
        stored.view.updatedAt = nowIso;
        stored.view.finishedAt = nowIso;
      }
      return c.json({ session: { ...stored.view } });
    });

    app.post("/instances/:id/antigravity/logout", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError("目标运行环境当前离线，无法退出登录。", 409);
      }
      const spec = await instancesStore.toRuntimeSpec(row);
      const { sent, result } = await requestAntigravityLogout(
        row.environment_id,
        spec,
      );
      if (!sent) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送退出登录指令。",
          409,
        );
      }
      if (!result.ok) {
        return c.json({
          ok: false,
          homePath: result.homePath ?? null,
          probe: null,
          error: result.error ?? "退出登录失败。",
        });
      }
      clearLoginSessionForInstance(row.id, true);
      const probed = await probeInstance(c.var.actor.id, row.id).catch(
        () => null,
      );
      return c.json({
        ok: true,
        homePath: result.homePath ?? probed?.probe?.homePath ?? null,
        probe: probed?.probe ?? null,
      });
    });

    async function buildBotGrantsResponse(
      actor: { id: string; role: ChisaBotRole },
      botId: string,
      savedGrant?: BotAgentGrant,
    ): Promise<{
      grant: BotAgentGrant;
      instances: AgentInstanceView[];
      targets: BotSubagentCatalogItem[];
    }> {
      const coreContext = getCoreContext();
      const [grant, allInstances] = await Promise.all([
        savedGrant
          ? Promise.resolve(savedGrant)
          : instancesStore.getBotGrant(actor.id, botId),
        instancesStore.listInstances(actor.id),
      ]);
      const visible = await visibleInstances(actor.id, allInstances);
      const includeDisabledDsh = grant.instanceIds.includes(
        BUILTIN_DSH_TARGET_ID,
      );
      let targets: BotSubagentCatalogItem[];
      if (coreContext.listSubagentTargetsForBot) {
        targets = await coreContext.listSubagentTargetsForBot(actor, botId, {
          includeDisabledDsh,
        });
      } else {
        const [dshHealth, dshSubagent, effectiveCore] = await Promise.all([
          coreContext.getDshHealthPassive
            ? coreContext.getDshHealthPassive(actor.id).catch(() => ({
                status: "unavailable" as const,
                nodeVersion: null,
                nodeSupported: false,
                runtimeEntryFound: false,
                running: false,
                checkedAt: null,
              }))
            : Promise.resolve<DshPassiveHealthView>({
                status: "unavailable",
                nodeVersion: null,
                nodeSupported: false,
                runtimeEntryFound: false,
                running: false,
                checkedAt: null,
              }),
          coreContext.getDshSubagentConfig
            ? coreContext.getDshSubagentConfig().catch(() => ({
                enabled: false,
                exposeAsTool: true,
                description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
                maxDepth: 2,
              }))
            : Promise.resolve<DshSubagentConfig>({
                enabled: false,
                exposeAsTool: true,
                description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
                maxDepth: 2,
              }),
          coreContext.getEffectiveBotCanonicalTarget
            ? coreContext
                .getEffectiveBotCanonicalTarget(actor, botId)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        targets = buildSubagentTargetsCatalog({
          dshHealth,
          dshSubagent,
          instances: visible,
          effectiveBotCanonicalTarget: effectiveCore,
          includeDisabledDsh,
        });
      }
      return {
        grant,
        instances: visible.map((inst) => ({
          ...inst,
          probe: sanitizePublicAgentProbe(inst.probe, inst.driver),
        })),
        targets,
      };
    }

    app.get("/bots/:botId/grants", async (c) => {
      const botId = c.req.param("botId");
      return c.json(await buildBotGrantsResponse(c.var.actor, botId));
    });

    app.put("/bots/:botId/grants", async (c) => {
      const botId = c.req.param("botId");
      const patch = botGrantPatchSchema.parse(await c.req.json());
      if (
        deps.botAccessible &&
        !(await deps.botAccessible(c.var.actor.id, botId))
      )
        throw new LocalAgentError("没有这个机器人。", 404);
      if (patch.instanceIds?.length) {
        const serverIds = new Set(
          (
            await instancesStore.listRows(c.var.actor.id, SERVER_ENVIRONMENT_ID)
          ).map((r) => r.id),
        );
        if (patch.instanceIds.some((id) => serverIds.has(id)))
          await assertServerAccessIfNeeded(c.var.actor, SERVER_ENVIRONMENT_ID);
      }
      const grant = await instancesStore.saveBotGrant(
        c.var.actor.id,
        botId,
        patch,
      );
      return c.json(await buildBotGrantsResponse(c.var.actor, botId, grant));
    });

    app.get("/devices/:id", async (c) => {
      const device = await ownDevice(c.var.actor.id, c.req.param("id"));
      const settings = await settingsFor(device.id);
      return c.json({
        settings,
        effectiveRoots: effectiveRoots(settings, device.allowedRoots),
        online: isEnvironmentOnline(device.id),
        tasks: await forDevice(c.var.actor.id, device.id),
      });
    });
    app.put("/devices/:id", async (c) => {
      const devId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, devId);
      const patch = settingsPatchSchema.parse(await c.req.json());
      const settings = await saveSettings(c.var.actor.id, devId, patch);
      return c.json({ settings });
    });
    app.post("/devices/:id/detect", async (c) => {
      const device = await ownDevice(c.var.actor.id, c.req.param("id"));
      return c.json({
        sent: sendToEnvironment(device.id, { type: "agent_detect" }),
      });
    });
    app.get("/threads/:threadId/tasks", async (c) =>
      c.json({
        tasks: await forThread(c.var.actor.id, c.req.param("threadId")),
      }),
    );
    app.get("/tasks/:id", async (c) => {
      const waitMs = Number(c.req.query("waitMs") ?? 0) || 0;
      const task =
        waitMs > 0
          ? await waitForStatusChange(
              c.var.actor.id,
              c.req.param("id"),
              waitMs,
              true,
            )
          : view(await owned(c.var.actor.id, c.req.param("id")), true);
      return c.json({ task });
    });
    app.post("/tasks/:id/continue", async (c) => {
      const body = z
        .object({
          prompt: z.string().min(1).max(20_000).optional(),
          answers: z
            .record(z.string(), z.union([z.array(z.string()), z.string()]))
            .optional(),
          mode: z.enum(["wait", "async"]).optional(),
          waitTimeoutMs: z.number().int().min(1000).max(180_000).optional(),
        })
        .strict()
        .parse(await c.req.json());
      const outcome = await continueTask({
        ownerUserId: c.var.actor.id,
        taskId: c.req.param("id"),
        prompt: body.prompt,
        answers: body.answers,
        mode: body.mode ?? "async",
        waitTimeoutMs: body.waitTimeoutMs,
        callerParentRunId: null,
        callerParentTaskId: null,
      });
      return c.json(outcome);
    });
    app.post("/tasks/:id/answer", async (c) => {
      const body = z
        .object({
          answers: z.record(
            z.string(),
            z.union([z.array(z.string()), z.string()]),
          ),
          requestId: z.string().min(1).max(200),
          attempt: z.number().int().min(1).max(1000),
        })
        .strict()
        .parse(await c.req.json());
      const task = await answerPendingInput(
        c.var.actor.id,
        c.req.param("id"),
        body.answers,
        {
          requestId: body.requestId,
          attempt: body.attempt,
        },
      );
      return c.json({ task });
    });
    app.post("/tasks/:id/stop", async (c) =>
      c.json({ task: await stop(c.var.actor.id, c.req.param("id")) }),
    );
    app.post("/tasks/:id/apply", async (c) =>
      c.json({
        task: await applyChanges(c.var.actor.id, c.req.param("id"), false),
      }),
    );
    app.post("/tasks/:id/discard", async (c) =>
      c.json({
        task: await applyChanges(c.var.actor.id, c.req.param("id"), true),
      }),
    );
    return app;
  }

  return { routes };
}
