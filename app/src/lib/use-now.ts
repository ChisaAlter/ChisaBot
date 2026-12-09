import { useRef, useState, useSyncExternalStore } from "react";
import { createVisibilityClock } from "@/lib/visibility-clock";

/**
 * 卡片上「已用 12 秒」这类每秒走的时间共用一个时钟：整页只有一个 1 秒的 interval，
 * 第一个订阅者来时开、最后一个走时停（以前每张卡片各开一个），标签页隐藏时暂停并在切回前台时立即 tick。
 */
const clock = createVisibilityClock({ intervalMs: 1000 });

export function subscribeClock(listener: () => void): () => void {
  return clock.subscribe(listener);
}

export function clockNow(): number {
  return clock.getSnapshot();
}

/**
 * 测试用：停掉时钟并清空订阅者。共享进程里前面的测试文件可能留下没卸载的卡片（订阅者）
 * 或在假定时器下开的 interval，这里把模块状态还原成刚加载时的样子。
 */
export function resetClockForTests(): void {
  clock.reset();
}

/** 测试用：当前有几个订阅者、时钟是否在走。 */
export function clockStatus(): { subscribers: number; running: boolean } {
  return clock.status();
}

const idle = () => () => {};

/** active 时每秒更新一次的当前时间；不 active 时停在最后看到的那一刻（不订阅、不重画）。 */
export function useNow(active: boolean): number {
  const [mountedAt] = useState(() => Date.now());
  const last = useRef(mountedAt);
  const ticking = useSyncExternalStore(
    active ? subscribeClock : idle,
    clockNow,
    clockNow,
  );
  if (!active) return last.current;
  const value = Math.max(ticking, last.current);
  last.current = value;
  return value;
}
