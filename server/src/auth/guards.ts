import { and, asc, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Database } from "../db/client";
import { organizationMembers, userRoles } from "../db/schema";
import { ensureMembershipForUser } from "../organizations/store";
import {
  hasPermission,
  type OrgRole,
  type Permission,
  permissionsForRole,
} from "./permissions";
import type { ChisaBotRole } from "./roles";

export type AuthenticatedActor = {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  role: ChisaBotRole;
  /** Whether TOTP two-factor authentication is active for this account. */
  twoFactorEnabled?: boolean;
  organizationId?: string;
  orgRole?: OrgRole;
  permissions?: readonly Permission[];
};

export type AuthService = {
  handler: (request: Request) => Response | Promise<Response>;
  api: {
    getSession: (input: {
      headers: Headers;
      query?: { disableCookieCache: boolean };
    }) => Promise<{
      user: {
        id: string;
        email: string;
        name?: string | null;
        image?: string | null;
        /** Set only by a server-verified organization authority. */
        role?: ChisaBotRole;
        twoFactorEnabled?: boolean;
      };
    } | null>;
    requestPasswordReset?: (input: {
      body: { email: string; redirectTo?: string };
    }) => Promise<unknown>;
    sendVerificationEmail?: (input: {
      body: { email: string; callbackURL?: string };
    }) => Promise<unknown>;
  };
};

export type RoleRepository = {
  rolesForUser: (userId: string) => Promise<ChisaBotRole[]>;
  membershipForUser?: (
    userId: string,
    organizationId?: string,
  ) => Promise<{ organizationId: string; role: OrgRole } | null>;
  ensureMembership?: (
    userId: string,
    role: ChisaBotRole,
  ) => Promise<{ organizationId: string; role: OrgRole }>;
};

export type AppVariables = {
  actor: AuthenticatedActor;
};

export function createRoleRepository(database: Database): RoleRepository {
  return {
    rolesForUser: async (userId) => {
      const records = await database
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.userId, userId));

      return records.map((record) => record.role);
    },
    membershipForUser: async (userId, organizationId) => {
      const rows = await database
        .select({
          organizationId: organizationMembers.organizationId,
          role: organizationMembers.role,
        })
        .from(organizationMembers)
        .where(
          organizationId
            ? and(
                eq(organizationMembers.userId, userId),
                eq(organizationMembers.organizationId, organizationId),
              )
            : eq(organizationMembers.userId, userId),
        )
        .orderBy(asc(organizationMembers.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },
    ensureMembership: (userId, role) =>
      ensureMembershipForUser(database, userId, role),
  };
}

export function createRequireUser(
  auth: AuthService,
  roleRepository: RoleRepository,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    const session = await auth.api.getSession({
      headers: context.req.raw.headers,
      query: { disableCookieCache: true },
    });

    if (!session) {
      return context.json({ error: "Authentication required." }, 401);
    }

    const roles = session.user.role
      ? [session.user.role]
      : await roleRepository.rolesForUser(session.user.id);
    const role = roles.includes("admin")
      ? "admin"
      : roles.includes("user")
        ? "user"
        : undefined;

    if (!role) {
      return context.json({ error: "Authorization required." }, 403);
    }

    let membership = await roleRepository.membershipForUser?.(session.user.id);
    if (!membership && roleRepository.ensureMembership) {
      membership = await roleRepository.ensureMembership(session.user.id, role);
    }

    context.set("actor", {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      image: session.user.image,
      role,
      ...(typeof session.user.twoFactorEnabled === "boolean"
        ? { twoFactorEnabled: session.user.twoFactorEnabled }
        : {}),
      ...(membership
        ? {
            organizationId: membership.organizationId,
            orgRole: membership.role,
            permissions: permissionsForRole(membership.role),
          }
        : {}),
    });
    await next();
  };
}

export function requirePermission<V extends AppVariables>(
  context: Context<{ Variables: V }>,
  permission: Permission,
) {
  if (!hasPermission(context.var.actor, permission)) {
    return context.json(
      {
        error:
          permission === "admin.access"
            ? "Administrator access required."
            : "Insufficient permissions.",
      },
      403,
    );
  }

  return undefined;
}

export function requireAdmin<V extends AppVariables>(
  context: Context<{ Variables: V }>,
) {
  return requirePermission(context, "admin.access");
}
