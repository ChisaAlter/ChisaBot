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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { ConfirmHost } from "@/components/ui/confirm";
import type { PluginSkill } from "@/lib/plugins/queries";

type AdminSkillsRouteModule = typeof import("@/routes/_authed/admin/skills");

let adminSkillsModule: AdminSkillsRouteModule;
let registeredHere = false;
const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

const SHARED_SKILL: PluginSkill = {
  id: "daily-standup",
  slug: "daily-standup",
  ownerUserId: null,
  title: "每日站会整理",
  summary: "按昨日完成、今日计划与阻塞整理发言提纲",
  instructions: "1. 汇总昨日完成\n2. 列出今日计划",
  origin: "yours",
  installedBy: "admin@example.com",
  grantedTo: ["bot-1"],
  tools: ["github/list_prs"],
};

const PRIVATE_SKILL: PluginSkill = {
  id: "member-secret",
  slug: "member-secret",
  ownerUserId: "user-99",
  title: "成员私有技能",
  summary: "不应出现在共享技能页",
  instructions: "仅成员自己使用",
  origin: "yours",
  installedBy: "member@example.com",
  grantedTo: [],
  tools: [],
};

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  activeClients.push(client);
  return client;
}

function renderAdminSkills() {
  const Component = adminSkillsModule.Route.options.component;
  if (!Component) {
    throw new Error("Admin skills route component missing");
  }
  const queryClient = createClient();
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <ConfirmHost />
      </>
    ),
  });
  const adminSkillsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/skills",
    component: Component,
  });
  const settingsSkillsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/skills",
    component: () => <div>Settings Skills</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([adminSkillsRoute, settingsSkillsRoute]),
    history: createMemoryHistory({ initialEntries: ["/admin/skills"] }),
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  MotionGlobalConfig.skipAnimations = true;
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  adminSkillsModule = await import("@/routes/_authed/admin/skills");
}, 20_000);

afterEach(async () => {
  globalThis.fetch = originalFetch;
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("Admin shared skills screen", () => {
  test("requests scope=shared, filters out private member skills, and renders empty state when only private skills exist", async () => {
    const requestedUrls: string[] = [];
    let currentSkills: PluginSkill[] = [SHARED_SKILL, PRIVATE_SKILL];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);

      if (url.includes("/api/plugins")) {
        return new Response(
          JSON.stringify({
            catalogue: [],
            servers: [],
            skills: currentSkills,
            botsMayCallBack: true,
            redirectUri: null,
            composioConfigured: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/agents")) {
        return new Response(
          JSON.stringify({
            agents: [{ id: "bot-1", name: "Chisa" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderAdminSkills();
    await waitFor(() => {
      expect(view.queryByText("每日站会整理") !== null).toBe(true);
    });
    expect(
      requestedUrls.some((url) => url.includes("/api/plugins?scope=shared")),
    ).toBe(true);
    expect(view.queryByText("成员私有技能") === null).toBe(true);
    expect(view.queryByText("/member-secret") === null).toBe(true);

    cleanup();
    currentSkills = [PRIVATE_SKILL];
    const emptyView = renderAdminSkills();
    await waitFor(() => {
      expect(emptyView.queryByText(/暂无部署共享技能/) !== null).toBe(true);
    });
    expect(emptyView.queryByText("成员私有技能") === null).toBe(true);
  });

  test("opens Edit dialog from row title or Edit button with locked slug, guards dirty cancel, preserves draft on error, and saves with global: true", async () => {
    const savedBodies: Record<string, unknown>[] = [];
    let failNextSave = true;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.includes("/api/plugins/skills") && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        savedBodies.push(parsed);
        if (failNextSave) {
          failNextSave = false;
          return new Response(JSON.stringify({ error: "保存失败：网络异常" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ skills: [SHARED_SKILL] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/plugins")) {
        return new Response(
          JSON.stringify({
            catalogue: [],
            servers: [],
            skills: [SHARED_SKILL],
            botsMayCallBack: true,
            redirectUri: null,
            composioConfigured: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/agents")) {
        return new Response(
          JSON.stringify({
            agents: [{ id: "bot-1", name: "Chisa" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderAdminSkills();
    await waitFor(() => {
      expect(view.queryByText("每日站会整理") !== null).toBe(true);
    });

    // Click row title to open Edit dialog, then close immediately with no edits.
    fireEvent.click(view.getByText("每日站会整理"));
    await waitFor(() => {
      expect(view.queryByText("编辑共享技能") !== null).toBe(true);
    });
    const slugInput = view.getByLabelText("标识名") as HTMLInputElement;
    expect(slugInput.value).toBe("daily-standup");
    expect(slugInput.readOnly).toBe(true);
    expect(slugInput.disabled).toBe(true);

    // Closing without edits closes immediately without confirm dialog.
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(view.queryByText("编辑共享技能") === null).toBe(true);
    });

    // Reopen via Edit button, edit instructions, trigger dirty cancel guard, then keep editing.
    fireEvent.click(view.getByRole("button", { name: "编辑" }));
    await waitFor(() => {
      expect(view.queryByText("编辑共享技能") !== null).toBe(true);
    });

    const instructionsInput = view.getByLabelText("指令") as HTMLTextAreaElement;
    fireEvent.change(instructionsInput, {
      target: { value: "1. 昨日完成\n2. 今日计划\n3. 阻塞项" },
    });

    fireEvent.click(view.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(view.queryByText("放弃这次的改动？") !== null).toBe(true);
    });
    fireEvent.click(view.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => {
      expect(view.queryByText("放弃这次的改动？") === null).toBe(true);
    });
    expect(view.queryByText("编辑共享技能") !== null).toBe(true);

    // First submit fails: dialog stays open and draft instructions are preserved.
    fireEvent.click(view.getByRole("button", { name: "保存更改" }));
    await waitFor(() => {
      expect(view.queryAllByText("保存失败：网络异常").length).toBeGreaterThan(
        0,
      );
    });
    expect(view.queryByText("编辑共享技能") !== null).toBe(true);
    expect((view.getByLabelText("指令") as HTMLTextAreaElement).value).toBe(
      "1. 昨日完成\n2. 今日计划\n3. 阻塞项",
    );

    // Retry submit succeeds: sends global: true without tools and closes dialog.
    fireEvent.click(view.getByRole("button", { name: "保存更改" }));
    await waitFor(() => {
      expect(view.queryByText("编辑共享技能") === null).toBe(true);
    });

    const lastPayload = savedBodies[savedBodies.length - 1];
    expect(lastPayload).toEqual({
      slug: "daily-standup",
      title: "每日站会整理",
      summary: "按昨日完成、今日计划与阻塞整理发言提纲",
      instructions: "1. 昨日完成\n2. 今日计划\n3. 阻塞项",
      global: true,
    });
    expect("tools" in (lastPayload ?? {})).toBe(false);
  });

  test("removing a shared skill sends expectedScope=shared", async () => {
    const deletedUrls: string[] = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.includes("/api/plugins/skills/") && method === "DELETE") {
        deletedUrls.push(url);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/plugins")) {
        return new Response(
          JSON.stringify({
            catalogue: [],
            servers: [],
            skills: [SHARED_SKILL],
            botsMayCallBack: true,
            redirectUri: null,
            composioConfigured: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/agents")) {
        return new Response(
          JSON.stringify({
            agents: [{ id: "bot-1", name: "Chisa" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const view = renderAdminSkills();
    await waitFor(() => {
      expect(view.queryByText("每日站会整理") !== null).toBe(true);
    });

    fireEvent.click(view.getByRole("button", { name: "移除" }));
    await waitFor(() => {
      expect(
        view.queryByText("移除共享技能「每日站会整理」？") !== null,
      ).toBe(true);
    });

    const removeButtons = view.getAllByRole("button", { name: "移除" });
    const confirmButton = removeButtons[removeButtons.length - 1];
    if (!confirmButton) throw new Error("Confirm remove button not found");
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(deletedUrls.length).toBe(1);
    });
    expect(deletedUrls[0]).toContain(
      "/api/plugins/skills/daily-standup?expectedScope=shared",
    );
  });
});
