import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../auth/guards";
import {
  isOrgRole,
  type OrgRole,
  type Permission,
  permissionsForRole,
  roleHasPermission,
} from "../auth/permissions";
import {
  OrganizationError,
  type OrganizationMembership,
  type OrganizationStore,
} from "./store";

function parseRole(value: unknown): OrgRole {
  if (!isOrgRole(value)) {
    throw new OrganizationError(
      "Role must be owner, admin, member or viewer.",
      400,
    );
  }
  return value;
}

function parseInviteRole(value: unknown): OrgRole {
  const role = parseRole(value);
  if (role === "owner") {
    throw new OrganizationError(
      "Invite role must be admin, member or viewer.",
      400,
    );
  }
  return role;
}

async function resolveMembership(
  store: OrganizationStore,
  actor: AuthenticatedActor,
  organizationId?: string,
): Promise<OrganizationMembership> {
  let membership = await store.membershipForUser(actor.id, organizationId);
  if (!membership && !organizationId) {
    membership = await store.membershipForUser(actor.id);
  }
  if (!membership) {
    const ensured = await store.ensureMembershipForUser(actor.id, actor.role);
    if (!organizationId || ensured.organizationId === organizationId) {
      membership = ensured;
    }
  }
  if (!membership) {
    throw new OrganizationError("Not a member of this organization.", 403);
  }
  return membership;
}

function assertPermission(
  membership: OrganizationMembership,
  permission: Permission,
): void {
  if (!roleHasPermission(membership.role, permission)) {
    throw new OrganizationError("Insufficient permissions.", 403);
  }
}

function errorResponse(
  context: { json: (body: unknown, status: number) => Response },
  error: unknown,
): Response {
  if (error instanceof OrganizationError) {
    return context.json({ error: error.message }, error.status);
  }
  throw error;
}

export function createOrganizationRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  jsonWriteBodyLimit: MiddlewareHandler;
  store?: OrganizationStore;
  baseUrl?: string;
}) {
  const { requireUser, jsonWriteBodyLimit, store, baseUrl } = options;
  const routes = new Hono<{ Variables: AppVariables }>();

  const unavailable = (context: {
    json: (body: unknown, status: number) => Response;
  }) => context.json({ error: "Organization service is not configured." }, 503);

  routes.get("/api/organization", requireUser, async (context) => {
    if (!store) return unavailable(context);
    try {
      const actor = context.var.actor;
      const membership = await resolveMembership(store, actor);
      const organization = await store.getOrganization(
        membership.organizationId,
      );
      const members = await store.listMembers(membership.organizationId);
      const canManage = roleHasPermission(membership.role, "members.manage");
      const invites = canManage
        ? await store.listInvites(membership.organizationId)
        : [];
      return context.json({
        organization,
        membership: {
          organizationId: membership.organizationId,
          role: membership.role,
          permissions: permissionsForRole(membership.role),
        },
        members,
        invites,
      });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  routes.post(
    "/api/organization/invites/accept",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const body = (await context.req.json().catch(() => null)) as {
          token?: unknown;
        } | null;
        if (typeof body?.token !== "string" || !body.token.trim()) {
          return context.json({ error: "Invite token is required." }, 400);
        }
        const actor = context.var.actor;
        const accepted = await store.acceptInvite(body.token.trim(), {
          id: actor.id,
          email: actor.email,
        });
        return context.json(accepted);
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.get(
    "/api/organizations/:organizationId",
    requireUser,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        const organization = await store.getOrganization(organizationId);
        const members = await store.listMembers(organizationId);
        return context.json({
          organization,
          membership: {
            organizationId: membership.organizationId,
            role: membership.role,
            permissions: permissionsForRole(membership.role),
          },
          members,
        });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.get(
    "/api/organizations/:organizationId/members",
    requireUser,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.read");
        return context.json({
          members: await store.listMembers(organizationId),
        });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.post(
    "/api/organizations/:organizationId/invites",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.manage");
        const body = (await context.req.json().catch(() => null)) as {
          email?: unknown;
          role?: unknown;
          expiresInHours?: unknown;
        } | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return context.json(
            { error: "Request body must be a JSON object." },
            400,
          );
        }
        const role = parseInviteRole(body.role);
        if (
          body.email !== undefined &&
          body.email !== null &&
          typeof body.email !== "string"
        ) {
          return context.json({ error: "Invite email must be text." }, 400);
        }
        if (
          body.expiresInHours !== undefined &&
          (typeof body.expiresInHours !== "number" ||
            !Number.isFinite(body.expiresInHours))
        ) {
          return context.json(
            { error: "expiresInHours must be a number." },
            400,
          );
        }
        const created = await store.createInvite(organizationId, {
          email: (body.email as string | null | undefined) ?? null,
          role,
          invitedBy: actor.id,
          ...(body.expiresInHours !== undefined
            ? { expiresInHours: body.expiresInHours as number }
            : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
        return context.json(created, 201);
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.get(
    "/api/organizations/:organizationId/invites",
    requireUser,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.manage");
        return context.json({
          invites: await store.listInvites(organizationId),
        });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.delete(
    "/api/organizations/:organizationId/invites/:inviteId",
    requireUser,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.manage");
        await store.revokeInvite(
          organizationId,
          context.req.param("inviteId"),
          actor.id,
        );
        return context.json({ ok: true });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.patch(
    "/api/organizations/:organizationId/members/:userId",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.manage");
        const body = (await context.req.json().catch(() => null)) as {
          role?: unknown;
        } | null;
        const role = parseRole(body?.role);
        const member = await store.setMemberRole(
          organizationId,
          context.req.param("userId"),
          role,
          actor.id,
        );
        return context.json({ member });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.delete(
    "/api/organizations/:organizationId/members/:userId",
    requireUser,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "members.manage");
        await store.removeMember(
          organizationId,
          context.req.param("userId"),
          actor.id,
        );
        return context.json({ ok: true });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  routes.patch(
    "/api/organizations/:organizationId",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!store) return unavailable(context);
      try {
        const actor = context.var.actor;
        const organizationId = context.req.param("organizationId");
        const membership = await resolveMembership(
          store,
          actor,
          organizationId,
        );
        assertPermission(membership, "organization.manage");
        const body = (await context.req.json().catch(() => null)) as {
          name?: unknown;
        } | null;
        const organization = await store.updateOrganization(
          organizationId,
          body?.name as string,
          actor.id,
        );
        return context.json({ organization });
      } catch (error) {
        return errorResponse(context, error);
      }
    },
  );

  return routes;
}
