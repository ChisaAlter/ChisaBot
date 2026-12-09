import {
  IconBrandGithub,
  IconCircleCheck,
  IconCircleX,
  IconExternalLink,
  IconGitPullRequest,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useRef, useState } from "react";
import { z } from "zod";
import {
  DecisionCard,
  DecisionInsetSlot,
} from "@/components/chat/decision-card";
import {
  formatGithubConnectedPrompt,
  GithubTokenDialog,
} from "@/components/settings/github-connection";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { type ToolRenderProps, useRenderTool } from "@/lib/chat/renderers";
import { useConversation } from "@/lib/conversations/conversation";
import {
  decideGithubAction,
  githubActionQueryOptions,
  githubKeys,
  githubQueryOptions,
} from "@/lib/github";
import type {
  GithubActionKind,
  GithubActionView,
} from "../../../../shared/github";

/**
 * GitHub 连接与写操作决策卡（收编至唯一 `DecisionCard` 原语）：
 * 待操作走单层 `16px` `bubble` + `12px` `inset` 参数预览槽，完成后原地收起为轻量 `inset` 摘要。
 */
const parameters = z.object({
  repo: z.string().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  number: z.number().optional(),
  head: z.string().optional(),
  base: z.string().optional(),
  draft: z.boolean().optional(),
  labels: z.array(z.string()).optional(),
});
type Given = z.infer<typeof parameters>;

const connectParameters = z.object({
  reason: z.string().optional(),
  repo: z.string().optional(),
});
type ConnectGiven = z.infer<typeof connectParameters>;

const TOOLS = [
  { name: "github_create_issue", kind: "create_issue" },
  { name: "github_comment", kind: "comment" },
  { name: "github_create_pr", kind: "create_pr" },
] as const satisfies readonly { name: string; kind: GithubActionKind }[];

function useGithubRender(tool: (typeof TOOLS)[number]) {
  useRenderTool({
    name: tool.name,
    parameters,
    render: ({ parameters: given, status, result }) => (
      <GithubActionCard
        given={given ?? {}}
        kind={tool.kind}
        result={typeof result === "string" ? result : undefined}
        running={status !== "complete"}
      />
    ),
  });
}

function renderGithubConnectTool({
  parameters: given,
  result,
}: ToolRenderProps<ConnectGiven>) {
  return (
    <GithubConnectCard
      given={given ?? {}}
      result={typeof result === "string" ? result : undefined}
    />
  );
}

export function GithubTool() {
  useGithubRender(TOOLS[0]);
  useGithubRender(TOOLS[1]);
  useGithubRender(TOOLS[2]);
  useRenderTool({
    name: "github_connect",
    parameters: connectParameters,
    render: renderGithubConnectTool,
  });
  return null;
}

const DEFAULT_CONNECT_SUB = "令牌只发往服务器，加密保存，机器人看不到。";

/** 对话内 GitHub 连接交互决策卡。 */
export const GithubConnectCard = memo(function GithubConnectCard({
  given,
  result,
}: {
  given: ConnectGiven;
  result?: string;
}) {
  const [open, setOpen] = useState(false);
  const openedWhileConnectedRef = useRef(false);
  const conversation = useConversation();
  const connection = useQuery(githubQueryOptions());
  const conn = connection.data ?? null;
  const connected = conn !== null && conn.status === "ok";
  const needsReconnect =
    !connected &&
    (conn?.status === "invalid" ||
      Boolean(result?.includes("⟦github:reconnect⟧")));
  const reason = typeof given.reason === "string" ? given.reason.trim() : "";
  const repo = typeof given.repo === "string" ? given.repo.trim() : "";

  const title = connected
    ? `已连接 @${conn.login}`
    : needsReconnect
      ? "更换 GitHub 令牌"
      : "连接 GitHub";

  const sub = connected
    ? repo
      ? `可直接访问 ${repo} 及已授权仓库；写操作前仍会先向你确认。`
      : "机器人已可读取你授权的仓库、Issue 与 PR；写操作前仍会先向你确认。"
    : reason && repo && !reason.includes(repo)
      ? `${reason}（${repo}）`
      : reason
        ? reason
        : repo
          ? `连接后即可访问 ${repo}；${DEFAULT_CONNECT_SUB}`
          : needsReconnect
            ? `当前令牌已失效，请更换后继续；${DEFAULT_CONNECT_SUB}`
            : DEFAULT_CONNECT_SUB;

  const actionButton = (
    <Button
      onClick={() => {
        openedWhileConnectedRef.current = connected;
        setOpen(true);
      }}
      size="sm"
      type="button"
      variant={connected ? "outline" : "default"}
    >
      {connected || needsReconnect ? "更换令牌" : "连接 GitHub"}
    </Button>
  );

  return (
    <>
      <DecisionCard
        actions={!connected ? actionButton : undefined}
        className="gh-card"
        eyebrow={!connected ? "外部服务授权 · GitHub" : undefined}
        icon={
          connected ? (
            <IconCircleCheck className="size-4" />
          ) : (
            <IconBrandGithub className="size-4" />
          )
        }
        settled={connected}
        settledSummary={sub}
        state={connected ? "done" : needsReconnect ? "failed" : "open"}
        subtitle={sub}
        testId="github-connect-card"
        title={title}
        tone={connected ? "success" : needsReconnect ? "danger" : "accent"}
        trailing={connected ? actionButton : undefined}
      />
      <GithubTokenDialog
        onConnected={(next) => {
          conversation?.ask(
            formatGithubConnectedPrompt(
              next.login,
              openedWhileConnectedRef.current,
              repo,
            ),
          );
        }}
        onOpenChange={setOpen}
        open={open}
        replacing={Boolean(conn) || needsReconnect}
      />
    </>
  );
});

const ACTION_ID = /⟦github:(ga_[a-z0-9]+)⟧/;

function headline(kind: GithubActionKind, repo: string, number?: number) {
  if (kind === "comment") {
    return `在 ${repo}${number ? `#${number}` : ""} 发表评论`;
  }
  if (kind === "create_pr") return `在 ${repo} 创建 Pull Request`;
  return `在 ${repo} 创建 Issue`;
}

const GithubActionCard = memo(function GithubActionCard({
  kind,
  given,
  running,
  result,
}: {
  kind: GithubActionKind;
  given: Given;
  running: boolean;
  result?: string;
}) {
  const queryClient = useQueryClient();
  const id = result?.match(ACTION_ID)?.[1];
  const repo = typeof given.repo === "string" ? given.repo : "";
  const action = useQuery(
    githubActionQueryOptions({
      ...(id ? { id } : {}),
      kind,
      repo,
      poll: running && !id,
    }),
  );
  const mountedAt = useRef(Date.now());
  const row: GithubActionView | null = action.data ?? null;
  const live =
    row !== null &&
    (id
      ? row.id === id
      : running && Date.parse(row.createdAt) >= mountedAt.current - 5000);
  const state =
    live && row
      ? row.status
      : running
        ? "preparing"
        : result && /已在 .* 创建/.test(result)
          ? "done"
          : "stopped";
  const decide = (approve: boolean) => async () => {
    if (!row) throw new Error("还没准备好，稍等一下");
    const next = await decideGithubAction(row.id, approve);
    queryClient.setQueryData(githubKeys.action(id ?? `${kind}:${repo}`), next);
    if (next.status === "failed") {
      throw new Error(next.result?.error ?? "GitHub 没有接受");
    }
  };
  const approve = useAsyncAction(decide(true), {
    errorToast: (error) => error.message,
  });
  const reject = useAsyncAction(decide(false), {
    errorToast: (error) => error.message,
  });
  const payload = live && row ? row.payload : given;
  const number = payload.number ?? given.number;
  const done = state === "done";
  const bad = state === "failed";
  const stopped =
    state === "rejected" || state === "expired" || state === "stopped";
  const pending = state === "pending" && running;
  const isSettled = done || bad || stopped;
  const url =
    live && row
      ? row.result?.url
      : result?.match(/https:\/\/github\.com\/\S+/)?.[0];
  const sub = done
    ? `已发出${live && row.result?.number ? ` · #${row.result.number}` : ""}`
    : bad
      ? `GitHub 没有接受：${(live && row?.result?.error) || "未知错误"}`
      : state === "rejected"
        ? "你拒绝了，什么都没有发出。"
        : state === "expired"
          ? "已过期，没有发出。"
          : stopped
            ? "没有发出。"
            : state === "running"
              ? "正在发到 GitHub…"
              : "机器人想做这件事，你点「允许」后才会发出。";

  return (
    <DecisionCard
      actions={
        pending || state === "running" || state === "preparing" ? (
          <>
            <Button
              disabled={!pending || reject.state === "pending"}
              feedback={{
                pending: "发送中…",
                success: "已发出",
                error: "失败",
              }}
              onClick={() => void approve.run()}
              size="sm"
              state={
                state === "running" && approve.state === "idle"
                  ? "pending"
                  : approve.state
              }
            >
              {"允许"}
            </Button>
            <Button
              disabled={!pending || approve.state === "pending"}
              onClick={() => void reject.run()}
              size="sm"
              state={reject.state}
              variant="ghost"
            >
              {"拒绝"}
            </Button>
          </>
        ) : undefined
      }
      className="gh-card"
      eyebrow={!isSettled ? "需要你确认 · GitHub 写操作" : undefined}
      icon={
        done ? (
          <IconCircleCheck className="size-4" />
        ) : bad || stopped ? (
          <IconCircleX className="size-4" />
        ) : kind === "create_pr" ? (
          <IconGitPullRequest className="size-4" />
        ) : (
          <IconBrandGithub className="size-4" />
        )
      }
      settled={isSettled}
      settledSummary={sub}
      state={done ? "done" : bad ? "failed" : stopped ? "stopped" : "open"}
      subtitle={sub}
      testId="github-action-card"
      title={headline(kind, repo || "仓库", number)}
      tone={done ? "success" : bad ? "danger" : stopped ? "default" : "accent"}
      trailing={
        done && url ? (
          <a
            className="gh-card-link inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-ink)] underline underline-offset-2"
            href={url}
            rel="noopener noreferrer"
            target="_blank"
          >
            {"在 GitHub 查看"}
            <IconExternalLink className="size-3.5" />
          </a>
        ) : undefined
      }
    >
      {!isSettled ? (
        <DecisionInsetSlot>
          {payload.title ? (
            <div className="gh-card-pt font-semibold text-[var(--ink-1)]">
              {payload.title}
            </div>
          ) : null}
          {kind === "create_pr" && (payload.head || payload.base) ? (
            <div className="gh-card-chips flex flex-wrap gap-1.5">
              <span className="gh-chip is-code rounded-md bg-[var(--control-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-2)]">
                {`${payload.head ?? "?"} → ${payload.base ?? "?"}`}
              </span>
              {payload.draft ? (
                <span className="gh-chip rounded-md bg-[var(--control-bg)] px-1.5 py-0.5 text-[11px] text-[var(--ink-3)]">
                  {"草稿"}
                </span>
              ) : null}
            </div>
          ) : null}
          {payload.labels?.length ? (
            <div className="gh-card-chips flex flex-wrap gap-1.5">
              {payload.labels.map((label) => (
                <span
                  className="gh-chip rounded-md bg-[var(--control-bg)] px-1.5 py-0.5 text-[11px] text-[var(--ink-2)]"
                  key={label}
                >
                  {label}
                </span>
              ))}
            </div>
          ) : null}
          {payload.body ? (
            <div className="gh-card-body max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-xs text-[var(--ink-2)]">
              {payload.body}
            </div>
          ) : kind !== "comment" ? (
            <div className="gh-card-body is-empty text-xs text-[var(--ink-4)]">
              {"（没有正文）"}
            </div>
          ) : null}
        </DecisionInsetSlot>
      ) : null}
    </DecisionCard>
  );
});
