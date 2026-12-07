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
import type { Message, RunAgentInput } from "@ag-ui/core";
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
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  BotCorePill,
  beginBotCoreAdmission,
  stashSeedBotCoreAdmission,
  useBotCoreSaving,
  waitForBotCoreSave,
} from "@/components/agents/bot-core-pill";
import {
  BotCoreSelector,
  getTrackedBotCoreEntryCountForTest,
  trackBotCoreSave,
} from "@/components/agents/bot-core-selector";
import { BotSubagentsSection } from "@/components/agents/bot-subagents-section";
import { ChannelChat } from "@/components/channels/channel-chat";
import { requestComposerExpand } from "@/components/channels/composer/composer";
import { stashFirstMessage } from "@/components/channels/transcript-messages";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import {
  AGENT_CORE_SYNC_CHANNEL,
  agentCoreKeys,
  type BotCoreEngineStateView,
  BUILTIN_CLASSIC_TARGET_ID,
  BUILTIN_DSH_TARGET_ID,
  type CoreEngineTarget,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import type { AgentChannel } from "@/lib/channels/queries";
import { ConversationSessionProvider } from "@/lib/chat/session-client";
import { resetStoredSyncs } from "@/lib/conversations/thread-messages";
import {
  type AgentInstanceView,
  type BotAgentGrantState,
  type BotSubagentCatalogItem,
  SERVER_ENVIRONMENT_ID,
} from "@/lib/local-agents";
import { settleReactWork } from "./settle-react-work";

/**
 * Slice F5：Bot 核心引擎切换选择器、Fail-Closed 告警、子代理统一目录与聊天快切胶囊端到端交互测试。
 * 全程驱动真实组件、TanStack Query、Base UI Select/Popover 与 TanStack Router，零 mock.module()。
 */

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "https://chisabot.test/" });
  }
});

const originalFetch = globalThis.fetch;
const NativeResponse = globalThis.Response;
const activeClients: QueryClient[] = [];

const BOT_ID = "bot-core-1";
const BOT_PROFILE: AgentProfile = {
  id: BOT_ID,
  name: "小千助手",
  title: "全栈开发搭档",
  roleDescription: "协助排障与编码。",
  avatarSeed: BOT_ID,
  visibility: "private",
  endpoint: null,
  builtIn: true,
  hasAuth: false,
  hasCallbackToken: false,
  hidden: false,
  pinned: false,
  systemOwned: false,
  canManage: true,
  mine: true,
};

function makeOptions(overrides?: {
  codexWorkspaceMissing?: boolean;
  codexOffline?: boolean;
  antigravityReady?: boolean;
}): UnifiedEngineCatalogItem[] {
  const codexReadiness = overrides?.codexWorkspaceMissing
    ? {
        status: "degraded" as const,
        ready: false,
        code: "core_workspace_required" as const,
        message: "运行环境「办公台式机」尚未授权可用工作区文件夹。",
        action: "configure_workspace" as const,
      }
    : overrides?.codexOffline
      ? {
          status: "offline" as const,
          ready: false,
          code: "core_offline" as const,
          message: "运行环境「办公台式机」当前离线或不可用。",
          action: "open_provider_settings" as const,
        }
      : {
          status: "ready" as const,
          ready: true,
          message: "已认证 · API Key",
        };

  return [
    {
      target: "dsh",
      canonicalId: "native:dsh",
      kind: "native",
      driver: "dsh",
      name: "DSH 执行内核",
      description: "持久化会话执行内核",
      version: "0.2.2",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_dsh",
      isDefaultCore: true,
      boundBotCount: 3,
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      readiness: {
        status: "ready",
        ready: true,
        message: "DSH 执行内核运行中（v0.2.2）",
      },
    },
    {
      target: "builtin",
      canonicalId: "native:builtin",
      kind: "native",
      driver: "classic",
      name: "ChisaBot 内置",
      description: "轻量经典循环",
      version: null,
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: false,
      exposeAsTool: false,
      toolName: null,
      isDefaultCore: false,
      boundBotCount: 1,
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      readiness: {
        status: "ready",
        ready: true,
        message: "ChisaBot 内置循环始终就绪",
      },
    },
    {
      target: "instance:inst-codex",
      canonicalId: "instance:inst-codex",
      kind: "instance",
      driver: "codex",
      name: "Codex",
      description: "OpenAI Codex CLI",
      instanceId: "inst-codex",
      slug: "codex",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: !overrides?.codexOffline,
      version: "0.98.0",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex",
      isDefaultCore: false,
      boundBotCount: 1,
      modelMode: "provider_managed",
      providerModelLabel: "gpt-5.2-codex",
      readiness: codexReadiness,
    },
    {
      target: "instance:inst-claude",
      canonicalId: "instance:inst-claude",
      kind: "instance",
      driver: "claude",
      name: "Claude Code",
      description: "Anthropic Claude Code CLI",
      instanceId: "inst-claude",
      slug: "claude",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      version: "2.1.0",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_claude",
      isDefaultCore: false,
      boundBotCount: 0,
      modelMode: "provider_managed",
      providerModelLabel: "claude-sonnet-4",
      readiness: {
        status: "ready",
        ready: true,
        message: "已认证",
      },
    },
    {
      target: "instance:inst-antigravity",
      canonicalId: "instance:inst-antigravity",
      kind: "instance",
      driver: "antigravity",
      name: "Antigravity",
      description: "Google Antigravity ACP",
      instanceId: "inst-antigravity",
      slug: "antigravity",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      version: "1.5.19",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_antigravity",
      isDefaultCore: false,
      boundBotCount: 0,
      modelMode: "provider_managed",
      providerModelLabel: null,
      readiness: overrides?.antigravityReady
        ? { status: "ready", ready: true, message: "已认证 · ACP 就绪" }
        : {
            status: "auth_required",
            ready: false,
            code: "core_auth_required",
            message: "未认证 · 需登录 Google 账号",
            action: "login_antigravity",
          },
    },
  ];
}

function buildCoreState(
  configuredTarget: CoreEngineTarget,
  options: UnifiedEngineCatalogItem[],
  available = true,
): BotCoreEngineStateView {
  const effectiveTarget =
    configuredTarget === "default" ? "dsh" : configuredTarget;
  const active =
    options.find((item) => item.target === effectiveTarget) ?? options[0]!;
  return {
    agentId: BOT_ID,
    available,
    canManageBot: available,
    canSetPersonalOverride: available,
    configuredTarget,
    resolvedSource:
      configuredTarget === "default" ? "deployment_default" : "user_bot_override",
    effectiveTarget: active.target,
    effectiveName: active.name,
    effectiveDriver: active.driver,
    modelMode: active.modelMode,
    providerModelLabel: active.providerModelLabel ?? null,
    workspaceRoot: null,
    profileOverride: null,
    readiness: active.readiness,
    options,
  };
}

function makeSubagentTargets(
  currentCoreCanonical: string = "native:dsh",
): BotSubagentCatalogItem[] {
  return [
    {
      id: BUILTIN_DSH_TARGET_ID,
      slug: "dsh",
      kind: "native",
      driver: "dsh",
      name: "DSH 执行内核",
      description: "内置 DSH 深度研究子代理",
      environmentId: "builtin",
      environmentName: "ChisaBot 内核",
      environmentOnline: true,
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_dsh",
      version: "0.2.2",
      isCurrentBotCore: currentCoreCanonical === "native:dsh",
    },
    {
      // 模拟异常输入中的经典循环占位，前端必须严格过滤掉，不渲染伪 agent_builtin 行。
      id: BUILTIN_CLASSIC_TARGET_ID,
      slug: "builtin",
      kind: "native",
      driver: "builtin",
      name: "ChisaBot 内置",
      description: "不应出现在子代理列表",
      environmentId: "builtin",
      environmentName: "ChisaBot 内核",
      environmentOnline: true,
      enabled: true,
      exposeAsTool: false,
      toolName: "agent_builtin",
      version: null,
      isCurrentBotCore: false,
    },
    {
      id: "inst-codex",
      slug: "codex",
      kind: "instance",
      driver: "codex",
      name: "Codex",
      description: "OpenAI Codex CLI",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_codex",
      version: "0.98.0",
      isCurrentBotCore: currentCoreCanonical === "instance:inst-codex",
      probe: {
        status: "available",
        version: "0.98.0",
        resolvedPath: "/usr/local/bin/codex",
        authenticated: true,
        authLabel: "API Key",
        message: "就绪",
        checkedAt: "2026-12-06T00:00:00.000Z",
      },
    },
    {
      id: "inst-claude",
      slug: "claude",
      kind: "instance",
      driver: "claude",
      name: "Claude Code",
      description: "Anthropic Claude Code",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_claude",
      version: "2.1.0",
      isCurrentBotCore: currentCoreCanonical === "instance:inst-claude",
      probe: {
        status: "available",
        version: "2.1.0",
        resolvedPath: "/usr/local/bin/claude",
        authenticated: true,
        authLabel: "Claude Pro",
        message: "就绪",
        checkedAt: "2026-12-06T00:00:00.000Z",
      },
    },
    {
      id: "inst-antigravity",
      slug: "antigravity",
      kind: "instance",
      driver: "antigravity",
      name: "Antigravity",
      description: "Google Antigravity",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_antigravity",
      version: "1.5.19",
      isCurrentBotCore: false,
      probe: {
        status: "unauthenticated",
        version: "1.5.19",
        resolvedPath: "/tools/agy",
        authenticated: false,
        authLabel: null,
        message: "未登录 Google 账号",
        checkedAt: "2026-12-06T00:00:00.000Z",
      },
    },
  ];
}

function makeLegacyInstances(): AgentInstanceView[] {
  return [
    {
      id: "inst-codex",
      slug: "codex",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      driver: "codex",
      name: "Codex",
      description: "旧接口实例",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex",
      isDefaultSeed: false,
      sortOrder: 0,
      config: {},
      envVars: [],
      probe: {
        status: "available",
        version: "0.98.0",
        resolvedPath: "/bin/codex",
        authenticated: true,
        authLabel: "API Key",
        message: null,
        checkedAt: "2026-12-06T00:00:00.000Z",
      },
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    },
    {
      id: "inst-builtin-legacy",
      slug: "builtin",
      environmentId: "server",
      environmentName: "服务器本机",
      environmentOnline: true,
      driver: "builtin",
      name: "ChisaBot 内置",
      description: "不应显示为子代理",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: false,
      toolName: "agent_builtin",
      isDefaultSeed: false,
      sortOrder: 1,
      config: {},
      envVars: [],
      probe: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    },
  ];
}

type FetchHarness = {
  coreState: BotCoreEngineStateView;
  grantState: BotAgentGrantState;
  botProfile: AgentProfile;
  corePuts: Record<string, unknown>[];
  grantPuts: Record<string, unknown>[];
  workspacePosts: string[];
  holdCorePut: boolean;
  releaseCorePut?: () => void;
  failCorePut: boolean;
  failCoreGet: boolean;
  holdCoreGet: boolean;
  releaseCoreGet?: () => void;
  failGrantGet: boolean;
};

let harness: FetchHarness;

function installHarnessFetch(next: Partial<FetchHarness> = {}) {
  const options = makeOptions();
  harness = {
    coreState: buildCoreState("default", options),
    grantState: {
      grant: {
        botId: BOT_ID,
        mode: "selected",
        instanceIds: ["inst-codex", "inst-claude"],
        exposeNamedTools: true,
        allowNestedSubagents: true,
        maxDepth: 3,
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
      instances: makeLegacyInstances(),
      targets: makeSubagentTargets("native:dsh"),
    },
    botProfile: BOT_PROFILE,
    corePuts: [],
    grantPuts: [],
    workspacePosts: [],
    holdCorePut: false,
    failCorePut: false,
    failCoreGet: false,
    holdCoreGet: false,
    failGrantGet: false,
    ...next,
  };

  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        "https://chisabot.test",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;

      if (url.pathname === `/api/agents/${BOT_ID}`) {
        return NativeResponse.json({ agent: harness.botProfile });
      }

      if (url.pathname === `/api/agents/${BOT_ID}/core`) {
        if (method === "PUT") {
          harness.corePuts.push(body ?? {});
          if (harness.holdCorePut) {
            await new Promise<void>((resolve) => {
              harness.releaseCorePut = resolve;
            });
          }
          if (harness.failCorePut) {
            return NativeResponse.json(
              { error: "核心切换保存失败（模拟异常）" },
              { status: 500 },
            );
          }
          const target = (body?.target ?? "default") as CoreEngineTarget;
          harness.coreState = buildCoreState(target, harness.coreState.options);
          return NativeResponse.json(harness.coreState);
        }
        if (harness.holdCoreGet) {
          await new Promise<void>((resolve) => {
            harness.releaseCoreGet = resolve;
          });
        }
        if (harness.failCoreGet) {
          return NativeResponse.json(
            { error: "核心配置服务暂时不可用" },
            { status: 500 },
          );
        }
        return NativeResponse.json(harness.coreState);
      }

      if (url.pathname === `/api/local-agents/bots/${BOT_ID}/grants`) {
        if (method === "PUT") {
          harness.grantPuts.push(body ?? {});
          harness.grantState = {
            ...harness.grantState,
            grant: {
              ...harness.grantState.grant,
              ...(body as Partial<BotAgentGrantState["grant"]>),
            },
          };
          return NativeResponse.json({ grant: harness.grantState.grant });
        }
        if (harness.failGrantGet) {
          return NativeResponse.json(
            { error: "子代理授权查询失败" },
            { status: 500 },
          );
        }
        return NativeResponse.json(harness.grantState);
      }

      const wsMatch =
        /^\/api\/local-agents\/environments\/([^/]+)\/default-workspace$/.exec(
          url.pathname,
        );
      if (wsMatch && method === "POST") {
        const envId = decodeURIComponent(wsMatch[1] ?? "");
        harness.workspacePosts.push(envId);
        const readyOptions = makeOptions({ codexWorkspaceMissing: false });
        harness.coreState = buildCoreState(
          harness.coreState.configuredTarget,
          readyOptions,
        );
        return NativeResponse.json({
          ok: true,
          workspaceRoot: "C:\\ChisaBot\\workspaces\\default",
          settings: {
            deviceId: envId,
            workspaceRoots: ["C:\\ChisaBot\\workspaces\\default"],
          },
        });
      }

      return NativeResponse.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
}

async function renderInRouter(
  ui: ReactNode,
  options?: {
    profile?: AgentProfile;
    currentUser?: AuthenticatedUser | null;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  activeClients.push(queryClient);
  const profile = options?.profile ?? harness.botProfile;
  queryClient.setQueryData(agentKeys.detail(BOT_ID), profile);
  if (options && "currentUser" in options) {
    queryClient.setQueryData(authKeys.currentUser(), options.currentUser);
  }

  const rootRoute = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <Toaster />
      </>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{ui}</>,
  });
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/agent-providers",
    component: () => <div data-testid="route-agent-providers">提供方设置页</div>,
  });
  const botProfileRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/bots/$agentId",
    component: () => <div data-testid="route-bot-profile">Bot 资料页</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([
      indexRoute,
      providersRoute,
      botProfileRoute,
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    await router.load();
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, router, queryClient };
}

beforeEach(() => {
  resetToastsForTest();
  installHarnessFetch();
});

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  resetToastsForTest();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

describe("BotCoreSelector & BotCoreReadinessAlert", () => {
  test("切换 default / dsh / builtin / instance:inst-codex 发出精确 PUT 并在保存期间显示 spinner", async () => {
    harness.holdCorePut = true;
    const { view } = await renderInRouter(<BotCoreSelector agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const trigger = (await view.findByTestId(
      "bot-core-select-trigger",
    )) as HTMLButtonElement;
    expect(trigger.textContent).toContain("跟随全局默认（DSH 执行内核）");
    expect(view.getByTestId("bot-core-readiness-pill").textContent).toContain(
      "DSH 执行内核运行中",
    );

    // 1. 切换到 instance:inst-codex，验证 in-flight spinner 与禁用态
    await user.click(trigger);
    await user.click(await view.findByRole("option", { name: /Codex/ }));

    await waitFor(() => {
      expect(harness.corePuts).toHaveLength(1);
      expect(view.getByTestId("bot-core-saving").textContent).toContain(
        "保存中…",
      );
      expect(trigger.disabled).toBe(true);
    });
    expect(harness.corePuts[0]).toEqual({ target: "instance:inst-codex" });

    // 释放挂起请求，校验完成态与 Toast
    await act(async () => {
      harness.releaseCorePut?.();
    });
    await waitFor(() => {
      expect(trigger.disabled).toBe(false);
      expect(trigger.textContent).toContain("Codex");
      expect(view.queryByTestId("bot-core-saving")).toBeNull();
    });
    expect(await view.findByText("核心引擎已切换为「Codex」，下一轮对话生效")).toBeTruthy();

    // 2. 依次切换到 builtin -> dsh -> default
    harness.holdCorePut = false;
    for (const [pattern, expectedTarget] of [
      [/ChisaBot 内置/, "builtin"],
      [/DSH 执行内核/, "dsh"],
      [/跟随全局默认/, "default"],
    ] as const) {
      await user.click(trigger);
      const options = await view.findAllByRole("option", { name: pattern });
      // 选择第一个精确匹配项（"DSH 执行内核" 在列表第 2 位，第 1 位是 "跟随全局默认（DSH 执行内核）"）
      const targetOption =
        expectedTarget === "dsh"
          ? options.find((el) => !el.textContent?.includes("跟随全局默认"))!
          : options[0]!;
      await user.click(targetOption);
      await waitFor(() => {
        expect(harness.corePuts.at(-1)).toEqual({ target: expectedTarget });
      });
    }
  });

  test("绑定缺工作区核心时展示 role=alert fail-closed 提示，点击一键授权默认工作区后恢复就绪", async () => {
    const missingWsOptions = makeOptions({ codexWorkspaceMissing: true });
    installHarnessFetch({
      coreState: buildCoreState("instance:inst-codex", missingWsOptions),
    });

    const { view } = await renderInRouter(<BotCoreSelector agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const alert = await view.findByTestId("bot-core-readiness-alert");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Codex");
    expect(alert.textContent).toContain("core_workspace_required");
    expect(alert.textContent).toContain("fail-closed");

    const authBtn = within(alert).getByTestId("bot-core-authorize-workspace");
    expect(authBtn.textContent).toContain("一键授权默认工作区");

    await user.click(authBtn);
    await waitFor(() => {
      expect(harness.workspacePosts).toEqual(["dev-pc-1"]);
      expect(view.queryByTestId("bot-core-readiness-alert")).toBeNull();
    });
    expect(
      await view.findByText(/已创建并授权默认沙箱工作区/),
    ).toBeTruthy();
  });

  test("绑定离线引擎时展示 fail-closed 告警与跳转 /settings/agent-providers 入口（不误显工作区按钮）", async () => {
    const offlineOptions = makeOptions({ codexOffline: true });
    installHarnessFetch({
      coreState: buildCoreState("instance:inst-codex", offlineOptions),
    });

    const { view } = await renderInRouter(<BotCoreSelector agentId={BOT_ID} />);
    const alert = await view.findByTestId("bot-core-readiness-alert");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("core_offline");
    expect(within(alert).queryByTestId("bot-core-authorize-workspace")).toBeNull();

    const fixLink = within(alert).getByRole("button", {
      name: /前往提供方修复/,
    });
    expect(fixLink.tagName).toBe("A");
    expect(fixLink.getAttribute("href")).toBe("/settings/agent-providers");
  });
});

describe("BotSubagentsSection", () => {
  test("渲染 builtin:dsh 与外部子代理、过滤伪 agent_builtin、展示防自循环徽章与健康胶囊，勾选提交含 builtin:dsh", async () => {
    const { view } = await renderInRouter(
      <BotSubagentsSection agentId={BOT_ID} canManage />,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const list = await view.findByTestId("bot-subagents-list");
    expect(list.textContent).toContain("DSH 执行内核");
    expect(list.textContent).toContain("agent_dsh");
    expect(list.textContent).toContain("Codex");
    expect(list.textContent).toContain("Claude Code");
    expect(list.textContent).toContain("Antigravity");

    // 严禁出现伪 agent_builtin 行
    expect(list.textContent).not.toContain("agent_builtin");
    expect(
      list.querySelector(`[data-subagent-id="${BUILTIN_CLASSIC_TARGET_ID}"]`),
    ).toBeNull();

    // DSH 同时是当前核心 → 仅 DSH 展示「当前核心 · 自动防自循环」
    const dshGuard = view.getByTestId(
      `subagent-self-loop-guard-${BUILTIN_DSH_TARGET_ID}`,
    );
    expect(dshGuard.textContent).toContain("当前核心 · 自动防自循环");
    expect(view.queryByTestId("subagent-self-loop-guard-inst-codex")).toBeNull();

    // 实时健康胶囊（Codex 已认证、Antigravity 未认证）
    expect(list.textContent).toContain("已认证 · API Key");
    expect(list.textContent).toContain("未登录 Google 账号");

    // 快捷跳转链接指向 /settings/agent-providers
    const manageLink = view.getByRole("button", { name: /管理提供方/ });
    expect(manageLink.tagName).toBe("A");
    expect(manageLink.getAttribute("href")).toBe("/settings/agent-providers");

    // 勾选 DSH 执行内核，提交 PUT /api/local-agents/bots/:botId/grants 包含 "builtin:dsh"
    const dshSwitch = view.getByRole("switch", {
      name: "授权子代理 DSH 执行内核",
    });
    expect(dshSwitch.getAttribute("aria-checked")).toBe("false");
    await user.click(dshSwitch);

    await waitFor(() => {
      expect(harness.grantPuts).toHaveLength(1);
    });
    expect(harness.grantPuts[0]).toEqual({
      mode: "selected",
      instanceIds: ["inst-codex", "inst-claude", BUILTIN_DSH_TARGET_ID],
    });
  });

  test("旧服务端缺少 targets 字段时平滑回退到 grant.instances 并过滤 driver=builtin", async () => {
    installHarnessFetch({
      grantState: {
        grant: {
          botId: BOT_ID,
          mode: "all",
          instanceIds: [],
          exposeNamedTools: true,
          allowNestedSubagents: false,
          maxDepth: 2,
          updatedAt: null,
        },
        instances: makeLegacyInstances(),
      },
    });

    const { view } = await renderInRouter(
      <BotSubagentsSection agentId={BOT_ID} canManage />,
    );
    const list = await view.findByTestId("bot-subagents-list");
    expect(list.textContent).toContain("Codex");
    expect(list.textContent).toContain("agent_codex");
    expect(list.textContent).not.toContain("agent_builtin");
  });
});

describe("BotCorePill & BotCorePopover", () => {
  test("点击展开弹层、完整键盘导航（跳过未就绪禁用项）、展示子代理与跳转链接，Escape 关闭", async () => {
    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    expect(pill.textContent).toContain("DSH");

    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    expect(popover.getAttribute("data-surface")).toBe("elevated");
    expect(popover.textContent).toContain("小千助手 · 核心引擎与子代理");
    expect(popover.textContent).toContain(
      "切换核心引擎会保留当前对话历史与记忆，并在下一轮自动衔接上下文。",
    );

    // 校验顶部与子代理区链接
    expect(
      within(popover)
        .getByRole("link", { name: /提供方设置/ })
        .getAttribute("href"),
    ).toBe("/settings/agent-providers");
    expect(
      within(popover)
        .getByRole("link", { name: "调整授权" })
        .getAttribute("href"),
    ).toBe(`/bots/${BOT_ID}`);

    // 等待子代理条加载完成并校验已授权子代理（inst-codex + inst-claude）
    const substrip = within(popover).getByTestId("core-pop-substrip");
    await waitFor(() => {
      expect(substrip.textContent).toContain("Codex");
      expect(substrip.textContent).toContain("Claude");
    });

    // 未就绪 Antigravity 选项为 disabled
    const menu = within(popover).getByRole("menu", {
      name: "选择 Bot 核心引擎",
    });
    const antigravityRadio = within(menu).getByRole("menuitemradio", {
      name: /Antigravity/,
    }) as HTMLButtonElement;
    expect(antigravityRadio.disabled).toBe(true);

    // 键盘导航：ArrowDown / ArrowUp / End / Home 严格在可用项间循环，跳过 disabled Antigravity
    const defaultItem = within(menu).getByRole("menuitemradio", {
      name: /跟随全局默认/,
    });
    const dshItem = within(menu)
      .getAllByRole("menuitemradio", { name: /DSH 执行内核/ })
      .find((el) => el.getAttribute("data-core-target") === "dsh")!;
    const claudeItem = within(menu).getByRole("menuitemradio", {
      name: /Claude Code/,
    });

    defaultItem.focus();
    expect(document.activeElement).toBe(defaultItem);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(dshItem);

    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(claudeItem);

    // 从最后一个可用项（Claude Code）按 ArrowDown，跳过 disabled Antigravity 回到首项 default
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(defaultItem);

    // 从首项按 ArrowUp 回到最后一个可用项 Claude Code
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(claudeItem);

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(defaultItem);

    // Escape 关闭弹层
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(view.queryByTestId("bot-core-popover")).toBeNull();
    });
  });

  test("在弹层中选择新引擎即时发 PUT、切换态显示 spinner、成功后关弹层更新胶囊并弹 Toast", async () => {
    harness.holdCorePut = true;
    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");

    const codexRadio = within(popover).getByRole("menuitemradio", {
      name: /Codex/,
    });
    await user.click(codexRadio);

    await waitFor(() => {
      expect(harness.corePuts).toEqual([{ target: "instance:inst-codex" }]);
      expect(pill.className).toContain("is-busy");
    });

    await act(async () => {
      harness.releaseCorePut?.();
    });

    await waitFor(() => {
      expect(view.queryByTestId("bot-core-popover")).toBeNull();
      expect(pill.textContent).toContain("Codex");
      expect(pill.className).not.toContain("is-busy");
    });
    expect(
      await view.findByText("已将核心引擎切换为「Codex」，下一轮生效"),
    ).toBeTruthy();
  });

  test("绑定缺工作区核心时胶囊带 is-warn 且弹层内支持一键授权默认工作区", async () => {
    const missingWsOptions = makeOptions({ codexWorkspaceMissing: true });
    installHarnessFetch({
      coreState: buildCoreState("instance:inst-codex", missingWsOptions),
    });

    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    expect(pill.className).toContain("is-warn");

    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    const alert = within(popover).getByRole("alert");
    expect(alert.textContent).toContain("尚未授权可用工作区文件夹");

    await user.click(
      within(alert).getByRole("button", { name: "一键授权默认工作区" }),
    );
    await waitFor(() => {
      expect(harness.workspacePosts).toEqual(["dev-pc-1"]);
      expect(pill.className).not.toContain("is-warn");
    });
  });

  test("外部 AG-UI 托管机器人（available=false）静默不渲染核心快切胶囊", async () => {
    installHarnessFetch({
      coreState: buildCoreState("default", makeOptions(), false),
    });
    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(view.queryByTestId("bot-core-pill")).toBeNull();
    expect(view.queryByTestId("bot-core-pill-error")).toBeNull();
  });

  test("[C#2] 核心 PUT 在途时 useBotCoreSaving 实时锁住发送，waitForBotCoreSave 严格等待落盘成功后再放行", async () => {
    harness.holdCorePut = true;
    const events: string[] = [];

    function SendGateProbe() {
      const saving = useBotCoreSaving(BOT_ID);
      return (
        <div>
          <BotCorePill agentId={BOT_ID} />
          <span data-testid="send-blocked">{saving ? "blocked" : "ready"}</span>
        </div>
      );
    }

    const { view, queryClient } = await renderInRouter(<SendGateProbe />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    expect(view.getByTestId("send-blocked").textContent).toBe("ready");

    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    await user.click(
      within(popover).getByRole("menuitemradio", { name: /Codex/ }),
    );

    await waitFor(() => {
      expect(harness.corePuts).toEqual([{ target: "instance:inst-codex" }]);
      expect(view.getByTestId("send-blocked").textContent).toBe("blocked");
    });

    // 在核心 PUT 尚未返回时发起发送等待，必须挂起直到 PUT 完成
    let sendFinished = false;
    const sendPromise = waitForBotCoreSave(queryClient, BOT_ID).then(() => {
      events.push("send_dispatched");
      sendFinished = true;
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(sendFinished).toBe(false);

    await act(async () => {
      events.push("core_put_released");
      harness.releaseCorePut?.();
      await sendPromise;
    });

    expect(events).toEqual(["core_put_released", "send_dispatched"]);
    await waitFor(() => {
      expect(view.getByTestId("send-blocked").textContent).toBe("ready");
    });
  });

  test("[C#2] 核心 PUT 在途失败时 waitForBotCoreSave 按 fail-closed 拒绝发送，不悄悄走旧引擎", async () => {
    harness.holdCorePut = true;
    harness.failCorePut = true;

    const { view, queryClient } = await renderInRouter(
      <BotCorePill agentId={BOT_ID} />,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    await user.click(
      within(popover).getByRole("menuitemradio", { name: /Codex/ }),
    );

    await waitFor(() => {
      expect(harness.corePuts).toHaveLength(1);
    });

    let caughtError: unknown = null;
    const waitPromise = waitForBotCoreSave(queryClient, BOT_ID).catch(
      (err: unknown) => {
        caughtError = err;
      },
    );

    await act(async () => {
      harness.releaseCorePut?.();
      await waitPromise;
    });

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toContain("核心引擎切换未完成");

    // 失败请求结束后，后续无在途写入时不再永久锁死
    await expect(
      waitForBotCoreSave(queryClient, BOT_ID),
    ).resolves.toBeUndefined();
  });

  test("[C#8] 无摘要冷加载展示加载态，核心 GET 失败展示可重试胶囊而非静默消失", async () => {
    installHarnessFetch({ holdCoreGet: true, failCoreGet: true });
    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    // 加载中显示明确占位
    expect(await view.findByTestId("bot-core-pill-loading")).toBeTruthy();

    // 放行失败响应 -> 显示可点击重试的错误胶囊
    await act(async () => {
      harness.releaseCoreGet?.();
    });
    const errorPill = await view.findByTestId("bot-core-pill-error");
    expect(errorPill.textContent).toContain("核心加载失败");

    // 恢复正常后点击重试 -> 恢复正常快切胶囊
    harness.holdCoreGet = false;
    harness.failCoreGet = false;
    await user.click(errorPill);

    const pill = await view.findByTestId("bot-core-pill");
    expect(pill.textContent).toContain("DSH");
  });

  test("[C#8] 有摘要但核心详情失败时弹层显示可重试错误；子代理授权失败时绝不误显暂未授权", async () => {
    const profileWithSummary: AgentProfile = {
      ...BOT_PROFILE,
      coreEngine: {
        configuredTarget: "default",
        effectiveTarget: "dsh",
        effectiveName: "DSH 执行内核",
        effectiveDriver: "dsh",
        modelMode: "chisabot_catalog",
        readinessStatus: "ready",
      },
    };
    installHarnessFetch({
      botProfile: profileWithSummary,
      failCoreGet: true,
      failGrantGet: true,
    });
    const { view } = await renderInRouter(<BotCorePill agentId={BOT_ID} />, {
      profile: profileWithSummary,
    });
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    await waitFor(() => {
      expect(pill.className).toContain("is-warn");
    });

    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");

    // 核心详情失败态展示明确 alert 与重试按钮
    const coreErr = await within(popover).findByTestId("core-pop-core-error");
    expect(coreErr.getAttribute("role")).toBe("alert");

    // 子代理授权失败态绝不误报“暂未授权子代理”或“(0)”
    const subErr = await within(popover).findByTestId(
      "core-pop-subagents-error",
    );
    expect(subErr.getAttribute("role")).toBe("alert");
    expect(subErr.textContent).toContain("子代理授权加载失败");
    expect(popover.textContent).not.toContain("暂未授权子代理");
    expect(popover.textContent).not.toContain("已授权派任务子代理（0）");

    // 点击两次重试后，核心选项与子代理均恢复正常
    harness.failCoreGet = false;
    harness.failGrantGet = false;
    await user.click(within(coreErr).getByRole("button", { name: "重试" }));
    await user.click(within(subErr).getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(within(popover).queryByTestId("core-pop-core-error")).toBeNull();
      expect(
        within(popover).queryByTestId("core-pop-subagents-error"),
      ).toBeNull();
      expect(within(popover).getByRole("menu")).toBeTruthy();
      expect(
        within(popover).getByTestId("core-pop-substrip").textContent,
      ).toContain("Codex");
    });
  });

  test("[C#10] 服务端返回 canConfigureWorkspace=false 或非管理员指向 server 环境时，资料页与聊天快捷授权均采用只读态", async () => {
    const serverMissingWsOptions = makeOptions({
      codexWorkspaceMissing: true,
    }).map((item) =>
      item.target === "instance:inst-codex"
        ? {
            ...item,
            environmentId: SERVER_ENVIRONMENT_ID,
            environmentName: "服务器本机",
            canConfigureWorkspace: false,
          }
        : item,
    );
    const serverReadOnlyCore: BotCoreEngineStateView = {
      ...buildCoreState("instance:inst-codex", serverMissingWsOptions),
      workspaceEnvironmentId: SERVER_ENVIRONMENT_ID,
      canConfigureWorkspace: false,
    };
    installHarnessFetch({ coreState: serverReadOnlyCore });

    // 1. BotCoreSelector（BotCoreReadinessAlert）只读态
    const sel = await renderInRouter(<BotCoreSelector agentId={BOT_ID} />, {
      currentUser: {
        id: "user-1",
        email: "user@example.com",
        role: "user",
        onboarding: null,
      },
    });
    const alert = await sel.view.findByTestId("bot-core-readiness-alert");
    expect(
      within(alert).queryByTestId("bot-core-authorize-workspace"),
    ).toBeNull();
    expect(
      within(alert).getByTestId("bot-core-workspace-readonly").textContent,
    ).toContain("仅管理员可授权工作区目录");
    await act(async () => cleanup());

    // 2. BotCorePill 弹层只读态
    const pillRender = await renderInRouter(<BotCorePill agentId={BOT_ID} />, {
      currentUser: {
        id: "user-1",
        email: "user@example.com",
        role: "user",
        onboarding: null,
      },
    });
    const user = userEvent.setup({
      document: pillRender.view.baseElement.ownerDocument,
    });
    await user.click(await pillRender.view.findByTestId("bot-core-pill"));
    const popover = await pillRender.view.findByTestId("bot-core-popover");
    expect(
      within(popover).queryByRole("button", { name: "一键授权默认工作区" }),
    ).toBeNull();
    expect(
      within(popover).getByTestId("bot-core-pill-workspace-readonly")
        .textContent,
    ).toContain("仅管理员可授权");
    expect(harness.workspacePosts).toEqual([]);
    await act(async () => cleanup());

    // 3. 兼容旧服务端缺 canConfigureWorkspace 字段：server 环境按当前用户角色 fail-closed
    const legacyServerOptions = makeOptions({
      codexWorkspaceMissing: true,
    }).map((item) =>
      item.target === "instance:inst-codex"
        ? {
            ...item,
            environmentId: SERVER_ENVIRONMENT_ID,
            environmentName: "服务器本机",
          }
        : item,
    );
    installHarnessFetch({
      coreState: buildCoreState("instance:inst-codex", legacyServerOptions),
    });

    const nonAdmin = await renderInRouter(
      <BotCoreSelector agentId={BOT_ID} />,
      {
        currentUser: {
          id: "user-2",
          email: "member@example.com",
          role: "user",
          onboarding: null,
        },
      },
    );
    const nonAdminAlert = await nonAdmin.view.findByTestId(
      "bot-core-readiness-alert",
    );
    expect(
      within(nonAdminAlert).queryByTestId("bot-core-authorize-workspace"),
    ).toBeNull();
    await act(async () => cleanup());

    const admin = await renderInRouter(<BotCoreSelector agentId={BOT_ID} />, {
      currentUser: {
        id: "admin-1",
        email: "admin@example.com",
        role: "admin",
        onboarding: null,
      },
    });
    const adminAlert = await admin.view.findByTestId(
      "bot-core-readiness-alert",
    );
    expect(
      within(adminAlert).getByTestId("bot-core-authorize-workspace"),
    ).toBeTruthy();
  });

  test("[C#4] BotSubagentsSection 保存子代理授权后发布跨标签页同步广播", async () => {
    const received: unknown[] = [];
    const OriginalBC = globalThis.BroadcastChannel;
    class MockBroadcastChannel {
      name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
      }
      postMessage(data: unknown) {
        if (this.name === AGENT_CORE_SYNC_CHANNEL) {
          received.push(data);
        }
      }
      close() {}
    }
    globalThis.BroadcastChannel =
      MockBroadcastChannel as unknown as typeof BroadcastChannel;
    try {
      const { view } = await renderInRouter(
        <BotSubagentsSection agentId={BOT_ID} canManage />,
      );
      const user = userEvent.setup({ document: view.baseElement.ownerDocument });
      const dshSwitch = await view.findByRole("switch", {
        name: "授权子代理 DSH 执行内核",
      });
      await user.click(dshSwitch);
      await waitFor(() => {
        expect(harness.grantPuts).toHaveLength(1);
        expect(
          received.some(
            (msg) =>
              typeof msg === "object" &&
              msg !== null &&
              (msg as { type?: string; scope?: string; agentId?: string })
                .type === "agent-core-changed" &&
              (msg as { scope?: string }).scope === "grants" &&
              (msg as { agentId?: string }).agentId === BOT_ID,
          ),
        ).toBe(true);
      });
    } finally {
      globalThis.BroadcastChannel = OriginalBC;
    }
  });

  test("[C#9] composer-rail-v93.css 窄屏 480px .core-pill 112px 覆盖位于基础 170px 规则之后且包含悬停旋转箭头", () => {
    const cssPath = path.resolve(
      import.meta.dir,
      "../src/styles/composer-rail-v93.css",
    );
    const css = readFileSync(cssPath, "utf8");
    const baseRuleIndex = css.indexOf("max-width: 170px;");
    const narrowRuleMatch =
      /@media\s*\(\s*max-width:\s*480px\s*\)\s*\{\s*\.core-pill\s*\{\s*max-width:\s*112px;\s*\}\s*\}/m.exec(
        css,
      );
    expect(baseRuleIndex).toBeGreaterThan(-1);
    expect(narrowRuleMatch).not.toBeNull();
    expect(narrowRuleMatch!.index).toBeGreaterThan(baseRuleIndex);
    expect(css).toContain(".core-pill:hover:not(:disabled) .core-pill-chev");
  });

  test("[C#8] 有缓存后跨标签页失效重读失败：呈现过期刷新失败与重试按钮，禁用陈旧选项提交直至重试成功", async () => {
    const { view, queryClient } = await renderInRouter(
      <BotCorePill agentId={BOT_ID} />,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    // 1. 首次打开成功填充 /core 缓存
    const pill = await view.findByTestId("bot-core-pill");
    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    expect(within(popover).getByRole("menu")).toBeTruthy();

    // 2. 模拟跨标签页失效后重读失败（旧缓存仍在，但 isError 为真）
    harness.failCoreGet = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: agentCoreKeys.bot(BOT_ID),
      });
    });

    await waitFor(() => {
      expect(pill.className).toContain("is-warn");
      const errBox = within(popover).getByTestId("core-pop-core-error");
      expect(errBox.getAttribute("role")).toBe("alert");
      expect(errBox.textContent).toContain("当前缓存可能已过期");
      // 严禁基于陈旧缓存展示可提交菜单
      expect(within(popover).queryByRole("menu")).toBeNull();
    });
    expect(harness.corePuts).toHaveLength(0);

    // 3. 恢复后点击重试 -> 重新验证成功并恢复可切换菜单
    harness.failCoreGet = false;
    await user.click(
      within(within(popover).getByTestId("core-pop-core-error")).getByRole(
        "button",
        { name: "重试" },
      ),
    );
    await waitFor(() => {
      expect(within(popover).queryByTestId("core-pop-core-error")).toBeNull();
      expect(within(popover).getByRole("menu")).toBeTruthy();
      expect(pill.className).not.toContain("is-warn");
    });

    await user.click(
      within(popover).getByRole("menuitemradio", { name: /Codex/ }),
    );
    await waitFor(() => {
      expect(harness.corePuts).toEqual([{ target: "instance:inst-codex" }]);
    });
  });

  test("[C#2 端到端 ChannelChat] 面板会话读取期间切换核心，commands 严格等 PUT /core 落盘后才发出", async () => {
    const chatBotId = "bot-chat-order-1";
    const channel: AgentChannel = {
      id: "ch-order-1",
      name: "顺序校验",
      agentIds: [chatBotId],
      threadId: "th-order-1",
      active: true,
      lastMessageAt: "2026-12-06T00:00:00.000Z",
    };
    const stored: Message[] = [
      { id: "u-init", role: "user", content: "初始问题" },
      { id: "a-init", role: "assistant", content: "初始回答" },
    ];
    const events: string[] = [];
    const options = makeOptions();
    let currentCore: BotCoreEngineStateView = {
      ...buildCoreState("default", options),
      agentId: chatBotId,
    };
    let releaseAuthoring: (() => void) | undefined;
    let releaseCorePut: (() => void) | undefined;
    const submittedCommands: RunAgentInput[] = [];

    const sse = (items: unknown[]) =>
      new NativeResponse(
        items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
          "https://chisabot.test",
        );
        const method = (init?.method ?? "GET").toUpperCase();
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;

        if (url.pathname === "/api/agents") {
          return NativeResponse.json({
            agents: [{ ...BOT_PROFILE, id: chatBotId }],
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}`) {
          return NativeResponse.json({
            agent: { ...BOT_PROFILE, id: chatBotId },
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}/core`) {
          if (method === "PUT") {
            events.push("core_put_started");
            await new Promise<void>((resolve) => {
              releaseCorePut = resolve;
            });
            currentCore = {
              ...buildCoreState(
                (body?.target ?? "default") as CoreEngineTarget,
                options,
              ),
              agentId: chatBotId,
            };
            events.push("core_put_resolved");
          }
          return NativeResponse.json(currentCore);
        }
        if (url.pathname === `/api/agents/${chatBotId}/model`) {
          return NativeResponse.json({
            agentId: chatBotId,
            model: "m-1",
            overrideModel: null,
            defaultModel: "m-1",
            available: true,
            canManage: true,
          });
        }
        if (url.pathname === "/api/models") {
          return NativeResponse.json({
            models: [{ id: "m-1", label: "模型一", provider: "p" }],
          });
        }
        if (url.pathname === `/api/panels/${chatBotId}/authoring`) {
          events.push("authoring_started");
          await new Promise<void>((resolve) => {
            releaseAuthoring = resolve;
          });
          events.push("authoring_resolved");
          return NativeResponse.json({ result: null });
        }
        if (url.pathname === `/api/plugins/for/${chatBotId}`) {
          return NativeResponse.json({ skills: [], tools: [] });
        }
        if (url.pathname === `/api/local-agents/bots/${chatBotId}/grants`) {
          return NativeResponse.json(harness.grantState);
        }
        if (url.pathname.endsWith("/info")) {
          return NativeResponse.json({
            version: "fixture",
            agents: {
              [chatBotId]: { description: "Fixture", capabilities: {} },
            },
            mode: "sse",
            telemetryDisabled: true,
          });
        }
        if (url.pathname.endsWith("/connect")) {
          return sse([
            { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
            { type: "MESSAGES_SNAPSHOT", messages: stored },
            { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
          ]);
        }
        if (/\/threads\/[^/]+\/messages$/.test(url.pathname)) {
          return NativeResponse.json({
            messages: stored,
            version: "v1",
            cursor: "c1",
            start: 0,
          });
        }
        if (url.pathname.endsWith("/commands")) {
          const payload = body as { input: RunAgentInput };
          submittedCommands.push(payload.input);
          events.push("commands_posted");
          return NativeResponse.json(
            {
              accepted: true,
              commandId: payload.input.messages.at(-1)?.id,
              runId: payload.input.runId,
            },
            { status: 202 },
          );
        }
        if (url.pathname.endsWith("/events")) {
          const last = submittedCommands.at(-1)!;
          return sse([
            {
              type: "RUN_STARTED",
              threadId: channel.threadId,
              runId: last.runId,
            },
            {
              type: "RUN_FINISHED",
              threadId: channel.threadId,
              runId: last.runId,
            },
          ]);
        }
        return NativeResponse.json({}, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    );

    try {
      const { view } = await renderInRouter(
        <ConversationSessionProvider>
          <ChannelChat channel={channel} runtimeAgentId={chatBotId} />
        </ConversationSessionProvider>,
      );
      const user = userEvent.setup({ document: view.baseElement.ownerDocument });

      // 展开紧凑输入框工具栏以露出 BotCorePill，并等待聊天与胶囊就绪
      act(() => {
        requestComposerExpand();
      });
      const pill = await view.findByTestId("bot-core-pill", undefined, {
        timeout: 4000,
      });
      await view.findByText("初始回答", undefined, { timeout: 4000 });

      // 1. 输入消息并点击发送 -> 进入延迟的面板 authoring 读取
      const input = view.getByRole("textbox");
      await user.type(input, "在读取面板期间切换核心");
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => {
        expect(events).toContain("authoring_started");
      });
      expect(submittedCommands).toHaveLength(0);

      // 2. 在 authoring 读取期间打开核心胶囊切换为 Codex（PUT 挂起）
      await user.click(pill);
      const popover = await view.findByTestId("bot-core-popover");
      await user.click(
        within(popover).getByRole("menuitemradio", { name: /Codex/ }),
      );
      await waitFor(() => {
        expect(events).toContain("core_put_started");
      });

      // 3. 先放行面板 authoring -> 此时 PUT 尚未落盘，严禁提前发出 /commands
      await act(async () => {
        releaseAuthoring?.();
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(events).toContain("authoring_resolved");
      expect(submittedCommands).toHaveLength(0);

      // 4. 放行 PUT /core -> 必须先 core_put_resolved 再 commands_posted
      await act(async () => {
        releaseCorePut?.();
      });
      await waitFor(() => {
        expect(submittedCommands).toHaveLength(1);
      });
      expect(events.indexOf("core_put_resolved")).toBeGreaterThan(-1);
      expect(events.indexOf("core_put_resolved")).toBeLessThan(
        events.indexOf("commands_posted"),
      );
    } finally {
      resetStoredSyncs();
    }
  });

  test("[C#2 端到端 ChannelChat] 重发截断期间核心 PUT 失败（先于截断完成），截断返回后绝不按旧引擎发出 commands", async () => {
    const chatBotId = "bot-chat-resend-2";
    const channel: AgentChannel = {
      id: "ch-resend-2",
      name: "截断竞态校验",
      agentIds: [chatBotId],
      threadId: "th-resend-2",
      active: true,
      lastMessageAt: "2026-12-06T00:00:00.000Z",
    };
    const stored: Message[] = [
      { id: "u-r1", role: "user", content: "重发测试问题" },
      { id: "a-r1", role: "assistant", content: "上一轮旧回答" },
    ];
    const events: string[] = [];
    const options = makeOptions();
    const currentCore: BotCoreEngineStateView = {
      ...buildCoreState("default", options),
      agentId: chatBotId,
    };
    let releaseTruncate: (() => void) | undefined;
    const submittedCommands: RunAgentInput[] = [];

    const sse = (items: unknown[]) =>
      new NativeResponse(
        items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
          "https://chisabot.test",
        );
        const method = (init?.method ?? "GET").toUpperCase();
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;

        if (url.pathname === "/api/agents") {
          return NativeResponse.json({
            agents: [{ ...BOT_PROFILE, id: chatBotId }],
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}`) {
          return NativeResponse.json({
            agent: { ...BOT_PROFILE, id: chatBotId },
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}/core`) {
          if (method === "PUT") {
            events.push("core_put_failed");
            return NativeResponse.json(
              { error: "核心切换失败（模拟 500）" },
              { status: 500 },
            );
          }
          return NativeResponse.json(currentCore);
        }
        if (url.pathname === `/api/agents/${chatBotId}/model`) {
          return NativeResponse.json({
            agentId: chatBotId,
            model: "m-1",
            overrideModel: null,
            defaultModel: "m-1",
            available: true,
            canManage: true,
          });
        }
        if (url.pathname === "/api/models") {
          return NativeResponse.json({
            models: [{ id: "m-1", label: "模型一", provider: "p" }],
          });
        }
        if (url.pathname === `/api/panels/${chatBotId}/authoring`) {
          return NativeResponse.json({ result: null });
        }
        if (url.pathname === `/api/plugins/for/${chatBotId}`) {
          return NativeResponse.json({ skills: [], tools: [] });
        }
        if (url.pathname === `/api/local-agents/bots/${chatBotId}/grants`) {
          return NativeResponse.json(harness.grantState);
        }
        if (
          url.pathname ===
          `/api/conversations/threads/${channel.threadId}/truncate`
        ) {
          events.push("truncate_started");
          await new Promise<void>((resolve) => {
            releaseTruncate = resolve;
          });
          events.push("truncate_resolved");
          return NativeResponse.json({ ok: true });
        }
        if (url.pathname.endsWith("/info")) {
          return NativeResponse.json({
            version: "fixture",
            agents: {
              [chatBotId]: { description: "Fixture", capabilities: {} },
            },
            mode: "sse",
            telemetryDisabled: true,
          });
        }
        if (url.pathname.endsWith("/connect")) {
          return sse([
            { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
            { type: "MESSAGES_SNAPSHOT", messages: stored },
            { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
          ]);
        }
        if (/\/threads\/[^/]+\/messages$/.test(url.pathname)) {
          return NativeResponse.json({
            messages: stored,
            version: "v1",
            cursor: "c1",
            start: 0,
          });
        }
        if (url.pathname.endsWith("/commands")) {
          const payload = body as { input: RunAgentInput };
          submittedCommands.push(payload.input);
          events.push("commands_posted");
          return NativeResponse.json(
            {
              accepted: true,
              commandId: payload.input.messages.at(-1)?.id,
              runId: payload.input.runId,
            },
            { status: 202 },
          );
        }
        return NativeResponse.json({}, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    );

    try {
      const { view, queryClient } = await renderInRouter(
        <ConversationSessionProvider>
          <ChannelChat channel={channel} runtimeAgentId={chatBotId} />
        </ConversationSessionProvider>,
      );
      const user = userEvent.setup({ document: view.baseElement.ownerDocument });

      act(() => {
        requestComposerExpand();
      });
      const pill = await view.findByTestId("bot-core-pill", undefined, {
        timeout: 4000,
      });
      await view.findByText("上一轮旧回答", undefined, { timeout: 4000 });

      // 1. 点击「重新生成」进入挂起的 truncate 请求
      const regenBtn = await view.findByRole("button", { name: "重新生成" });
      await user.click(regenBtn);
      await waitFor(() => {
        expect(events).toContain("truncate_started");
      });

      // 2. 在 truncate 在途期间尝试切换核心，且 PUT 立即 500 失败并先于 truncate 完成
      await user.click(pill);
      const popover = await view.findByTestId("bot-core-popover");
      await user.click(
        within(popover).getByRole("menuitemradio", { name: /Codex/ }),
      );
      await waitFor(() => {
        expect(events).toContain("core_put_failed");
      });

      // 3. 放行 truncate -> 截断完成后必须感知到窗内失败的核心写入：
      //    (a) 严禁向旧引擎发出 /commands
      //    (b) 原始用户消息、旧回答与「重新生成」重试入口全部保留不丢失，并展示失败原因
      //    (c) 重发操作结束后失败追踪条目立即回收为 0
      act(() => {
        releaseTruncate?.();
      });
      await waitFor(
        () => {
          expect(events).toContain("truncate_resolved");
          expect(view.getByRole("button", { name: "重新生成" })).toBeTruthy();
          expect(view.baseElement.textContent).toContain("核心引擎切换未完成");
          expect(getTrackedBotCoreEntryCountForTest(queryClient)).toBe(0);
        },
        { timeout: 4000 },
      );
      expect(submittedCommands).toHaveLength(0);
      expect(view.getByText("重发测试问题")).toBeTruthy();
      expect(view.getByText("上一轮旧回答")).toBeTruthy();
    } finally {
      resetStoredSyncs();
    }
  });

  test("[C#2 端到端新会话首条消息] 建会话期间核心 PUT 先失败，ChannelChat 继承原接纳序号阻断旧核心、保留失败原因并回收追踪器", async () => {
    const chatBotId = "bot-new-seed-3";
    const channel: AgentChannel = {
      id: "ch-new-seed-3",
      name: "新会话移交",
      agentIds: [chatBotId],
      threadId: "th-new-seed-3",
      active: true,
      lastMessageAt: "2026-12-06T00:00:00.000Z",
    };
    const firstText = "新会话第一句测试";
    const options = makeOptions();
    const currentCore: BotCoreEngineStateView = {
      ...buildCoreState("default", options),
      agentId: chatBotId,
    };
    const submittedCommands: RunAgentInput[] = [];

    const sse = (items: unknown[]) =>
      new NativeResponse(
        items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );

    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
          "https://chisabot.test",
        );
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;

        if (url.pathname === "/api/agents") {
          return NativeResponse.json({
            agents: [{ ...BOT_PROFILE, id: chatBotId }],
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}`) {
          return NativeResponse.json({
            agent: { ...BOT_PROFILE, id: chatBotId },
          });
        }
        if (url.pathname === `/api/agents/${chatBotId}/core`) {
          return NativeResponse.json(currentCore);
        }
        if (url.pathname === `/api/agents/${chatBotId}/model`) {
          return NativeResponse.json({
            agentId: chatBotId,
            model: "m-1",
            overrideModel: null,
            defaultModel: "m-1",
            available: true,
            canManage: true,
          });
        }
        if (url.pathname === "/api/models") {
          return NativeResponse.json({
            models: [{ id: "m-1", label: "模型一", provider: "p" }],
          });
        }
        if (url.pathname === `/api/panels/${chatBotId}/authoring`) {
          return NativeResponse.json({ result: null });
        }
        if (url.pathname === `/api/plugins/for/${chatBotId}`) {
          return NativeResponse.json({ skills: [], tools: [] });
        }
        if (url.pathname.endsWith("/info")) {
          return NativeResponse.json({
            version: "fixture",
            agents: {
              [chatBotId]: { description: "Fixture", capabilities: {} },
            },
            mode: "sse",
            telemetryDisabled: true,
          });
        }
        if (url.pathname.endsWith("/connect")) {
          return sse([
            { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
            { type: "MESSAGES_SNAPSHOT", messages: [] },
            { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
          ]);
        }
        if (url.pathname.endsWith("/commands")) {
          const payload = body as { input: RunAgentInput };
          submittedCommands.push(payload.input);
          return NativeResponse.json(
            {
              accepted: true,
              commandId: payload.input.messages.at(-1)?.id,
              runId: payload.input.runId,
            },
            { status: 202 },
          );
        }
        return NativeResponse.json({}, { status: 404 });
      },
      { preconnect: originalFetch.preconnect },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    activeClients.push(queryClient);
    queryClient.setQueryData(agentKeys.detail(chatBotId), {
      ...BOT_PROFILE,
      id: chatBotId,
    });

    try {
      // 1. 模拟 /channel/new 建会话前建立接纳租约并移交首条消息
      const admission = beginBotCoreAdmission(queryClient, chatBotId);
      stashSeedBotCoreAdmission(queryClient, chatBotId, firstText, admission);
      stashFirstMessage(channel.id, firstText);

      // 2. 建会话期间核心切换 PUT 先行失败并结束（早于 ChannelChat 挂载）
      await trackBotCoreSave(
        queryClient,
        chatBotId,
        Promise.reject(new Error("模拟建会话期间核心切换失败")),
      ).catch(() => undefined);
      // 此时新会话移交租约仍在等待消费，失败记录必须保持存活
      expect(getTrackedBotCoreEntryCountForTest(queryClient)).toBe(1);

      // 3. 挂载 ChannelChat 消费首条消息 -> 必须命中原接纳租约阻断 /commands 并展示失败原因
      const rootRoute = createRootRoute({
        component: () => (
          <>
            <Outlet />
            <Toaster />
          </>
        ),
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => (
          <ConversationSessionProvider>
            <ChannelChat channel={channel} runtimeAgentId={chatBotId} />
          </ConversationSessionProvider>
        ),
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([indexRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await act(async () => {
        await router.load();
      });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router as never} />
        </QueryClientProvider>,
      );

      await waitFor(
        () => {
          expect(view.baseElement.textContent).toContain("模拟建会话期间核心切换失败");
        },
        { timeout: 4000 },
      );
      expect(submittedCommands).toHaveLength(0);
      // 首条消息接纳结束后，失败记录与追踪条目立即回收为 0
      await waitFor(() => {
        expect(getTrackedBotCoreEntryCountForTest(queryClient)).toBe(0);
      });
    } finally {
      resetStoredSyncs();
    }
  });

  test("[NIT] 无活动发送/重发时核心写入失败后追踪条目立即回收，不长驻内存", async () => {
    harness.failCorePut = true;
    const { view, queryClient } = await renderInRouter(
      <BotCorePill agentId={BOT_ID} />,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    const pill = await view.findByTestId("bot-core-pill");
    await user.click(pill);
    const popover = await view.findByTestId("bot-core-popover");
    await user.click(
      within(popover).getByRole("menuitemradio", { name: /Codex/ }),
    );

    await waitFor(() => {
      expect(harness.corePuts).toHaveLength(1);
      expect(getTrackedBotCoreEntryCountForTest(queryClient)).toBe(0);
    });
  });
});
