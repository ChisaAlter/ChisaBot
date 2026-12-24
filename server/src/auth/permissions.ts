import type { ChisaBotRole } from "./roles";

export type OrgRole = "owner" | "admin" | "member" | "viewer";

export const ORG_ROLES: readonly OrgRole[] = [
  "owner",
  "admin",
  "member",
  "viewer",
];

export type Permission =
  | "bots.read"
  | "bots.write"
  | "bots.delete"
  | "conversations.read"
  | "conversations.write"
  | "settings.read"
  | "settings.write"
  | "admin.access"
  | "members.read"
  | "members.manage"
  | "audit.read"
  | "credentials.manage"
  | "organization.manage"
  | "billing.manage";

const VIEWER_PERMISSIONS: readonly Permission[] = [
  "bots.read",
  "conversations.read",
  "settings.read",
  "members.read",
];

const MEMBER_PERMISSIONS: readonly Permission[] = [
  ...VIEWER_PERMISSIONS,
  "bots.write",
  "bots.delete",
  "conversations.write",
  "settings.write",
];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  ...MEMBER_PERMISSIONS,
  "admin.access",
  "members.read",
  "members.manage",
  "audit.read",
  "credentials.manage",
];

const OWNER_PERMISSIONS: readonly Permission[] = [
  ...ADMIN_PERMISSIONS,
  "organization.manage",
  "billing.manage",
];

export const ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  owner: OWNER_PERMISSIONS,
  admin: ADMIN_PERMISSIONS,
  member: MEMBER_PERMISSIONS,
  viewer: VIEWER_PERMISSIONS,
};

export function isOrgRole(value: unknown): value is OrgRole {
  return (
    value === "owner" ||
    value === "admin" ||
    value === "member" ||
    value === "viewer"
  );
}

export function roleRank(role: OrgRole): number {
  switch (role) {
    case "owner":
      return 4;
    case "admin":
      return 3;
    case "member":
      return 2;
    case "viewer":
      return 1;
  }
}

export function permissionsForRole(role: OrgRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

export function roleHasPermission(
  role: OrgRole,
  permission: Permission,
): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function legacyRoleToOrgRole(role: ChisaBotRole): OrgRole {
  return role === "admin" ? "admin" : "member";
}

export type PermissionActor = {
  role: ChisaBotRole;
  orgRole?: OrgRole;
  permissions?: readonly Permission[];
};

/**
 * Whether an actor holds a permission.
 *
 * Explicit permissions win, then an organization role, then the legacy `admin`/`user` role. A legacy
 * administrator keeps every permission so single-user deployments and existing OIDC administrators
 * behave exactly as before; a legacy user is treated as an organization member.
 */
export function hasPermission(
  actor: PermissionActor,
  permission: Permission,
): boolean {
  if (actor.permissions) return actor.permissions.includes(permission);
  if (actor.orgRole) return roleHasPermission(actor.orgRole, permission);
  if (actor.role === "admin") return true;
  return roleHasPermission("member", permission);
}

export function permissionsForActor(
  actor: PermissionActor,
): readonly Permission[] {
  if (actor.permissions) return actor.permissions;
  if (actor.orgRole) return permissionsForRole(actor.orgRole);
  return permissionsForRole(actor.role === "admin" ? "owner" : "member");
}
