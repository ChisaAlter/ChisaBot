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
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { isComposing } from "@/lib/composing";
import { localAgentKeys } from "@/lib/local-agents/keys";
import type { LocalAgentTaskView } from "../../shared/local-agents";

type TestUiModules = {
  StructuredQuestionBody: typeof import("@/components/approvals/user-form-fields").StructuredQuestionBody;
  PromptTemplatePopover: typeof import("@/components/channels/composer/prompt-template-popover").PromptTemplatePopover;
  SideChatDrawer: typeof import("@/components/channels/side-chat-drawer").SideChatDrawer;
  LocalAgentCard: typeof import("@/components/chat/local-agent-card").LocalAgentCard;
  MessageEditor: typeof import("@/components/chat/message-actions").MessageEditor;
  confirmDialog: typeof import("@/components/ui/confirm").confirmDialog;
  consumeConfirmEscape: typeof import("@/components/ui/confirm").consumeConfirmEscape;
  isConfirmOpen: typeof import("@/components/ui/confirm").isConfirmOpen;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
  ConversationScopeProvider: typeof import("@/lib/chat/conversation-scope").ConversationScopeProvider;
  MessageActionsContext: typeof import("@/lib/conversations/regenerate").MessageActionsContext;
};

let ui: TestUiModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
      mutations: {
        retry: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function createWebKitCompositionKeyEvent(key: "Enter" | "Escape") {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    isComposing: false,
    key,
    keyCode: 229,
  });
  // Ensure keyCode is 229 even if the DOM runtime leaves legacy keyCode read-only.
  if (event.keyCode !== 229) {
    Object.defineProperty(event, "keyCode", {
      configurable: true,
      value: 229,
    });
  }
  return event;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [
    userFormFields,
    promptTemplatePopover,
    sideChatDrawer,
    localAgentCard,
    messageActions,
    confirmMod,
    tooltip,
    conversationScope,
    regenerate,
  ] = await Promise.all([
    import("@/components/approvals/user-form-fields"),
    import("@/components/channels/composer/prompt-template-popover"),
    import("@/components/channels/side-chat-drawer"),
    import("@/components/chat/local-agent-card"),
    import("@/components/chat/message-actions"),
    import("@/components/ui/confirm"),
    import("@/components/ui/tooltip"),
    import("@/lib/chat/conversation-scope"),
    import("@/lib/conversations/regenerate"),
  ]);

  ui = {
    StructuredQuestionBody: userFormFields.StructuredQuestionBody,
    PromptTemplatePopover: promptTemplatePopover.PromptTemplatePopover,
    SideChatDrawer: sideChatDrawer.SideChatDrawer,
    LocalAgentCard: localAgentCard.LocalAgentCard,
    MessageEditor: messageActions.MessageEditor,
    confirmDialog: confirmMod.confirmDialog,
    consumeConfirmEscape: confirmMod.consumeConfirmEscape,
    isConfirmOpen: confirmMod.isConfirmOpen,
    TooltipProvider: tooltip.TooltipProvider,
    ConversationScopeProvider: conversationScope.ConversationScopeProvider,
    MessageActionsContext: regenerate.MessageActionsContext,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("isComposing helper", () => {
  test("returns false for null, undefined, generic Event, and non-composing keys", () => {
    expect(isComposing(null)).toBe(false);
    expect(isComposing(undefined)).toBe(false);
    expect(isComposing(new Event("keydown"))).toBe(false);
    expect(
      isComposing(
        new KeyboardEvent("keydown", {
          isComposing: false,
          key: "Enter",
          keyCode: 13,
        }),
      ),
    ).toBe(false);
    expect(
      isComposing({
        isComposing: false,
        keyCode: 13,
        nativeEvent: { isComposing: false, keyCode: 13 },
      }),
    ).toBe(false);
  });

  test("returns true for native KeyboardEvent isComposing and WebKit keyCode 229", () => {
    expect(
      isComposing(
        new KeyboardEvent("keydown", {
          isComposing: true,
          key: "Enter",
          keyCode: 13,
        }),
      ),
    ).toBe(true);
    expect(isComposing(createWebKitCompositionKeyEvent("Enter"))).toBe(true);
    expect(isComposing(createWebKitCompositionKeyEvent("Escape"))).toBe(true);
  });

  test("returns true for React-like and plain event objects via top-level or nativeEvent flags", () => {
    expect(
      isComposing({
        isComposing: false,
        keyCode: 13,
        nativeEvent: { isComposing: true, keyCode: 13 },
      }),
    ).toBe(true);
    expect(
      isComposing({
        isComposing: false,
        keyCode: 13,
        nativeEvent: { isComposing: false, keyCode: 229 },
      }),
    ).toBe(true);
    expect(
      isComposing({
        isComposing: false,
        keyCode: 229,
        nativeEvent: { isComposing: false, keyCode: 13 },
      }),
    ).toBe(true);
    expect(isComposing({ isComposing: true })).toBe(true);
    expect(isComposing({ keyCode: 229 })).toBe(true);
  });
});

describe("WebKit keyCode === 229 IME regression guards", () => {
  test("confirm.tsx consumeConfirmEscape ignores Escape when keyCode === 229", async () => {
    const decision = ui.confirmDialog({ title: "确认删除该条目？" });
    expect(ui.isConfirmOpen()).toBe(true);

    const imeEscape = createWebKitCompositionKeyEvent("Escape");
    expect(imeEscape.isComposing).toBe(false);
    expect(imeEscape.keyCode).toBe(229);
    expect(ui.consumeConfirmEscape(imeEscape)).toBe(false);
    expect(ui.isConfirmOpen()).toBe(true);

    const normalEscape = new KeyboardEvent("keydown", {
      cancelable: true,
      isComposing: false,
      key: "Escape",
      keyCode: 27,
    });
    expect(ui.consumeConfirmEscape(normalEscape)).toBe(true);
    expect(ui.isConfirmOpen()).toBe(false);
    expect(await decision).toBe(false);
  });

  test("prompt-template-popover.tsx blocks Enter insert when keyCode === 229", () => {
    const inserted: string[] = [];
    const view = render(
      <ui.PromptTemplatePopover
        onCancel={() => undefined}
        onInsert={(resolved) => inserted.push(resolved)}
        template={{
          id: "tpl-ime",
          slug: "ime-test",
          title: "IME 测试模板",
          content: "你好，{{name|世界}}。",
        }}
      />,
    );

    const input = view.getByTestId("prompt-template-var-name");
    act(() => {
      fireEvent(input, createWebKitCompositionKeyEvent("Enter"));
    });
    expect(inserted).toEqual([]);

    act(() => {
      fireEvent.keyDown(input, { isComposing: false, key: "Enter", keyCode: 13 });
    });
    expect(inserted).toEqual(["你好，世界。"]);
  });

  test("user-form-fields.tsx blocks Enter submit when keyCode === 229", () => {
    const submitted: string[] = [];
    const view = render(
      <ui.StructuredQuestionBody
        onSubmitFields={() => undefined}
        onSubmitText={(response) => submitted.push(response)}
        questionText="请输入你的补充说明"
      />,
    );

    const textarea = view.getByLabelText("你的回答");
    act(() => {
      fireEvent.change(textarea, { target: { value: "保留当前配置" } });
    });
    act(() => {
      fireEvent(textarea, createWebKitCompositionKeyEvent("Enter"));
    });
    expect(submitted).toEqual([]);

    act(() => {
      fireEvent.keyDown(textarea, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    expect(submitted).toEqual(["保留当前配置"]);
  });

  test("message-actions.tsx MessageEditor blocks Enter submit when keyCode === 229", async () => {
    const edited: Array<{ messageId: string; text: string }> = [];
    const view = render(
      <ui.MessageActionsContext.Provider
        value={{
          canAct: true,
          regenerate: async () => undefined,
          edit: async (messageId, text) => {
            edited.push({ messageId, text });
          },
        }}
      >
        <ui.MessageEditor
          initial="原始消息"
          messageId="msg-1"
          onClose={() => undefined}
        />
      </ui.MessageActionsContext.Provider>,
    );

    const textarea = view.getByRole("textbox");
    act(() => {
      fireEvent.change(textarea, { target: { value: "修改后的消息" } });
    });
    act(() => {
      fireEvent(textarea, createWebKitCompositionKeyEvent("Enter"));
    });
    await act(async () => {});
    expect(edited).toEqual([]);

    act(() => {
      fireEvent.keyDown(textarea, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    await waitFor(() => {
      expect(edited).toEqual([{ messageId: "msg-1", text: "修改后的消息" }]);
    });
  });

  test("local-agent-card.tsx ContinueBar blocks Enter submit when keyCode === 229", async () => {
    const postUrls: string[] = [];
    const client = createTestClient();
    const task: LocalAgentTaskView = {
      id: "task-ime-1",
      deviceId: "dev-1",
      deviceName: "测试主机",
      agent: "codex",
      title: "检查代码",
      profile: "workspace",
      isolation: "worktree",
      network: false,
      cwd: "/repo",
      status: "done",
      step: null,
      lines: [],
      lineCount: 0,
      summary: "已完成检查",
      diff: {
        files: [],
        added: 0,
        removed: 0,
        pending: true,
        applied: false,
      },
      error: null,
      approvalId: null,
      approvalSummary: null,
      sessionId: "sess-ime-1",
      continuable: true,
      resultMessageId: null,
      createdAt: "2026-12-13T00:00:00.000Z",
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:05.000Z",
    };
    client.setQueryData(localAgentKeys.thread("thread-la-ime"), [task]);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        postUrls.push(url);
        return new Response(JSON.stringify({ task }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ tasks: [task] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={client}>
        <ui.TooltipProvider>
          <ui.ConversationScopeProvider
            agentId="agent-1"
            threadId="thread-la-ime"
          >
            <ui.LocalAgentCard taskId="task-ime-1" />
          </ui.ConversationScopeProvider>
        </ui.TooltipProvider>
      </QueryClientProvider>,
    );

    const input = view.getByTestId("local-agent-continue-input");
    act(() => {
      fireEvent.change(input, { target: { value: "补充单元测试" } });
    });
    act(() => {
      fireEvent(input, createWebKitCompositionKeyEvent("Enter"));
    });
    await act(async () => {});
    expect(postUrls).toEqual([]);

    act(() => {
      fireEvent.keyDown(input, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    await waitFor(() => {
      expect(
        postUrls.some((url) => url.includes("/api/local-agents/tasks/task-ime-1/continue")),
      ).toBe(true);
    });
  });

  test("side-chat-drawer.tsx blocks Enter submit on both side-ask and steer inputs when keyCode === 229", async () => {
    const postUrls: string[] = [];
    const client = createTestClient();
    client.setQueryData(["side-threads", "list", "thread-side-ime"], []);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        postUrls.push(url);
      }
      if (url.includes("/inbox")) {
        return new Response(JSON.stringify({ queued: true, status: "queued" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const createdThread = {
        id: "side-new-1",
        parentThreadId: "thread-side-ime",
        anchorMessageId: null,
        title: "侧边追问",
        contextDigest: null,
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
        messages: [],
      };
      if (
        (url.includes("/side-threads") && method === "POST") ||
        url.includes("/side-threads/side-new-1")
      ) {
        return new Response(
          JSON.stringify({ thread: createdThread }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ threads: [], items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ui.TooltipProvider>{children}</ui.TooltipProvider>
      </QueryClientProvider>
    );

    const view = render(
      <Wrapper>
        <ui.SideChatDrawer
          isMainRunning
          open
          parentThreadId="thread-side-ime"
        />
      </Wrapper>,
    );

    // 1. Live steer input
    const steerInput = view.getByPlaceholderText(
      "例如：先别改样式了，优先修好接口报错…",
    );
    act(() => {
      fireEvent.change(steerInput, { target: { value: "先修接口报错" } });
    });
    act(() => {
      fireEvent(steerInput, createWebKitCompositionKeyEvent("Enter"));
    });
    await act(async () => {});
    expect(postUrls).toEqual([]);

    act(() => {
      fireEvent.keyDown(steerInput, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    await waitFor(() => {
      expect(postUrls.some((url) => url.includes("/inbox"))).toBe(true);
    });

    // 2. Side question input
    const sideInput = view.getByPlaceholderText(
      "针对当前内容在侧边追问…（Shift+Enter 换行）",
    );
    const beforeSidePosts = postUrls.length;
    act(() => {
      fireEvent.change(sideInput, { target: { value: "解释一下这个字段" } });
    });
    act(() => {
      fireEvent(sideInput, createWebKitCompositionKeyEvent("Enter"));
    });
    await act(async () => {});
    expect(postUrls.length).toBe(beforeSidePosts);

    act(() => {
      fireEvent.keyDown(sideInput, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    await waitFor(() => {
      expect(
        postUrls.slice(beforeSidePosts).some((url) => url.includes("/side-threads")),
      ).toBe(true);
    });
  });
});
