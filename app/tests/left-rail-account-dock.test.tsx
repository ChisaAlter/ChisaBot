import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AccountDock } from "@/components/layout/account-menu";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { authKeys } from "@/lib/auth/keys";

const realFetch = globalThis.fetch;

function renderDock(options: { shortcuts?: boolean; initialPath?: string }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(authKeys.currentUser(), {
    id: "u1",
    name: "Chisa",
    email: "chisa@example.com",
    role: "admin",
    onboarding: null,
  });
  const element = (
    <SidebarProvider open onOpenChange={() => {}}>
      <AccountDock shortcuts={options.shortcuts ?? true} />
    </SidebarProvider>
  );
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => element,
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => element,
  });
  const tasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/tasks",
    component: () => element,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => element,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      indexRoute,
      channelRoute,
      tasksRoute,
      settingsRoute,
    ]),
    history: createMemoryHistory({
      initialEntries: [options.initialPath ?? "/channel/ch-1"],
    }),
  });
  const view = render(
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { ...view, router };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

describe("左栏账号停靠区：纯图标入口与导航", () => {
  test("任务/设置入口保持纯图标、可访问名与命中区类名，账号行保留头像与名字", async () => {
    const view = renderDock({ shortcuts: true });
    const dock = await view.findByTestId("sidebar-account-dock");
    expect(dock.className).toContain("side-acct-dock");

    const accountRow = dock.querySelector("button.acct-row");
    expect(accountRow).not.toBeNull();
    expect(accountRow?.textContent).toContain("Chisa");
    expect(dock.querySelector(".acct-ava .glass-avatar")).not.toBeNull();
    expect(dock.querySelector(".acct-name")?.textContent).toBe("Chisa");

    const tasks = view.getByRole("link", { name: "任务" });
    const settings = view.getByRole("link", { name: "设置" });
    for (const [link, label, href] of [
      [tasks, "任务", "/tasks"],
      [settings, "设置", "/settings"],
    ] as const) {
      expect(link.getAttribute("aria-label")).toBe(label);
      expect(link.getAttribute("title")).toBe(label);
      expect(link.getAttribute("href")).toBe(href);
      expect(link.className).toContain("chat-shortcut");
      expect(link.textContent?.trim()).toBe("");
      const icon = link.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(link.querySelectorAll("svg")).toHaveLength(1);
    }
  });

  test("点击任务/设置入口完成导航并标记当前页", async () => {
    const view = renderDock({ shortcuts: true });
    const tasks = await view.findByRole("link", { name: "任务" });

    fireEvent.click(tasks);
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe("/tasks");
    });
    await waitFor(() => {
      expect(
        view.getByRole("link", { name: "任务" }).getAttribute("aria-current"),
      ).toBe("page");
      expect(
        view.getByRole("link", { name: "设置" }).getAttribute("aria-current"),
      ).toBeNull();
    });

    fireEvent.click(view.getByRole("link", { name: "设置" }));
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe("/settings");
    });
    await waitFor(() => {
      expect(
        view.getByRole("link", { name: "设置" }).getAttribute("aria-current"),
      ).toBe("page");
      expect(
        view.getByRole("link", { name: "任务" }).getAttribute("aria-current"),
      ).toBeNull();
    });
  });

  test("设置/管理左栏不传 shortcuts 时只渲染账号行，不出现任务/设置入口", async () => {
    const view = renderDock({ shortcuts: false });
    const dock = await view.findByTestId("sidebar-account-dock");
    expect(dock.querySelectorAll("a.chat-shortcut")).toHaveLength(0);
    expect(view.queryByRole("link", { name: "任务" })).toBeNull();
    expect(view.queryByRole("link", { name: "设置" })).toBeNull();
    expect(dock.querySelector("button.acct-row")).not.toBeNull();
  });
});
