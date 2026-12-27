import { type RefObject, useState } from "react";
import { useResizeObserver } from "./use-observers";

/**
 * 跟踪一个元素的实时内容盒宽度（ResizeObserver），首帧从 `getBoundingClientRect` 同步得出，
 * 元素未挂载或环境无 ResizeObserver 时为 0。供「按容器宽而不是视口宽切换文案/布局」的场景
 * （如 900 三栏窄输入框的忙碌占位短文案）——媒体查询永远描述的是视口，描述不了三栏布局下
 * 被侧栏和右栏夹窄的容器。
 */
export function useElementWidth<T extends Element>(
  target: RefObject<T | null>,
): number {
  const [width, setWidth] = useState(0);
  useResizeObserver(
    target,
    (entry) => {
      setWidth(Math.round(entry.contentRect.width));
    },
    true,
  );
  return width;
}
