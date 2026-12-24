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
import { Route as AuditRoute } from "@/routes/_authed/admin/audit";

const activeClients: QueryClient[] = [];
const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalAnchorClick = HTMLAnchorElement.prototype.click;

type FetchCall = { url: string; method: string; body?: unknown };

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  HTMLAnchorElement.prototype.click = originalAnchorClick;
  for (const client of activeClients.splice(0)) client.clear();
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function renderAuditPage() {
  const calls: FetchCall[] = [];
  let retentionDays: number | null = 365;
  let retentionSource: "setting" | "env" | "default" = "default";
  const events = [
    {
      id: "evt-1",
      actorUserId: "u1",
      initiatorKind: "person",
      initiatorId: null,
      eventType: "quota.changed",
      targetType: "user",
      targetId: "u2",
      payload: { after: { dailyTokenLimit: 1000 } },
      createdAt: "2026-12-20T10:00:00.000Z",
    },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.startsWith("/api/agents")) return jsonResponse({ agents: [] });
    if (url.startsWith("/api/admin/audit-events/export")) {
      return new Response("id,createdAt\r\nevt-1,2026-12-20\r\n", {
        status: 200,
        headers: { "content-type": "text/csv" },
      });
    }
    if (url.startsWith("/api/admin/audit-events")) {
      return jsonResponse({ events });
    }
    if (url === "/api/admin/audit-retention" && method === "PUT") {
      const next = (body as { days: number | null }).days;
      retentionDays = next;
      retentionSource = "setting";
      return jsonResponse({
        days: retentionDays,
        source: retentionSource,
        defaultDays: 365,
        envDays: null,
        settingDays: retentionDays,
        updatedBy: "admin-1",
        updatedAt: "2026-12-24T00:00:00.000Z",
      });
    }
    if (url === "/api/admin/audit-retention") {
      return jsonResponse({
        days: retentionDays,
        source: retentionSource,
        defaultDays: 365,
        envDays: null,
        settingDays: retentionSource === "setting" ? retentionDays : null,
        updatedBy: retentionSource === "setting" ? "admin-1" : null,
        updatedAt:
          retentionSource === "setting" ? "2026-12-24T00:00:00.000Z" : null,
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as unknown as typeof fetch;

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  activeClients.push(client);
  const AuditComponent = AuditRoute.options.component;
  if (!AuditComponent) throw new Error("AuditRoute missing component");
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: AuditComponent,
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
  await waitFor(() => {
    expect(view.getByText("修改配额")).toBeTruthy();
  });
  return { view, calls };
}

describe("admin audit page filters, export and retention", () => {
  test("renders events and applies date, actor, target and event filters", async () => {
    const { view, calls } = await renderAuditPage();
    fireEvent.change(view.getByLabelText("操作者 ID"), {
      target: { value: "u1" },
    });
    fireEvent.change(view.getByLabelText("目标类型"), {
      target: { value: "user" },
    });
    fireEvent.change(view.getByLabelText("目标 ID"), {
      target: { value: "u2" },
    });
    fireEvent.change(view.getByLabelText("事件类型"), {
      target: { value: "quota.changed" },
    });
    fireEvent.change(view.getByLabelText("开始时间"), {
      target: { value: "2026-12-01T00:00" },
    });
    fireEvent.change(view.getByLabelText("结束时间"), {
      target: { value: "2026-12-24T00:00" },
    });
    fireEvent.click(view.getByText("应用筛选"));

    await waitFor(() => {
      const filtered = calls.find(
        (call) =>
          call.url.startsWith("/api/admin/audit-events?") &&
          call.url.includes("actorUserId=u1"),
      );
      expect(filtered).toBeTruthy();
      const params = new URL(filtered?.url ?? "", "http://localhost")
        .searchParams;
      expect(params.get("actorUserId")).toBe("u1");
      expect(params.get("targetType")).toBe("user");
      expect(params.get("targetId")).toBe("u2");
      expect(params.get("eventType")).toBe("quota.changed");
      expect(params.get("from")).toBe(
        new Date("2026-12-01T00:00").toISOString(),
      );
      expect(params.get("to")).toBe(new Date("2026-12-24T00:00").toISOString());
    });
  });

  test("preset tabs still filter by refused events", async () => {
    const { view, calls } = await renderAuditPage();
    fireEvent.click(view.getByText("已阻止"));
    await waitFor(() => {
      const filtered = calls.find((call) =>
        call.url.includes("eventType=computer.action_refused"),
      );
      expect(filtered).toBeTruthy();
    });
  });

  test("exports CSV with the active filters and downloads a file", async () => {
    const { view, calls } = await renderAuditPage();
    const downloads: string[] = [];
    URL.createObjectURL = (() =>
      "blob:audit-export") as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => undefined) as typeof URL.revokeObjectURL;
    HTMLAnchorElement.prototype.click = function click(
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    };
    fireEvent.change(view.getByLabelText("操作者 ID"), {
      target: { value: "u1" },
    });
    fireEvent.click(view.getByText("应用筛选"));
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes("actorUserId=u1"))).toBe(
        true,
      );
    });
    fireEvent.click(view.getByText("导出 CSV"));
    await waitFor(() => {
      const exportCall = calls.find((call) =>
        call.url.startsWith("/api/admin/audit-events/export?"),
      );
      expect(exportCall).toBeTruthy();
      const params = new URL(exportCall?.url ?? "", "http://localhost")
        .searchParams;
      expect(params.get("format")).toBe("csv");
      expect(params.get("actorUserId")).toBe("u1");
      expect(downloads.some((name) => name.endsWith(".csv"))).toBe(true);
    });
  });

  test("shows current retention and saves a new retention window", async () => {
    const { view, calls } = await renderAuditPage();
    expect(view.getByText("当前保留期：")).toBeTruthy();
    expect(view.getByText("365 天")).toBeTruthy();
    fireEvent.change(view.getByLabelText("审计保留天数"), {
      target: { value: "90" },
    });
    fireEvent.click(view.getByText("保存保留策略"));
    await waitFor(() => {
      const put = calls.find(
        (call) =>
          call.url === "/api/admin/audit-retention" && call.method === "PUT",
      );
      expect(put?.body).toEqual({ days: 90 });
    });
    await waitFor(() => {
      expect(view.getByText("90 天")).toBeTruthy();
    });
  });
});
