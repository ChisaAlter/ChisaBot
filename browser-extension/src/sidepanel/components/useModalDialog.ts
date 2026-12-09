import { type RefObject, useEffect, useRef } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "object",
  "embed",
  "[contenteditable='true']",
  "[contenteditable='']",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isHiddenByStyle(el: HTMLElement): boolean {
  const view = el.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") {
    return el.style.display === "none" || el.style.visibility === "hidden";
  }
  const style = view.getComputedStyle(el);
  return style.display === "none" || style.visibility === "hidden";
}

export function isFocusableElement(
  el: HTMLElement,
  boundary?: HTMLElement,
): boolean {
  if (!el?.isConnected) return false;
  if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
  if (el.hasAttribute("disabled")) return false;
  if (el.getAttribute("tabindex") === "-1") return false;
  if (el.hidden || el.inert) return false;

  let current: HTMLElement | null = el;
  while (current) {
    if (
      current.hidden ||
      current.inert ||
      current.hasAttribute("hidden") ||
      current.hasAttribute("inert") ||
      isHiddenByStyle(current)
    ) {
      return false;
    }
    if (boundary && current === boundary) break;
    current = current.parentElement;
  }

  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates =
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const el of candidates) {
    if (isFocusableElement(el, container)) {
      result.push(el);
    }
  }
  return result;
}

export function setSiblingsInert(dialogEl: HTMLElement): () => void {
  const marked: HTMLElement[] = [];
  let current: HTMLElement | null = dialogEl;

  while (current?.parentElement) {
    const parent: HTMLElement = current.parentElement;
    for (const child of Array.from(parent.children)) {
      if (child === current || !(child instanceof HTMLElement)) continue;
      if (child.inert || child.hasAttribute("inert")) continue;
      child.inert = true;
      child.setAttribute("inert", "");
      marked.push(child);
    }
    if (parent === dialogEl.ownerDocument?.body) break;
    current = parent;
  }

  return () => {
    for (const el of marked) {
      el.inert = false;
      el.removeAttribute("inert");
    }
  };
}

export function handleModalKeyDown(
  event: KeyboardEvent,
  container: HTMLElement,
  onClose: () => void,
): void {
  if (container.inert || container.hasAttribute("inert")) return;

  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return;
  }

  if (event.key !== "Tab") return;

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = container.ownerDocument?.activeElement as HTMLElement | null;

  if (event.shiftKey) {
    if (
      !active ||
      !container.contains(active) ||
      active === first ||
      active === container
    ) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || !container.contains(active) || active === last) {
    event.preventDefault();
    first.focus();
  }
}

export interface UseModalDialogOptions {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function useModalDialog({
  open,
  onClose,
  returnFocusRef,
}: UseModalDialogOptions): RefObject<HTMLDivElement | null> {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const dialogEl = dialogRef.current;
    if (!dialogEl) return undefined;

    const doc = dialogEl.ownerDocument;
    const opener = (returnFocusRef?.current ??
      doc.activeElement) as HTMLElement | null;

    const releaseInert = setSiblingsInert(dialogEl);

    if (!dialogEl.contains(doc.activeElement)) {
      const focusables = getFocusableElements(dialogEl);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        dialogEl.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      handleModalKeyDown(event, dialogEl, () => onCloseRef.current());
    };
    doc.addEventListener("keydown", onKeyDown);

    return () => {
      doc.removeEventListener("keydown", onKeyDown);
      releaseInert();
      const target = returnFocusRef?.current ?? opener;
      if (target?.isConnected && typeof target.focus === "function") {
        target.focus();
      }
    };
  }, [open, returnFocusRef]);

  return dialogRef;
}
