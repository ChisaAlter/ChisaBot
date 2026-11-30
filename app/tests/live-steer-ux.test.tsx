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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { text } from "prompt-area/helpers";
import {
  Composer,
  clearSubmittedDraftSegments,
} from "@/components/channels/composer/composer";
import { QueuedMessages } from "@/components/chat/queued-messages";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  queuedFor,
  queueMessage,
  withdrawMessage,
} from "@/lib/conversations/thread-inbox";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

describe("QueueDock default steer / textarea edit / failed retry / withdraw race UX", () => {
  test("default steer hides redundant 立即引导 button, supports textarea Esc/Enter edit and withdraw", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (method === "POST") {
        return new Response(
          JSON.stringify({ queued: true, status: "queued", mode: "steer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PATCH" && body?.action === "edit") {
        return new Response(
          JSON.stringify({
            ok: true,
            item: { id: body.id, status: "queued" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE") {
        return new Response(JSON.stringify({ withdrawn: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      await queueMessage("t-ux", "先看日志", "msg-1");
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConversationScopeProvider agentId="bot-1" threadId="t-ux">
          <QueuedMessages />
        </ConversationScopeProvider>
      </QueryClientProvider>,
    );

    expect(view.getByText("先看日志")).toBeTruthy();
    expect(view.getByText("已插话 · 正在切入当前回复")).toBeTruthy();
    // 默认 steer 不再渲染冗余「⚡ 立即引导」按钮
    expect(view.queryByTestId("queued-steer-btn")).toBeNull();
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          (c.body as { mode?: string })?.mode === "steer",
      ),
    ).toBe(true);

    // 点击编辑弹出自动聚焦的 <textarea>，按 Esc 取消
    await act(async () => {
      fireEvent.click(view.getByTestId("queued-edit-btn"));
    });
    const editor1 = view.getByTestId(
      "queued-edit-input",
    ) as HTMLTextAreaElement;
    expect(editor1.tagName).toBe("TEXTAREA");
    expect(document.activeElement).toBe(editor1);
    await act(async () => {
      fireEvent.keyDown(editor1, { key: "Escape" });
    });
    expect(view.queryByTestId("queued-edit-input")).toBeNull();

    // 重新编辑并用 Enter 保存
    await act(async () => {
      fireEvent.click(view.getByTestId("queued-edit-btn"));
    });
    const user = userEvent.setup({ document: globalThis.document });
    const editor2 = view.getByTestId(
      "queued-edit-input",
    ) as HTMLTextAreaElement;
    await user.clear(editor2);
    await user.type(editor2, "改成输出表格");
    await act(async () => {
      fireEvent.keyDown(editor2, { key: "Enter" });
      await settleReactWork();
    });
    expect(view.getByText("改成输出表格")).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByLabelText("撤回这条插话消息"));
    });
    await act(async () => {
      await settleReactWork();
    });
    expect(view.queryByText("改成输出表格")).toBeNull();
    await withdrawMessage("t-ux", "msg-1");
  });

  test("failed steer preserves real error text, supports local edit & retry; already-read withdraw reconciles queue", async () => {
    let postAttempt = 0;
    let restoreCalled = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        postAttempt += 1;
        if (postAttempt === 1) {
          return new Response(
            JSON.stringify({ error: "收件箱已满，最多 5 条待处理消息" }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            queued: true,
            status: "queued",
            mode: "steer",
            steerAction: "next-step",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE") {
        return new Response(JSON.stringify({ withdrawn: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET") {
        restoreCalled += 1;
        return new Response(
          JSON.stringify({
            running: true,
            items: [
              {
                id: "msg-fail",
                status: "read",
                kind: "message",
                message: { content: "改后的插话" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      const outcome = await queueMessage("t-fail", "原始失败插话", "msg-fail");
      expect(outcome).toBe("failed");
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConversationScopeProvider agentId="bot-1" threadId="t-fail">
          <QueuedMessages />
        </ConversationScopeProvider>
      </QueryClientProvider>,
    );

    expect(view.getByText(/收件箱已满/)).toBeTruthy();

    // 失败态支持本地编辑并重试
    await act(async () => {
      fireEvent.click(view.getByTestId("queued-edit-btn"));
    });
    const user = userEvent.setup({ document: globalThis.document });
    const textarea = view.getByTestId(
      "queued-edit-input",
    ) as HTMLTextAreaElement;
    await user.clear(textarea);
    await user.type(textarea, "改后的插话");
    await act(async () => {
      await user.click(view.getByTestId("queued-edit-save"));
    });
    expect(view.getByText("改后的插话")).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByTitle("重新发送"));
      await settleReactWork();
    });
    expect(view.getByText("已插话 · 当前步骤后接管")).toBeTruthy();

    // 撤回遇 withdrawn: false 时触发 restoreQueue 对账并提示已读取
    await act(async () => {
      fireEvent.click(view.getByLabelText("撤回这条插话消息"));
      await settleReactWork();
    });
    expect(restoreCalled).toBeGreaterThanOrEqual(1);
    expect(queuedFor("t-fail")).toHaveLength(0);
  });
});

describe("Composer default steer without mode pill, dual stop+send while drafting, and prefix clearing", () => {
  test("busy composer hides mode toggle pill, shows contextual placeholder, keeps compact stop beside send when drafting, and queues steer directly", async () => {
    const queued: string[] = [];
    let stops = 0;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConversationScopeProvider agentId="bot-1" threadId="t-comp">
          <Composer
            compact
            onQueue={(draft) => {
              queued.push(draft.text);
            }}
            onStop={() => {
              stops += 1;
            }}
            onSubmit={() => {}}
            pending
          />
        </ConversationScopeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await settleReactWork();
    });

    // 彻底移除「⚡ 插话/排队」切换胶囊
    expect(view.queryByTestId("busy-send-mode-toggle")).toBeNull();
    expect(view.container.textContent).toContain(
      "正在回复，可直接输入插话…（Esc 停止）",
    );

    // 空框维持单键：只有停止键，没有发送键
    expect(view.getByTestId("composer-stop")).toBeTruthy();
    expect(view.queryByTestId("composer-send")).toBeNull();

    // 有草稿时：在发送键左侧并排保留一颗紧凑停止键
    const editable = view.container.querySelector(
      '[contenteditable="true"], textarea',
    ) as HTMLElement | null;
    expect(editable).toBeTruthy();
    if (editable) {
      editable.textContent = "立刻切过去";
      fireEvent.input(editable);
      await act(async () => {
        await settleReactWork();
      });

      const stopBtn = view.getByTestId("composer-stop");
      const sendBtn = view.getByTestId("composer-send");
      expect(stopBtn.getAttribute("title")).toBe("停止回复 (Esc)");
      expect(sendBtn.getAttribute("aria-label")).toBe("插话发送");

      // 点击紧凑停止键可急停
      fireEvent.click(stopBtn);
      expect(stops).toBe(1);

      // 提交直接走 onQueue(draft)
      const form = view.container.querySelector("form");
      expect(form).toBeTruthy();
      if (form) {
        await act(async () => {
          fireEvent.submit(form);
        });
      }
      expect(queued).toEqual(["立刻切过去"]);
    }
  });

  test("clearSubmittedDraftSegments clears only the submitted prefix and preserves concurrent typing", () => {
    const submitted = [text("第一句")];
    expect(clearSubmittedDraftSegments(submitted, submitted, "第一句")).toEqual(
      [],
    );
    const concurrent = [text("第一句 补充的新字")];
    expect(
      clearSubmittedDraftSegments(concurrent, submitted, "第一句"),
    ).toEqual([text("补充的新字")]);
  });
});
