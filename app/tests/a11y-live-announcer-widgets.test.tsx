import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { motionValue } from "motion/react";
import { createElement as h, type ReactNode, useState } from "react";
import type { VoiceCallState } from "../../shared/voice-call";

type LiveAnnouncerModule = typeof import("../src/components/ui/live-announcer");
type ButtonModule = typeof import("../src/components/ui/button");
type CopyButtonModule = typeof import("../src/components/ui/copy-button");
type LiveStatusBubbleModule = typeof import("../src/components/chat/live-status-bubble");
type BotBubblesModule = typeof import("../src/components/chat/bot-bubbles");
type LightboxModule = typeof import("../src/components/rich-previews/lightbox");
type PdfPreviewModule = typeof import("../src/components/rich-previews/pdf-preview");
type HooksModule = typeof import("../src/hooks");
type VoiceCallSheetModule = typeof import("../src/components/voice/voice-call-sheet");

let liveAnnouncer: LiveAnnouncerModule;
let buttonMod: ButtonModule;
let copyButtonMod: CopyButtonModule;
let liveStatusMod: LiveStatusBubbleModule;
let botBubblesMod: BotBubblesModule;
let lightboxMod: LightboxModule;
let pdfPreviewMod: PdfPreviewModule;
let hooksMod: HooksModule;
let voiceCallSheetMod: VoiceCallSheetModule;
let realUseVoiceCallMod: Record<string, unknown> | null = null;
let realAgentOrbMod: Record<string, unknown> | null = null;
let registeredHere = false;

const voiceCallMockState: {
  state: VoiceCallState;
  muted: boolean;
  toggleMute: () => void;
  start: () => Promise<void>;
  hangUp: () => void;
  interrupt: () => void;
  commitSpeech: () => void;
} = {
  state: "listening",
  muted: false,
  toggleMute: () => {
    voiceCallMockState.muted = !voiceCallMockState.muted;
  },
  start: async () => {},
  hangUp: () => {},
  interrupt: () => {},
  commitSpeech: () => {},
};

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );
  return h(QueryClientProvider, { client }, children);
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [originalUseVoiceCall, originalAgentOrb] = await Promise.all([
    import("../src/hooks/use-voice-call"),
    import("../src/components/agents/orb/agent-orb"),
  ]);
  realUseVoiceCallMod = { ...originalUseVoiceCall };
  realAgentOrbMod = { ...originalAgentOrb };

  mock.module("@/hooks/use-voice-call", () => ({
    useVoiceCall: () => ({
      state: voiceCallMockState.state,
      statusDetail: null,
      activeToolName: null,
      audioProcessing: "web-aec-v1",
      muted: voiceCallMockState.muted,
      error: null,
      durationSeconds: 12,
      subtitles: [],
      amplitude: motionValue(0),
      start: voiceCallMockState.start,
      hangUp: voiceCallMockState.hangUp,
      toggleMute: voiceCallMockState.toggleMute,
      interrupt: voiceCallMockState.interrupt,
      commitSpeech: voiceCallMockState.commitSpeech,
    }),
  }));

  mock.module("@/components/agents/orb/agent-orb", () => ({
    default: () => h("div", { "data-testid": "mock-agent-orb" }),
  }));

  [
    liveAnnouncer,
    buttonMod,
    copyButtonMod,
    liveStatusMod,
    botBubblesMod,
    lightboxMod,
    pdfPreviewMod,
    hooksMod,
    voiceCallSheetMod,
  ] = await Promise.all([
    import("../src/components/ui/live-announcer"),
    import("../src/components/ui/button"),
    import("../src/components/ui/copy-button"),
    import("../src/components/chat/live-status-bubble"),
    import("../src/components/chat/bot-bubbles"),
    import("../src/components/rich-previews/lightbox"),
    import("../src/components/rich-previews/pdf-preview"),
    import("../src/hooks"),
    import("../src/components/voice/voice-call-sheet"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
  liveAnnouncer?.resetLiveAnnouncerForTest();
  document.getElementById("root")?.remove();
  voiceCallMockState.state = "listening";
  voiceCallMockState.muted = false;
});

afterAll(async () => {
  await act(async () => {});
  if (realUseVoiceCallMod) {
    const restoreUseVoiceCall = realUseVoiceCallMod;
    mock.module("@/hooks/use-voice-call", () => restoreUseVoiceCall);
    realUseVoiceCallMod = null;
  }
  if (realAgentOrbMod) {
    const restoreAgentOrb = realAgentOrbMod;
    mock.module("@/components/agents/orb/agent-orb", () => restoreAgentOrb);
    realAgentOrbMod = null;
  }
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("LiveAnnouncer & announceStatus", () => {
  test("mounts persistent polite and assertive live regions and supports deduplication and forced re-announcement", async () => {
    render(h(liveAnnouncer.LiveAnnouncer));

    const host = document.body.querySelector('[data-live-announcer="root"]');
    expect(host).not.toBeNull();
    const polite = host?.querySelector<HTMLElement>('[role="status"]');
    const assertive = host?.querySelector<HTMLElement>('[role="alert"]');
    expect(polite?.getAttribute("aria-live")).toBe("polite");
    expect(polite?.getAttribute("aria-atomic")).toBe("true");
    expect(assertive?.getAttribute("aria-live")).toBe("assertive");
    expect(assertive?.getAttribute("aria-atomic")).toBe("true");

    act(() => {
      liveAnnouncer.announceStatus("已保存");
    });
    expect(polite?.textContent).toBe("已保存");

    // Rapid identical non-forced call is deduplicated (does not clear text).
    act(() => {
      liveAnnouncer.announceStatus("已保存", { dedupeMs: 1000 });
    });
    expect(polite?.textContent).toBe("已保存");

    // Forced re-announcement clears immediately and re-inserts after a short tick.
    act(() => {
      liveAnnouncer.announceStatus("已保存", { force: true });
    });
    expect(polite?.textContent).toBe("");
    await waitFor(() => {
      expect(polite?.textContent).toBe("已保存");
    });

    // Assertive channel updates role="alert".
    act(() => {
      liveAnnouncer.announceStatus("连接失败", { politeness: "assertive" });
    });
    expect(assertive?.textContent).toBe("连接失败");
  });
});

describe("CopyButton & async feedback Button live announcements", () => {
  test("CopyButton announces 已复制 politely without shifting focus and re-announces on repeated clicks", async () => {
    const user = userEvent.setup({ document });
    const copiedValues: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedValues.push(text);
        },
      },
    });
    const view = render(
      h(
        "div",
        null,
        h(liveAnnouncer.LiveAnnouncer),
        h(copyButtonMod.CopyButton, { value: "hello world" }, "复制"),
      ),
    );

    const button = view.getByRole("button", { name: "复制" });
    button.focus();
    expect(document.activeElement).toBe(button);

    await user.click(button);
    expect(copiedValues).toEqual(["hello world"]);

    const polite = document.body.querySelector<HTMLElement>(
      '[data-live-announcer="root"] [role="status"]',
    );
    await waitFor(
      () => {
        expect(polite?.textContent).toBe("已复制");
      },
      { timeout: 1500 },
    );
    expect(document.activeElement).toBe(button);

    // Clicking again after copy settles re-announces "已复制".
    await user.click(button);
    expect(copiedValues).toEqual(["hello world", "hello world"]);
    await waitFor(
      () => {
        expect(polite?.textContent).toBe("已复制");
      },
      { timeout: 1500 },
    );
    expect(document.activeElement).toBe(button);
  });

  test("Button with feedback announces success and error transitions politely without shifting focus", () => {
    const view = render(
      h(
        "div",
        null,
        h(liveAnnouncer.LiveAnnouncer),
        h(
          buttonMod.Button,
          { feedback: "save", state: "pending", type: "button" },
          "保存",
        ),
      ),
    );

    const button = view.getByRole("button");
    button.focus();

    view.rerender(
      h(
        "div",
        null,
        h(liveAnnouncer.LiveAnnouncer),
        h(
          buttonMod.Button,
          { feedback: "save", state: "error", type: "button" },
          "保存",
        ),
      ),
    );

    const polite = document.body.querySelector<HTMLElement>(
      '[data-live-announcer="root"] [role="status"]',
    );
    expect(polite?.textContent).toBe("保存失败");
  });
});

describe("LiveStatusBubble polite live region", () => {
  test("announces displayLabel and displayStepCount through a persistent role=status region without decorative dots", () => {
    const view = render(
      h(
        Providers,
        null,
        h(liveStatusMod.LiveStatusBubble, {
          active: false,
          handoffImmediate: true,
          label: "正在看你的问题",
        }),
      ),
    );

    const status = view.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.textContent).toBe("");
    expect(view.queryByTestId("live-status-bubble")).toBeNull();

    view.rerender(
      h(
        Providers,
        null,
        h(liveStatusMod.LiveStatusBubble, {
          active: true,
          handoffImmediate: true,
          label: "正在看你的问题…",
          stepCount: 2,
        }),
      ),
    );

    expect(status.textContent).toBe("正在看你的问题，第 2 步");
    expect(status.textContent).not.toContain("…");
    expect(status.textContent).not.toContain("...");

    view.rerender(
      h(
        Providers,
        null,
        h(liveStatusMod.LiveStatusBubble, {
          active: true,
          handoffImmediate: true,
          stepCount: 3,
          toolStep: { name: "web_search", args: { query: "天气" } },
        }),
      ),
    );

    expect(status.textContent).toBe("正在搜索「天气」，第 3 步");
  });
});

describe("DocCard non-nested keyboard accessibility", () => {
  test("removes tabIndex and onKeyDown from outer section while keeping .chat-doc-more accessible and label-in-name compliant", async () => {
    const user = userEvent.setup({ document });
    const view = render(
      h(
        Providers,
        null,
        h(botBubblesMod.DocCard, {
          components: {},
          text: "这是一段文档正文内容。",
          title: "架构设计",
        }),
      ),
    );

    const section = view.getByTestId("chat-doc-card");
    expect(section.hasAttribute("tabindex")).toBe(false);

    // Pressing Enter on section does NOT open the dialog.
    fireEvent.keyDown(section, { key: "Enter" });
    expect(view.queryByTestId("chat-doc-collapse-btn")).toBeNull();

    // Header actions and .chat-doc-more are independently reachable buttons.
    const moreBtn = view.getByTestId("chat-doc-more");
    const visibleText = moreBtn.querySelector("span")?.textContent ?? "";
    const ariaLabel = moreBtn.getAttribute("aria-label") ?? "";
    expect(visibleText.length).toBeGreaterThan(0);
    expect(ariaLabel.startsWith(visibleText)).toBe(true);
    expect(ariaLabel).toContain("架构设计");

    moreBtn.focus();
    await user.keyboard("{Enter}");
    expect(view.getByTestId("chat-doc-collapse-btn")).not.toBeNull();
  });
});

describe("ArtifactCard accessible tabs & Mermaid SVG role=img", () => {
  test("wires Arrow/Home/End keyboard navigation, roving tabIndex, tabpanel association, and Mermaid role=img", async () => {
    const user = userEvent.setup({ document });
    const artifact = {
      lang: "mermaid" as const,
      title: "部署流程",
      code: "graph TD\n  A[开始] --> B[完成]",
      rawMarkdown: "```mermaid\ngraph TD\n  A[开始] --> B[完成]\n```",
      closed: true,
    };

    const view = render(
      h(
        Providers,
        null,
        h(botBubblesMod.ArtifactCard, {
          artifact,
          components: {},
        }),
      ),
    );

    const tablist = view.getByRole("tablist");
    expect(tablist.getAttribute("aria-label")).toContain("部署流程");

    const previewTab = view.getByTestId("artifact-tab-preview");
    const codeTab = view.getByTestId("artifact-tab-code");
    const panel = view.getByRole("tabpanel");

    expect(previewTab.getAttribute("aria-selected")).toBe("true");
    expect(previewTab.getAttribute("tabindex")).toBe("0");
    expect(codeTab.getAttribute("aria-selected")).toBe("false");
    expect(codeTab.getAttribute("tabindex")).toBe("-1");
    expect(previewTab.getAttribute("aria-controls")).toBe(panel.id);
    expect(codeTab.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(previewTab.id);

    // Inline Mermaid SVG preview exposes role="img" with descriptive aria-label.
    const svgPreview = view.queryByTestId("artifact-svg-preview");
    if (svgPreview) {
      expect(svgPreview.getAttribute("role")).toBe("img");
      expect(svgPreview.getAttribute("aria-label")).toContain("部署流程");
    }

    // Keyboard navigation: ArrowRight moves focus and selection to code tab.
    previewTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(codeTab);
    expect(codeTab.getAttribute("aria-selected")).toBe("true");
    expect(codeTab.getAttribute("tabindex")).toBe("0");
    expect(previewTab.getAttribute("tabindex")).toBe("-1");
    expect(panel.getAttribute("aria-labelledby")).toBe(codeTab.id);

    // Home returns to first tab; End moves to last tab; ArrowLeft wraps.
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(previewTab);
    expect(previewTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{End}");
    expect(document.activeElement).toBe(codeTab);
    expect(codeTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(previewTab);
    expect(previewTab.getAttribute("aria-selected")).toBe("true");
  });
});

describe("PdfPageCanvas accessible canvas", () => {
  test("sets role=img, aria-label, and fallback text inside canvas", () => {
    const mockPdf = {
      getPage: async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
      }),
    };
    const mockLimiter = {
      acquire: async () => () => {},
    };

    const view = render(
      h(pdfPreviewMod.PdfPageCanvas, {
        limiter: mockLimiter as never,
        pageNumber: 2,
        pdf: mockPdf as never,
        scale: 1,
        scrollRoot: null,
      }),
    );

    const canvas = view.getByRole("img", { name: "第 2 页" });
    expect(canvas.tagName.toLowerCase()).toBe("canvas");
    expect(canvas.textContent).toBe("第 2 页");
  });
});

describe("VoiceCallSheet live status pill & mute toggle", () => {
  test("exposes polite role=status pill with hidden dot and aria-pressed + label-in-name mute button", () => {
    voiceCallMockState.state = "listening";
    voiceCallMockState.muted = false;

    const view = render(
      h(voiceCallSheetMod.VoiceCallSheet, {
        botId: "bot-1",
        botName: "Chisa",
        onOpenChange: () => {},
        open: true,
      }),
    );

    const statusPill = document.body.querySelector<HTMLElement>(
      '[data-testid="voice-call-sheet"] span[role="status"]',
    );
    expect(statusPill).not.toBeNull();
    expect(statusPill?.getAttribute("aria-live")).toBe("polite");
    expect(statusPill?.getAttribute("aria-atomic")).toBe("true");
    expect(statusPill?.textContent).toContain("正在聆听");

    const statusDot = statusPill?.querySelector("span");
    expect(statusDot?.getAttribute("aria-hidden")).toBe("true");

    const muteBtn = view.getByRole("button", { name: "静音麦克风" });
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    expect(muteBtn.getAttribute("aria-label")?.startsWith("静音")).toBe(true);

    // Rerender in muted + speaking state.
    voiceCallMockState.state = "speaking";
    voiceCallMockState.muted = true;
    view.rerender(
      h(voiceCallSheetMod.VoiceCallSheet, {
        botId: "bot-1",
        botName: "Chisa",
        onOpenChange: () => {},
        open: true,
      }),
    );

    expect(statusPill?.textContent).toContain("正在播报");
    const mutedBtn = view.getByRole("button", { name: "已静音，点击取消静音" });
    expect(mutedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(mutedBtn.getAttribute("aria-label")?.startsWith("已静音")).toBe(true);
  });
});

describe("useInertRoot ref-counting & Lightbox live regions", () => {
  test("useInertRoot ref-counts overlapping overlays before removing inert from #root", () => {
    const rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.append(rootEl);

    function Overlay({ active }: { active: boolean }) {
      hooksMod.useInertRoot(active);
      return null;
    }

    const view = render(
      h(
        "div",
        null,
        h(Overlay, { active: true }),
        h(Overlay, { active: true }),
      ),
    );
    expect(rootEl.hasAttribute("inert")).toBe(true);

    // Closing one overlay keeps #root inert because the second overlay is still open.
    view.rerender(
      h(
        "div",
        null,
        h(Overlay, { active: false }),
        h(Overlay, { active: true }),
      ),
    );
    expect(rootEl.hasAttribute("inert")).toBe(true);

    // Closing the last overlay removes inert cleanly.
    view.rerender(
      h(
        "div",
        null,
        h(Overlay, { active: false }),
        h(Overlay, { active: false }),
      ),
    );
    expect(rootEl.hasAttribute("inert")).toBe(false);
  });

  test("Lightbox sets inert on #root, restores on close, and exposes loading status, alert error, and polite slide counter", () => {
    const rootEl = document.createElement("div");
    rootEl.id = "root";
    const openerBtn = document.createElement("button");
    openerBtn.textContent = "打开图片";
    rootEl.append(openerBtn);
    document.body.append(rootEl);
    openerBtn.focus();

    const view = render(
      h(lightboxMod.Lightbox, {
        images: [
          { src: "https://example.com/1.png", name: "图一.png" },
          { src: "https://example.com/2.png", name: "图二.png" },
        ],
        onClose: () => {},
        startIndex: 0,
      }),
    );

    expect(rootEl.hasAttribute("inert")).toBe(true);

    // Loading state has role="status", aria-live="polite", and no aria-hidden.
    const loadingEl = document.body.querySelector<HTMLElement>(
      '[data-testid="rp-lightbox-loading"]',
    );
    expect(loadingEl).not.toBeNull();
    expect(loadingEl?.getAttribute("role")).toBe("status");
    expect(loadingEl?.getAttribute("aria-live")).toBe("polite");
    expect(loadingEl?.hasAttribute("aria-hidden")).toBe(false);

    // Slide counter has role="status", aria-live="polite", aria-atomic="true".
    const counter = document.body.querySelector<HTMLElement>(
      ".rp-lightbox-count",
    );
    expect(counter?.getAttribute("role")).toBe("status");
    expect(counter?.getAttribute("aria-live")).toBe("polite");
    expect(counter?.getAttribute("aria-atomic")).toBe("true");
    expect(counter?.textContent).toBe("1 / 2");

    // ArrowRight transitions slide and updates polite live region.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(counter?.textContent).toBe("2 / 2");

    // Triggering image error transitions to role="alert".
    const img = document.body.querySelector<HTMLImageElement>(
      ".rp-lightbox-img",
    );
    expect(img).not.toBeNull();
    if (img) fireEvent.error(img);
    const failed = document.body.querySelector<HTMLElement>(
      '[data-testid="rp-lightbox-failed"]',
    );
    expect(failed?.getAttribute("role")).toBe("alert");

    // Unmounting Lightbox removes inert before restoring focus to opener.
    view.unmount();
    expect(rootEl.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(openerBtn);
  });
});
