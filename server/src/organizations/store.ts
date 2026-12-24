import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type AuditStore, recordAuditEvent } from "../audit";
import { isOrgRole, type OrgRole, roleRank } from "../auth/permissions";
import type { ChisaBotRole } from "../auth/roles";
import type { Database } from "../db/client";
import {
  organizationInvites,
  organizationMembers,
  organizations,
  users,
} from "../db/schema";

export const DEFAULT_ORGANIZATION_ID = "org_default";
export const DEFAULT_ORGANIZATION_NAME = "默认组织";
export const DEFAULT_ORGANIZATION_SLUG = "default";
export const INVITE_TTL_HOURS = 72;
export const MAX_INVITE_TTL_HOURS = 24 * 30;

export type Organization = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
};

export type OrganizationMembership = {
  organizationId: string;
  userId: string;
  role: OrgRole;
};

export type OrganizationMember = {
  userId: string;
  email: string;
  name: string | null;
  image: string | null;
  role: OrgRole;
  lastSignedInAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OrganizationInvite = {
  id: string;
  organizationId: string;
  email: string | null;
  role: OrgRole;
  invitedBy: string;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  revokedAt: string | null;
  createdAt: string;
  expired: boolean;
};

export type CreatedInvite = {
  invite: OrganizationInvite;
  token: string;
  url: string;
};

export class OrganizationError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 410;

  constructor(message: string, status: 400 | 403 | 404 | 409 | 410) {
    super(message);
    this.name = "OrganizationError";
    this.status = status;
  }
}

export type OrganizationStore = {
  getOrganization: (organizationId: string) => Promise<Organization>;
  updateOrganization: (
    organizationId: string,
    name: string,
    actorUserId: string,
  ) => Promise<Organization>;
  ensureDefaultOrganization: (options?: {
    ownerUserId?: string;
  }) => Promise<Organization>;
  ensureMembershipForUser: (
    userId: string,
    legacyRole: ChisaBotRole,
  ) => Promise<OrganizationMembership>;
  membershipForUser: (
    userId: string,
    organizationId?: string,
  ) => Promise<OrganizationMembership | null>;
  listMembers: (organizationId: string) => Promise<OrganizationMember[]>;
  setMemberRole: (
    organizationId: string,
    userId: string,
    role: OrgRole,
    actorUserId: string,
  ) => Promise<OrganizationMembership>;
  removeMember: (
    organizationId: string,
    userId: string,
    actorUserId: string,
  ) => Promise<void>;
  createInvite: (
    organizationId: string,
    input: {
      email?: string | null;
      role: OrgRole;
      invitedBy: string;
      expiresInHours?: number;
      baseUrl?: string;
    },
  ) => Promise<CreatedInvite>;
  listInvites: (organizationId: string) => Promise<OrganizationInvite[]>;
  revokeInvite: (
    organizationId: string,
    inviteId: string,
    actorUserId: string,
  ) => Promise<void>;
  acceptInvite: (
    token: string,
    actor: { id: string; email: string },
  ) => Promise<{
    membership: OrganizationMembership;
    organization: Organization;
  }>;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function toOrganization(row: {
  id: string;
  name: string;
  slug: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}): Organization {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function toInvite(
  row: typeof organizationInvites.$inferSelect,
  now = Date.now(),
): OrganizationInvite {
  return {
    id: row.id,
    organizationId: row.organizationId,
    email: row.email,
    role: row.role,
    invitedBy: row.invitedBy,
    expiresAt: new Date(row.expiresAt).toISOString(),
    acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
    acceptedBy: row.acceptedBy,
    revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
    expired: new Date(row.expiresAt).getTime() <= now,
  };
}

function validateInviteRole(role: unknown): OrgRole {
  if (!isOrgRole(role) || role === "owner") {
    throw new OrganizationError(
      "Invite role must be admin, member or viewer.",
      400,
    );
  }
  return role;
}

function validateMemberRole(role: unknown): OrgRole {
  if (!isOrgRole(role)) {
    throw new OrganizationError(
      "Role must be owner, admin, member or viewer.",
      400,
    );
  }
  return role;
}

function validateOrganizationName(name: unknown): string {
  if (typeof name !== "string") {
    throw new OrganizationError("Organization name is required.", 400);
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) {
    throw new OrganizationError(
      "Organization name must be 1-80 characters.",
      400,
    );
  }
  return trimmed;
}

function validateInviteEmail(email: unknown): string | null {
  if (email === undefined || email === null) return null;
  if (typeof email !== "string") {
    throw new OrganizationError("Invite email must be text.", 400);
  }
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  if (
    normalized.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
  ) {
    throw new OrganizationError("Invite email is invalid.", 400);
  }
  return normalized;
}

export function createOrganizationStore(
  database: Database,
  options: { auditStore?: AuditStore } = {},
): OrganizationStore {
  const { auditStore } = options;

  async function audit(
    event: Parameters<typeof recordAuditEvent>[1],
  ): Promise<void> {
    if (!auditStore) return;
    await recordAuditEvent(auditStore, event);
  }

  async function getOrganization(
    organizationId: string,
  ): Promise<Organization> {
    const [row] = await database
      .select()
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    if (!row) {
      throw new OrganizationError("Organization not found.", 404);
    }
    return toOrganization(row);
  }

  async function ensureDefaultOrganization(options?: {
    ownerUserId?: string;
  }): Promise<Organization> {
    const [existing] = await database
      .select()
      .from(organizations)
      .orderBy(asc(organizations.createdAt))
      .limit(1);
    if (existing) {
      if (options?.ownerUserId) {
        await ensureMembershipForUser(options.ownerUserId, "admin");
      }
      return toOrganization(existing);
    }
    await database
      .insert(organizations)
      .values({
        id: DEFAULT_ORGANIZATION_ID,
        name: DEFAULT_ORGANIZATION_NAME,
        slug: DEFAULT_ORGANIZATION_SLUG,
      })
      .onConflictDoNothing();
    if (options?.ownerUserId) {
      const [member] = await database
        .select()
        .from(organizationMembers)
        .where(eq(organizationMembers.userId, options.ownerUserId))
        .limit(1);
      if (!member) {
        await database
          .insert(organizationMembers)
          .values({
            organizationId: DEFAULT_ORGANIZATION_ID,
            userId: options.ownerUserId,
            role: "owner",
          })
          .onConflictDoNothing();
      }
    }
    return getOrganization(DEFAULT_ORGANIZATION_ID);
  }

  async function membershipForUser(
    userId: string,
    organizationId?: string,
  ): Promise<OrganizationMembership | null> {
    const filters = [eq(organizationMembers.userId, userId)];
    if (organizationId) {
      filters.push(eq(organizationMembers.organizationId, organizationId));
    }
    const [row] = await database
      .select({
        organizationId: organizationMembers.organizationId,
        userId: organizationMembers.userId,
        role: organizationMembers.role,
      })
      .from(organizationMembers)
      .where(and(...filters))
      .orderBy(asc(organizationMembers.createdAt))
      .limit(1);
    return row ?? null;
  }

  async function ensureMembershipForUser(
    userId: string,
    legacyRole: ChisaBotRole,
  ): Promise<OrganizationMembership> {
    const existing = await membershipForUser(userId);
    if (existing) return existing;
    const organization = await ensureDefaultOrganization();
    const [owner] = await database
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organization.id),
          eq(organizationMembers.role, "owner"),
        ),
      )
      .limit(1);
    const role: OrgRole =
      legacyRole === "admin" ? (owner ? "admin" : "owner") : "member";
    await database
      .insert(organizationMembers)
      .values({
        organizationId: organization.id,
        userId,
        role,
      })
      .onConflictDoNothing();
    const membership = await membershipForUser(userId);
    if (!membership) {
      throw new OrganizationError("Could not create membership.", 409);
    }
    return membership;
  }

  async function listMembers(
    organizationId: string,
  ): Promise<OrganizationMember[]> {
    const rows = await database
      .select({
        userId: organizationMembers.userId,
        role: organizationMembers.role,
        createdAt: organizationMembers.createdAt,
        updatedAt: organizationMembers.updatedAt,
        email: users.email,
        name: users.name,
        image: users.image,
        lastSignedInAt: users.lastSignedInAt,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(eq(organizationMembers.organizationId, organizationId));
    return rows
      .map((row) => ({
        userId: row.userId,
        email: row.email,
        name: row.name,
        image: row.image,
        role: row.role,
        lastSignedInAt: row.lastSignedInAt
          ? new Date(row.lastSignedInAt).toISOString()
          : null,
        createdAt: new Date(row.createdAt).toISOString(),
        updatedAt: new Date(row.updatedAt).toISOString(),
      }))
      .sort((left, right) => {
        const rank = roleRank(right.role) - roleRank(left.role);
        if (rank !== 0) return rank;
        return left.email.localeCompare(right.email);
      });
  }

  async function setMemberRole(
    organizationId: string,
    userId: string,
    role: OrgRole,
    actorUserId: string,
  ): Promise<OrganizationMembership> {
    const nextRole = validateMemberRole(role);
    const previousRole = await database.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, userId),
          ),
        )
        .for("update");
      if (!target) {
        throw new OrganizationError("Member not found.", 404);
      }
      if (target.role === "owner" && nextRole !== "owner") {
        const owners = await tx
          .select({ userId: organizationMembers.userId })
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.role, "owner"),
            ),
          );
        if (owners.length <= 1) {
          throw new OrganizationError(
            "An organization must keep at least one owner.",
            409,
          );
        }
      }
      await tx
        .update(organizationMembers)
        .set({ role: nextRole, updatedAt: new Date() })
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, userId),
          ),
        );
      return target.role;
    });
    await audit({
      eventType: "organization.member_role_changed",
      targetType: "organization",
      targetId: organizationId,
      actorUserId,
      payload: { userId, from: previousRole, to: nextRole },
    });
    return { organizationId, userId, role: nextRole };
  }

  async function removeMember(
    organizationId: string,
    userId: string,
    actorUserId: string,
  ): Promise<void> {
    const removedRole = await database.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, userId),
          ),
        )
        .for("update");
      if (!target) {
        throw new OrganizationError("Member not found.", 404);
      }
      if (target.role === "owner") {
        const owners = await tx
          .select({ userId: organizationMembers.userId })
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.role, "owner"),
            ),
          );
        if (owners.length <= 1) {
          throw new OrganizationError(
            "An organization must keep at least one owner.",
            409,
          );
        }
      }
      await tx
        .delete(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, userId),
          ),
        );
      return target.role;
    });
    await audit({
      eventType: "organization.member_removed",
      targetType: "organization",
      targetId: organizationId,
      actorUserId,
      payload: { userId, role: removedRole },
    });
  }

  async function createInvite(
    organizationId: string,
    input: {
      email?: string | null;
      role: OrgRole;
      invitedBy: string;
      expiresInHours?: number;
      baseUrl?: string;
    },
  ): Promise<CreatedInvite> {
    const role = validateInviteRole(input.role);
    const email = validateInviteEmail(input.email);
    const requestedHours =
      typeof input.expiresInHours === "number" &&
      Number.isFinite(input.expiresInHours)
        ? Math.round(input.expiresInHours)
        : INVITE_TTL_HOURS;
    const hours = Math.min(MAX_INVITE_TTL_HOURS, Math.max(1, requestedHours));
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + hours * 3_600_000);
    const id = `inv_${randomUUID()}`;
    const [row] = await database
      .insert(organizationInvites)
      .values({
        id,
        organizationId,
        email,
        role,
        tokenHash,
        invitedBy: input.invitedBy,
        expiresAt,
      })
      .returning();
    if (!row) {
      throw new OrganizationError("Could not create invite.", 409);
    }
    await audit({
      eventType: "organization.member_invited",
      targetType: "organization",
      targetId: organizationId,
      actorUserId: input.invitedBy,
      payload: {
        inviteId: id,
        email,
        role,
        expiresAt: expiresAt.toISOString(),
      },
    });
    const base = (input.baseUrl ?? "").replace(/\/+$/, "");
    return {
      invite: toInvite(row, now.getTime()),
      token,
      url: `${base}/settings/organization?invite=${encodeURIComponent(token)}`,
    };
  }

  async function listInvites(
    organizationId: string,
  ): Promise<OrganizationInvite[]> {
    const rows = await database
      .select()
      .from(organizationInvites)
      .where(
        and(
          eq(organizationInvites.organizationId, organizationId),
          isNull(organizationInvites.acceptedAt),
          isNull(organizationInvites.revokedAt),
        ),
      )
      .orderBy(asc(organizationInvites.createdAt));
    return rows.map((row) => toInvite(row));
  }

  async function revokeInvite(
    organizationId: string,
    inviteId: string,
    actorUserId: string,
  ): Promise<void> {
    const [row] = await database
      .update(organizationInvites)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(organizationInvites.organizationId, organizationId),
          eq(organizationInvites.id, inviteId),
          isNull(organizationInvites.acceptedAt),
          isNull(organizationInvites.revokedAt),
        ),
      )
      .returning({ id: organizationInvites.id });
    if (!row) {
      throw new OrganizationError("Invite not found.", 404);
    }
    await audit({
      eventType: "organization.invite_revoked",
      targetType: "organization",
      targetId: organizationId,
      actorUserId,
      payload: { inviteId },
    });
  }

  async function acceptInvite(
    token: string,
    actor: { id: string; email: string },
  ): Promise<{
    membership: OrganizationMembership;
    organization: Organization;
  }> {
    if (!token || typeof token !== "string") {
      throw new OrganizationError("Invite token is required.", 400);
    }
    const tokenHash = hashToken(token);
    const now = new Date();
    const result = await database.transaction(async (tx) => {
      const [invite] = await tx
        .select()
        .from(organizationInvites)
        .where(eq(organizationInvites.tokenHash, tokenHash))
        .for("update");
      if (!invite) {
        throw new OrganizationError("Invite not found.", 404);
      }
      if (invite.revokedAt) {
        throw new OrganizationError("Invite has been revoked.", 410);
      }
      if (invite.acceptedAt) {
        throw new OrganizationError("Invite has already been used.", 409);
      }
      if (new Date(invite.expiresAt).getTime() <= now.getTime()) {
        throw new OrganizationError("Invite has expired.", 410);
      }
      if (
        invite.email &&
        normalizeEmail(actor.email) !== normalizeEmail(invite.email)
      ) {
        throw new OrganizationError(
          "This invite was sent to a different email address.",
          403,
        );
      }
      await tx
        .update(organizationInvites)
        .set({ acceptedAt: now, acceptedBy: actor.id })
        .where(eq(organizationInvites.id, invite.id));
      const [existing] = await tx
        .select()
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, invite.organizationId),
            eq(organizationMembers.userId, actor.id),
          ),
        )
        .for("update");
      let role: OrgRole = invite.role;
      if (existing) {
        role =
          roleRank(existing.role) >= roleRank(invite.role)
            ? existing.role
            : invite.role;
        if (role !== existing.role) {
          await tx
            .update(organizationMembers)
            .set({ role, updatedAt: now })
            .where(
              and(
                eq(organizationMembers.organizationId, invite.organizationId),
                eq(organizationMembers.userId, actor.id),
              ),
            );
        }
      } else {
        await tx.insert(organizationMembers).values({
          organizationId: invite.organizationId,
          userId: actor.id,
          role,
        });
      }
      return {
        membership: {
          organizationId: invite.organizationId,
          userId: actor.id,
          role,
        },
        organizationId: invite.organizationId,
        inviteId: invite.id,
      };
    });
    await audit({
      eventType: "organization.invite_accepted",
      targetType: "organization",
      targetId: result.organizationId,
      actorUserId: actor.id,
      payload: {
        inviteId: result.inviteId,
        role: result.membership.role,
        email: normalizeEmail(actor.email),
      },
    });
    return {
      membership: result.membership,
      organization: await getOrganization(result.organizationId),
    };
  }

  async function updateOrganization(
    organizationId: string,
    name: string,
    actorUserId: string,
  ): Promise<Organization> {
    const nextName = validateOrganizationName(name);
    const [row] = await database
      .update(organizations)
      .set({ name: nextName, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId))
      .returning();
    if (!row) {
      throw new OrganizationError("Organization not found.", 404);
    }
    await audit({
      eventType: "organization.updated",
      targetType: "organization",
      targetId: organizationId,
      actorUserId,
      payload: { name: nextName },
    });
    return toOrganization(row);
  }

  return {
    getOrganization,
    updateOrganization,
    ensureDefaultOrganization,
    ensureMembershipForUser,
    membershipForUser,
    listMembers,
    setMemberRole,
    removeMember,
    createInvite,
    listInvites,
    revokeInvite,
    acceptInvite,
  };
}

/** Backfill memberships for users created after the migration (boot and tests). */
export async function ensureOrganizationMemberships(
  database: Database,
): Promise<void> {
  await database
    .insert(organizations)
    .values({
      id: DEFAULT_ORGANIZATION_ID,
      name: DEFAULT_ORGANIZATION_NAME,
      slug: DEFAULT_ORGANIZATION_SLUG,
    })
    .onConflictDoNothing();
  await database.$client.unsafe(
    `INSERT INTO organization_members (organization_id, user_id, role)
     SELECT $1, u.id,
       CASE WHEN EXISTS (
         SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin'
       ) THEN 'admin'::org_role ELSE 'member'::org_role END
     FROM users u
     WHERE NOT EXISTS (
       SELECT 1 FROM organization_members m WHERE m.user_id = u.id
     )
     ON CONFLICT (organization_id, user_id) DO NOTHING`,
    [DEFAULT_ORGANIZATION_ID],
  );
  await database.$client.unsafe(
    `UPDATE organization_members SET role = 'owner'::org_role
     WHERE organization_id = $1
       AND user_id = (
         SELECT user_id FROM organization_members
         WHERE organization_id = $1
         ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at, user_id
         LIMIT 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM organization_members
         WHERE organization_id = $1 AND role = 'owner'
       )`,
    [DEFAULT_ORGANIZATION_ID],
  );
}

/** Ensure a user has a membership in the default organization (used by request guards). */
export async function ensureMembershipForUser(
  database: Database,
  userId: string,
  legacyRole: ChisaBotRole,
): Promise<OrganizationMembership> {
  return createOrganizationStore(database).ensureMembershipForUser(
    userId,
    legacyRole,
  );
}
