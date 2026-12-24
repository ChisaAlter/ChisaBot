import { Hono, type MiddlewareHandler } from "hono";
import { type AppVariables, requireAdmin } from "./auth/guards";
import {
  type CredentialAdminService,
  type CredentialInput,
  CredentialRefusedError,
} from "./credentials";

function parseCredentialInput(
  value: unknown,
  actorUserId: string,
  organizationId?: string,
): CredentialInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const body = value as Record<string, unknown>;
  // Allowlist deliberately narrower than CredentialKind (excludes mcp_oauth_client / mcp_user_token).
  if (
    (body.kind !== "model" &&
      body.kind !== "connector" &&
      body.kind !== "mcp") ||
    typeof body.provider !== "string" ||
    !body.provider.trim() ||
    typeof body.keyId !== "string" ||
    !body.keyId.trim() ||
    typeof body.plaintext !== "string" ||
    !body.plaintext ||
    !body.metadata ||
    typeof body.metadata !== "object" ||
    Array.isArray(body.metadata) ||
    Object.getPrototypeOf(body.metadata) !== Object.prototype
  ) {
    return null;
  }

  return {
    kind: body.kind,
    provider: body.provider.trim(),
    keyId: body.keyId.trim(),
    metadata: body.metadata as Record<string, unknown>,
    plaintext: body.plaintext,
    actorUserId,
    ...(organizationId ? { organizationId } : {}),
  };
}

export function createCredentialRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  jsonWriteBodyLimit: MiddlewareHandler;
  credentialService?: CredentialAdminService;
}) {
  const { requireUser, jsonWriteBodyLimit, credentialService } = options;
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!credentialService) {
      return context.json(
        { error: "Credential storage is not configured." },
        503,
      );
    }

    return context.json({
      credentials: await credentialService.list(
        context.var.actor.organizationId,
      ),
    });
  });

  routes.post("/", requireUser, jsonWriteBodyLimit, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    if (!credentialService) {
      return context.json(
        { error: "Credential storage is not configured." },
        503,
      );
    }

    const body = await context.req.json().catch(() => null);
    const input = parseCredentialInput(
      body,
      context.var.actor.id,
      context.var.actor.organizationId,
    );
    if (!input) {
      return context.json({ error: "Credential input is invalid." }, 400);
    }

    return context.json(
      { credential: await credentialService.create(input) },
      201,
    );
  });

  routes.post(
    "/:credentialId/rotate",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;
      if (!credentialService) {
        return context.json(
          { error: "Credential storage is not configured." },
          503,
        );
      }

      const body = await context.req.json().catch(() => null);
      const input = parseCredentialInput(
        body,
        context.var.actor.id,
        context.var.actor.organizationId,
      );
      if (!input) {
        return context.json({ error: "Credential input is invalid." }, 400);
      }

      try {
        return context.json({
          credential: await credentialService.rotate({
            ...input,
            previousCredentialId: context.req.param("credentialId"),
          }),
        });
      } catch (error) {
        if (error instanceof CredentialRefusedError) {
          return context.json({ error: error.message }, error.status);
        }
        throw error;
      }
    },
  );

  routes.post(
    "/:credentialId/revoke",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      const denied = requireAdmin(context);
      if (denied) return denied;
      if (!credentialService) {
        return context.json(
          { error: "Credential storage is not configured." },
          503,
        );
      }

      try {
        return context.json({
          credential: await credentialService.revoke(
            context.req.param("credentialId"),
            context.var.actor.id,
            context.var.actor.organizationId,
          ),
        });
      } catch (error) {
        if (error instanceof CredentialRefusedError) {
          return context.json({ error: error.message }, error.status);
        }
        throw error;
      }
    },
  );

  return routes;
}
