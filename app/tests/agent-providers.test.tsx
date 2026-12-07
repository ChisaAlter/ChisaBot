import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AgentProvidersPage,
  describeInstanceStatus,
  InstanceDetailPane,
  isCreatableProviderDriver,
} from "@/components/agent-providers/agent-providers-page";
import { AntigravityManagedCard } from "@/components/agent-providers/antigravity-managed-card";
import { ScheduleEditDialog } from "@/components/schedules/edit-dialog";
import { formatExecutorLabel } from "@/components/task-center/labels";
import { resetToastsForTest, toast } from "@/components/ui/toast";
import {
  authorizeDefaultWorkspaceMutationOptions,
  getPendingResourceWriteCountForTest,
  saveBotCoreMutationOptions,
  saveEnvironmentSettingsMutationOptions,
  saveGlobalAgentCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  AGENT_CORE_SYNC_CHANNEL,
  agentCoreKeys,
  type BotCoreEngineStateView,
  broadcastAgentCoreChange,
  type GlobalAgentCoreSettingsView,
  getLastAgentCoreSyncError,
  globalAgentCoreQueryOptions,
  resetAgentCoreSyncDiagnostics,
} from "@/lib/agent-core/queries";
import { authKeys } from "@/lib/auth/keys";
import {
  localAgentDrawsCard,
  taskIdOf,
} from "@/lib/conversations/local-agent-tool";
import {
  getCardCheck,
  isSubagentRunToolName,
  pickToolRenderer,
  registeredCardChecks,
  type ToolRenderer,
  unfinishedToolText,
} from "@/lib/conversations/tool-renderers";
import {
  type AntigravityInstallJobView,
  type AntigravityLoginSessionView,
  type AntigravityRuntimeState,
  type EnvironmentSettingsState,
  environmentSettingsQueryOptions,
  localAgentKeys,
  saveBotAgentGrantState,
} from "@/lib/local-agents";
import { editFormOf, editPatchOf } from "@/lib/schedule-edit";
import { findEntry, SETTINGS_PAGES } from "@/lib/settings/registry";
import {
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentEnvironmentSummary,
  type AgentInstanceView,
} from "../../shared/agent-providers";
import {
  defaultAgentSettings,
  type DetectedAgent,
} from "../../shared/local-agents";
import type { ScheduleView } from "../../shared/schedules";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const sampleInstance: AgentInstanceView = {
  id: "inst-codex-personal",
  slug: "codex-personal",
  environmentId: "server",
  environmentName: "服务器本机",
  environmentOnline: true,
  driver: "codex",
  name: "Codex 个人号",
  description: "负责后端重构与单测修复",
  enabled: true,
  exposeAsTool: true,
  toolName: "agent_codex_personal",
  isDefaultSeed: false,
  sortOrder: 0,
  config: {
    commandPath: "codex",
    homePath: "~/.codex",
    shadowHomePath: "~/.codex-t3/personal",
  },
  envVars: [
    { name: "OPENAI_API_KEY", value: "", sensitive: true, hasValue: true },
  ],
  probe: {
    status: "available",
    version: "0.118.0",
    resolvedPath: "/usr/local/bin/codex",
    authenticated: true,
    authLabel: "已认证",
    message: null,
    checkedAt: "2026-11-11T10:00:00.000Z",
  },
  createdAt: "2026-11-11T10:00:00.000Z",
  updatedAt: "2026-11-11T10:00:00.000Z",
};

const providerPcEnvironment: AgentEnvironmentSummary = {
  id: "env-pc-1",
  name: "办公电脑",
  kind: "device",
  online: true,
  platform: "linux",
  profile: "workspace",
  isolation: "worktree",
  network: true,
  workspaceRoots: ["/home/u/code"],
  detectedAt: "2026-11-24T10:00:00.000Z",
  instanceCount: 0,
  enabledCount: 0,
};

const providerServerEnvironment: AgentEnvironmentSummary = {
  ...providerPcEnvironment,
  id: "server",
  name: "服务器本机",
  kind: "server",
  workspaceRoots: [],
};

function deviceProviderInstance(
  overrides: Partial<AgentInstanceView>,
): AgentInstanceView {
  return {
    ...sampleInstance,
    environmentId: providerPcEnvironment.id,
    environmentName: providerPcEnvironment.name,
    config: {},
    envVars: [],
    probe: null,
    ...overrides,
  };
}

function providersPageClient(options: {
  instances: AgentInstanceView[];
  detected: DetectedAgent[];
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "u1@chisabot.test",
    name: "测试用户",
    role: "user",
    onboarding: null,
  });
  const environments = [providerServerEnvironment, providerPcEnvironment];
  queryClient.setQueryData(localAgentKeys.environments(), environments);
  queryClient.setQueryData(
    localAgentKeys.instances(providerPcEnvironment.id),
    options.instances,
  );
  const settings = {
    ...defaultAgentSettings(providerPcEnvironment.id),
    workspaceRoots: providerPcEnvironment.workspaceRoots,
    detected: {
      agents: options.detected,
      sandboxes: {},
      platform: "linux",
      checkedAt: "2026-11-24T10:00:00.000Z",
    },
  };
  queryClient.setQueryData(
    localAgentKeys.environmentSettings(providerPcEnvironment.id),
    {
      settings,
      effectiveRoots: providerPcEnvironment.workspaceRoots,
      envRoots: [],
      online: true,
      tasks: [],
    },
  );
  return queryClient;
}

function renderProvidersPage(queryClient: QueryClient) {
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: ["/settings/agent-providers"],
    }),
    routeTree: createRootRoute({ component: () => <AgentProvidersPage /> }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("agent providers page detection / configuration boundary", () => {
  test("paired-device detected Codex appears only in the unconfigured detection section and filters out native builtin", async () => {
    const queryClient = providersPageClient({
      instances: [],
      detected: [
        { kind: "builtin", version: "0.1.216", path: "" },
        { kind: "codex", version: "0.118.0", path: "/usr/local/bin/codex" },
      ],
    });
    const view = renderProvidersPage(queryClient);

    expect(await view.findByText("检测到的命令行工具（未配置）")).toBeDefined();
    expect(view.getByText("已配对电脑")).toBeDefined();
    expect(view.getByText("Codex CLI")).toBeDefined();
    expect(view.queryByText(/内置运行时在此环境可用/)).toBeNull();
    expect(view.getByText("未配置")).toBeDefined();
    expect(view.getByText(/它们不是已配置的智能体提供方实例/)).toBeDefined();
    expect(
      view.getByText(/不会出现在子代理列表，也不会作为机器人工具调用/),
    ).toBeDefined();
    expect(view.getByRole("button", { name: "添加为实例" })).toBeDefined();
    expect(view.queryByRole("switch", { name: /启用/ })).toBeNull();
    expect(view.getByText(/当前环境还没有智能体实例/)).toBeDefined();
    queryClient.clear();
  });

  test("adding a detection creates a disabled unexposed configured instance", async () => {
    const queryClient = providersPageClient({
      instances: [],
      detected: [
        { kind: "codex", version: "0.118.0", path: "/usr/local/bin/codex" },
      ],
    });
    let createdInstance: AgentInstanceView | null = null;
    const posts: Array<Record<string, unknown>> = [];
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url === "/api/local-agents/instances" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          posts.push(body);
          createdInstance = deviceProviderInstance({
            id: "inst-added-codex",
            slug: String(body.slug ?? "codex"),
            driver: "codex",
            name: String(body.name ?? "Codex"),
            description: String(body.description ?? ""),
            enabled: body.enabled === true,
            exposeAsTool: body.exposeAsTool === true,
            toolName: "agent_codex",
            isDefaultSeed: false,
            config:
              body.config && typeof body.config === "object"
                ? (body.config as AgentInstanceView["config"])
                : {},
          });
          return Response.json({ instance: createdInstance }, { status: 201 });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({
            instances: createdInstance ? [createdInstance] : [],
          });
        }
        if (url.startsWith("/api/local-agents/environments/settings")) {
          throw new Error(`unexpected settings URL shape: ${url}`);
        }
        if (
          url ===
          `/api/local-agents/environments/${providerPcEnvironment.id}/settings`
        ) {
          const settings = {
            ...defaultAgentSettings(providerPcEnvironment.id),
            detected: {
              agents: [
                {
                  kind: "codex",
                  version: "0.118.0",
                  path: "/usr/local/bin/codex",
                },
              ],
              sandboxes: {},
              platform: "linux",
              checkedAt: "2026-11-24T10:00:00.000Z",
            },
          };
          return Response.json({
            settings,
            effectiveRoots: [],
            envRoots: [],
            online: true,
            tasks: [],
          });
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        throw new Error(`unexpected request: ${method} ${url}`);
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);
      await user.click(await view.findByRole("button", { name: "添加为实例" }));

      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({
        environmentId: providerPcEnvironment.id,
        driver: "codex",
        enabled: false,
        exposeAsTool: false,
        config: { commandPath: "/usr/local/bin/codex" },
      });
      await waitFor(() =>
        expect(view.queryByText("检测到的命令行工具（未配置）")).toBeNull(),
      );
      expect(view.getAllByText("Codex").length).toBeGreaterThan(0);
      expect(view.getByRole("switch", { name: "启用 Codex" })).toBeDefined();
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("configured instances stay in the provider list and enabled legacy seeds show their detection origin", async () => {
    const configured = deviceProviderInstance({
      id: "inst-configured-codex",
      slug: "codex-work",
      name: "工作 Codex",
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_codex_work",
      isDefaultSeed: false,
      probe: {
        status: "available",
        version: "0.118.0",
        resolvedPath: "/usr/local/bin/codex",
        authenticated: true,
        authLabel: "已认证",
        message: null,
        checkedAt: "2026-11-24T10:00:00.000Z",
      },
    });
    const legacySeed = deviceProviderInstance({
      id: "inst-legacy-claude",
      slug: "claude",
      driver: "claude",
      name: "Claude Code",
      enabled: true,
      exposeAsTool: true,
      toolName: "agent_claude",
      isDefaultSeed: true,
      probe: {
        status: "available",
        version: "2.1.0",
        resolvedPath: "/usr/local/bin/claude",
        authenticated: null,
        authLabel: "已检测",
        message: "可用",
        checkedAt: "2026-11-24T10:00:00.000Z",
      },
    });
    const queryClient = providersPageClient({
      instances: [configured, legacySeed],
      detected: [
        { kind: "codex", version: "0.118.0", path: "/usr/local/bin/codex" },
        { kind: "claude", version: "2.1.0", path: "/usr/local/bin/claude" },
      ],
    });
    const view = renderProvidersPage(queryClient);

    expect((await view.findAllByText("工作 Codex")).length).toBeGreaterThan(0);
    expect(view.getByText("Claude Code")).toBeDefined();
    expect(view.getAllByText("来自本机检测").length).toBeGreaterThan(0);
    expect(view.getAllByText("已检测到，未完成认证").length).toBeGreaterThan(0);
    expect(view.queryByText("检测到的命令行工具（未配置）")).toBeNull();
    expect(view.getByRole("switch", { name: "启用 工作 Codex" })).toBeDefined();
    expect(
      view.getByRole("switch", { name: "启用 Claude Code" }),
    ).toBeDefined();
    queryClient.clear();
  });
});

describe("subagent tool renderers & card checks", () => {
  test("recognizes device_agent_run, subagent_run, and dynamic agent_<slug> tools", () => {
    expect(isSubagentRunToolName("device_agent_run")).toBe(true);
    expect(isSubagentRunToolName("subagent_run")).toBe(true);
    expect(isSubagentRunToolName("agent_codex_personal")).toBe(true);
    expect(isSubagentRunToolName("agent_codex-personal")).toBe(true);
    expect(isSubagentRunToolName("agent_")).toBe(false);
    expect(isSubagentRunToolName("subagent_list")).toBe(false);
    expect(isSubagentRunToolName("computer_click")).toBe(false);
  });

  test("pickToolRenderer and getCardCheck match dynamic agent_<slug> tools", () => {
    const dummyRenderer: ToolRenderer = {
      name: "device_agent_run",
      match: isSubagentRunToolName,
      render: () => null,
    };
    expect(pickToolRenderer([dummyRenderer], "agent_codex_personal")).toBe(
      dummyRenderer,
    );
    expect(pickToolRenderer([dummyRenderer], "subagent_run")).toBe(
      dummyRenderer,
    );
    expect(pickToolRenderer([dummyRenderer], "other_tool")).toBeUndefined();

    expect(localAgentDrawsCard).toBeDefined();
    const check = getCardCheck(registeredCardChecks, "agent_codex_personal");
    expect(check).toBeDefined();
    expect(
      check?.({
        args: JSON.stringify({ task: "fix bug" }),
        result: JSON.stringify({
          ok: true,
          taskId: "12345678-1234-1234-1234-123456789abc",
        }),
      }),
    ).toBe(true);
    expect(
      check?.({
        args: JSON.stringify({ task: "fix bug" }),
        result: JSON.stringify({ ok: false, error: "denied" }),
      }),
    ).toBe(false);
    expect(
      taskIdOf(
        JSON.stringify({
          taskId: "12345678-1234-1234-1234-123456789abc",
        }),
      ),
    ).toBe("12345678-1234-1234-1234-123456789abc");
  });

  test("unfinishedToolText formats subagent_run and agent_<slug> nicely", () => {
    expect(unfinishedToolText("agent_codex_personal")).toBe(
      "交给子代理没有完成",
    );
    expect(unfinishedToolText("subagent_run")).toBe("交给子代理没有完成");
  });
});

describe("settings registry & task-center executor labels", () => {
  test("agent-providers page is registered under devices group with searchable items", () => {
    const page = SETTINGS_PAGES.find((p) => p.id === "agent-providers");
    expect(page).toBeDefined();
    expect(page?.title).toBe("智能体提供方");
    expect(page?.to).toBe("/settings/agent-providers");
    expect(findEntry("agent-providers.agent-provider-env")?.item?.title).toBe(
      "提供方环境变量与工作区边界",
    );
  });

  test("formatExecutorLabel maps bot, local-agent, and agent:<id> capabilities", () => {
    expect(formatExecutorLabel("bot")).toBe("ChisaBot 机器人");
    expect(formatExecutorLabel("local-agent")).toBe("本地 Agent");
    expect(formatExecutorLabel("agent:codex-1")).toBe("子代理 · codex-1");
    expect(
      formatExecutorLabel("agent:inst-codex-personal", [
        {
          id: "agent:inst-codex-personal",
          kind: "executor",
          name: "Codex 个人号（服务器本机）",
          available: true,
          detail: "codex",
        },
      ]),
    ).toBe("Codex 个人号（服务器本机）");
  });
});

describe("schedule agentInstanceId binding", () => {
  const baseSchedule = {
    id: "sch_subagent",
    title: "每日代码巡检",
    instruction: "扫描安全漏洞并输出摘要",
    kind: "cron",
    cron: "0 9 * * *",
    runAt: null,
    timezone: "Asia/Shanghai",
    status: "active",
    agentInstanceId: null,
  } as unknown as ScheduleView;

  test("editFormOf and editPatchOf track agentInstanceId bind and unbind", () => {
    const initial = editFormOf(baseSchedule);
    expect(initial.agentInstanceId).toBe("");
    expect(
      editPatchOf(initial, {
        ...initial,
        agentInstanceId: "inst-codex-personal",
      }),
    ).toEqual({
      patch: { agentInstanceId: "inst-codex-personal" },
    });

    const boundInitial = editFormOf({
      ...baseSchedule,
      agentInstanceId: "inst-codex-personal",
    });
    expect(boundInitial.agentInstanceId).toBe("inst-codex-personal");
    expect(
      editPatchOf(boundInitial, { ...boundInitial, agentInstanceId: "" }),
    ).toEqual({
      patch: { agentInstanceId: null },
    });
  });

  test("ScheduleEditDialog renders executor selector when instances are provided", async () => {
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <ScheduleEditDialog
          instances={[sampleInstance]}
          onOpenChange={() => {}}
          schedule={baseSchedule}
        />
      </QueryClientProvider>,
    );
    const trigger = await view.findByTestId("sch-edit-agent-instance");
    expect(trigger.textContent).toContain("由对话机器人处理（默认）");
  });
});

describe("Antigravity preset, status label & detail pane", () => {
  const antigravityInstance: AgentInstanceView = {
    ...sampleInstance,
    id: "inst-antigravity",
    slug: "antigravity",
    driver: "antigravity",
    name: "Antigravity",
    toolName: "agent_antigravity",
    config: {
      commandPath: null,
      fixProxy: true,
      protocolMode: "auto",
    },
    probe: {
      status: "missing",
      version: null,
      resolvedPath: null,
      authenticated: null,
      authLabel: null,
      message: "未找到 Antigravity 可执行文件（agy / antigravity）",
      checkedAt: "2026-11-24T10:00:00.000Z",
    },
  };

  test("Antigravity preset leaves commandPath null and documents agy / antigravity auto-discovery", () => {
    const preset = AGENT_PROVIDER_PRESETS.find((p) => p.key === "antigravity");
    expect(preset?.config.commandPath).toBeNull();
    expect(preset?.config.protocolMode).toBe("auto");
    expect(AGENT_DRIVER_SPECS.antigravity.description).toContain("antigravity");
    expect(AGENT_DRIVER_SPECS.antigravity.description).toContain("agy acp");
    expect(AGENT_DRIVER_SPECS.antigravity.fields.commandPlaceholder).toContain(
      "antigravity",
    );
    expect(AGENT_DRIVER_SPECS.antigravity.fields.commandHint).toContain(
      "agy / antigravity",
    );
  });

  test("describeInstanceStatus only prefixes 已认证 when authenticated === true", () => {
    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "available",
          version: "1.5.16",
          resolvedPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
          authenticated: null,
          authLabel: "CLI 可用",
          message: "可用",
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "CLI 可用", tone: "ok" });

    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "available",
          version: "1.5.16",
          resolvedPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
          authenticated: null,
          authLabel: "已检测",
          message: "可用",
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "已检测到，未完成认证", tone: "warn" });

    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "available",
          version: "1.5.16",
          resolvedPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
          authenticated: true,
          authLabel: "ACP 就绪",
          message: null,
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "已认证 · ACP 就绪", tone: "ok" });

    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "available",
          version: "1.5.16",
          resolvedPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
          authenticated: true,
          authLabel: "已认证",
          message: null,
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "已认证", tone: "ok" });

    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "available",
          version: "1.5.16",
          resolvedPath: "/home/u/.chisabot/tools/antigravity/agy",
          authenticated: true,
          authLabel: "ACP 就绪",
          runtimeSource: "managed",
          message: null,
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "已认证 · ACP 就绪 · 托管版", tone: "ok" });

    expect(
      describeInstanceStatus({
        ...antigravityInstance,
        probe: {
          status: "unauthenticated",
          version: "1.5.16",
          resolvedPath: "/home/u/.chisabot/tools/antigravity/agy",
          authenticated: false,
          authLabel: null,
          runtimeSource: "managed",
          message: null,
          checkedAt: "2026-11-24T10:00:00.000Z",
        },
      }),
    ).toEqual({ text: "未认证 · 托管版", tone: "warn" });
  });

  test("InstanceDetailPane shows Antigravity protocolMode selector, hint, and auto-probes after saving", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const probedInstance: AgentInstanceView = {
      ...antigravityInstance,
      config: {
        commandPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
        fixProxy: true,
        protocolMode: "auto",
      },
      probe: {
        status: "available",
        version: "1.5.16",
        resolvedPath: "C:\\AI\\antigravity-cli\\antigravity.exe",
        authenticated: true,
        authLabel: "ACP 就绪",
        message: null,
        checkedAt: "2026-11-24T10:01:00.000Z",
      },
    };
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ url, method, body });
        return new Response(JSON.stringify({ instance: probedInstance }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("server"),
      {
        online: true,
        runtime: {
          installed: false,
          source: "missing",
          managedInstalled: false,
          managedVersion: null,
          managedBinaryPath: null,
          systemBinaryPath: null,
          activeBinaryPath: null,
          activeVersion: null,
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\demo\\.chisabot\\tools\\antigravity\\win32-x64",
          supported: true,
        },
        installJob: null,
      },
    );
    queryClient.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-antigravity"),
      null,
    );

    let updatedCalls = 0;
    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={antigravityInstance}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {
              updatedCalls += 1;
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      expect(view.getByText("连接协议模式")).toBeDefined();
      expect(
        view.getByLabelText("Antigravity 连接协议模式").textContent,
      ).toContain("自动（优先 ACP）");
      expect(
        view.getByPlaceholderText(/留空由 ChisaBot 自动分配独立隔离目录/),
      ).toBeDefined();
      const commandInput = view.getByPlaceholderText(
        /留空自动检测 agy \/ antigravity/,
      );
      expect(commandInput).toBeDefined();

      await user.type(commandInput, "C:\\AI\\antigravity-cli\\antigravity.exe");
      await user.click(view.getByLabelText("Antigravity 连接协议模式"));
      await user.click(
        await view.findByRole("option", { name: /仅 ACP（原生 agy acp 协议）/ }),
      );
      await user.click(view.getByRole("button", { name: "保存配置" }));

      await waitFor(() => expect(updatedCalls).toBe(1));
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "PUT /api/local-agents/instances/inst-antigravity",
        "POST /api/local-agents/instances/inst-antigravity/probe",
      ]);
      const savedPayload = JSON.parse(requests[0]?.body ?? "{}") as {
        config?: { commandPath?: string | null; protocolMode?: string };
      };
      expect(savedPayload.config?.commandPath).toBe(
        "C:\\AI\\antigravity-cli\\antigravity.exe",
      );
      expect(savedPayload.config?.protocolMode).toBe("acp");
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("InstanceDetailPane disables save/reset while probing and uses alert toast when probe warns", async () => {
    resetToastsForTest();
    const errorSpy = spyOn(toast, "error");
    const successSpy = spyOn(toast, "success");

    let resolveProbe: ((res: Response) => void) | null = null;
    const requests: string[] = [];
    const missingAfterProbe: AgentInstanceView = {
      ...antigravityInstance,
      probe: {
        status: "missing",
        version: null,
        resolvedPath: null,
        authenticated: null,
        authLabel: null,
        message: "未找到指定路径",
        checkedAt: "2026-11-24T10:02:00.000Z",
      },
    };
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        requests.push(`${method} ${url}`);
        if (method === "POST" && url.endsWith("/probe") && !resolveProbe) {
          return await new Promise<Response>((resolve) => {
            resolveProbe = resolve;
          });
        }
        return new Response(JSON.stringify({ instance: missingAfterProbe }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("server"),
      {
        online: true,
        runtime: {
          installed: false,
          source: "missing",
          managedInstalled: false,
          managedVersion: null,
          managedBinaryPath: null,
          systemBinaryPath: null,
          activeBinaryPath: null,
          activeVersion: null,
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\demo\\.chisabot\\tools\\antigravity\\win32-x64",
          supported: true,
        },
        installJob: null,
      },
    );
    queryClient.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-antigravity"),
      null,
    );

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={antigravityInstance}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      await user.click(view.getByRole("button", { name: "重新检测" }));

      await waitFor(() => {
        expect(
          view
            .getByRole("button", { name: "保存配置" })
            .hasAttribute("disabled"),
        ).toBe(true);
        expect(
          view.getByRole("button", { name: "还原" }).hasAttribute("disabled"),
        ).toBe(true);
      });

      const finishProbe = resolveProbe as ((res: Response) => void) | null;
      finishProbe?.(
        new Response(JSON.stringify({ instance: missingAfterProbe }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      await waitFor(() => {
        expect(
          view
            .getByRole("button", { name: "保存配置" })
            .hasAttribute("disabled"),
        ).toBe(false);
      });
      expect(requests).toEqual([
        "POST /api/local-agents/instances/inst-antigravity/probe",
      ]);
      expect(errorSpy).toHaveBeenCalledWith(
        "Antigravity：未找到 · 未找到指定路径",
      );
      expect(successSpy).not.toHaveBeenCalled();

      // 保存错误配置后自动探活返回 warn，同样应走告警提示而非绿色 success
      errorSpy.mockClear();
      successSpy.mockClear();
      await user.click(view.getByRole("button", { name: "保存配置" }));

      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(
          "提供方配置已保存 · 未找到 · 未找到指定路径",
        );
      });
      expect(successSpy).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
      successSpy.mockRestore();
      resetToastsForTest();
    }
  });
  test("InstanceDetailPane exposes Codex base URL field and round-trips it on save", async () => {
    resetToastsForTest();
    const codexInstance: AgentInstanceView = {
      ...sampleInstance,
      config: {
        commandPath: "codex",
        homePath: "~/.codex",
        shadowHomePath: "~/.codex-t3/personal",
      },
      probe: {
        status: "available",
        version: "0.172.0",
        resolvedPath: "/usr/local/bin/codex",
        authenticated: true,
        authLabel: "网关认证通过",
        message: "可用",
        models: ["gpt-6-astra"],
        checkedAt: "2026-11-24T10:00:00.000Z",
      },
    };
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ url, method, body });
        return new Response(JSON.stringify({ instance: codexInstance }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    let updatedCalls = 0;
    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={codexInstance}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {
              updatedCalls += 1;
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      expect(view.getByText("接口地址")).toBeDefined();
      expect(view.getByText(/Responses API 的接口地址/)).toBeDefined();
      expect(view.getByText(/网关模型：gpt-6-astra/)).toBeDefined();
      const input = view.getByPlaceholderText("https://example.com/v1");
      await user.type(input, "https://gateway.test/v1");
      await user.click(view.getByRole("button", { name: "保存配置" }));

      await waitFor(() => expect(updatedCalls).toBe(1));
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "PUT /api/local-agents/instances/inst-codex-personal",
        "POST /api/local-agents/instances/inst-codex-personal/probe",
      ]);
      const savedPayload = JSON.parse(requests[0]?.body ?? "{}") as {
        config?: { baseUrl?: string | null; model?: string | null };
      };
      expect(savedPayload.config?.baseUrl).toBe("https://gateway.test/v1");
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });
});

describe("AntigravityManagedCard", () => {
  const baseAntigravityInstance: AgentInstanceView = {
    ...sampleInstance,
    id: "inst-ag-1",
    slug: "antigravity",
    environmentId: "env-pc-1",
    environmentName: "办公电脑",
    environmentOnline: true,
    driver: "antigravity",
    name: "Antigravity",
    toolName: "agent_antigravity",
    config: {
      commandPath: null,
      fixProxy: true,
      protocolMode: "auto",
    },
    probe: {
      status: "missing",
      version: null,
      resolvedPath: null,
      authenticated: null,
      authLabel: null,
      message: "未安装",
      runtimeSource: null,
      homePath: null,
      checkedAt: "2026-11-24T10:00:00.000Z",
    },
  };

  function makeQueryClient() {
    return new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, gcTime: 0 },
      },
    });
  }

  test("未安装时渲染「一键安装 Antigravity」并点击触发 POST /environments/:id/antigravity/install", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const startedJob: AntigravityInstallJobView = {
      jobId: "job-1",
      environmentId: "env-pc-1",
      status: "running",
      stage: "checking",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      message: "正在查询官方最新版本",
      version: null,
      binaryPath: null,
      error: null,
      startedAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-24T10:00:00.000Z",
      finishedAt: null,
    };
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ url, method, body });
        if (url.endsWith("/antigravity/runtime")) {
          return new Response(
            JSON.stringify({
              online: true,
              runtime: {
                installed: false,
                source: "missing",
                managedInstalled: false,
                managedVersion: null,
                managedBinaryPath: null,
                systemBinaryPath: null,
                activeBinaryPath: null,
                activeVersion: null,
                platformKey: "win32-x64",
                toolsDir:
                  "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
                supported: true,
              },
              installJob: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/antigravity/login")) {
          return new Response(JSON.stringify({ session: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/antigravity/install")) {
          return new Response(JSON.stringify({ installJob: startedJob }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const client = makeQueryClient();

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={baseAntigravityInstance}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      const installBtn = await view.findByRole("button", {
        name: "一键安装 Antigravity",
      });
      expect(view.getByText("未安装")).toBeDefined();
      await user.click(installBtn);

      await waitFor(() => {
        expect(
          requests.some(
            (r) =>
              r.method === "POST" &&
              r.url ===
                "/api/local-agents/environments/env-pc-1/antigravity/install",
          ),
        ).toBe(true);
      });
      expect(
        await view.findByTestId("antigravity-install-progress"),
      ).toBeDefined();
    } finally {
      client.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("安装进行中渲染进度条与阶段文案，点击「取消安装」触发 POST /environments/:id/antigravity/install/cancel", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const runningJob: AntigravityInstallJobView = {
      jobId: "job-running",
      environmentId: "env-pc-1",
      status: "running",
      stage: "downloading",
      percent: 52,
      downloadedBytes: 120 * 1024 * 1024,
      totalBytes: 230 * 1024 * 1024,
      message: "正在下载 cli_windows_x64.exe",
      version: "1.5.16",
      binaryPath: null,
      error: null,
      startedAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-24T10:00:10.000Z",
      finishedAt: null,
    };
    const cancelledJob: AntigravityInstallJobView = {
      ...runningJob,
      status: "cancelled",
      finishedAt: "2026-11-24T10:00:12.000Z",
    };

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        requests.push({ url, method });
        if (method === "POST" && url.endsWith("/antigravity/install/cancel")) {
          return new Response(JSON.stringify({ installJob: cancelledJob }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/antigravity/runtime")) {
          return new Response(
            JSON.stringify({
              online: true,
              runtime: null,
              installJob: cancelledJob,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ session: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const client = makeQueryClient();
    client.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("env-pc-1"),
      {
        online: true,
        runtime: {
          installed: false,
          source: "missing",
          managedInstalled: false,
          managedVersion: null,
          managedBinaryPath: null,
          systemBinaryPath: null,
          activeBinaryPath: null,
          activeVersion: null,
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
          supported: true,
        },
        installJob: runningJob,
      },
    );
    client.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-ag-1"),
      null,
    );

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={baseAntigravityInstance}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      expect(view.getByText("下载中")).toBeDefined();
      expect(view.getByText(/52%/)).toBeDefined();
      const progressBar = view.getByRole("progressbar", {
        name: "Antigravity 安装进度",
      });
      expect(progressBar.getAttribute("aria-valuenow")).toBe("52");

      await user.click(view.getByRole("button", { name: "取消安装" }));
      await waitFor(() => {
        expect(
          requests.some(
            (r) =>
              r.method === "POST" &&
              r.url ===
                "/api/local-agents/environments/env-pc-1/antigravity/install/cancel",
          ),
        ).toBe(true);
      });
    } finally {
      client.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("登录 awaiting_auth 时渲染 Google 授权链接和输入框，提交授权码触发 POST /instances/:id/antigravity/login/submit", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const awaitingSession: AntigravityLoginSessionView = {
      sessionId: "sess-oob-1",
      instanceId: "inst-ag-1",
      environmentId: "env-pc-1",
      status: "awaiting_auth",
      stage: "awaiting_auth",
      authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test",
      userCode: null,
      message: "请打开链接并粘贴授权码",
      authenticated: false,
      authLabel: null,
      email: null,
      homePath: "C:\\Users\\u\\.chisabot\\agent-homes\\antigravity\\inst-ag-1",
      error: null,
      startedAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-24T10:00:02.000Z",
      finishedAt: null,
    };
    const succeededSession: AntigravityLoginSessionView = {
      ...awaitingSession,
      status: "succeeded",
      stage: "verifying",
      authenticated: true,
      email: "dev@example.com",
      authLabel: "dev@example.com",
      finishedAt: "2026-11-24T10:00:30.000Z",
    };

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ url, method, body });
        if (method === "POST" && url.endsWith("/antigravity/login/submit")) {
          return new Response(JSON.stringify({ session: succeededSession }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const client = makeQueryClient();
    client.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("env-pc-1"),
      {
        online: true,
        runtime: {
          installed: true,
          source: "managed",
          managedInstalled: true,
          managedVersion: "1.5.16",
          managedBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          systemBinaryPath: null,
          activeBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          activeVersion: "1.5.16",
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
          supported: true,
        },
        installJob: null,
      },
    );
    client.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-ag-1"),
      awaitingSession,
    );

    let updatedCount = 0;
    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={{
              ...baseAntigravityInstance,
              probe: {
                status: "unauthenticated",
                version: "1.5.16",
                resolvedPath:
                  "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
                authenticated: false,
                authLabel: null,
                runtimeSource: "managed",
                homePath:
                  "C:\\Users\\u\\.chisabot\\agent-homes\\antigravity\\inst-ag-1",
                message: null,
                checkedAt: "2026-11-24T10:00:00.000Z",
              },
            }}
            onUpdated={() => {
              updatedCount += 1;
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      const authLink = view.getByRole("link", { name: "打开 Google 授权页" });
      expect(authLink.getAttribute("href")).toBe(awaitingSession.authUrl);
      expect(authLink.getAttribute("target")).toBe("_blank");
      expect(view.getByRole("button", { name: "复制链接" })).toBeDefined();

      const codeInput = view.getByLabelText("Google 授权码或回调链接");
      await user.type(codeInput, "4/0A-sample-auth-code");
      await user.click(view.getByRole("button", { name: "提交授权码" }));

      await waitFor(() => expect(updatedCount).toBe(1));
      const submitReq = requests.find(
        (r) =>
          r.method === "POST" &&
          r.url ===
            "/api/local-agents/instances/inst-ag-1/antigravity/login/submit",
      );
      expect(submitReq).toBeDefined();
      expect(JSON.parse(submitReq?.body ?? "{}")).toEqual({
        code: "4/0A-sample-auth-code",
        sessionId: "sess-oob-1",
      });
    } finally {
      client.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("已认证状态点击「退出登录」触发 POST /instances/:id/antigravity/logout", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        requests.push({ url, method });
        if (method === "POST" && url.endsWith("/antigravity/logout")) {
          return new Response(
            JSON.stringify({
              ok: true,
              homePath:
                "C:\\Users\\u\\.chisabot\\agent-homes\\antigravity\\inst-ag-1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ session: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const client = makeQueryClient();
    client.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("env-pc-1"),
      {
        online: true,
        runtime: {
          installed: true,
          source: "managed",
          managedInstalled: true,
          managedVersion: "1.5.16",
          managedBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          systemBinaryPath: null,
          activeBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          activeVersion: "1.5.16",
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
          latestVersion: "1.6.0",
          updateAvailable: true,
          supported: true,
        },
        installJob: null,
      },
    );
    client.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-ag-1"),
      null,
    );

    let updatedCount = 0;
    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={{
              ...baseAntigravityInstance,
              probe: {
                status: "available",
                version: "1.5.16",
                resolvedPath:
                  "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
                authenticated: true,
                authLabel: "dev@example.com",
                runtimeSource: "managed",
                homePath:
                  "C:\\Users\\u\\.chisabot\\agent-homes\\antigravity\\inst-ag-1",
                message: null,
                checkedAt: "2026-11-24T10:00:00.000Z",
              },
            }}
            onUpdated={() => {
              updatedCount += 1;
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      expect(view.getByText("ChisaBot 托管 v1.5.16")).toBeDefined();
      expect(view.getByText("新版本 v1.6.0")).toBeDefined();
      expect(view.getByText("已登录 · dev@example.com")).toBeDefined();
      expect(
        view.getByRole("button", { name: "切换账号 / 重新登录" }),
      ).toBeDefined();

      await user.click(view.getByRole("button", { name: "退出登录" }));
      await waitFor(() => expect(updatedCount).toBe(1));
      expect(
        requests.some(
          (r) =>
            r.method === "POST" &&
            r.url ===
              "/api/local-agents/instances/inst-ag-1/antigravity/logout",
        ),
      ).toBe(true);
    } finally {
      client.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("readOnly 与离线状态下禁用全部写操作按钮并展示原因", () => {
    const client = makeQueryClient();
    client.setQueryData<AntigravityRuntimeState>(
      localAgentKeys.antigravityRuntime("env-pc-1"),
      {
        online: true,
        runtime: {
          installed: true,
          source: "managed",
          managedInstalled: true,
          managedVersion: "1.5.16",
          managedBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          systemBinaryPath: null,
          activeBinaryPath:
            "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
          activeVersion: "1.5.16",
          platformKey: "win32-x64",
          toolsDir: "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
          supported: true,
        },
        installJob: null,
      },
    );
    client.setQueryData<AntigravityLoginSessionView | null>(
      localAgentKeys.antigravityLogin("inst-ag-1"),
      null,
    );

    try {
      const readOnlyView = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={{
              ...baseAntigravityInstance,
              probe: {
                status: "available",
                version: "1.5.16",
                resolvedPath:
                  "C:\\Users\\u\\.chisabot\\tools\\antigravity\\agy.exe",
                authenticated: true,
                authLabel: "admin@example.com",
                runtimeSource: "managed",
                message: null,
                checkedAt: "2026-11-24T10:00:00.000Z",
              },
            }}
            onUpdated={() => {}}
            readOnly={true}
          />
        </QueryClientProvider>,
      );

      expect(readOnlyView.getByText(/当前为只读视图/)).toBeDefined();
      expect(
        readOnlyView
          .getByRole("button", { name: "检查更新 / 重新安装" })
          .hasAttribute("disabled"),
      ).toBe(true);
      expect(
        readOnlyView
          .getByRole("button", { name: "切换账号 / 重新登录" })
          .hasAttribute("disabled"),
      ).toBe(true);
      expect(
        readOnlyView
          .getByRole("button", { name: "退出登录" })
          .hasAttribute("disabled"),
      ).toBe(true);
      readOnlyView.unmount();

      // 离线状态
      client.setQueryData<AntigravityRuntimeState>(
        localAgentKeys.antigravityRuntime("env-pc-1"),
        {
          online: false,
          runtime: {
            installed: false,
            source: "missing",
            managedInstalled: false,
            managedVersion: null,
            managedBinaryPath: null,
            systemBinaryPath: null,
            activeBinaryPath: null,
            activeVersion: null,
            platformKey: "win32-x64",
            toolsDir: "C:\\Users\\u\\.chisabot\\tools\\antigravity\\win32-x64",
            supported: true,
          },
          installJob: null,
        },
      );

      const offlineView = render(
        <QueryClientProvider client={client}>
          <AntigravityManagedCard
            instance={{
              ...baseAntigravityInstance,
              environmentOnline: false,
            }}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      expect(offlineView.getByText(/所在运行环境当前离线/)).toBeDefined();
      expect(
        offlineView
          .getByRole("button", { name: "一键安装 Antigravity" })
          .hasAttribute("disabled"),
      ).toBe(true);
      expect(
        offlineView
          .getByRole("button", { name: "登录 Google 账号" })
          .hasAttribute("disabled"),
      ).toBe(true);
    } finally {
      client.clear();
    }
  });
});

describe("agent providers unified core engine & dual-role controls", () => {
  function sampleGlobalCoreSettings(
    overrides: Partial<GlobalAgentCoreSettingsView> = {},
  ): GlobalAgentCoreSettingsView {
    return {
      defaultCore: "dsh",
      personalDefaultCore: null,
      deploymentDefaultCore: "dsh",
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      desktopLocal: true,
      dshHealth: {
        status: "standby",
        nodeVersion: "v24.11.0",
        nodeSupported: true,
        runtimeEntryFound: true,
        running: false,
        checkedAt: "2026-12-06T12:00:00.000Z",
      },
      dshSubagent: {
        enabled: false,
        exposeAsTool: true,
        description: "由 DSH 执行内核驱动的通用深度研究与工具编排子代理。",
        maxDepth: 2,
      },
      engines: [
        {
          target: "dsh",
          canonicalId: "native:dsh",
          kind: "native",
          driver: "dsh",
          name: "DSH 执行内核",
          description: "DeepSeek Harness 原生会话内核",
          version: "0.2.2",
          enabled: true,
          allowAsCore: true,
          allowAsSubagent: true,
          exposeAsTool: true,
          toolName: "agent_dsh",
          isDefaultCore: true,
          boundBotCount: 2,
          modelMode: "chisabot_catalog",
          readiness: {
            status: "standby",
            ready: true,
            message: "懒启动待命 · 首次对话自动拉起",
          },
        },
        {
          target: "builtin",
          canonicalId: "native:builtin",
          kind: "native",
          driver: "classic",
          name: "ChisaBot 内置",
          description: "轻量零外部依赖执行循环",
          enabled: true,
          allowAsCore: true,
          allowAsSubagent: false,
          exposeAsTool: false,
          toolName: null,
          isDefaultCore: false,
          boundBotCount: 1,
          modelMode: "chisabot_catalog",
          readiness: {
            status: "ready",
            ready: true,
            message: "始终就绪 · 经典循环",
          },
        },
        {
          target: "instance:inst-codex-gw",
          canonicalId: "instance:inst-codex-gw",
          kind: "instance",
          driver: "codex",
          name: "Codex 自定义网关",
          description: "OpenAI Codex 编程引擎",
          instanceId: "inst-codex-gw",
          slug: "codex-gateway",
          environmentId: providerPcEnvironment.id,
          environmentName: providerPcEnvironment.name,
          environmentOnline: true,
          version: "0.162.1",
          enabled: true,
          allowAsCore: true,
          allowAsSubagent: true,
          exposeAsTool: true,
          toolName: "agent_codex_gateway",
          isDefaultCore: false,
          boundBotCount: 1,
          modelMode: "provider_managed",
          providerModelLabel: "gpt-5.2-codex",
          readiness: {
            status: "ready",
            ready: true,
            message: "已认证 · API Key",
          },
        },
        {
          target: "instance:inst-claude-sub",
          canonicalId: "instance:inst-claude-sub",
          kind: "instance",
          driver: "claude",
          name: "Claude Code",
          description: "Anthropic Claude Code 仅子代理配置",
          instanceId: "inst-claude-sub",
          slug: "claude-sub",
          environmentId: providerPcEnvironment.id,
          environmentName: providerPcEnvironment.name,
          environmentOnline: true,
          version: "2.1.331",
          enabled: true,
          allowAsCore: false,
          allowAsSubagent: true,
          exposeAsTool: true,
          toolName: "agent_claude_sub",
          isDefaultCore: false,
          boundBotCount: 0,
          modelMode: "provider_managed",
          readiness: {
            status: "degraded",
            ready: false,
            message: "未开启作为 Bot 核心",
            action: "enable_as_core",
          },
        },
        {
          target: "instance:inst-ag-unauth",
          canonicalId: "instance:inst-ag-unauth",
          kind: "instance",
          driver: "antigravity",
          name: "Antigravity",
          description: "Google Antigravity 托管实例",
          instanceId: "inst-ag-unauth",
          slug: "antigravity",
          environmentId: providerPcEnvironment.id,
          environmentName: providerPcEnvironment.name,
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
          readiness: {
            status: "auth_required",
            ready: false,
            code: "core_auth_required",
            message: "未认证 · 需登录 Google 账号",
            action: "login_antigravity",
          },
        },
      ],
      ...overrides,
    };
  }

  function buildFullFixtures() {
    const codexInst = deviceProviderInstance({
      id: "inst-codex-gw",
      slug: "codex-gateway",
      driver: "codex",
      name: "Codex 自定义网关",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex_gateway",
      probe: {
        status: "available",
        version: "0.162.1",
        resolvedPath: "/usr/local/bin/codex",
        authenticated: true,
        authLabel: "API Key",
        message: null,
        checkedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    const claudeInst = deviceProviderInstance({
      id: "inst-claude-sub",
      slug: "claude-sub",
      driver: "claude",
      name: "Claude Code",
      enabled: true,
      allowAsCore: false,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_claude_sub",
      probe: {
        status: "available",
        version: "2.1.331",
        resolvedPath: "/usr/local/bin/claude",
        authenticated: true,
        authLabel: "已认证",
        message: null,
        checkedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    const agInst = deviceProviderInstance({
      id: "inst-ag-unauth",
      slug: "antigravity",
      driver: "antigravity",
      name: "Antigravity",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_antigravity",
      probe: {
        status: "unauthenticated",
        version: "1.5.19",
        resolvedPath: "/home/u/.chisabot/tools/antigravity/agy",
        authenticated: false,
        authLabel: null,
        runtimeSource: "managed",
        message: null,
        checkedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    return { codexInst, claudeInst, agInst };
  }

  test("GlobalCoreSummary renders 5 engines + fail-closed badge, switches ready core, and inspects unready core without PUT", async () => {
    resetToastsForTest();
    const { codexInst, claudeInst, agInst } = buildFullFixtures();
    let globalState = sampleGlobalCoreSettings();
    const putCoreBodies: Array<Record<string, unknown>> = [];

    const queryClient = providersPageClient({
      instances: [codexInst, claudeInst, agInst],
      detected: [],
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);
    queryClient.setQueryData(
      localAgentKeys.antigravityRuntime(providerPcEnvironment.id),
      { online: true, runtime: null, installJob: null },
    );
    queryClient.setQueryData(
      localAgentKeys.antigravityLogin(agInst.id),
      null,
    );

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url === "/api/settings/agent-core" && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          putCoreBodies.push(body);
          const nextDefault =
            (body.defaultCore as GlobalAgentCoreSettingsView["defaultCore"]) ??
            globalState.defaultCore;
          globalState = {
            ...globalState,
            defaultCore: nextDefault,
            engines: globalState.engines.map((eng) => ({
              ...eng,
              isDefaultCore: eng.target === nextDefault,
            })),
          };
          return Response.json(globalState);
        }
        if (url === "/api/settings/agent-core" && method === "GET") {
          return Response.json(globalState);
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: [codexInst, claudeInst, agInst] });
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        if (url.endsWith("/antigravity/runtime")) {
          return Response.json({ online: true, runtime: null, installJob: null });
        }
        if (url.endsWith("/antigravity/login")) {
          return Response.json({ session: null });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      const summary = await view.findByTestId("global-core-summary");
      expect(summary.textContent).toContain("全局默认 Bot 核心");
      expect(
        view.getByTestId("core-failure-policy-badge").textContent,
      ).toContain("fail-closed");
      expect(summary.querySelector("select")).toBeNull();

      // 全部 5 类引擎瓷砖就位
      expect(
        summary.querySelector('[data-core-target="dsh"]'),
      ).not.toBeNull();
      expect(
        summary.querySelector('[data-core-target="builtin"]'),
      ).not.toBeNull();
      expect(
        summary.querySelector('[data-core-target="instance:inst-codex-gw"]'),
      ).not.toBeNull();
      expect(
        summary.querySelector('[data-core-target="instance:inst-claude-sub"]'),
      ).not.toBeNull();
      expect(
        summary.querySelector('[data-core-target="instance:inst-ag-unauth"]'),
      ).not.toBeNull();

      // 点击未就绪 Antigravity 瓷砖：不触发 PUT，改为定位右栏引导登录
      const agTile = summary.querySelector(
        '[data-core-target="instance:inst-ag-unauth"]',
      ) as HTMLButtonElement;
      await user.click(agTile);
      expect(putCoreBodies).toHaveLength(0);
      expect(
        await view.findByRole("heading", { name: "Antigravity" }),
      ).toBeDefined();

      // 点击就绪的 Codex 瓷砖：发出 PUT /api/settings/agent-core 并切换默认核心
      const codexTile = summary.querySelector(
        '[data-core-target="instance:inst-codex-gw"]',
      ) as HTMLButtonElement;
      await user.click(codexTile);

      await waitFor(() => expect(putCoreBodies).toHaveLength(1));
      expect(putCoreBodies[0]).toEqual({
        defaultCore: "instance:inst-codex-gw",
        scope: "auto",
      });
      await waitFor(() =>
        expect(codexTile.getAttribute("aria-pressed")).toBe("true"),
      );
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("left rail GlassTabs filters core vs subagent roles and excludes fake agent_builtin", async () => {
    resetToastsForTest();
    const { codexInst, claudeInst } = buildFullFixtures();
    const globalState = sampleGlobalCoreSettings();

    const queryClient = providersPageClient({
      instances: [codexInst, claudeInst],
      detected: [],
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      const workbench = await view.findByText("内置执行内核");
      expect(workbench).toBeDefined();
      const railSection = document.querySelector(
        '[data-setting-item="agent-providers.agent-provider-instances"]',
      ) as HTMLElement;

      // 切到「Bot 核心」tab：过滤掉 allowAsCore=false 的 Claude Code，保留 DSH / ChisaBot 内置 / Codex
      const coreTab = view.getByRole("tab", { name: "Bot 核心" });
      await user.click(coreTab);
      expect(railSection.textContent).toContain("DSH 执行内核");
      expect(railSection.textContent).toContain("ChisaBot 内置");
      expect(railSection.textContent).toContain("Codex 自定义网关");
      expect(railSection.textContent).not.toContain("Claude Code");

      // 切到「子代理」tab：保留 DSH 与外部子代理，严格排除 ChisaBot 内置
      const subagentTab = view.getByRole("tab", { name: "子代理" });
      await user.click(subagentTab);
      expect(railSection.textContent).toContain("DSH 执行内核");
      expect(railSection.textContent).toContain("Claude Code");
      expect(railSection.textContent).not.toContain("ChisaBot 内置");

      // 切回「全部」并点击「ChisaBot 内置」，确认右栏声明仅作 Bot 核心、绝无伪 agent_builtin
      await user.click(view.getByRole("tab", { name: "全部" }));
      const builtinRowBtn = railSection.querySelector(
        "button",
      ) as HTMLButtonElement;
      expect(builtinRowBtn).not.toBeNull();
      const nativeBuiltinBtn = [
        ...railSection.querySelectorAll("button"),
      ].find((btn) => btn.textContent?.includes("ChisaBot 内置"));
      expect(nativeBuiltinBtn).toBeDefined();
      await user.click(nativeBuiltinBtn as HTMLButtonElement);

      const builtinDetail = await view.findByTestId(
        "native-engine-detail-builtin",
      );
      expect(builtinDetail.textContent).toContain("仅作 Bot 核心");
      expect(builtinDetail.textContent).toContain("无子代理工具");
      expect(builtinDetail.textContent).not.toContain("agent_builtin");
    } finally {
      queryClient.clear();
      resetToastsForTest();
    }
  });

  test("DSH native detail pane triggers POST /dsh/probe and persists subagent switches & config", async () => {
    resetToastsForTest();
    const { codexInst } = buildFullFixtures();
    let globalState = sampleGlobalCoreSettings();
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];

    const queryClient = providersPageClient({
      instances: [codexInst],
      detected: [],
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, body });

        if (url === "/api/settings/agent-core/dsh/probe" && method === "POST") {
          const activeHealth = {
            ...globalState.dshHealth,
            status: "ready" as const,
            running: true,
            version: "0.2.2",
            sessions: 3,
            runningTurns: 1,
          };
          globalState = { ...globalState, dshHealth: activeHealth };
          return Response.json({ dshHealth: activeHealth });
        }
        if (url === "/api/settings/agent-core" && method === "PUT") {
          const patch = (body as { dshSubagent?: Record<string, unknown> })
            ?.dshSubagent;
          if (patch) {
            globalState = {
              ...globalState,
              dshSubagent: { ...globalState.dshSubagent, ...patch },
            };
          }
          return Response.json(globalState);
        }
        if (url === "/api/settings/agent-core" && method === "GET") {
          return Response.json(globalState);
        }
        return Response.json({ instances: [codexInst] });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      const railSection = (await view.findByText("内置执行内核"))
        .closest('[data-setting-item="agent-providers.agent-provider-instances"]') as HTMLElement;
      const dshBtn = [...railSection.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("DSH 执行内核"),
      );
      expect(dshBtn).toBeDefined();
      await user.click(dshBtn as HTMLButtonElement);

      const dshDetail = await view.findByTestId("native-engine-detail-dsh");
      expect(dshDetail.textContent).toContain("懒启动待命");
      expect(dshDetail.textContent).toContain("v24.11.0（满足 ≥ 24.9.0）");

      // 显式主动探活
      const probeBtn = view.getByRole("button", { name: "重新检测" });
      await user.click(probeBtn);
      await waitFor(() =>
        expect(
          requests.some(
            (r) =>
              r.method === "POST" &&
              r.url === "/api/settings/agent-core/dsh/probe",
          ),
        ).toBe(true),
      );
      await waitFor(() =>
        expect(dshDetail.textContent).toContain("DSH 已连接"),
      );

      // 开启 DSH 子代理开关
      const subSwitch = view.getByRole("switch", {
        name: "允许 DSH 作为派任务子代理",
      });
      await user.click(subSwitch);
      await waitFor(() =>
        expect(
          requests.some(
            (r) =>
              r.method === "PUT" &&
              r.url === "/api/settings/agent-core" &&
              (r.body as { dshSubagent?: { enabled?: boolean } })?.dshSubagent
                ?.enabled === true,
          ),
        ).toBe(true),
      );

      // 修改职责说明并保存
      const descInput = dshDetail.querySelector(
        'input:not([type="checkbox"])',
      ) as HTMLInputElement;
      expect(descInput).not.toBeNull();
      await user.clear(descInput);
      await user.type(descInput, "负责深度研究与跨工具编排");
      await user.click(view.getByRole("button", { name: "保存" }));
      await waitFor(() =>
        expect(
          requests.some(
            (r) =>
              r.method === "PUT" &&
              r.url === "/api/settings/agent-core" &&
              (r.body as { dshSubagent?: { description?: string } })
                ?.dshSubagent?.description === "负责深度研究与跨工具编排",
          ),
        ).toBe(true),
      );
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("InstanceDetailPane handles dual-role switches, workspace-required one-click authorization, and offline server rebind", async () => {
    resetToastsForTest();
    const putCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const postUrls: string[] = [];

    const workspaceBlockedInst = deviceProviderInstance({
      id: "inst-codex-ws",
      slug: "codex-ws",
      driver: "codex",
      name: "Codex 工作区待授权",
      enabled: true,
      allowAsCore: false,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex_ws",
    });

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          putCalls.push({ url, body });
          return Response.json({
            instance: { ...workspaceBlockedInst, ...body },
          });
        }
        if (method === "POST") {
          postUrls.push(url);
          return Response.json({
            ok: true,
            workspaceRoot: "C:\\Users\\demo\\ChisaBot\\workspaces\\default",
            settings: defaultAgentSettings(providerPcEnvironment.id),
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    let authorizedCalled = 0;
    let openedBoundary = 0;
    const rebindTargets: Array<{ id: string; name: string }> = [];

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            coreCatalogItem={{
              target: "instance:inst-codex-ws",
              canonicalId: "instance:inst-codex-ws",
              kind: "instance",
              driver: "codex",
              name: "Codex 工作区待授权",
              description: "",
              instanceId: "inst-codex-ws",
              slug: "codex-ws",
              environmentId: providerPcEnvironment.id,
              environmentName: providerPcEnvironment.name,
              environmentOnline: true,
              enabled: true,
              allowAsCore: false,
              allowAsSubagent: true,
              exposeAsTool: true,
              toolName: "agent_codex_ws",
              isDefaultCore: false,
              boundBotCount: 0,
              modelMode: "provider_managed",
              readiness: {
                status: "degraded",
                ready: false,
                code: "core_workspace_required",
                message: "缺少授权工作区",
                action: "configure_workspace",
              },
            }}
            instance={workspaceBlockedInst}
            onAuthorizeDefaultWorkspace={() => {
              authorizedCalled += 1;
            }}
            onClone={() => {}}
            onDeleted={() => {}}
            onOpenWorkspaceBoundary={() => {
              openedBoundary += 1;
            }}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      // 工作区未授权引导条与两个动作按钮
      const wsCallout = view.getByTestId("workspace-required-callout");
      expect(wsCallout.textContent).toContain("core_workspace_required");
      await user.click(
        view.getByRole("button", { name: "一键授权默认工作区" }),
      );
      expect(authorizedCalled).toBe(1);
      await user.click(view.getByRole("button", { name: "手动选目录" }));
      expect(openedBoundary).toBe(1);

      // 双角色开关即时持久化
      await user.click(
        view.getByRole("switch", { name: "允许作为 Bot 核心引擎" }),
      );
      await waitFor(() => expect(putCalls).toHaveLength(1));
      expect(putCalls[0]).toEqual({
        url: "/api/local-agents/instances/inst-codex-ws",
        body: { allowAsCore: true },
      });

      await user.click(
        view.getByRole("switch", { name: "允许作为派任务子代理" }),
      );
      await waitFor(() => expect(putCalls).toHaveLength(2));
      expect(putCalls[1]).toEqual({
        url: "/api/local-agents/instances/inst-codex-ws",
        body: { allowAsSubagent: false },
      });
      view.unmount();

      // 离线 server 实例一键迁移到在线本机电脑
      const offlineServerInst: AgentInstanceView = {
        ...sampleInstance,
        id: "inst-legacy-server",
        environmentId: "server",
        environmentName: "服务器本机",
        environmentOnline: false,
      };
      const rebindView = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={offlineServerInst}
            onClone={() => {}}
            onDeleted={() => {}}
            onRebindEnvironment={async (id, name) => {
              rebindTargets.push({ id, name });
            }}
            onUpdated={() => {}}
            onlineDeviceEnvironments={[providerPcEnvironment]}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      const rebindCallout = rebindView.getByTestId(
        "rebind-environment-callout",
      );
      expect(rebindCallout.textContent).toContain("已离线的「服务器本机」环境");
      await user.click(
        rebindView.getByRole("button", { name: /迁移到.*办公电脑/ }),
      );
      expect(rebindTargets).toEqual([
        {
          id: providerPcEnvironment.id,
          name: providerPcEnvironment.name,
        },
      ]);
      expect(postUrls).toEqual([]);
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("AgentProvidersPage dispatches real POST /default-workspace and PUT environmentId rebind requests", async () => {
    resetToastsForTest();
    const { codexInst } = buildFullFixtures();
    const offlineServerInst: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-offline-srv",
      slug: "codex-srv",
      environmentId: "server",
      environmentName: "服务器本机",
      environmentOnline: false,
      name: "服务器旧 Codex",
      allowAsCore: true,
      allowAsSubagent: true,
    };

    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const globalState = sampleGlobalCoreSettings({
      engines: [
        ...sampleGlobalCoreSettings().engines.filter(
          (e) => e.target !== "instance:inst-codex-gw",
        ),
        {
          target: "instance:inst-codex-gw",
          canonicalId: "instance:inst-codex-gw",
          kind: "instance",
          driver: "codex",
          name: "Codex 自定义网关",
          description: "缺少授权工作区",
          instanceId: "inst-codex-gw",
          slug: "codex-gateway",
          environmentId: providerPcEnvironment.id,
          environmentName: providerPcEnvironment.name,
          environmentOnline: true,
          enabled: true,
          allowAsCore: true,
          allowAsSubagent: true,
          exposeAsTool: true,
          toolName: "agent_codex_gateway",
          isDefaultCore: false,
          boundBotCount: 0,
          modelMode: "provider_managed",
          readiness: {
            status: "degraded",
            ready: false,
            code: "core_workspace_required",
            message: "缺少授权工作区",
            action: "configure_workspace",
          },
        },
      ],
    });

    const queryClient = providersPageClient({
      instances: [codexInst],
      detected: [],
    });
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "admin-1",
      email: "admin@chisabot.test",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);
    queryClient.setQueryData(localAgentKeys.environments(), [
      { ...providerServerEnvironment, online: false },
      providerPcEnvironment,
    ]);
    queryClient.setQueryData(localAgentKeys.instances("server"), [
      offlineServerInst,
    ]);

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, body });

        if (
          method === "POST" &&
          url ===
            `/api/local-agents/environments/${providerPcEnvironment.id}/default-workspace`
        ) {
          return Response.json({
            ok: true,
            workspaceRoot: "C:\\Users\\demo\\ChisaBot\\workspaces\\default",
            settings: {
              ...defaultAgentSettings(providerPcEnvironment.id),
              workspaceRoots: ["C:\\Users\\demo\\ChisaBot\\workspaces\\default"],
            },
          });
        }
        if (
          method === "PUT" &&
          url === `/api/local-agents/instances/${offlineServerInst.id}`
        ) {
          return Response.json({
            instance: {
              ...offlineServerInst,
              environmentId: providerPcEnvironment.id,
              environmentName: providerPcEnvironment.name,
              environmentOnline: true,
            },
          });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [
              { ...providerServerEnvironment, online: false },
              providerPcEnvironment,
            ],
          });
        }
        if (url.endsWith("/settings")) {
          return Response.json({
            settings: {
              ...defaultAgentSettings(providerPcEnvironment.id),
              workspaceRoots: ["C:\\Users\\demo\\ChisaBot\\workspaces\\default"],
            },
            effectiveRoots: ["C:\\Users\\demo\\ChisaBot\\workspaces\\default"],
            envRoots: [],
            online: true,
            tasks: [],
          });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: [codexInst] });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      // 1) 一键授权默认工作区直连 POST /api/local-agents/environments/:envId/default-workspace
      const wsCallout = await view.findByTestId("workspace-required-callout");
      expect(wsCallout.textContent).toContain("core_workspace_required");
      await user.click(
        view.getByRole("button", { name: "一键授权默认工作区" }),
      );
      await waitFor(() =>
        expect(
          requests.some(
            (r) =>
              r.method === "POST" &&
              r.url ===
                `/api/local-agents/environments/${providerPcEnvironment.id}/default-workspace`,
          ),
        ).toBe(true),
      );
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("C#1: preset / ACP / clone creation paths exclude builtin and use safe disabled defaults", async () => {
    resetToastsForTest();
    const { codexInst } = buildFullFixtures();
    const globalState = sampleGlobalCoreSettings();
    const posts: Array<Record<string, unknown>> = [];
    const createdList: AgentInstanceView[] = [codexInst];

    const queryClient = providersPageClient({
      instances: [codexInst],
      detected: [],
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url === "/api/local-agents/instances" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          posts.push(body);
          const created = deviceProviderInstance({
            id: `inst-created-${posts.length}`,
            slug: String(body.slug ?? `created-${posts.length}`),
            driver: (body.driver as AgentInstanceView["driver"]) ?? "codex",
            name: String(body.name ?? "新实例"),
            enabled: body.enabled === true,
            allowAsCore: body.allowAsCore === true,
            allowAsSubagent: body.allowAsSubagent !== false,
            exposeAsTool: body.exposeAsTool === true,
            toolName: `agent_created_${posts.length}`,
          });
          createdList.push(created);
          return Response.json({ instance: created }, { status: 201 });
        }
        if (url.startsWith("/api/local-agents/acp-registry")) {
          return Response.json({
            entries: [
              {
                id: "goose",
                name: "Goose ACP",
                description: "开源 ACP 编程智能体",
                version: "1.2.0",
                launcher: "npx",
                packageSpec: "@block/goose-acp",
                args: ["acp"],
                envHints: ["OPENAI_API_KEY"],
              },
            ],
            fetchedAt: "2026-12-06T12:00:00.000Z",
          });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: createdList });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      // 1) 克隆已启用且 allowAsCore=true / exposeAsTool=true 的实例：新实例必须保守默认
      await view.findByRole("heading", { name: "Codex 自定义网关" });
      await user.click(
        view.getByRole("button", { name: "新增同类型提供方实例" }),
      );
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({
        driver: "codex",
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
      });

      // 2) 打开添加提供方弹窗：不应出现内置代理（builtin）预设，点击预设也使用安全默认值
      await user.click(
        view.getAllByRole("button", { name: "添加提供方" })[0] as HTMLElement,
      );
      expect(await view.findByText("添加智能体提供方")).toBeDefined();
      expect(view.queryByText("ChisaBot 内置代理")).toBeNull();
      const claudePresetBtn = [
        ...document.querySelectorAll("button"),
      ].find(
        (btn) =>
          btn.textContent?.includes("Claude Code") &&
          btn.textContent?.includes("Anthropic"),
      );
      expect(claudePresetBtn).toBeDefined();
      await user.click(claudePresetBtn as HTMLButtonElement);
      await waitFor(() => expect(posts).toHaveLength(2));
      expect(posts[1]).toMatchObject({
        driver: "claude",
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
      });

      // 3) 切到 ACP Registry 目录添加条目：同样使用安全默认值
      await user.click(
        view.getAllByRole("button", { name: "添加提供方" })[0] as HTMLElement,
      );
      await user.click(await view.findByRole("tab", { name: "ACP Registry 目录" }));
      expect(await view.findByText("Goose ACP")).toBeDefined();
      await user.click(view.getByRole("button", { name: "添加" }));
      await waitFor(() => expect(posts).toHaveLength(3));
      expect(posts[2]).toMatchObject({
        driver: "acp",
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
      });
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("C#3: in-flight slow GET is cancelled and overlapping bot-core writes serialize without stale overwrite", async () => {
    resetToastsForTest();
    const initialGlobal = sampleGlobalCoreSettings({ defaultCore: "dsh" });
    const updatedGlobal = sampleGlobalCoreSettings({
      defaultCore: "instance:inst-codex-gw",
    });

    let slowGetAborted = false;
    const deferred: {
      resolveSlowGet?: (res: Response) => void;
      releaseFirstBotPut?: () => void;
    } = {};
    const putOrder: string[] = [];
    let firstBotPutStarted = false;

    const makeBotState = (
      target: BotCoreEngineStateView["effectiveTarget"],
    ): BotCoreEngineStateView => {
      const matched =
        initialGlobal.engines.find((eng) => eng.target === target) ??
        initialGlobal.engines[0];
      return {
        agentId: "bot-1",
        available: true,
        canManageBot: true,
        canSetPersonalOverride: true,
        configuredTarget: target,
        resolvedSource: "user_bot_override",
        effectiveTarget: target,
        effectiveName: matched?.name ?? "DSH 执行内核",
        effectiveDriver: matched?.driver ?? "dsh",
        modelMode: matched?.modelMode ?? "chisabot_catalog",
        providerModelLabel: matched?.providerModelLabel ?? null,
        workspaceRoot: null,
        profileOverride: null,
        readiness: matched?.readiness ?? {
          status: "ready",
          ready: true,
          message: "就绪",
        },
        options: initialGlobal.engines,
      };
    };

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url === "/api/settings/agent-core" && method === "GET") {
          return await new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              slowGetAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
            deferred.resolveSlowGet = resolve;
          });
        }
        if (url === "/api/settings/agent-core" && method === "PUT") {
          return Response.json(updatedGlobal);
        }
        if (url === "/api/agents/bot-1/core" && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            target: string;
          };
          putOrder.push(body.target);
          if (body.target === "builtin") {
            firstBotPutStarted = true;
            await new Promise<void>((resolve) => {
              deferred.releaseFirstBotPut = resolve;
            });
            return Response.json(makeBotState("builtin"));
          }
          return Response.json(makeBotState("instance:inst-codex-gw"));
        }
        return Response.json(updatedGlobal);
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      // 1) 在途慢 GET 在 PUT 启动前被 cancelQueries 取消，无法覆盖 PUT 权威结果
      const slowGetPromise = queryClient
        .fetchQuery(globalAgentCoreQueryOptions())
        .catch(() => null);
      await waitFor(() => expect(deferred.resolveSlowGet).toBeDefined());

      const globalMutation = saveGlobalAgentCoreMutationOptions(queryClient);
      await globalMutation.mutationFn?.(
        { defaultCore: "instance:inst-codex-gw", scope: "auto" },
        {} as never,
      );
      expect(slowGetAborted).toBe(true);
      deferred.resolveSlowGet?.(Response.json(initialGlobal));
      await slowGetPromise;
      expect(
        queryClient.getQueryData<GlobalAgentCoreSettingsView>(
          agentCoreKeys.global(),
        )?.defaultCore,
      ).toBe("instance:inst-codex-gw");

      // 2) 同一 bot 的两次并发切换写请求按提交顺序串行化，最终状态保持最新写入
      const botMutation = saveBotCoreMutationOptions(queryClient, "bot-1");
      const firstWrite = botMutation.mutationFn?.(
        { target: "builtin", scope: "personal" },
        {} as never,
      );
      await waitFor(() => expect(firstBotPutStarted).toBe(true));

      const secondWrite = botMutation.mutationFn?.(
        { target: "instance:inst-codex-gw", scope: "personal" },
        {} as never,
      );
      // 第二个 PUT 尚未在第一个未完成前并发发出
      expect(putOrder).toEqual(["builtin"]);

      deferred.releaseFirstBotPut?.();
      await Promise.all([firstWrite, secondWrite]);
      expect(putOrder).toEqual(["builtin", "instance:inst-codex-gw"]);
      expect(
        queryClient.getQueryData<BotCoreEngineStateView>(
          agentCoreKeys.bot("bot-1"),
        )?.effectiveTarget,
      ).toBe("instance:inst-codex-gw");
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
    }
  });

  test("C#4: cross-tab sync mounts on AgentProvidersPage, syncs grants/bot scopes, and records BroadcastChannel failures", async () => {
    resetToastsForTest();
    resetAgentCoreSyncDiagnostics();
    const originalBroadcastChannel = globalThis.BroadcastChannel;
    const channels: Array<{
      name: string;
      onmessage: ((event: MessageEvent) => void) | null;
      onmessageerror: ((event: MessageEvent) => void) | null;
      posted: unknown[];
      closed: boolean;
    }> = [];

    class FakeBroadcastChannel {
      name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      posted: unknown[] = [];
      closed = false;

      constructor(name: string) {
        this.name = name;
        channels.push(this);
      }

      postMessage(data: unknown) {
        this.posted.push(data);
        for (const peer of channels) {
          if (peer !== this && !peer.closed && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }

      close() {
        this.closed = true;
      }
    }

    (globalThis as Record<string, unknown>).BroadcastChannel =
      FakeBroadcastChannel;

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url === "/api/local-agents/bots/bot-42/grants" && method === "PUT") {
          return Response.json({
            grant: {
              botId: "bot-42",
              mode: "selected",
              instanceIds: ["builtin:dsh"],
              exposeNamedTools: true,
              allowNestedSubagents: false,
              maxDepth: 1,
            },
            instances: [],
            targets: [
              {
                id: "builtin:dsh",
                kind: "native",
                driver: "dsh",
                name: "DSH 执行内核",
                description: "内置 DSH 子代理",
                enabled: true,
                allowAsSubagent: true,
                exposeAsTool: true,
                toolName: "agent_dsh",
                environmentId: "builtin",
                environmentName: "内置运行时",
                environmentOnline: true,
                ready: true,
              },
            ],
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const queryClient = providersPageClient({ instances: [], detected: [] });
    queryClient.setQueryData(agentCoreKeys.global(), sampleGlobalCoreSettings());
    const invalidateSpy = spyOn(queryClient, "invalidateQueries");

    try {
      const view = renderProvidersPage(queryClient);
      await view.findByTestId("global-core-summary");

      // 1) 页面挂载已订阅 AGENT_CORE_SYNC_CHANNEL，收到其他标签页 grants / bot 广播后精确失效
      const listener = channels.find(
        (ch) => ch.name === AGENT_CORE_SYNC_CHANNEL && !ch.closed,
      );
      expect(listener).toBeDefined();

      listener?.onmessage?.({
        data: {
          type: "agent-core-changed",
          scope: "grants",
          agentId: "bot-42",
          senderTabId: "remote-tab-1",
        },
      } as MessageEvent);

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["local-agents", "bot-grant", "bot-42"],
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: agentCoreKeys.bot("bot-42"),
      });

      // 2) saveBotAgentGrantState 完整解析 { grant, instances, targets } 并广播 scope: "grants"
      const savedGrant = await saveBotAgentGrantState("bot-42", {
        mode: "selected",
        instanceIds: ["builtin:dsh"],
      });
      expect(savedGrant.grant.mode).toBe("selected");
      expect(savedGrant.targets).toHaveLength(1);
      expect(
        channels.some((ch) =>
          ch.posted.some(
            (msg) =>
              typeof msg === "object" &&
              msg !== null &&
              (msg as { scope?: string; agentId?: string }).scope === "grants" &&
              (msg as { scope?: string; agentId?: string }).agentId === "bot-42",
          ),
        ),
      ).toBe(true);

      // 3) BroadcastChannel 异常不再静默吞掉，写入可诊断错误并 warn
      class ThrowingBroadcastChannel {
        constructor() {
          throw new Error("channel blocked by sandbox");
        }
      }
      (globalThis as Record<string, unknown>).BroadcastChannel =
        ThrowingBroadcastChannel;
      expect(broadcastAgentCoreChange("global")).toBe(false);
      expect(getLastAgentCoreSyncError()?.phase).toBe("broadcast");
      expect(getLastAgentCoreSyncError()?.error.message).toContain(
        "channel blocked by sandbox",
      );
      expect(warnSpy).toHaveBeenCalled();

      view.unmount();
    } finally {
      (globalThis as Record<string, unknown>).BroadcastChannel =
        originalBroadcastChannel;
      resetAgentCoreSyncDiagnostics();
      queryClient.clear();
      invalidateSpy.mockRestore();
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("C#5: toggling instant role switch and background prop refresh preserves unsaved form edits", async () => {
    resetToastsForTest();
    const initialCodex: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-codex-draft",
      allowAsCore: false,
      allowAsSubagent: true,
      config: {
        commandPath: "codex",
        baseUrl: null,
      },
    };
    const mockFetch = Object.assign(
      async () =>
        Response.json({
          instance: {
            ...initialCodex,
            allowAsCore: true,
            updatedAt: "2026-12-06T13:00:00.000Z",
          },
        }),
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const user = userEvent.setup({ document: globalThis.document });
      let rerenderInstance!: (next: AgentInstanceView) => void;
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={initialCodex}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {
              // 模拟父层 refetch 传入同一实例的新对象引用
              rerenderInstance({
                ...initialCodex,
                allowAsCore: true,
                updatedAt: "2026-12-06T13:00:00.000Z",
              });
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );
      rerenderInstance = (next) => {
        view.rerender(
          <QueryClientProvider client={queryClient}>
            <InstanceDetailPane
              instance={next}
              onClone={() => {}}
              onDeleted={() => {}}
              onUpdated={() => {}}
              readOnly={false}
            />
          </QueryClientProvider>,
        );
      };

      const baseUrlInput = view.getByPlaceholderText(
        "https://example.com/v1",
      ) as HTMLInputElement;
      await user.type(baseUrlInput, "https://unsaved-gateway.test/v1");
      expect(baseUrlInput.value).toBe("https://unsaved-gateway.test/v1");

      // 即时切换 Bot 核心开关触发父层新 props 传入后，未保存的 baseUrl 必须完整保留
      await user.click(
        view.getByRole("switch", { name: "允许作为 Bot 核心引擎" }),
      );
      await waitFor(() =>
        expect(
          view
            .getByRole("switch", { name: "允许作为 Bot 核心引擎" })
            .getAttribute("aria-checked"),
        ).toBe("true"),
      );
      expect(
        (view.getByPlaceholderText("https://example.com/v1") as HTMLInputElement)
          .value,
      ).toBe("https://unsaved-gateway.test/v1");
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("C#6 & #14 & NIT: environments error keeps GlobalCoreSummary + native engines usable, instances error renders retryable alert, builtin hides DSH version", async () => {
    resetToastsForTest();
    const globalWithDshVersion = sampleGlobalCoreSettings({
      dshHealth: {
        status: "ready",
        version: "0.2.2",
        nodeVersion: "v24.11.0",
        nodeSupported: true,
        runtimeEntryFound: true,
        running: true,
        checkedAt: "2026-12-06T12:00:00.000Z",
      },
      engines: sampleGlobalCoreSettings().engines.map((eng) =>
        eng.target === "builtin" ? { ...eng, version: null } : eng,
      ),
    });

    // A) /environments 报错时，全局默认核心摘要与内置内核工作台仍可正常访问
    const envErrorClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    envErrorClient.setQueryData(authKeys.currentUser(), {
      id: "u1",
      email: "u1@chisabot.test",
      name: "测试用户",
      role: "admin",
      onboarding: null,
    });
    envErrorClient.setQueryData(agentCoreKeys.global(), globalWithDshVersion);

    let failMode: "envs" | "instances" = "envs";
    const mockFetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/local-agents/environments") {
          if (failMode === "envs") {
            return Response.json(
              { error: "环境服务暂时不可用" },
              { status: 500 },
            );
          }
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ error: "实例查询失败" }, { status: 500 });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalWithDshVersion);
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const viewA = renderProvidersPage(envErrorClient);
      expect(await viewA.findByTestId("global-core-summary")).toBeDefined();
      expect(await viewA.findByText("无法加载智能体运行环境")).toBeDefined();
      expect(viewA.getByText("内置执行内核")).toBeDefined();

      // NIT: 点击「ChisaBot 内置」不应借用 DSH 的 v0.2.2 版本号
      const railA = document.querySelector(
        '[data-setting-item="agent-providers.agent-provider-instances"]',
      ) as HTMLElement;
      const builtinBtn = [...railA.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("ChisaBot 内置"),
      );
      expect(builtinBtn).toBeDefined();
      await user.click(builtinBtn as HTMLButtonElement);
      const builtinDetail = await viewA.findByTestId(
        "native-engine-detail-builtin",
      );
      expect(builtinDetail.textContent).not.toContain("0.2.2");
      viewA.unmount();

      // B) /instances 报错时，左栏明确展示错误与重试按钮，不得误导为"当前环境还没有智能体实例"
      failMode = "instances";
      const instErrorClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      instErrorClient.setQueryData(authKeys.currentUser(), {
        id: "u1",
        email: "u1@chisabot.test",
        name: "测试用户",
        role: "admin",
        onboarding: null,
      });
      instErrorClient.setQueryData(agentCoreKeys.global(), globalWithDshVersion);
      instErrorClient.setQueryData(localAgentKeys.environments(), [
        providerServerEnvironment,
        providerPcEnvironment,
      ]);

      const viewB = renderProvidersPage(instErrorClient);
      expect(await viewB.findByText("无法加载提供方实例列表")).toBeDefined();
      expect(viewB.queryByText(/当前环境还没有智能体实例/)).toBeNull();
      expect(viewB.getByRole("button", { name: "重试" })).toBeDefined();
      instErrorClient.clear();
    } finally {
      envErrorClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("C#11: late rebind completion refreshes caches without hijacking user's newer selection", async () => {
    resetToastsForTest();
    const offlineServerInst: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-offline-srv",
      slug: "codex-srv",
      environmentId: "server",
      environmentName: "服务器本机",
      environmentOnline: false,
      name: "服务器旧 Codex",
      allowAsCore: true,
      allowAsSubagent: true,
    };
    const globalState = sampleGlobalCoreSettings();
    const rebindDeferred: { resolve?: (res: Response) => void } = {};
    const requestedUrls: string[] = [];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "admin-1",
      email: "admin@chisabot.test",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);
    // 只有 server 排第一位时，如果 env-pc-1 在线默认优先选中 env-pc-1；这里先设置 server + env-pc-1，通过切换测试
    queryClient.setQueryData(localAgentKeys.environments(), [
      { ...providerServerEnvironment, online: false },
      providerPcEnvironment,
    ]);
    queryClient.setQueryData(localAgentKeys.instances("server"), [
      offlineServerInst,
    ]);
    queryClient.setQueryData(localAgentKeys.instances(providerPcEnvironment.id), []);

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        requestedUrls.push(`${method} ${url}`);
        if (
          method === "PUT" &&
          url === `/api/local-agents/instances/${offlineServerInst.id}`
        ) {
          return await new Promise<Response>((resolve) => {
            rebindDeferred.resolve = resolve;
          });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [
              { ...providerServerEnvironment, online: false },
              providerPcEnvironment,
            ],
          });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: [] });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      // 切到「服务器本机」环境以查看离线实例
      const envSelectTrigger = await view.findByRole("combobox", {
        name: "选择运行环境",
      });
      await user.click(envSelectTrigger);
      const serverOption = await view.findByRole("option", {
        name: /服务器本机/,
      });
      await user.click(serverOption);

      // 点击迁移到办公电脑（PUT 挂起中）
      const rebindBtn = await view.findByRole("button", {
        name: /迁移到.*办公电脑/,
      });
      await user.click(rebindBtn);
      await waitFor(() => expect(rebindDeferred.resolve).toBeDefined());

      // 在迁移请求尚未返回前，用户切走查看「DSH 执行内核」
      const railSection = document.querySelector(
        '[data-setting-item="agent-providers.agent-provider-instances"]',
      ) as HTMLElement;
      const dshBtn = [...railSection.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("DSH 执行内核"),
      );
      expect(dshBtn).toBeDefined();
      await user.click(dshBtn as HTMLButtonElement);
      expect(await view.findByTestId("native-engine-detail-dsh")).toBeDefined();

      // 此时迁移 PUT 延迟返回：应刷新源/目标环境缓存，但绝不能把用户焦点劫持回迁移后的实例
      rebindDeferred.resolve?.(
        Response.json({
          instance: {
            ...offlineServerInst,
            environmentId: providerPcEnvironment.id,
            environmentName: providerPcEnvironment.name,
            environmentOnline: true,
          },
        }),
      );

      await waitFor(() => {
        expect(
          requestedUrls.some((req) => req.includes("environmentId=server")),
        ).toBe(true);
        expect(
          queryClient.getQueryState(
            localAgentKeys.instances(providerPcEnvironment.id),
          )?.isInvalidated,
        ).toBe(true);
        expect(
          queryClient
            .getQueryData<AgentInstanceView[]>(
              localAgentKeys.instances(providerPcEnvironment.id),
            )
            ?.some((inst) => inst.id === offlineServerInst.id),
        ).toBe(true);
      });
      expect(view.getByTestId("native-engine-detail-dsh")).toBeDefined();
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("PRE_EXISTING #12 & #13: EnvironmentBoundaryPanel remounts per env and saving clears revealed sensitive env immediately", async () => {
    resetToastsForTest();
    const secretInstance: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-secret-test",
      environmentOnline: false,
      envVars: [
        { name: "OPENAI_API_KEY", value: "", sensitive: true, hasValue: true },
      ],
    };

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "PUT" && url.endsWith("/inst-secret-test")) {
          // 返回脱敏后的服务端响应，不依赖父层 refetch
          return Response.json({
            instance: {
              ...secretInstance,
              envVars: [
                {
                  name: "OPENAI_API_KEY",
                  value: "",
                  sensitive: true,
                  hasValue: true,
                },
              ],
            },
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const user = userEvent.setup({ document: globalThis.document });
      // #13: 显示敏感输入框并键入明文，点击保存后立即清空明文并重置为 password 类型
      const secretView = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={secretInstance}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {
              // 故意不重渲染新 props，验证组件自身从 PUT 响应即时清空
            }}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      await user.click(secretView.getByRole("button", { name: "显示输入值" }));
      const secretInput = secretView.getByLabelText(
        "环境变量值",
      ) as HTMLInputElement;
      expect(secretInput.type).toBe("text");
      await user.type(secretInput, "sk-super-secret-value");
      expect(secretInput.value).toBe("sk-super-secret-value");

      await user.click(secretView.getByRole("button", { name: "保存配置" }));
      await waitFor(() => {
        const refreshed = secretView.getByLabelText(
          "环境变量值",
        ) as HTMLInputElement;
        expect(refreshed.value).toBe("");
        expect(refreshed.type).toBe("password");
      });
      secretView.unmount();

      // #12: 切换环境时 EnvironmentBoundaryPanel 通过 key={activeEnvId} 干净重置草稿状态
      const envClient = providersPageClient({ instances: [], detected: [] });
      envClient.setQueryData(authKeys.currentUser(), {
        id: "admin-1",
        email: "admin@chisabot.test",
        name: "管理员",
        role: "admin",
        onboarding: null,
      });
      envClient.setQueryData(agentCoreKeys.global(), sampleGlobalCoreSettings());
      envClient.setQueryData(localAgentKeys.instances("server"), []);
      envClient.setQueryData(localAgentKeys.environmentSettings("server"), {
        settings: {
          ...defaultAgentSettings("server"),
          workspaceRoots: ["/srv/workspaces/prod"],
          network: false,
        },
        effectiveRoots: ["/srv/workspaces/prod"],
        envRoots: [],
        online: true,
        tasks: [],
      });

      const envView = renderProvidersPage(envClient);
      await user.click(
        await envView.findByRole("button", { name: /工作区与沙盒边界/ }),
      );
      const rootsArea = (await envView.findByDisplayValue(
        "/home/u/code",
      )) as HTMLTextAreaElement;
      await user.type(rootsArea, "\n/tmp/unsaved-edit");
      expect(rootsArea.value).toContain("/tmp/unsaved-edit");

      // 切到「服务器本机」，验证面板干净重建，不再残留办公电脑的未保存目录草稿
      const envSelect = envView.getByRole("combobox", { name: "选择运行环境" });
      await user.click(envSelect);
      await user.click(
        await envView.findByRole("option", { name: /服务器本机/ }),
      );
      await waitFor(() => {
        const nextArea = envView.getByDisplayValue(
          "/srv/workspaces/prod",
        ) as HTMLTextAreaElement;
        expect(nextArea.value).toBe("/srv/workspaces/prod");
      });
      envClient.clear();
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Round 2 #1 (C#1): legacy builtin instance hides clone button and isCreatableProviderDriver rejects builtin", () => {
    expect(isCreatableProviderDriver("builtin")).toBe(false);
    expect(isCreatableProviderDriver("codex")).toBe(true);
    expect(isCreatableProviderDriver("claude")).toBe(true);
    expect(isCreatableProviderDriver("antigravity")).toBe(true);

    const legacyBuiltinInst = deviceProviderInstance({
      id: "inst-legacy-builtin",
      slug: "builtin-old",
      driver: "builtin",
      name: "旧版内置实例",
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    try {
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={legacyBuiltinInst}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );
      expect(
        view.queryByRole("button", { name: "新增同类型提供方实例" }),
      ).toBeNull();
    } finally {
      queryClient.clear();
    }
  });

  test("Round 2 #3 & NIT (C#3): workspace POST and manual boundary PUT share env write queue, commit authoritative settings, cancel GETs, and free idle entries", async () => {
    resetToastsForTest();
    const envId = providerPcEnvironment.id;
    const queryClient = providersPageClient({ instances: [], detected: [] });
    const deferred: { releasePost?: () => void } = {};
    const writeOrder: string[] = [];
    let getAbortedDuringWrite = false;
    let getStartedDuringWrite = false;
    let postStarted = false;

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (
          method === "POST" &&
          url === `/api/local-agents/environments/${envId}/default-workspace`
        ) {
          writeOrder.push("POST default-workspace");
          postStarted = true;
          await new Promise<void>((resolve) => {
            deferred.releasePost = resolve;
          });
          return Response.json({
            ok: true,
            workspaceRoot: "/default/ws",
            settings: {
              ...defaultAgentSettings(envId),
              workspaceRoots: ["/default/ws"],
            },
          });
        }
        if (
          method === "PUT" &&
          url === `/api/local-agents/environments/${envId}/settings`
        ) {
          writeOrder.push("PUT settings");
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            workspaceRoots?: string[];
            network?: boolean;
          };
          return Response.json({
            settings: {
              ...defaultAgentSettings(envId),
              workspaceRoots: body.workspaceRoots ?? ["/custom/ws"],
              network: body.network ?? false,
            },
          });
        }
        if (
          method === "GET" &&
          url === `/api/local-agents/environments/${envId}/settings`
        ) {
          getStartedDuringWrite = true;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              getAbortedDuringWrite = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const authMut = authorizeDefaultWorkspaceMutationOptions(queryClient);
      const saveMut = saveEnvironmentSettingsMutationOptions(queryClient);

      const firstPost = authMut.mutationFn?.(envId, {} as never);
      await waitFor(() => expect(postStarted).toBe(true));

      // 在 POST 尚未返回时发起同一环境的手动边界 PUT，必须排队等待 POST 完成
      const secondPut = saveMut.mutationFn?.(
        {
          envId,
          patch: {
            profile: "workspace",
            isolation: "worktree",
            network: false,
            workspaceRoots: ["/custom/ws"],
          },
        },
        {} as never,
      );
      expect(writeOrder).toEqual(["POST default-workspace"]);

      // 写入中途发起的 GET（强制绕过 staleTime 真正发出请求）会在写后二次 cancelQueries 被中止
      const strayGet = queryClient
        .fetchQuery({
          ...environmentSettingsQueryOptions(envId),
          staleTime: 0,
        })
        .catch(() => null);
      await waitFor(() => expect(getStartedDuringWrite).toBe(true));

      deferred.releasePost?.();
      await Promise.all([firstPost, secondPut, strayGet]);

      expect(writeOrder).toEqual(["POST default-workspace", "PUT settings"]);
      expect(getAbortedDuringWrite).toBe(true);

      const cached = queryClient.getQueryData<EnvironmentSettingsState>(
        localAgentKeys.environmentSettings(envId),
      );
      expect(cached?.settings.workspaceRoots).toEqual(["/custom/ws"]);
      expect(cached?.effectiveRoots).toEqual(["/custom/ws"]);
      expect(cached?.settings.network).toBe(false);

      // NIT: 全部写入完成后，空闲队列条目立即回收（0 驻留）
      expect(getPendingResourceWriteCountForTest(queryClient)).toBe(0);
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Round 2 #4 (C#4): batch probe-all broadcasts provider sync across tabs", async () => {
    resetToastsForTest();
    const originalBroadcastChannel = globalThis.BroadcastChannel;
    const postedMessages: unknown[] = [];

    class RecordingBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      postMessage(data: unknown) {
        postedMessages.push(data);
      }
      close() {}
    }
    (globalThis as Record<string, unknown>).BroadcastChannel =
      RecordingBroadcastChannel;

    const { codexInst } = buildFullFixtures();
    const queryClient = providersPageClient({
      instances: [codexInst],
      detected: [],
    });
    queryClient.setQueryData(agentCoreKeys.global(), sampleGlobalCoreSettings());

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (
          method === "POST" &&
          url ===
            `/api/local-agents/environments/${providerPcEnvironment.id}/probe-all`
        ) {
          return Response.json({ instances: [codexInst] });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(sampleGlobalCoreSettings());
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: [codexInst] });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);
      await user.click(await view.findByRole("button", { name: "全部检测" }));

      await waitFor(() =>
        expect(
          postedMessages.some(
            (msg) =>
              typeof msg === "object" &&
              msg !== null &&
              (msg as { scope?: string; environmentId?: string }).scope ===
                "provider" &&
              (msg as { scope?: string; environmentId?: string })
                .environmentId === providerPcEnvironment.id,
          ),
        ).toBe(true),
      );
    } finally {
      (globalThis as Record<string, unknown>).BroadcastChannel =
        originalBroadcastChannel;
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Round 2 #5 (C#5): same-instance refresh merges fresh clean fields from another tab while preserving dirty fields", async () => {
    resetToastsForTest();
    const initialCodex: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-codex-merge",
      environmentOnline: false,
      description: "原始描述",
      config: {
        commandPath: "codex",
        model: "gpt-5",
        baseUrl: null,
      },
    };
    const putPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        putPayloads.push(body);
        return Response.json({
          instance: {
            ...initialCodex,
            ...body,
            config: {
              ...initialCodex.config,
              ...(body.config as Record<string, unknown>),
            },
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={initialCodex}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      // 仅修改 baseUrl（脏字段），未动 model 与 description（干净字段）
      const baseUrlInput = view.getByPlaceholderText(
        "https://example.com/v1",
      ) as HTMLInputElement;
      await user.type(baseUrlInput, "https://tab1-gw.test/v1");

      // 模拟另一标签页保存了新的 model 与 description 并刷新到本页
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={{
              ...initialCodex,
              description: "来自标签页2的新职责说明",
              config: {
                ...initialCodex.config,
                model: "gpt-5.3-codex",
                baseUrl: "https://other-tab.test/v1",
              },
            }}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      // 脏字段 baseUrl 保留本地编辑；干净字段 model 与 description 即时合并服务端最新值
      expect(
        (view.getByPlaceholderText("https://example.com/v1") as HTMLInputElement)
          .value,
      ).toBe("https://tab1-gw.test/v1");
      expect(
        (view.getByPlaceholderText("留空跟随默认") as HTMLInputElement).value,
      ).toBe("gpt-5.3-codex");
      expect(
        view.getByDisplayValue("来自标签页2的新职责说明"),
      ).toBeDefined();

      // 保存时仅提交本次实际编辑过的字段（绝不提交未编辑配置或即时角色开关，避免覆盖另一标签页修改）
      await user.click(view.getByRole("button", { name: "保存配置" }));
      await waitFor(() => expect(putPayloads).toHaveLength(1));
      expect(putPayloads[0]).toEqual({
        config: {
          baseUrl: "https://tab1-gw.test/v1",
        },
      });
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Round 2 #8 (C#11): rebind still follows migrated instance when source list refreshes early without user switching", async () => {
    resetToastsForTest();
    const offlineServerInst: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-rebind-early-refresh",
      slug: "codex-early",
      environmentId: "server",
      environmentName: "服务器本机",
      environmentOnline: false,
      name: "待迁移旧实例",
      allowAsCore: true,
      allowAsSubagent: true,
    };
    const migratedInst: AgentInstanceView = {
      ...offlineServerInst,
      environmentId: providerPcEnvironment.id,
      environmentName: providerPcEnvironment.name,
      environmentOnline: true,
    };
    const globalState = sampleGlobalCoreSettings();
    const deferred: { resolvePut?: (res: Response) => void } = {};

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "admin-1",
      email: "admin@chisabot.test",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);
    queryClient.setQueryData(localAgentKeys.environments(), [
      { ...providerServerEnvironment, online: false },
      providerPcEnvironment,
    ]);
    queryClient.setQueryData(localAgentKeys.instances("server"), [
      offlineServerInst,
    ]);
    queryClient.setQueryData(
      localAgentKeys.instances(providerPcEnvironment.id),
      [],
    );

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (
          method === "PUT" &&
          url === `/api/local-agents/instances/${offlineServerInst.id}`
        ) {
          return await new Promise<Response>((resolve) => {
            deferred.resolvePut = resolve;
          });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [
              { ...providerServerEnvironment, online: false },
              providerPcEnvironment,
            ],
          });
        }
        if (
          url.includes(`environmentId=${providerPcEnvironment.id}`)
        ) {
          return Response.json({ instances: [migratedInst] });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: [] });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      // 切到服务器本机并触发迁移
      const envSelect = await view.findByRole("combobox", {
        name: "选择运行环境",
      });
      await user.click(envSelect);
      await user.click(await view.findByRole("option", { name: /服务器本机/ }));
      await user.click(
        await view.findByRole("button", { name: /迁移到.*办公电脑/ }),
      );
      await waitFor(() => expect(deferred.resolvePut).toBeDefined());

      // 在迁移 PUT 尚未返回前，模拟后台刷新提前把源环境列表置空（用户本人并未切换焦点）
      queryClient.setQueryData(localAgentKeys.instances("server"), []);
      await waitFor(() =>
        expect(view.getByTestId("native-engine-detail-dsh")).toBeDefined(),
      );

      // PUT 返回后，因为用户未主动切换，应切到目标环境并定位到迁移后的实例，同时直接更新目标缓存
      deferred.resolvePut?.(Response.json({ instance: migratedInst }));
      await waitFor(() =>
        expect(
          view.getByRole("heading", { name: "待迁移旧实例" }),
        ).toBeDefined(),
      );
      expect(
        queryClient
          .getQueryData<AgentInstanceView[]>(
            localAgentKeys.instances(providerPcEnvironment.id),
          )
          ?.some((inst) => inst.id === migratedInst.id),
      ).toBe(true);
      expect(
        queryClient
          .getQueryData<AgentInstanceView[]>(localAgentKeys.instances("server"))
          ?.some((inst) => inst.id === offlineServerInst.id),
      ).toBe(false);
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Repair R2 #3 (C#3): cold-cache workspace POST commits even when queued PUT fails with zero observers", async () => {
    resetToastsForTest();
    const envId = providerPcEnvironment.id;
    // 故意不预置 environmentSettings(envId)，验证冷缓存下也可直接写入权威 settings
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const deferred: { releasePost?: () => void } = {};
    let postStarted = false;

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (
          method === "POST" &&
          url === `/api/local-agents/environments/${envId}/default-workspace`
        ) {
          postStarted = true;
          await new Promise<void>((resolve) => {
            deferred.releasePost = resolve;
          });
          return Response.json({
            ok: true,
            workspaceRoot: "/default/cold-ws",
            settings: {
              ...defaultAgentSettings(envId),
              workspaceRoots: ["/default/cold-ws"],
            },
          });
        }
        if (
          method === "PUT" &&
          url === `/api/local-agents/environments/${envId}/settings`
        ) {
          return Response.json(
            { error: "模拟排队的手动保存失败" },
            { status: 500 },
          );
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const authMut = authorizeDefaultWorkspaceMutationOptions(queryClient);
      const saveMut = saveEnvironmentSettingsMutationOptions(queryClient);

      const firstPost = authMut.mutationFn?.(envId, {} as never);
      await waitFor(() => expect(postStarted).toBe(true));

      // 在 POST 进行中排队一个最终会失败的 PUT
      const failingPut = saveMut
        .mutationFn?.(
          {
            envId,
            patch: {
              profile: "workspace",
              isolation: "worktree",
              network: false,
              workspaceRoots: ["/failed/ws"],
            },
          },
          {} as never,
        )
        .catch((err) => err);

      deferred.releasePost?.();
      const [postResult, putErr] = await Promise.all([firstPost, failingPut]);
      expect(postResult?.workspaceRoot).toBe("/default/cold-ws");
      expect(putErr).toBeInstanceOf(Error);

      // POST 权威结果必须已在队列内落地到冷缓存，绝不能因为后续排队的 PUT 失败而丢失
      const cached = queryClient.getQueryData<EnvironmentSettingsState>(
        localAgentKeys.environmentSettings(envId),
      );
      expect(cached?.settings.workspaceRoots).toEqual(["/default/cold-ws"]);
      expect(cached?.effectiveRoots).toEqual(["/default/cold-ws"]);
      expect(getPendingResourceWriteCountForTest(queryClient)).toBe(0);
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Repair R2 #4 (C#5): envRows merge per entry across tabs, instance PUT omits untouched/role fields, and DSH save only sends dirty fields", async () => {
    resetToastsForTest();
    const initialCodex: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-env-merge",
      environmentOnline: false,
      allowAsCore: false,
      allowAsSubagent: true,
      config: {
        commandPath: "codex",
        model: "gpt-5",
      },
      envVars: [
        { name: "OPENAI_API_KEY", value: "", sensitive: true, hasValue: true },
        { name: "OLD_PLAIN", value: "v1", sensitive: false, hasValue: true },
      ],
    };

    const instancePuts: Array<Record<string, unknown>> = [];
    const globalPuts: Array<Record<string, unknown>> = [];
    const globalState = sampleGlobalCoreSettings();

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (method === "PUT" && url.endsWith("/inst-env-merge")) {
          instancePuts.push(body);
          return Response.json({ instance: initialCodex });
        }
        if (method === "PUT" && url === "/api/settings/agent-core") {
          globalPuts.push(body);
          return Response.json({
            ...globalState,
            dshSubagent: {
              ...globalState.dshSubagent,
              ...(body.dshSubagent as Record<string, unknown>),
            },
          });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [providerServerEnvironment, providerPcEnvironment],
          });
        }
        return Response.json({ instances: [] });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const user = userEvent.setup({ document: globalThis.document });
      // A) 环境变量逐条目合并（Tab A 改 OPENAI_API_KEY + 删 OLD_PLAIN，Tab B 新增 TAB_B_VAR）
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={initialCodex}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      const envValueInputs = view.getAllByLabelText(
        "环境变量值",
      ) as HTMLInputElement[];
      await user.type(envValueInputs[0] as HTMLInputElement, "sk-tab-a-key");
      const removeButtons = view.getAllByRole("button", { name: "移除变量" });
      await user.click(removeButtons[1] as HTMLButtonElement);

      // Tab B 新增 TAB_B_VAR 并改了 model 后刷新到本页
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <InstanceDetailPane
            instance={{
              ...initialCodex,
              config: {
                ...initialCodex.config,
                model: "gpt-5.4",
              },
              envVars: [
                {
                  name: "OPENAI_API_KEY",
                  value: "",
                  sensitive: true,
                  hasValue: true,
                },
                {
                  name: "OLD_PLAIN",
                  value: "v1",
                  sensitive: false,
                  hasValue: true,
                },
                {
                  name: "TAB_B_VAR",
                  value: "from-tab-b",
                  sensitive: false,
                  hasValue: true,
                },
              ],
            }}
            onClone={() => {}}
            onDeleted={() => {}}
            onUpdated={() => {}}
            readOnly={false}
          />
        </QueryClientProvider>,
      );

      // 合并结果：保留 Tab A 改的 OPENAI_API_KEY、保持删除 OLD_PLAIN、同时保留 Tab B 新增 TAB_B_VAR
      expect(view.getByDisplayValue("sk-tab-a-key")).toBeDefined();
      expect(view.getByDisplayValue("from-tab-b")).toBeDefined();
      expect(view.queryByDisplayValue("OLD_PLAIN")).toBeNull();

      await user.click(view.getByRole("button", { name: "保存配置" }));
      await waitFor(() => expect(instancePuts).toHaveLength(1));
      expect(instancePuts[0]).toEqual({
        envVars: [
          { name: "OPENAI_API_KEY", value: "sk-tab-a-key", sensitive: true },
          { name: "TAB_B_VAR", value: "from-tab-b", sensitive: false },
        ],
      });
      expect("allowAsCore" in (instancePuts[0] ?? {})).toBe(false);
      expect("allowAsSubagent" in (instancePuts[0] ?? {})).toBe(false);
      expect("config" in (instancePuts[0] ?? {})).toBe(false);
      view.unmount();

      // B) 原生 DSH 保存仅提交用户实际修改的字段（只改职责说明时不附带 maxDepth）
      const pageClient = providersPageClient({ instances: [], detected: [] });
      pageClient.setQueryData(agentCoreKeys.global(), globalState);
      const pageView = renderProvidersPage(pageClient);
      const dshDetail = await pageView.findByTestId("native-engine-detail-dsh");
      const descInput = dshDetail.querySelector(
        'input:not([type="checkbox"])',
      ) as HTMLInputElement;
      await user.clear(descInput);
      await user.type(descInput, "只改职责说明不动嵌套深度");
      await user.click(pageView.getByRole("button", { name: "保存" }));

      await waitFor(() => expect(globalPuts).toHaveLength(1));
      expect(globalPuts[0]).toEqual({
        dshSubagent: {
          description: "只改职责说明不动嵌套深度",
        },
      });
      pageClient.clear();
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });

  test("Repair R2 #5 (C#11): clone finishing before concurrent rebind neither steals focus nor breaks rebind focus transfer", async () => {
    resetToastsForTest();
    const offlineServerInst: AgentInstanceView = {
      ...sampleInstance,
      id: "inst-clone-then-rebind",
      slug: "codex-srv-race",
      environmentId: "server",
      environmentName: "服务器本机",
      environmentOnline: false,
      name: "待迁移原实例",
      allowAsCore: true,
      allowAsSubagent: true,
    };
    const clonedInst: AgentInstanceView = {
      ...offlineServerInst,
      id: "inst-cloned-peer",
      slug: "codex-2",
      name: "Codex #2",
      enabled: false,
      allowAsCore: false,
    };
    const migratedInst: AgentInstanceView = {
      ...offlineServerInst,
      environmentId: providerPcEnvironment.id,
      environmentName: providerPcEnvironment.name,
      environmentOnline: true,
    };
    const globalState = sampleGlobalCoreSettings();
    const deferred: {
      resolveClone?: (res: Response) => void;
      resolveRebind?: (res: Response) => void;
    } = {};
    let serverInstances: AgentInstanceView[] = [offlineServerInst];
    let pcInstances: AgentInstanceView[] = [];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "admin-1",
      email: "admin@chisabot.test",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    queryClient.setQueryData(agentCoreKeys.global(), globalState);
    queryClient.setQueryData(localAgentKeys.environments(), [
      { ...providerServerEnvironment, online: false },
      providerPcEnvironment,
    ]);
    queryClient.setQueryData(localAgentKeys.instances("server"), serverInstances);
    queryClient.setQueryData(
      localAgentKeys.instances(providerPcEnvironment.id),
      pcInstances,
    );

    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "POST" && url === "/api/local-agents/instances") {
          return await new Promise<Response>((resolve) => {
            deferred.resolveClone = resolve;
          });
        }
        if (
          method === "PUT" &&
          url === `/api/local-agents/instances/${offlineServerInst.id}`
        ) {
          return await new Promise<Response>((resolve) => {
            deferred.resolveRebind = resolve;
          });
        }
        if (url === "/api/settings/agent-core") {
          return Response.json(globalState);
        }
        if (url === "/api/local-agents/environments") {
          return Response.json({
            environments: [
              { ...providerServerEnvironment, online: false },
              providerPcEnvironment,
            ],
          });
        }
        if (url.includes(`environmentId=${providerPcEnvironment.id}`)) {
          return Response.json({ instances: pcInstances });
        }
        if (url.startsWith("/api/local-agents/instances")) {
          return Response.json({ instances: serverInstances });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(mockFetch);

    try {
      const user = userEvent.setup({ document: globalThis.document });
      const view = renderProvidersPage(queryClient);

      // 切到服务器本机定位离线实例
      await user.click(
        await view.findByRole("combobox", { name: "选择运行环境" }),
      );
      await user.click(await view.findByRole("option", { name: /服务器本机/ }));
      expect(
        await view.findByRole("heading", { name: "待迁移原实例" }),
      ).toBeDefined();

      // 1) 先发起克隆（挂起中）
      await user.click(
        view.getByRole("button", { name: "新增同类型提供方实例" }),
      );
      await waitFor(() => expect(deferred.resolveClone).toBeDefined());

      // 2) 克隆尚未完成时再发起迁移（挂起中），之后用户未手动切换
      await user.click(
        view.getByRole("button", { name: /迁移到.*办公电脑/ }),
      );
      await waitFor(() => expect(deferred.resolveRebind).toBeDefined());

      // 3) 克隆先返回：不得抢走焦点到 Codex #2，也不得干扰正在进行的迁移焦点归属
      serverInstances = [offlineServerInst, clonedInst];
      deferred.resolveClone?.(Response.json({ instance: clonedInst }, { status: 201 }));
      await waitFor(() =>
        expect(view.getAllByText("Codex #2").length).toBeGreaterThan(0),
      );
      expect(view.getByRole("heading", { name: "待迁移原实例" })).toBeDefined();

      // 4) 迁移随后返回：顺利跟随迁移后的实例切入「办公电脑」
      serverInstances = [clonedInst];
      pcInstances = [migratedInst];
      deferred.resolveRebind?.(Response.json({ instance: migratedInst }));
      await waitFor(() => {
        expect(
          view.getByRole("combobox", { name: "选择运行环境" }).textContent,
        ).toContain("办公电脑");
        expect(
          view.getByRole("heading", { name: "待迁移原实例" }),
        ).toBeDefined();
      });
    } finally {
      queryClient.clear();
      fetchSpy.mockRestore();
      resetToastsForTest();
    }
  });
});
