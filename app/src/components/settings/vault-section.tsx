import {
  IconBrandGithub,
  IconDots,
  IconKey,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SecretInput,
  SettingsDialog,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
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
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { agoText } from "@/lib/im";
import {
  deleteVaultSecret,
  saveVaultSecret,
  vaultKeys,
  vaultQueryOptions,
} from "@/lib/vault";
import {
  VAULT_DOMAIN,
  VAULT_NAME,
  type VaultSecretView,
} from "../../../../shared/vault";

export const VAULT_SECURITY_NOTE =
  "API 密钥、令牌这类机器人要用、但不该看到的东西。服务器加密保存，机器人看不到明文，只在服务器上替换进发往允许域名的请求，聊天记录里永远不会出现。";

/** 可内嵌在「账号连接 → 密钥」标签页或独立「设置 → 密钥」页中的保险箱列表（CB-095）。 */
export function VaultSection({ embedded = false }: { embedded?: boolean }) {
  const list = useQuery(vaultQueryOptions());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<{
    open: boolean;
    secret: VaultSecretView | null;
  }>({ open: false, secret: null });
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(new Set());
  const secrets = (list.data ?? []).filter(
    (secret) => !hiddenIds.has(secret.id),
  );
  async function remove(secret: VaultSecretView) {
    const ok = await confirmDialog({
      title: `删除「${secret.label}」？`,
      description:
        "删除后机器人不能再用它调用接口。值不会保留，删除不能撤销；需要时再添加一次。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    setHiddenIds((prev) => {
      const next = new Set(prev);
      next.add(secret.id);
      return next;
    });
    try {
      await deleteVaultSecret(secret.id);
      await queryClient.invalidateQueries({ queryKey: vaultKeys.all });
      toast.success(`已删除「${secret.label}」`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
    } finally {
      setHiddenIds((prev) => {
        if (!prev.has(secret.id)) return prev;
        const next = new Set(prev);
        next.delete(secret.id);
        return next;
      });
    }
  }

  const body = list.isPending ? (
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
      title="保险箱暂时无法读取"
    />
  ) : secrets.length ? (
    <PageSection title={`我的密钥 · ${secrets.length}`}>
      <PageRows>
        {secrets.map((secret, index) => (
          <div key={secret.id}>
            {index > 0 ? <Separator /> : null}
            <Item size="sm">
              <ItemMedia variant="icon">
                {secret.managedBy ? (
                  <IconBrandGithub className="size-4" />
                ) : (
                  <IconKey className="size-4" />
                )}
              </ItemMedia>
              <ItemContent>
                <button
                  className="block w-full rounded-sm text-left outline-none"
                  onClick={() =>
                    secret.managedBy
                      ? void navigate({ to: "/settings/connected-accounts" })
                      : setDialog({ open: true, secret })
                  }
                  title={
                    secret.managedBy ? "在 账号连接 → GitHub 里管理" : undefined
                  }
                  type="button"
                >
                  <ItemTitle className="flex flex-wrap items-center gap-2">
                    <span>{secret.label}</span>
                    <StatusPill tone="neutral">{`{{secret:${secret.name}}}`}</StatusPill>
                    {secret.hint ? (
                      <StatusPill tone="neutral">{`末四位 ${secret.hint}`}</StatusPill>
                    ) : null}
                  </ItemTitle>
                  <ItemDescription>
                    {`${secret.managedBy ? "由 账号连接 → GitHub 管理 · " : ""}可用于 ${secret.domains.join("、")} · ${secret.lastUsedAt ? `${agoText(secret.lastUsedAt)}用过` : "还没用过"}`}
                  </ItemDescription>
                </button>
              </ItemContent>
              {secret.managedBy ? null : (
                <ItemActions className="shrink-0">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          aria-label={`「${secret.label}」的更多操作`}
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
                      className="glass-pop w-[180px] p-1.5"
                    >
                      <DropdownMenuItem
                        className="glass-mi"
                        onClick={() => setDialog({ open: true, secret })}
                      >
                        <IconPencil className="size-[18px] shrink-0 opacity-80" />
                        <span className="min-w-0 flex-1">{"编辑…"}</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator className="glass-sep" />
                      <DropdownMenuItem
                        className="glass-mi is-danger"
                        onClick={() => void remove(secret)}
                      >
                        <IconTrash className="size-[18px] shrink-0 opacity-80" />
                        <span className="min-w-0 flex-1">{"删除…"}</span>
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
  ) : (
    <PageEmpty>
      {"保险箱是空的。点右上角「添加密钥」，或者等机器人需要时在聊天里填。"}
    </PageEmpty>
  );

  if (embedded) {
    return (
      <section
        aria-label="API 密钥与令牌"
        className="mt-8"
        data-testid="connected-accounts-vault"
      >
        <SecretDialog
          onOpenChange={(open) =>
            setDialog((current) => ({ ...current, open }))
          }
          open={dialog.open}
          secret={dialog.secret}
        />
        <div className="mb-3 flex items-center justify-between gap-3 px-2">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">{"API 密钥与令牌"}</h2>
            <p className="text-xs text-muted-foreground">
              {VAULT_SECURITY_NOTE}
            </p>
          </div>
          <Button
            onClick={() => setDialog({ open: true, secret: null })}
            size="sm"
          >
            <IconPlus />
            {"添加密钥"}
          </Button>
        </div>
        {body}
      </section>
    );
  }

  return (
    <>
      <SecretDialog
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        open={dialog.open}
        secret={dialog.secret}
      />
      <PageShell
        action={
          <Button
            onClick={() => setDialog({ open: true, secret: null })}
            size="sm"
          >
            <IconPlus />
            {"添加密钥"}
          </Button>
        }
        description={`${VAULT_SECURITY_NOTE} 机器人需要时会在聊天里弹一张安全输入卡片。网站登录和 GitHub 在「账号连接」里。`}
        title="密钥"
      >
        {body}
      </PageShell>
    </>
  );
}

function SecretDialog({
  open,
  secret,
  onOpenChange,
}: {
  open: boolean;
  secret: VaultSecretView | null;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: "",
    label: "",
    domains: "",
    value: "",
  });
  const domains = form.domains
    .split(/[\s,，、]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const domainsOk =
    domains.length > 0 && domains.every((d) => VAULT_DOMAIN.test(d));
  const valid =
    VAULT_NAME.test(form.name) &&
    form.label.trim() &&
    domainsOk &&
    (secret || form.value.trim());
  const closeTimerRef = useRef<number | null>(null);
  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);
  const save = useAsyncAction(
    async () => {
      await saveVaultSecret({
        name: form.name,
        label: form.label,
        domains,
        value: form.value.trim() ? form.value : null,
      });
      setForm((current) => ({ ...current, value: "" }));
      await queryClient.invalidateQueries({ queryKey: vaultKeys.all });
      clearCloseTimer();
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        onOpenChange(false);
      }, 600);
    },
    { errorToast: (error) => error.message },
  );
  const resetSave = save.reset;
  useExternalConnection(
    open
      ? `${secret ? objectConnectionKey(secret) : "new"}:${objectConnectionKey(resetSave)}`
      : false,
    () => {
      clearCloseTimer();
      setForm(
        secret
          ? {
              name: secret.name,
              label: secret.label,
              domains: secret.domains.join(", "),
              value: "",
            }
          : { name: "", label: "", domains: "", value: "" },
      );
      resetSave();
      return clearCloseTimer;
    },
  );
  const dirty = Boolean(
    open &&
      save.state !== "success" &&
      (secret
        ? form.label !== secret.label ||
          form.domains !== secret.domains.join(", ") ||
          form.value.trim().length > 0
        : form.name.trim() ||
          form.label.trim() ||
          form.domains.trim() ||
          form.value.trim()),
  );
  return (
    <SettingsDialog
      className="max-w-lg"
      description={"值保存后谁也看不到，包括你自己；要换就填一个新值。"}
      dirty={dirty}
      footer={
        <>
          <Button
            disabled={save.state === "pending"}
            onClick={() => {
              if (save.state === "pending") return;
              clearCloseTimer();
              onOpenChange(false);
            }}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!valid}
            feedback="save"
            state={save.state}
            type="submit"
          >
            {"保存"}
          </Button>
        </>
      }
      onOpenChange={(next) => {
        if (!next) {
          if (save.state === "pending") return;
          clearCloseTimer();
          resetSave();
        }
        onOpenChange(next);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && save.state !== "pending") void save.run();
      }}
      open={open}
      title={secret ? `编辑「${secret.label}」` : "添加密钥"}
    >
      <FieldGroup>
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <Field className="min-w-0">
            <FieldLabel className="whitespace-nowrap" htmlFor="vault-label">
              <span className="shrink-0" data-label-text>
                {"名称"}
              </span>
              <span className="font-normal text-xs text-muted-foreground">
                {"必填"}
              </span>
            </FieldLabel>
            <Input
              id="vault-label"
              maxLength={60}
              onChange={(event) =>
                setForm({ ...form, label: event.target.value })
              }
              placeholder={"OpenAI API 密钥"}
              value={form.label}
            />
          </Field>
          <Field className="min-w-0">
            <FieldLabel className="whitespace-nowrap" htmlFor="vault-name">
              <span className="shrink-0" data-label-text>
                {"引用名"}
              </span>
              <span className="font-normal text-xs text-muted-foreground">
                {secret ? "不能改" : "必填"}
              </span>
            </FieldLabel>
            <Input
              className="font-mono"
              disabled={Boolean(secret)}
              id="vault-name"
              maxLength={40}
              onChange={(event) =>
                setForm({
                  ...form,
                  name: event.target.value
                    .toLowerCase()
                    .replace(/[^a-z0-9_-]/g, "_"),
                })
              }
              placeholder={"openai_key"}
              value={form.name}
            />
            <FieldDescription>{"小写字母、数字、_ -"}</FieldDescription>
          </Field>
        </div>
        <Field className="min-w-0">
          <FieldLabel className="whitespace-nowrap" htmlFor="vault-domains">
            <span className="shrink-0" data-label-text>
              {"只允许发往"}
            </span>
          </FieldLabel>
          <Input
            className="font-mono"
            id="vault-domains"
            onChange={(event) =>
              setForm({ ...form, domains: event.target.value })
            }
            placeholder={"api.openai.com"}
            value={form.domains}
          />
          <FieldDescription>
            {form.domains && !domainsOk
              ? "域名格式不对，例如 api.openai.com 或 *.example.com。"
              : "域名，多个用逗号隔开；子域名写 *.example.com。"}
          </FieldDescription>
        </Field>
        <Field className="min-w-0">
          <FieldLabel className="whitespace-nowrap" htmlFor="vault-value">
            <span className="shrink-0" data-label-text>
              {"值"}
            </span>
            <span className="font-normal text-xs text-muted-foreground">
              {secret ? "已保存，留空不改" : "必填"}
            </span>
          </FieldLabel>
          <SecretInput
            className="font-mono"
            data-1p-ignore
            id="vault-value"
            onChange={(event) =>
              setForm({ ...form, value: event.target.value })
            }
            placeholder={
              secret
                ? `已保存${secret.hint ? `（末四位 ${secret.hint}）` : ""}`
                : "粘贴密钥"
            }
            value={form.value}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}
