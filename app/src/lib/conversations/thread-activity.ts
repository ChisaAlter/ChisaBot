import { useCallback, useMemo, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { isBotDeleted, useIsBotDeleted } from "@/lib/agents/deleted-guard";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";
import { readSync, SYNC_INTERVAL_MS, type ThreadActivity } from "./bot-thread";

/**
 * 频道聊天（/channel/:id）的「这条对话有没有新动静」（DESIGN.md §64，CB-041 / CB-043）。
 *
 * `/bot` 的同步（§42）由 `useBotThread` 顺带问服务器；频道聊天的对话 id 固定在频道上（`channel.threadId`），
 * 不需要「当前对话」那一半，只要变化戳：前台每 2 秒一次 `GET /api/bot-threads/<agentId>/sync?threadId=`，
 * `document.hidden` 时降为 10 秒慢问，回到前台 / 获得焦点 / 网络恢复 / `kick()` 时马上问一次。拿到的戳交给订阅者
 * （`useConversationSync` 接上正在写的回答、拉别的设备发的消息；频道聊天自己在回答结束时重读一次对话）。
 */
/** 藏着的聊天问变化戳的间隔（DESIGN.md §98.3）。 */
export const HIDDEN_SYNC_INTERVAL_MS = 10_000;

function syncDelay(onScreenRef: { current: boolean }): number {
  return onScreenRef.current ? SYNC_INTERVAL_MS : HIDDEN_SYNC_INTERVAL_MS;
}

export function useThreadActivity(
  agentId: string,
  threadId: string | undefined,
) {
  const listenersRef = useRef(new Set<(activity: ThreadActivity) => void>());
  const kickRef = useRef<() => void>(() => {});
  /**
   * 聊天被外壳藏着（DESIGN.md §98.3）：放慢到 10 秒一次（不停——藏着时别的设备写了什么，藏着的时候就接上，
   * 回来才接会让发送键闪一下「停止」）；回来时马上问一次。
   *
   * 订阅 `useKeptVisibility` 而不是读 `useKeptVisible`：这里只在藏 / 露那一刻改节奏，渲染不依赖它；读 context
   * 的话每次从设置回聊天，整个聊天（列表、输入框）都要跟着重画一遍。
   */
  const visibility = useKeptVisibility();
  const onScreenRef = useRef(visibility.get());
  const pauseRef = useRef<() => void>(() => {});
  const deleted = useIsBotDeleted(agentId);

  useExternalConnection(
    threadId && !deleted ? `${agentId}\0${threadId}` : false,
    (_key, signal) => {
      if (!threadId || isBotDeleted(agentId)) return;
      let busy = false;
      /** 服务器没有这个接口（旧版本 / 不是本地会话模式）：不再问。 */
      let unsupported = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const visible = () =>
        typeof document === "undefined" ||
        document.visibilityState !== "hidden";
      const schedule = () => {
        if (timer) clearTimeout(timer);
        // 文档 hidden（含桌面壳被遮挡/后台节流）也不彻底断掉轮询：降为 HIDDEN_SYNC_INTERVAL_MS 慢问，
        // 保证后台自起续跑/其他端写入在后台也能收敛到屏（否则只能靠手动刷新）。
        timer =
          !signal.aborted && !unsupported && !isBotDeleted(agentId)
            ? setTimeout(
                () => void tick(),
                visible() ? syncDelay(onScreenRef) : HIDDEN_SYNC_INTERVAL_MS,
              )
            : undefined;
      };
      const tick = async () => {
        if (signal.aborted || busy || unsupported || isBotDeleted(agentId))
          return;
        busy = true;
        try {
          const reply = await readSync(agentId, threadId);
          if (signal.aborted) return;
          if (reply === "unsupported") {
            unsupported = true;
            return;
          }
          if (reply?.thread && reply.thread.threadId === threadId)
            for (const listener of listenersRef.current) listener(reply.thread);
        } finally {
          busy = false;
          schedule();
        }
      };
      const now = () => {
        if (signal.aborted) return;
        if (timer) clearTimeout(timer);
        timer = undefined;
        void tick();
      };
      kickRef.current = now;
      pauseRef.current = () => {
        if (!busy) schedule();
      };
      const onVisibility = () => (visible() ? now() : schedule());
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", now);
      window.addEventListener("online", now);
      window.addEventListener("pageshow", now);
      schedule();
      return () => {
        kickRef.current = () => {};
        pauseRef.current = () => {};
        if (timer) clearTimeout(timer);
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", now);
        window.removeEventListener("online", now);
        window.removeEventListener("pageshow", now);
      };
    },
  );

  useExternalConnection(objectConnectionKey(visibility), () => {
    const sync = () => {
      const onScreen = visibility.get();
      if (onScreenRef.current === onScreen) return;
      onScreenRef.current = onScreen;
      if (onScreen) kickRef.current();
      else pauseRef.current();
    };
    sync();
    return visibility.subscribe(sync);
  });

  const onActivity = useCallback(
    (listener: (activity: ThreadActivity) => void) => {
      listenersRef.current.add(listener);
      return () => {
        listenersRef.current.delete(listener);
      };
    },
    [],
  );
  /** 马上问一次（比如刚打开时的接入到了时限被截断：不等下一个 2 秒）。 */
  const kick = useCallback(() => kickRef.current(), []);

  return useMemo(() => ({ onActivity, kick }), [onActivity, kick]);
}

type Row = {
  id: string;
  role: string;
  content?: unknown;
  toolCalls?: readonly { id: string }[];
};
/**
 * 回答结束后重读到的对话里，最后一条用户消息之后、这台也有的那几条（回答 / 思考），按服务器存的补齐：
 *  - 正文：这台手里的比服务器存的短（被截断的半截）就换成服务器的。只会变长。
 *  - 工具调用：服务器那条带的调用比这台多（断线正好落在「开场一句写完、工具调用还没开始」之间，
 *    这台的开场一句没有 toolCalls），而且这台已有的都在里面，就换成服务器的。不换的话这一轮没有干活卡可收，
 *    开场一句作为气泡露在结果上面，刷新后却没有（0.1.110 验收「重连后 5 条、刷新后 4 条」的一种）。
 * 别的消息和字段不动；没变化返回原数组。
 */
export function withStoredTail<T extends Row>(
  local: readonly T[],
  stored: readonly T[],
): T[] {
  const lastUser = local.map((message) => message.role).lastIndexOf("user");
  const byId = new Map(stored.map((message) => [message.id, message]));
  let changed = false;
  const result = local.map((message, at) => {
    if (at <= lastUser) return message;
    const saved = byId.get(message.id);
    if (!saved || saved.role !== message.role) return message;
    let next = message;
    if (
      typeof saved.content === "string" &&
      typeof message.content === "string" &&
      saved.content.length > message.content.length &&
      saved.content.startsWith(message.content.slice(0, 40))
    )
      next = { ...next, content: saved.content };
    const savedCalls = saved.toolCalls ?? [];
    const localCalls = message.toolCalls ?? [];
    if (
      savedCalls.length > localCalls.length &&
      localCalls.every((call) =>
        savedCalls.some((stored) => stored.id === call.id),
      )
    )
      next = { ...next, toolCalls: savedCalls };
    if (next !== message) changed = true;
    return next;
  });
  return changed ? result : (local as T[]);
}
