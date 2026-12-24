import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

export type OrgRole = "owner" | "admin" | "member" | "viewer";

export type Organization = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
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

export type OrganizationState = {
  organization: Organization;
  membership: {
    organizationId: string;
    role: OrgRole;
    permissions: string[];
  };
  members: OrganizationMember[];
  invites: OrganizationInvite[];
};

export type CreatedInvite = {
  invite: OrganizationInvite;
  token: string;
  url: string;
};

export const organizationKeys = {
  all: ["organization"] as const,
};

async function json<T>(
  path: string,
  options?: Parameters<typeof client>[1],
): Promise<T> {
  const response = await client(path, options);
  return (await response.json()) as T;
}

export function organizationQueryOptions() {
  return queryOptions({
    queryKey: organizationKeys.all,
    queryFn: () =>
      json<OrganizationState>("/api/organization", {
        fallback: "无法加载组织信息。",
      }),
    staleTime: 10_000,
  });
}

export function inviteMember(
  organizationId: string,
  input: {
    email?: string;
    role: Exclude<OrgRole, "owner">;
    expiresInHours?: number;
  },
) {
  return json<CreatedInvite>(
    `/api/organizations/${encodeURIComponent(organizationId)}/invites`,
    {
      method: "POST",
      body: input,
      fallback: "生成邀请失败。",
    },
  );
}

export function revokeInvite(organizationId: string, inviteId: string) {
  return json<{ ok: true }>(
    `/api/organizations/${encodeURIComponent(organizationId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE", fallback: "作废邀请失败。" },
  );
}

export function updateMemberRole(
  organizationId: string,
  userId: string,
  role: OrgRole,
) {
  return json<{
    member: { organizationId: string; userId: string; role: OrgRole };
  }>(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: { role }, fallback: "修改角色失败。" },
  );
}

export function removeMember(organizationId: string, userId: string) {
  return json<{ ok: true }>(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE", fallback: "移除成员失败。" },
  );
}

export function updateOrganization(organizationId: string, name: string) {
  return json<{ organization: Organization }>(
    `/api/organizations/${encodeURIComponent(organizationId)}`,
    { method: "PATCH", body: { name }, fallback: "保存组织名称失败。" },
  );
}

export function acceptInvite(token: string) {
  return json<{
    membership: { organizationId: string; userId: string; role: OrgRole };
    organization: Organization;
  }>("/api/organization/invites/accept", {
    method: "POST",
    body: { token },
    fallback: "接受邀请失败。",
  });
}

export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
  viewer: "只读成员",
};

export const ORG_ROLE_DESCRIPTIONS: Record<OrgRole, string> = {
  owner: "拥有全部权限，包括组织设置与计费占位",
  admin: "管理成员、审计、凭据与后台设置",
  member: "使用机器人、会话与个人设置",
  viewer: "只读查看机器人与会话",
};
