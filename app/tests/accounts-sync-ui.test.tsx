import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ComponentType } from "react";
import { ConfirmHost } from "@/components/ui/confirm";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import {
  deleteAccount,
  type GatewayAccount,
  setAccountDisabled,
  setAccountRole,
} from "@/lib/accounts";
import { Route as AccountsRoute } from "@/routes/_authed/admin/accounts";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;

beforeAll(() => GlobalRegistrator.register());
beforeEach(() => {
  resetToastsForTest();
});
afterEach(async () => {
  await act(async () => cleanup());
  resetToastsForTest();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function installAccountsFetch(options: {
  syncStateByOp: {
    disable: boolean;
    role: boolean;
    delete: boolean;
  };
}) {
  let accounts: GatewayAccount[] = [
    {
      id: "u-admin",
      username: "admin",
      displayName: "管理员",
      role: "admin",
      disabled: false,
      builtin: false,
      createdAt: 1000,
      lastLoginAt: null,
    },
    {
      id: "u-member",
      username: "member",
      displayName: "测试成员",
      role: "user",
      disabled: false,
      builtin: false,
      createdAt: 2000,
      lastLoginAt: null,
    },
  ];

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url, "http://127.0.0.1");
      const pathname = parsed.pathname;
      const method = (init?.method ?? "GET").toUpperCase();

      if (pathname === "/auth/admin/accounts" && method === "GET") {
        return Response.json({
          me: "u-admin",
          accounts,
          invites: [],
          invitesEnabled: true,
        });
      }
      if (pathname === "/api/admin/quotas" && method === "GET") {
        return Response.json({ multiAccountAvailable: true, quotas: [] });
      }
      if (
        pathname.startsWith("/auth/admin/accounts/") &&
        method === "PATCH"
      ) {
        const id = decodeURIComponent(pathname.split("/").pop() ?? "");
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          disabled?: boolean;
          role?: "admin" | "user";
        };
        accounts = accounts.map((item) =>
          item.id === id
            ? {
                ...item,
                ...(body.disabled !== undefined
                  ? { disabled: body.disabled }
                  : {}),
                ...(body.role !== undefined ? { role: body.role } : {}),
              }
            : item,
        );
        const target = accounts.find((item) => item.id === id);
        const synced =
          body.role !== undefined
            ? options.syncStateByOp.role
            : options.syncStateByOp.disable;
        return Response.json(
          { ok: true, account: target, synced },
          { status: synced ? 200 : 202 },
        );
      }
      if (
        pathname.startsWith("/auth/admin/accounts/") &&
        method === "DELETE"
      ) {
        const id = decodeURIComponent(pathname.split("/").pop() ?? "");
        accounts = accounts.filter((item) => item.id !== id);
        const synced = options.syncStateByOp.delete;
        return Response.json(
          { ok: true, synced },
          { status: synced ? 200 : 202 },
        );
      }
      throw new Error(`Unexpected accounts test request: ${method} ${pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );
}

function renderAccountsScreen() {
  const Accounts = AccountsRoute.options.component as ComponentType;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/admin/accounts"] }),
    routeTree: createRootRoute({ component: () => <Accounts /> }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <Toaster />
      <ConfirmHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

test("accounts API helpers surface HTTP 202 synced=false and default missing synced to true", async () => {
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          disabled?: boolean;
          role?: "admin" | "user";
        };
        if (body.role) {
          return Response.json(
            {
              ok: true,
              account: {
                id: "u1",
                username: "u1",
                displayName: "U1",
                role: body.role,
                disabled: false,
                createdAt: 1,
              },
              synced: false,
            },
            { status: 202 },
          );
        }
        return Response.json({ ok: true, synced: false }, { status: 202 });
      }
      return Response.json({ ok: true }, { status: 200 });
    },
    { preconnect: originalFetch.preconnect },
  );

  expect((await setAccountDisabled("u1", true)).synced).toBe(false);
  expect((await setAccountRole("u1", "admin")).synced).toBe(false);
  expect((await deleteAccount("u1")).synced).toBe(true);
});

test("accounts admin UI shows info retrying toast on HTTP 202 synced=false and success toast on synced=true", async () => {
  installAccountsFetch({
    syncStateByOp: { disable: false, role: false, delete: false },
  });
  const pendingView = renderAccountsScreen();
  await pendingView.findByText("测试成员");

  fireEvent.click(
    pendingView.getByRole("button", { name: "「测试成员」的更多操作" }),
  );
  fireEvent.click(await pendingView.findByText("设为管理员…"));
  fireEvent.click(await pendingView.findByRole("button", { name: "设为管理员" }));
  await waitFor(() => {
    const alert = pendingView.getByRole("status");
    expect(alert.getAttribute("data-kind")).toBe("info");
    expect(alert.textContent).toContain("同步重试中");
  });
  resetToastsForTest();

  fireEvent.click(
    pendingView.getByRole("button", { name: "「测试成员」的更多操作" }),
  );
  fireEvent.click(await pendingView.findByText("停用…"));
  fireEvent.click(await pendingView.findByRole("button", { name: "停用" }));
  await waitFor(() => {
    const alert = pendingView.getByRole("status");
    expect(alert.getAttribute("data-kind")).toBe("info");
    expect(alert.textContent).toContain("已停用「测试成员」");
    expect(alert.textContent).toContain("同步重试中");
  });
  resetToastsForTest();

  fireEvent.click(
    pendingView.getByRole("button", { name: "「测试成员」的更多操作" }),
  );
  fireEvent.click(await pendingView.findByText("删除账号…"));
  fireEvent.click(await pendingView.findByRole("button", { name: "删除" }));
  await waitFor(() => {
    const alert = pendingView.getByRole("status");
    expect(alert.getAttribute("data-kind")).toBe("info");
    expect(alert.textContent).toContain("已删除「测试成员」");
    expect(alert.textContent).toContain("同步重试中");
  });

  cleanup();
  resetToastsForTest();

  installAccountsFetch({
    syncStateByOp: { disable: true, role: true, delete: true },
  });
  const syncedView = renderAccountsScreen();
  await syncedView.findByText("测试成员");

  fireEvent.click(
    syncedView.getByRole("button", { name: "「测试成员」的更多操作" }),
  );
  fireEvent.click(await syncedView.findByText("停用…"));
  fireEvent.click(await syncedView.findByRole("button", { name: "停用" }));
  await waitFor(() => {
    const alert = syncedView.getByRole("status");
    expect(alert.getAttribute("data-kind")).toBe("success");
    expect(alert.textContent).toContain("已停用「测试成员」");
    expect(alert.textContent).not.toContain("同步重试中");
  });
});
