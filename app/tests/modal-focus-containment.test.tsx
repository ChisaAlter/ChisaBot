import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AuthLoopCard } from "@/components/auth/auth-loop-notice";
import { ComputerView } from "@/components/computer/computer-view";
import { Lightbox } from "@/components/rich-previews/lightbox";
import { useModalFocusContainment } from "@/hooks";

let registeredHere = false;
let previousSkipAnimations: boolean | undefined;
let rootEl: HTMLDivElement | null = null;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  previousSkipAnimations = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
});

beforeEach(() => {
  rootEl = document.createElement("div");
  rootEl.id = "root";
  document.body.appendChild(rootEl);

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  rootEl?.remove();
  rootEl = null;
  document.body.style.overflow = "";
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await act(async () => {});
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function fireWindowTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

describe("useModalFocusContainment hook", () => {
  test("locks #root inert, sets initial focus, wraps Tab/Shift+Tab across visible enabled controls, and restores opener focus", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const containerRef = useRef<HTMLDivElement | null>(null);
      const initialRef = useRef<HTMLButtonElement | null>(null);
      useModalFocusContainment({
        active: open,
        containerRef,
        initialFocusRef: initialRef,
        restoreFocus: true,
      });
      return (
        <>
          <button
            data-testid="opener"
            onClick={() => setOpen(true)}
            type="button"
          >
            打开弹窗
          </button>
          {open
            ? createPortal(
                <div
                  data-testid="dialog"
                  ref={containerRef}
                  role="dialog"
                  tabIndex={-1}
                >
                  <button data-testid="btn-first" ref={initialRef} type="button">
                    首个按钮
                  </button>
                  <button data-testid="btn-disabled" disabled type="button">
                    禁用按钮
                  </button>
                  <button data-testid="btn-hidden" hidden type="button">
                    隐藏按钮
                  </button>
                  <input data-testid="input-mid" type="text" />
                  <button
                    data-testid="btn-last"
                    onClick={() => setOpen(false)}
                    type="button"
                  >
                    关闭
                  </button>
                </div>,
                document.body,
              )
            : null}
        </>
      );
    }

    const { getByTestId } = render(<Harness />, {
      container: rootEl ?? undefined,
      baseElement: document.body,
    });
    const opener = getByTestId("opener");
    opener.focus();
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);
    expect(rootEl?.hasAttribute("inert")).toBe(true);
    const first = getByTestId("btn-first");
    const last = getByTestId("btn-last");
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first wraps to last (skipping disabled/hidden)
    const shiftTab = fireWindowTab(true);
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Tab from last wraps back to first
    const forwardTab = fireWindowTab(false);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Close dialog: #root loses inert and focus returns to opener
    fireEvent.click(last);
    expect(rootEl?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  test("traps Tab on containerRef when all descendants are disabled and respects event.defaultPrevented from capture listeners", () => {
    function DisabledOnlyHarness() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      useModalFocusContainment({
        active: true,
        containerRef,
        restoreFocus: false,
      });
      return createPortal(
        <div
          data-testid="disabled-dialog"
          ref={containerRef}
          role="dialog"
          tabIndex={-1}
        >
          <button disabled type="button">
            处理中
          </button>
        </div>,
        document.body,
      );
    }

    const { getByTestId } = render(<DisabledOnlyHarness />, {
      container: rootEl ?? undefined,
      baseElement: document.body,
    });
    const dialog = getByTestId("disabled-dialog");
    expect(document.activeElement).toBe(dialog);

    // Tab when only disabled children exist prevents escape and keeps focus on container
    const tabEvt = fireWindowTab(false);
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);

    // Capture-phase listener (like LiveScreen remote forwarding) calling preventDefault()
    // must not be overridden by bubble-phase containment
    const captureOrder: string[] = [];
    const captureListener = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        captureOrder.push("capture");
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", captureListener, true);
    try {
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();
      const intercepted = fireWindowTab(false);
      expect(captureOrder).toEqual(["capture"]);
      expect(intercepted.defaultPrevented).toBe(true);
      // Because capture prevented default, bubble containment exited early without moving focus
      expect(document.activeElement).toBe(outside);
      outside.remove();
    } finally {
      window.removeEventListener("keydown", captureListener, true);
    }
  });
});

describe("AuthLoopCard modal focus containment", () => {
  test("marks #root inert, focuses sign-out button, and keeps focus inside alertdialog while pending/disabled", async () => {
    let finishSignOut!: () => void;
    const signOutPromise = new Promise<void>((resolve) => {
      finishSignOut = resolve;
    });

    const { getByRole } = render(
      createPortal(
        <AuthLoopCard onSignOut={() => signOutPromise} />,
        document.body,
      ),
      { container: rootEl ?? undefined, baseElement: document.body },
    );

    expect(rootEl?.hasAttribute("inert")).toBe(true);
    const dialog = getByRole("alertdialog");
    const button = getByRole("button", { name: "退出重新登录" });
    expect(document.activeElement).toBe(button);

    // Single-button alertdialog prevents Tab from escaping and ignores Escape dismissal
    const tabIdle = fireWindowTab(false);
    expect(tabIdle.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dialog.isConnected).toBe(true);
    expect(rootEl?.hasAttribute("inert")).toBe(true);

    // Click enters pending state -> button becomes disabled
    fireEvent.click(button);
    expect(button.hasAttribute("disabled")).toBe(true);

    // Pressing Tab / Shift+Tab while disabled keeps focus on alertdialog container
    const tabPending = fireWindowTab(false);
    expect(tabPending.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);

    const shiftTabPending = fireWindowTab(true);
    expect(shiftTabPending.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);

    finishSignOut();
    await act(async () => {
      await signOutPromise;
    });
  });
});

describe("Lightbox focus containment via shared hook", () => {
  test("locks #root inert, wraps Tab across toolbar controls, and restores focus on Escape", async () => {
    function LightboxHarness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button
            data-testid="lb-trigger"
            onClick={() => setOpen(true)}
            type="button"
          >
            查看大图
          </button>
          {open ? (
            <Lightbox
              images={[{ src: "https://example.com/a.png", alt: "示例图片" }]}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </>
      );
    }

    const { getByTestId, getByRole } = render(<LightboxHarness />, {
      container: rootEl ?? undefined,
      baseElement: document.body,
    });
    const trigger = getByTestId("lb-trigger");
    trigger.focus();

    fireEvent.click(trigger);
    expect(rootEl?.hasAttribute("inert")).toBe(true);
    const closeBtn = getByRole("button", { name: "关闭" });
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first toolbar button wraps to the last focusable control inside the lightbox
    const wrapBack = fireWindowTab(true);
    expect(wrapBack.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(closeBtn);
    expect(getByRole("dialog").contains(document.activeElement)).toBe(true);

    // Escape closes and restores focus to trigger (prefersReducedMotion / skipAnimations -> 0ms or timer)
    const realMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      fireEvent.keyDown(window, { key: "Escape" });
    } finally {
      window.matchMedia = realMatchMedia;
    }

    await waitFor(() => {
      expect(rootEl?.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(trigger);
    });
  });
});

describe("ComputerView takeover dialog focus containment", () => {
  test("locks #root inert, focuses close button, traps Tab, sets has-takeover, and restores focus on Escape", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);

    const { getByRole, queryByRole, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <ComputerView
          active={false}
          computerId="bot-a11y-1"
          finished
          page={{ url: "https://example.com/report", title: "示例报表" }}
        />
      </QueryClientProvider>,
      { container: rootEl ?? undefined, baseElement: document.body },
    );

    const previewButton = getByRole("button", { name: "打开助手屏幕全尺寸" });
    previewButton.focus();
    expect(document.activeElement).toBe(previewButton);

    // Open takeover modal
    fireEvent.click(previewButton);
    const dialog = getByRole("dialog", { name: "助手的屏幕" });
    expect(rootEl?.hasAttribute("inert")).toBe(true);
    expect(document.body.hasAttribute("data-has-takeover")).toBe(true);

    const closeBtn = dialog.querySelector<HTMLButtonElement>(
      "button.computer-takeover-close",
    );
    expect(closeBtn).not.toBeNull();
    expect(document.activeElement).toBe(closeBtn);

    // Tab cycles strictly inside the takeover dialog
    const tabEvt = fireWindowTab(false);
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    const activeAfterTab = document.activeElement;
    expect(activeAfterTab).not.toBe(closeBtn);

    // Capture-phase Tab consumer (like LiveScreen while driving) takes precedence without focus theft
    const captureTab = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", captureTab, true);
    try {
      const forwardedTab = fireWindowTab(false);
      expect(forwardedTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(activeAfterTab);
    } finally {
      window.removeEventListener("keydown", captureTab, true);
    }

    // Pressing Escape immediately closes expanded state, clears #root inert, and restores opener focus
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rootEl?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(previewButton);
    // Exit transition may still keep portal mounted until animation completes, but inert is already cleared
    expect(
      queryByRole("dialog") === null || !rootEl?.hasAttribute("inert"),
    ).toBe(true);

    // Unmounting invokes composed presenceRef cleanup and removes data-has-takeover from body
    unmount();
    expect(document.body.hasAttribute("data-has-takeover")).toBe(false);
  });
});
