import { useState } from "react";
import { useTimeout } from "@/hooks";
import { prefersReducedMotion } from "@/lib/motion";

export const PACED_REVEAL_STORAGE_KEY = "chisabot.pacedReveal";
export const WORD_FADE_MS = 320;
export const PARTIAL_WORD_HOLDBACK_MS = 150;
export const CATCH_UP_SETTLE_MAX_MS = 500;
const MAX_PARTIAL_WORD_LEN = 32;

const WS_ONLY_RE = /^\s+$/;
/**
 * Prefix-invariant tokenizer:
 * - Whitespace runs stay separate plain text nodes (never wrapped, never merged with preceding words).
 * - CJK ideographs, kana, hangul, CJK punctuation, and fullwidth forms each occupy one token so
 *   appending "机" to "计算" leaves tokens 0..1 identical and appends token 2.
 * - Contiguous Latin/alphanumeric words group together for word-level fading.
 * - Any other single Unicode code point (punctuation/emoji) occupies one token without splitting surrogates.
 */
const WORD_FADE_TOKEN_RE =
  /\s+|[\u2E80-\u303F\u3040-\u30FF\u3100-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{20000}-\u{2EBEF}\u{30000}-\u{323AF}]|[A-Za-z0-9_\u00C0-\u024F\u1E00-\u1EFF]+|./gsu;

const TRAILING_LATIN_WORD_RE = /[A-Za-z0-9_]+$/;

const UNFADED_TAGS = new Set(["a", "code", "pre", "svg", "math", "kbd"]);
const UNFADED_CLASSES = new Set([
  "katex",
  "katex-display",
  "katex-html",
  "katex-mathml",
]);

type HastText = {
  type: "text";
  value: string;
};

type HastElement = {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
};

type HastRoot = {
  type: "root";
  children: HastNode[];
};

type HastNode = HastRoot | HastElement | HastText | { type: string };

/**
 * Returns `false` when `prefers-reduced-motion: reduce` is active or the user
 * disabled paced reveal via `localStorage["chisabot.pacedReveal"] = "0"`.
 */
export function pacedRevealPreferred(): boolean {
  if (prefersReducedMotion()) return false;
  try {
    const storage =
      typeof localStorage !== "undefined"
        ? localStorage
        : typeof window !== "undefined"
          ? window.localStorage
          : undefined;
    if (storage?.getItem(PACED_REVEAL_STORAGE_KEY) === "0") {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

/** Splits text into prefix-invariant word/CJK-character/whitespace segments. */
export function segmentWordFadeTokens(text: string): string[] {
  if (!text) return [];
  const matches = text.match(WORD_FADE_TOKEN_RE);
  return matches ?? [text];
}

/** Splits a trailing incomplete Latin/ASCII word from its already-committed prefix. */
export function splitTrailingPartialLatinWord(text: string): {
  committed: string;
  partial: string;
} {
  if (!text) return { committed: "", partial: "" };
  const match = TRAILING_LATIN_WORD_RE.exec(text);
  if (!match?.[0]) {
    return { committed: text, partial: "" };
  }
  const partial = match[0];
  if (partial.length > MAX_PARTIAL_WORD_LEN) {
    return { committed: text, partial: "" };
  }
  return {
    committed: text.slice(0, text.length - partial.length),
    partial,
  };
}

export type PartialWordHoldback = {
  resolve: (
    text: string,
    now: number,
    streaming: boolean,
  ) => { text: string; holdUntil: number | null };
  isHolding: () => boolean;
  reset: () => void;
};

/**
 * Holds back an incomplete trailing Latin word for up to `holdbackMs` (default 150ms)
 * while streaming so English words do not flash half-typed prefixes.
 */
export function createPartialWordHoldback(
  holdbackMs = PARTIAL_WORD_HOLDBACK_MS,
): PartialWordHoldback {
  let lastRaw = "";
  let partialStart = -1;
  let partialSince = 0;
  let holding = false;

  const reset = () => {
    lastRaw = "";
    partialStart = -1;
    partialSince = 0;
    holding = false;
  };

  return {
    reset,
    isHolding: () => holding,
    resolve(text: string, now: number, streaming: boolean) {
      if (!streaming || !text) {
        reset();
        return { text, holdUntil: null };
      }
      if (lastRaw.length > 0 && !text.startsWith(lastRaw)) {
        reset();
        lastRaw = text;
        return { text, holdUntil: null };
      }
      lastRaw = text;
      const { committed, partial } = splitTrailingPartialLatinWord(text);
      if (!partial) {
        partialStart = -1;
        partialSince = 0;
        holding = false;
        return { text, holdUntil: null };
      }
      if (partialStart !== committed.length) {
        partialStart = committed.length;
        partialSince = now;
      }
      const holdUntil = partialSince + holdbackMs;
      if (now >= holdUntil) {
        holding = false;
        return { text, holdUntil: null };
      }
      holding = true;
      return { text: committed, holdUntil };
    },
  };
}

function classListOf(properties: Record<string, unknown> | undefined): string[] {
  const raw = properties?.className;
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw === "string") {
    return raw.split(/\s+/).filter(Boolean);
  }
  return [];
}

function isUnfadedElement(node: HastElement): boolean {
  if (UNFADED_TAGS.has(node.tagName.toLowerCase())) return true;
  const classes = classListOf(node.properties);
  return classes.some((cls) => UNFADED_CLASSES.has(cls));
}

function ensureWordFadeClass(node: HastElement): void {
  const props = node.properties ?? {};
  const classes = classListOf(props);
  if (!classes.includes("word-fade-content")) {
    props.className = [...classes, "word-fade-content"];
    node.properties = props;
  }
}

function transformElementChildren(node: HastElement): void {
  if (isUnfadedElement(node)) return;
  let changed = false;
  const nextChildren: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && "value" in child && typeof child.value === "string") {
      const value = child.value;
      if (value.length === 0) {
        nextChildren.push(child);
        continue;
      }
      const tokens = segmentWordFadeTokens(value);
      let wrappedAny = false;
      for (const token of tokens) {
        if (WS_ONLY_RE.test(token)) {
          nextChildren.push({ type: "text", value: token });
        } else {
          wrappedAny = true;
          nextChildren.push({
            type: "element",
            tagName: "span",
            properties: { dataWordFade: "" },
            children: [{ type: "text", value: token }],
          });
        }
      }
      if (wrappedAny) changed = true;
      continue;
    }
    if (
      child.type === "element" &&
      "tagName" in child &&
      "children" in child &&
      Array.isArray(child.children)
    ) {
      transformElementChildren(child as HastElement);
    }
    nextChildren.push(child);
  }
  if (changed) {
    node.children = nextChildren;
    ensureWordFadeClass(node);
  }
}

function wordFadeTransformer(tree: unknown): unknown {
  if (!tree || typeof tree !== "object" || !("children" in tree)) return tree;
  const root = tree as HastRoot;
  if (!Array.isArray(root.children)) return tree;
  for (const child of root.children) {
    if (
      child &&
      typeof child === "object" &&
      child.type === "element" &&
      "tagName" in child &&
      "children" in child &&
      Array.isArray(child.children)
    ) {
      transformElementChildren(child as HastElement);
    }
  }
  return tree;
}

/**
 * Named HAST rehype plugin that wraps streaming text tokens in `<span data-word-fade="">`
 * using prefix-invariant CJK-char / Latin-word segmentation, skipping excluded tags and `.katex`.
 */
export function rehypeWordFade(this: unknown) {
  return wordFadeTransformer;
}

const wordFadePluginVariants = new WeakMap<unknown[], unknown[]>();
const EMPTY_PLUGINS: unknown[] = [];

/** Returns a stable `rehypePlugins` array reference with `rehypeWordFade` appended. */
export function withWordFade<T>(plugins: T[] | undefined): T[] {
  const base = (plugins ?? EMPTY_PLUGINS) as unknown[];
  let cached = wordFadePluginVariants.get(base);
  if (!cached) {
    cached = [...base, rehypeWordFade];
    wordFadePluginVariants.set(base, cached);
  }
  return cached as T[];
}

/**
 * Keeps word-fade active while streaming and lingers for `fadeMs` (default 320ms)
 * after streaming ends so the last word finishes fading before spans are removed.
 */
export function useWordFading(
  active: boolean,
  fadeMs = WORD_FADE_MS,
): boolean {
  const preferred = pacedRevealPreferred();
  const wantActive = active && preferred;
  const [prevWantActive, setPrevWantActive] = useState(wantActive);
  const [lingering, setLingering] = useState(false);
  if (prevWantActive !== wantActive) {
    setPrevWantActive(wantActive);
    if (wantActive && lingering) {
      setLingering(false);
    } else if (!wantActive && preferred && fadeMs > 0) {
      setLingering(true);
    } else if (!preferred && lingering) {
      setLingering(false);
    }
  }
  const isLingering = !wantActive && preferred && lingering;
  useTimeout(
    () => setLingering(false),
    isLingering ? Math.max(0, fadeMs) : null,
    isLingering ? fadeMs : null,
  );
  return wantActive || isLingering;
}

const activeCatchUpCleanups = new WeakMap<HTMLElement, () => void>();

function stampUnsettledWordFades(root: HTMLElement): void {
  const selector = root.matches?.(".word-fading")
    ? "[data-word-fade]:not([data-word-settled])"
    : ".word-fading [data-word-fade]:not([data-word-settled])";
  const nodes = root.querySelectorAll<HTMLElement>(selector);
  for (const node of nodes) {
    node.setAttribute("data-word-settled", "");
  }
}

/**
 * Stamps existing and imminent catch-up word-fade spans inside a scoped container
 * (never `document.body` / `document.documentElement`) with `data-word-settled=""`
 * so tab return does not replay fade animations.
 */
export function settleCatchUpFades(
  root: HTMLElement | null | undefined,
  maxWaitMs = CATCH_UP_SETTLE_MAX_MS,
): () => void {
  if (typeof document === "undefined" || !root) return () => {};
  if (root === document.body || root === document.documentElement) {
    return () => {};
  }
  activeCatchUpCleanups.get(root)?.();
  stampUnsettledWordFades(root);

  if (typeof MutationObserver === "undefined") {
    return () => {};
  }

  let closed = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    observer.disconnect();
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (activeCatchUpCleanups.get(root) === cleanup) {
      activeCatchUpCleanups.delete(root);
    }
  };

  const scheduleSettle = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        stampUnsettledWordFades(root);
        cleanup();
      });
    } else {
      stampUnsettledWordFades(root);
      cleanup();
    }
  };

  const observer = new MutationObserver(() => {
    if (closed) return;
    stampUnsettledWordFades(root);
    scheduleSettle();
  });
  observer.observe(root, { childList: true, subtree: true });

  timerId = setTimeout(() => {
    stampUnsettledWordFades(root);
    cleanup();
  }, Math.max(0, maxWaitMs));

  activeCatchUpCleanups.set(root, cleanup);
  return cleanup;
}
