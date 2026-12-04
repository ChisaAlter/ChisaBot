import { useMemo, useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import { splitLinkLines } from "@/lib/rich-previews/extract";

export const HAS_HTTP_URL_RE = /https?:\/\//i;
export const HAS_WORKSPACE_PATH_RE = /\/workspace\/|workspace\.local\//i;
export const PARTIAL_LINK_HEAD_RE = /^[ \t]*(?:\*\*|__)*[hH<[]/;

export function lastLineOf(text: string): string {
  const nl = text.lastIndexOf("\n");
  return nl === -1 ? text : text.slice(nl + 1);
}

/**
 * 文字停下 `ms` 毫秒后才返回它（流式回复时不追着半截文字跑）。
 *
 * 刚挂载时当作已经写完（历史消息、重放的记录立刻出卡）；之后每变一次都要再停 `ms` 才算写完。
 * 用单一定时器 + 截止时间戳避免流式 60fps 每帧拆装 effect/setTimeout；显式 `streaming === false` 直接返回零定时器。
 */
export function useSettledText(
  text: string,
  ms = 900,
  streaming?: boolean,
  initiallyUnsettled = false,
): string {
  const [settled, setSettled] = useState(() =>
    initiallyUnsettled && streaming !== false ? "" : text,
  );
  const latestRef = useRef(text);
  const deadlineRef = useRef(
    initiallyUnsettled && streaming !== false ? Date.now() + ms : 0,
  );
  if (latestRef.current !== text) {
    latestRef.current = text;
    if (streaming !== false) {
      deadlineRef.current = Date.now() + ms;
    }
  }
  const active = streaming !== false && settled !== text;
  useExternalConnection(active ? `settled:${ms}` : false, () => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const wait = Math.max(0, deadlineRef.current - Date.now());
      timer = setTimeout(() => {
        timer = null;
        const remaining = deadlineRef.current - Date.now();
        if (remaining > 0) {
          schedule();
          return;
        }
        setSettled(latestRef.current);
      }, wait);
    };
    schedule();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  });
  return streaming === false ? text : settled;
}

/**
 * 给 Markdown 渲染的正文：出了链接卡的那几行拿掉（和 `MessageRichPreviews` 用同一套判断，DESIGN.md §48）。
 * 只用于机器人消息；用户自己的消息原样显示。
 * 抽成零重依赖的独立模块，避免 `bot-bubbles.tsx` 静态拉入富预览卡片与弹窗全量依赖。
 */
export function useDisplayText(text: string, streaming?: boolean): string {
  const botId = useDeclaredBotId();
  const includeWorkspaceFiles = Boolean(botId);
  const settled = useSettledText(text, 900, streaming);
  const final = streaming === false || settled === text;
  return useMemo(() => {
    if (!text) return text ?? "";
    // 快速路径：不含任何链接/工作区路径且非半截链接行开头时不可能提取卡片，跳过逐行 split 与正则扫描。
    if (
      !HAS_HTTP_URL_RE.test(text) &&
      !(includeWorkspaceFiles && HAS_WORKSPACE_PATH_RE.test(text)) &&
      (final || !PARTIAL_LINK_HEAD_RE.test(lastLineOf(text)))
    ) {
      return text;
    }
    return splitLinkLines(text, { final, includeWorkspaceFiles }).display;
  }, [text, final, includeWorkspaceFiles]);
}
