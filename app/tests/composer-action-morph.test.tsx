import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Segment } from "prompt-area/helpers";
import { createRef, useRef } from "react";
import {
  ComposerActionButton,
  ComposerStopButton,
} from "@/components/channels/composer/composer-action-button";
import { useComposerActionSections } from "@/components/channels/composer/use-composer-action-sections";
import { useComposerReplyQuoteBar } from "@/components/channels/composer/use-composer-reply-quote-bar";

afterEach(() => {
  cleanup();
});

function ActionHarness(overrides: {
  canSend?: boolean;
  canStopWhileRunning?: boolean;
  disabled?: boolean;
  effectiveIsAdmin?: boolean;
  needsModelSetup?: boolean;
  onConfigureModel?: () => void;
  onRetryStop?: () => void;
  onStop?: () => void;
  focusEditor?: () => void;
  parking?: boolean;
  stopFailed?: boolean;
  stopping?: boolean;
}) {
  const sections = useComposerActionSections({
    actionClassName: "composer-send-btn",
    attachmentsEnabled: false,
    canAttach: false,
    canSend: overrides.canSend ?? true,
    canStopWhileRunning: overrides.canStopWhileRunning ?? false,
    chatFileAgentId: null,
    configureModelBtnRef: createRef<HTMLButtonElement>(),
    disabled: overrides.disabled ?? false,
    draft: {
      text: "hello",
      agentId: null,
      commandIds: [],
      isEmpty: false,
      attachments: [],
    },
    effectiveIsAdmin: overrides.effectiveIsAdmin ?? true,
    fileInputRef: createRef<HTMLInputElement>(),
    focusEditor: overrides.focusEditor,
    handOff: () => {},
    handOffInputRef: createRef<HTMLInputElement>(),
    handleConfigureModel: overrides.onConfigureModel ?? (() => {}),
    handleDragOver: () => {},
    handleDrop: () => {},
    handleDropZoneLeave: () => {},
    handlePickedFiles: () => {},
    handsOff: false,
    modelSetupReturnTo: "/channel/ch-1",
    needsModelSetup: overrides.needsModelSetup ?? false,
    onRetryStop: overrides.onRetryStop,
    onStop: overrides.onStop,
    parking: overrides.parking ?? false,
    preventFocusLoss: () => {},
    refuseDragOver: () => {},
    refuseDrop: () => {},
    replyQuotes: [],
    sendLabel: overrides.parking ? "直接发送" : "发送消息",
    sendTitle: overrides.parking
      ? "直接发送 (Enter) · Ctrl+↵ 改为排队"
      : "发送消息 (Enter)",
    stopFailed: overrides.stopFailed ?? false,
    stopping: overrides.stopping ?? false,
    tooManyStaged: false,
  });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      {sections.primaryAction}
    </form>
  );
}

describe("Composer fixed action slots", () => {
  test("renders distinct main-slot action states with fixed testid and submit semantics", () => {
    const onConfigureModel = mock(() => {});
    const view = render(
      <ComposerActionButton
        actionClassName="composer-send-btn"
        canSend
        onConfigureModel={onConfigureModel}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="send"
      />,
    );

    const sendBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(sendBtn.type).toBe("submit");
    expect(sendBtn.dataset.actionState).toBe("send");
    expect(sendBtn.className).toContain("is-send");
    const sendPaths = Array.from(sendBtn.querySelectorAll("svg path")).map(
      (p) => p.getAttribute("d"),
    );
    expect(sendPaths.length).toBeGreaterThan(0);

    view.rerender(
      <ComposerActionButton
        actionClassName="composer-send-btn"
        canSend
        preventFocusLoss={() => {}}
        sendLabel="直接发送"
        state="direct-insert"
      />,
    );
    const directBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(directBtn).toBe(sendBtn);
    expect(directBtn.dataset.actionState).toBe("direct-insert");
    expect(directBtn.className).toContain("is-direct-insert");

    view.rerender(
      <ComposerActionButton
        actionClassName="composer-send-btn"
        canSend
        preventFocusLoss={() => {}}
        sendLabel="排队发送"
        state="queue-insert"
      />,
    );
    const queueBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(queueBtn).toBe(sendBtn);
    expect(queueBtn.dataset.actionState).toBe("queue-insert");
    expect(queueBtn.className).toContain("is-queue-insert");
    const queuePaths = Array.from(queueBtn.querySelectorAll("svg path")).map(
      (p) => p.getAttribute("d"),
    );
    expect(queuePaths).not.toEqual(sendPaths);

    view.rerender(
      <ComposerActionButton
        actionClassName="composer-send-btn"
        canSend={false}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="send"
      />,
    );
    expect(
      (view.getByTestId("composer-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    view.rerender(
      <ComposerActionButton
        actionClassName="composer-send-btn"
        canSend={false}
        onConfigureModel={onConfigureModel}
        preventFocusLoss={() => {}}
        sendLabel="配置模型"
        state="configure-model"
      />,
    );
    const cta = view.getByTestId("composer-configure-model-cta") as HTMLButtonElement;
    expect(cta.type).toBe("button");
    fireEvent.click(cta);
    expect(onConfigureModel).toHaveBeenCalledTimes(1);
  });

  test("keeps stop button DOM identity, type=button and click target across typing, clearing and interjecting", () => {
    const onStop = mock(() => {});
    const focusEditor = mock(() => {});
    const view = render(
      <ActionHarness canStopWhileRunning onStop={onStop} focusEditor={focusEditor} />,
    );

    const stopBefore = view.getByTestId("composer-stop") as HTMLButtonElement;
    const stopSlotBefore = view.getByTestId("composer-stop-slot");
    const sendSlotBefore = view.getByTestId("composer-send-slot");
    const sendBefore = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(stopBefore.type).toBe("button");
    expect(stopBefore.textContent).toContain("停止");
    expect(stopSlotBefore.nextElementSibling).toBe(sendSlotBefore);
    expect(stopBefore).not.toBe(sendBefore);
    expect(stopBefore.contains(sendBefore)).toBe(false);

    // Typing 1 character mid-turn: stop node and its slot wrappers stay identical.
    view.rerender(
      <ActionHarness
        canSend
        canStopWhileRunning
        parking
        onStop={onStop}
        focusEditor={focusEditor}
      />,
    );
    const stopAfterType = view.getByTestId("composer-stop") as HTMLButtonElement;
    const sendAfterType = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(stopAfterType).toBe(stopBefore);
    expect(view.getByTestId("composer-stop-slot")).toBe(stopSlotBefore);
    expect(view.getByTestId("composer-send-slot")).toBe(sendSlotBefore);
    expect(sendAfterType).not.toBe(stopBefore);
    expect(sendAfterType.type).toBe("submit");
    expect(stopAfterType.dataset.actionState).toBe("stop");
    expect(sendAfterType.dataset.actionState).toBe("direct-insert");

    fireEvent.click(stopAfterType);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(focusEditor).toHaveBeenCalledTimes(1);

    // Queue mode parking: stop still stays its own button.
    view.rerender(
      <ActionHarness
        canSend
        canStopWhileRunning
        parking
        onStop={onStop}
      />,
    );
    expect(view.getByTestId("composer-stop")).toBe(stopBefore);
    expect(view.getByTestId("composer-send").getAttribute("data-action-state")).toBe(
      "direct-insert",
    );

    // Clearing draft while busy keeps same stop node and slot wrappers.
    view.rerender(
      <ActionHarness
        canSend={false}
        canStopWhileRunning
        parking={false}
        onStop={onStop}
      />,
    );
    expect(view.getByTestId("composer-stop")).toBe(stopBefore);
    expect(view.getByTestId("composer-stop-slot")).toBe(stopSlotBefore);
    expect(view.getByTestId("composer-send-slot")).toBe(sendSlotBefore);
    expect(
      (view.getByTestId("composer-send") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("keeps fixed stop slot wrapper mounted through stopping, retry-stop and turn end", () => {
    const onRetryStop = mock(() => {});
    const focusEditor = mock(() => {});
    const view = render(
      <ActionHarness canStopWhileRunning stopping onRetryStop={onRetryStop} />,
    );
    const slot = view.getByTestId("composer-stop-slot");
    const stoppingBtn = view.getByTestId("composer-stopping") as HTMLButtonElement;
    expect(slot.contains(stoppingBtn)).toBe(true);
    expect(stoppingBtn.disabled).toBe(true);
    expect(stoppingBtn.getAttribute("aria-busy")).toBe("true");
    expect(slot.getAttribute("data-testid")).toBe("composer-stop-slot");

    view.rerender(
      <ActionHarness canStopWhileRunning stopFailed onRetryStop={onRetryStop} focusEditor={focusEditor} />,
    );
    expect(view.getByTestId("composer-stop-slot")).toBe(slot);
    const retryBtn = view.getByTestId("composer-stop-failed") as HTMLButtonElement;
    expect(slot.contains(retryBtn)).toBe(true);
    expect(retryBtn.type).toBe("button");
    fireEvent.click(retryBtn);
    expect(onRetryStop).toHaveBeenCalledTimes(1);
    expect(focusEditor).toHaveBeenCalledTimes(1);

    view.rerender(<ActionHarness canStopWhileRunning={false} />);
    expect(view.queryByTestId("composer-stop")).toBeNull();
    expect(view.queryByTestId("composer-stopping")).toBeNull();
    expect(view.getByTestId("composer-stop-slot")).toBe(slot);
    expect(view.getByTestId("composer-send")).toBeDefined();
  });

  test("preserves model-setup badge and CTA without hiding running stop control", () => {
    const view = render(
      <ActionHarness effectiveIsAdmin={false} needsModelSetup />,
    );
    expect(view.getByTestId("composer-model-unconfigured-status").textContent).toBe(
      "请联系管理员配置模型",
    );
    expect(view.queryByTestId("composer-configure-model-cta")).toBeNull();

    view.rerender(<ActionHarness effectiveIsAdmin needsModelSetup />);
    expect(view.getByTestId("composer-configure-model-cta")).not.toBeNull();

    view.rerender(
      <ActionHarness effectiveIsAdmin needsModelSetup canStopWhileRunning />,
    );
    expect(view.getByTestId("composer-stop")).not.toBeNull();
    expect(view.queryByTestId("composer-configure-model-cta")).toBeNull();
  });

  test("stop states never submit forms when activated via keyboard/click", () => {
    const onSubmit = mock((event: { preventDefault: () => void }) => {
      event.preventDefault();
    });
    const onStop = mock(() => {});
    const view = render(
      <form onSubmit={onSubmit}>
        <ComposerStopButton
          preventFocusLoss={() => {}}
          state="stop"
          onStop={onStop}
        />
      </form>,
    );
    const btn = view.getByTestId("composer-stop") as HTMLButtonElement;
    fireEvent.click(btn);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

function ReplyQuoteWrapHarness({
  editorHeight,
  onSetWrapped,
  shape,
  text,
}: {
  editorHeight: number;
  onSetWrapped: (next: boolean) => void;
  shape: "pill" | "card";
  text: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const heightRef = useRef(editorHeight);
  heightRef.current = editorHeight;
  const value: Segment[] = [{ type: "text", text }];
  useComposerReplyQuoteBar({
    clearAllReplyQuotes: () => {},
    containerRef,
    failedTiles: [],
    files: [],
    images: [],
    removeReplyQuote: () => {},
    replyQuotes: [],
    setWrappedMultiline: (updater) => {
      const next = typeof updater === "function" ? updater(false) : updater;
      onSetWrapped(next);
    },
    value,
  });

  return (
    <div data-shape={shape} ref={containerRef}>
      <div
        contentEditable
        data-testid="wrap-editor"
        ref={(el) => {
          if (!el) return;
          Object.defineProperty(el, "scrollHeight", {
            configurable: true,
            get: () => heightRef.current,
          });
        }}
        suppressContentEditableWarning
      />
    </div>
  );
}

describe("useComposerReplyQuoteBar wrap detection & lineHeight cache", () => {
  test("detects wrapping for short <= 24-char CJK text without newline in pill mode and caches getComputedStyle", () => {
    const origGetComputedStyle = window.getComputedStyle;
    let styleReads = 0;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      styleReads += 1;
      return {
        ...origGetComputedStyle(el, pseudo),
        lineHeight: "22px",
      } as CSSStyleDeclaration;
    }) as typeof window.getComputedStyle;

    try {
      const wrappedCalls: boolean[] = [];
      const view = render(
        <ReplyQuoteWrapHarness
          editorHeight={22}
          onSetWrapped={(next) => wrappedCalls.push(next)}
          shape="pill"
          text="今天天气真不错"
        />,
      );
      expect(styleReads).toBe(1);
      expect(wrappedCalls).toEqual([]);

      // 20 CJK chars (<= 24) with no newline wrapping to 2 lines (44 > 22 * 1.65 = 36.3)
      view.rerender(
        <ReplyQuoteWrapHarness
          editorHeight={44}
          onSetWrapped={(next) => wrappedCalls.push(next)}
          shape="pill"
          text="今天天气真不错我们一起去公园散步吧好吗啊"
        />,
      );
      expect(styleReads).toBe(1); // Reused cached lineHeight
      expect(wrappedCalls).toEqual([true]);

      // Explicit newline skips style/scrollHeight wrap check (handled by hasNewline)
      view.rerender(
        <ReplyQuoteWrapHarness
          editorHeight={66}
          onSetWrapped={(next) => wrappedCalls.push(next)}
          shape="pill"
          text={"第一行\n第二行"}
        />,
      );
      expect(styleReads).toBe(1);
      expect(wrappedCalls).toEqual([true]);

      // Resize invalidates cache cleanly
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      view.rerender(
        <ReplyQuoteWrapHarness
          editorHeight={44}
          onSetWrapped={(next) => wrappedCalls.push(next)}
          shape="pill"
          text="今天天气真不错我们一起去公园散步吧好吗再"
        />,
      );
      expect(styleReads).toBe(2);
      expect(wrappedCalls).toEqual([true, true]);

      // Empty text resets wrapped state
      view.rerender(
        <ReplyQuoteWrapHarness
          editorHeight={22}
          onSetWrapped={(next) => wrappedCalls.push(next)}
          shape="pill"
          text="   "
        />,
      );
      expect(wrappedCalls).toEqual([true, true, false]);
    } finally {
      window.getComputedStyle = origGetComputedStyle;
    }
  });
});
