import { useLayoutEffect } from "react";

const lockCounts = new WeakMap<Element, number>();
const hadInertBeforeLock = new WeakMap<Element, boolean>();

function resolveInertRoot(): Element | null {
  if (typeof document === "undefined") return null;
  return document.getElementById("root") ?? document.body.firstElementChild;
}

/**
 * Ref-counted `#root` `inert` lock for modal overlays (e.g. `PageLoaderHost`, `Lightbox`).
 * Keeps the background page inert while any modal overlay is open, and only removes `inert`
 * once the last active lock releases. Uses `useLayoutEffect` so `inert` is cleared before
 * sibling focus-restoration cleanups run.
 */
export function useInertRoot(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    const root = resolveInertRoot();
    if (!root) return;

    const currentCount = lockCounts.get(root) ?? 0;
    if (currentCount === 0) {
      const alreadyInert = root.hasAttribute("inert");
      hadInertBeforeLock.set(root, alreadyInert);
      if (!alreadyInert) {
        root.setAttribute("inert", "");
      }
    }
    lockCounts.set(root, currentCount + 1);

    return () => {
      const remaining = (lockCounts.get(root) ?? 1) - 1;
      if (remaining <= 0) {
        lockCounts.delete(root);
        const wasInert = hadInertBeforeLock.get(root) ?? false;
        hadInertBeforeLock.delete(root);
        if (!wasInert) {
          root.removeAttribute("inert");
        }
      } else {
        lockCounts.set(root, remaining);
      }
    };
  }, [active]);
}
