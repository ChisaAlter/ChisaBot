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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { OrganizationManagement } from "@/components/settings/organization-management";
import { ConfirmHost } from "@/components/ui/confirm";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { type OrganizationState, organizationKeys } from "@/lib/organization";

const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

afterEach(async () => {
  cleanup();
  resetToastsForTest();
  globalThis.fetch = realFetch;
  while (activeClients.length > 0) activeClients.pop()?.clear();
  await act(async () => {});
});

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function baseState(
  role: "owner" | "admin" | "member" | "viewer",
): OrganizationState {
  const permissions: Record<typeof role, string[]> = {
    owner: [
      "bots.read",
      "bots.write",
      "bots.delete",
      "conversations.read",
      "conversations.write",
      "settings.read",
      "settings.write",
      "admin.access",
      "members.read",
      "members.manage",
      "audit.read",
      "credentials.manage",
      "organization.manage",
      "billing.manage",
    ],
    admin: [
      "bots.read",
      "bots.write",
      "bots.delete",
      "conversations.read",
      "conversations.write",
      "settings.read",
      "settings.write",
      "admin.access",
      "members.read",
      "members.manage",
      "audit.read",
      "credentials.manage",
    ],
    member: [
      "bots.read",
      "bots.write",
      "bots.delete",
      "conversations.read",
      "conversations.write",
      "settings.read",
      "settings.write",
      "members.read",
    ],
    viewer: [
      "bots.read",
      "conversations.read",
      "settings.read",
      "members.read",
    ],
  };
  return {
    organization: {
      id: "org_default",
      name: "默认组织",
      slug: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    membership: {
      organizationId: "org_default",
      role,
      permissions: permissions[role],
    },
    members: [
      {
        userId: "u-alice",
        email: "alice@example.com",
        name: "Alice",
        image: null,
        role: "owner",
        lastSignedInAt: "2026-01-02T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        userId: "u-bob",
        email: "bob@example.com",
        name: "Bob",
        image: null,
        role: "member",
        lastSignedInAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        userId: "u-carol",
        email: "carol@example.com",
        name: "Carol",
        image: null,
        role: "viewer",
        lastSignedInAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    invites: [
      {
        id: "inv_1",
        organizationId: "org_default",
        email: "pending@example.com",
        role: "member",
        invitedBy: "u-alice",
        expiresAt: "2099-01-01T00:00:00.000Z",
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        expired: false,
      },
    ],
  };
}

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  activeClients.push(client);
  return client;
}

function installFetch(
  initial: OrganizationState,
  currentUser: AuthenticatedUser,
) {
  let state = initial;
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/api/me") return jsonResponse({ user: currentUser });
    if (url === "/api/organization" && method === "GET") {
      return jsonResponse(state);
    }
    if (url === "/api/organization/invites/accept" && method === "POST") {
      return jsonResponse({
        membership: {
          organizationId: "org_default",
          userId: currentUser.id,
          role: "member",
        },
        organization: state.organization,
      });
    }
    if (url.endsWith("/invites") && method === "POST") {
      const invite = {
        id: "inv_new",
        organizationId: "org_default",
        email: (body as { email?: string }).email ?? null,
        role: (body as { role: "member" }).role,
        invitedBy: currentUser.id,
        expiresAt: "2099-01-01T00:00:00.000Z",
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        expired: false,
      };
      state = { ...state, invites: [...state.invites, invite] };
      return jsonResponse(
        {
          invite,
          token: "tok_new",
          url: "https://chisabot.example/settings/organization?invite=tok_new",
        },
        201,
      );
    }
    if (url.includes("/invites/") && method === "DELETE") {
      const id = url.split("/").at(-1);
      state = {
        ...state,
        invites: state.invites.filter((invite) => invite.id !== id),
      };
      return jsonResponse({ ok: true });
    }
    if (url.includes("/members/") && method === "PATCH") {
      const userId = url.split("/").at(-1);
      const role = (
        body as { role: OrganizationState["members"][number]["role"] }
      ).role;
      state = {
        ...state,
        members: state.members.map((member) =>
          member.userId === userId ? { ...member, role } : member,
        ),
      };
      return jsonResponse({
        member: { organizationId: "org_default", userId, role },
      });
    }
    if (url.includes("/members/") && method === "DELETE") {
      const userId = url.split("/").at(-1);
      state = {
        ...state,
        members: state.members.filter((member) => member.userId !== userId),
      };
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
  return { calls, getState: () => state };
}

const alice: AuthenticatedUser = {
  id: "u-alice",
  email: "alice@example.com",
  name: "Alice",
  role: "admin",
  organizationId: "org_default",
  orgRole: "owner",
  permissions: baseState("owner").membership.permissions,
  onboarding: null,
};

async function renderPage(options: {
  state: OrganizationState;
  user: AuthenticatedUser;
  inviteToken?: string;
  onInviteAccepted?: () => void;
}) {
  const client = createClient();
  client.setQueryData(authKeys.currentUser(), options.user);
  client.setQueryData(organizationKeys.all, options.state);
  const fetchMock = installFetch(options.state, options.user);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <>
        <OrganizationManagement
          inviteToken={options.inviteToken}
          onInviteAccepted={options.onInviteAccepted}
        />
        <ConfirmHost />
        <Toaster />
      </>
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
  return { ...view, client, ...fetchMock };
}

async function openSelectOptions(trigger: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    fireEvent.click(trigger);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  const listId = trigger.getAttribute("aria-controls");
  const root =
    (listId ? document.getElementById(listId) : null) ??
    document.querySelector<HTMLElement>(
      '[data-slot="select-content"][data-open]',
    ) ??
    document;
  return [...root.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectOption(option: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.pointerMove(option);
    fireEvent.mouseMove(option);
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe("OrganizationManagement settings page", () => {
  test("owner can change roles, invite members and remove a member", async () => {
    const state = baseState("owner");
    const { getByText, getByLabelText, getByRole, calls, queryByText } =
      await renderPage({ state, user: alice });

    await waitFor(() => {
      expect(getByText("成员 · 3")).toBeTruthy();
    });

    const roleTrigger = getByRole("combobox", { name: "Bob 的角色" });
    const roleOptions = await openSelectOptions(roleTrigger);
    const adminOption = roleOptions.find(
      (option) => option.textContent?.trim() === "管理员",
    );
    expect(adminOption).toBeTruthy();
    if (!adminOption) throw new Error("Missing 管理员 option");
    await selectOption(adminOption);
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.method === "PATCH" &&
            call.url.endsWith("/members/u-bob") &&
            (call.body as { role?: string })?.role === "admin",
        ),
      ).toBe(true);
    });

    fireEvent.change(getByLabelText("邀请邮箱（可选）"), {
      target: { value: "new@example.com" },
    });
    const inviteRoleTrigger = getByRole("combobox", { name: "邀请角色" });
    const inviteRoleOptions = await openSelectOptions(inviteRoleTrigger);
    const viewerOption = inviteRoleOptions.find(
      (option) => option.textContent?.trim() === "只读成员",
    );
    expect(viewerOption).toBeTruthy();
    if (!viewerOption) throw new Error("Missing 只读成员 option");
    await selectOption(viewerOption);
    fireEvent.click(getByRole("button", { name: /生成邀请链接/ }));
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.method === "POST" &&
            call.url.endsWith("/invites") &&
            (call.body as { email?: string; role?: string })?.email ===
              "new@example.com" &&
            (call.body as { role?: string })?.role === "viewer",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      const link = getByLabelText("邀请链接") as HTMLInputElement;
      expect(link.value).toContain("invite=tok_new");
    });

    fireEvent.click(getByRole("button", { name: "移除 Bob" }));
    await waitFor(() => {
      expect(getByText("移除成员「Bob」？")).toBeTruthy();
    });
    const confirmButtons = Array.from(
      document.querySelectorAll("button"),
    ).filter((button) => button.textContent?.trim() === "移除");
    expect(confirmButtons.length).toBeGreaterThan(0);
    fireEvent.click(confirmButtons[confirmButtons.length - 1] as HTMLElement);
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.method === "DELETE" && call.url.endsWith("/members/u-bob"),
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(queryByText("成员 · 2")).toBeTruthy();
    });
  });

  test("member without members.manage sees a read-only member list", async () => {
    const state = baseState("member");
    const memberUser: AuthenticatedUser = {
      ...alice,
      id: "u-bob",
      email: "bob@example.com",
      name: "Bob",
      role: "user",
      orgRole: "member",
      permissions: state.membership.permissions,
    };
    const { getByText, queryByRole } = await renderPage({
      state,
      user: memberUser,
    });

    await waitFor(() => {
      expect(getByText("成员 · 3")).toBeTruthy();
    });
    expect(getByText(/只能查看成员列表/)).toBeTruthy();
    expect(queryByRole("combobox", { name: "Bob 的角色" })).toBeNull();
    expect(queryByRole("button", { name: /生成邀请链接/ })).toBeNull();
    expect(queryByRole("button", { name: "移除 Bob" })).toBeNull();
  });

  test("viewer sees no invite or role controls and cannot edit the organization name", async () => {
    const state = baseState("viewer");
    const viewerUser: AuthenticatedUser = {
      ...alice,
      id: "u-carol",
      email: "carol@example.com",
      name: "Carol",
      role: "user",
      orgRole: "viewer",
      permissions: state.membership.permissions,
    };
    const { getByText, queryByLabelText, queryByRole } = await renderPage({
      state,
      user: viewerUser,
    });

    await waitFor(() => {
      expect(getByText("成员 · 3")).toBeTruthy();
    });
    expect(queryByLabelText("组织名称")).toBeNull();
    expect(queryByRole("button", { name: /生成邀请链接/ })).toBeNull();
    expect(queryByRole("button", { name: "移除 Bob" })).toBeNull();
  });

  test("accepts an invite token from the link and clears the query", async () => {
    const state = baseState("member");
    const newUser: AuthenticatedUser = {
      ...alice,
      id: "u-new",
      email: "new@example.com",
      name: "New",
      role: "user",
      orgRole: "member",
      permissions: state.membership.permissions,
    };
    let accepted = false;
    const { getByRole, calls } = await renderPage({
      state,
      user: newUser,
      inviteToken: "tok_invite",
      onInviteAccepted: () => {
        accepted = true;
      },
    });

    fireEvent.click(getByRole("button", { name: "接受邀请" }));
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.method === "POST" &&
            call.url === "/api/organization/invites/accept" &&
            (call.body as { token?: string })?.token === "tok_invite",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(accepted).toBe(true);
    });
  });
});
