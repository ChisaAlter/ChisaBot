import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { useRef, useState } from "react";
import {
  ModelSetupHint,
  sanitizeModelSetupReturnTo,
} from "@/components/agents/model-setup-hint";
import { Composer, type ComposerDraft } from "@/components/channels/composer";
import {
  AttachmentStrip,
  formatCompressedBytesLabel,
  type StagedFile,
} from "@/components/channels/composer/attachment-strip";
import {
  AssistantSelectionBar,
  computeSelectionBarPosition,
} from "@/components/chat/assistant-selection-bar";
import {
  clearActiveQuoteHighlights,
  jumpToQuotedMessage,
  QUOTE_FLASH_HIGHLIGHT_NAME,
  QUOTED_HIGHLIGHT_NAME,
  supportsCssHighlights,
} from "@/components/chat/reply-quote";
import {
  resetSetupPromptMemoryForTests,
  WorkspaceSetupBanner,
} from "@/components/layout/workspace-setup-banner";
import { ThemeProvider } from "@/components/theme-provider";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import {
  clearComposerInputs,
  dispatchComposerQuote,
  formatComposerQuotesForPrompt,
  MAX_SINGLE_QUOTE_CHARS,
  MAX_TOTAL_QUOTES_CHARS,
  mergeComposerQuotes,
} from "@/lib/chat/quote-event";
import {
  flushUiMemory,
  resetUiMemory,
  setDraftFileAccount,
  setThreadUi,
  threadUi,
} from "@/lib/chat/ui-memory";
import { deploymentKeys } from "@/lib/deployment/queries";
import {
  type ImageNormalizeWorkerLike,
  type ImageNormalizeWorkerRequest,
  normalizePickedImages,
  resetSharedImageNormalizeWorker,
  setImageNormalizeEncoderForTests,
  sniffNormalizableImageMime,
} from "@/lib/image-normalize";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
import { modelSettingsKeys } from "@/lib/model-settings/queries";
import {
  Route as AdminModelsRoute,
  validateModelsSearch,
} from "@/routes/_authed/admin/models";
import { installHappyDomInspectGuards } from "./preload-dom";

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_MAGIC = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const WEBP_MAGIC = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
const realXHR = globalThis.XMLHttpRequest;
const originalLocationHref =
  typeof window !== "undefined" ? window.location.href : "http://localhost/";

function createTestQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function makeUser(
  overrides: Partial<AuthenticatedUser> = {},
): AuthenticatedUser {
  return {
    id: "u-wave2",
    email: "wave2@example.com",
    name: "千咲",
    image: null,
    role: "admin",
    profileNeedsSetup: false,
    onboarding: { step: 3, completedAt: "2026-12-01T00:00:00Z" },
    ...overrides,
  };
}

const UNCONFIGURED_MODEL: ModelSettingsCurrent = {
  provider: "openai",
  model: "",
  baseUrl: "",
  useApiKey: true,
  hasApiKey: false,
  source: "environment",
};

const CONFIGURED_MODEL: ModelSettingsCurrent = {
  provider: "openai",
  model: "gpt-4.1",
  baseUrl: "https://api.openai.com/v1",
  useApiKey: true,
  hasApiKey: true,
  source: "saved",
};

function mustBePresent<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeMagicFile(
  magic: Uint8Array,
  totalBytes: number,
  name: string,
  mimeType: string,
): File {
  const padBytes = Math.max(0, totalBytes - magic.byteLength);
  const padding = new Uint8Array(padBytes);
  return new File([magic as BlobPart, padding], name, {
    type: mimeType,
    lastModified: 1_700_000_000_000,
  });
}

function selectNodeText(
  node: Node,
  startOffset: number,
  endOffset: number,
  rect = {
    top: 180,
    bottom: 204,
    left: 240,
    right: 420,
    width: 180,
    height: 24,
  },
): Range {
  const selection = window.getSelection();
  selection?.removeAllRanges();
  const range = document.createRange();
  range.setStart(node, startOffset);
  range.setEnd(node, endOffset);
  range.getBoundingClientRect = () =>
    ({
      ...rect,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }) as DOMRect;
  selection?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  return range;
}

async function flushAnimationFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
}

class MockHighlight {
  readonly ranges: AbstractRange[];
  constructor(...ranges: AbstractRange[]) {
    this.ranges = ranges;
  }
}

function installMockCssHighlights() {
  const store = new Map<string, MockHighlight>();
  const g = globalThis as Record<string, unknown>;
  const w =
    typeof window !== "undefined"
      ? (window as unknown as Record<string, unknown>)
      : null;
  const prevGlobalCssDesc = Object.getOwnPropertyDescriptor(g, "CSS");
  const prevWindowCssDesc = w
    ? Object.getOwnPropertyDescriptor(w, "CSS")
    : undefined;
  const prevGlobalHighlightDesc = Object.getOwnPropertyDescriptor(
    g,
    "Highlight",
  );
  const prevWindowHighlightDesc = w
    ? Object.getOwnPropertyDescriptor(w, "Highlight")
    : undefined;

  const mockCss = {
    highlights: store,
    escape: (s: string) => s.replace(/["\\]/g, "\\$&"),
  };
  Object.defineProperty(g, "CSS", {
    configurable: true,
    writable: true,
    value: mockCss,
  });
  if (w) {
    Object.defineProperty(w, "CSS", {
      configurable: true,
      writable: true,
      value: mockCss,
    });
  }
  Object.defineProperty(g, "Highlight", {
    configurable: true,
    writable: true,
    value: MockHighlight,
  });
  if (w) {
    Object.defineProperty(w, "Highlight", {
      configurable: true,
      writable: true,
      value: MockHighlight,
    });
  }

  return {
    store,
    restore() {
      clearActiveQuoteHighlights();
      if (prevGlobalCssDesc) {
        Object.defineProperty(g, "CSS", prevGlobalCssDesc);
      } else {
        delete g.CSS;
      }
      if (w) {
        if (prevWindowCssDesc) {
          Object.defineProperty(w, "CSS", prevWindowCssDesc);
        } else {
          delete w.CSS;
        }
      }
      if (prevGlobalHighlightDesc) {
        Object.defineProperty(g, "Highlight", prevGlobalHighlightDesc);
      } else {
        delete g.Highlight;
      }
      if (w) {
        if (prevWindowHighlightDesc) {
          Object.defineProperty(w, "Highlight", prevWindowHighlightDesc);
        } else {
          delete w.Highlight;
        }
      }
    },
  };
}

function createStubApiResponse(url: string): Response {
  const jsonHeaders = { "content-type": "application/json" };
  if (url.includes("/api/admin/context-policies")) {
    return new Response(JSON.stringify({ policies: [] }), {
      status: 200,
      headers: jsonHeaders,
    });
  }
  if (url.includes("/api/admin/fallback-models")) {
    return new Response(JSON.stringify({ models: [] }), {
      status: 200,
      headers: jsonHeaders,
    });
  }
  if (url.includes("/api/admin/history-summary-model")) {
    return new Response(JSON.stringify({ model: null }), {
      status: 200,
      headers: jsonHeaders,
    });
  }
  if (url.includes("/api/models")) {
    return new Response(
      JSON.stringify({
        configured: true,
        models: [{ id: "gpt-4.1", supportsTools: true }],
      }),
      { status: 200, headers: jsonHeaders },
    );
  }
  return new Response(JSON.stringify({}), {
    status: 200,
    headers: jsonHeaders,
  });
}

let prevSkipAnimations = false;

beforeAll(() => {
  installHappyDomInspectGuards();
  prevSkipAnimations = Boolean(MotionGlobalConfig.skipAnimations);
  MotionGlobalConfig.skipAnimations = true;
});

afterAll(() => {
  MotionGlobalConfig.skipAnimations = prevSkipAnimations;
});

beforeEach(() => {
  clearComposerInputs();
  clearActiveQuoteHighlights();
  resetSetupPromptMemoryForTests();
  resetSharedImageNormalizeWorker();
  setImageNormalizeEncoderForTests(null);
  setDraftFileAccount("acc-wave2");
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/");
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    createStubApiResponse(String(input))) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    resetToastsForTest();
  });
  cleanup();
  window.getSelection()?.removeAllRanges();
  clearComposerInputs();
  clearActiveQuoteHighlights();
  resetSharedImageNormalizeWorker();
  setImageNormalizeEncoderForTests(null);
  resetUiMemory();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
  globalThis.XMLHttpRequest = realXHR;
  if (typeof window !== "undefined") {
    (
      window as unknown as { XMLHttpRequest: typeof XMLHttpRequest }
    ).XMLHttpRequest = realXHR;
  }
  window.history.replaceState({}, "", new URL(originalLocationHref).pathname);
});

test("conversation switches between card and pill without replacing the draft editor", () => {
  localStorage.removeItem("chisabot.composer-narrow");
  try {
    const view = render(<Composer compact conversation initialValue="测试草稿" />);
    const editor = view.getByRole("combobox");
    expect(editor.textContent).toContain("测试草稿");
    fireEvent.click(view.getByLabelText("切换为窄条输入框"));
    expect(view.getByRole("combobox")).toBe(editor);
    expect(editor.closest("form")?.dataset.shape).toBe("pill");
    fireEvent.click(view.getByLabelText("切换为宽条输入框"));
    expect(editor.closest("form")?.dataset.shape).toBe("card");
    expect(editor.textContent).toContain("测试草稿");
  } finally {
    localStorage.removeItem("chisabot.composer-narrow");
  }
});

describe("Wave 2 ① 划词选区工具栏、连续多段引用、超 3 条折叠、点击回跳与 CSS.highlights", () => {
  test("strictly restricts selection toolbar to a single assistant [data-slot='bubble-content'], protects selection on pointerdown, and flips/clamps by visualViewport with zero SVG filters", async () => {
    expect(
      computeSelectionBarPosition({
        selectionRect: {
          top: 180,
          bottom: 204,
          left: 300,
          right: 460,
          width: 160,
          height: 24,
        },
        barWidth: 170,
        barHeight: 36,
        viewport: { offsetLeft: 0, offsetTop: 0, width: 1024, height: 768 },
      }),
    ).toEqual({
      left: 295,
      top: 136,
      placement: "above",
    });

    // Near top-left edge of visualViewport -> flips below and clamps horizontally to padding 12px
    expect(
      computeSelectionBarPosition({
        selectionRect: {
          top: 18,
          bottom: 40,
          left: 4,
          right: 44,
          width: 40,
          height: 22,
        },
        barWidth: 170,
        barHeight: 36,
        viewport: { offsetLeft: 0, offsetTop: 0, width: 360, height: 640 },
      }),
    ).toEqual({
      left: 12,
      top: 48,
      placement: "below",
    });

    function TranscriptFixture() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div data-testid="chat-transcript" ref={containerRef}>
          <div data-message-id="m-bot-1">
            <div data-align="start" data-slot="bubble">
              <div data-slot="bubble-content" data-testid="bot-bubble-1">
                第一段助手核心结论，支持局部划词摘录。
              </div>
            </div>
          </div>
          <div data-message-id="m-bot-2">
            <div data-align="start" data-slot="bubble">
              <div data-slot="bubble-content" data-testid="bot-bubble-2">
                第二条独立助手回复气泡。
              </div>
            </div>
          </div>
          <div data-message-id="m-user-1">
            <div data-align="end" data-slot="bubble">
              <div data-slot="bubble-content" data-testid="user-bubble-1">
                用户自己发送的消息不弹助手划词栏。
              </div>
            </div>
          </div>
          <input
            data-testid="inline-input"
            defaultValue="输入框选区不弹划词栏"
          />
          <AssistantSelectionBar containerRef={containerRef} />
        </div>
      );
    }

    const view = render(<TranscriptFixture />);
    const bot1Text = mustBePresent(
      view.getByTestId("bot-bubble-1").firstChild,
      "bot1Text",
    );
    const bot2Text = mustBePresent(
      view.getByTestId("bot-bubble-2").firstChild,
      "bot2Text",
    );
    const userText = mustBePresent(
      view.getByTestId("user-bubble-1").firstChild,
      "userText",
    );

    // 1. Valid selection inside single assistant bubble -> mounts elevated portal bar with zero SVG <filter>
    selectNodeText(bot1Text, 0, 9);
    await flushAnimationFrame();

    const bar = document.querySelector<HTMLElement>(
      '[data-testid="assistant-selection-bar"]',
    );
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("data-surface")).toBe("elevated");
    expect(bar?.querySelector("filter")).toBeNull();

    const pointerDown = new Event("pointerdown", {
      bubbles: true,
      cancelable: true,
    });
    bar?.dispatchEvent(pointerDown);
    expect(pointerDown.defaultPrevented).toBe(true);

    // 2. Cross-bubble selection spanning bot-bubble-1 -> bot-bubble-2 must dismiss bar
    const selection = mustBePresent(window.getSelection(), "selection");
    selection.removeAllRanges();
    const crossRange = document.createRange();
    crossRange.setStart(bot1Text, 2);
    crossRange.setEnd(bot2Text, 4);
    crossRange.getBoundingClientRect = () =>
      ({
        top: 180,
        bottom: 260,
        left: 200,
        right: 450,
        width: 250,
        height: 80,
        x: 200,
        y: 180,
        toJSON: () => ({}),
      }) as DOMRect;
    selection.addRange(crossRange);
    document.dispatchEvent(new Event("selectionchange"));
    await flushAnimationFrame();
    expect(
      document.querySelector('[data-testid="assistant-selection-bar"]'),
    ).toBeNull();

    // 3. Selection inside user bubble [data-align="end"] must not show bar
    selectNodeText(userText, 0, 6);
    await flushAnimationFrame();
    expect(
      document.querySelector('[data-testid="assistant-selection-bar"]'),
    ).toBeNull();
  });

  test("supports '+ 追加' (preserving reading focus) vs '追问' (focusing composer), deduplication, 2000/4000 char caps, >3 auto-collapse, legacy single quote upgrade, and multi-quote '>' formatting", async () => {
    // Verify 2000 single-quote cap & 4000 total budget cap in mergeComposerQuotes
    const hugeA = "甲".repeat(2500);
    const hugeB = "乙".repeat(2500);
    const step1 = mergeComposerQuotes([], { text: hugeA, messageId: "m1" });
    expect(step1.quotes[0]?.text.length).toBe(MAX_SINGLE_QUOTE_CHARS);
    const step2 = mergeComposerQuotes(step1.quotes, {
      text: hugeB,
      messageId: "m2",
    });
    expect(
      step2.quotes.reduce((sum, q) => sum + q.text.length, 0),
    ).toBeLessThanOrEqual(MAX_TOTAL_QUOTES_CHARS);
    const step3 = mergeComposerQuotes(step2.quotes, {
      text: "超出四千字上限的新摘录",
      messageId: "m3",
    });
    expect(step3.overBudget).toBe(true);
    expect(step3.quotes.length).toBe(2);

    // Verify smooth legacy single `quote` compatibility in ui-memory
    window.localStorage.setItem(
      'chisabot-text-draft:v2:"acc-wave2":ch-legacy',
      JSON.stringify({
        quote: { text: "历史单条引用内容", messageId: "m-old" },
        draftAt: Date.now(),
        revision: Date.now(),
      }),
    );
    resetUiMemory();
    setDraftFileAccount("acc-wave2");
    expect(threadUi("ch-legacy")?.quotes).toEqual([
      { text: "历史单条引用内容", messageId: "m-old" },
    ]);
    setThreadUi("ch-multi-persist", {
      quotes: [
        { text: "第一段保存引用", messageId: "m-a" },
        { text: "第二段保存引用", messageId: "m-b" },
      ],
    });
    flushUiMemory();
    expect(threadUi("ch-multi-persist")?.quotes?.length).toBe(2);

    window.history.replaceState({}, "", "/channel/ch-multi");
    const submittedDrafts: ComposerDraft[] = [];

    function QuoteWorkspace() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div>
          <div data-testid="chat-transcript" ref={containerRef}>
            <button data-testid="reading-anchor" type="button">
              阅读焦点锚点
            </button>
            <div data-message-id="m-1">
              <div data-align="start" data-slot="bubble">
                <div data-slot="bubble-content" data-testid="msg-1-content">
                  片段一：延迟毛刺来自主线程同步序列化。片段二：改用结构化克隆后耗时降至亚毫秒。
                </div>
              </div>
            </div>
            <div data-message-id="m-2">
              <div data-align="start" data-slot="bubble">
                <div data-slot="bubble-content" data-testid="msg-2-content">
                  片段三：视觉视口翻转避免遮挡下一行。片段四：超过三条引用时默认折叠保持紧凑。
                </div>
              </div>
            </div>
            <AssistantSelectionBar containerRef={containerRef} />
          </div>
          <Composer
            channelId="ch-multi"
            compact
            draftKey="ch-multi"
            onSubmit={(draft) => {
              submittedDrafts.push(draft);
            }}
          />
        </div>
      );
    }

    const view = render(<QuoteWorkspace />);
    const readingAnchor = view.getByTestId("reading-anchor");
    const msg1Node = mustBePresent(
      view.getByTestId("msg-1-content").firstChild,
      "msg1Node",
    );
    const msg2Node = mustBePresent(
      view.getByTestId("msg-2-content").firstChild,
      "msg2Node",
    );

    // Focus reading anchor in transcript and click "+ 追加" -> does NOT yank focus to composer
    readingAnchor.focus();
    expect(document.activeElement).toBe(readingAnchor);

    selectNodeText(msg1Node, 0, 19);
    await flushAnimationFrame();
    fireEvent.click(
      mustBePresent(
        document.querySelector<HTMLElement>(
          '[data-testid="selection-bar-append"]',
        ),
        "append-btn",
      ),
    );
    await flushAnimationFrame();
    expect(document.activeElement).toBe(readingAnchor);
    expect(view.getAllByTestId("composer-quote-item").length).toBe(1);

    // Duplicate selection (same messageId + text) is deduplicated
    selectNodeText(msg1Node, 0, 19);
    await flushAnimationFrame();
    fireEvent.click(
      mustBePresent(
        document.querySelector<HTMLElement>(
          '[data-testid="selection-bar-append"]',
        ),
        "append-btn",
      ),
    );
    await flushAnimationFrame();
    expect(view.getAllByTestId("composer-quote-item").length).toBe(1);

    // Append 2nd and 3rd snippets via "+ 追加" (3 items remain expanded)
    selectNodeText(msg1Node, 19, 39);
    await flushAnimationFrame();
    fireEvent.click(
      mustBePresent(
        document.querySelector<HTMLElement>(
          '[data-testid="selection-bar-append"]',
        ),
        "append-btn",
      ),
    );

    selectNodeText(msg2Node, 0, 18);
    await flushAnimationFrame();
    fireEvent.click(
      mustBePresent(
        document.querySelector<HTMLElement>(
          '[data-testid="selection-bar-append"]',
        ),
        "append-btn",
      ),
    );
    expect(view.getAllByTestId("composer-quote-item").length).toBe(3);
    expect(view.queryByTestId("composer-quotes-toggle")).toBeNull();

    // 4th snippet via "追问" -> accumulates 4th quote, auto-collapses (> 3), AND focuses composer editor!
    selectNodeText(msg2Node, 18, 38);
    await flushAnimationFrame();
    fireEvent.click(
      mustBePresent(
        document.querySelector<HTMLElement>(
          '[data-testid="selection-bar-ask"]',
        ),
        "ask-btn",
      ),
    );
    await flushAnimationFrame();

    const toggle = view.getByTestId("composer-quotes-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("已引用 4 段内容");
    expect(view.queryByTestId("composer-quotes-list")).toBeNull();
    expect(document.activeElement?.getAttribute("contenteditable")).toBe(
      "true",
    );

    // Persist check in ui-memory
    flushUiMemory();
    expect(threadUi("ch-multi")?.quotes?.length).toBe(4);

    // Expand collapsed list and remove one quote -> drops to 3 quotes and unfolds
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(view.getAllByTestId("composer-quote-item").length).toBe(4);

    fireEvent.click(view.getByTestId("composer-quote-remove-1"));
    expect(view.getAllByTestId("composer-quote-item").length).toBe(3);

    // Verify formatted multi-quote block output
    const formatted = formatComposerQuotesForPrompt(
      threadUi("ch-multi")?.quotes ?? [],
    );
    expect(formatted).toContain("> [1] 片段一：延迟毛刺来自主线程同步序列化。");
    expect(formatted).toContain(
      ">\n> [2] 片段三：视觉视口翻转避免遮挡下一行。",
    );
    expect(formatted).toContain(
      ">\n> [3] 片段四：超过三条引用时默认折叠保持紧凑。",
    );

    // Clear all quotes in one click
    fireEvent.click(view.getByTestId("composer-quotes-clear-all"));
    await waitFor(() => {
      expect(view.queryByTestId("composer-reply-quote")).toBeNull();
    });
  });

  test("synchronizes active excerpts and jump-to-quote via native CSS.highlights (zero MutationObserver) and degrades to .is-quote-flash when unsupported", async () => {
    window.history.replaceState({}, "", "/channel/ch-hl");
    const mockHl = installMockCssHighlights();
    try {
      expect(supportsCssHighlights()).toBe(true);

      const view = render(
        <div>
          <div data-testid="chat-transcript">
            <div data-message-id="m-hl-1">
              <div data-align="start" data-slot="bubble">
                <div data-slot="bubble-content" data-testid="hl-bubble">
                  原生高亮接口无需包裹任何额外标签即可标亮已摘录句子。
                </div>
              </div>
            </div>
          </div>
          <Composer channelId="ch-hl" compact draftKey="ch-hl" />
        </div>,
      );

      const bubbleEl = view.getByTestId("hl-bubble");
      const childCountBefore = bubbleEl.childNodes.length;

      act(() => {
        dispatchComposerQuote({
          text: "无需包裹任何额外标签",
          messageId: "m-hl-1",
          source: "机器人回复",
          mode: "append",
        });
      });

      const activeHl = mustBePresent(
        mockHl.store.get(QUOTED_HIGHLIGHT_NAME),
        "activeHl",
      );
      expect(activeHl.ranges.length).toBe(1);
      expect((activeHl.ranges[0] as Range).toString()).toBe(
        "无需包裹任何额外标签",
      );
      // Zero DOM intrusion on bubble child nodes
      expect(bubbleEl.childNodes.length).toBe(childCountBefore);

      // Clicking quote item jumps to message and flashes via CSS.highlights
      fireEvent.click(view.getByTestId("composer-quote-jump"));
      const flashHl = mustBePresent(
        mockHl.store.get(QUOTE_FLASH_HIGHLIGHT_NAME),
        "flashHl",
      );
      expect((flashHl.ranges[0] as Range).toString()).toBe(
        "无需包裹任何额外标签",
      );

      // Removing quote clears active CSS.highlights entry
      fireEvent.click(view.getByTestId("composer-reply-quote-clear"));
      expect(mockHl.store.has(QUOTED_HIGHLIGHT_NAME)).toBe(false);
    } finally {
      mockHl.restore();
    }

    // Fallback when CSS.highlights is unavailable -> uses .is-quote-flash class
    expect(supportsCssHighlights()).toBe(false);
    const fallbackView = render(
      <div data-testid="chat-transcript">
        <div data-message-id="m-fallback-1">
          <div data-align="start" data-slot="bubble">
            <div data-slot="bubble-content" data-testid="fb-bubble">
              降级脉冲闪烁测试内容
            </div>
          </div>
        </div>
      </div>,
    );
    expect(
      jumpToQuotedMessage("m-fallback-1", { excerpt: "降级脉冲闪烁" }),
    ).toBe(true);
    expect(
      fallbackView
        .getByTestId("fb-bubble")
        .classList.contains("is-quote-flash"),
    ).toBe(true);
  });
});

describe("Wave 2 ② 未配模型发送区主 CTA、回车不吞草稿提示、returnTo 防开放重定向与一键回流", () => {
  test("strictly validates internal relative returnTo paths and blocks protocol-relative or external open redirects", () => {
    expect(sanitizeModelSetupReturnTo("/channel/ch-42")).toBe("/channel/ch-42");
    expect(sanitizeModelSetupReturnTo("/channel/new?agent=coder#draft")).toBe(
      "/channel/new?agent=coder#draft",
    );
    expect(sanitizeModelSetupReturnTo("/")).toBe("/");

    expect(sanitizeModelSetupReturnTo("//evil.example.com")).toBeUndefined();
    expect(sanitizeModelSetupReturnTo("///evil.example.com")).toBeUndefined();
    expect(sanitizeModelSetupReturnTo("/\\evil.example.com")).toBeUndefined();
    expect(
      sanitizeModelSetupReturnTo("https://evil.example.com/channel/1"),
    ).toBeUndefined();
    expect(sanitizeModelSetupReturnTo("javascript:alert(1)")).toBeUndefined();
    expect(
      sanitizeModelSetupReturnTo("data:text/html,<script>alert(1)</script>"),
    ).toBeUndefined();
    expect(sanitizeModelSetupReturnTo("/admin/models?open=1")).toBeUndefined();

    expect(
      validateModelsSearch({
        open: "1",
        returnTo: "/channel/ch-88",
      }),
    ).toEqual({
      open: "1",
      returnTo: "/channel/ch-88",
    });
    expect(
      validateModelsSearch({
        open: "1",
        returnTo: "//attacker.tld/phish",
      }),
    ).toEqual({
      open: "1",
    });
  });

  test("preserves draft typing when needsModelSetup is true, guides with toast + CTA focus on Enter, differentiates non-admin, and completes /admin/models returnTo loop", async () => {
    const queryClient = createTestQueryClient();
    const adminUser = makeUser({ id: "u-admin-cta", role: "admin" });
    const regularUser = makeUser({ id: "u-member-cta", role: "user" });

    queryClient.setQueryData(authKeys.currentUser(), regularUser);
    queryClient.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
    });
    queryClient.setQueryData(modelSettingsKeys.current, UNCONFIGURED_MODEL);

    globalThis.fetch = (async (input: RequestInfo | URL) =>
      createStubApiResponse(String(input))) as unknown as typeof fetch;

    let submitCount = 0;

    const rootRoute = createRootRoute({
      component: () => (
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <Toaster />
            <Outlet />
          </QueryClientProvider>
        </ThemeProvider>
      ),
    });

    const channelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: function ChannelSetupTestPage() {
        const { channelId } = channelRoute.useParams();
        return (
          <div>
            <WorkspaceSetupBanner scope="app" />
            <ModelSetupHint />
            <Composer
              channelId={channelId}
              compact
              draftKey={channelId}
              initialValue="我先写好的重要问题草稿"
              needsModelSetup
              onSubmit={() => {
                submitCount += 1;
              }}
            />
          </div>
        );
      },
    });

    const adminModelsComponent =
      AdminModelsRoute.options.component ?? (() => null);
    const modelsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/models",
      validateSearch: validateModelsSearch,
      component: adminModelsComponent,
    });

    // Attach Route hooks expectation on custom test route by syncing Route search via router
    const routeTree = rootRoute.addChildren([channelRoute, modelsRoute]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: ["/channel/ch-setup-9"],
      }),
    });
    window.history.replaceState({}, "", "/channel/ch-setup-9");

    const view = render(<RouterProvider router={router} />);

    // 1. Non-admin sees clear status prompt instead of admin configure button
    const memberStatus = await view.findByTestId(
      "composer-model-unconfigured-status",
    );
    expect(memberStatus.textContent).toContain("请联系管理员配置模型");
    expect(view.queryByTestId("composer-configure-model-cta")).toBeNull();

    // 2. Switch to admin -> primary CTA button "配置模型" appears in send slot
    act(() => {
      queryClient.setQueryData(authKeys.currentUser(), adminUser);
    });
    const ctaBtn = await view.findByTestId("composer-configure-model-cta");
    expect(ctaBtn.textContent).toContain("配置模型");
    expect(ctaBtn.getAttribute("data-return-to")).toBe("/channel/ch-setup-9");

    // 3. Pressing Enter / submitting draft does NOT swallow silently or lose draft: shows toast.info & focuses CTA
    const form = mustBePresent(ctaBtn.closest("form"), "composer-form");
    act(() => {
      fireEvent.submit(form);
    });
    expect(submitCount).toBe(0);
    expect(document.activeElement).toBe(ctaBtn);
    await waitFor(() => {
      expect(document.body.textContent).toContain(
        "尚未配置聊天模型，草稿已保留",
      );
    });
    const editor = form.querySelector<HTMLElement>('[contenteditable="true"]');
    expect(editor?.textContent).toContain("我先写好的重要问题草稿");

    // 4. Clicking primary CTA navigates to /admin/models?open=1&returnTo=/channel/ch-setup-9
    await act(async () => {
      fireEvent.click(ctaBtn);
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/models");
    });
    expect(
      (router.state.location.search as Record<string, unknown>).returnTo,
    ).toBe("/channel/ch-setup-9");
  });

  test("ModelSettingsPage preserves returnTo when consuming open=1 and reveals one-click '返回刚才的对话' banner once model becomes ready", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      authKeys.currentUser(),
      makeUser({ role: "admin" }),
    );
    queryClient.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
    });
    queryClient.setQueryData(modelSettingsKeys.current, UNCONFIGURED_MODEL);

    globalThis.fetch = (async (input: RequestInfo | URL) =>
      createStubApiResponse(String(input))) as unknown as typeof fetch;

    const rootRoute = createRootRoute({
      component: () => (
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <Outlet />
          </QueryClientProvider>
        </ThemeProvider>
      ),
    });
    const authedRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: "_authed",
      component: () => <Outlet />,
    });
    const channelRoute = createRoute({
      getParentRoute: () => authedRoute,
      path: "/channel/$channelId",
      component: () => (
        <div data-testid="returned-channel-page">已回到原对话页</div>
      ),
    });
    const adminModelsRoute = AdminModelsRoute.update({
      getParentRoute: () => authedRoute,
      path: "/admin/models",
    } as never);

    const routeTree = rootRoute.addChildren([
      authedRoute.addChildren([channelRoute, adminModelsRoute]),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: [
          "/admin/models?open=1&returnTo=%2Fchannel%2Fch-return-7",
        ],
      }),
    });

    const view = render(<RouterProvider router={router} />);

    // Auto-opened dialog consumes open=1, but returnTo is preserved; banner hidden while unconfigured
    await waitFor(() => {
      expect(view.getByTestId("chat-model-dialog")).toBeTruthy();
    });
    expect(view.queryByTestId("models-return-to-chat-banner")).toBeNull();

    // Once model settings are saved & connection is ready, prominent return banner appears!
    act(() => {
      queryClient.setQueryData(modelSettingsKeys.current, CONFIGURED_MODEL);
    });

    const returnBanner = await view.findByTestId(
      "models-return-to-chat-banner",
    );
    expect(returnBanner.getAttribute("data-return-to")).toBe(
      "/channel/ch-return-7",
    );
    const returnBtn = view.getByTestId("models-return-to-chat-action");
    expect(returnBtn.textContent).toContain("返回刚才的对话");

    await act(async () => {
      fireEvent.click(returnBtn);
    });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/channel/ch-return-7");
      expect(view.getByTestId("returned-channel-page")).toBeTruthy();
    });
  });
});

describe("Wave 2 ③ >8MB 大图共享 Worker 自动压缩、体积变化标注与删除附件焦点顺移", () => {
  test("sniffs PNG/JPEG/WebP magic bytes, skips spoofed non-images, and reuses a single shared Worker across concurrent >8MB images", async () => {
    expect(sniffNormalizableImageMime(PNG_MAGIC)).toBe("image/png");
    expect(sniffNormalizableImageMime(JPEG_MAGIC)).toBe("image/jpeg");
    expect(sniffNormalizableImageMime(WEBP_MAGIC)).toBe("image/webp");
    expect(
      sniffNormalizableImageMime(
        new TextEncoder().encode("<!doctype html><html>not an image"),
      ),
    ).toBeNull();

    // Spoofed 10MB file named fake.png with text bytes is NOT normalized
    const spoofed = new File(
      [new Uint8Array(10 * 1024 * 1024).fill(0x41)],
      "fake.png",
      { type: "image/png" },
    );
    const spoofResult = await normalizePickedImages([spoofed]);
    expect(spoofResult.files[0]).toBe(spoofed);
    expect(spoofResult.transitions.size).toBe(0);

    // Concurrent >8MB PNG + JPEG reuse 1 shared Worker instance correlated by request id
    let createdWorkers = 0;
    const seenIds: string[] = [];
    const mockCreateWorker = (): ImageNormalizeWorkerLike => {
      createdWorkers += 1;
      const worker: ImageNormalizeWorkerLike = {
        onmessage: null,
        onerror: null,
        postMessage(req: ImageNormalizeWorkerRequest) {
          seenIds.push(req.id);
          const compressedBytes = Math.round(1.8 * 1024 * 1024);
          const outBlob = new Blob([new Uint8Array(compressedBytes)], {
            type: "image/webp",
          });
          queueMicrotask(() => {
            worker.onmessage?.({
              data: {
                id: req.id,
                ok: true,
                blob: outBlob,
                mimeType: "image/webp",
                width: 2048,
                height: 1536,
              },
            } as MessageEvent);
          });
        },
        terminate() {},
      };
      return worker;
    };

    const bigPng = makeMagicFile(
      PNG_MAGIC,
      Math.round(12.4 * 1024 * 1024),
      "retina-shot.png",
      "image/png",
    );
    const bigJpeg = makeMagicFile(
      JPEG_MAGIC,
      Math.round(9.6 * 1024 * 1024),
      "camera.jpg",
      "image/jpeg",
    );

    const batch = await normalizePickedImages([bigPng, bigJpeg], {
      canUseWorker: true,
      createWorker: mockCreateWorker,
    });

    expect(createdWorkers).toBe(1);
    expect(seenIds.length).toBe(2);
    expect(batch.files[0]?.size).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(batch.files[1]?.size).toBeLessThanOrEqual(8 * 1024 * 1024);

    const firstFile = mustBePresent(batch.files[0], "firstFile");
    const t0 = batch.transitions.get(firstFile);
    expect(
      formatCompressedBytesLabel(t0?.originalBytes, t0?.compressedBytes),
    ).toBe("12.4 MB → 1.8 MB");
  });

  test("Composer normalizes >8MB raster image before screenPickedFiles 8MB gate and renders '12.4 MB → 1.8 MB' size transition badge", async () => {
    const origSize = Math.round(12.4 * 1024 * 1024);
    const targetSize = Math.round(1.8 * 1024 * 1024);

    setImageNormalizeEncoderForTests(async ({ maxEdge }) => {
      expect(maxEdge).toBe(2048);
      const encoded = new Uint8Array(targetSize);
      encoded.set(WEBP_MAGIC, 0);
      return {
        blob: new Blob([encoded], { type: "image/webp" }),
        mimeType: "image/webp",
        width: 2048,
        height: 1152,
      };
    });

    let uploadedFileSize = 0;
    let uploadedFileMime = "";
    class MockUploadXHR {
      status = 201;
      responseText = "";
      withCredentials = false;
      upload: {
        onprogress:
          | ((e: {
              lengthComputable: boolean;
              loaded: number;
              total: number;
            }) => void)
          | null;
        onload: (() => void) | null;
      } = {
        onprogress: null,
        onload: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open(_method: string, _url: string) {}
      abort() {}
      send(body?: Document | XMLHttpRequestBodyInit | null) {
        if (body instanceof FormData) {
          const sent = body.get("file");
          if (sent instanceof File) {
            uploadedFileSize = sent.size;
            uploadedFileMime = sent.type;
          }
        }
        this.responseText = JSON.stringify({
          id: "att-big-1",
          name: "4k-capture.png",
          mimeType: "image/webp",
        });
        queueMicrotask(() => {
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: targetSize,
            total: targetSize,
          });
          this.upload.onload?.();
          this.onload?.();
        });
      }
    }
    globalThis.XMLHttpRequest =
      MockUploadXHR as unknown as typeof XMLHttpRequest;
    if (typeof window !== "undefined") {
      (
        window as unknown as { XMLHttpRequest: typeof XMLHttpRequest }
      ).XMLHttpRequest = MockUploadXHR as unknown as typeof XMLHttpRequest;
    }

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    window.history.replaceState({}, "", "/channel/ch-img");
    const view = render(
      <Composer channelId="ch-img" compact draftKey="ch-img" />,
    );

    const fileInput = view.getByLabelText("选择文件") as HTMLInputElement;
    const oversizedPng = makeMagicFile(
      PNG_MAGIC,
      origSize,
      "4k-capture.png",
      "image/png",
    );

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [oversizedPng] } });
    });

    const badge = await view.findByTestId("attachment-compressed-size");
    expect(badge.textContent).toBe("12.4 MB → 1.8 MB");
    expect(uploadedFileSize).toBe(targetSize);
    expect(uploadedFileMime).toBe("image/webp");
    expect(document.body.textContent).not.toContain("图片太大");
  });

  test("AttachmentStrip transfers focus to next/previous remove button on removal and returns focus to chat editor when emptied", () => {
    function StripFocusHarness() {
      const editorRef = useRef<HTMLTextAreaElement | null>(null);
      const [files, setFiles] = useState<StagedFile[]>([
        { id: "f-1", name: "first.txt", size: 1200, loading: false },
        { id: "f-2", name: "second.txt", size: 2400, loading: false },
        { id: "f-3", name: "third.txt", size: 3600, loading: false },
      ]);
      return (
        <div className="composer-frame">
          <AttachmentStrip
            files={files}
            images={[]}
            onRemove={(id) =>
              setFiles((prev) => prev.filter((item) => item.id !== id))
            }
            onReturnFocusToEditor={() => editorRef.current?.focus()}
          />
          <textarea
            aria-label="消息"
            data-testid="mock-composer-editor"
            ref={editorRef}
          />
        </div>
      );
    }

    const view = render(<StripFocusHarness />);

    // 1. Remove first item -> focus advances to second item's remove button
    const removeFirst = view.getByLabelText("移除 first.txt");
    removeFirst.focus();
    fireEvent.click(removeFirst);
    expect(document.activeElement).toBe(view.getByLabelText("移除 second.txt"));

    // 2. Remove last item ("third.txt") -> focus shifts backward to "second.txt"'s remove button
    const removeThird = view.getByLabelText("移除 third.txt");
    removeThird.focus();
    fireEvent.click(removeThird);
    expect(document.activeElement).toBe(view.getByLabelText("移除 second.txt"));

    // 3. Remove sole remaining item ("second.txt") -> focus returns to chat editor (never document.body)
    const removeSecond = view.getByLabelText("移除 second.txt");
    fireEvent.click(removeSecond);
    expect(document.activeElement).toBe(
      view.getByTestId("mock-composer-editor"),
    );
    expect(document.activeElement).not.toBe(document.body);
  });
});
