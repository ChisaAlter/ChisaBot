import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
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
import type { ComponentType } from "react";
import { createElement as h } from "react";
import { ExportShareDialog } from "../src/components/channels/export-share-dialog";
import { ModelProviderPresetPicker } from "../src/components/settings/model-provider-presets";
import { SettingsSidebar } from "../src/components/settings/settings-sidebar";
import { SidebarProvider } from "../src/components/ui/sidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { agentKeys } from "../src/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "../src/lib/auth/keys";
import { deploymentKeys } from "../src/lib/deployment/queries";
import { resetLocaleForTests, setLocale, t } from "../src/lib/i18n";
import { en } from "../src/lib/i18n/messages/en";
import { zhCN } from "../src/lib/i18n/messages/zh-CN";
import type { ModelSettingsCurrent } from "../src/lib/model-settings/form";
import { MODEL_PROVIDER_PRESETS } from "../src/lib/model-settings/presets";
import { modelSettingsKeys } from "../src/lib/model-settings/queries";
import {
  navGroups,
  SETTINGS_PAGES,
  type SettingsViewer,
  visiblePages,
} from "../src/lib/settings/registry";
import { searchSettings } from "../src/lib/settings/search";
import { Route as ShareRoute } from "../src/routes/_authed/settings/share";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

let OnboardingPage: ComponentType;
let ThemeProvider: typeof import("../src/components/theme-provider").ThemeProvider;
let previousSkipAnimations: boolean | undefined;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function makeQueryClient(): QueryClient {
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
  activeClients.push(client);
  return client;
}

function makeUser(
  overrides: Partial<AuthenticatedUser> = {},
): AuthenticatedUser {
  return {
    id: "u-1",
    email: "admin@example.com",
    name: "管理员",
    image: null,
    role: "admin",
    profileNeedsSetup: false,
    onboarding: { step: 0, completedAt: null },
    ...overrides,
  };
}

beforeAll(async () => {
  previousSkipAnimations = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  const [onboardingMod, themeMod] = await Promise.all([
    import("../src/routes/_authed/onboarding"),
    import("../src/components/theme-provider"),
  ]);
  OnboardingPage = onboardingMod.Route.options.component as ComponentType;
  ThemeProvider = themeMod.ThemeProvider;
});

beforeEach(() => {
  resetLocaleForTests("zh-CN");
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
  resetLocaleForTests("zh-CN");
});

afterAll(async () => {
  await act(async () => {});
  MotionGlobalConfig.skipAnimations = previousSkipAnimations;
});

describe("settings title consistency", () => {
  test("registry titles, i18n titles, and page h1 agree for the five aligned pages", () => {
    const expected: Array<{ id: string; title: string; file: string }> = [
      {
        id: "permissions",
        title: "权限与审批",
        file: "app/src/routes/_authed/settings/approvals.tsx",
      },
      {
        id: "import-history",
        title: "导入聊天记录",
        file: "app/src/routes/_authed/settings/import-history.tsx",
      },
      {
        id: "agent-providers",
        title: "智能体提供方",
        file: "app/src/components/agent-providers/agent-providers-page.tsx",
      },
      {
        id: "share",
        title: "分享给朋友",
        file: "app/src/routes/_authed/settings/share.tsx",
      },
      {
        id: "quota",
        title: "配额与用量",
        file: "app/src/routes/_authed/settings/quota.tsx",
      },
    ];
    for (const entry of expected) {
      const page = SETTINGS_PAGES.find(
        (candidate) => candidate.id === entry.id,
      );
      expect(page?.title).toBe(entry.title);
      expect(
        String(zhCN[`settings.page.${entry.id}.title` as keyof typeof zhCN]),
      ).toBe(entry.title);
      expect(read(entry.file)).toContain(`title="${entry.title}"`);
    }
  });
});

describe("terminology and copy", () => {
  test("user-visible copy uses 机器人 and avoids BOT/代理/稍后 process wording", () => {
    expect(t("onboarding.configureLater")).toBe("暂不配置，继续");
    expect(t("onboarding.configureLater")).not.toContain("稍后");
    expect(t("channelChat.agentBusy")).toContain("机器人");
    expect(t("channelChat.agentBusy")).not.toContain("代理");
    expect(t("chat.composer.placeholder.full")).toContain("机器人");
    expect(t("chat.composer.placeholder.full")).not.toContain("BOT");
    expect(en["onboarding.configureLater"]).toBe("Skip for now");
    expect(en["channelChat.agentBusy"]).toContain("bot");

    const sources = [
      "app/src/lib/model-selection/queries.ts",
      "app/src/components/approvals/pending-question.tsx",
      "app/src/lib/plugins/mutations.ts",
      "app/src/routes/_authed/admin/components/index.tsx",
      "app/src/components/agents/agent-dialog.tsx",
    ].map(read);
    const joined = sources.join("\n");
    for (const old of [
      "无法加载此 BOT 的模型设置。",
      "代理仍在处理另一个请求",
      "该代理无法更改。",
      "您的代理可以使用的组件",
      "在你的代理列表顶部",
      "稍后在设置中配置",
    ]) {
      expect(joined).not.toContain(old);
    }
    expect(read("server/src/agents/model-selection.ts")).not.toContain("BOT");
    const coreEngineSource = read("server/src/agents/core-engine-service.ts");
    expect(coreEngineSource).not.toContain("此 BOT");
    expect(coreEngineSource).not.toContain(" BOT ");
  });

  test("schedules copy follows the detected local timezone", () => {
    const source = read("app/src/routes/_authed/settings/schedules.tsx");
    expect(source).toContain("detectLocalTimeZone()");
    expect(source).toContain("默认使用你当前的时区");
    expect(source).not.toContain("默认使用北京时间");
  });

  test("model presets explain server-local endpoints and Docker Compose scope", () => {
    const ollama = MODEL_PROVIDER_PRESETS.find(
      (preset) => preset.id === "ollama",
    );
    const lmstudio = MODEL_PROVIDER_PRESETS.find(
      (preset) => preset.id === "lmstudio",
    );
    const magpie = MODEL_PROVIDER_PRESETS.find(
      (preset) => preset.id === "magpie",
    );
    expect(ollama?.label).toContain("服务器本机 Ollama");
    expect(ollama?.description).toContain("服务器解析");
    expect(lmstudio?.label).toContain("服务器本机 LM Studio");
    expect(magpie?.label).toContain("Docker Compose");
    expect(magpie?.description).toContain("Docker Compose");

    const view = render(
      h(ModelProviderPresetPicker, {
        activePresetId: "ollama",
        onSelect: () => undefined,
        testIdPrefix: "copy-preset",
      }),
    );
    expect(view.getByTestId("copy-preset-description").textContent).toContain(
      "不是你的浏览器电脑",
    );
  });

  test("sign-in no-provider copy points self-hosted users to /login", () => {
    expect(t("sign.noProvidersBody")).toContain("/login");
    expect(t("sign.noProvidersBody")).toContain("自托管网关");
    expect(t("sign.noProvidersBody", undefined, "en")).toContain("/login");
    expect(t("sign.noProvidersBody", undefined, "en")).toContain(
      "self-hosted gateway",
    );
  });

  test("static index title is ChisaBot without the old 中文版 suffix", () => {
    const html = read("app/index.html");
    expect(html).toContain("<title>ChisaBot</title>");
    expect(html).not.toContain("中文版");
  });
});

describe("share page plain language", () => {
  test("renders plain-language paths and collapses deployment details", async () => {
    const client = makeQueryClient();
    client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), makeUser());
    client.setQueryData(deploymentKeys.capabilities(), { accountsUi: true });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ agents: [], skills: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const ShareComponent = ShareRoute.options.component;
    if (!ShareComponent) throw new Error("ShareRoute missing component");
    const rootRoute = createRootRoute({ component: () => h(Outlet) });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: ShareComponent,
    });
    const accountsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/accounts",
      component: () => h("div", null, "accounts"),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, accountsRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      h(QueryClientProvider, { client }, h(RouterProvider, { router })),
    );
    await waitFor(() => {
      expect(view.getByText("路径二 · 让朋友自己部署一份")).toBeTruthy();
    });
    expect(view.getByText("分享给朋友")).toBeTruthy();
    expect(view.getByText("路径三 · 分享机器人配置与技能包")).toBeTruthy();
    const details = view.getByTestId("share-deploy-details");
    expect(details.tagName).toBe("DETAILS");
    expect(details.textContent).toContain("deploy/public");
    expect(view.getByTestId("sharing-technical-details").tagName).toBe(
      "DETAILS",
    );
  });
});

describe("settings information architecture", () => {
  test("groups nav entries under the seven top-level categories and merges low-frequency pages", () => {
    const viewer: SettingsViewer = {
      admin: false,
      extras: [],
      accountsUi: true,
    };
    const groupIds = navGroups(viewer).map(({ group }) => group.id);
    expect(groupIds).toEqual([
      "general",
      "me",
      "bots",
      "connections",
      "models",
      "team",
    ]);
    const adminGroupIds = navGroups({
      ...viewer,
      admin: true,
    }).map(({ group }) => group.id);
    expect(adminGroupIds).toContain("system");
    const navIds = navGroups(viewer).flatMap(({ pages }) =>
      pages.map((page) => page.id),
    );
    expect(navIds).not.toContain("composer");
    expect(navIds).not.toContain("import-history");
    const visibleIds = visiblePages(viewer).map((page) => page.id);
    expect(visibleIds).toContain("composer");
    expect(visibleIds).toContain("import-history");
    expect(
      searchSettings("输入助手", viewer).some((hit) => hit.id === "composer"),
    ).toBe(true);
    expect(
      searchSettings("导入聊天记录", viewer).some(
        (hit) => hit.id === "import-history",
      ),
    ).toBe(true);
    expect(read("app/src/routes/_authed/settings/index.tsx")).toContain(
      'linkProps={{ to: "/settings/composer" }}',
    );
    expect(read("app/src/routes/_authed/settings/account.tsx")).toContain(
      'linkProps={{ to: "/settings/import-history" }}',
    );
  });

  test("settings sidebar shows 常用 and 高级 groups", async () => {
    const client = makeQueryClient();
    client.setQueryData(authKeys.currentUser(), makeUser({ role: "user" }));
    client.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
      accountsUi: true,
    });
    const rootRoute = createRootRoute({
      component: () =>
        h(QueryClientProvider, { client }, h(TooltipProvider, null, h(Outlet))),
    });
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/$section",
      component: () => h(SidebarProvider, null, h(SettingsSidebar)),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([settingsRoute]),
      history: createMemoryHistory({ initialEntries: ["/settings/general"] }),
    });
    const view = render(h(RouterProvider, { router }));
    expect(
      await view.findByRole("navigation", { name: "设置分区" }),
    ).toBeTruthy();
    for (const label of [
      "账号与组织",
      "助手与自动化",
      "连接与集成",
      "模型与用量",
      "帮助与关于",
    ]) {
      expect(view.getAllByText(label).length).toBeGreaterThan(0);
    }
  });
});

describe("onboarding public bots and narrow action bar", () => {
  test("shows all public bots with a view-all link and a fixed narrow action bar", async () => {
    const client = makeQueryClient();
    client.setQueryData(authKeys.currentUser(), makeUser({ role: "admin" }));
    client.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "desktop-local",
      generativeUi: true,
      extras: [],
    });
    const modelSettings: ModelSettingsCurrent = {
      provider: "openai",
      model: "",
      baseUrl: "",
      useApiKey: false,
      hasApiKey: false,
      source: "environment",
    };
    client.setQueryData(modelSettingsKeys.current, modelSettings);
    const publicBots = ["Alpha", "Beta", "Gamma"].map((name, index) => ({
      id: `public-${index}`,
      name,
      title: `${name} title`,
      roleDescription: "",
      avatarSeed: name,
      visibility: "public" as const,
      endpoint: null,
      builtIn: true,
      hasAuth: false,
      hasCallbackToken: false,
      hidden: false,
      pinned: false,
      systemOwned: false,
      canManage: false,
      mine: false,
    }));
    client.setQueryData(agentKeys.list(false), publicBots);

    const rootRoute = createRootRoute({
      component: () =>
        h(ThemeProvider, null, h(QueryClientProvider, { client }, h(Outlet))),
    });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => h("div", null, "home"),
    });
    const botsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots",
      component: () => h("div", null, "bots"),
    });
    const onboardingRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/onboarding",
      component: () => h(OnboardingPage),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, botsRoute, onboardingRoute]),
      history: createMemoryHistory({ initialEntries: ["/onboarding"] }),
    });
    const view = render(h(RouterProvider, { router }));

    fireEvent.click(await view.findByRole("button", { name: "继续" }));
    const actions = await view.findByTestId("onboarding-model-actions");
    expect(actions.className).toContain("fixed");
    expect(actions.className).toContain("sm:static");
    expect(actions.textContent).toContain("暂不配置，继续");
    expect(actions.textContent).toContain("保存并继续");
    expect(actions.textContent).toContain("返回");

    fireEvent.click(view.getByRole("button", { name: "暂不配置，继续" }));
    await waitFor(() => {
      expect(view.getByTestId("onboarding-public-bots")).toBeTruthy();
    });
    for (const name of ["Alpha", "Beta", "Gamma"]) {
      expect(view.getByText(name)).toBeTruthy();
    }
    const viewAll = view.getByTestId("onboarding-view-all-public-bots");
    expect(viewAll.textContent).toBe("查看全部 3 个");
    expect(viewAll.getAttribute("href")).toBe("/bots");
  });
});

describe("low-frequency chat surfaces i18n", () => {
  test("browser, export, local agent, side chat, crew and bot-profile keys translate to English", () => {
    expect(t("browser.tool.computer_navigate", undefined, "en")).toBe(
      "Opened page",
    );
    expect(t("browser.step.clickPending", { name: "Save" }, "en")).toBe(
      "Clicking “Save”",
    );
    expect(t("exportShare.title", undefined, "en")).toBe("Export & share");
    expect(t("localAgent.status.running", undefined, "en")).toBe("Running");
    expect(t("sideChat.title", undefined, "en")).toBe("Side chat");
    expect(t("crew.navAria", undefined, "en")).toBe("Top activity island");
    expect(t("botProfile.library.title", undefined, "en")).toBe(
      "Reference library",
    );
  });

  test("ExportShareDialog renders English copy when locale is en", async () => {
    setLocale("en");
    const client = makeQueryClient();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/channels/ch-1/shares")) {
        return new Response(
          JSON.stringify({
            title: "Release checklist",
            botName: "Chisa",
            messageCount: 3,
            secretFindings: [],
            shares: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(ExportShareDialog, {
          channelId: "ch-1",
          channelTitle: "Release checklist",
          open: true,
          onOpenChange: () => {},
        }),
      ),
    );
    expect(await view.findByText("Export & share")).toBeTruthy();
    expect(view.getByText("Export file")).toBeTruthy();
    expect(view.getByText("Read-only link")).toBeTruthy();
    expect(
      view.getByText("Current chat · Release checklist (3 messages)"),
    ).toBeTruthy();
  });
});
