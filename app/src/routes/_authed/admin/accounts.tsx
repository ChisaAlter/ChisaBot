import {
  IconDots,
  IconDownload,
  IconKey,
  IconLink,
  IconLock,
  IconMail,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconTrash,
  IconUser,
  IconUserPlus,
  IconUserShield,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { AdminQuotaSection } from "@/components/settings/admin-quota-section";
import {
  SecretInput,
  SettingsDialog,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Card, ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  accountKeys,
  accountsQueryOptions,
  createAccount,
  createInvite,
  deleteAccount,
  expiresText,
  exportAccountDataAsAdmin,
  type GatewayAccount,
  type GatewayInvite,
  lastSeenText,
  resetAccount,
  revokeInvite,
  setAccountDisabled,
  setAccountEmail,
  setAccountPassword,
  setAccountRole,
  setInvitesEnabled,
  setPasswordResetEnabled,
} from "@/lib/accounts";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { useRetainedValue } from "@/lib/motion";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/admin/accounts")({
  head: () => pageHead("账号管理"),
  // CB-096：多用户与管理员账号管理默认开启；仅当显式配置 CHISABOT_ACCOUNTS_UI=0 时隐藏。
  beforeLoad: async ({ context }) => {
    const capabilities = await context.queryClient
      .ensureQueryData(deploymentCapabilitiesQueryOptions())
      .catch(() => null);
    if (capabilities?.accountsUi === false)
      throw redirect({ to: "/settings", replace: true });
  },
  component: AccountsPage,
});

/**
 * 设置 → 管理 → 账号（CB-040 / CB-096，DESIGN.md §65）：多用户管理与管理员账户体系。
 * 支持直接创建账号（普通成员 / 管理员）、生成一次性邀请链接、角色升降级、直接改密或发重置链接、停用与恢复。
 * 每个账号的机器人、对话、个人记忆、密钥、设备独立隔离；管理员统一配置的公共知识库、全局技能与默认 MCP 全员共享。
 */
function AccountsPage() {
  const list = useQuery(accountsQueryOptions());
  const queryClient = useQueryClient();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [passwordTarget, setPasswordTarget] = useState<GatewayAccount | null>(
    null,
  );
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [emailTarget, setEmailTarget] = useState<GatewayAccount | null>(null);
  const [link, setLink] = useState<{
    title: string;
    url: string;
    expiresAt: number;
  } | null>(null);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: accountKeys.all });

  function notifyAccountSync(message: string, synced: boolean) {
    if (synced) {
      toast.success(message);
      return;
    }
    toast.info(`${message}，应用侧权限同步重试中`);
  }
  async function toggle(account: GatewayAccount) {
    if (!account.disabled) {
      const ok = await confirmDialog({
        title: `停用「${account.displayName}」？`,
        description:
          "停用后他立刻退出所有设备（网页、PC、手机），也不能再登录。他的机器人和数据都保留，随时可以恢复。",
        confirmLabel: "停用",
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      const result = await setAccountDisabled(account.id, !account.disabled);
      await refresh();
      notifyAccountSync(
        account.disabled
          ? `已恢复「${account.displayName}」`
          : `已停用「${account.displayName}」`,
        result.synced,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }
  async function toggleRole(account: GatewayAccount) {
    const nextRole = account.role === "admin" ? "user" : "admin";
    const ok = await confirmDialog({
      title:
        nextRole === "admin"
          ? `将「${account.displayName}」设为管理员？`
          : `将「${account.displayName}」改为普通成员？`,
      description:
        nextRole === "admin"
          ? "管理员可以管理所有账号、模型、公共知识库、全局技能和插件与 MCP 配置。"
          : "改为普通成员后，他将不再拥有后台管理权限，但自己的机器人、对话和数据不受影响。",
      confirmLabel: nextRole === "admin" ? "设为管理员" : "改为普通成员",
    });
    if (!ok) return;
    try {
      const result = await setAccountRole(account.id, nextRole);
      await refresh();
      notifyAccountSync(
        nextRole === "admin"
          ? `已将「${account.displayName}」设为管理员`
          : `已将「${account.displayName}」改为普通成员`,
        result.synced,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }
  async function reset(account: GatewayAccount) {
    const ok = await confirmDialog({
      title: `给「${account.displayName}」重置密码？`,
      description:
        "会生成一个 24 小时内有效的链接，发给他，他打开后设新密码；设好后旧密码和所有已登录的设备都会失效。",
      confirmLabel: "生成链接",
    });
    if (!ok) return;
    try {
      const invite = await resetAccount(account.id);
      await refresh();
      setLink({
        title: `「${account.displayName}」的重置密码链接`,
        url: invite.url,
        expiresAt: invite.expiresAt,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }
  async function remove(account: GatewayAccount) {
    const ok = await confirmDialog({
      title: `删除账号「${account.displayName}」？`,
      description:
        "他会立刻退出、不能再登录，账号名可以重新使用。他在 ChisaBot 里的机器人和对话不会被删除（只是没人能再登录看到）。不能撤销。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    try {
      const result = await deleteAccount(account.id);
      await refresh();
      notifyAccountSync(`已删除「${account.displayName}」`, result.synced);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  }
  async function exportData(account: GatewayAccount) {
    if (exportingId) return;
    setExportingId(account.id);
    try {
      const blob = await exportAccountDataAsAdmin(account.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `chisabot-export-${account.username}-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success(`已开始下载「${account.displayName}」的数据导出。`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出失败");
    } finally {
      setExportingId(null);
    }
  }
  async function changeInvites(enabled: boolean) {
    try {
      await setInvitesEnabled(enabled);
      await refresh();
      toast.success(
        enabled ? "已允许添加新成员" : "已关闭添加新成员，已有成员照常使用",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }
  async function changePasswordReset(enabled: boolean) {
    try {
      await setPasswordResetEnabled(enabled);
      await refresh();
      toast.success(
        enabled
          ? "已允许成员自助找回密码"
          : "已关闭自助找回密码，成员需联系管理员生成重置链接",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }
  async function revoke(invite: GatewayInvite) {
    try {
      await revokeInvite(invite.id);
      await refresh();
      toast.success("链接已作废");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  const data = list.data;
  const accounts = data?.available ? data.accounts : [];
  const invites = data?.available ? data.invites : [];
  const invitesEnabled = data?.available ? data.invitesEnabled : false;
  const passwordResetEnabled = data?.available
    ? data.passwordResetEnabled
    : false;
  const smtpConfigured = data?.available ? data.smtpConfigured : false;
  const nameOf = (id: string | null) =>
    accounts.find((a) => a.id === id)?.displayName ?? "账号";
  return (
    <>
      <CreateAccountDialog
        onCreated={(account) => {
          void refresh();
          setCreateOpen(false);
          toast.success(
            `已创建${account.role === "admin" ? "管理员" : "成员"}账号「${account.displayName}」`,
          );
        }}
        onOpenChange={setCreateOpen}
        open={createOpen}
      />
      <InviteDialog
        onCreated={(invite) => {
          void refresh();
          setInviteOpen(false);
          setLink({
            title: invite.role === "admin" ? "管理员邀请链接" : "邀请链接",
            url: invite.url,
            expiresAt: invite.expiresAt,
          });
        }}
        onOpenChange={setInviteOpen}
        open={inviteOpen}
      />
      <PasswordDialog
        account={passwordTarget}
        onOpenChange={(open) => (open ? null : setPasswordTarget(null))}
        onSaved={(account) => {
          void refresh();
          setPasswordTarget(null);
          toast.success(`已修改「${account.displayName}」的密码`);
        }}
      />
      <EmailDialog
        account={emailTarget}
        onOpenChange={(open) => (open ? null : setEmailTarget(null))}
        onSaved={(account) => {
          void refresh();
          setEmailTarget(null);
          toast.success(`已更新「${account.displayName}」的邮箱`);
        }}
      />
      <LinkDialog
        link={link}
        onOpenChange={(open) => (open ? null : setLink(null))}
      />
      <PageShell
        action={
          data?.available ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={!invitesEnabled}
                onClick={() => setCreateOpen(true)}
                size="sm"
                title={
                  invitesEnabled ? undefined : "先在下方打开「允许添加新成员」"
                }
                variant="outline"
              >
                <IconUserPlus />
                {"新建账号"}
              </Button>
              <Button
                disabled={!invitesEnabled}
                onClick={() => setInviteOpen(true)}
                size="sm"
                title={
                  invitesEnabled ? undefined : "先在下方打开「允许添加新成员」"
                }
              >
                <IconPlus />
                {"邀请成员"}
              </Button>
            </div>
          ) : null
        }
        description="创建账号或发送一次性邀请。每个成员的对话、记忆、密钥和设备相互隔离。"
        title="账号"
      >
        {list.isPending ? (
          <PageSkeleton rows={2} />
        ) : list.isError ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void list.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            description={list.error.message}
            title="账号列表暂时无法读取"
          />
        ) : !data?.available ? (
          <PageEmpty>{data?.reason ?? "不可用"}</PageEmpty>
        ) : (
          <>
            <PageSection settingItem="accounts.create-account" title="新成员">
              <PageRows>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconUserPlus className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{"允许添加新成员"}</ItemTitle>
                    <ItemDescription>
                      {invitesEnabled
                        ? "已开启：可以新建账号和发邀请链接。不用时建议关掉。"
                        : "已关闭（默认）：不能新建账号，也不能发邀请链接，已有成员照常使用。"}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <Switch
                      aria-label="允许添加新成员"
                      checked={invitesEnabled}
                      onCheckedChange={(value) => void changeInvites(!!value)}
                    />
                  </ItemActions>
                </Item>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconKey className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{"允许自助找回密码"}</ItemTitle>
                    <ItemDescription>
                      {smtpConfigured
                        ? passwordResetEnabled
                          ? "已开启：成员可在登录页输入账号名，通过邮箱接收一次性重置链接。"
                          : "已关闭（默认）：成员忘记密码时需联系管理员生成重置链接。"
                        : "未配置邮件服务（smtp）：即使开启，成员也无法自助收取链接，仍需管理员生成重置链接。"}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <Switch
                      aria-label="允许自助找回密码"
                      checked={passwordResetEnabled}
                      onCheckedChange={(value) =>
                        void changePasswordReset(!!value)
                      }
                    />
                  </ItemActions>
                </Item>
              </PageRows>
            </PageSection>
            <PageSection title={`账号 · ${accounts.length}`}>
              <PageRows>
                {accounts.map((account, index) => (
                  <div key={account.id}>
                    {index > 0 ? <Separator /> : null}
                    <Item size="sm">
                      <ItemMedia variant="icon">
                        {account.role === "admin" ? (
                          <IconUserShield className="size-4" />
                        ) : (
                          <IconUser className="size-4" />
                        )}
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle className="flex flex-wrap items-center gap-2">
                          <span>{account.displayName}</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {account.username}
                          </span>
                          <StatusPill
                            tone={
                              account.role === "admin" ? "accent" : "neutral"
                            }
                          >
                            {account.role === "admin" ? "管理员" : "普通成员"}
                          </StatusPill>
                          {account.disabled ? (
                            <StatusPill tone="neutral">{"已停用"}</StatusPill>
                          ) : null}
                          {account.totpEnabled ? (
                            <StatusPill tone="accent">{"2FA"}</StatusPill>
                          ) : null}
                          {account.id === data.me ? (
                            <StatusPill tone="accent">{"你"}</StatusPill>
                          ) : null}
                        </ItemTitle>
                        <ItemDescription>
                          {account.builtin
                            ? "内置管理员 · 在服务器配置里改密码"
                            : lastSeenText(account.lastLoginAt)}
                          {account.email ? ` · ${account.email}` : ""}
                        </ItemDescription>
                      </ItemContent>
                      {account.builtin ? null : (
                        <ItemActions className="shrink-0">
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={
                                <Button
                                  aria-label={`「${account.displayName}」的更多操作`}
                                  size="icon-sm"
                                  title={"更多操作"}
                                  type="button"
                                  variant="ghost"
                                />
                              }
                            >
                              <IconDots className="size-4" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="glass-pop w-[210px] p-1.5"
                            >
                              <DropdownMenuItem
                                className="glass-mi"
                                onClick={() => setPasswordTarget(account)}
                              >
                                <IconLock className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {"直接修改密码…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="glass-mi"
                                onClick={() => setEmailTarget(account)}
                              >
                                <IconMail className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {"修改邮箱…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="glass-mi"
                                onClick={() => void reset(account)}
                              >
                                <IconKey className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {"重置密码链接…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="glass-mi"
                                onClick={() => void toggleRole(account)}
                              >
                                {account.role === "admin" ? (
                                  <IconUser className="size-[18px] shrink-0 opacity-80" />
                                ) : (
                                  <IconUserShield className="size-[18px] shrink-0 opacity-80" />
                                )}
                                <span className="min-w-0 flex-1">
                                  {account.role === "admin"
                                    ? "改为普通成员…"
                                    : "设为管理员…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="glass-mi"
                                onClick={() => void toggle(account)}
                              >
                                {account.disabled ? (
                                  <IconPlayerPlay className="size-[18px] shrink-0 opacity-80" />
                                ) : (
                                  <IconPlayerPause className="size-[18px] shrink-0 opacity-80" />
                                )}
                                <span className="min-w-0 flex-1">
                                  {account.disabled ? "恢复" : "停用…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="glass-mi"
                                disabled={exportingId === account.id}
                                onClick={() => void exportData(account)}
                              >
                                <IconDownload className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {exportingId === account.id
                                    ? "正在导出…"
                                    : "导出数据…"}
                                </span>
                              </DropdownMenuItem>
                              <DropdownMenuSeparator className="glass-sep" />
                              <DropdownMenuItem
                                className="glass-mi is-danger"
                                onClick={() => void remove(account)}
                              >
                                <IconTrash className="size-[18px] shrink-0 opacity-80" />
                                <span className="min-w-0 flex-1">
                                  {"删除账号…"}
                                </span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </ItemActions>
                      )}
                    </Item>
                  </div>
                ))}
              </PageRows>
            </PageSection>
            <PageSection
              description="链接只能用一次，过期自动失效。还没用的可以在这里作废。"
              title={`未使用的链接 · ${invites.length}`}
            >
              {invites.length ? (
                <PageRows>
                  {invites.map((invite, index) => (
                    <div key={invite.id}>
                      {index > 0 ? <Separator /> : null}
                      <Item size="sm">
                        <ItemMedia variant="icon">
                          <IconLink className="size-4" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>
                            {invite.kind === "reset"
                              ? `重置密码 · ${nameOf(invite.accountId)}`
                              : `${invite.role === "admin" ? "邀请管理员" : "邀请成员"}${invite.note ? ` · ${invite.note}` : ""}`}
                          </ItemTitle>
                          <ItemDescription>
                            {expiresText(invite.expiresAt)}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions className="shrink-0">
                          <Button
                            onClick={() => void revoke(invite)}
                            size="sm"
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
                <PageEmpty>{"没有未使用的链接。"}</PageEmpty>
              )}
            </PageSection>
          </>
        )}
        <AdminQuotaSection gatewayAccounts={accounts} />
        <PageSection
          description="成员自助导出/删除入口，以及管理员只读导出。"
          title="用户数据导出与删除"
        >
          <Card className="space-y-2 p-4 text-sm">
            <p>
              {
                "成员可在「设置 → 账号与数据」自助导出 JSON 备份或永久删除账号；删除会清理其机器人、会话、记忆、技能、定时任务、凭据与设备，审计日志按保留策略保留。"
              }
            </p>
            <p className="text-muted-foreground">
              {
                "管理员可在上方账号菜单选择「导出数据」下载该成员的数据副本（只读，写入审计事件 account.data_exported）。为避免误删，管理后台不提供直接删除他人数据的按钮；请让成员自助删除，或按数据保留文档由部署者处理。"
              }
            </p>
            <div className="flex flex-wrap gap-3">
              <Link
                className="underline underline-offset-2"
                to="/settings/account"
              >
                {"前往「账号与数据」"}
              </Link>
              <a
                className="underline underline-offset-2"
                href="https://github.com/ChisaAlter/ChisaBot/blob/main/docs/data-retention.md"
                rel="noreferrer"
                target="_blank"
              >
                {"数据保留与账号删除说明"}
              </a>
            </div>
          </Card>
        </PageSection>
      </PageShell>
    </>
  );
}

function CreateAccountDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (account: GatewayAccount) => void;
}) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const create = useAsyncAction(
    async () => {
      const account = await createAccount({
        username: username.trim(),
        displayName: displayName.trim() || undefined,
        email: email.trim() || undefined,
        password,
        role,
      });
      window.setTimeout(() => onCreated(account), 300);
    },
    { errorToast: (error) => error.message },
  );
  const resetCreate = create.reset;
  useExternalConnection(open ? objectConnectionKey(resetCreate) : false, () => {
    setUsername("");
    setDisplayName("");
    setEmail("");
    setPassword("");
    setRole("user");
    resetCreate();
  });
  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "直接为团队成员或管理员创建登录账号。创建后对方即可使用账号名与密码登录。"
      }
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!username.trim() || password.length < 8}
            feedback="create"
            state={create.state}
            type="submit"
          >
            {"创建账号"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (create.state !== "pending") void create.run();
      }}
      open={open}
      title={"新建账号"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="create-account-username">{"账号名"}</FieldLabel>
          <Input
            autoComplete="off"
            id="create-account-username"
            maxLength={32}
            onChange={(event) => setUsername(event.target.value)}
            placeholder={"例如：xiaoming"}
            required
            value={username}
          />
          <FieldDescription>{"必填，2–32 个字符"}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="create-account-display-name">
            {"显示名称"}
          </FieldLabel>
          <Input
            autoComplete="off"
            id="create-account-display-name"
            maxLength={32}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder={"例如：小明"}
            value={displayName}
          />
          <FieldDescription>{"可选，留空同账号名"}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="create-account-email">{"邮箱"}</FieldLabel>
          <Input
            autoComplete="off"
            id="create-account-email"
            maxLength={320}
            onChange={(event) => setEmail(event.target.value)}
            placeholder={"例如：xiaoming@example.com"}
            type="email"
            value={email}
          />
          <FieldDescription>
            {"可选，用于自助找回密码和接收通知"}
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="create-account-password">
            {"初始密码"}
          </FieldLabel>
          <SecretInput
            id="create-account-password"
            minLength={8}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={"至少 8 位密码"}
            required
            value={password}
          />
          <FieldDescription>{"必填，至少 8 位"}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel>{"角色权限"}</FieldLabel>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["user", "普通成员"],
                ["admin", "管理员"],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                onClick={() => setRole(value)}
                size="sm"
                type="button"
                variant={role === value ? "default" : "outline"}
              >
                {label}
              </Button>
            ))}
          </div>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function PasswordDialog({
  account,
  onOpenChange,
  onSaved,
}: {
  account: GatewayAccount | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (account: GatewayAccount) => void;
}) {
  const [password, setPassword] = useState("");
  const retainedAccount = useRetainedValue(account);
  const save = useAsyncAction(
    async () => {
      if (!account) return;
      const updated = await setAccountPassword(account.id, password);
      window.setTimeout(() => onSaved(updated), 300);
    },
    { errorToast: (error) => error.message },
  );
  const resetSave = save.reset;
  useExternalConnection(
    account
      ? `${objectConnectionKey(account)}:${objectConnectionKey(resetSave)}`
      : false,
    () => {
      setPassword("");
      resetSave();
    },
  );
  return (
    <SettingsDialog
      className="max-w-md"
      description={
        "直接为该账号设置新密码。保存后，该账号在所有已登录设备上的会话将立即失效。"
      }
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={password.length < 8}
            feedback="save"
            state={save.state}
            type="submit"
          >
            {"保存密码"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (save.state !== "pending") void save.run();
      }}
      open={!!account}
      title={
        retainedAccount
          ? `修改「${retainedAccount.displayName}」的密码`
          : "修改密码"
      }
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="account-new-password">{"新密码"}</FieldLabel>
          <SecretInput
            id="account-new-password"
            minLength={8}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={"输入新密码（至少 8 位）"}
            required
            value={password}
          />
          <FieldDescription>{"至少 8 位"}</FieldDescription>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function EmailDialog({
  account,
  onOpenChange,
  onSaved,
}: {
  account: GatewayAccount | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (account: GatewayAccount) => void;
}) {
  const [email, setEmail] = useState("");
  const retainedAccount = useRetainedValue(account);
  const save = useAsyncAction(
    async () => {
      if (!account) return;
      const updated = await setAccountEmail(account.id, email.trim() || null);
      window.setTimeout(() => onSaved(updated), 300);
    },
    { errorToast: (error) => error.message },
  );
  const resetSave = save.reset;
  useExternalConnection(
    account
      ? `${objectConnectionKey(account)}:${objectConnectionKey(resetSave)}`
      : false,
    () => {
      setEmail(account?.email ?? "");
      resetSave();
    },
  );
  return (
    <SettingsDialog
      className="max-w-md"
      description={
        "邮箱用于自助找回密码。留空表示不设置邮箱，成员忘记密码时需由管理员生成重置链接。"
      }
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button feedback="save" state={save.state} type="submit">
            {"保存邮箱"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (save.state !== "pending") void save.run();
      }}
      open={!!account}
      title={
        retainedAccount
          ? `修改「${retainedAccount.displayName}」的邮箱`
          : "修改邮箱"
      }
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="account-email">{"邮箱"}</FieldLabel>
          <Input
            autoComplete="off"
            id="account-email"
            maxLength={320}
            onChange={(event) => setEmail(event.target.value)}
            placeholder={"例如：xiaoming@example.com"}
            type="email"
            value={email}
          />
          <FieldDescription>{"可选，留空即清除邮箱"}</FieldDescription>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (invite: {
    url: string;
    expiresAt: number;
    role?: "admin" | "user";
  }) => void;
}) {
  const [note, setNote] = useState("");
  const [hours, setHours] = useState(72);
  const [role, setRole] = useState<"user" | "admin">("user");
  const create = useAsyncAction(
    async () => {
      const invite = await createInvite({
        note: note.trim() || undefined,
        hours,
        role,
      });
      window.setTimeout(() => onCreated(invite), 400);
    },
    { errorToast: (error) => error.message },
  );
  const resetCreate = create.reset;
  useExternalConnection(open ? objectConnectionKey(resetCreate) : false, () => {
    setNote("");
    setHours(72);
    setRole("user");
    resetCreate();
  });
  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "生成一个一次性链接发给对方。他打开后自己设账号名和密码，登录后会有一个自己的「助手」机器人。"
      }
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button feedback="create" state={create.state} type="submit">
            {"生成链接"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (create.state !== "pending") void create.run();
      }}
      open={open}
      title={"邀请成员"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="invite-note">{"备注"}</FieldLabel>
          <Input
            id="invite-note"
            maxLength={32}
            onChange={(event) => setNote(event.target.value)}
            placeholder={"例如：小明"}
            value={note}
          />
          <FieldDescription>{"可选，只有你看得到"}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel>{"角色权限"}</FieldLabel>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["user", "普通成员"],
                ["admin", "管理员"],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                onClick={() => setRole(value)}
                size="sm"
                type="button"
                variant={role === value ? "default" : "outline"}
              >
                {label}
              </Button>
            ))}
          </div>
        </Field>
        <Field>
          <FieldLabel>{"有效期"}</FieldLabel>
          <div className="flex flex-wrap gap-2">
            {[
              [24, "1 天"],
              [72, "3 天"],
              [168, "7 天"],
            ].map(([value, label]) => (
              <Button
                key={value}
                onClick={() => setHours(value as number)}
                size="sm"
                type="button"
                variant={hours === value ? "default" : "outline"}
              >
                {label}
              </Button>
            ))}
          </div>
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function LinkDialog({
  link,
  onOpenChange,
}: {
  link: { title: string; url: string; expiresAt: number } | null;
  onOpenChange: (open: boolean) => void;
}) {
  const retainedLink = useRetainedValue(link);
  return (
    <SettingsDialog
      className="max-w-lg"
      description={`复制下面的链接发给他（微信、QQ 都行）。只能用一次，${retainedLink ? expiresText(retainedLink.expiresAt) : ""}。关掉这个窗口后就看不到完整链接了。`}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"完成"}
          </Button>
          <CopyButton value={retainedLink?.url ?? ""}>{"复制链接"}</CopyButton>
        </>
      }
      onOpenChange={onOpenChange}
      open={Boolean(link)}
      title={retainedLink?.title ?? ""}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="invite-link-readonly">{"一次性链接"}</FieldLabel>
          <Input
            aria-label={"链接"}
            className="font-mono"
            id="invite-link-readonly"
            onFocus={(event) => event.currentTarget.select()}
            readOnly
            value={retainedLink?.url ?? ""}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}
