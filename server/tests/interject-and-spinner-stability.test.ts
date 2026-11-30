import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { z } from "zod";
import { ConversationCommandSchema } from "../../shared/conversations";
import { ClassicRuntimeAgent } from "../src/agents/classic-runtime";
import { DshEventProjection } from "../src/conversations/dsh-events";
import { createConversationRoutes } from "../src/conversations/routes";
import {
  createDshToolGateway,
  STEER_TOOL_GRACE_MS,
} from "../src/conversations/tool-gateway";
import type { ToolOperationStore } from "../src/conversations/tool-operations";
import { createLocalConversations } from "../src/local-conversations";
import {
  type BackgroundToolResultDelivery,
  buildMidTurnSteerContext,
  classifyMidTurnIntent,
  MID_TURN_STEER_TAG,
  newSteerSession,
  WORKER_RESULT_MARKER,
} from "../src/thread-inbox";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeOperations() {
  const settled: { id: string; status: string; result: unknown }[] = [];
  const store = {
    async claim() {
      return { kind: "claimed" as const, id: "op-bg-1" };
    },
    async settle(id: string, status: string, result: unknown) {
      settled.push({ id, status, result });
    },
    async waitingForConfirmation() {},
    async markOutcomeUnknown() {},
    async markRunOutcomeUnknown() {},
    async listUnknown() {
      return [];
    },
    async resumeConfirmation() {
      return { kind: "claimed" as const, id: "op-bg-1" };
    },
  } as unknown as ToolOperationStore;
  return { store, settled };
}

describe("默认插话契约与智能四分支判定", () => {
  test("ConversationCommandSchema.send 默认 mode 为 steer", () => {
    const parsed = ConversationCommandSchema.parse({
      kind: "send",
      commandId: "cmd-1",
      revision: 1,
      messageId: "msg-1",
      content: [{ type: "text", text: "顺便帮我看下日志" }],
    });
    expect(parsed.kind).toBe("send");
    if (parsed.kind === "send") {
      expect(parsed.mode).toBe("steer");
    }
  });

  test("classifyMidTurnIntent 收敛硬急停：改做法/纠偏绝不误判为 interrupt", () => {
    for (const hardStop of [
      "停",
      "停下",
      "别做了",
      "算了",
      "取消",
      "stop",
      "cancel",
      "abort",
    ]) {
      expect(classifyMidTurnIntent(hardStop)).toBe("interrupt");
    }
    for (const refinement of [
      "别用 TS，改用 Python 写刚才那个",
      "停一下，把预算调整成 3000",
      "不要表格，换成简短列表",
      "先停一下，改用 JSON 输出",
    ]) {
      expect(classifyMidTurnIntent(refinement)).toBe("supplement");
    }
  });

  test("buildMidTurnSteerContext 通过独立系统上下文通道输出四分支契约且不污染原消息", () => {
    const msg: Message = {
      id: "steer-1",
      role: "user",
      content: "改用简洁表格输出",
    };
    const ctx = buildMidTurnSteerContext([msg], {
      interruptedPartialText: "已查到 3 条数据，正在整理。",
    });
    expect(ctx).toContain(MID_TURN_STEER_TAG);
    expect(ctx).toContain("改做法/改约束");
    expect(ctx).toContain("继续原任务");
    expect(ctx).toContain("按新需求修改");
    expect(ctx).toContain("先简答再继续");
    expect(ctx).toContain("明确叫停或彻底换题");
    expect(ctx).toContain("已查到 3 条数据，正在整理。");
    expect(msg.content).toBe("改用简洁表格输出");

    const workerMsg: Message = {
      id: "bgtool:c1",
      role: "user",
      content: `${WORKER_RESULT_MARKER}bgtool:c1:done⟧\n结果如下`,
    };
    const workerCtx = buildMidTurnSteerContext([workerMsg]);
    expect(workerCtx).toContain(MID_TURN_STEER_TAG);
    expect(workerCtx).toContain("只读工具");
  });
});

describe("ToolGateway 2.5s 宽限期与 backgroundPromoted 结果回投闭环", () => {
  test("STEER_TOOL_GRACE_MS 默认为 2500ms", () => {
    expect(STEER_TOOL_GRACE_MS).toBe(2_500);
  });

  test("后台化只读工具完成和失败时均通过 steering.onBackgroundToolResult 回投真实结果", async () => {
    const { store } = createFakeOperations();
    const gateway = createDshToolGateway(store, undefined, {
      steerGraceMs: 30,
    });
    const deliveries: BackgroundToolResultDelivery[] = [];
    const steering = newSteerSession(
      async () => [],
      () => {},
      (delivery) => {
        deliveries.push(delivery);
      },
    );
    const binding = {
      sessionId: "sess-bg",
      runId: "run-bg",
      threadId: "thread-bg",
      botId: "bot-bg",
      actorId: "user-bg",
      revision: 1,
      generation: "gen-bg",
    };
    const { capability, close } = gateway.register({
      bindingId: "bind-bg",
      identity: binding,
      input: {
        threadId: "thread-bg",
        runId: "run-bg",
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      },
      signal: new AbortController().signal,
      steering,
      tools: [
        {
          name: "slow_read_ok",
          description: "slow read ok",
          ref: "test/slow_read_ok",
          effect: "read",
          parameters: z.object({ q: z.string() }),
          execute: async () => {
            await wait(120);
            return "后台查询真实正文";
          },
        },
        {
          name: "slow_read_fail",
          description: "slow read fail",
          ref: "test/slow_read_fail",
          effect: "read",
          parameters: z.object({ q: z.string() }),
          execute: async () => {
            await wait(120);
            throw new Error("上游只读接口超时");
          },
        },
      ],
      continuationMessages: async () => [
        {
          id: "ast-bg",
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "sess-bg:1:1:call-ok",
              type: "function",
              function: { name: "slow_read_ok", arguments: '{"q":"a"}' },
            },
            {
              id: "sess-bg:1:1:call-fail",
              type: "function",
              function: { name: "slow_read_fail", arguments: '{"q":"b"}' },
            },
          ],
        },
      ],
    });
    try {
      const execOk = gateway.routes.request("/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${capability}`,
        },
        body: JSON.stringify({
          binding,
          callId: "call-ok",
          name: "slow_read_ok",
          args: { q: "a" },
          turn: 1,
          step: 1,
          throughSeq: 1,
        }),
      });
      const execFail = gateway.routes.request("/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${capability}`,
        },
        body: JSON.stringify({
          binding,
          callId: "call-fail",
          name: "slow_read_fail",
          args: { q: "b" },
          turn: 1,
          step: 1,
          throughSeq: 1,
        }),
      });
      await wait(10);
      await gateway.routes.request("/steer-signal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${capability}`,
        },
        body: JSON.stringify({ binding }),
      });
      const [resOk, resFail] = await Promise.all([execOk, execFail]);
      expect(
        ((await resOk.json()) as { backgroundPromoted?: boolean })
          .backgroundPromoted,
      ).toBe(true);
      expect(
        ((await resFail.json()) as { backgroundPromoted?: boolean })
          .backgroundPromoted,
      ).toBe(true);

      await wait(180);
      expect(deliveries).toHaveLength(2);
      const okDelivery = deliveries.find((d) => d.toolName === "slow_read_ok");
      const failDelivery = deliveries.find(
        (d) => d.toolName === "slow_read_fail",
      );
      expect(okDelivery).toEqual({
        toolCallId: "sess-bg:1:1:call-ok",
        toolName: "slow_read_ok",
        status: "completed",
        content: "后台查询真实正文",
      });
      expect(failDelivery?.status).toBe("failed");
      expect(failDelivery?.toolCallId).toBe("sess-bg:1:1:call-fail");
      expect(failDelivery?.content).toContain("工具未完成");
    } finally {
      close();
    }
  });
});

describe("DshEventProjection 思考即时闭合与任意 turn/end 兜底清理", () => {
  test("block-end(reasoning) / 首个 text-delta / 首个 tool-call-delta 均立即闭合 REASONING_END", () => {
    const textEvents: BaseEvent[] = [];
    const p1 = new DshEventProjection("s1", (e) => textEvents.push(e));
    p1.live({
      type: "start",
      attemptId: "a1",
      turn: 1,
      step: 1,
      startedAfterSeq: -1,
    });
    p1.live({
      type: "chunk",
      attemptId: "a1",
      index: 0,
      chunk: { type: "reasoning-delta", text: "先分析一下" },
    });
    p1.live({
      type: "chunk",
      attemptId: "a1",
      index: 1,
      chunk: { type: "text-delta", text: "结论是 A" },
    });
    const types1 = textEvents.map((e) => e.type);
    expect(types1.indexOf(EventType.REASONING_MESSAGE_END)).toBeGreaterThan(-1);
    expect(types1.indexOf(EventType.REASONING_END)).toBeGreaterThan(-1);
    expect(types1.indexOf(EventType.REASONING_END)).toBeLessThan(
      types1.indexOf(EventType.TEXT_MESSAGE_START),
    );
    // 结束 attempt 时绝不重复发 REASONING_END
    p1.live({ type: "end", attemptId: "a1", index: 2 });
    expect(
      textEvents.filter((e) => e.type === EventType.REASONING_END),
    ).toHaveLength(1);

    // tool-call-delta 同样立刻闭合 reasoning
    const toolEvents: BaseEvent[] = [];
    const p2 = new DshEventProjection("s2", (e) => toolEvents.push(e));
    p2.live({
      type: "start",
      attemptId: "a2",
      turn: 1,
      step: 1,
      startedAfterSeq: -1,
    });
    p2.live({
      type: "chunk",
      attemptId: "a2",
      index: 0,
      chunk: { type: "reasoning-delta", text: "准备调工具" },
    });
    p2.live({
      type: "chunk",
      attemptId: "a2",
      index: 1,
      chunk: {
        type: "tool-call-delta",
        id: "c1",
        name: "web_search",
        argumentsDelta: '{"q":"x"}',
      },
    });
    const types2 = toolEvents.map((e) => e.type);
    expect(types2.indexOf(EventType.REASONING_END)).toBeGreaterThan(-1);
    expect(types2.indexOf(EventType.REASONING_END)).toBeLessThan(
      types2.indexOf(EventType.TOOL_CALL_START),
    );

    // block-end(reasoning) 立即闭合 reasoning
    const blockEndEvents: BaseEvent[] = [];
    const p3 = new DshEventProjection("s3", (e) => blockEndEvents.push(e));
    p3.live({
      type: "start",
      attemptId: "a3",
      turn: 1,
      step: 1,
      startedAfterSeq: -1,
    });
    p3.live({
      type: "chunk",
      attemptId: "a3",
      index: 0,
      chunk: { type: "reasoning-delta", text: "思考完毕" },
    });
    p3.live({
      type: "chunk",
      attemptId: "a3",
      index: 1,
      chunk: {
        type: "block-end",
        block: { type: "reasoning", text: "思考完毕" },
      },
    });
    expect(
      blockEndEvents.filter((e) => e.type === EventType.REASONING_END),
    ).toHaveLength(1);
  });

  test("任意非 STEER_CUT 的 turn/end 均闭合所有残留 attempt / presentation", () => {
    const events: BaseEvent[] = [];
    const projection = new DshEventProjection("s-turn-end", (e) =>
      events.push(e),
    );
    projection.live({
      type: "start",
      attemptId: "att-orphan",
      turn: 1,
      step: 1,
      startedAfterSeq: -1,
    });
    projection.live({
      type: "chunk",
      attemptId: "att-orphan",
      index: 0,
      chunk: { type: "reasoning-delta", text: "半截思考" },
    });
    projection.durable({
      seq: 0,
      type: "turn/end",
      time: 1,
      data: { turn: 1, reason: { kind: "error", error: { message: "boom" } } },
    });
    expect(events.some((e) => e.type === EventType.REASONING_MESSAGE_END)).toBe(
      true,
    );
    expect(events.some((e) => e.type === EventType.REASONING_END)).toBe(true);
  });
});

describe("ClassicRuntimeAgent reasoning-delta 缺失 reasoningId 兜底", () => {
  test("text-start 清空 reasoningId 后再次收到 reasoning-delta 时兜底重建 reasoningId 并在 text-delta 前闭合", async () => {
    const fakeModel = {
      specificationVersion: "v2",
      provider: "fake",
      modelId: "fake-reasoner",
      supportedUrls: {},
      async doStream() {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "reasoning-start", id: "r0" });
            controller.enqueue({
              type: "reasoning-delta",
              id: "r0",
              delta: "第一段思考",
            });
            // text-start 会调用 closeReasoning() 将 reasoningId 置为 undefined
            controller.enqueue({ type: "text-start", id: "t0" });
            // 紧接着再发 reasoning-delta，旧实现会发出 messageId: undefined
            controller.enqueue({
              type: "reasoning-delta",
              id: "r0",
              delta: "第二段交错思考",
            });
            controller.enqueue({
              type: "text-delta",
              id: "t0",
              delta: "正式回复",
            });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        });
        return { stream };
      },
    };
    const agent = new ClassicRuntimeAgent({
      model: fakeModel as never,
      maxSteps: 1,
    });
    const events: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      agent
        .run({
          threadId: "t-classic",
          runId: "r-classic",
          messages: [{ id: "u1", role: "user", content: "hi" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        })
        .subscribe({
          next: (e) => events.push(e),
          error: reject,
          complete: resolve,
        });
    });
    const rContents = events.filter(
      (e) => e.type === EventType.REASONING_MESSAGE_CONTENT,
    ) as (BaseEvent & { messageId?: string; delta?: string })[];
    expect(rContents).toHaveLength(2);
    for (const part of rContents) {
      expect(typeof part.messageId).toBe("string");
      expect(part.messageId?.length).toBeGreaterThan(0);
    }
    expect(rContents[1]?.delta).toBe("第二段交错思考");
    expect(rContents[1]?.messageId).not.toBe(rContents[0]?.messageId);
    const secondStartIdx = events.findIndex(
      (e) =>
        e.type === EventType.REASONING_START &&
        (e as { messageId?: string }).messageId === rContents[1]?.messageId,
    );
    const secondEndIdx = events.findIndex(
      (e) =>
        e.type === EventType.REASONING_END &&
        (e as { messageId?: string }).messageId === rContents[1]?.messageId,
    );
    const textContentIdx = events.findIndex(
      (e) => e.type === EventType.TEXT_MESSAGE_CONTENT,
    );
    expect(secondStartIdx).toBeGreaterThan(-1);
    expect(secondEndIdx).toBeGreaterThan(secondStartIdx);
    expect(secondEndIdx).toBeLessThan(textContentIdx);
  });
});

describe("LocalConversations steerActive / connect 重入死锁 / routes dispatch 失败落库", () => {
  test("steerActive 在 DSH 失败时不裸调 abortRun，Classic 仅硬急停才 abortRun", async () => {
    const threadRow = {
      id: "t-steer-policy",
      owner_user_id: "u-1",
      agent_id: "bot-1",
      name: "SteerPolicy",
      archived: false,
      messages: [],
      state: {},
      run_id: null as string | null,
      lock_expires_at: null as Date | null,
      created_at: new Date(),
      updated_at: new Date(),
      snapshot_sequence: "0",
    };
    const unsafe = async (sql: string, params: unknown[] = []) => {
      const q = sql.trim().replace(/\s+/g, " ");
      if (/^SELECT .+ FROM chisabot_local_threads WHERE id = \$1\b/.test(q)) {
        return [{ ...threadRow }];
      }
      if (q.startsWith("UPDATE chisabot_local_threads SET run_id = $2")) {
        threadRow.run_id = String(params[1]);
        return [{ id: threadRow.id }];
      }
      if (q.startsWith("INSERT INTO chisabot_local_runs")) {
        return [{ run_id: String(params[1]) }];
      }
      if (q.startsWith("INSERT INTO chisabot_local_events")) {
        return [{ sequence: "1" }];
      }
      if (q.startsWith("UPDATE chisabot_local_threads")) {
        return [{ id: threadRow.id }];
      }
      if (q.startsWith("SELECT paused FROM chisabot_thread_inbox_control")) {
        return [{ paused: false }];
      }
      return [];
    };
    const dbClient = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) =>
        unsafe(strings.join("?"), values),
      {
        unsafe,
        begin: async <T>(fn: (tx: { unsafe: typeof unsafe }) => Promise<T>) =>
          fn({ unsafe }),
        close: async () => {},
      },
    );
    const backend = await createLocalConversations({
      $client: dbClient,
    } as never);

    // 1. DSH agent: pushMidTurn returns delivered=false -> MUST NOT call abortRun even on hard-stop
    let dshAborted = 0;
    let releaseDsh!: () => void;
    class DshLikeAgent extends AbstractAgent {
      run(input: RunAgentInput): Observable<BaseEvent> {
        return new Observable((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          void new Promise<void>((resolve) => {
            releaseDsh = resolve;
          }).then(() => {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.complete();
          });
        });
      }
      async pushMidTurn() {
        return { delivered: false as const };
      }
      override abortRun() {
        dshAborted += 1;
      }
    }
    const sub1 = backend.runner
      .run({
        threadId: "t-steer-policy",
        agent: new DshLikeAgent({ agentId: "bot-1" }),
        input: {
          threadId: "t-steer-policy",
          runId: "run-dsh",
          messages: [{ id: "u1", role: "user", content: "start" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await wait(20);
    const dshSteer = await backend.runner.steerActive("t-steer-policy", {
      id: "m-stop",
      role: "user",
      content: "停下",
    });
    expect(dshSteer.action).toBe("queued");
    expect(dshAborted).toBe(0);
    releaseDsh();
    await wait(25);
    sub1.unsubscribe();

    // 2. Classic agent (no pushMidTurn): refinement stays queued, only narrow hard-stop aborts segment
    let classicAborted = 0;
    let releaseClassic!: () => void;
    class ClassicLikeAgent extends AbstractAgent {
      run(input: RunAgentInput): Observable<BaseEvent> {
        return new Observable((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          void new Promise<void>((resolve) => {
            releaseClassic = resolve;
          }).then(() => {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.complete();
          });
        });
      }
      override abortRun() {
        classicAborted += 1;
        releaseClassic?.();
      }
    }
    const sub2 = backend.runner
      .run({
        threadId: "t-steer-policy",
        agent: new ClassicLikeAgent({ agentId: "bot-1" }),
        input: {
          threadId: "t-steer-policy",
          runId: "run-classic",
          messages: [{ id: "u2", role: "user", content: "start" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await wait(20);
    const softRes = await backend.runner.steerActive("t-steer-policy", {
      id: "m-soft",
      role: "user",
      content: "改用 Python 写",
    });
    expect(softRes.action).toBe("queued");
    expect(classicAborted).toBe(0);

    const hardRes = await backend.runner.steerActive("t-steer-policy", {
      id: "m-hard",
      role: "user",
      content: "停下",
    });
    expect(hardRes.action).toBe("segment-cut");
    expect(classicAborted).toBe(1);
    await wait(25);
    sub2.unsubscribe();
  });

  test("connect() 在 checking 重入期间 entry.done 结束不丢唤醒，且发终态前闭合未关闭的 REASONING 流", async () => {
    let runStatus = "running";
    let eventSeq = 0;
    const storedEvents: {
      sequence: string;
      run_id: string;
      event: BaseEvent;
    }[] = [];
    let releaseSlowQuery!: () => void;
    let firstRunningSelect = true;
    const threadRow = {
      id: "t-connect-race",
      owner_user_id: "u-1",
      agent_id: "bot-1",
      name: "Race",
      archived: false,
      messages: [],
      state: {},
      run_id: null as string | null,
      lock_expires_at: null as Date | null,
      created_at: new Date(),
      updated_at: new Date(),
      snapshot_sequence: "0",
    };

    const unsafe = async (sql: string, params: unknown[] = []) => {
      const q = sql.trim().replace(/\s+/g, " ");
      if (/^SELECT .+ FROM chisabot_local_threads WHERE id = \$1\b/.test(q)) {
        return [{ ...threadRow }];
      }
      if (q.startsWith("UPDATE chisabot_local_threads SET run_id = $2")) {
        threadRow.run_id = String(params[1]);
        return [{ id: threadRow.id }];
      }
      if (q.startsWith("INSERT INTO chisabot_local_runs")) {
        runStatus = "running";
        return [{ run_id: String(params[1]) }];
      }
      if (q.startsWith("UPDATE chisabot_local_runs SET status = $3")) {
        runStatus = String(params[2]);
        return [];
      }
      if (q.startsWith("INSERT INTO chisabot_local_events")) {
        eventSeq += 1;
        const ev = JSON.parse(String(params[2])) as BaseEvent;
        // 模拟落盘遗漏 REASONING_MESSAGE_END / REASONING_END，验证 connect() 终态前自动 closeStreams()
        if (
          ev.type !== EventType.REASONING_MESSAGE_END &&
          ev.type !== EventType.REASONING_END
        ) {
          storedEvents.push({
            sequence: String(eventSeq),
            run_id: String(params[1]),
            event: ev,
          });
        }
        return [{ sequence: String(eventSeq) }];
      }
      if (q.startsWith("UPDATE chisabot_local_threads")) {
        return [{ id: threadRow.id }];
      }
      if (q.startsWith("SELECT r.run_id,r.status,EXISTS")) {
        // 模拟 check() 查库慢于 entry.done 触发的重入竞态窗口
        if (firstRunningSelect) {
          firstRunningSelect = false;
          await new Promise<void>((resolve) => {
            releaseSlowQuery = resolve;
          });
          return [{ run_id: "run-race", status: "running", pending: false }];
        }
        return [{ run_id: "run-race", status: runStatus, pending: false }];
      }
      if (q.startsWith("SELECT sequence,event FROM chisabot_local_events")) {
        const after = BigInt(String(params[1] ?? "0"));
        return storedEvents.filter((e) => BigInt(e.sequence) > after);
      }
      if (
        q.startsWith(
          "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type' IN ('RUN_FINISHED','RUN_ERROR')",
        )
      ) {
        const found = [...storedEvents]
          .reverse()
          .find(
            (e) =>
              e.event.type === EventType.RUN_FINISHED ||
              e.event.type === EventType.RUN_ERROR,
          );
        return found ? [{ event: found.event }] : [];
      }
      if (q.startsWith("SELECT paused FROM chisabot_thread_inbox_control")) {
        return [{ paused: false }];
      }
      return [];
    };
    const dbClient = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) =>
        unsafe(strings.join("?"), values),
      {
        unsafe,
        begin: async <T>(fn: (tx: { unsafe: typeof unsafe }) => Promise<T>) =>
          fn({ unsafe }),
        close: async () => {},
      },
    );
    const backend = await createLocalConversations({
      $client: dbClient,
    } as never);

    let finishRun!: () => void;
    class OpenReasoningAgent extends AbstractAgent {
      run(input: RunAgentInput): Observable<BaseEvent> {
        return new Observable((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.next({
            type: EventType.REASONING_START,
            messageId: "r-open",
          } as BaseEvent);
          subscriber.next({
            type: EventType.REASONING_MESSAGE_START,
            messageId: "r-open",
            role: "reasoning",
          } as BaseEvent);
          void new Promise<void>((resolve) => {
            finishRun = resolve;
          }).then(() => {
            subscriber.next({
              type: EventType.REASONING_MESSAGE_END,
              messageId: "r-open",
            } as BaseEvent);
            subscriber.next({
              type: EventType.REASONING_END,
              messageId: "r-open",
            } as BaseEvent);
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            } as BaseEvent);
            subscriber.complete();
          });
        });
      }
    }

    const runSub = backend.runner
      .run({
        threadId: "t-connect-race",
        agent: new OpenReasoningAgent({ agentId: "bot-1" }),
        input: {
          threadId: "t-connect-race",
          runId: "run-race",
          messages: [{ id: "u1", role: "user", content: "hi" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });

    await wait(25);
    const received: BaseEvent[] = [];
    const connected = new Promise<void>((resolve, reject) => {
      backend.runner
        .connect({ threadId: "t-connect-race", agentId: "bot-1" })
        .subscribe({
          next: (event) => received.push(event),
          error: reject,
          complete: resolve,
        });
    });

    await wait(25);
    // 在第一次 check() 挂起（checking===true）时结束 run，触发 done 回调重入
    finishRun();
    await wait(25);
    releaseSlowQuery();

    // 若重入丢唤醒则会永远挂死；修复后应在几十毫秒内立刻完成
    await Promise.race([
      connected,
      wait(1500).then(() => {
        throw new Error("connect() deadlocked after checking re-entry");
      }),
    ]);
    runSub.unsubscribe();

    const types = received.map((e) => e.type);
    expect(types).toContain(EventType.RUN_FINISHED);
    const closeIdx = types.indexOf(EventType.REASONING_END);
    const finishIdx = types.indexOf(EventType.RUN_FINISHED);
    if (types.includes(EventType.REASONING_START)) {
      expect(closeIdx).toBeGreaterThan(-1);
      expect(closeIdx).toBeLessThan(finishIdx);
    }
  });

  test("/commands dispatch 边界：工具装配失败保留 accepted，运行流失败才落 failed", async () => {
    const statusUpdates: { threadId: string; runId: string; status: string }[] =
      [];
    let failToolSetup = true;
    const routes = createConversationRoutes({
      backend: {
        client: {
          getOrCreateThread: async () => {},
        },
        commands: {
          accept: async () => ({
            alreadyAccepted: false,
            record: {
              thread_id: "t-cmd-fail",
              command_id: "u-cmd-1",
              run_id: "run-cmd-1",
              execution_run_id: null,
              owner_user_id: "u-1",
              bot_id: "bot-1",
              input: {
                threadId: "t-cmd-fail",
                runId: "run-cmd-1",
                messages: [{ id: "u-cmd-1", role: "user", content: "hi" }],
                tools: [],
                context: [],
                state: {},
                forwardedProps: {},
              },
              status: "accepted",
            },
          }),
          status: async (threadId: string, runId: string, status: string) => {
            statusUpdates.push({ threadId, runId, status });
          },
        },
        runner: {
          run: () =>
            new Observable<BaseEvent>((subscriber) => {
              subscriber.error(new Error("runner stream exploded"));
            }),
        },
      } as never,
      resolver: {
        resolveAgentForActor: async () => ({ use: () => {} }) as never,
        resolveAgentsForActor: async () => ({}),
      } as never,
      identifyActor: async () => ({ id: "u-1", role: "user" }) as never,
      toolsFor: async () => {
        if (failToolSetup) throw new Error("tools resolution exploded");
        return [];
      },
    });

    const send = () =>
      routes.request("/api/conversations/t-cmd-fail/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "bot-1",
          input: {
            threadId: "t-cmd-fail",
            runId: "run-cmd-1",
            messages: [{ id: "u-cmd-1", role: "user", content: "hi" }],
            tools: [],
            context: [],
            state: {},
            forwardedProps: {},
          },
        }),
      });

    expect((await send()).status).toBe(202);
    expect(statusUpdates).toEqual([]);

    failToolSetup = false;
    expect((await send()).status).toBe(202);
    await wait(0);
    expect(statusUpdates).toEqual([
      { threadId: "t-cmd-fail", runId: "run-cmd-1", status: "failed" },
    ]);
  });
});

describe("DSH plugin.mjs 插话系统上下文、STEER_CUT 禁回放 CoT、leftover steer 转交与空闲看门狗", () => {
  test("apply() 真实挂载 chisabot:mid-turn-steer 上下文、拦截 CoT、转交尾部 leftover steer 并启用默认空闲看门狗", async () => {
    const plugin = (await import("../../runtime/dsh/src/plugin.mjs")) as {
      apply: (ctx: unknown, config: unknown) => Promise<void>;
    };
    const home = await mkdtemp(join(tmpdir(), "chisabot-plugin-test-"));
    try {
      const fetchRoutes = new Map<
        string,
        (req: Request) => Promise<Response>
      >();
      const sessionListeners: Array<
        (session: { id: string }, event: Record<string, unknown>) => void
      > = [];
      const agentStreamListeners: Array<(payload: { frame: unknown }) => void> =
        [];
      const contextSections = new Map<string, () => string>();
      let capturedProviders: Record<string, Record<string, unknown>> = {};
      const nextTurn: Array<{
        id: string;
        source?: { kind?: string; rpcId?: string };
        content?: unknown;
      }> = [];
      const nextStep: Array<{
        id: string;
        source?: { kind?: string; rpcId?: string };
        content?: unknown;
      }> = [];
      const cancelCalls: unknown[] = [];

      const dshSessionModule =
        "../../runtime/dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js";
      const { Session } = (await import(dshSessionModule)) as {
        Session: {
          create: (id: string) => {
            id: string;
            seq: number;
            snapshotEvents: () => Array<{
              type: string;
              data?: Record<string, unknown>;
            }>;
          };
        };
      };
      const fakeSession = Session.create("sess-plugin-1");
      const fakeAgent = {
        status: "running",
        session: fakeSession,
        ctx: {
          on(event: string, fn: (payload: { frame: unknown }) => void) {
            if (event === "agent/assistant-stream")
              agentStreamListeners.push(fn);
            return () => {};
          },
          systemPrompt: {
            section() {
              return () => {};
            },
            context(def: { name: string; text: () => string }) {
              contextSections.set(def.name, def.text);
              return () => {};
            },
          },
          tools: {
            register() {
              return () => {};
            },
          },
        },
        model: {
          select() {},
        },
        inbox: {
          nextTurn,
          nextStep,
          remove(id: string) {
            for (const list of [nextTurn, nextStep]) {
              const idx = list.findIndex((item) => item.id === id);
              if (idx >= 0) list.splice(idx, 1);
            }
          },
          prepend(kind: string, item: (typeof nextTurn)[number]) {
            if (kind === "next-turn") nextTurn.unshift(item);
          },
        },
        cancel(reason: unknown) {
          cancelCalls.push(reason);
        },
        followup(item: (typeof nextTurn)[number]) {
          nextTurn.push(item);
        },
        steer(item: (typeof nextStep)[number]) {
          nextStep.push(item);
        },
        inject() {},
      };

      const fakeCtx = {
        credentials: {
          resolve: async () => null,
          describe: async () => ({ configured: false }),
          set: async () => {},
          unset: async () => {},
          readRecord: async () => null,
          describeRecord: async () => null,
          listRecords: async () => [],
          modifyRecord: async () => {},
          deleteRecord: async () => {},
        },
        plugin(
          _mod: unknown,
          opts: { providers: Record<string, Record<string, unknown>> },
        ) {
          capturedProviders = opts.providers;
          return Object.assign(Promise.resolve(), {
            update: async (next: {
              providers: Record<string, Record<string, unknown>>;
            }) => {
              capturedProviders = next.providers;
            },
          });
        },
        llm: {
          registerAdapter() {},
        },
        on(
          event: string,
          fn: (session: { id: string }, ev: Record<string, unknown>) => void,
        ) {
          if (event === "session/event") sessionListeners.push(fn);
          return () => {};
        },
        effect(fn: () => unknown) {
          fn();
        },
        sessionPersistence: {
          stat: async () => null,
        },
        sessions: {
          get: () => fakeSession,
          flush: async () => {},
        },
        agents: {
          create: async (opts: {
            setup?: (agentCtx: unknown, agent: unknown) => void;
          }) => {
            opts.setup?.(fakeAgent.ctx, fakeAgent);
            return {
              agent: fakeAgent,
              dispose: async () => {},
            };
          },
        },
        sessionController: {
          prompt: async (req: {
            requestId: string;
            mode: string;
            content: unknown;
          }) => {
            const msg = {
              id: `inbox-${req.requestId}`,
              source: { kind: "user", rpcId: req.requestId },
              content: req.content,
            };
            if (req.mode === "steer") nextStep.push(msg);
            else nextTurn.push(msg);
          },
        },
        connection: {
          fetch: {
            register(routeDef: {
              path: string;
              fetch: (req: Request) => Promise<Response>;
            }) {
              fetchRoutes.set(routeDef.path, routeDef.fetch);
              return () => {};
            },
          },
          authenticatedUrl: (origin: string) => `${origin}?token=test`,
        },
        webServer: {
          getOrigin: () => "http://127.0.0.1:18888",
        },
      };

      await plugin.apply(fakeCtx, {
        home,
        ownerUserId: "u-plugin",
        providers: {
          default: {
            api: "openai-completions",
            baseURL: "https://example.invalid/v1",
            models: [{ id: "m1" }],
          },
        },
      });

      // 1. 默认空闲看门狗与请求超时生效（不再是 0）
      expect(capturedProviders.default?.timeoutMs).toBeGreaterThan(0);
      expect(capturedProviders.default?.streamIdleTimeoutMs).toBeGreaterThan(0);

      // 2. bind 会话
      const bindHandler = fetchRoutes.get("/api/chisabot/bind");
      expect(bindHandler).toBeDefined();
      const bindRes = await bindHandler?.(
        new Request("http://local/api/chisabot/bind", {
          method: "POST",
          body: JSON.stringify({
            sessionId: "sess-plugin-1",
            runId: "run-p1",
            threadId: "thread-p1",
            botId: "bot-p1",
            actorId: "u-plugin",
            revision: 1,
            prompt: "base prompt",
            model: { primary: { provider: "default", model: "m1" } },
            tools: [],
          }),
        }),
      );
      const bindBody = await bindRes?.text();
      expect({ status: bindRes?.status, body: bindBody }).toMatchObject({
        status: 200,
      });

      // 3. 模拟 turn/start + reasoning-delta + text-delta，然后触发 steer cut
      for (const listener of sessionListeners) {
        listener(fakeSession, { type: "turn/start", data: { turn: 1 } });
      }
      for (const listener of agentStreamListeners) {
        listener({
          frame: { type: "start", attemptId: "att-1", turn: 1, step: 1 },
        });
        listener({
          frame: {
            type: "chunk",
            attemptId: "att-1",
            chunk: { type: "block-start", index: 0, blockType: "reasoning" },
          },
        });
        listener({
          frame: {
            type: "chunk",
            attemptId: "att-1",
            chunk: {
              type: "reasoning-delta",
              index: 0,
              text: "SECRET_RAW_COT",
            },
          },
        });
        listener({
          frame: {
            type: "chunk",
            attemptId: "att-1",
            chunk: { type: "block-start", index: 1, blockType: "text" },
          },
        });
        listener({
          frame: {
            type: "chunk",
            attemptId: "att-1",
            chunk: {
              type: "text-delta",
              index: 1,
              text: "已查到前半部分结论。",
            },
          },
        });
      }

      const steerContext = buildMidTurnSteerContext([
        { id: "s1", role: "user", content: "改成简洁列表" },
      ]);
      const steerHandler = fetchRoutes.get("/api/chisabot/steer");
      const steerRes = await steerHandler?.(
        new Request("http://local/api/chisabot/steer", {
          method: "POST",
          body: JSON.stringify({
            sessionId: "sess-plugin-1",
            runId: "run-p1",
            requestId: "req-steer-1",
            content: [{ type: "text", text: "改成简洁列表" }],
            instructions: [steerContext],
          }),
        }),
      );
      const steerJson = (await steerRes?.json()) as { action?: string };
      expect(steerJson.action).toBe("cut");
      expect(cancelCalls).toHaveLength(1);

      // 系统上下文包含四分支契约 + 可见正文摘要，绝不包含原始 CoT，且 user 原文未被改写
      const midTurnSection =
        contextSections.get("chisabot:mid-turn-steer")?.() ?? "";
      expect(midTurnSection).toContain(MID_TURN_STEER_TAG);
      expect(midTurnSection).toContain("已查到前半部分结论。");
      expect(midTurnSection).not.toContain("SECRET_RAW_COT");
      expect(nextTurn[0]?.content).toEqual([
        { type: "text", text: "改成简洁列表" },
      ]);

      // health 暴露 steerCutPending 和 pendingInbox，消除 STEER_CUT 短暂 idle 误判
      const healthHandler = fetchRoutes.get("/api/chisabot/health");
      const healthJson = (await (
        await healthHandler?.(new Request("http://local/api/chisabot/health"))
      )?.json()) as {
        sessions: Array<{
          sessionId: string;
          pendingInbox?: number;
          steerCutPending?: boolean;
        }>;
      };
      const sessHealth = healthJson.sessions.find(
        (s) => s.sessionId === "sess-plugin-1",
      );
      expect(sessHealth?.steerCutPending).toBe(true);
      expect(sessHealth?.pendingInbox).toBeGreaterThan(0);

      // 4. 模拟新 turn 开始后在普通 turn/end 时存在未消费的 leftover nextStep -> 自动转交 nextTurn
      nextTurn.length = 0;
      for (const listener of sessionListeners) {
        listener(fakeSession, { type: "turn/start", data: { turn: 2 } });
      }
      nextStep.push({
        id: "leftover-1",
        source: { kind: "user", rpcId: "req-tail" },
        content: [{ type: "text", text: "顺便补充一句" }],
      });
      for (const listener of sessionListeners) {
        listener(fakeSession, {
          type: "turn/end",
          data: { turn: 2, reason: { kind: "completed" } },
        });
      }
      expect(nextStep).toHaveLength(0);
      expect(nextTurn.map((item) => item.id)).toContain("leftover-1");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
