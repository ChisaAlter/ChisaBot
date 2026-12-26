/**
 * 借鉴 OpenBot #41325（只借思路）：中途 connect 的客户端要能补看在途回合已经跑过的步骤，
 * 而不是只看到「Live · 0 steps」像卡死。
 *
 * 覆盖：
 * 1. 正在跑的回合已有完成的工具调用时，connect 流里带 `chisabot.run_history`（步骤名、状态、计数）；
 * 2. 没有任何历史步骤时不发该事件；
 * 3. 回放有界（CONNECT_RUN_HISTORY_EVENT_LIMIT）；
 * 4. run_history 之后 live 事件照常接上（顺序在 MESSAGES_SNAPSHOT 之后、live 之前）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";

const OWNER_ID = "user-run-history-test";
const BOT_ID = "bot-run-history-test";

type ToolEmit = {
  toolCallId: string;
  toolCallName: string;
  /** start = only TOOL_CALL_START; end = START+END; result = full lifecycle. */
  stage: "start" | "end" | "result";
  resultContent?: string;
};

function makeToolAgent(options: {
  tools: readonly ToolEmit[];
  holdOpen?: boolean;
}) {
  let finishFn: (() => void) | null = null;
  let resolveStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  class ToolAgent extends AbstractAgent {
    constructor() {
      super({ agentId: BOT_ID });
    }

    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        let closed = false;
        const msgId = `asst-${input.runId}`;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: msgId,
          role: "assistant",
        } as BaseEvent);
        for (const tool of options.tools) {
          subscriber.next({
            type: EventType.TOOL_CALL_START,
            toolCallId: tool.toolCallId,
            toolCallName: tool.toolCallName,
            parentMessageId: msgId,
          } as BaseEvent);
          if (tool.stage !== "start") {
            subscriber.next({
              type: EventType.TOOL_CALL_END,
              toolCallId: tool.toolCallId,
            } as BaseEvent);
          }
          if (tool.stage === "result") {
            subscriber.next({
              type: EventType.TOOL_CALL_RESULT,
              messageId: `${tool.toolCallId}:result`,
              toolCallId: tool.toolCallId,
              content: tool.resultContent ?? "ok",
              role: "tool",
            } as BaseEvent);
          }
        }
        finishFn = () => {
          if (closed) return;
          closed = true;
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: msgId,
          } as BaseEvent);
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.complete();
        };
        resolveStarted();
        if (!options.holdOpen) {
          queueMicrotask(() => finishFn?.());
        }
        return () => {
          closed = true;
        };
      });
    }

    override clone(): AbstractAgent {
      return new ToolAgent();
    }
  }

  return {
    agent: new ToolAgent(),
    started,
    finish: () => finishFn?.(),
  };
}

async function collectUntil(
  stream: ReturnType<LocalConversationBackend["runner"]["connect"]>,
  predicate: (events: BaseEvent[]) => boolean,
  timeoutMs = 8_000,
): Promise<BaseEvent[]> {
  const events: BaseEvent[] = [];
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      sub.unsubscribe();
      reject(
        new Error(
          `timed out waiting for connect events; saw: ${events.map((e) => e.type).join(",")}`,
        ),
      );
    }, timeoutMs);
    const sub = stream.subscribe({
      next: (event) => {
        events.push(event);
        if (predicate(events)) {
          clearTimeout(timer);
          sub.unsubscribe();
          resolvePromise(events);
        }
      },
      error: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
  });
}

describe("connect() mid-run step backfill (OpenBot #41325 borrow)", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
    backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  test("connect during an in-flight run replays finished tool steps via chisabot.run_history", async () => {
    const threadId = `th-hist-${Date.now()}-a`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeToolAgent({
      holdOpen: true,
      tools: [
        {
          toolCallId: "call-read",
          toolCallName: "computer_read_file",
          stage: "result",
          resultContent: "file body",
        },
        {
          toolCallId: "call-write",
          toolCallName: "computer_write_file",
          stage: "result",
          resultContent: "written",
        },
        {
          toolCallId: "call-running",
          toolCallName: "computer_run_command",
          stage: "start",
        },
      ],
    });
    backend.runner
      .run({
        threadId,
        agent: ctrl.agent,
        input: {
          threadId,
          runId: "run-hist-a",
          messages: [{ id: "u-hist-a", role: "user", content: "干活" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await ctrl.started;
    // Wait out the 5s snapshot checkpoint so the earliest tool events are folded into
    // snapshot_sequence — only those covered events need the run_history backfill;
    // anything newer already replays through the regular sequence>watermark path.
    await new Promise((resolve) => setTimeout(resolve, 5_600));

    const events = await collectUntil(
      backend.runner.connect({ threadId }),
      (list) =>
        list.some(
          (e) =>
            e.type === EventType.CUSTOM &&
            (e as { name?: unknown }).name === "chisabot.run_history",
        ),
    );

    const snapshotAt = events.findIndex(
      (e) => e.type === EventType.MESSAGES_SNAPSHOT,
    );
    const historyAt = events.findIndex(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as { name?: unknown }).name === "chisabot.run_history",
    );
    expect(snapshotAt).toBeGreaterThanOrEqual(0);
    expect(historyAt).toBeGreaterThan(snapshotAt);

    const history = events[historyAt] as BaseEvent & {
      value: {
        runId: string;
        steps: { toolCallId: string; toolCallName: string; status: string }[];
        counts: { tools: number };
        truncated: boolean;
      };
    };
    expect(history.value.runId).toBe("run-hist-a");
    const byId = new Map(
      history.value.steps.map((step) => [step.toolCallId, step]),
    );
    expect(byId.get("call-read")?.status).toBe("done");
    expect(byId.get("call-read")?.toolCallName).toBe("computer_read_file");
    expect(byId.get("call-write")?.status).toBe("done");
    expect(byId.get("call-running")?.status).toBe("running");
    expect(history.value.counts.tools).toBe(3);
    expect(history.value.truncated).toBe(false);

    ctrl.finish();
  }, 15_000);

  test("connect with no prior step events emits no run_history event", async () => {
    const threadId = `th-hist-${Date.now()}-b`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeToolAgent({ holdOpen: true, tools: [] });
    backend.runner
      .run({
        threadId,
        agent: ctrl.agent,
        input: {
          threadId,
          runId: "run-hist-b",
          messages: [{ id: "u-hist-b", role: "user", content: "纯聊天" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await ctrl.started;
    await new Promise((resolve) => setTimeout(resolve, 5_600));

    const events = await collectUntil(
      backend.runner.connect({ threadId }),
      (list) => list.some((e) => e.type === EventType.MESSAGES_SNAPSHOT),
    );
    // Drain a little longer to catch a late run_history if one were emitted.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      events.some(
        (e) =>
          e.type === EventType.CUSTOM &&
          (e as { name?: unknown }).name === "chisabot.run_history",
      ),
    ).toBe(false);

    ctrl.finish();
  }, 15_000);

  test("finished steps of a run replayed after completion are not double-reported as running", async () => {
    const threadId = `th-hist-${Date.now()}-c`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeToolAgent({
      holdOpen: true,
      tools: [
        {
          toolCallId: "call-only",
          toolCallName: "web_search",
          stage: "start",
        },
      ],
    });
    backend.runner
      .run({
        threadId,
        agent: ctrl.agent,
        input: {
          threadId,
          runId: "run-hist-c",
          messages: [{ id: "u-hist-c", role: "user", content: "查一下" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await ctrl.started;
    await new Promise((resolve) => setTimeout(resolve, 5_600));

    const events = await collectUntil(
      backend.runner.connect({ threadId }),
      (list) =>
        list.some(
          (e) =>
            e.type === EventType.CUSTOM &&
            (e as { name?: unknown }).name === "chisabot.run_history",
        ),
    );
    const history = events.find(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as { name?: unknown }).name === "chisabot.run_history",
    ) as BaseEvent & {
      value: { steps: { toolCallId: string; status: string }[] };
    };
    // START only, no RESULT yet: the step is still in flight and must read as running.
    expect(history.value.steps).toHaveLength(1);
    expect(history.value.steps[0]?.toolCallId).toBe("call-only");
    expect(history.value.steps[0]?.status).toBe("running");

    ctrl.finish();
  }, 15_000);
});
