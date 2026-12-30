import { afterEach, describe, expect, test } from "bun:test";
import type { Interrupt, ResumeEntry } from "@ag-ui/core";
import { conversationCommandId } from "../../shared/conversation-command";
import {
  ConversationSession,
  conversationClient,
  resetStreamingActiveForTest,
} from "../src/lib/chat/session-client";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  resetStreamingActiveForTest();
});

function sseResponseFor(
  threadId: string,
  runId: string,
  commandId: string,
  replyText: string,
): Response {
  const events = [
    {
      type: "RUN_STARTED",
      threadId,
      runId,
    },
    {
      type: "CUSTOM",
      name: "chisabot.admission",
      value: { commandId, runId },
    },
    {
      type: "TEXT_MESSAGE_START",
      messageId: `assistant-${runId}`,
      role: "assistant",
    },
    {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: `assistant-${runId}`,
      delta: replyText,
    },
    {
      type: "TEXT_MESSAGE_END",
      messageId: `assistant-${runId}`,
    },
    {
      type: "RUN_FINISHED",
      threadId,
      runId,
      outcome: { type: "success" },
    },
  ];
  const body = events
    .map(
      (event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "x-chisabot-command-id": commandId,
      "x-chisabot-run-id": runId,
    },
  });
}

function cancelledResumeOf(
  session: ConversationSession,
): ResumeEntry[] | undefined {
  return session.pendingInterrupts.length > 0
    ? session.pendingInterrupts.map((interrupt) => ({
        interruptId: interrupt.id,
        status: "cancelled" as const,
      }))
    : undefined;
}

function seedPendingInterrupts(
  session: ConversationSession,
  interrupts: Interrupt[],
): void {
  session.pendingInterrupts = interrupts.map((interrupt) => ({ ...interrupt }));
}

describe("official AG-UI resume on threads with pendingInterrupts", () => {
  test("without resume, runAgent is rejected by AG-UI onInitialize before any HTTP request", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("unexpected network call");
    }) as unknown as typeof fetch;

    const session = new ConversationSession(
      "bot-p0",
      "thread-p0-guard",
      "bot-p0",
    );
    seedPendingInterrupts(session, [
      { id: "call-approval-1", reason: "human_input" },
    ]);
    session.addMessage({
      id: "user-guard-1",
      role: "user",
      content: "不点审批直接发一句话",
    } as never);

    await expect(
      conversationClient.runAgent({ agent: session }),
    ).rejects.toThrow(
      "Thread has 1 pending interrupt(s) not addressed by resume: call-approval-1",
    );
    expect(fetchCalls).toBe(0);
  });

  test("resume with official cancelled entries posts /commands with cancelled status and clears pendingInterrupts on RUN_FINISHED", async () => {
    const threadId = "thread-p0-cancel-resume";
    const runId = "run-p0-cancel-resume";
    const userMessageId = "user-msg-cancel";
    const commandId = conversationCommandId(userMessageId, undefined);
    const postedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/commands") && init?.method === "POST") {
        postedBodies.push(JSON.parse(String(init.body)));
        return sseResponseFor(
          threadId,
          runId,
          commandId,
          "离线确定性快速回放成功",
        );
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-p0", threadId, "bot-p0");
    seedPendingInterrupts(session, [
      { id: "call-approval-1", reason: "human_input" },
      { id: "call-approval-2", reason: "human_input" },
    ]);
    session.addMessage({
      id: userMessageId,
      role: "user",
      content: "普通中文追问，不批准也不拒绝",
    } as never);

    const resume = cancelledResumeOf(session);
    expect(resume).toHaveLength(2);
    await conversationClient.runAgent({
      agent: session,
      ...(resume ? { resume } : {}),
    });

    expect(postedBodies).toHaveLength(1);
    const sentInput = postedBodies[0]?.input as {
      resume?: Array<Record<string, unknown>>;
    };
    expect(sentInput.resume).toEqual([
      { interruptId: "call-approval-1", status: "cancelled" },
      { interruptId: "call-approval-2", status: "cancelled" },
    ]);
    for (const entry of sentInput.resume ?? []) {
      expect(entry).not.toHaveProperty("payload");
    }
    expect(session.pendingInterrupts).toEqual([]);
    expect(
      session.messages.some(
        (m) =>
          m.role === "assistant" &&
          typeof m.content === "string" &&
          m.content.includes("离线确定性快速回放成功"),
      ),
    ).toBe(true);
  });

  test("expired interrupts are only accepted by AG-UI when resume marks them cancelled", async () => {
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const runId = "run-p0-expired";
    const userMessageId = "user-msg-expired";
    const commandId = conversationCommandId(userMessageId, undefined);
    let commandPosts = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/commands") && init?.method === "POST") {
        commandPosts += 1;
        return sseResponseFor(
          "thread-p0-expired",
          runId,
          commandId,
          "过期中断后正常回答",
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const session = new ConversationSession(
      "bot-p0",
      "thread-p0-expired",
      "bot-p0",
    );
    seedPendingInterrupts(session, [
      { id: "call-expired-1", reason: "human_input", expiresAt: expiredAt },
    ]);
    session.addMessage({
      id: userMessageId,
      role: "user",
      content: "过期审批也不要锁死",
    } as never);

    await expect(
      conversationClient.runAgent({
        agent: session,
        resume: [
          { interruptId: "call-expired-1", status: "resolved", payload: {} },
        ],
      }),
    ).rejects.toThrow(/expired at .* and can no longer be answered/);
    expect(commandPosts).toBe(0);

    const resume = cancelledResumeOf(session);
    await conversationClient.runAgent({
      agent: session,
      ...(resume ? { resume } : {}),
    });
    expect(commandPosts).toBe(1);
    expect(session.pendingInterrupts).toEqual([]);
  });

  test("partial resume still fails closed in AG-UI without sending HTTP", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("unexpected network call");
    }) as unknown as typeof fetch;

    const session = new ConversationSession(
      "bot-p0",
      "thread-p0-partial",
      "bot-p0",
    );
    seedPendingInterrupts(session, [
      { id: "int-a", reason: "human_input" },
      { id: "int-b", reason: "human_input" },
    ]);
    session.addMessage({
      id: "user-partial",
      role: "user",
      content: "部分 resume 仍应被官方守卫拒绝",
    } as never);

    await expect(
      conversationClient.runAgent({
        agent: session,
        resume: [{ interruptId: "int-a", status: "cancelled" }],
      }),
    ).rejects.toThrow(
      "Thread has 1 pending interrupt(s) not addressed by resume: int-b",
    );
    expect(fetchCalls).toBe(0);
  });
});
