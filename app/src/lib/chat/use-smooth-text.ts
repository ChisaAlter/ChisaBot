import { useEffect, useRef, useState } from "react";
import { useAnimationFrame, useDocumentEvent, useTimeout } from "@/hooks";
import { useKeptVisibility } from "@/lib/kept-visible";
import {
  initialReveal,
  pending,
  REVEAL_FRAME_MS,
  type RevealState,
  receive,
  step,
} from "./smooth-reveal";
import {
  createPartialWordHoldback,
  type PartialWordHoldback,
  pacedRevealPreferred,
} from "./word-fade";

/**
 * 把一路变长的流式文字按 ~30Hz 匀速放出来（规则见 smooth-reveal.ts）：
 *
 *  - 挂载时已有的内容（历史消息）直接显示，不重放；
 *  - 只在有积压且当前可见时跑 requestAnimationFrame，追平或隐藏就停，空闲时零开销；
 *  - KeepAlive 隐藏、`document.visibilityState === "hidden"`、系统「减少动态效果」
 *    或 `localStorage["chisabot.pacedReveal"] = "0"`：立刻整段显示；
 *  - 任意时刻从平滑模式切回 instant（`enabled` 变 `false`、隐藏/返回、偏好关闭）即使 `target === text`
 *    也立刻 snap 到 `target.length`，避免尾部永久截断；
 *  - 对流尾未结束的英文单词最多缓冲 150ms，避免半截单词逐字母闪烁。
 */
const FRAME_GAP_MS = REVEAL_FRAME_MS - 2;

const now = () =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

function instantMode(keptVisible: boolean): boolean {
  if (!keptVisible) return true;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return true;
  }
  return !pacedRevealPreferred();
}

export function useSmoothText(text: string, enabled = true): string {
  const keptVisibility = useKeptVisibility();
  const keptVisibilityRef = useRef(keptVisibility);
  keptVisibilityRef.current = keptVisibility;
  const visibleNow = keptVisibility.get();
  const instant = !enabled || instantMode(visibleNow);

  const state = useRef<RevealState | null>(null);
  const mountTextRef = useRef(text);
  const streamedRef = useRef(false);
  const holdbackRef = useRef<PartialWordHoldback | null>(null);
  if (state.current === null) {
    state.current = initialReveal(text, enabled ? now() : 0);
  }
  const [, force] = useState(0);
  const lastPaint = useRef(Number.NEGATIVE_INFINITY);

  if (state.current.target !== text) {
    if (text !== mountTextRef.current) streamedRef.current = true;
    // 渲染期间同步记下新内容（不触发额外渲染）；放字由下面的帧循环做。
    if (instant) {
      holdbackRef.current?.reset();
      state.current = initialReveal(text, enabled ? now() : 0);
    } else {
      state.current = receive(state.current, text, now());
    }
  } else if (instant && pending(state.current)) {
    // 末包已在 220ms 缓冲窗内到达后立即结束流/切入 instant：必须同步追平，防止尾部永久截断。
    holdbackRef.current?.reset();
    state.current = initialReveal(text, enabled ? now() : 0);
  }

  const s = state.current;
  const isPending = Boolean(s && pending(s));
  const rafActive = isPending && !instant;
  useAnimationFrame(() => {
    const cur = state.current;
    if (!cur || !pending(cur)) return;
    if (instantMode(keptVisibilityRef.current.get())) {
      holdbackRef.current?.reset();
      state.current = initialReveal(cur.target, now());
      force((n) => n + 1);
      return;
    }
    const t = now();
    if (t - lastPaint.current < FRAME_GAP_MS) return;
    const next = step(cur, t);
    state.current = next;
    if (next.cut !== cur.cut) {
      lastPaint.current = t;
      force((n) => n + 1);
    }
  }, rafActive);

  // 仅在启用流式平滑时订阅 KeepAlive 可见性变化：切后台暂停，切回立即追平（含 holdback）。
  useEffect(() => {
    if (!enabled) return;
    let wasVisible = keptVisibility.get();
    return keptVisibility.subscribe(() => {
      const nextVisible = keptVisibility.get();
      const returning = !wasVisible && nextVisible;
      wasVisible = nextVisible;
      const cur = state.current;
      if (!cur) return;
      const hasPending = pending(cur);
      const isHolding = Boolean(holdbackRef.current?.isHolding());
      if ((!nextVisible || returning) && (hasPending || isHolding)) {
        holdbackRef.current?.reset();
        if (hasPending) {
          state.current = initialReveal(cur.target, now());
        }
        force((n) => n + 1);
      }
    });
  }, [enabled, keptVisibility]);

  // 仅存在待追赶积压时挂 visibilitychange，历史/已落定消息零全局监听。
  useDocumentEvent(
    "visibilitychange",
    isPending
      ? () => {
          const cur = state.current;
          if (!cur || !pending(cur)) return;
          if (
            instantMode(keptVisibilityRef.current.get()) ||
            document.visibilityState === "visible"
          ) {
            holdbackRef.current?.reset();
            state.current = initialReveal(cur.target, now());
            force((n) => n + 1);
          }
        }
      : null,
  );

  const revealed = s.cut >= s.target.length ? s.target : s.target.slice(0, s.cut);
  let output = revealed;
  let holdDelayMs: number | null = null;
  let holdResetKey: number | null = null;
  if (streamedRef.current && enabled && !instant && revealed.length > 0) {
    if (!holdbackRef.current) {
      holdbackRef.current = createPartialWordHoldback();
    }
    const t = now();
    const resolved = holdbackRef.current.resolve(revealed, t, true);
    output = resolved.text;
    if (resolved.holdUntil !== null) {
      holdDelayMs = Math.max(0, resolved.holdUntil - t);
      holdResetKey = resolved.holdUntil;
    }
  } else if (holdbackRef.current) {
    holdbackRef.current.reset();
  }

  useTimeout(
    () => {
      force((n) => n + 1);
    },
    holdDelayMs,
    holdResetKey,
  );

  return output;
}
