import { type RefObject, useLayoutEffect, useRef } from "react";
import { useWindowEvent } from "./use-dom-events";
import { useInertRoot } from "./use-inert-root";

/**
 * 可在模态框内参与键盘 Tab 循环的启用态交互元素选择器。
 * 覆盖按钮、链接、表单输入（不含 type="hidden"）及显式非负 tabindex 控件。
 */
export const MODAL_FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  'a[href]:not([aria-disabled="true"])',
  'input:not(:disabled):not([type="hidden"])',
  "textarea:not(:disabled)",
  "select:not(:disabled)",
  '[tabindex]:not([tabindex="-1"]):not(:disabled)',
].join(", ");

/** 判断元素是否真正可见且可被键盘聚焦（过滤 hidden、aria-hidden、inert 与隐藏样式）。 */
export function isFocusableElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute("aria-disabled") === "true") return false;
  if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
  if (
    typeof window === "undefined" ||
    typeof getComputedStyle !== "function"
  ) {
    return true;
  }
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function getFocusableDescendants(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR),
  ).filter(isFocusableElementVisible);
}

function canRestoreFocusTo(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (!el.isConnected) return false;
  if ((el as HTMLInputElement).disabled) return false;
  return true;
}

function restoreOpenerFocus(
  openerRef: RefObject<Element | null>,
  restoreFocusRef: RefObject<boolean>,
): void {
  const opener = openerRef.current;
  openerRef.current = null;
  if (restoreFocusRef.current && canRestoreFocusTo(opener)) {
    opener.focus({ preventScroll: true });
  }
}

export type UseModalFocusContainmentOptions = {
  /** 当前模态覆盖层是否处于激活状态。 */
  active: boolean;
  /** 模态框根容器 ref；当无可用子控件时将作为焦点兜底（需带 `tabIndex={-1}`）。 */
  containerRef: RefObject<HTMLElement | null>;
  /** 可选初始聚焦目标 ref（若不可用则回退至首个可见可聚焦子控件，再回退至容器自身）。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** 关闭或卸载时是否将焦点归还给打开前的触发元素，默认 `true`。 */
  restoreFocus?: boolean;
};

/**
 * 自定义 Portal 模态框统一焦点隔离 Hook（WCAG 2.4.3 / 2.4.11 / 2.1.1 / 2.1.2）：
 * 1. 先经 `useInertRoot(active)` 在 `useLayoutEffect` 对 `#root` 施加引用计数 `inert` 锁，
 *    并在关闭时先解除 `inert` 再执行焦点归还；
 * 2. 打开时保存 `document.activeElement`，并把焦点移入 `initialFocusRef` → 首个可见子控件 → 容器本身；
 * 3. 在 `window` 冒泡阶段拦截未 `defaultPrevented` 的 `Tab` / `Shift+Tab`，将焦点严格限制在容器内，
 *    且不干扰 `LiveScreen` 在捕获阶段向远端浏览器转发的按键。
 */
export function useModalFocusContainment({
  active,
  containerRef,
  initialFocusRef,
  restoreFocus = true,
}: UseModalFocusContainmentOptions): void {
  const openerRef = useRef<Element | null>(null);
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;

  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  // 1. 先于 useInertRoot 捕获打开前的焦点元素，避免浏览器在给 #root 加 inert 时先行 blur。
  useLayoutEffect(() => {
    if (!active || typeof document === "undefined") return;
    openerRef.current = document.activeElement;
  }, [active]);

  // 2. 经 useInertRoot 在 useLayoutEffect 中锁住 #root；关闭或卸载时先执行本 effect 的 cleanup 解除 inert。
  useInertRoot(active);

  // 3. 打开时把焦点移入弹窗；active 由 true 切为 false（组件保持挂载、退场动画尚未卸载 DOM）时，
  //    必须在 layout setup 阶段（React DOM `resetAfterCommit` 之后）归还焦点，避免 React 恢复退场节点焦点。
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    if (!active) {
      restoreOpenerFocus(openerRef, restoreFocusRef);
      return;
    }

    const container = containerRef.current;
    if (!container) return;

    const preferred = initialFocusRefRef.current?.current ?? null;
    if (
      preferred?.isConnected &&
      (preferred === container ||
        (container.contains(preferred) &&
          isFocusableElementVisible(preferred)))
    ) {
      preferred.focus({ preventScroll: true });
    } else {
      const first = getFocusableDescendants(container)[0];
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    }
  }, [active, containerRef]);

  // 4. 组件在 active 状态下直接卸载时不会再触发下一次 layout setup，
  //    由本卸载 effect（位于 useInertRoot 之后）在 #root 解除 inert 后归还焦点。
  useLayoutEffect(() => {
    return () => {
      if (typeof document === "undefined") return;
      restoreOpenerFocus(openerRef, restoreFocusRef);
    };
  }, []);

  // 冒泡阶段监听且遵循 event.defaultPrevented，确保不与捕获阶段（如 LiveScreen 远端键位转发）冲突。
  useWindowEvent(
    "keydown",
    active
      ? (event) => {
          if (event.key !== "Tab" || event.defaultPrevented) return;
          const container = containerRef.current;
          if (!container) return;

          const focusable = getFocusableDescendants(container);
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (!first || !last) {
            event.preventDefault();
            container.focus({ preventScroll: true });
            return;
          }

          const current = document.activeElement as HTMLElement | null;
          if (!current || !focusable.includes(current)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus({ preventScroll: true });
          } else if (first === last) {
            event.preventDefault();
          } else if (event.shiftKey && current === first) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          } else if (!event.shiftKey && current === last) {
            event.preventDefault();
            first.focus({ preventScroll: true });
          }
        }
      : null,
    false,
  );
}
