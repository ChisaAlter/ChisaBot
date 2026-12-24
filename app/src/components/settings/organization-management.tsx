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
import { type MessageKey, useT } from "@/lib/i18n";
import {
  acceptInvite,
  type CreatedInvite,
  inviteMember,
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

const ROLE_LABEL_KEYS: Record<OrgRole, MessageKey> = {
  owner: "org.role.owner",
  admin: "org.role.admin",
  member: "org.role.member",
  viewer: "org.role.viewer",
};

const ROLE_DESCRIPTION_KEYS: Record<OrgRole, MessageKey> = {
  owner: "org.roleDesc.owner",
  admin: "org.roleDesc.admin",
  member: "org.roleDesc.member",
  viewer: "org.roleDesc.viewer",
};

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

function expiryText(iso: string, t: ReturnType<typeof useT>): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return t("org.expiry.unknown");
  const hours = Math.max(0, (at - Date.now()) / 3_600_000);
  if (hours < 1) return t("org.expiry.underHour");
  if (hours < 48) return t("org.expiry.hours", { count: Math.round(hours) });
  return t("org.expiry.days", { count: Math.round(hours / 24) });
}

export function OrganizationManagement({
  title,
  description,
  inviteToken,
  onInviteAccepted,
  variant = "settings",
}: {
  title?: string;
  description?: string;
  inviteToken?: string;
  onInviteAccepted?: () => void;
  variant?: "settings" | "admin";
}) {
  const t = useT();
  const resolvedTitle = title ?? t("org.title");
  const resolvedDescription =
    description ??
    (variant === "admin" ? t("org.adminDescription") : t("org.description"));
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
      toast.error(
        error instanceof Error ? error.message : t("org.actionFailed"),
      );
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
      toast.success(t("org.invite.created"));
    });
  }

  async function changeRole(userId: string, role: OrgRole) {
    if (!data) return;
    await run(`role:${userId}`, async () => {
      await updateMemberRole(data.organization.id, userId, role);
      await refresh();
      toast.success(t("org.role.changed", { role: t(ROLE_LABEL_KEYS[role]) }));
    });
  }

  async function remove(userId: string, label: string) {
    if (!data) return;
    const ok = await confirmDialog({
      title: t("org.remove.title", { label }),
      description: t("org.remove.description"),
      confirmLabel: t("org.remove.confirm"),
      destructive: true,
    });
    if (!ok) return;
    await run(`remove:${userId}`, async () => {
      await removeMember(data.organization.id, userId);
      await refresh();
      toast.success(t("org.removed", { label }));
    });
  }

  async function saveOrganizationName() {
    if (!data) return;
    const name = orgName.trim();
    if (!name) {
      toast.error(t("org.name.empty"));
      return;
    }
    await run("org-name", async () => {
      await updateOrganization(data.organization.id, name);
      await refresh();
      toast.success(t("org.name.saved"));
    });
  }

  async function accept(token: string) {
    await run("accept", async () => {
      const accepted = await acceptInvite(token);
      await refresh();
      await queryClient.invalidateQueries({
        queryKey: currentUserQueryOptions().queryKey,
      });
      toast.success(t("org.joined", { name: accepted.organization.name }));
      onInviteAccepted?.();
    });
  }

  return (
    <PageShell description={resolvedDescription} title={resolvedTitle}>
      {inviteToken ? (
        <PageSection
          description={t("org.accept.description")}
          title={t("org.accept.title")}
        >
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconMail className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{t("org.accept.received")}</ItemTitle>
                <ItemDescription>{t("org.accept.note")}</ItemDescription>
              </ItemContent>
              <ItemActions className="shrink-0">
                <Button
                  disabled={busy === "accept"}
                  onClick={() => void accept(inviteToken)}
                  size="sm"
                  type="button"
                >
                  {busy === "accept"
                    ? t("org.accept.joining")
                    : t("org.accept.button")}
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
              {t("org.retry")}
            </Button>
          }
          description={organization.error.message}
          title={t("org.loadError.title")}
        />
      ) : !data ? (
        <PageEmpty>{t("org.unavailable")}</PageEmpty>
      ) : (
        <>
          <PageSection
            description={t("org.info.description")}
            title={t("org.info.title")}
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
                      {t(ROLE_LABEL_KEYS[data.membership.role])}
                    </StatusPill>
                  </ItemTitle>
                  <ItemDescription>
                    {t(ROLE_DESCRIPTION_KEYS[data.membership.role])}
                  </ItemDescription>
                </ItemContent>
                {canManageOrganization ? (
                  <ItemActions className="shrink-0">
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label={t("org.name.aria")}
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
                        {t("org.name.save")}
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
                ? t("org.members.description.manage")
                : t("org.members.description.readonly")
            }
            title={t("org.members.title", { count: data.members.length })}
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
                            {t(ROLE_LABEL_KEYS[member.role])}
                          </StatusPill>
                          {isSelf ? (
                            <StatusPill tone="accent">
                              {t("org.member.you")}
                            </StatusPill>
                          ) : null}
                        </ItemTitle>
                        <ItemDescription>
                          {member.email}
                          {member.lastSignedInAt
                            ? t("org.member.lastSignedIn", {
                                time: new Date(
                                  member.lastSignedInAt,
                                ).toLocaleString(),
                              })
                            : t("org.member.neverSignedIn")}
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
                                aria-label={t("org.member.roleAria", {
                                  label,
                                })}
                                className="h-8 w-28"
                                disabled={
                                  busy === `role:${member.userId}` ||
                                  isLastOwner
                                }
                              >
                                <SelectValue>
                                  {t(ROLE_LABEL_KEYS[member.role])}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {ALL_ROLES.map((role) => (
                                  <SelectItem
                                    disabled={role === "owner" && isLastOwner}
                                    key={role}
                                    value={role}
                                  >
                                    {t(ROLE_LABEL_KEYS[role])}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              aria-label={t("org.member.removeAria", {
                                label,
                              })}
                              disabled={
                                busy === `remove:${member.userId}` ||
                                isSelf ||
                                isLastOwner
                              }
                              onClick={() => void remove(member.userId, label)}
                              size="icon-sm"
                              title={
                                isSelf
                                  ? t("org.member.cannotRemoveSelf")
                                  : isLastOwner
                                    ? t("org.member.keepOwner")
                                    : t("org.member.remove")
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
              description={t("org.invites.description")}
              title={t("org.invites.title")}
            >
              <PageRows>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconUserPlus className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{t("org.invite.generate.title")}</ItemTitle>
                    <ItemDescription>
                      {t("org.invite.generate.note")}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label={t("org.invite.emailAria")}
                        className="w-52"
                        onChange={(event) => setInviteEmail(event.target.value)}
                        placeholder={t("org.invite.emailPlaceholder")}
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
                          aria-label={t("org.invite.roleAria")}
                          className="h-8 w-28"
                        >
                          <SelectValue>
                            {t(ROLE_LABEL_KEYS[inviteRole])}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ASSIGNABLE_ROLES.map((role) => (
                            <SelectItem key={role} value={role}>
                              {t(ROLE_LABEL_KEYS[role])}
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
                        {busy === "invite"
                          ? t("org.invite.generating")
                          : t("org.invite.generate.button")}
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
                      <ItemTitle>{t("org.invite.created.title")}</ItemTitle>
                      <ItemDescription>
                        {createdInvite.invite.email
                          ? t("org.invite.created.emailOnly", {
                              email: createdInvite.invite.email,
                            })
                          : ""}
                        {t(ROLE_LABEL_KEYS[createdInvite.invite.role])} ·{" "}
                        {expiryText(createdInvite.invite.expiresAt, t)}
                      </ItemDescription>
                      <Input
                        aria-label={t("org.invite.linkAria")}
                        className="mt-2 font-mono text-xs"
                        readOnly
                        value={createdInvite.url}
                      />
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <CopyButton size="sm" value={createdInvite.url}>
                        {t("org.invite.copy")}
                      </CopyButton>
                    </ItemActions>
                  </Item>
                ) : null}
              </PageRows>
            </PageSection>
          ) : null}

          {canManage ? (
            <PageSection
              description={t("org.pending.description")}
              title={t("org.pending.title", { count: data.invites.length })}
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
                              ? t("org.pending.email", { email: invite.email })
                              : t("org.pending.generic")}
                          </ItemTitle>
                          <ItemDescription>
                            {t(ROLE_LABEL_KEYS[invite.role])} ·{" "}
                            {invite.expired
                              ? t("org.pending.expired")
                              : expiryText(invite.expiresAt, t)}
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
                                toast.success(t("org.pending.revoked"));
                              })
                            }
                            size="sm"
                            type="button"
                            variant="ghost"
                          >
                            {t("org.pending.revoke")}
                          </Button>
                        </ItemActions>
                      </Item>
                    </div>
                  ))}
                </PageRows>
              ) : (
                <PageEmpty>{t("org.pending.empty")}</PageEmpty>
              )}
            </PageSection>
          ) : null}
        </>
      )}
    </PageShell>
  );
}
