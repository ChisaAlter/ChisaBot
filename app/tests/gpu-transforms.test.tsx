import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h } from "react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { WorkspaceFilesPanel } from "@/components/computer/workspace-files-panel";
import {
  GlassButtonGroup,
  GlassButtonGroupItem,
} from "@/components/ui/liquid-glass";
import {
  type PageLoaderControl,
  PageLoaderHost,
  runWithPageLoader,
} from "@/components/ui/page-loader";
import {
  abortAllSessions,
  abortSessionsForAgent,
  ConversationSession,
  resetStreamingActiveForTest,
  useConversationSession,
} from "@/lib/chat/session-client";
import type { PcBridge } from "@/lib/pc-bridge";

type SubscriberMap = Record<string, ((params: unknown) => void) | undefined>;

function subscribersOf(session: ConversationSession): SubscriberMap[] {
  return (
    session as unknown as {
      subscribers: SubscriberMap[];
    }
  ).subscribers;
}

function emitEvent(
  session: ConversationSession,
  hook: string,
  params: unknown,
): void {
  for (const sub of subscribersOf(session)) {
    sub[hook]?.(params);
  }
}

function installPcBridge(
  impl?: (active: boolean) => unknown,
): { calls: boolean[]; restore: () => void } {
  const calls: boolean[] = [];
  const hadOwn = Object.hasOwn(window, "chisabotPC");
  const previous = window.chisabotPC;
  const mockBridge = {
    setStreamingActive: (active: boolean) => {
      calls.push(active);
      return impl ? impl(active) : Promise.resolve(true);
    },
  } as unknown as PcBridge;
  window.chisabotPC = mockBridge;
  return {
    calls,
    restore: () => {
      if (hadOwn) {
        window.chisabotPC = previous;
      } else {
        delete window.chisabotPC;
      }
    },
  };
}

function defineElementBox(
  el: HTMLElement,
  offsetLeft: number,
  offsetWidth: number,
): void {
  Object.defineProperty(el, "offsetLeft", {
    configurable: true,
    get: () => offsetLeft,
  });
  Object.defineProperty(el, "offsetWidth", {
    configurable: true,
    get: () => offsetWidth,
  });
}

afterEach(() => {
  cleanup();
  abortAllSessions();
  resetStreamingActiveForTest();
});

describe("session-level setStreamingActive", () => {
  test("prose run acquires on RUN_STARTED, stays active past TEXT_MESSAGE_END, releases on RUN_FINISHED", () => {
    const bridge = installPcBridge();
    try {
      const threadId = "th-f2-prose";
      const session = new ConversationSession("bot-prose", threadId, "bot-prose");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId, runId: "r-prose-1" },
      });
      emitEvent(session, "onTextMessageStartEvent", {
        event: { type: "TEXT_MESSAGE_START", messageId: "m-1" },
      });
      emitEvent(session, "onTextMessageContentEvent", {
        event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "hi" },
        textMessageBuffer: "",
      });
      emitEvent(session, "onTextMessageEndEvent", {
        event: { type: "TEXT_MESSAGE_END", messageId: "m-1" },
        textMessageBuffer: "hi",
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId, runId: "r-prose-1" },
      });
      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId, runId: "r-prose-1" },
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("tool-only run (zero TEXT_MESSAGE_CONTENT) keeps setStreamingActive(true) until RUN_FINISHED", () => {
    const bridge = installPcBridge();
    try {
      const threadId = "th-f2-tool";
      const session = new ConversationSession("bot-tool", threadId, "bot-tool");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId, runId: "r-tool-1" },
      });
      emitEvent(session, "onToolCallStartEvent", {
        event: {
          type: "TOOL_CALL_START",
          toolCallId: "tc-1",
          toolCallName: "shell",
        },
      });
      emitEvent(session, "onToolCallArgsEvent", {
        event: { type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: "{}" },
        toolCallBuffer: "",
      });
      emitEvent(session, "onToolCallEndEvent", {
        event: { type: "TOOL_CALL_END", toolCallId: "tc-1" },
        messages: [],
      });
      emitEvent(session, "onToolCallResultEvent", {
        event: {
          type: "TOOL_CALL_RESULT",
          toolCallId: "tc-1",
          messageId: "tr-1",
          content: "done",
        },
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId, runId: "r-tool-1" },
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("reasoning-only run keeps setStreamingActive(true) until RUN_FINISHED", () => {
    const bridge = installPcBridge();
    try {
      const threadId = "th-f2-reason";
      const session = new ConversationSession(
        "bot-reason",
        threadId,
        "bot-reason",
      );
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId, runId: "r-reason-1" },
      });
      emitEvent(session, "onReasoningMessageStartEvent", {
        event: { type: "REASONING_MESSAGE_START", messageId: "rs-1" },
      });
      emitEvent(session, "onReasoningMessageContentEvent", {
        event: {
          type: "REASONING_MESSAGE_CONTENT",
          messageId: "rs-1",
          delta: "thinking",
        },
        reasoningMessageBuffer: "",
      });
      emitEvent(session, "onReasoningMessageEndEvent", {
        event: { type: "REASONING_MESSAGE_END", messageId: "rs-1" },
        reasoningMessageBuffer: "thinking",
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId, runId: "r-reason-1" },
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("synthetic connect replay ignores idle snapshot, upgrades on chisabot.execution", () => {
    const bridge = installPcBridge();
    try {
      const threadId = "th-f2-connect";
      const session = new ConversationSession("bot-conn", threadId, "bot-conn");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId, runId: "connect:abc" },
      });
      emitEvent(session, "onMessagesSnapshotEvent", {
        event: { type: "MESSAGES_SNAPSHOT", messages: [] },
      });
      expect(bridge.calls).toEqual([]);

      emitEvent(session, "onCustomEvent", {
        event: {
          type: "CUSTOM",
          name: "chisabot.execution",
          value: { runId: "live-run-9" },
        },
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId, runId: "live-run-9" },
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("concurrent dual runs ref-count transitions 0->1 and 1->0 without duplicates", () => {
    const bridge = installPcBridge();
    try {
      const sessionA = new ConversationSession("bot-a", "th-f2-a", "bot-a");
      const sessionB = new ConversationSession("bot-b", "th-f2-b", "bot-b");

      emitEvent(sessionA, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-a", runId: "r-a1" },
      });
      // Duplicate event on sessionA must not double-increment or re-emit
      emitEvent(sessionA, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-a", runId: "r-a1" },
      });
      emitEvent(sessionA, "onToolCallStartEvent", {
        event: {
          type: "TOOL_CALL_START",
          toolCallId: "tc-a1",
          toolCallName: "read",
        },
      });
      emitEvent(sessionB, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-b", runId: "r-b1" },
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(sessionA, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId: "th-f2-a", runId: "r-a1" },
      });
      expect(bridge.calls).toEqual([true]);

      emitEvent(sessionB, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId: "th-f2-b", runId: "r-b1" },
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("releases on RUN_ERROR and detachActiveRun", async () => {
    const bridge = installPcBridge();
    try {
      const session = new ConversationSession("bot-err", "th-f2-err", "bot-err");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-err", runId: "r-err-1" },
      });
      emitEvent(session, "onRunErrorEvent", {
        event: { type: "RUN_ERROR", message: "boom" },
      });
      expect(bridge.calls).toEqual([true, false]);

      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-err", runId: "r-err-2" },
      });
      expect(bridge.calls).toEqual([true, false, true]);
      await session.detachActiveRun();
      expect(bridge.calls).toEqual([true, false, true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("releases on abortSessionsForAgent, abortAllSessions, and retainSession eviction", async () => {
    const bridge = installPcBridge();
    try {
      let agentOne: ConversationSession | undefined;
      let agentTwo: ConversationSession | undefined;

      function Holder({
        id,
        threadId,
        onSession,
      }: {
        id: string;
        threadId: string;
        onSession: (s: ConversationSession) => void;
      }) {
        const { agent } = useConversationSession({
          agentId: id,
          runtimeAgentId: id,
          threadId,
        });
        onSession(agent);
        return null;
      }

      const viewOne = render(
        h(Holder, {
          id: "bot-evict-1",
          threadId: "th-f2-evict-1",
          onSession: (s) => {
            agentOne = s;
          },
        }),
      );
      const viewTwo = render(
        h(Holder, {
          id: "bot-evict-2",
          threadId: "th-f2-evict-2",
          onSession: (s) => {
            agentTwo = s;
          },
        }),
      );
      if (!agentOne || !agentTwo) throw new Error("expected mounted sessions");

      emitEvent(agentOne, "onRunStartedEvent", {
        event: {
          type: "RUN_STARTED",
          threadId: "th-f2-evict-1",
          runId: "r-e1",
        },
      });
      emitEvent(agentTwo, "onRunStartedEvent", {
        event: {
          type: "RUN_STARTED",
          threadId: "th-f2-evict-2",
          runId: "r-e2",
        },
      });
      expect(bridge.calls).toEqual([true]);

      // Aborting bot-evict-1 must NOT drop streaming while bot-evict-2 stays active
      abortSessionsForAgent("bot-evict-1");
      expect(bridge.calls).toEqual([true]);

      // Aborting all drops the final active session -> false
      abortAllSessions();
      expect(bridge.calls).toEqual([true, false]);

      // Verify retainSession eviction microtask releases active session
      viewOne.unmount();
      viewTwo.unmount();
      await Promise.resolve();

      let evicted: ConversationSession | undefined;
      const viewThree = render(
        h(Holder, {
          id: "bot-evict-3",
          threadId: "th-f2-evict-3",
          onSession: (s) => {
            evicted = s;
          },
        }),
      );
      if (!evicted) throw new Error("expected mounted session 3");
      emitEvent(evicted, "onRunStartedEvent", {
        event: {
          type: "RUN_STARTED",
          threadId: "th-f2-evict-3",
          runId: "r-e3",
        },
      });
      expect(bridge.calls).toEqual([true, false, true]);
      viewThree.unmount();
      await Promise.resolve();
      expect(bridge.calls).toEqual([true, false, true, false]);
    } finally {
      bridge.restore();
    }
  });

  test("swallows rejected promises and synchronous throws from setStreamingActive", async () => {
    const rejectBridge = installPcBridge(() =>
      Promise.reject(new Error("ipc failed")),
    );
    try {
      const session = new ConversationSession("bot-rej", "th-f2-rej", "bot-rej");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-rej", runId: "r-rej" },
      });
      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId: "th-f2-rej", runId: "r-rej" },
      });
      await Promise.resolve();
      expect(rejectBridge.calls).toEqual([true, false]);
    } finally {
      rejectBridge.restore();
    }

    const throwBridge = installPcBridge(() => {
      throw new Error("sync boom");
    });
    try {
      const session = new ConversationSession("bot-thr", "th-f2-thr", "bot-thr");
      emitEvent(session, "onRunStartedEvent", {
        event: { type: "RUN_STARTED", threadId: "th-f2-thr", runId: "r-thr" },
      });
      emitEvent(session, "onRunFinishedEvent", {
        event: { type: "RUN_FINISHED", threadId: "th-f2-thr", runId: "r-thr" },
      });
      expect(throwBridge.calls).toEqual([true, false]);
    } finally {
      throwBridge.restore();
    }
  });

  test("SmoothStreamdown no longer drives window.chisabotPC.setStreamingActive", () => {
    const bridge = installPcBridge();
    try {
      const view = render(
        h(SmoothStreamdown, { streaming: true, children: "streaming text" }),
      );
      expect(bridge.calls).toEqual([]);
      view.unmount();
      expect(bridge.calls).toEqual([]);
    } finally {
      bridge.restore();
    }
  });

  test("direct session.run() acquires on subscribe and releases on tool-only RUN_FINISHED", async () => {
    const bridge = installPcBridge();
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        const payload = [
          `data: ${JSON.stringify({ type: "RUN_STARTED", threadId: "th-f2-run", runId: "r-sse-1" })}\n\n`,
          `data: ${JSON.stringify({ type: "TOOL_CALL_START", toolCallId: "tc-sse", toolCallName: "ls" })}\n\n`,
          `data: ${JSON.stringify({ type: "RUN_FINISHED", threadId: "th-f2-run", runId: "r-sse-1" })}\n\n`,
        ].join("");
        return new Response(payload, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-chisabot-command-id": "cmd-1",
            "x-chisabot-run-id": "r-sse-1",
          },
        });
      }) as unknown as typeof fetch;

      const session = new ConversationSession("bot-sse", "th-f2-run", "bot-sse");
      await new Promise<void>((resolve, reject) => {
        const sub = session
          .run({
            threadId: "th-f2-run",
            runId: "r-sse-1",
            state: {},
            messages: [{ id: "cmd-1", role: "user", content: "run tool" }],
            tools: [],
            context: [],
            forwardedProps: {},
          })
          .subscribe({
            error: reject,
            complete: () => {
              sub.unsubscribe();
              resolve();
            },
          });
      });
      expect(bridge.calls).toEqual([true, false]);
    } finally {
      globalThis.fetch = realFetch;
      bridge.restore();
    }
  });
});

describe("compositor transforms for glow and progress bars", () => {
  test("GlassButtonGroup .lg-group-glow uses clip-path inset() with zero inline width", () => {
    const view = render(
      h(
        GlassButtonGroup,
        { ariaLabel: "Actions" },
        h(GlassButtonGroupItem, { id: "item-1" }, "One"),
        h(GlassButtonGroupItem, { id: "item-2" }, "Two"),
      ),
    );
    const group = view.container.querySelector(".lg-btn-group") as HTMLElement;
    const glow = view.container.querySelector(".lg-group-glow") as HTMLElement;
    const item1 = view.container.querySelector("#item-1") as HTMLElement;
    const item2 = view.container.querySelector("#item-2") as HTMLElement;
    defineElementBox(item1, 3, 48);
    defineElementBox(item2, 59, 80);

    expect(glow.style.width).toBe("");
    expect(glow.getAttribute("data-glow-snap")).toBe("true");
    expect(glow.style.clipPath).toContain("round 999px");

    fireEvent.pointerOver(item1);
    expect(group.classList.contains("hovering")).toBe(true);
    expect(glow.style.width).toBe("");
    expect(glow.getAttribute("data-glow-snap")).toBe("true");
    expect(glow.style.clipPath).toBe(
      "inset(0px calc(100% - 48px) 0px 0px round 999px)",
    );

    fireEvent.pointerOver(item2);
    expect(glow.style.width).toBe("");
    expect(glow.getAttribute("data-glow-snap")).toBeNull();
    expect(glow.style.clipPath).toBe(
      "inset(0px calc(100% - 136px) 0px 56px round 999px)",
    );

    fireEvent.pointerLeave(group);
    expect(group.classList.contains("hovering")).toBe(false);
    expect(glow.style.width).toBe("");

    fireEvent.pointerOver(item1);
    expect(glow.getAttribute("data-glow-snap")).toBe("true");
    expect(glow.style.clipPath).toBe(
      "inset(0px calc(100% - 48px) 0px 0px round 999px)",
    );
  });

  test("PageLoaderHost .page-loader-progress > i uses width 100% and clamped scaleX", async () => {
    const realSetTimeout = window.setTimeout;
    window.setTimeout = ((cb: TimerHandler) => {
      queueMicrotask(() => {
        if (typeof cb === "function") cb();
      });
      return 0;
    }) as unknown as typeof window.setTimeout;

    try {
      render(h(PageLoaderHost));
      let capturedControl: PageLoaderControl | undefined;
      let finishLoader: (() => void) | undefined;

      const loaderPromise = runWithPageLoader("正在导入…", async (ctl) => {
        capturedControl = ctl;
        await new Promise<void>((resolve) => {
          finishLoader = resolve;
        });
      });

      if (!capturedControl || !finishLoader) {
        throw new Error("expected page loader control");
      }
      const control = capturedControl;

      act(() => {
        control.progress(0.42);
      });
      const fill = document.body.querySelector(
        ".page-loader-progress > i",
      ) as HTMLElement;
      expect(fill.style.width).toBe("100%");
      expect(fill.style.transform).toBe("scaleX(0.42)");

      act(() => {
        control.progress(-0.5);
      });
      expect(fill.style.width).toBe("100%");
      expect(fill.style.transform).toBe("scaleX(0)");

      act(() => {
        control.progress(1.8);
      });
      expect(fill.style.width).toBe("100%");
      expect(fill.style.transform).toBe("scaleX(1)");

      await act(async () => {
        finishLoader?.();
        await loaderPromise;
      });
    } finally {
      window.setTimeout = realSetTimeout;
    }
  });

  test("WorkspaceFilesPanel .computer-files-progress-fill uses width 100% and scaleX clamped to [0.06, 1]", async () => {
    let reportProgress: ((fraction: number) => void) | undefined;
    let finishUpload: (() => void) | undefined;

    const view = render(
      h(WorkspaceFilesPanel, {
        agentId: "bot-wf",
        active: true,
        api: {
          listFiles: async () => ({ path: "", entries: [], truncated: false }),
          uploadFile: async (_botId, file, _dir, onProgress) => {
            reportProgress = onProgress;
            await new Promise<void>((resolve) => {
              finishUpload = resolve;
            });
            return { path: file.name, bytes: file.size };
          },
        },
      }),
    );

    const input = view.getByTestId("workspace-file-input") as HTMLInputElement;
    const testFile = new File(["hello"], "demo.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [testFile] } });
      await Promise.resolve();
    });

    const getFill = () =>
      view.container.querySelector(
        ".computer-files-progress-fill",
      ) as HTMLElement;
    expect(getFill().style.width).toBe("100%");
    expect(getFill().style.transform).toBe("scaleX(0.06)");

    act(() => {
      reportProgress?.(0.5);
    });
    expect(getFill().style.width).toBe("100%");
    expect(getFill().style.transform).toBe("scaleX(0.5)");

    act(() => {
      reportProgress?.(1.5);
    });
    expect(getFill().style.width).toBe("100%");
    expect(getFill().style.transform).toBe("scaleX(1)");

    await act(async () => {
      finishUpload?.();
      await Promise.resolve();
    });
  });
});
