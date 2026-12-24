import type { Context, Hono as HonoApp, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  type CreateExternalApiTokenRequest,
  EXTERNAL_API_BASE_PATH,
  EXTERNAL_API_MAX_TOKEN_NAME_LENGTH,
  EXTERNAL_API_MAX_TOKEN_TTL_DAYS,
  EXTERNAL_API_MCP_PATH,
  EXTERNAL_API_VERSION,
  type ExternalApiExportResponse,
  type ExternalApiMeResponse,
  type ExternalApiTokenListResponse,
  parseExternalApiScopes,
} from "../../../shared/external-api";
import { isPlainRecord } from "../../../shared/record-guards";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AuditStore } from "../audit";
import type { AppVariables, RoleRepository } from "../auth/guards";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import type { LocalConversationBackend } from "../local-conversations";
import type { PrincipalRateLimiter } from "../security/http-hardening";
import {
  createExternalApiAuth,
  type ExternalApiEnv,
  recordExternalApiAudit,
} from "./auth";
import {
  conversationEventsResponse,
  createConversationForActor,
  ExternalApiError,
  getConversationForActor,
  listBotsForActor,
  listConversationsForActor,
  sendMessageForActor,
} from "./conversation-ops";
import {
  type ApiTokenStore,
  createApiTokenStore,
  toApiTokenView,
} from "./token-store";

export type ExternalApiRouteDeps = {
  config: DeploymentConfig;
  database: Database | undefined;
  tokenStore?: ApiTokenStore;
  auditStore?: AuditStore;
  roleRepository?: RoleRepository;
  conversationHandler?: HonoApp;
  localBackend?: LocalConversationBackend;
  agentProfileStore?: AgentProfileStore;
  now?: () => number;
  limiter?: PrincipalRateLimiter | null;
};

function parseLimit(raw: string | undefined, fallback: number, max: number) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function safeFilenamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "conversation";
}

function handleExternalApiError(
  context: Context<ExternalApiEnv>,
  error: unknown,
) {
  if (error instanceof ExternalApiError) {
    return context.json(
      { error: error.message, code: error.code },
      error.status as 400,
    );
  }
  throw error;
}

export function createExternalApiRoutes(deps: ExternalApiRouteDeps) {
  const routes = new Hono<ExternalApiEnv>();
  const tokenStore =
    deps.tokenStore ??
    (deps.database ? createApiTokenStore(deps.database) : undefined);
  const auth = createExternalApiAuth({
    config: deps.config,
    database: deps.database,
    tokenStore,
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.roleRepository ? { roleRepository: deps.roleRepository } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.limiter !== undefined ? { limiter: deps.limiter } : {}),
  });
  const now = deps.now ?? Date.now;
  const ops = {
    ...(deps.localBackend ? { localBackend: deps.localBackend } : {}),
    ...(deps.conversationHandler
      ? { conversationHandler: deps.conversationHandler }
      : {}),
    ...(deps.agentProfileStore
      ? { agentProfileStore: deps.agentProfileStore }
      : {}),
    now,
  };

  routes.use("*", auth.middleware);
  routes.use(
    "*",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (context) =>
        context.json(
          { error: "Request body too large.", code: "body_too_large" },
          413,
        ),
    }),
  );

  routes.get("/me", (context) => {
    const { token, actor } = context.var.externalApi;
    const payload: ExternalApiMeResponse = {
      apiVersion: EXTERNAL_API_VERSION,
      user: {
        id: actor.id,
        email: actor.email,
        name: actor.name ?? null,
        role: actor.role,
      },
      token: toApiTokenView(token, now()),
      endpoints: {
        rest: EXTERNAL_API_BASE_PATH,
        mcp: EXTERNAL_API_MCP_PATH,
      },
    };
    context.header("Cache-Control", "no-store");
    return context.json(payload);
  });

  routes.get("/bots", auth.requireScope("bots:read"), async (context) => {
    const { actor } = context.var.externalApi;
    return context.json({
      bots: await listBotsForActor(deps.agentProfileStore, actor),
    });
  });

  routes.get(
    "/conversations",
    auth.requireScope("conversations:read"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const params = new URL(context.req.url).searchParams;
        return context.json(
          await listConversationsForActor(ops, actor, {
            limit: params.get("limit"),
            cursor: params.get("cursor"),
            agentId: params.get("agentId"),
            includeArchived: params.get("includeArchived") === "true",
          }),
        );
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.post(
    "/conversations",
    auth.requireScope("conversations:write"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const body = await context.req.json().catch(() => null);
        const conversation = await createConversationForActor(ops, actor, body);
        return context.json({ conversation }, 201);
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.get(
    "/conversations/:threadId",
    auth.requireScope("conversations:read"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const limit = parseLimit(
          new URL(context.req.url).searchParams.get("limit") ?? undefined,
          200,
          500,
        );
        return context.json(
          await getConversationForActor(
            ops,
            actor,
            context.req.param("threadId"),
            limit,
          ),
        );
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.get(
    "/conversations/:threadId/export",
    auth.requireScope("conversations:read"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const threadId = context.req.param("threadId");
        const { conversation, messages } = await getConversationForActor(
          ops,
          actor,
          threadId,
        );
        const payload: ExternalApiExportResponse = {
          format: "chisabot-conversation-export",
          version: 1,
          exportedAt: new Date(now()).toISOString(),
          conversation,
          messages,
        };
        return context.json(payload, 200, {
          "cache-control": "no-store",
          "content-disposition": `attachment; filename="chisabot-conversation-${safeFilenamePart(threadId)}.json"`,
        });
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.post(
    "/conversations/:threadId/messages",
    auth.requireScope("conversations:write"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const body = await context.req.json().catch(() => null);
        const receipt = await sendMessageForActor(
          ops,
          actor,
          context.req.param("threadId"),
          body,
        );
        return context.json(receipt, 202);
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.get(
    "/conversations/:threadId/events",
    auth.requireScope("events:read"),
    async (context) => {
      const { actor } = context.var.externalApi;
      try {
        const url = new URL(context.req.url);
        const commandId =
          url.searchParams.get("commandId")?.trim() || undefined;
        const lastEventId =
          context.req.header("last-event-id")?.trim() ||
          url.searchParams.get("lastEventId")?.trim() ||
          undefined;
        return await conversationEventsResponse(
          ops,
          actor,
          context.req.param("threadId"),
          {
            ...(commandId ? { commandId } : {}),
            ...(lastEventId ? { lastEventId } : {}),
          },
        );
      } catch (error) {
        return handleExternalApiError(context, error);
      }
    },
  );

  routes.notFound((context) =>
    context.json({ error: "Endpoint not found.", code: "not_found" }, 404),
  );

  return routes;
}

export function createApiTokenRoutes(deps: {
  config: DeploymentConfig;
  database: Database | undefined;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  auditStore?: AuditStore;
  now?: () => number;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const now = deps.now ?? Date.now;
  const tokenStore = deps.database
    ? createApiTokenStore(deps.database)
    : undefined;

  routes.use("*", deps.requireUser);

  routes.get("/", async (context) => {
    if (!tokenStore) {
      return context.json(
        {
          error: "API token storage is unavailable.",
          code: "storage_unavailable",
        },
        503,
      );
    }
    const actor = context.var.actor;
    const records = await tokenStore.listForUser(actor.id);
    const payload: ExternalApiTokenListResponse = {
      enabled: deps.config.externalApi.enabled,
      tokens: records.map((record) => toApiTokenView(record, now())),
    };
    context.header("Cache-Control", "no-store");
    return context.json(payload);
  });

  routes.post("/", async (context) => {
    if (!tokenStore) {
      return context.json(
        {
          error: "API token storage is unavailable.",
          code: "storage_unavailable",
        },
        503,
      );
    }
    const actor = context.var.actor;
    const body = await context.req.json().catch(() => null);
    if (!isPlainRecord(body)) {
      return context.json(
        { error: "A JSON body is required.", code: "invalid_body" },
        400,
      );
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > EXTERNAL_API_MAX_TOKEN_NAME_LENGTH) {
      return context.json(
        {
          error: `name must be 1-${EXTERNAL_API_MAX_TOKEN_NAME_LENGTH} characters.`,
          code: "invalid_name",
        },
        400,
      );
    }
    const scopes = parseExternalApiScopes(body.scopes);
    if (!scopes) {
      return context.json(
        {
          error: "scopes must be a non-empty list of supported scopes.",
          code: "invalid_scopes",
        },
        400,
      );
    }
    let expiresInDays: number | null = null;
    if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      if (
        typeof body.expiresInDays !== "number" ||
        !Number.isInteger(body.expiresInDays) ||
        body.expiresInDays < 1 ||
        body.expiresInDays > EXTERNAL_API_MAX_TOKEN_TTL_DAYS
      ) {
        return context.json(
          {
            error: `expiresInDays must be an integer between 1 and ${EXTERNAL_API_MAX_TOKEN_TTL_DAYS}.`,
            code: "invalid_expiry",
          },
          400,
        );
      }
      expiresInDays = body.expiresInDays;
    }
    const request: CreateExternalApiTokenRequest = {
      name,
      scopes,
      expiresInDays,
    };
    const expiresAt =
      request.expiresInDays === null || request.expiresInDays === undefined
        ? null
        : new Date(now() + request.expiresInDays * 86_400_000);
    const { record, secret } = await tokenStore.create({
      userId: actor.id,
      name,
      scopes,
      expiresAt,
    });
    await recordExternalApiAudit(deps.auditStore, {
      eventType: "api_token.created",
      targetType: "api_token",
      targetId: record.id,
      actorUserId: actor.id,
      payload: {
        tokenId: record.id,
        name: record.name,
        prefix: record.token_prefix,
        scopes: record.scopes,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    });
    context.header("Cache-Control", "no-store");
    return context.json({ token: toApiTokenView(record, now()), secret }, 201);
  });

  const revokeHandler = async (
    context: Context<{ Variables: AppVariables }>,
  ) => {
    if (!tokenStore) {
      return context.json(
        {
          error: "API token storage is unavailable.",
          code: "storage_unavailable",
        },
        503,
      );
    }
    const actor = context.var.actor;
    const id = context.req.param("id") ?? "";
    const record = await tokenStore.revoke(actor.id, id);
    if (!record) {
      return context.json(
        { error: "API token not found.", code: "token_not_found" },
        404,
      );
    }
    await recordExternalApiAudit(deps.auditStore, {
      eventType: "api_token.revoked",
      targetType: "api_token",
      targetId: record.id,
      actorUserId: actor.id,
      payload: {
        tokenId: record.id,
        name: record.name,
        prefix: record.token_prefix,
      },
    });
    return context.json({ revoked: true, id: record.id });
  };

  routes.delete("/:id", revokeHandler);
  routes.post("/:id/revoke", revokeHandler);

  return routes;
}
