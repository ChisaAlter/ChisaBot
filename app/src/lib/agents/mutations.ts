import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import type { BotPersonaConfig } from "../../../../shared/bot-persona";
import type { StarterPrompt } from "../../../../shared/starter-templates";
import { evictKeptKeys } from "@/components/layout/keep-alive";
import { toast } from "@/components/ui/toast";
import {
  type AgentChannel,
  type ChannelPage,
  channelKeys,
} from "@/lib/channels/queries";
import { threadUi } from "@/lib/chat/ui-memory";
import { client } from "@/lib/client";
import { disposeComputerControl } from "@/lib/computers/use-control";
import { forgetStoredPanelBot } from "@/lib/panels/active-bot";
import { primaryAgentKeys, settingsKeys } from "@/lib/settings/queries";
import {
  abortRegisteredAgentSessions,
  markBotDeleted,
  unmarkBotDeleted,
} from "./deleted-guard";
import {
  type AgentProfile,
  type AgentVisibility,
  agentApiPath,
  agentKeys,
} from "./queries";

export type AgentInput = {
  name: string;
  title: string;
  roleDescription: string;
  visibility: AgentVisibility;
  /** Where this coworker runs. Empty means the Bot in the box. */
  endpoint?: string;
  /** Write-only auth value; omitted when the user leaves the key field empty. */
  auth?: { header: string; value: string };
  /** 可选结构化人设配置。 */
  persona?: BotPersonaConfig | null;
  /** 可选开场提问列表（最多 4 条；传入 `[]` 或 `null` 清空）。 */
  starterPrompts?: StarterPrompt[] | null;
};

/** The sentence for every write here, since they all fail the same way to a reader. */
const FALLBACK = "机器人操作失败，请稍后重试。";

/**
 * Server-derived fields are invalidated instead of patched by hand.
 *
 * Exported for the bot-factory renderers: a `create_bot`/`update_bot`/`delete_bot`/`disable_bot` result lands in
 * a transcript, not in a mutation's onSuccess, and the roster has to refetch for the new Bot and
 * its「由 X 创建」badge to show up without a reload.
 */
export function invalidateAgents(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: agentKeys.all });
}

export function createAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: AgentInput): Promise<AgentProfile> =>
      client("/api/agents", "agent", {
        method: "POST",
        body: input,
        fallback: FALLBACK,
      }),
    onSuccess: (created) => {
      unmarkBotDeleted(created.id);
      return invalidateAgents(queryClient);
    },
  });
}

export function updateAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      agentId: string;
      input: AgentInput;
    }): Promise<AgentProfile> =>
      client(agentApiPath(variables.agentId), "agent", {
        method: "PATCH",
        body: variables.input,
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidateAgents(queryClient),
  });
}

export function duplicateAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (agentId: string): Promise<AgentProfile> =>
      client(`${agentApiPath(agentId)}/duplicate`, "agent", {
        method: "POST",
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidateAgents(queryClient),
  });
}

export function setAgentHiddenMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { agentId: string; hidden: boolean }) => {
      await client(
        `${agentApiPath(variables.agentId)}/${variables.hidden ? "hide" : "unhide"}`,
        { method: "POST", fallback: FALLBACK },
      );
    },
    onSuccess: () => invalidateAgents(queryClient),
  });
}

export function setAgentPinnedMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { agentId: string; pinned: boolean }) => {
      await client(
        `${agentApiPath(variables.agentId)}/${variables.pinned ? "pin" : "unpin"}`,
        { method: "POST", fallback: FALLBACK },
      );
    },
    onSuccess: () => invalidateAgents(queryClient),
    onError: (error, variables) => {
      if (typeof window === "undefined") return;
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : variables.pinned
            ? "固定机器人失败，请稍后重试。"
            : "取消固定失败，请稍后重试。",
      );
    },
  });
}

export function deleteAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (agentId: string) => {
      await client(agentApiPath(agentId), {
        method: "DELETE",
        fallback: FALLBACK,
      });
    },
    onSuccess: (_result, agentId) => forgetDeletedBot(queryClient, agentId),
  });
}

function collectDirectChannelIds(
  queryClient: QueryClient,
  agentId: string,
  hintChannelId?: string,
): string[] {
  const ids = new Set<string>();
  for (const [, data] of queryClient.getQueriesData<{ pages: ChannelPage[] }>({
    queryKey: channelKeys.list(),
  })) {
    if (!data || !Array.isArray(data.pages)) continue;
    for (const page of data.pages) {
      for (const ch of page.channels) {
        if (ch.agentIds.length === 1 && ch.agentIds[0] === agentId) {
          ids.add(ch.id);
        }
      }
    }
  }
  for (const [, data] of queryClient.getQueriesData<AgentChannel>({
    queryKey: channelKeys.all,
  })) {
    if (
      data &&
      typeof data === "object" &&
      "id" in data &&
      Array.isArray(data.agentIds) &&
      data.agentIds.length === 1 &&
      data.agentIds[0] === agentId
    ) {
      ids.add(data.id);
    }
  }
  if (hintChannelId) {
    const uiAgent = threadUi(hintChannelId)?.agent;
    if (!uiAgent || uiAgent === agentId) {
      ids.add(hintChannelId);
    }
  }
  return [...ids];
}

function matchesDeletedIds(
  queryKey: readonly unknown[],
  deletedIds: ReadonlySet<string>,
): boolean {
  return queryKey.some((part, index) => {
    if (typeof part !== "string") return false;
    if (deletedIds.has(part)) return true;
    if (index === 0) return false;
    for (const id of deletedIds) {
      if (id.length >= 2 && part.includes(id)) return true;
    }
    return false;
  });
}

/**
 * 确认删除成功瞬间（甚至在对话框 ✓ 动画结束前）立刻静默并切断与该 Bot 有关的活跃连接与查询：
 * 1. 标记 Bot 与其直连频道已删除（所有查询选项启用门控 + ChannelPage 主体立刻卸载）；
 * 2. 停止计算机 1s 轮询 store、断开该 Bot 会话 SSE、忘掉面板记忆中的该 Bot；
 * 3. 同步剔除名册/频道列表里的该条记录，并中止在途请求（不触发 refetch）。
 */
export async function quiesceDeletedBot(
  queryClient: QueryClient,
  agentId: string,
  hintChannelId?: string,
): Promise<string[]> {
  const directChannelIds = collectDirectChannelIds(
    queryClient,
    agentId,
    hintChannelId,
  );
  markBotDeleted(agentId, directChannelIds);
  disposeComputerControl(agentId);
  abortRegisteredAgentSessions(agentId);
  forgetStoredPanelBot(agentId);

  queryClient.setQueriesData<AgentProfile[]>(
    { queryKey: [...agentKeys.all, "list"] },
    (list) =>
      Array.isArray(list) ? list.filter((agent) => agent.id !== agentId) : list,
  );

  if (directChannelIds.length > 0) {
    const goneChannels = new Set(directChannelIds);
    queryClient.setQueriesData<{ pages: ChannelPage[]; pageParams: unknown[] }>(
      { queryKey: channelKeys.list() },
      (data) => {
        if (!data || !Array.isArray(data.pages)) return data;
        let changed = false;
        const pages = data.pages.map((page) => {
          const filtered = page.channels.filter(
            (channel) => !goneChannels.has(channel.id),
          );
          if (filtered.length === page.channels.length) return page;
          changed = true;
          return { ...page, channels: filtered };
        });
        return changed ? { ...data, pages } : data;
      },
    );
  }

  const deletedIds = new Set<string>([agentId, ...directChannelIds]);
  await queryClient.cancelQueries({
    predicate: (query) => matchesDeletedIds(query.queryKey, deletedIds),
  });
  return directChannelIds;
}

/**
 * After a Bot is deleted, every cached trace of it goes, without a reload.
 *
 * Drops it from every roster list at once so the sidebar, the 机器人 list and the 至： picker stop
 * showing it this frame, throws away every query keyed by its id (its profile, panels, lifecycle,
 * reset plan), evicts kept pages, then refetches only live conversations/roster/settings.
 */
export async function forgetDeletedBot(
  queryClient: QueryClient,
  agentId: string,
  hintChannelId?: string,
) {
  const directChannelIds = await quiesceDeletedBot(
    queryClient,
    agentId,
    hintChannelId,
  );
  evictKeptKeys(directChannelIds);

  const deletedIds = new Set<string>([agentId, ...directChannelIds]);
  queryClient.removeQueries({
    predicate: (query) => matchesDeletedIds(query.queryKey, deletedIds),
  });
  // 只刷新跟机器人列表 / 存活会话有关的数据，跳过已删 Bot / 直连频道 key，避免误唤醒未卸载观察者；
  // 也不等待网络返回（DESIGN.md §34.6）。
  void queryClient.invalidateQueries({
    queryKey: agentKeys.all,
    predicate: (query) => !matchesDeletedIds(query.queryKey, deletedIds),
  });
  void queryClient.invalidateQueries({
    queryKey: channelKeys.all,
    predicate: (query) => !matchesDeletedIds(query.queryKey, deletedIds),
  });
  void queryClient.invalidateQueries({ queryKey: settingsKeys.all });
  void queryClient.invalidateQueries({ queryKey: primaryAgentKeys.all });
}

/**
 * Issue this coworker a credential for calling tools back, and hand it over once.
 *
 * The token is in this response and nowhere else, ever again, so the caller has to show it to the
 * person immediately. Calling this on a coworker that already has one rotates it, which is how a
 * leaked token is retired.
 */
export function issueCallbackTokenMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (agentId: string): Promise<string> =>
      client(`${agentApiPath(agentId)}/callback-token`, "token", {
        method: "POST",
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidateAgents(queryClient),
  });
}

/** Take the credential away. The coworker may still talk; it may not reach anything outside a chat. */
export function revokeCallbackTokenMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (agentId: string) => {
      await client(`${agentApiPath(agentId)}/callback-token`, {
        method: "DELETE",
        fallback: FALLBACK,
      });
    },
    onSuccess: () => invalidateAgents(queryClient),
  });
}

/**
 * Whether one Bot may hand work to another.
 *
 * The same `plugin_grants` write every other grant makes, with `kind: "bot"`, so the audit row and
 * the refusals are the ones already in place: an administrator only, never a Bot on itself, and
 * never onto a Bot that does not exist.
 *
 * DIRECTIONAL, and the two ids are easy to swap: `agentId` is the Bot doing the asking and `ref` is
 * the Bot it may reach. Granted the other way round it reads as working and hands over nothing.
 */
export function setHandoffGrantMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      /** The Bot doing the asking. */
      agentId: string;
      /** The Bot it may reach. */
      ref: string;
      granted: boolean;
    }) => {
      if (variables.granted) {
        await client("/api/plugins/grants", {
          method: "POST",
          body: { kind: "bot", ref: variables.ref, agentId: variables.agentId },
          fallback: FALLBACK,
        });
        return;
      }
      await client(
        `/api/plugins/grants?kind=bot&ref=${encodeURIComponent(variables.ref)}&agentId=${encodeURIComponent(variables.agentId)}`,
        { method: "DELETE", fallback: FALLBACK },
      );
    },
    onSuccess: () => invalidateAgents(queryClient),
  });
}
