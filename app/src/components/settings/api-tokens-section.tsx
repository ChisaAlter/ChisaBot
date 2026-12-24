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
import {
  EXTERNAL_API_BASE_PATH,
  EXTERNAL_API_MCP_PATH,
  EXTERNAL_API_SCOPE_INFO,
  EXTERNAL_API_SCOPES,
  type ExternalApiScope,
  type ExternalApiTokenListResponse,
  type ExternalApiTokenStatus,
  type ExternalApiTokenView,
} from "../../../../shared/external-api";

const TOKEN_QUERY_KEY = ["api-tokens"] as const;

type ExpiryOption = "30" | "90" | "365" | "never";

const EXPIRY_ITEMS: readonly { id: ExpiryOption; label: string }[] = [
  { id: "30", label: "30 天" },
  { id: "90", label: "90 天" },
  { id: "365", label: "1 年" },
  { id: "never", label: "永不过期" },
];

const STATUS_LABEL: Record<ExternalApiTokenStatus, string> = {
  active: "有效",
  expired: "已过期",
  revoked: "已撤销",
};

const STATUS_TONE: Record<ExternalApiTokenStatus, "ok" | "warn" | "danger"> = {
  active: "ok",
  expired: "warn",
  revoked: "danger",
};

function formatTime(value: string | null): string {
  if (!value) return "从未";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}

async function fetchTokens(): Promise<ExternalApiTokenListResponse> {
  const response = await client("/api/settings/api-tokens", {
    fallback: "无法读取 API 令牌列表。",
  });
  return (await response.json()) as ExternalApiTokenListResponse;
}

export function ApiTokensSection() {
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
        fallback: "创建 API 令牌失败。",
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
        title: `撤销「${token.name}」？`,
        description:
          "使用这枚令牌的 CLI、脚本和 MCP 客户端会立刻失去访问权限。此操作不可恢复。",
        confirmLabel: "撤销令牌",
        destructive: true,
      });
      if (!ok) return;
      await client(`/api/settings/api-tokens/${encodeURIComponent(token.id)}`, {
        method: "DELETE",
        fallback: "撤销 API 令牌失败。",
      });
      await queryClient.invalidateQueries({ queryKey: TOKEN_QUERY_KEY });
      toast.success("已撤销 API 令牌");
    },
    { errorToast: (error) => error.message },
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const restUrl = `${origin}${EXTERNAL_API_BASE_PATH}`;
  const mcpUrl = `${origin}${EXTERNAL_API_MCP_PATH}`;
  const cliLogin = `bun bin/chisabot.ts login --url ${origin} --token <token>`;
  const cliSend = `bun bin/chisabot.ts chat send --agent <botId> "你好"`;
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
            {"新建令牌"}
          </Button>
        }
        description="用 API 令牌从 CLI、脚本或 MCP 客户端访问 ChisaBot。令牌按最小权限授权，可设置过期时间并随时撤销。"
        settingItem="api-tokens.tokens"
        title="API 令牌"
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
                {"重试"}
              </Button>
            }
            description={status.error.message}
            title="API 令牌列表暂时无法读取"
          />
        ) : (
          <>
            {status.data.enabled ? null : (
              <PageRows className="mb-4" data-testid="api-tokens-disabled">
                <Item size="sm">
                  <ItemContent>
                    <ItemTitle className="flex flex-wrap items-center gap-2">
                      <span>{"外部 API 未启用"}</span>
                      <StatusPill tone="warn">{"默认关闭"}</StatusPill>
                    </ItemTitle>
                    <p className="text-muted-foreground text-sm">
                      {
                        "服务端设置 CHISABOT_EXTERNAL_API=1 并重启后，/api/v1 与 /api/mcp 才会响应。现在创建的令牌会保留，启用后即可使用。"
                      }
                    </p>
                  </ItemContent>
                </Item>
              </PageRows>
            )}
            {status.data.tokens.length === 0 ? (
              <PageEmpty>
                {"还没有 API 令牌。点击右上角「新建令牌」创建第一枚。"}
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
                          {STATUS_LABEL[token.status]}
                        </StatusPill>
                        <span className="font-mono text-muted-foreground text-xs">
                          {`${token.prefix}…`}
                        </span>
                      </ItemTitle>
                      <p className="text-muted-foreground text-sm">
                        {`权限：${token.scopes.join("、") || "无"} · 创建：${formatTime(token.createdAt)} · 过期：${token.expiresAt ? formatTime(token.expiresAt) : "永不过期"} · 最近使用：${formatTime(token.lastUsedAt)}`}
                      </p>
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      {token.status === "active" ? (
                        <Button
                          aria-label={`撤销令牌 ${token.name}`}
                          disabled={revokeAction.state === "pending"}
                          onClick={() => void revokeAction.run(token)}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <IconTrash className="size-4" />
                          {"撤销"}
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
        description="CLI 与 MCP 客户端使用同一枚 Bearer 令牌。请把令牌保存在安全位置，不要提交到仓库。"
        settingItem="api-tokens.connect"
        title="接入信息"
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
            title="CLI 登录"
          />
          <SettingsRow
            description={
              <span className="block break-all font-mono text-xs">
                {cliSend}
              </span>
            }
            icon={IconTerminal2}
            kind="control"
            title="CLI 发送消息"
          />
        </PageRows>
        <div className="mt-3 flex flex-wrap gap-2">
          <CopyButton size="sm" value={restUrl} variant="outline">
            {"复制 REST 地址"}
          </CopyButton>
          <CopyButton size="sm" value={mcpUrl} variant="outline">
            {"复制 MCP 地址"}
          </CopyButton>
        </div>
      </PageSection>

      <SettingsDialog
        className="max-w-lg"
        description={
          createdSecret
            ? "令牌明文只显示这一次，关闭后无法再次查看。"
            : "令牌按所选权限访问 ChisaBot，并代表你本人操作。"
        }
        dirty={Boolean(!createdSecret && (name.trim() || scopes.length > 0))}
        footer={
          createdSecret ? (
            <>
              <CopyButton value={createdSecret}>{"复制令牌"}</CopyButton>
              <Button
                onClick={() => {
                  resetCreate();
                  setCreateOpen(false);
                }}
                type="button"
              >
                {"完成"}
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
                {"取消"}
              </Button>
              <Button
                disabled={!validCreate}
                feedback={{
                  pending: "创建中…",
                  success: "已创建",
                  error: "创建失败",
                }}
                state={createAction.state}
                type="submit"
              >
                {"创建令牌"}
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
        title={createdSecret ? "令牌已创建" : "新建 API 令牌"}
      >
        {createdSecret ? (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="api-token-secret">{"令牌明文"}</FieldLabel>
              <Input
                className="font-mono"
                data-private=""
                id="api-token-secret"
                readOnly
                value={createdSecret}
              />
              <FieldDescription>
                {createdToken
                  ? `名称：${createdToken.name} · 权限：${createdToken.scopes.join("、")} · 过期：${createdToken.expiresAt ? formatTime(createdToken.expiresAt) : "永不过期"}`
                  : "请立即复制并妥善保存。"}
              </FieldDescription>
            </Field>
          </FieldGroup>
        ) : (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="api-token-name">{"名称"}</FieldLabel>
              <Input
                id="api-token-name"
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：CI 脚本、个人 CLI"
                value={name}
              />
              <FieldDescription>
                {"用于在列表里辨认这枚令牌的用途。"}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{"权限范围"}</FieldLabel>
              <div className="flex flex-col gap-2">
                {EXTERNAL_API_SCOPES.map((scope) => {
                  const checked = scopes.includes(scope);
                  const info = EXTERNAL_API_SCOPE_INFO[scope];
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
                          {`${info.label} (${scope})`}
                        </span>
                        <span className="block text-muted-foreground text-xs">
                          {info.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <FieldDescription>
                {"只勾选实际需要的权限。未勾选的端点会返回 403。"}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{"有效期"}</FieldLabel>
              <SettingsTabs
                ariaLabel="令牌有效期"
                items={EXPIRY_ITEMS.map((item) => ({
                  id: item.id,
                  label: item.label,
                  testId: `api-token-expiry-${item.id}`,
                }))}
                onChange={setExpiry}
                value={expiry}
              />
              <FieldDescription>
                {"到期后令牌自动失效，需要重新创建。"}
              </FieldDescription>
            </Field>
          </FieldGroup>
        )}
      </SettingsDialog>
    </>
  );
}
