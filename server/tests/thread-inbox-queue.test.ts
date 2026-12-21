import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { ServerQueuedTurnDispatchInput } from "../src/local-conversations/route-context";

const OWNER_ID = "user-queue-test";
const BOT_ID = "bot-queue-test";

function makeDeferredAgent(): {
  agent: AbstractAgent;
  finish: () => void;
  started: Promise<void>;
} {
  let resolveFinish = () => {};
  let resolveStarted = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const waitFinish = new Promise<void>((resolve) => {
    resolveFinish = resolve;
  });

  class DeferredAgent extends AbstractAgent {
    constructor() {
      super({ agentId: BOT_ID });
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        let closed = false;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: `asst-${input.runId}`,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: `asst-${input.runId}`,
          delta: "正在处理中…",
        } as BaseEvent);
        resolveStarted();
        void waitFinish.then(() => {
          if (closed) return;
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `asst-${input.runId}`,
          } as BaseEvent);
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.complete();
        });
        return () => {
          closed = true;
        };
      });
    }
    override clone(): AbstractAgent {
      return new DeferredAgent();
    }
  }

  return {
    agent: new DeferredAgent(),
    finish: resolveFinish,
    started,
  };
}

describe("ThreadInbox Queue Mode, Transcript Purity & Held Semantics (Wave 2)", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let backend: LocalConversationBackend;
  let publishedActors: string[] = [];
  let dispatchedTurns: ServerQueuedTurnDispatchInput[] = [];

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
    backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
    backend.setPublishInboxChanged((actorId) => {
      publishedActors.push(actorId);
    });
    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  async function req(
    threadId: string,
    method: string,
    body?: unknown,
    query = "",
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await backend.handle(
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
    if (!response) throw new Error("Route not handled");
    const json = (await response.json()) as Record<string, unknown>;
    return { status: response.status, json };
  }

  test("queue mode preserves transcript purity and supports edit/move/remove via PATCH & DELETE", async () => {
    publishedActors = [];
    const threadId = `th-queue-crud-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const deferred = makeDeferredAgent();
    const runSub = backend.runner
      .run({
        threadId,
        agent: deferred.agent,
        input: {
          threadId,
          runId: "run-q-1",
          messages: [{ id: "u-seed", role: "user", content: "初始任务" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      })
      .subscribe({ error: () => {} });
    await deferred.started;

    // 1. Enqueue 3 messages in queue mode
    const r1 = await req(threadId, "POST", {
      id: "q-1",
      text: "第一条排队消息",
      mode: "queue",
    });
    const r2 = await req(threadId, "POST", {
      id: "q-2",
      text: "第二条排队消息",
      mode: "queue",
    });
    const r3 = await req(threadId, "POST", {
      id: "q-3",
      text: "第三条排队消息",
      mode: "queue",
    });
    expect(r1.status).toBe(200);
    expect(r1.json.mode).toBe("queue");
    expect(r1.json.committedAction).toBe("queued");
    expect(Number(r1.json.queueOrder)).toBeLessThan(Number(r2.json.queueOrder));
    expect(Number(r2.json.queueOrder)).toBeLessThan(Number(r3.json.queueOrder));

    // Transcript purity: queued messages MUST NOT appear in chisabot_local_threads.messages!
    const [threadRow] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    const transcriptIds = (threadRow?.messages ?? []).map((m) => m.id);
    expect(transcriptIds).not.toContain("q-1");
    expect(transcriptIds).not.toContain("q-2");
    expect(transcriptIds).not.toContain("q-3");

    // 2. Edit q-2 (still must NOT write to transcript)
    const edited = await req(threadId, "PATCH", {
      id: "q-2",
      action: "edit",
      text: "第二条（已修改）",
    });
    expect(edited.status).toBe(200);
    expect(edited.json.ok).toBe(true);
    const q2AfterEdit = await backend.inbox.get(threadId, "q-2");
    expect(q2AfterEdit?.message.content).toBe("第二条（已修改）");

    // 3. Move q-3 to index 0 -> order becomes [q-3, q-1, q-2]
    const moved = await req(threadId, "PATCH", {
      id: "q-3",
      action: "move",
      toIndex: 0,
    });
    expect(moved.status).toBe(200);
    const listed = await req(threadId, "GET");
    expect(listed.status).toBe(200);
    expect(listed.json.running).toBe(true);
    expect(listed.json.activeRunId).toBe("run-q-1");
    const orderedIds = (listed.json.items as { id: string }[]).map((i) => i.id);
    expect(orderedIds).toEqual(["q-3", "q-1", "q-2"]);

    // 4. Remove q-1 via PATCH and q-2 via DELETE
    const removed = await req(threadId, "PATCH", {
      id: "q-1",
      action: "remove",
    });
    expect(removed.status).toBe(200);
    expect(removed.json.withdrawn).toBe(true);

    const deleted = await req(threadId, "DELETE", undefined, "?id=q-2");
    expect(deleted.status).toBe(200);
    expect(deleted.json.withdrawn).toBe(true);

    // Remaining queued item is only q-3
    const remaining = await backend.inbox.queued(threadId);
    expect(remaining.map((i) => i.id)).toEqual(["q-3"]);
    expect(publishedActors.length).toBeGreaterThanOrEqual(5);

    // Cleanly stop active run so no background task leaks
    deferred.finish();
    await new Promise((r) => setTimeout(r, 30));
    runSub.unsubscribe();
  });

  test("Stop/Error transitions queue items to held (with holdReason) instead of paused deadlock, and resume_queue / promote_now / clear_held work cleanly", async () => {
    dispatchedTurns = [];
    const threadId = `th-queue-held-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    // Enqueue 3 items directly as queue mode
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "h-1", role: "user", content: "待发 1" },
      deliveryMode: "queue",
    });
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "h-2", role: "user", content: "待发 2" },
      deliveryMode: "queue",
    });
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "h-3", role: "user", content: "待发 3" },
      deliveryMode: "queue",
    });

    // Simulate user Stop -> queue items become 'held' with holdReason='user_stop'
    await backend.inbox.pause(threadId, undefined, "user_stop");
    const afterStop = await req(threadId, "GET");
    expect(afterStop.status).toBe(200);
    expect(afterStop.json.heldReason).toBe("user_stop");
    const heldItems = afterStop.json.items as {
      id: string;
      status: string;
      holdReason: string | null;
    }[];
    expect(heldItems.every((i) => i.status === "held")).toBe(true);
    expect(heldItems.every((i) => i.holdReason === "user_stop")).toBe(true);

    // Held items remain editable!
    const editHeld = await req(threadId, "PATCH", {
      id: "h-2",
      action: "edit",
      text: "待发 2（暂停期间修改）",
    });
    expect(editHeld.status).toBe(200);

    // Idle promote_now on h-2 claims & dispatches it immediately!
    const promoted = await req(threadId, "PATCH", {
      id: "h-2",
      action: "promote_now",
    });
    expect(promoted.status).toBe(200);
    expect(promoted.json.dispatched).toBe(true);
    expect(typeof promoted.json.nextRunId).toBe("string");
    expect(dispatchedTurns.map((d) => d.commandId)).toEqual(["h-2"]);

    // resume_queue on remaining held items [h-1, h-3] -> resumes & dispatches head h-1!
    const resumed = await req(threadId, "PATCH", {
      action: "resume_queue",
    });
    expect(resumed.status).toBe(200);
    expect(resumed.json.resumedCount).toBe(2);
    expect(resumed.json.dispatched).toBe(true);
    expect(dispatchedTurns.map((d) => d.commandId)).toEqual(["h-2", "h-1"]);

    // Simulate run_error holding remaining h-3, then clear_held
    await backend.inbox.settle(threadId, "some-failed-run", "owed");
    const h3 = await backend.inbox.get(threadId, "h-3");
    expect(h3?.status).toBe("held");
    expect(h3?.holdReason).toBe("run_error");

    const cleared = await req(threadId, "PATCH", { action: "clear_held" });
    expect(cleared.status).toBe(200);
    expect(cleared.json.cleared).toBe(1);
    const h3After = await backend.inbox.get(threadId, "h-3");
    expect(h3After?.status).toBe("withdrawn");
  });

  test("claimNextQueued pops strictly 1 FIFO item & steer claim NEVER barges in with worker_result or queue items", async () => {
    const threadId = `th-fifo-isolate-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "f-1", role: "user", content: "FIFO 1" },
      deliveryMode: "queue",
    });
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "f-2", role: "user", content: "FIFO 2" },
      deliveryMode: "queue",
    });
    await backend.inbox.enqueue({
      threadId,
      ownerUserId: OWNER_ID,
      message: { id: "wr-1", role: "user", content: "后台任务结果回流" },
      kind: "worker_result",
      deliveryMode: "queue",
    });

    // Non-barge-in invariant: steer claim MUST return []!
    const steerClaimed = await backend.inbox.claim(threadId, "run-active", {
      mode: "steer",
      isolateWorkerResult: true,
    });
    expect(steerClaimed).toEqual([]);

    const steerClaimedDirect = await backend.inbox.claim(
      threadId,
      "run-active",
      { mode: "steer" },
    );
    expect(steerClaimedDirect).toEqual([]);

    // Single-item FIFO drain pops f-1 -> f-2 -> wr-1 one at a time
    const first = await backend.inbox.claimNextQueued(threadId, "run-1");
    expect(first?.id).toBe("f-1");
    const second = await backend.inbox.claimNextQueued(threadId, "run-2");
    expect(second?.id).toBe("f-2");
    const third = await backend.inbox.claimNextQueued(threadId, "run-3");
    expect(third?.id).toBe("wr-1");
    const fourth = await backend.inbox.claimNextQueued(threadId, "run-4");
    expect(fourth).toBeNull();
  });

  test("recordStatusCheck persists statusSnapshot without touching thread transcript and restores via GET /inbox", async () => {
    const threadId = `th-status-snap-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    const snapshot = {
      phase: "read_tool" as const,
      activeTools: [
        { name: "read_file", effect: "read" as const, status: "running" as const },
      ],
      elapsedMs: 4200,
      msSinceLastEvent: 800,
      suspectedStall: false,
    };
    await handle.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'running')",
      [threadId, "run-sc-1"],
    );
    const saved = await backend.inbox.recordStatusCheck({
      threadId,
      ownerUserId: OWNER_ID,
      runId: "run-sc-1",
      message: { id: "sc-1", role: "user", content: "你卡住了吗？" },
      statusSnapshot: snapshot,
      confidence: 0.99,
    });
    expect(saved).not.toBeNull();
    expect(saved?.status).toBe("answered");
    expect(saved?.routeStrategy).toBe("status_check");
    expect(saved?.statusSnapshot).toEqual(snapshot);

    // Transcript untouched
    const [threadRow] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    expect(threadRow?.messages ?? []).toEqual([]);

    // GET /inbox exposes the persisted snapshot while the inspected run is active
    const listed = await req(threadId, "GET");
    const found = (listed.json.items as { id: string; statusSnapshot?: unknown }[]).find(
      (i) => i.id === "sc-1",
    );
    expect(found?.statusSnapshot).toEqual(snapshot);

    // Once the inspected run finishes, stale status_check overlays are no longer returned
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_runs SET status = 'finished', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
      [threadId, "run-sc-1"],
    );
    const afterFinish = await req(threadId, "GET");
    expect(
      (afterFinish.json.items as { id: string }[]).some((i) => i.id === "sc-1"),
    ).toBe(false);
  });
});
