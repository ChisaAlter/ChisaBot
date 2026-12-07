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
import { text } from "prompt-area/helpers";
import {
  Composer,
  clearSubmittedDraftSegments,
} from "@/components/channels/composer/composer";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  patchInboxMessage,
  queuedFor,
  queueMessage,
  updateLocalFailedMessage,
  withdrawMessageDetailed,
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

describe("Inbox direct-steer / edit / failed retry / withdraw race contract", () => {
  test("default steer posts mode=steer, supports PATCH edit and confirmed withdraw", async () => {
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

    expect(await queueMessage("t-ux", "先看日志", "msg-1")).toBe("queued");
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          (c.body as { mode?: string })?.mode === "steer",
      ),
    ).toBe(true);
    expect(queuedFor("t-ux")[0]?.text).toBe("先看日志");

    const edited = await patchInboxMessage("t-ux", {
      id: "msg-1",
      action: "edit",
      text: "改成输出表格",
    });
    expect(edited.ok).toBe(true);
    expect(queuedFor("t-ux")[0]?.text).toBe("改成输出表格");

    const withdrawn = await withdrawMessageDetailed("t-ux", "msg-1");
    expect(withdrawn.withdrawn).toBe(true);
    expect(queuedFor("t-ux")).toHaveLength(0);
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

    expect(await queueMessage("t-fail", "原始失败插话", "msg-fail")).toBe(
      "failed",
    );
    expect(queuedFor("t-fail")[0]?.error).toContain("收件箱已满");

    expect(updateLocalFailedMessage("t-fail", "msg-fail", "改后的插话")).toBe(
      true,
    );
    expect(queuedFor("t-fail")[0]?.text).toBe("改后的插话");

    expect(await queueMessage("t-fail", "改后的插话", "msg-fail")).toBe(
      "queued",
    );
    expect(queuedFor("t-fail")[0]?.steerAction).toBe("next-step");

    const withdrawRes = await withdrawMessageDetailed("t-fail", "msg-fail");
    await settleReactWork();
    expect(withdrawRes.withdrawn).toBe(false);
    expect(withdrawRes.alreadyRead).toBe(true);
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
