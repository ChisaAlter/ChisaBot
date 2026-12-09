import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  preferredScrollBehavior,
  prefersReducedMotion,
  smoothScrollIntoView,
  smoothScrollTo,
} from "../src/lib/motion";

const globalScope = globalThis as { window?: unknown };
const originalWindow = globalScope.window;
const hadWindow = Object.hasOwn(globalScope, "window");

function setReducedMotion(matches: boolean): void {
  const matchMedia = (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });

  globalScope.window = { matchMedia };
}

function clearWindow(): void {
  delete globalScope.window;
}

afterEach(() => {
  if (hadWindow) {
    globalScope.window = originalWindow;
  } else {
    delete globalScope.window;
  }
});

describe("motion scroll helpers", () => {
  test("falls back safely when window or matchMedia is unavailable", () => {
    clearWindow();
    expect(prefersReducedMotion()).toBe(false);
    expect(preferredScrollBehavior()).toBe("smooth");
    expect(preferredScrollBehavior("instant")).toBe("instant");
  });

  test("resolves to auto when prefers-reduced-motion: reduce matches", () => {
    setReducedMotion(true);

    expect(prefersReducedMotion()).toBe(true);
    expect(preferredScrollBehavior()).toBe("auto");
    expect(preferredScrollBehavior("smooth")).toBe("auto");
    expect(preferredScrollBehavior("instant")).toBe("auto");

    const scrollIntoView = mock((_options?: ScrollIntoViewOptions) => {});
    const scrollTo = mock((_options?: ScrollToOptions) => {});
    const el = { scrollIntoView, scrollTo } as unknown as Element;

    smoothScrollIntoView(el);
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      block: "nearest",
      behavior: "auto",
    });

    smoothScrollIntoView(el, {
      block: "center",
      inline: "nearest",
      behavior: "smooth",
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      block: "center",
      inline: "nearest",
      behavior: "auto",
    });

    smoothScrollTo(el, { top: 0 });
    expect(scrollTo).toHaveBeenLastCalledWith({
      top: 0,
      behavior: "auto",
    });

    smoothScrollTo(el, { top: 120, behavior: "smooth" });
    expect(scrollTo).toHaveBeenLastCalledWith({
      top: 120,
      behavior: "auto",
    });
  });

  test("preserves smooth and explicit behaviors when reduced motion is not active", () => {
    setReducedMotion(false);

    expect(prefersReducedMotion()).toBe(false);
    expect(preferredScrollBehavior()).toBe("smooth");
    expect(preferredScrollBehavior("smooth")).toBe("smooth");
    expect(preferredScrollBehavior("instant")).toBe("instant");

    const scrollIntoView = mock((_options?: ScrollIntoViewOptions) => {});
    const scrollTo = mock((_options?: ScrollToOptions) => {});
    const el = { scrollIntoView, scrollTo } as unknown as Element;

    smoothScrollIntoView(el, { block: "center" });
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      block: "center",
      behavior: "smooth",
    });

    smoothScrollIntoView(el, {
      block: "nearest",
      inline: "nearest",
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      block: "nearest",
      inline: "nearest",
      behavior: "smooth",
    });

    smoothScrollTo(el, { top: 0 });
    expect(scrollTo).toHaveBeenLastCalledWith({
      top: 0,
      behavior: "smooth",
    });

    smoothScrollTo(el, { top: 0, behavior: "instant" });
    expect(scrollTo).toHaveBeenLastCalledWith({
      top: 0,
      behavior: "instant",
    });
  });

  test("ignores null, undefined, or elements without scroll methods", () => {
    setReducedMotion(true);
    expect(() => smoothScrollIntoView(null)).not.toThrow();
    expect(() => smoothScrollIntoView(undefined)).not.toThrow();
    expect(() => smoothScrollIntoView({} as Element)).not.toThrow();
    expect(() => smoothScrollTo(null, { top: 0 })).not.toThrow();
    expect(() => smoothScrollTo(undefined, { top: 0 })).not.toThrow();
    expect(() => smoothScrollTo({} as Element, { top: 0 })).not.toThrow();
  });
});
