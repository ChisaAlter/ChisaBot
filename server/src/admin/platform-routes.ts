import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  filterActiveCatalogModels,
  type MagpieOverview,
} from "../../../shared/model-selection";
import type { AgentCoreEngineService } from "../agents/core-engine-service";
import {
  type AgentModelService,
  ModelSelectionError,
} from "../agents/model-selection";
import {
  AuditQueryError,
  type AuditReader,
  type AuditStore,
  auditQueryFromUrl,
  recordAuditEvent,
} from "../audit";
import {
  auditExportContentType,
  auditExportFilename,
  parseAuditExportFormat,
  streamAuditExport,
} from "../audit-export";
import {
  type AppVariables,
  type AuthService,
  requireAdmin,
} from "../auth/guards";
import { takePendingAuthLink } from "../auth/local-auth-mailer";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import { localizeMessageForRequest } from "../i18n";
import { MAGPIE_MOUNT, type MagpieService } from "../magpie";
import { ModelCatalogError, type ModelCatalogService } from "../model-catalog";
import {
  type ModelSettingsService,
  ModelSettingsValidationError,
} from "../model-settings";
import { exportAccountData } from "../people/account-data";
import {
  handleGetBotCore,
  handlePutBotCore,
  noStoreAgentCoreHeader,
} from "../settings/agent-core-routes";
import type { PackageStatusReader } from "../tenant-package";

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || /\s/u.test(value[i] ?? "")) {
      return true;
    }
  }
  return false;
}

export function createPlatformAdminRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  jsonWriteBodyLimit: MiddlewareHandler;
  auditReader?: AuditReader;
  auditStore?: AuditStore;
  database?: Database;
  modelCatalog?: ModelCatalogService;
  magpie?: MagpieService;
  modelSettings?: ModelSettingsService;
  agentModels?: AgentModelService;
  agentCoreService?: AgentCoreEngineService;
  packageStatusReader?: PackageStatusReader;
  modelCatalogRefreshMinutes?: number;
  auth?: AuthService;
  config?: DeploymentConfig;
}) {
  const {
    requireUser,
    jsonWriteBodyLimit,
    auditReader,
    auditStore,
    database,
    modelCatalog,
    magpie,
    modelSettings,
    agentModels,
    agentCoreService,
    packageStatusReader,
    modelCatalogRefreshMinutes,
    auth,
    config,
  } = options;
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/api/admin/status", requireUser, (context) => {
    const denied = requireAdmin(context);
    return denied ?? context.json({ status: "ok" });
  });

  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
  const localAuthAdmin = () => {
    const local = config?.auth?.localAuth;
    if (!local || !auth) return null;
    return { local, appUrl: config?.appUrl ?? config?.auth?.baseUrl ?? "" };
  };

  routes.post(
    "/api/admin/auth/password-reset-link",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;
      const local = localAuthAdmin();
      if (!local || !auth?.api.requestPasswordReset) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "本地账号未启用。") }, 404);
      }
      const body = (await context.req.json().catch(() => undefined)) as
        | { email?: unknown }
        | undefined;
      const email =
        typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL_PATTERN.test(email) || email.length > 320) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "请填写有效的邮箱地址。") }, 400);
      }
      await auth.api.requestPasswordReset({
        body: { email, redirectTo: `${local.appUrl}/reset-password` },
      });
      const url = local.local.smtp
        ? null
        : takePendingAuthLink("reset", email);
      return context.json({
        ok: true,
        sent: Boolean(local.local.smtp),
        ...(url ? { url } : {}),
      });
    },
  );

  routes.post(
    "/api/admin/auth/verification-link",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;
      const local = localAuthAdmin();
      if (!local || !auth?.api.sendVerificationEmail) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "本地账号未启用。") }, 404);
      }
      const body = (await context.req.json().catch(() => undefined)) as
        | { email?: unknown }
        | undefined;
      const email =
        typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL_PATTERN.test(email) || email.length > 320) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "请填写有效的邮箱地址。") }, 400);
      }
      await auth.api.sendVerificationEmail({
        body: { email, callbackURL: `${local.appUrl}/` },
      });
      const url = local.local.smtp
        ? null
        : takePendingAuthLink("verify", email);
      return context.json({
        ok: true,
        sent: Boolean(local.local.smtp),
        ...(url ? { url } : {}),
      });
    },
  );

  routes.get("/api/admin/audit-events", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!auditReader) {
      return context.json({ error: "Audit logging is not configured." }, 503);
    }

    try {
      return context.json(
        await auditReader.list(auditQueryFromUrl(new URL(context.req.url))),
      );
    } catch (error) {
      if (error instanceof AuditQueryError) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  routes.get("/api/admin/audit-events/export", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!auditReader) {
      return context.json({ error: "Audit logging is not configured." }, 503);
    }
    const url = new URL(context.req.url);
    let format: ReturnType<typeof parseAuditExportFormat>;
    let query: ReturnType<typeof auditQueryFromUrl>;
    try {
      format = parseAuditExportFormat(url.searchParams.get("format"));
      query = auditQueryFromUrl(url);
    } catch (error) {
      if (error instanceof AuditQueryError) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    }
    if (auditStore) {
      await recordAuditEvent(auditStore, {
        eventType: "audit.exported",
        targetType: "audit",
        targetId: "audit_events",
        actorUserId: context.var.actor.id,
        payload: {
          format,
          filters: {
            eventType: query.eventType ?? null,
            actorUserId: query.actorUserId ?? null,
            initiatorKind: query.initiatorKind ?? null,
            targetType: query.targetType ?? null,
            targetId: query.targetId ?? null,
            from: query.from ?? null,
            to: query.to ?? null,
          },
        },
      });
    }
    context.header("Cache-Control", "no-store");
    context.header("Content-Type", auditExportContentType(format));
    context.header(
      "Content-Disposition",
      `attachment; filename="${auditExportFilename(format)}"`,
    );
    context.header("X-Content-Type-Options", "nosniff");
    return context.body(
      streamAuditExport({
        reader: auditReader,
        query: { ...query, cursor: undefined, limit: 500 },
        format,
      }),
    );
  });

  routes.get(
    "/api/admin/users/:userId/export",
    requireUser,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;
      context.header("Cache-Control", "no-store");
      if (!database) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "账号数据导出暂不可用。") }, 503);
      }
      const userId = context.req.param("userId").trim();
      if (!userId || userId.length > 128) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "用户 ID 无效。") }, 400);
      }
      const exported = await exportAccountData(database, userId);
      if (!exported) return context.json({ error: localizeMessageForRequest(context.req.raw, "账号不存在。") }, 404);
      if (auditStore) {
        await recordAuditEvent(auditStore, {
          eventType: "account.data_exported",
          targetType: "user",
          targetId: userId,
          actorUserId: context.var.actor.id,
          payload: {
            tables: Object.keys(exported.data).length,
            byAdmin: true,
          },
        });
      }
      const date = exported.exportedAt.slice(0, 10);
      context.header(
        "Content-Disposition",
        `attachment; filename="chisabot-export-${userId}-${date}.json"`,
      );
      return context.json(exported);
    },
  );

  routes.get("/api/models", requireUser, async (context) => {
    context.header("Cache-Control", "no-store");
    if (!modelCatalog)
      return context.json({ error: localizeMessageForRequest(context.req.raw, "模型列表暂时不可用。") }, 503);
    try {
      const refresh = context.req.query("refresh") === "1";
      const catalog = await modelCatalog.list({ refresh });
      if (
        !catalog.providers &&
        magpie?.managementAvailable &&
        catalog.source === "magpie"
      ) {
        const status = await magpie.status({ refresh }).catch(() => null);
        if (status?.reachable)
          catalog.providers = status.providers.map(
            ({ id, name, ready, enabled }) => ({
              id,
              name,
              ready,
              enabled,
            }),
          );
      }
      catalog.models = filterActiveCatalogModels(catalog);
      return context.json(catalog);
    } catch (error) {
      return context.json(
        {
          error: localizeMessageForRequest(
            context.req.raw,
            error instanceof ModelCatalogError
              ? error.message
              : "模型列表暂时无法获取，请重试。",
          ),
        },
        503,
      );
    }
  });

  routes.get("/api/admin/magpie", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    const refresh = context.req.query("refresh") === "1";
    const status = magpie
      ? await magpie.status({ refresh })
      : {
          configured: false,
          managementAvailable: false,
          reachable: false,
          providers: [],
          checkedAt: Date.now(),
          error: localizeMessageForRequest(context.req.raw, "未配置 Magpie。"),
        };
    let connection: MagpieOverview["connection"] = null;
    try {
      const current = modelSettings ? await modelSettings.get() : null;
      if (current) {
        let host = "";
        try {
          host = new URL(current.baseUrl).host;
        } catch {
          host = "";
        }
        const sync = modelCatalog?.sync();
        connection = {
          viaMagpie:
            /^(magpie|127\.0\.0\.1:3425|localhost:3425)(:\d+)?$/u.test(host) ||
            sync?.source === "magpie",
          protocol: current.provider,
          baseUrl: current.baseUrl,
          defaultModel: current.model,
          source: current.source,
        };
      }
    } catch {
      connection = null;
    }
    const overview: MagpieOverview = {
      configured: status.configured,
      managementAvailable: status.managementAvailable,
      managementPath: `${MAGPIE_MOUNT}/`,
      reachable: status.reachable,
      ...(status.version ? { version: status.version } : {}),
      ...(status.gatewayOn !== undefined
        ? { gatewayOn: status.gatewayOn }
        : {}),
      checkedAt: status.checkedAt,
      ...(status.error ? { error: status.error } : {}),
      providers: status.providers,
      connection,
      catalog: {
        ...(modelCatalog?.sync() ?? {}),
        autoRefreshMinutes: modelCatalogRefreshMinutes ?? 0,
      },
    };
    return context.json(overview);
  });

  routes.all(MAGPIE_MOUNT, requireUser, (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    return context.redirect(`${MAGPIE_MOUNT}/`, 302);
  });

  routes.all(`${MAGPIE_MOUNT}/*`, requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!magpie?.managementAvailable)
      return context.text(
        localizeMessageForRequest(context.req.raw, "Magpie 管理未在此部署配置。"),
        503,
      );
    return magpie.proxy(
      context.req.raw,
      context.req.path.slice(MAGPIE_MOUNT.length) || "/",
    );
  });

  routes.put(
    "/api/agents/:agentId/model",
    requireUser,
    bodyLimit({
      maxSize: 2048,
      onError: (context) => context.json({ error: localizeMessageForRequest(context.req.raw, "模型设置请求过大。") }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (!agentModels)
        return context.json({ error: localizeMessageForRequest(context.req.raw, "机器人模型设置暂时不可用。") }, 503);
      const body: unknown = await context.req.json().catch(() => null);
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !("model" in body) ||
        (body.model !== null &&
          (typeof body.model !== "string" ||
            !body.model ||
            body.model.length > 200 ||
            hasWhitespaceOrControlChar(body.model)))
      )
        return context.json({ error: localizeMessageForRequest(context.req.raw, "请选择有效的模型。") }, 400);
      try {
        return context.json(
          await agentModels.set(
            context.var.actor,
            context.req.param("agentId"),
            body.model as string | null,
          ),
        );
      } catch (error) {
        if (error instanceof ModelSelectionError)
          return context.json(
            { error: localizeMessageForRequest(context.req.raw, error.message) },
            error.status,
          );
        if (error instanceof ModelCatalogError)
          return context.json(
            { error: localizeMessageForRequest(context.req.raw, error.message) },
            503,
          );
        return context.json(
          {
            error: localizeMessageForRequest(
              context.req.raw,
              "机器人模型暂时无法保存，请重试。",
            ),
          },
          503,
        );
      }
    },
  );

  routes.get("/api/agents/:agentId/model", requireUser, async (context) => {
    context.header("Cache-Control", "no-store");
    if (!agentModels)
      return context.json({ error: localizeMessageForRequest(context.req.raw, "机器人模型设置暂时不可用。") }, 503);
    try {
      return context.json(
        await agentModels.get(context.var.actor, context.req.param("agentId")),
      );
    } catch (error) {
      if (error instanceof ModelSelectionError)
        return context.json(
          { error: localizeMessageForRequest(context.req.raw, error.message) },
          error.status,
        );
      return context.json({ error: localizeMessageForRequest(context.req.raw, "机器人模型暂时无法读取，请重试。") }, 503);
    }
  });

  routes.put(
    "/api/agents/:agentId/core",
    noStoreAgentCoreHeader,
    requireUser,
    bodyLimit({
      maxSize: 4096,
      onError: (context) =>
        context.json({ error: localizeMessageForRequest(context.req.raw, "机器人核心引擎请求过大。") }, 413),
    }),
    async (context) => handlePutBotCore(context, agentCoreService),
  );

  routes.get(
    "/api/agents/:agentId/core",
    noStoreAgentCoreHeader,
    requireUser,
    async (context) => handleGetBotCore(context, agentCoreService),
  );

  for (const [method, path, action] of [
    ["GET", "/api/admin/model-settings", "get"],
    ["PUT", "/api/admin/model-settings", "save"],
    ["POST", "/api/admin/model-settings/test", "test"],
    ["POST", "/api/admin/model-settings/discover", "discover"],
  ] as const) {
    routes.on(
      method,
      path,
      requireUser,
      jsonWriteBodyLimit,
      async (context) => {
        const denied = requireAdmin(context);
        if (denied) return denied;
        context.header("Cache-Control", "no-store");
        if (!modelSettings)
          return context.json({ error: localizeMessageForRequest(context.req.raw, "模型设置暂时不可用。") }, 503);
        try {
          if (action === "get")
            return context.json({ config: await modelSettings.get() });
          const body = await context.req.json().catch(() => null);
          if (action === "test")
            return context.json(await modelSettings.test(body));
          if (action === "discover")
            return context.json(await modelSettings.discover(body));
          const config = await modelSettings.save(body, context.var.actor.id);
          modelCatalog?.invalidate();
          return context.json({ config });
        } catch (error) {
          if (error instanceof ModelSettingsValidationError)
            return context.json(
              {
                error: localizeMessageForRequest(
                  context.req.raw,
                  error.message,
                ),
              },
              400,
            );
          return context.json(
            {
              error: localizeMessageForRequest(
                context.req.raw,
                "模型配置暂时无法读取或保存，请重试。",
              ),
            },
            503,
          );
        }
      },
    );
  }

  routes.get("/api/admin/package", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!packageStatusReader) {
      return context.json({ error: "Tenant package is not configured." }, 503);
    }
    return context.json({ package: await packageStatusReader.active() });
  });

  return routes;
}
