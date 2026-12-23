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
import { recoverConversations } from "../src/conversations/recovery";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { ThreadRouteWorkers } from "../src/local-conversations/route-context";

const OWNER_ID = "user-interrupt-regression";
const BOT_ID = "bot-interrupt-regression";

type Handle = {
  agent: AbstractAgent;
  started: Promise<void>;
  finish: () => void;
  abortCount: () => number;
  runCount: () => number;
  pushCalls: Array<{ id: string; text: string }>;
};

function makeAgent(options?: {
  phase?: TriageExecutionPhase;
  pushMidTurn?: boolean;
  autoFinishOnAbort?: boolean;
  autoFinishOnDemote?: boolean;
}): Handle {
  const phase: TriageExecutionPhase = options?.phase ?? "model_streaming";
  let aborted = 0;
  let runs = 0;
  let resolveStarted = () => {};
  let finishFn: (() => void) | null = null;
  let activeRunId = "";
  const pushCalls: Array<{ id: string; text: string }> = [];
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  class RegressionAgent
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
      ...(options?.pushMidTurn
        ? {
            pushMidTurn: async (input: {
              id: string;
              message: Message;
              mode: "steer" | "queue";
            }) => {
              pushCalls.push({
                id: input.id,
                text:
                  typeof input.message.content === "string"
                    ? input.message.content
                    : "",
              });
              return { delivered: true, action: "next-step" as const };
            },
          }
        : {}),
      demoteActiveTurn: async (
        _input: DemoteActiveTurnInput,
      ): Promise<DemoteActiveTurnResult> => {
        if (options?.autoFinishOnDemote) queueMicrotask(() => finishFn?.());
        return {
          accepted: true,
          mode: "snapshot_handoff",
          deferredToSafeBoundary: false,
          visiblePartialText: "部分输出",
        };
      },
    });
    override abortRun() {
      aborted += 1;
      if (options?.autoFinishOnAbort !== false) finishFn?.();
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      activeRunId = input.runId;
      runs += 1;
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
      return new RegressionAgent();
    }
  }
  return {
    agent: new RegressionAgent(),
    started,
    finish: () => finishFn?.(),
    abortCount: () => aborted,
    runCount: () => runs,
    pushCalls,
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
  const startedWorkers: Array<{ id: string; title: string; task: string }> = [];
  if (options?.workers) {
    let n = 0;
    const fakeWorkers = {
      async list() {
        return [];
      },
      async start(input: { title: string; task: string }) {
        n += 1;
        startedWorkers.push({
          id: `wk-${n}`,
          title: input.title,
          task: input.task,
        });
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

describe("interrupt server state machine regressions (F1-F8)", () => {
  test("F1: paused items accept edit/move/promote_now and pause writes holdReason", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-f1-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "p-1", role: "user", content: "你自己搜索" },
        deliveryMode: "steer",
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "p-2", role: "user", content: "别操作我的设备了" },
        deliveryMode: "steer",
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const paused = await backend.inbox.list(threadId);
      expect(paused.map((i) => [i.id, i.status, i.holdReason])).toEqual([
        ["p-1", "paused", "user_stop"],
        ["p-2", "paused", "user_stop"],
      ]);

      const edit = await req(backend, threadId, "PATCH", {
        id: "p-1",
        action: "edit",
        text: "改一下",
      });
      expect(edit.status).toBe(200);
      expect((await backend.inbox.get(threadId, "p-1"))?.message.content).toBe(
        "改一下",
      );

      const move = await req(backend, threadId, "PATCH", {
        id: "p-1",
        action: "move",
        toIndex: 1,
      });
      expect(move.status).toBe(200);

      const promote = await req(backend, threadId, "PATCH", {
        id: "p-1",
        action: "promote_now",
      });
      expect(promote.status).toBe(200);
      expect(promote.json.dispatched).toBe(true);
      expect(dispatched.map((d) => d.commandId)).toEqual(["p-1"]);
      expect((await backend.inbox.get(threadId, "p-1"))?.status).toBe("read");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F2: queue enqueue while paused becomes held and clear_held clears it", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f2-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q-1", role: "user", content: "暂停时排队的新消息" },
        deliveryMode: "queue",
      });
      const before = await backend.inbox.get(threadId, "q-1");
      expect(before?.status).toBe("held");
      expect(before?.holdReason).toBe("user_stop");

      const cleared = await req(backend, threadId, "PATCH", {
        action: "clear_held",
      });
      expect(cleared.status).toBe(200);
      expect(cleared.json.cleared).toBe(1);
      expect((await backend.inbox.get(threadId, "q-1"))?.status).toBe(
        "withdrawn",
      );
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F3: stop does not turn a delivered steer row into a paused queue item", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f3-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        pushMidTurn: true,
        autoFinishOnAbort: false,
      });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f3",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "s-1",
        text: "补充一下：用中文",
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect((await backend.inbox.get(threadId, "s-1"))?.status).toBe("read");

      await backend.runner.stop({ threadId, runId: "run-f3" });
      ctrl.finish();
      await done;
      await new Promise((r) => setTimeout(r, 100));

      const after = await backend.inbox.get(threadId, "s-1");
      expect(after?.status).toBe("answered");
      const listed = await req(backend, threadId, "GET");
      const pending = (listed.json.items as { id: string; status: string }[])
        .filter((item) => item.id === "s-1")
        .map((item) => item.status);
      expect(pending).not.toContain("paused");
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F3: resumeHeld only returns newly resumed rows and resumeOne unpauses the thread", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f3-resume-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q-existing", role: "user", content: "已在队列" },
        deliveryMode: "queue",
      });
      await backend.inbox.setPaused(threadId, true);
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h-1", role: "user", content: "保持态" },
        deliveryMode: "queue",
      });
      const resumed = await backend.inbox.resumeHeld(threadId, OWNER_ID);
      expect(resumed.map((item) => item.id)).toEqual(["h-1"]);

      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "p-1", role: "user", content: "被暂停的补充" },
        deliveryMode: "steer",
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const ctrl = makeAgent({ phase: "model_streaming" });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f3-resume",
        ctrl.agent,
        {
          messages: [{ id: "p-1-new", role: "user", content: "继续" }],
          forwardedProps: {
            chisabotInboxResume: { sourceId: "p-1", messageId: "p-1-new" },
          },
        },
      );
      await ctrl.started;
      expect(await backend.inbox.isPaused(threadId)).toBe(false);
      const res = await req(backend, threadId, "POST", {
        id: "m2",
        text: "补充一下：用中文",
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect((await backend.inbox.get(threadId, "m2"))?.status).not.toBe(
        "paused",
      );
      await backend.runner.stop({ threadId, runId: "run-f3-resume" });
      await done;
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F4: clear_held removes persisted steer user messages", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f4-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnAbort: false,
      });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f4",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "m7",
        text: "补充一下：用中文",
        mode: "smart",
      });
      expect(res.status).toBe(200);
      await backend.runner.stop({ threadId, runId: "run-f4" });
      ctrl.finish();
      await done;
      await new Promise((r) => setTimeout(r, 100));
      const before = await backend.inbox.get(threadId, "m7");
      expect(before?.status).toBe("paused");
      expect(before?.holdReason).toBe("user_stop");
      expect(await transcriptIds(handle, threadId)).toContain("m7");

      const cleared = await req(backend, threadId, "PATCH", {
        action: "clear_held",
      });
      expect(cleared.status).toBe(200);
      expect(cleared.json.cleared).toBe(1);
      expect((await backend.inbox.get(threadId, "m7"))?.status).toBe(
        "withdrawn",
      );
      expect(await transcriptIds(handle, threadId)).not.toContain("m7");
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: promote_now on a held item while active settles it as answered (Classic)", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f5-classic-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h1", role: "user", content: "待发 1" },
        deliveryMode: "queue",
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const ctrl = makeAgent({ phase: "model_streaming" });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f5-classic",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "PATCH", {
        id: "h1",
        action: "promote_now",
      });
      expect(res.status).toBe(200);
      expect(res.json.committedAction).toBe("steer_cut");
      for (let i = 0; i < 50 && ctrl.runCount() < 2; i++)
        await new Promise((r) => setTimeout(r, 20));
      ctrl.finish();
      await done;
      expect((await backend.inbox.get(threadId, "h1"))?.status).toBe(
        "answered",
      );
      expect(await transcriptIds(handle, threadId)).toContain("h1");
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: promote_now on a held item with DSH pushMidTurn marks it read then answered", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f5-dsh-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h2", role: "user", content: "待发 2" },
        deliveryMode: "queue",
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const ctrl = makeAgent({
        phase: "model_streaming",
        pushMidTurn: true,
      });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f5-dsh",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "PATCH", {
        id: "h2",
        action: "promote_now",
      });
      expect(res.status).toBe(200);
      expect(ctrl.pushCalls.length).toBe(1);
      expect((await backend.inbox.get(threadId, "h2"))?.status).toBe("read");
      ctrl.finish();
      await done;
      expect((await backend.inbox.get(threadId, "h2"))?.status).toBe(
        "answered",
      );
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: dispatch failure rolls back the claimed row and cancels its command", async () => {
    const { handle, backend } = await setup({
      dispatcher: async () => {
        throw new Error("governedTurnRunner failed");
      },
    });
    try {
      const threadId = `th-f5-rollback-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q1", role: "user", content: "待发 q1" },
        deliveryMode: "queue",
      });
      const res = await req(backend, threadId, "PATCH", {
        id: "q1",
        action: "promote_now",
      });
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      const item = await backend.inbox.get(threadId, "q1");
      expect(item?.status).toBe("queued");
      expect(item?.runId).toBeNull();
      const pending = await createConversationCommands(handle.db).pending();
      expect(pending.some((command) => command.command_id === "q1")).toBe(
        false,
      );
      const runs = await handle.db.$client.unsafe(
        "SELECT * FROM chisabot_local_runs WHERE thread_id=$1",
        [threadId],
      );
      expect(runs.length).toBe(0);
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: recovery skips stale accepted commands whose inbox row is held", async () => {
    const { handle, backend } = await setup({
      dispatcher: async () => {
        throw new Error("dispatch failed");
      },
    });
    try {
      const threadId = `th-f5-recovery-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q14", role: "user", content: "待发 q14" },
        deliveryMode: "queue",
      });
      const res = await req(backend, threadId, "PATCH", {
        id: "q14",
        action: "promote_now",
      });
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      await backend.inbox.releaseInterrupted([]);
      expect((await backend.inbox.get(threadId, "q14"))?.status).toBe("held");

      const recovered = makeAgent({ phase: "model_streaming" });
      await recoverConversations({
        backend,
        buildAgentFor: async () => recovered.agent,
      });
      await new Promise((r) => setTimeout(r, 150));
      const runs = await handle.db.$client.unsafe(
        "SELECT run_id FROM chisabot_local_runs WHERE thread_id=$1",
        [threadId],
      );
      expect(runs.length).toBe(0);
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: demote enqueue failure and withdrawal cancel the accepted command", async () => {
    const { handle, backend } = await setup({ workers: true });
    try {
      const threadId = `th-f5-demote-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      for (let i = 0; i < 20; i++) {
        await backend.inbox.enqueue({
          threadId,
          ownerUserId: OWNER_ID,
          message: { id: `full-${i}`, role: "user", content: `占位 ${i}` },
          deliveryMode: "queue",
        });
      }
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnDemote: false,
      });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f5-demote",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "B9",
        text: "先把这个放后台，帮我算一下数据",
        mode: "smart",
        forceStrategy: "demote_current_to_background",
      });
      expect(res.status).toBe(429);
      const pending = await createConversationCommands(handle.db).pending();
      expect(pending.some((command) => command.command_id === "B9")).toBe(
        false,
      );
      ctrl.finish();
      await done;
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: withdrawing a demote target cancels its command and recovery does not replay it", async () => {
    const { handle, backend, dispatched } = await setup({ workers: true });
    try {
      const threadId = `th-f5-withdraw-demote-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({
        phase: "model_streaming",
        autoFinishOnDemote: false,
      });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f5-withdraw-a",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "B",
        text: "先把这个放后台，帮我算一下数据",
        mode: "smart",
        forceStrategy: "demote_current_to_background",
      });
      expect(res.status).toBe(200);
      const del = await req(backend, threadId, "DELETE", undefined, "?id=B");
      expect(del.json.withdrawn).toBe(true);
      ctrl.finish();
      await done;
      await new Promise((r) => setTimeout(r, 250));
      const pending = await createConversationCommands(handle.db).pending();
      expect(pending.some((command) => command.command_id === "B")).toBe(false);
      expect(dispatched.some((d) => d.commandId === "B")).toBe(false);

      const recovered = makeAgent({ phase: "model_streaming" });
      await recoverConversations({
        backend,
        buildAgentFor: async () => recovered.agent,
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(await transcriptIds(handle, threadId)).not.toContain("B");
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: status_check on a held item settles it as answered", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f5-status-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "h10", role: "user", content: "卡住了吗？" },
        deliveryMode: "queue",
      });
      await backend.inbox.pause(threadId, undefined, "user_stop");
      const ctrl = makeAgent({ phase: "model_streaming" });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f5-status",
        ctrl.agent,
      );
      await ctrl.started;
      const res = await req(backend, threadId, "PATCH", {
        id: "h10",
        action: "promote_now",
      });
      expect(res.status).toBe(200);
      expect(res.json.committedAction).toBe("status_replied");
      expect((await backend.inbox.get(threadId, "h10"))?.status).toBe(
        "answered",
      );
      ctrl.finish();
      await done;
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F5: stop without an active entry still pauses the queue", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f5-stop-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q-stop", role: "user", content: "待发" },
        deliveryMode: "queue",
      });
      await backend.runner.stop({ threadId, runId: "run-ended" });
      const item = await backend.inbox.get(threadId, "q-stop");
      expect(item?.status).toBe("held");
      expect(item?.holdReason).toBe("user_stop");
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F6: a paused thread does not auto-drain queued items when a run ends", async () => {
    const { handle, backend, dispatched } = await setup();
    try {
      const threadId = `th-f6-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      await backend.inbox.enqueue({
        threadId,
        ownerUserId: OWNER_ID,
        message: { id: "q12", role: "user", content: "暂停期间新排队" },
        deliveryMode: "queue",
      });
      await backend.inbox.setPaused(threadId, true);
      expect(
        await backend.inbox.claimNextQueued(threadId, "run-f6"),
      ).toBeNull();

      const ctrl = makeAgent({ phase: "model_streaming" });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f6",
        ctrl.agent,
      );
      await ctrl.started;
      await backend.inbox.setPaused(threadId, true);
      ctrl.finish();
      await done;
      await new Promise((r) => setTimeout(r, 250));
      expect(dispatched.map((d) => d.commandId)).not.toContain("q12");
      expect((await backend.inbox.get(threadId, "q12"))?.status).toBe("queued");
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F7: safe_boundary_steer emits no interrupted handoff and offers no restore", async () => {
    const { handle, backend, startedWorkers } = await setup({ workers: true });
    try {
      const threadId = `th-f7-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({ phase: "write_tool", autoFinishOnAbort: false });
      const events: Array<Record<string, unknown>> = [];
      const unsub = backend.control.observe(threadId, (event) => {
        events.push(event as unknown as Record<string, unknown>);
      });
      const { sub } = await startRun(backend, threadId, "run-f7", ctrl.agent);
      await ctrl.started;
      const res = await req(backend, threadId, "POST", {
        id: "m13",
        text: "补充一下：用中文",
        mode: "smart",
      });
      expect(res.status).toBe(200);
      expect(res.json.committedAction).toBe("safe_boundary_steer");
      expect(res.json.overrideEligible).toBe(false);
      const handoffs = events.filter(
        (event) => event.name === "chisabot.turn.handoff",
      );
      expect(handoffs.length).toBe(0);
      expect(ctrl.abortCount()).toBe(0);

      const restore = await req(backend, threadId, "PATCH", {
        id: "m13",
        action: "restore_interrupted_to_background",
      });
      expect(restore.status).toBe(409);
      expect(startedWorkers.length).toBe(0);
      unsub();
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);

  test("F8: withdrawing a joined message cancels its command", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = `th-f8-${Date.now()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER_ID,
        agentId: BOT_ID,
      });
      const ctrl = makeAgent({ phase: "model_streaming" });
      const { sub, done } = await startRun(
        backend,
        threadId,
        "run-f8-a",
        ctrl.agent,
      );
      await ctrl.started;
      const joined = makeAgent({ phase: "model_streaming" });
      const joinInput: RunAgentInput = {
        threadId,
        runId: "run-f8-join",
        messages: [{ id: "X15", role: "user", content: "加入的消息" }],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      };
      await createConversationCommands(handle.db).accept(
        OWNER_ID,
        BOT_ID,
        joinInput,
        { runId: "run-f8-join" },
      );
      const joinSub = backend.runner
        .run({ threadId, agent: joined.agent, input: joinInput })
        .subscribe({ error: () => {} });
      await new Promise((r) => setTimeout(r, 150));
      const before = await createConversationCommands(handle.db).get(
        OWNER_ID,
        threadId,
        "X15",
      );
      expect(before?.status).toBe("queued");
      const del = await req(backend, threadId, "DELETE", undefined, "?id=X15");
      expect(del.json.withdrawn).toBe(true);
      ctrl.finish();
      await done;
      await new Promise((r) => setTimeout(r, 200));
      const after = await createConversationCommands(handle.db).get(
        OWNER_ID,
        threadId,
        "X15",
      );
      expect(after?.status).toBe("stopped");
      expect((await backend.inbox.get(threadId, "X15"))?.status).toBe(
        "withdrawn",
      );
      joinSub.unsubscribe();
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  }, 30000);
});
