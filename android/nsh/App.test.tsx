import { expect, test } from "nsh/test";
import {
  type ApprovalRequest,
  approvalCanAllowAlways,
  approvalIsHandOff,
  pendingApprovalFor,
  questionForThread,
} from "./src/approvals";
import {
  applyStreamEvent,
  historyNewestFirst,
  readableMessage,
} from "./src/messages";
import { createSseParser, parseSseBlock } from "./src/sse";

test("parses complete and fragmented SSE data blocks", () => {
  expect(parseSseBlock('data: {"type":"RUN_STARTED"}')?.type).toBe(
    "RUN_STARTED",
  );
  const parser = createSseParser();
  expect(
    parser.push('data: {"type":"TEXT_MESSAGE_START","messageId":"a"}\n'),
  ).toEqual([]);
  const first = parser.push(
    '\ndata: {"type":"TEXT_MESSAGE_CONTENT","messageId":"a","delta":"he"}\n\n',
  );
  expect(first.map((event) => event.type)).toEqual([
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
  ]);
  expect(parser.end()).toEqual([]);
});

test("reads stored user and assistant text newest first", () => {
  const rows = [
    { id: "old", role: "user", content: "hello" },
    {
      id: "new",
      role: "assistant",
      content: [{ type: "text", text: "world" }],
    },
    { id: "bad", role: "system", content: "ignored" },
  ];
  expect(historyNewestFirst(rows).map((message) => message.id)).toEqual([
    "new",
    "old",
  ]);
  expect(
    readableMessage({ id: "x", role: "assistant", content: null }),
  ).toEqual([]);
});

test("applies streaming text events immutably", () => {
  const started = applyStreamEvent([], {
    type: "TEXT_MESSAGE_START",
    messageId: "a",
  });
  const first = started[0];
  expect(first?.kind).toBe("assistant");
  if (first?.kind !== "assistant") return;
  expect(first.streaming).toBe(true);
  const content = applyStreamEvent(started, {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "a",
    delta: "hello",
  });
  const updated = content[0];
  if (updated?.kind !== "assistant") throw new Error("assistant row missing");
  expect(updated.text).toBe("hello");
  expect(first.text).toBe("");
  const ended = applyStreamEvent(content, {
    type: "TEXT_MESSAGE_END",
    messageId: "a",
  });
  const finished = ended[0];
  if (finished?.kind !== "assistant") throw new Error("assistant row missing");
  expect(finished.streaming).toBe(false);
});

test("tracks tool calls as compact transcript rows", () => {
  const started = applyStreamEvent([], {
    type: "TOOL_CALL_START",
    toolCallId: "t1",
    toolCallName: "web_search",
  });
  const row = started[0];
  if (row?.kind !== "tool") throw new Error("tool row missing");
  expect(row.toolState).toBe("running");
  const done = applyStreamEvent(started, {
    type: "TOOL_CALL_END",
    toolCallId: "t1",
  });
  const finished = done[0];
  if (finished?.kind !== "tool") throw new Error("tool row missing");
  expect(finished.toolState).toBe("done");
});

test("matches pending approvals and questions to the conversation rows that own them", () => {
  const request: ApprovalRequest = {
    id: "approval-1",
    status: "pending",
    action: {
      botId: "bot",
      toolRef: "computer_click",
      effect: "write",
      scope: "https://example.test",
      threadId: "thread",
      toolCallId: "tool-1",
      policy: { behaviour: "ask", source: "default", reason: "需要确认" },
    },
  };
  expect(pendingApprovalFor([request], "tool-1")?.id).toBe("approval-1");
  expect(
    pendingApprovalFor([{ ...request, status: "approved" }], "tool-1"),
  ).toBe(undefined);
  expect(approvalIsHandOff(request)).toBe(false);
  expect(approvalCanAllowAlways(request)).toBe(true);
  expect(
    questionForThread(
      [{ id: "q1", botId: "bot", threadId: "thread", question: "继续吗？" }],
      "thread",
    )?.id,
  ).toBe("q1");
  expect(
    questionForThread(
      [{ id: "q1", botId: "bot", threadId: "other", question: "继续吗？" }],
      "thread",
    ),
  ).toBe(undefined);
});

test("applies connect snapshots as authoritative transcript tails", () => {
  const next = applyStreamEvent([], {
    type: "MESSAGES_SNAPSHOT",
    messages: [
      { id: "older", role: "user", content: "hi" },
      { id: "newer", role: "assistant", content: "**hello**" },
    ],
  });
  expect(next.map((row) => row.id)).toEqual(["newer", "older"]);
  expect(next[0]?.kind).toBe("assistant");
});
