import { useState } from "react";
import { useExternalConnection } from "@/hooks";
import { isComposing } from "@/lib/composing";
import { objectConnectionKey } from "@/lib/connection-key";
import { isEditableTarget } from "@/lib/hotkeys/use-hotkey";
import { restoreQueue } from "./thread-inbox";
import type { StopHandle } from "./turn-stop";

/**
 * CB-104: follow-ups held by Stop are drawn once — as a held item above the composer with
 * 「发送这条 / 全部发送」 — never also as a sent bubble in the transcript (which then had no reply
 * and drew the red 「这一轮没有收到回答」 card). A 「已停止」 anchored on such a follow-up moves to
 * the person's message that opened the stopped turn.
 */
type Row = { id: string; role: string };

export function hideHeldSupplements<T extends Row>(
  messages: readonly T[],
  heldIds: ReadonlySet<string>,
  stops: ReadonlySet<string>,
): { messages: readonly T[]; stops: ReadonlySet<string> } {
  if (
    !heldIds.size ||
    !messages.some(
      (message) => message.role === "user" && heldIds.has(message.id),
    )
  )
    return { messages, stops };
  const visible: T[] = [];
  const nextStops = new Set(stops);
  let lastUser: string | undefined;
  for (const message of messages) {
    if (message.role === "user" && heldIds.has(message.id)) {
      if (nextStops.delete(message.id) && lastUser) nextStops.add(lastUser);
      continue;
    }
    if (message.role === "user") lastUser = message.id;
    visible.push(message);
  }
  return { messages: visible, stops: nextStops };
}

/**
 * Esc stops the running turn from a focused composer (not mid-IME, not already handled). keyCode 229
 * is the IME still processing the key — some browsers report it without `isComposing`.
 */
export function shouldStopOnEscape(event: {
  key: string;
  keyCode?: number;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  running: boolean;
  stopping?: boolean;
}): boolean {
  return (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    !isComposing(event) &&
    event.running &&
    !event.stopping
  );
}

const OPEN_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]';

/**
 * Esc outside the composer stops the running turn too (hotkeys.ts declares it globally), but never
 * steals the key from an editable field, an already-handled event, or an open dialog/menu.
 */
export function shouldStopOnGlobalEscape(
  event: KeyboardEvent,
  state: { running: boolean; stopping?: boolean },
): boolean {
  if (
    !shouldStopOnEscape({
      ...state,
      key: event.key,
      defaultPrevented: event.defaultPrevented,
      isComposing: event.isComposing,
    })
  )
    return false;
  if (isEditableTarget(event.target)) return false;
  if (
    typeof document !== "undefined" &&
    document.querySelector(OPEN_OVERLAY_SELECTOR)
  )
    return false;
  return true;
}

type StopAttempt = {
  handle: StopHandle;
  onConfirmed: () => void;
  phase: "sending" | "waiting" | "failed";
};

/** One click, including any retries and late replies, belongs to one observed turn. */
export function useStopRequest(threadId: string) {
  const [attempt, setAttempt] = useState<StopAttempt | null>(null);
  const current = attempt?.handle.current() ? attempt : null;
  const send = (
    handle: StopHandle | null,
    onConfirmed: () => void,
  ): Promise<boolean> => {
    if (!handle?.current()) return Promise.resolve(true);
    const next: StopAttempt = { handle, onConfirmed, phase: "sending" };
    setAttempt(next);
    const settle = (phase: StopAttempt["phase"]) => {
      setAttempt((prev) => (prev === next ? { ...next, phase } : prev));
    };
    return handle.send().then(
      ({ stopped }) => {
        const stillSameTurn = handle.sameTurn
          ? handle.sameTurn()
          : handle.current();
        if (stopped && stillSameTurn) onConfirmed();
        settle("waiting");
        return stopped || !stillSameTurn;
      },
      () => {
        settle("failed");
        return false;
      },
    );
  };
  // A failed request is retryable until the turn ends. Do not detach an admission in flight.
  useExternalConnection(
    current && current.phase !== "sending" ? objectConnectionKey(current) : false,
    (_key, signal) => {
      if (!current) return;
      let inFlight = false;
      const check = async () => {
        if (inFlight || signal.aborted || document.hidden) return;
        inFlight = true;
        try {
          const state = await restoreQueue(threadId, { signal });
          if (!signal.aborted && state?.running === false) {
            setAttempt((prev) => prev === current ? null : prev);
            current.handle.detach();
          }
        } finally {
          inFlight = false;
        }
      };
      void check();
      const timer = setInterval(check, 1_500);
      document.addEventListener("visibilitychange", check);
      return () => {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", check);
      };
    },
  );
  return {
    failed: current?.phase === "failed",
    stopping: current?.phase === "sending" || current?.phase === "waiting",
    send,
    retry: () => {
      if (current) send(current.handle, current.onConfirmed);
    },
  };
}
