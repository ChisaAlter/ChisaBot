import { createContext, type ReactNode, useContext, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { useIsBotDeleted } from "@/lib/agents/deleted-guard";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";

/**
 * Which Bot the surface in front of you is driving.
 *
 * The computer tools are registered once for the whole app, but a computer belongs to a Bot, and a supervisor gives
 * each one its own browser profile and its own egress, and the server picks which by the id in the
 * URL.
 *
 * Tool handlers read the ref because a handler outlives the render that registered it. Components
 * read state because grants and renderers must re-render when the active Bot changes.
 */

const DEFAULT_BOT_ID = "default";

type BotHolder = { current: string };

/**
 * 每段对话的 agent 对象 → 它的机器人（DESIGN.md §101）。
 *
 * 工具处理函数以前只读「当前看着的机器人」（holder）。可一轮是好几个 run 接力的：用户在 A 的对话里发了消息，
 * 中途切到 B，或者 B 的对话因为保活 / 重新挂载晚一步声明了自己，A 后面的计算机操作就打到了 B 的浏览器上
 * （2026-10-17 22:44 生产：Asuna 的「打开 hark.com/login」进了星灵的浏览器，登录请求也记在星灵名下，
 * Asuna 那边永远等不到「已登录」）。现在先看这一次工具调用属于哪段对话的 agent，再退回 holder。
 */
const agentBots = new WeakMap<object, string>();

/** 由每段对话声明：这个 agent 的工具调用操作这个机器人的计算机。agent 和机器人一一对应，不用撤销。 */
export function bindAgentBot(
  agent: object | null | undefined,
  botId: string | undefined,
) {
  if (agent && botId) agentBots.set(agent, botId);
}

/** 这次工具调用（handler 的 context.agent）属于哪个机器人；不知道时 undefined。 */
export function botForAgent(agent: unknown): string | undefined {
  return agent && typeof agent === "object" ? agentBots.get(agent) : undefined;
}

/**
 * 在 `run` 同步执行期间，让 holder.current 读到这次调用所属的机器人。
 * 处理函数都在第一个 await 之前读 `bot.current`，所以同步覆盖就够；之后立刻还原。
 */
export function withRunBot<T>(
  holder: BotHolder,
  botId: string | undefined,
  run: () => T,
): T {
  if (!botId || !(holder instanceof RunScopedHolder)) return run();
  const previous = holder.run;
  holder.run = botId;
  try {
    return run();
  } finally {
    holder.run = previous;
  }
}

type BotOwnerToken = symbol;

class RunScopedHolder implements BotHolder {
  base = DEFAULT_BOT_ID;
  run: string | undefined = undefined;
  private owners: Array<{ token: BotOwnerToken; botId: string }> = [];
  private readonly onBaseChange?: (botId: string) => void;

  constructor(onBaseChange?: (botId: string) => void) {
    this.onBaseChange = onBaseChange;
  }

  get current() {
    return this.run ?? this.base;
  }
  set current(value: string) {
    this.base = value;
  }

  claim(token: BotOwnerToken, botId: string) {
    this.owners = this.owners.filter((entry) => entry.token !== token);
    this.owners.push({ token, botId });
    this.syncBase();
  }

  release(token: BotOwnerToken) {
    const next = this.owners.filter((entry) => entry.token !== token);
    if (next.length === this.owners.length) return;
    this.owners = next;
    this.syncBase();
  }

  private syncBase() {
    const next = this.owners.at(-1)?.botId ?? DEFAULT_BOT_ID;
    if (this.base !== next) {
      this.base = next;
      this.onBaseChange?.(next);
    }
  }
}

const ActiveBotContext = createContext<BotHolder | null>(null);
const ActiveBotAnnounceContext = createContext<
  ((botId: string) => void) | null
>(null);
const ActiveBotIdContext = createContext<string>(DEFAULT_BOT_ID);

export function ActiveBotProvider({ children }: { children: ReactNode }) {
  const [botId, setBotId] = useState(DEFAULT_BOT_ID);
  const [holder] = useState<BotHolder>(() => new RunScopedHolder(setBotId));

  return (
    <ActiveBotContext value={holder}>
      <ActiveBotAnnounceContext value={setBotId}>
        <ActiveBotIdContext value={botId}>
          {children}
        </ActiveBotIdContext>
      </ActiveBotAnnounceContext>
    </ActiveBotContext>
  );
}

/**
 * Declare the Bot this surface drives, for as long as it is mounted and visible.
 *
 * Uses a token stack gated by `useKeptVisibility()` so KeepAlive switches and out-of-order
 * TTL evictions never leave a stale Bot active or clobber a newer visible surface.
 */
export function useActiveBot(botId: string | undefined): void {
  const holder = useContext(ActiveBotContext);
  const announce = useContext(ActiveBotAnnounceContext);
  const visibility = useKeptVisibility();
  useExternalConnection(
    holder
      ? `${objectConnectionKey(holder)}:${objectConnectionKey(visibility)}:${announce ? objectConnectionKey(announce) : "0"}:${botId === undefined ? "u" : `s:${botId}`}`
      : false,
    () => {
      if (!holder) return;
      const resolved = botId ?? DEFAULT_BOT_ID;
      if (holder instanceof RunScopedHolder) {
        const token: BotOwnerToken = Symbol("active-bot");
        const sync = () => {
          if (visibility.get()) {
            holder.claim(token, resolved);
          } else {
            holder.release(token);
          }
        };
        sync();
        const unsubscribe = visibility.subscribe(sync);
        return () => {
          unsubscribe();
          holder.release(token);
        };
      }
      const previous = holder.current;
      let active = false;
      const sync = () => {
        if (visibility.get()) {
          active = true;
          holder.current = resolved;
          announce?.(resolved);
        } else if (active) {
          active = false;
          holder.current = previous;
          announce?.(previous);
        }
      };
      sync();
      const unsubscribe = visibility.subscribe(sync);
      return () => {
        unsubscribe();
        if (active) {
          holder.current = previous;
          announce?.(previous);
        }
      };
    },
  );
}

/** The holder itself, to be read inside a handler at the moment it runs. */
export function useActiveBotHolder(): BotHolder {
  return useContext(ActiveBotContext) ?? { current: DEFAULT_BOT_ID };
}

/** The active Bot as a value, for anything that has to re-render when it changes. */
export function useActiveBotId(): string {
  return useContext(ActiveBotIdContext);
}

/**
 * The active Bot when a surface has declared one, and undefined while the placeholder holds.
 *
 * The placeholder exists so a handler always has something to route with, but it is not a Bot: no
 * package registers an agent by that name, and the server answers 404 for it. A grant query handed
 * the placeholder therefore polls a guaranteed miss on its own interval — every few seconds, on
 * every screen without a conversation — and the constant failing request is noise that would bury a
 * real 404 the day one matters. A query given undefined instead simply does not run.
 *
 * The name is already reserved in practice: an agents.yaml entry called "default" would be
 * indistinguishable from the placeholder in every handler that reads the holder.
 */
export function declaredBotId(botId: string): string | undefined {
  return botId === DEFAULT_BOT_ID ? undefined : botId;
}

/** As useActiveBotId, for callers that should do nothing while the placeholder holds. */
export function useDeclaredBotId(): string | undefined {
  const declared = declaredBotId(useActiveBotId());
  return useIsBotDeleted(declared) ? undefined : declared;
}
