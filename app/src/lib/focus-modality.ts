const NAV_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "reset",
  "submit",
]);

const TOUCH_COMPAT_MOUSE_WINDOW_MS = 800;

type InstalledModality = {
  count: number;
  lastPointerWasTouch: boolean;
  lastTouchAt: number;
  reset: () => void;
  teardown: () => void;
};

const installedDocuments = new WeakMap<Document, InstalledModality>();

function resolveDocument(doc?: Document): Document | null {
  if (doc) return doc;
  return typeof document !== "undefined" ? document : null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const rawNode =
    "nodeType" in target && (target as Node).nodeType === 3
      ? (target as Node).parentElement
      : (target as HTMLElement);
  if (!rawNode || typeof rawNode.tagName !== "string") return false;
  if (rawNode.isContentEditable) return true;

  const editableAncestor =
    typeof rawNode.closest === "function"
      ? rawNode.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
        )
      : null;
  const candidate = (editableAncestor ?? rawNode) as HTMLElement;
  const tag = candidate.tagName.toUpperCase();

  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const inputType = (
      (candidate as HTMLInputElement).type || "text"
    ).toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  const contentEditable = candidate.getAttribute?.("contenteditable");
  return (
    contentEditable !== null &&
    contentEditable !== undefined &&
    contentEditable.toLowerCase() !== "false"
  );
}

export function hasKeyboardFocusIntent(doc?: Document): boolean {
  const targetDoc = resolveDocument(doc);
  return targetDoc?.documentElement.dataset.focusModality === "keyboard";
}

export function hasTouchFocusIntent(doc?: Document): boolean {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return false;
  return (
    installedDocuments.get(targetDoc)?.lastPointerWasTouch === true &&
    targetDoc.documentElement.dataset.focusModality !== "keyboard"
  );
}

export function markKeyboardFocus(doc?: Document): void {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return;
  const entry = installedDocuments.get(targetDoc);
  if (entry) entry.lastPointerWasTouch = false;
  targetDoc.documentElement.dataset.focusModality = "keyboard";
  delete targetDoc.documentElement.dataset.pointerType;
}

export function installFocusModality(doc?: Document): () => void {
  const targetDoc = resolveDocument(doc);
  const targetWin =
    targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (!targetDoc || !targetWin) {
    return () => {};
  }

  const existing = installedDocuments.get(targetDoc);
  if (existing) {
    existing.count += 1;
    existing.reset();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      existing.count -= 1;
      if (existing.count === 0) {
        existing.teardown();
        installedDocuments.delete(targetDoc);
      }
    };
  }

  const root = targetDoc.documentElement;
  root.dataset.focusModality = "pointer";

  const onPointerActivity = (event: Event) => {
    root.dataset.focusModality = "pointer";
    if (event.type === "touchstart") {
      entry.lastPointerWasTouch = true;
      entry.lastTouchAt = Date.now();
    } else if (
      "pointerType" in event &&
      typeof (event as PointerEvent).pointerType === "string" &&
      (event as PointerEvent).pointerType.length > 0
    ) {
      const isTouch = (event as PointerEvent).pointerType === "touch";
      entry.lastPointerWasTouch = isTouch;
      if (isTouch) entry.lastTouchAt = Date.now();
    } else if (
      event.type === "mousedown" &&
      Date.now() - entry.lastTouchAt > TOUCH_COMPAT_MOUSE_WINDOW_MS
    ) {
      entry.lastPointerWasTouch = false;
    }
    root.dataset.pointerType = entry.lastPointerWasTouch ? "touch" : "mouse";
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) {
      root.dataset.focusModality = "pointer";
      return;
    }
    if (!NAV_KEYS.has(event.key)) return;
    if (isEditableElement(event.target) && event.key !== "Tab") {
      return;
    }
    entry.lastPointerWasTouch = false;
    root.dataset.focusModality = "keyboard";
    delete root.dataset.pointerType;
  };

  targetWin.addEventListener("pointerdown", onPointerActivity, {
    capture: true,
    passive: true,
  });
  targetWin.addEventListener("mousedown", onPointerActivity, {
    capture: true,
    passive: true,
  });
  targetWin.addEventListener("touchstart", onPointerActivity, {
    capture: true,
    passive: true,
  });
  targetWin.addEventListener("keydown", onKeyDown, {
    capture: true,
    passive: true,
  });

  const entry: InstalledModality = {
    count: 1,
    lastPointerWasTouch: false,
    lastTouchAt: 0,
    reset: () => {
      entry.lastPointerWasTouch = false;
      entry.lastTouchAt = 0;
      root.dataset.focusModality = "pointer";
      delete root.dataset.pointerType;
    },
    teardown: () => {
      targetWin.removeEventListener("pointerdown", onPointerActivity, true);
      targetWin.removeEventListener("mousedown", onPointerActivity, true);
      targetWin.removeEventListener("touchstart", onPointerActivity, true);
      targetWin.removeEventListener("keydown", onKeyDown, true);
      delete root.dataset.focusModality;
      delete root.dataset.pointerType;
    },
  };

  installedDocuments.set(targetDoc, entry);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.count -= 1;
    if (entry.count === 0) {
      entry.teardown();
      installedDocuments.delete(targetDoc);
    }
  };
}
