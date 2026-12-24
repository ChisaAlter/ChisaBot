import {
  IconCrown,
  IconLink,
  IconMail,
  IconShieldCheck,
  IconTrash,
  IconUser,
  IconUserPlus,
  IconUsers,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  acceptInvite,
  type CreatedInvite,
  inviteMember,
  ORG_ROLE_DESCRIPTIONS,
  ORG_ROLE_LABELS,
  type OrgRole,
  organizationKeys,
  organizationQueryOptions,
  removeMember,
  revokeInvite,
  updateMemberRole,
  updateOrganization,
} from "@/lib/organization";

const ASSIGNABLE_ROLES: readonly OrgRole[] = ["admin", "member", "viewer"];
const ALL_ROLES: readonly OrgRole[] = ["owner", "admin", "member", "viewer"];

function roleIcon(role: OrgRole) {
  if (role === "owner") return <IconCrown className="size-4" />;
  if (role === "admin") return <IconShieldCheck className="size-4" />;
  return <IconUser className="size-4" />;
}

function roleTone(role: OrgRole) {
  if (role === "owner") return "accent" as const;
  if (role === "admin") return "accent" as const;
  if (role === "viewer") return "neutral" as const;
  return "neutral" as const;
}

function expiryText(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "有效期未知";
  const hours = Math.max(0, (at - Date.now()) / 3_600_000);
  if (hours < 1) return "不到 1 小时后过期";
  if (hours < 48) return `${Math.round(hours)} 小时后过期`;
  return `${Math.round(hours / 24)} 天后过期`;
}

export function OrganizationManagement({
  title = "组织与成员",
  description = "管理组织成员、角色与一次性邀请链接。",
  inviteToken,
  onInviteAccepted,
}: {
  title?: string;
  description?: string;
  inviteToken?: string;
  onInviteAccepted?: () => void;
}) {
  const queryClient = useQueryClient();
  const organization = useQuery(organizationQueryOptions());
  const currentUser = useQuery(currentUserQueryOptions());
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<OrgRole>("member");
  const [createdInvite, setCreatedInvite] = useState<CreatedInvite | null>(
    null,
  );
  const [orgName, setOrgName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const data = organization.data;
  const permissions = data?.membership.permissions ?? [];
  const canManage = permissions.includes("members.manage");
  const canManageOrganization = permissions.includes("organization.manage");
  const ownerCount =
    data?.members.filter((member) => member.role === "owner").length ?? 0;

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: organizationKeys.all });

  async function run(key: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  async function createInvite() {
    if (!data) return;
    await run("invite", async () => {
      const created = await inviteMember(data.organization.id, {
        ...(inviteEmail.trim() ? { email: inviteEmail.trim() } : {}),
        role: inviteRole as Exclude<OrgRole, "owner">,
      });
      setCreatedInvite(created);
      setInviteEmail("");
      await refresh();
      toast.success("邀请链接已生成，只能使用一次。");
    });
  }

  async function changeRole(userId: string, role: OrgRole) {
    if (!data) return;
    await run(`role:${userId}`, async () => {
      await updateMemberRole(data.organization.id, userId, role);
      await refresh();
      toast.success(`角色已改为「${ORG_ROLE_LABELS[role]}」`);
    });
  }

  async function remove(userId: string, label: string) {
    if (!data) return;
    const ok = await confirmDialog({
      title: `移除成员「${label}」？`,
      description:
        "移除后该成员将无法再访问这个组织。其个人数据不会被删除，可以重新邀请加入。",
      confirmLabel: "移除",
      destructive: true,
    });
    if (!ok) return;
    await run(`remove:${userId}`, async () => {
      await removeMember(data.organization.id, userId);
      await refresh();
      toast.success(`已移除「${label}」`);
    });
  }

  async function saveOrganizationName() {
    if (!data) return;
    const name = orgName.trim();
    if (!name) {
      toast.error("组织名称不能为空。");
      return;
    }
    await run("org-name", async () => {
      await updateOrganization(data.organization.id, name);
      await refresh();
      toast.success("组织名称已保存。");
    });
  }

  async function accept(token: string) {
    await run("accept", async () => {
      const accepted = await acceptInvite(token);
      await refresh();
      await queryClient.invalidateQueries({
        queryKey: currentUserQueryOptions().queryKey,
      });
      toast.success(`已加入「${accepted.organization.name}」`);
      onInviteAccepted?.();
    });
  }

  return (
    <PageShell description={description} title={title}>
      {inviteToken ? (
        <PageSection
          description="接受后你会加入邀请对应的组织，并获得邀请中指定的角色。"
          title="接受邀请"
        >
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconMail className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{"你收到了一个组织邀请"}</ItemTitle>
                <ItemDescription>
                  {"邀请链接只能使用一次，过期或已使用会失效。"}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="shrink-0">
                <Button
                  disabled={busy === "accept"}
                  onClick={() => void accept(inviteToken)}
                  size="sm"
                  type="button"
                >
                  {busy === "accept" ? "正在加入…" : "接受邀请"}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        </PageSection>
      ) : null}

      {organization.isPending ? (
        <PageSkeleton rows={3} />
      ) : organization.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void organization.refetch()}
              size="sm"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          description={organization.error.message}
          title="组织信息暂时无法读取"
        />
      ) : !data ? (
        <PageEmpty>{"组织信息不可用。"}</PageEmpty>
      ) : (
        <>
          <PageSection
            description="组织名称会显示在成员与邀请页面中。"
            title="组织信息"
          >
            <PageRows>
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconUsers className="size-4" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle className="flex flex-wrap items-center gap-2">
                    <span>{data.organization.name}</span>
                    <StatusPill tone={roleTone(data.membership.role)}>
                      {ORG_ROLE_LABELS[data.membership.role]}
                    </StatusPill>
                  </ItemTitle>
                  <ItemDescription>
                    {ORG_ROLE_DESCRIPTIONS[data.membership.role]}
                  </ItemDescription>
                </ItemContent>
                {canManageOrganization ? (
                  <ItemActions className="shrink-0">
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label="组织名称"
                        className="w-44"
                        maxLength={80}
                        onChange={(event) => setOrgName(event.target.value)}
                        placeholder={data.organization.name}
                        value={orgName}
                      />
                      <Button
                        disabled={busy === "org-name" || !orgName.trim()}
                        onClick={() => void saveOrganizationName()}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {"保存名称"}
                      </Button>
                    </div>
                  </ItemActions>
                ) : null}
              </Item>
            </PageRows>
          </PageSection>

          <PageSection
            description={
              canManage
                ? "调整成员角色或移除成员。组织至少保留一名所有者。"
                : "你的角色只能查看成员列表，无法修改角色或移除成员。"
            }
            title={`成员 · ${data.members.length}`}
          >
            <PageRows>
              {data.members.map((member, index) => {
                const label =
                  member.name?.trim() || member.email || member.userId;
                const isSelf = member.userId === currentUser.data?.id;
                const isLastOwner = member.role === "owner" && ownerCount <= 1;
                return (
                  <div key={member.userId}>
                    {index > 0 ? <Separator /> : null}
                    <Item size="sm">
                      <ItemMedia variant="icon">
                        {roleIcon(member.role)}
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle className="flex flex-wrap items-center gap-2">
                          <span>{label}</span>
                          <StatusPill tone={roleTone(member.role)}>
                            {ORG_ROLE_LABELS[member.role]}
                          </StatusPill>
                          {isSelf ? (
                            <StatusPill tone="accent">{"你"}</StatusPill>
                          ) : null}
                        </ItemTitle>
                        <ItemDescription>
                          {member.email}
                          {member.lastSignedInAt
                            ? ` · 最近登录 ${new Date(member.lastSignedInAt).toLocaleString()}`
                            : " · 尚未登录"}
                        </ItemDescription>
                      </ItemContent>
                      {canManage ? (
                        <ItemActions className="shrink-0">
                          <div className="flex items-center gap-2">
                            <Select
                              onValueChange={(value) => {
                                if (
                                  typeof value === "string" &&
                                  value !== member.role
                                ) {
                                  void changeRole(
                                    member.userId,
                                    value as OrgRole,
                                  );
                                }
                              }}
                              value={member.role}
                            >
                              <SelectTrigger
                                aria-label={`${label} 的角色`}
                                className="h-8 w-28"
                                disabled={
                                  busy === `role:${member.userId}` ||
                                  isLastOwner
                                }
                              >
                                <SelectValue>
                                  {ORG_ROLE_LABELS[member.role]}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {ALL_ROLES.map((role) => (
                                  <SelectItem
                                    disabled={role === "owner" && isLastOwner}
                                    key={role}
                                    value={role}
                                  >
                                    {ORG_ROLE_LABELS[role]}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              aria-label={`移除 ${label}`}
                              disabled={
                                busy === `remove:${member.userId}` ||
                                isSelf ||
                                isLastOwner
                              }
                              onClick={() => void remove(member.userId, label)}
                              size="icon-sm"
                              title={
                                isSelf
                                  ? "不能移除自己"
                                  : isLastOwner
                                    ? "至少保留一名所有者"
                                    : "移除成员"
                              }
                              type="button"
                              variant="ghost"
                            >
                              <IconTrash className="size-4" />
                            </Button>
                          </div>
                        </ItemActions>
                      ) : null}
                    </Item>
                  </div>
                );
              })}
            </PageRows>
          </PageSection>

          {canManage ? (
            <PageSection
              description="生成一次性邀请链接。填写邮箱后只有该邮箱的账号可以接受；留空则任何拿到链接的登录用户都可以接受。"
              title="邀请成员"
            >
              <PageRows>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconUserPlus className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{"生成邀请链接"}</ItemTitle>
                    <ItemDescription>
                      {"链接默认 72 小时内有效，只能使用一次，可随时作废。"}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label="邀请邮箱（可选）"
                        className="w-52"
                        onChange={(event) => setInviteEmail(event.target.value)}
                        placeholder="邮箱（可选）"
                        type="email"
                        value={inviteEmail}
                      />
                      <Select
                        onValueChange={(value) => {
                          if (typeof value === "string" && value) {
                            setInviteRole(value as OrgRole);
                          }
                        }}
                        value={inviteRole}
                      >
                        <SelectTrigger
                          aria-label="邀请角色"
                          className="h-8 w-28"
                        >
                          <SelectValue>
                            {ORG_ROLE_LABELS[inviteRole]}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ASSIGNABLE_ROLES.map((role) => (
                            <SelectItem key={role} value={role}>
                              {ORG_ROLE_LABELS[role]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        disabled={busy === "invite"}
                        onClick={() => void createInvite()}
                        size="sm"
                        type="button"
                      >
                        <IconLink className="size-4" />
                        {busy === "invite" ? "正在生成…" : "生成邀请链接"}
                      </Button>
                    </div>
                  </ItemActions>
                </Item>
                {createdInvite ? (
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      <IconLink className="size-4" />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>{"新邀请链接（只显示一次）"}</ItemTitle>
                      <ItemDescription>
                        {createdInvite.invite.email
                          ? `仅限 ${createdInvite.invite.email} · `
                          : ""}
                        {ORG_ROLE_LABELS[createdInvite.invite.role]} ·{" "}
                        {expiryText(createdInvite.invite.expiresAt)}
                      </ItemDescription>
                      <Input
                        aria-label="邀请链接"
                        className="mt-2 font-mono text-xs"
                        readOnly
                        value={createdInvite.url}
                      />
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <CopyButton size="sm" value={createdInvite.url}>
                        {"复制链接"}
                      </CopyButton>
                    </ItemActions>
                  </Item>
                ) : null}
              </PageRows>
            </PageSection>
          ) : null}

          {canManage ? (
            <PageSection
              description="尚未使用的邀请链接。过期或已使用的链接会自动失效。"
              title={`待接受的邀请 · ${data.invites.length}`}
            >
              {data.invites.length ? (
                <PageRows>
                  {data.invites.map((invite, index) => (
                    <div key={invite.id}>
                      {index > 0 ? <Separator /> : null}
                      <Item size="sm">
                        <ItemMedia variant="icon">
                          <IconMail className="size-4" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>
                            {invite.email
                              ? `邀请 ${invite.email}`
                              : "通用邀请链接"}
                          </ItemTitle>
                          <ItemDescription>
                            {ORG_ROLE_LABELS[invite.role]} ·{" "}
                            {invite.expired
                              ? "已过期"
                              : expiryText(invite.expiresAt)}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions className="shrink-0">
                          <Button
                            disabled={busy === `revoke:${invite.id}`}
                            onClick={() =>
                              void run(`revoke:${invite.id}`, async () => {
                                await revokeInvite(
                                  data.organization.id,
                                  invite.id,
                                );
                                await refresh();
                                toast.success("邀请链接已作废");
                              })
                            }
                            size="sm"
                            type="button"
                            variant="ghost"
                          >
                            {"作废"}
                          </Button>
                        </ItemActions>
                      </Item>
                    </div>
                  ))}
                </PageRows>
              ) : (
                <PageEmpty>{"没有待接受的邀请。"}</PageEmpty>
              )}
            </PageSection>
          ) : null}
        </>
      )}
    </PageShell>
  );
}
