import { IconKey, IconPlug, IconPlus } from "@tabler/icons-react";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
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
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  type CredentialFormValues,
  credentialFormSchema,
} from "@/lib/credentials/form";
import {
  createCredentialMutationOptions,
  revokeCredentialMutationOptions,
} from "@/lib/credentials/mutations";
import {
  type CredentialStatus,
  credentialListQueryOptions,
} from "@/lib/credentials/queries";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/admin/credentials")({
  head: () => pageHead("模型密钥"),
  component: CredentialsPage,
});

const KIND_LABELS: Record<"model" | "connector", string> = {
  model: "模型",
  connector: "连接器",
};

function CredentialsPage() {
  const [adding, setAdding] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const queryClient = useQueryClient();
  const credentials = useQuery(credentialListQueryOptions());
  const createCredential = useMutation(
    createCredentialMutationOptions(queryClient),
  );
  const revokeCredential = useMutation(
    revokeCredentialMutationOptions(queryClient),
  );

  const defaultValues: CredentialFormValues = {
    kind: "model",
    provider: "",
    keyId: "",
    plaintext: "",
  };

  const form = useForm({
    defaultValues,
    validators: { onSubmit: credentialFormSchema },
    onSubmit: async ({ value }) => {
      await createCredential.mutateAsync({ ...value, metadata: {} });
      form.reset();
      toast.success("已保存部署凭据");
      setAdding(false);
    },
  });

  async function handleRevoke(credential: CredentialStatus) {
    const ok = await confirmDialog({
      title: `撤销凭据「${credential.provider} / ${credential.keyId}」？`,
      description: "撤销后引用此密钥 ID 的模型或连接器将无法继续鉴权。",
      confirmLabel: "撤销",
      destructive: true,
    });
    if (!ok) return;
    try {
      await revokeCredential.mutateAsync(credential.id);
      toast.success("凭据已撤销");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "撤销凭据失败");
    }
  }

  const allCredentials = credentials.data ?? [];
  const activeCount = allCredentials.filter((item) => !item.revokedAt).length;
  const revokedCount = allCredentials.length - activeCount;
  const visibleCredentials = showRevoked
    ? allCredentials
    : allCredentials.filter((item) => !item.revokedAt);

  return (
    <PageShell
      action={
        <Button onClick={() => setAdding(true)} size="sm">
          <IconPlus />
          {"添加密钥"}
        </Button>
      }
      backButton={{ label: "模型", linkProps: { to: "/admin/models" } }}
      description={
        <>
          凭据为只写存储，保存后不再显示原文。常规聊天模型、接口地址和 API Key 可在
          <Link
            className="text-foreground underline underline-offset-4"
            to="/admin/models"
          >
            模型设置
          </Link>
          中配置。
        </>
      }
      title="模型密钥"
    >
      <SettingsDialog
        description="为此次部署持有，一旦保存后不再显示。"
        dirty={form.state.isDirty}
        error={
          createCredential.error
            ? "无法保存凭据，请检查填写内容后重试。"
            : null
        }
        footer={
          <>
            <Button
              onClick={() => setAdding(false)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <form.Subscribe
              selector={(state) => [state.canSubmit, state.isSubmitting]}
            >
              {([canSubmit, isSubmitting]) => (
                <Button
                  disabled={!canSubmit}
                  feedback="save"
                  loading={Boolean(isSubmitting)}
                  mutation={createCredential}
                  size="sm"
                  type="submit"
                >
                  {"保存凭证"}
                </Button>
              )}
            </form.Subscribe>
          </>
        }
        onOpenChange={(nextOpen) => {
          setAdding(nextOpen);
          if (!nextOpen) form.reset();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
        open={adding}
        title="添加密钥"
      >
        <div className="space-y-4">
          <FieldGroup className="sm:grid sm:grid-cols-2">
            <form.Field name="kind">
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                const valueLabel =
                  KIND_LABELS[field.state.value as "model" | "connector"] ??
                  "模型";
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>{"类型"}</FieldLabel>
                    <Select
                      onValueChange={(value) =>
                        field.handleChange(value as "model" | "connector")
                      }
                      value={field.state.value}
                    >
                      <SelectTrigger
                        aria-invalid={isInvalid}
                        className="w-full"
                        id={field.name}
                      >
                        <SelectValue>{valueLabel}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="model">{"模型"}</SelectItem>
                          <SelectItem value="connector">{"连接器"}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    {isInvalid ? (
                      <FieldError errors={field.state.meta.errors} />
                    ) : null}
                  </Field>
                );
              }}
            </form.Field>

            <form.Field name="provider">
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>{"提供者"}</FieldLabel>
                    <Input
                      aria-invalid={isInvalid}
                      id={field.name}
                      name={field.name}
                      onBlur={field.handleBlur}
                      onChange={(event) =>
                        field.handleChange(event.target.value)
                      }
                      placeholder="OpenAI"
                      value={field.state.value}
                    />
                    {isInvalid ? (
                      <FieldError errors={field.state.meta.errors} />
                    ) : null}
                  </Field>
                );
              }}
            </form.Field>

            <form.Field name="keyId">
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>{"密钥 ID"}</FieldLabel>
                    <Input
                      aria-invalid={isInvalid}
                      id={field.name}
                      name={field.name}
                      onBlur={field.handleBlur}
                      onChange={(event) =>
                        field.handleChange(event.target.value)
                      }
                      placeholder="例如：prod-default"
                      value={field.state.value}
                    />
                    {isInvalid ? (
                      <FieldError errors={field.state.meta.errors} />
                    ) : null}
                  </Field>
                );
              }}
            </form.Field>

            <form.Field name="plaintext">
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>{"密钥"}</FieldLabel>
                    <SecretInput
                      aria-invalid={isInvalid}
                      className="font-mono"
                      id={field.name}
                      name={field.name}
                      onBlur={field.handleBlur}
                      onChange={(event) =>
                        field.handleChange(event.target.value)
                      }
                      value={field.state.value}
                    />
                    {isInvalid ? (
                      <FieldError errors={field.state.meta.errors} />
                    ) : null}
                  </Field>
                );
              }}
            </form.Field>
          </FieldGroup>

          <form.Subscribe
            selector={(state) => [
              state.values.kind,
              state.values.provider,
              state.values.keyId,
            ]}
          >
            {([kind, provider, keyId]) =>
              liveCredentialFor(credentials.data, kind, provider, keyId) ? (
                <p className="text-amber-600 text-sm dark:text-amber-500">
                  {"此密钥已持有活跃凭证。保存会替换它，被替换的会被撤销。"}
                </p>
              ) : null
            }
          </form.Subscribe>
        </div>
      </SettingsDialog>

      <PageSection
        action={
          revokedCount > 0 ? (
            <div className="flex items-center gap-2 text-muted-foreground text-xs">
              <span>{`显示已撤销（${revokedCount}）`}</span>
              <Switch
                aria-label="显示已撤销凭据"
                checked={showRevoked}
                onCheckedChange={setShowRevoked}
              />
            </div>
          ) : undefined
        }
        settingItem="credentials.list"
        title="已配置的凭据"
      >
        {credentials.isPending ? (
          <PageSkeleton rows={3} />
        ) : credentials.error ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void credentials.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            title="无法加载凭据。"
          />
        ) : visibleCredentials.length === 0 ? (
          <PageEmpty>
            {revokedCount > 0 && !showRevoked
              ? "当前没有活跃凭据，可开启右上角「显示已撤销」查看历史记录。"
              : "未配置凭据，点击右上角「添加密钥」登记供模型或连接器按密钥 ID 引用的静态凭证。"}
          </PageEmpty>
        ) : (
          <PageRows>
            {visibleCredentials.map((credential) => {
              const revoked = Boolean(credential.revokedAt);
              const kindText =
                credential.kind === "connector" ? "连接器" : "模型";
              return (
                <SettingsRow
                  actions={
                    revoked ? null : (
                      <Button
                        disabled={revokeCredential.isPending}
                        onClick={() => void handleRevoke(credential)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {"撤销"}
                      </Button>
                    )
                  }
                  badge={
                    <StatusPill tone={revoked ? "danger" : "ok"}>
                      {revoked ? "已撤销" : "活跃"}
                    </StatusPill>
                  }
                  description={
                    <span className="font-mono text-xs" data-private="">
                      {`${kindText} · 密钥 ID：${credential.keyId}`}
                    </span>
                  }
                  icon={credential.kind === "connector" ? IconPlug : IconKey}
                  key={credential.id}
                  kind="control"
                  title={credential.provider}
                />
              );
            })}
          </PageRows>
        )}
      </PageSection>
    </PageShell>
  );
}

/**
 * The live credential a key already holds, if it holds one.
 */
function liveCredentialFor(
  credentials: CredentialStatus[] | undefined,
  kind: unknown,
  provider: unknown,
  keyId: unknown,
): CredentialStatus | undefined {
  if (!provider || !keyId) return undefined;
  return credentials?.find(
    (credential) =>
      credential.revokedAt === null &&
      credential.kind === kind &&
      credential.provider === provider &&
      credential.keyId === keyId,
  );
}
