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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { deploymentKeys } from "@/lib/deployment/queries";
import { navGroups, visiblePages } from "@/lib/settings/registry";
import { searchSettings } from "@/lib/settings/search";
import { Route as ShareRoute } from "@/routes/_authed/settings/share";
import { resolveTaskSettingsTab } from "@/routes/_authed/settings/tasks";

const activeClients: QueryClient[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("settings registry member visibility and search filtering", () => {
  const memberWithWorkflows = {
    admin: false,
    extras: ["workflows"],
    accountsUi: true,
  };

  test("exposes share and workflows for non-admin members while keeping admin pages gated", () => {
    const pages = visiblePages(memberWithWorkflows);
    const share = pages.find((p) => p.id === "share");
    const workflows = pages.find((p) => p.id === "workflows");

    expect(share?.group).toBe("me");
    expect(workflows?.group).toBe("bots");

    // Admin-only pages remain hidden for non-admin members.
    for (const adminId of ["audit", "boundaries", "accounts", "system-update"]) {
      expect(pages.some((p) => p.id === adminId)).toBe(false);
    }

    const meGroup = navGroups(memberWithWorkflows).find(
      (g) => g.group.id === "me",
    );
    expect(meGroup?.pages.some((p) => p.id === "share")).toBe(true);
    const botsGroup = navGroups(memberWithWorkflows).find(
      (g) => g.group.id === "bots",
    );
    expect(botsGroup?.pages.some((p) => p.id === "workflows")).toBe(true);

    // Workflows still respects the extra="workflows" deployment flag.
    const withoutExtra = visiblePages({
      admin: false,
      extras: [],
      accountsUi: true,
    });
    expect(withoutExtra.some((p) => p.id === "workflows")).toBe(false);
    expect(withoutExtra.some((p) => p.id === "share")).toBe(true);
  });


  test("shows Magpie for admins on server deployments but hides it in desktop-local mode", () => {
    const adminServer = {
      admin: true,
      extras: [],
      accountsUi: true,
    };
    const adminDesktopLocal = {
      ...adminServer,
      desktopLocal: true,
    };

    expect(visiblePages(adminServer).some((page) => page.id === "magpie")).toBe(
      true,
    );
    expect(
      visiblePages(adminDesktopLocal).some((page) => page.id === "magpie"),
    ).toBe(false);
    expect(
      navGroups(adminDesktopLocal)
        .find((group) => group.group.id === "models")
        ?.pages.some((page) => page.id === "magpie"),
    ).toBe(false);

    expect(
      searchSettings("Magpie", adminServer).some((hit) => hit.id === "magpie"),
    ).toBe(true);
    expect(
      searchSettings("Magpie", adminDesktopLocal).some(
        (hit) => hit.id === "magpie" || hit.id.startsWith("magpie."),
      ),
    ).toBe(false);
  });

  test("filters admin-only share-invite item from searchSettings for non-admin members", () => {
    const memberInviteHits = searchSettings(
      "邀请进你的实例",
      memberWithWorkflows,
    );
    expect(memberInviteHits.some((h) => h.id === "share.share-invite")).toBe(
      false,
    );

    const memberRecipeHits = searchSettings("Bot 配方", memberWithWorkflows);
    expect(memberRecipeHits.some((h) => h.id === "share.share-recipes")).toBe(
      true,
    );

    const adminInviteHits = searchSettings("邀请进你的实例", {
      admin: true,
      extras: ["workflows"],
      accountsUi: true,
    });
    expect(adminInviteHits.some((h) => h.id === "share.share-invite")).toBe(
      true,
    );
  });
});

describe("ShareWithFriendsPage role gating", () => {
  async function renderSharePage(role: "admin" | "user") {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    activeClients.push(client);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ agents: [], skills: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
      id: `u-${role}`,
      email: `${role}@chisabot.local`,
      name: role === "admin" ? "管理员" : "普通成员",
      role,
      onboarding: null,
    });
    client.setQueryData(deploymentKeys.capabilities(), {
      accountsUi: true,
    });

    const ShareComponent = ShareRoute.options.component;
    if (!ShareComponent) throw new Error("ShareRoute missing component");
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: ShareComponent,
    });
    const accountsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/accounts",
      component: () => <div>{"账号"}</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, accountsRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    return render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  test("hides admin invite section and /admin/accounts link for non-admin members", async () => {
    const view = await renderSharePage("user");

    await waitFor(() => {
      expect(view.getByText("路径二 · 让朋友自己部署一份")).toBeTruthy();
    });
    expect(view.queryByText("路径一 · 邀请朋友加入你的实例")).toBeNull();
    expect(
      view.container.querySelector('a[href="/admin/accounts"]'),
    ).toBeNull();
  });

  test("shows admin invite section and /admin/accounts link for admin users", async () => {
    const view = await renderSharePage("admin");

    await waitFor(() => {
      expect(view.getByText("路径一 · 邀请朋友加入你的实例")).toBeTruthy();
    });
    expect(
      view.container.querySelector('a[href="/admin/accounts"]'),
    ).not.toBeNull();
  });
});

describe("TaskSettingsPage #find= hash to tab synchronization", () => {
  test("resolves #find=tasks.* hashes while preserving explicit ?tab= search precedence", () => {
    expect(resolveTaskSettingsTab(undefined, "#find=tasks.task-sources")).toBe(
      "sources",
    );
    expect(resolveTaskSettingsTab(undefined, "#find=tasks.task-context")).toBe(
      "context",
    );
    expect(
      resolveTaskSettingsTab(undefined, "#find=tasks.task-capabilities"),
    ).toBe("capabilities");
    expect(resolveTaskSettingsTab(undefined, "")).toBe("sources");

    // Explicit ?tab= takes priority over hash.
    expect(resolveTaskSettingsTab("sources", "#find=tasks.task-context")).toBe(
      "sources",
    );
    expect(
      resolveTaskSettingsTab("capabilities", "#find=tasks.task-sources"),
    ).toBe("capabilities");
  });
});
