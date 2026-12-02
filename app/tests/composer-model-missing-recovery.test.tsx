import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import type { Message, RunAgentInput } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { type InfiniteData, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChannelChat } from "@/components/channels/channel-chat";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import {
  type AgentChannel,
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import { ConversationSessionProvider } from "@/lib/chat/session-client";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

type ChannelCache = InfiniteData<ChannelPage>;
const NativeResponse = globalThis.Response;

const channel: AgentChannel = {
  id: "missing-model-channel",
  name: "Model Missing Test",
  agentIds: ["refresh-bot"],
  threadId: "missing-model-thread",
  active: true,
  lastMessageAt: "2026-10-20T00:00:00.000Z",
};

const initial: Message = {
  id: "msg-1",
  role: "assistant",
  content: "第一轮回复内容",
};

function sse(events: unknown[]) {
  return new NativeResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

let originalFetch: typeof fetch;
let runRequests: RunAgentInput[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://chisabot.test/" });
  originalFetch = globalThis.fetch;
});

beforeEach(() => {
  window.localStorage.removeItem("chisabot.composer-expanded");
  resetToastsForTest();
  runRequests = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        "https://chisabot.test",
      );
      if (url.pathname === "/api/agents") {
        return NativeResponse.json({
          agents: [
            {
              id: "refresh-bot",
              name: "Refresh Bot",
              title: "Bot",
              roleDescription: "Assistant",
              avatarSeed: "refresh-bot",
              type: "built_in",
              visibility: "public",
              systemOwned: false,
            },
          ],
        });
      }
      if (url.pathname === "/api/agents/refresh-bot") {
        return NativeResponse.json({
          id: "refresh-bot",
          name: "Refresh Bot",
          title: "Bot",
          roleDescription: "Assistant",
          avatarSeed: "refresh-bot",
          type: "built_in",
          visibility: "public",
          systemOwned: false,
        });
      }
      if (url.pathname === "/api/composer/settings") {
        return NativeResponse.json({ settings: { inlineCompletion: false } });
      }
      if (url.pathname === "/api/skills") {
        return NativeResponse.json({ skills: [] });
      }
      if (url.pathname.endsWith("/operations")) {
        return NativeResponse.json({ operations: [] });
      }
      if (url.pathname === "/api/models") {
        return NativeResponse.json({
          fetchedAt: 1,
          models: [
            {
              id: "active/backup-model",
              label: "Backup Model",
              provider: "active",
            },
          ],
        });
      }
      if (url.pathname === "/api/agents/refresh-bot/model") {
        return NativeResponse.json({
          agentId: "refresh-bot",
          model: "devin/swe-2",
          overrideModel: null,
          defaultModel: "devin/swe-2",
          canManage: true,
          available: true,
        });
      }
      if (url.pathname === "/api/confirmations/bots/refresh-bot/permission") {
        return NativeResponse.json({
          permission: {
            agentId: "refresh-bot",
            mode: "ask",
            stored: null,
            updatedAt: null,
          },
        });
      }
      if (url.pathname === "/api/confirmations") {
        return NativeResponse.json({ requests: [] });
      }
      if (url.pathname === "/api/approvals") {
        return NativeResponse.json({ items: [] });
      }
      if (url.pathname === "/api/plugins/for/refresh-bot") {
        return NativeResponse.json({ skills: [], tools: [] });
      }
      if (url.pathname.endsWith("/context")) {
        return NativeResponse.json({ context: null });
      }
      if (url.pathname.endsWith("/messages")) {
        return NativeResponse.json({ messages: [initial] });
      }
      if (url.pathname.endsWith("/info")) {
        return NativeResponse.json({
          version: "fixture",
          agents: {
            "refresh-bot": { description: "Fixture", capabilities: {} },
          },
          mode: "sse",
          telemetryDisabled: true,
        });
      }
      if (url.pathname.endsWith("/connect")) {
        return sse([
          { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
          { type: "MESSAGES_SNAPSHOT", messages: [initial] },
          { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
        ]);
      }
      if (url.pathname.endsWith("/commands")) {
        const request =
          input instanceof Request ? input : new Request(url, init);
        const body = RunAgentInputSchema.parse(
          ((await request.json()) as { input: unknown }).input,
        );
        runRequests.push(body);
        return NativeResponse.json(
          { accepted: true, commandId: "cmd-1", runId: body.runId },
          { status: 202 },
        );
      }
      if (/\/api\/channels\/[^/]+\/(activity|busy)$/.test(url.pathname)) {
        return new NativeResponse(null, { status: 204 });
      }
      return NativeResponse.json({}, { status: 200 });
    },
    {
      preconnect() {},
    },
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  window.localStorage.removeItem("chisabot.composer-expanded");
  resetToastsForTest();
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

test("real ChannelChat deliver() rejects missing model when composer is collapsed, pops toast.error, expands toolbar exposing 已失效 pill, and preserves draft", async () => {
  const summary: ChannelSummary = {
    ...channel,
    summary: null,
    lastMessage: initial.content as string,
    lastMessageAgentId: "refresh-bot",
    lastMessageAt: channel.lastMessageAt,
    createdAt: "2026-10-20T00:00:00.000Z",
    pinned: false,
    lastReadAt: null,
  };
  queryClient.setQueryData<ChannelCache>(channelKeys.list(), {
    pages: [{ channels: [summary], nextCursor: null }],
    pageParams: [""],
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <ConversationSessionProvider>
        <Toaster />
        <ChannelChat channel={channel} runtimeAgentId="refresh-bot" />
      </ConversationSessionProvider>
    </QueryClientProvider>,
  );

  // 等待历史与模型目录查询落定（保持默认收起横条态）。
  await view.findByText("第一轮回复内容");
  await waitFor(() =>
    expect(view.getByRole("button", { name: "展开输入框选项" })).toBeTruthy(),
  );
  // 等待模型列表查询完成，确保 modelMissingRef 已为 true，再走真实折叠态发送。
  await waitFor(() =>
    expect(
      queryClient.getQueryData(["model-selection", "catalog"]),
    ).toBeTruthy(),
  );
  await waitFor(() =>
    expect(
      queryClient.getQueryData(["model-selection", "agent", "refresh-bot"]),
    ).toBeTruthy(),
  );
  expect(view.queryByText("已失效")).toBeNull();

  const user = userEvent.setup({ document: view.container.ownerDocument });
  const editor = view.getByRole("textbox", { name: "消息" });
  await user.type(editor, "第二轮需要拒发并提醒");
  await act(async () => {
    await user.click(view.getByRole("button", { name: "发送消息" }));
  });

  // 1. 请求未发出到服务端。
  expect(runRequests).toHaveLength(0);
  // 2. real ChannelChat deliver() 触发明确 toast.error。
  await waitFor(() =>
    expect(
      view
        .getAllByRole("alert")
        .some((el) =>
          el.textContent?.includes("当前模型已失效（不在可用模型列表中）"),
        ),
    ).toBe(true),
  );
  // 3. 折叠输入框自动展开，工具栏露出模型选择器与「已失效」药丸。
  await waitFor(() => {
    expect(view.queryByRole("button", { name: "展开输入框选项" })).toBeNull();
    expect(view.getByText("已失效")).toBeTruthy();
  });
  expect(window.localStorage.getItem("chisabot.composer-expanded")).toBe("1");
  // 4. 草稿文字完整保留。
  expect(editor.textContent).toContain("第二轮需要拒发并提醒");
});
