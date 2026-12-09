import { queryOptions } from "@tanstack/react-query";
import type {
  GithubActionView,
  GithubConnectionView,
} from "../../../shared/github";
import { client } from "@/lib/client";

/** GitHub 账号连接（DESIGN.md §53，docs/github.md）。令牌只往服务器送，从不读回来。 */
export const githubKeys = {
  all: ["github"] as const,
  action: (key: string) => ["github", "action", key] as const,
};

export function githubQueryOptions() {
  return queryOptions({
    queryKey: githubKeys.all,
    queryFn: ({ signal }): Promise<GithubConnectionView | null> =>
      client("/api/github", "connection", {
        fallback: "无法读取 GitHub 连接",
        signal,
      }),
    refetchOnWindowFocus: "always",
  });
}

export function connectGithub(token: string): Promise<GithubConnectionView> {
  return client("/api/github/connect", "connection", {
    method: "POST",
    body: { token },
    fallback: "连接失败，请重试",
  });
}

export function checkGithub(): Promise<GithubConnectionView> {
  return client("/api/github/check", "connection", {
    method: "POST",
    fallback: "检查失败，请重试",
  });
}

export async function disconnectGithub() {
  await client("/api/github", {
    method: "DELETE",
    fallback: "断开失败，请重试",
  });
}

/** 确认卡片：有 id（工具已返回）按 id 读；否则按 kind + repo 找最新一条，工具还在等时每 1.5 秒查一次。 */
export function githubActionQueryOptions(input: {
  id?: string;
  kind: string;
  repo: string;
  poll: boolean;
}) {
  const key = input.id ?? `${input.kind}:${input.repo}`;
  return queryOptions({
    queryKey: githubKeys.action(key),
    queryFn: ({ signal }): Promise<GithubActionView | null> =>
      input.id
        ? client(
            `/api/github/actions/${encodeURIComponent(input.id)}`,
            "action",
            { fallback: "无法读取操作", signal },
          )
        : client(
            `/api/github/actions/latest?kind=${encodeURIComponent(input.kind)}&repo=${encodeURIComponent(input.repo)}`,
            "action",
            { fallback: "无法读取操作", signal },
          ),
    refetchInterval: input.poll ? 1500 : false,
    enabled: Boolean(input.id || (input.kind && input.repo)),
  });
}

export function decideGithubAction(
  id: string,
  approve: boolean,
): Promise<GithubActionView> {
  return client(
    `/api/github/actions/${encodeURIComponent(id)}/${approve ? "approve" : "reject"}`,
    "action",
    { method: "POST", fallback: "操作失败，请重试" },
  );
}

/** 构造对话内连接/更新令牌成功后发回给机器人的续聊文案（只含公开用户名，绝不携带令牌）。 */
export function formatGithubConnectedPrompt(
  login: string,
  replacing: boolean,
  repo?: string,
): string {
  const action = replacing
    ? `已更新 GitHub 令牌（@${login}）`
    : `已连接 GitHub 账号 @${login}`;
  const cleanRepo = repo?.trim();
  const suffix = cleanRepo
    ? `，请继续处理 ${cleanRepo}。`
    : "，请继续刚才的 GitHub 操作。";
  return `${action}${suffix}`;
}
