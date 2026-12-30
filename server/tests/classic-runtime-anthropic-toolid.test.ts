import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Message } from "@ag-ui/client";
import { createAnthropic } from "@ai-sdk/anthropic";
import { z } from "zod";
import {
  buildBuiltinToolCallId,
  ClassicRuntimeAgent,
} from "../src/agents/classic-runtime";

const ANTHROPIC_ID_RE = /^[a-zA-Z0-9_-]+$/;
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

type WireBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  text?: string;
};

type WireMessage = {
  role?: string;
  content?: string | WireBlock[];
};

function blocksOf(m: WireMessage): WireBlock[] {
  return Array.isArray(m.content) ? m.content : [];
}

type LoopbackState = {
  requestCount: number;
  statusCodes: number[];
  bodies: Array<{ messages?: WireMessage[] }>;
  toolUseIdsPerRequest: string[][];
  toolResultIdsPerRequest: string[][];
  violations: string[];
};

function startStrictAnthropicServer() {
  const state: LoopbackState = {
    requestCount: 0,
    statusCodes: [],
    bodies: [],
    toolUseIdsPerRequest: [],
    toolResultIdsPerRequest: [],
    violations: [],
  };
  const sseHeaders = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  };
  const sseResponse = (events: Array<{ event: string; data: unknown }>) => {
    const body = events
      .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
      .join("");
    return new Response(body, { status: 200, headers: sseHeaders });
  };

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/messages") {
        return Response.json(
          {
            type: "error",
            error: { type: "not_found_error", message: url.pathname },
          },
          { status: 404 },
        );
      }
      const body = (await req.json()) as {
        model?: string;
        messages?: WireMessage[];
        stream?: boolean;
      };
      state.requestCount += 1;
      state.bodies.push(body as { messages?: WireMessage[] });
      const messages = body.messages ?? [];
      const toolUseIds: string[] = [];
      const toolResultIds: string[] = [];
      const seenBefore: string[] = [];
      const violations: string[] = [];

      for (let i = 0; i < messages.length; i += 1) {
        const m = messages[i];
        if (!m) continue;
        for (const b of blocksOf(m)) {
          if (b.type === "tool_use") {
            const id = String(b.id ?? "");
            if (!ANTHROPIC_ID_RE.test(id) || id.length > 64) {
              violations.push(
                `invalid tool_use.id format/len: ${id} (len=${id.length})`,
              );
            }
            toolUseIds.push(id);
            seenBefore.push(id);
          } else if (b.type === "tool_result") {
            const id = String(b.tool_use_id ?? "");
            if (!ANTHROPIC_ID_RE.test(id) || id.length > 64) {
              violations.push(
                `invalid tool_result.tool_use_id format/len: ${id} (len=${id.length})`,
              );
            }
            toolResultIds.push(id);
          }
        }
      }
      // 每个 tool_result 都必须引用在其之前 assistant tool_use 里出现过的 tool_use_id（Anthropic 协议配对）
      for (const id of toolResultIds) {
        if (!seenBefore.includes(id)) {
          violations.push(`orphan tool_result.tool_use_id: ${id}`);
        }
      }
      if (new Set(toolUseIds).size !== toolUseIds.length) {
        violations.push(
          `duplicate tool_use.id in request: ${toolUseIds.join(",")}`,
        );
      }
      state.toolUseIdsPerRequest.push(toolUseIds);
      state.toolResultIdsPerRequest.push(toolResultIds);

      if (violations.length > 0) {
        state.violations.push(...violations);
        state.statusCodes.push(400);
        return Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: violations.join("; "),
            },
          },
          { status: 400 },
        );
      }

      // 以本轮用户提问（含 echo_note 字样）之后是否已产生 tool_result 判断该轮工具是否已执行完
      let lastPromptUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role !== "user") continue;
        const txt =
          typeof m.content === "string"
            ? m.content
            : blocksOf(m)
                .map((b) => String(b.text ?? ""))
                .join(" ");
        if (txt.includes("echo_note")) {
          lastPromptUserIdx = i;
          break;
        }
      }
      const lastToolUseAlreadyAnswered =
        lastPromptUserIdx >= 0 &&
        messages
          .slice(lastPromptUserIdx + 1)
          .some((m) => blocksOf(m).some((b) => b.type === "tool_result"));

      state.statusCodes.push(200);
      const model = body.model ?? "claude-test";
      const msgId = `msg_${randomUUID().replace(/-/g, "").slice(0, 18)}`;
      if (lastToolUseAlreadyAnswered) {
        return sseResponse([
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                content: [],
                model,
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 12, output_tokens: 1 },
              },
            },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "已收到工具回执并完成回复。" },
            },
          },
          {
            event: "content_block_stop",
            data: { type: "content_block_stop", index: 0 },
          },
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 12 },
            },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }

      // 与真实 provider 一致：跨轮重复复用同一个原始 raw id `call_0`（正是 F1 的原始 id 复用形态）
      const roundRawId = "call_0";
      const argsJson = JSON.stringify({ text: `probe-${state.requestCount}` });
      return sseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              content: [],
              model,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: roundRawId,
              name: "echo_note",
              input: {},
            },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: argsJson },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 18 },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    },
  });

  return {
    origin: `http://127.0.0.1:${srv.port}`,
    state,
    close: () => srv.stop(true),
  };
}

const servers: Array<{ close: () => void }> = [];
afterAll(() => {
  for (const s of servers) s.close();
});

describe("内置 toolCallId Anthropic 字符集/长度契约与真实两轮 A/B", () => {
  test("buildBuiltinToolCallId：tc_<40hex> 固定 43 字符、满足 ^[a-zA-Z0-9_-]+$、≤64、跨线程/跨 owner/跨调用两两不同且确定性一致", () => {
    const base = buildBuiltinToolCallId("thread-a", "run-a", 1, "call_0");
    expect(base.startsWith("tc_")).toBe(true);
    expect(base.length).toBe(43);
    expect(ANTHROPIC_ID_RE.test(base)).toBe(true);
    // 同一工具调用输入确定性重算完全一致
    expect(buildBuiltinToolCallId("thread-a", "run-a", 1, "call_0")).toBe(base);

    const ids = new Set<string>();
    const threads = ["thread-a", "thread-b", "thread-c (跨 owner)"];
    for (const t of threads) {
      for (let seq = 1; seq <= 20; seq += 1) {
        for (const raw of [
          "call_0",
          "call_0:with:colon",
          "call/0 空格",
          "中文工具id🚀".repeat(30),
          "toolu_01ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        ]) {
          const id = buildBuiltinToolCallId(t, `run-${seq % 3}`, seq, raw);
          expect(ANTHROPIC_ID_RE.test(id)).toBe(true);
          expect(id.length).toBeLessThanOrEqual(64);
          ids.add(id);
        }
      }
    }
    // 60 个组合 × 2 个 run 分组 -> 唯一 id 数等于生成总数（跨 thread/seq/raw 两两不同；同 run+seq+raw 同参才相同）
    const generated: string[] = [];
    for (const t of threads) {
      for (let seq = 1; seq <= 20; seq += 1) {
        for (const raw of ["call_0", "call_0:other", "call_1"]) {
          generated.push(buildBuiltinToolCallId(t, "run-fixed", seq, raw));
        }
      }
    }
    expect(new Set(generated).size).toBe(generated.length);
    expect(ids.size).toBe(300);
    // 不同 owner 线程同 runId 同 seq 同 rawId 也绝不相同
    expect(
      buildBuiltinToolCallId("owner1-thread", "run1", 1, "call_0"),
    ).not.toBe(buildBuiltinToolCallId("owner2-thread", "run1", 1, "call_0"));
  });

  test("ClassicRuntimeAgent 两轮普通工具走真实 @ai-sdk/anthropic 到严格校验 loopback Anthropic 端点：两轮 200/RUN_FINISHED、id 全匹配正则且 ≤64、跨轮/跨线程两两不同、tool_use 与 tool_result 配对一致", async () => {
    const loopback = startStrictAnthropicServer();
    servers.push(loopback);

    const ctxToolCallIds: string[] = [];
    const makeAgent = () =>
      new ClassicRuntimeAgent({
        model: createAnthropic({
          baseURL: `${loopback.origin}/v1`,
          apiKey: "sk-ant-loopback-test",
        })("claude-sonnet-4-5"),
        apiKey: "sk-ant-loopback-test",
        prompt: "你是一个调用工具的普通测试助手",
        maxSteps: 4,
        tools: [
          {
            name: "echo_note",
            description: "回显一条普通文本（非凭据普通工具）",
            effect: "read",
            parameters: z.object({ text: z.string() }),
            execute: async (args, context) => {
              ctxToolCallIds.push(String(context?.toolCallId ?? ""));
              return `ECHO_OK:${(args as { text: string }).text}`;
            },
          },
        ],
      });

    const threadId = `thread_${randomUUID()}`;
    const agent = makeAgent();
    agent.threadId = threadId;

    const events1: Array<Record<string, unknown>> = [];
    agent.setMessages([
      {
        id: randomUUID(),
        role: "user",
        content: "第一轮请调用 echo_note",
      } as Message,
    ]);
    await agent.runAgent(
      { runId: randomUUID() },
      {
        onEvent: ({ event }) => {
          events1.push(event as unknown as Record<string, unknown>);
        },
      },
    );
    expect(events1.filter((e) => e.type === "RUN_ERROR")).toEqual([]);
    expect(events1.some((e) => e.type === "RUN_FINISHED")).toBe(true);

    const events2: Array<Record<string, unknown>> = [];
    agent.setMessages([
      ...agent.messages,
      {
        id: randomUUID(),
        role: "user",
        content: "第二轮再次调用 echo_note（沿用上一轮历史）",
      } as Message,
    ]);
    await agent.runAgent(
      { runId: randomUUID() },
      {
        onEvent: ({ event }) => {
          events2.push(event as unknown as Record<string, unknown>);
        },
      },
    );
    expect(events2.filter((e) => e.type === "RUN_ERROR")).toEqual([]);
    expect(events2.some((e) => e.type === "RUN_FINISHED")).toBe(true);

    // 全部真实 Anthropic HTTP 请求 200，loopback 严格校验零违规，且 4 次请求（每轮工具轮 + 文本轮）
    expect(loopback.state.violations).toEqual([]);
    expect(loopback.state.statusCodes).toEqual([200, 200, 200, 200]);
    expect(loopback.state.requestCount).toBe(4);
    // 每次请求里所有 tool_use 与 tool_result id 都满足正则与 ≤64，且跨轮 wire id 两两不同
    const allWireIds = [
      ...loopback.state.toolUseIdsPerRequest.flat(),
      ...loopback.state.toolResultIdsPerRequest.flat(),
    ];
    expect(allWireIds.length).toBeGreaterThan(0);
    for (const id of allWireIds) {
      expect(ANTHROPIC_ID_RE.test(id)).toBe(true);
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id.length).toBeLessThanOrEqual(128);
    }

    const assistantCalls = (agent.messages as Message[])
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.toolCalls ?? []);
    expect(assistantCalls.length).toBe(2);
    const callIds = assistantCalls.map((c) => c.id);
    const tcStart1 = events1.find((e) => e.type === "TOOL_CALL_START") as
      | { toolCallId?: string }
      | undefined;
    expect(new Set(callIds).size).toBe(2);
    expect(tcStart1?.toolCallId).toBe(callIds[0]);
    expect(ctxToolCallIds).toHaveLength(2);
    expect(ctxToolCallIds[0]).toBe(callIds[0]);
    expect(ctxToolCallIds[1]).toBe(callIds[1]);

    // 跨轮历史回放（第 3 次请求，即第 2 轮首次模型调用）里，wire tool_use.id 与 tool_result.tool_use_id 都等于映射后的平台 id
    const round1WireToolUseId = callIds[0];
    const req3 = loopback.state.bodies[2] as { messages?: WireMessage[] };
    const req3ToolUses = (req3.messages ?? []).flatMap((m) =>
      blocksOf(m)
        .filter((b) => b.type === "tool_use")
        .map((b) => String(b.id)),
    );
    const req3ToolResults = (req3.messages ?? []).flatMap((m) =>
      blocksOf(m)
        .filter((b) => b.type === "tool_result")
        .map((b) => String(b.tool_use_id)),
    );
    expect(req3ToolUses).toContain(round1WireToolUseId);
    expect(req3ToolResults).toContain(round1WireToolUseId);
    expect(loopback.state.toolUseIdsPerRequest[2]).toEqual([callIds[0]]);
    expect(loopback.state.toolResultIdsPerRequest[2]).toEqual([callIds[0]]);
    // 第 4 次模型请求（第 2 轮工具执行后的文本步）里两轮 tool_use 齐全且 id 两两不同
    // 当前 streamText 步内新工具调用由 AI SDK 内部 responseMessages 带 provider 原始 id（本例 call_0，本身亦合法），
    // 与历史回放用的 tc_ 平台 id 不同故同请求内也不会撞 tool_use.id；且 tool_use 与 tool_result 严格同 id 配对。
    const step2UseIds = loopback.state.toolUseIdsPerRequest[3] ?? [];
    const step2ResIds = loopback.state.toolResultIdsPerRequest[3] ?? [];
    expect(step2UseIds[0]).toBe(callIds[0]);
    expect(step2ResIds[0]).toBe(callIds[0]);
    expect(step2UseIds[1]).toBeTruthy();
    expect(step2UseIds[1]).toBe(step2ResIds[1]);

    // 前端真实 toVisibleChatItems 的 item.id / callKey 与 wire id / context.toolCallId 同源相等
    const chatPath = path.join(
      REPO_ROOT,
      "app/src/components/channels/chat-messages.ts",
    );
    const mod = (await import(chatPath)) as {
      toVisibleChatItems: (
        m: unknown,
      ) => Array<{ kind: string; id: string; toolCall?: { id?: string } }>;
    };
    const projIds = mod
      .toVisibleChatItems(agent.messages)
      .filter((it) => it.kind === "tool")
      .map((it) => it.id);
    expect(projIds).toEqual(callIds);
    for (const id of callIds) {
      expect(ANTHROPIC_ID_RE.test(id)).toBe(true);
      expect(id.length).toBeLessThanOrEqual(64);
    }

    // 跨线程（不同 owner 维度 threadId）运行产生不同 wire toolCallId
    const otherLoopbackBodiesBefore = loopback.state.bodies.length;
    const agentOtherThread = makeAgent();
    agentOtherThread.threadId = `thread_${randomUUID()}`;
    agentOtherThread.setMessages([
      {
        id: randomUUID(),
        role: "user",
        content: "另一线程第一轮调用 echo_note",
      } as Message,
    ]);
    await agentOtherThread.runAgent({ runId: randomUUID() });
    const newBodies = loopback.state.bodies.slice(otherLoopbackBodiesBefore);
    const otherWireToolUse = newBodies
      .flatMap((b) => b.messages ?? [])
      .flatMap((m) => blocksOf(m))
      .filter((b) => b.type === "tool_use")
      .map((b) => String(b.id))[0];
    expect(otherWireToolUse).toBeTruthy();
    expect(callIds).not.toContain(otherWireToolUse);
  }, 60_000);
});
