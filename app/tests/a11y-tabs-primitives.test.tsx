import { afterEach, describe, expect, test } from "bun:test";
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
import { useState } from "react";
import { ShortcutsDialog } from "@/components/settings/shortcuts-dialog";
import { TaskBoard } from "@/components/task-center/task-board";
import { GlassTabs } from "@/components/ui/liquid-glass";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { taskCenterKeys } from "@/lib/task-center-api";

const activeClients: QueryClient[] = [];

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("shared Base UI Tabs primitive", () => {
  test("supports ArrowRight, ArrowLeft, Home, End, roving tabIndex, data-active=true, and aria-controls/aria-labelledby", async () => {
    function DemoTabs() {
      const [val, setVal] = useState("a");
      return (
        <Tabs onValueChange={(next) => setVal(String(next))} value={val}>
          <TabsList aria-label="演示分类">
            <TabsTrigger value="a">{"甲"}</TabsTrigger>
            <TabsTrigger value="b">{"乙"}</TabsTrigger>
            <TabsTrigger value="c">{"丙"}</TabsTrigger>
          </TabsList>
          <TabsContent value="a">{"内容甲"}</TabsContent>
          <TabsContent value="b">{"内容乙"}</TabsContent>
          <TabsContent value="c">{"内容丙"}</TabsContent>
        </Tabs>
      );
    }

    const view = render(<DemoTabs />);
    const tabs = view.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[0]?.getAttribute("data-active")).toBe("true");
    expect(tabs[0]?.tabIndex).toBe(0);
    expect(tabs[1]?.tabIndex).toBe(-1);
    expect(tabs[2]?.tabIndex).toBe(-1);

    const panelA = view.getByRole("tabpanel");
    expect(panelA.textContent).toBe("内容甲");
    expect(tabs[0]?.getAttribute("aria-controls")).toBe(panelA.id);
    expect(panelA.getAttribute("aria-labelledby")).toBe(tabs[0]?.id);

    await act(async () => {
      tabs[0]?.focus();
      fireEvent.keyDown(tabs[0] as HTMLElement, { key: "ArrowRight" });
      await Promise.resolve();
    });
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]?.getAttribute("data-active")).toBe("true");
    expect(tabs[1]?.tabIndex).toBe(0);
    expect(view.getByRole("tabpanel").textContent).toBe("内容乙");

    await act(async () => {
      fireEvent.keyDown(tabs[1] as HTMLElement, { key: "End" });
      await Promise.resolve();
    });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    expect(view.getByRole("tabpanel").textContent).toBe("内容丙");

    await act(async () => {
      fireEvent.keyDown(tabs[2] as HTMLElement, { key: "Home" });
      await Promise.resolve();
    });
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(view.getByRole("tabpanel").textContent).toBe("内容甲");

    await act(async () => {
      fireEvent.keyDown(tabs[0] as HTMLElement, { key: "ArrowLeft" });
      await Promise.resolve();
    });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
  });

  test("preserveVisibility keeps all responsive panels visible without hidden attribute while keeping tabpanel linkage", () => {
    const view = render(
      <Tabs defaultValue="now">
        <TabsList aria-label="响应列">
          <TabsTrigger value="now">{"现在"}</TabsTrigger>
          <TabsTrigger value="next">{"接下来"}</TabsTrigger>
        </TabsList>
        <TabsContent keepMounted preserveVisibility value="now">
          {"列一"}
        </TabsContent>
        <TabsContent keepMounted preserveVisibility value="next">
          {"列二"}
        </TabsContent>
      </Tabs>,
    );

    const panels = view.getAllByRole("tabpanel");
    expect(panels).toHaveLength(2);
    expect(panels[0]?.hasAttribute("hidden")).toBe(false);
    expect(panels[1]?.hasAttribute("hidden")).toBe(false);
  });
});

describe("GlassTabs panel linkage", () => {
  test("emits deterministic id and aria-controls for role=tablist when idPrefix or getPanelId is supplied", () => {
    const view = render(
      <div>
        <GlassTabs<"screen" | "activity">
          ariaLabel="视图切换"
          idPrefix="comp"
          items={[
            { value: "screen", label: "画面" },
            { value: "activity", label: "活动" },
          ]}
          onValueChange={() => undefined}
          role="tablist"
          value="screen"
        />
        <div
          aria-labelledby="comp-tab-screen"
          id="comp-panel-screen"
          role="tabpanel"
        >
          {"画面面板"}
        </div>
      </div>,
    );

    const tabs = view.getAllByRole("tab");
    expect(tabs[0]?.id).toBe("comp-tab-screen");
    expect(tabs[0]?.getAttribute("aria-controls")).toBe("comp-panel-screen");
    expect(tabs[1]?.id).toBe("comp-tab-activity");
    expect(tabs[1]?.getAttribute("aria-controls")).toBe("comp-panel-activity");
  });
});

describe("ShortcutsDialog accessible tablist", () => {
  test("provides aria-label on tablist, arrow navigation, and linked tabpanel", async () => {
    const view = render(
      <ShortcutsDialog onOpenChange={() => undefined} open />,
    );

    await waitFor(() => {
      expect(view.getByRole("tablist", { name: "快捷键分类" })).toBeTruthy();
    });

    const tablist = view.getByRole("tablist", { name: "快捷键分类" });
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBeGreaterThanOrEqual(3);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    const panel = view.getByRole("tabpanel");
    expect(tabs[0]?.getAttribute("aria-controls")).toBe(panel.id);

    await act(async () => {
      (tabs[0] as HTMLElement).focus();
      fireEvent.keyDown(tabs[0] as HTMLElement, { key: "ArrowRight" });
      await Promise.resolve();
    });
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  });
});

describe("TaskBoard accessible tablists", () => {
  test("keeps non-tab action buttons outside role=tablist and exposes responsive tabpanels", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        mutations: { retry: false },
      },
    });
    activeClients.push(client);
    client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
      id: "u-1",
      email: "admin@chisabot.local",
      name: "管理员",
      role: "admin",
      onboarding: null,
    });
    client.setQueryData(taskCenterKeys.boards, {
      boards: [],
      roots: [],
    });

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => (
        <TaskBoard
          onOpenSources={() => undefined}
          onOpenTask={() => undefined}
          tasks={[]}
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const sourceTablist = view.getByRole("tablist", { name: "看板来源切换" });
    // Every button inside the source tablist must be role="tab" (action button sits outside).
    const buttonsInTablist = Array.from(
      sourceTablist.querySelectorAll("button"),
    );
    expect(buttonsInTablist.length).toBeGreaterThan(0);
    expect(
      buttonsInTablist.every((btn) => btn.getAttribute("role") === "tab"),
    ).toBe(true);

    const configBtn = view.getByRole("button", {
      name: "配置授权目录以连接 Markdown 看板",
    });
    expect(sourceTablist.contains(configBtn)).toBe(false);

    const mobileTablist = view.getByRole("tablist", { name: "看板列切换" });
    const mobileTabs = Array.from(
      mobileTablist.querySelectorAll('[role="tab"]'),
    );
    expect(mobileTabs).toHaveLength(4);
    const colSections = Array.from(
      view.container.querySelectorAll("section.tc-board-col"),
    );
    expect(colSections).toHaveLength(4);
    expect(colSections.every((el) => el.getAttribute("role") === "tabpanel")).toBe(
      true,
    );
    expect(colSections.every((el) => !el.hasAttribute("hidden"))).toBe(true);
  });
});
