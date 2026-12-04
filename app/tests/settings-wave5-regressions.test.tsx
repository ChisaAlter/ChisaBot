import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { ExecutionNodePanel } from "@/components/settings/execution-node-panel";
import { PersonalSourcesSection } from "@/components/settings/personal-sources";
import { ConfirmHost } from "@/components/ui/confirm";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { appPackagesKeys } from "@/lib/app-packages";
import { authKeys } from "@/lib/auth/keys";
import { imConnectionsQueryOptions } from "@/lib/im";
import { personalSourcesStatusQueryOptions } from "@/lib/personal-sources/queries";
import { Route as ImRoute } from "@/routes/_authed/settings/im";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
  await settleReactWork();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
      },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(authKeys.currentUser(), {
    id: "u-admin",
    email: "admin@example.test",
    name: "Admin",
    role: "admin",
    onboarding: null,
  });
  return client;
}

async function renderRoutePage(
  Component: ComponentType,
  seed?: (client: QueryClient) => void,
) {
  const client = createClient();
  seed?.(client);
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Component />
        <ConfirmHost />
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router as never} />);
  return { ...view, client, router };
}

test("/settings/im 在 0 条连接时仍常驻挂载 im.im-connections 查找锚点", async () => {
  const ImPage = ImRoute.options.component as ComponentType;
  const view = await renderRoutePage(ImPage, (client) => {
    client.setQueryData(imConnectionsQueryOptions().queryKey, []);
    client.setQueryData(agentListQueryOptions().queryKey, []);
  });

  const anchor = view.container.querySelector(
    '[data-setting-item="im.im-connections"]',
  );
  expect(anchor === null).toBe(false);
  expect(
    await view.findByText("还没有连接任何聊天平台。从下方选择一个平台开始接入。"),
  ).toBeTruthy();
});

test("ExecutionNodePanel 使用 PageRows + StatusPill 且令牌输入使用带 data-private 的 SecretInput", async () => {
  const view = await renderRoutePage(
    () => <ExecutionNodePanel settingItem="computers.execution-nodes" />,
    (client) => {
      client.setQueryData(appPackagesKeys.executionNodes, {
        nodes: [
          {
            id: "node-1",
            name: "上海计算节点",
            baseUrl: "https://exec.example.com",
            allowPrivateNetwork: false,
            hasToken: true,
            isActive: true,
            lastHealthStatus: "healthy",
            lastHealthCheckedAt: "2026-12-04T00:00:00.000Z",
            lastHealthDetail: { status: 200, latencyMs: 12 },
            createdBy: "u-admin",
            createdAt: "2026-12-04T00:00:00.000Z",
            updatedAt: "2026-12-04T00:00:00.000Z",
          },
        ],
        activeNodeId: "node-1",
        staticFallbackConfigured: false,
        staticFallbackProvider: null,
      });
    },
  );

  const row = await view.findByTestId("execution-node-row-node-1");
  expect(row.closest(".page-rows") === null).toBe(false);
  expect(await view.findByText("当前激活")).toBeTruthy();
  expect(await view.findByText("健康 · 12 ms")).toBeTruthy();

  fireEvent.click(await view.findByTestId("add-execution-node-btn"));
  const dialog = await within(document.body).findByRole("dialog");
  const tokenInput = dialog.querySelector("#exec-node-token");
  expect(tokenInput === null).toBe(false);
  expect(tokenInput?.hasAttribute("data-private")).toBe(true);
  expect(tokenInput?.getAttribute("type")).toBe("password");
});

test("PersonalSourcesSection 邮箱弹窗密码输入使用 SecretInput 且 SMTP 端口改用 Select combobox", async () => {
  const view = await renderRoutePage(() => <PersonalSourcesSection />, (client) => {
    client.setQueryData(personalSourcesStatusQueryOptions().queryKey, {
      calendar: null,
      email: null,
      weatherCity: "",
      notifyWebhook: null,
      inboundWebhook: null,
      deliveries: [],
    });
  });

  fireEvent.click(await view.findByTestId("connect-email-btn"));
  const dialog = await within(document.body).findByRole("dialog");
  const passwordInput = within(dialog).getByTestId("email-password-input");
  expect(passwordInput.hasAttribute("data-private")).toBe(true);
  expect(passwordInput.getAttribute("type")).toBe("password");

  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(within(dialog).getByTestId("email-configure-smtp"));
  const smtpPortTrigger = await within(dialog).findByTestId(
    "email-smtp-port-input",
  );
  expect(smtpPortTrigger.getAttribute("role")).toBe("combobox");
  const smtpPasswordInput = within(dialog).getByTestId(
    "email-smtp-password-input",
  );
  expect(smtpPasswordInput.hasAttribute("data-private")).toBe(true);
  expect(smtpPasswordInput.getAttribute("type")).toBe("password");
});
