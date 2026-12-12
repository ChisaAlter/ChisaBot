import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { defaultSettings } from "../src/background/storage";
import { App } from "../src/sidepanel/App";
import { ChatComposer } from "../src/sidepanel/components/ChatComposer";
import { TopBar } from "../src/sidepanel/components/TopBar";
import type {
  BotSummary,
  CompanionRuntimeState,
  PanelPushMessage,
  PanelRequestMessage,
} from "../src/types/protocol";

let registeredHere = false;
let act: typeof import("@testing-library/react").act;
let cleanup: typeof import("@testing-library/react").cleanup;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;
let waitFor: typeof import("@testing-library/react").waitFor;

beforeAll(async () => {
  if (typeof window === "undefined") {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  const rtl = await import("@testing-library/react");
  act = rtl.act;
  cleanup = rtl.cleanup;
  fireEvent = rtl.fireEvent;
  render = rtl.render;
  waitFor = rtl.waitFor;
});

afterEach(() => {
  cleanup();
  delete (globalThis as { chrome?: unknown }).chrome;
});

afterAll(async () => {
  await act(async () => {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

const AUTH_RECORD = {
  serverUrl: "https://chisabot.example.com",
  deviceToken: "cbd_test_token",
  deviceId: "dev-1",
  deviceName: "Chrome Dev",
  enrolledAt: "2026-01-01T00:00:00Z",
};

function makeRuntime(
  overrides: Partial<CompanionRuntimeState> = {},
): CompanionRuntimeState {
  return {
    auth: AUTH_RECORD,
    wsState: "online",
    wsError: null,
    sessionState: "idle",
    attached: true,
    activeTab: {
      tabId: 1,
      windowId: 1,
      url: "https://example.com",
      title: "Example Page",
      inBotGroup: false,
    },
    controlledTabIds: [],
    tabGroupId: null,
    tabGroupBotName: null,
    activeBotId: "bot-1",
    activeBotName: "小千",
    activeBotAvatarUrl: null,
    currentStepLabel: null,
    currentPhaseBadge: null,
    latestScreenshotDataUrl: null,
    latestScreenshotTabId: null,
    latestScreenshotUrl: null,
    latestScreenshotTitle: null,
    yieldReason: null,
    yieldReasonCode: null,
    pendingApprovals: [],
    settings: defaultSettings(),
    ...overrides,
  };
}

const BOT_A: BotSummary = { id: "bot-a", name: "小千", avatarUrl: null };
const BOT_B: BotSummary = { id: "bot-b", name: "小爱", avatarUrl: null };

interface ChromeMockHandle {
  sentMessages: PanelRequestMessage[];
  pushToPanel: (msg: PanelPushMessage) => void;
}

function installChromeMock(
  handler: (msg: PanelRequestMessage) => unknown | Promise<unknown>,
): ChromeMockHandle {
  const sentMessages: PanelRequestMessage[] = [];
  const listeners = new Set<(msg: unknown) => void>();

  const port = {
    name: "sidepanel",
    onMessage: {
      addListener(fn: (msg: unknown) => void) {
        listeners.add(fn);
      },
      removeListener(fn: (msg: unknown) => void) {
        listeners.delete(fn);
      },
    },
    onDisconnect: {
      addListener() {},
      removeListener() {},
    },
    postMessage() {},
    disconnect() {
      listeners.clear();
    },
  };

  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      connect() {
        return port;
      },
      async sendMessage(msg: PanelRequestMessage) {
        sentMessages.push(msg);
        return await handler(msg);
      },
    },
    tabs: {
      async create() {
        return { id: 99 };
      },
    },
  };

  return {
    sentMessages,
    pushToPanel(msg: PanelPushMessage) {
      for (const listener of listeners) {
        listener(msg);
      }
    },
  };
}

describe("Sidepanel state guards, draft preservation, and recovery banners", () => {
  test("bootstrap failure displays error + Retry instead of welcome screen, keeps draft intact, and Retry re-invokes PANEL_BOOTSTRAP", async () => {
    let bootstrapAttempts = 0;
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        bootstrapAttempts += 1;
        if (bootstrapAttempts === 1) {
          return { ok: false, error: "服务器暂时不可用（503）" };
        }
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <App />,
    );

    await waitFor(() => {
      expect(getByText("加载助手失败")).toBeTruthy();
      expect(getByText("服务器暂时不可用（503）")).toBeTruthy();
    });

    // Welcome screen and quick prompts must not be shown on bootstrap error
    expect(queryByText(/你好，我是/)).toBeNull();
    expect(queryByText("总结当前网页的核心内容")).toBeNull();

    // Typing a draft while bots are not loaded preserves the draft and disables send
    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "保留我的草稿" } });
    const sendBtn = getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("保留我的草稿");
    expect(mock.sentMessages.some((m) => m.type === "PANEL_SEND_MESSAGE")).toBe(
      false,
    );

    // Clicking Retry re-invokes PANEL_BOOTSTRAP and transitions to ready welcome screen
    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(bootstrapAttempts).toBe(2);
      expect(getByText("你好，我是 小千")).toBeTruthy();
      expect(getByText("总结当前网页的核心内容")).toBeTruthy();
    });

    // Draft typed before bootstrap succeeded is still preserved
    expect(textarea.value).toBe("保留我的草稿");
    expect(sendBtn.disabled).toBe(false);
  });

  test("bootstrap failure while offline automatically retries when wsState transitions to online", async () => {
    let bootstrapAttempts = 0;
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return {
          ok: true,
          state: makeRuntime({
            wsState: "offline",
            wsError: "连接已断开，正在自动重连…",
          }),
        };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        bootstrapAttempts += 1;
        if (bootstrapAttempts === 1) {
          throw new Error("网络不可达");
        }
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      return { ok: true };
    });

    const { getByText } = render(<App />);

    await waitFor(() => {
      expect(bootstrapAttempts).toBe(1);
      expect(getByText("网络不可达")).toBeTruthy();
    });

    // Simulate wsState transitioning back to online
    act(() => {
      mock.pushToPanel({
        type: "STATE_SNAPSHOT",
        state: makeRuntime({ wsState: "online", wsError: null }),
      });
    });

    await waitFor(() => {
      expect(bootstrapAttempts).toBe(2);
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });
  });

  test("openBotThread failure clears previous bot messages, drops stale responses, and Retry reloads selected bot thread", async () => {
    let botBAttempts = 0;
    installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A, BOT_B],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        if (msg.botId === BOT_A.id) {
          return {
            ok: true,
            thread: {
              threadId: "t-a",
              channelId: "t-a",
              botId: BOT_A.id,
              messages: [
                {
                  id: "m-a1",
                  role: "assistant",
                  content: "来自小千的历史消息",
                },
              ],
              history: [],
              running: false,
            },
          };
        }
        botBAttempts += 1;
        if (botBAttempts === 1) {
          return { ok: false, error: "读取小爱会话失败" };
        }
        return {
          ok: true,
          thread: {
            threadId: "t-b",
            channelId: "t-b",
            botId: BOT_B.id,
            messages: [
              {
                id: "m-b1",
                role: "assistant",
                content: "来自小爱的新会话消息",
              },
            ],
            history: [],
            running: false,
          },
        };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <App />,
    );

    await waitFor(() => {
      expect(getByText("来自小千的历史消息")).toBeTruthy();
    });

    // Open drawer and switch to Bot B
    fireEvent.click(getByLabelText("切换助手与历史会话"));
    fireEvent.click(getByRole("button", { name: /小爱/ }));

    await waitFor(() => {
      expect(getByText("读取小爱会话失败")).toBeTruthy();
    });

    // Previous bot's messages must NOT appear under the new bot
    expect(queryByText("来自小千的历史消息")).toBeNull();

    // Clicking Retry reloads Bot B's thread
    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(botBAttempts).toBe(2);
      expect(getByText("来自小爱的新会话消息")).toBeTruthy();
    });
  });

  test("an unsent draft outside server history is reachable only in this account and bot", async () => {
    let session = makeRuntime();
    let opened = 0;
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") return { ok: true, state: session };
      if (msg.type === "PANEL_BOOTSTRAP") return {
        ok: true, data: { bots: [BOT_A], defaultBotId: BOT_A.id },
      };
      if (msg.type === "PANEL_OPEN_THREAD") {
        opened++;
        const id = msg.channelId ?? (msg.fresh ? "new" : "A");
        return { ok: true, thread: {
          botId: msg.botId, threadId: id, channelId: id, messages: [], history: [], running: false,
        } };
      }
      return { ok: true };
    });
    const view=render(<App />);
    const open = () => fireEvent.click(view.getByLabelText("切换助手与历史会话"));
    await waitFor(() => expect(view.getByText("你好，我是 小千")).toBeTruthy());
    const input = () => view.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(input(), {target:{value:"还没发过的对话"}});
    open();
    fireEvent.click(view.getByRole("button", { name: /开启新对话/ }));
    await waitFor(() => expect(opened).toBe(2));
    expect(input().value).toBe("");
    open();
    fireEvent.click(view.getByRole("button",{name:"还没发过的对话"}));
    await waitFor(() => expect(input().value).toBe("还没发过的对话"));
    session = makeRuntime({auth:{...AUTH_RECORD,deviceId:"another-device"}});
    await act(async () => mock.pushToPanel({type:"STATE_SNAPSHOT",state:session}));
    await waitFor(() => expect(opened).toBe(4));
    expect(input().value).toBe("");
    open();
    expect(view.queryByText("还没发过的对话")).toBeNull();
  });

  test("late receipts and stream events cannot enter a different panel selection", async () => {
    const ack = Promise.withResolvers<{ ok: boolean; runId: string }>();
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") return { ok: true, state: makeRuntime() };
      if (msg.type === "PANEL_BOOTSTRAP") return {
        ok: true, data: { user: { id: "u1", name: "Alice" }, bots: [BOT_A, BOT_B], defaultBotId: BOT_A.id },
      };
      if (msg.type === "PANEL_OPEN_THREAD") return {
        ok: true, thread: {
          botId: msg.botId, threadId: msg.botId, channelId: msg.botId, messages: [], history: [], running: false,
        },
      };
      if (msg.type === "PANEL_SEND_MESSAGE") return ack.promise;
      return { ok: true };
    });
    const view = render(<App />);
    await waitFor(() => expect(view.getByText("你好，我是 小千")).toBeTruthy());
    const textarea = view.getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "甲的提问" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    fireEvent.change(textarea, { target: { value: "甲的新草稿" } });
    fireEvent.click(view.getByLabelText("切换助手与历史会话"));
    fireEvent.click(view.getByRole("button", { name: /小爱/ }));
    await waitFor(() => expect(view.getByText("你好，我是 小爱")).toBeTruthy());
    expect(textarea.value).toBe("");
    fireEvent.change(textarea, { target: { value: "乙的草稿" } });
    await act(async () => {
      ack.resolve({ ok: true, runId: "old" });
      for (const channelId of [BOT_A.id, BOT_B.id]) {
        for (const event of [
          { type: "TEXT_MESSAGE_CONTENT", messageId: "old", delta: "滞留的回复" },
          { type: "RUN_ERROR", message: "旧错误" },
          { type: "RUN_FINISHED" },
        ]) {
          mock.pushToPanel({ type: "CHAT_STREAM_EVENT", channelId, streamId: "old-stream", runId: "old", event });
        }
      }
    });
    expect(textarea.value).toBe("乙的草稿");
    expect(view.queryByText("甲的提问")).toBeNull();
    expect(view.queryByText("滞留的回复")).toBeNull();
    expect(view.queryByText("旧错误")).toBeNull();
    fireEvent.click(view.getByLabelText("切换助手与历史会话"));
    fireEvent.click(view.getByRole("button", { name: /小千/ }));
    await waitFor(() => expect(textarea.value).toBe("甲的新草稿"));
  });

  test("PANEL_SEND_MESSAGE failure preserves draft, resets running to false, avoids unconfirmed user bubble, and Retry recovers", async () => {
    let sendAttempts = 0;
    installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      if (msg.type === "PANEL_SEND_MESSAGE") {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          return { ok: false, error: "尚未登录。" };
        }
        return { ok: true };
      }
      return { ok: true };
    });

    const { container, getByLabelText, getByRole, getByText, queryByRole } =
      render(<App />);

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "帮我检查页面状态" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(getByText("尚未登录。")).toBeTruthy();
    });

    // Draft remains in composer, running reset to false (no Stop button), no unconfirmed bubble
    expect(textarea.value).toBe("帮我检查页面状态");
    expect(queryByRole("button", { name: "停止" })).toBeNull();
    expect(container.querySelector(".sp-bubble-user")).toBeNull();

    // Retry succeeds, appends confirmed user bubble, and clears matching draft
    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(sendAttempts).toBe(2);
      expect(container.querySelector(".sp-bubble-user")?.textContent).toBe(
        "帮我检查页面状态",
      );
      expect(textarea.value).toBe("");
    });
  });

  test("revoked state displays wsError inline with one-click Re-login button and returns to LoginView", async () => {
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return {
          ok: true,
          state: makeRuntime({
            wsState: "revoked",
            wsError: "设备令牌已被撤销或失效，请重新登录。",
          }),
        };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return { ok: false, error: "设备令牌已撤销" };
      }
      if (msg.type === "PANEL_LOGOUT") {
        mock.pushToPanel({
          type: "STATE_SNAPSHOT",
          state: makeRuntime({
            auth: null,
            wsState: "offline",
            wsError: null,
          }),
        });
        return { ok: true };
      }
      if (msg.type === "PANEL_DETECT_TABS") {
        return { ok: true, tabs: [] };
      }
      return { ok: true };
    });

    const { getByRole, getByText } = render(<App />);

    await waitFor(() => {
      expect(getByText("设备令牌已被撤销或失效，请重新登录。")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "重新登录" }));

    await waitFor(() => {
      expect(mock.sentMessages.some((m) => m.type === "PANEL_LOGOUT")).toBe(
        true,
      );
      expect(getByRole("button", { name: "账号密码登录" })).toBeTruthy();
    });
  });

  test("offline state displays wsError inline with Reconnect button that sends PANEL_RECONNECT and clears when connecting/online", async () => {
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return {
          ok: true,
          state: makeRuntime({
            wsState: "offline",
            wsError: "连接已断开，正在自动重连…",
          }),
        };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      if (msg.type === "PANEL_RECONNECT") {
        mock.pushToPanel({
          type: "STATE_SNAPSHOT",
          state: makeRuntime({
            wsState: "connecting",
            wsError: null,
          }),
        });
        return { ok: true };
      }
      return { ok: true };
    });

    const { getByRole, getByText, queryByText } = render(<App />);

    await waitFor(() => {
      expect(getByText("连接已断开，正在自动重连…")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "立即重连" }));

    await waitFor(() => {
      expect(mock.sentMessages.some((m) => m.type === "PANEL_RECONNECT")).toBe(
        true,
      );
      expect(getByText("正在连接服务器…")).toBeTruthy();
      expect(queryByText("连接已断开，正在自动重连…")).toBeNull();
    });

    // Auth is preserved (never logged out on offline reconnect)
    expect(mock.sentMessages.some((m) => m.type === "PANEL_LOGOUT")).toBe(
      false,
    );
  });

  test("TopBar exposes runtime.wsError in status pill title tooltip", () => {
    const { container } = render(
      <TopBar
        runtime={makeRuntime({
          wsState: "offline",
          wsError: "与服务器连接超时，正在重新连接…",
        })}
        botName="小千"
        onOpenDrawer={() => {}}
        onOpenVoice={() => {}}
        onOpenSettings={() => {}}
      />,
    );

    const pill = container.querySelector(".sp-status-pill");
    expect(pill?.getAttribute("title")).toContain(
      "与服务器连接超时，正在重新连接…",
    );
  });

  test("ChatComposer only clears draft when onSend resolves to true", async () => {
    let resolveNext = false;
    const { getByLabelText, getByRole } = render(
      <ChatComposer
        attached={true}
        activeTab={null}
        running={false}
        liveStepLabel={null}
        disabled={false}
        canSend={true}
        onToggleAttached={() => {}}
        onSend={async () => resolveNext}
        onStop={() => {}}
      />,
    );

    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "测试草稿" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(textarea.value).toBe("测试草稿");
    });

    resolveNext = true;
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
  });

  test("openBotThread drops stale out-of-order responses when switching bots rapidly", async () => {
    let resolveSlowBotB: ((value: unknown) => void) | null = null;
    let botACalls = 0;

    installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A, BOT_B],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        if (msg.botId === BOT_B.id) {
          return await new Promise((resolve) => {
            resolveSlowBotB = resolve;
          });
        }
        botACalls += 1;
        return {
          ok: true,
          thread: {
            threadId: `t-a-${botACalls}`,
            channelId: `t-a-${botACalls}`,
            botId: BOT_A.id,
            messages: [
              {
                id: `m-a-${botACalls}`,
                role: "assistant",
                content: botACalls === 1 ? "小千初始消息" : "小千最新消息",
              },
            ],
            history: [],
            running: false,
          },
        };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <App />,
    );

    await waitFor(() => {
      expect(getByText("小千初始消息")).toBeTruthy();
    });

    // Switch to Bot B (slow request stays pending)
    fireEvent.click(getByLabelText("切换助手与历史会话"));
    fireEvent.click(getByRole("button", { name: /小爱/ }));

    await waitFor(() => {
      expect(resolveSlowBotB).not.toBeNull();
    });

    // Immediately switch back to Bot A before Bot B resolves
    fireEvent.click(getByLabelText("切换助手与历史会话"));
    fireEvent.click(getByRole("button", { name: /小千/ }));

    await waitFor(() => {
      expect(getByText("小千最新消息")).toBeTruthy();
    });

    // Now resolve the stale Bot B response; it must be ignored
    await act(async () => {
      resolveSlowBotB?.({
        ok: true,
        thread: {
          threadId: "t-b-stale",
          channelId: "t-b-stale",
          botId: BOT_B.id,
          messages: [
            { id: "m-b-stale", role: "assistant", content: "过期的小爱消息" },
          ],
          history: [],
          running: false,
        },
      });
    });

    expect(getByText("小千最新消息")).toBeTruthy();
    expect(queryByText("过期的小爱消息")).toBeNull();
  });

  test("failed multimodal send preserves both draft and attachments and Retry resends them", async () => {
    let sendAttempts = 0;
    const sentPayloads: PanelRequestMessage[] = [];
    installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      if (msg.type === "PANEL_CAPTURE_SCREENSHOT") {
        return {
          ok: true,
          attachment: {
            id: "shot-1",
            name: "可见区域截图.jpg",
            mimeType: "image/jpeg",
            data: "AAAA",
            sizeBytes: 3,
            previewUrl: "data:image/jpeg;base64,AAAA",
            kind: "image",
          },
        };
      }
      if (msg.type === "PANEL_SEND_MESSAGE") {
        sentPayloads.push(msg);
        sendAttempts += 1;
        if (sendAttempts === 1) {
          return { ok: false, error: "发送超时，请重试。" };
        }
        return { ok: true };
      }
      return { ok: true };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <App />,
    );

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    // Attach a screenshot via capture menu
    fireEvent.click(getByLabelText("截取当前网页"));
    fireEvent.click(getByRole("menuitem", { name: /截取可见区域/ }));
    await waitFor(() => {
      expect(getByText("可见区域截图.jpg")).toBeTruthy();
    });

    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "请分析截图" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(getByText("发送超时，请重试。")).toBeTruthy();
    });

    // Both draft text and attachment are preserved on failure
    expect(textarea.value).toBe("请分析截图");
    expect(getByText("可见区域截图.jpg")).toBeTruthy();

    // Retry resends text + attachment and clears both from composer
    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(sendAttempts).toBe(2);
      expect(textarea.value).toBe("");
      expect(queryByText("可见区域截图.jpg")).toBeNull();
    });

    const retryMsg = sentPayloads[1];
    expect(
      retryMsg?.type === "PANEL_SEND_MESSAGE"
        ? retryMsg.attachments?.[0]?.name
        : undefined,
    ).toBe("可见区域截图.jpg");
  });

  test("pending quick action waits until bootstrapStatus is ready before auto-sending", async () => {
    let resolveBootstrap: ((value: unknown) => void) | null = null;
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return await new Promise((resolve) => {
          resolveBootstrap = resolve;
        });
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      return { ok: true };
    });

    render(<App />);

    await waitFor(() => {
      expect(resolveBootstrap).not.toBeNull();
    });

    // Push pending action while bootstrap is still loading
    act(() => {
      mock.pushToPanel({
        type: "PENDING_ACTION",
        action: {
          id: "act-wait-1",
          kind: "summarize_page",
          prompt: "总结当前网页",
          autoSend: true,
          createdAt: Date.now(),
        },
      });
    });

    // Must not ack or send before bootstrap completes
    expect(
      mock.sentMessages.some((m) => m.type === "PANEL_ACK_PENDING_ACTION"),
    ).toBe(false);
    expect(mock.sentMessages.some((m) => m.type === "PANEL_SEND_MESSAGE")).toBe(
      false,
    );

    // Complete bootstrap -> pending action is now acked and sent
    await act(async () => {
      resolveBootstrap?.({
        ok: true,
        data: {
          user: { id: "u1", name: "Alice" },
          bots: [BOT_A],
          defaultBotId: BOT_A.id,
        },
      });
    });

    await waitFor(() => {
      expect(
        mock.sentMessages.some(
          (m) =>
            m.type === "PANEL_ACK_PENDING_ACTION" &&
            m.actionId === "act-wait-1",
        ),
      ).toBe(true);
      expect(
        mock.sentMessages.some(
          (m) => m.type === "PANEL_SEND_MESSAGE" && m.text === "总结当前网页",
        ),
      ).toBe(true);
    });
  });

  test("ChatComposer displays distinct sending state while onSend is pending and only clears draft after acceptance", async () => {
    let resolveSend: ((ok: boolean) => void) | null = null;
    const { getByLabelText, getByRole } = render(
      <ChatComposer
        attached={true}
        activeTab={null}
        running={false}
        liveStepLabel={null}
        disabled={false}
        canSend={true}
        onToggleAttached={() => {}}
        onSend={async () =>
          await new Promise<boolean>((resolve) => {
            resolveSend = resolve;
          })
        }
        onStop={() => {}}
      />,
    );

    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "等待服务端接受" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      const sendingBtn = getByRole("button", {
        name: "发送中…",
      }) as HTMLButtonElement;
      expect(sendingBtn.disabled).toBe(true);
      expect(sendingBtn.getAttribute("aria-busy")).toBe("true");
      expect(sendingBtn.getAttribute("data-sending")).toBe("true");
    });

    // Draft is still preserved while waiting for acceptance
    expect(textarea.value).toBe("等待服务端接受");

    await act(async () => {
      resolveSend?.(true);
    });

    await waitFor(() => {
      expect(textarea.value).toBe("");
      expect(getByRole("button", { name: "发送" })).toBeTruthy();
    });
  });

  test("mid-stream RUN_ERROR unlocks composer and renders inline retry button that resends the failed prompt", async () => {
    let sendCount = 0;
    const sentTexts: string[] = [];
    const mock = installChromeMock(async (msg) => {
      if (msg.type === "PANEL_GET_STATE") {
        return { ok: true, state: makeRuntime() };
      }
      if (msg.type === "PANEL_BOOTSTRAP") {
        return {
          ok: true,
          data: {
            user: { id: "u1", name: "Alice" },
            bots: [BOT_A],
            defaultBotId: BOT_A.id,
          },
        };
      }
      if (msg.type === "PANEL_SELECT_BOT") {
        return { ok: true };
      }
      if (msg.type === "PANEL_OPEN_THREAD") {
        return {
          ok: true,
          thread: {
            threadId: "t-1",
            channelId: "t-1",
            botId: BOT_A.id,
            messages: [],
            history: [],
            running: false,
          },
        };
      }
      if (msg.type === "PANEL_SEND_MESSAGE") {
        sendCount += 1;
        sentTexts.push(msg.text);
        return { ok: true };
      }
      return { ok: true };
    });

    const { container, getByLabelText, getByRole, getByText, queryByRole } =
      render(<App />);

    await waitFor(() => {
      expect(getByText("你好，我是 小千")).toBeTruthy();
    });

    const textarea = getByLabelText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "帮我总结页面告警" } });
    fireEvent.click(getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(sendCount).toBe(1);
      expect(getByRole("button", { name: "停止" })).toBeTruthy();
    });

    // Simulate mid-stream partial content followed by RUN_ERROR
    act(() => {
      mock.pushToPanel({
        type: "CHAT_STREAM_EVENT",
        channelId: "t-1",
        event: {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: "assistant-1",
          delta: "正在分析告警…",
        },
      });
      mock.pushToPanel({
        type: "CHAT_STREAM_EVENT",
        channelId: "t-1",
        event: {
          type: "RUN_ERROR",
          message: "响应流意外中断，未收到结束信号，请重试。",
        },
      });
    });

    await waitFor(() => {
      expect(
        getByText("响应流意外中断，未收到结束信号，请重试。"),
      ).toBeTruthy();
      expect(queryByRole("button", { name: "停止" })).toBeNull();
    });

    // Error bubble contains an inline Retry button and composer controls are unlocked
    const uploadBtn = getByLabelText("上传图片或文件") as HTMLButtonElement;
    expect(uploadBtn.disabled).toBe(false);
    const errorBubble = container.querySelector(".sp-bubble-error");
    expect(errorBubble).not.toBeNull();
    const retryBtn = errorBubble?.querySelector("button") as HTMLButtonElement;
    expect(retryBtn?.textContent).toBe("重试");
    expect(retryBtn.disabled).toBe(false);

    // Clicking inline Retry resends the original prompt
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(sendCount).toBe(2);
      expect(sentTexts).toEqual(["帮我总结页面告警", "帮我总结页面告警"]);
    });
  });
});
