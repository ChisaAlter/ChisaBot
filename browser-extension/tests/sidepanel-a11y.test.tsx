import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useRef, useState } from "react";
import { defaultSettings } from "../src/background/storage";
import { BotDrawer } from "../src/sidepanel/components/BotDrawer";
import { ChatComposer } from "../src/sidepanel/components/ChatComposer";
import { LoginView } from "../src/sidepanel/components/LoginView";
import { SettingsPopover } from "../src/sidepanel/components/SettingsPopover";
import { TopBar } from "../src/sidepanel/components/TopBar";
import {
  getFocusableElements,
  useModalDialog,
} from "../src/sidepanel/components/useModalDialog";
import type { CompanionRuntimeState } from "../src/types/protocol";

let registeredHere = false;
let cleanup: typeof import("@testing-library/react").cleanup;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;

beforeAll(async () => {
  if (typeof window === "undefined") {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  const rtl = await import("@testing-library/react");
  cleanup = rtl.cleanup;
  fireEvent = rtl.fireEvent;
  render = rtl.render;
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

const BASE_RUNTIME: CompanionRuntimeState = {
  auth: {
    serverUrl: "https://chisabot.example.com",
    deviceToken: "tok",
    deviceId: "dev-1",
    deviceName: "Chrome Dev",
    enrolledAt: "2026-01-01T00:00:00Z",
  },
  wsState: "online",
  wsError: null,
  sessionState: "idle",
  attached: true,
  activeTab: {
    tabId: 1,
    windowId: 1,
    url: "https://example.com",
    title: "Example Page",
    inBotGroup: false,
  },
  controlledTabIds: [],
  tabGroupId: null,
  tabGroupBotName: null,
  activeBotId: "bot-1",
  activeBotName: "ChisaBot",
  activeBotAvatarUrl: null,
  currentStepLabel: null,
  currentPhaseBadge: null,
  latestScreenshotDataUrl: null,
  latestScreenshotTabId: null,
  latestScreenshotUrl: null,
  latestScreenshotTitle: null,
  yieldReason: null,
  yieldReasonCode: null,
  pendingApprovals: [],
  settings: defaultSettings(),
};

describe("useModalDialog focus trap and inert management", () => {
  test("moves focus into BotDrawer, traps Tab/Shift+Tab, marks siblings inert, and restores focus to TopBar trigger on Escape", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div className="sp-shell">
          <TopBar
            runtime={BASE_RUNTIME}
            botName="ChisaBot"
            drawerTriggerRef={drawerTriggerRef}
            onOpenDrawer={() => setOpen(true)}
            onOpenVoice={() => {}}
            onOpenSettings={() => {}}
          />
          <main data-testid="bg-main">
            <button type="button">背景按钮</button>
          </main>
          <BotDrawer
            open={open}
            bots={[
              { id: "bot-1", name: "小千", avatarUrl: null },
              { id: "bot-2", name: "小爱", avatarUrl: null },
            ]}
            selectedBotId="bot-1"
            threads={[]}
            activeThreadId={null}
            returnFocusRef={drawerTriggerRef}
            onClose={() => setOpen(false)}
            onSelectBot={() => {}}
            onNewThread={() => {}}
            onSelectThread={() => {}}
          />
        </div>
      );
    }

    const { getByLabelText, getByRole, getByTestId, queryByRole } = render(
      <Harness />,
    );
    const trigger = getByLabelText("切换助手与历史会话");
    const bgMain = getByTestId("bg-main");

    trigger.focus();
    fireEvent.click(trigger);

    const dialog = getByRole("dialog");
    const focusables = getFocusableElements(dialog);
    expect(focusables.length).toBeGreaterThanOrEqual(3);
    expect(document.activeElement).toBe(focusables[0]);
    expect(bgMain.hasAttribute("inert")).toBe(true);

    // Shift+Tab from first focusable wraps to last
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Tab from last focusable wraps back to first
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(focusables[0]);

    // Escape closes dialog, removes inert from siblings, and restores focus to TopBar trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(queryByRole("dialog")).toBeNull();
    expect(bgMain.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  test("skips dynamically disabled and hidden controls and falls back to dialog container when no focusables exist", () => {
    function EdgeCaseDialog({
      open,
      disableSecond,
      empty,
      onClose,
    }: {
      open: boolean;
      disableSecond: boolean;
      empty: boolean;
      onClose: () => void;
    }) {
      const dialogRef = useModalDialog({ open, onClose });
      if (!open) return null;
      return (
        <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true">
          {empty ? (
            <p>空对话框</p>
          ) : (
            <>
              <button type="button" data-testid="btn-first">
                第一个
              </button>
              <button
                type="button"
                data-testid="btn-second"
                disabled={disableSecond}
              >
                第二个
              </button>
              <button type="button" data-testid="btn-hidden" hidden>
                隐藏项
              </button>
              <button type="button" data-testid="btn-last">
                最后一个
              </button>
            </>
          )}
        </div>
      );
    }

    const { getByRole, getByTestId, rerender } = render(
      <EdgeCaseDialog
        open={true}
        disableSecond={true}
        empty={false}
        onClose={() => {}}
      />,
    );

    const dialog = getByRole("dialog");
    const focusables = getFocusableElements(dialog);
    expect(focusables.map((el) => el.getAttribute("data-testid"))).toEqual([
      "btn-first",
      "btn-last",
    ]);

    // Focus moves to first; Tab from last wraps to first skipping disabled & hidden
    getByTestId("btn-last").focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(getByTestId("btn-first"));

    // Empty dialog focuses container itself and traps Tab
    rerender(
      <EdgeCaseDialog
        open={false}
        disableSecond={false}
        empty={true}
        onClose={() => {}}
      />,
    );
    rerender(
      <EdgeCaseDialog
        open={true}
        disableSecond={false}
        empty={true}
        onClose={() => {}}
      />,
    );
    const emptyDialog = getByRole("dialog");
    expect(document.activeElement).toBe(emptyDialog);
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(emptyDialog);
  });

  test("SettingsPopover traps focus with nested controls and exposes aria-pressed on selection buttons", () => {
    function SettingsHarness() {
      const [open, setOpen] = useState(false);
      const [settings, setSettings] = useState(defaultSettings());
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div className="sp-shell">
          <TopBar
            runtime={BASE_RUNTIME}
            botName="ChisaBot"
            settingsTriggerRef={triggerRef}
            onOpenDrawer={() => {}}
            onOpenVoice={() => {}}
            onOpenSettings={() => setOpen(true)}
          />
          <SettingsPopover
            open={open}
            auth={BASE_RUNTIME.auth}
            settings={settings}
            returnFocusRef={triggerRef}
            onClose={() => setOpen(false)}
            onUpdateSettings={(patch) =>
              setSettings((prev) => ({
                ...prev,
                ...patch,
                appearance: patch.appearance
                  ? { ...prev.appearance, ...patch.appearance }
                  : prev.appearance,
              }))
            }
            onLogout={() => setOpen(false)}
          />
        </div>
      );
    }

    const { getByLabelText, getByRole, getByText } = render(
      <SettingsHarness />,
    );
    const trigger = getByLabelText("打开权限与外观设置");
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Selection buttons expose accurate aria-pressed state
    const skyBtn = getByText("晴空").closest("button");
    const auroraBtn = getByText("极光").closest("button");
    expect(skyBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(auroraBtn?.getAttribute("aria-pressed")).toBe("false");
    if (auroraBtn) fireEvent.click(auroraBtn);
    expect(auroraBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(skyBtn?.getAttribute("aria-pressed")).toBe("false");

    const darkBtn = getByText("深色").closest("button");
    expect(darkBtn?.getAttribute("aria-pressed")).toBe("false");
    if (darkBtn) fireEvent.click(darkBtn);
    expect(darkBtn?.getAttribute("aria-pressed")).toBe("true");

    const solidBtn = getByText("实色").closest("button");
    expect(solidBtn?.getAttribute("aria-pressed")).toBe("false");
    if (solidBtn) fireEvent.click(solidBtn);
    expect(solidBtn?.getAttribute("aria-pressed")).toBe("true");

    // Nested input + Escape closes popover and returns focus to settings trigger
    const domainInput = getByLabelText("添加禁止接管的域名");
    domainInput.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });
});

describe("ChatComposer and LoginView ARIA semantics", () => {
  test("ChatComposer exposes accessible name on textarea, aria-pressed on attach pill, and preserves Enter submit", () => {
    const sent: string[] = [];
    let attached = true;
    const { getByLabelText, getByRole, rerender } = render(
      <ChatComposer
        attached={attached}
        activeTab={BASE_RUNTIME.activeTab}
        running={false}
        liveStepLabel={null}
        disabled={false}
        onToggleAttached={() => {
          attached = !attached;
        }}
        onSend={(text) => {
          sent.push(text);
          return true;
        }}
        onStop={() => {}}
      />,
    );

    const textarea = getByLabelText("输入消息");
    expect(textarea.tagName).toBe("TEXTAREA");

    const attachBtn = getByRole("button", { name: /当前页已附着/ });
    expect(attachBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.change(textarea, { target: { value: "总结当前页面" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(sent).toEqual(["总结当前页面"]);

    rerender(
      <ChatComposer
        attached={false}
        activeTab={BASE_RUNTIME.activeTab}
        running={false}
        liveStepLabel={null}
        disabled={false}
        onToggleAttached={() => {}}
        onSend={(text) => {
          sent.push(text);
          return true;
        }}
        onStop={() => {}}
      />,
    );
    const detachedBtn = getByRole("button", { name: /当前页未附着/ });
    expect(detachedBtn.getAttribute("aria-pressed")).toBe("false");
  });

  test("LoginView renders a <main> landmark and exposes aria-pressed on mode toggle buttons", () => {
    const { getByRole } = render(
      <LoginView
        detectedTabs={[]}
        detecting={false}
        onRefreshDetect={() => {}}
        onClaimTab={async () => {}}
        onLoginPassword={async () => {}}
        onLoginPairing={async () => {}}
      />,
    );

    const main = getByRole("main");
    expect(main.className).toContain("sp-login-page");

    const passwordBtn = getByRole("button", { name: "账号密码登录" });
    const pairingBtn = getByRole("button", { name: "配对码绑定" });
    expect(passwordBtn.getAttribute("aria-pressed")).toBe("true");
    expect(pairingBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(pairingBtn);
    expect(passwordBtn.getAttribute("aria-pressed")).toBe("false");
    expect(pairingBtn.getAttribute("aria-pressed")).toBe("true");
  });
});
