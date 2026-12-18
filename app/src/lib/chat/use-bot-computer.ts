import { useCallback, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { useComputerAvailable } from "@/lib/deployment/queries";
import {
  lastHistoryEventWasPop,
  noteUserIntent,
  overlayHistoryActive,
  overlayHistoryMode,
} from "@/lib/overlay-back";
import { botUi, setBotUi } from "./ui-memory";

/**
 * 只在部署提供浏览器时恢复上一次打开的预览。显式 watch 链接始终能进入操作记录。
 *
 * 地址里的 `watch` 照旧（§23 / §79：刷新还在、后退能关、能发链接），但地址里没有它时（从左栏点回来、从设置 /
 * 管理回来、刷新了一个不带参数的地址），用这个机器人上次的选择——第一帧就画对，然后把地址补上
 * （replace，不多一条历史）。记住用户主动打开或关上的选择。
 * 浏览器后退把 `watch` 去掉 = 关上，也记下来，所以后退仍然能关。
 *
 * @param writeUrl 改地址：`open` 是否打开，`replace` 只替换当前这条历史。
 * @returns `[是否打开, 打开或关闭, 能否实时操作]`
 */
export function useBotComputerTab(
  agentId: string | undefined,
  watch: boolean | undefined,
  writeUrl: (open: boolean, replace: boolean) => void,
  /** 聊天从藏着变回看得见时加一（DESIGN.md §98）：这期间地址的变化不是「浏览器后退关上」。 */
  epoch = 0,
): [boolean, (open: boolean) => void, boolean] {
  const available = useComputerAvailable();
  const remembered = available && botUi(agentId)?.computer === true;
  const open = watch ?? remembered;

  const latest = useRef({ agentId, writeUrl, available });
  latest.current = { agentId, writeUrl, available };

  // 地址说开着、记的是关着（例如别人发来的链接、旧版本留下的地址）：以地址为准记下来。
  useExternalConnection(
    agentId && available && watch === true && !remembered ? agentId : false,
    (id) => {
      setBotUi(id, { computer: true });
    },
  );

  // 用记下的选择打开的：把地址补上，地址和屏幕说同一件事。
  useExternalConnection(
    agentId && open && watch === undefined
      ? `${agentId}:${objectConnectionKey(writeUrl)}`
      : false,
    () => {
      // 返回（popstate）带出来的这一帧不许写地址（CB-098 QA 第三轮）：那是在离开，不是在打开。
      if (overlayHistoryMode() && lastHistoryEventWasPop()) return;
      writeUrl(true, true);
    },
  );

  // 同一个机器人页里，地址从「开着」变成没有（浏览器后退）= 关上。
  const previous = useRef<{
    agentId: string | undefined;
    watch: boolean | undefined;
    epoch: number;
  }>({ agentId, watch, epoch });
  useExternalConnection(
    `${agentId === undefined ? "u" : `s:${agentId}`}\0${watch === undefined ? "u" : watch ? "1" : "0"}\0${epoch}`,
    () => {
      const was = previous.current;
      previous.current = { agentId, watch, epoch };
      if (
        agentId &&
        was.agentId === agentId &&
        was.epoch === epoch &&
        was.watch === true &&
        watch !== true &&
        // 只有真·后退 / 前进把参数退掉才算关上。不是后退的同地址导航也会丢 `watch`——`/` 落地跳回这段对话、
        // 左栏再点正在看的这一行、`useBotChat` 落到同一段——页面没藏过（epoch 不变），那时清了记忆，
        // 离开再回来就永远是「面板」。非后退的丢弃不清记忆，由上面的 effect 把地址补回来。
        lastHistoryEventWasPop()
      ) {
        setBotUi(agentId, { computer: false });
      }
    },
  );

  const setOpen = useCallback((next: boolean) => {
    const { agentId: id, writeUrl: write } = latest.current;
    noteUserIntent();
    if (!next || latest.current.available) setBotUi(id, { computer: next });
    // 手机上右栏抽屉开着时切标签只换地址不加历史（CB-098 QA）：否则后退会在「面板 / 计算机」之间来回，
    // 抽屉被地址重新拉开、又压一条记录，永远退不出页面。
    // 手机网页 / PWA 上 `watch` 一律 replace（CB-098 QA 第三轮）：整个右栏抽屉只占它自己那一条历史记录，
    // 切「面板 | 计算机」永远不加历史。桌面保持原来的 push（后退能关计算机）。
    write(next, overlayHistoryMode() || overlayHistoryActive());
  }, []);

  return [open, setOpen, available];
}
