import {
  IconBrandGithub,
  IconDots,
  IconExternalLink,
  IconKey,
  IconPlugConnectedX,
  IconRefresh,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  GITHUB_NEW_TOKEN_URL,
  type GithubConnectionView,
} from "../../../../shared/github";
import {
  PageRows,
  PageSection,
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
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { ErrorCard } from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import {
  checkGithub,
  connectGithub,
  disconnectGithub,
  formatGithubConnectedPrompt,
  githubKeys,
  githubQueryOptions,
} from "@/lib/github";
import { agoText } from "@/lib/im";

const KIND_TEXT: Record<GithubConnectionView["tokenKind"], string> = {
  "fine-grained": "Fine-grained 令牌",
  classic: "Classic 令牌",
  oauth: "OAuth 令牌",
  other: "令牌",
};

/**
 * 设置 → 账号连接 → GitHub（DESIGN.md §53）。
 * 连接 = 贴一个 GitHub 令牌：服务器先用它读一次 /user，成功才加密存进保险箱（保留名 github）。值从不回显。
 */
export function GithubConnectionSection() {
  const status = useQuery(githubQueryOptions());
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const connection = status.data ?? null;
  const check = useAsyncAction(
    async () => {
      const next = await checkGithub();
      queryClient.setQueryData(githubKeys.all, next);
      if (next.status === "invalid") throw new Error("令牌已失效，请更换");
    },
    { errorToast: (error) => error.message },
  );
  async function disconnect() {
    const ok = await confirmDialog({
      title: "断开 GitHub？",
      description:
        "令牌会从服务器上删除，机器人不能再读写你的 GitHub。GitHub 那边的令牌不会自动作废，不再用的话请到 GitHub 设置里删除。",
      confirmLabel: "断开",
      destructive: true,
    });
    if (!ok) return;
    try {
      await disconnectGithub();
      queryClient.setQueryData(githubKeys.all, null);
      await queryClient.invalidateQueries({ queryKey: ["vault"] });
      toast.success("已断开 GitHub");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "断开失败");
    }
  }

  return (
    <PageSection
      description="机器人可以读你的仓库、Issue、PR 和文件；建 Issue、评论、建 PR 之前都会在聊天里先问你。"
      title="GitHub"
    >
      <GithubTokenDialog
        onOpenChange={setOpen}
        open={open}
        replacing={Boolean(connection)}
      />
      {status.isPending ? (
        <PageSkeleton rows={1} />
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
          title="GitHub 连接暂时无法读取"
        />
      ) : connection ? (
        <PageRows data-testid="github-connection">
          <Item size="sm">
            <ItemMedia>
              {connection.avatarUrl ? (
                <img
                  alt=""
                  className="gh-avatar"
                  decoding="async"
                  height={40}
                  referrerPolicy="no-referrer"
                  src={connection.avatarUrl}
                  width={40}
                />
              ) : (
                <span className="gh-mark">
                  <IconBrandGithub className="size-5" />
                </span>
              )}
            </ItemMedia>
            <ItemContent>
              <ItemTitle className="flex flex-wrap items-center gap-2">
                <span>{connection.name || connection.login}</span>
                <span className="font-mono text-xs text-muted-foreground">{`@${connection.login}`}</span>
                <StatusPill
                  dot
                  tone={connection.status === "ok" ? "ok" : "danger"}
                >
                  {connection.status === "ok" ? "已连接" : "令牌已失效"}
                </StatusPill>
                <StatusPill tone="neutral">
                  {KIND_TEXT[connection.tokenKind]}
                </StatusPill>
                {connection.hint ? (
                  <StatusPill tone="neutral">{`末四位 ${connection.hint}`}</StatusPill>
                ) : null}
              </ItemTitle>
              <ItemDescription>
                {`${agoText(connection.checkedAt)}检查过 · 写操作每次都先问你`}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="shrink-0">
              {connection.status === "invalid" ? (
                <Button onClick={() => setOpen(true)} size="sm" type="button">
                  {"更换令牌"}
                </Button>
              ) : (
                <Button
                  className="gh-check"
                  feedback={{
                    pending: "检查中…",
                    success: "正常",
                    error: "检查失败",
                  }}
                  onClick={() => void check.run()}
                  size="sm"
                  state={check.state}
                  type="button"
                  variant="outline"
                >
                  {"检查"}
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      aria-label="GitHub 连接的更多操作"
                      size="icon-sm"
                      title="更多操作"
                      type="button"
                      variant="ghost"
                    />
                  }
                >
                  <IconDots className="size-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="glass-pop w-[200px] p-1.5"
                >
                  <DropdownMenuItem
                    className="glass-mi"
                    onClick={() => void check.run()}
                  >
                    <IconRefresh className="size-[18px] shrink-0 opacity-80" />
                    <span className="min-w-0 flex-1">{"检查令牌"}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="glass-mi"
                    onClick={() => setOpen(true)}
                  >
                    <IconKey className="size-[18px] shrink-0 opacity-80" />
                    <span className="min-w-0 flex-1">{"更换令牌…"}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="glass-mi"
                    onClick={() =>
                      window.open(
                        connection.htmlUrl,
                        "_blank",
                        "noopener,noreferrer",
                      )
                    }
                  >
                    <IconExternalLink className="size-[18px] shrink-0 opacity-80" />
                    <span className="min-w-0 flex-1">{"在 GitHub 打开"}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator className="glass-sep" />
                  <DropdownMenuItem
                    className="glass-mi is-danger"
                    onClick={() => void disconnect()}
                  >
                    <IconPlugConnectedX className="size-[18px] shrink-0 opacity-80" />
                    <span className="min-w-0 flex-1">{"断开连接…"}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </ItemActions>
          </Item>
        </PageRows>
      ) : (
        <PageRows data-testid="github-connection">
          <Item size="sm">
            <ItemMedia>
              <span className="gh-mark">
                <IconBrandGithub className="size-5" />
              </span>
            </ItemMedia>
            <ItemContent>
              <ItemTitle className="flex flex-wrap items-center gap-2">
                <span>{"GitHub"}</span>
                <StatusPill tone="neutral">{"未连接"}</StatusPill>
              </ItemTitle>
              <ItemDescription>
                {"用一个 GitHub 访问令牌连接，加密保存，机器人看不到"}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="shrink-0">
              <Button onClick={() => setOpen(true)} size="sm" type="button">
                {"连接"}
              </Button>
            </ItemActions>
          </Item>
        </PageRows>
      )}
    </PageSection>
  );
}

export { formatGithubConnectedPrompt };

export function GithubTokenDialog({
  open,
  replacing,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  replacing: boolean;
  onOpenChange: (open: boolean) => void;
  onConnected?: (connection: GithubConnectionView) => void;
}) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState("");
  const save = useAsyncAction(
    async () => {
      const next = await connectGithub(token.trim());
      setToken("");
      queryClient.setQueryData(githubKeys.all, next);
      void queryClient.invalidateQueries({ queryKey: ["vault"] });
      onConnected?.(next);
      window.setTimeout(() => {
        save.reset();
        onOpenChange(false);
      }, 700);
    },
    { errorToast: (error) => error.message },
  );
  const valid = token.trim().length >= 20 && !/\s/.test(token.trim());
  const dirty = Boolean(open && token.trim() && save.state !== "success");

  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "令牌只发往 api.github.com，加密保存；保存后谁也看不到，包括你自己。"
      }
      dirty={dirty}
      footer={
        <>
          <Button
            onClick={() => {
              setToken("");
              save.reset();
              onOpenChange(false);
            }}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!valid}
            feedback={{
              pending: "验证中…",
              success: "已连接",
              error: "连接失败",
            }}
            state={save.state}
            type="submit"
          >
            {replacing ? "更换" : "连接"}
          </Button>
        </>
      }
      onOpenChange={(next) => {
        if (!next) {
          setToken("");
          save.reset();
        }
        onOpenChange(next);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && save.state !== "pending") void save.run();
      }}
      open={open}
      title={replacing ? "更换 GitHub 令牌" : "连接 GitHub"}
    >
      <FieldGroup>
        <ol className="gh-steps">
          <li>
            <span className="gh-step-n">{"1"}</span>
            <div className="min-w-0 flex-1">
              <div className="gh-step-t">{"在 GitHub 创建令牌"}</div>
              <div className="gh-step-s">
                {
                  "已预填名称、90 天有效期和 Contents · Issues · Pull requests 读写权限。在「Repository access」里选要给机器人的仓库，然后点 Generate token。"
                }
              </div>
              <a
                className="gh-step-link"
                href={GITHUB_NEW_TOKEN_URL}
                rel="noopener noreferrer"
                target="_blank"
              >
                <IconBrandGithub className="size-4" />
                {"打开 GitHub 创建令牌"}
                <IconExternalLink className="size-3.5 opacity-70" />
              </a>
            </div>
          </li>
          <li>
            <span className="gh-step-n">{"2"}</span>
            <Field className="min-w-0 flex-1">
              <FieldLabel htmlFor="github-token">{"粘贴令牌"}</FieldLabel>
              <SecretInput
                className="font-mono"
                data-1p-ignore
                id="github-token"
                onChange={(event) => setToken(event.target.value)}
                placeholder="github_pat_…"
                value={token}
              />
              <FieldDescription>
                {
                  "也可以用 Classic 令牌（勾 repo），但 Fine-grained 只开放选中的仓库，更安全。"
                }
              </FieldDescription>
            </Field>
          </li>
        </ol>
      </FieldGroup>
    </SettingsDialog>
  );
}
