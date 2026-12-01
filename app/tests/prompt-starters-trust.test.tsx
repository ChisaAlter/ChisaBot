import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  openQuickSpotlight,
  QuickSpotlight,
  SPOTLIGHT_PROMPTS,
} from "@/components/chat/quick-spotlight";
import {
  PersonalSourcesSection,
  personalSourcesKeys,
} from "@/components/settings/personal-sources";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { resetBotsLocationMemory } from "@/lib/bots-location";
import {
  type ComposerInput,
  clearComposerInputs,
  receiveComposerInputs,
} from "@/lib/chat/quote-event";
import { pageKeys } from "@/lib/pages";
import {
  type DirectoryItem,
  type PluginsPage,
  pluginKeys,
} from "@/lib/plugins/queries";
import { INTRO_TRIES } from "@/routes/_authed/_app/channel/new";
import {
  Route as AdminPluginsDirectoryRoute,
  devicePrompt,
} from "@/routes/_authed/admin/plugins/directory";
import {
  Route as AdminPluginsRoute,
  LOCAL_MCP_STARTER,
} from "@/routes/_authed/admin/plugins/index";
import {
  PAGE_PRESETS,
  PAGE_STARTER,
  Route as PagesRoute,
} from "@/routes/_authed/settings/pages";
import {
  SKILL_IMPORT_DEMO_MARKDOWN,
  SKILL_IMPORT_DEMO_SLUG,
  SkillImportDialog,
} from "@/routes/_authed/settings/skills";
import type { PersonalSourcesStatusView } from "../../shared/personal-sources";
import { settleReactWork } from "./settle-react-work";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

/** 面向用户的起手句与示例常量严禁暴露内部工具名或参数语法（DESIGN.md §69.3 / §75.2）。 */
const INTERNAL_TOOL_RE =
  /\b(?:personal_morning_brief|personal_check_updates|connect_service|device_desktop_context|device_mcp_call|calendar_list_events|email_list_recent|memory_recall|memory_dream|notify_push|list_tools)\b|action\s*=/;

/** 源码级扫描：拦截全部内部工具名及带引号的参数语法（如 action='list'），不误伤 React JSX `action={...}`。 */
const INTERNAL_TOOL_SOURCE_RE =
  /\b(?:personal_morning_brief|personal_check_updates|connect_service|device_desktop_context|device_mcp_call|calendar_list_events|email_list_recent|memory_recall|memory_dream|notify_push|list_tools)\b|action\s*=\s*['"]/;

const TARGET_SOURCE_FILES = [
  "app/src/routes/_authed/_app/channel/new.tsx",
  "app/src/components/chat/quick-spotlight.tsx",
  "app/src/routes/_authed/settings/pages.tsx",
  "app/src/routes/_authed/settings/skills.tsx",
  "app/src/routes/_authed/admin/plugins/index.tsx",
  "app/src/components/settings/personal-sources.tsx",
  "app/src/routes/_authed/admin/plugins/directory.tsx",
] as const;

const FICTIONAL_TEMPLATE_RE = /京都赏枫|周五晚聚餐/;
const CHAT_TEST_PATH = "/channel/test-starters";

const originalFetch = globalThis.fetch;
const NativeResponse = globalThis.Response;
const clients: QueryClient[] = [];
const cleanups: (() => void)[] = [];

let originalClipboardDescriptor: PropertyDescriptor | undefined;

function setMockClipboard(readText: () => Promise<string>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText },
  });
}

function restoreClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
}

function captureComposerInputs() {
  window.history.replaceState({}, "", CHAT_TEST_PATH);
  const received: ComposerInput[] = [];
  const receiver = receiveComposerInputs({
    targetPath: CHAT_TEST_PATH,
    active: () => true,
    consume: (input) => received.push(input),
  });
  cleanups.push(receiver.dispose);
  return received;
}

function createTestQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  clients.push(client);
  return client;
}

async function mountWithRouter(
  component: () => React.ReactNode,
  queryClient: QueryClient,
) {
  const rootRoute = createRootRoute({ component });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
        <Toaster />
      </QueryClientProvider>,
    );
  });
  return view;
}

beforeAll(() => {
  GlobalRegistrator.register({ url: `http://localhost${CHAT_TEST_PATH}` });
  originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
});

afterEach(async () => {
  cleanup();
  for (const dispose of cleanups.splice(0)) dispose();
  for (const client of clients.splice(0)) client.clear();
  clearComposerInputs();
  resetBotsLocationMemory();
  resetToastsForTest();
  globalThis.fetch = originalFetch;
  restoreClipboard();
  await settleReactWork();
});

afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

test("1. 所有导出起手句/示例常量与 7 个源文件均不含裸内部工具名或参数语法", () => {
  const longEntry: DirectoryItem = {
    key: "long-stdio-tool",
    title: "超长命令本地服务",
    vendor: "社区",
    category: "devtools",
    summary: "验证长命令与仓库 URL 完整性",
    official: false,
    connect: {
      kind: "stdio",
      command:
        "npx -y @example-org/very-long-local-stdio-mcp-server-package --workspace /Users/example/projects/my-monorepo --profile readonly --format structured",
      env: ["EXAMPLE_SERVICE_API_KEY", "EXAMPLE_WORKSPACE_REGION"],
      repoUrl:
        "https://github.com/example-org/very-long-local-stdio-mcp-server-repository/tree/main/packages/mcp-server",
    },
    catalogueKey: null,
    pathway: ["配对电脑客户端后在对话中启动。"],
    note: null,
    docsUrl: "https://example.test/docs",
  };

  const exportedTexts: string[] = [
    ...INTRO_TRIES,
    ...Object.values(SPOTLIGHT_PROMPTS),
    PAGE_STARTER,
    ...PAGE_PRESETS.flatMap((preset) => [preset.label, preset.prompt]),
    SKILL_IMPORT_DEMO_MARKDOWN,
    LOCAL_MCP_STARTER,
    devicePrompt(longEntry),
  ];

  for (const text of exportedTexts) {
    expect(text).not.toMatch(INTERNAL_TOOL_RE);
  }

  for (const rel of TARGET_SOURCE_FILES) {
    const source = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    expect(source).not.toMatch(INTERNAL_TOOL_SOURCE_RE);
  }
});

test("2. 空聊开场词 INTRO_TRIES 严格遵守 DESIGN.md §63.2（4 条纯中文无副作用提问）", () => {
  expect(INTRO_TRIES).toHaveLength(4);
  expect([...INTRO_TRIES]).toEqual([
    "你能帮我做哪些事？",
    "帮我查一下今天的科技新闻要点",
    "怎么把我的电脑连上，让你帮我改文件？",
    "我想让你记住一些我的习惯，该怎么说？",
  ]);
  for (const sentence of INTRO_TRIES) {
    expect(sentence).toMatch(/[\u4e00-\u9fff]/);
    expect(sentence).not.toMatch(/[a-zA-Z_]/);
  }
});

test("3a. settings/pages 顶栏与 3 个空态起手句按钮均走可编辑 prefill 且不含虚构模板", async () => {
  const received = captureComposerInputs();
  globalThis.fetch = Object.assign(
    async () => NativeResponse.json({ ok: true }),
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(pageKeys.all, []);

  const PagesComponent = PagesRoute.options.component;
  expect(PagesComponent).toBeDefined();
  const view = await mountWithRouter(
    () => (PagesComponent ? <PagesComponent /> : null),
    queryClient,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  await waitFor(() =>
    expect(view.getByTestId("pages-go-chat-btn")).toBeTruthy(),
  );
  expect(view.container.textContent ?? "").not.toMatch(FICTIONAL_TEMPLATE_RE);

  await user.click(view.getByTestId("pages-go-chat-btn"));
  await user.click(view.getByTestId("page-preset-trip"));
  await user.click(view.getByTestId("page-preset-board"));
  await user.click(view.getByTestId("page-preset-invite"));

  expect(received).toEqual([
    { kind: "prefill", text: PAGE_STARTER },
    { kind: "prefill", text: PAGE_PRESETS[0].prompt },
    { kind: "prefill", text: PAGE_PRESETS[1].prompt },
    { kind: "prefill", text: PAGE_PRESETS[2].prompt },
  ]);
  for (const item of received) {
    expect(item.kind).toBe("prefill");
    if (item.kind === "prefill") {
      expect(item.text).not.toMatch(FICTIONAL_TEMPLATE_RE);
    }
  }
});

test("3b. QuickSpotlight 快捷起手句、晨报追问与空 query 走 prefill，非空 query 与剪贴板正文保留 quote", async () => {
  const received = captureComposerInputs();
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).startsWith("/api/personal-sources/morning-brief")) {
        return NativeResponse.json({ markdown: "## 今日晨报\n- 会议 10:00" });
      }
      return NativeResponse.json({});
    },
    { preconnect: originalFetch.preconnect },
  );

  const queryClient = createTestQueryClient();
  const view = await mountWithRouter(() => <QuickSpotlight />, queryClient);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  const openSpotlight = async () => {
    await act(async () => {
      openQuickSpotlight();
    });
    await waitFor(() =>
      expect(view.getByTestId("quick-spotlight")).toBeTruthy(),
    );
  };

  setMockClipboard(async () => "   ");

  const prefillButtons: Array<[string, string]> = [
    ["spotlight-action-updates", SPOTLIGHT_PROMPTS.updates],
    ["spotlight-action-clipboard", SPOTLIGHT_PROMPTS.clipboardFallback],
    ["spotlight-action-calendar", SPOTLIGHT_PROMPTS.calendar],
    ["spotlight-action-email", SPOTLIGHT_PROMPTS.email],
    ["spotlight-action-connectors", SPOTLIGHT_PROMPTS.connectors],
    ["spotlight-action-quote", SPOTLIGHT_PROMPTS.quoteEmpty],
  ];

  for (const [testId, expectedText] of prefillButtons) {
    await openSpotlight();
    await user.click(view.getByTestId(testId));
    expect(received.at(-1)).toEqual({ kind: "prefill", text: expectedText });
  }

  // 晨报预览「带入聊天继续追问」走可编辑 prefill，不锁进不可编辑引用块
  await openSpotlight();
  await user.click(view.getByTestId("spotlight-action-brief"));
  await waitFor(() =>
    expect(view.getByTestId("spotlight-brief-quote-btn")).toBeTruthy(),
  );
  await user.click(view.getByTestId("spotlight-brief-quote-btn"));
  expect(received.at(-1)).toEqual({
    kind: "prefill",
    text: SPOTLIGHT_PROMPTS.briefFollowup,
  });

  // 非空 query 仍作为真实引用挂入「快捷追问」（跨越 20ms 自动聚焦定时器窗口时也不得全选吞字）
  await openSpotlight();
  const spotlightInput = view.getByTestId(
    "quick-spotlight-input",
  ) as HTMLInputElement;
  await user.type(spotlightInput, "这");
  await new Promise((resolve) => setTimeout(resolve, 35));
  await user.type(spotlightInput, "段报错怎么定位");
  await user.click(view.getByTestId("spotlight-action-quote"));
  expect(received.at(-1)).toEqual({
    kind: "quote",
    quote: { text: "这段报错怎么定位", source: "快捷追问" },
  });

  // 非空剪贴板内容仍保留真实外部引文「剪贴板上下文」
  setMockClipboard(async () => "TypeError: cannot read properties of null");
  await openSpotlight();
  await user.click(view.getByTestId("spotlight-action-clipboard"));
  await waitFor(() =>
    expect(received.at(-1)).toEqual({
      kind: "quote",
      quote: {
        text: "TypeError: cannot read properties of null",
        source: "剪贴板上下文",
      },
    }),
  );
});

test("4a. SkillImportDialog 填入示例时不覆写已有自定义 slug，仅在 slug 为空时填默认值且正文无工具名", async () => {
  const queryClient = createTestQueryClient();
  const view = await mountWithRouter(
    () => (
      <SkillImportDialog
        onImported={async () => {}}
        onOpenChange={() => {}}
        open
      />
    ),
    queryClient,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  const slugInput = (await waitFor(() =>
    view.getByTestId("skill-import-slug-input"),
  )) as HTMLInputElement;
  const markdownInput = view.getByTestId(
    "skill-import-markdown-input",
  ) as HTMLTextAreaElement;

  // 已有自定义 slug 时不被覆盖
  await user.type(slugInput, "my-keep-slug");
  await user.click(view.getByTestId("skill-import-fill-demo-btn"));
  expect(slugInput.value).toBe("my-keep-slug");
  expect(markdownInput.value).toBe(SKILL_IMPORT_DEMO_MARKDOWN);
  expect(markdownInput.value).not.toMatch(INTERNAL_TOOL_RE);

  // 手动删空 slug 后再点示例才自动填入默认 slug
  await user.click(slugInput);
  await user.keyboard("{Backspace>12/}");
  expect(slugInput.value).toBe("");
  await user.click(view.getByTestId("skill-import-fill-demo-btn"));
  expect(slugInput.value).toBe(SKILL_IMPORT_DEMO_SLUG);

  // 初始 slug 为空时点示例直接填入默认 slug
  cleanup();
  const freshView = await mountWithRouter(
    () => (
      <SkillImportDialog
        onImported={async () => {}}
        onOpenChange={() => {}}
        open
      />
    ),
    createTestQueryClient(),
  );
  const freshUser = userEvent.setup({
    document: freshView.baseElement.ownerDocument,
  });
  const freshSlugInput = (await waitFor(() =>
    freshView.getByTestId("skill-import-slug-input"),
  )) as HTMLInputElement;
  expect(freshSlugInput.value).toBe("");
  await freshUser.click(freshView.getByTestId("skill-import-fill-demo-btn"));
  expect(freshSlugInput.value).toBe(SKILL_IMPORT_DEMO_SLUG);
});

test("4b. admin/plugins、admin/plugins/directory（超 200 字 URL 不截断）与 personal-sources 均走可编辑 prefill", async () => {
  const received = captureComposerInputs();
  const longRepoUrl =
    "https://github.com/example-org/ultra-long-china-stdio-mcp-bridge-repository-name/tree/main/packages/desktop-mcp-bridge-server#readme";
  const longCommand =
    "npx -y @example-org/ultra-long-china-stdio-mcp-bridge-server --workspace /Users/example/Documents/projects/chisabot-workspace --mode readonly --encoding utf8";
  const longEntry: DirectoryItem = {
    key: "china-long-stdio",
    title: "本地文档检索服务",
    vendor: "社区",
    category: "devtools",
    summary: "用于测试长启动命令与仓库地址不截断",
    official: false,
    connect: {
      kind: "stdio",
      command: longCommand,
      env: ["DOCS_INDEX_ROOT", "DOCS_SEARCH_TOKEN"],
      repoUrl: longRepoUrl,
    },
    catalogueKey: null,
    pathway: ["配对电脑后可直接让机器人拉起。"],
    note: null,
    docsUrl: longRepoUrl,
  };

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.startsWith("/api/personal-sources/morning-brief")) {
        return NativeResponse.json({ markdown: "## 每日晨报预览" });
      }
      if (url.startsWith("/api/plugins/app-packages")) {
        return NativeResponse.json({ packages: [] });
      }
      if (url.startsWith("/api/plugins/mcp-enhancement")) {
        return NativeResponse.json({
          mode: "auto",
          availableModes: ["auto", "streamable-http", "sse"],
        });
      }
      return NativeResponse.json({});
    },
    { preconnect: originalFetch.preconnect },
  );

  // 1) admin/plugins/index.tsx: try-local-stdio-mcp-btn -> prefill
  const pluginsClient = createTestQueryClient();
  const emptyPluginsPage: PluginsPage = {
    catalogue: [],
    servers: [],
    skills: [],
    botsMayCallBack: true,
    redirectUri: null,
    composioConfigured: false,
  };
  pluginsClient.setQueryData(pluginKeys.page(), emptyPluginsPage);
  pluginsClient.setQueryData(pluginKeys.connections(), {
    connections: [],
    redirectUri: null,
  });
  const AdminPluginsComponent = AdminPluginsRoute.options.component;
  expect(AdminPluginsComponent).toBeDefined();
  const pluginsView = await mountWithRouter(
    () => (AdminPluginsComponent ? <AdminPluginsComponent /> : null),
    pluginsClient,
  );
  const pluginsUser = userEvent.setup({
    document: pluginsView.baseElement.ownerDocument,
  });
  await waitFor(() =>
    expect(pluginsView.getByTestId("try-local-stdio-mcp-btn")).toBeTruthy(),
  );
  await pluginsUser.click(pluginsView.getByTestId("try-local-stdio-mcp-btn"));
  expect(received.at(-1)).toEqual({
    kind: "prefill",
    text: LOCAL_MCP_STARTER,
  });
  cleanup();

  // 2) admin/plugins/directory.tsx: 超 200 字长命令 + repoUrl 走 prefill 且完整保留不被截断
  const directoryClient = createTestQueryClient();
  directoryClient.setQueryData(pluginKeys.directory(), {
    entries: [longEntry],
  });
  const DirectoryComponent = AdminPluginsDirectoryRoute.options.component;
  expect(DirectoryComponent).toBeDefined();
  const directoryView = await mountWithRouter(
    () => (DirectoryComponent ? <DirectoryComponent /> : null),
    directoryClient,
  );
  const directoryUser = userEvent.setup({
    document: directoryView.baseElement.ownerDocument,
  });
  await waitFor(() => expect(directoryView.getByText("接入方式")).toBeTruthy());
  await directoryUser.click(directoryView.getByText("接入方式"));
  await waitFor(() =>
    expect(directoryView.getByTestId("directory-connect-dialog")).toBeTruthy(),
  );
  await directoryUser.click(directoryView.getByText("去对话调用"));

  const expectedDirectoryPrompt = devicePrompt(longEntry);
  expect(expectedDirectoryPrompt.length).toBeGreaterThan(200);
  expect(expectedDirectoryPrompt).toContain(longCommand);
  expect(expectedDirectoryPrompt).toContain(longRepoUrl);
  expect(received.at(-1)).toEqual({
    kind: "prefill",
    text: expectedDirectoryPrompt,
  });
  cleanup();

  // 3) personal-sources.tsx: brief-dialog-send-chat-btn -> prefill
  const sourcesClient = createTestQueryClient();
  const status: PersonalSourcesStatusView = {
    calendar: null,
    email: null,
    weatherCity: "上海",
  };
  sourcesClient.setQueryData(personalSourcesKeys.all, status);
  const sourcesView = await mountWithRouter(
    () => <PersonalSourcesSection />,
    sourcesClient,
  );
  const sourcesUser = userEvent.setup({
    document: sourcesView.baseElement.ownerDocument,
  });
  await waitFor(() =>
    expect(sourcesView.getByTestId("generate-morning-brief-btn")).toBeTruthy(),
  );
  await sourcesUser.click(
    sourcesView.getByTestId("generate-morning-brief-btn"),
  );
  await waitFor(() =>
    expect(sourcesView.getByTestId("brief-dialog-send-chat-btn")).toBeTruthy(),
  );
  await sourcesUser.click(
    sourcesView.getByTestId("brief-dialog-send-chat-btn"),
  );
  expect(received.at(-1)).toEqual({
    kind: "prefill",
    text: "请根据刚才的晨报与动态巡检结果，帮我梳理今天最优先的 3 项行动计划",
  });
});
