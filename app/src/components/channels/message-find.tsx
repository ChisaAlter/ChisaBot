/**
 * DOG-04：地址带 ?message=<id> 时，等气泡挂上后滚到该消息并闪一下（对齐 SettingsFind）。
 */
import { useRouterState } from "@tanstack/react-router";
import { useExternalConnection } from "@/hooks";
import {
  findMessageRow,
  focusMessageInChat,
  holdMessageInView,
  MESSAGE_FIND_WAIT_MS,
  normalizeMessageSearchParam,
} from "@/lib/channels/focus-message";
import { MOUNT_ALL_HISTORY_EVENT } from "@/lib/chat/tail-first-paint";
import { REVEAL_MESSAGE_EVENT } from "@/lib/chat/virtual-transcript";

/** 与 channel-page / $channelId 路由 id 一致（此处不 import channel-page，避免环依赖）。 */
const CHANNEL_ROUTE_ID = "/_authed/_app/channel/$channelId";

/** 失效 `?message=` 锚点轮询的终止上限（毫秒）：覆盖慢连/历史补齐窗口后自动停止，避免无限空转。 */
export const MESSAGE_FIND_MAX_WAIT_MS = 20_000;

/**
 * 挂在 ChannelPage 里：只在「这段对话正露着」且 URL 的 channelId 对得上时找消息。
 * message 不进 KeepAlive 地址键，换 ?message= 不会整页重挂。
 */
export function MessageFind({
  channelId,
  visible,
}: {
  channelId: string;
  visible: boolean;
}) {
  const messageId = useRouterState({
    select: (state) => {
      const match = state.matches.find((m) => m.routeId === CHANNEL_ROUTE_ID);
      if (!match) return "";
      if ((match.params as { channelId?: string }).channelId !== channelId)
        return "";
      const search = match.search as { message?: unknown };
      return normalizeMessageSearchParam(search.message) ?? "";
    },
  });

  useExternalConnection(
    visible && messageId ? `${channelId}\0${messageId}` : false,
    (_key, signal) => {
      if (!messageId) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const started = Date.now();
      let found = false;
      let release: (() => void) | undefined;
      const attempt = () => {
        if (signal.aborted || found) return;
        // 只在露着的聊天里找：keep-alive 藏着的对话仍有 DOM（§98）。
        const root =
          document.querySelector<HTMLElement>(
            `[data-channel-id="${CSS.escape(channelId)}"][data-channel-visible]`,
          ) ?? document;
        // CB-106 r2：瞬时滚到（不平滑），立刻钉住；之后由 ResizeObserver 保住位置，直到人滚动或发消息。
        if (focusMessageInChat(messageId, { root, behavior: "auto" })) {
          found = true;
          const row = findMessageRow(messageId, root);
          if (row) release = holdMessageInView(row);
          return;
        }
        // 长对话只自动挂最近一段（tail-first-paint）：目标可能在没挂的历史里，请它把历史全挂上，
        // 下一次轮询就找得到。幂等，已经全挂了就什么也不做。
        root
          .querySelector('[data-slot="message-scroller-viewport"]')
          ?.dispatchEvent(new Event(MOUNT_ALL_HISTORY_EVENT));
        // CR-P2-04：首段 4s 内快轮询；超时后只要还露着就慢轮询（快照晚到 / 慢连），
        // 换 ?message= 或再次点同一命中（visible 抖动）会重跑本连接。
        window.dispatchEvent(
          new CustomEvent(REVEAL_MESSAGE_EVENT, {
            detail: { messageId, channelId },
          }),
        );
        const elapsed = Date.now() - started;
        if (elapsed >= MESSAGE_FIND_MAX_WAIT_MS) return;
        const delay = elapsed < MESSAGE_FIND_WAIT_MS ? 150 : 1000;
        timer = setTimeout(attempt, delay);
      };
      timer = setTimeout(attempt, 60);
      return () => {
        if (timer) clearTimeout(timer);
        release?.();
      };
    },
  );

  return null;
}
