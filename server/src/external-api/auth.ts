import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import {
  type ExternalApiScope,
  hasExternalApiScope,
} from "../../../shared/external-api";
import type { AuditEventInput, AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import { DEV_ACTOR } from "../auth/dev-actor";
import type { AuthenticatedActor, RoleRepository } from "../auth/guards";
import { permissionsForRole } from "../auth/permissions";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import { users } from "../db/schema";
import { logger } from "../lib/logger";
import {
  createPrincipalRateLimiter,
  type PrincipalRateLimiter,
} from "../security/http-hardening";
import {
  type ApiTokenRecord,
  type ApiTokenStore,
  apiTokenPrefixOf,
  apiTokenStatus,
  hashApiToken,
  isApiTokenFormat,
} from "./token-store";

export type ExternalApiContext = {
  token: ApiTokenRecord;
  actor: AuthenticatedActor;
};

export type ExternalApiEnv = {
  Variables: {
    externalApi: ExternalApiContext;
  };
};

export type ExternalApiAuthDeps = {
  config: DeploymentConfig;
  database: Database | undefined;
  tokenStore: ApiTokenStore | undefined;
  auditStore?: AuditStore;
  roleRepository?: RoleRepository;
  now?: () => number;
  limiter?: PrincipalRateLimiter | null;
};

type AuthFailure = {
  ok: false;
  status: 401 | 403;
  code: string;
  message: string;
  tokenPrefix?: string;
};

type AuthSuccess = {
  ok: true;
  token: ApiTokenRecord;
  actor: AuthenticatedActor;
};

export async function recordExternalApiAudit(
  auditStore: AuditStore | undefined,
  event: AuditEventInput,
): Promise<void> {
  if (!auditStore) return;
  try {
    await recordAuditEvent(auditStore, event);
  } catch (error) {
    logger.warn({
      type: "external-api-audit-failed",
      eventType: event.eventType,
      error: String(error),
    });
  }
}

async function resolveTokenActor(
  deps: ExternalApiAuthDeps,
  userId: string,
): Promise<AuthenticatedActor | null> {
  if (!deps.database) return null;
  const rows = await deps.database
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      image: users.image,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const user = rows[0];
  if (!user) return null;

  const roles: readonly string[] = deps.roleRepository
    ? await deps.roleRepository.rolesForUser(user.id)
    : deps.config.singleUser && user.id === DEV_ACTOR.id
      ? (["admin"] as const)
      : [];
  const role = roles.includes("admin")
    ? "admin"
    : roles.includes("user")
      ? "user"
      : undefined;
  if (!role) return null;

  let membership = await deps.roleRepository?.membershipForUser?.(user.id);
  if (!membership && deps.roleRepository?.ensureMembership) {
    membership = await deps.roleRepository.ensureMembership(user.id, role);
  }
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    image: user.image,
    role,
    ...(membership
      ? {
          organizationId: membership.organizationId,
          orgRole: membership.role,
          permissions: permissionsForRole(membership.role),
        }
      : {}),
  };
}

export function createExternalApiAuth(deps: ExternalApiAuthDeps) {
  const now = deps.now ?? Date.now;
  const limit = deps.config.externalApi.rateLimitPerMinute;
  const limiter =
    deps.limiter !== undefined
      ? deps.limiter
      : limit > 0
        ? createPrincipalRateLimiter({ limit, windowMs: 60_000, now })
        : null;

  async function authenticate(
    request: Request,
  ): Promise<AuthSuccess | AuthFailure> {
    const header = request.headers.get("authorization");
    if (!header) {
      return {
        ok: false,
        status: 401,
        code: "missing_token",
        message: "Authentication required: send Authorization: Bearer <token>.",
      };
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const secret = match?.[1]?.trim() ?? "";
    if (!secret) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Invalid Authorization header.",
      };
    }
    const tokenPrefix = apiTokenPrefixOf(secret) ?? undefined;
    if (!isApiTokenFormat(secret)) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Invalid API token.",
        ...(tokenPrefix ? { tokenPrefix } : {}),
      };
    }
    if (!deps.tokenStore) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Invalid API token.",
        ...(tokenPrefix ? { tokenPrefix } : {}),
      };
    }
    const record = await deps.tokenStore.findByHash(hashApiToken(secret));
    if (!record) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Invalid API token.",
        ...(tokenPrefix ? { tokenPrefix } : {}),
      };
    }
    const status = apiTokenStatus(record, now());
    if (status === "revoked") {
      return {
        ok: false,
        status: 401,
        code: "revoked_token",
        message: "This API token has been revoked.",
        tokenPrefix: record.token_prefix,
      };
    }
    if (status === "expired") {
      return {
        ok: false,
        status: 401,
        code: "expired_token",
        message: "This API token has expired.",
        tokenPrefix: record.token_prefix,
      };
    }
    const actor = await resolveTokenActor(deps, record.user_id);
    if (!actor) {
      return {
        ok: false,
        status: 401,
        code: "token_owner_unavailable",
        message: "The account that owns this token is unavailable.",
        tokenPrefix: record.token_prefix,
      };
    }
    await deps.tokenStore
      .touchLastUsed(record.id, new Date(now()))
      .catch((error) => {
        logger.warn({
          type: "external-api-touch-failed",
          tokenId: record.id,
          error: String(error),
        });
      });
    return { ok: true, token: record, actor };
  }

  const middleware: MiddlewareHandler<ExternalApiEnv> = async (
    context,
    next,
  ) => {
    if (!deps.config.externalApi.enabled) {
      return context.json(
        {
          error:
            "External API is disabled. Set CHISABOT_EXTERNAL_API=1 to enable it.",
          code: "external_api_disabled",
        },
        404,
      );
    }
    if (!deps.database || !deps.tokenStore) {
      return context.json(
        {
          error: "External API storage is unavailable.",
          code: "external_api_unavailable",
        },
        503,
      );
    }
    const started = performance.now();
    const auth = await authenticate(context.req.raw);
    if (!auth.ok) {
      await recordExternalApiAudit(deps.auditStore, {
        eventType: "external_api.auth_failed",
        targetType: "external_api",
        payload: {
          reason: auth.code,
          method: context.req.method,
          path: context.req.path,
          ...(auth.tokenPrefix ? { tokenPrefix: auth.tokenPrefix } : {}),
        },
      });
      context.header("WWW-Authenticate", 'Bearer realm="chisabot"');
      return context.json(
        { error: auth.message, code: auth.code },
        auth.status,
      );
    }

    if (limiter) {
      const result = limiter.check(auth.token.id);
      context.header("X-RateLimit-Limit", String(limit));
      context.header("X-RateLimit-Remaining", String(result.remaining));
      if (!result.allowed) {
        const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
        context.header("Retry-After", String(retryAfter));
        await recordExternalApiAudit(deps.auditStore, {
          eventType: "external_api.rate_limited",
          targetType: "api_token",
          targetId: auth.token.id,
          actorUserId: auth.actor.id,
          payload: {
            tokenId: auth.token.id,
            tokenPrefix: auth.token.token_prefix,
            method: context.req.method,
            path: context.req.path,
            retryAfterSeconds: retryAfter,
          },
        });
        return context.json(
          { error: "Rate limit exceeded. Retry later.", code: "rate_limited" },
          429,
        );
      }
    }

    context.set("externalApi", { token: auth.token, actor: auth.actor });
    let status = 500;
    try {
      await next();
      status = context.res?.status ?? 200;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      await recordExternalApiAudit(deps.auditStore, {
        eventType: "external_api.request",
        targetType: "api_token",
        targetId: auth.token.id,
        actorUserId: auth.actor.id,
        payload: {
          tokenId: auth.token.id,
          tokenPrefix: auth.token.token_prefix,
          userId: auth.actor.id,
          method: context.req.method,
          path: context.req.path,
          status,
          durationMs,
          surface: context.req.path.startsWith("/api/mcp") ? "mcp" : "rest",
        },
      });
    }
  };

  const requireScope = (
    scope: ExternalApiScope,
  ): MiddlewareHandler<ExternalApiEnv> => {
    return async (context, next) => {
      const { token } = context.var.externalApi;
      if (!hasExternalApiScope(token.scopes, scope)) {
        return context.json(
          {
            error: `This API token lacks the required scope: ${scope}.`,
            code: "insufficient_scope",
            requiredScope: scope,
          },
          403,
        );
      }
      await next();
    };
  };

  return { middleware, requireScope, authenticate, limiter };
}
