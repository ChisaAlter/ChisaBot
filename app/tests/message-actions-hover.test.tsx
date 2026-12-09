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
import { createElement as h, type ReactNode } from "react";

type UiModules = {
  TranscriptMessage: typeof import("../src/components/channels/chat-transcript").TranscriptMessage;
  GroupMessageRow: typeof import("../src/components/channels/group-chat-view").GroupMessageRow;
  SideChatDrawer: typeof import("../src/components/channels/side-chat-drawer").SideChatDrawer;
  MessageActionsContext: typeof import("../src/lib/conversations/regenerate").MessageActionsContext;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
};

let ui: UiModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let realClipboard: Clipboard | undefined;
let clipboardWrites: string[] = [];

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({
  children,
  actions,
  client,
}: {
  children?: ReactNode;
  actions?: {
    canAct: boolean;
    regenerate: () => Promise<void>;
    edit: (
      messageId: string,
      text: string,
      removedPartIndices?: ReadonlySet<number>,
    ) => Promise<void>;
    withdraw?: (messageId: string) => Promise<void>;
  };
  client?: QueryClient;
}) {
  const queryClient = client ?? createTestClient();
  const body = h(ui.TooltipProvider, null, children);
  return h(
    QueryClientProvider,
    { client: queryClient },
    actions
      ? h(ui.MessageActionsContext.Provider, { value: actions }, body)
      : body,
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  realClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      },
    },
  });

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [transcript, groupView, sideDrawer, regenerate, tooltip] =
    await Promise.all([
      import("../src/components/channels/chat-transcript"),
      import("../src/components/channels/group-chat-view"),
      import("../src/components/channels/side-chat-drawer"),
      import("../src/lib/conversations/regenerate"),
      import("../src/components/ui/tooltip"),
    ]);

  ui = {
    TranscriptMessage: transcript.TranscriptMessage,
    GroupMessageRow: groupView.GroupMessageRow,
    SideChatDrawer: sideDrawer.SideChatDrawer,
    MessageActionsContext: regenerate.MessageActionsContext,
    TooltipProvider: tooltip.TooltipProvider,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  clipboardWrites = [];
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (realClipboard !== undefined) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: realClipboard,
    });
  }
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("message action bars default hidden (hover/focus reveal) with smooth active/feedback states", () => {
  test("latest completed assistant message is not pinned by default, keeps timestamp outside actions, and pins only while active or showing copy feedback", async () => {
    let resolveRegenerate: (() => void) | undefined;
    const actions = {
      canAct: true,
      regenerate: () =>
        new Promise<void>((resolve) => {
          resolveRegenerate = resolve;
        }),
      edit: async () => {},
      withdraw: async () => {},
    };
    const { container, getByLabelText, getByTestId, queryByTestId } = render(
      h(
        Providers,
        { actions },
        h(ui.TranscriptMessage, {
          canRegenerate: true,
          createdAt: "2026-12-09T06:00:00.000Z",
          delay: 0,
          messageId: "msg-bot-latest",
          role: "assistant",
          showActions: true,
          showTimestamp: true,
          text: "你好，我在。有什么要处理的？",
        }),
      ),
    );

    const footer = container.querySelector(".chat-msg-footer");
    const actionBar = container.querySelector(".chat-msg-actions");
    const timestamp = container.querySelector(".chat-msg-time");

    expect(footer).not.toBeNull();
    expect(actionBar).not.toBeNull();
    expect(timestamp).not.toBeNull();
    // 时间戳独立位于操作栏外且作为页脚首子项（保证左贴气泡边沿，悬停展开操作栏 0px 不错位）。
    expect(actionBar?.contains(timestamp)).toBe(false);
    expect(footer?.firstElementChild).toBe(timestamp);
    expect(footer?.getAttribute("data-align")).toBe("start");
    expect(footer?.getAttribute("data-has-time")).toBe("true");
    // 最新一条已完成助手回复平时不常显（不打 data-pinned）。
    expect(footer?.getAttribute("data-pinned")).toBeNull();
    expect(actionBar?.getAttribute("data-pinned")).toBeNull();

    // 所有核心操作按钮均渲染在 .chat-msg-actions 内；已彻底移除重复的底部「思考」按钮。
    expect(getByLabelText("复制回答")).not.toBeNull();
    expect(getByLabelText("引用追问")).not.toBeNull();
    expect(queryByTestId("chat-turn-process-toggle")).toBeNull();
    expect(getByTestId("msg-regenerate")).not.toBeNull();

    // 1. 鼠标点击操作按钮（detail > 0）后自动释放焦点防粘滞；键盘触发（detail === 0）保留焦点。
    const quoteBtn = getByLabelText("引用追问");
    quoteBtn.focus();
    expect(document.activeElement).toBe(quoteBtn);
    fireEvent.click(quoteBtn, { detail: 0 });
    expect(document.activeElement).toBe(quoteBtn);
    fireEvent.click(quoteBtn, { detail: 1 });
    expect(document.activeElement).not.toBe(quoteBtn);

    // 2. 点击「复制」进入瞬时「已复制」反馈态：操作栏临时固定，避免鼠标移开时反馈闪烁消失。
    fireEvent.click(getByLabelText("复制回答"));
    await waitFor(() => {
      expect(getByLabelText("已复制")).not.toBeNull();
      expect(actionBar?.getAttribute("data-pinned")).toBe("true");
    });
    expect(clipboardWrites).toEqual(["你好，我在。有什么要处理的？"]);

    // 3. 点击「重新生成」进入异步 pending 态：期间固定可见，完成后释放。
    fireEvent.click(getByTestId("msg-regenerate"));
    await waitFor(() => {
      expect(footer?.getAttribute("data-pinned")).toBe("true");
    });
    await act(async () => {
      resolveRegenerate?.();
    });
    await waitFor(() => {
      expect(footer?.getAttribute("data-pinned")).toBeNull();
    });
  });

  test("latest user message actions are not pinned by default and stay pinned only while withdraw is pending", async () => {
    let resolveWithdraw: (() => void) | undefined;
    const actions = {
      canAct: true,
      regenerate: async () => {},
      edit: async () => {},
      withdraw: () =>
        new Promise<void>((resolve) => {
          resolveWithdraw = resolve;
        }),
    };
    const { container, getByLabelText, getByTestId } = render(
      h(
        Providers,
        { actions },
        h(ui.TranscriptMessage, {
          createdAt: "2026-12-09T06:00:00.000Z",
          delay: 0,
          editable: true,
          messageId: "msg-user-latest",
          role: "user",
          text: "你好啊星灵",
        }),
      ),
    );

    const footer = container.querySelector(".chat-msg-footer");
    const actionBar = container.querySelector(".chat-msg-actions");
    const timestamp = container.querySelector(".chat-msg-time");

    expect(footer).not.toBeNull();
    expect(actionBar).not.toBeNull();
    expect(timestamp).not.toBeNull();
    expect(actionBar?.contains(timestamp)).toBe(false);
    // 用户侧页脚同样把时间戳放在首子项（配合 CSS flex-direction: row-reverse 稳贴右侧气泡边沿，悬停 0px 不抖动）。
    expect(footer?.firstElementChild).toBe(timestamp);
    expect(footer?.getAttribute("data-align")).toBe("end");
    expect(footer?.getAttribute("data-has-time")).toBe("true");
    expect(footer?.getAttribute("data-pinned")).toBeNull();
    expect(actionBar?.getAttribute("data-pinned")).toBeNull();
    expect(getByLabelText("引用追问")).not.toBeNull();
    expect(getByTestId("msg-edit")).not.toBeNull();
    expect(getByTestId("msg-withdraw")).not.toBeNull();

    // 点击「撤回」在异步处理期间（按钮 disabled 会失去焦点）仍保持可见不闪烁。
    fireEvent.click(getByTestId("msg-withdraw"));
    await waitFor(() => {
      expect(actionBar?.getAttribute("data-pinned")).toBe("true");
    });

    await act(async () => {
      resolveWithdraw?.();
    });
    await waitFor(() => {
      expect(actionBar?.getAttribute("data-pinned")).toBeNull();
    });
  });

  test("group chat deliverable message does not pin actions by default and pins during copy feedback", async () => {
    const { container, getByLabelText } = render(
      h(
        Providers,
        null,
        h(ui.GroupMessageRow, {
          botIndexMap: new Map([["bot-1", 0]]),
          botNameMap: new Map([["bot-1", "星灵"]]),
          bots: [{ id: "bot-1", name: "星灵" }],
          isGoalDeliverable: true,
          markdownComps: {} as never,
          message: {
            agentId: "bot-1",
            channelId: "ch-1",
            createdAt: "2026-12-09T06:00:00.000Z",
            id: "grp-msg-1",
            ownerUserId: "u-1",
            status: "completed",
            text: "这是最终结论。",
            threadId: "th-1",
          },
          now: Date.now(),
        }),
      ),
    );

    const footer = container.querySelector(".chat-msg-footer");
    const actionBar = container.querySelector(".chat-msg-actions");
    expect(footer?.getAttribute("data-pinned")).toBeNull();
    expect(actionBar?.getAttribute("data-pinned")).toBeNull();

    fireEvent.click(getByLabelText("复制结论"));
    await waitFor(() => {
      expect(getByLabelText("已复制")).not.toBeNull();
      expect(actionBar?.getAttribute("data-pinned")).toBe("true");
    });
  });

  test("side chat drawer latest assistant message is not pinned by default and pins during copy feedback", async () => {
    const client = createTestClient();
    client.setQueryData(
      ["side-threads", "list", "thread-parent-1"],
      [
        {
          id: "side-1",
          parentThreadId: "thread-parent-1",
          anchorMessageId: null,
          title: "旁白提问",
          messageCount: 2,
          createdAt: "2026-12-09T06:00:00.000Z",
          updatedAt: "2026-12-09T06:01:00.000Z",
        },
      ],
    );
    client.setQueryData(["side-threads", "detail", "side-1"], {
      id: "side-1",
      parentThreadId: "thread-parent-1",
      anchorMessageId: null,
      title: "旁白提问",
      contextDigest: null,
      createdAt: "2026-12-09T06:00:00.000Z",
      updatedAt: "2026-12-09T06:01:00.000Z",
      messages: [
        {
          id: "sm-1",
          role: "user",
          content: "帮我确认一下细节",
          createdAt: "2026-12-09T06:00:00.000Z",
        },
        {
          id: "sm-2",
          role: "assistant",
          content: "细节已核对完成。",
          createdAt: "2026-12-09T06:01:00.000Z",
        },
      ],
    });

    const { getByLabelText, getByTestId } = render(
      h(
        Providers,
        { client },
        h(ui.SideChatDrawer, {
          initialSideThreadId: "side-1",
          open: true,
          parentThreadId: "thread-parent-1",
        }),
      ),
    );

    const drawer = getByTestId("side-chat-drawer");
    const footer = drawer.querySelector(".chat-msg-footer");
    const actionBar = drawer.querySelector(".chat-msg-actions");
    expect(footer).not.toBeNull();
    expect(actionBar).not.toBeNull();
    expect(footer?.getAttribute("data-pinned")).toBeNull();
    expect(actionBar?.getAttribute("data-pinned")).toBeNull();

    fireEvent.click(getByLabelText("复制回复"));
    await waitFor(() => {
      expect(getByLabelText("已复制")).not.toBeNull();
      expect(actionBar?.getAttribute("data-pinned")).toBe("true");
    });
  });
});
