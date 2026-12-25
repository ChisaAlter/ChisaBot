import { describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";

const OWNER_ID = "user-stop-process";
const BOT_ID = "bot-stop-process";

function makeAgent() {
  let aborted = 0;
  let resolveStarted = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let finishFn: (() => void) | null = null;

  class StopProcessAgent extends AbstractAgent {
    constructor() {
      super({ agentId: BOT_ID });
    }
    override abortRun() {
      aborted += 1;
      finishFn?.();
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        let closed = false;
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
          delta: "处理中…",
        } as BaseEvent);
        finishFn = () => {
          if (closed) return;
          closed = true;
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
        };
        resolveStarted();
        return () => {
          closed = true;
        };
      });
    }
    override clone(): AbstractAgent {
      return new StopProcessAgent();
    }
  }
  return {
    agent: new StopProcessAgent(),
    started,
    abortCount: () => aborted,
  };
}

async function setup() {
  const handle = await createPgliteDatabase("pglite://memory");
  await ensureAllRuntimeTables(handle.db.$client);
  const backend = await createLocalConversations(handle.db, {
    releaseLocksOnStart: false,
  });
  return { handle, backend };
}

async function seedThread(
  handle: Awaited<ReturnType<typeof createPgliteDatabase>>,
  backend: LocalConversationBackend,
  threadId: string,
  runId?: string,
) {
  await backend.client.getOrCreateThread({
    threadId,
    userId: OWNER_ID,
    agentId: BOT_ID,
  });
  if (runId) {
    await handle.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1,$2,'finished')",
      [threadId, runId],
    );
  }
}

async function insertConfirmation(
  handle: Awaited<ReturnType<typeof createPgliteDatabase>>,
  input: {
    id: string;
    threadId: string;
    continuationRunId?: string;
    createdAtOffset?: string;
  },
) {
  await handle.db.$client.unsafe(
    `INSERT INTO chisabot_confirm_requests
      (id,owner_user_id,agent_id,thread_id,tool_call_id,category,tool,title,expires_at,continuation,created_at)
     VALUES ($1,$2,$3,$4,$5,'message','confirm_action','确认发送',now()+interval '1 day',$6::text::jsonb,now() + $7::interval)`,
    [
      input.id,
      OWNER_ID,
      BOT_ID,
      input.threadId,
      `call-${input.id}`,
      input.continuationRunId
        ? JSON.stringify({
            runId: input.continuationRunId,
            threadId: input.threadId,
          })
        : null,
      input.createdAtOffset ?? "0 seconds",
    ],
  );
}

async function confirmationStatus(
  handle: Awaited<ReturnType<typeof createPgliteDatabase>>,
  id: string,
) {
  const [row] = await handle.db.$client.unsafe<{ status: string }[]>(
    "SELECT status FROM chisabot_confirm_requests WHERE id=$1",
    [id],
  );
  return row?.status;
}

function stop(
  backend: LocalConversationBackend,
  threadId: string,
  body?: unknown,
) {
  return backend.handle(
    new Request(
      `http://localhost/api/conversations/threads/${threadId}/unlock`,
      {
        method: "POST",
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
}

describe("Stop reaches the process that runs the turn", () => {
  test("a bare command run id resolves to the execution run id and closes that run's approval card", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = "stop-command-run";
      await seedThread(handle, backend, threadId, "exec-run");
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_conversation_commands
          (thread_id,command_id,run_id,execution_run_id,owner_user_id,bot_id,payload,input)
         VALUES ($1,'cmd-1','command-run','exec-run',$2,$3,'{}','{}')`,
        [threadId, OWNER_ID, BOT_ID],
      );
      await insertConfirmation(handle, {
        id: "cf-exec",
        threadId,
        continuationRunId: "exec-run",
      });
      await insertConfirmation(handle, {
        id: "cf-command",
        threadId,
        continuationRunId: "command-run",
      });

      const res = await stop(backend, threadId, { runId: "command-run" });
      expect(res?.status).toBe(200);
      expect(await confirmationStatus(handle, "cf-exec")).toBe("cancelled");
      expect(await confirmationStatus(handle, "cf-command")).toBe("pending");
    } finally {
      await handle.close();
    }
  });

  test("Stop on a server-dispatched run aborts the running process and closes its cards", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = "stop-dispatched-run";
      await seedThread(handle, backend, threadId);
      await insertConfirmation(handle, {
        id: "cf-deferred",
        threadId,
        createdAtOffset: "-1 hour",
      });

      const { agent, started, abortCount } = makeAgent();
      const sub = backend.runner
        .run({
          threadId,
          agent,
          input: {
            threadId,
            runId: "exec-active",
            messages: [{ id: "u-active", role: "user", content: "开始" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: { chisabotQueueDrain: { itemId: "queued-1" } },
          },
        })
        .subscribe({ error: () => {} });
      await started;

      await insertConfirmation(handle, {
        id: "cf-active",
        threadId,
        continuationRunId: "exec-active",
      });
      await insertConfirmation(handle, {
        id: "cf-unscoped",
        threadId,
      });

      // The client still holds the run id of the turn that queued the drain.
      const res = await stop(backend, threadId, { runId: "client-old-run" });
      expect(res?.status).toBe(200);
      expect(await res?.json()).toMatchObject({ stopped: true });
      expect(abortCount()).toBe(1);
      expect(await confirmationStatus(handle, "cf-active")).toBe("cancelled");
      expect(await confirmationStatus(handle, "cf-unscoped")).toBe("cancelled");
      // A deferred card from an earlier scheduled task is not this turn's card.
      expect(await confirmationStatus(handle, "cf-deferred")).toBe("pending");

      // A second Stop while the turn ends does not error.
      const second = await stop(backend, threadId, { runId: "client-old-run" });
      expect(second?.status).toBe(200);
      expect(await second?.json()).toMatchObject({ stopped: false });
      sub.unsubscribe();
    } finally {
      await handle.close();
    }
  });

  test("Stop closes the approval card of a turn whose process is already gone", async () => {
    const { handle, backend } = await setup();
    try {
      const threadId = "stop-gone-process";
      await seedThread(handle, backend, threadId, "exec-gone");
      await insertConfirmation(handle, {
        id: "cf-gone",
        threadId,
        continuationRunId: "exec-gone",
      });
      await insertConfirmation(handle, {
        id: "cf-other",
        threadId,
        continuationRunId: "exec-other",
      });
      await insertConfirmation(handle, {
        id: "cf-old-deferred",
        threadId,
        createdAtOffset: "-2 hours",
      });

      const res = await stop(backend, threadId, { runId: "exec-gone" });
      expect(res?.status).toBe(200);
      expect(await confirmationStatus(handle, "cf-gone")).toBe("cancelled");
      expect(await confirmationStatus(handle, "cf-other")).toBe("pending");
      expect(await confirmationStatus(handle, "cf-old-deferred")).toBe(
        "pending",
      );
    } finally {
      await handle.close();
    }
  });
});
