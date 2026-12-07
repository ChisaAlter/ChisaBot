import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { withStoredTail } from "@/lib/conversations/thread-activity";
import { settleReactWork } from "./settle-react-work";

/*
 * 0.1.110 验收「断网补消息 run2：重连后 5 条、刷新后 4 条」。多出来的那条是开场一句「我去读一下这个页面。」：
 * 它在实时流里先作为气泡显示过，这一轮有了干活的工具、写完结果后被收进干活卡（compactTurns 的 hidden）。
 * 这一页上亲眼见过的行收起时不卸载，留成 0 高、aria-hidden、inert 的 `data-folded` 行（DESIGN.md §82.9），
 * 刷新后本来就不画——所以 DOM 里数 `[data-slot=message]` 会多一条，看得见的行和刷新后一模一样。
 * 这条和断线 / 补齐无关（不断网时同样如此）；这里锁住：看得见的行 = 刷新后的行，多出的只能是收起行。
 */
beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const history: Message[] = [
  { id: "u1", role: "user", content: "你好，简单回一句就行" },
  { id: "a1", role: "assistant", content: "你好。" },
  {
    id: "u2",
    role: "user",
    content: "帮我总结这个网页 https://en.wikipedia.org/wiki/Liquid_glass",
  },
];
const lead = "我去读一下这个页面。";
const streaming: Message[] = [
  ...history,
  { id: "lead", role: "assistant", content: lead },
];
const finished: Message[] = [
  ...history,
  {
    id: "lead",
    role: "assistant",
    content: lead,
    toolCalls: [
      {
        id: "call-fetch",
        type: "function",
        function: {
          name: "web_fetch",
          arguments: JSON.stringify({
            url: "https://en.wikipedia.org/wiki/Liquid_glass",
          }),
        },
      },
    ],
  } as Message,
  {
    id: "tool-fetch",
    role: "tool",
    toolCallId: "call-fetch",
    content: "Liquid Glass is a design language…",
  } as Message,
  {
    id: "final",
    role: "assistant",
    content: "Liquid Glass 是苹果于 2025 年推出的跨设备界面设计语言。",
  },
];

function rows(container: HTMLElement) {
  const all = [
    ...container.querySelectorAll<HTMLElement>('[data-slot="message"]'),
  ].filter((node) => node.textContent?.trim());
  const visible = all.filter((node) => !node.closest("[data-folded]"));
  const text = (list: HTMLElement[]) =>
    list.map((node) => node.textContent?.replace(/\s+/g, " ").trim() ?? "");
  return { all: text(all), visible: text(visible) };
}

function tree(
  client: QueryClient,
  messages: Message[],
  busy: boolean,
  key: string,
) {
  return (
    <QueryClientProvider client={client}>
      <ChatTranscript busy={busy} messages={messages} scrollKey={key} />
    </QueryClientProvider>
  );
}

test("2A：实时态与刷新历史完全同构，不再出现先弹出再折叠撤回的幽灵行", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // 实时流：开场一句先作为正文出现。
  const live = render(tree(client, streaming, true, "folded-live"));
  await waitFor(() =>
    expect(rows(live.container).visible.join("\n")).toContain(lead),
  );
  // 重连补齐后这一轮写完：已读正文稳定保留、不事后折叠撤回；单一 TurnTimeline 默认折叠并由页脚按钮受控联动。
  await act(async () => {
    live.rerender(tree(client, finished, false, "folded-live"));
  });
  const reconnected = rows(live.container);
  const liveWorkDone = live.container.querySelector(
    '[data-testid="chat-work-done"]',
  );
  expect(liveWorkDone).not.toBeNull();
  expect(liveWorkDone?.getAttribute("aria-expanded")).toBe("false");
  expect(
    live.container.querySelector('[data-testid="chat-turn-process-toggle"]'),
  ).not.toBeNull();
  live.unmount();

  // 刷新：同一份存下的对话重新挂上。
  const reloaded = render(tree(client, finished, false, "folded-reload"));
  await waitFor(() =>
    expect(rows(reloaded.container).visible.join("\n")).toContain(
      "Liquid Glass",
    ),
  );
  const fresh = rows(reloaded.container);
  const freshWorkDone = reloaded.container.querySelector(
    '[data-testid="chat-work-done"]',
  );
  expect(freshWorkDone).not.toBeNull();
  expect(freshWorkDone?.getAttribute("aria-expanded")).toBe("false");
  expect(
    reloaded.container.querySelector('[data-testid="chat-turn-process-toggle"]'),
  ).not.toBeNull();

  // 实时态与刷新历史完全同构：零 data-folded 残留、可见行与总行数完全一致。
  expect(reconnected.all).toEqual(fresh.all);
  expect(reconnected.visible).toEqual(fresh.visible);
  expect(reconnected.all).toEqual(reconnected.visible);
  expect(fresh.visible.some((line) => line.includes(lead))).toBe(true);
});

/*
 * 断线正好落在「开场一句写完、工具调用还没开始」之间：重读存储后补齐 toolCalls，
 * 渲染结果与直接刷新完全同构（包含相同正文行与完成态过程槽）。
 */
test("a backfill after a drop between the lead line and its tool call adopts the stored tool calls", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const local: Message[] = [...streaming];
  const merged = [...local, finished[4]!, finished[5]!];
  const backfilled = withStoredTail(
    merged as never[],
    finished as never[],
  ) as Message[];
  expect((backfilled[3] as { toolCalls?: unknown[] }).toolCalls).toHaveLength(
    1,
  );

  const view = render(tree(client, backfilled, false, "backfill-drop"));
  await waitFor(() =>
    expect(rows(view.container).visible.join("\n")).toContain("Liquid Glass"),
  );
  const reconnected = rows(view.container);
  view.unmount();
  const reloaded = render(tree(client, finished, false, "backfill-reload"));
  await waitFor(() =>
    expect(rows(reloaded.container).visible.join("\n")).toContain(
      "Liquid Glass",
    ),
  );
  expect(reconnected.visible).toEqual(rows(reloaded.container).visible);
  expect(reconnected.visible.some((line) => line.includes(lead))).toBe(true);
});
