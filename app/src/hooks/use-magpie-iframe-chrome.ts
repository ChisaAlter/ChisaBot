import { useEffect } from "react";

const LOGOUT_TEXT_RE = /^(退出登录|登出|log\s*out|sign\s*out)$/i;
const LOGOUT_HREF_RE = /(?:^|\/)(?:logout|signout)(?:[/?#]|$)/i;
const LOGOUT_CONTROL_SELECTOR = "button, a, [role='button'], [role='menuitem']";

function hideIfLogoutControl(el: Element): number {
  if (!el.matches(LOGOUT_CONTROL_SELECTOR)) return 0;
  const htmlEl = el as HTMLElement;
  if (htmlEl.dataset?.chisabotHiddenLogout === "true") return 0;
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const aria = (el.getAttribute("aria-label") ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const href = el.getAttribute("href") ?? "";
  const isLogout =
    LOGOUT_TEXT_RE.test(text) ||
    LOGOUT_TEXT_RE.test(aria) ||
    (href.length > 0 && LOGOUT_HREF_RE.test(href));
  if (!isLogout) return 0;
  if (htmlEl.dataset) htmlEl.dataset.chisabotHiddenLogout = "true";
  htmlEl.style?.setProperty("display", "none", "important");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("tabindex", "-1");
  return 1;
}

/**
 * 在指定文档或变动子树根内隐藏冗余退出登录控件；仅扫描传入子树，避免无关 DOM 变动触发全页遍历。
 */
export function hideLogoutControlsInDocument(
  root: Document | Element | null | undefined,
): number {
  if (!root) return 0;
  let hidden = 0;
  if ("matches" in root && typeof root.matches === "function") {
    hidden += hideIfLogoutControl(root);
    const closestControl = root.closest?.(LOGOUT_CONTROL_SELECTOR);
    if (closestControl && closestControl !== root) {
      hidden += hideIfLogoutControl(closestControl);
    }
  }
  const candidates = root.querySelectorAll(LOGOUT_CONTROL_SELECTOR);
  for (const el of candidates) {
    hidden += hideIfLogoutControl(el);
  }
  return hidden;
}

/**
 * 监听同源 iframe 的首次载入、子树増删、属性变更（href / aria-label / role）与文本变更，
 * 合批只扫描发生变化的脏子树，持续隐藏内部冗余退出按钮并在重载/卸载时断开观察器。
 */
export function useHideEmbeddedIframeLogout(
  frame: HTMLIFrameElement | null,
  active: boolean,
): void {
  useEffect(() => {
    if (!active || !frame) return;
    let observer: MutationObserver | null = null;
    let flushFrame: number | null = null;
    const dirtySubtrees = new Set<Element>();
    const dirtyControls = new Set<Element>();

    const markControlAncestors = (start: Element | null) => {
      let cur: Element | null = start;
      while (cur) {
        if (cur.matches(LOGOUT_CONTROL_SELECTOR)) {
          dirtyControls.add(cur);
        }
        cur = cur.parentElement;
      }
    };

    const cancelPendingFlush = () => {
      if (flushFrame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(flushFrame);
      }
      flushFrame = null;
      dirtySubtrees.clear();
      dirtyControls.clear();
    };

    const flushDirtyRoots = () => {
      flushFrame = null;
      const subtrees = [...dirtySubtrees];
      const controls = [...dirtyControls];
      dirtySubtrees.clear();
      dirtyControls.clear();
      for (const subtree of subtrees) {
        if (subtree.isConnected) hideLogoutControlsInDocument(subtree);
      }
      for (const control of controls) {
        if (control.isConnected) hideIfLogoutControl(control);
      }
    };

    const scheduleFlush = () => {
      if (flushFrame !== null) return;
      if (typeof requestAnimationFrame === "function") {
        flushFrame = requestAnimationFrame(flushDirtyRoots);
      } else {
        flushDirtyRoots();
      }
    };

    const syncChrome = () => {
      observer?.disconnect();
      observer = null;
      cancelPendingFlush();
      let doc: Document | null = null;
      try {
        doc = frame.contentDocument;
      } catch {
        doc = null;
      }
      if (!doc) return;
      hideLogoutControlsInDocument(doc);
      if (typeof MutationObserver !== "undefined" && doc.documentElement) {
        observer = new MutationObserver((records) => {
          for (const record of records) {
            if (record.type === "childList") {
              for (const node of record.addedNodes) {
                // 使用 nodeType === 1 而非跨窗口的 instanceof Element，确保兼容 iframe Realm 节点。
                if (node.nodeType === 1) {
                  dirtySubtrees.add(node as Element);
                } else {
                  markControlAncestors(node.parentElement);
                }
              }
              if (record.removedNodes.length > 0) {
                // 删除节点仅可能改变受影响控件自身及其按钮祖先的 textContent，不扩大到 body 全树扫描。
                markControlAncestors(
                  record.target.nodeType === 1
                    ? (record.target as Element)
                    : record.target.parentElement,
                );
              }
            } else if (record.type === "attributes") {
              if (record.target.nodeType === 1) {
                markControlAncestors(record.target as Element);
              }
            } else if (record.type === "characterData") {
              markControlAncestors(record.target.parentElement);
            }
          }
          if (dirtySubtrees.size > 0 || dirtyControls.size > 0) scheduleFlush();
        });
        observer.observe(doc.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["href", "aria-label", "role"],
          characterData: true,
        });
      }
    };
    syncChrome();
    frame.addEventListener("load", syncChrome);
    return () => {
      frame.removeEventListener("load", syncChrome);
      observer?.disconnect();
      observer = null;
      cancelPendingFlush();
    };
  }, [frame, active]);
}
