import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { ProposedSkillCard } from "@/components/skills/proposed-skill";
import { ConfirmHost } from "@/components/ui/confirm";
import { authKeys } from "@/lib/auth/keys";
import { skillCardAnswer } from "@/lib/skills/proposal";
import { Route as ApprovalsRoute } from "@/routes/_authed/settings/approvals";
import { Route as ComposerRoute } from "@/routes/_authed/settings/composer";
import { Route as MemoryRoute } from "@/routes/_authed/settings/memory";
import { Route as SkillsRoute } from "@/routes/_authed/settings/skills";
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
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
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
  initialEntry = "/",
) {
  const client = createClient();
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
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router as never} />);
  return { ...view, client, router };
}

test("ProposedSkillCard 已放置链接指向 /settings/skills 并携带 ?edit= 参数", async () => {
  let capturedTo = "";
  let capturedSearch: Record<string, unknown> = {};
  const view = await renderRoutePage(() => (
    <ProposedSkillCard
      args={{
        slug: "weekly-report",
        title: "周报整理",
        summary: "整理本周进展",
        instructions: "按项目分类输出本周进展。",
        tools: [],
      }}
      respond={async () => {}}
      result={skillCardAnswer.saved("weekly-report")}
    />
  ));
  const link = view.getByText("将其放在机器人上").closest("a");
  expect(link === null).toBe(false);
  capturedTo = link?.getAttribute("href") ?? "";
  expect(capturedTo).toContain("/settings/skills");
  expect(capturedTo).toContain("edit=weekly-report");
  capturedSearch = { href: capturedTo };
  expect(capturedSearch.href).toBeTruthy();
});

test("memory.memory-dream 锚点常驻页面主区域且支持整理按钮触发", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url === "/api/me") {
        return Response.json({
          user: { id: "u-admin", email: "admin@example.test", role: "admin" },
        });
      }
      if (url.startsWith("/api/memory-notes/dream")) {
        return Response.json({
          preview: {
            token: "tok",
            groups: [],
            mergedCount: 0,
            deduplicatedCount: 0,
          },
          last: {
            batchId: "tidy_last_1",
            createdAt: new Date().toISOString(),
            restoredCount: 2,
          },
        });
      }
      if (url === "/api/memory-notes") {
        return Response.json({ notes: [], bots: [] });
      }
      if (url.startsWith("/api/agents")) {
        return Response.json({ agents: [] });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Component = MemoryRoute.options.component as ComponentType;
  const view = await renderRoutePage(Component, "/settings/memory");

  await waitFor(() => {
    const anchor = view.container.querySelector(
      '[data-setting-item="memory.memory-dream"]',
    );
    expect(anchor === null).toBe(false);
  });
  expect(view.getByText("整理与恢复")).toBeTruthy();
  await waitFor(() => expect(view.getByText("撤销上次整理")).toBeTruthy());
});

test("approvals 页通过弹窗添加自定义规则并关闭弹窗", async () => {
  const posts: { url: string; body: unknown }[] = [];
  const rules: unknown[] = [];

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/me") {
        return Response.json({
          user: { id: "u-admin", email: "admin@example.test", role: "admin" },
        });
      }
      if (url === "/api/agents") {
        return Response.json({ agents: [] });
      }
      if (url === "/api/confirmations/prefs") {
        return Response.json({
          prefs: [
            {
              category: "message",
              label: "对外发消息",
              description: "发微信、邮件等消息",
              mode: "ask",
              locked: false,
              note: null,
            },
          ],
          rules,
        });
      }
      if (url === "/api/confirmations/rules" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text: string;
          category: string;
          mode: string;
          keywords?: string[];
        };
        posts.push({ url, body });
        rules.push({
          id: "rule_1",
          text: body.text,
          category: body.category,
          mode: body.mode,
          keywords: body.keywords ?? [],
          source: "user",
          agentId: null,
          createdAt: new Date().toISOString(),
        });
        return Response.json({ ok: true });
      }
      if (url.startsWith("/api/confirmations/requests")) {
        return Response.json({ requests: [], nextCursor: null });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Component = ApprovalsRoute.options.component as ComponentType;
  const view = await renderRoutePage(Component, "/settings/approvals");
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  const openBtn = await view.findByTestId("rule-open-dialog-btn");
  expect(view.queryByTestId("rule-text") === null).toBe(true);

  await user.click(openBtn);
  const input = (await view.findByTestId("rule-text")) as HTMLTextAreaElement;
  await user.type(input, "给张三发通知不用问");
  const kwInput = view.getByTestId("rule-keywords") as HTMLInputElement;
  await user.type(kwInput, "张三");
  await user.click(view.getByTestId("rule-add"));

  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toEqual({
    text: "给张三发通知不用问",
    category: "message",
    mode: "auto",
    keywords: ["张三"],
  });
  await waitFor(() => expect(view.queryByTestId("rule-text") === null).toBe(true));
  expect(view.getByText("「给张三发通知不用问」")).toBeTruthy();
});

test("composer 页展示 ErrorCard 且快捷短语支持弹窗编辑", async () => {
  let settingsFailed = true;
  const patches: unknown[] = [];

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/me") {
        return Response.json({
          user: { id: "u-admin", email: "admin@example.test", role: "admin" },
        });
      }
      if (url === "/api/composer/settings") {
        if (settingsFailed) {
          return Response.json({ error: "服务不可用" }, { status: 500 });
        }
        return Response.json({
          settings: {
            enabled: true,
            aiEnabled: false,
            completionEnabled: false,
            learningEnabled: true,
            localCompletionEnabled: true,
          },
        });
      }
      if (url === "/api/composer/quick-phrases" && method === "GET") {
        return Response.json({
          phrases: [{ id: "p1", text: "帮我总结一下", position: 0 }],
        });
      }
      if (url === "/api/composer/quick-phrases/p1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patches.push(body);
        return Response.json({
          phrase: { id: "p1", text: body.text, position: 0 },
        });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Component = ComposerRoute.options.component as ComponentType;
  const view = await renderRoutePage(Component, "/settings/composer");
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });

  await view.findByText("输入助手设置暂时无法读取");
  settingsFailed = false;
  await user.click(view.getByRole("button", { name: "重试" }));
  await waitFor(() =>
    expect(view.queryByText("输入助手设置暂时无法读取") === null).toBe(true),
  );

  await user.click(view.getByText("帮我总结一下"));
  const editInput = (await view.findByLabelText("短语内容")) as HTMLInputElement;
  await user.clear(editInput);
  await user.type(editInput, "帮我整理周报");
  await user.click(view.getByRole("button", { name: "保存" }));

  await waitFor(() => expect(patches).toEqual([{ text: "帮我整理周报" }]));
  await waitFor(() =>
    expect(view.queryByLabelText("短语内容") === null).toBe(true),
  );
});

test("settings/skills 携带 ?edit=<slug> 时自动打开对应技能编辑弹窗", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url === "/api/me") {
        return Response.json({
          user: { id: "u-admin", email: "admin@example.test", role: "admin" },
        });
      }
      if (url === "/api/chisa-skills") {
        return Response.json({
          skills: [
            {
              slug: "weekly-report",
              title: "周报助手",
              summary: "每周五梳理工作进展",
              instructions: "先列完成项，再列下周计划。",
              mine: true,
              requiresTools: [],
              fileCount: 0,
            },
          ],
        });
      }
      if (url === "/api/chisa-skills/hub") {
        return Response.json({ hub: [] });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Component = SkillsRoute.options.component as ComponentType;
  const view = await renderRoutePage(
    Component,
    "/settings/skills?edit=weekly-report",
  );

  await waitFor(() => expect(view.getByText("编辑技能")).toBeTruthy());
  expect((view.getByLabelText(/标题/) as HTMLInputElement).value).toBe(
    "周报助手",
  );
  fireEvent.click(view.getByRole("button", { name: "取消" }));
  await waitFor(() =>
    expect(view.queryByText("编辑技能") === null).toBe(true),
  );
});
