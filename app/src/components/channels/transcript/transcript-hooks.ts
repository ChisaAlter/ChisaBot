import { useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import {
  previousSentAt,
  rememberSent,
  type SentAtReading,
  staysInSameTurn,
  takeSendWhileBusy,
} from "@/lib/chat/send-scroll";
import { objectConnectionKey } from "@/lib/connection-key";
import { useSharedReducedMotion } from "@/lib/motion";
import type { SendMode } from "./settle-at-end";
import { SETTLE_AFTER_HYDRATE_MS } from "./settle-at-end";
export const EMPTY_ANCHORS: ReadonlySet<string> = new Set();
export const EMPTY_MARKS: readonly number[] = [];

/** 刚发出去的那条用户消息带对齐标记多久（毫秒）。对齐在它出现的那一刻就做完了，之后留着只会被误用。 */
export const FRESH_ANCHOR_MS = 3000;

/**
 * 这段对话还在「打开」：`hydrating`，以及恢复完成后 SETTLE_AFTER_HYDRATE_MS 之内（DESIGN.md §83）。
 *
 * 恢复完成的那一刻 `hydrating` 就和恢复好的消息一起变 false，所以只看它不够：那一次提交里最先出现的最新一条
 * 用户消息是历史，不是「人刚发的」。这段时间里到的消息一律按「历史补齐」处理——不带对齐标记、不平滑滚、
 * 不记成本机发出的时刻。这段时间里人真的发了消息（少见，刚打开就发）也按贴底处理，不翻页。
 */
export function useOpeningWindow(hydrating: boolean): boolean {
  /*
   * 不用 state：恢复完成的那一次提交里就要算对。用 state 的话那一次渲染拿到的还是旧值（`setUntil` 要等下一次
   * 渲染），那一次提交里出现的用户消息已经先被当成「刚发的」处理过了——滚动容器正是在那一次提交后的微任务里
   * 读标记的。
   *
   * 只有「确实恢复过」（`hydrating` 真为 true 过）才有这个窗口：从新建对话页带着第一条消息挂上来的（`hydrating`
   * 一直是 false）没有历史要补，第一句话照旧翻页到视口上 1/3。
   */
  const recovered = useRef(hydrating);
  const startedAt = useRef(0);
  if (hydrating) {
    recovered.current = true;
    startedAt.current = 0;
  } else if (recovered.current && startedAt.current === 0) {
    startedAt.current = performance.now();
  }
  return (
    hydrating ||
    (startedAt.current > 0 &&
      performance.now() < startedAt.current + SETTLE_AFTER_HYDRATE_MS)
  );
}

/**
 * 恢复完成之后新出现的最新一条用户消息（人刚发的，或者别的设备发来的）；出现 FRESH_ANCHOR_MS 之后就没了。
 * 打开这段对话的窗口里（`opening`）到的都不是新消息：那时最新一条变了只说明历史补齐了，只重新记基线。
 * 在渲染时算出来：滚动容器在这一次提交后的微任务里读标记，晚一拍（effect 里再 setState）就错过了。
 */
export function useFreshAnchor(
  newestUserMessageId: string | null,
  opening: boolean,
  lastSentAt: SentAtReading | null = null,
  sendMode?: React.RefObject<SendMode>,
): string | null {
  const reducedMotion = useSharedReducedMotion();
  const seen = useRef<{
    baseline: string | null;
    id: string | null;
    at: number;
    last: string | null;
    continuous: boolean;
  } | null>(null);
  if (seen.current === null)
    seen.current = {
      baseline: newestUserMessageId,
      id: null,
      at: 0,
      last: newestUserMessageId,
      continuous: false,
    };
  const memo = seen.current;
  if (opening) {
    /*
     * 历史到的每一段都只是「这一段原来是这样」：最新一条换了就重新记基线，不当成新的一轮。
     * `memo.last` 照常跟着走，下一个真的发送才能拿服务器读数算出「上一条多久之前」。
     */
    if (newestUserMessageId !== memo.baseline)
      memo.baseline = newestUserMessageId;
    memo.id = null;
    memo.continuous = false;
    if (sendMode) sendMode.current = { id: null, continuous: false };
  } else if (
    newestUserMessageId !== null &&
    newestUserMessageId !== memo.baseline &&
    newestUserMessageId !== memo.id
  ) {
    const now = Date.now();
    // 发消息一律走「连续跟底」模式（continuous = true），不再触发「把用户消息翻到视口上 1/3 + 底部垫 2/3 屏空白」的翻页跳动。
    void staysInSameTurn(
      previousSentAt(memo.last, lastSentAt),
      now,
      takeSendWhileBusy(now),
    );
    void reducedMotion;
    memo.continuous = true;
    memo.id = newestUserMessageId;
    memo.at = now;
    rememberSent(newestUserMessageId, now);
    if (sendMode)
      sendMode.current = {
        id: newestUserMessageId,
        continuous: memo.continuous,
      };
  }
  memo.last = newestUserMessageId;
  const fresh =
    !opening &&
    !memo.continuous &&
    memo.id !== null &&
    memo.id === newestUserMessageId &&
    Date.now() - memo.at < FRESH_ANCHOR_MS;
  // 过期后重画一次，把标记拿掉。
  const [, expire] = useState(0);
  useExternalConnection(
    fresh ? `${objectConnectionKey(memo)}\0${memo.at}` : false,
    () => {
      const timer = window.setTimeout(
        () => expire((n) => n + 1),
        FRESH_ANCHOR_MS - (Date.now() - memo.at) + 20,
      );
      return () => window.clearTimeout(timer);
    },
  );
  return fresh ? memo.id : null;
}
