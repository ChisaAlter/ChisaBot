export function installFocusModality(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const navKeys = new Set([
    "Tab",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Escape",
  ]);
  const root = document.documentElement;
  root.dataset.focusModality = "pointer";
  const onPointerDown = () => {
    root.dataset.focusModality = "pointer";
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      root.dataset.focusModality = "pointer";
      return;
    }
    if (navKeys.has(event.key)) {
      root.dataset.focusModality = "keyboard";
    }
  };
  window.addEventListener("pointerdown", onPointerDown, {
    capture: true,
    passive: true,
  });
  window.addEventListener("keydown", onKeyDown, {
    capture: true,
    passive: true,
  });
  return () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    delete root.dataset.focusModality;
  };
}
