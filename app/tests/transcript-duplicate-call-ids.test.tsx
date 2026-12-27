/**
 * 重复 tool_call id 场景行为测试（主线缺口：产品化闭环——时间线卡片按模型生成的 call_id 去重，
 * id 冲突时卡片错位/消失，DS-Bot #4787 同族）。
 *
 * 某些模型每次调用都发同一个 `call_0`。网关按 turn:step 区分执行没错，但投影层若按纯 id
 * 索引/配对/去重：结果错配（第二个覆盖第一个）、React key 冲突（两行同 key 按位置复用）、
 * hidden/liveTools/supersededPageCalls 误伤（一行消失牵连另一行）。
 *
 * 修复后契约：
 *  1. 重复 id 的每次调用都各出一行（不少行）；
 *  2. 结果按出现次序各归各（不错位）；
 *  3. 行 id 在整条 transcript 内唯一（React key 不冲突）；
 *  4. 第一次出现保持原 id（id 唯一的正常情况零变化）；
 *  5. 按 id 的去重（supersededPageCalls）只命中该命中的那一行；
 *  6. 流式重投影稳定——同一批消息再投影一次，行 id 不漂移（不每帧 remount）。
 */
import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { groupBrowserSteps } from "../src/components/channels/browser-activity";
import { toVisibleChatItems } from "../src/components/channels/chat-messages";
import { compactTurns } from "../src/components/channels/transcript/turn-compaction";

function assistantWithCalls(
  id: string,
  calls: { id: string; name: string; args: string }[],
): Message {
  return {
    id,
    role: "assistant",
    content: "",
    toolCalls: calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.args },
    })),
  } as Message;
}

function toolResult(id: string, toolCallId: string, content: string): Message {
  return { id, role: "tool", toolCallId, content } as unknown as Message;
}

function userText(id: string, text: string): Message {
  return { id, role: "user", content: text } as Message;
}

describe("重复 tool_call id（DS-Bot #4787 同族）", () => {
  test("同一 assistant message 内两个 call_0：两行都投影、行 id 唯一、结果按序各归各", () => {
    const messages: Message[] = [
      userText("u1", "帮我搜两个东西"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"甲"}' },
        { id: "call_0", name: "web_search", args: '{"query":"乙"}' },
      ]),
      toolResult("r1", "call_0", "甲的结果"),
      toolResult("r2", "call_0", "乙的结果"),
    ];
    const items = toVisibleChatItems(messages);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.length).toBe(2);
    // 行 id 唯一：第一次原样，第二次加位置后缀
    expect(tools[0]?.id).toBe("call_0");
    expect(tools[1]?.id).toBe("call_0#2");
    expect(new Set(tools.map((t) => t.id)).size).toBe(2);
    // 结果按出现次序各归各，不互相覆盖
    expect((tools[0] as { result?: string }).result).toBe("甲的结果");
    expect((tools[1] as { result?: string }).result).toBe("乙的结果");
  });

  test("跨 message 重复 id（每次都发 call_0 的模型跨轮调用）：计数挂在整条 transcript 上", () => {
    const messages: Message[] = [
      userText("u1", "第一轮"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"一"}' },
      ]),
      toolResult("r1", "call_0", "结果一"),
      assistantWithCalls("a2", [
        { id: "call_0", name: "web_fetch", args: '{"url":"http://x"}' },
      ]),
      toolResult("r2", "call_0", "结果二"),
    ];
    const items = toVisibleChatItems(messages);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.length).toBe(2);
    expect(tools[0]?.id).toBe("call_0");
    expect(tools[1]?.id).toBe("call_0#2");
    expect((tools[0] as { result?: string }).result).toBe("结果一");
    expect((tools[1] as { result?: string }).result).toBe("结果二");
  });

  test("id 唯一的正常情况零变化：行 id 就是 toolCall.id，结果照旧配上", () => {
    const messages: Message[] = [
      userText("u1", "查一下"),
      assistantWithCalls("a1", [
        { id: "sess:1:0:abc", name: "web_search", args: '{"query":"x"}' },
        { id: "sess:1:1:def", name: "web_fetch", args: '{"url":"http://y"}' },
      ]),
      toolResult("r1", "sess:1:0:abc", "搜索结果"),
      toolResult("r2", "sess:1:1:def", "网页内容"),
    ];
    const items = toVisibleChatItems(messages);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.map((t) => t.id)).toEqual(["sess:1:0:abc", "sess:1:1:def"]);
    expect((tools[0] as { result?: string }).result).toBe("搜索结果");
    expect((tools[1] as { result?: string }).result).toBe("网页内容");
  });

  test("部分结果到达（流式中）：先到的结果不串到后到的同名调用上", () => {
    const messages: Message[] = [
      userText("u1", "并行搜"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"甲"}' },
        { id: "call_0", name: "web_search", args: '{"query":"乙"}' },
      ]),
      // 只有第一个结果回来了
      toolResult("r1", "call_0", "甲的结果"),
    ];
    const items = toVisibleChatItems(messages);
    const tools = items.filter((item) => item.kind === "tool");
    expect((tools[0] as { result?: string }).result).toBe("甲的结果");
    expect((tools[1] as { result?: string }).result).toBeUndefined();
  });

  test("投影幂等：同一批消息重复投影行 id 不漂移（流式重渲染不 remount）", () => {
    const messages: Message[] = [
      userText("u1", "搜"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"甲"}' },
        { id: "call_0", name: "web_search", args: '{"query":"乙"}' },
      ]),
      toolResult("r1", "call_0", "甲的结果"),
      toolResult("r2", "call_0", "乙的结果"),
    ];
    const first = toVisibleChatItems(messages);
    const second = toVisibleChatItems(messages);
    expect(second.map((item) => item.id)).toEqual(first.map((item) => item.id));
  });

  test("结果行先于调用行到达（存储乱序）也不改位置配对语义", () => {
    const messages: Message[] = [
      userText("u1", "搜"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"甲"}' },
        { id: "call_0", name: "web_search", args: '{"query":"乙"}' },
      ]),
      // 结果行乱序存进来：乙的结果行在前
      toolResult("r2", "call_0", "乙的结果"),
      toolResult("r1", "call_0", "甲的结果"),
    ];
    const items = toVisibleChatItems(messages);
    const tools = items.filter((item) => item.kind === "tool");
    // 按「结果行出现次序」配给「调用出现次序」——这是存储顺序下唯一稳定的语义，
    // 与 id 唯一时的 Map 行为（先到先得）保持同源。
    expect((tools[0] as { result?: string }).result).toBe("乙的结果");
    expect((tools[1] as { result?: string }).result).toBe("甲的结果");
  });

  test("compactTurns：重复 id 的两行在 liveTools / hidden / page 去重里各算各的", () => {
    const messages: Message[] = [
      userText("u1", "做两个页面"),
      assistantWithCalls("a1", [
        {
          id: "call_0",
          name: "page_create",
          args: '{"title":"第一页"}',
        },
        {
          id: "call_0",
          name: "page_update",
          args: '{"page":"pg_abc","html":"<p>v2</p>"}',
        },
      ]),
      toolResult("r1", "call_0", "⟦page:pg_abc⟧ 已创建"),
      toolResult("r2", "call_0", "⟦page:pg_abc⟧ 已更新"),
    ];
    const items = groupBrowserSteps(toVisibleChatItems(messages));
    // live：最后一轮还在跑
    const compact = compactTurns(items, true, new Set());
    const toolItems = items.filter((i) => i.kind === "tool");
    expect(toolItems.length).toBe(2);
    // 两行都进 liveTools（各有各的 id，不会只算一个）
    for (const tool of toolItems) {
      expect(compact.liveTools.has(tool.id)).toBe(true);
    }
    // supersededPageCalls：同一页面前一张被取代——只隐藏第一行 call_0，不误伤第二行 call_0#2
    expect(compact.hidden.has("call_0")).toBe(true);
    expect(compact.hidden.has("call_0#2")).toBe(false);
  });

  test("compactTurns 非 live：两行都不在 liveTools，work entry 两个调用各占一步", () => {
    const messages: Message[] = [
      userText("u1", "搜两个"),
      assistantWithCalls("a1", [
        { id: "call_0", name: "web_search", args: '{"query":"甲"}' },
        { id: "call_0", name: "web_search", args: '{"query":"乙"}' },
      ]),
      toolResult("r1", "call_0", "甲的结果"),
      toolResult("r2", "call_0", "乙的结果"),
      {
        id: "a2",
        role: "assistant",
        content: "两个都搜完了",
      } as Message,
    ];
    const items = groupBrowserSteps(toVisibleChatItems(messages));
    const compact = compactTurns(items, false, new Set());
    expect(compact.liveTools.size).toBe(0);
    // 干活卡两个调用都在（不少步）
    const allCalls = [...compact.work.values()].flatMap((w) => w.calls);
    const searches = allCalls.filter((c) => c.name === "web_search");
    expect(searches.length).toBe(2);
  });
});
