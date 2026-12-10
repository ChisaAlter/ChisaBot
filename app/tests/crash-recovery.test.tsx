import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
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
import { useState } from "react";
import {
  buildCrashSummary,
  classifyCrashError,
  formatCrashClipboardText,
} from "@/lib/diagnostics/crash-recovery";
import {
  clientDiagnostics,
  DIAGNOSTIC_REDACTED,
} from "@/lib/diagnostics/ring-buffer";

let registeredHere = false;
let CrashRecoveryCard: typeof import("@/components/crash-recovery-card").CrashRecoveryCard;
let ScopedErrorBoundary: typeof import("@/components/crash-recovery-card").ScopedErrorBoundary;
let KeepAliveStage: typeof import("@/components/layout/keep-alive").KeepAliveStage;
let ShellBoundary: typeof import("@/components/startup-status").ShellBoundary;
let StartupFailure: typeof import("@/components/startup-status").StartupFailure;

const originalConsoleError = console.error;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const crashMod = await import("@/components/crash-recovery-card");
  CrashRecoveryCard = crashMod.CrashRecoveryCard;
  ScopedErrorBoundary = crashMod.ScopedErrorBoundary;
  const keepMod = await import("@/components/layout/keep-alive");
  KeepAliveStage = keepMod.KeepAliveStage;
  const startupMod = await import("@/components/startup-status");
  ShellBoundary = startupMod.ShellBoundary;
  StartupFailure = startupMod.StartupFailure;
});

afterAll(async () => {
  console.error = originalConsoleError;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  clientDiagnostics.clear();
  window.sessionStorage.clear();
  // Silence expected React error boundary logs during negative tests.
  console.error = () => {};
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  console.error = originalConsoleError;
});

describe("classifyCrashError & redaction utilities", () => {
  test("classifies stale chunk, network/offline, and runtime errors accurately", () => {
    expect(
      classifyCrashError(
        new TypeError("Failed to fetch dynamically imported module: /a.js"),
        { online: true },
      ),
    ).toBe("stale-chunk");

    expect(
      classifyCrashError(new TypeError("Failed to fetch"), { online: true }),
    ).toBe("network");

    expect(
      classifyCrashError(new Error("Render crash"), { online: false }),
    ).toBe("network");

    expect(
      classifyCrashError(
        new TypeError("Cannot read properties of undefined (reading 'blocks')"),
        { online: true },
      ),
    ).toBe("runtime");

    expect(
      classifyCrashError(new ReferenceError("foo is not defined"), {
        online: true,
      }),
    ).toBe("runtime");
  });

  test("redacts tokens, API keys, URL credentials, and query secrets from summary and clipboard text", () => {
    const rawError = new TypeError(
      "Boom Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdefghij.klmnopqrst sk-1234567890abcdef https://alice:s3cr3t@example.com/api",
    );
    const summary = buildCrashSummary({
      error: rawError,
      routePath: "/channel/main?token=topsecret123&tab=chat",
      componentStack: [
        "    at MessageBubble (Bearer secret_token_value)",
        "    at ChannelPage",
        "    at KeptSlot",
        "    at ChatStage",
        "    at GlassShell",
        "    at AuthedShell",
        "    at ExtraFrameShouldBeTruncated",
      ].join("\n"),
      online: true,
    });

    expect(summary.kind).toBe("runtime");
    expect(summary.message).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(summary.message).not.toContain("sk-1234567890abcdef");
    expect(summary.message).not.toContain("s3cr3t");
    expect(summary.message).toContain(DIAGNOSTIC_REDACTED);

    expect(summary.routePath).not.toContain("topsecret123");
    expect(summary.routePath).toContain(DIAGNOSTIC_REDACTED);

    expect(summary.componentStack).not.toContain("secret_token_value");
    expect(summary.componentStack).not.toContain("ExtraFrameShouldBeTruncated");
    expect(summary.componentStack).toContain("…");

    const clipboard = formatCrashClipboardText(summary, {
      scope: "channel",
      channelId: "ch-main",
    });
    expect(clipboard).not.toContain("topsecret123");
    expect(clipboard).not.toContain("s3cr3t");
    expect(clipboard).toContain("ChisaBot Crash Report");
  });
});

describe("CrashRecoveryCard interactions & diagnostics recording", () => {
  test("records caught error into clientDiagnostics, toggles technical details, copies redacted error, and exports sanitized JSON", async () => {
    const onRetry = mock(() => {});
    const onGoHome = mock(() => {});
    const copiedTexts: string[] = [];
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });

    const exportedBlobs: Blob[] = [];
    const originalHref = window.location.href;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob: Blob) => {
      exportedBlobs.push(blob);
      return "blob:crash-test";
    };
    URL.revokeObjectURL = () => {};

    const originalBridge = (window as { chisabotPC?: unknown }).chisabotPC;
    (window as { chisabotPC?: unknown }).chisabotPC = {
      diagnosticsExport: async () => ({
        version: "0.1.999",
        token: "desktop-secret-token",
      }),
    };

    try {
      const err = new TypeError(
        "Cannot read properties of undefined (reading 'blocks') Bearer supersecret123",
      );
      const view = render(
        <CrashRecoveryCard
          channelId="ch-1"
          componentStack={"    at MessageList\n    at ChannelPage"}
          error={err}
          onGoHome={onGoHome}
          onRetry={onRetry}
          routePath="/channel/ch-1?api_key=leak999"
          scope="channel"
        />,
      );

      // Runtime error never blames network connection and applies .sg-errcard warning surface.
      expect(view.getByTestId("crash-recovery-card").className).toContain(
        "sg-errcard",
      );
      expect(view.getByText("当前对话暂时无法显示")).toBeTruthy();
      expect(view.container.textContent).not.toContain("网络连接");

      // Recorded into clientDiagnostics under system/error with redaction.
      await waitFor(() => {
        const entries = clientDiagnostics.snapshot();
        expect(entries.length).toBe(1);
        expect(entries[0]?.category).toBe("system");
        expect(entries[0]?.level).toBe("error");
        expect(entries[0]?.event).toBe("crash.channel.runtime");
        expect(entries[0]?.message).not.toContain("supersecret123");
        expect(entries[0]?.message).toContain(DIAGNOSTIC_REDACTED);
      });

      // Technical details collapsed by default, expands on click.
      expect(view.queryByTestId("crash-details-panel")).toBeNull();
      const toggle = view.getByTestId("crash-details-toggle");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(view.getByTestId("crash-detail-name").textContent).toBe(
        "TypeError",
      );
      expect(view.getByTestId("crash-detail-message").textContent).not.toContain(
        "supersecret123",
      );
      expect(view.getByTestId("crash-detail-route").textContent).not.toContain(
        "leak999",
      );
      expect(view.getByTestId("crash-detail-stack").textContent).toContain(
        "MessageList",
      );

      // Copy error copies redacted plain text and shows feedback.
      fireEvent.click(view.getByTestId("crash-copy-btn"));
      await waitFor(() => {
        expect(copiedTexts.length).toBe(1);
        expect(view.getByTestId("crash-copy-btn").textContent).toContain(
          "已复制",
        );
      });
      expect(copiedTexts[0]).not.toContain("supersecret123");
      expect(copiedTexts[0]).not.toContain("leak999");

      // Export diagnostics downloads redacted JSON containing the crash entry & desktop bridge data.
      fireEvent.click(view.getByTestId("crash-export-btn"));
      await waitFor(() => {
        expect(exportedBlobs.length).toBe(1);
        expect(view.getByTestId("crash-export-btn").textContent).toContain(
          "已导出",
        );
      });
      const jsonText = await exportedBlobs[0].text();
      expect(jsonText).not.toContain("supersecret123");
      expect(jsonText).not.toContain("desktop-secret-token");
      const parsed = JSON.parse(jsonText) as {
        redacted: boolean;
        entries: Array<{ category: string; level: string; event: string }>;
        desktop?: { token?: string };
      };
      expect(parsed.redacted).toBe(true);
      expect(parsed.entries.some((e) => e.event === "crash.channel.runtime")).toBe(
        true,
      );
      expect(parsed.desktop?.token).toBe(DIAGNOSTIC_REDACTED);

      // Retry and Home actions invoke callbacks without reloading.
      fireEvent.click(view.getByTestId("crash-retry-btn"));
      expect(onRetry).toHaveBeenCalledTimes(1);

      fireEvent.click(view.getByTestId("crash-home-link"));
      expect(onGoHome).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      (window as { chisabotPC?: unknown }).chisabotPC = originalBridge;
      // Happy DOM navigates window.location when clicking <a href="blob:..." download>,
      // turning window.location.origin into "null" for subsequent test files.
      const happyDom = (
        window as { happyDOM?: { setURL?: (url: string) => void } }
      ).happyDOM;
      if (happyDom?.setURL) {
        happyDom.setURL(originalHref);
      } else if (window.location.href !== originalHref) {
        window.location.href = originalHref;
      }
    }
  });
});

describe("ScopedErrorBoundary with KeepAliveStage isolation", () => {
  test("isolates a single channel render crash while keeping shell and sibling channel drafts alive, and recovers in place on Retry", () => {
    let shouldCrashChannelA = true;
    const reloadSpy = mock(() => {});
    const originalLocationDesc = Object.getOwnPropertyDescriptor(
      window,
      "location",
    );
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    function FakeChannel({
      channelId,
      visible,
    }: {
      channelId: string;
      visible: boolean;
    }) {
      const [draft, setDraft] = useState("");
      if (channelId === "ch-a" && shouldCrashChannelA) {
        throw new TypeError(
          "Cannot read properties of undefined (reading 'blocks')",
        );
      }
      return (
        <div data-testid={`channel-body-${channelId}`} data-visible={visible}>
          <span data-testid={`draft-text-${channelId}`}>{draft}</span>
          <button
            data-testid={`set-draft-${channelId}`}
            onClick={() => setDraft("unsent draft in B")}
            type="button"
          >
            Set Draft
          </button>
        </div>
      );
    }

    function Harness() {
      const [active, setActive] = useState<"ch-a" | "ch-b">("ch-b");
      return (
        <div>
          <header data-testid="shell-topbar">ChisaBot Topbar</header>
          <aside data-testid="shell-sidebar">
            <button
              data-testid="switch-ch-a"
              onClick={() => setActive("ch-a")}
              type="button"
            >
              Channel A
            </button>
            <button
              data-testid="switch-ch-b"
              onClick={() => setActive("ch-b")}
              type="button"
            >
              Channel B
            </button>
          </aside>
          <KeepAliveStage
            address={{ channelId: active }}
            keyOf={(a) => a.channelId}
            renderKept={(kept, { visible, epoch }) => (
              <ScopedErrorBoundary
                channelId={kept.channelId}
                key={kept.channelId}
                resetKey={`${kept.channelId}:${epoch}`}
                routePath={`/channel/${kept.channelId}`}
                scope="channel"
              >
                <FakeChannel channelId={kept.channelId} visible={visible} />
              </ScopedErrorBoundary>
            )}
            same={(a, b) => a.channelId === b.channelId}
          >
            <div />
          </KeepAliveStage>
        </div>
      );
    }

    try {
      const view = render(<Harness />);

      // User types an unsent draft in healthy Channel B.
      fireEvent.click(view.getByTestId("set-draft-ch-b"));
      expect(view.getByTestId("draft-text-ch-b").textContent).toBe(
        "unsent draft in B",
      );

      // Switch to Channel A which throws during render.
      fireEvent.click(view.getByTestId("switch-ch-a"));

      // Top bar and sidebar remain live, while CrashRecoveryCard appears inside the stage.
      expect(view.getByTestId("shell-topbar")).toBeTruthy();
      expect(view.getByTestId("shell-sidebar")).toBeTruthy();
      expect(view.getByTestId("crash-recovery-card")).toBeTruthy();
      expect(view.getByText("当前对话暂时无法显示")).toBeTruthy();

      // Switch back to Channel B: healthy sibling still has its unsent draft!
      fireEvent.click(view.getByTestId("switch-ch-b"));
      expect(view.getByTestId("draft-text-ch-b").textContent).toBe(
        "unsent draft in B",
      );

      // Transient error resolves; switch to Channel A -> epoch changed so boundary auto-resets!
      shouldCrashChannelA = false;
      fireEvent.click(view.getByTestId("switch-ch-a"));
      expect(view.getByTestId("channel-body-ch-a")).toBeTruthy();

      // Now test in-place Retry button without switching channels.
      shouldCrashChannelA = true;
      // Switch away and back to trigger crash again.
      fireEvent.click(view.getByTestId("switch-ch-b"));
      fireEvent.click(view.getByTestId("switch-ch-a"));
      expect(view.getByTestId("crash-recovery-card")).toBeTruthy();

      shouldCrashChannelA = false;
      fireEvent.click(view.getByTestId("crash-retry-btn"));
      expect(view.getByTestId("channel-body-ch-a")).toBeTruthy();
      expect(reloadSpy).not.toHaveBeenCalled();
    } finally {
      if (originalLocationDesc) {
        Object.defineProperty(window, "location", originalLocationDesc);
      } else {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    }
  });
});

describe("StartupFailure classification & stale-chunk reload guard", () => {
  test("never shows network copy for runtime errors in shell or root fallback", () => {
    const runtimeError = new Error("Unexpected state invariant");

    const inShellView = render(
      <ShellBoundary>
        <StartupFailure error={runtimeError} reset={() => {}} />
      </ShellBoundary>,
    );
    expect(inShellView.getByTestId("shell-crash-stage")).toBeTruthy();
    expect(inShellView.getByText("当前页面暂时无法显示")).toBeTruthy();
    expect(inShellView.container.textContent).not.toContain("网络连接");
    inShellView.unmount();

    const rootView = render(
      <StartupFailure error={runtimeError} reset={() => {}} />,
    );
    expect(rootView.getByTestId("root-crash-overlay")).toBeTruthy();
    expect(rootView.getByTestId("root-crash-overlay").style.zIndex).toBe(
      "var(--z-modal)",
    );
    expect(rootView.getByText("应用遇到了意外错误")).toBeTruthy();
    expect(rootView.container.textContent).not.toContain("网络连接");
  });

  test("triggers single automatic reload for stale chunk error and shows update-needed prompt when cooldown blocks reload", () => {
    const reloadSpy = mock(() => {});
    const originalLocationDesc = Object.getOwnPropertyDescriptor(
      window,
      "location",
    );
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      const chunkErr = new TypeError(
        "Failed to fetch dynamically imported module: /assets/settings.js",
      );

      // First occurrence: triggers reloadForStaleChunk once and renders skeleton.
      const first = render(<StartupFailure error={chunkErr} />);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(first.queryByTestId("crash-recovery-card")).toBeNull();
      first.unmount();

      // Second occurrence within 30s cooldown: does not reload again, shows update-needed card.
      const second = render(<StartupFailure error={chunkErr} />);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(second.getByTestId("crash-recovery-card")).toBeTruthy();
      expect(second.getByText("应用已更新，需要重新加载")).toBeTruthy();
      expect(second.container.textContent).not.toContain("网络连接");
    } finally {
      if (originalLocationDesc) {
        Object.defineProperty(window, "location", originalLocationDesc);
      } else {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    }
  });
});

describe("ScopedErrorBoundary variants & Router navigation", () => {
  test("navigates via Router <Link to='/'> inside RouterProvider without full page reload", async () => {
    const onGoHome = mock(() => {});
    const rootRoute = createRootRoute({
      component: () => <Outlet />,
    });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="router-home-page">Home Chat</div>,
    });
    const crashedRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings",
      component: () => (
        <CrashRecoveryCard
          error={new Error("route boom")}
          onGoHome={onGoHome}
          routePath="/settings"
          scope="route"
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, crashedRoute]),
      history: createMemoryHistory({ initialEntries: ["/settings"] }),
    });

    const view = render(<RouterProvider router={router} />);
    await act(async () => {
      await router.load();
    });

    const homeLink = view.getByTestId("crash-home-link");
    expect(homeLink.getAttribute("href")).toBe("/");
    fireEvent.click(homeLink);

    await waitFor(() => {
      expect(view.getByTestId("router-home-page")).toBeTruthy();
    });
    expect(onGoHome).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe("/");
  });

  test("renders sidebar variant with compact .sg-errcard and recovers on retry", () => {
    let shouldThrow = true;
    function SidebarChild() {
      if (shouldThrow) {
        throw new Error("sidebar broken Bearer secret123");
      }
      return <div data-testid="sidebar-healthy">Sidebar OK</div>;
    }

    const view = render(
      <ScopedErrorBoundary region="sidebar" variant="sidebar">
        <SidebarChild />
      </ScopedErrorBoundary>,
    );

    const container = view.getByTestId("scoped-error-sidebar");
    expect(container.getAttribute("data-region")).toBe("sidebar");
    expect(view.getByText("侧边栏暂时无法显示")).toBeTruthy();
    const errCard = container.querySelector(".sg-errcard");
    expect(errCard).toBeTruthy();
    const recorded = clientDiagnostics.snapshot();
    expect(recorded[0]?.event).toBe("crash.sidebar.runtime");
    expect(recorded[0]?.message).not.toContain("secret123");

    shouldThrow = false;
    fireEvent.click(view.getByTestId("crash-retry-btn"));
    expect(view.getByTestId("sidebar-healthy")).toBeTruthy();
  });

  test("renders overlay variant with modal z-index token, onDismiss close, and resetKey recovery", () => {
    let shouldThrow = true;
    const onDismiss = mock(() => {});

    function OverlayChild() {
      if (shouldThrow) {
        throw new Error("overlay crash");
      }
      return <div data-testid="overlay-healthy">Overlay OK</div>;
    }

    function Harness() {
      const [resetKey, setResetKey] = useState("v1");
      return (
        <div>
          <button
            data-testid="bump-reset-key"
            onClick={() => setResetKey("v2")}
            type="button"
          >
            Reset
          </button>
          <ScopedErrorBoundary
            onDismiss={onDismiss}
            region="overlay"
            resetKey={resetKey}
            variant="overlay"
          >
            <OverlayChild />
          </ScopedErrorBoundary>
        </div>
      );
    }

    const view = render(<Harness />);
    const overlay = view.getByTestId("scoped-error-overlay");
    expect(overlay.style.zIndex).toBe("var(--z-modal)");
    expect(view.getByText("浮层组件暂时不可用")).toBeTruthy();

    fireEvent.click(view.getByTestId("crash-dismiss-btn"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId("scoped-error-overlay")).toBeNull();

    shouldThrow = false;
    fireEvent.click(view.getByTestId("bump-reset-key"));
    expect(view.getByTestId("overlay-healthy")).toBeTruthy();
  });
});
