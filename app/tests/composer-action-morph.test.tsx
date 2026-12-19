import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Segment } from "prompt-area/helpers";
import { createRef, useRef } from "react";
import {
  COMPOSER_ACTION_RANK,
  ComposerActionButton,
  type ComposerActionState,
  resolveComposerActionDirection,
} from "@/components/channels/composer/composer-action-button";
import { useComposerActionSections } from "@/components/channels/composer/use-composer-action-sections";
import { useComposerReplyQuoteBar } from "@/components/channels/composer/use-composer-reply-quote-bar";

const originalMatchMedia = window.matchMedia;

function setReducedMotion(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});

function ActionHarness(overrides: {
  canSend?: boolean;
  canStop?: boolean;
  canStopWhileRunning?: boolean;
  disabled?: boolean;
  effectiveIsAdmin?: boolean;
  needsModelSetup?: boolean;
  onConfigureModel?: () => void;
  onRetryStop?: () => void;
  onStop?: () => void;
  parking?: boolean;
  stopFailed?: boolean;
  stopping?: boolean;
}) {
  const sections = useComposerActionSections({
    actionClassName: "glass-composer-send",
    attachmentsEnabled: false,
    canAttach: false,
    canSend: overrides.canSend ?? true,
    canStop: overrides.canStop ?? false,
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
    sendLabel: overrides.parking ? "插话发送" : "发送消息",
    stopFailed: overrides.stopFailed ?? false,
    stopping: overrides.stopping ?? false,
    tooManyStaged: false,
  });

  return <form onSubmit={(e) => e.preventDefault()}>{sections.primaryAction}</form>;
}

describe("ComposerActionButton morph", () => {
  test("computes rank-ordered vertical roll directions across states", () => {
    const ordered: ComposerActionState[] = [
      "send",
      "direct-insert",
      "stop",
      "stopping",
      "retry-stop",
      "configure-model",
    ];
    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i];
      if (!a) continue;
      expect(resolveComposerActionDirection(a, a)).toBe(0);
      for (let j = i + 1; j < ordered.length; j += 1) {
        const b = ordered[j];
        if (!b) continue;
        expect(COMPOSER_ACTION_RANK[b]).toBeGreaterThan(
          COMPOSER_ACTION_RANK[a],
        );
        expect(resolveComposerActionDirection(a, b)).toBe(1);
        expect(resolveComposerActionDirection(b, a)).toBe(-1);
      }
    }
  });

  test("preserves persistent button DOM identity, testids, type semantics, and handlers across transitions", () => {
    setReducedMotion(false);
    const onStop = mock(() => {});
    const onRetryStop = mock(() => {});
    const onConfigureModel = mock(() => {});

    const view = render(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="send"
      />,
    );

    const initialBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(initialBtn.type).toBe("submit");
    expect(initialBtn.dataset.morphDir).toBe("none");

    // send -> stop (rank up)
    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="stop"
      />,
    );
    const stopBtn = view.getByTestId("composer-stop") as HTMLButtonElement;
    expect(stopBtn).toBe(initialBtn);
    expect(stopBtn.type).toBe("button");
    expect(stopBtn.dataset.morphDir).toBe("up");
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);

    // stop -> stopping (rank up)
    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="stopping"
      />,
    );
    const stoppingBtn = view.getByTestId("composer-stopping") as HTMLButtonElement;
    expect(stoppingBtn).toBe(initialBtn);
    expect(stoppingBtn.type).toBe("button");
    expect(stoppingBtn.disabled).toBe(true);
    expect(stoppingBtn.dataset.morphDir).toBe("up");

    // stopping -> retry-stop (rank up)
    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="retry-stop"
      />,
    );
    const retryBtn = view.getByTestId("composer-stop-failed") as HTMLButtonElement;
    expect(retryBtn).toBe(initialBtn);
    expect(retryBtn.type).toBe("button");
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.dataset.morphDir).toBe("up");
    fireEvent.click(retryBtn);
    expect(onRetryStop).toHaveBeenCalledTimes(1);

    // retry-stop -> configure-model (rank up)
    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="configure-model"
      />,
    );
    const cfgBtn = view.getByTestId(
      "composer-configure-model-cta",
    ) as HTMLButtonElement;
    expect(cfgBtn).toBe(initialBtn);
    expect(cfgBtn.type).toBe("button");
    expect(cfgBtn.dataset.returnTo).toBe("/channel/ch-1");
    expect(cfgBtn.dataset.morphDir).toBe("up");
    fireEvent.click(cfgBtn);
    expect(onConfigureModel).toHaveBeenCalledTimes(1);

    // configure-model -> direct-insert (rank down)
    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        modelSetupReturnTo="/channel/ch-1"
        onConfigureModel={onConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={() => {}}
        sendLabel="插话发送"
        state="direct-insert"
      />,
    );
    const directBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(directBtn).toBe(initialBtn);
    expect(directBtn.type).toBe("submit");
    expect(directBtn.dataset.morphDir).toBe("down");
  });

  test("preserves parking dual-button mode and keeps primary button mounted from stop to parking", () => {
    setReducedMotion(false);
    const onStop = mock(() => {});
    const view = render(<ActionHarness canStop canStopWhileRunning onStop={onStop} />);
    const primaryDuringStop = view.getByTestId(
      "composer-stop",
    ) as HTMLButtonElement;

    view.rerender(
      <ActionHarness
        canSend
        canStop={false}
        canStopWhileRunning
        onStop={onStop}
        parking
      />,
    );

    const compactStop = view.getByTestId("composer-stop") as HTMLButtonElement;
    const sendBtn = view.getByTestId("composer-send") as HTMLButtonElement;
    expect(sendBtn).toBe(primaryDuringStop);
    expect(sendBtn.type).toBe("submit");
    expect(compactStop).not.toBe(sendBtn);
    expect(compactStop.type).toBe("button");
    fireEvent.click(compactStop);
    expect(onStop).toHaveBeenCalledTimes(1);

    // Non-admin unconfigured model keeps status badge without CTA button
    view.rerender(
      <ActionHarness effectiveIsAdmin={false} needsModelSetup />,
    );
    expect(view.getByTestId("composer-model-unconfigured-status")).not.toBeNull();
    expect(view.queryByTestId("composer-configure-model-cta")).toBeNull();
  });

  test("uses instant zero-motion swap when prefers-reduced-motion is active", () => {
    setReducedMotion(true);
    const view = render(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="send"
      />,
    );

    view.rerender(
      <ComposerActionButton
        actionClassName="glass-composer-send"
        canSend
        preventFocusLoss={() => {}}
        sendLabel="发送消息"
        state="stop"
      />,
    );

    const stopBtn = view.getByTestId("composer-stop") as HTMLButtonElement;
    expect(stopBtn.dataset.reducedMotion).toBe("true");
    expect(stopBtn.dataset.morphDir).toBe("none");
    const face = stopBtn.querySelector<HTMLElement>(".composer-action-face");
    expect(face?.dataset.morphDir).toBe("none");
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
