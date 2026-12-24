import {
  IconApi,
  IconKey,
  IconPlus,
  IconTerminal2,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SettingsDialog,
  SettingsRow,
  SettingsTabs,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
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
  ItemTitle,
} from "@/components/ui/item";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { client } from "@/lib/client";
import { getLocale, type MessageKey, t, useT } from "@/lib/i18n";
import {
  EXTERNAL_API_BASE_PATH,
  EXTERNAL_API_MCP_PATH,
  EXTERNAL_API_SCOPES,
  type ExternalApiScope,
  type ExternalApiTokenListResponse,
  type ExternalApiTokenStatus,
  type ExternalApiTokenView,
} from "../../../../shared/external-api";

const TOKEN_QUERY_KEY = ["api-tokens"] as const;

type ExpiryOption = "30" | "90" | "365" | "never";

const EXPIRY_ITEMS: readonly { id: ExpiryOption; labelKey: MessageKey }[] = [
  { id: "30", labelKey: "apiTokens.expiry30" },
  { id: "90", labelKey: "apiTokens.expiry90" },
  { id: "365", labelKey: "apiTokens.expiry365" },
  { id: "never", labelKey: "apiTokens.neverExpires" },
];

const STATUS_LABEL: Record<ExternalApiTokenStatus, MessageKey> = {
  active: "apiTokens.statusActive",
  expired: "apiTokens.statusExpired",
  revoked: "apiTokens.statusRevoked",
};

const STATUS_TONE: Record<ExternalApiTokenStatus, "ok" | "warn" | "danger"> = {
  active: "ok",
  expired: "warn",
  revoked: "danger",
};

function formatTime(value: string | null): string {
  if (!value) return t("apiTokens.neverUsed");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(getLocale(), { hour12: false });
}

async function fetchTokens(): Promise<ExternalApiTokenListResponse> {
  const response = await client("/api/settings/api-tokens", {
    fallback: t("apiTokens.loadFailed"),
  });
  return (await response.json()) as ExternalApiTokenListResponse;
}

export function ApiTokensSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: TOKEN_QUERY_KEY,
    queryFn: fetchTokens,
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ExternalApiScope[]>([
    "conversations:read",
    "conversations:write",
  ]);
  const [expiry, setExpiry] = useState<ExpiryOption>("90");
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<ExternalApiTokenView | null>(
    null,
  );

  const resetCreate = () => {
    setName("");
    setScopes(["conversations:read", "conversations:write"]);
    setExpiry("90");
    setCreatedSecret(null);
    setCreatedToken(null);
    createAction.reset();
  };

  const createAction = useAsyncAction(
    async () => {
      const response = await client("/api/settings/api-tokens", {
        method: "POST",
        body: {
          name: name.trim(),
          scopes,
          expiresInDays: expiry === "never" ? null : Number(expiry),
        },
        fallback: t("apiTokens.createFailed"),
      });
      const payload = (await response.json()) as {
        token: ExternalApiTokenView;
        secret: string;
      };
      setCreatedSecret(payload.secret);
      setCreatedToken(payload.token);
      await queryClient.invalidateQueries({ queryKey: TOKEN_QUERY_KEY });
    },
    { errorToast: (error) => error.message },
  );

  const revokeAction = useAsyncAction(
    async (token: ExternalApiTokenView) => {
      const ok = await confirmDialog({
        title: t("apiTokens.revokeTitle", { name: token.name }),
        description: t("apiTokens.revokeDesc"),
        confirmLabel: t("apiTokens.revokeConfirm"),
        destructive: true,
      });
      if (!ok) return;
      await client(`/api/settings/api-tokens/${encodeURIComponent(token.id)}`, {
        method: "DELETE",
        fallback: t("apiTokens.revokeFailed"),
      });
      await queryClient.invalidateQueries({ queryKey: TOKEN_QUERY_KEY });
      toast.success(t("apiTokens.revoked"));
    },
    { errorToast: (error) => error.message },
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const restUrl = `${origin}${EXTERNAL_API_BASE_PATH}`;
  const mcpUrl = `${origin}${EXTERNAL_API_MCP_PATH}`;
  const cliLogin = `bun bin/chisabot.ts login --url ${origin} --token <token>`;
  const cliSend = `bun bin/chisabot.ts chat send --agent <botId> "${t("apiTokens.cliHello")}"`;
  const validCreate = name.trim().length > 0 && scopes.length > 0;

  return (
    <>
      <PageSection
        action={
          <Button
            onClick={() => {
              resetCreate();
              setCreateOpen(true);
            }}
            size="sm"
            type="button"
          >
            <IconPlus className="size-4" />
            {t("apiTokens.newToken")}
          </Button>
        }
        description={t("apiTokens.tokensSectionDesc")}
        settingItem="api-tokens.tokens"
        title={t("apiTokens.tokensSectionTitle")}
      >
        {status.isPending ? (
          <PageSkeleton rows={2} />
        ) : status.isError ? (
          <ErrorCard
            action={
              <Button
                className="mt-2"
                onClick={() => void status.refetch()}
                size="sm"
                variant="outline"
              >
                {t("common.retry")}
              </Button>
            }
            description={status.error.message}
            title={t("apiTokens.listLoadFailedTitle")}
          />
        ) : (
          <>
            {status.data.enabled ? null : (
              <PageRows className="mb-4" data-testid="api-tokens-disabled">
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle className="flex flex-wrap items-center gap-2">
                      <span>{t("apiTokens.disabledTitle")}</span>
                      <StatusPill tone="warn">{t("apiTokens.disabledBadge")}</StatusPill>
                    </ItemTitle>
                    <p className="text-muted-foreground text-sm">
                      {t("apiTokens.disabledDesc")}
                    </p>
                  </ItemContent>
                </Item>
              </PageRows>
            )}
            {status.data.tokens.length === 0 ? (
              <PageEmpty>
                {t("apiTokens.empty")}
              </PageEmpty>
            ) : (
              <PageRows data-testid="api-tokens-list">
                {status.data.tokens.map((token) => (
                  <Item key={token.id} size="sm">
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-2">
                        <IconKey className="size-4 opacity-70" />
                        <span>{token.name}</span>
                        <StatusPill dot tone={STATUS_TONE[token.status]}>
                          {t(STATUS_LABEL[token.status])}
                        </StatusPill>
                        <span className="font-mono text-muted-foreground text-xs">
                          {`${token.prefix}…`}
                        </span>
                      </ItemTitle>
                      <p className="text-muted-foreground text-sm">
                        {t("apiTokens.tokenMeta", {
                          scopes:
                            token.scopes.join(", ") || t("apiTokens.none"),
                          created: formatTime(token.createdAt),
                          expires: token.expiresAt
                            ? formatTime(token.expiresAt)
                            : t("apiTokens.neverExpires"),
                          lastUsed: formatTime(token.lastUsedAt),
                        })}
                      </p>
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      {token.status === "active" ? (
                        <Button
                          aria-label={t("apiTokens.revokeAria", { name: token.name })}
                          disabled={revokeAction.state === "pending"}
                          onClick={() => void revokeAction.run(token)}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <IconTrash className="size-4" />
                          {t("apiTokens.revoke")}
                        </Button>
                      ) : null}
                    </ItemActions>
                  </Item>
                ))}
              </PageRows>
            )}
          </>
        )}
      </PageSection>

      <PageSection
        description={t("apiTokens.connectDesc")}
        settingItem="api-tokens.connect"
        title={t("apiTokens.connectTitle")}
      >
        <PageRows data-testid="api-tokens-endpoints">
          <SettingsRow
            description={restUrl}
            icon={IconApi}
            kind="control"
            title="REST / SSE API"
          />
          <SettingsRow
            description={mcpUrl}
            icon={IconTerminal2}
            kind="control"
            title="MCP Streamable HTTP"
          />
          <SettingsRow
            description={
              <span className="block break-all font-mono text-xs">
                {cliLogin}
              </span>
            }
            icon={IconTerminal2}
            kind="control"
            title={t("apiTokens.cliLogin")}
          />
          <SettingsRow
            description={
              <span className="block break-all font-mono text-xs">
                {cliSend}
              </span>
            }
            icon={IconTerminal2}
            kind="control"
            title={t("apiTokens.cliSend")}
          />
        </PageRows>
        <div className="mt-3 flex flex-wrap gap-2">
          <CopyButton size="sm" value={restUrl} variant="outline">
            {t("apiTokens.copyRest")}
          </CopyButton>
          <CopyButton size="sm" value={mcpUrl} variant="outline">
            {t("apiTokens.copyMcp")}
          </CopyButton>
        </div>
      </PageSection>

      <SettingsDialog
        className="max-w-lg"
        description={
          createdSecret
            ? t("apiTokens.secretOnceDesc")
            : t("apiTokens.createDesc")
        }
        dirty={Boolean(!createdSecret && (name.trim() || scopes.length > 0))}
        footer={
          createdSecret ? (
            <>
              <CopyButton value={createdSecret}>{t("apiTokens.copyToken")}</CopyButton>
              <Button
                onClick={() => {
                  resetCreate();
                  setCreateOpen(false);
                }}
                type="button"
              >
                {t("apiTokens.done")}
              </Button>
            </>
          ) : (
            <>
              <Button
                onClick={() => {
                  resetCreate();
                  setCreateOpen(false);
                }}
                type="button"
                variant="ghost"
              >
                {t("common.cancel")}
              </Button>
              <Button
                disabled={!validCreate}
                feedback={{
                  pending: t("apiTokens.creating"),
                  success: t("apiTokens.created"),
                  error: t("apiTokens.createFailedShort"),
                }}
                state={createAction.state}
                type="submit"
              >
                {t("apiTokens.createToken")}
              </Button>
            </>
          )
        }
        onOpenChange={(next) => {
          if (!next) {
            resetCreate();
            setCreateOpen(false);
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (createdSecret) return;
          if (validCreate && createAction.state !== "pending") {
            void createAction.run();
          }
        }}
        open={createOpen}
        title={createdSecret ? t("apiTokens.createdTitle") : t("apiTokens.createTitle")}
      >
        {createdSecret ? (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="api-token-secret">{t("apiTokens.secretLabel")}</FieldLabel>
              <Input
                className="font-mono"
                data-private=""
                id="api-token-secret"
                readOnly
                value={createdSecret}
              />
              <FieldDescription>
                {createdToken
                  ? t("apiTokens.secretMeta", {
                      name: createdToken.name,
                      scopes: createdToken.scopes.join(", "),
                      expires: createdToken.expiresAt
                        ? formatTime(createdToken.expiresAt)
                        : t("apiTokens.neverExpires"),
                    })
                  : t("apiTokens.secretHint")}
              </FieldDescription>
            </Field>
          </FieldGroup>
        ) : (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="api-token-name">{t("apiTokens.nameLabel")}</FieldLabel>
              <Input
                id="api-token-name"
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("apiTokens.namePlaceholder")}
                value={name}
              />
              <FieldDescription>
                {t("apiTokens.nameDesc")}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{t("apiTokens.scopesLabel")}</FieldLabel>
              <div className="flex flex-col gap-2">
                {EXTERNAL_API_SCOPES.map((scope) => {
                  const checked = scopes.includes(scope);
                  const scopeLabel = t(
                    `apiTokens.scope.${scope}.label` as MessageKey,
                  );
                  const scopeDescription = t(
                    `apiTokens.scope.${scope}.description` as MessageKey,
                  );
                  return (
                    <label
                      className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/60 p-2.5"
                      key={scope}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) => {
                          setScopes((prev) =>
                            next
                              ? [...new Set([...prev, scope])]
                              : prev.filter((item) => item !== scope),
                          );
                        }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-sm">
                          {`${scopeLabel} (${scope})`}
                        </span>
                        <span className="block text-muted-foreground text-xs">
                          {scopeDescription}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <FieldDescription>
                {t("apiTokens.scopesDesc")}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{t("apiTokens.expiryLabel")}</FieldLabel>
              <SettingsTabs
                ariaLabel={t("apiTokens.expiryAria")}
                items={EXPIRY_ITEMS.map((item) => ({
                  id: item.id,
                  label: t(item.labelKey),
                  testId: `api-token-expiry-${item.id}`,
                }))}
                onChange={setExpiry}
                value={expiry}
              />
              <FieldDescription>
                {t("apiTokens.expiryDesc")}
              </FieldDescription>
            </Field>
          </FieldGroup>
        )}
      </SettingsDialog>
    </>
  );
}
