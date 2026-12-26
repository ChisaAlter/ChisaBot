import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { createApprovalQuestions } from "../src/approvals/questions";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-retest2";
const BOT_ID = "bot-retest2";

function questionPayload(input: {
  threadId: string;
  question?: string;
}): Record<string, unknown> {
  return {
    actorId: OWNER_ID,
    botId: BOT_ID,
    threadId: input.threadId,
    runId: "seed-run",
    question: input.question ?? "你最喜欢的颜色是什么？",
    mode: "completed_question",
    sourceBotId: BOT_ID,
  };
}

async function insertQuestion(
  handle: PgliteDatabaseHandle,
  key: string,
  threadId: string,
) {
  await handle.db.$client.unsafe(
    `INSERT INTO work_items (kind, key, payload) VALUES ('person.question', $1, $2::jsonb)`,
    [key, JSON.stringify(questionPayload({ threadId }))],
  );
}

describe("HOME-395 final retest · Bug F in-place question dismissal waits for run finish", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  });

  afterAll(async () => {
    await handle.close();
  });

  test("stopping or failing the new run keeps the previous question open; a finished run closes it", async () => {
    await handle.db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    const questions = createApprovalQuestions(handle.db, async () => {});
    const threadId = "th-bug-f";
    const runId = "run-bug-f-new";
    await insertQuestion(handle, "q-bug-f", threadId);

    await questions.markAnsweredInPlace(OWNER_ID, threadId, runId);
    expect((await questions.list(OWNER_ID)).map((q) => q.id)).toEqual([
      "q-bug-f",
    ]);

    await questions.clearAnsweredForRun(OWNER_ID, runId);
    const [cleared] = await handle.db.$client.unsafe<
      { payload: Record<string, unknown> }[]
    >(
      "SELECT payload FROM work_items WHERE kind='person.question' AND key='q-bug-f'",
    );
    expect(cleared?.payload.answeredInPlaceRunId).toBeUndefined();
    expect((await questions.list(OWNER_ID)).map((q) => q.id)).toEqual([
      "q-bug-f",
    ]);

    await questions.markAnsweredInPlace(OWNER_ID, threadId, runId);
    expect((await questions.list(OWNER_ID)).map((q) => q.id)).toEqual([
      "q-bug-f",
    ]);
    await questions.dismissAnsweredForRun(OWNER_ID, runId);
    expect(await questions.list(OWNER_ID)).toEqual([]);
  });
});

describe("HOME-395 final retest · Bug B answering a question unpauses the thread", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  });

  afterAll(async () => {
    await handle.close();
  });

  test("answerQuestion clears the thread pause before returning queued", async () => {
    await handle.db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    const threadId = "th-bug-b-paused";
    const key = "q-bug-b-paused";
    await insertQuestion(handle, key, threadId);
    const questions = createApprovalQuestions(handle.db, async () => {});
    const unpaused: string[] = [];
    const service = createApprovalService(
      createApprovalStore(handle.db),
      questions,
      undefined,
      {
        unpauseThread: async (value) => {
          unpaused.push(value);
        },
      },
    );
    const result = await service.answerQuestion(OWNER_ID, key, "蓝色");
    expect(result).toEqual({ id: key, queued: true });
    expect(unpaused).toEqual([threadId]);
    const rows = await handle.db.$client.unsafe<{ key: string }[]>(
      "SELECT key FROM work_items WHERE kind='person.response' AND key=$1",
      [key],
    );
    expect(rows).toHaveLength(1);
  });
});

class HoldingAgent extends AbstractAgent {
  private finishFn: (() => void) | null = null;
  private resolveStarted: () => void = () => {};
  readonly started: Promise<void>;
  constructor() {
    super({ agentId: BOT_ID });
    this.started = new Promise<void>((resolve) => {
      this.resolveStarted = resolve;
    });
  }
  detachActiveRun(): Promise<void> {
    return Promise.resolve();
  }
  override abortRun() {
    // Deliberately stays active so the runner is in its stop wind-down window.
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
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: msgId,
        delta: "处理中…",
      } as BaseEvent);
      this.finishFn = () => {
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
      this.resolveStarted();
      return () => {
        closed = true;
      };
    });
  }
  finish() {
    this.finishFn?.();
  }
  override clone(): AbstractAgent {
    return new HoldingAgent();
  }
}

async function inboxRequest(
  backend: LocalConversationBackend,
  threadId: string,
  method: string,
  body?: unknown,
) {
  const res = await backend.handle(
    new Request(
      `http://localhost/api/conversations/threads/${threadId}/inbox`,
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
  if (!res) throw new Error("inbox route not handled");
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe("HOME-395 final retest · Bug E queued message sent during stop is durable", () => {
  test("POST /inbox during stop wind-down persists a held/queued row that GET /inbox restores", async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    const backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
    const threadId = `th-bug-e-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = new HoldingAgent();
    let done = () => {};
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const sub = backend.runner
      .run({
        threadId,
        agent,
        input: {
          threadId,
          runId: "run-bug-e-stop",
          messages: [{ id: "u-bug-e-init", role: "user", content: "长任务" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      })
      .subscribe({
        error: () => done(),
        complete: () => done(),
      });
    try {
      await agent.started;
      await backend.runner.stop({ threadId, runId: "run-bug-e-stop" });
      expect(
        (
          backend.runner as unknown as {
            isStopping(id: string): boolean;
          }
        ).isStopping(threadId),
      ).toBe(true);
      const posted = await inboxRequest(backend, threadId, "POST", {
        id: "u-bug-e-queued",
        text: "停止中发的消息",
        mode: "queue",
      });
      expect(posted.status).toBe(200);
      expect(posted.json.queued).toBe(true);
      expect(posted.json.stopping).toBe(true);
      expect(["held", "paused", "queued"]).toContain(
        String(posted.json.status),
      );
      const inbox = await inboxRequest(backend, threadId, "GET");
      const items = (inbox.json.items ?? []) as Array<{
        id: string;
        status: string;
        deliveryMode: string;
      }>;
      const saved = items.find((item) => item.id === "u-bug-e-queued");
      expect(saved).toBeDefined();
      expect(saved?.deliveryMode).toBe("queue");
      expect(["held", "paused", "queued"]).toContain(saved?.status ?? "");
    } finally {
      agent.finish();
      await finished.catch(() => undefined);
      sub.unsubscribe();
      await handle.close();
    }
  });
});
