import {
  type ReactNode,
  useEffect,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

export type LivePoliteness = "polite" | "assertive";

export type AnnounceOptions = {
  /** `"polite"` uses `role="status"`, `"assertive"` uses `role="alert"`. Defaults to `"polite"`. */
  politeness?: LivePoliteness;
  /**
   * When `true`, forces re-announcement even if the same message was just announced
   * (e.g. consecutive clicks on `CopyButton` re-announcing `"已复制"`).
   */
  force?: boolean;
  /** Suppresses duplicate identical messages within this window (ms) unless `force` is true. */
  dedupeMs?: number;
};

type AnnouncerSnapshot = {
  polite: string;
  assertive: string;
};

const DEFAULT_DEDUPE_MS = 500;
const REANNOUNCE_DELAY_MS = 16;

let state: AnnouncerSnapshot = { polite: "", assertive: "" };
const lastAnnounced: Record<LivePoliteness, { text: string; at: number }> = {
  polite: { text: "", at: 0 },
  assertive: { text: "", at: 0 },
};
const pendingTimers: Record<LivePoliteness, number | undefined> = {
  polite: undefined,
  assertive: undefined,
};
const listeners = new Set<() => void>();
let fallbackHost: HTMLDivElement | null = null;
let fallbackNodes: Record<LivePoliteness, HTMLSpanElement> | null = null;

function notify() {
  for (const listener of listeners) listener();
  if (listeners.size === 0 && fallbackNodes) {
    fallbackNodes.polite.textContent = state.polite;
    fallbackNodes.assertive.textContent = state.assertive;
  }
}

function removeFallbackHost() {
  fallbackHost?.remove();
  fallbackHost = null;
  fallbackNodes = null;
}

function ensureFallbackHost() {
  if (typeof document === "undefined" || listeners.size > 0) return;
  if (fallbackHost?.isConnected && fallbackNodes) return;
  const host = document.createElement("div");
  host.className = "sr-only";
  host.dataset.liveAnnouncer = "fallback";

  const polite = document.createElement("span");
  polite.setAttribute("role", "status");
  polite.setAttribute("aria-live", "polite");
  polite.setAttribute("aria-atomic", "true");

  const assertive = document.createElement("span");
  assertive.setAttribute("role", "alert");
  assertive.setAttribute("aria-live", "assertive");
  assertive.setAttribute("aria-atomic", "true");

  host.append(polite, assertive);
  document.body.append(host);
  fallbackHost = host;
  fallbackNodes = { polite, assertive };
}

function clearPendingTimer(politeness: LivePoliteness) {
  const timer = pendingTimers[politeness];
  if (timer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(timer);
  }
  pendingTimers[politeness] = undefined;
}

function setChannelText(politeness: LivePoliteness, text: string) {
  if (state[politeness] === text) return;
  state = { ...state, [politeness]: text };
  notify();
}

/**
 * Announces a status or alert message to screen readers via persistent mounted live regions.
 * Deduplicates rapid identical updates unless `force: true` is passed, and clears + re-inserts
 * repeated identical messages so assistive technology announces consecutive actions cleanly.
 */
export function announceStatus(
  message: string,
  options: AnnounceOptions = {},
): void {
  const trimmed = message.trim();
  if (!trimmed) return;

  const politeness: LivePoliteness = options.politeness ?? "polite";
  const force = options.force ?? false;
  const dedupeMs = options.dedupeMs ?? DEFAULT_DEDUPE_MS;
  const now = Date.now();
  const prev = lastAnnounced[politeness];

  if (!force && prev.text === trimmed && now - prev.at < dedupeMs) {
    return;
  }

  lastAnnounced[politeness] = { text: trimmed, at: now };
  clearPendingTimer(politeness);
  ensureFallbackHost();

  if (state[politeness] === trimmed) {
    setChannelText(politeness, "");
    if (typeof window !== "undefined") {
      pendingTimers[politeness] = window.setTimeout(() => {
        pendingTimers[politeness] = undefined;
        setChannelText(politeness, trimmed);
      }, REANNOUNCE_DELAY_MS);
    } else {
      setChannelText(politeness, trimmed);
    }
    return;
  }

  setChannelText(politeness, trimmed);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  removeFallbackHost();
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AnnouncerSnapshot {
  return state;
}

const SERVER_SNAPSHOT: AnnouncerSnapshot = { polite: "", assertive: "" };

/**
 * Root-mounted persistent live announcer host. Portaled to `document.body` so announcements
 * remain reachable by assistive technologies even when `#root` is marked `inert` by a modal.
 */
export function LiveAnnouncer() {
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => SERVER_SNAPSHOT,
  );

  useEffect(() => {
    removeFallbackHost();
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="sr-only" data-live-announcer="root">
      <span aria-atomic="true" aria-live="polite" role="status">
        {snapshot.polite}
      </span>
      <span aria-atomic="true" aria-live="assertive" role="alert">
        {snapshot.assertive}
      </span>
    </div>,
    document.body,
  );
}

/**
 * Persistent local live region wrapper for components that maintain their own mounted status/alert text.
 */
export function LiveRegion({
  politeness = "polite",
  atomic = true,
  className = "sr-only",
  children,
}: {
  politeness?: LivePoliteness;
  atomic?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span
      aria-atomic={atomic ? "true" : undefined}
      aria-live={politeness}
      className={className}
      role={politeness === "assertive" ? "alert" : "status"}
    >
      {children}
    </span>
  );
}

/** Resets announcer state, timers, and fallback host between unit tests. */
export function resetLiveAnnouncerForTest(): void {
  clearPendingTimer("polite");
  clearPendingTimer("assertive");
  state = { polite: "", assertive: "" };
  lastAnnounced.polite = { text: "", at: 0 };
  lastAnnounced.assertive = { text: "", at: 0 };
  removeFallbackHost();
  notify();
}
