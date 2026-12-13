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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { browserPresenceFootLabel } from "@/lib/computers/browser-presence";

type LiveScreenMod = typeof import("@/components/computer/live-screen");

let liveScreenMod: LiveScreenMod;
let registeredHere = false;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

const originalWebSocket = globalThis.WebSocket;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  liveScreenMod = await import("@/components/computer/live-screen");
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  MockWebSocket.instances = [];
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  cleanup();
  globalThis.WebSocket = originalWebSocket;
  MockWebSocket.instances = [];
});

function latestSocket(): MockWebSocket {
  const socket = MockWebSocket.instances.at(-1);
  if (!socket) {
    throw new Error("Expected a MockWebSocket instance to be created");
  }
  return socket;
}

function getImeTextarea(container: HTMLElement): HTMLTextAreaElement {
  const textarea = container.querySelector<HTMLTextAreaElement>(
    'textarea[data-ime-bridge="true"]',
  );
  if (!textarea) {
    throw new Error("Expected hidden IME textarea to be rendered");
  }
  return textarea;
}

function getCanvas(container: HTMLElement): HTMLCanvasElement {
  const canvas = container.querySelector("canvas");
  if (!canvas) {
    throw new Error("Expected LiveScreen canvas to be rendered");
  }
  return canvas;
}

function dispatchKey(
  target: EventTarget,
  type: "keydown" | "keyup",
  opts: {
    key: string;
    code?: string;
    keyCode?: number;
    isComposing?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  },
): KeyboardEvent {
  const event = new KeyboardEvent(type, {
    key: opts.key,
    code: opts.code ?? "",
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.isComposing !== undefined) {
    Object.defineProperty(event, "isComposing", {
      value: opts.isComposing,
      configurable: true,
    });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", {
      value: opts.keyCode,
      configurable: true,
    });
  }
  target.dispatchEvent(event);
  return event;
}

describe("LiveScreen hidden IME textarea", () => {
  test("renders hidden IME textarea with required attributes, focuses on driving, and repositions on canvas mousedown", () => {
    const { LiveScreen } = liveScreenMod;
    const { container, rerender } = render(
      <LiveScreen computerId="bot-1" driving={false} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);
    const canvas = getCanvas(container);

    expect(ime.getAttribute("aria-hidden")).toBe("true");
    expect(ime.tabIndex).toBe(-1);
    expect(ime.getAttribute("aria-label")).toBe(
      "远程浏览器输入区，按 Shift+Esc 交还控制并退出",
    );
    expect(ime.getAttribute("autocomplete")).toBe("off");
    expect(ime.getAttribute("autocorrect")).toBe("off");
    expect(ime.getAttribute("autocapitalize")).toBe("off");
    expect(ime.getAttribute("spellcheck")).toBe("false");
    expect(document.activeElement === ime).toBe(false);

    rerender(<LiveScreen computerId="bot-1" driving={true} />);
    expect(ime.getAttribute("aria-hidden")).toBeNull();
    expect(ime.tabIndex).toBe(0);
    expect(ime.getAttribute("aria-label")).toBe(
      "远程浏览器输入区，按 Shift+Esc 交还控制并退出",
    );
    expect(document.activeElement === ime).toBe(true);

    canvas.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 50,
        width: 800,
        height: 500,
        right: 900,
        bottom: 550,
        x: 100,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;

    ime.blur();
    expect(document.activeElement === ime).toBe(false);

    fireEvent.mouseDown(canvas, { clientX: 340, clientY: 210, button: 0 });
    expect(document.activeElement === ime).toBe(true);
    expect(ime.style.left).toBe("240px");
    expect(ime.style.top).toBe("160px");
  });

  test("commits CJK IME composition via text message without leaking composing key events", () => {
    const { LiveScreen } = liveScreenMod;
    const { container } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);
    expect(document.activeElement === ime).toBe(true);

    fireEvent.compositionStart(ime, { data: "" });

    const keyDownN = dispatchKey(ime, "keydown", {
      key: "Process",
      code: "KeyN",
      keyCode: 229,
      isComposing: true,
    });
    expect(keyDownN.defaultPrevented).toBe(false);
    dispatchKey(ime, "keyup", {
      key: "n",
      code: "KeyN",
      keyCode: 78,
      isComposing: true,
    });

    const keyDownI = dispatchKey(ime, "keydown", {
      key: "i",
      code: "KeyI",
      keyCode: 73,
      isComposing: true,
    });
    expect(keyDownI.defaultPrevented).toBe(false);
    dispatchKey(ime, "keyup", {
      key: "i",
      code: "KeyI",
      keyCode: 73,
    });

    ime.value = "你好世界";
    fireEvent.compositionEnd(ime, { data: "你好世界" });

    // Safari can emit a trailing Enter keydown with keyCode 229 right after compositionend.
    const trailingEnter = dispatchKey(ime, "keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
      isComposing: false,
    });
    expect(trailingEnter.defaultPrevented).toBe(false);
    dispatchKey(ime, "keyup", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
    });

    expect(ime.value).toBe("");
    expect(socket.sent).toEqual([{ type: "text", text: "你好世界" }]);
  });

  test("handles cancelled composition via Escape or empty compositionend without sending stray text", () => {
    const { LiveScreen } = liveScreenMod;
    const { container } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);

    // Cancel with Escape during active composition.
    fireEvent.compositionStart(ime, { data: "" });
    ime.value = "nihao";
    const escEvent = dispatchKey(ime, "keydown", {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      isComposing: true,
    });
    expect(escEvent.defaultPrevented).toBe(true);
    dispatchKey(ime, "keyup", {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
    });
    fireEvent.compositionEnd(ime, { data: "" });

    expect(ime.value).toBe("");
    expect(socket.sent).toEqual([]);

    // Subsequent normal ASCII typing still works after cancellation.
    dispatchKey(ime, "keydown", { key: "a", code: "KeyA", keyCode: 65 });
    dispatchKey(ime, "keyup", { key: "a", code: "KeyA", keyCode: 65 });
    expect(socket.sent).toEqual([
      {
        type: "key",
        event: "down",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        text: "a",
        modifiers: 0,
      },
      {
        type: "key",
        event: "up",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        modifiers: 0,
      },
    ]);
  });

  test("forwards non-composing input fallback (dead keys / virtual keyboard) and clears textarea", () => {
    const { LiveScreen } = liveScreenMod;
    const { container } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);
    ime.value = "é";
    fireEvent.input(ime);

    expect(ime.value).toBe("");
    expect(socket.sent).toEqual([{ type: "text", text: "é" }]);
  });

  test("preserves ASCII typing and editing keys while hidden IME textarea is focused", () => {
    const { LiveScreen } = liveScreenMod;
    const { container } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);

    const aDown = dispatchKey(ime, "keydown", {
      key: "A",
      code: "KeyA",
      keyCode: 65,
      shiftKey: true,
    });
    expect(aDown.defaultPrevented).toBe(true);
    dispatchKey(ime, "keyup", {
      key: "A",
      code: "KeyA",
      keyCode: 65,
      shiftKey: true,
    });

    const bsDown = dispatchKey(ime, "keydown", {
      key: "Backspace",
      code: "Backspace",
      keyCode: 8,
    });
    expect(bsDown.defaultPrevented).toBe(true);
    dispatchKey(ime, "keyup", {
      key: "Backspace",
      code: "Backspace",
      keyCode: 8,
    });

    expect(socket.sent).toEqual([
      {
        type: "key",
        event: "down",
        key: "A",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        text: "A",
        modifiers: 8,
      },
      {
        type: "key",
        event: "up",
        key: "A",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        modifiers: 8,
      },
      {
        type: "key",
        event: "down",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        modifiers: 0,
      },
      {
        type: "key",
        event: "up",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        modifiers: 0,
      },
    ]);
  });

  test("forwards paste once without duplication while hidden IME textarea is focused", () => {
    const { LiveScreen } = liveScreenMod;
    const { container } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);

    const pasteShortcut = dispatchKey(ime, "keydown", {
      key: "v",
      code: "KeyV",
      keyCode: 86,
      ctrlKey: true,
    });
    expect(pasteShortcut.defaultPrevented).toBe(false);

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text" ? "粘贴内容" : ""),
      },
      configurable: true,
    });
    ime.dispatchEvent(pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(true);

    dispatchKey(ime, "keyup", {
      key: "v",
      code: "KeyV",
      keyCode: 86,
      ctrlKey: true,
    });

    expect(socket.sent).toEqual([{ type: "text", text: "粘贴内容" }]);
  });

  test("keeps local address bar focus isolated until user clicks the canvas", () => {
    const { LiveScreen } = liveScreenMod;
    const { container, getByLabelText } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);
    const canvas = getCanvas(container);
    const addressInput = getByLabelText("网址") as HTMLInputElement;

    addressInput.focus();
    expect(document.activeElement === addressInput).toBe(true);

    const localKey = dispatchKey(addressInput, "keydown", {
      key: "g",
      code: "KeyG",
      keyCode: 71,
    });
    expect(localKey.defaultPrevented).toBe(false);
    dispatchKey(addressInput, "keyup", {
      key: "g",
      code: "KeyG",
      keyCode: 71,
    });

    const localPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(localPaste, "clipboardData", {
      value: {
        getData: (type: string) =>
          type === "text" ? "https://example.com" : "",
      },
      configurable: true,
    });
    addressInput.dispatchEvent(localPaste);
    expect(localPaste.defaultPrevented).toBe(false);

    // Focus stays in the address bar and nothing leaked remotely.
    expect(document.activeElement === addressInput).toBe(true);
    expect(socket.sent).toEqual([]);

    // Clicking the canvas moves focus back to the hidden IME textarea.
    fireEvent.mouseDown(canvas, { clientX: 50, clientY: 50, button: 0 });
    expect(document.activeElement === ime).toBe(true);
  });

  test("resets composition state and clears textarea when driving switches from true to false", () => {
    const { LiveScreen } = liveScreenMod;
    const { container, rerender } = render(
      <LiveScreen computerId="bot-1" driving={true} />,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const ime = getImeTextarea(container);
    fireEvent.compositionStart(ime, { data: "" });
    ime.value = "未提交";

    rerender(<LiveScreen computerId="bot-1" driving={false} />);

    expect(ime.value).toBe("");
    expect(ime.getAttribute("aria-hidden")).toBe("true");
    expect(ime.tabIndex).toBe(-1);
    expect(document.activeElement === ime).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  test("exempts local toolbar buttons and links from remote Tab and Enter interception", () => {
    const { LiveScreen } = liveScreenMod;
    const { getByTestId } = render(
      <div>
        <button data-testid="local-toolbar-btn" type="button">
          {"交还控制"}
        </button>
        <a data-testid="local-toolbar-link" href="#help">
          {"帮助"}
        </a>
        <LiveScreen computerId="bot-1" driving={true} />
      </div>,
    );
    const socket = latestSocket();
    act(() => {
      socket.open();
    });

    const btn = getByTestId("local-toolbar-btn");
    btn.focus();
    const tabOnBtn = dispatchKey(btn, "keydown", {
      key: "Tab",
      code: "Tab",
      keyCode: 9,
    });
    const enterOnBtn = dispatchKey(btn, "keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
    });
    expect(tabOnBtn.defaultPrevented).toBe(false);
    expect(enterOnBtn.defaultPrevented).toBe(false);

    const link = getByTestId("local-toolbar-link");
    link.focus();
    const enterOnLink = dispatchKey(link, "keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
    });
    expect(enterOnLink.defaultPrevented).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  test("includes Shift+Esc exit instruction in browserPresenceFootLabel('driving')", () => {
    const label = browserPresenceFootLabel("driving");
    expect(label).toContain("Shift+Esc");
    expect(label).toBe("你正在控制浏览器 · 按 Shift+Esc 交还并退出");
  });
});
