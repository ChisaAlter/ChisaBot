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
import type { ReactNode } from "react";
import {
  getSingleKeyShortcutsEnabled,
  installSingleKeyShortcutsPreference,
  resetSingleKeyShortcutsForTest,
  SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
  setSingleKeyShortcutsEnabled,
  subscribeSingleKeyShortcuts,
} from "@/lib/hotkeys/hotkey-preferences";
import {
  HOTKEYS,
  isCharacterOnlyCombo,
  LIGHTBOX_HOTKEYS,
  resetHotkeyOverridesForTest,
  SHELL_HOTKEYS,
  setHotkeyOverride,
} from "@/lib/hotkeys/hotkeys";
import {
  setShortcutsDialogOpen,
  shouldOpenCheatsheetOnQuestionMark,
  useHotkey,
  useShortcutsDialogOpen,
} from "@/lib/hotkeys/use-hotkey";

let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

type DynamicModules = {
  ThemeProvider: typeof import("@/components/theme-provider").ThemeProvider;
  Lightbox: typeof import("@/components/rich-previews/lightbox").Lightbox;
  BotChatMenuItems: typeof import("@/components/agents/bot-chat-actions").BotChatMenuItems;
  DropdownMenu: typeof import("@/components/ui/dropdown-menu").DropdownMenu;
  DropdownMenuContent: typeof import("@/components/ui/dropdown-menu").DropdownMenuContent;
  ShortcutsDialog: typeof import("@/components/settings/shortcuts-dialog").ShortcutsDialog;
  SettingsRoute: typeof import("@/routes/_authed/settings/index").Route;
};

let mods: DynamicModules;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [
    themeMod,
    lightboxMod,
    botChatMod,
    dropdownMod,
    shortcutsDialogMod,
    settingsMod,
  ] = await Promise.all([
    import("@/components/theme-provider"),
    import("@/components/rich-previews/lightbox"),
    import("@/components/agents/bot-chat-actions"),
    import("@/components/ui/dropdown-menu"),
    import("@/components/settings/shortcuts-dialog"),
    import("@/routes/_authed/settings/index"),
  ]);
  mods = {
    ThemeProvider: themeMod.ThemeProvider,
    Lightbox: lightboxMod.Lightbox,
    BotChatMenuItems: botChatMod.BotChatMenuItems,
    DropdownMenu: dropdownMod.DropdownMenu,
    DropdownMenuContent: dropdownMod.DropdownMenuContent,
    ShortcutsDialog: shortcutsDialogMod.ShortcutsDialog,
    SettingsRoute: settingsMod.Route,
  };
}, 20_000);

beforeEach(() => {
  window.localStorage.clear();
  resetSingleKeyShortcutsForTest();
  resetHotkeyOverridesForTest();
  setShortcutsDialogOpen(false);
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
  globalThis.fetch = realFetch;
  setShortcutsDialogOpen(false);
  resetHotkeyOverridesForTest();
  resetSingleKeyShortcutsForTest();
  window.localStorage.clear();
});

afterAll(async () => {
  await act(async () => {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

async function renderWithRouter(element: ReactNode, location = "/") {
  const { ThemeProvider } = mods;
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  client.setQueryData(["auth", "current-user"], null);
  client.setQueryData(["settings", "instructions"], "");
  client.setQueryData(["vault"], []);
  client.setQueryData(["push-devices", "list"], []);
  activeClients.push(client);
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{element}</>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: [location] }),
  });
  await router.load();
  const result = render(
    <ThemeProvider>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ThemeProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return result;
}

describe("isCharacterOnlyCombo", () => {
  test("identifies combos without mod or alt as character-only", () => {
    expect(isCharacterOnlyCombo({ key: "n", shift: true })).toBe(true);
    expect(isCharacterOnlyCombo({ key: "t", shift: true })).toBe(true);
    expect(isCharacterOnlyCombo({ key: "+" })).toBe(true);
    expect(isCharacterOnlyCombo({ key: "-" })).toBe(true);
    expect(isCharacterOnlyCombo({ key: "0" })).toBe(true);

    expect(isCharacterOnlyCombo({ key: "p", mod: true, shift: true })).toBe(
      false,
    );
    expect(isCharacterOnlyCombo({ key: "k", mod: true })).toBe(false);
    expect(isCharacterOnlyCombo({ key: "b", mod: true })).toBe(false);
    expect(isCharacterOnlyCombo({ key: "b", mod: true, alt: true })).toBe(
      false,
    );
    expect(isCharacterOnlyCombo({ key: " ", alt: true })).toBe(false);
    for (const nonCharKey of [
      "escape",
      "tab",
      "enter",
      "backspace",
      "delete",
      "arrowup",
      "arrowdown",
      "arrowleft",
      "arrowright",
      "home",
      "end",
      "pageup",
      "pagedown",
      "f1",
      "f8",
      "f12",
    ]) {
      expect(isCharacterOnlyCombo({ key: nonCharKey })).toBe(false);
      expect(isCharacterOnlyCombo({ key: nonCharKey, shift: true })).toBe(
        false,
      );
    }
  });

  test("registry contains 15 total shortcuts with 5 character-only entries", () => {
    const all = [...HOTKEYS, ...SHELL_HOTKEYS, ...LIGHTBOX_HOTKEYS];
    expect(all.length).toBe(15);
    expect(all.filter((h) => isCharacterOnlyCombo(h.combo)).length).toBe(5);
  });
});

describe("hotkey-preferences store", () => {
  test("defaults to enabled, persists to localStorage, and syncs across tabs via storage event", () => {
    installSingleKeyShortcutsPreference();
    expect(getSingleKeyShortcutsEnabled()).toBe(true);

    let notifications = 0;
    const unsubscribe = subscribeSingleKeyShortcuts(() => {
      notifications += 1;
    });

    setSingleKeyShortcutsEnabled(false);
    expect(getSingleKeyShortcutsEnabled()).toBe(false);
    expect(window.localStorage.getItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY)).toBe(
      "0",
    );
    expect(notifications).toBe(1);

    // Simulate another tab re-enabling the preference.
    window.localStorage.setItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY, "1");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
        newValue: "1",
      }),
    );
    expect(getSingleKeyShortcutsEnabled()).toBe(true);
    expect(notifications).toBe(2);

    // Simulate another tab disabling the preference.
    window.localStorage.setItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY, "0");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
        newValue: "0",
      }),
    );
    expect(getSingleKeyShortcutsEnabled()).toBe(false);
    expect(notifications).toBe(3);

    // Simulate localStorage.clear() from another tab.
    window.localStorage.removeItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(getSingleKeyShortcutsEnabled()).toBe(true);
    expect(notifications).toBe(4);

    unsubscribe();
  });
});

describe("useHotkey", () => {
  test("blocks Shift+N and Shift+T when disabled while keeping Ctrl/Cmd+Shift+P active", () => {
    let newBotCount = 0;
    let newTopicCount = 0;
    let privacyMaskCount = 0;

    function Harness() {
      useHotkey("new-bot", () => {
        newBotCount += 1;
      });
      useHotkey("new-topic", () => {
        newTopicCount += 1;
      });
      useHotkey("privacy-mask", () => {
        privacyMaskCount += 1;
      });
      return <input aria-label="composer" />;
    }

    const { getByLabelText } = render(<Harness />);
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    const modInit = isMac ? { metaKey: true } : { ctrlKey: true };

    // Enabled by default: Shift+N and Shift+T fire.
    fireEvent.keyDown(window, { key: "N", shiftKey: true });
    fireEvent.keyDown(window, { key: "T", shiftKey: true });
    expect(newBotCount).toBe(1);
    expect(newTopicCount).toBe(1);

    // Still ignored while typing inside an editable input.
    const composer = getByLabelText("composer");
    composer.focus();
    fireEvent.keyDown(composer, { key: "N", shiftKey: true });
    expect(newBotCount).toBe(1);

    // Disable single-key shortcuts: Shift+N and Shift+T stop firing immediately.
    act(() => {
      setSingleKeyShortcutsEnabled(false);
    });
    fireEvent.keyDown(window, { key: "N", shiftKey: true });
    fireEvent.keyDown(window, { key: "T", shiftKey: true });
    expect(newBotCount).toBe(1);
    expect(newTopicCount).toBe(1);

    // Modifier-backed shortcut still works when single-key shortcuts are off.
    fireEvent.keyDown(window, { key: "P", shiftKey: true, ...modInit });
    expect(privacyMaskCount).toBe(1);

    // Bare '?' cheatsheet trigger also honors single-key shortcuts setting.
    const qEvent = new KeyboardEvent("keydown", { key: "?" });
    expect(shouldOpenCheatsheetOnQuestionMark(qEvent)).toBe(false);
    act(() => {
      setSingleKeyShortcutsEnabled(true);
    });
    expect(shouldOpenCheatsheetOnQuestionMark(qEvent)).toBe(true);
  });

  test("keeps non-character control, navigation, and function key overrides active when disabled", () => {
    let customTopicCount = 0;
    let escapeStopCount = 0;
    let newBotCount = 0;

    expect(setHotkeyOverride("new-topic", { key: "f8" })).toEqual({ ok: true });
    expect(setHotkeyOverride("new-bot", { key: "tab", shift: true })).toEqual({
      ok: true,
    });

    function Harness() {
      useHotkey("new-topic", () => {
        customTopicCount += 1;
      });
      useHotkey("new-bot", () => {
        newBotCount += 1;
      });
      useHotkey("stop-generation", () => {
        escapeStopCount += 1;
      });
      return <div />;
    }

    render(<Harness />);
    act(() => {
      setSingleKeyShortcutsEnabled(false);
    });

    fireEvent.keyDown(window, { key: "F8" });
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(window, { key: "Escape" });

    expect(customTopicCount).toBe(1);
    expect(newBotCount).toBe(1);
    expect(escapeStopCount).toBe(1);
  });
});

describe("Lightbox single-key zoom guard", () => {
  test("blocks +, =, -, 0 and hides zoom key hints when disabled while keeping Esc, arrows, and buttons working", () => {
    let closed = false;
    const { Lightbox } = mods;

    const { getByRole } = render(
      <Lightbox
        images={[
          { src: "https://example.com/a.png", name: "a.png" },
          { src: "https://example.com/b.png", name: "b.png" },
        ]}
        onClose={() => {
          closed = true;
        }}
      />,
    );

    const zoomInBtn = getByRole("button", { name: "放大" });
    const zoomOutBtn = getByRole("button", { name: "缩小" });

    // Default enabled: hints visible and + zooms in.
    expect(zoomInBtn.getAttribute("title")).toBe("放大（+）");
    expect(zoomOutBtn.getAttribute("title")).toBe("缩小（-）");

    fireEvent.keyDown(window, { key: "+" });
    const img = document.querySelector<HTMLImageElement>(".rp-lightbox-img");
    expect(img?.style.transform).toContain("scale(1.5)");

    // Reset with 0 while enabled.
    fireEvent.keyDown(window, { key: "0" });
    expect(img?.style.transform).toContain("scale(1)");

    // Disable single-key shortcuts.
    act(() => {
      setSingleKeyShortcutsEnabled(false);
    });

    expect(zoomInBtn.getAttribute("title")).toBe("放大");
    expect(zoomOutBtn.getAttribute("title")).toBe("缩小");

    // Plain +, =, -, 0 must not change zoom.
    fireEvent.keyDown(window, { key: "+" });
    fireEvent.keyDown(window, { key: "=" });
    expect(img?.style.transform).toContain("scale(1)");

    // Visible toolbar zoom button still works.
    fireEvent.click(zoomInBtn);
    expect(img?.style.transform).toContain("scale(1.5)");

    // Plain - and 0 still do nothing when disabled.
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "0" });
    expect(img?.style.transform).toContain("scale(1.5)");

    // ArrowRight still switches image.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getByRole("dialog").getAttribute("aria-label")).toBe("图片 2 / 2");

    // Escape still initiates close.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      getByRole("dialog").getAttribute("data-closing") !== null || closed,
    ).toBe(true);
  });
});

describe("BotChatMenuItems shortcut hint", () => {
  test("hides Shift+T hint when single-key shortcuts are disabled", async () => {
    const { BotChatMenuItems, DropdownMenu, DropdownMenuContent } = mods;
    const chat = {
      agentId: "bot-1",
      settingsOpen: false,
      computerOpen: false,
      needsYou: false,
      freshTopic: false,
      canSettings: true,
      canComputer: false,
      canNewTopic: true,
      canHistory: false,
      openHistory: () => {},
      toggleSettings: () => {},
      toggleComputer: () => {},
      newTopic: () => {},
    };

    const { queryByText } = await renderWithRouter(
      <DropdownMenu open>
        <DropdownMenuContent>
          <BotChatMenuItems agentId="bot-1" chat={chat} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    await waitFor(() => {
      expect(queryByText("Shift+T")).not.toBeNull();
    });

    act(() => {
      setSingleKeyShortcutsEnabled(false);
    });

    await waitFor(() => {
      expect(queryByText("Shift+T")).toBeNull();
    });
  });
});

describe("Settings 快捷键 section and dialog", () => {
  test("renders toggle switch, removes read-only copy, and reflects disabled state in dialog", async () => {
    const rawComponent = mods.SettingsRoute.options.component;
    if (!rawComponent) {
      throw new Error("Settings route component missing");
    }
    const SettingsPage = rawComponent;
    const { ShortcutsDialog } = mods;

    function SettingsWithGlobalDialog() {
      const open = useShortcutsDialogOpen();
      return (
        <>
          <SettingsPage />
          <ShortcutsDialog onOpenChange={setShortcutsDialogOpen} open={open} />
        </>
      );
    }

    const { getByRole, queryByText, getByText } = await renderWithRouter(
      <SettingsWithGlobalDialog />,
      "/#shortcuts",
    );

    await waitFor(() => {
      expect(
        getByRole("switch", { name: "启用单字符快捷键" }),
      ).not.toBeNull();
    });

    const toggle = getByRole("switch", { name: "启用单字符快捷键" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(queryByText(/不可修改/)).toBeNull();
    expect(
      getByText("已启用 5 个单字符快捷键，包括 + 和 −。"),
    ).not.toBeNull();

    // Toggle off
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getSingleKeyShortcutsEnabled()).toBe(false);
    expect(
      getByText("已停用 5 个单字符快捷键，包括 + 和 −。"),
    ).not.toBeNull();

    // Open keyboard shortcuts dialog
    const openDialogButton = getByText("键盘快捷键").closest("button");
    expect(openDialogButton).not.toBeNull();
    if (openDialogButton) {
      fireEvent.click(openDialogButton);
    }

    await waitFor(() => {
      expect(getByText("查看大图：放大")).not.toBeNull();
    });

    expect(queryByText(/不支持自定义修改/)).toBeNull();
    expect(getByText("查看大图：缩小")).not.toBeNull();
    expect(getByText("查看大图：还原缩放")).not.toBeNull();

    // Character-only shortcuts show disabled state while modifier-backed & Esc ones stay active
    const disabledRows = document.querySelectorAll(
      '[data-hotkey-disabled="true"]',
    );
    expect(disabledRows.length).toBe(5);
    const searchRow = document.querySelector('[data-hotkey-id="search"]');
    expect(searchRow?.getAttribute("data-hotkey-disabled")).toBeNull();
    const stopRow = document.querySelector('[data-hotkey-id="stop-generation"]');
    expect(stopRow?.getAttribute("data-hotkey-disabled")).toBeNull();
  });
});
