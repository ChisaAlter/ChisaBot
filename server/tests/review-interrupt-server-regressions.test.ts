import { describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import type { TriageExecutionPhase } from "../../shared/interaction-protocol";
import { createConversationCommands } from "../src/conversations/commands";
import {
  type ActiveTurnTriageContext,
  type DemoteActiveTurnInput,
  type DemoteActiveTurnResult,
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
  type MidTurnControlParticipant,
} from "../src/conversations/mid-turn-control";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  ConversationStore,
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { ThreadRouteWorkers } from "../src/local-conversations/route-context";

const OWNER_ID = "user-review-server";
const BOT_ID = "bot-review-server";
const LONG_NEUTRAL_TEXT =
  "我想了解一下这个系统在长期运行之后可能出现哪些性能瓶颈，以及通常应该从哪些角度去排查和优化，能不能给我一个比较完整的思路和参考建议，另外也想知道在资源有限的情况下应该优先关注哪些指标和监控手段，以及有没有一些常见的误区和需要注意的边界情况，方便的话请尽量详细地说明一下。";

type Handle = {
  agent: AbstractAgent;
  started: Promise<void>;
  finish: () => void;
  runCount: () => number;
  inputs: Message[][];
};

function makeAgent(options?: {
  phase?: TriageExecutionPhase;
  autoFinishOnAbort?: boolean;
  autoFinishOnDemote?: boolean;
  demoteRejected?: boolean;
}): Handle {
  const phase: TriageExecutionPhase = options?.phase ?? "model_streaming";
  let runs = 0;
  let resolveStarted = () => {};
  let finishFn: (() => void) | null = null;
  let activeRunId = "";
  const inputs: Message[][] = [];
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  class ReviewServerAgent
    extends AbstractAgent
    implements MidTurnControlParticipant
  {
    constructor() {
      super({ agentId: BOT_ID });
    }
    readonly [MID_TURN_CONTROL_PROTOCOL] = (): MidTurnControlCapability => ({
      kernel: "classic",
      inspectExecutionPhase: () => phase,
      inspectActiveContext: (): Partial<ActiveTurnTriageContext> => ({
        runId: activeRunId,
        phase,
        kernel: "classic",
        partialOutputExcerpt: "部分输出",
        elapsedMs: 100,
        msSinceLastEvent: 10,
        msSinceAttemptStart: 100,
        hasEmittedFirstChunkInAttempt: true,
        workspaceLockKey: null,
      }),
      demoteActiveTurn: async (
        _input: DemoteActiveTurnInput,
      ): Promise<DemoteActiveTurnResult> => {
        if (options?.autoFinishOnDemote) queueMicrotask(() => finishFn?.());
        return options?.demoteRejected
          ? { accepted: false, reason: "no_active_run" }
          : {
              accepted: true,
              mode: "snapshot_handoff",
              deferredToSafeBoundary: false,
              visiblePartialText: "部分输出",
            };
      },
    });
    override abortRun() {
      if (options?.autoFinishOnAbort !== false) finishFn?.();
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      activeRunId = input.runId;
      runs += 1;
      inputs.push(structuredClone(input.messages) as Message[]);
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
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: msgId,
          delta: "处理中…",
        } as BaseEvent);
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
        return () => {
          closed = true;
        };
      });
    }
    override clone(): AbstractAgent {
      return new ReviewServerAgent();
    }
  }
  return {
    agent: new ReviewServerAgent(),
    started,
    finish: () => finishFn?.(),
    runCount: () => runs,
    inputs,
  };
}

async function setup(options?: {
  dispatcher?: (input: unknown) => Promise<void>;
  workers?: boolean;
}) {
  const handle = await createPgliteDatabase("pglite://memory");
  const backend = await createLocalConversations(handle.db, {
    releaseLocksOnStart: false,
  });
  const dispatched: Array<{ commandId: string; runId: string }> = [];
  backend.setServerTurnDispatcher(async (input) => {
    dispatched.push({
      commandId: (input as { commandId: string }).commandId,
      runId: (input as { runId: string }).runId,
    });
    if (options?.dispatcher) await options.dispatcher(input);
  });
  const startedWorkers: Array<{ id: string; title: string }> = [];
  if (options?.workers) {
    let n = 0;
    const fakeWorkers = {
      async list() {
        return [];
      },
      async start(input: { title: string }) {
        n += 1;
        startedWorkers.push({ id: `wk-${n}`, title: input.title });
        return { id: `wk-${n}`, title: input.title, status: "queued" };
      },
      async createStagingDemotedWorker(input: { title: string }) {
        n += 1;
        return {
          id: `wk-staged-${n}`,
          ownerUserId: OWNER_ID,
          parentThreadId: "",
          agentId: BOT_ID,
          threadId: `worker-th-${n}`,
          title: input.title,
          status: "staging",
          originKind: "demoted_turn",
          demotionMode: "snapshot_handoff",
        };
      },
      async updateStagingDemotedWorker(workerId: string) {
        return { id: workerId };
      },
      async activateStagingWorkerInTx(_tx: unknown, workerId: string) {
        return { id: workerId };
      },
      async discardStagingWorker() {
        return true;
      },
      pump() {},
      async steer() {},
      async cancel() {
        return { cancelled: true, status: "cancelled", irreversible: false };
      },
    };
    backend.setWorkers(fakeWorkers as unknown as ThreadRouteWorkers);
  }
  return { handle, backend, dispatched, startedWorkers };
}

async function req(
  backend: LocalConversationBackend,
  threadId: string,
  method: string,
  body?: unknown,
  query = "",
) {
  const res = await backend.handle(
    new Request(
      `http://localhost/api/conversations/threads/${threadId}/inbox${query}`,
      {
        method,
        ...(body !== undefined
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      },
    ),
    OWNER_ID,
  );
  if (!res) throw new Error("not handled");
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

async function getInbox(
  backend: LocalConversationBackend,
  threadId: string,
): Promise<Record<string, unknown>> {
  const res = await backend.handle(
    new Request(
      `http://localhost/api/conversations/threads/${threadId}/inbox`,
      { method: "GET" },
    ),
    OWNER_ID,
  );
  if (!res) throw new Error("not handled");
  return (await res.json()) as Record<string, unknown>;
}

async function startRun(
  backend: LocalConversationBackend,
  threadId: string,
  runId: string,
  agent: AbstractAgent,
  extra?: {
    messages?: Message[];
    forwardedProps?: Record<string, unknown>;
  },
) {
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const sub = backend.runner
    .run({
      threadId,
      agent,
      input: {
        threadId,
        runId,
        messages: extra?.messages ?? [
          { id: `u-${runId}`, role: "user", content: "初始任务" },
        ],
        state: {},
        tools: [],
        context: [],
        forwardedProps: extra?.forwardedProps ?? {},
      },
    })
    .subscribe({
      error: () => resolveDone(),
      complete: () => resolveDone(),
    });
  return { sub, done };
}

async function transcriptIds(
  handle: Awaited<ReturnType<typeof createPgliteDatabase>>,
  threadId: string,
): Promise<string[]> {
  const [row] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
    "SELECT messages FROM chisabot_local_threads WHERE id=$1",
    [threadId],
  );
  return (row?.messages ?? []).map((message) => message.id);
}

describe("review wave 1 server regressions", () => {
  test("failed dispatch retry re-accepts edited command and live connect succeeds", async () => {
    let calls = 0;
    let ctrl: Handle | undefined;
    let runDone: Promise<void> | undefined;
    const { handle, backend } = await setup({
      dispatcher: async (raw) => {
        calls += 1;
        if (calls === 1) throw new Error("dispatch failed");
        const input = raw as {
          threadId: string;
          runId: string;
          message: Message;
        };
        ctrl = makeAgent({ phase: "model_streaming" });
        let resolveDone = () => {};
        runDone = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        backend.runner
          .run({
            threadId: input.threadId,
            agent: ctrl.agent,
            input: {
              threadId: input.threadId,
              runId: input.runId,
              messages: [input.message],
              state: {},
              tools: [],
              context: [],
              forwardedProps: {},
            },
          })
          .subscribe({
            error: () => resolveDone(),
            complete: () => resolveDone(),
          });
      },
    });
    try {
      const threadId = `th-retry-edit-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q1", role: "user", content: "原始内容" },
        deliveryMode: "queue",
      });
      const first = await req(backend, threadId, "PATCH", {
        id: "q1",
        action: "promote_now",
      });
      expect(first.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      expect((await backend.inbox.get(threadId, "q1"))?.status).toBe("queued");
      const edit = await req(backend, threadId, "PATCH", {
        id: "q1",
        action: "edit",
        text: "修改后的内容",
      });
      expect(edit.status).toBe(200);
      const second = await req(backend, threadId, "PATCH", {
        id: "q1",
        action: "promote_now",
      });
      expect(second.status).toBe(200);
      const cmd = await createConversationCommands(handle.db).get(
        OWNER_ID,
        threadId,
        "q1",
      );
      expect(cmd?.status).toBe("accepted");
      expect(cmd?.run_id).toBe(second.json.nextRunId as string);
      await ctrl?.started;
      const events: Array<Record<string, unknown>> = [];
      const sub = backend.runner
        .connect({
          threadId,
          agentId: BOT_ID,
          commandId: "q1",
          runId: second.json.nextRunId as string,
        })
        .subscribe({
          next: (event) => events.push(event as unknown as Record<string, unknown>),
          error: () => {},
        });
      await new Promise((r) => setTimeout(r, 500));
      expect(events.some((e) => e.code === "ADMISSION_FAILED")).toBe(false);
      ctrl?.finish();
      await runDone;
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("resume_queue admission failure rolls back paused and dispatch state", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-resume-fail-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h1", role: "user", content: "保持 1" },
        deliveryMode: "queue",
      });
      await createConversationCommands(handle.db).accept(
        OWNER_ID,
        BOT_ID,
        {
          threadId,
          runId: "old-run",
          messages: [{ id: "h1", role: "user", content: "不同内容" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        { runId: "old-run" },
      );
      const res = await req(backend, threadId, "PATCH", {
        id: "h1",
        action: "resume_queue",
      });
      expect(res.status).toBe(409);
      expect(await backend.inbox.isPaused(threadId)).toBe(true);
      expect((await backend.inbox.get(threadId, "h1"))?.status).toBe("held");
      expect(dispatched).toEqual([]);
    } finally {
      await handle.close();
    }
  }, 30000);

  test("unpause clears the thread pause bit without resuming or dispatching held items", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-unpause-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h-unpause", role: "user", content: "保持项" },
        deliveryMode: "steer",
      });
      await backend.inbox.holdItem(threadId, "h-unpause", OWNER_ID, "user_stop");
      const res = await req(backend, threadId, "PATCH", { action: "unpause" });
      expect(res.status).toBe(200);
      expect(await backend.inbox.isPaused(threadId)).toBe(false);
      expect((await backend.inbox.get(threadId, "h-unpause"))?.status).toBe(
        "held",
      );
      expect(dispatched).toEqual([]);
    } finally {
      await handle.close();
    }
  }, 30000);

  test("releaseInterrupted restores never-started steer claim and keeps delivered rows answered", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-restart-claim-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "m1", role: "user", content: "待发补充" },
        deliveryMode: "steer",
      });
      await backend.inbox.claimItemById(
        threadId,
        "m1",
        OWNER_ID,
        "run-never-started",
      );
      await createConversationCommands(handle.db).accept(
        OWNER_ID,
        BOT_ID,
        {
          threadId,
          runId: "run-never-started",
          messages: [{ id: "m1", role: "user", content: "待发补充" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        { runId: "run-never-started" },
      );
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "m2", role: "user", content: "已落库补充" },
        deliveryMode: "steer",
      });
      await new ConversationStore(handle.db).appendUserMessageInTx(
        handle.db.$client,
        threadId,
        { id: "m2", role: "user", content: "已落库补充" },
      );
      await backend.inbox.claimItemById(
        threadId,
        "m2",
        OWNER_ID,
        "run-persisted",
      );
      await backend.inbox.releaseInterrupted([]);
      const m1 = await backend.inbox.get(threadId, "m1");
      const m2 = await backend.inbox.get(threadId, "m2");
      expect(m1?.status).toBe("paused");
      expect(m1?.holdReason).toBe("server_restart");
      expect(m2?.status).toBe("answered");
      expect(await backend.inbox.isPaused(threadId)).toBe(true);
      const cmd = await createConversationCommands(handle.db).get(
        OWNER_ID,
        threadId,
        "m1",
      );
      expect(cmd?.status).toBe("failed");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("demote rejected fallback cancels accepted command", async () => {
    const { handle, backend } = await setup({ workers: true });
    try {
      const threadId = `th-demote-reject-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        demoteRejected: true,
        autoFinishOnAbort: false,
      });
      const runA = await startRun(backend, threadId, "run-demote-a", ctrl.agent);
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "B",
        text: "先把这个放后台，帮我算一下数据",
        mode: "smart",
        forceStrategy: "demote_current_to_background",
      });
      expect(res.status).toBe(200);
      const pending = await createConversationCommands(handle.db).pending();
      expect(pending.some((c) => c.command_id === "B")).toBe(false);
      const cmd = await createConversationCommands(handle.db).get(
        OWNER_ID,
        threadId,
        "B",
      );
      expect(cmd?.status).toBe("failed");
      ctrl.finish();
      await new Promise((r) => setTimeout(r, 100));
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("paused thread smart send while idle returns queued:false without starting a run or clearing pause", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-paused-post-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const res = await req(backend, threadId, "POST", {
        id: "p1",
        text: "暂停时的新消息",
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect(res.json.queued).toBe(false);
      expect(await backend.inbox.get(threadId, "p1")).toBeNull();
      expect(await backend.inbox.isPaused(threadId)).toBe(true);
      expect(dispatched).toEqual([]);
      expect(await transcriptIds(handle, threadId)).not.toContain("p1");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("paused thread queue-mode send stays held without starting a run or clearing pause", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-paused-queue-post-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const res = await req(backend, threadId, "POST", {
        id: "p1q",
        text: "暂停时排队的新消息",
        mode: "queue",
      });
      expect(res.status).toBe(200);
      expect(res.json.queued).toBe(true);
      expect(res.json.held).toBe(true);
      expect(res.json.status).toBe("held");
      expect(res.json.inboxItemId).toBe("p1q");
      const item = await backend.inbox.get(threadId, "p1q");
      expect(item?.status).toBe("held");
      expect(item?.holdReason).toBe("user_stop");
      expect(await backend.inbox.isPaused(threadId)).toBe(true);
      expect(dispatched).toEqual([]);
      expect(await transcriptIds(handle, threadId)).not.toContain("p1q");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("paused thread fresh user send unpauses and runs instead of holding", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-paused-run-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      await createConversationCommands(handle.db).accept(
        OWNER_ID,
        BOT_ID,
        {
          threadId,
          runId: "run-paused-send",
          messages: [{ id: "p2", role: "user", content: "暂停时普通发送" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        { runId: "run-paused-send" },
      );
      const ctrl = makeAgent({ phase: "model_streaming" });
      let error: unknown;
      const done = new Promise<void>((resolve) => {
        backend.runner
          .run({
            threadId,
            agent: ctrl.agent,
            input: {
              threadId,
              runId: "run-paused-send",
              messages: [
                { id: "p2", role: "user", content: "暂停时普通发送" },
              ],
              state: {},
              tools: [],
              context: [],
              forwardedProps: {},
            },
          })
          .subscribe({
            error: (err) => {
              error = err;
              resolve();
            },
            complete: () => resolve(),
          });
      });
      await ctrl.started;
      ctrl.finish();
      await done;
      expect(error).toBeUndefined();
      expect(await backend.inbox.isPaused(threadId)).toBe(false);
      expect(ctrl.runCount()).toBe(1);
      expect(await backend.inbox.get(threadId, "p2")).toBeNull();
      expect(await transcriptIds(handle, threadId)).toContain("p2");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("smart steer race after run ends dispatches queued item", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-steer-race-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({ phase: "model_streaming" });
      const runA = await startRun(backend, threadId, "run-race-a", ctrl.agent);
      await ctrl.started;
      backend.setTriageClassifier(async () => {
        ctrl.finish();
        await runA.done;
        await new Promise((r) => setTimeout(r, 20));
        return {
          status: "revision",
          confidence: 0.9,
          action: "interrupt_steer",
          subIntent: "revision",
          rationaleZh: "按新要求继续",
        };
      });
      const res = await req(backend, threadId, "POST", {
        id: "m-race",
        text: LONG_NEUTRAL_TEXT,
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect(res.json.dispatched).toBe(true);
      expect(dispatched.some((d) => d.commandId === "m-race")).toBe(true);
      expect((await backend.inbox.get(threadId, "m-race"))?.status).toBe("read");
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("smart steer race while paused parks item as held", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-steer-race-paused-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({ phase: "model_streaming" });
      const runA = await startRun(backend, threadId, "run-race-b", ctrl.agent);
      await ctrl.started;
      backend.setTriageClassifier(async () => {
        ctrl.finish();
        await runA.done;
        await backend.inbox.pause(threadId, undefined, "user_stop");
        return {
          status: "revision",
          confidence: 0.9,
          action: "interrupt_steer",
          subIntent: "revision",
          rationaleZh: "按新要求继续",
        };
      });
      const res = await req(backend, threadId, "POST", {
        id: "m-race-paused",
        text: LONG_NEUTRAL_TEXT,
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect(res.json.status).toBe("held");
      const item = await backend.inbox.get(threadId, "m-race-paused");
      expect(item?.status).toBe("held");
      expect(item?.holdReason).toBe("user_stop");
      expect(dispatched).toEqual([]);
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("clear_held removes persisted queue-mode user message", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-clear-queue-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q1", role: "user", content: "队列三：牛奶" },
        deliveryMode: "queue",
      });
      await new ConversationStore(handle.db).appendUserMessageInTx(
        handle.db.$client,
        threadId,
        { id: "q1", role: "user", content: "队列三：牛奶" },
      );
      expect(await transcriptIds(handle, threadId)).toContain("q1");
      const cleared = await req(backend, threadId, "PATCH", {
        action: "clear_held",
      });
      expect(cleared.status).toBe(200);
      expect(await transcriptIds(handle, threadId)).not.toContain("q1");
      expect((await backend.inbox.get(threadId, "q1"))?.status).toBe(
        "withdrawn",
      );
    } finally {
      await handle.close();
    }
  }, 30000);

  test("withdrawn queue message is excluded from later run context", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-withdrawn-context-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q-old", role: "user", content: "已撤回的牛奶" },
        deliveryMode: "queue",
      });
      await new ConversationStore(handle.db).appendUserMessageInTx(
        handle.db.$client,
        threadId,
        { id: "q-old", role: "user", content: "已撤回的牛奶" },
      );
      await backend.inbox.withdrawPending(threadId, "q-old", OWNER_ID);
      const ctrl = makeAgent({ phase: "model_streaming" });
      const run = await startRun(backend, threadId, "run-after-withdraw", ctrl.agent, {
        messages: [
          { id: "q-old", role: "user", content: "已撤回的牛奶" },
          { id: "u-new", role: "user", content: "新问题" },
        ],
      });
      await ctrl.started;
      expect(
        ctrl.inputs[0]?.some((message) => message.id === "q-old"),
      ).toBe(false);
      expect(ctrl.inputs[0]?.some((message) => message.id === "u-new")).toBe(
        true,
      );
      ctrl.finish();
      await run.done;
      run.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("safe_boundary_steer emits no interrupted handoff and GET /inbox exposes safeBoundaryRequired", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-safe-boundary-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "write_tool",
        autoFinishOnAbort: false,
      });
      const runA = await startRun(backend, threadId, "run-safe-a", ctrl.agent);
      await ctrl.started;
      const handoffs: Array<Record<string, unknown>> = [];
      const stopObserve = backend.control.observe(threadId, (event) => {
        if (
          event.type === EventType.CUSTOM &&
          (event as { name?: string }).name === "chisabot.turn.handoff"
        ) {
          handoffs.push(
            (event as { value?: Record<string, unknown> }).value ?? {},
          );
        }
      });
      const res = await req(backend, threadId, "POST", {
        id: "m-safe",
        text: "改用中文写",
        mode: "smart",
        forceStrategy: "interrupt_steer",
      });
      expect(res.status).toBe(200);
      expect(res.json.committedAction).toBe("safe_boundary_steer");
      expect(handoffs).toEqual([]);
      const inbox = await getInbox(backend, threadId);
      const items = inbox.items as Array<Record<string, unknown>>;
      const item = items.find((entry) => entry.id === "m-safe");
      expect(item?.safeBoundaryRequired).toBe(true);
      expect(item?.overrideEligible).toBe(false);
      stopObserve();
      ctrl.finish();
      await new Promise((r) => setTimeout(r, 100));
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("GET /inbox returns override contract and workerTitle for delegated item", async () => {
    const { handle, backend } = await setup({ workers: true });
    try {
      const threadId = `th-inbox-contract-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnAbort: false,
      });
      const runA = await startRun(backend, threadId, "run-contract-a", ctrl.agent);
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "m-delegated",
        text: "后台帮我查一下天气",
        mode: "smart",
        forceStrategy: "delegate_new_to_background",
      });
      expect(res.status).toBe(200);
      expect(res.json.status).toBe("delegated");
      const inbox = await getInbox(backend, threadId);
      const items = inbox.items as Array<Record<string, unknown>>;
      const item = items.find((entry) => entry.id === "m-delegated");
      expect(item?.overrideEligible).toBe(true);
      expect(item?.overrideAction).toBe("switch_to_revision");
      expect(typeof item?.overrideExpiresAt).toBe("number");
      expect(typeof item?.workerTitle).toBe("string");
      expect(item?.safeBoundaryRequired).toBe(false);
      const triage = item?.triage as Record<string, unknown> | undefined;
      expect(triage?.overrideEligible).toBe(true);
      expect(triage?.workerTitle).toBe(item?.workerTitle);
      ctrl.finish();
      await new Promise((r) => setTimeout(r, 100));
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("SSE handoff event carries restore fields for demote and steer cut", async () => {
    const { handle, backend } = await setup({ workers: true });
    try {
      const threadId = `th-handoff-fields-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnAbort: false,
        autoFinishOnDemote: true,
      });
      const runA = await startRun(backend, threadId, "run-handoff-a", ctrl.agent);
      await ctrl.started;
      const handoffs: Array<Record<string, unknown>> = [];
      const stopObserve = backend.control.observe(threadId, (event) => {
        if (
          event.type === EventType.CUSTOM &&
          (event as { name?: string }).name === "chisabot.turn.handoff"
        ) {
          handoffs.push(
            (event as { value?: Record<string, unknown> }).value ?? {},
          );
        }
      });
      const demote = await req(backend, threadId, "POST", {
        id: "m-demote",
        text: "先把这个放后台",
        mode: "smart",
        forceStrategy: "demote_current_to_background",
      });
      expect(demote.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      const demoteHandoff = handoffs.find(
        (entry) => entry.messageId === "m-demote",
      );
      expect(demoteHandoff?.workerId).toBeTruthy();
      expect(demoteHandoff?.canRestoreToBackground).toBe(false);
      expect(typeof demoteHandoff?.overrideExpiresAt).toBe("number");
      expect(demoteHandoff?.overrideAction).toBe("stop_demoted_worker");
      stopObserve();
      ctrl.finish();
      await new Promise((r) => setTimeout(r, 100));
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("steer cut handoff carries restore eligibility and expiry", async () => {
    const { handle, backend } = await setup({ workers: true });
    try {
      const threadId = `th-handoff-cut-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnAbort: false,
      });
      const runA = await startRun(backend, threadId, "run-handoff-cut", ctrl.agent);
      await ctrl.started;
      backend.setTriageClassifier(async () => ({
        status: "revision",
        confidence: 0.5,
        action: "interrupt_steer",
        subIntent: "revision",
        rationaleZh: "低置信度切入",
      }));
      const handoffs: Array<Record<string, unknown>> = [];
      const stopObserve = backend.control.observe(threadId, (event) => {
        if (
          event.type === EventType.CUSTOM &&
          (event as { name?: string }).name === "chisabot.turn.handoff"
        ) {
          handoffs.push(
            (event as { value?: Record<string, unknown> }).value ?? {},
          );
        }
      });
      const res = await req(backend, threadId, "POST", {
        id: "m-cut",
        text: LONG_NEUTRAL_TEXT,
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect(res.json.committedAction).toBe("steer_cut");
      const handoff = handoffs.find((entry) => entry.messageId === "m-cut");
      expect(handoff?.kind).toBe("interrupted");
      expect(handoff?.canRestoreToBackground).toBe(true);
      expect(typeof handoff?.overrideExpiresAt).toBe("number");
      expect(handoff?.overrideAction).toBe("restore_interrupted_to_background");
      stopObserve();
      ctrl.finish();
      await new Promise((r) => setTimeout(r, 100));
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("status_check on paused steer item removes persisted user message", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-status-check-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrlA = makeAgent({
        phase: "model_streaming",
        autoFinishOnAbort: false,
      });
      const runA = await startRun(backend, threadId, "run-status-a", ctrlA.agent);
      await ctrlA.started;
      const post = await req(backend, threadId, "POST", {
        id: "m-status",
        text: "补充一下：用中文",
        mode: "smart",
        forceStrategy: "interrupt_steer",
      });
      expect(post.status).toBe(200);
      await backend.inbox.pause(threadId, undefined, "user_stop");
      expect((await backend.inbox.get(threadId, "m-status"))?.status).toBe(
        "paused",
      );
      expect(await transcriptIds(handle, threadId)).toContain("m-status");
      const edit = await req(backend, threadId, "PATCH", {
        id: "m-status",
        action: "edit",
        text: "卡住了吗？",
      });
      expect(edit.status).toBe(200);
      backend.setTriageClassifier(async () => ({
        status: "supplement",
        confidence: 0.95,
        action: "status_check",
        subIntent: "status_ping",
        rationaleZh: "状态快答",
      }));
      const promote = await req(backend, threadId, "PATCH", {
        id: "m-status",
        action: "promote_now",
      });
      expect(promote.status).toBe(200);
      expect(promote.json.committedAction).toBe("status_replied");
      expect((await backend.inbox.get(threadId, "m-status"))?.status).toBe(
        "answered",
      );
      expect(await transcriptIds(handle, threadId)).not.toContain("m-status");
      ctrlA.finish();
      await runA.done;
      runA.sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("restoreClaimed preserves original hold_reason", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-restore-hold-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q-hold", role: "user", content: "保持项" },
        deliveryMode: "queue",
      });
      expect((await backend.inbox.get(threadId, "q-hold"))?.holdReason).toBe(
        "user_stop",
      );
      await backend.inbox.claimItemById(
        threadId,
        "q-hold",
        OWNER_ID,
        "run-fail",
      );
      const restored = await backend.inbox.restoreClaimed(
        threadId,
        "q-hold",
        "run-fail",
        "held",
      );
      expect(restored?.status).toBe("held");
      expect(restored?.holdReason).toBe("user_stop");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("commands.pending excludes delegated inbox rows", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-pending-delegated-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "d1", role: "user", content: "后台任务" },
        deliveryMode: "steer",
        initialStatus: "delegated",
      });
      await createConversationCommands(handle.db).accept(
        OWNER_ID,
        BOT_ID,
        {
          threadId,
          runId: "run-d1",
          messages: [{ id: "d1", role: "user", content: "后台任务" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
        { runId: "run-d1" },
      );
      const pending = await createConversationCommands(handle.db).pending();
      expect(pending.some((c) => c.command_id === "d1")).toBe(false);
    } finally {
      await handle.close();
    }
  }, 30000);
});
