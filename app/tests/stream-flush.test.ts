import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { act, cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";
import {
  abortAllSessions,
  ConversationSession,
  clearLiveMessageText,
  clearLiveReasoningText,
  clearLiveToolCallArgs,
  setLiveMessageText,
  touchLiveStreamActivity,
  useConversationSession,
  useLiveMessageText,
  useLiveStreamActivity,
} from "@/lib/chat/session-client";
import {
  BACKGROUND_FLUSH_MS,
  clearThreadFlushState,
  FOREGROUND_FLUSH_MS,
  flushAll,
  flushThreadNow,
  resetStreamFlushForTest,
  type StreamFlushReason,
  scheduleThreadFlush,
  setStreamFlushObserver,
  setThreadVisibility,
} from "@/lib/chat/stream-flush";

type FakeTimer = {
  id: number;
  at: number;
  cb: () => void;
  kind: "timeout" | "raf";
  cancelled: boolean;
};

function installFakeClock() {
  const realNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realRaf = globalThis.requestAnimationFrame;
  const realCaf = globalThis.cancelAnimationFrame;

  let clockMs = 1000;
  let nextId = 1;
  const queue: FakeTimer[] = [];

  performance.now = () => clockMs;
  globalThis.setTimeout = ((cb: TimerHandler, delay?: number) => {
    const id = nextId++;
    queue.push({
      id,
      at: clockMs + Math.max(0, Number(delay ?? 0)),
      cb: typeof cb === "function" ? (cb as () => void) : () => {},
      kind: "timeout",
      cancelled: false,
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const entry = queue.find((item) => item.id === Number(id));
    if (entry) entry.cancelled = true;
  }) as typeof clearTimeout;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.push({
      id,
      at: clockMs + 16,
      cb: () => cb(clockMs),
      kind: "raf",
      cancelled: false,
    });
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    const entry = queue.find((item) => item.id === id);
    if (entry) entry.cancelled = true;
  }) as typeof cancelAnimationFrame;

  const advance = (ms: number) => {
    const target = clockMs + ms;
    while (true) {
      let nextIdx = -1;
      let nextAt = target + 1;
      for (let i = 0; i < queue.length; i += 1) {
        const item = queue[i];
        if (item && !item.cancelled && item.at <= target && item.at < nextAt) {
          nextAt = item.at;
          nextIdx = i;
        }
      }
      if (nextIdx === -1) break;
      const [item] = queue.splice(nextIdx, 1);
      if (!item || item.cancelled) continue;
      clockMs = item.at;
      item.cb();
    }
    clockMs = target;
  };

  const restore = () => {
    performance.now = realNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.requestAnimationFrame = realRaf;
    globalThis.cancelAnimationFrame = realCaf;
  };

  return { advance, restore };
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
}

function subscribersOf(session: ConversationSession) {
  return (
    session as unknown as {
      subscribers: Array<Record<string, ((params: unknown) => void) | undefined>>;
    }
  ).subscribers;
}

const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(
  document,
  "hidden",
);

afterEach(() => {
  cleanup();
  resetStreamFlushForTest();
  if (originalHiddenDescriptor) {
    Object.defineProperty(document, "hidden", originalHiddenDescriptor);
  } else {
    delete (document as { hidden?: boolean }).hidden;
  }
});

describe("stream-flush scheduler", () => {
  test("coalesces rapid foreground deltas into 1 flush in 15ms and caps continuous streams at ~30Hz", () => {
    const clock = installFakeClock();
    try {
      const threadId = "th-fg-coalesce";
      let flushes = 0;
      const reasons: StreamFlushReason[] = [];
      setStreamFlushObserver((id, reason) => {
        if (id === threadId) reasons.push(reason);
      });

      const onFlush = () => {
        flushes += 1;
      };

      // Burst deltas across 15ms: 100 deltas coalesce into at most 1 flush
      for (let i = 0; i < 100; i += 1) {
        scheduleThreadFlush(threadId, onFlush);
        if (i === 25 || i === 50 || i === 75) clock.advance(5);
      }
      expect(flushes).toBe(0);
      clock.advance(1);
      expect(flushes).toBe(1);
      expect(reasons).toEqual(["frame"]);

      // Continuous 120Hz deltas (every 8ms) for 300ms
      flushes = 0;
      for (let t = 0; t < 300; t += 8) {
        scheduleThreadFlush(threadId, onFlush);
        clock.advance(8);
      }
      // FOREGROUND_FLUSH_MS = 30 => at most 10 flushes in 300ms
      expect(FOREGROUND_FLUSH_MS).toBe(30);
      expect(flushes).toBeLessThanOrEqual(10);
      expect(flushes).toBeGreaterThanOrEqual(8);
    } finally {
      clock.restore();
    }
  });

  test("throttles hidden threads (setThreadVisibility=false) to 250ms and catches up immediately on return", () => {
    const clock = installFakeClock();
    try {
      const threadId = "th-bg-vis";
      let flushes = 0;
      const reasons: StreamFlushReason[] = [];
      setStreamFlushObserver((id, reason) => {
        if (id === threadId) reasons.push(reason);
      });

      setThreadVisibility(threadId, false);
      const onFlush = () => {
        flushes += 1;
      };

      for (let i = 0; i < 20; i += 1) {
        scheduleThreadFlush(threadId, onFlush);
        clock.advance(10);
      }
      // 200ms elapsed < BACKGROUND_FLUSH_MS (250ms)
      expect(BACKGROUND_FLUSH_MS).toBe(250);
      expect(flushes).toBe(0);

      clock.advance(50);
      expect(flushes).toBe(1);
      expect(reasons.at(-1)).toBe("background");

      // Queue another delta while hidden, then return to visible -> immediate catch-up
      scheduleThreadFlush(threadId, onFlush);
      expect(flushes).toBe(1);
      setThreadVisibility(threadId, true);
      expect(flushes).toBe(2);
      expect(reasons.at(-1)).toBe("visibility");
    } finally {
      clock.restore();
    }
  });

  test("throttles when document.hidden=true and flushes on visibilitychange back to visible", () => {
    const clock = installFakeClock();
    try {
      const threadId = "th-doc-hidden";
      let flushes = 0;
      setDocumentHidden(true);

      scheduleThreadFlush(threadId, () => {
        flushes += 1;
      });
      clock.advance(200);
      expect(flushes).toBe(0);

      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(flushes).toBe(1);
    } finally {
      clock.restore();
    }
  });

  test("flushThreadNow and flushAll drain immediately even when backgrounded", () => {
    const clock = installFakeClock();
    try {
      setThreadVisibility("th-a", false);
      setThreadVisibility("th-b", false);
      let a = 0;
      let b = 0;
      scheduleThreadFlush("th-a", () => {
        a += 1;
      });
      scheduleThreadFlush("th-b", () => {
        b += 1;
      });
      expect(a).toBe(0);
      expect(b).toBe(0);

      flushThreadNow("th-a");
      expect(a).toBe(1);
      expect(b).toBe(0);

      flushAll();
      expect(a).toBe(1);
      expect(b).toBe(1);
    } finally {
      clock.restore();
    }
  });

  test("isolates throwing callbacks so sibling callbacks, observer, and later threads still drain", () => {
    const observed: Array<{ id: string; count: number }> = [];
    setStreamFlushObserver((id, _reason, count) => {
      observed.push({ id, count });
    });

    let siblingRan = false;
    let secondThreadRan = false;

    setThreadVisibility("th-err-1", false);
    setThreadVisibility("th-err-2", false);
    scheduleThreadFlush("th-err-1", () => {
      throw new Error("boom-1");
    });
    scheduleThreadFlush("th-err-1", () => {
      siblingRan = true;
    });
    scheduleThreadFlush("th-err-2", () => {
      secondThreadRan = true;
    });

    expect(() => flushAll()).toThrow("boom-1");
    expect(siblingRan).toBe(true);
    expect(secondThreadRan).toBe(true);
    expect(observed).toEqual([
      { id: "th-err-1", count: 2 },
      { id: "th-err-2", count: 1 },
    ]);
  });

  test("switching foreground -> background reschedules pending foreground flush to 250ms", () => {
    const clock = installFakeClock();
    try {
      const threadId = "th-fg-to-bg";
      let flushes = 0;
      scheduleThreadFlush(threadId, () => {
        flushes += 1;
      });
      clock.advance(8);
      setThreadVisibility(threadId, false);
      clock.advance(100);
      expect(flushes).toBe(0);
      clock.advance(150);
      expect(flushes).toBe(1);
    } finally {
      clock.restore();
    }
  });
});

describe("session-client integration", () => {
  test("boundary events flush immediately while thread is backgrounded", () => {
    const clock = installFakeClock();
    const threadId = "th-boundary-flush";
    try {
      setThreadVisibility(threadId, false);
      const session = new ConversationSession("bot-1", threadId, "bot-1");
      const subs = subscribersOf(session);
      const seen: string[] = [];

      function Reader() {
        const live = useLiveMessageText(threadId, "m-b", "");
        seen.push(`${live.text}:${live.streaming ? "1" : "0"}`);
        return h("div", null, live.text);
      }

      const view = render(h(Reader));

      // Buffered delta in background must NOT notify yet
      act(() => {
        setLiveMessageText(threadId, "m-b", "partial");
      });
      expect(seen.at(-1)).toBe(":0");

      // Boundary cases: TEXT_MESSAGE_END, TOOL_CALL_START/END/RESULT, RUN_FINISHED, RUN_ERROR, MESSAGES_SNAPSHOT
      const cases = [
        () => {
          for (const s of subs) {
            s.onTextMessageEndEvent?.({
              event: { type: "TEXT_MESSAGE_END", messageId: "m-b" },
              textMessageBuffer: "final-text",
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-tool-start");
          for (const s of subs) {
            s.onToolCallStartEvent?.({
              event: {
                type: "TOOL_CALL_START",
                toolCallId: "tc-1",
                toolCallName: "read",
              },
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-tool-end");
          for (const s of subs) {
            s.onToolCallEndEvent?.({
              event: { type: "TOOL_CALL_END", toolCallId: "tc-1" },
              messages: [],
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-tool-result");
          for (const s of subs) {
            s.onToolCallResultEvent?.({
              event: {
                type: "TOOL_CALL_RESULT",
                toolCallId: "tc-1",
                messageId: "tr-1",
                content: "ok",
              },
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-run-finished");
          for (const s of subs) {
            s.onRunFinishedEvent?.({
              event: { type: "RUN_FINISHED", threadId, runId: "r-1" },
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-run-error");
          for (const s of subs) {
            s.onRunErrorEvent?.({
              event: { type: "RUN_ERROR", message: "boom" },
            });
          }
        },
        () => {
          setLiveMessageText(threadId, "m-b", "before-snapshot");
          const snapshot: Message[] = [
            { id: "m-b", role: "assistant", content: "snapshot-text" },
          ];
          for (const s of subs) {
            s.onMessagesSnapshotEvent?.({
              event: { type: "MESSAGES_SNAPSHOT", messages: snapshot },
            });
          }
        },
      ];

      const expected = [
        "final-text:0",
        "before-tool-start:1",
        "before-tool-end:1",
        "before-tool-result:1",
        "before-run-finished:0",
        "before-run-error:0",
        "snapshot-text:0",
      ];

      for (let i = 0; i < cases.length; i += 1) {
        act(() => {
          cases[i]?.();
        });
        expect(seen.at(-1)).toBe(expected[i]);
      }

      view.unmount();
      clearLiveMessageText(threadId);
      clearLiveReasoningText(threadId);
      clearLiveToolCallArgs(threadId);
      clearThreadFlushState(threadId);
    } finally {
      clock.restore();
    }
  });

  test("touchLiveStreamActivity skips snapshot allocation when listeners.size === 0", () => {
    const threadId = "th-activity-nolistener";
    const snapshots: Array<{ streaming: boolean; lastActivityAt: number }> = [];

    // Calling without any subscriber must leave store unallocated / idle
    touchLiveStreamActivity(threadId, true, 12345);

    function Probe() {
      const snap = useLiveStreamActivity(threadId);
      snapshots.push(snap);
      return h("div", null, `${snap.streaming}:${snap.lastActivityAt}`);
    }

    render(h(Probe));
    expect(snapshots.at(-1)).toEqual({ streaming: false, lastActivityAt: 0 });

    // Once a listener is subscribed, touchLiveStreamActivity updates and notifies normally
    act(() => {
      touchLiveStreamActivity(threadId, true, 99999);
    });
    expect(snapshots.at(-1)).toEqual({ streaming: true, lastActivityAt: 99999 });
  });

  test("coalesces ACTIVITY_SNAPSHOT and ACTIVITY_DELTA without synchronous structureVersion bump", () => {
    const clock = installFakeClock();
    const threadId = "th-activity-coalesce";
    try {
      let hostRenders = 0;
      let capturedSession: ConversationSession | null = null;

      function Host() {
        hostRenders += 1;
        const { agent } = useConversationSession({
          agentId: "bot-act",
          runtimeAgentId: "bot-act",
          threadId,
        });
        capturedSession = agent;
        return h("div", null, String(agent.structuralVersion()));
      }

      const view = render(h(Host));
      expect(capturedSession).not.toBeNull();
      const session = capturedSession as unknown as ConversationSession;
      const subs = subscribersOf(session);

      const initialVersion = session.structuralVersion();
      const initialRenders = hostRenders;

      // Seed one activity message so messages.length stays constant during deltas
      const activityMsg: Message = {
        id: "act-1",
        role: "activity",
        activityType: "open-generative-ui",
        content: { step: 0 },
      };
      act(() => {
        session.setMessages([activityMsg]);
        for (const s of subs) {
          s.onMessagesChanged?.({
            messages: session.messages,
            state: session.state,
            agent: session,
          });
        }
      });
      const versionAfterSeed = session.structuralVersion();
      const rendersAfterSeed = hostRenders;
      const readStep = (): number | undefined => {
        const msg = session.messages[0];
        if (msg?.role !== "activity") return undefined;
        return (msg.content as { step?: number } | undefined)?.step;
      };
      const setStoredStep = (step: number) => {
        const msg = session.messages[0];
        if (msg?.role === "activity") {
          msg.content = { step };
        }
      };
      expect(versionAfterSeed).toBeGreaterThan(initialVersion);
      expect(rendersAfterSeed).toBeGreaterThan(initialRenders);

      // Burst 10 ACTIVITY_DELTA + ACTIVITY_SNAPSHOT events synchronously
      act(() => {
        for (let i = 1; i <= 10; i += 1) {
          const event =
            i % 2 === 0
              ? {
                  type: "ACTIVITY_SNAPSHOT",
                  messageId: "act-1",
                  activityType: "open-generative-ui",
                  content: { step: i },
                }
              : {
                  type: "ACTIVITY_DELTA",
                  messageId: "act-1",
                  activityType: "open-generative-ui",
                  patch: [{ op: "replace", path: "/step", value: i }],
                };
          setStoredStep(i);
          for (const s of subs) {
            s.onEvent?.({ event });
            s.onMessagesChanged?.({
              messages: session.messages,
              state: session.state,
              agent: session,
            });
          }
        }
      });

      // Zero synchronous structureVersion bumps or host re-renders during the burst
      expect(session.structuralVersion()).toBe(versionAfterSeed);
      expect(hostRenders).toBe(rendersAfterSeed);

      // Advance one foreground flush frame -> single coalesced bump & host render
      act(() => {
        clock.advance(20);
      });
      expect(session.structuralVersion()).toBe(versionAfterSeed + 1);
      expect(hostRenders).toBe(rendersAfterSeed + 1);
      expect(readStep()).toBe(10);

      // Boundary event RUN_FINISHED immediately flushes pending ACTIVITY_DELTA
      act(() => {
        setStoredStep(99);
        for (const s of subs) {
          s.onEvent?.({
            event: {
              type: "ACTIVITY_DELTA",
              messageId: "act-1",
              activityType: "open-generative-ui",
              patch: [{ op: "replace", path: "/step", value: 99 }],
            },
          });
          s.onMessagesChanged?.({
            messages: session.messages,
            state: session.state,
            agent: session,
          });
        }
      });
      expect(session.structuralVersion()).toBe(versionAfterSeed + 1);

      act(() => {
        for (const s of subs) {
          s.onRunFinishedEvent?.({
            event: { type: "RUN_FINISHED", threadId, runId: "r-act" },
          });
        }
      });
      expect(session.structuralVersion()).toBe(versionAfterSeed + 2);
      expect(readStep()).toBe(99);

      // Evicting/aborting session resets activityDeltaPending even with pending deltas
      act(() => {
        for (const s of subs) {
          s.onEvent?.({
            event: {
              type: "ACTIVITY_DELTA",
              messageId: "act-1",
              activityType: "open-generative-ui",
              patch: [{ op: "replace", path: "/step", value: 123 }],
            },
          });
        }
      });
      expect(session.isActivityDeltaPending()).toBe(true);
      view.unmount();
      abortAllSessions();
      expect(session.isActivityDeltaPending()).toBe(false);
    } finally {
      clearThreadFlushState(threadId);
      clock.restore();
    }
  });
});
