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
import { useState } from "react";
import { type LivePanel, livePanelKeys } from "@/components/panels/live-panels-query";
import { toast } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  publishBotActivity,
  publishBotTelemetry,
  recordCompletedBotTelemetry,
} from "@/lib/agents/bot-activity";
import { publishBotChat } from "@/lib/agents/bot-chat-context";
import {
  markBotDeleted,
  resetDeletedGuardForTests,
} from "@/lib/agents/deleted-guard";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import type { ApprovalInboxData } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/keys";
import {
  installLoginRedirect,
  isAuthRedirecting,
  registerSignNavigator,
  registerUnauthorizedRevalidator,
  resetLoginRedirectForTests,
} from "@/lib/auth/login-redirect";
import { signOutMutationOptions } from "@/lib/auth/mutations";
import { createCurrentUserRevalidator } from "@/lib/auth/queries";
import { channelKeys } from "@/lib/channels/queries";
import { botChatFilesQueryOptions } from "@/lib/chat-files";
import { ClientError } from "@/lib/client";
import { confirmKeys } from "@/lib/confirmations";
import { workerKeys } from "@/lib/conversations/workers";
import { taskCenterKeys } from "@/lib/task-center-api";
import { workflowKeys } from "@/lib/workflows";
import { createAppQueryClient } from "@/query-client";
import type { ConfirmRequestView } from "../../shared/confirmations";
import type { UserFormField } from "../../shared/user-form";
import type {
  WorkflowDefinition,
  WorkflowRunView,
} from "../../shared/workflows";

let GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
let UserFormFields: typeof import("@/components/approvals/user-form-fields").UserFormFields;
let StructuredQuestionBody: typeof import("@/components/approvals/user-form-fields").StructuredQuestionBody;
let PendingInbox: typeof import("@/components/approvals/inbox").PendingInbox;
let WorkflowEditor: typeof import("@/components/workflows/editor").WorkflowEditor;
let RunWorkflowDialog: typeof import("@/components/workflows/run-dialog").RunWorkflowDialog;
let WorkflowRunRoute: typeof import("@/routes/_authed/_app/workflows.runs.$runId").Route;
let PanelRail: typeof import("@/components/panels/panel-rail").PanelRail;
let LivePanelList: typeof import("@/components/panels/live-panels").LivePanelList;
let TaskBoard: typeof import("@/components/task-center/task-board").TaskBoard;
let BotProfileRoute: typeof import("@/routes/_authed/_app/bots.$agentId").Route;
let AgentDialog: typeof import("@/components/agents/agent-dialog").AgentDialog;
let BotFilesAndPagesSection: typeof import("@/components/bot-profile/files-section").BotFilesAndPagesSection;

let registeredHere = false;
const realFetch = globalThis.fetch;
const activeQueryClients: QueryClient[] = [];
const cleanups: (() => void)[] = [];

function makeQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeQueryClients.push(qc);
  return qc;
}

function makeAgent(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    title: "测试助手",
    roleDescription: "",
    avatarSeed: id,
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    canDelete: true,
    mine: true,
  };
}

function makePanel(id: string, botId: string, title: string): LivePanel {
  return {
    id,
    botId,
    title,
    status: "ready",
    spec: JSON.stringify({
      root: "root",
      elements: { root: { type: "Text", props: { text: title } } },
    }),
    sources: [],
    instruction: title,
    refreshMinutes: null,
    dataSources: [],
    error: null,
    refreshedAt: "2026-12-16T00:00:00.000Z",
    nextRefreshAt: null,
    refreshing: false,
    canUndoEdit: false,
    createdAt: "2026-12-16T00:00:00.000Z",
  };
}

function makeWorkflowDef(overrides?: Partial<WorkflowDefinition>): WorkflowDefinition {
  return {
    format: "chisabot.workflow/v1",
    version: "1",
    slug: "wf-demo",
    name: "测试工作流",
    icon: "⚙️",
    description: "说明",
    bots: [{ key: "writer", name: "写手" }],
    inputs: [
      { key: "topic", label: "主题", type: "text", required: true },
      { key: "color", label: "颜色", type: "select", options: ["红"] },
      { key: "count", label: "数量", type: "number" },
    ],
    steps: [{ id: "s1", name: "第一步", bot: "writer", prompt: "写一下" }],
    constraints: {},
    ...overrides,
  };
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
    glassShellMod,
    formMod,
    inboxMod,
    wfEditorMod,
    wfRunDialogMod,
    wfRunRouteMod,
    panelRailMod,
    livePanelsMod,
    taskBoardMod,
    botRouteMod,
    agentDialogMod,
    filesSectionMod,
  ] = await Promise.all([
    import("@/components/layout/glass-shell"),
    import("@/components/approvals/user-form-fields"),
    import("@/components/approvals/inbox"),
    import("@/components/workflows/editor"),
    import("@/components/workflows/run-dialog"),
    import("@/routes/_authed/_app/workflows.runs.$runId"),
    import("@/components/panels/panel-rail"),
    import("@/components/panels/live-panels"),
    import("@/components/task-center/task-board"),
    import("@/routes/_authed/_app/bots.$agentId"),
    import("@/components/agents/agent-dialog"),
    import("@/components/bot-profile/files-section"),
  ]);
  GlassShell = glassShellMod.GlassShell;
  UserFormFields = formMod.UserFormFields;
  StructuredQuestionBody = formMod.StructuredQuestionBody;
  PendingInbox = inboxMod.PendingInbox;
  WorkflowEditor = wfEditorMod.WorkflowEditor;
  RunWorkflowDialog = wfRunDialogMod.RunWorkflowDialog;
  WorkflowRunRoute = wfRunRouteMod.Route;
  PanelRail = panelRailMod.PanelRail;
  LivePanelList = livePanelsMod.LivePanelList;
  TaskBoard = taskBoardMod.TaskBoard;
  BotProfileRoute = botRouteMod.Route;
  AgentDialog = agentDialogMod.AgentDialog;
  BotFilesAndPagesSection = filesSectionMod.BotFilesAndPagesSection;
});

beforeEach(() => {
  resetLoginRedirectForTests();
  resetDeletedGuardForTests();
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1440,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  window.matchMedia = ((query: string) => {
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    let matches = false;
    if (maxMatch) matches = 1440 <= Number(maxMatch[1]);
    else if (minMatch) matches = 1440 >= Number(minMatch[1]);
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as typeof window.matchMedia;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  for (const botId of ["bot-a", "bot-b", "bot-xingling", "bot-zhimeng"]) {
    publishBotActivity(botId, null);
    publishBotTelemetry(botId, null);
    recordCompletedBotTelemetry(botId, null);
  }
  cleanup();
  for (const qc of activeQueryClients.splice(0)) {
    qc.clear();
  }
  globalThis.fetch = realFetch;
  resetLoginRedirectForTests();
  resetDeletedGuardForTests();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("Wave 2 Shell / Auth / React Query (#12, #13)", () => {
  test("#12 non-gateway 401 dedupe-refetches /api/me, redirects to /sign when /api/me returns 401, and suppresses 401 toast only while redirecting", async () => {
    const appQc = createAppQueryClient();
    activeQueryClients.push(appQc);
    appQc.setQueryData(authKeys.currentUser(), {
      id: "u1",
      name: "Alice",
      email: "a@example.com",
      role: "member",
      onboarding: null,
    });

    let meCalls = 0;
    let navigatedToSign = 0;
    const toastErrors: string[] = [];
    const origToastError = toast.error;
    toast.error = ((msg: string) => {
      toastErrors.push(msg);
      return 0;
    }) as typeof toast.error;
    cleanups.push(() => {
      toast.error = origToastError;
    });

    cleanups.push(
      registerSignNavigator(() => {
        navigatedToSign += 1;
      }),
    );
    cleanups.push(
      registerUnauthorizedRevalidator(createCurrentUserRevalidator(appQc)),
    );

    const fakeWin = {
      location: {
        href: "http://localhost/tasks",
        pathname: "/tasks",
        search: "",
        hash: "",
        replace: () => {
          navigatedToSign += 1;
        },
      } as unknown as Location,
      fetch: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.includes("/api/me")) {
          meCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "session expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    };

    installLoginRedirect(fakeWin);
    globalThis.fetch = fakeWin.fetch;

    // Two concurrent non-gateway 401s must dedupe to a single /api/me call.
    await Promise.all([
      fakeWin.fetch("/api/agents"),
      fakeWin.fetch("/api/tasks"),
    ]);

    expect(meCalls).toBe(1);
    expect(navigatedToSign).toBe(1);
    expect(isAuthRedirecting()).toBe(true);
    expect(appQc.getQueryData(authKeys.currentUser())).toBeNull();

    // While redirect is active, global 401 error toast is suppressed.
    appQc.getMutationCache().config.onError?.(
      new ClientError("未登录", 401),
      undefined,
      undefined,
      { options: {} } as never,
      {} as never,
    );
    expect(toastErrors).toHaveLength(0);

    // When no redirect is active (e.g., business 401 with valid session), 401 toast IS shown.
    resetLoginRedirectForTests();
    appQc.getMutationCache().config.onError?.(
      new ClientError("上游凭证无效", 401),
      undefined,
      undefined,
      { options: {} } as never,
      {} as never,
    );
    expect(toastErrors.length).toBe(1);
    expect(toastErrors[0]?.length).toBeGreaterThan(0);
  });

  test("#13 signOutMutationOptions clears the entire React Query cache, not just authKeys", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(authKeys.currentUser(), { id: "u1", name: "Alice" });
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);
    qc.setQueryData(workflowKeys.library, { workflows: [], runs: [] });
    qc.setQueryData(livePanelKeys.list("bot-a"), [makePanel("p1", "bot-a", "面板1")]);

    let cancelled = false;
    const origCancel = qc.cancelQueries.bind(qc);
    qc.cancelQueries = (async (...args: Parameters<typeof origCancel>) => {
      cancelled = true;
      return origCancel(...args);
    }) as typeof qc.cancelQueries;

    const opts = signOutMutationOptions(qc);
    await opts.mutationFn?.(undefined as never, {} as never);
    await opts.onSuccess?.(undefined as never, undefined as never, undefined as never, {} as never);

    expect(cancelled).toBe(true);
    expect(qc.getQueryData(authKeys.currentUser())).toBeUndefined();
    expect(qc.getQueryData(agentKeys.list(false))).toBeUndefined();
    expect(qc.getQueryData(workflowKeys.library)).toBeUndefined();
    expect(qc.getQueryData(livePanelKeys.list("bot-a"))).toBeUndefined();
  });
});

describe("Wave 2 Living Island (#14, #15, #55)", () => {
  async function renderIsland(qc: QueryClient) {
    const navigated: string[] = [];
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => (
        <GlassShell scope="app" sidebar={<aside />}>
          <div>{"stage"}</div>
        </GlassShell>
      ),
    });
    const channelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$id",
      component: () => <div data-testid="channel-target">{"channel"}</div>,
    });
    const newChannelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/new",
      component: () => <div data-testid="channel-new">{"new"}</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, channelRoute, newChannelRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    router.subscribe("onResolved", (evt) => {
      navigated.push(evt.toLocation.pathname);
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
    return { ...view, router, navigated };
  }

  function makeIslandQc(workers: unknown[] = []) {
    const qc = makeQueryClient();
    qc.setQueryData(authKeys.currentUser(), { id: "u1", name: "User" });
    qc.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [],
    });
    qc.setQueryData(confirmKeys.recent, []);
    qc.setQueryData(agentKeys.list(false), [
      makeAgent("bot-xingling", "星灵"),
      makeAgent("bot-zhimeng", "织梦"),
    ]);
    qc.setQueryData(channelKeys.list(), {
      pages: [
        {
          channels: [
            {
              id: "ch-xingling",
              name: "星灵会话",
              summary: "主题A",
              agentIds: ["bot-xingling"],
              threadId: "t-xingling",
              active: true,
              lastMessageAt: "2026-12-16T00:00:00.000Z",
              lastMessage: null,
              lastMessageAgentId: null,
              createdAt: "2026-12-16T00:00:00.000Z",
              pinned: false,
              lastReadAt: null,
            },
            {
              id: "ch-zhimeng",
              name: "织梦会话",
              summary: "主题B",
              agentIds: ["bot-zhimeng"],
              threadId: "t-zhimeng",
              active: true,
              lastMessageAt: "2026-12-16T00:00:00.000Z",
              lastMessage: null,
              lastMessageAgentId: null,
              createdAt: "2026-12-16T00:00:00.000Z",
              pinned: false,
              lastReadAt: null,
            },
          ],
          nextCursor: null,
        },
      ],
      pageParams: [""],
    });
    qc.setQueryData(workerKeys.owner, workers);
    return qc;
  }

  test("#14 background-bot error persists across frames and dismissing does not fall into done", async () => {
    const qc = makeIslandQc();
    // User is viewing bot-xingling, while bot-zhimeng runs in background and errors.
    cleanups.push(
      publishBotChat({
        agentId: "bot-xingling",
        fallbackName: "星灵",
        settingsOpen: false,
        computerOpen: false,
        needsYou: false,
        freshTopic: false,
        canSettings: false,
        canComputer: false,
        canNewTopic: false,
        toggleSettings: () => {},
        toggleComputer: () => {},
        newTopic: () => {},
      }),
    );

    const view = await renderIsland(qc);

    act(() => {
      publishBotActivity("bot-zhimeng", "working");
      publishBotTelemetry("bot-zhimeng", {
        phase: "working",
        toolCategory: "search",
        startedAt: Date.now() - 1000,
        recentSteps: [],
        turnPromptExcerpt: "检索资料",
        hadTools: true,
        doneLabel: null,
        interruptedKind: null,
        errorTitle: null,
        errorHint: null,
        retryable: false,
      });
    });

    await waitFor(() => {
      expect(
        view.getByTestId("living-island-shell").getAttribute("data-state"),
      ).toBe("working");
    });

    // Background bot finishes with error
    act(() => {
      publishBotActivity("bot-zhimeng", null);
      publishBotTelemetry("bot-zhimeng", {
        phase: "working",
        toolCategory: null,
        startedAt: null,
        recentSteps: [],
        turnPromptExcerpt: null,
        hadTools: true,
        doneLabel: null,
        interruptedKind: "error",
        errorTitle: "上游模型超时",
        errorHint: "请稍后重试",
        retryable: true,
      });
    });

    // Wait multiple ticks to confirm error does NOT vanish on next frame
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    const shell = view.getByTestId("living-island-shell");
    expect(shell.getAttribute("data-state")).toBe("error");

    // Expand and dismiss error -> should transition to idle, NOT done
    fireEvent.click(view.getByTestId("working-crew-chip-bot-zhimeng"));
    fireEvent.click(view.getByTestId("living-island-dismiss-error"));

    await waitFor(() => {
      expect(shell.getAttribute("data-state")).toBe("idle");
    });
  });

  test("#15 single-stop button navigates on 1st click when not stoppable, and cancels single worker when 1 worker is running", async () => {
    // Case A: 1 busy bot, no stop handler, no workers -> "进对话", 1st click navigates directly
    const qcA = makeIslandQc([]);
    const viewA = await renderIsland(qcA);

    act(() => {
      publishBotActivity("bot-xingling", "working");
      publishBotTelemetry("bot-xingling", {
        phase: "working",
        toolCategory: "general",
        startedAt: Date.now(),
        recentSteps: [],
        turnPromptExcerpt: "处理任务",
        hadTools: false,
        doneLabel: null,
        interruptedKind: null,
        errorTitle: null,
        errorHint: null,
        retryable: false,
      });
    });

    await waitFor(() => {
      expect(
        viewA.getByTestId("working-crew-chip-bot-xingling"),
      ).toBeTruthy();
    });

    fireEvent.click(viewA.getByTestId("working-crew-chip-bot-xingling"));
    const stopBtnA = viewA.getByTestId("living-island-stop-single");
    expect(stopBtnA.textContent).toBe("进对话");
    fireEvent.click(stopBtnA);
    // Must NOT arm "确认停止？"
    expect(stopBtnA.getAttribute("data-armed")).toBe("false");
    await waitFor(() => {
      expect(viewA.router.state.location.pathname).toBe("/channel/ch-xingling");
    });
    cleanup();

    // Case B: 1 busy bot with 1 active worker (and no local stop handler) -> cancels worker on 2nd click
    const cancelBodies: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/workers") && init?.method === "POST") {
        cancelBodies.push(JSON.parse(String(init.body)));
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const qcB = makeIslandQc([
      {
        id: "w-1",
        agentId: "bot-xingling",
        parentThreadId: "t-xingling",
        status: "running",
        title: "抓取网页",
        startedAt: new Date().toISOString(),
      },
    ]);
    const viewB = await renderIsland(qcB);

    await waitFor(() => {
      expect(
        viewB.getByTestId("working-crew-chip-bot-xingling"),
      ).toBeTruthy();
    });
    fireEvent.click(viewB.getByTestId("working-crew-chip-bot-xingling"));
    const stopBtnB = viewB.getByTestId("living-island-stop-single");
    expect(stopBtnB.textContent).toBe("停止任务");
    fireEvent.click(stopBtnB);
    expect(stopBtnB.textContent).toBe("确认停止？");
    fireEvent.click(stopBtnB);

    await waitFor(() => {
      expect(cancelBodies).toEqual([{ workerId: "w-1", action: "cancel" }]);
    });
  });

  test("#55 switching crew tab updates .dyn-intent-label to focused bot summary", async () => {
    const qc = makeIslandQc([]);
    const view = await renderIsland(qc);

    act(() => {
      publishBotActivity("bot-xingling", "thinking");
      publishBotTelemetry("bot-xingling", {
        phase: "thinking",
        toolCategory: null,
        startedAt: Date.now(),
        recentSteps: [],
        turnPromptExcerpt: "星灵思考中",
        hadTools: false,
        doneLabel: null,
        interruptedKind: null,
        errorTitle: null,
        errorHint: null,
        retryable: false,
      });
      publishBotActivity("bot-zhimeng", "working");
      publishBotTelemetry("bot-zhimeng", {
        phase: "working",
        toolCategory: "search",
        startedAt: Date.now(),
        recentSteps: [],
        turnPromptExcerpt: "织梦检索中",
        hadTools: true,
        doneLabel: null,
        interruptedKind: null,
        errorTitle: null,
        errorHint: null,
        retryable: false,
      });
    });

    await waitFor(() => {
      expect(view.getByTestId("working-crew-chip-bot-xingling")).toBeTruthy();
    });
    fireEvent.click(view.getByTestId("working-crew-chip-bot-xingling"));

    const labelEl = view.container.querySelector(".dyn-intent-label");
    expect(labelEl).not.toBeNull();
    const primaryLabel = labelEl?.textContent ?? "";

    // Click secondary bot tab in Layer 2
    const zhimengTab = view.getByRole("tab", { name: /织梦/ });
    fireEvent.click(zhimengTab);

    await waitFor(() => {
      const updated = view.container.querySelector(".dyn-intent-label")?.textContent ?? "";
      expect(updated).not.toBe(primaryLabel);
      expect(updated).toContain("资料");
    });
  });
});

describe("Wave 2 Approvals & Structured Questions (#16, #17, #56)", () => {
  test("#16 required confirm field without defaultValue allows explicit 否 choice and submits false", () => {
    const submitted: Record<string, unknown>[] = [];
    const fields: UserFormField[] = [
      { id: "ack", type: "confirm", label: "是否立即重启", required: true },
    ];
    const view = render(
      <UserFormFields
        busy={false}
        expired={false}
        fields={fields}
        onSubmit={(ans) => submitted.push(ans)}
      />,
    );

    const form = view.getByTestId("user-form-fields") as HTMLFormElement;
    // Submitting without explicit choice fails validation
    fireEvent.submit(form);
    expect(submitted).toHaveLength(0);
    expect(view.getByRole("alert")).toBeTruthy();

    // Clicking explicit "否" button sets false and submits cleanly
    const noBtn = view.container.querySelector<HTMLButtonElement>(
      'button[data-confirm-choice="no"]',
    );
    expect(noBtn).not.toBeNull();
    if (!noBtn) throw new Error("expected noBtn");
    fireEvent.click(noBtn);
    expect(noBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.submit(form);
    expect(submitted).toEqual([{ ack: false }]);
  });

  test("#17 StructuredQuestionBody awaits onSubmitText before clearing and preserves text / resets option on failure", async () => {
    let shouldFail = true;
    const received: string[] = [];
    const view = render(
      <StructuredQuestionBody
        onSubmitFields={() => {}}
        onSubmitText={async (response) => {
          received.push(response);
          await new Promise((r) => setTimeout(r, 10));
          if (shouldFail) throw new Error("network down");
        }}
        questionText="请选择方案：A. 方案甲 B. 方案乙"
      />,
    );

    const textarea = view.getByLabelText("你的回答") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "保留我的输入" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));

    // While in flight and after rejection, typed answer MUST NOT be lost
    await waitFor(() => {
      expect(received).toEqual(["保留我的输入"]);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(textarea.value).toBe("保留我的输入");

    // Quick option click that fails must reset aria-pressed back to false
    const optA = view.getByRole("button", { name: /A\. 方案甲/ });
    fireEvent.click(optA);
    await waitFor(() => {
      expect(optA.getAttribute("aria-pressed")).toBe("false");
    });

    // Now succeed -> text clears only after resolution
    shouldFail = false;
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
  });

  test("#56 bulk approval partial failure deselects succeeded batch and still refreshes cache", async () => {
    const qc = makeQueryClient();
    const confirms: ConfirmRequestView[] = [
      {
        id: "c-1",
        agentId: "bot-a",
        threadId: "th-1",
        toolCallId: null,
        category: "message",
        tool: "send_email",
        title: "发送邮件",
        target: "team@example.com",
        details: [],
        status: "pending",
        decidedVia: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        decidedAt: null,
        expiresAt: "2099-12-16T00:00:00.000Z",
      },
    ];
    const approvals: ApprovalInboxData = {
      enabled: true,
      requests: [
        {
          id: "r-1",
          status: "pending",
          createdAt: "2026-12-16T00:00:00.000Z",
          action: {
            botId: "bot-a",
            toolCallId: "tc-1",
            threadId: "th-1",
            toolRef: "github/create_issue",
            scope: "repo",
            effect: "write",
            args: {},
            target: {},
          },
        } as unknown as ApprovalInboxData["requests"][number],
      ],
      rules: [],
      teamRules: [],
      questions: [],
    };
    qc.setQueryData(confirmKeys.recent, confirms);
    qc.setQueryData(["approvals"], approvals);
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);
    qc.setQueryData(taskCenterKeys.decisions("pending"), {
      pages: [{ outbox: [], nextCursor: null }],
      pageParams: [null],
    });
    qc.setQueryData(taskCenterKeys.decisions("resolved"), {
      pages: [{ outbox: [], nextCursor: null }],
      pageParams: [null],
    });

    let approvalsRefetched = 0;
    let confirmsRefetched = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/confirmations/bulk") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            results: [{ id: "c-1", ok: true }],
            succeeded: 1,
            failed: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/approvals/bulk") && init?.method === "POST") {
        return new Response(JSON.stringify({ error: "上游审批服务不可用" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/confirmations")) {
        confirmsRefetched += 1;
        return new Response(JSON.stringify({ requests: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/approvals")) {
        approvalsRefetched += 1;
        return new Response(JSON.stringify(approvals), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ outbox: [], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <PendingInbox />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const checkboxes = await view.findAllByRole("checkbox");
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    // Select both the confirmation item and the upstream approval item
    for (const cb of checkboxes) {
      if (cb.getAttribute("aria-label")?.includes("全选")) continue;
      fireEvent.click(cb);
    }

    const bulkAllow = await view.findByRole("button", { name: /批量允许/ });
    fireEvent.click(bulkAllow);

    await waitFor(() => {
      expect(confirmsRefetched).toBeGreaterThanOrEqual(1);
      expect(approvalsRefetched).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("Wave 2 Workflows (#18, #19, #57)", () => {
  test("#18 WorkflowEditor select options keep separators while typing and numeric inputs never corrupt to NaN", () => {
    const qc = makeQueryClient();
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);
    qc.setQueryData(["plugins", "page"], { plugins: [], skills: [] });

    let latestDef = makeWorkflowDef();
    function Harness() {
      const [val, setVal] = useState(latestDef);
      return (
        <WorkflowEditor
          onChange={(next) => {
            latestDef = next;
            setVal(next);
          }}
          value={val}
        />
      );
    }

    const view = render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );

    // Select options input: typing trailing comma does NOT vanish
    const optionsInput = view.getByDisplayValue("红") as HTMLInputElement;
    fireEvent.focus(optionsInput);
    fireEvent.change(optionsInput, { target: { value: "红," } });
    expect(optionsInput.value).toBe("红,");
    fireEvent.change(optionsInput, { target: { value: "红, 绿, 蓝" } });
    expect(optionsInput.value).toBe("红, 绿, 蓝");
    expect(latestDef.inputs[1]?.options).toEqual(["红", "绿", "蓝"]);
    fireEvent.blur(optionsInput);
    expect(optionsInput.value).toBe("红，绿，蓝");

    // Numeric constraint input: typing non-digits never produces NaN
    const maxTokensInput = view.getByPlaceholderText("60000") as HTMLInputElement;
    fireEvent.focus(maxTokensInput);
    fireEvent.change(maxTokensInput, { target: { value: "abc" } });
    expect(Number.isNaN(latestDef.constraints?.maxTokens)).toBe(false);
    expect(latestDef.constraints?.maxTokens).toBeUndefined();
    fireEvent.change(maxTokensInput, { target: { value: "12000" } });
    expect(latestDef.constraints?.maxTokens).toBe(12000);
  });

  test("#19 RunWorkflowDialog preserves user inputs when detail refetches with a new def reference", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(agentKeys.list(false), [
      makeAgent("bot-a", "小A"),
      makeAgent("bot-b", "小B"),
    ]);
    qc.setQueryData(workflowKeys.detail("wf-1"), {
      workflow: {
        id: "wf-1",
        definition: makeWorkflowDef(),
      },
    });

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => (
        <RunWorkflowDialog onOpenChange={() => {}} workflowId="wf-1" />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const topicInput = (await view.findByLabelText(/主题/)) as HTMLInputElement;
    fireEvent.change(topicInput, { target: { value: "我写好的参数" } });
    expect(topicInput.value).toBe("我写好的参数");

    // Simulate background refetch returning a brand-new def object reference
    act(() => {
      qc.setQueryData(workflowKeys.detail("wf-1"), {
        workflow: {
          id: "wf-1",
          definition: makeWorkflowDef(),
        },
      });
    });

    expect(topicInput.value).toBe("我写好的参数");
  });

  test("#57 workflow run actions invalidate workflowKeys.library alongside workflowKeys.run", async () => {
    const qc = makeQueryClient();
    const run: WorkflowRunView = {
      id: "run-1",
      workflowId: "wf-1",
      workflowName: "测试流",
      workflowIcon: "⚙️",
      status: "failed",
      trigger: "manual",
      inputs: {},
      bindings: {},
      tools: {},
      steps: [
        {
          id: "s1",
          name: "第一步",
          botId: "bot-a",
          botName: "小A",
          roleKey: "writer",
          roleName: "写手",
          status: "failed",
          skills: [],
          output: "",
          error: "boom",
        },
      ],
      usage: { tokens: 10, steps: 1, elapsedMs: 100 },
      limits: { maxTokens: 1000, maxSteps: 5, timeLimitMinutes: 20, stepTimeoutMinutes: 5 },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    } as unknown as WorkflowRunView;

    qc.setQueryData(workflowKeys.run("run-1"), run);
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);

    const invalidatedKeys: unknown[][] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = (async (filters) => {
      if (filters?.queryKey) invalidatedKeys.push([...filters.queryKey]);
      return origInvalidate(filters);
    }) as typeof qc.invalidateQueries;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ run }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const RunComp = WorkflowRunRoute.options.component as React.ComponentType;
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const runRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/workflows/runs/$runId",
      component: () => <RunComp />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([runRoute]),
      history: createMemoryHistory({ initialEntries: ["/workflows/runs/run-1"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const retryStepBtn = await view.findByRole("button", { name: "重试此步" });
    fireEvent.click(retryStepBtn);

    await waitFor(() => {
      const hasRun = invalidatedKeys.some(
        (k) => k[0] === "workflows" && k[1] === "run" && k[2] === "run-1",
      );
      const hasLib = invalidatedKeys.some(
        (k) => k[0] === "workflows" && k[1] === "library",
      );
      expect(hasRun).toBe(true);
      expect(hasLib).toBe(true);
    });
  });
});

describe("Wave 2 Panels Rail & TaskBoard (#20, #21, #58)", () => {
  test("无执行节点时只读历史，切换节点同步浏览器入口和接管轮询", async () => {
    const { RegisterBotChat } = await import("@/components/agents/bot-chat-actions");
    const { useBotComputerTab } = await import("@/lib/chat/use-bot-computer");
    const { controlStores } = await import("@/lib/computers/use-control");
    const { deploymentKeys } = await import("@/lib/deployment/queries");
    const qc = makeQueryClient();
    const botId = "optional-browser";
    qc.setQueryData(authKeys.currentUser(), { id: "u1", name: "User" });
    qc.setQueryData(agentKeys.list(false), [makeAgent(botId, "小松")]);
    const setAvailable = (computerAvailable: boolean) =>
      qc.setQueryData(deploymentKeys.capabilities(), {
        deploymentMode: "server",
        computerAvailable,
        generativeUi: false,
        extras: [],
      });
    setAvailable(false);
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/computers/")) requests.push(url);
      if (url.endsWith("/control")) {
        return Response.json({ state: "none", holder: "bot", requested: false });
      }
      if (url.includes("/activity?")) {
        return Response.json({ steps: [], nextCursor: null, retentionDays: 90 });
      }
      return Response.json({ items: [], requests: [], preferences: {} });
    }) as unknown as typeof fetch;

    function Chat() {
      const [watch, setWatch] = useState<boolean | undefined>(true);
      const [open, setOpen, available] = useBotComputerTab(botId, watch, setWatch);
      return (
        <>
          <RegisterBotChat
            agentId={botId}
            computerAvailable={available}
            computerOpen={open}
            onComputerChange={setOpen}
          />
          <PanelRail />
        </>
      );
    }
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const route = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Chat });
    const router = createRouter({
      routeTree: rootRoute.addChildren([route]),
      history: createMemoryHistory({ initialEntries: [`/?agent=${botId}`] }),
    });
    await router.load();
    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(await view.findByText("暂无操作记录")).toBeTruthy();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/activity?");
    fireEvent.click(view.getByRole("button", { name: "操作记录" }));
    expect(await view.findByTestId("rail-tab-activity")).toBeTruthy();
    expect(view.queryByTestId("rail-tab-computer")).toBeNull();
    act(() => { setAvailable(true); });
    expect(await view.findByTestId("rail-tab-computer")).toBeTruthy();
    await waitFor(() => expect(requests.some((url) => url.endsWith("/control"))).toBe(true));
    act(() => { setAvailable(false); });
    await waitFor(() => {
      expect(view.queryByTestId("rail-tab-computer")).toBeNull();
      expect([...controlStores.keys()].some((key) => key.endsWith(botId))).toBe(false);
    });
  });

  test("#20 PanelRailBody shows skeleton and ErrorCard when switching to a bot whose panels fail even after another bot had panels", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: false,
          staleTime: 0,
        },
      },
    });
    activeQueryClients.push(qc);
    qc.setQueryData(agentKeys.list(false), [
      makeAgent("bot-a", "小A"),
      makeAgent("bot-b", "小B"),
    ]);
    qc.setQueryData(livePanelKeys.list("bot-a"), [
      makePanel("p-a1", "bot-a", "A 的面板"),
    ]);

    let rejectBotB!: () => void;
    let botBFailMode = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("botId=bot-b")) {
        await new Promise<void>((resolve) => {
          rejectBotB = resolve;
        });
        if (botBFailMode) {
          return new Response(JSON.stringify({ error: "面板读取失败" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ items: [makePanel("p-a1", "bot-a", "A 的面板")] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <PanelRail />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/?agent=bot-a"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    // 首选动态，面板按 Bot 独立打开和固定。
    const activity = await view.findByTestId("rail-tab-activity");
    expect(activity.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(view.getByTestId("rail-tab-panels"));
    await waitFor(() => {
      expect(view.container.textContent).toContain("A 的面板");
    });
    fireEvent.click(view.getByRole("button", { name: "固定到动态下方" }));
    fireEvent.click(activity);
    await waitFor(() => {
      expect(view.container.querySelector(".rail-pinned")?.textContent).toContain("A 的面板");
    });

    // Switch to Bot B while its request is pending -> must show skeleton
    await act(async () => {
      await router.navigate({ to: "/", search: { agent: "bot-b" } as never });
    });
    expect(view.container.querySelector(".rail-pinned")).toBeNull();
    expect(view.getByTestId("rail-tab-activity").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(view.getByTestId("rail-tab-panels"));
    await waitFor(() => {
      expect(view.getByTestId("rail-panels-skeleton")).toBeTruthy();
    });

    // Release Bot B request with 500 -> must show ErrorCard + Retry button
    act(() => {
      rejectBotB();
    });
    await waitFor(() => {
      expect(view.getByTestId("rail-panels-retry")).toBeTruthy();
    });
    botBFailMode = false;
  });

  test("#21 LivePanelList delete-undo and rollback write back to panel.botId, never current botId", async () => {
    const qc = makeQueryClient();
    const panelA = makePanel("p-a1", "bot-a", "A 的监控");
    const panelB = makePanel("p-b1", "bot-b", "B 的监控");
    qc.setQueryData(livePanelKeys.list("bot-a"), [panelA]);
    qc.setQueryData(livePanelKeys.list("bot-b"), [panelB]);

    let capturedUndo: (() => void) | null = null;
    const origUndo = toast.undo;
    toast.undo = ((_msg: string, onUndo: () => void) => {
      capturedUndo = onUndo;
      return 0;
    }) as typeof toast.undo;
    cleanups.push(() => {
      toast.undo = origUndo;
    });

    let resolveDelete!: () => void;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/live-panels/p-a1") && init?.method === "DELETE") {
        await new Promise<void>((r) => {
          resolveDelete = r;
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/restore")) {
        return new Response(JSON.stringify({ panel: panelA }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("botId=bot-a")) {
        return new Response(JSON.stringify({ items: [panelA] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ items: [panelB] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <LivePanelList active={true} botId="bot-a" width={400} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const moreBtn = await view.findByRole("button", {
      name: "「A 的监控」的更多操作",
    });
    fireEvent.click(moreBtn);
    const deleteItem = await view.findByRole("menuitem", { name: /删除/ });
    fireEvent.click(deleteItem);

    await waitFor(() => {
      expect(capturedUndo).not.toBeNull();
    });
    expect(qc.getQueryData<LivePanel[]>(livePanelKeys.list("bot-a"))).toEqual([]);

    // Switch LivePanelList to bot-b BEFORE clicking Undo
    view.rerender(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <LivePanelList active={true} botId="bot-b" width={400} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    act(() => {
      resolveDelete();
      capturedUndo?.();
    });

    await waitFor(() => {
      const botACache = qc.getQueryData<LivePanel[]>(livePanelKeys.list("bot-a")) ?? [];
      expect(botACache.some((p) => p.id === "p-a1")).toBe(true);
    });
    const botBCache = qc.getQueryData<LivePanel[]>(livePanelKeys.list("bot-b")) ?? [];
    expect(botBCache.map((p) => p.id)).toEqual(["p-b1"]);
  });

  test("#58 TaskBoard allows moving first Markdown card to bottom of same lane and auto-clears suppressClickIdRef", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(authKeys.currentUser(), {
      id: "u1",
      name: "Admin",
      role: "admin",
    });
    qc.setQueryData(taskCenterKeys.boards, {
      boards: [{ boardId: "b1", label: "主看板", relPath: "board.md" }],
      availableRoots: [],
    });
    qc.setQueryData(taskCenterKeys.capabilities, { capabilities: [] });
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);
    qc.setQueryData(taskCenterKeys.boardView("b1"), {
      board: {
        boardId: "b1",
        label: "主看板",
        revision: "rev-3",
        writable: true,
        lanes: { now: "现在", next: "接下来", later: "以后" },
        docs: [],
        cards: [
          {
            id: "card-1",
            title: "第一张卡",
            lane: "now",
            movable: true,
            tags: [],
            body: "内容1",
            checkboxes: { done: 0, total: 0 },
          },
          {
            id: "card-2",
            title: "第二张卡",
            lane: "now",
            movable: true,
            tags: [],
            body: "内容2",
            checkboxes: { done: 0, total: 0 },
          },
        ],
      },
    });

    const movePayloads: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/move") && init?.method === "POST") {
        movePayloads.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            board: qc.getQueryData<{ board: unknown }>(
              taskCenterKeys.boardView("b1"),
            )?.board,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <TaskBoard onOpenTask={() => {}} tasks={[]} />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    // Switch to Markdown board "主看板"
    const boardTab = await view.findByRole("tab", { name: /主看板/ });
    fireEvent.click(boardTab);

    const card1El = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>(
        '[data-board-card-id="card-1"]',
      );
      if (!el) throw new Error("card-1 not mounted");
      return el;
    });
    const nowCol = view.container.querySelector<HTMLElement>(
      '[data-drop-lane="now"]',
    );
    expect(nowCol).not.toBeNull();
    const columnsEl = view.container.querySelector<HTMLElement>(
      ".tc-board-columns",
    );
    expect(columnsEl).not.toBeNull();

    // Stub elementFromPoint to return the bottom of the same lane ("now")
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = (() => nowCol) as typeof document.elementFromPoint;
    cleanups.push(() => {
      document.elementFromPoint = origElementFromPoint;
    });

    // Drag card-1 > 6px and drop at bottom of its own "now" lane
    fireEvent.pointerDown(card1El, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    if (columnsEl) {
      fireEvent.pointerMove(columnsEl, { clientX: 10, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(columnsEl, { clientX: 10, clientY: 80, pointerId: 1 });
    }

    await waitFor(() => {
      expect(movePayloads.length).toBe(1);
    });
    expect(movePayloads[0]).toMatchObject({
      cardId: "card-1",
      targetLane: "now",
      beforeCardId: null,
    });

    // Next tick auto-clears suppressClickIdRef so next real click opens card detail
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    const card1Btn = card1El.querySelector<HTMLButtonElement>("button");
    expect(card1Btn).not.toBeNull();
    if (card1Btn) fireEvent.click(card1Btn);
    await waitFor(() => {
      expect(document.body.textContent).toContain("内容1");
    });
  });
});

describe("Wave 2 Bots / Agents (#22, #59, #60)", () => {
  test("#22 deleted bot renders ErrorCard on /bots/$agentId and error alert in AgentDialog instead of infinite skeleton", async () => {
    markBotDeleted("bot-gone");
    const qc = makeQueryClient();

    const BotComp = BotProfileRoute.options.component as React.ComponentType;
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const botRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots/$agentId",
      component: () => <BotComp />,
    });
    const botsIndexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots",
      component: () => <div>{"bots"}</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([botRoute, botsIndexRoute]),
      history: createMemoryHistory({ initialEntries: ["/bots/bot-gone"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(await view.findByText("找不到这个机器人")).toBeTruthy();

    // AgentDialog for deleted bot must also show alert, not infinite skeleton
    const dialogRouter = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <AgentDialog agentId="bot-gone" onClose={() => {}} open={true} />
        ),
      }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await dialogRouter.load();
    const dialogView = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={dialogRouter} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(await dialogView.findByText("无法加载这个机器人。")).toBeTruthy();
  });

  test("#59 BotFilesAndPagesSection guards loadMore against agentId switches and toasts on failure", async () => {
    const qc = makeQueryClient();
    const makeBatch = (prefix: string) =>
      Array.from({ length: 31 }, (_, i) => ({
        id: `${prefix}-${i}`,
        name: `${prefix}-file-${i}.txt`,
        url: `/files/${prefix}-${i}.txt`,
        mimeType: "text/plain",
        kind: "upload" as const,
        workspacePath: null,
        size: 100,
        createdAt: new Date(Date.now() - i * 1000).toISOString(),
      }));

    qc.setQueryData(botChatFilesQueryOptions("bot-a").queryKey, makeBatch("a"));
    qc.setQueryData(botChatFilesQueryOptions("bot-b").queryKey, makeBatch("b"));
    qc.setQueryData(["pages"], []);

    const toastErrors: string[] = [];
    const origToastError = toast.error;
    toast.error = ((msg: string) => {
      toastErrors.push(msg);
      return 0;
    }) as typeof toast.error;
    cleanups.push(() => {
      toast.error = origToastError;
    });

    let resolveBotAMore!: () => void;
    let failBotBMore = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("agentId=bot-a")) {
        await new Promise<void>((r) => {
          resolveBotAMore = r;
        });
        return new Response(
          JSON.stringify({
            files: [
              {
                id: "a-stale-extra",
                name: "STALE-FROM-BOT-A.txt",
                url: "/files/stale.txt",
                mimeType: "text/plain",
                size: 50,
                createdAt: new Date().toISOString(),
                agentId: "bot-a",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("agentId=bot-b") && failBotBMore) {
        return new Response(JSON.stringify({ error: "分页读取失败" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    let switchBot!: (next: string) => void;
    function FilesHarness() {
      const [agentId, setAgentId] = useState("bot-a");
      switchBot = setAgentId;
      return <BotFilesAndPagesSection agentId={agentId} />;
    }

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <FilesHarness />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const loadMoreBtn = await view.findByRole("button", { name: /加载更多/ });
    fireEvent.click(loadMoreBtn);

    // Switch to bot-b while bot-a's loadMore is in-flight
    act(() => {
      switchBot("bot-b");
    });
    // Now resolve bot-a's late response -> MUST be ignored
    act(() => {
      resolveBotAMore();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(view.container.textContent).not.toContain("STALE-FROM-BOT-A.txt");

    // Clicking loadMore on bot-b fails -> shows toast.error cleanly
    const loadMoreB = await view.findByRole("button", { name: /加载更多/ });
    fireEvent.click(loadMoreB);
    await waitFor(() => {
      expect(toastErrors.length).toBeGreaterThanOrEqual(1);
    });
    failBotBMore = false;
  });

  test("#60 AgentDialog 去聊天 button closes dialog when opening chat", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(agentKeys.detail("bot-a"), makeAgent("bot-a", "小A"));
    qc.setQueryData(agentKeys.list(false), [makeAgent("bot-a", "小A")]);
    qc.setQueryData(channelKeys.list(), {
      pages: [{ channels: [], nextCursor: null }],
      pageParams: [""],
    });

    let closedCount = 0;
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => (
        <AgentDialog
          agentId="bot-a"
          onClose={() => {
            closedCount += 1;
          }}
          open={true}
        />
      ),
    });
    const newChatRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/new",
      component: () => <div data-testid="opened-chat">{"chat"}</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, newChatRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const chatBtn = await view.findByRole("button", { name: "去聊天" });
    fireEvent.click(chatBtn);

    expect(closedCount).toBe(1);
  });
});
