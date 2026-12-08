import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useExternalConnection, useWindowEvent } from "@/hooks";
import { useIsBotDeleted } from "@/lib/agents/deleted-guard";
import { client } from "@/lib/client";
import { isChatRunning } from "@/lib/conversations/computer-activity";
import { useKeptVisible } from "@/lib/kept-visible";
import type { LiveSource } from "@/lib/panels/live-values";

/*
 * 实时面板的数据层（类型、查询键、轮询）。从 live-panels.tsx 拆出来，是为了让右栏外壳只为了一个
 * useLivePanels 就把整套卡片渲染（json-render、注册表、图表……）拖进每个页面的首屏（DESIGN.md §41.5）。
 * 卡片列表本身在 panel-rail.tsx 里按需加载。
 */

/**
 * 实时面板（server/src/live-panels，2026-10-13）：机器人用一句话的请求做出来、自己按计划刷新的卡片。
 *
 * 卡片只画结果：标题、内容（json-render，与对话里的 render_ui 同一套组件）、数据来源、更新时间。
 * 搭建中是骨架 + 机器人这一刻在做的那一步（§77.1）；刷新中底部「正在刷新…」；失败把原因用大白话写在卡片上。
 * ⋯ 菜单：立即刷新、刷新频率、撤销修改、删除（10 秒内可撤销）。没有 JSON、没有规范。
 */
export type LivePanel = {
  id: string;
  botId: string;
  title: string;
  status: "building" | "ready" | "failed";
  spec: string | null;
  sources: { name: string; url: string }[];
  instruction: string;
  refreshMinutes: number | null;
  /** 每天固定时刻刷新（「08:00」）；null = 按间隔。 */
  refreshAt?: string | null;
  refreshTimeZone?: string | null;
  /** 面板后台刷新使用的独立模型（CB-088）；null = 跟随默认模型。 */
  model?: string | null;
  /** @deprecated 过渡兼容字段，值与 `model` 相同。 */
  refreshModel?: string | null;
  /** 最近一次后台刷新因指定模型不可用自动回退默认模型时的温和提示（独立于 error，不触发 stale）。 */
  modelNotice?: string | null;
  /** 直连数据源（秒级，不靠机器人回合）：卡片可见时浏览器自己轮询。 */
  dataSources: LiveSource[];
  error: string | null;
  refreshedAt: string | null;
  nextRefreshAt: string | null;
  refreshing: boolean;
  canUndoEdit: boolean;
  createdAt: string;
};

export const livePanelKeys = {
  list: (botId: string) => ["live-panels", botId] as const,
};

/** 统一读取面板的独立模型 ID（优先新字段 `model`，兼容旧字段 `refreshModel`）。 */
export function panelModelId(
  panel: Pick<LivePanel, "model" | "refreshModel">,
): string | null {
  if (panel.model !== undefined) return panel.model;
  return panel.refreshModel ?? null;
}

/**
 * 聊天正在跑一轮（turn-compaction.ts 广播 chisabot-chat-running）。跑的时候 2.5 秒看一次面板：
 * 机器人 panel_create 之后卡片要马上出现在右栏，而不是等下一个 30 秒。
 */
export function useChatRunning() {
  // 卡片可能在这一轮开始之后才挂上（新建的面板）：先读当前状态，不等下一次广播。
  const [running, setRunning] = useState(() => isChatRunning());
  useWindowEvent("chisabot-chat-running", (event) =>
    setRunning(Boolean((event as CustomEvent<boolean>).detail)),
  );
  return running;
}

export function useLivePanels(
  botId: string | undefined,
  options?: { active?: boolean },
) {
  const deleted = useIsBotDeleted(botId);
  const liveBotId = deleted ? undefined : botId;
  const running = useChatRunning();
  // 右栏藏着（设置 / 管理，DESIGN.md §98.3）或折叠（active=false）时不轮询；回来/展开时自动恢复。
  const onScreen = useKeptVisible();
  const pollActive = (options?.active ?? true) && onScreen && !deleted;
  const queryClient = useQueryClient();
  // 一轮刚结束：右栏可见时再看一次（面板可能在最后一步才填好）；若结束时右栏收起，等到下次展开再补刷，
  // 避免未运行回合时每次展开右栏都无故 invalidate 抢占首帧。
  const wasRunningRef = useRef(running);
  const pendingBotRef = useRef<string | null>(null);
  useExternalConnection(
    liveBotId
      ? `${liveBotId}\x01${running ? 1 : 0}\x01${pollActive ? 1 : 0}`
      : null,
    () => {
      if (!liveBotId) return;
      const wasRunning = wasRunningRef.current;
      wasRunningRef.current = running;
      if (wasRunning && !running) {
        if (pollActive) {
          pendingBotRef.current = null;
          void queryClient.invalidateQueries({
            queryKey: livePanelKeys.list(liveBotId),
          });
        } else {
          pendingBotRef.current = liveBotId;
        }
        return;
      }
      if (pollActive && pendingBotRef.current === liveBotId) {
        pendingBotRef.current = null;
        void queryClient.invalidateQueries({
          queryKey: livePanelKeys.list(liveBotId),
        });
      }
    },
  );
  return useQuery({
    enabled: Boolean(liveBotId),
    queryKey: livePanelKeys.list(liveBotId ?? ""),
    queryFn: () =>
      client<LivePanel[]>(
        `/api/live-panels?botId=${encodeURIComponent(liveBotId ?? "")}`,
        "items",
        { fallback: "面板无法加载" },
      ),
    // 有卡片在搭建 / 刷新时 3 秒看一次，平时 30 秒（机器人在对话里建的卡片要马上出现）。
    refetchInterval: (query) => {
      if (!onScreen) return false;
      if (!pollActive) return false;
      const items = query.state.data;
      if (running) return 2500;
      return Array.isArray(items) &&
        items.some((p) => p.status === "building" || p.refreshing)
        ? 3000
        : 30_000;
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: pollActive,
  });
}
