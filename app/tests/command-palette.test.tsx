import {
  afterAll,
  afterEach,
  beforeAll,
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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/keys";
import { channelKeys } from "@/lib/channels/queries";
import type { PaletteAction } from "@/lib/command-palette/search";
import { workerKeys } from "@/lib/conversations/workers";
import { deploymentKeys } from "@/lib/deployment/queries";

type PaletteModule = typeof import("@/components/command-palette/command-palette");
type OpenStateModule = typeof import("@/lib/command-palette/open-state");
type SearchModule = typeof import("@/lib/command-palette/search");
type ActionsModule = typeof import("@/lib/command-palette/actions");
type SettingsSearchModule = typeof import("@/lib/settings/search");
type CreateBotModule = typeof import("@/lib/agents/create-bot");
type HotkeyModule = typeof import("@/lib/hotkeys/use-hotkey");
type AppearanceModule = typeof import("@/lib/appearance");
type I18nModule = typeof import("@/lib/i18n");
type GlassShellModule = typeof import("@/components/layout/glass-shell");
type TooltipModule = typeof import("@/components/ui/tooltip");

let CommandPalette: PaletteModule["CommandPalette"];
let openState: OpenStateModule;
let paletteSearch: SearchModule;
let paletteActions: ActionsModule;
let settingsSearch: SettingsSearchModule;
let createBot: CreateBotModule;
let hotkeys: HotkeyModule;
let appearance: AppearanceModule;
let i18n: I18nModule;
let GlassShell: GlassShellModule["GlassShell"];
let TooltipProvider: TooltipModule["TooltipProvider"];
let registeredHere = false;

const STANDARD_VIEWER = {
  admin: false,
  extras: [],
  accountsUi: true,
};

const ADMIN_VIEWER = {
  admin: true,
  extras: [],
  accountsUi: true,
};

function buildActions(
  locale: "zh-CN" | "en" = "zh-CN",
): PaletteAction[] {
  return paletteActions.PALETTE_ACTIONS.map((spec) => ({
    id: spec.id,
    title: i18n.t(spec.titleKey, undefined, locale),
    description: i18n.t(spec.descriptionKey, undefined, locale),
    keywords: spec.keywords,
  }));
}

function CreateBotProbe() {
  const open = createBot.useCreateBotOpen();
  return <span data-testid="create-bot-open">{open ? "1" : "0"}</span>;
}

function ShortcutsProbe() {
  const open = hotkeys.useShortcutsDialogOpen();
  return <span data-testid="shortcuts-open">{open ? "1" : "0"}</span>;
}

function makeQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
  qc.setQueryData(authKeys.currentUser(), {
    id: "user-1",
    role: "admin",
    email: "tester@example.com",
    name: "Tester",
    permissions: [],
  });
  qc.setQueryData(deploymentKeys.capabilities(), {
    extras: [],
    accountsUi: true,
    generativeUi: false,
    deploymentMode: "server",
  });
  qc.setQueryData(["approvals"], {
    enabled: true,
    requests: [],
    rules: [],
    teamRules: [],
    questions: [],
  });
  qc.setQueryData(["settings", "preferences", "user-1"], {});
  qc.setQueryData(agentKeys.list(false), []);
  qc.setQueryData(channelKeys.list(), {
    pages: [{ channels: [], nextCursor: null }],
    pageParams: [""],
  });
  qc.setQueryData(workerKeys.owner, []);
  return qc;
}

function buildRouteTree() {
  const Root = () => (
    <>
      <Outlet />
      <CommandPalette />
      <CreateBotProbe />
      <ShortcutsProbe />
    </>
  );
  const rootRoute = createRootRoute({ component: Root });
  const page = (path: string, testId: string) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      component: () => <div data-testid={testId}>{path}</div>,
    });
  return rootRoute.addChildren([
    page("/", "page-index"),
    page("/settings", "page-settings"),
    page("/settings/schedules", "page-schedules"),
    page("/settings/skills", "page-skills"),
    page("/settings/memory", "page-memory"),
    page("/settings/notifications", "page-notifications"),
    page("/settings/connected-accounts", "page-connected-accounts"),
    page("/tasks", "page-tasks"),
    page("/channel/new", "page-new-channel"),
  ]);
}

async function renderPalette(initialPath = "/settings") {
  const qc = makeQueryClient();
  const router = createRouter({
    routeTree: buildRouteTree(),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { view, router, qc };
}

async function openPalette() {
  act(() => {
    openState.openCommandPalette();
  });
  await waitFor(() => {
    expect(
      document.querySelector('[data-testid="command-palette"]'),
    ).not.toBeNull();
  });
  const input = document.querySelector<HTMLInputElement>(
    '[data-testid="command-palette-input"]',
  );
  expect(input).not.toBeNull();
  return input as HTMLInputElement;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [
    paletteMod,
    openMod,
    searchMod,
    actionsMod,
    settingsSearchMod,
    createBotMod,
    hotkeyMod,
    appearanceMod,
    i18nMod,
    glassShellMod,
    tooltipMod,
  ] = await Promise.all([
    import("@/components/command-palette/command-palette"),
    import("@/lib/command-palette/open-state"),
    import("@/lib/command-palette/search"),
    import("@/lib/command-palette/actions"),
    import("@/lib/settings/search"),
    import("@/lib/agents/create-bot"),
    import("@/lib/hotkeys/use-hotkey"),
    import("@/lib/appearance"),
    import("@/lib/i18n"),
    import("@/components/layout/glass-shell"),
    import("@/components/ui/tooltip"),
  ]);
  CommandPalette = paletteMod.CommandPalette;
  openState = openMod;
  paletteSearch = searchMod;
  paletteActions = actionsMod;
  settingsSearch = settingsSearchMod;
  createBot = createBotMod;
  hotkeys = hotkeyMod;
  appearance = appearanceMod;
  i18n = i18nMod;
  GlassShell = glassShellMod.GlassShell;
  TooltipProvider = tooltipMod.TooltipProvider;
});

afterEach(() => {
  cleanup();
  openState?.closeCommandPalette();
  createBot?.closeCreateBot();
  hotkeys?.setShortcutsDialogOpen(false);
  appearance?.setAppearanceMode("system");
  i18n?.resetLocaleForTests("zh-CN");
  window.localStorage.clear();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("command palette search", () => {
  test("empty query lists actions and visible settings pages, filtered by viewer", () => {
    const actions = buildActions();
    const standard = paletteSearch.searchPalette("", {
      viewer: STANDARD_VIEWER,
      actions,
      locale: "zh-CN",
    });
    expect(standard.some((entry) => entry.actionId === "new-bot")).toBe(true);
    expect(
      standard.some(
        (entry) => entry.kind === "settings" && entry.hit?.id === "memory",
      ),
    ).toBe(true);
    expect(
      standard.some(
        (entry) => entry.kind === "settings" && entry.hit?.page.admin,
      ),
    ).toBe(false);

    const admin = paletteSearch.searchPalette("", {
      viewer: ADMIN_VIEWER,
      actions,
      locale: "zh-CN",
    });
    expect(
      admin.some(
        (entry) => entry.kind === "settings" && entry.hit?.id === "models",
      ),
    ).toBe(true);
    expect(
      admin.some(
        (entry) => entry.kind === "settings" && entry.hit?.page.admin,
      ),
    ).toBe(true);
  });

  test("finds settings items and actions together, with settings winning ties", () => {
    const actions = buildActions();
    const hits = paletteSearch.searchPalette("外观", {
      viewer: STANDARD_VIEWER,
      actions,
      locale: "zh-CN",
    });
    expect(hits.some((entry) => entry.hit?.id === "general.theme")).toBe(true);
    expect(hits.some((entry) => entry.actionId === "toggle-theme")).toBe(true);
    expect(hits[0]?.hit?.id).toBe("general.theme");
  });

  test("fuzzy subsequence matches settings keywords and actions", () => {
    const actions = buildActions();
    const hits = paletteSearch.searchPalette("thm", {
      viewer: STANDARD_VIEWER,
      actions,
      locale: "zh-CN",
    });
    expect(hits.some((entry) => entry.hit?.id === "general.theme")).toBe(true);
    expect(hits.some((entry) => entry.actionId === "toggle-theme")).toBe(true);

    const settingsHits = settingsSearch.searchSettings(
      "thm",
      STANDARD_VIEWER,
      12,
      "zh-CN",
    );
    expect(settingsHits.some((hit) => hit.id === "general.theme")).toBe(true);
  });

  test("follows the active locale for action titles and English settings", () => {
    const actions = buildActions("en");
    const hits = paletteSearch.searchPalette("new bot", {
      viewer: STANDARD_VIEWER,
      actions,
      locale: "en",
    });
    const newBot = hits.find((entry) => entry.actionId === "new-bot");
    expect(newBot?.title).toBe("New bot");

    const language = paletteSearch.searchPalette("language", {
      viewer: STANDARD_VIEWER,
      actions,
      locale: "en",
    });
    expect(language.find((entry) => entry.hit?.id === "general.language")?.title).toBe(
      "Language",
    );
  });
});

describe("CommandPalette UI", () => {
  test("opens as an accessible combobox/listbox and navigates to a settings item on Enter", async () => {
    const { router } = await renderPalette("/settings");
    const input = await openPalette();
    await waitFor(() => {
      expect(document.activeElement).toBe(input);
    });
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe("command-palette-results");
    expect(input.getAttribute("aria-activedescendant")).toBe(
      "command-palette-option-0",
    );

    const listbox = document.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();
    const options = document.querySelectorAll('[role="option"]');
    expect(options.length).toBeGreaterThan(0);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.change(input, { target: { value: "外观" } });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="command-palette-option-settings"]')
          ?.textContent,
      ).toContain("外观模式");
    });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings");
      expect(router.state.location.hash).toContain("find=general.theme");
    });
    expect(openState.isCommandPaletteOpen()).toBe(false);
  });

  test("supports ArrowUp/ArrowDown/Home/End and runs actions", async () => {
    const { router } = await renderPalette("/settings");
    const input = await openPalette();
    fireEvent.change(input, { target: { value: "快捷键" } });
    await waitFor(() => {
      expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(
        1,
      );
    });
    const options = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(
      "command-palette-option-1",
    );
    fireEvent.keyDown(input, { key: "End" });
    expect(
      options()[options().length - 1]?.getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.keyDown(input, { key: "Home" });
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(
      options()[options().length - 1]?.getAttribute("aria-selected"),
    ).toBe("true");

    // Action: new bot opens the create-bot dialog store.
    fireEvent.change(input, { target: { value: "新建机器人" } });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="command-palette-option-action"]')
          ?.textContent,
      ).toContain("新建机器人");
    });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="create-bot-open"]')?.textContent,
      ).toBe("1");
    });

    // Settings entry: navigation to schedules.
    const input2 = await openPalette();
    fireEvent.change(input2, { target: { value: "定时任务" } });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="command-palette-option-settings"]')
          ?.textContent,
      ).toContain("定时任务");
    });
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/schedules");
    });

    // Action: keyboard shortcuts opens the cheatsheet store.
    const input3 = await openPalette();
    fireEvent.change(input3, { target: { value: "键盘快捷键" } });
    await waitFor(() => {
      expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(
        1,
      );
    });
    const actionOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.dataset.testid === "command-palette-option-action");
    expect(actionOption).toBeDefined();
    fireEvent.mouseMove(actionOption as HTMLElement);
    fireEvent.click(actionOption as HTMLElement);
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="shortcuts-open"]')?.textContent,
      ).toBe("1");
    });
  });

  test("shows an empty state, closes on Escape, and follows the English locale", async () => {
    await renderPalette("/settings");
    const input = await openPalette();
    fireEvent.change(input, { target: { value: "zzzzzz" } });
    await waitFor(() => {
      const status = document.querySelector('[role="status"]');
      expect(status?.textContent).toContain("没有找到「zzzzzz」");
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(openState.isCommandPaletteOpen()).toBe(false);
    });

    act(() => {
      i18n.setLocale("en");
    });
    const englishInput = await openPalette();
    expect(englishInput.getAttribute("aria-label")).toBe(
      "Search settings and actions",
    );
    expect(englishInput.getAttribute("placeholder")).toContain("Search settings");
    fireEvent.change(englishInput, { target: { value: "new bot" } });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="command-palette-option-action"]')
          ?.textContent,
      ).toContain("New bot");
    });
  });

  test("toggles appearance mode from the palette", async () => {
    await renderPalette("/settings");
    const input = await openPalette();
    fireEvent.change(input, { target: { value: "切换浅色" } });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="command-palette-option-action"]')
          ?.textContent,
      ).toContain("切换浅色");
    });
    const before = appearance.getAppearanceConfig().mode;
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(appearance.getAppearanceConfig().mode).not.toBe(before);
    });
  });
});

describe("GlassShell Ctrl/Cmd+K dispatch", () => {
  async function renderShell(scope: "app" | "settings") {
    const qc = makeQueryClient();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const rootRoute = createRootRoute({
      component: () => (
        <GlassShell scope={scope} sidebar={<aside data-testid="test-sidebar" />}>
          <div data-testid="test-stage">内容</div>
        </GlassShell>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({
        initialEntries: [scope === "settings" ? "/settings" : "/"],
      }),
    });
    await router.load();
    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    return { view, restoreFetch: () => { globalThis.fetch = realFetch; } };
  }

  test("settings scope toggles the command palette; app scope keeps conversation search", async () => {
    const settingsShell = await renderShell("settings");
    fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    expect(openState.isCommandPaletteOpen()).toBe(true);
    fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    expect(openState.isCommandPaletteOpen()).toBe(false);
    settingsShell.restoreFetch();
    cleanup();

    const appShell = await renderShell("app");
    fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    expect(openState.isCommandPaletteOpen()).toBe(false);
    appShell.restoreFetch();
  });
});
