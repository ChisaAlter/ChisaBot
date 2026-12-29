import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { recoverConversations } from "../src/conversations/recovery";
import { createConversationRoutes } from "../src/conversations/routes";
import type { Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import {
  createQuiesceController,
  getRuntimeQuiesceController,
} from "../src/runtime/quiesce";
import { createWorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);
const OWNER = "user-session-lifecycle";
const BOT = "bot-session-lifecycle";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class DeferredAgent extends AbstractAgent {
  private resolveStarted = () => {};
  private resolveFinish = () => {};
  readonly started = new Promise<void>((resolve) => {
    this.resolveStarted = resolve;
  });
  private readonly waitFinish = new Promise<void>((resolve) => {
    this.resolveFinish = resolve;
  });

  constructor() {
    super({ agentId: BOT });
  }

  finish() {
    this.resolveFinish();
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
      this.resolveStarted();
      void this.waitFinish.then(() => {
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

class CountingImmediateAgent extends AbstractAgent {
  constructor(private readonly onRun: () => void) {
    super({ agentId: BOT });
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      this.onRun();
      const messageId = `asst-${input.runId}`;
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "恢复完成",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.complete();
    });
  }

  override clone(): AbstractAgent {
    return new CountingImmediateAgent(this.onRun);
  }
}

describe("work queue graceful requeue vs crash recovery", () => {
  let tempRoot: string;
  let handle: PgliteDatabaseHandle;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-quiesce-queue-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
  });

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
    );
  });

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("graceful exit requeues in-flight work; restart claims and executes it once", async () => {
    const queue = createWorkQueue(db);
    await queue.offer({
      kind: "test.inflight",
      key: "k-graceful",
      payload: { message: "hello" },
    });
    const claimed = await queue.claim({
      kind: "test.inflight",
      owner: "owner-old",
      leaseMs: 60_000,
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.attempts).toBe(1);

    const controller = createQuiesceController();
    const release = controller.beginTurn("turn-graceful");
    controller.registerTurnRequeue("turn-graceful", async () => {
      await queue.requeueOwned({ owner: "owner-old", reason: "server_restart" });
    });

    const quiesced = await controller.requestQuiesce(0);
    expect(quiesced.timedOut).toBe(true);
    expect(quiesced.requeued).toBe(1);
    expect(quiesced.requeueFailed).toBe(0);

    const [row] = await db.$client.unsafe<
      { claimed_by: string | null; lease_until: unknown; attempts: number; run_at: string }[]
    >(
      "SELECT claimed_by, lease_until, attempts, run_at FROM work_items WHERE kind='test.inflight' AND key='k-graceful'",
    );
    expect(row?.claimed_by).toBeNull();
    expect(row?.lease_until).toBeNull();
    // Graceful hand-back does not spend an attempt.
    expect(row?.attempts).toBe(0);

    // Repeated requeue is idempotent: nothing left to hand back.
    expect(await queue.requeueOwned({ owner: "owner-old" })).toBe(0);
    expect((await controller.requeueInFlight()).requeued).toBe(0);

    // Restart: a fresh queue over the same database claims the item exactly once.
    const restarted = createWorkQueue(db);
    const recovered = await restarted.claim({
      kind: "test.inflight",
      owner: "owner-new",
      leaseMs: 60_000,
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.attempts).toBe(1);
    expect(recovered[0]?.payload).toEqual({ message: "hello" });
    expect(
      await restarted.finish({
        kind: "test.inflight",
        key: "k-graceful",
        owner: "owner-new",
      }),
    ).toBe(true);
    expect(
      await restarted.claim({
        kind: "test.inflight",
        owner: "owner-new",
        leaseMs: 60_000,
      }),
    ).toHaveLength(0);
    release();
  });

  test("crash (no graceful requeue) recovers isomorphically through lease expiry", async () => {
    const queue = createWorkQueue(db);
    await queue.offer({
      kind: "test.inflight",
      key: "k-crash",
      payload: { message: "crash" },
    });
    await queue.claim({
      kind: "test.inflight",
      owner: "owner-crashed",
      leaseMs: 60_000,
    });
    // No requeue: the process died mid-turn. Its lease expires and the next claim recovers it.
    await db.$client.unsafe(
      "UPDATE work_items SET lease_until = now() - interval '1 second' WHERE kind='test.inflight' AND key='k-crash'",
    );
    const restarted = createWorkQueue(db);
    const recovered = await restarted.claim({
      kind: "test.inflight",
      owner: "owner-new",
      leaseMs: 60_000,
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.payload).toEqual({ message: "crash" });
    expect(
      await restarted.finish({
        kind: "test.inflight",
        key: "k-crash",
        owner: "owner-new",
      }),
    ).toBe(true);
    expect(
      await restarted.claim({
        kind: "test.inflight",
        owner: "owner-new",
        leaseMs: 60_000,
      }),
    ).toHaveLength(0);
  });

  test("a failed requeue is reported and can be retried without losing the turn", async () => {
    const controller = createQuiesceController();
    const release = controller.beginTurn("turn-retry");
    let attempts = 0;
    controller.registerTurnRequeue("turn-retry", async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("database temporarily unavailable");
    });
    const first = await controller.requestQuiesce(0);
    expect(first.requeued).toBe(0);
    expect(first.requeueFailed).toBe(1);
    const second = await controller.requeueInFlight();
    expect(second.requeued).toBe(1);
    expect(second.failed).toBe(0);
    expect(attempts).toBe(2);
    release();
  });
});

describe("conversation command requeue on quiesce and idempotent restart recovery", () => {
  let tempRoot: string;
  let handle: PgliteDatabaseHandle;
  let db: Database;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-quiesce-conversation-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    backend = await createLocalConversations(db);
  });

  afterAll(async () => {
    getRuntimeQuiesceController().resumeAdmission();
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function buildRoutes(agent: AbstractAgent) {
    return createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => agent,
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => ({
        id: OWNER,
        email: `${OWNER}@example.com`,
        name: OWNER,
        role: "admin",
      }),
    });
  }

  function commandBody(threadId: string, messageId: string, runId: string) {
    return JSON.stringify({
      agentId: BOT,
      input: {
        threadId,
        runId,
        state: {},
        messages: [{ id: messageId, role: "user", content: "hello" }],
        tools: [],
        context: [],
      },
    });
  }

  async function waitForStatus(
    target: LocalConversationBackend,
    threadId: string,
    commandId: string,
    statuses: string[],
    timeoutMs = 3000,
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const record = await target.commands.get(OWNER, threadId, commandId);
      if (record && statuses.includes(record.status)) return record;
      await sleep(10);
    }
    return target.commands.get(OWNER, threadId, commandId);
  }

  test("quiesce timeout returns the in-flight command to the durable queue; restart runs it once", async () => {
    const threadId = `thread-quiesce-${randomUUID()}`;
    const messageId = `msg-quiesce-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    const deferred = new DeferredAgent();
    const routes = buildRoutes(deferred);
    const response = await routes.request(
      `/api/conversations/${threadId}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: commandBody(threadId, messageId, `run-request-${randomUUID()}`),
      },
    );
    expect(response.status).toBe(202);
    await deferred.started;
    const dispatched = await waitForStatus(backend, threadId, messageId, [
      "dispatched",
    ]);
    expect(dispatched?.status).toBe("dispatched");
    const oldRunId = dispatched?.run_id;
    expect(typeof oldRunId).toBe("string");

    const controller = getRuntimeQuiesceController();
    const quiesced = await controller.requestQuiesce(0);
    expect(quiesced.timedOut).toBe(true);
    expect(quiesced.requeued).toBe(1);
    expect(quiesced.requeueFailed).toBe(0);

    const requeued = await backend.commands.get(OWNER, threadId, messageId);
    expect(requeued?.status).toBe("accepted");
    expect(requeued?.run_id).not.toBe(oldRunId);
    const requeuedRunId = requeued?.run_id;

    // Repeated requeue does not create a second pending command.
    const again = await controller.requeueInFlight();
    expect(again.requeued).toBe(0);
    const stillOne = await backend.commands.get(OWNER, threadId, messageId);
    expect(stillOne?.run_id).toBe(requeuedRunId);

    // Restart: a fresh backend over the same database recovers the accepted command once.
    controller.resumeAdmission();
    const restartedBackend = await createLocalConversations(db);
    let recoveryRuns = 0;
    let resolveRecovered = () => {};
    const recovered = new Promise<void>((resolve) => {
      resolveRecovered = resolve;
    });
    const recoveryAgent = new CountingImmediateAgent(() => {
      recoveryRuns += 1;
      resolveRecovered();
    });
    await recoverConversations({
      backend: restartedBackend,
      buildAgentFor: async () => recoveryAgent,
    });
    await Promise.race([recovered, sleep(3000)]);
    expect(recoveryRuns).toBe(1);
    const settled = await waitForStatus(restartedBackend, threadId, messageId, [
      "settled",
      "stopped",
      "failed",
    ]);
    expect(settled?.status).toBe("settled");

    // Repeated recovery sweep must not execute the same message again.
    await recoverConversations({
      backend: restartedBackend,
      buildAgentFor: async () => recoveryAgent,
    });
    await sleep(100);
    expect(recoveryRuns).toBe(1);

    deferred.finish();
    await sleep(50);
    expect((await backend.commands.get(OWNER, threadId, messageId))?.status).toBe(
      "settled",
    );
  });

  test("crash before dispatch recovers the accepted command once and repeated sweeps stay idempotent", async () => {
    const threadId = `thread-crash-${randomUUID()}`;
    const messageId = `msg-crash-${randomUUID()}`;
    const runId = `run-crash-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    await backend.commands.accept(
      OWNER,
      BOT,
      {
        threadId,
        runId,
        state: {},
        messages: [{ id: messageId, role: "user", content: "crash hello" }],
        tools: [],
        context: [],
        forwardedProps: {},
      } as RunAgentInput,
      { runId },
    );
    const restartedBackend = await createLocalConversations(db);
    let runs = 0;
    let resolveRun = () => {};
    const ran = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    const agent = new CountingImmediateAgent(() => {
      runs += 1;
      resolveRun();
    });
    await recoverConversations({
      backend: restartedBackend,
      buildAgentFor: async () => agent,
    });
    await Promise.race([ran, sleep(3000)]);
    expect(runs).toBe(1);
    await waitForStatus(restartedBackend, threadId, messageId, [
      "settled",
      "stopped",
      "failed",
    ]);
    await recoverConversations({
      backend: restartedBackend,
      buildAgentFor: async () => agent,
    });
    await sleep(100);
    expect(runs).toBe(1);
  });
});
