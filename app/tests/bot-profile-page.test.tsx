import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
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
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentDialog } from "@/components/agents/agent-dialog";
import { BotProfilePage } from "@/components/bot-profile/profile";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  BUILTIN_DSH_TARGET_ID,
  type CoreEngineTarget,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import type { BotAgentGrantState } from "@/lib/local-agents";
import { settleReactWork } from "./settle-react-work";

/**
 * 机器人资料页（DESIGN.md §47）：页头三个主操作；资料 / 运行两张卡；没有任务就没有任务分区；
 * 「编辑」就地改、一次保存、一律私有；没有旧页面的空话和英文残留。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const AGENT: AgentProfile = {
  id: "bot-1",
  name: "写作助手",
  title: "帮我改稿",
  roleDescription: "你帮我修改文章，语气克制。",
  avatarSeed: "bot-1",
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

const originalFetch = global.fetch;
let writes: { request: string; body: Record<string, unknown> }[] = [];
let mockCoreState: BotCoreEngineStateView | null = null;
let mockGrantState: BotAgentGrantState | null = null;
let holdCoreGet = false;
let releaseCoreGet: (() => void) | undefined;
let failCoreGet = false;

function makeProfileCoreOptions(workspaceMissing = false): UnifiedEngineCatalogItem[] {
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
      boundBotCount: 2,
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
      name: "Codex 自定义网关",
      description: "OpenAI Codex CLI",
      instanceId: "inst-codex",
      slug: "codex-gateway",
      environmentId: "dev-pc-1",
      environmentName: "办公台式机",
      environmentOnline: true,
      version: "0.98.0",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex_gateway",
      isDefaultCore: false,
      boundBotCount: 1,
      modelMode: "provider_managed",
      providerModelLabel: "gpt-5.2-codex",
      readiness: workspaceMissing
        ? {
            status: "degraded",
            ready: false,
            code: "core_workspace_required",
            message: "运行环境「办公台式机」尚未授权可用工作区文件夹。",
            action: "configure_workspace",
          }
        : {
            status: "ready",
            ready: true,
            message: "已认证 · API Key",
          },
    },
  ];
}

function buildProfileCoreState(
  configuredTarget: CoreEngineTarget,
  options = makeProfileCoreOptions(),
): BotCoreEngineStateView {
  const effectiveTarget = configuredTarget === "default" ? "dsh" : configuredTarget;
  const active = options.find((o) => o.target === effectiveTarget) ?? options[0]!;
  return {
    agentId: AGENT.id,
    available: true,
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget,
    resolvedSource: configuredTarget === "default" ? "deployment_default" : "user_bot_override",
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

beforeEach(() => {
  writes = [];
  mockCoreState = null;
  mockGrantState = null;
  holdCoreGet = false;
  releaseCoreGet = undefined;
  failCoreGet = false;
  resetToastsForTest();
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (method !== "GET") writes.push({ request: `${method} ${path}`, body });
      if (path.endsWith("/lifecycle")) return Response.json({ lifecycle: { paused: false, notify: "all" }, paused: false, notify: "all" });
      if (path.endsWith("/activity")) return Response.json({ activity: { inProgress: [], scheduled: [], completed: [] }, inProgress: [], scheduled: [], completed: [] });
      if (path.endsWith("/model")) return Response.json({ agentId: AGENT.id, model: "m-1", overrideModel: null, defaultModel: "m-1", available: true, canManage: true });
      if (path.endsWith("/library")) return Response.json({ files: [], limit: 20, maxFileBytes: 20 * 1024 * 1024 });
      if (path.includes("/models")) return Response.json({ models: [{ id: "m-1", label: "模型一", provider: "p" }] });
      if (path === `/api/agents/${AGENT.id}/core`) {
        if (method === "PUT" && mockCoreState) {
          const target = (body?.target ?? "default") as CoreEngineTarget;
          mockCoreState = buildProfileCoreState(target, mockCoreState.options);
          return Response.json(mockCoreState);
        }
        if (holdCoreGet) {
          await new Promise<void>((resolve) => {
            releaseCoreGet = resolve;
          });
        }
        if (failCoreGet) {
          return Response.json({ error: "核心详情不可用" }, { status: 500 });
        }
        return Response.json(mockCoreState ?? {});
      }
      if (path === `/api/local-agents/bots/${AGENT.id}/grants`) {
        if (method === "PUT" && mockGrantState) {
          mockGrantState = {
            ...mockGrantState,
            grant: { ...mockGrantState.grant, ...body },
          };
          return Response.json({ grant: mockGrantState.grant });
        }
        return Response.json(mockGrantState ?? {});
      }
      if (path.endsWith("/default-workspace") && method === "POST") {
        if (mockCoreState) {
          mockCoreState = buildProfileCoreState(
            mockCoreState.configuredTarget,
            makeProfileCoreOptions(false),
          );
        }
        return Response.json({
          ok: true,
          workspaceRoot: "C:\\ChisaBot\\workspaces\\default",
          settings: { deviceId: "dev-pc-1", workspaceRoots: ["C:\\ChisaBot\\workspaces\\default"] },
        });
      }
      if (path === `/api/agents/${AGENT.id}` && method === "PATCH") return Response.json({ agent: { ...AGENT, ...body } });
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
  resetToastsForTest();
});

async function draw(agentOverride: AgentProfile = AGENT) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(agentKeys.detail(agentOverride.id), agentOverride);
  const root = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <Toaster />
      </>
    ),
  });
  const page = createRoute({ getParentRoute: () => root, path: "/", component: () => <BotProfilePage agent={agentOverride} /> });
  const providers = createRoute({ getParentRoute: () => root, path: "/settings/agent-providers", component: () => <div>提供方页</div> });
  const bots = createRoute({ getParentRoute: () => root, path: "/bots", component: () => <div>机器人列表</div> });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([page, providers, bots]),
  });
  await act(async () => {
    await router.load();
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("compact header with the three primary actions, two cards, no filler", async () => {
  const view = await draw();
  expect(await view.findByRole("heading", { name: AGENT.name })).toBeTruthy();
  expect(view.getByRole("button", { name: /开始聊天/ })).toBeTruthy();
  expect(view.getByRole("button", { name: /编辑/ })).toBeTruthy();
  expect(view.getByRole("button", { name: "删除机器人" })).toBeTruthy();
  expect(view.getByText("资料")).toBeTruthy();
  expect(view.getByText("运行")).toBeTruthy();
  const text = document.body.textContent ?? "";
  for (const gone of ["这个机器人为您做什么", "已暂停，轻点以恢复", "Nothing", "更新发到哪里", "更新去哪里", "暂无计划任务", "公开"]) {
    expect(text.includes(gone)).toBe(false);
  }
  // 没有任务 → 没有任务分区
  expect(view.queryByText("任务")).toBeNull();
});

test("编辑 edits in place and saves once, private", async () => {
  const view = await draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByRole("button", { name: /编辑/ }));
  const name = view.getByDisplayValue(AGENT.name);
  await user.clear(name);
  await user.type(name, "改稿助手");
  await act(async () => {
    await user.click(view.getByRole("button", { name: /保存/ }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const patches = writes.filter((w) => w.request === `PATCH /api/agents/${AGENT.id}`);
  expect(patches.length).toBe(1);
  expect(patches[0]?.body).toMatchObject({
    name: "改稿助手",
    title: AGENT.title,
    roleDescription: AGENT.roleDescription,
    visibility: "private",
    endpoint: "",
  });
});

test("StatusLine 展示核心徽标，RunCard 首位挂载 BotCoreSelector，正文挂载升级版派任务子代理区", async () => {
  mockCoreState = buildProfileCoreState("default");
  mockGrantState = {
    grant: {
      botId: AGENT.id,
      mode: "selected",
      instanceIds: [BUILTIN_DSH_TARGET_ID, "inst-codex"],
      exposeNamedTools: true,
      allowNestedSubagents: true,
      maxDepth: 3,
      updatedAt: "2026-12-06T00:00:00.000Z",
    },
    instances: [],
    targets: [
      {
        id: BUILTIN_DSH_TARGET_ID,
        slug: "dsh",
        kind: "native",
        driver: "dsh",
        name: "DSH 执行内核",
        description: "内置深度研究子代理",
        environmentId: "builtin",
        environmentName: "ChisaBot 内核",
        environmentOnline: true,
        enabled: true,
        exposeAsTool: true,
        toolName: "agent_dsh",
        version: "0.2.2",
        isCurrentBotCore: true,
      },
      {
        id: "inst-codex",
        slug: "codex-gateway",
        kind: "instance",
        driver: "codex",
        name: "Codex 自定义网关",
        description: "代码实现子代理",
        environmentId: "dev-pc-1",
        environmentName: "办公台式机",
        environmentOnline: true,
        enabled: true,
        exposeAsTool: true,
        toolName: "agent_codex_gateway",
        version: "0.98.0",
        isCurrentBotCore: false,
      },
    ],
  };

  const view = await draw();
  const coreBadge = await view.findByTestId("profile-core-badge");
  expect(coreBadge.textContent).toContain("核心：DSH 执行内核");

  // RunCard 首位为「核心引擎」，次位为「模型」（chisabot_catalog 模式正常显示 BotModelSelector）
  const runHeading = view.getByRole("heading", { name: "运行" });
  const runSection = runHeading.closest("section")!;
  const rowTitles = [...runSection.querySelectorAll(".sg-srow-t")].map((el) =>
    el.textContent?.trim(),
  );
  expect(rowTitles[0]).toBe("核心引擎");
  expect(rowTitles[1]).toBe("模型");
  expect(within(runSection).getByTestId("bot-core-selector")).toBeTruthy();
  expect(
    within(runSection).getByRole("combobox", { name: "模型选择" }),
  ).toBeTruthy();

  // 正文挂载「派任务子代理」并渲染 DSH 防自循环徽章 + 管理提供方跳转
  const subSection = view
    .getByRole("heading", { name: "派任务子代理" })
    .closest("section")!;
  const manageBtn = within(subSection).getByRole("button", {
    name: /管理提供方/,
  });
  expect(manageBtn.tagName).toBe("A");
  expect(manageBtn.getAttribute("href")).toBe("/settings/agent-providers");
  await waitFor(() => {
    expect(subSection.textContent).toContain("DSH 执行内核");
    expect(subSection.textContent).toContain("agent_dsh");
    expect(subSection.textContent).toContain("当前核心 · 自动防自循环");
    expect(subSection.textContent).toContain("Codex 自定义网关");
  });
});

test("切换为外部核心（provider_managed）后，StatusLine 与「模型」行智能联动为提供方模型胶囊与跳转入口", async () => {
  mockCoreState = buildProfileCoreState("instance:inst-codex");
  const view = await draw();

  const coreBadge = await view.findByTestId("profile-core-badge");
  expect(coreBadge.textContent).toContain("核心：Codex 自定义网关");

  // 页头状态行显示实例模型而非生硬“外部机器人”
  const statusLine = coreBadge.closest(".bp-status")!;
  expect(statusLine.textContent).toContain("gpt-5.2-codex");
  expect(statusLine.textContent).not.toContain("外部机器人");

  // RunCard「模型」行渲染提供方模型胶囊 + 去提供方配置 → 链接，不渲染 ChisaBot 模型下拉框
  const managedRow = await view.findByTestId("bot-model-provider-managed");
  expect(managedRow.textContent).toContain("gpt-5.2-codex");
  const cfgLink = within(managedRow).getByRole("button", {
    name: "去提供方配置 →",
  });
  expect(cfgLink.tagName).toBe("A");
  expect(cfgLink.getAttribute("href")).toBe("/settings/agent-providers");
  expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();
});

test("资料页绑定缺工作区核心时页顶展示 fail-closed 告警并支持一键授权默认工作区", async () => {
  mockCoreState = buildProfileCoreState(
    "instance:inst-codex",
    makeProfileCoreOptions(true),
  );
  const view = await draw();
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  const alert = await view.findByTestId("bot-core-readiness-alert");
  expect(alert.getAttribute("role")).toBe("alert");
  expect(alert.textContent).toContain("core_workspace_required");
  expect(alert.textContent).toContain("fail-closed");

  await user.click(within(alert).getByTestId("bot-core-authorize-workspace"));
  await waitFor(() => {
    expect(
      writes.some((w) => w.request === "POST /api/local-agents/environments/dev-pc-1/default-workspace"),
    ).toBe(true);
    expect(view.queryByTestId("bot-core-readiness-alert")).toBeNull();
  });
});

test("desktop-local 真实 DTO 形态（builtIn=false, endpoint=null）仍完整渲染核心徽标、核心选择器与派任务子代理区", async () => {
  mockCoreState = buildProfileCoreState("default");
  mockGrantState = {
    grant: {
      botId: AGENT.id,
      mode: "selected",
      instanceIds: [BUILTIN_DSH_TARGET_ID],
      exposeNamedTools: true,
      allowNestedSubagents: true,
      maxDepth: 3,
      updatedAt: "2026-12-06T00:00:00.000Z",
    },
    instances: [],
    targets: [
      {
        id: BUILTIN_DSH_TARGET_ID,
        slug: "dsh",
        kind: "native",
        driver: "dsh",
        name: "DSH 执行内核",
        description: "内置深度研究子代理",
        environmentId: "builtin",
        environmentName: "ChisaBot 内核",
        environmentOnline: true,
        enabled: true,
        exposeAsTool: true,
        toolName: "agent_dsh",
        version: "0.2.2",
        isCurrentBotCore: true,
      },
    ],
  };

  const desktopLocalAgent: AgentProfile = {
    ...AGENT,
    builtIn: false,
    endpoint: null,
  };
  const view = await draw(desktopLocalAgent);

  const coreBadge = await view.findByTestId("profile-core-badge");
  expect(coreBadge.textContent).toContain("核心：DSH 执行内核");

  const coreSelector = await view.findByTestId("bot-core-selector");
  expect(coreSelector.textContent).toContain("跟随全局默认（DSH 执行内核）");

  const subSection = await view.findByTestId("bot-subagents-section");
  await waitFor(() => {
    expect(subSection.textContent).toContain("DSH 执行内核");
    expect(subSection.textContent).toContain("agent_dsh");
    expect(subSection.textContent).toContain("当前核心 · 自动防自循环");
  });
});

test("[C#7] 已知由提供方管理的 Bot 在 /core 加载中与失败时均不回落挂载目录模型选择器（资料页 + AgentDialog）", async () => {
  const externalCoreAgent: AgentProfile = {
    ...AGENT,
    coreEngine: {
      configuredTarget: "instance:inst-codex",
      effectiveTarget: "instance:inst-codex",
      effectiveName: "Codex 自定义网关",
      effectiveDriver: "codex",
      modelMode: "provider_managed",
      readinessStatus: "ready",
    },
  };
  holdCoreGet = true;
  failCoreGet = true;

  // 1. BotProfilePage 在 /core 加载中 -> 立即基于 coreEngine 摘要展示「由提供方管理」，不渲染 BotModelSelector
  const view = await draw(externalCoreAgent);
  const managedRow = await view.findByTestId("bot-model-provider-managed");
  expect(managedRow.textContent).toContain("由提供方管理");
  expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();

  // 2. 放行失败响应 -> 依然维持提供方管理态，绝不回落挂载目录模型选择器
  await act(async () => {
    releaseCoreGet?.();
  });
  await waitFor(() => {
    expect(view.getByTestId("bot-model-provider-managed")).toBeTruthy();
    expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();
  });
  await act(async () => cleanup());

  // 3. AgentDialog 在 /core 失败时同样消费 profile.coreEngine 摘要，不挂载目录模型选择器
  holdCoreGet = false;
  failCoreGet = true;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(agentKeys.detail(externalCoreAgent.id), externalCoreAgent);
  const root = createRootRoute({ component: () => <Outlet /> });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <AgentDialog agentId={externalCoreAgent.id} onClose={() => {}} open />
    ),
  });
  const providers = createRoute({
    getParentRoute: () => root,
    path: "/settings/agent-providers",
    component: () => <div>提供方页</div>,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([page, providers]),
  });
  await act(async () => {
    await router.load();
  });
  const dialogView = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const dialogManaged = await dialogView.findByTestId(
    "agent-dialog-model-provider-managed",
  );
  expect(dialogManaged.textContent).toContain("由提供方管理");
  expect(dialogView.queryByRole("combobox", { name: "模型选择" })).toBeNull();
});

test("[C#7] 缺摘要的本地受管 Bot 在 /core 加载与失败时显式展示加载/错误态，点击重新加载可恢复", async () => {
  holdCoreGet = true;
  failCoreGet = true;

  const view = await draw();
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  // 加载中显式展示加载态，不提前挂载目录模型选择器
  expect(await view.findByTestId("bot-model-mode-loading")).toBeTruthy();
  expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();

  // 放行失败响应 -> 显式展示可重新加载的错误态（按钮名用「重新加载」避免与任务重试冲突）
  await act(async () => {
    releaseCoreGet?.();
  });
  const errorBox = await view.findByTestId("bot-model-mode-error");
  expect(errorBox.textContent).toContain("暂无法确认模型配置");
  expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();

  // 恢复后点击重新加载 -> 正确解析为目录模型选择器
  holdCoreGet = false;
  failCoreGet = false;
  mockCoreState = buildProfileCoreState("default");
  await user.click(within(errorBox).getByRole("button", { name: "重新加载" }));

  await waitFor(() => {
    expect(view.getByRole("combobox", { name: "模型选择" })).toBeTruthy();
  });
});

test("[C#7] 旧 dsh 缓存与刷新后的 provider_managed 摘要并存且 /core 重读失败时，资料页与 AgentDialog 绝不误挂目录模型选择器", async () => {
  const staleDshCore = buildProfileCoreState("default");
  const refreshedExternalAgent: AgentProfile = {
    ...AGENT,
    coreEngine: {
      configuredTarget: "instance:inst-codex",
      effectiveTarget: "instance:inst-codex",
      effectiveName: "Codex 自定义网关",
      effectiveDriver: "codex",
      modelMode: "provider_managed",
      readinessStatus: "ready",
    },
  };

  // 1. BotProfilePage：先填充旧 dsh 详情缓存，再让 /core 重读失败同时传入已刷新为 provider_managed 的 agent DTO
  mockCoreState = staleDshCore;
  failCoreGet = true;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(agentCoreKeys.bot(AGENT.id), staleDshCore);
  queryClient.setQueryData(agentKeys.detail(AGENT.id), refreshedExternalAgent);

  const root = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <Toaster />
      </>
    ),
  });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <BotProfilePage agent={refreshedExternalAgent} />,
  });
  const providers = createRoute({
    getParentRoute: () => root,
    path: "/settings/agent-providers",
    component: () => <div>提供方页</div>,
  });
  const bots = createRoute({
    getParentRoute: () => root,
    path: "/bots",
    component: () => <div>机器人列表</div>,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([page, providers, bots]),
  });
  await act(async () => {
    await router.load();
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );

  // 触发失效重读 -> /core 返回 500，缓存仍保留旧 dsh，但必须让位于已刷新的 provider_managed 摘要
  await act(async () => {
    await queryClient.invalidateQueries({
      queryKey: agentCoreKeys.bot(AGENT.id),
    });
  });

  await waitFor(() => {
    expect(view.getByTestId("profile-core-badge").textContent).toContain(
      "核心：Codex 自定义网关",
    );
    expect(view.getByTestId("bot-model-provider-managed").textContent).toContain(
      "由提供方管理",
    );
    expect(view.queryByRole("combobox", { name: "模型选择" })).toBeNull();
  });
  await act(async () => cleanup());

  // 2. AgentDialog：同样存在旧 dsh 缓存 + 刷新后 provider_managed DTO + /core 重读失败
  const dialogClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  dialogClient.setQueryData(agentCoreKeys.bot(AGENT.id), staleDshCore);
  dialogClient.setQueryData(agentKeys.detail(AGENT.id), refreshedExternalAgent);
  const dialogRoot = createRootRoute({ component: () => <Outlet /> });
  const dialogPage = createRoute({
    getParentRoute: () => dialogRoot,
    path: "/",
    component: () => (
      <AgentDialog agentId={AGENT.id} onClose={() => {}} open />
    ),
  });
  const dialogProviders = createRoute({
    getParentRoute: () => dialogRoot,
    path: "/settings/agent-providers",
    component: () => <div>提供方页</div>,
  });
  const dialogRouter = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: dialogRoot.addChildren([dialogPage, dialogProviders]),
  });
  await act(async () => {
    await dialogRouter.load();
  });
  const dialogView = render(
    <QueryClientProvider client={dialogClient}>
      <RouterProvider router={dialogRouter as never} />
    </QueryClientProvider>,
  );
  await act(async () => {
    await dialogClient.invalidateQueries({
      queryKey: agentCoreKeys.bot(AGENT.id),
    });
  });

  await waitFor(() => {
    expect(
      dialogView.getByTestId("agent-dialog-model-provider-managed").textContent,
    ).toContain("由提供方管理");
    expect(dialogView.queryByRole("combobox", { name: "模型选择" })).toBeNull();
  });
  await act(async () => cleanup());

  // 3. 仅有旧 dsh 缓存、无摘要且 /core 重读失败 -> 进入可重新加载的未知态而非盲信旧缓存
  const unknownClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  unknownClient.setQueryData(agentCoreKeys.bot(AGENT.id), staleDshCore);
  unknownClient.setQueryData(agentKeys.detail(AGENT.id), AGENT);
  const uRoot = createRootRoute({ component: () => <Outlet /> });
  const uPage = createRoute({
    getParentRoute: () => uRoot,
    path: "/",
    component: () => <BotProfilePage agent={AGENT} />,
  });
  const uProviders = createRoute({
    getParentRoute: () => uRoot,
    path: "/settings/agent-providers",
    component: () => <div>提供方页</div>,
  });
  const uBots = createRoute({
    getParentRoute: () => uRoot,
    path: "/bots",
    component: () => <div>机器人列表</div>,
  });
  const uRouter = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: uRoot.addChildren([uPage, uProviders, uBots]),
  });
  await act(async () => {
    await uRouter.load();
  });
  const uView = render(
    <QueryClientProvider client={unknownClient}>
      <RouterProvider router={uRouter as never} />
    </QueryClientProvider>,
  );
  await act(async () => {
    await unknownClient.invalidateQueries({
      queryKey: agentCoreKeys.bot(AGENT.id),
    });
  });

  await waitFor(() => {
    expect(uView.getByTestId("bot-model-mode-error")).toBeTruthy();
    expect(uView.queryByRole("combobox", { name: "模型选择" })).toBeNull();
  });
});
