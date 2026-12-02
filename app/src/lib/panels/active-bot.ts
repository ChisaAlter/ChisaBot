import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { useExternalConnection } from "@/hooks";
import {
  isBotDeleted,
  isChannelDeleted,
  useIsBotDeleted,
  useIsChannelOrBotDeleted,
} from "@/lib/agents/deleted-guard";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { channelFromRoster, channelQueryOptions } from "@/lib/channels/queries";
import { threadUi } from "@/lib/chat/ui-memory";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";
import { useMainBot } from "@/lib/settings/message-list";

const PANEL_BOT_KEY = "chisabot-panel-bot";

/**
 * Which Bot's panels the right column shows.
 *
 * This is also the Bot the left roster shows as selected, so the two columns never disagree.
 * The open conversation decides when there is one (its single coworker, or `?agent=` on a new
 * chat). Elsewhere it is the Bot last opened, then the main Bot, then the first Bot on the roster.
 */
export function usePanelBot(): {
  botId: string | undefined;
  routeBotId: string | undefined;
  choose: (botId: string) => void;
} {
  const queryClient = useQueryClient();
  const channelId = useParams({
    strict: false,
    select: (params) => (params as { channelId?: string }).channelId,
  });
  const searchAgent = useRouterState({
    select: (state) =>
      (state.location.search as { agent?: unknown }).agent as
        | string
        | undefined,
  });
  // 只选出布尔值：在设置里切分类（pathname 变、答案不变）时，留着的左栏 / 右栏不跟着重画（#403）。
  const isChannel = useRouterState({
    select: (s) =>
      s.location.pathname.startsWith("/channel/") &&
      s.location.pathname !== "/channel/new",
  });
  const channel = useQuery({
    ...channelQueryOptions(channelId ?? ""),
    enabled: Boolean(channelId) && isChannel && !isChannelDeleted(channelId),
    placeholderData: () =>
      channelId ? channelFromRoster(queryClient, channelId) : undefined,
  });
  const agents = useQuery(agentListQueryOptions());
  const [stored, setStored] = useState<string | undefined>(
    () => readStoredPreference(PANEL_BOT_KEY) ?? undefined,
  );
  useExternalConnection("panel-bot-forgotten", () => {
    const onForgotten = (deletedId: string) => {
      setStored((prev) => (prev === deletedId ? undefined : prev));
    };
    storedListeners.add(onForgotten);
    return () => {
      storedListeners.delete(onForgotten);
    };
  });

  const rawRouteBotId =
    (isChannel
      ? channel.data?.agentIds.length === 1
        ? channel.data.agentIds[0]
        : channelId
          ? threadUi(channelId)?.agent
          : undefined
      : undefined) ??
    (typeof searchAgent === "string" && searchAgent ? searchAgent : undefined);
  const routeDeleted = useIsChannelOrBotDeleted(channelId, rawRouteBotId);
  const storedDeleted = useIsBotDeleted(stored);
  const routeBotId = routeDeleted ? undefined : rawRouteBotId;
  const activeStored = storedDeleted ? undefined : stored;

  const { mainBotId } = useMainBot();
  const liveAgents = (agents.data ?? []).filter((a) => !isBotDeleted(a.id));
  const known = liveAgents.map((a) => a.id);
  const isKnown = (id: string | null | undefined): id is string =>
    Boolean(id) &&
    !isBotDeleted(id) &&
    (agents.isSuccess
      ? known.includes(id as string)
      : known.length === 0 || known.includes(id as string));
  const fallback = isKnown(activeStored)
    ? activeStored
    : isKnown(mainBotId)
      ? mainBotId
      : liveAgents[0]?.id;

  // A remembered Bot that has since been deleted is forgotten once the roster says so, so the
  // panel rail never asks for panels of a Bot that no longer exists.
  const unknownStored =
    agents.isSuccess &&
    stored &&
    stored !== routeBotId &&
    !known.includes(stored)
      ? stored
      : false;
  useExternalConnection(unknownStored, (deletedBotId) => {
    // The open conversation's Bot is never "unknown" here, even when it is hidden from the roster.
    forgetStoredPanelBot(deletedBotId);
    setStored(undefined);
  });

  useExternalConnection(
    routeBotId && routeBotId !== stored ? routeBotId : false,
    (nextBotId) => {
      writeStoredPreference(PANEL_BOT_KEY, nextBotId);
      setStored(nextBotId);
    },
  );

  return {
    botId: routeBotId ?? fallback,
    routeBotId,
    choose: (botId: string) => {
      writeStoredPreference(PANEL_BOT_KEY, botId);
      setStored(botId);
    },
  };
}

const storedListeners = new Set<(botId: string) => void>();

/** Forget the remembered panel Bot if it is this one (after it was deleted). */
export function forgetStoredPanelBot(botId: string): void {
  try {
    if (window.localStorage.getItem(PANEL_BOT_KEY) === botId)
      window.localStorage.removeItem(PANEL_BOT_KEY);
  } catch {
    // Storage unavailable: nothing was remembered there either.
  }
  for (const listener of storedListeners) listener(botId);
}

/** The Bot last opened (the same memory the panel rail and the roster selection use). */
export function readStoredPanelBot(): string | null {
  return readStoredPreference(PANEL_BOT_KEY);
}
