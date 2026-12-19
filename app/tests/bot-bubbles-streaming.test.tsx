import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, Profiler } from "react";
import { TranscriptToolCall } from "@/components/channels/transcript/transcript-activity";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { WorkRow } from "@/components/chat/work-card";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import { ToolRendererProvider } from "@/lib/chat/renderers";
import {
  clearLiveToolCallArgs,
  setLiveToolCallArgs,
} from "@/lib/chat/session-client";
import {
  flushThreadNow,
  resetStreamFlushForTest,
} from "@/lib/chat/stream-flush";
import { resetUiMemory } from "@/lib/chat/ui-memory";

const originalResizeObserver = globalThis.ResizeObserver;

function installResizeObserverSpy() {
  let constructed = 0;
  let observed = 0;
  let disconnected = 0;

  class SpyResizeObserver {
    constructor(_callback: ResizeObserverCallback) {
      constructed += 1;
    }
    observe(_target: Element) {
      observed += 1;
    }
    unobserve(_target: Element) {}
    disconnect() {
      disconnected += 1;
    }
  }

  globalThis.ResizeObserver =
    SpyResizeObserver as unknown as typeof ResizeObserver;

  return {
    get constructed() {
      return constructed;
    },
    get observed() {
      return observed;
    },
    get disconnected() {
      return disconnected;
    },
    restore() {
      globalThis.ResizeObserver = originalResizeObserver;
    },
  };
}

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
  resetStreamFlushForTest();
  resetUiMemory();
});

describe("BotBubbles streaming ResizeObserver stability", () => {
  test("constructs ResizeObserver exactly once across 50 streaming frames in bubble mode and disconnects on doc mode", () => {
    const spy = installResizeObserverSpy();
    try {
      const view = render(
        h(
          TooltipProvider,
          null,
          h(BotBubbles, {
            streaming: true,
            text: "你好",
          }),
        ),
      );

      expect(spy.constructed).toBe(1);
      expect(spy.observed).toBe(1);
      expect(spy.disconnected).toBe(0);

      // Stream 50 incremental frames while staying in short bubble mode
      let text = "你好";
      for (let i = 1; i <= 50; i += 1) {
        text = i % 2 === 0 ? `${text}啊` : `${text}呀`;
        view.rerender(
          h(
            TooltipProvider,
            null,
            h(BotBubbles, {
              streaming: true,
              text,
            }),
          ),
        );
      }

      expect(spy.constructed).toBe(1);
      expect(spy.disconnected).toBe(0);

      // Transition to doc mode via heading + fenced code block trigger
      const docText = `${text}\n\n# 标题\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
      view.rerender(
        h(
          TooltipProvider,
          null,
          h(BotBubbles, {
            streaming: true,
            text: docText,
          }),
        ),
      );

      expect(spy.disconnected).toBe(1);
      expect(spy.constructed).toBe(1);

      // Further streaming updates in doc mode must never recreate ResizeObserver
      for (let i = 1; i <= 5; i += 1) {
        view.rerender(
          h(
            TooltipProvider,
            null,
            h(BotBubbles, {
              streaming: true,
              text: `${docText}\n第 ${i} 行`,
            }),
          ),
        );
      }
      expect(spy.constructed).toBe(1);
      expect(spy.disconnected).toBe(1);
    } finally {
      spy.restore();
    }
  });
});

describe("WorkRow and TranscriptToolCall leaf optimizations", () => {
  test("WorkRow skips rendering timeline body while collapsed and keeps body mounted after first open for collapse animation", () => {
    const view = render(
      h(WorkRow, {
        turnKey: "turn-lazy-timeline",
        live: true,
        showThinking: true,
        reasoning: "先检查配置",
        calls: [
          {
            id: "c-1",
            name: "web_search",
            arguments: JSON.stringify({ query: "chisabot" }),
            done: false,
          },
        ],
      }),
    );

    expect(view.queryByTestId("chat-work-steps")).toBeNull();
    expect(view.container.querySelector(".tl-steps-list")).toBeNull();

    fireEvent.click(view.getByTestId("chat-work-card"));
    expect(view.getByTestId("chat-work-steps")).toBeTruthy();
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      "先检查配置",
    );

    // Re-collapsing keeps the drawn body mounted so the 180ms grid-template-rows collapse runs cleanly
    fireEvent.click(view.getByTestId("chat-work-card"));
    expect(view.container.querySelector(".tl-steps-list")).toBeTruthy();
    expect(
      view.container.querySelector(".tl-collapse")?.getAttribute("data-open"),
    ).toBe("false");
  });

  test("WorkRow keeps hook order stable across text === null <-> text !== null transitions", () => {
    const view = render(
      h(WorkRow, {
        turnKey: "turn-hooks-stability",
        live: true,
        showThinking: false,
        calls: [],
      }),
    );
    expect(view.container.innerHTML).toBe("");

    view.rerender(
      h(WorkRow, {
        turnKey: "turn-hooks-stability",
        live: true,
        showThinking: true,
        reasoning: "hi",
        calls: [],
      }),
    );
    expect(view.getByTestId("chat-work-card")).toBeTruthy();

    view.rerender(
      h(WorkRow, {
        turnKey: "turn-hooks-stability",
        live: true,
        showThinking: false,
        calls: [],
      }),
    );
    expect(view.container.innerHTML).toBe("");
  });

  test("TranscriptToolCall skips live arg updates when using ServerToolLine fallback", () => {
    const threadId = "th-tool-fallback";
    setLiveToolCallArgs(threadId, "tc-fallback", '{"query":"initial"}');
    flushThreadNow(threadId);
    let commits = 0;

    render(
      <ToolRendererProvider>
        <ConversationScopeProvider agentId="bot-1" threadId={threadId}>
          <Profiler
            id="transcript-tool-call-fallback"
            onRender={() => {
              commits += 1;
            }}
          >
            <TranscriptToolCall
              args="{}"
              delay={0}
              name="unregistered_mcp_tool"
              toolCallId="tc-fallback"
            />
          </Profiler>
        </ConversationScopeProvider>
      </ToolRendererProvider>,
    );

    const commitsBefore = commits;
    act(() => {
      setLiveToolCallArgs(
        threadId,
        "tc-fallback",
        '{"query":"updated-delta"}',
      );
      flushThreadNow(threadId);
    });
    expect(commits).toBe(commitsBefore);
    clearLiveToolCallArgs(threadId);
  });
});
